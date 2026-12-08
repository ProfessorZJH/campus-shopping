package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.api.dto.ChatRequestDTO;
import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.IProposalConfirmationCase;
import cn.bugstack.ai.cases.shoppingai.IShoppingAiCase;
import cn.bugstack.ai.cases.shoppingai.impl.CandidateResolver;
import cn.bugstack.ai.cases.shoppingai.impl.ShoppingAiCaseImpl;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.domain.catalog.adapter.port.IProductImageMediaPort;
import cn.bugstack.ai.domain.catalog.adapter.repository.ICatalogQueryRepository;
import cn.bugstack.ai.domain.catalog.adapter.repository.ICatalogRepository;
import cn.bugstack.ai.domain.catalog.adapter.repository.IProductImageRepository;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogCandidateQuery;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.catalog.service.impl.CatalogServiceImpl;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.infrastructure.adapter.repository.AiResourceRepository;
import cn.bugstack.ai.infrastructure.adapter.repository.CatalogQueryRepository;
import cn.bugstack.ai.infrastructure.config.ProductImageStorageProperties;
import cn.bugstack.ai.infrastructure.dao.ICatalogQueryDao;
import cn.bugstack.ai.infrastructure.dao.po.ProductPO;
import cn.bugstack.ai.infrastructure.dao.po.SkuPO;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.gateway.GatewayCircuitBreaker;
import cn.bugstack.ai.infrastructure.gateway.QiniuObjectGateway;
import cn.bugstack.ai.infrastructure.gateway.dto.AiGatewayDTO;
import cn.bugstack.ai.infrastructure.redis.CampusRedisHub;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.AiStreamEndpoint;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.qiniu.storage.BucketManager;
import com.qiniu.storage.UploadManager;
import com.sun.net.httpserver.HttpServer;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.Principal;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import java.util.function.LongConsumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.redisson.api.RBatch;
import org.redisson.api.RFuture;
import org.redisson.api.RScoredSortedSet;
import org.redisson.api.RScoredSortedSetAsync;
import org.redisson.api.RTopic;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.redisson.client.protocol.ScoredEntry;
import org.slf4j.MDC;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/** Java 核心并发、熔断韧性、SSE 优雅停机、Redis 衰减/补偿重试与目录只读投影深度优化验证。 */
class DeepOptimizationJavaCoreTest {

    private static final String SERVICE_KEY = "test-only-shared-service-key-for-java-core";

    @AfterEach
    void cleanupMdc() {
        MDC.clear();
    }

    // ==================== 1. Parallel CandidateResolver Fan-Out ====================

