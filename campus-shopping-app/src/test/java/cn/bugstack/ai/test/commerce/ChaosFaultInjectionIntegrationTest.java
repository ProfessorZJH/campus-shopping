package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeCommandVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeStageVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentScopeVO;
import cn.bugstack.ai.infrastructure.gateway.AgentRuntimeGateway;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.gateway.GatewayCircuitBreaker;
import cn.bugstack.ai.infrastructure.gateway.dto.AiGatewayDTO;
import cn.bugstack.ai.infrastructure.redis.DisplayCache;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsRegistry;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import java.io.IOException;
import java.io.OutputStream;
import java.lang.management.ManagementFactory;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Random;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.LockSupport;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BooleanSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.redisson.api.RBucket;
import org.redisson.api.RLock;
import org.redisson.api.RedissonClient;
import org.slf4j.MDC;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.test.util.ReflectionTestUtils;

/**
 * Wave 3 混沌故障注入与并发韧性回环集成测试套件：
 * 1. 下游 AI 502/503 风暴触发滑动窗口熔断、OPEN 快速拒绝、HALF_OPEN 单探测并发隔离恢复，且零泄露密钥与下游错误正文；
 * 2. 流式 SSE 畸形 JSON 帧、中途 failed 事件、半截断流 TCP 关闭及损坏预览帧忽略恢复，确保不挂起调用方、不泄漏准入许可；
 * 3. DisplayCache 在 Redis L2 瞬时瘫痪下的 16 路冷热键并发冲击单飞合流（防数据库雪崩）及故障恢复后的 L2 回填；
 * 4. ObservabilityMetricsRegistry 高基数动态路径/畸形方法洪峰攻击下的有界路由桶保护、精确 P50/P95/P99 统计与 Prometheus 文本合法性；
 * 5. 多组件多线程混合故障浸泡压测，验证零未捕获异常、零死锁与确定性资源停机清理。
 */
class ChaosFaultInjectionIntegrationTest {

    private static final String SYNTHETIC_SERVICE_KEY = "wave3-chaos-loopback-synthetic-key-20261206";
    private static final String SYNTHETIC_DOWNSTREAM_SECRET_MARKER = "SYNTHETIC_UPSTREAM_INTERNAL_TOKEN_DO_NOT_LEAK_991";
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final Instant BASE_TIME = Instant.parse("2026-12-06T12:00:00Z");
    private static final Pattern PROM_METRIC_LINE = Pattern.compile(
        "^[a-zA-Z_:][a-zA-Z0-9_:]*(\\{[a-zA-Z_][a-zA-Z0-9_]*=\"(?:\\\\.|[^\"\\\\\\r\\n])*\"" +
            "(?:,[a-zA-Z_][a-zA-Z0-9_]*=\"(?:\\\\.|[^\"\\\\\\r\\n])*\")*})?\\s+[-+]?[0-9]+(\\.[0-9]+)?([eE][-+]?[0-9]+)?$"
    );

    private final List<HttpServer> startedServers = new ArrayList<>();
    private final List<ExecutorService> startedExecutors = new ArrayList<>();

