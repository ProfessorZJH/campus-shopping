package cn.bugstack.ai.test.commerce;

import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.greaterThan;
import static org.hamcrest.Matchers.greaterThanOrEqualTo;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import cn.bugstack.ai.cases.identity.impl.AuditQueryCaseImpl;
import cn.bugstack.ai.domain.identity.adapter.repository.IRoleRepository;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.identity.service.impl.AccessServiceImpl;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.infrastructure.adapter.port.AiEnginePort;
import cn.bugstack.ai.infrastructure.adapter.repository.AccessRepository;
import cn.bugstack.ai.infrastructure.adapter.repository.AiResourceRepository;
import cn.bugstack.ai.infrastructure.dao.IAccessDao;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.gateway.GatewayCircuitBreaker;
import cn.bugstack.ai.infrastructure.gateway.dto.AiGatewayDTO;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.AuditController;
import cn.bugstack.ai.trigger.http.ObservabilityController;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsEndpoint;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsRegistry;
import cn.bugstack.ai.trigger.http.RequestCorrelationFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.Principal;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Collections;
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
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import org.apache.ibatis.session.SqlSession;
import org.apache.ibatis.session.SqlSessionFactory;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.mybatis.spring.SqlSessionFactoryBean;
import org.slf4j.MDC;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

/**
 * 全栈回环线协议集成测试套件：
 * 1. 基于真实 loopback HttpServer 与 java.net.http.HttpClient 验证两阶段 SSE 协议与 W3C traceparent 透传；
 * 2. 验证 GatewayCircuitBreaker 在真实 503 故障下的熔断打开、本地快速拒绝、半开单探测恢复及 400/422 校验错误不误熔断；
 * 3. 验证 RequestCorrelationFilter + ObservabilityMetricsRegistry + ObservabilityController/Endpoint + AuditController 端到端链路与鉴权边界。
 */
class FullStackGatewayIntegrationTest {