    @Test
    void candidateResolverFansOutConcurrentlyPropagatesMdcAndPreservesDeterministicFusion() {
        var engine = mock(IAiEnginePort.class);
        var catalog = mock(ICatalogCandidateQuery.class);
        var inventory = mock(IInventoryService.class);

        CountDownLatch bothStarted = new CountDownLatch(2);
        AtomicReference<String> workerRequestId = new AtomicReference<>();
        AtomicReference<String> workerTraceId = new AtomicReference<>();
        AtomicReference<String> workerThreadName = new AtomicReference<>();

        when(catalog.candidateRecall(List.of("乌龙茶"), 200)).thenAnswer(inv -> {
            bothStarted.countDown();
            assertTrue(bothStarted.await(2, TimeUnit.SECONDS), "词面与语义分支必须并发启动");
            Thread.sleep(200);
            return List.of(new ProductCandidateSnapshot("p-lex-1", List.of("sku-lex-1")), new ProductCandidateSnapshot("p-both", List.of("sku-both")));
        });
        when(engine.semanticProductRanks("无糖乌龙茶", 80)).thenAnswer(inv -> {
            workerRequestId.set(MDC.get("requestId"));
            workerTraceId.set(MDC.get("traceId"));
            workerThreadName.set(Thread.currentThread().getName());
            bothStarted.countDown();
            assertTrue(bothStarted.await(2, TimeUnit.SECONDS), "语义与词面分支必须并发启动");
            Thread.sleep(200);
            return List.of(new SemanticProductRankVO("p-both", 1), new SemanticProductRankVO("p-sem-only", 2));
        });
        when(catalog.candidateRecallByIds(List.of("p-sem-only"))).thenReturn(List.of(new ProductCandidateSnapshot("p-sem-only", List.of("sku-sem-only"))));
        when(catalog.availableOffers(anyList())).thenReturn(
            List.of(offer("sku-both", "p-both", 500), offer("sku-lex-1", "p-lex-1", 600), offer("sku-sem-only", "p-sem-only", 550))
        );
        when(inventory.stocks(anyList())).thenReturn(List.of(stock("sku-both", 10), stock("sku-lex-1", 10), stock("sku-sem-only", 10)));

        MDC.put("requestId", "req-parallel-001");
        MDC.put("traceId", "trace-parallel-001");
        try (CandidateResolver resolver = new CandidateResolver(engine, catalog, inventory)) {
            long t0 = System.nanoTime();
            CandidateResolver.CandidateSnapshot snap = resolver.resolve("推荐无糖乌龙茶", new AiRecallVO("无糖乌龙茶", List.of("乌龙茶")), null);
            long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0);

            assertTrue(elapsedMs < 380, "并行执行耗时应显著低于串行之和 400ms，实际=" + elapsedMs + "ms");
            assertEquals("req-parallel-001", workerRequestId.get(), "工作线程必须透传 requestId");
            assertEquals("trace-parallel-001", workerTraceId.get(), "工作线程必须透传 traceId");
            assertNotNull(workerThreadName.get());
            assertTrue(workerThreadName.get().startsWith("ai-recall-"), "应使用命名守护线程池");
            // 确定性融合顺序：p-both 同时命中词面第 2 和语义第 1，RRF 得分最高；语义 SKU 顺序与原逻辑完全一致。
            assertEquals(List.of("sku-both", "sku-sem-only"), snap.semanticSkuIds());
            assertEquals(3, snap.candidates().size());
        }
    }

    @Test
    void candidateResolverDegradesSlowSemanticBranchWithinBudgetAndPreservesExceptionSemantics() {
        var engine = mock(IAiEnginePort.class);
        var catalog = mock(ICatalogCandidateQuery.class);
        var inventory = mock(IInventoryService.class);

        when(catalog.candidateRecall(List.of("台灯"), 200)).thenReturn(List.of(new ProductCandidateSnapshot("p-lamp", List.of("sku-lamp"))));
        when(catalog.candidateRecallByIds(List.of())).thenReturn(List.of());
        when(catalog.availableOffers(List.of("sku-lamp"))).thenReturn(List.of(offer("sku-lamp", "p-lamp", 2900)));
        when(inventory.stocks(List.of("sku-lamp"))).thenReturn(List.of(stock("sku-lamp", 5)));
        when(engine.semanticProductRanks("宿舍台灯", 80)).thenAnswer(inv -> {
            Thread.sleep(1500);
            return List.of(new SemanticProductRankVO("p-slow", 1));
        });

        try (CandidateResolver resolver = new CandidateResolver(engine, catalog, inventory, null, 150L)) {
            long t0 = System.nanoTime();
            var snap = resolver.resolve("宿舍台灯", new AiRecallVO("宿舍台灯", List.of("台灯")), null);
            long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0);

            assertTrue(elapsedMs < 600, "语义分支超时必须按预算降级，实际=" + elapsedMs + "ms");
            assertEquals(1, snap.candidates().size());
            assertEquals("sku-lamp", snap.candidates().get(0).skuId());
            assertTrue(snap.semanticSkuIds().isEmpty());
        }

        // AI_UNAVAILABLE 降级纯词面；非 AI_UNAVAILABLE 的 AppException 原样抛出。
        doThrow(new AppException(ResponseCode.AI_UNAVAILABLE)).when(engine).semanticProductRanks("宿舍台灯", 80);
        try (CandidateResolver resolver = new CandidateResolver(engine, catalog, inventory)) {
            var snap = resolver.resolve("宿舍台灯", new AiRecallVO("宿舍台灯", List.of("台灯")), null);
            assertEquals(1, snap.candidates().size());
        }

        doThrow(new AppException(ResponseCode.ILLEGAL_PARAMETER)).when(engine).semanticProductRanks("宿舍台灯", 80);
        try (CandidateResolver resolver = new CandidateResolver(engine, catalog, inventory)) {
            AppException err = assertThrows(AppException.class, () -> resolver.resolve("宿舍台灯", new AiRecallVO("宿舍台灯", List.of("台灯")), null));
            assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), err.getCode());
        }
    }

    // ==================== 2. GatewayCircuitBreaker & Gateway Wiring ====================

    @Test
    void circuitBreakerTransitionsClosedOpenHalfOpenAndDetectsSlowCalls() {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-06T10:00:00Z"));
        GatewayCircuitBreaker breaker = new GatewayCircuitBreaker("ai.query", 3, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ofSeconds(5), clock);

        assertEquals(CircuitBreaker.State.CLOSED, breaker.state());

        // 2 次失败后超出滑动窗口，应自动过期不触发熔断。
        for (int i = 0; i < 2; i++) {
            var p = breaker.tryAcquire();
            assertNotNull(p);
            breaker.recordFailure(p);
        }
        assertEquals(2, breaker.snapshot().recentFailures());
        clock.advance(Duration.ofSeconds(31));
        assertEquals(0, breaker.snapshot().recentFailures());

        // 连续 3 次窗口内失败 -> OPEN。
        for (int i = 0; i < 3; i++) {
            var p = breaker.tryAcquire();
            assertNotNull(p);
            breaker.recordFailure(p);
        }
        var openSnap = breaker.snapshot();
        assertEquals(CircuitBreaker.State.OPEN, openSnap.state());
        assertEquals(1L, openSnap.openCount());
        assertNotNull(openSnap.lastOpenedAt());

        // OPEN 期间快速拒绝。
        assertNull(breaker.tryAcquire());
        assertEquals(1L, breaker.snapshot().rejectedCount());

        // 超过 openDuration 后进入 HALF_OPEN，仅允许单探测。
        clock.advance(Duration.ofSeconds(15));
        var probe1 = breaker.tryAcquire();
        assertNotNull(probe1);
        assertTrue(probe1.halfOpenProbe());
        assertEquals(CircuitBreaker.State.HALF_OPEN, breaker.state());
        assertNull(breaker.tryAcquire(), "半开期间并发第二请求必须被拒绝");
        assertEquals(2L, breaker.snapshot().rejectedCount());

        // 探测失败 -> 重新 OPEN。
        breaker.recordFailure(probe1);
        assertEquals(CircuitBreaker.State.OPEN, breaker.state());
        assertEquals(2L, breaker.snapshot().openCount());

        // 再次等待 openDuration -> HALF_OPEN -> 探测成功 -> CLOSED。
        clock.advance(Duration.ofSeconds(15));
        var probe2 = breaker.tryAcquire();
        assertNotNull(probe2);
        breaker.recordSuccess(probe2);
        assertEquals(CircuitBreaker.State.CLOSED, breaker.state());
        assertEquals(0, breaker.snapshot().recentFailures());

        // 慢调用退化识别：连续 3 次超过 5s 阈值（满足最小调用样本 3）-> OPEN。
        for (int i = 0; i < 3; i++) {
            var slowPermit = breaker.tryAcquire();
            assertNotNull(slowPermit);
            clock.advance(Duration.ofSeconds(6));
            breaker.recordSuccess(slowPermit);
        }
        assertEquals(CircuitBreaker.State.OPEN, breaker.state());
        assertEquals(3L, breaker.snapshot().openCount());
    }

    @Test
    void aiGatewayPropagatesTraceparentIsolatesCapabilityBreakersAndParsesProposalPreview() throws Exception {
        AtomicReference<String> seenTraceparent = new AtomicReference<>();
        AtomicReference<String> seenRequestId = new AtomicReference<>();
        AtomicInteger recallCalls = new AtomicInteger();

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/recall", exchange -> {
            exchange.getRequestBody().readAllBytes();
            recallCalls.incrementAndGet();
            seenTraceparent.set(exchange.getRequestHeaders().getFirst("traceparent"));
            seenRequestId.set(exchange.getRequestHeaders().getFirst("X-Request-ID"));
            byte[] resp = "{\"detail\":\"boom\"}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(503, resp.length);
            exchange.getResponseBody().write(resp);
            exchange.close();
        });
        server.createContext("/v1/products/search", exchange -> {
            exchange.getRequestBody().readAllBytes();
            byte[] resp = "{\"productIds\":[\"p1\"],\"mode\":\"MILVUS\",\"productRanks\":{\"p1\":1}}".getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, resp.length);
            exchange.getResponseBody().write(resp);
            exchange.close();
        });
        server.createContext("/v1/query/stream", exchange -> {
            exchange.getRequestBody().readAllBytes();
            seenTraceparent.set(exchange.getRequestHeaders().getFirst("traceparent"));
            String sse =
                "event: started\ndata: {\"mode\":\"STREAMING\"}\n\n" +
                "event: progress\ndata: {\"bytes\":12}\n\n" +
                "event: delta\ndata: {\"text\":\"推荐这款乌龙茶\"}\n\n" +
                "event: proposal_preview\ndata: {\"recommendations\":[{\"skuId\":\"sku-1\",\"quantity\":2,\"reason\":\"低糖解腻\"}],\"note\":\"preview\"}\n\n" +
                "event: completed\ndata: {\"answer\":\"推荐这款乌龙茶\",\"mode\":\"LLM\",\"retrievalMode\":\"REMOTE_EMBEDDING\"," +
                "\"rewrittenQuery\":\"乌龙茶\",\"warning\":null,\"citations\":[]," +
                "\"recommendations\":[{\"skuId\":\"sku-1\",\"quantity\":2,\"reason\":\"低糖解腻\"}],\"latencyMs\":15}\n\n";
            byte[] resp = sse.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
            exchange.sendResponseHeaders(200, 0);
            exchange.getResponseBody().write(resp);
            exchange.close();
        });
        server.start();

        try {
            AiGatewayService gateway = newGateway(server);
            MutableClock clock = new MutableClock(Instant.parse("2026-12-06T10:00:00Z"));
            gateway.configureCircuitBreakers(true, 2, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ofSeconds(10), clock);

            String traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
            MDC.put("requestId", "req-gw-1");
            MDC.put("traceparent", traceparent);

            // 连续 2 次 recall 503 触发 recall 能力熔断，第 3 次本地快速失败不再发出 HTTP 请求。
            assertThrows(AppException.class, () -> gateway.recall(new AiGatewayDTO.RecallRequest("乌龙茶", List.of())));
            assertThrows(AppException.class, () -> gateway.recall(new AiGatewayDTO.RecallRequest("乌龙茶", List.of())));
            assertEquals(CircuitBreaker.State.OPEN, gateway.circuitBreakerSnapshots().get(AiGatewayService.CAPABILITY_RECALL).state());
            assertThrows(AppException.class, () -> gateway.recall(new AiGatewayDTO.RecallRequest("乌龙茶", List.of())));
            assertEquals(2, recallCalls.get(), "熔断开启后不应再请求下游 recall");
            assertEquals(traceparent, seenTraceparent.get(), "应向 Python 透传 W3C traceparent");
            assertEquals("req-gw-1", seenRequestId.get(), "应向 Python 透传 X-Request-ID");

            // product_search 能力使用独立熔断器，不受 recall 熔断影响。
            var searchRes = gateway.semanticProducts(new AiGatewayDTO.ProductSearch("乌龙茶", 10));
            assertEquals(List.of("p1"), searchRes.productIds());
            assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreakerSnapshots().get(AiGatewayService.CAPABILITY_PRODUCT_SEARCH).state());

            // queryStream 正常解析 progress、delta、proposal_preview 与 completed。
            AtomicLong progressBytes = new AtomicLong();
            List<String> deltas = new ArrayList<>();
            List<AiGatewayDTO.ProposalPreview> previews = new ArrayList<>();
            AiGatewayDTO.Answer answer = gateway.queryStream(
                new AiGatewayDTO.Query("乌龙茶", List.of(), List.of(), List.of(), "乌龙茶", List.of(), List.of()),
                progressBytes::set,
                deltas::add,
                previews::add
            );
            assertEquals("推荐这款乌龙茶", answer.answer());
            assertEquals(12L, progressBytes.get());
            assertEquals(List.of("推荐这款乌龙茶"), deltas);
            assertEquals(1, previews.size());
            assertEquals("sku-1", previews.get(0).recommendations().get(0).skuId());
            assertEquals(2, previews.get(0).recommendations().get(0).quantity());
            assertEquals(traceparent, seenTraceparent.get());
        } finally {
            server.stop(0);
        }
    }

    @Test
    void qiniuGatewayIsolatesUploadAndDeleteCircuitBreakers() throws Exception {
        ProductImageStorageProperties props = new ProductImageStorageProperties();
        props.setProvider("QINIU");
        var qiniu = props.getQiniu();
        qiniu.setAccessKey("fake-ak");
        qiniu.setSecretKey("fake-sk");
        qiniu.setBucket("fake-bucket");
        qiniu.setDownloadDomain("cdn.example.com");
        qiniu.setRegion("z0");

        MutableClock clock = new MutableClock(Instant.parse("2026-12-06T10:00:00Z"));
        QiniuObjectGateway gateway = new QiniuObjectGateway(props, clock);
        UploadManager uploadManager = mock(UploadManager.class);
        BucketManager bucketManager = mock(BucketManager.class);
        ReflectionTestUtils.setField(gateway, "uploadManager", uploadManager);
        ReflectionTestUtils.setField(gateway, "bucketManager", bucketManager);

        doThrow(new IOException("downstream-err"))
            .when(uploadManager)
            .asyncPut(any(byte[].class), anyString(), anyString(), any(), anyString(), anyBoolean(), any());
        String key = "qiniu/" + UUID.randomUUID() + ".png";
        for (int i = 0; i < 5; i++) {
            assertEquals(ResponseCode.UN_ERROR.getCode(), assertThrows(AppException.class, () -> gateway.upload(new byte[] { 1, 2 }, key)).getCode());
        }
        assertEquals(CircuitBreaker.State.OPEN, gateway.circuitBreakerSnapshots().get("upload").state());
        assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreakerSnapshots().get("delete").state());

        // upload 熔断开启后快速拒绝，不触发新的 SDK 调用；delete 独立熔断器仍可正常执行或独立熔断。
        assertThrows(AppException.class, () -> gateway.upload(new byte[] { 1, 2 }, key));
        verify(uploadManager, times(5)).asyncPut(any(byte[].class), anyString(), anyString(), any(), anyString(), anyBoolean(), any());

        when(bucketManager.delete("fake-bucket", key)).thenThrow(new RuntimeException("delete-io"));
        for (int i = 0; i < 5; i++) {
            assertThrows(AppException.class, () -> gateway.delete(key));
        }
        assertEquals(CircuitBreaker.State.OPEN, gateway.circuitBreakerSnapshots().get("delete").state());
    }

    // ==================== 3. AiStreamEndpoint Lifecycle & proposal_preview ====================

    @Test
    void aiStreamEndpointForwardsProposalPreviewAndGracefullyDrainsOnShutdown() throws Exception {
        CountDownLatch streamStarted = new CountDownLatch(1);
        CountDownLatch releaseStream = new CountDownLatch(1);
        AtomicReference<String> streamMdcRequestId = new AtomicReference<>();

        IShoppingAiCase shopping = new IShoppingAiCase() {
            @Override
            public ChatResult chat(String actor, String conversation, String question) {
                throw new UnsupportedOperationException();
            }

            @Override
            public cn.bugstack.ai.cases.shoppingai.model.KnowledgeDebugResult debugRetrieval(String actor, String question, boolean answerPreview) {
                throw new UnsupportedOperationException();
            }

            @Override
            public ChatResult chatStream(String actor, String conversation, String question, Consumer<String> conversationReady, LongConsumer progress) {
                throw new UnsupportedOperationException();
            }

            @Override
            public ChatResult chatStream(
                String actor,
                String conversation,
                String question,
                Consumer<String> conversationReady,
                Consumer<String> stageListener,
                Consumer<String> deltaListener,
                Consumer<List<ProposalItemVO>> proposalPreviewListener,
                LongConsumer progress
            ) {
                streamMdcRequestId.set(MDC.get("requestId"));
                conversationReady.accept("conv-stream-1");
                stageListener.accept("generating");
                deltaListener.accept("为您推荐乌龙茶");
                proposalPreviewListener.accept(List.of(new ProposalItemVO("sku-1", "m-1", "无糖乌龙茶", "500ml", 600L, 1L, 1, "", "p-1", "低糖解腻")));
                progress.accept(64L);
                streamStarted.countDown();
                try {
                    assertTrue(releaseStream.await(5, TimeUnit.SECONDS));
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
                return new ChatResult(
                    "conv-stream-1",
                    new AiAnswerVO("为您推荐乌龙茶", "LLM", "REMOTE_EMBEDDING", question, "", List.of(), List.of(), 10),
                    null
                );
            }

            @Override
            public List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO> history(String actor, String conversation) {
                return List.of();
            }

            @Override
            public List<cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO> conversations(String actor, int page, int size) {
                return List.of();
            }

            @Override
            public cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO turnStatus(String actor, String conversation) {
                return null;
            }

            @Override
            public cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO requestTurnCancel(String actor, String conversation) {
                return null;
            }

            @Override
            public List<cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO> proposals(String actor, String conversation) {
                return List.of();
            }

            @Override
            public List<cn.bugstack.ai.cases.shoppingai.model.ProposalView> proposalViews(String actor, String conversation) {
                return List.of();
            }

            @Override
            public cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO confirm(String actor, String proposal, List<String> selectedSkus) {
                return null;
            }

            @Override
            public void reject(String actor, String proposal) {}
        };

        List<RecordingSseEmitter> emitters = new CopyOnWriteArrayList<>();
        AiStreamEndpoint endpoint = new AiStreamEndpoint(shopping, 2, 4, 5) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                RecordingSseEmitter emitter = new RecordingSseEmitter(timeoutMs);
                emitters.add(emitter);
                return emitter;
            }
        };
        assertTrue(endpoint.isRunning());
        assertTrue(endpoint.isAccepting());

        Principal principal = () -> "buyer-1";
        ChatRequestDTO req = new ChatRequestDTO();
        req.setQuestion("推荐乌龙茶");
        MDC.put("requestId", "req-sse-001");
        Object first = endpoint.stream(req, principal);
        assertInstanceOf(RecordingSseEmitter.class, first);
        assertTrue(streamStarted.await(3, TimeUnit.SECONDS), "SSE 工作线程应启动");

        // 发起停机：新流立刻被拒绝为 AI_STREAM_BUSY，而活跃流继续优雅排水完成。
        Thread stopper = new Thread(endpoint::stop);
        stopper.start();
        long waitDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
        while (endpoint.isAccepting() && System.nanoTime() < waitDeadline) {
            Thread.sleep(10);
        }
        assertFalse(endpoint.isAccepting(), "停机期间应拒绝新 SSE 流");

        ChatRequestDTO rejectedReq = new ChatRequestDTO();
        rejectedReq.setConversationId("conv-rejected");
        rejectedReq.setQuestion("再来一杯");
        RecordingSseEmitter rejectedEmitter = (RecordingSseEmitter) endpoint.stream(rejectedReq, principal);
        assertTrue(rejectedEmitter.completed.get(), "停机期间新流应立刻结束");
        assertTrue(rejectedEmitter.events.stream().anyMatch(e -> e.contains("event:failed") && e.contains("AI_STREAM_BUSY")));

        // 放行在途流，验证优雅完成且事件序列包含 proposal_preview 与 completed。
        releaseStream.countDown();
        stopper.join(5000);
        assertFalse(endpoint.isRunning());
        assertEquals(0, endpoint.activeStreamCount());

        RecordingSseEmitter activeEmitter = emitters.get(0);
        assertTrue(activeEmitter.completed.get());
        assertEquals("req-sse-001", streamMdcRequestId.get(), "SSE 异步工作线程应透传 MDC requestId");
        assertTrue(activeEmitter.events.stream().anyMatch(e -> e.contains("event:started")));
        assertTrue(activeEmitter.events.stream().anyMatch(e -> e.contains("event:stage")));
        assertTrue(activeEmitter.events.stream().anyMatch(e -> e.contains("event:delta")));
        assertTrue(activeEmitter.events.stream().anyMatch(e -> e.contains("event:proposal_preview") && e.contains("sku-1")));
        assertTrue(activeEmitter.events.stream().anyMatch(e -> e.contains("event:progress")));
        assertTrue(activeEmitter.events.stream().anyMatch(e -> e.contains("event:completed")));
    }

    @Test
    void aiStreamEndpointCompletesRemainingEmittersWhenDrainTimeoutExpires() throws Exception {
        CountDownLatch started = new CountDownLatch(1);
        IShoppingAiCase stalledShopping = mock(IShoppingAiCase.class);
        when(stalledShopping.chatStream(any(), any(), any(), any(), any(), any(), any(), any())).thenAnswer(inv -> {
            started.countDown();
            Thread.sleep(10_000L);
            return null;
        });

        List<RecordingSseEmitter> emitters = new CopyOnWriteArrayList<>();
        AiStreamEndpoint endpoint = new AiStreamEndpoint(stalledShopping, 1, 2, 1) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                RecordingSseEmitter emitter = new RecordingSseEmitter(timeoutMs);
                emitters.add(emitter);
                return emitter;
            }
        };
        ChatRequestDTO req = new ChatRequestDTO();
        req.setQuestion("超时排水测试");
        endpoint.stream(req, () -> "buyer-1");
        assertTrue(started.await(3, TimeUnit.SECONDS));

        endpoint.stop();
        assertFalse(endpoint.isRunning());
        assertFalse(endpoint.isAccepting());
        assertEquals(0, endpoint.activeStreamCount());
        assertTrue(emitters.get(0).completed.get(), "排水超时后残留 emitter 必须被标记完成");
    }

    @Test
    void shoppingAiCaseVerifiesProposalPreviewAgainstJavaCatalogFacts() {
        var conversations = mock(IConversationService.class);
        var proposals = mock(IProposalService.class);
        var engine = mock(IAiEnginePort.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        var turns = mock(IConversationTurnCase.class);
        Clock fixedClock = Clock.fixed(Instant.parse("2026-12-06T10:00:00Z"), ZoneOffset.UTC);

        var turn = new ConversationTurnVO("conv-preview", "buyer-1", "tok-1");
        when(conversations.beginTurn("buyer-1", "conv-preview", "推荐乌龙茶")).thenReturn(turn);
        when(conversations.messages("buyer-1", "conv-preview", 12)).thenReturn(List.of());
        when(proposals.proposals("buyer-1", "conv-preview")).thenReturn(List.of());
        when(knowledge.readableScope("buyer-1")).thenReturn(List.of());
        when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO("乌龙茶", List.of("乌龙茶")));
        when(engine.semanticProductRanks(anyString(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of(new ProductCandidateSnapshot("p-1", List.of("sku-1"))));
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(List.of("sku-1"))).thenReturn(List.of(offer("sku-1", "p-1", 600)));
        when(inventory.stocks(List.of("sku-1"))).thenReturn(List.of(stock("sku-1", 3)));

        doAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<AiProposalPreviewVO> previewCb = inv.getArgument(3);
            previewCb.accept(
                new AiProposalPreviewVO(
                    List.of(new AiRecommendationVO("sku-fake-unverified", 1, "越权假商品"), new AiRecommendationVO("sku-1", 10, "高性价比")),
                    "preview"
                )
            );
            return new AiAnswerVO(
                "推荐这款乌龙茶",
                "LLM",
                "REMOTE_EMBEDDING",
                "乌龙茶",
                "",
                List.of(),
                List.of(new AiRecommendationVO("sku-1", 1, "高性价比")),
                20
            );
        })
            .when(engine)
            .queryStream(any(), any(), any(), any());

        ShoppingAiCaseImpl useCase = new ShoppingAiCaseImpl(
            conversations,
            proposals,
            engine,
            knowledge,
            catalog,
            inventory,
            accounts,
            fixedClock,
            turns,
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", "")
        );
        useCase.start();
        try {
            List<List<ProposalItemVO>> receivedPreviews = new ArrayList<>();
            useCase.chatStream("buyer-1", "conv-preview", "推荐乌龙茶", id -> {}, stage -> {}, delta -> {}, receivedPreviews::add, bytes -> {});

            assertEquals(1, receivedPreviews.size());
            assertEquals(1, receivedPreviews.get(0).size(), "未通过 Java 复核的伪造 SKU 必须被过滤");
            ProposalItemVO item = receivedPreviews.get(0).get(0);
            assertEquals("sku-1", item.skuId());
            assertEquals(600L, item.priceCent(), "价格必须取自 Java 事实报价");
            assertEquals(3, item.quantity(), "数量不得超过 Java 实时可用库存");
        } finally {
            useCase.stop();
        }
    }

    // ==================== 4. CampusRedisHub Time Decay & Async Retry ====================

    @Test
    void campusRedisHubSupportsExponentialDailyDecaySmartFallbackAndBoundedAsyncRetry() throws Exception {
        // 4A. 多日 UTC 指数半衰期衰减验证（本地模式）
        MutableClock clock = new MutableClock(Instant.parse("2026-12-01T08:00:00Z"));
        DefaultListableBeanFactory emptyBeans = new DefaultListableBeanFactory();
        CampusRedisHub localHub = new CampusRedisHub(emptyBeans.getBeanProvider(RedisClients.class), new ObjectMapper(), null, clock);
        localHub.configureRanking(7, 3.0d);

        // Day 0（6 天前）：p-old 卖 10 件，"旧热词"搜 10 次 -> 6 天后权重 2^(-6/3) = 0.25，衰减分 = 2.5
        localHub.recordOrderPaid(List.of("p-old"), Map.of("p-old", "drink"), Map.of("p-old", 10));
        for (int i = 0; i < 10; i++) localHub.recordSearchKeyword("旧热词");

        // 推进 6 天到 Day 6：p-fresh 卖 4 件，"新热词"搜 4 次 -> 今日权重 1.0，衰减分 = 4.0 > 2.5
        clock.advance(Duration.ofDays(6));
        localHub.recordOrderPaid(List.of("p-fresh"), Map.of("p-fresh", "drink"), Map.of("p-fresh", 4));
        for (int i = 0; i < 4; i++) localHub.recordSearchKeyword("新热词");

        assertEquals(List.of("p-fresh", "p-old"), localHub.topDecayedSellingProductIds(5, 7));
        assertEquals(List.of("新热词", "旧热词"), localHub.topDecayedHotKeywords(5, 7));
        localHub.shutdown();

        // 4B. Redis RBatch 零额外 RTT 写入日分桶（非幂等 ZINCRBY 失败绝不异步重试翻倍） + 智能回落累计榜 + realtime publish 异步补偿恢复
        RedissonClient secClient = mock(RedissonClient.class);
        RedissonClient cacheClient = mock(RedissonClient.class);
        RedisClients redisClients = new RedisClients(secClient, cacheClient, "cs:test:opt");
        DefaultListableBeanFactory redisBeans = new DefaultListableBeanFactory();
        redisBeans.registerSingleton("redisClients", redisClients);

        RBatch batch = mock(RBatch.class);
        @SuppressWarnings("unchecked")
        RScoredSortedSetAsync<String> asyncSet = mock(RScoredSortedSetAsync.class);
        when(cacheClient.createBatch()).thenReturn(batch);
        doReturn(asyncSet).when(batch).getScoredSortedSet(anyString(), eq(StringCodec.INSTANCE));

        // 模拟写入超时/瞬时失败：非幂等 ZINCRBY 仅单次 best-effort 并回落本地，严禁异步重试导致销量翻倍。
        AtomicInteger batchExecutions = new AtomicInteger();
        when(batch.execute()).thenAnswer(inv -> {
            batchExecutions.incrementAndGet();
            throw new RuntimeException("transient-redis-blip");
        });

        CampusRedisHub retryHub = new CampusRedisHub(redisBeans.getBeanProvider(RedisClients.class), new ObjectMapper(), null, clock);
        retryHub.configureRetry(256, 3, 20L);
        try {
            retryHub.recordOrderPaid(List.of("p-retry"), Map.of("p-retry", "drink"), Map.of("p-retry", 2));
            Thread.sleep(80L);
            assertEquals(1, batchExecutions.get(), "非幂等 sales_rank ZINCRBY 失败后绝不得二次重试");
            assertEquals(0L, retryHub.asyncRetryQueued(), "非幂等 sales_rank 不得入队异步重试");
            assertEquals(0, retryHub.pendingAsyncRetries());
            assertEquals(1L, retryHub.degradedRedisFallbacks());
            assertEquals(1L, retryHub.hotRankingFallbackHits());
            // 验证同一 RBatch 同时写入累计键与 UTC 日分桶键（带 14 天 TTL）。
            verify(batch, times(1)).getScoredSortedSet("cs:test:opt:rank:sales:campus", StringCodec.INSTANCE);
            verify(batch, times(1)).getScoredSortedSet("cs:test:opt:rank:sales:campus:day:20261207", StringCodec.INSTANCE);
            verify(asyncSet, times(1)).expireAsync(Duration.ofDays(14));

            // 模拟 realtime publish 瞬时失败与重试恢复。
            RTopic topic = mock(RTopic.class);
            when(cacheClient.getTopic("cs:test:opt:topic:rt", StringCodec.INSTANCE)).thenReturn(topic);
            AtomicInteger pubAttempts = new AtomicInteger();
            CountDownLatch pubRecovered = new CountDownLatch(1);
            when(topic.publish(anyString())).thenAnswer(inv -> {
                if (pubAttempts.incrementAndGet() == 1) throw new RuntimeException("topic-timeout");
                pubRecovered.countDown();
                return 1L;
            });
            retryHub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID"));
            assertTrue(pubRecovered.await(3, TimeUnit.SECONDS), "实时事件发布失败应异步重试成功");
            long pubDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
            while (retryHub.asyncRetrySucceeded() < 1L && System.nanoTime() < pubDeadline) {
                Thread.sleep(10);
            }
            assertEquals(1L, retryHub.asyncRetrySucceeded());
            assertEquals(0L, retryHub.asyncRetryDropped());

            // 模拟旧库无日分桶数据时智能回落累计榜（恢复 batch.execute 正常返回空桶，验证回落累计榜逻辑）。
            doReturn(null).when(batch).execute();
            @SuppressWarnings("unchecked")
            RFuture<Collection<ScoredEntry<String>>> emptyFuture = mock(RFuture.class);
            when(emptyFuture.toCompletableFuture()).thenReturn(java.util.concurrent.CompletableFuture.completedFuture(List.of()));
            when(asyncSet.entryRangeReversedAsync(anyInt(), anyInt())).thenReturn(emptyFuture);
            @SuppressWarnings("unchecked")
            RScoredSortedSet<String> legacySet = mock(RScoredSortedSet.class);
            doReturn(legacySet).when(cacheClient).getScoredSortedSet("cs:test:opt:rank:sales:campus", StringCodec.INSTANCE);
            when(legacySet.valueRangeReversed(0, 4)).thenReturn(List.of("p-legacy-top"));

            assertEquals(List.of("p-legacy-top"), retryHub.topDecayedSellingProductIds(5, 7));

            // 验证重试队列上限丢弃保护（maxQueueSize = 1 时持续失败任务触发丢弃计数）。
            retryHub.configureRetry(1, 1, 80L);
            when(topic.publish(anyString())).thenThrow(new RuntimeException("persistent-outage"));
            retryHub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("seq", 1));
            retryHub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("seq", 2));
            long dropDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
            while (retryHub.asyncRetryDropped() < 2L && System.nanoTime() < dropDeadline) {
                Thread.sleep(10);
            }
            assertTrue(retryHub.asyncRetryDropped() >= 2L, "超出队列容量与重试耗尽均应计入 asyncRetryDropped");
        } finally {
            retryHub.shutdown();
        }
    }

    // ==================== 5. Catalog Read Projection Tightening ====================

    @Test
    void catalogCandidateReadProjectionSkipsProductAggregateRehydration() {
        ICatalogQueryDao dao = mock(ICatalogQueryDao.class);
        CatalogQueryRepository queryRepository = new CatalogQueryRepository();
        ReflectionTestUtils.setField(queryRepository, "dao", dao);

        // 构造精简 ProductPO 与混合 ACTIVE/INACTIVE 的 SkuPO；直接映射快照不应触发可变 ProductAggregate 校验装配。
        ProductPO p1 = ProductPO.builder()
            .id("prod-1")
            .merchantId("m-1")
            .storeId("s-1")
            .title("乌龙茶")
            .categoryCode("drink")
            .status("PUBLISHED")
            .version(1L)
            .build();
        ProductPO p2 = ProductPO.builder()
            .id("prod-2")
            .merchantId("m-1")
            .storeId("s-1")
            .title("纯牛奶")
            .categoryCode("drink")
            .status("PUBLISHED")
            .version(1L)
            .build();
        when(dao.recall(List.of("饮品"), 200)).thenReturn(List.of(p1, p2));
        when(dao.publicByIds(List.of("prod-1"))).thenReturn(List.of(p1));
        when(dao.skus(List.of("prod-1", "prod-2"))).thenReturn(
            List.of(
                SkuPO.builder().id("sku-1a").productId("prod-1").status("ACTIVE").build(),
                SkuPO.builder().id("sku-1b").productId("prod-1").status("INACTIVE").build(),
                SkuPO.builder().id("sku-2a").productId("prod-2").status("ACTIVE").build()
            )
        );
        when(dao.skus(List.of("prod-1"))).thenReturn(
            List.of(
                SkuPO.builder().id("sku-1a").productId("prod-1").status("ACTIVE").build(),
                SkuPO.builder().id("sku-1b").productId("prod-1").status("INACTIVE").build()
            )
        );

        ICatalogQueryRepository spiedQueryRepo = spy(queryRepository);
        CatalogServiceImpl service = new CatalogServiceImpl(
            mock(ICatalogRepository.class),
            spiedQueryRepo,
            mock(IProductImageRepository.class),
            mock(IProductImageMediaPort.class)
        );
        ICatalogReadService readService = service;

        List<ProductCandidateSnapshot> recalled = service.candidateRecall(List.of("饮品"), 200);
        assertEquals(2, recalled.size());
        assertEquals(new ProductCandidateSnapshot("prod-1", List.of("sku-1a")), recalled.get(0));
        assertEquals(new ProductCandidateSnapshot("prod-2", List.of("sku-2a")), recalled.get(1));

        List<ProductCandidateSnapshot> byIds = readService.publicCandidatesByIds(List.of("prod-1", "prod-1"));
        assertEquals(List.of(new ProductCandidateSnapshot("prod-1", List.of("sku-1a"))), byIds);

        // 确认未调用恢复 ProductAggregate 的 recall / publicByIds 路径。
        verify(spiedQueryRepo, times(1)).recallCandidates(List.of("饮品"), 200);
        verify(spiedQueryRepo, times(1)).publicCandidatesByIds(List.of("prod-1"));
        verify(spiedQueryRepo, never()).recall(anyList(), anyInt());
        verify(spiedQueryRepo, never()).publicByIds(anyList());
    }

    // ==================== 6. Adversarial Concurrency, Shutdown & Invariant Edge Cases ====================

    @Test
    void candidateResolverDoesNotResurrectPoolAfterShutdownAndRestoresWorkerMdc() throws Exception {
        var engine = mock(IAiEnginePort.class);
        var catalog = mock(ICatalogCandidateQuery.class);
        var inventory = mock(IInventoryService.class);

        when(catalog.candidateRecall(List.of("茶饮"), 200)).thenReturn(List.of(new ProductCandidateSnapshot("p-1", List.of("sku-1"))));
        when(catalog.candidateRecallByIds(List.of())).thenReturn(List.of());
        when(catalog.availableOffers(List.of("sku-1"))).thenReturn(List.of(offer("sku-1", "p-1", 500)));
        when(inventory.stocks(List.of("sku-1"))).thenReturn(List.of(stock("sku-1", 5)));

        // 关闭后再调用 resolve 不得重新拉起内部线程池，直接降级纯词面。
        CandidateResolver closedFirst = new CandidateResolver(engine, catalog, inventory);
        closedFirst.shutdown();
        var afterShutdown = closedFirst.resolve("茶饮", new AiRecallVO("茶饮", List.of("茶饮")), null);
        assertEquals(1, afterShutdown.candidates().size());
        verify(engine, never()).semanticProductRanks(anyString(), anyInt());
        assertNull(ReflectionTestUtils.getField(closedFirst, "recallExecutor"), "停机后不得惰性重建线程池");

        // 即使语义分支抛出异常，外部复用线程上的原有 MDC 也必须在 finally 中恢复。
        ExecutorService singleThread = Executors.newSingleThreadExecutor();
        try {
            singleThread
                .submit(() -> {
                    MDC.put("requestId", "pre-existing-worker-req");
                    return null;
                })
                .get(2, TimeUnit.SECONDS);

            doThrow(new AppException(ResponseCode.AI_UNAVAILABLE)).when(engine).semanticProductRanks("茶饮", 80);
            MDC.put("requestId", "caller-req-999");
            CandidateResolver resolver = new CandidateResolver(engine, catalog, inventory, singleThread, 1000L);
            var degraded = resolver.resolve("茶饮", new AiRecallVO("茶饮", List.of("茶饮")), null);
            assertEquals(1, degraded.candidates().size());

            String workerMdcAfter = singleThread.submit(() -> MDC.get("requestId")).get(2, TimeUnit.SECONDS);
            assertEquals("pre-existing-worker-req", workerMdcAfter, "工作线程原有 MDC 必须在异常后严格恢复");
        } finally {
            singleThread.shutdownNow();
        }
    }

    @Test
    void circuitBreakerEnforcesStrictSingleHalfOpenProbeUnderHighConcurrency() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-06T10:00:00Z"));
        GatewayCircuitBreaker breaker = new GatewayCircuitBreaker("ai.query", 2, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ofSeconds(10), clock);
        for (int i = 0; i < 2; i++) {
            var p = breaker.tryAcquire();
            assertNotNull(p);
            breaker.recordFailure(p);
        }
        assertEquals(CircuitBreaker.State.OPEN, breaker.state());

        clock.advance(Duration.ofSeconds(15));
        int threads = 32;
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch start = new CountDownLatch(1);
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        try {
            List<Future<GatewayCircuitBreaker.Permit>> futures = new ArrayList<>();
            for (int i = 0; i < threads; i++) {
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(start.await(5, TimeUnit.SECONDS));
                        return breaker.tryAcquire();
                    })
                );
            }
            assertTrue(ready.await(5, TimeUnit.SECONDS));
            start.countDown();

            List<GatewayCircuitBreaker.Permit> acquired = new ArrayList<>();
            for (var f : futures) {
                var p = f.get(5, TimeUnit.SECONDS);
                if (p != null) acquired.add(p);
            }
            assertEquals(1, acquired.size(), "HALF_OPEN 高并发下只能放行唯一探测请求，严禁惊群");
            assertTrue(acquired.get(0).halfOpenProbe());
            assertEquals(CircuitBreaker.State.HALF_OPEN, breaker.state());
            assertEquals(threads - 1, breaker.snapshot().rejectedCount());

            // 中性释放后应允许下一次单探测，不可卡死半开状态。
            breaker.releaseNeutral(acquired.get(0));
            var nextProbe = breaker.tryAcquire();
            assertNotNull(nextProbe);
            assertTrue(nextProbe.halfOpenProbe());
            breaker.recordSuccess(nextProbe);
            assertEquals(CircuitBreaker.State.CLOSED, breaker.state());
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    void circuitBreakerIsolatesPermitGenerationsAcrossStateCycles() {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-06T10:00:00Z"));
        GatewayCircuitBreaker breaker = new GatewayCircuitBreaker("ai.query", 2, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ofSeconds(10), clock);

        // 先在 CLOSED 阶段签发 3 个在途凭证，模拟慢请求跨越 OPEN -> HALF_OPEN 才迟到完成。
        GatewayCircuitBreaker.Permit staleNeutral = breaker.tryAcquire();
        GatewayCircuitBreaker.Permit staleSuccess = breaker.tryAcquire();
        GatewayCircuitBreaker.Permit staleFailure = breaker.tryAcquire();
        assertNotNull(staleNeutral);
        assertNotNull(staleSuccess);
        assertNotNull(staleFailure);
        assertFalse(staleNeutral.halfOpenProbe());

        // 另有 2 次失败触发熔断进入 OPEN。
        for (int i = 0; i < 2; i++) {
            var p = breaker.tryAcquire();
            assertNotNull(p);
            breaker.recordFailure(p);
        }
        assertEquals(CircuitBreaker.State.OPEN, breaker.state());

        // 推进时钟进入 HALF_OPEN 并放行唯一探针。
        clock.advance(Duration.ofSeconds(15));
        GatewayCircuitBreaker.Permit activeProbe = breaker.tryAcquire();
        assertNotNull(activeProbe);
        assertTrue(activeProbe.halfOpenProbe());
        assertEquals(CircuitBreaker.State.HALF_OPEN, breaker.state());
        assertNull(breaker.tryAcquire(), "半开探针在途期间必须拒绝第二个并发请求");

        // 迟到的旧 CLOSED 凭证无论中性释放、成功或失败，均不得释放当前半开探针名额或篡改状态。
        breaker.releaseNeutral(staleNeutral);
        assertEquals(CircuitBreaker.State.HALF_OPEN, breaker.state());
        assertNull(breaker.tryAcquire(), "旧 CLOSED 中性释放绝不能释放当前 HALF_OPEN 探针容量");

        breaker.recordSuccess(staleSuccess);
        assertEquals(CircuitBreaker.State.HALF_OPEN, breaker.state());
        assertNull(breaker.tryAcquire(), "旧 CLOSED 成功绝不能提前关闭当前 HALF_OPEN");

        breaker.recordFailure(staleFailure);
        assertEquals(CircuitBreaker.State.HALF_OPEN, breaker.state());
        assertNull(breaker.tryAcquire(), "旧 CLOSED 失败绝不能误把当前 HALF_OPEN 打回 OPEN");

        // 只有当前同代半开探针的中性释放才能归还名额。
        breaker.releaseNeutral(activeProbe);
        GatewayCircuitBreaker.Permit replacementProbe = breaker.tryAcquire();
        assertNotNull(replacementProbe);
        assertTrue(replacementProbe.halfOpenProbe());
        breaker.recordSuccess(replacementProbe);
        assertEquals(CircuitBreaker.State.CLOSED, breaker.state());
    }

    @Test
    void aiGatewayQueryStreamDoesNotTripCircuitBreakerOnLocalAdmissionSaturation() {
        AiGatewayService gateway = new AiGatewayService();
        var saturatedResources = mock(cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository.class);
        when(saturatedResources.acquire()).thenThrow(new AppException(ResponseCode.AI_UNAVAILABLE));
        ReflectionTestUtils.setField(gateway, "resources", saturatedResources);
        ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:1");
        ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "mapper", new ObjectMapper());
        gateway.configureCircuitBreakers(true, 2, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ofSeconds(10), Clock.systemUTC());

        var query = new AiGatewayDTO.Query("乌龙茶", List.of(), List.of(), List.of(), "乌龙茶", List.of(), List.of());
        for (int i = 0; i < 4; i++) {
            assertThrows(AppException.class, () -> gateway.queryStream(query, bytes -> {}));
        }
        var snap = gateway.circuitBreakerSnapshots().get(AiGatewayService.CAPABILITY_QUERY);
        assertEquals(CircuitBreaker.State.CLOSED, snap.state(), "本地/Redis 准入限流不得误判为下游故障而熔断");
        assertEquals(0, snap.recentFailures());
        assertEquals(0L, snap.openCount());
    }

    @Test
    void aiStreamEndpointStopPreventsPoolResurrectionAndDrainsCleanly() {
        IShoppingAiCase shopping = mock(IShoppingAiCase.class);
        List<RecordingSseEmitter> emitters = new CopyOnWriteArrayList<>();
        AiStreamEndpoint endpoint = new AiStreamEndpoint() {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                RecordingSseEmitter emitter = new RecordingSseEmitter(timeoutMs);
                emitters.add(emitter);
                return emitter;
            }
        };
        ReflectionTestUtils.setField(endpoint, "shopping", shopping);

        endpoint.stop();
        ChatRequestDTO req = new ChatRequestDTO();
        req.setConversationId("conv-after-stop");
        req.setQuestion("停机后请求");
        RecordingSseEmitter rejected = (RecordingSseEmitter) endpoint.stream(req, () -> "buyer-1");

        assertFalse(endpoint.isRunning(), "停机后不得惰性重启执行池");
        assertFalse(endpoint.isAccepting());
        assertEquals(0, endpoint.activeStreamCount());
        assertTrue(rejected.completed.get());
        assertTrue(rejected.events.stream().anyMatch(e -> e.contains("event:failed") && e.contains("AI_STREAM_BUSY")));
        verifyNoInteractions(shopping);
    }

    @Test
    void campusRedisHubHandlesNullablePayloadMapsAndClearsPendingRetriesOnShutdown() {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-06T10:00:00Z"));
        RedissonClient secClient = mock(RedissonClient.class);
        RedissonClient cacheClient = mock(RedissonClient.class);
        RedisClients redisClients = new RedisClients(secClient, cacheClient, "cs:test:edge");
        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", redisClients);

        RTopic topic = mock(RTopic.class);
        when(cacheClient.getTopic("cs:test:edge:topic:rt", StringCodec.INSTANCE)).thenReturn(topic);
        when(topic.publish(anyString())).thenThrow(new RuntimeException("transient-outage"));

        CampusRedisHub hub = new CampusRedisHub(beans.getBeanProvider(RedisClients.class), new ObjectMapper(), null, clock);
        hub.configureRetry(16, 3, 5000L);
        try {
            // 含 null 值的支付渠道/取餐码或类目映射绝不能触发 Map.copyOf NPE 导致事务回滚。
            Map<String, Object> nullablePayload = new LinkedHashMap<>();
            nullablePayload.put("type", "ORDER_PAID");
            nullablePayload.put("paymentChannel", null);
            nullablePayload.put("pickupCode", null);
            assertDoesNotThrow(() -> hub.publishRealtimeEventAfterCommit("user:u-1", nullablePayload));

            Map<String, String> nullableCategories = new HashMap<>();
            nullableCategories.put("p-1", null);
            Map<String, Integer> nullableQuantities = new HashMap<>();
            nullableQuantities.put("p-1", null);
            RBatch batch = mock(RBatch.class);
            @SuppressWarnings("unchecked")
            RScoredSortedSetAsync<String> asyncSet = mock(RScoredSortedSetAsync.class);
            when(cacheClient.createBatch()).thenReturn(batch);
            doReturn(asyncSet).when(batch).getScoredSortedSet(anyString(), eq(StringCodec.INSTANCE));
            when(batch.execute()).thenThrow(new RuntimeException("transient-outage"));
            assertDoesNotThrow(() -> hub.recordOrderPaid(List.of("p-1"), nullableCategories, nullableQuantities));

            assertEquals(1, hub.pendingAsyncRetries(), "仅 realtime_publish 延迟重试应处于待执行队列，非幂等 sales_rank 不入队");
        } finally {
            hub.shutdown();
        }
        assertEquals(0, hub.pendingAsyncRetries(), "@PreDestroy 停机后待重试计数必须清零");
        assertEquals(1L, hub.asyncRetryDropped(), "被停机取消的排队重试必须计入 asyncRetryDropped");
    }

    @Test
    void catalogCandidateReadProjectionFiltersNonPublishedRecordsDefensively() {
        ICatalogQueryDao dao = mock(ICatalogQueryDao.class);
        CatalogQueryRepository repo = new CatalogQueryRepository();
        ReflectionTestUtils.setField(repo, "dao", dao);

        ProductPO published = ProductPO.builder().id("prod-pub").status("PUBLISHED").build();
        ProductPO draft = ProductPO.builder().id("prod-draft").status("DRAFT").build();
        when(dao.publicByIds(List.of("prod-pub", "prod-draft"))).thenReturn(List.of(published, draft));
        when(dao.skus(List.of("prod-pub"))).thenReturn(List.of(SkuPO.builder().id("sku-pub").productId("prod-pub").status("ACTIVE").build()));

        List<ProductCandidateSnapshot> snapshots = repo.publicCandidatesByIds(List.of("prod-pub", "prod-draft"));
        assertEquals(List.of(new ProductCandidateSnapshot("prod-pub", List.of("sku-pub"))), snapshots);
        verify(dao).skus(List.of("prod-pub"));
    }

    // ==================== Helpers ====================

    private static SkuOfferVO offer(String skuId, String productId, long priceCent) {
        return new SkuOfferVO(skuId, productId, "m-1", "s-1", "商品-" + productId, "标准装", priceCent, 1L, "PUBLISHED", "ACTIVE", "", "描述");
    }

    private static StockVO stock(String skuId, long onHand) {
        return new StockVO("m-1", "s-1", skuId, onHand, 0L, 1L);
    }

    private static AiGatewayService newGateway(HttpServer server) {
        AiGatewayService gateway = new AiGatewayService();
        ReflectionTestUtils.setField(gateway, "resources", new AiResourceRepository(new DefaultListableBeanFactory().getBeanProvider(RedisClients.class), 4));
        ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:" + server.getAddress().getPort());
        ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "mapper", new ObjectMapper());
        return gateway;
    }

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

    private static final class RecordingSseEmitter extends SseEmitter {

        final List<String> events = new CopyOnWriteArrayList<>();
        final AtomicBoolean completed = new AtomicBoolean(false);

        RecordingSseEmitter(long timeout) {
            super(timeout);
        }

        @Override
        public void send(SseEventBuilder builder) {
            StringBuilder sb = new StringBuilder();
            for (var part : builder.build()) {
                sb.append(part.getData());
            }
            events.add(sb.toString());
        }

        @Override
        public void complete() {
            completed.set(true);
            super.complete();
        }
    }
}