    @AfterEach
    void tearDown() {
        MDC.clear();
        for (HttpServer server : startedServers) {
            try {
                server.stop(0);
            } catch (RuntimeException ignored) {}
        }
        startedServers.clear();
        for (ExecutorService executor : startedExecutors) {
            try {
                executor.shutdownNow();
                if (!executor.awaitTermination(3, TimeUnit.SECONDS)) {
                    executor.shutdownNow();
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } catch (RuntimeException ignored) {
            }
        }
        startedExecutors.clear();
    }

    /**
     * 场景 1：下游 AI 502/503 故障风暴 -> 熔断器打开快速失败 -> 注入时钟推进半开单探测并发门控 -> 服务恢复闭合，
     * 并同时验证 AiGatewayService 与 AgentRuntimeGateway 绝不向外泄露服务密钥或下游错误响应正文。
     */
    @Test
    void aiStormTripsCircuitBreakerFastFailsProbesHalfOpenRecoveryAndPreventsSecretLeakage() throws Exception {
        AtomicInteger queryStatus = new AtomicInteger(503);
        AtomicInteger queryStubHits = new AtomicInteger(0);
        AtomicReference<CountDownLatch> halfOpenEntered = new AtomicReference<>();
        AtomicReference<CountDownLatch> halfOpenRelease = new AtomicReference<>();
        AtomicInteger runtimeHits = new AtomicInteger(0);
        AtomicBoolean runtimeRecoverOnRetry = new AtomicBoolean(true);
        AtomicReference<String> stubFailure = new AtomicReference<>();

        HttpServer server = startLoopbackServer("w3-chaos-cb-http");
        server.createContext("/v1/query", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                int hit = queryStubHits.incrementAndGet();
                CountDownLatch entered = halfOpenEntered.getAndSet(null);
                CountDownLatch release = halfOpenRelease.getAndSet(null);
                if (entered != null) {
                    entered.countDown();
                }
                if (release != null) {
                    try {
                        if (!release.await(5, TimeUnit.SECONDS)) {
                            stubFailure.compareAndSet(null, "半开探测释放门闩超时");
                        }
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        stubFailure.compareAndSet(null, "半开探测释放门闩被中断");
                    }
                }
                int configured = queryStatus.get();
                int effectiveStatus = configured == 503 && hit % 2 == 1 ? 502 : configured;
                String payload =
                    effectiveStatus == 200
                        ? "{\"answer\":\"乌龙茶库存充足，可到店自提\",\"mode\":\"LLM\",\"retrievalMode\":\"REMOTE_EMBEDDING\"," +
                          "\"rewrittenQuery\":\"乌龙茶\",\"warning\":null,\"citations\":[],\"recommendations\":[],\"latencyMs\":14}"
                        : "{\"detail\":\"upstream gateway crash secret=" + SYNTHETIC_DOWNSTREAM_SECRET_MARKER + "\"}";
                byte[] bytes = payload.getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                exchange.sendResponseHeaders(effectiveStatus, bytes.length);
                exchange.getResponseBody().write(bytes);
            }
        });
        server.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                int attempt = runtimeHits.incrementAndGet();
                if (runtimeRecoverOnRetry.get() && attempt == 2) {
                    byte[] ok = (
                        "{\"protocolVersion\":\"1.0\",\"runId\":\"run-w3\",\"requestId\":\"req-w3\"," +
                        "\"status\":\"FINAL\",\"continuationId\":\"cont-w3\",\"answer\":\"瞬态恢复成功\"," +
                        "\"evidenceStatus\":\"VERIFIED\",\"usage\":{\"total_tokens\":12},\"durationMs\":19}"
                    ).getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(200, ok.length);
                    exchange.getResponseBody().write(ok);
                    return;
                }
                byte[] err = ("{\"error\":\"bad gateway trace=" + SYNTHETIC_DOWNSTREAM_SECRET_MARKER + "\"}").getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(503, err.length);
                exchange.getResponseBody().write(err);
            }
        });

        TrackingPermitRepository permitRepo = new TrackingPermitRepository(4);
        AiGatewayService gateway = newGateway(server, permitRepo, 8);
        MutableClock clock = new MutableClock(BASE_TIME);
        gateway.configureCircuitBreakers(true, 4, Duration.ofSeconds(30), Duration.ofSeconds(20), Duration.ofSeconds(10), clock);

        AiGatewayDTO.Query queryReq = new AiGatewayDTO.Query("推荐低糖饮品", List.of(), List.of(), List.of(), "低糖饮品", List.of(), List.of());

        // 1. 连续 4 次 502/503 故障风暴触发 query 熔断器由 CLOSED 进入 OPEN。
        for (int i = 1; i <= 4; i++) {
            AppException ex = assertThrows(AppException.class, () -> gateway.query(queryReq));
            assertNoSecretOrBodyLeakage(ex);
            assertEquals(i, queryStubHits.get());
        }
        GatewayCircuitBreaker queryBreaker = gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY);
        assertEquals(CircuitBreaker.State.OPEN, queryBreaker.state());
        assertEquals(1L, queryBreaker.snapshot().openCount());
        assertEquals(0, permitRepo.inFlight(), "下游 502/503 失败后必须立即归还本地 AI 准入许可");

        // 2. OPEN 窗口内连续发起 5 次调用：必须本地快速拒绝，不触碰故障回环桩。
        for (int i = 0; i < 5; i++) {
            AppException ex = assertThrows(AppException.class, () -> gateway.query(queryReq));
            assertNoSecretOrBodyLeakage(ex);
        }
        assertEquals(4, queryStubHits.get(), "OPEN 期间绝不能向故障下游发送网络请求");
        assertEquals(5L, queryBreaker.snapshot().rejectedCount());

        // 3. 推进受控时钟越过 20s 冷却期：首次半开探测仍遇 503 时立即重开熔断。
        clock.advance(Duration.ofSeconds(20));
        AppException reopenEx = assertThrows(AppException.class, () -> gateway.query(queryReq));
        assertNoSecretOrBodyLeakage(reopenEx);
        assertEquals(5, queryStubHits.get());
        assertEquals(CircuitBreaker.State.OPEN, queryBreaker.state());
        assertEquals(2L, queryBreaker.snapshot().openCount());

        // 4. 再次推进时钟并将桩切回 200：使用门闩定格 HALF_OPEN 单探测在途状态，验证并发旁路请求被本地快速拦截，探测完成后闭合熔断器。
        clock.advance(Duration.ofSeconds(20));
        queryStatus.set(200);
        CountDownLatch probeInStub = new CountDownLatch(1);
        CountDownLatch releaseProbe = new CountDownLatch(1);
        halfOpenEntered.set(probeInStub);
        halfOpenRelease.set(releaseProbe);

        ExecutorService pool = newTrackedFixedPool(4, "w3-half-open-worker");
        AiGatewayDTO.Answer probeAnswer;
        try {
            Future<AiGatewayDTO.Answer> probeFuture = pool.submit(() -> gateway.query(queryReq));
            assertTrue(probeInStub.await(5, TimeUnit.SECONDS), "HALF_OPEN 探测请求应进入回环桩");
            assertEquals(CircuitBreaker.State.HALF_OPEN, queryBreaker.state());

            CountDownLatch concurrentGate = new CountDownLatch(1);
            List<Future<AppException>> rejectedFutures = new ArrayList<>();
            for (int i = 0; i < 3; i++) {
                rejectedFutures.add(
                    pool.submit(() -> {
                        assertTrue(concurrentGate.await(5, TimeUnit.SECONDS));
                        return assertThrows(AppException.class, () -> gateway.query(queryReq));
                    })
                );
            }
            concurrentGate.countDown();
            for (Future<AppException> f : rejectedFutures) {
                assertNoSecretOrBodyLeakage(f.get(5, TimeUnit.SECONDS));
            }
            assertEquals(6, queryStubHits.get(), "HALF_OPEN 探测在途期间并发请求不得穿透至下游");
            assertEquals(8L, queryBreaker.snapshot().rejectedCount());

            releaseProbe.countDown();
            probeAnswer = probeFuture.get(5, TimeUnit.SECONDS);
        } finally {
            releaseProbe.countDown();
        }

        assertNull(stubFailure.get(), () -> "回环桩发生异步错误: " + stubFailure.get());
        assertEquals("乌龙茶库存充足，可到店自提", probeAnswer.answer());
        assertEquals(CircuitBreaker.State.CLOSED, queryBreaker.state());
        assertEquals(0, queryBreaker.snapshot().recentFailures());
        assertEquals("乌龙茶库存充足，可到店自提", gateway.query(queryReq).answer());
        assertEquals(7, queryStubHits.get());

        // 5. 验证 AgentRuntimeGateway 对瞬态 503 的单次有界重试恢复，以及持续 503 时的零敏感信息泄露。
        AgentRuntimeGateway runtimeGateway = new AgentRuntimeGateway(
            MAPPER,
            "http://127.0.0.1:" + server.getAddress().getPort(),
            SYNTHETIC_SERVICE_KEY,
            true,
            5,
            providerOfBean("aiPermitRepo", IAiResourceRepository.class, permitRepo)
        );
        AgentRuntimeCommandVO runtimeCmd = sampleRuntimeCommand("run-w3", "req-w3");
        AgentRuntimeResultVO recoveredRuntime = runtimeGateway.run(runtimeCmd);
        assertEquals(AgentRuntimeStatusVO.FINAL, recoveredRuntime.status());
        assertEquals("瞬态恢复成功", recoveredRuntime.answer());
        assertEquals(2, runtimeHits.get(), "首次 503 后应执行一次有界重试并恢复");

        runtimeHits.set(0);
        runtimeRecoverOnRetry.set(false);
        AppException runtimeFailed = assertThrows(AppException.class, () -> runtimeGateway.run(runtimeCmd));
        assertNoSecretOrBodyLeakage(runtimeFailed);
        assertEquals(2, runtimeHits.get(), "持续 503 最多只允许重试 1 次（共 2 次请求），防止重试风暴");
        assertEquals(0, permitRepo.inFlight(), "AgentRuntimeGateway 异常退出后必须释放准入许可");
    }

    /**
     * 场景 2：AI 流式 SSE 畸形 JSON 帧、中途 failed 事件、半截断流 TCP 强关与损坏 proposal_preview 自愈恢复。
     */
    @Test
    void aiTruncatedMalformedAndMidStreamErrorSseChaosNeverHangsAndRecoversCleanly() throws Exception {
        AtomicInteger streamMode = new AtomicInteger(0);
        HttpServer server = startLoopbackServer("w3-chaos-sse-http");
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                int mode = streamMode.get();
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                exchange.getResponseHeaders().set("Cache-Control", "no-cache");
                exchange.sendResponseHeaders(200, 0);
                try (OutputStream out = exchange.getResponseBody()) {
                    switch (mode) {
                        case 1 -> {
                            // 2a. 正常增量后注入畸形非 JSON 数据帧。
                            writeSse(out, "event: started\ndata: {\"mode\":\"STREAMING\"}\n\n");
                            writeSse(out, "event: delta\ndata: {\"text\":\"前半段有效文本，\"}\n\n");
                            writeSse(out, "event: delta\ndata: {malformed-json-payload-without-closing-brace\n\n");
                        }
                        case 2 -> {
                            // 2b. 中途推送 failed 事件帧（携带内部错误诊断串，验证不透传给调用方）。
                            writeSse(out, "event: started\ndata: {\"mode\":\"STREAMING\"}\n\n");
                            writeSse(
                                out,
                                "event: proposal_preview\ndata: {\"recommendations\":[{\"skuId\":\"sku-1\",\"quantity\":1,\"reason\":\"热销\"}]," +
                                    "\"note\":\"初筛\"}\n\n"
                            );
                            writeSse(out, "event: failed\ndata: {\"detail\":\"" + SYNTHETIC_DOWNSTREAM_SECRET_MARKER + "\"}\n\n");
                        }
                        case 3 -> {
                            // 2c. 半截 JSON 帧未结束即直接断开底层 TCP 输出流（模拟远端进程崩溃断连）。
                            writeSse(out, "event: started\ndata: {\"mode\":\"STREAMING\"}\n\n");
                            byte[] truncated = "event: delta\ndata: {\"text\":\"流式传输中途断连".getBytes(StandardCharsets.UTF_8);
                            out.write(truncated);
                            out.flush();
                            exchange.close();
                        }
                        default -> {
                            // 2d. 损坏的 proposal_preview 帧被安全忽略，后续合法预览、增量块与 completed 正常收敛。
                            writeSse(out, "event: started\ndata: {\"mode\":\"STREAMING\"}\n\n");
                            writeSse(out, "event: proposal_preview\ndata: {corrupt-preview-ignored}\n\n");
                            writeSse(
                                out,
                                "event: proposal_preview\ndata: {\"recommendations\":[{\"skuId\":\"sku-milk-01\",\"quantity\":2," +
                                    "\"reason\":\"高钙早餐搭配\"}],\"note\":\"锁定高钙牛奶\"}\n\n"
                            );
                            writeSse(out, "event: progress\ndata: {\"bytes\":64}\n\n");
                            writeSse(out, "event: delta\ndata: {\"text\":\"为您挑选了\"}\n\n");
                            writeSse(out, "event: delta\ndata: {\"text\":\"校园高钙纯牛奶。\"}\n\n");
                            writeSse(
                                out,
                                "event: completed\ndata: {\"answer\":\"为您挑选了校园高钙纯牛奶。\",\"mode\":\"LLM\"," +
                                    "\"retrievalMode\":\"REMOTE_EMBEDDING\",\"rewrittenQuery\":\"高钙纯牛奶\",\"warning\":null," +
                                    "\"citations\":[],\"recommendations\":[{\"skuId\":\"sku-milk-01\",\"quantity\":2,\"reason\":\"高钙早餐搭配\"}]," +
                                    "\"latencyMs\":23}\n\n"
                            );
                        }
                    }
                }
            }
        });

        TrackingPermitRepository permitRepo = new TrackingPermitRepository(2);
        AiGatewayService gateway = newGateway(server, permitRepo, 6);
        MutableClock clock = new MutableClock(BASE_TIME);
        gateway.configureCircuitBreakers(true, 10, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ofSeconds(10), clock);

        AiGatewayDTO.Query streamReq = new AiGatewayDTO.Query("早餐牛奶推荐", List.of(), List.of(), List.of(), "早餐牛奶", List.of(), List.of());

        // 依次触发畸形 JSON、中途 failed、TCP 半截断连：调用方均须确定性快速抛出 AI_UNAVAILABLE，不得挂起或泄漏许可。
        for (int chaosMode : List.of(1, 2, 3)) {
            streamMode.set(chaosMode);
            List<String> partialDeltas = new CopyOnWriteArrayList<>();
            List<AiGatewayDTO.ProposalPreview> partialPreviews = new CopyOnWriteArrayList<>();
            AppException ex = assertThrows(
                AppException.class,
                () -> gateway.queryStream(streamReq, null, partialDeltas::add, partialPreviews::add),
                "SSE 混沌模式 " + chaosMode + " 必须被拦截并转换为 AI_UNAVAILABLE"
            );
            assertNoSecretOrBodyLeakage(ex);
            if (chaosMode == 1) {
                assertEquals(List.of("前半段有效文本，"), partialDeltas, "畸形帧前的合法增量应已真实送达调用方");
            } else if (chaosMode == 2) {
                assertEquals(1, partialPreviews.size(), "failed 事件前的合法预览帧应已送达调用方");
                assertEquals("sku-1", partialPreviews.get(0).recommendations().get(0).skuId());
            }
            assertEquals(0, permitRepo.inFlight(), "SSE 异常流关闭后必须立即释放准入槽位 (mode=" + chaosMode + ")");
        }
        assertEquals(3, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());

        // 切至恢复流（含损坏 preview 自愈）：验证预览、增量拼接与完整答案正常返回，且全部许可槽位完好可用。
        streamMode.set(4);
        List<AiGatewayDTO.ProposalPreview> previews = new CopyOnWriteArrayList<>();
        List<String> deltas = new CopyOnWriteArrayList<>();
        List<Long> progresses = new CopyOnWriteArrayList<>();
        AiGatewayDTO.Answer recovered = gateway.queryStream(streamReq, progresses::add, deltas::add, previews::add);

        assertEquals("为您挑选了校园高钙纯牛奶。", recovered.answer());
        assertEquals("为您挑选了校园高钙纯牛奶。", String.join("", deltas));
        assertEquals(List.of(64L), progresses);
        assertEquals(1, previews.size(), "损坏的预览帧应被忽略，合法预览帧应正常送达");
        assertEquals("sku-milk-01", previews.get(0).recommendations().get(0).skuId());
        assertEquals(0, permitRepo.inFlight());
        assertEquals(2, permitRepo.availablePermits(), "2 个准入许可槽位在经历三次断流故障后必须完整归还");
    }

    /**
     * 场景 3：DisplayCache 在模拟 Redis 瞬时宕机下的 16 线程冷热键并发单飞防击穿、故障计数递增及恢复后 L2 命中验证。
     */
    @Test
    void displayCacheSingleFlightStampedeUnderRedisOutagePreventsDbAvalancheAndRecovers() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        AtomicBoolean redisOutage = new AtomicBoolean(true);
        Map<String, String> backingL2 = new ConcurrentHashMap<>();

        RedissonClient securityClient = fakeRedissonClient(new ConcurrentHashMap<>(), () -> false, () -> false, () -> false);
        RedissonClient cacheClient = fakeRedissonClient(backingL2, redisOutage::get, redisOutage::get, redisOutage::get);

        RedisClients clients = new RedisClients(securityClient, cacheClient, "cs:w3:chaos");
        DisplayCache cache = new DisplayCache(providerOfBean("redisClients", RedisClients.class, clients), MAPPER, clock, 5_000L, 64);

        int threads = 16;
        ExecutorService pool = newTrackedFixedPool(threads, "w3-cache-stampede");
        TypeReference<Map<String, Object>> mapType = new TypeReference<>() {};
        AtomicInteger dbLoads = new AtomicInteger(0);

        // 阶段 A：冷键在 Redis 宕机期间遭遇 16 线程冲击 —— 领队进入回源后放行 15 个并发跟随线程，确定性验证单飞合流。
        CountDownLatch leaderEnteredDb = new CountDownLatch(1);
        CountDownLatch releaseLeaderDb = new CountDownLatch(1);
        CountDownLatch followersStart = new CountDownLatch(1);
        List<Future<Map<String, Object>>> coldFutures = new ArrayList<>(threads);
        try {
            coldFutures.add(
                pool.submit(() ->
                    cache.readWithNullSentinel("catalog:detail:sku-hot-01", 60, mapType, () -> {
                        dbLoads.incrementAndGet();
                        leaderEnteredDb.countDown();
                        awaitLatch(releaseLeaderDb, "等待冷键单飞跟随者汇合");
                        Map<String, Object> snapshot = new LinkedHashMap<>();
                        snapshot.put("skuId", "sku-hot-01");
                        snapshot.put("priceCent", 1290);
                        return snapshot;
                    })
                )
            );
            assertTrue(leaderEnteredDb.await(5, TimeUnit.SECONDS), "单飞领队应进入数据库回源加载器");

            for (int i = 1; i < threads; i++) {
                coldFutures.add(
                    pool.submit(() -> {
                        awaitLatch(followersStart, "并发跟随者起跑门闩");
                        return cache.readWithNullSentinel("catalog:detail:sku-hot-01", 60, mapType, () -> {
                            dbLoads.incrementAndGet();
                            return Map.of("skuId", "unexpected-duplicate-load", "priceCent", -1);
                        });
                    })
                );
            }
            followersStart.countDown();
            awaitSpinUntil(() -> cache.coalescedWaiters() >= threads - 1, Duration.ofSeconds(5), "15 个并发跟随线程应全部进入单飞等待");
            releaseLeaderDb.countDown();

            Set<Map<String, Object>> distinctInstances = Collections.newSetFromMap(new IdentityHashMap<>());
            for (Future<Map<String, Object>> f : coldFutures) {
                Map<String, Object> val = f.get(5, TimeUnit.SECONDS);
                assertEquals("sku-hot-01", val.get("skuId"));
                assertEquals(1290, val.get("priceCent"));
                distinctInstances.add(val);
            }
            assertEquals(1, dbLoads.get(), "Redis 故障下 16 并发冷读必须单飞合流为严格 1 次 DB 回源");
            assertEquals(15L, cache.coalescedWaiters());
            assertTrue(cache.failures() >= 16L, "每次 Redis 读异常均应计入降级失败指标，实际=" + cache.failures());
            assertEquals(threads, distinctInstances.size(), "每个调用方必须收到防御性反序列化独立副本");
        } finally {
            releaseLeaderDb.countDown();
            followersStart.countDown();
        }

        // 阶段 B：热键在微 TTL 窗口内再次遭遇 16 线程并发读取 —— 100% 命中进程内 L1，零 Redis 调用、零 DB 回源。
        long failuresBeforeHotL1 = cache.failures();
        CyclicBarrier hotBarrier = new CyclicBarrier(threads);
        List<Future<Map<String, Object>>> hotFutures = new ArrayList<>(threads);
        for (int i = 0; i < threads; i++) {
            hotFutures.add(
                pool.submit(() -> {
                    hotBarrier.await(5, TimeUnit.SECONDS);
                    return cache.readWithNullSentinel("catalog:detail:sku-hot-01", 60, mapType, () -> {
                        dbLoads.incrementAndGet();
                        return Map.of("skuId", "unexpected");
                    });
                })
            );
        }
        for (Future<Map<String, Object>> f : hotFutures) {
            assertEquals("sku-hot-01", f.get(5, TimeUnit.SECONDS).get("skuId"));
        }
        assertEquals(1, dbLoads.get(), "L1 有效期内热键并发读不得触发 DB 回源");
        assertEquals(16L, cache.l1Hits());
        assertEquals(failuresBeforeHotL1, cache.failures(), "命中 L1 时不应产生额外 Redis 故障调用");

        // 阶段 C：推进时钟使热键 L1 过期，同时模拟 Redis 仍在故障，再次验证 16 并发过期重刷仅触发 1 次 DB 回源。
        clock.advance(Duration.ofSeconds(6));
        CountDownLatch refreshEntered = new CountDownLatch(1);
        CountDownLatch releaseRefresh = new CountDownLatch(1);
        CountDownLatch refreshFollowers = new CountDownLatch(1);
        List<Future<Map<String, Object>>> refreshFutures = new ArrayList<>(threads);
        try {
            refreshFutures.add(
                pool.submit(() ->
                    cache.readWithNullSentinel("catalog:detail:sku-hot-01", 60, mapType, () -> {
                        dbLoads.incrementAndGet();
                        refreshEntered.countDown();
                        awaitLatch(releaseRefresh, "等待热键过期重刷单飞合流");
                        return Map.of("skuId", "sku-hot-01", "priceCent", 1190);
                    })
                )
            );
            assertTrue(refreshEntered.await(5, TimeUnit.SECONDS));
            for (int i = 1; i < threads; i++) {
                refreshFutures.add(
                    pool.submit(() -> {
                        awaitLatch(refreshFollowers, "热键重刷跟随门闩");
                        return cache.readWithNullSentinel("catalog:detail:sku-hot-01", 60, mapType, () -> {
                            dbLoads.incrementAndGet();
                            return Map.of("skuId", "unexpected");
                        });
                    })
                );
            }
            refreshFollowers.countDown();
            awaitSpinUntil(() -> cache.coalescedWaiters() >= 30L, Duration.ofSeconds(5), "第二轮 15 个跟随者应全部汇合");
            releaseRefresh.countDown();
            for (Future<Map<String, Object>> f : refreshFutures) {
                assertEquals(1190, f.get(5, TimeUnit.SECONDS).get("priceCent"));
            }
            assertEquals(2, dbLoads.get(), "两轮共 48 次高并发请求仅允许产生 2 次真实 DB 回源");
        } finally {
            releaseRefresh.countDown();
            refreshFollowers.countDown();
        }

        // 阶段 D：Redis 恢复在线后，L1 过期回源写入 L2，再下一次 L1 过期直接命中 L2 Redis。
        redisOutage.set(false);
        clock.advance(Duration.ofSeconds(6));
        Map<String, Object> repopulated = cache.readWithNullSentinel("catalog:detail:sku-hot-01", 60, mapType, () -> {
            dbLoads.incrementAndGet();
            return Map.of("skuId", "sku-hot-01", "priceCent", 1090);
        });
        assertEquals(1090, repopulated.get("priceCent"));
        assertEquals(3, dbLoads.get());
        assertTrue(backingL2.containsKey("cs:w3:chaos:display:v1:catalog:detail:sku-hot-01"), "Redis 恢复后应回填 L2 键");

        clock.advance(Duration.ofSeconds(6));
        Map<String, Object> fromL2 = cache.readWithNullSentinel("catalog:detail:sku-hot-01", 60, mapType, () -> {
            dbLoads.incrementAndGet();
            return Map.of("skuId", "should-not-load");
        });
        assertEquals(1090, fromL2.get("priceCent"));
        assertEquals(3, dbLoads.get(), "命中健康 L2 时不得再访问数据库");
        assertEquals(1L, cache.l2Hits());
    }

    /**
     * 场景 4：ObservabilityMetricsRegistry 500+ 随机高基数动态路径与畸形 HTTP 方法洪峰攻击、精确 P50/P95/P99 延迟分位及 Prometheus 协议校验。
     */
    @Test
    void observabilityHighCardinalityAttackPreservesBoundedBucketsExactPercentilesAndValidPrometheus() {
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();

        // 1. 先向核心规范路由注入 100 个确定性单调耗时样本（1ms..100ms），验证动态实体 ID 折叠与精确分位数计算。
        for (int i = 1; i <= 100; i++) {
            int status = i <= 95 ? 200 : i <= 98 ? 404 : 503;
            long nanos = i * 1_000_000L;
            registry.recordHttpRequest("GET", "/api/v1/products/" + i + "?from=chaos", status, nanos);
        }

        // 2. 注入 500 个高基数随机路径 + 畸形方法/控制字符/超深超长路径攻击样本。
        Random rng = new Random(20261206L);
        String[] adversarialMethods = { "GET", "POST", "DELETE", "INVALID_METHOD", "HACK\r\nINJECT:1", "   ", "PROPFIND", "get" };
        for (int i = 0; i < 500; i++) {
            String rawMethod = adversarialMethods[i % adversarialMethods.length];
            String rawPath;
            if (i < 220) {
                // 非白名单随机静态前缀路径，迫使路由桶达到上限并溢出至 /_other。
                rawPath = "/unbounded-attack-" + i + "/leaf-" + rng.nextInt(1_000_000);
            } else if (i < 360) {
                // 实体父级下的随机 UUID 与长令牌，应被折叠进 /api/v1/orders/{id}。
                rawPath = "/api/v1/orders/" + new UUID(rng.nextLong(), rng.nextLong()) + ";jsessionid=evil" + i;
            } else if (i < 430) {
                // 控制字符与换行注入路径，必须直接路由至 /_other 且绝不污染 Prometheus 标签。
                rawPath = "/api/v1/evil\r\n# TYPE fake counter\nfake_metric 1/" + i;
            } else if (i < 470) {
                // 超过 12 层深度的路径。
                rawPath = "/s1/s2/s3/s4/s5/s6/s7/s8/s9/s10/s11/s12/s13/" + i;
            } else {
                // 超过 512 字节的超长路径。
                rawPath = "/api/v1/" + "x".repeat(600) + "/" + i;
            }
            int status = i % 10 == 0 ? 502 : i % 5 == 0 ? 429 : 200;
            registry.recordHttpRequest(rawMethod, rawPath, status, 2_500_000L);
        }

        // 3. 注入超出上限与含非法字符的自定义业务计数器，验证 64 上限与白名单过滤。
        registry.incrementCounter("illegal counter name!", 5L);
        registry.incrementCounter("illegal\ncounter", 5L);
        for (int i = 0; i < 90; i++) {
            registry.incrementCounter(String.format("chaos_event_%03d", i), 1L);
        }

        ObservabilityMetricsRegistry.Snapshot snap = registry.snapshot();
        assertEquals(600L, snap.totalRequests(), "总请求计数不得因高基数溢出而丢失样本");
        assertTrue(snap.routes().size() <= 128, "路由桶总数必须严格受限于 MAX_ROUTE_BUCKETS(128)，实际=" + snap.routes().size());
        assertEquals(64, snap.customCounters().size(), "自定义计数器数量必须严格受限于 MAX_CUSTOM_COUNTERS(64)");

        ObservabilityMetricsRegistry.RouteSnapshot productBucket = snap
            .routes()
            .stream()
            .filter(r -> "GET".equals(r.method()) && "/api/v1/products/{id}".equals(r.route()))
            .findFirst()
            .orElseThrow(() -> new AssertionError("未找到归一化路由 GET /api/v1/products/{id}"));
        assertEquals(100L, productBucket.count());
        assertEquals(95L, productBucket.status2xx());
        assertEquals(3L, productBucket.status4xx());
        assertEquals(2L, productBucket.status5xx());
        assertEquals(50.0, productBucket.p50LatencyMs(), 0.001);
        assertEquals(95.0, productBucket.p95LatencyMs(), 0.001);
        assertEquals(99.0, productBucket.p99LatencyMs(), 0.001);
        assertEquals(100.0, productBucket.maxLatencyMs(), 0.001);

        boolean hasOverflowRoute = snap
            .routes()
            .stream()
            .anyMatch(r -> "/_other".equals(r.route()));
        boolean hasOtherMethod = snap
            .routes()
            .stream()
            .anyMatch(r -> "OTHER".equals(r.method()));
        assertTrue(hasOverflowRoute, "高基数溢出流量必须归入 /_other 保护桶");
        assertTrue(hasOtherMethod, "未知或畸形 HTTP 方法必须归入 OTHER 方法桶");

        // 4. 逐行严格校验 Prometheus 0.0.4 暴露文本语法，确保零标签注入、零 NaN/空行损坏。
        String promText = registry.renderPrometheus();
        assertFalse(promText.contains("fake_metric"), "控制字符攻击路径绝不能注入伪造 Prometheus 指标行");
        String[] lines = promText.split("\n");
        assertTrue(lines.length >= 20);
        for (String line : lines) {
            if (line.isEmpty()) {
                continue;
            }
            assertTrue(line.indexOf('\r') < 0, "Prometheus 文本行不得含裸 CR 字符: " + line);
            if (line.startsWith("# HELP ") || line.startsWith("# TYPE ")) {
                continue;
            }
            Matcher matcher = PROM_METRIC_LINE.matcher(line);
            assertTrue(matcher.matches(), "Prometheus 指标行语法非法: " + line);
        }
    }

    /**
     * 场景 5：多线程跨组件混合故障浸泡（AI HTTP/SSE 间歇故障 + Redis 抖动缓存读写失效 + 可观测性并发抓取），
     * 验证零未捕获异常、零死锁、在途计数归零及线程池/回环服务干净停机。
     */
    @Test
    void concurrentMultiThreadFaultSoakProducesZeroUncaughtExceptionsZeroDeadlocksAndCleanShutdown() throws Exception {
        AtomicInteger stubSeq = new AtomicInteger(0);
        HttpServer server = startLoopbackServer("w3-chaos-soak-http");
        server.createContext("/v1/recall", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                int seq = stubSeq.incrementAndGet();
                if (seq % 3 == 0) {
                    byte[] err = ("{\"detail\":\"" + SYNTHETIC_DOWNSTREAM_SECRET_MARKER + "\"}").getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(503, err.length);
                    exchange.getResponseBody().write(err);
                    return;
                }
                byte[] ok = "{\"query\":\"饮品\",\"terms\":[\"乌龙茶\",\"美式\"]}".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, ok.length);
                exchange.getResponseBody().write(ok);
            }
        });
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                int seq = stubSeq.incrementAndGet();
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                exchange.sendResponseHeaders(200, 0);
                try (OutputStream out = exchange.getResponseBody()) {
                    writeSse(out, "event: started\ndata: {\"mode\":\"STREAMING\"}\n\n");
                    if (seq % 4 == 0) {
                        writeSse(out, "event: failed\ndata: {\"detail\":\"transient abort\"}\n\n");
                        return;
                    }
                    writeSse(out, "event: delta\ndata: {\"text\":\"浸泡测试正常响应\"}\n\n");
                    writeSse(
                        out,
                        "event: completed\ndata: {\"answer\":\"浸泡测试正常响应\",\"mode\":\"LLM\"," +
                            "\"retrievalMode\":\"REMOTE_EMBEDDING\",\"rewrittenQuery\":\"饮品\",\"warning\":null," +
                            "\"citations\":[],\"recommendations\":[],\"latencyMs\":5}\n\n"
                    );
                }
            }
        });

        TrackingPermitRepository permitRepo = new TrackingPermitRepository(8);
        AiGatewayService gateway = newGateway(server, permitRepo, 8);
        MutableClock clock = new MutableClock(BASE_TIME);
        // 设定较高熔断阈值，使浸泡压测持续覆盖真实回环网络成功与间歇故障混合交互。
        gateway.configureCircuitBreakers(true, 500, Duration.ofSeconds(60), Duration.ofSeconds(5), Duration.ofSeconds(10), clock);

        AtomicInteger redisOpSeq = new AtomicInteger(0);
        Map<String, String> flakyL2 = new ConcurrentHashMap<>();
        RedissonClient securityClient = fakeRedissonClient(new ConcurrentHashMap<>(), () -> false, () -> false, () -> false);
        RedissonClient cacheClient = fakeRedissonClient(
            flakyL2,
            () -> redisOpSeq.incrementAndGet() % 3 == 0,
            () -> redisOpSeq.incrementAndGet() % 4 == 0,
            () -> false
        );

        DisplayCache cache = new DisplayCache(
            providerOfBean("flakyRedis", RedisClients.class, new RedisClients(securityClient, cacheClient, "cs:w3:soak")),
            MAPPER,
            clock,
            2_000L,
            32
        );
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();

        int workerCount = 12;
        int opsPerWorker = 40;
        List<Throwable> uncaught = new CopyOnWriteArrayList<>();
        List<Throwable> unexpectedErrors = new CopyOnWriteArrayList<>();
        AtomicInteger threadIndex = new AtomicInteger(0);
        ExecutorService soakPool = Executors.newFixedThreadPool(workerCount, runnable -> {
            Thread t = new Thread(runnable, "w3-soak-worker-" + threadIndex.incrementAndGet());
            t.setDaemon(true);
            t.setUncaughtExceptionHandler((thr, ex) -> uncaught.add(ex));
            return t;
        });
        startedExecutors.add(soakPool);

        CyclicBarrier startBarrier = new CyclicBarrier(workerCount);
        TypeReference<String> strType = new TypeReference<>() {};
        AiGatewayDTO.RecallRequest recallReq = new AiGatewayDTO.RecallRequest("饮品", List.of());
        AiGatewayDTO.Query streamReq = new AiGatewayDTO.Query("饮品", List.of(), List.of(), List.of(), "饮品", List.of(), List.of());

        AtomicInteger aiSuccessCount = new AtomicInteger(0);
        AtomicInteger aiFaultCount = new AtomicInteger(0);
        AtomicInteger cacheReadCount = new AtomicInteger(0);
        List<Future<?>> futures = new ArrayList<>(workerCount);
        for (int w = 0; w < workerCount; w++) {
            final int workerId = w;
            futures.add(
                soakPool.submit(() -> {
                    try {
                        startBarrier.await(5, TimeUnit.SECONDS);
                        for (int step = 0; step < opsPerWorker; step++) {
                            registry.onRequestStart();
                            int observedStatus = 200;
                            long startedNs = System.nanoTime();
                            try {
                                int action = (workerId + step) % 4;
                                if (action == 0) {
                                    try {
                                        AiGatewayDTO.RecallResponse res = gateway.recall(recallReq);
                                        assertEquals("饮品", res.query());
                                        aiSuccessCount.incrementAndGet();
                                    } catch (AppException ex) {
                                        observedStatus = 503;
                                        assertNoSecretOrBodyLeakage(ex);
                                        aiFaultCount.incrementAndGet();
                                    }
                                } else if (action == 1) {
                                    try {
                                        AiGatewayDTO.Answer ans = gateway.queryStream(streamReq, null);
                                        assertEquals("浸泡测试正常响应", ans.answer());
                                        aiSuccessCount.incrementAndGet();
                                    } catch (AppException ex) {
                                        observedStatus = 503;
                                        assertNoSecretOrBodyLeakage(ex);
                                        aiFaultCount.incrementAndGet();
                                    }
                                } else if (action == 2) {
                                    String cacheKey = "soak:key:" + (step % 6);
                                    String val = cache.readWithNullSentinel(cacheKey, 30, strType, () -> "val-" + cacheKey);
                                    assertEquals("val-" + cacheKey, val);
                                    cacheReadCount.incrementAndGet();
                                    if (step % 7 == 0) {
                                        cache.evictAfterCommit(cacheKey);
                                    }
                                } else {
                                    clock.advance(Duration.ofMillis(250));
                                    String prom = registry.renderPrometheus();
                                    assertTrue(prom.contains("campus_http_requests_total"));
                                }
                            } finally {
                                registry.recordHttpRequest("POST", "/api/v1/soak/op/" + step, observedStatus, System.nanoTime() - startedNs);
                                registry.onRequestEnd();
                            }
                        }
                    } catch (Throwable t) {
                        unexpectedErrors.add(t);
                    }
                })
            );
        }

        for (Future<?> f : futures) {
            f.get(20, TimeUnit.SECONDS);
        }

        long[] deadlocked = ManagementFactory.getThreadMXBean().findDeadlockedThreads();
        assertNull(deadlocked, "多线程混合故障浸泡期间不得出现任何 JVM 死锁线程");
        assertTrue(uncaught.isEmpty(), () -> "存在未捕获线程异常: " + uncaught);
        assertTrue(unexpectedErrors.isEmpty(), () -> "存在非预期执行异常: " + unexpectedErrors);
        assertTrue(aiSuccessCount.get() > 0, "浸泡压测必须真实命中健康 AI 响应路径");
        assertTrue(aiFaultCount.get() > 0, "浸泡压测必须真实命中注入的 AI 503/断流故障路径");
        assertTrue(cacheReadCount.get() > 0 && cache.failures() > 0, "浸泡压测必须真实经历抖动 Redis 读写故障");
        assertEquals(0L, registry.snapshot().inFlightRequests(), "全部浸泡任务完成后在途请求计数必须精确归零");
        assertEquals((long) workerCount * opsPerWorker, registry.snapshot().totalRequests());
        assertEquals(0, permitRepo.inFlight(), "全部 AI 准入许可在混合故障后必须归零无泄漏");

        soakPool.shutdown();
        assertTrue(soakPool.awaitTermination(5, TimeUnit.SECONDS), "浸泡工作线程池必须在超时内干净停机");
    }

    private HttpServer startLoopbackServer(String threadPrefix) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        AtomicInteger seq = new AtomicInteger(0);
        ExecutorService executor = Executors.newCachedThreadPool(runnable -> {
            Thread t = new Thread(runnable, threadPrefix + "-" + seq.incrementAndGet());
            t.setDaemon(true);
            return t;
        });
        startedExecutors.add(executor);
        startedServers.add(server);
        server.setExecutor(executor);
        server.start();
        return server;
    }

    private ExecutorService newTrackedFixedPool(int threads, String prefix) {
        AtomicInteger seq = new AtomicInteger(0);
        ExecutorService pool = Executors.newFixedThreadPool(threads, runnable -> {
            Thread t = new Thread(runnable, prefix + "-" + seq.incrementAndGet());
            t.setDaemon(true);
            return t;
        });
        startedExecutors.add(pool);
        return pool;
    }

    private static AiGatewayService newGateway(HttpServer server, IAiResourceRepository permitRepo, int timeoutSeconds) {
        AiGatewayService gateway = new AiGatewayService();
        ReflectionTestUtils.setField(gateway, "resources", permitRepo);
        ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:" + server.getAddress().getPort());
        ReflectionTestUtils.setField(gateway, "key", SYNTHETIC_SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "timeoutSeconds", timeoutSeconds);
        ReflectionTestUtils.setField(gateway, "mapper", MAPPER);
        return gateway;
    }

    private static <T> ObjectProvider<T> providerOfBean(String name, Class<T> type, T instance) {
        DefaultListableBeanFactory factory = new DefaultListableBeanFactory();
        factory.registerSingleton(name, instance);
        return factory.getBeanProvider(type);
    }

    private static AgentRuntimeCommandVO sampleRuntimeCommand(String runId, String requestId) {
        return new AgentRuntimeCommandVO(
            runId,
            requestId,
            "cap-token-wave3",
            AgentRuntimeStageVO.START,
            "推荐无糖乌龙茶",
            new AgentScopeVO(
                "user-w3",
                AgentScopeVO.CONSUMER,
                null,
                Set.of(),
                Set.of(AgentScopeVO.PRODUCT_SEARCH_PERMISSION),
                "conv-w3",
                "turn-w3",
                BASE_TIME.plusSeconds(600)
            ),
            Set.of("search_products"),
            null,
            List.of()
        );
    }

    private static void assertNoSecretOrBodyLeakage(AppException ex) {
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), ex.getCode());
        String info = ex.getInfo() == null ? "" : ex.getInfo();
        String message = ex.getMessage() == null ? "" : ex.getMessage();
        assertFalse(info.contains(SYNTHETIC_SERVICE_KEY) || message.contains(SYNTHETIC_SERVICE_KEY), "异常信息绝不得泄露 AI 服务密钥");
        assertFalse(
            info.contains(SYNTHETIC_DOWNSTREAM_SECRET_MARKER) || message.contains(SYNTHETIC_DOWNSTREAM_SECRET_MARKER),
            "异常信息绝不得透传下游内部错误响应正文"
        );
    }

    private static void writeSse(OutputStream out, String frame) throws IOException {
        out.write(frame.getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private static void awaitLatch(CountDownLatch latch, String description) {
        try {
            assertTrue(latch.await(5, TimeUnit.SECONDS), "门闩等待超时: " + description);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            fail("门闩等待被中断: " + description);
        }
    }

    private static void awaitSpinUntil(BooleanSupplier predicate, Duration timeout, String description) {
        long deadline = System.nanoTime() + timeout.toNanos();
        while (!predicate.getAsBoolean()) {
            if (System.nanoTime() >= deadline) {
                fail("条件未在预算时间内达成: " + description);
            }
            LockSupport.parkNanos(500_000L);
        }
    }

    /** 线程安全内存版 RedissonClient 故障注入代理：彻底避免多线程下并发调用 Mockito mock/when 引发的竞争与不稳定。 */
    private static RedissonClient fakeRedissonClient(
        Map<String, String> backingL2,
        BooleanSupplier failRead,
        BooleanSupplier failWrite,
        BooleanSupplier failLock
    ) {
        ConcurrentHashMap<String, ReentrantLock> locks = new ConcurrentHashMap<>();
        ClassLoader cl = RedissonClient.class.getClassLoader();
        return (RedissonClient) Proxy.newProxyInstance(cl, new Class<?>[] { RedissonClient.class }, (proxy, method, args) -> {
            String name = method.getName();
            if ("getBucket".equals(name) && args != null && args.length >= 1) {
                String fullKey = String.valueOf(args[0]);
                return fakeBucketProxy(cl, fullKey, backingL2, failRead, failWrite);
            }
            if ("getLock".equals(name) && args != null && args.length >= 1) {
                String lockKey = String.valueOf(args[0]);
                ReentrantLock reentrant = locks.computeIfAbsent(lockKey, k -> new ReentrantLock());
                return fakeLockProxy(cl, reentrant, failLock);
            }
            if ("toString".equals(name)) return "FakeChaosRedissonClient";
            if ("hashCode".equals(name)) return System.identityHashCode(proxy);
            if ("equals".equals(name)) return proxy == args[0];
            throw new UnsupportedOperationException("Unsupported RedissonClient method in chaos test: " + name);
        });
    }

    private static RBucket<String> fakeBucketProxy(
        ClassLoader cl,
        String fullKey,
        Map<String, String> backingL2,
        BooleanSupplier failRead,
        BooleanSupplier failWrite
    ) {
        @SuppressWarnings("unchecked")
        RBucket<String> bucket = (RBucket<String>) Proxy.newProxyInstance(cl, new Class<?>[] { RBucket.class }, (proxy, method, args) -> {
            String name = method.getName();
            if ("get".equals(name)) {
                if (failRead.getAsBoolean()) {
                    throw new RuntimeException("simulated redis socket timeout");
                }
                return backingL2.get(fullKey);
            }
            if ("setIfAbsent".equals(name) && args != null && args.length >= 1) {
                if (failWrite.getAsBoolean()) {
                    throw new RuntimeException("simulated redis write timeout");
                }
                return backingL2.putIfAbsent(fullKey, String.valueOf(args[0])) == null;
            }
            if ("compareAndSet".equals(name) && args != null && args.length == 2) {
                if (failWrite.getAsBoolean()) {
                    throw new RuntimeException("simulated redis cas timeout");
                }
                String expect = (String) args[0];
                String update = (String) args[1];
                if (update == null) {
                    return backingL2.remove(fullKey, expect);
                }
                return expect == null ? backingL2.putIfAbsent(fullKey, update) == null : backingL2.replace(fullKey, expect, update);
            }
            if ("delete".equals(name)) {
                if (failWrite.getAsBoolean()) {
                    throw new RuntimeException("simulated redis delete timeout");
                }
                return backingL2.remove(fullKey) != null;
            }
            if ("toString".equals(name)) return "FakeRBucket[" + fullKey + "]";
            if ("hashCode".equals(name)) return Objects.hashCode(fullKey);
            if ("equals".equals(name)) return proxy == args[0];
            throw new UnsupportedOperationException("Unsupported RBucket method in chaos test: " + name);
        });
        return bucket;
    }

    private static RLock fakeLockProxy(ClassLoader cl, ReentrantLock reentrant, BooleanSupplier failLock) {
        return (RLock) Proxy.newProxyInstance(cl, new Class<?>[] { RLock.class }, (proxy, method, args) -> {
            String name = method.getName();
            if ("tryLock".equals(name) && args != null && args.length == 3) {
                if (failLock.getAsBoolean()) {
                    throw new RuntimeException("simulated redis lock failure");
                }
                long waitTime = ((Number) args[0]).longValue();
                TimeUnit unit = (TimeUnit) args[2];
                return reentrant.tryLock(waitTime, unit);
            }
            if ("isHeldByCurrentThread".equals(name)) {
                return reentrant.isHeldByCurrentThread();
            }
            if ("unlock".equals(name)) {
                if (reentrant.isHeldByCurrentThread()) {
                    reentrant.unlock();
                }
                return null;
            }
            if ("toString".equals(name)) return "FakeRLock";
            if ("hashCode".equals(name)) return System.identityHashCode(proxy);
            if ("equals".equals(name)) return proxy == args[0];
            throw new UnsupportedOperationException("Unsupported RLock method in chaos test: " + name);
        });
    }

    /** 精确追踪并发准入许可借出与归还，确保任何断流/熔断异常不泄漏执行槽位。 */
    private static final class TrackingPermitRepository implements IAiResourceRepository {

        private final Semaphore semaphore;
        private final AtomicInteger inFlight = new AtomicInteger(0);

        private TrackingPermitRepository(int maxPermits) {
            this.semaphore = new Semaphore(maxPermits);
        }

        @Override
        public Permit acquire() {
            if (!semaphore.tryAcquire()) {
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            inFlight.incrementAndGet();
            AtomicBoolean released = new AtomicBoolean(false);
            return () -> {
                if (released.compareAndSet(false, true)) {
                    inFlight.decrementAndGet();
                    semaphore.release();
                }
            };
        }

        @Override
        public String productSyncCursor() {
            return "";
        }

        @Override
        public void saveProductSyncCursor(String cursor) {}

        @Override
        public boolean coordinateProductSync(Runnable task) {
            task.run();
            return true;
        }

        int inFlight() {
            return inFlight.get();
        }

        int availablePermits() {
            return semaphore.availablePermits();
        }
    }

    /** 确定性可变时钟，无需 Thread.sleep 即可精确跨越熔断冷却窗口与缓存微 TTL。 */
    private static final class MutableClock extends Clock {

        private final AtomicReference<Instant> current;

        private MutableClock(Instant initial) {
            this.current = new AtomicReference<>(initial);
        }

        void advance(Duration delta) {
            current.updateAndGet(now -> now.plus(delta));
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
            return current.get();
        }
    }
}
