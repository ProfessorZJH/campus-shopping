package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.infrastructure.redis.DisplayCache;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.infrastructure.redis.RedisMemoryWatermarkProbe;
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
    @SuppressWarnings("unchecked")
    void displayCacheHealsCorruptOrOversizedL2AndRejectsInvalidKeysOrNonPositiveTtl() {
        Map<String, String> fakeRedis = new ConcurrentHashMap<>();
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
                Duration ttl = s.getArgument(1);
                assertTrue(ttl != null && !ttl.isNegative() && !ttl.isZero(), "L2 TTL 必须严格为正且不得溢出: " + ttl);
                return fakeRedis.putIfAbsent(fullKey, s.getArgument(0)) == null;
            });
            return bucket;
        });

        RedisClients clients = new RedisClients(cacheClient, "cs:test:l2heal");
        DisplayCache cache = new DisplayCache(providerOf(clients), mapper, Clock.fixed(BASE_TIME, ZoneOffset.UTC));
        TypeReference<Map<String, String>> mapType = new TypeReference<>() {};
        TypeReference<String> stringType = new TypeReference<>() {};

        // 1. 损坏 JSON / JSON literal null / 类型不匹配 / 空白载荷均自动 CAS 删除并回源修复。
        for (String corruptPayload : List.of("{broken-json", "null", "[1,2,3]", "   ")) {
            String key = "heal-" + Math.abs(corruptPayload.hashCode());
            fakeRedis.put("cs:test:l2heal:display:v1:" + key, corruptPayload);
            Map<String, String> repaired = cache.read(key, 60, mapType, () -> Map.of("status", "ok"));
            assertEquals("ok", repaired.get("status"));
            assertEquals("{\"status\":\"ok\"}", fakeRedis.get("cs:test:l2heal:display:v1:" + key));
        }
        assertTrue(cache.failures() >= 4L);

        // 2. 非法键、控制字符键与非正 TTL 安全旁路不写 L2；超大 TTL 安全钳制。
        for (String badKey : List.of("", "   ", "bad key", "bad\r\nkey", "bad\0key", "k".repeat(300))) {
            assertEquals("direct", cache.read(badKey, 60, stringType, () -> "direct"));
            cache.evictAfterCommit(badKey);
        }
        assertEquals("v0", cache.read("zero-ttl", 0, stringType, () -> "v0"));
        assertEquals("v1", cache.read("zero-ttl", -30, stringType, () -> "v1"));
        assertNull(fakeRedis.get("cs:test:l2heal:display:v1:zero-ttl"));
        assertEquals("huge-ok", cache.read("huge-ttl", Integer.MAX_VALUE, stringType, () -> "huge-ok"));

        // 3. 普通 read 返回 null 不写 L2；超大 L2 载荷自动 CAS 修复；超大回源值（>1MiB）跳过 L2 写入。
        assertNull(cache.read("null-loader-key", 60, stringType, () -> null));
        assertNull(fakeRedis.get("cs:test:l2heal:display:v1:null-loader-key"));

        String oversizedKey = "cs:test:l2heal:display:v1:oversized-l2";
        fakeRedis.put(oversizedKey, "\"" + "z".repeat(1_200_000) + "\"");
        assertEquals("repaired-small", cache.read("oversized-l2", 60, stringType, () -> "repaired-small"));
        assertEquals("\"repaired-small\"", fakeRedis.get(oversizedKey));
        assertEquals("codec-fallback", cache.read("bad-utf8-throw", 60, stringType, () -> "codec-fallback"));

        String hugeVal = "m".repeat(1_200_000);
        assertEquals(hugeVal, cache.read("huge-loader", 60, stringType, () -> hugeVal));
        assertNull(fakeRedis.get("cs:test:l2heal:display:v1:huge-loader"));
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

        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller, endpoint)
            .setControllerAdvice(new cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler(new com.fasterxml.jackson.databind.ObjectMapper()))
            .build();
        Principal admin = () -> "admin-1";
        Principal student = () -> "student-1";
        Principal leakyErr = () -> "leaky-err";
        Principal boomUser = () -> "boom-user";

        // 1. 非管理员、匿名与异常在触碰 metrics 前失败关闭，且全部附带 Cache-Control: no-store。
        mvc.perform(get("/api/v1/admin/observability/snapshot"))
            .andExpect(status().isUnauthorized())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));
        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(student))
            .andExpect(status().isForbidden())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()));
        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(leakyErr))
            .andExpect(status().isForbidden())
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
        MockMvc brokenMvc = MockMvcBuilders.standaloneSetup(brokenController, brokenEndpoint)
            .setControllerAdvice(new cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler(new com.fasterxml.jackson.databind.ObjectMapper()))
            .build();

        brokenMvc
            .perform(get("/api/v1/admin/observability/snapshot").principal(admin))
            .andExpect(status().isForbidden())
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
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller, endpoint)
            .setControllerAdvice(new cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler(new com.fasterxml.jackson.databind.ObjectMapper()))
            .build();

        Principal blankPrincipal = () -> "   ";
        Principal disabledPrincipal = () -> "disabled-1";
        Principal crlfLeakyPrincipal = () -> "crlf-leaky";

        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(blankPrincipal))
            .andExpect(status().isUnauthorized())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));
        mvc.perform(get("/api/v1/admin/observability/metrics").principal(blankPrincipal))
            .andExpect(status().isUnauthorized())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));
        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(disabledPrincipal))
            .andExpect(status().isForbidden())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode()));
        mvc.perform(get("/api/v1/admin/observability/metrics").principal(disabledPrincipal))
            .andExpect(status().isForbidden())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));
        String crlfResp = mvc
            .perform(get("/api/v1/admin/observability/snapshot").principal(crlfLeakyPrincipal))
            .andExpect(status().isForbidden())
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

    @Test
    @SuppressWarnings("unchecked")
    void singleRedisMemoryWatermarkCircuitShedsDiscardableCacheWritesAndExposesPrometheusCounter() {
        RedissonClient client = mock(RedissonClient.class);
        AtomicInteger infoCalls = new AtomicInteger();
        AtomicBoolean highMemory = new AtomicBoolean(true);
        var mutableClock = new Clock() {
            private Instant current = BASE_TIME;

            void advanceSeconds(long sec) {
                current = current.plusSeconds(sec);
            }

            @Override
            public ZoneId getZone() {
                return ZoneOffset.UTC;
            }

            @Override
            public Clock withZone(ZoneId zone) {
                return this;
            }

            @Override
            public Instant instant() {
                return current;
            }
        };

        RedisMemoryWatermarkProbe probe = new RedisMemoryWatermarkProbe(0.75d, 10, mutableClock, ignored -> {
            infoCalls.incrementAndGet();
            if (highMemory.get()) {
                return Map.of("used_memory", "200000000", "maxmemory", "256000000"); // 78.125% >= 75%
            }
            return Map.of("used_memory", "100000000", "maxmemory", "256000000"); // 39.06% < 75%
        });

        // 1) >= 75% 触发熔断跳过，且 10s 采样窗口内复用样本不重复调用 INFO memory
        assertTrue(probe.shouldShedWrite(client, "display"));
        assertTrue(probe.shouldShedWrite(client, "hotwords"));
        assertEquals(1, infoCalls.get());
        assertEquals(2L, probe.shedWrites());

        // 2) DisplayCache 在高水位期间正常返回 DB 加载值并跳过 L2 回填，不抛异常
        RBucket<String> bucket = mock(RBucket.class);
        when(client.<String>getBucket(anyString(), eq(StringCodec.INSTANCE))).thenReturn(bucket);
        when(bucket.get()).thenReturn(null);
        RedisClients clients = new RedisClients(client, "cs:test");
        DisplayCache cache = new DisplayCache(providerOf(clients), mapper, mutableClock, probe);
        String loaded = cache.read("home:categories", 60, new TypeReference<>() {}, () -> "fresh-from-mysql");
        assertEquals("fresh-from-mysql", loaded);
        verify(bucket, never()).setIfAbsent(anyString(), any());
        assertEquals(1L, cache.shedWrites());

        // 3) 推进 11s 且水位回落到 39% 后自动恢复 L2 写入
        highMemory.set(false);
        mutableClock.advanceSeconds(11);
        assertFalse(probe.shouldShedWrite(client, "display"));
        assertEquals(2, infoCalls.get());
        String recovered = cache.read("home:categories", 60, new TypeReference<>() {}, () -> "recovered-value");
        assertEquals("recovered-value", recovered);
        verify(bucket, times(1)).setIfAbsent(anyString(), any());

        // 4) maxmemory=0（未配置内存上限）绝不误熔断
        RedisMemoryWatermarkProbe unboundedProbe = new RedisMemoryWatermarkProbe(0.75d, 10, mutableClock, ignored ->
            Map.of("used_memory", "500000000", "maxmemory", "0")
        );
        assertFalse(unboundedProbe.shouldShedWrite(client, "display"));

        // 5) Prometheus 指标暴露 campus_redis_cache_shed
        ICampusRedisPort redisPort = mock(ICampusRedisPort.class);
        when(redisPort.cacheWritesShed()).thenReturn(probe.shedWrites());
        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisPort", redisPort);
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry(null, beans.getBeanProvider(ICampusRedisPort.class), null);
        String prom = registry.renderPrometheus();
        assertTrue(prom.contains("campus_redis_cache_shed"));
    }

    @Test
    void renderPrometheusRetainsCustomCountersUnderRepeatedScrapesAndGcPressure() {
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();
        registry.incrementCounter("valid_events", 5L);
        for (int i = 0; i < 100; i++) {
            registry.incrementCounter("custom_metric_" + i, 1L);
        }
        registry.incrementCounter("sk-secret12345678", 2L);

        for (int round = 0; round < 20; round++) {
            if (round % 5 == 0) {
                System.gc();
            }
            String prom = registry.renderPrometheus();
            assertTrue(
                prom.contains("campus_business_events_total{name=\"__other__\"} 40"),
                "第 " + round + " 轮抓取 __other__ 计数发生 GC WeakReference 丢失: " + prom
            );
            assertTrue(
                prom.contains("campus_business_events_total{name=\"valid_events\"} 5"),
                "第 " + round + " 轮抓取 valid_events 计数丢失"
            );
        }
    }
}