    private static final String SERVICE_KEY = "wave2-loopback-integration-service-key-2026";
    private static final Pattern W3C_TRACEPARENT = Pattern.compile("^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$");
    private static final ObjectMapper MAPPER = new ObjectMapper();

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
                if (!executor.awaitTermination(2, TimeUnit.SECONDS)) {
                    executor.shutdownNow();
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } catch (RuntimeException ignored) {
            }
        }
        startedExecutors.clear();
    }

    @Test
    void twoPhaseSseInteropPreservesEventOrderUtf8DeltasAnswerParsingAndTraceHeaders() throws Exception {
        AtomicReference<String> seenTraceparent = new AtomicReference<>();
        AtomicReference<String> seenRequestId = new AtomicReference<>();
        AtomicReference<String> seenServiceKey = new AtomicReference<>();
        AtomicReference<String> seenAccept = new AtomicReference<>();
        AtomicReference<JsonNode> seenPayload = new AtomicReference<>();

        HttpServer server = startLoopbackServer();
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                byte[] reqBytes = exchange.getRequestBody().readAllBytes();
                seenTraceparent.set(exchange.getRequestHeaders().getFirst("traceparent"));
                seenRequestId.set(exchange.getRequestHeaders().getFirst("X-Request-ID"));
                seenServiceKey.set(exchange.getRequestHeaders().getFirst("X-Service-Key"));
                seenAccept.set(exchange.getRequestHeaders().getFirst("Accept"));
                seenPayload.set(MAPPER.readTree(reqBytes));

                exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                exchange.getResponseHeaders().set("Cache-Control", "no-cache");
                // 0 表示 HTTP/1.1 Transfer-Encoding: chunked，确保逐帧刷出真实流式响应。
                exchange.sendResponseHeaders(200, 0);
                try (OutputStream out = exchange.getResponseBody()) {
                    writeChunk(out, "event: started\ndata: {\"mode\":\"STREAMING\"}\n\n");
                    writeChunk(
                        out,
                        "event: proposal_preview\ndata: {\"recommendations\":[{\"skuId\":\"sku-oolong-01\",\"quantity\":2," +
                            "\"reason\":\"校园自习低糖解腻\"}],\"note\":\"初步锁定 1 款热销乌龙茶\"}\n\n"
                    );
                    writeChunk(out, "event: progress\ndata: {\"bytes\":48}\n\n");

                    // 故意将多字节 UTF-8 中文文本分多次刷写，并把单个 3 字节汉字“校”拆跨三个网络分片，验证流式解码器不丢字不乱码。
                    writeChunk(out, "event: delta\ndata: {\"text\":\"推荐这款\"}\n\n");
                    String prefix = "event: delta\ndata: {\"text\":\"";
                    byte[] splitFrame = (prefix + "校园冰镇乌龙茶，\"}\n\n").getBytes(StandardCharsets.UTF_8);
                    int hanziStart = prefix.getBytes(StandardCharsets.UTF_8).length;
                    int splitAt1 = hanziStart + 1;
                    int splitAt2 = hanziStart + 2;
                    assertEquals(0x80, splitFrame[splitAt1] & 0xC0, "第一处切分必须落在汉字 UTF-8 续字节上");
                    assertEquals(0x80, splitFrame[splitAt2] & 0xC0, "第二处切分必须落在汉字 UTF-8 续字节上");
                    out.write(splitFrame, 0, splitAt1);
                    out.flush();
                    out.write(splitFrame, splitAt1, splitAt2 - splitAt1);
                    out.flush();
                    out.write(splitFrame, splitAt2, splitFrame.length - splitAt2);
                    out.flush();
                    writeChunk(out, "event: delta\ndata: {\"text\":\"低糖解腻很适合晚自习！\"}\n\n");

                    writeChunk(out, "event: progress\ndata: {\"bytes\":128}\n\n");
                    writeChunk(
                        out,
                        "event: completed\ndata: {" +
                            "\"answer\":\"推荐这款校园冰镇乌龙茶，低糖解腻很适合晚自习！\"," +
                            "\"mode\":\"LLM\"," +
                            "\"retrievalMode\":\"REMOTE_EMBEDDING\"," +
                            "\"rewrittenQuery\":\"校园 低糖 乌龙茶\"," +
                            "\"warning\":null," +
                            "\"citations\":[{\"documentId\":\"doc-tea-1\",\"chunkId\":\"chunk-1\",\"title\":\"饮品选品指南\"," +
                            "\"snippet\":\"无糖与低糖茶饮适合晚自习提神\",\"score\":0.94,\"documentVersion\":2,\"ordinal\":0,\"contentHash\":\"sha256-tea\"}]," +
                            "\"recommendations\":[{\"skuId\":\"sku-oolong-01\",\"quantity\":2,\"reason\":\"校园自习低糖解腻\"}]," +
                            "\"latencyMs\":42" +
                            "}\n\n"
                    );
                }
            }
        });

        AiGatewayService gateway = newGateway(server);
        AiEnginePort enginePort = new AiEnginePort();
        ReflectionTestUtils.setField(enginePort, "gateway", gateway);

        String traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        String requestId = "req-wave2-sse-001";
        MDC.put("traceparent", traceparent);
        MDC.put("requestId", requestId);

        List<String> timeline = Collections.synchronizedList(new ArrayList<>());
        List<Long> progressBytes = new CopyOnWriteArrayList<>();
        List<String> deltas = new CopyOnWriteArrayList<>();
        List<AiProposalPreviewVO> previews = new CopyOnWriteArrayList<>();

        AiQueryEntity query = new AiQueryEntity(
            "晚自习想喝低糖乌龙茶推荐哪款？",
            List.of("doc-tea-1"),
            List.of(new AiOfferVO("sku-oolong-01", "m-tea", "校园冰镇乌龙茶", "500ml", "低糖解腻", 450L, 20L)),
            List.of(new MessageVO("msg-1", "conv-1", "user", "之前买过绿茶", Instant.parse("2026-12-06T10:00:00Z"), "")),
            "低糖 乌龙茶",
            List.of("sku-oolong-01"),
            List.of()
        );

        AiAnswerVO answer = enginePort.queryStream(
            query,
            bytes -> {
                progressBytes.add(bytes);
                timeline.add("progress:" + bytes);
            },
            delta -> {
                deltas.add(delta);
                timeline.add("delta:" + delta);
            },
            preview -> {
                previews.add(preview);
                timeline.add("proposal_preview");
            }
        );
        timeline.add("completed");

        // 验证两阶段顺序：proposal_preview 严格先于 delta 与 completed 到达。
        int previewIdx = timeline.indexOf("proposal_preview");
        int firstDeltaIdx = timeline.indexOf("delta:推荐这款");
        int completedIdx = timeline.indexOf("completed");
        assertTrue(previewIdx >= 0, "必须收到 proposal_preview 事件");
        assertTrue(firstDeltaIdx > previewIdx, "proposal_preview 应先于增量文本 delta 到达: " + timeline);
        assertTrue(completedIdx > firstDeltaIdx, "completed 必须排在全部 delta 之后: " + timeline);

        // 验证多段 UTF-8 中文增量按原始顺序完整拼接。
        assertEquals(List.of("推荐这款", "校园冰镇乌龙茶，", "低糖解腻很适合晚自习！"), deltas);
        assertEquals("推荐这款校园冰镇乌龙茶，低糖解腻很适合晚自习！", String.join("", deltas));
        assertEquals(List.of(48L, 128L), progressBytes);

        // 验证 proposal_preview 与最终 AiAnswerVO 领域值对象解析完整。
        assertEquals(1, previews.size());
        assertEquals("初步锁定 1 款热销乌龙茶", previews.get(0).note());
        assertEquals(1, previews.get(0).recommendations().size());
        assertEquals("sku-oolong-01", previews.get(0).recommendations().get(0).skuId());
        assertEquals(2, previews.get(0).recommendations().get(0).quantity());

        assertNotNull(answer);
        assertEquals("推荐这款校园冰镇乌龙茶，低糖解腻很适合晚自习！", answer.answer());
        assertEquals("LLM", answer.mode());
        assertEquals("REMOTE_EMBEDDING", answer.retrievalMode());
        assertEquals("校园 低糖 乌龙茶", answer.rewrittenQuery());
        assertEquals(42L, answer.latencyMs());
        assertEquals(1, answer.citations().size());
        assertEquals("doc-tea-1", answer.citations().get(0).documentId());
        assertEquals(2, answer.citations().get(0).documentVersion());
        assertEquals(1, answer.recommendations().size());
        assertEquals("sku-oolong-01", answer.recommendations().get(0).skuId());

        // 验证透传给下游的 HTTP 头与请求载荷。
        assertEquals(traceparent, seenTraceparent.get(), "下游必须收到 MDC 中的精确 W3C traceparent");
        assertEquals(requestId, seenRequestId.get(), "下游必须收到 MDC 中的精确 X-Request-ID");
        assertEquals(SERVICE_KEY, seenServiceKey.get());
        assertEquals("text/event-stream", seenAccept.get());
        assertNotNull(seenPayload.get());
        assertTrue(seenPayload.get().path("streamText").asBoolean(), "流式请求必须显式声明 streamText=true");
        assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).state());
    }

    @Test
    void liveCircuitBreakerOpensOn503FastRejectsRecoversViaHalfOpenAndIgnores400And422ValidationErrors() throws Exception {
        AtomicInteger recallModeStatus = new AtomicInteger(503);
        AtomicInteger recallHits = new AtomicInteger(0);
        AtomicInteger extractModeStatus = new AtomicInteger(400);
        AtomicInteger extractHits = new AtomicInteger(0);
        AtomicInteger streamModeStatus = new AtomicInteger(422);
        AtomicInteger streamHits = new AtomicInteger(0);

        AtomicReference<CountDownLatch> recallProbeEntered = new AtomicReference<>();
        AtomicReference<CountDownLatch> recallProbeRelease = new AtomicReference<>();

        HttpServer server = startLoopbackServer();
        server.createContext("/v1/recall", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                recallHits.incrementAndGet();
                CountDownLatch entered = recallProbeEntered.getAndSet(null);
                CountDownLatch release = recallProbeRelease.getAndSet(null);
                if (entered != null) {
                    entered.countDown();
                }
                if (release != null) {
                    try {
                        release.await(5, TimeUnit.SECONDS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                }
                int status = recallModeStatus.get();
                byte[] body = (status == 200 ? "{\"query\":\"校园笔记本\",\"terms\":[\"校园\",\"笔记本\"]}" : "{\"detail\":\"upstream overloaded\"}").getBytes(
                    StandardCharsets.UTF_8
                );
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(status, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.createContext("/v1/extract", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                extractHits.incrementAndGet();
                int status = extractModeStatus.get();
                byte[] body = (status == 200 ? "{\"text\":\"提取出的合规文档正文\"}" : "{\"detail\":\"invalid upload\"}").getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(status, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                streamHits.incrementAndGet();
                int status = streamModeStatus.get();
                if (status != 200) {
                    byte[] err = "{\"detail\":\"schema mismatch\"}".getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(status, err.length);
                    exchange.getResponseBody().write(err);
                    return;
                }
                byte[] sse = (
                    "event: started\ndata: {\"mode\":\"STREAMING\"}\n\n" +
                    "event: completed\ndata: {\"answer\":\"流式恢复成功\",\"mode\":\"LLM\",\"retrievalMode\":\"REMOTE_EMBEDDING\"," +
                    "\"rewrittenQuery\":\"恢复\",\"warning\":null,\"citations\":[],\"recommendations\":[],\"latencyMs\":9}\n\n"
                ).getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, 0);
                exchange.getResponseBody().write(sse);
            }
        });

        AiGatewayService gateway = newGateway(server);
        MutableClock clock = new MutableClock(Instant.parse("2026-12-06T12:00:00Z"));
        gateway.configureCircuitBreakers(true, 3, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ofSeconds(10), clock);

        // 1. 连续 3 次真实 HTTP 503 触发 recall 熔断器打开（OPEN）。
        AiGatewayDTO.RecallRequest recallReq = new AiGatewayDTO.RecallRequest("推荐校园笔记本", List.of());
        for (int i = 1; i <= 3; i++) {
            AppException ex = assertThrows(AppException.class, () -> gateway.recall(recallReq));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), ex.getCode());
            assertEquals(i, recallHits.get());
        }
        GatewayCircuitBreaker.Snapshot opened = gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).snapshot();
        assertEquals(CircuitBreaker.State.OPEN, opened.state());
        assertEquals(1L, opened.openCount());

        // 2. 熔断窗口期内快速拒绝，不发出任何下游 Socket 请求。
        for (int i = 0; i < 2; i++) {
            AppException ex = assertThrows(AppException.class, () -> gateway.recall(recallReq));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), ex.getCode());
        }
        assertEquals(3, recallHits.get(), "OPEN 状态下不得继续触碰下游 Socket");
        assertEquals(2L, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).snapshot().rejectedCount());

        // 3. 推进确定性时钟越过 15 秒熔断期，半开单探测仍遇 503 时立即重开熔断。
        clock.advance(Duration.ofSeconds(15));
        assertThrows(AppException.class, () -> gateway.recall(recallReq));
        assertEquals(4, recallHits.get(), "半开窗口应放行一次真实探测");
        assertEquals(CircuitBreaker.State.OPEN, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).state());
        assertEquals(2L, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).snapshot().openCount());

        // 4. 再次推进时钟越过熔断窗口并将下游切为 200，验证 HALF_OPEN 期间并发请求被本地快速拒绝，单探测成功后恢复 CLOSED。
        clock.advance(Duration.ofSeconds(15));
        recallModeStatus.set(200);
        CountDownLatch probeEntered = new CountDownLatch(1);
        CountDownLatch releaseProbe = new CountDownLatch(1);
        recallProbeEntered.set(probeEntered);
        recallProbeRelease.set(releaseProbe);
        ExecutorService probeExecutor = Executors.newSingleThreadExecutor(runnable -> {
            Thread t = new Thread(runnable, "wave2-half-open-probe");
            t.setDaemon(true);
            return t;
        });
        startedExecutors.add(probeExecutor);
        AiGatewayDTO.RecallResponse recovered;
        try {
            Future<AiGatewayDTO.RecallResponse> probeFuture = probeExecutor.submit(() -> gateway.recall(recallReq));
            assertTrue(probeEntered.await(5, TimeUnit.SECONDS), "半开单探测必须进入回环下游");
            assertEquals(CircuitBreaker.State.HALF_OPEN, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).state());
            AppException concurrentRejected = assertThrows(AppException.class, () -> gateway.recall(recallReq));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), concurrentRejected.getCode());
            assertEquals(5, recallHits.get(), "HALF_OPEN 探测在途期间不得放行第二个并发请求");
            assertEquals(3L, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).snapshot().rejectedCount());
            releaseProbe.countDown();
            recovered = probeFuture.get(5, TimeUnit.SECONDS);
        } finally {
            releaseProbe.countDown();
        }
        assertEquals("校园笔记本", recovered.query());
        assertEquals(List.of("校园", "笔记本"), recovered.terms());
        assertEquals(5, recallHits.get());
        GatewayCircuitBreaker.Snapshot closed = gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).snapshot();
        assertEquals(CircuitBreaker.State.CLOSED, closed.state());
        assertEquals(0, closed.recentFailures());

        // 恢复后后续正常请求持续放行。
        AiGatewayDTO.RecallResponse steady = gateway.recall(recallReq);
        assertEquals("校园笔记本", steady.query());
        assertEquals(6, recallHits.get());

        // 5. HTTP 400 / 422 业务输入校验错误不得误触发下游熔断打开（超过失败阈值 3 次仍保持 CLOSED）。
        AiGatewayDTO.Extract extractReq = new AiGatewayDTO.Extract("bad.txt", "text/plain", "YWJj");
        extractModeStatus.set(400);
        for (int i = 0; i < 2; i++) {
            AppException ex = assertThrows(AppException.class, () -> gateway.extract(extractReq));
            assertEquals(ResponseCode.UPLOAD_INVALID.getCode(), ex.getCode());
        }
        extractModeStatus.set(422);
        for (int i = 0; i < 2; i++) {
            AppException ex = assertThrows(AppException.class, () -> gateway.extract(extractReq));
            assertEquals(ResponseCode.UPLOAD_INVALID.getCode(), ex.getCode());
        }
        assertEquals(4, extractHits.get(), "400/422 属于输入校验拒绝，不应触发本地拦截");
        GatewayCircuitBreaker.Snapshot indexSnap = gateway.circuitBreaker(AiGatewayService.CAPABILITY_INDEX).snapshot();
        assertEquals(CircuitBreaker.State.CLOSED, indexSnap.state());
        assertEquals(0L, indexSnap.openCount());
        assertEquals(0, indexSnap.recentFailures());

        extractModeStatus.set(200);
        assertEquals("提取出的合规文档正文", gateway.extract(extractReq));
        assertEquals(5, extractHits.get());

        // 6. /v1/query/stream 返回 HTTP 422（协议降级信号）同样不得误触发 query 熔断器打开。
        AiGatewayDTO.Query streamReq = new AiGatewayDTO.Query("测试", List.of(), List.of(), List.of(), "测试", List.of(), List.of());
        for (int i = 0; i < 4; i++) {
            AiGatewayService.RemoteStatusException ex = assertThrows(AiGatewayService.RemoteStatusException.class, () -> gateway.queryStream(streamReq, null));
            assertEquals(422, ex.status());
        }
        assertEquals(4, streamHits.get());
        GatewayCircuitBreaker.Snapshot querySnap = gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot();
        assertEquals(CircuitBreaker.State.CLOSED, querySnap.state());
        assertEquals(0L, querySnap.openCount());
        assertEquals(0, querySnap.recentFailures());

        streamModeStatus.set(200);
        AiGatewayDTO.Answer streamRecovered = gateway.queryStream(streamReq, null);
        assertEquals("流式恢复成功", streamRecovered.answer());
        assertEquals(5, streamHits.get());
    }

    @Test
    void fullFilterChainTracingObservabilityMetricsAndAuditSecurityEndToEnd() throws Exception {
        // 使用真实 H2 MySQL 模式 + MyBatis Mapper + AccessRepository + AccessServiceImpl + AuditQueryCaseImpl。
        var ds = new DriverManagerDataSource("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1", "sa", "");
        try (Connection conn = ds.getConnection(); var stmt = conn.createStatement()) {
            stmt.execute("CREATE TABLE iam_platform_role (user_id VARCHAR(36) NOT NULL, role VARCHAR(32) NOT NULL, PRIMARY KEY (user_id, role))");
            stmt.execute(
                "CREATE TABLE iam_merchant_membership (" +
                    "merchant_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, role VARCHAR(32) NOT NULL, " +
                    "status VARCHAR(20) NOT NULL, source_application_id VARCHAR(36), version BIGINT NOT NULL DEFAULT 1, " +
                    "PRIMARY KEY (merchant_id, user_id))"
            );
            stmt.execute(
                "CREATE TABLE sys_audit (" +
                    "id VARCHAR(36) PRIMARY KEY, actor_user_id VARCHAR(36) NOT NULL, action VARCHAR(80) NOT NULL, " +
                    "target_id VARCHAR(64) NOT NULL, merchant_id VARCHAR(36), detail VARCHAR(1000) NOT NULL, " +
                    "created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3))"
            );
            stmt.execute("INSERT INTO iam_platform_role(user_id, role) VALUES('admin-1', 'PLATFORM_ADMIN')");
            stmt.execute("INSERT INTO iam_merchant_membership(merchant_id, user_id, role, status) VALUES('m-1', 'owner-1', 'OWNER', 'ACTIVE')");
            insertAudit(
                conn,
                "audit-2",
                "admin-1",
                "MERCHANT_APPROVED",
                "m-1",
                "m-1",
                "审核通过 13812345678 Bearer secretToken9988",
                Instant.parse("2026-12-06T10:02:00.500Z")
            );
            insertAudit(
                conn,
                "audit-1",
                "owner-1",
                "ORDER_PICKUP",
                "ord-100",
                "m-1",
                "完成自提核销 alice@campus.edu.cn",
                Instant.parse("2026-12-06T10:01:00.250Z")
            );
        }

        SqlSessionFactoryBean factoryBean = new SqlSessionFactoryBean();
        factoryBean.setDataSource(ds);
        factoryBean.setMapperLocations(new ClassPathResource("mybatis/mapper/iaccessdao_mapper.xml"));
        org.apache.ibatis.session.Configuration cfg = new org.apache.ibatis.session.Configuration();
        cfg.setMapUnderscoreToCamelCase(true);
        factoryBean.setConfiguration(cfg);
        SqlSessionFactory sessionFactory = factoryBean.getObject();
        assertNotNull(sessionFactory);

        try (SqlSession session = sessionFactory.openSession(true)) {
            AccessRepository accessRepository = new AccessRepository();
            ReflectionTestUtils.setField(accessRepository, "accsessDao", session.getMapper(IAccessDao.class));

            IUserAccountService accounts = mock(IUserAccountService.class);
            doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accounts).requireActive("disabled-1");
            AccessServiceImpl accessService = new AccessServiceImpl(accessRepository, mock(IRoleRepository.class), accounts, Clock.systemUTC());
            AuditQueryCaseImpl auditQueryCase = new AuditQueryCaseImpl(accessService);

            ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();
            RequestCorrelationFilter correlationFilter = new RequestCorrelationFilter(registry);

            ObservabilityController observabilityController = new ObservabilityController();
            ReflectionTestUtils.setField(observabilityController, "access", accessService);
            ReflectionTestUtils.setField(observabilityController, "metrics", registry);

            ObservabilityMetricsEndpoint metricsEndpoint = new ObservabilityMetricsEndpoint(accessService, registry);

            AuditController auditController = new AuditController();
            ReflectionTestUtils.setField(auditController, "auditQuery", auditQueryCase);

            TraceProbeController probeController = new TraceProbeController();

            MockMvc mvc = MockMvcBuilders.standaloneSetup(observabilityController, metricsEndpoint, auditController, probeController)
                .setControllerAdvice(new cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler(MAPPER))
                .addFilters(correlationFilter)
                .build();

            Principal admin = () -> "admin-1";
            Principal student = () -> "student-1";
            Principal disabled = () -> "disabled-1";

            // 1. 合法 W3C traceparent：保留 traceId，签发全新子 spanId，忽略客户端伪造的 X-Request-ID。
            String incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
            String parentSpanId = "00f067aa0ba902b7";
            String incomingTraceparent = "00-" + incomingTraceId + "-" + parentSpanId + "-01";

            MvcResult validTraceResult = mvc
                .perform(
                    get("/api/v1/products/11111111-1111-1111-1111-111111111111")
                        .header("traceparent", incomingTraceparent)
                        .header("X-Request-ID", "forged-client-request-id")
                )
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.traceId").value(incomingTraceId))
                .andReturn();

            String outTraceparent = validTraceResult.getResponse().getHeader("traceparent");
            String outRequestId = validTraceResult.getResponse().getHeader("X-Request-ID");
            assertNotNull(outTraceparent);
            assertNotNull(outRequestId);
            assertNotEquals("forged-client-request-id", outRequestId);
            var validMatcher = W3C_TRACEPARENT.matcher(outTraceparent);
            assertTrue(validMatcher.matches(), "响应 traceparent 必须符合 W3C 规范: " + outTraceparent);
            assertEquals(incomingTraceId, validMatcher.group(1));
            assertNotEquals(parentSpanId, validMatcher.group(2), "必须生成新的子 spanId");
            assertEquals("01", validMatcher.group(3));

            JsonNode probeJson = MAPPER.readTree(validTraceResult.getResponse().getContentAsString());
            assertEquals(validMatcher.group(2), probeJson.path("spanId").asText());
            assertEquals(outTraceparent, probeJson.path("traceparent").asText());
            assertEquals(outRequestId, probeJson.path("requestId").asText());
            assertNull(MDC.get("traceparent"), "过滤器结束后 MDC 必须被清理");

            // 2. CRLF 注入 / 全零 / 格式非法的 traceparent 必须被拒绝并签发干净的新 trace。
            for (String malformed : List.of(
                "00-" + incomingTraceId + "-" + parentSpanId + "-01\r\nX-Injected: evil",
                "\r\n00-" + incomingTraceId + "-" + parentSpanId + "-01\r\n",
                "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
                "malformed-traceparent"
            )) {
                MvcResult sanitizedResult = mvc
                    .perform(get("/api/v1/products/22222222-2222-2222-2222-222222222222").header("traceparent", malformed))
                    .andExpect(status().isOk())
                    .andReturn();
                String mintedTp = sanitizedResult.getResponse().getHeader("traceparent");
                assertNotNull(mintedTp);
                assertFalse(mintedTp.contains("\r") || mintedTp.contains("\n"));
                var m = W3C_TRACEPARENT.matcher(mintedTp);
                assertTrue(m.matches(), "异常入站 traceparent 应被替换为合法新值: " + mintedTp);
                assertNotEquals(incomingTraceId, m.group(1));
                assertNotEquals("00000000000000000000000000000000", m.group(1));
            }

            // 3. 非管理员、停用账号与匿名请求必须被三大平台管理端点严格拒绝。
            mvc.perform(get("/api/v1/admin/observability/snapshot").principal(student))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value("A0006"));
            mvc.perform(get("/api/v1/admin/observability/snapshot").principal(disabled))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode()));
            mvc.perform(get("/api/v1/admin/observability/snapshot")).andExpect(status().isUnauthorized()).andExpect(jsonPath("$.code").value("A0004"));

            mvc.perform(get("/api/v1/admin/observability/metrics").principal(student))
                .andExpect(status().isForbidden())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(content().string(""));
            mvc.perform(get("/api/v1/admin/observability/metrics").principal(disabled))
                .andExpect(status().isForbidden())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(content().string(""));
            mvc.perform(get("/api/v1/admin/observability/metrics"))
                .andExpect(status().isUnauthorized())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(content().string(""));

            mvc.perform(get("/api/v1/admin/audit-logs").principal(student)).andExpect(status().isForbidden()).andExpect(jsonPath("$.code").value("A0006"));
            mvc.perform(get("/api/v1/admin/audit-logs").principal(disabled))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode()));
            mvc.perform(get("/api/v1/admin/audit-logs")).andExpect(status().isUnauthorized()).andExpect(jsonPath("$.code").value("A0004"));

            // 4. 平台管理员分页读取真实 H2 审计日志，验证游标翻页与敏感信息脱敏。
            MvcResult auditPage1 = mvc
                .perform(get("/api/v1/admin/audit-logs").param("size", "1").principal(admin))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value("0000"))
                .andExpect(jsonPath("$.data.hasNext").value(true))
                .andExpect(jsonPath("$.data.items[0].id").value("audit-2"))
                .andReturn();
            JsonNode page1Data = MAPPER.readTree(auditPage1.getResponse().getContentAsString()).path("data");
            String detail1 = page1Data.path("items").get(0).path("detail").asText();
            assertTrue(detail1.contains("138****5678") && !detail1.contains("13812345678"));
            assertTrue(detail1.contains("Bearer ***") && !detail1.contains("secretToken9988"));
            String cursor = page1Data.path("nextCursor").asText();
            assertFalse(cursor.isBlank());

            mvc.perform(get("/api/v1/admin/audit-logs").param("size", "1").param("cursor", cursor).principal(admin))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value("0000"))
                .andExpect(jsonPath("$.data.hasNext").value(false))
                .andExpect(jsonPath("$.data.items[0].id").value("audit-1"))
                .andExpect(jsonPath("$.data.items[0].detail").value(containsString("a***@campus.edu.cn")));

            // 5. 平台管理员抓取 Prometheus 0.0.4 文本指标，验证归一化路由 /api/v1/products/{id} 计数与分位指标。
            MvcResult promResult = mvc
                .perform(get("/api/v1/admin/observability/metrics").principal(admin))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(header().string("Content-Type", containsString("text/plain")))
                .andExpect(header().string("Content-Type", containsString("version=0.0.4")))
                .andReturn();
            String promBody = promResult.getResponse().getContentAsString();
            assertFalse(promBody.contains("\r"), "Prometheus 0.0.4 文本不应包含 CR 字符");
            assertTrue(promBody.contains("# TYPE campus_http_requests_total counter"));
            assertTrue(promBody.contains("campus_http_requests_total{method=\"GET\",route=\"/api/v1/products/{id}\",status_class=\"2xx\"} 5"));
            assertTrue(promBody.contains("campus_http_request_duration_ms{method=\"GET\",quantile=\"0.5\",route=\"/api/v1/products/{id}\"}"));
            assertTrue(promBody.contains("campus_http_request_duration_ms{method=\"GET\",quantile=\"0.95\",route=\"/api/v1/products/{id}\"}"));
            assertTrue(promBody.contains("campus_http_request_duration_ms{method=\"GET\",quantile=\"0.99\",route=\"/api/v1/products/{id}\"}"));
            assertTrue(promBody.contains("campus_http_inflight_requests "));
            assertTrue(promBody.contains("campus_jvm_memory_used_bytes{area=\"heap\"}"));
            assertTrue(promBody.contains("campus_jvm_threads_live "));

            // 6. 平台管理员读取 JSON 可观测快照，验证真实在途计数、总请求量以及单调的 P50/P95/P99 延迟。
            MvcResult snapResult = mvc
                .perform(get("/api/v1/admin/observability/snapshot").principal(admin))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value("0000"))
                .andExpect(jsonPath("$.data.inFlightRequests").value(greaterThanOrEqualTo(1)))
                .andExpect(jsonPath("$.data.totalRequests").value(greaterThan(10)))
                .andExpect(jsonPath("$.data.heapUsedBytes").value(greaterThan(0)))
                .andExpect(jsonPath("$.data.liveThreads").value(greaterThan(0)))
                .andReturn();

            JsonNode routes = MAPPER.readTree(snapResult.getResponse().getContentAsString()).path("data").path("routes");
            JsonNode productRoute = null;
            for (JsonNode route : routes) {
                if ("/api/v1/products/{id}".equals(route.path("route").asText()) && "GET".equals(route.path("method").asText())) {
                    productRoute = route;
                    break;
                }
            }
            assertNotNull(productRoute, "JSON 快照中必须包含归一化路由 /api/v1/products/{id}");
            assertEquals(5L, productRoute.path("count").asLong());
            double p50 = productRoute.path("p50LatencyMs").asDouble();
            double p95 = productRoute.path("p95LatencyMs").asDouble();
            double p99 = productRoute.path("p99LatencyMs").asDouble();
            double max = productRoute.path("maxLatencyMs").asDouble();
            assertTrue(p50 > 0.0, "真实过滤链记录的 P50 延迟应大于 0ms，实际=" + p50);
            assertTrue(p50 <= p95 && p95 <= p99 && p99 <= max, "延迟分位必须单调非递减: " + p50 + "/" + p95 + "/" + p99 + "/" + max);
            assertEquals(0L, registry.snapshot().inFlightRequests(), "所有请求完成后在途计数应归零");
        }
    }

    private HttpServer startLoopbackServer() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        ExecutorService executor = Executors.newCachedThreadPool(runnable -> {
            Thread t = new Thread(runnable, "wave2-loopback-http");
            t.setDaemon(true);
            return t;
        });
        startedExecutors.add(executor);
        startedServers.add(server);
        server.setExecutor(executor);
        server.start();
        return server;
    }

    private static void writeChunk(OutputStream out, String text) throws IOException {
        out.write(text.getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private static AiGatewayService newGateway(HttpServer server) {
        AiGatewayService gateway = new AiGatewayService();
        ReflectionTestUtils.setField(gateway, "resources", new AiResourceRepository(new DefaultListableBeanFactory().getBeanProvider(RedisClients.class), 4));
        ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:" + server.getAddress().getPort());
        ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "mapper", new ObjectMapper());
        return gateway;
    }

    private static void insertAudit(
        Connection conn,
        String id,
        String actor,
        String action,
        String targetId,
        String merchantId,
        String detail,
        Instant createdAt
    ) throws Exception {
        try (
            PreparedStatement ps = conn.prepareStatement(
                "INSERT INTO sys_audit(id,actor_user_id,action,target_id,merchant_id,detail,created_at) VALUES(?,?,?,?,?,?,?)"
            )
        ) {
            ps.setString(1, id);
            ps.setString(2, actor);
            ps.setString(3, action);
            ps.setString(4, targetId);
            ps.setString(5, merchantId);
            ps.setString(6, detail);
            ps.setTimestamp(7, Timestamp.from(createdAt));
            ps.executeUpdate();
        }
    }

    /** 仅用于测试过滤链 MDC 注入与真实路由归一化延迟采样的轻量探针控制器。 */
    @RestController
    private static final class TraceProbeController {

        @GetMapping("/api/v1/products/{productId}")
        public Map<String, String> probeProduct(@PathVariable("productId") String productId) throws InterruptedException {
            // 制造轻微确定性耗时，使 P50/P95/P99 延迟严格 > 0ms。
            Thread.sleep(2L);
            Map<String, String> body = new LinkedHashMap<>();
            body.put("productId", productId);
            body.put("traceId", MDC.get("traceId"));
            body.put("spanId", MDC.get("spanId"));
            body.put("traceparent", MDC.get("traceparent"));
            body.put("requestId", MDC.get("requestId"));
            return body;
        }
    }

    /** 确定性可变时钟，避免真实等待熔断超时窗口。 */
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
