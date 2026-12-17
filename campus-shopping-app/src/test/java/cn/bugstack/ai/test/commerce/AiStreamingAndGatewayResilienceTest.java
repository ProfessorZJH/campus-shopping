package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import cn.bugstack.ai.api.dto.ChatRequestDTO;
import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.IProposalConfirmationCase;
import cn.bugstack.ai.cases.shoppingai.IShoppingAiCase;
import cn.bugstack.ai.cases.shoppingai.impl.ConversationTurnCaseImpl;
import cn.bugstack.ai.cases.shoppingai.impl.ShoppingAiCaseImpl;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IConversationRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.domain.shoppingai.service.impl.ConversationServiceImpl;
import cn.bugstack.ai.infrastructure.adapter.repository.AiResourceRepository;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.gateway.GatewayCircuitBreaker;
import cn.bugstack.ai.infrastructure.gateway.dto.AiGatewayDTO;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.AiStreamEndpoint;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import java.io.IOException;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.Principal;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import java.util.function.LongConsumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.core.annotation.AnnotatedElementUtils;
import org.springframework.http.MediaType;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.servlet.mvc.method.annotation.ResponseBodyEmitter;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * Wave 3 Track 3B 韧性回归套件：覆盖网关 W3C traceparent 卫生、SSE 防御性有界解析与坏帧隔离、
 * 熔断器 4xx/429 与 5xx 隔离、单用户并发 AI 流上限与 SmartLifecycle 排水、错误帧脱敏，
 * 以及 ShoppingAiCaseImpl 600 秒租约全路径释放与陈旧轮次防覆盖。
 */
class AiStreamingAndGatewayResilienceTest {

    private static final String SERVICE_KEY = "wave3-resilience-test-only-service-key-987654";
    private static final String VALID_TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    private static final ObjectMapper MAPPER = new ObjectMapper();

    private final List<HttpServer> startedServers = new ArrayList<>();
    private final List<AiStreamEndpoint> startedEndpoints = new ArrayList<>();

    @AfterEach
    void tearDown() {
        MDC.clear();
        Thread.interrupted();
        for (AiStreamEndpoint endpoint : startedEndpoints) {
            try {
                endpoint.stop();
            } catch (RuntimeException ignored) {}
        }
        startedEndpoints.clear();
        for (HttpServer server : startedServers) {
            try {
                server.stop(0);
            } catch (RuntimeException ignored) {}
        }
        startedServers.clear();
    }

    // ==================== 1. W3C traceparent & Header Injection Hygiene ====================

