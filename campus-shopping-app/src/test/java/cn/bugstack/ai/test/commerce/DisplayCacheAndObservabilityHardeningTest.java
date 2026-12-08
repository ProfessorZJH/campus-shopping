package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.infrastructure.redis.DisplayCache;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.ObservabilityController;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsEndpoint;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsRegistry;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.security.Principal;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.redisson.api.RBucket;
import org.redisson.api.RLock;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/**
 * Wave 5B 加固专项测试：验证 DisplayCache 单飞/分段纪元竞态、损坏 L2 自愈、异常不毒化、键与 TTL 边界，
 * 以及 ObservabilityMetricsRegistry / Endpoint / Controller 的 Prometheus 0.0.4 合规、高基数上限、数值防护、脱敏与失败关闭鉴权。
 */
class DisplayCacheAndObservabilityHardeningTest {

    private static final Instant BASE_TIME = Instant.parse("2026-12-06T12:00:00Z");
    private final ObjectMapper mapper = new ObjectMapper();

    @Test
    void displayCacheSingleFlightStampedeCoalesces16ThreadsToSingleLoaderWithIsolatedCopies() throws Exception {
        DisplayCache cache = new DisplayCache(emptyProvider(), mapper, Clock.fixed(BASE_TIME, ZoneOffset.UTC), 5_000L, 64);
        int threads = 16;
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch go = new CountDownLatch(1);
        CountDownLatch leaderEntered = new CountDownLatch(1);
        CountDownLatch releaseLeader = new CountDownLatch(1);
        AtomicInteger loaderCalls = new AtomicInteger();
        TypeReference<Map<String, Object>> mapType = new TypeReference<>() {};

        ExecutorService pool = Executors.newFixedThreadPool(threads);
        try {
            List<Future<Map<String, Object>>> futures = new ArrayList<>(threads);
            for (int i = 0; i < threads; i++) {
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(go.await(5, TimeUnit.SECONDS));
                        return cache.read("stampede:hot-sku", 60, mapType, () -> {
                            loaderCalls.incrementAndGet();
                            leaderEntered.countDown();
                            try {
                                assertTrue(releaseLeader.await(5, TimeUnit.SECONDS));
                            } catch (InterruptedException e) {
                                Thread.currentThread().interrupt();
                            }
                            return new LinkedHashMap<>(Map.of("sku", "sku-01", "priceCent", 1200));
                        });
                    })
                );
            }
            assertTrue(ready.await(5, TimeUnit.SECONDS));
            go.countDown();
            assertTrue(leaderEntered.await(5, TimeUnit.SECONDS));
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (cache.coalescedWaiters() < threads - 1 && System.nanoTime() < deadline) {
                Thread.sleep(5);
            }
            releaseLeader.countDown();

            Set<Map<String, Object>> identities = Collections.newSetFromMap(new IdentityHashMap<>());
            for (Future<Map<String, Object>> future : futures) {
                Map<String, Object> row = future.get(5, TimeUnit.SECONDS);
                assertEquals("sku-01", row.get("sku"));
                assertEquals(1200, row.get("priceCent"));
                identities.add(row);
            }
            assertEquals(1, loaderCalls.get(), "16 并发请求必须合流为 1 次回源");
            assertEquals(threads - 1, cache.coalescedWaiters());
            assertEquals(threads, identities.size(), "每个并发调用方必须获得独立反序列化副本");
            assertEquals(0, cache.inFlightSize(), "完成后不得残留单飞槽位");
        } finally {
            releaseLeader.countDown();
            pool.shutdownNow();
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void displayCacheConcurrentInvalidationDuringLoadAndL2WriteNeverPopulatesStaleL1OrL2() throws Exception {
        Map<String, String> fakeRedis = new ConcurrentHashMap<>();
        CountDownLatch setIfAbsentEntered = new CountDownLatch(1);
        CountDownLatch releaseSetIfAbsent = new CountDownLatch(1);
        AtomicBoolean interceptFirstL2Write = new AtomicBoolean(true);

        RedissonClient cacheClient = mock(RedissonClient.class);
        when(cacheClient.<String>getBucket(anyString(), eq(StringCodec.INSTANCE))).thenAnswer(inv -> {
            String fullKey = inv.getArgument(0);
            RBucket<String> bucket = mock(RBucket.class);
            when(bucket.get()).thenAnswer(g -> fakeRedis.get(fullKey));
            when(bucket.delete()).thenAnswer(d -> fakeRedis.remove(fullKey) != null);
            when(bucket.compareAndSet(any(), any())).thenAnswer(c -> {
                String expected = c.getArgument(0);
                String next = c.getArgument(1);
                if (next == null) return fakeRedis.remove(fullKey, expected);
                return fakeRedis.replace(fullKey, expected, next);
            });
            when(bucket.setIfAbsent(anyString(), any(Duration.class))).thenAnswer(s -> {
                String payload = s.getArgument(0);
                if (fullKey.endsWith(":l2-race-key") && interceptFirstL2Write.compareAndSet(true, false)) {
                    setIfAbsentEntered.countDown();
                    assertTrue(releaseSetIfAbsent.await(5, TimeUnit.SECONDS));
                }
                return fakeRedis.putIfAbsent(fullKey, payload) == null;
            });
            return bucket;
        });

        RedisClients clients = new RedisClients(mock(RedissonClient.class), cacheClient, "cs:test:w5b");
        DisplayCache cache = new DisplayCache(providerOf(clients), mapper, Clock.fixed(BASE_TIME, ZoneOffset.UTC), 5_000L, 64);
        TypeReference<String> stringType = new TypeReference<>() {};

        // 场景 1：在途 L2 setIfAbsent 往返期间触发 evictAfterCommit，旧值写入后必须立刻 CAS 撤销，L1 与 L2 均不得保留旧值。
        ExecutorService pool = Executors.newFixedThreadPool(3);
        try {
            Future<String> staleFlight = pool.submit(() -> cache.read("l2-race-key", 60, stringType, () -> "stale-v1"));
            assertTrue(setIfAbsentEntered.await(5, TimeUnit.SECONDS));
            cache.evictAfterCommit("l2-race-key");
            releaseSetIfAbsent.countDown();

            assertEquals("stale-v1", staleFlight.get(5, TimeUnit.SECONDS));
            assertNull(fakeRedis.get("cs:test:w5b:display:v1:l2-race-key"), "并发失效后旧值绝不能滞留在 L2");
            assertEquals(0, cache.l1Size(), "并发失效后旧值绝不能回填进 L1");
            assertEquals("fresh-v2", cache.read("l2-race-key", 60, stringType, () -> "fresh-v2"));

            // 场景 2：旧领队仍在回源阻塞时发生 invalidateLocal，后到达的新请求必须立刻脱离旧单飞拿到新值，且旧领队结束不覆盖新缓存。
            CountDownLatch oldEntered = new CountDownLatch(1);
            CountDownLatch releaseOld = new CountDownLatch(1);
            Future<String> oldLeader = pool.submit(() ->
                cache.read("detach-key", 60, stringType, () -> {
                    oldEntered.countDown();
                    try {
                        assertTrue(releaseOld.await(5, TimeUnit.SECONDS));
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    return "stale-old";
                })
            );
            assertTrue(oldEntered.await(5, TimeUnit.SECONDS));
            cache.invalidateLocal("detach-key");

            // 旧领队尚未释放时，新请求即可立即完成并写入 fresh-new。
            assertEquals("fresh-new", cache.read("detach-key", 60, stringType, () -> "fresh-new"));
            releaseOld.countDown();
            assertEquals("stale-old", oldLeader.get(5, TimeUnit.SECONDS));
            assertEquals("fresh-new", cache.read("detach-key", 60, stringType, () -> fail("应命中 fresh-new 而非被旧领队覆盖")));
            assertEquals("\"fresh-new\"", fakeRedis.get("cs:test:w5b:display:v1:detach-key"));
        } finally {
            releaseSetIfAbsent.countDown();
            pool.shutdownNow();
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void displayCacheHealsCorruptL2AndDoesNotPoisonSlotOnRuntimeExceptionErrorOrInterrupt() throws Exception {
        Map<String, String> fakeRedis = new ConcurrentHashMap<>();
        RedissonClient cacheClient = mock(RedissonClient.class);
        when(cacheClient.<String>getBucket(anyString(), eq(StringCodec.INSTANCE))).thenAnswer(inv -> {
            String fullKey = inv.getArgument(0);
            RBucket<String> bucket = mock(RBucket.class);
            when(bucket.get()).thenAnswer(g -> fakeRedis.get(fullKey));
            when(bucket.setIfAbsent(anyString(), any(Duration.class))).thenAnswer(s -> fakeRedis.putIfAbsent(fullKey, s.getArgument(0)) == null);
            when(bucket.compareAndSet(any(), any())).thenAnswer(c -> {
                String expected = c.getArgument(0);
                String next = c.getArgument(1);
                if (next == null) return fakeRedis.remove(fullKey, expected);
                return fakeRedis.replace(fullKey, expected, next);
            });
            return bucket;
        });
        RLock lock = mock(RLock.class);
        when(lock.tryLock(anyLong(), anyLong(), any(TimeUnit.class))).thenReturn(true);
        when(lock.isHeldByCurrentThread()).thenReturn(true);
        when(cacheClient.getLock(anyString())).thenReturn(lock);

        RedisClients clients = new RedisClients(mock(RedissonClient.class), cacheClient, "cs:test:heal");
        DisplayCache cache = new DisplayCache(providerOf(clients), mapper, Clock.fixed(BASE_TIME, ZoneOffset.UTC), 5_000L, 64);
        TypeReference<Map<String, String>> mapType = new TypeReference<>() {};

        // 1. L2 含损坏 JSON、JSON literal null 与类型不匹配负载时，均能 CAS 驱逐并回源修复，绝不抛 500。
        for (String corruptPayload : List.of("{broken-json", "null", "[1,2,3]", "   ")) {
            String key = "heal-" + Math.abs(corruptPayload.hashCode());
            fakeRedis.put("cs:test:heal:display:v1:" + key, corruptPayload);
            Map<String, String> repaired = cache.read(key, 60, mapType, () -> Map.of("status", "ok"));
            assertEquals("ok", repaired.get("status"));
            assertEquals("{\"status\":\"ok\"}", fakeRedis.get("cs:test:heal:display:v1:" + key));
        }
        assertTrue(cache.failures() >= 4L);

        // 2. Loader 抛出 Error（非 RuntimeException）时，等待方必须干净收到 Error 且不毒化单飞槽位。
        TypeReference<String> stringType = new TypeReference<>() {};
        CountDownLatch errEntered = new CountDownLatch(1);
        CountDownLatch errRelease = new CountDownLatch(1);
        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            Future<String> leaderErr = pool.submit(() ->
                cache.read("error-key", 60, stringType, () -> {
                    errEntered.countDown();
                    try {
                        assertTrue(errRelease.await(5, TimeUnit.SECONDS));
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    throw new AssertionError("synthetic fatal error");
                })
            );
            assertTrue(errEntered.await(5, TimeUnit.SECONDS));
            Future<String> waiterErr = pool.submit(() -> cache.read("error-key", 60, stringType, () -> "unexpected"));
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (cache.coalescedWaiters() < 1 && System.nanoTime() < deadline) {
                Thread.sleep(5);
            }
            errRelease.countDown();

            ExecutionException leaderEx = assertThrows(ExecutionException.class, () -> leaderErr.get(5, TimeUnit.SECONDS));
            assertInstanceOf(AssertionError.class, leaderEx.getCause());
            ExecutionException waiterEx = assertThrows(ExecutionException.class, () -> waiterErr.get(5, TimeUnit.SECONDS));
            assertInstanceOf(AssertionError.class, waiterEx.getCause());
            assertEquals(0, cache.inFlightSize());

            // 后续重试必须干净成功，不受先前 Error 毒化。
            assertEquals("recovered-after-error", cache.read("error-key", 60, stringType, () -> "recovered-after-error"));

            // 3. 等待方被中断（InterruptedException）时，保留中断标记并干净降级，不破坏领队回填。
            CountDownLatch intrEntered = new CountDownLatch(1);
            CountDownLatch intrRelease = new CountDownLatch(1);
            AtomicBoolean waiterInterruptedFlagPreserved = new AtomicBoolean(false);
            long beforeCoalesced = cache.coalescedWaiters();
            Future<String> intrLeader = pool.submit(() ->
                cache.read("intr-key", 60, stringType, () -> {
                    intrEntered.countDown();
                    try {
                        assertTrue(intrRelease.await(5, TimeUnit.SECONDS));
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    return "leader-ok";
                })
            );
            assertTrue(intrEntered.await(5, TimeUnit.SECONDS));
            Thread waiterThread = new Thread(() -> {
                String fallback = cache.read("intr-key", 60, stringType, () -> {
                    waiterInterruptedFlagPreserved.set(Thread.currentThread().isInterrupted());
                    return "waiter-fallback";
                });
                assertEquals("waiter-fallback", fallback);
            });
            waiterThread.start();
            long waitDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (cache.coalescedWaiters() <= beforeCoalesced && System.nanoTime() < waitDeadline) {
                Thread.sleep(5);
            }
            waiterThread.interrupt();
            waiterThread.join(5_000L);
            assertFalse(waiterThread.isAlive(), "被中断的等待线程必须及时退出");
            assertTrue(waiterInterruptedFlagPreserved.get(), "InterruptedException 后必须恢复线程中断标记");
            intrRelease.countDown();
            assertEquals("leader-ok", intrLeader.get(5, TimeUnit.SECONDS));
            assertEquals(0, cache.inFlightSize());
        } finally {
            errRelease.countDown();
            pool.shutdownNow();
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void displayCacheRejectsInvalidKeysBypassesNonPositiveTtlAndBoundsL1Memory() {
        Map<String, String> fakeRedis = new ConcurrentHashMap<>();
        RedissonClient cacheClient = mock(RedissonClient.class);
        when(cacheClient.<String>getBucket(anyString(), eq(StringCodec.INSTANCE))).thenAnswer(inv -> {
            String fullKey = inv.getArgument(0);
            RBucket<String> bucket = mock(RBucket.class);
            when(bucket.get()).thenAnswer(g -> fakeRedis.get(fullKey));
            when(bucket.setIfAbsent(anyString(), any(Duration.class))).thenAnswer(s -> {
                Duration ttl = s.getArgument(1);
                assertTrue(ttl != null && !ttl.isNegative() && !ttl.isZero(), "L2 TTL 必须严格为正且不得溢出: " + ttl);
                return fakeRedis.putIfAbsent(fullKey, s.getArgument(0)) == null;
            });
            return bucket;
        });
        RedisClients clients = new RedisClients(mock(RedissonClient.class), cacheClient, "cs:test:bound");
        DisplayCache cache = new DisplayCache(providerOf(clients), mapper, Clock.fixed(BASE_TIME, ZoneOffset.UTC), 5_000L, 8);
        TypeReference<String> stringType = new TypeReference<>() {};

        // 1. 非法/控制字符/空白/超长键安全旁路：不抛异常、不入 L1、不写 L2。
        for (String badKey : List.of("", "   ", "bad key", "bad\r\nkey", "bad\0key", "k".repeat(300))) {
            assertEquals("direct", cache.read(badKey, 60, stringType, () -> "direct"));
            cache.evictAfterCommit(badKey);
            cache.invalidateLocal(badKey);
        }
        assertEquals(0, cache.l1Size());
        assertTrue(fakeRedis.isEmpty(), "非法键不得写入 Redis L2");

        // 2. 非正 TTL（0 / 负数）安全旁路且不抛异常；超大 TTL（Integer.MAX_VALUE）安全钳制无整数溢出。
        AtomicInteger zeroTtlLoads = new AtomicInteger();
        assertEquals("v0", cache.read("zero-ttl", 0, stringType, () -> "v" + zeroTtlLoads.getAndIncrement()));
        assertEquals("v1", cache.read("zero-ttl", -30, stringType, () -> "v" + zeroTtlLoads.getAndIncrement()));
        assertEquals(0, cache.l1Size());
        assertTrue(fakeRedis.isEmpty(), "非正 TTL 不得写入 L1/L2");

        assertEquals("huge-ok", cache.read("huge-ttl", Integer.MAX_VALUE, stringType, () -> "huge-ok"));
        assertEquals(1, cache.l1Size());

        // 3. 超大单条 JSON 负载（>256 KiB）跳过 L1 防止堆 OOM，同时正常返回结果。
        String giantPayload = "x".repeat(300_000);
        assertEquals(giantPayload, cache.read("giant-entry", 60, stringType, () -> giantPayload));
        assertEquals(1, cache.l1Size(), "超大单条负载不应占满 L1 堆内存");

        // 4. l1MaxEntries=0 安全关闭 L1 而不抛异常。
        DisplayCache zeroL1 = new DisplayCache(emptyProvider(), mapper, Clock.fixed(BASE_TIME, ZoneOffset.UTC), 5_000L, 0);
        assertEquals("a", zeroL1.read("k1", 60, stringType, () -> "a"));
        assertEquals(0, zeroL1.l1Size());
    }

    @Test
    void observabilityRegistryEnforcesPrometheusEscapingCardinalityCapsNumericGuardsAndRedaction() {
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();

        // 1. Prometheus 0.0.4 标签转义：转义 \、"、\n、\r 并剔除 NUL / C1 / 行分隔控制字符，杜绝原始 CR 与标签注入。
        String escaped = ObservabilityMetricsRegistry.escapeLabel("val\\q\"ln\ncr\rnul\0c1\u0085sep\u2028ok");
        assertFalse(escaped.contains("\r"), "转义结果绝不能包含原始 CR");
        assertFalse(escaped.contains("\n"), "转义结果绝不能包含原始 LF");
        assertFalse(escaped.contains("\0"));
        assertFalse(escaped.contains("\u0085"));
        assertFalse(escaped.contains("\u2028"));
        assertEquals("val\\\\q\\\"ln\\ncr\\rnulc1sepok", escaped);

        // 2. 凭据/令牌/密码/JWT 脱敏，包括路径段脱敏与标签值脱敏。
        String secretText =
            "Authorization: Bearer secretTok999 sk-live99887766 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig password=myPass123 {\"token\":\"tokVal\"}";
        String redacted = ObservabilityMetricsRegistry.redactSensitive(secretText);
        assertFalse(redacted.contains("secretTok999"));
        assertFalse(redacted.contains("live99887766"));
        assertFalse(redacted.contains("eyJhbGciOiJIUzI1NiJ9"));
        assertFalse(redacted.contains("myPass123"));
        assertFalse(redacted.contains("tokVal"));
        assertTrue(redacted.contains("Bearer ***"));
        assertTrue(redacted.contains("sk-***"));
        assertTrue(redacted.contains("password=***"));
        assertTrue(redacted.contains("\"token\":\"***\""));

        assertEquals("/api/v1/debug/{redacted}", ObservabilityMetricsRegistry.normalizePath("/api/v1/debug/password=topSecret123"));
        assertEquals("/api/v1/cb/{redacted}", ObservabilityMetricsRegistry.normalizePath("/api/v1/cb/sk-live12345678"));
        assertEquals("/_other", ObservabilityMetricsRegistry.normalizePath("/api/v1/inject\r\nfake_metric 1"));

        // 3. NaN / ±Infinity / 负耗时 / 负计数 / 多余 onRequestEnd 严格防护。
        registry.onRequestEnd();
        registry.onRequestEnd();
        registry.onRequestStart();
        registry.onRequestEnd();
        assertEquals(0L, registry.snapshot().inFlightRequests(), "多余 onRequestEnd 不得导致 inFlight 漂移为负");

        registry.recordHttpRequestDurationMs("GET", "/api/v1/health", 200, Double.NaN);
        registry.recordHttpRequestDurationMs("GET", "/api/v1/health", 200, Double.POSITIVE_INFINITY);
        registry.recordHttpRequestDurationMs("GET", "/api/v1/health", 200, Double.NEGATIVE_INFINITY);
        assertEquals(0L, registry.snapshot().totalRequests(), "NaN/±Infinity 观测必须被安全忽略");

        registry.recordHttpRequestDurationMs("GET", "/api/v1/health", 200, -15.5);
        registry.recordHttpRequest("GET", "/api/v1/health", 200, -5_000_000L);
        registry.recordHttpRequest("GET", "/api/v1/health", 200, Long.MAX_VALUE);
        registry.incrementCounter("valid_events", 5L);
        registry.incrementCounter("valid_events", -10L);
        registry.incrementCounter("valid_events", 0L);

        // 4. 高基数路由（>128）与高基数自定义计数器（>64）严格封顶，自定义计数器溢出确定性折叠到 "__other__"。
        for (int i = 0; i < 200; i++) {
            registry.recordHttpRequest("GET", "/unbounded-url-" + i, 200, 1_000_000L);
        }
        for (int i = 0; i < 100; i++) {
            registry.incrementCounter("custom_metric_" + i, 1L);
        }
        // 含密钥模式的计数器名不得泄露原文。
        registry.incrementCounter("sk-secret12345678", 2L);

        ObservabilityMetricsRegistry.Snapshot snap = registry.snapshot();
        assertTrue(snap.routes().size() <= 128, "路由桶必须严格 <= 128，实际=" + snap.routes().size());
        assertTrue(snap.customCounters().size() <= 64, "自定义计数器必须严格 <= 64，实际=" + snap.customCounters().size());
        assertEquals(5L, snap.customCounters().get("valid_events"));
        assertTrue(snap.customCounters().containsKey("__other__"), "超限自定义计数器必须确定性折叠到 __other__");
        assertEquals(100L - 62L + 2L, snap.customCounters().get("__other__"), "1 个 valid_events + 62 个正常桶，其余 38 个 + 2 敏感计数折叠至 __other__");
        assertTrue(
            snap
                .customCounters()
                .keySet()
                .stream()
                .noneMatch(k -> k.contains("secret12345678"))
        );

        // 5. Prometheus 渲染文本不含任何 raw CR、NaN、Infinity 或负值。
        String prom = registry.renderPrometheus();
        assertFalse(prom.contains("\r"));
        assertFalse(prom.contains("NaN"));
        assertFalse(prom.contains("Infinity"));
        assertFalse(prom.contains("secret12345678"));
        assertTrue(prom.contains("campus_business_events_total{name=\"__other__\"} 40"));

        // 6. RouteSnapshot 与 Snapshot 构造器兜底清理异常数值并保证分位单调。
        var sanitizedRoute = new ObservabilityMetricsRegistry.RouteSnapshot(
            "GET",
            "/test",
            -3L,
            -1L,
            -1L,
            -1L,
            Double.NaN,
            Double.NEGATIVE_INFINITY,
            -5.0,
            Double.POSITIVE_INFINITY,
            -1.0
        );
        assertEquals(0L, sanitizedRoute.count());
        assertEquals(0.0, sanitizedRoute.avgLatencyMs());
        assertEquals(0.0, sanitizedRoute.p50LatencyMs());
        assertEquals(0.0, sanitizedRoute.p95LatencyMs());
        assertEquals(0.0, sanitizedRoute.p99LatencyMs());
        assertEquals(0.0, sanitizedRoute.maxLatencyMs());
    }

    @Test
    void observabilityEndpointsFailClosedBeforeTouchingMetricsRedactSecretsAndSetNoStore() throws Exception {
        IAccessService access = mock(IAccessService.class);
        doNothing().when(access).requireAdmin("admin-1");
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("student-1");
        doThrow(new AppException("A0006", "rejected Bearer leakedToken999 password=dbPass123")).when(access).requireAdmin("leaky-err");
        doThrow(new RuntimeException("secret=rawDbSecret")).when(access).requireAdmin("boom-user");

        ObservabilityMetricsRegistry spyMetrics = spy(new ObservabilityMetricsRegistry());
        spyMetrics.recordHttpRequest("GET", "/api/v1/categories", 200, 2_000_000L);

        ObservabilityController controller = new ObservabilityController();
        ReflectionTestUtils.setField(controller, "access", access);
        ReflectionTestUtils.setField(controller, "metrics", spyMetrics);
        ObservabilityMetricsEndpoint endpoint = new ObservabilityMetricsEndpoint(access, spyMetrics);

        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller, endpoint).build();
        Principal admin = () -> "admin-1";
        Principal student = () -> "student-1";
        Principal leakyErr = () -> "leaky-err";
        Principal boomUser = () -> "boom-user";

        // 1. 非管理员、匿名与异常在触碰 metrics 前失败关闭，且全部附带 Cache-Control: no-store。
        mvc.perform(get("/api/v1/admin/observability/snapshot"))
            .andExpect(status().isOk())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));
        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(student))
            .andExpect(status().isOk())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()));
        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(leakyErr))
            .andExpect(status().isOk())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()))
            .andExpect(content().string(org.hamcrest.Matchers.not(org.hamcrest.Matchers.containsString("leakedToken999"))))
            .andExpect(content().string(org.hamcrest.Matchers.not(org.hamcrest.Matchers.containsString("dbPass123"))));

        mvc.perform(get("/api/v1/admin/observability/metrics"))
            .andExpect(status().isUnauthorized())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));
        mvc.perform(get("/api/v1/admin/observability/metrics").principal(student))
            .andExpect(status().isForbidden())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));
        mvc.perform(get("/api/v1/admin/observability/metrics").principal(boomUser))
            .andExpect(status().isInternalServerError())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));

        // 确认未授权请求从未调用 metrics.snapshot() 或 metrics.renderPrometheus()。
        verify(spyMetrics, never()).snapshot();
        verify(spyMetrics, never()).renderPrometheus();

        // 2. 管理员访问成功并携带 Cache-Control: no-store。
        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(admin))
            .andExpect(status().isOk())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.totalRequests").value(1));
        mvc.perform(get("/api/v1/admin/observability/metrics").principal(admin))
            .andExpect(status().isOk())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(org.hamcrest.Matchers.containsString("campus_http_requests_total")));

        // 3. 缺失 IAccessService 依赖时依然失败关闭（绝不放行或触碰 metrics）。
        ObservabilityMetricsRegistry uncalled = mock(ObservabilityMetricsRegistry.class);
        ObservabilityController brokenController = new ObservabilityController();
        ReflectionTestUtils.setField(brokenController, "metrics", uncalled);
        ObservabilityMetricsEndpoint brokenEndpoint = new ObservabilityMetricsEndpoint(null, uncalled);
        MockMvc brokenMvc = MockMvcBuilders.standaloneSetup(brokenController, brokenEndpoint).build();

        brokenMvc
            .perform(get("/api/v1/admin/observability/snapshot").principal(admin))
            .andExpect(status().isOk())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()));
        brokenMvc
            .perform(get("/api/v1/admin/observability/metrics").principal(admin))
            .andExpect(status().isForbidden())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));
        verifyNoInteractions(uncalled);
    }

    @Test
    @SuppressWarnings("unchecked")
    void displayCacheHandlesNullLoaderInvalidatedWaitersLosingL2AndOversizedOrInvalidUtf8L2Cleanly() throws Exception {
        Map<String, String> fakeRedis = new ConcurrentHashMap<>();
        AtomicBoolean simulateCrossNodeEvictOnLostSet = new AtomicBoolean(false);
        RedissonClient cacheClient = mock(RedissonClient.class);
        when(cacheClient.<String>getBucket(anyString(), eq(StringCodec.INSTANCE))).thenAnswer(inv -> {
            String fullKey = inv.getArgument(0);
            RBucket<String> bucket = mock(RBucket.class);
            when(bucket.get()).thenAnswer(g -> {
                if (fullKey.endsWith(":bad-utf8-throw")) {
                    throw new RuntimeException("invalid utf-8 sequence in redis payload");
                }
                return fakeRedis.get(fullKey);
            });
            when(bucket.delete()).thenAnswer(d -> fakeRedis.remove(fullKey) != null);
            when(bucket.compareAndSet(any(), any())).thenAnswer(c -> {
                String expected = c.getArgument(0);
                String next = c.getArgument(1);
                if (next == null) return fakeRedis.remove(fullKey, expected);
                return fakeRedis.replace(fullKey, expected, next);
            });
            when(bucket.setIfAbsent(anyString(), any(Duration.class))).thenAnswer(s -> {
                if (fullKey.endsWith(":lost-set-key") && simulateCrossNodeEvictOnLostSet.compareAndSet(true, false)) {
                    // 模拟另一实例刚占槽又立即驱逐 L2：本次 setIfAbsent 失败且随后 bucket.get() 为 null，绝不能把落败旧值写进 L1。
                    fakeRedis.remove(fullKey);
                    return false;
                }
                return fakeRedis.putIfAbsent(fullKey, s.getArgument(0)) == null;
            });
            return bucket;
        });

        RedisClients clients = new RedisClients(mock(RedissonClient.class), cacheClient, "cs:test:adv");
        DisplayCache cache = new DisplayCache(providerOf(clients), mapper, Clock.fixed(BASE_TIME, ZoneOffset.UTC), 5_000L, 64);
        TypeReference<String> stringType = new TypeReference<>() {};

        // 1. 普通 read（无空哨兵）当 loader 返回 null 时，不得 NPE 也不得毒化 L1/L2；并发等待方同样干净收到 null。
        CountDownLatch nullEntered = new CountDownLatch(1);
        CountDownLatch nullRelease = new CountDownLatch(1);
        CountDownLatch invEntered = new CountDownLatch(1);
        CountDownLatch invRelease = new CountDownLatch(1);
        CountDownLatch preIntrEntered = new CountDownLatch(1);
        CountDownLatch preIntrRelease = new CountDownLatch(1);
        ExecutorService pool = Executors.newFixedThreadPool(4);
        try {
            Future<String> nullLeader = pool.submit(() ->
                cache.read("null-loader-key", 60, stringType, () -> {
                    nullEntered.countDown();
                    try {
                        assertTrue(nullRelease.await(5, TimeUnit.SECONDS));
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    return null;
                })
            );
            assertTrue(nullEntered.await(5, TimeUnit.SECONDS));
            long beforeNullWait = cache.coalescedWaiters();
            Future<String> nullWaiter = pool.submit(() -> cache.read("null-loader-key", 60, stringType, () -> "unexpected"));
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (cache.coalescedWaiters() <= beforeNullWait && System.nanoTime() < deadline) {
                Thread.sleep(5);
            }
            nullRelease.countDown();
            assertNull(nullLeader.get(5, TimeUnit.SECONDS));
            assertNull(nullWaiter.get(5, TimeUnit.SECONDS));
            assertEquals(0, cache.l1Size(), "非空哨兵模式 null 结果不得写入 L1");
            assertNull(fakeRedis.get("cs:test:adv:display:v1:null-loader-key"), "非空哨兵模式 null 结果不得写入 L2");

            // 2. 等待方已挂起在 inFlight 上，在领队返回前发生 invalidateLocal：等待方必须立刻唤醒回源拿到新值，绝不读到失效前的旧值。
            long beforeInvWait = cache.coalescedWaiters();
            Future<String> staleLeader = pool.submit(() ->
                cache.read("waiter-inv-key", 60, stringType, () -> {
                    invEntered.countDown();
                    try {
                        assertTrue(invRelease.await(5, TimeUnit.SECONDS));
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    return "stale-before-invalidate";
                })
            );
            assertTrue(invEntered.await(5, TimeUnit.SECONDS));
            Future<String> invalidatedWaiter = pool.submit(() -> cache.read("waiter-inv-key", 60, stringType, () -> "fresh-after-invalidate"));
            deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (cache.coalescedWaiters() <= beforeInvWait && System.nanoTime() < deadline) {
                Thread.sleep(5);
            }
            // 领队仍在阻塞中，立即触发 invalidateLocal。
            cache.invalidateLocal("waiter-inv-key");
            // 等待方无需等待过时领队释放，立即返回 fresh-after-invalidate。
            assertEquals("fresh-after-invalidate", invalidatedWaiter.get(5, TimeUnit.SECONDS));
            invRelease.countDown();
            assertEquals("stale-before-invalidate", staleLeader.get(5, TimeUnit.SECONDS));
            assertEquals(0, cache.l1Size(), "失效后的旧领队不得将旧值写入 L1");
            assertNull(fakeRedis.get("cs:test:adv:display:v1:waiter-inv-key"), "失效后的旧领队不得将旧值写入 L2");

            // 3. 预先已处于中断态的等待方：恢复中断标记并降级回源，且绝不破坏领队与其他正常等待方的合流。
            AtomicBoolean preIntrPreserved = new AtomicBoolean(false);
            long beforePreIntr = cache.coalescedWaiters();
            Future<String> healthyLeader = pool.submit(() ->
                cache.read("pre-intr-key", 60, stringType, () -> {
                    preIntrEntered.countDown();
                    try {
                        assertTrue(preIntrRelease.await(5, TimeUnit.SECONDS));
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    return "leader-healthy";
                })
            );
            assertTrue(preIntrEntered.await(5, TimeUnit.SECONDS));
            Future<String> healthyWaiter = pool.submit(() -> cache.read("pre-intr-key", 60, stringType, () -> "should-not-load"));
            deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (cache.coalescedWaiters() <= beforePreIntr && System.nanoTime() < deadline) {
                Thread.sleep(5);
            }
            Thread preInterruptedWaiter = new Thread(() -> {
                Thread.currentThread().interrupt();
                String fallback = cache.read("pre-intr-key", 60, stringType, () -> {
                    preIntrPreserved.set(Thread.currentThread().isInterrupted());
                    return "pre-intr-fallback";
                });
                assertEquals("pre-intr-fallback", fallback);
            });
            preInterruptedWaiter.start();
            preInterruptedWaiter.join(5_000L);
            assertFalse(preInterruptedWaiter.isAlive());
            assertTrue(preIntrPreserved.get(), "预中断等待方离开 awaitFlight 后必须保留中断标记");
            preIntrRelease.countDown();
            assertEquals("leader-healthy", healthyLeader.get(5, TimeUnit.SECONDS));
            assertEquals("leader-healthy", healthyWaiter.get(5, TimeUnit.SECONDS));
            assertEquals(0, cache.inFlightSize());

            // 4. L2 setIfAbsent 落败且对端随即驱逐 L2 时，不得将落败旧值写入 L1。
            cache.clearLocal();
            simulateCrossNodeEvictOnLostSet.set(true);
            assertEquals("lost-v1", cache.read("lost-set-key", 60, stringType, () -> "lost-v1"));
            assertEquals(0, cache.l1Size(), "L2 setIfAbsent 落败后绝不能把落败值写入 L1");

            // 5. L2 含超长负载（>1 MiB）、含原始 NUL/无效 UTF-8 字节或 Redis 解码异常时，自动 CAS 清理并回源修复；
            //    回源本身产出 >1 MiB 超大负载时跳过 L1/L2 写入并正常返回。
            String oversizedL2Key = "cs:test:adv:display:v1:oversized-l2";
            fakeRedis.put(oversizedL2Key, "\"" + "z".repeat(1_200_000) + "\"");
            assertEquals("repaired-small", cache.read("oversized-l2", 60, stringType, () -> "repaired-small"));
            assertEquals("\"repaired-small\"", fakeRedis.get(oversizedL2Key), "超长 L2 毒化负载必须被 CAS 清理并修复");

            String badControlL2Key = "cs:test:adv:display:v1:bad-ctrl-l2";
            fakeRedis.put(badControlL2Key, "\"broken\0\u0007utf8\uFFFD");
            assertEquals("repaired-utf8", cache.read("bad-ctrl-l2", 60, stringType, () -> "repaired-utf8"));
            assertEquals("\"repaired-utf8\"", fakeRedis.get(badControlL2Key));

            assertEquals("codec-fallback", cache.read("bad-utf8-throw", 60, stringType, () -> "codec-fallback"));

            String hugeLoaderVal = "m".repeat(1_200_000);
            cache.clearLocal();
            assertEquals(hugeLoaderVal, cache.read("huge-loader", 60, stringType, () -> hugeLoaderVal));
            assertEquals(0, cache.l1Size(), ">1 MiB 负载不得写入 L1");
            assertNull(fakeRedis.get("cs:test:adv:display:v1:huge-loader"), ">1 MiB 负载不得写入 L2");

            // 6. 并发 clearLocal() 与多路 read() 交错压测：零死锁、零异常、终态槽位归零。
            List<Future<?>> storm = new ArrayList<>();
            for (int t = 0; t < 4; t++) {
                final int tid = t;
                storm.add(
                    pool.submit(() -> {
                        for (int i = 0; i < 40; i++) {
                            String v = cache.read("storm-" + (i % 5), 60, stringType, () -> "v-" + tid);
                            assertNotNull(v);
                            if (i % 7 == 0) {
                                cache.clearLocal();
                            }
                        }
                    })
                );
            }
            for (Future<?> f : storm) {
                f.get(10, TimeUnit.SECONDS);
            }
            cache.clearLocal();
            assertEquals(0, cache.l1Size());
            assertEquals(0, cache.inFlightSize());
        } finally {
            nullRelease.countDown();
            invRelease.countDown();
            preIntrRelease.countDown();
            pool.shutdownNow();
        }
    }

    @Test
    void observabilityBlocksSecretAndCrlfSmugglingAcrossRoutesCountersErrorPayloadsAndBlankPrincipals() throws Exception {
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();

        // 1. 路由路径中的 query/fragment 密钥、URL 编码 Bearer/KV、驼峰密钥、下划线 API Key、URL 编码 CRLF 全部拦截或脱敏。
        assertEquals("/api/v1/categories", ObservabilityMetricsRegistry.normalizePath("/api/v1/categories?token=qsSecret999"));
        assertEquals("/api/v1/categories", ObservabilityMetricsRegistry.normalizePath("/api/v1/categories#token=fragSecret999"));
        assertEquals("/api/v1/debug/{redacted}", ObservabilityMetricsRegistry.normalizePath("/api/v1/debug/Bearer%20encBearer999"));
        assertEquals("/api/v1/debug/{redacted}", ObservabilityMetricsRegistry.normalizePath("/api/v1/debug/Bearer+plusBearer999"));
        assertEquals("/api/v1/debug/{redacted}", ObservabilityMetricsRegistry.normalizePath("/api/v1/debug/password%3DencPass999"));
        assertEquals("/api/v1/debug/{redacted}", ObservabilityMetricsRegistry.normalizePath("/api/v1/debug/token%3DencTok999"));
        assertEquals("/api/v1/debug/{redacted}", ObservabilityMetricsRegistry.normalizePath("/api/v1/debug/accessToken=camelTok999"));
        assertEquals("/api/v1/debug/{redacted}", ObservabilityMetricsRegistry.normalizePath("/api/v1/debug/sk_live_stripeSecret999"));
        assertEquals("/_other", ObservabilityMetricsRegistry.normalizePath("/api/v1/debug/bad%0d%0afake_metric"));
        assertEquals("/_other", ObservabilityMetricsRegistry.normalizePath("/api/v1/debug/bad%00nul"));

        registry.recordHttpRequest("GET", "/api/v1/debug/Bearer%20encBearer999", 200, 1_000_000L);
        registry.recordHttpRequest("GET", "/api/v1/debug/password%3DencPass999", 200, 1_000_000L);
        registry.recordHttpRequest("GET", "/api/v1/categories?token=qsSecret999", 200, 1_000_000L);
        registry.recordHttpRequest("GET", "/api/v1/categories#token=fragSecret999", 200, 1_000_000L);
        registry.recordHttpRequest("GET", "/api/v1/debug/bad%0d%0afake_metric", 400, 1_000_000L);

        // 2. 自定义计数器中的下划线/前缀 API Key、Bearer 变体、JWT 与 CRLF 注入均被拦截或折叠，同时不误伤正常计数器名。
        registry.incrementCounter("task_completed_total", 2L);
        registry.incrementCounter("disk_usage_bytes", 3L);
        registry.incrementCounter("my_sk-prefixedSecret999", 1L);
        registry.incrementCounter("sk_live_stripeSecret999", 1L);
        registry.incrementCounter("Bearer_counterSecret999", 1L);
        registry.incrementCounter("Bearer.counterDotSecret999", 1L);
        registry.incrementCounter("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", 1L);
        registry.incrementCounter("evil\r\nmetric", 1L);
        registry.incrementCounter("?token=counterQsSecret", 1L);
        registry.incrementCounter("password=counterPassSecret", 1L);

        ObservabilityMetricsRegistry.Snapshot snap = registry.snapshot();
        assertEquals(2L, snap.customCounters().get("task_completed_total"));
        assertEquals(3L, snap.customCounters().get("disk_usage_bytes"));
        assertEquals(5L, snap.customCounters().get("__other__"));

        // 3. 逐行校验 Prometheus 0.0.4 协议语法与零密钥/零原始 CR 泄露（与 smoke-wave2-full.py 解析器同构）。
        String prom = registry.renderPrometheus();
        assertFalse(prom.contains("\r"));
        for (String leaked : List.of(
            "encBearer999",
            "encPass999",
            "qsSecret999",
            "fragSecret999",
            "fake_metric",
            "prefixedSecret999",
            "stripeSecret999",
            "counterSecret999",
            "counterDotSecret999",
            "eyJhbGciOiJIUzI1NiJ9",
            "counterQsSecret",
            "counterPassSecret"
        )) {
            assertFalse(prom.contains(leaked), "Prometheus 输出不得泄露敏感值或注入文本: " + leaked);
        }
        java.util.regex.Pattern labelPair = java.util.regex.Pattern.compile("[a-zA-Z_][a-zA-Z0-9_]*=\"(?:\\\\.|[^\"\\\\])*\"");
        java.util.regex.Pattern sampleLine = java.util.regex.Pattern.compile(
            "^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\\{(\\s*(?:" +
                labelPair.pattern() +
                "(?:\\s*,\\s*" +
                labelPair.pattern() +
                ")*\\s*,?\\s*)?)\\})?\\s+([0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$"
        );
        for (String line : prom.split("\n")) {
            if (line.isEmpty() || line.startsWith("# HELP ") || line.startsWith("# TYPE ")) continue;
            assertTrue(sampleLine.matcher(line).matches(), "非法或负值 Prometheus 0.0.4 指标行: " + line);
        }

        // 4. 复杂错误载荷（引号 KV、单引号 JSON、Bearer-绕过、URL 内嵌凭据、CRLF）全部脱敏并剥离控制字符。
        String complexSecret =
            "fail\r\npassword=\"quotedPass123\" {'token':'singleTok123'} password=Bearer-bypassSec123 " +
            "authorization=Basic-bypassBasic123 https://admin:urlSec123@db.local/p?token=urlTok123 " +
            "accessToken=camelSec123\nX-Injected: evil";
        String sanitized = ObservabilityMetricsRegistry.sanitizeText(complexSecret);
        assertFalse(sanitized.contains("\r"));
        assertFalse(sanitized.contains("\n"));
        for (String leaked : List.of("quotedPass123", "singleTok123", "bypassSec123", "bypassBasic123", "urlSec123", "urlTok123", "camelSec123")) {
            assertFalse(sanitized.contains(leaked), "sanitizeText 不得泄露敏感值: " + leaked + " in " + sanitized);
        }

        // 5. 空白 Principal、停用管理员与含 CRLF/秘密的 AppException 在 Controller/Endpoint 均失败关闭且不触碰 metrics。
        IAccessService access = mock(IAccessService.class);
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(access).requireAdmin("disabled-1");
        doThrow(new AppException("A0006", complexSecret)).when(access).requireAdmin("crlf-leaky");

        ObservabilityMetricsRegistry spyMetrics = spy(new ObservabilityMetricsRegistry());
        ObservabilityController controller = new ObservabilityController();
        ReflectionTestUtils.setField(controller, "access", access);
        ReflectionTestUtils.setField(controller, "metrics", spyMetrics);
        ObservabilityMetricsEndpoint endpoint = new ObservabilityMetricsEndpoint(access, spyMetrics);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller, endpoint).build();

        Principal blankPrincipal = () -> "   ";
        Principal disabledPrincipal = () -> "disabled-1";
        Principal crlfLeakyPrincipal = () -> "crlf-leaky";

        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(blankPrincipal))
            .andExpect(status().isOk())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));
        mvc.perform(get("/api/v1/admin/observability/metrics").principal(blankPrincipal))
            .andExpect(status().isUnauthorized())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));
        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(disabledPrincipal))
            .andExpect(status().isOk())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode()));
        mvc.perform(get("/api/v1/admin/observability/metrics").principal(disabledPrincipal))
            .andExpect(status().isForbidden())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));
        String crlfResp = mvc
            .perform(get("/api/v1/admin/observability/snapshot").principal(crlfLeakyPrincipal))
            .andExpect(status().isOk())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()))
            .andReturn()
            .getResponse()
            .getContentAsString();
        assertFalse(crlfResp.contains("\\r"), "错误响应 JSON 不得保留原始 CR 转义: " + crlfResp);
        assertFalse(crlfResp.contains("\\n"), "错误响应 JSON 不得保留原始 LF 转义: " + crlfResp);
        for (String leaked : List.of("quotedPass123", "singleTok123", "bypassSec123", "bypassBasic123", "urlSec123", "urlTok123", "camelSec123")) {
            assertFalse(crlfResp.contains(leaked), "Controller 错误载荷不得泄露敏感值: " + leaked);
        }
        verify(access, never()).requireAdmin("   ");
        verifyNoInteractions(spyMetrics);
    }

    private ObjectProvider<RedisClients> providerOf(RedisClients clients) {
        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", clients);
        return beans.getBeanProvider(RedisClients.class);
    }

    private ObjectProvider<RedisClients> emptyProvider() {
        return new DefaultListableBeanFactory().getBeanProvider(RedisClients.class);
    }
}