    @Test
    void gatewayPropagatesValidW3cTraceparentAndStripsInvalidOrInjectedCorrelationHeaders() throws Exception {
        AtomicReference<String> seenTraceparent = new AtomicReference<>();
        AtomicReference<String> seenRequestId = new AtomicReference<>();
        HttpServer server = startLoopbackServer();
        server.createContext("/v1/recall", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                seenTraceparent.set(exchange.getRequestHeaders().getFirst("traceparent"));
                seenRequestId.set(exchange.getRequestHeaders().getFirst("X-Request-ID"));
                byte[] body = "{\"query\":\"乌龙茶\",\"terms\":[\"乌龙茶\"]}".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                seenTraceparent.set(exchange.getRequestHeaders().getFirst("traceparent"));
                seenRequestId.set(exchange.getRequestHeaders().getFirst("X-Request-ID"));
                byte[] sse = (
                    "event: started\ndata: {\"mode\":\"STREAMING\"}\n\n" +
                    "event: completed\ndata: {\"answer\":\"ok\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
                    "\"rewrittenQuery\":\"q\",\"warning\":null,\"citations\":[],\"recommendations\":[],\"latencyMs\":5}\n\n"
                ).getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, 0);
                exchange.getResponseBody().write(sse);
            }
        });

        AiGatewayService gateway = newGateway(server);
        AiGatewayDTO.RecallRequest recallReq = new AiGatewayDTO.RecallRequest("乌龙茶", List.of());
        AiGatewayDTO.Query streamReq = sampleQuery("乌龙茶");

        // 1. 合法 W3C traceparent 与合法 requestId 应精确透传给 JSON 与 SSE 两条下游链路。
        MDC.put("traceparent", VALID_TRACEPARENT);
        MDC.put("requestId", "req-w3-valid-001");
        assertEquals("乌龙茶", gateway.recall(recallReq).query());
        assertEquals(VALID_TRACEPARENT, seenTraceparent.get());
        assertEquals("req-w3-valid-001", seenRequestId.get());

        seenTraceparent.set(null);
        seenRequestId.set(null);
        assertEquals("ok", gateway.queryStream(streamReq, null).answer());
        assertEquals(VALID_TRACEPARENT, seenTraceparent.get());
        assertEquals("req-w3-valid-001", seenRequestId.get());

        // 2. 非法、全零、大小写违规或携带 CRLF/控制字符走私的 traceparent 必须被拒绝省略，不得阻断请求。
        for (String badTraceparent : List.of(
            "invalid-traceparent",
            "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
            "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
            "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            VALID_TRACEPARENT.toUpperCase(Locale.ROOT),
            VALID_TRACEPARENT + "\r\nX-Injected: evil",
            VALID_TRACEPARENT + "\r\n",
            "\n" + VALID_TRACEPARENT,
            VALID_TRACEPARENT + "\0",
            VALID_TRACEPARENT + "\t"
        )) {
            seenTraceparent.set("SENTINEL");
            MDC.put("traceparent", badTraceparent);
            MDC.put("requestId", "req-w3-clean");
            assertEquals("乌龙茶", gateway.recall(recallReq).query());
            assertNull(seenTraceparent.get(), "非法 traceparent 不得透传: " + badTraceparent);

            seenTraceparent.set("SENTINEL");
            assertEquals("ok", gateway.queryStream(streamReq, null).answer());
            assertNull(seenTraceparent.get(), "SSE 路径非法 traceparent 不得透传: " + badTraceparent);
        }

        // 3. 携带 CRLF/空格/控制字符的 requestId 不得导致 HttpRequest 抛异常，应回退为服务端新 UUID。
        MDC.remove("traceparent");
        for (String badReqId : List.of("req-1\r\nX-Evil: 1", "req\0null", "req with space", " ")) {
            seenRequestId.set(null);
            MDC.put("requestId", badReqId);
            assertEquals("乌龙茶", gateway.recall(recallReq).query());
            assertNotNull(seenRequestId.get());
            assertDoesNotThrow(() -> UUID.fromString(seenRequestId.get()), "脏 requestId 应回退为合法 UUID");
        }
    }

    // ==================== 2. SSE Bounds, Malformed Frame Isolation & No Secret Leakage ====================

    @Test
    void gatewayIsolatesMalformedNonTerminalSseFramesAndNeverLogsPayloadsOrSecrets() throws Exception {
        String secretPrompt = "PRIVATE_USER_PROMPT_TOKEN_8848";
        String secretBody = "postgresql://admin:TOP_SECRET_DB_PASS@10.2.3.4:5432/campus";
        AtomicReference<String> ssePayload = new AtomicReference<>(
            "event: started\ndata: not-valid-json-started\n\n" +
                "event: heartbeat\ndata: ping-plain-text\n\n" +
                "event: delta\ndata: {\"text\":\"truncated-" +
                secretPrompt +
                "\n\n" +
                "event: progress\ndata: {broken-progress}\n\n" +
                "event: progress\ndata: {\"bytes\":-99}\n\n" +
                "event: proposal_preview\ndata: {broken-preview-" +
                secretBody +
                "}\n\n" +
                "event: progress\ndata: {\"bytes\":64}\n\n" +
                "event: delta\ndata: {\"text\":\"推荐无糖乌龙茶\"}\n\n" +
                "event: completed\ndata: {\"answer\":\"推荐无糖乌龙茶\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
                "\"rewrittenQuery\":\"乌龙茶\",\"warning\":null,\"citations\":[],\"recommendations\":[],\"latencyMs\":11}\n\n"
        );

        HttpServer server = startLoopbackServer();
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                byte[] resp = ssePayload.get().getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, 0);
                exchange.getResponseBody().write(resp);
            }
        });

        Logger gatewayLogger = (Logger) LoggerFactory.getLogger(AiGatewayService.class);
        Level originalLevel = gatewayLogger.getLevel();
        gatewayLogger.setLevel(Level.DEBUG);
        ListAppender<ILoggingEvent> appender = new ListAppender<>();
        appender.start();
        gatewayLogger.addAppender(appender);
        try {
            AiGatewayService gateway = newGateway(server);
            List<Long> seenProgress = new ArrayList<>();
            List<String> seenDeltas = new ArrayList<>();

            // 1. 偶发非终态坏 JSON 帧应被隔离忽略，不影响后续合法帧与最终 completed。
            AiGatewayDTO.Answer answer = gateway.queryStream(sampleQuery(secretPrompt), seenProgress::add, seenDeltas::add);
            assertEquals("推荐无糖乌龙茶", answer.answer());
            assertEquals(List.of(64L), seenProgress);
            assertEquals(List.of("推荐无糖乌龙茶"), seenDeltas);
            assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).state());

            // 2. 终态 completed 坏 JSON 必须快速以 AI0001 失败，不得挂起或泄漏正文。
            ssePayload.set("event: completed\ndata: {\"answer\":\"" + secretBody + "\n\n");
            AppException malformedCompleted = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery(secretPrompt), null));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), malformedCompleted.getCode());
            assertFalse(malformedCompleted.getInfo().contains(secretBody));

            // 3. failed 事件携带敏感下游错误正文必须直接中止，不得解析或回显。
            ssePayload.set("event: failed\ndata: " + secretBody + "\n\n");
            AppException failedEvent = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery(secretPrompt), null));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), failedEvent.getCode());
            assertFalse(failedEvent.getInfo().contains(secretBody));

            // 4. 连续大量垃圾坏帧超过上限必须熔断式快速拒绝，防止垃圾流持续消耗 CPU。
            StringBuilder spam = new StringBuilder();
            for (int i = 0; i < 20; i++) {
                spam.append("event: delta\ndata: {corrupt-").append(i).append("\n\n");
            }
            ssePayload.set(spam.toString());
            AppException floodError = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery(secretPrompt), null));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), floodError.getCode());

            // 5. JSON 非流式端点（/v1/recall）返回坏 JSON 同样绝不得通过 cause 或日志泄漏下游正文或凭据。
            HttpServer jsonServer = startLoopbackServer();
            jsonServer.createContext("/v1/recall", exchange -> {
                try (exchange) {
                    exchange.getRequestBody().readAllBytes();
                    byte[] broken = ("{\"query\":\"" + secretBody + "\",\"api_key\":\"" + SERVICE_KEY + "\" broken").getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(200, broken.length);
                    exchange.getResponseBody().write(broken);
                }
            });
            AiGatewayService jsonGateway = newGateway(jsonServer);
            AppException malformedJson = assertThrows(AppException.class, () -> jsonGateway.recall(new AiGatewayDTO.RecallRequest(secretPrompt, List.of())));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), malformedJson.getCode());
            assertNull(malformedJson.getCause(), "坏 JSON 响应不得挂载含下游正文片段的 Jackson 异常为 cause");
            assertFalse(malformedJson.getInfo().contains(secretBody));
            assertFalse(malformedJson.getMessage().contains(secretBody));

            // 校验 DEBUG 与 WARN 日志全程不含提示词、服务密钥或下游错误正文。
            for (ILoggingEvent event : appender.list) {
                String msg = event.getFormattedMessage();
                assertFalse(msg.contains(secretPrompt), "日志不得泄漏提示词: " + msg);
                assertFalse(msg.contains(secretBody), "日志不得泄漏下游正文: " + msg);
                assertFalse(msg.contains(SERVICE_KEY), "日志不得泄漏服务密钥: " + msg);
            }
        } finally {
            gatewayLogger.detachAppender(appender);
            gatewayLogger.setLevel(originalLevel);
        }
    }

    @Test
    void gatewayEnforcesSseLineEventTotalByteBoundsAndStreamingTimeoutBudget() throws Exception {
        AtomicReference<String> mode = new AtomicReference<>("oversized_line");
        HttpServer server = startLoopbackServer();
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, 0);
                try (OutputStream out = exchange.getResponseBody()) {
                    switch (mode.get()) {
                        case "oversized_line" -> {
                            out.write(("event: delta\ndata: " + "a".repeat(4096) + "\n\n").getBytes(StandardCharsets.UTF_8));
                            out.flush();
                        }
                        case "oversized_event" -> {
                            out.write("event: delta\n".getBytes(StandardCharsets.UTF_8));
                            for (int i = 0; i < 12; i++) {
                                out.write(("data: " + "b".repeat(512) + "\n").getBytes(StandardCharsets.UTF_8));
                            }
                            out.write("\n".getBytes(StandardCharsets.UTF_8));
                            out.flush();
                        }
                        case "oversized_total" -> {
                            byte[] frame = "event: progress\ndata: {\"bytes\":100}\n\n".getBytes(StandardCharsets.UTF_8);
                            for (int i = 0; i < 400; i++) {
                                out.write(frame);
                                out.flush();
                            }
                        }
                        case "slow_drip" -> {
                            byte[] frame = "event: progress\ndata: {\"bytes\":1}\n\n".getBytes(StandardCharsets.UTF_8);
                            for (int i = 0; i < 30; i++) {
                                out.write(frame);
                                out.flush();
                                try {
                                    Thread.sleep(150);
                                } catch (InterruptedException interrupted) {
                                    Thread.currentThread().interrupt();
                                    return;
                                }
                            }
                        }
                        case "giant_line_no_newline" -> {
                            byte[] block = "x".repeat(512).getBytes(StandardCharsets.UTF_8);
                            for (int i = 0; i < 1024; i++) {
                                out.write(block);
                                out.flush();
                            }
                        }
                        case "continuous_fast_drip" -> {
                            byte[] frame = "event: progress\ndata: {\"bytes\":1}\n\n".getBytes(StandardCharsets.UTF_8);
                            for (int i = 0; i < 400; i++) {
                                out.write(frame);
                                out.flush();
                                try {
                                    Thread.sleep(10);
                                } catch (InterruptedException interrupted) {
                                    Thread.currentThread().interrupt();
                                    return;
                                }
                            }
                        }
                        default -> {
                        }
                    }
                } catch (IOException ignored) {
                    // 客户端超限或超时主动取消连接时服务端写失败属预期行为。
                }
            }
        });

        AiGatewayService gateway = newGateway(server);
        gateway.configureCircuitBreakers(false, 5, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ZERO, Clock.systemUTC());
        ReflectionTestUtils.setField(gateway, "maxSseLineChars", 2048);
        ReflectionTestUtils.setField(gateway, "maxSseEventChars", 4096);
        ReflectionTestUtils.setField(gateway, "maxSseTotalBytes", 8192L);

        // 1. 单行超限立即以 AI0001 中止。
        mode.set("oversized_line");
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("q"), null)).getCode());

        // 1b. 无任何换行符的超大单行流必须在达到 maxSseLineChars 时立即中止，绝不无限缓冲导致 OOM。
        mode.set("giant_line_no_newline");
        ReflectionTestUtils.setField(gateway, "maxSseTotalBytes", 1_000_000L);
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("q"), null)).getCode());
        ReflectionTestUtils.setField(gateway, "maxSseTotalBytes", 8192L);

        // 2. 多行拼接事件载荷超限立即以 AI0001 中止。
        mode.set("oversized_event");
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("q"), null)).getCode());

        // 3. 累计流字节超限立即以 AI0001 中止。
        mode.set("oversized_total");
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("q"), null)).getCode());

        // 4. 慢滴答流与高频持续流均必须受总超时预算严格约束并计入熔断器故障。
        mode.set("slow_drip");
        MutableClock clock = new MutableClock(Instant.parse("2026-12-06T12:00:00Z"));
        gateway.configureCircuitBreakers(true, 3, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ZERO, clock);
        ReflectionTestUtils.setField(gateway, "maxSseTotalBytes", 1_000_000L);
        ReflectionTestUtils.setField(gateway, "timeoutSeconds", 1);
        long started = System.nanoTime();
        AppException timeoutEx = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("slow"), bytes -> {}));
        long elapsedMs = (System.nanoTime() - started) / 1_000_000L;
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), timeoutEx.getCode());
        assertTrue(elapsedMs < 3500L, "流式总超时预算应在 ~1s 内中止，实际 elapsedMs=" + elapsedMs);
        assertEquals(1, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());

        mode.set("continuous_fast_drip");
        long fastStarted = System.nanoTime();
        AppException fastTimeoutEx = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("fast"), bytes -> {}));
        long fastElapsedMs = (System.nanoTime() - fastStarted) / 1_000_000L;
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), fastTimeoutEx.getCode());
        assertTrue(fastElapsedMs < 3500L, "持续高频块到达时仍必须在总超时预算内中止，实际 elapsedMs=" + fastElapsedMs);
        assertEquals(2, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());
    }

    // ==================== 3. Circuit Breaker 4xx/429 vs 5xx & Transport Fault Isolation ====================

    @Test
    void circuitBreakerIgnores429And4xxBackpressureButTripsOn5xxAndRecoversAfterOpenWindow() throws Exception {
        AtomicInteger recallStatus = new AtomicInteger(429);
        AtomicInteger recallHits = new AtomicInteger();
        AtomicInteger streamStatus = new AtomicInteger(429);
        AtomicInteger streamHits = new AtomicInteger();
        String secretErrorBody = "SECRET_RATE_LIMIT_DETAIL_TOKEN_777";

        HttpServer server = startLoopbackServer();
        server.createContext("/v1/recall", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                recallHits.incrementAndGet();
                int st = recallStatus.get();
                byte[] body = (st == 200 ? "{\"query\":\"签字笔\",\"terms\":[\"签字笔\"]}" : "{\"detail\":\"" + secretErrorBody + "\"}").getBytes(
                    StandardCharsets.UTF_8
                );
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(st, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                streamHits.incrementAndGet();
                int st = streamStatus.get();
                if (st != 200) {
                    byte[] body = ("{\"detail\":\"" + secretErrorBody + "\"}").getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(st, body.length);
                    exchange.getResponseBody().write(body);
                    return;
                }
                byte[] sse = (
                    "event: progress\ndata: {\"bytes\":8}\n\n" +
                    "event: completed\ndata: {\"answer\":\"恢复正常\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
                    "\"rewrittenQuery\":\"签字笔\",\"warning\":null,\"citations\":[],\"recommendations\":[],\"latencyMs\":5}\n\n"
                ).getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, 0);
                exchange.getResponseBody().write(sse);
            }
        });

        AiGatewayService gateway = newGateway(server);
        MutableClock clock = new MutableClock(Instant.parse("2026-12-06T12:00:00Z"));
        gateway.configureCircuitBreakers(true, 2, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ZERO, clock);

        AiGatewayDTO.RecallRequest recallReq = new AiGatewayDTO.RecallRequest("签字笔", List.of());
        AiGatewayDTO.Query streamReq = sampleQuery("签字笔");

        // 1. 429 与 400/403/404 客户端/背压状态码在超过失败阈值后绝不得触发 recall 或 query 熔断器打开。
        for (int status : new int[] { 429, 429, 400, 403, 404 }) {
            recallStatus.set(status);
            AppException recallEx = assertThrows(AppException.class, () -> gateway.recall(recallReq));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), recallEx.getCode());
            assertFalse(recallEx.getInfo().contains(secretErrorBody));

            streamStatus.set(status);
            AppException streamEx = assertThrows(AppException.class, () -> gateway.queryStream(streamReq, null));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), streamEx.getCode());
            assertFalse(streamEx.getInfo().contains(secretErrorBody));
        }
        assertEquals(5, recallHits.get());
        assertEquals(5, streamHits.get());
        assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).state());
        assertEquals(0, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).snapshot().recentFailures());
        assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).state());
        assertEquals(0, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());

        // 2. 客户端取消同样不得计入熔断器故障。
        streamStatus.set(200);
        for (int i = 0; i < 3; i++) {
            assertThrows(AiTurnCancelledException.class, () ->
                gateway.queryStream(streamReq, bytes -> {
                    throw new AiTurnCancelledException();
                })
            );
        }
        assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).state());
        assertEquals(0, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());

        // 3. 真实 503 达到阈值（2 次）立即触发 OPEN，第 3 次本地快速失败不再访问回环服务端，等待熔断窗后半开恢复。
        recallStatus.set(503);
        assertThrows(AppException.class, () -> gateway.recall(recallReq));
        assertThrows(AppException.class, () -> gateway.recall(recallReq));
        assertEquals(CircuitBreaker.State.OPEN, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).state());
        int hitsBeforeOpen = recallHits.get();
        assertThrows(AppException.class, () -> gateway.recall(recallReq));
        assertEquals(hitsBeforeOpen, recallHits.get(), "OPEN 状态不得再触发下游 HTTP 调用");

        clock.advance(Duration.ofSeconds(15));
        recallStatus.set(200);
        assertEquals("签字笔", gateway.recall(recallReq).query());
        assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).state());

        // 4. 本地准入耗尽（post 与 queryStream）同样不计入下游熔断。
        IAiResourceRepository saturated = mock(IAiResourceRepository.class);
        when(saturated.acquire()).thenThrow(new AppException(ResponseCode.AI_UNAVAILABLE));
        ReflectionTestUtils.setField(gateway, "resources", saturated);
        for (int i = 0; i < 3; i++) {
            assertThrows(AppException.class, () -> gateway.recall(recallReq));
            assertThrows(AppException.class, () -> gateway.queryStream(streamReq, null));
        }
        assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).state());
        assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).state());
    }

    // ==================== 4. AiStreamEndpoint Per-User Cap, Registry Cleanup & Race-Free Stop ====================

    @Test
    void aiStreamEndpointEnforcesPerUserCapCleansUpOnTimeoutErrorCompletionAndDrainsRaceFreeOnStop() throws Exception {
        CountDownLatch userATwoStarted = new CountDownLatch(2);
        CountDownLatch userBStarted = new CountDownLatch(1);
        CountDownLatch userAThirdStarted = new CountDownLatch(1);
        CountDownLatch releaseAll = new CountDownLatch(1);
        AtomicInteger userAStreamSeq = new AtomicInteger();

        IShoppingAiCase shopping = mock(IShoppingAiCase.class);
        when(shopping.chatStream(any(), any(), any(), any(), any(), any(), any(), any())).thenAnswer(inv -> {
            String actor = inv.getArgument(0);
            String question = inv.getArgument(2);
            @SuppressWarnings("unchecked")
            Consumer<String> ready = inv.getArgument(3);
            ready.accept("conv-" + actor);
            if ("user-A".equals(actor)) {
                int seq = userAStreamSeq.incrementAndGet();
                if (seq <= 2) userATwoStarted.countDown();
                else userAThirdStarted.countDown();
            } else if ("user-B".equals(actor)) {
                userBStarted.countDown();
            }
            assertTrue(releaseAll.await(5, TimeUnit.SECONDS));
            return new ChatResult(
                "conv-" + actor,
                new AiAnswerVO("完成:" + question, "LLM", "LOCAL_CHAR_NGRAM_DEMO", question, "", List.of(), List.of(), 5),
                null
            );
        });

        List<ControllableSseEmitter> created = new CopyOnWriteArrayList<>();
        AiStreamEndpoint endpoint = new AiStreamEndpoint(shopping, 4, 8, 5, 2) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                ControllableSseEmitter emitter = new ControllableSseEmitter(timeoutMs);
                created.add(emitter);
                return emitter;
            }
        };
        startedEndpoints.add(endpoint);

        Principal userA = () -> "user-A";
        Principal userB = () -> "user-B";

        // 1. user-A 打开 2 条并发流均放行；第 3 条立即受单用户上限拒绝且不污染活跃注册表。
        ControllableSseEmitter a1 = (ControllableSseEmitter) endpoint.stream(chatReq("conv-a1", "问题1"), userA);
        ControllableSseEmitter a2 = (ControllableSseEmitter) endpoint.stream(chatReq("conv-a2", "问题2"), userA);
        assertTrue(userATwoStarted.await(3, TimeUnit.SECONDS));
        assertEquals(2, endpoint.activeStreamCount());
        assertEquals(2, endpoint.activeStreamCount("user-A"));
        assertEquals(1, endpoint.trackedUserCount());

        AppException capEx = assertThrows(AppException.class, () -> endpoint.stream(chatReq("conv-a3", "问题3"), userA));
        assertEquals(ResponseCode.AI_STREAM_BUSY, capEx.getResponseCode());
        assertEquals(429, capEx.getHttpStatus());
        assertTrue(capEx.getRetryAfterSeconds() > 0L);
        assertEquals(2, endpoint.activeStreamCount("user-A"));

        // 2. user-B 独立享有自己的并发配额，不受 user-A 占满影响。
        ControllableSseEmitter b1 = (ControllableSseEmitter) endpoint.stream(chatReq("conv-b1", "问题B"), userB);
        assertTrue(userBStarted.await(3, TimeUnit.SECONDS));
        assertEquals(3, endpoint.activeStreamCount());
        assertEquals(1, endpoint.activeStreamCount("user-B"));
        assertEquals(2, endpoint.trackedUserCount());

        // 3. onTimeout 与 onError 必须立即原子清理活跃集合与用户分桶，无僵尸 emitter 或空桶残留。
        a1.triggerTimeout();
        assertTrue(a1.completed.get());
        assertEquals(1, endpoint.activeStreamCount("user-A"));
        assertEquals(2, endpoint.activeStreamCount());

        b1.triggerError(new IOException("client reset"));
        assertEquals(0, endpoint.activeStreamCount("user-B"));
        assertEquals(1, endpoint.trackedUserCount(), "user-B 清空后对应分桶键必须删除");

        // 4. user-A 释放出 1 个名额后可重新建立第 3 条有效流。
        ControllableSseEmitter a3 = (ControllableSseEmitter) endpoint.stream(chatReq("conv-a4", "问题4"), userA);
        assertTrue(userAThirdStarted.await(3, TimeUnit.SECONDS));
        assertEquals(2, endpoint.activeStreamCount("user-A"));

        // 5. 并发发起两次 stop()：第二次 stop() 不得抢先杀掉仍在优雅排水的活跃流，且停机后彻底拒绝新流且不复活池。
        Thread stopper1 = new Thread(endpoint::stop, "test-stopper-1");
        Thread stopper2 = new Thread(endpoint::stop, "test-stopper-2");
        stopper1.start();
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
        while (endpoint.isAccepting() && System.nanoTime() < deadline) {
            Thread.sleep(10);
        }
        assertFalse(endpoint.isAccepting());
        stopper2.start();
        Thread.sleep(80);
        assertFalse(a2.completed.get(), "优雅排水窗口内并发 stop() 不得提前强杀在途流");
        assertFalse(a3.completed.get(), "优雅排水窗口内并发 stop() 不得提前强杀在途流");

        AppException postStopEx = assertThrows(AppException.class, () -> endpoint.stream(chatReq("conv-post", "停机后"), userB));
        assertEquals(ResponseCode.SERVICE_UNAVAILABLE, postStopEx.getResponseCode());
        assertEquals(503, postStopEx.getHttpStatus());

        releaseAll.countDown();
        stopper1.join(5000);
        stopper2.join(5000);
        assertFalse(endpoint.isRunning());
        assertFalse(endpoint.isAccepting());
        assertEquals(0, endpoint.activeStreamCount());
        assertEquals(0, endpoint.activeStreamCount("user-A"));
        assertEquals(0, endpoint.trackedUserCount());
        assertTrue(a2.completed.get());
        assertTrue(a3.completed.get());
        assertTrue(a2.events.stream().anyMatch(e -> e.contains("event:completed")));
        assertTrue(a3.events.stream().anyMatch(e -> e.contains("event:completed")));

        // 6. stop() 彻底结束后允许显式 start() 重启恢复服务，并发 burst 仍严格遵守单用户上限且零注册表泄漏。
        endpoint.start();
        assertTrue(endpoint.isRunning());
        assertTrue(endpoint.isAccepting());
        CountDownLatch burstRelease = new CountDownLatch(1);
        CountDownLatch burstStarted = new CountDownLatch(2);
        doAnswer(inv -> {
            burstStarted.countDown();
            assertTrue(burstRelease.await(5, TimeUnit.SECONDS));
            return new ChatResult("conv-burst", new AiAnswerVO("ok", "LLM", "LOCAL_CHAR_NGRAM_DEMO", "q", "", List.of(), List.of(), 2), null);
        })
            .when(shopping)
            .chatStream(any(), any(), any(), any(), any(), any(), any(), any());
        CountDownLatch go = new CountDownLatch(1);
        List<ControllableSseEmitter> burstEmitters = new CopyOnWriteArrayList<>();
        AtomicInteger busyCount = new AtomicInteger();
        List<Thread> burstThreads = new ArrayList<>();
        for (int i = 0; i < 6; i++) {
            final int idx = i;
            Thread t = new Thread(() -> {
                try {
                    go.await(3, TimeUnit.SECONDS);
                    burstEmitters.add((ControllableSseEmitter) endpoint.stream(chatReq("conv-burst-" + idx, "并发问题" + idx), userA));
                } catch (AppException rejected) {
                    if (ResponseCode.AI_STREAM_BUSY == rejected.getResponseCode()) {
                        busyCount.incrementAndGet();
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            });
            burstThreads.add(t);
            t.start();
        }
        go.countDown();
        for (Thread t : burstThreads) t.join(5000);
        assertTrue(burstStarted.await(3, TimeUnit.SECONDS));
        assertEquals(2, endpoint.activeStreamCount("user-A"), "并发突发场景下单用户活跃流绝不得突破上限 2");
        assertEquals(4, busyCount.get(), "超出的 4 条并发流应立即以 429 AI_STREAM_BUSY 拒绝");
        burstRelease.countDown();
        for (ControllableSseEmitter emitter : burstEmitters) awaitCompleted(emitter);
        assertEquals(0, endpoint.activeStreamCount());
        assertEquals(0, endpoint.trackedUserCount());
    }

    @Test
    void aiStreamEndpointSanitizesErrorFramesAgainstStackTracesSqlUrlsAndSecrets() throws Exception {
        String sensitiveSqlAndSecret = "SELECT * FROM iam_user WHERE token='SECRET_KEY_123' at jdbc:mysql://root:pw@10.0.0.8:3306/campus";
        AtomicReference<RuntimeException> nextFailure = new AtomicReference<>();
        CountDownLatch finished = new CountDownLatch(1);

        IShoppingAiCase shopping = mock(IShoppingAiCase.class);
        when(shopping.chatStream(any(), any(), any(), any(), any(), any(), any(), any())).thenAnswer(inv -> {
            try {
                throw nextFailure.get();
            } finally {
                finished.countDown();
            }
        });

        AiStreamEndpoint endpoint = new AiStreamEndpoint(shopping, 2, 4, 2, 4) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                return new ControllableSseEmitter(timeoutMs);
            }
        };
        startedEndpoints.add(endpoint);

        // 1. 未预期 RuntimeException（含 SQL/URL/凭据/异常类名）仅发受控 UN_ERROR，data 恒为 null。
        nextFailure.set(new IllegalStateException(sensitiveSqlAndSecret));
        ControllableSseEmitter runtimeFailEmitter = (ControllableSseEmitter) endpoint.stream(
            chatReq("SELECT * FROM users; http://internal:8100/secret", "测试脱敏"),
            () -> "buyer-1"
        );
        assertTrue(finished.await(3, TimeUnit.SECONDS));
        awaitCompleted(runtimeFailEmitter);
        assertEquals(0, endpoint.activeStreamCount());
        assertEquals(0, endpoint.trackedUserCount());
        String runtimeEvents = String.join("\n", runtimeFailEmitter.events);
        assertTrue(runtimeEvents.contains("event:error"));
        assertTrue(runtimeEvents.contains("errorCode=0001"));
        assertTrue(runtimeEvents.contains("data=null"));
        assertTrue(runtimeEvents.contains("conversationId=null"), "非法/含 SQL 与 URL 的会话 ID 不得原样回显在错误帧中");
        assertFalse(runtimeEvents.contains("SELECT"));
        assertFalse(runtimeEvents.contains("SECRET_KEY_123"));
        assertFalse(runtimeEvents.contains("jdbc:mysql"));
        assertFalse(runtimeEvents.contains("10.0.0.8"));
        assertFalse(runtimeEvents.contains("IllegalStateException"));

        // 2. 即使异常子类返回非白名单错误码，也必须被白名单收口为 UN_ERROR，且合法白名单业务码正常透出。
        CountDownLatch secondDone = new CountDownLatch(1);
        AppException spoofedAppEx = new AppException(ResponseCode.AI_UNAVAILABLE) {
            @Override
            public String getCode() {
                return "http://secret.internal/stack\njava.sql.SQLException";
            }
        };
        doAnswer(inv -> {
            try {
                throw spoofedAppEx;
            } finally {
                secondDone.countDown();
            }
        })
            .when(shopping)
            .chatStream(any(), any(), any(), any(), any(), any(), any(), any());
        ControllableSseEmitter spoofedEmitter = (ControllableSseEmitter) endpoint.stream(chatReq("conv-safe-1", "测试白名单"), () -> "buyer-1");
        assertTrue(secondDone.await(3, TimeUnit.SECONDS));
        awaitCompleted(spoofedEmitter);
        String spoofedEvents = String.join("\n", spoofedEmitter.events);
        assertTrue(spoofedEvents.contains("conversationId=conv-safe-1"), "actual events=" + spoofedEvents);
        assertTrue(spoofedEvents.contains("errorCode=0001"), "actual events=" + spoofedEvents);
        assertFalse(spoofedEvents.contains("SQLException"));
        assertFalse(spoofedEvents.contains("secret.internal"));

        // 3. 合法白名单业务码（AI0001）与合法会话 ID 正常透出，且 data 仍严格为 null。
        CountDownLatch thirdDone = new CountDownLatch(1);
        doAnswer(inv -> {
            try {
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            } finally {
                thirdDone.countDown();
            }
        })
            .when(shopping)
            .chatStream(any(), any(), any(), any(), any(), any(), any(), any());
        ControllableSseEmitter knownErrorEmitter = (ControllableSseEmitter) endpoint.stream(chatReq("conv-safe-2", "测试已知业务码"), () -> "buyer-1");
        assertTrue(thirdDone.await(3, TimeUnit.SECONDS));
        awaitCompleted(knownErrorEmitter);
        String knownEvents = String.join("\n", knownErrorEmitter.events);
        assertTrue(knownEvents.contains("conversationId=conv-safe-2"));
        assertTrue(knownEvents.contains("errorCode=AI0001"));
        assertTrue(knownEvents.contains("data=null"));
    }

    // ==================== 5. ShoppingAiCaseImpl Lease Release, Client Disconnect & Stale Turn Protection ====================

    @Test
    void shoppingAiCaseDeclaresNonTransactionalBoundariesAndReleasesLeaseOnFailureCancelInterruptAndClientDisconnect() throws Exception {
        // 1. 反射确认全部长耗时 AI 入口均显式声明 Propagation.NEVER，绝不在远程调用期间持有数据库事务或行锁。
        for (Method method : ShoppingAiCaseImpl.class.getDeclaredMethods()) {
            if (Set.of("debugRetrieval", "chat", "chatStream").contains(method.getName())) {
                Transactional tx = AnnotatedElementUtils.findMergedAnnotation(method, Transactional.class);
                assertNotNull(tx, "长耗时入口应显式声明 Propagation.NEVER: " + method);
                assertEquals(Propagation.NEVER, tx.propagation(), "不得在 AI 长调用入口开启事务: " + method);
            }
        }

        // 2. 场景 A：下游失败与 delta 回调期取消，均可靠释放精确 turn_token 租约。
        Clock fixedClock = Clock.fixed(Instant.parse("2026-12-06T12:00:00Z"), ZoneOffset.UTC);
        var conversations = mock(IConversationService.class);
        var proposals = mock(IProposalService.class);
        var engine = mock(IAiEnginePort.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        var turns = mock(IConversationTurnCase.class);

        when(conversations.messages(anyString(), anyString(), anyInt())).thenReturn(List.of());
        when(proposals.proposals(anyString(), anyString())).thenReturn(List.of());
        when(knowledge.readableScope(anyString())).thenReturn(List.of());
        when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO("笔记本", List.of("笔记本")));
        when(engine.semanticProductRanks(anyString(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(anyList())).thenReturn(List.of());
        when(inventory.stocks(anyList())).thenReturn(List.of());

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

        ConversationTurnVO failTurn = new ConversationTurnVO("conv-fail", "buyer-1", "tok-fail-1");
        when(conversations.beginTurn("buyer-1", "conv-fail", "推荐笔记本")).thenReturn(failTurn);
        when(conversations.turnStatus("buyer-1", "conv-fail")).thenReturn(new ConversationTurnStatusVO("conv-fail", "RUNNING", null));
        when(engine.query(any())).thenThrow(new AppException(ResponseCode.AI_UNAVAILABLE));

        assertEquals(
            ResponseCode.AI_UNAVAILABLE.getCode(),
            assertThrows(AppException.class, () -> useCase.chat("buyer-1", "conv-fail", "推荐笔记本")).getCode()
        );
        verify(conversations).releaseTurn(failTurn);
        verifyNoInteractions(turns);

        // delta 流式回调期间出现 CANCEL_REQUESTED（即使无 progress 帧）也必须中止并释放租约。
        ConversationTurnVO cancelTurn = new ConversationTurnVO("conv-cancel", "buyer-1", "tok-cancel-1");
        when(conversations.beginTurn("buyer-1", "conv-cancel", "推荐笔记本")).thenReturn(cancelTurn);
        AtomicReference<String> cancelStatus = new AtomicReference<>("RUNNING");
        when(conversations.turnStatus("buyer-1", "conv-cancel")).thenAnswer(inv -> new ConversationTurnStatusVO("conv-cancel", cancelStatus.get(), null));
        when(engine.queryStream(any(), any(), any())).thenAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<String> deltaCb = inv.getArgument(2);
            cancelStatus.set("CANCEL_REQUESTED");
            deltaCb.accept("第一段增量");
            return new AiAnswerVO("不应到达", "LLM", "LOCAL_CHAR_NGRAM_DEMO", "笔记本", "", List.of(), List.of(), 5);
        });

        assertThrows(AiTurnCancelledException.class, () -> useCase.chatStream("buyer-1", "conv-cancel", "推荐笔记本", id -> {}, s -> {}, d -> {}, b -> {}));
        verify(conversations).releaseTurn(cancelTurn);
        verifyNoInteractions(turns);

        // 即使 progress 回调为 null，只要提供 deltaListener 仍必须走流式引擎并在取消时释放租约。
        ConversationTurnVO deltaOnlyTurn = new ConversationTurnVO("conv-delta-only", "buyer-1", "tok-delta-only-1");
        when(conversations.beginTurn("buyer-1", "conv-delta-only", "推荐笔记本")).thenReturn(deltaOnlyTurn);
        AtomicReference<String> deltaOnlyStatus = new AtomicReference<>("RUNNING");
        when(conversations.turnStatus("buyer-1", "conv-delta-only")).thenAnswer(inv ->
            new ConversationTurnStatusVO("conv-delta-only", deltaOnlyStatus.get(), null)
        );
        doAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<String> deltaCb = inv.getArgument(2);
            deltaOnlyStatus.set("CANCEL_REQUESTED");
            deltaCb.accept("仅增量流");
            return new AiAnswerVO("不应到达", "LLM", "LOCAL_CHAR_NGRAM_DEMO", "笔记本", "", List.of(), List.of(), 5);
        })
            .when(engine)
            .queryStream(any(), isNull(), any());
        assertThrows(AiTurnCancelledException.class, () -> useCase.chatStream("buyer-1", "conv-delta-only", "推荐笔记本", id -> {}, s -> {}, d -> {}, null));
        verify(conversations).releaseTurn(deltaOnlyTurn);
        verifyNoInteractions(turns);

        // 3. 场景 B：线程在下游等待期间被中断（例如停机排水超时 shutdownNow），释放租约时必须临时清除中断位并事后恢复。
        ConversationTurnVO interruptedTurn = new ConversationTurnVO("conv-interrupt", "buyer-1", "tok-int-1");
        when(conversations.beginTurn("buyer-1", "conv-interrupt", "推荐笔记本")).thenReturn(interruptedTurn);
        when(conversations.turnStatus("buyer-1", "conv-interrupt")).thenReturn(new ConversationTurnStatusVO("conv-interrupt", "RUNNING", null));
        AtomicBoolean interruptFlagDuringRelease = new AtomicBoolean(true);
        doAnswer(inv -> {
            interruptFlagDuringRelease.set(Thread.currentThread().isInterrupted());
            return null;
        })
            .when(conversations)
            .releaseTurn(interruptedTurn);
        doAnswer(inv -> {
            Thread.currentThread().interrupt();
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        })
            .when(engine)
            .queryStream(any(), any(), any());

        try {
            assertThrows(AppException.class, () -> useCase.chatStream("buyer-1", "conv-interrupt", "推荐笔记本", id -> {}, s -> {}, d -> {}, b -> {}));
            assertFalse(interruptFlagDuringRelease.get(), "释放租约访问数据库期间中断标记必须临时清除，避免连接池借用失败导致租约泄漏");
            assertTrue(Thread.currentThread().isInterrupted(), "释放租约完成后必须忠实恢复线程中断状态");
        } finally {
            Thread.interrupted();
        }

        // 4. 场景 C：AiStreamEndpoint 流式发送期间客户端断线（Broken pipe），下游随后失败时租约与端点注册表仍必须完全释放。
        ConversationTurnVO disconnectTurn = new ConversationTurnVO("conv-disc", "buyer-1", "tok-disc-1");
        CountDownLatch releaseObserved = new CountDownLatch(1);
        when(conversations.beginTurn("buyer-1", "conv-disc", "推荐笔记本")).thenReturn(disconnectTurn);
        when(conversations.turnStatus("buyer-1", "conv-disc")).thenReturn(new ConversationTurnStatusVO("conv-disc", "RUNNING", null));
        doAnswer(inv -> {
            releaseObserved.countDown();
            return null;
        })
            .when(conversations)
            .releaseTurn(disconnectTurn);
        doAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<String> deltaCb = inv.getArgument(2);
            deltaCb.accept("触发断线发送");
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        })
            .when(engine)
            .queryStream(any(), any(), any(), any());

        ControllableSseEmitter brokenEmitter = new ControllableSseEmitter(120_000L);
        brokenEmitter.failSendOnDelta.set(true);
        AiStreamEndpoint disconnectEndpoint = new AiStreamEndpoint(useCase, 2, 4, 2, 4) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                return brokenEmitter;
            }
        };
        startedEndpoints.add(disconnectEndpoint);

        disconnectEndpoint.stream(chatReq("conv-disc", "推荐笔记本"), () -> "buyer-1");
        assertTrue(releaseObserved.await(3, TimeUnit.SECONDS), "客户端流中断线后下游失败仍必须释放 600 秒租约");
        awaitCompleted(brokenEmitter);
        assertEquals(0, disconnectEndpoint.activeStreamCount());
        assertEquals(0, disconnectEndpoint.trackedUserCount());
    }

    @Test
    void expiredOrReplacedTurnCannotOverwriteNewerTurnOrReleaseNewerLease() {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-06T12:00:00Z"));
        InMemoryLeaseRepository repo = new InMemoryLeaseRepository(clock);
        ConversationServiceImpl conversationService = new ConversationServiceImpl(repo, clock);
        IProposalService proposalService = mock(IProposalService.class);
        ConversationTurnCaseImpl turnCase = new ConversationTurnCaseImpl(conversationService, proposalService);

        String convId = "conv-stale-race";
        repo.createConversation(new ConversationVO(convId, "buyer-1", "测试会话", clock.instant()));

        var engine = mock(IAiEnginePort.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        when(knowledge.readableScope("buyer-1")).thenReturn(List.of());
        when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO("测试", List.of("测试")));
        when(engine.semanticProductRanks(anyString(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(anyList())).thenReturn(List.of());
        when(inventory.stocks(anyList())).thenReturn(List.of());

        AtomicReference<ConversationTurnVO> newerTurnHolder = new AtomicReference<>();
        // 模拟旧轮次在远程 AI 调用期间耗时超过 600 秒租约，新轮次在旧轮次返回前已接管同一会话。
        when(engine.query(any())).thenAnswer(inv -> {
            clock.advance(Duration.ofSeconds(601));
            newerTurnHolder.set(conversationService.beginTurn("buyer-1", convId, "新问题"));
            return new AiAnswerVO("旧轮次迟到答案", "LLM", "LOCAL_CHAR_NGRAM_DEMO", "旧问题", "", List.of(), List.of(), 50);
        });

        ShoppingAiCaseImpl useCase = new ShoppingAiCaseImpl(
            conversationService,
            proposalService,
            engine,
            knowledge,
            catalog,
            inventory,
            accounts,
            clock,
            turnCase,
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", "")
        );

        AppException conflict = assertThrows(AppException.class, () -> useCase.chat("buyer-1", convId, "旧问题"));
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), conflict.getCode());

        // 断言：旧轮次绝不能写入任何消息，也不能清除新轮次的 turn_token 租约！
        ConversationTurnVO newerTurn = newerTurnHolder.get();
        assertNotNull(newerTurn);
        assertEquals(newerTurn.token(), repo.activeToken(convId), "旧轮次释放失败清理绝不得覆盖或清除新轮次租约");
        assertTrue(repo.messages(convId, 20).isEmpty(), "旧轮次迟到提交绝不得写入任何消息");

        // 新轮次可以正常原子完成并释放租约。
        turnCase.complete(newerTurn, "新问题", "新答案", List.of(), List.of(), clock.instant().plusSeconds(600), "");
        assertNull(repo.activeToken(convId));
        List<MessageVO> saved = repo.messages(convId, 20);
        assertEquals(2, saved.size());
        assertEquals("新问题", saved.get(0).content());
        assertEquals("新答案", saved.get(1).content());

        // 同样验证：租约已自然过期进入 IDLE（尚无新轮次）时，旧轮次在 ensureTurnActive 阶段即快速失败且不落库。
        doAnswer(inv -> {
            clock.advance(Duration.ofSeconds(601));
            return new AiAnswerVO("已过期空闲答案", "LLM", "LOCAL_CHAR_NGRAM_DEMO", "过期问题", "", List.of(), List.of(), 20);
        })
            .when(engine)
            .query(any());
        AppException expiredConflict = assertThrows(AppException.class, () -> useCase.chat("buyer-1", convId, "过期问题"));
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), expiredConflict.getCode());
        assertEquals(2, repo.messages(convId, 20).size(), "租约过期进入 IDLE 后不得写入消息");
        assertNull(repo.activeToken(convId));
    }

    // ==================== Test Fixtures ====================

    private HttpServer startLoopbackServer() throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.setExecutor(Executors.newCachedThreadPool());
        server.start();
        startedServers.add(server);
        return server;
    }

    private AiGatewayService newGateway(HttpServer server) {
        AiGatewayService gateway = new AiGatewayService();
        ReflectionTestUtils.setField(gateway, "resources", new AiResourceRepository(new DefaultListableBeanFactory().getBeanProvider(RedisClients.class), 4));
        ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:" + server.getAddress().getPort());
        ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "mapper", MAPPER);
        return gateway;
    }

    private static AiGatewayDTO.Query sampleQuery(String question) {
        return new AiGatewayDTO.Query(question, List.of(), List.of(), List.of(), question, List.of(), List.of());
    }

    private static ChatRequestDTO chatReq(String conversationId, String question) {
        ChatRequestDTO req = new ChatRequestDTO();
        req.setConversationId(conversationId);
        req.setQuestion(question);
        return req;
    }

    private static void awaitCompleted(ControllableSseEmitter emitter) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        while (!emitter.completed.get() && System.nanoTime() < deadline) {
            Thread.sleep(10);
        }
        assertTrue(emitter.completed.get(), "SseEmitter 应在限定时间内完成");
    }

    /** 可触发 onCompletion / onTimeout / onError 及模拟发送断线的受控 SseEmitter 替身。 */
    private static final class ControllableSseEmitter extends SseEmitter {

        final List<String> events = new CopyOnWriteArrayList<>();
        final AtomicBoolean completed = new AtomicBoolean(false);
        final AtomicBoolean failSendOnDelta = new AtomicBoolean(false);
        private volatile Runnable completionCallback;
        private volatile Runnable timeoutCallback;
        private volatile Consumer<Throwable> errorCallback;

        ControllableSseEmitter(long timeoutMs) {
            super(timeoutMs);
        }

        @Override
        public void onCompletion(Runnable callback) {
            this.completionCallback = callback;
        }

        @Override
        public void onTimeout(Runnable callback) {
            this.timeoutCallback = callback;
        }

        @Override
        public void onError(Consumer<Throwable> callback) {
            this.errorCallback = callback;
        }

        void triggerTimeout() {
            Runnable cb = this.timeoutCallback;
            if (cb != null) cb.run();
        }

        void triggerError(Throwable error) {
            Consumer<Throwable> cb = this.errorCallback;
            if (cb != null) cb.accept(error);
        }

        @Override
        public void send(SseEventBuilder builder) throws IOException {
            StringBuilder line = new StringBuilder();
            for (ResponseBodyEmitter.DataWithMediaType item : builder.build()) {
                line.append(item.getData());
            }
            String rendered = line.toString();
            if (failSendOnDelta.get() && rendered.contains("event:delta")) {
                throw new IOException("Broken pipe");
            }
            events.add(rendered);
        }

        @Override
        public void send(Object object, MediaType mediaType) {
            events.add(String.valueOf(object));
        }

        @Override
        public void complete() {
            if (completed.compareAndSet(false, true)) {
                Runnable cb = this.completionCallback;
                if (cb != null) cb.run();
            }
        }
    }

    /** 确定性可变时钟，用于精确验证 600 秒会话租约超时与熔断半开恢复窗口。 */
    private static final class MutableClock extends Clock {

        private final AtomicLong epochMillis;

        MutableClock(Instant initial) {
            this.epochMillis = new AtomicLong(initial.toEpochMilli());
        }

        void advance(Duration delta) {
            epochMillis.addAndGet(delta.toMillis());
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
            return Instant.ofEpochMilli(epochMillis.get());
        }
    }

    /** 精确模拟 MySQL ai_conversation 600s 租约 CAS 语义的内存仓储替身，用于验证陈旧轮次防覆盖。 */
    private static final class InMemoryLeaseRepository implements IConversationRepository {

        private final Clock clock;
        private final Map<String, ConversationRow> conversations = new ConcurrentHashMap<>();
        private final Map<String, List<MessageVO>> messagesByConv = new ConcurrentHashMap<>();

        InMemoryLeaseRepository(Clock clock) {
            this.clock = clock;
        }

        String activeToken(String id) {
            ConversationRow row = conversations.get(id);
            if (row == null) return null;
            synchronized (row) {
                return row.turnToken;
            }
        }

        @Override
        public void createConversation(ConversationVO c) {
            conversations.put(c.id(), new ConversationRow(c));
            messagesByConv.computeIfAbsent(c.id(), ignored -> new CopyOnWriteArrayList<>());
        }

        @Override
        public ConversationVO conversation(String id) {
            ConversationRow row = conversations.get(id);
            return row == null ? null : row.vo;
        }

        @Override
        public List<ConversationVO> conversations(String user, int offset, int size) {
            return List.of();
        }

        @Override
        public List<MessageVO> messages(String id, int limit) {
            return List.copyOf(messagesByConv.getOrDefault(id, List.of()));
        }

        @Override
        public void append(MessageVO m) {
            messagesByConv.computeIfAbsent(m.conversationId(), ignored -> new CopyOnWriteArrayList<>()).add(m);
        }

        @Override
        public boolean updateActivity(String id, String actor, Instant lastActiveAt, String summary) {
            ConversationRow row = conversations.get(id);
            if (row == null || !actor.equals(row.vo.userId())) return false;
            synchronized (row) {
                row.vo = new ConversationVO(row.vo.id(), row.vo.userId(), row.vo.title(), row.vo.createdAt(), lastActiveAt, summary);
                return true;
            }
        }

        @Override
        public boolean claimTurn(String id, String actor, String token) {
            ConversationRow row = conversations.get(id);
            if (row == null || !actor.equals(row.vo.userId())) return false;
            Instant now = clock.instant();
            synchronized (row) {
                if (row.turnToken != null && row.turnExpiresAt != null && row.turnExpiresAt.isAfter(now)) {
                    return false;
                }
                row.turnToken = token;
                row.turnExpiresAt = now.plusSeconds(600);
                row.turnStatus = "RUNNING";
                row.cancelRequestedAt = null;
                return true;
            }
        }

        @Override
        public boolean finishTurn(ConversationTurnVO turn) {
            ConversationRow row = conversations.get(turn.conversationId());
            if (row == null || !turn.userId().equals(row.vo.userId())) return false;
            Instant now = clock.instant();
            synchronized (row) {
                if (!turn.token().equals(row.turnToken) || !"RUNNING".equals(row.turnStatus) || row.turnExpiresAt == null || !row.turnExpiresAt.isAfter(now)) {
                    return false;
                }
                row.turnToken = null;
                row.turnExpiresAt = null;
                row.turnStatus = "IDLE";
                row.cancelRequestedAt = null;
                return true;
            }
        }

        @Override
        public void releaseTurn(ConversationTurnVO turn) {
            ConversationRow row = conversations.get(turn.conversationId());
            if (row == null || !turn.userId().equals(row.vo.userId())) return;
            synchronized (row) {
                if (turn.token().equals(row.turnToken)) {
                    row.turnToken = null;
                    row.turnExpiresAt = null;
                    row.turnStatus = "IDLE";
                    row.cancelRequestedAt = null;
                }
            }
        }

        @Override
        public ConversationTurnStatusVO turnStatus(String id, String actor) {
            ConversationRow row = conversations.get(id);
            if (row == null || !actor.equals(row.vo.userId())) return null;
            Instant now = clock.instant();
            synchronized (row) {
                String effectiveStatus =
                    row.turnToken == null || row.turnExpiresAt == null || !row.turnExpiresAt.isAfter(now)
                        ? "IDLE"
                        : row.turnStatus == null
                          ? "RUNNING"
                          : row.turnStatus;
                return new ConversationTurnStatusVO(id, effectiveStatus, row.cancelRequestedAt);
            }
        }

        @Override
        public boolean requestTurnCancel(String id, String actor) {
            ConversationRow row = conversations.get(id);
            if (row == null || !actor.equals(row.vo.userId())) return false;
            Instant now = clock.instant();
            synchronized (row) {
                if (row.turnToken == null || !"RUNNING".equals(row.turnStatus) || row.turnExpiresAt == null || !row.turnExpiresAt.isAfter(now)) {
                    return false;
                }
                row.turnStatus = "CANCEL_REQUESTED";
                row.cancelRequestedAt = now;
                return true;
            }
        }

        private static final class ConversationRow {

            ConversationVO vo;
            String turnToken;
            Instant turnExpiresAt;
            String turnStatus = "IDLE";
            Instant cancelRequestedAt;

            ConversationRow(ConversationVO vo) {
                this.vo = vo;
            }
        }
    }
}
