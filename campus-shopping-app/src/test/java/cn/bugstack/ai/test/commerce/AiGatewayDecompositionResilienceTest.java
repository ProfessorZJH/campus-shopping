package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.gateway.GatewayCircuitBreaker;
import cn.bugstack.ai.infrastructure.gateway.dto.AiGatewayDTO;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Modifier;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.LockSupport;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.stereotype.Service;
import org.springframework.test.util.ReflectionTestUtils;

/**
 * Wave 4 Track 4A 网关拆分与 SSE/HTTP 传输韧性测试套件：
 * 覆盖奇数 TCP 字节分片 UTF-8 中文/Emoji 零乱码重组、WHATWG CRLF/LF/CR 行尾与控制字段解析、
 * 无换行超大单行/总字节/坏帧洪泛边界、传输层脱敏与 4xx/429 vs 5xx 熔断分离及中止资源清理。
 */
class AiGatewayDecompositionResilienceTest {

    private static final String SERVICE_KEY = "wave4-track4a-test-only-service-key-778899";
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final Instant BASE_TIME = Instant.parse("2026-12-06T14:00:00Z");

    private final List<HttpServer> startedServers = new ArrayList<>();
    private final List<ServerSocket> startedRawSockets = new ArrayList<>();
    private final List<ExecutorService> startedExecutors = new ArrayList<>();

    @AfterEach
    void tearDown() {
        MDC.clear();
        Thread.interrupted();
        for (HttpServer server : startedServers) {
            try {
                server.stop(0);
            } catch (RuntimeException ignored) {}
        }
        startedServers.clear();
        for (ServerSocket socket : startedRawSockets) {
            try {
                socket.close();
            } catch (IOException ignored) {}
        }
        startedRawSockets.clear();
        for (ExecutorService executor : startedExecutors) {
            executor.shutdownNow();
        }
        startedExecutors.clear();
    }

    @Test
    void utf8MultiByteChineseAndEmojiSplitAcrossOddTcpChunksDecodesWithoutCorruption() throws Exception {
        String deltaPart1 = "东湖便利店无糖乌龙茶🍵";
        String deltaPart2 = "与校园热干面🍜推荐🎉";
        String expectedAnswer = deltaPart1 + deltaPart2;
        String previewReason = "无糖解腻🍵适合夜宵🍜";
        String previewNote = "校园自提极速达🎉";

        String ssePayload =
            "event: started\n" +
            "data: {\"mode\":\"STREAMING\"}\n\n" +
            "event: progress\n" +
            "data: {\"bytes\":128}\n\n" +
            "event: proposal_preview\n" +
            "data: {\"recommendations\":[{\"skuId\":\"sku-tea-01\",\"quantity\":2,\"reason\":\"" +
            previewReason +
            "\"}],\"note\":\"" +
            previewNote +
            "\"}\n\n" +
            "event: delta\n" +
            "data: {\"text\":\"" +
            deltaPart1 +
            "\"}\n\n" +
            "event: delta\n" +
            "data: {\"text\":\"" +
            deltaPart2 +
            "\"}\n\n" +
            "event: completed\n" +
            "data: {\"answer\":\"" +
            expectedAnswer +
            "\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
            "\"rewrittenQuery\":\"无糖乌龙茶热干面\",\"warning\":null,\"citations\":[],\"recommendations\":[],\"latencyMs\":9}\n\n";
        byte[] raw = ssePayload.getBytes(StandardCharsets.UTF_8);

        int[][] chunkPatterns = new int[][] { { 1 }, { 2 }, { 3 }, { 1, 2, 3, 2, 1, 3 } };
        for (int[] pattern : chunkPatterns) {
            TrackingPermitRepository permitRepo = new TrackingPermitRepository(2);
            int port = startChunkedRawSseServer(raw, pattern, false);
            AiGatewayService gateway = newGateway(port, permitRepo, 10);

            AtomicLong seenProgress = new AtomicLong(-1L);
            List<String> seenDeltas = new ArrayList<>();
            List<AiGatewayDTO.ProposalPreview> seenPreviews = new ArrayList<>();

            AiGatewayDTO.Answer answer = gateway.queryStream(sampleQuery("无糖乌龙茶热干面"), seenProgress::set, seenDeltas::add, seenPreviews::add);

            assertEquals(expectedAnswer, answer.answer());
            assertEquals(expectedAnswer, String.join("", seenDeltas));
            assertEquals(128L, seenProgress.get());
            assertEquals(1, seenPreviews.size());
            assertEquals(previewReason, seenPreviews.get(0).recommendations().get(0).reason());
            assertEquals(previewNote, seenPreviews.get(0).note());
            assertFalse(answer.answer().contains("\uFFFD"), "多字节 UTF-8 跨奇偶分片解码不得产生 U+FFFD 替换符");
            assertFalse(String.join("", seenDeltas).contains("\uFFFD"));
            assertEquals(0, permitRepo.inFlight());
            assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).state());
            assertEquals(0, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());
        }
    }

    @Test
    void sseNormalizesMixedCrlfLfCrLineEndingsCommentsMultilineDataAndControlFields() throws Exception {
        // 混合 UTF-8 BOM、:keep-alive 注释、id:/retry: 控制字段、纯 CR、纯 LF、跨分片 CRLF 及多行 data: 拼接 JSON。
        String ssePayload =
            "\uFEFF" +
            ":keep-alive initial comment\r\n" +
            "retry: 3000\r" +
            "id: evt-cr-1\r" +
            "event: progress\r" +
            ":comment inside cr event\r" +
            "data: {\"bytes\":21}\r" +
            "\r" +
            "event: delta\n" +
            "id: evt-lf-2\n" +
            "retry: not-a-number\n" +
            "data: {\"text\":\"校园\"}\n" +
            "\n" +
            ":keep-alive before multiline crlf\r\n" +
            "event: delta\r\n" +
            "id: bad\0ignored\r\n" +
            "retry: 1500\r\n" +
            "data: {\r\n" +
            "data:   \"text\": \"导购\"\r\n" +
            "data: }\r\n" +
            "\r\n" +
            "event: proposal_preview\n" +
            "data: {\r" +
            "data:   \"skuIds\": [\"sku-w4-01\"],\r\n" +
            "data:   \"summary\": \"多行预览备注\"\n" +
            "data: }\n" +
            "\r" +
            ":keep-alive before completed\n" +
            "event: completed\r\n" +
            "id: evt-final\r\n" +
            "data: {\r\n" +
            "data:   \"answer\": \"校园导购完成\",\r\n" +
            "data:   \"mode\": \"LLM\",\r\n" +
            "data:   \"retrievalMode\": \"LOCAL_CHAR_NGRAM_DEMO\",\r\n" +
            "data:   \"rewrittenQuery\": \"校园导购\",\r\n" +
            "data:   \"warning\": null,\r\n" +
            "data:   \"citations\": [],\r\n" +
            "data:   \"recommendations\": [],\r\n" +
            "data:   \"latencyMs\": 7\r\n" +
            "data: }\r\n" +
            "\r\n";

        byte[] raw = ssePayload.getBytes(StandardCharsets.UTF_8);
        TrackingPermitRepository permitRepo = new TrackingPermitRepository(2);
        // 1 字节分片确保每组 \r\n 均被拆在两个不同 TCP chunk 边界上，验证 pendingCr 跨分片状态机。
        int port = startChunkedRawSseServer(raw, new int[] { 1 }, false);
        AiGatewayService gateway = newGateway(port, permitRepo, 10);

        List<Long> progresses = new ArrayList<>();
        List<String> deltas = new ArrayList<>();
        List<AiGatewayDTO.ProposalPreview> previews = new ArrayList<>();

        AiGatewayDTO.Answer answer = gateway.queryStream(sampleQuery("校园导购"), progresses::add, deltas::add, previews::add);

        assertEquals("校园导购完成", answer.answer());
        assertEquals(List.of(21L), progresses);
        assertEquals(List.of("校园", "导购"), deltas);
        assertEquals(1, previews.size());
        assertEquals("sku-w4-01", previews.get(0).recommendations().get(0).skuId());
        assertEquals("多行预览备注", previews.get(0).note());
        assertEquals(0, permitRepo.inFlight());
        assertEquals(0, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());
    }

    @Test
    void sseAbortsImmediatelyOnGiantNoNewlineLineTotalByteCapEventNameCapAndMalformedFrameFlood() throws Exception {
        AtomicReference<String> mode = new AtomicReference<>("giant_no_newline");
        AtomicLong giantBytesWritten = new AtomicLong();

        HttpServer server = startLoopbackServer();
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                exchange.sendResponseHeaders(200, 0);
                try (OutputStream out = exchange.getResponseBody()) {
                    switch (mode.get()) {
                        case "giant_no_newline" -> {
                            giantBytesWritten.set(0L);
                            byte[] block = "x".repeat(512).getBytes(StandardCharsets.UTF_8);
                            for (int i = 0; i < 4096; i++) {
                                out.write(block);
                                out.flush();
                                giantBytesWritten.addAndGet(block.length);
                                // 轻微节流避免 Linux 回环 TCP 发送缓冲在异步 cancel 生效前瞬间吞下整整 2 MiB，同时仍严格保留 < 2_000_000L 断言。
                                if ((i & 7) == 7) {
                                    LockSupport.parkNanos(200_000L);
                                }
                            }
                        }
                        case "oversized_event_name" -> {
                            out.write(("event: " + "e".repeat(65) + "\ndata: {}\n\n").getBytes(StandardCharsets.UTF_8));
                            out.flush();
                        }
                        case "total_bytes_cap" -> {
                            byte[] frame = "event: progress\ndata: {\"bytes\":16}\n\n".getBytes(StandardCharsets.UTF_8);
                            for (int i = 0; i < 500; i++) {
                                out.write(frame);
                                out.flush();
                            }
                        }
                        case "malformed_16_then_ok" -> {
                            out.write(buildMalformedFloodPayload(16).getBytes(StandardCharsets.UTF_8));
                            out.flush();
                        }
                        case "malformed_17_aborts" -> {
                            out.write(buildMalformedFloodPayload(17).getBytes(StandardCharsets.UTF_8));
                            out.flush();
                        }
                        default -> {
                        }
                    }
                } catch (IOException ignored) {
                    // 客户端超限提前中止连接属于预期行为。
                }
            }
        });

        TrackingPermitRepository permitRepo = new TrackingPermitRepository(2);
        AiGatewayService gateway = newGateway(server.getAddress().getPort(), permitRepo, 8);
        gateway.configureCircuitBreakers(false, 5, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ZERO, Clock.systemUTC());
        ReflectionTestUtils.setField(gateway, "maxSseLineChars", 2048);
        ReflectionTestUtils.setField(gateway, "maxSseEventChars", 4096);
        ReflectionTestUtils.setField(gateway, "maxSseTotalBytes", 10_000_000L);

        // 1. 无换行超大单行流必须在达到 maxSseLineChars(2048) 时立即中止，不会拖到 10MB 才拦截或 OOM。
        mode.set("giant_no_newline");
        AppException giantEx = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("giant"), null));
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), giantEx.getCode());
        assertTrue(giantBytesWritten.get() < 2_000_000L, "客户端应立即中止无换行巨行并断开连接, written=" + giantBytesWritten.get());
        assertEquals(0, permitRepo.inFlight());

        // 2. 超长事件名（>64 字符）立即拒绝。
        mode.set("oversized_event_name");
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("name"), null)).getCode());
        assertEquals(0, permitRepo.inFlight());

        // 3. 总字节上限（8192）立即中止合法但过长的流。
        mode.set("total_bytes_cap");
        ReflectionTestUtils.setField(gateway, "maxSseTotalBytes", 8192L);
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("total"), null)).getCode());
        assertEquals(0, permitRepo.inFlight());

        // 4. 坏帧洪泛边界：16 个非终态坏帧容忍并完成；第 17 个（>16）立即熔断式中止。
        ReflectionTestUtils.setField(gateway, "maxSseTotalBytes", 1_000_000L);
        mode.set("malformed_16_then_ok");
        AiGatewayDTO.Answer tolerated = gateway.queryStream(sampleQuery("ok16"), null);
        assertEquals("容错恢复答案", tolerated.answer());
        assertEquals(0, permitRepo.inFlight());

        mode.set("malformed_17_aborts");
        assertEquals(
            ResponseCode.AI_UNAVAILABLE.getCode(),
            assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("flood17"), null)).getCode()
        );
        assertEquals(0, permitRepo.inFlight());
    }

    @Test
    void httpTransportRedactsSecretsPromptsAndDownstreamBodiesAcrossAllFailurePaths() throws Exception {
        String secretPrompt = "PRIVATE_PROMPT_LEAK_GUARD_9911";
        String secretDownstreamBody = "mysql://root:SUPER_SECRET_PASSWORD@10.9.8.7:3306/campus";
        AtomicInteger queryStatus = new AtomicInteger(500);
        AtomicReference<byte[]> queryBody = new AtomicReference<>(
            ("{\"detail\":\"" + secretDownstreamBody + "\",\"key\":\"" + SERVICE_KEY + "\"}").getBytes(StandardCharsets.UTF_8)
        );
        AtomicReference<String> sseBody = new AtomicReference<>("event: completed\ndata: {\"answer\":\"" + secretDownstreamBody + "\n\n");

        HttpServer server = startLoopbackServer();
        server.createContext("/v1/query", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                byte[] bytes = queryBody.get();
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(queryStatus.get(), bytes.length);
                try (OutputStream out = exchange.getResponseBody()) {
                    out.write(bytes);
                } catch (IOException ignored) {
                    // 超大非 2xx 错误体被 BoundedDiscardingBodySubscriber 达到 64KB 上限主动取消属预期行为。
                }
            }
        });
        server.createContext("/v1/extract", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                byte[] bytes = ("{\"detail\":\"" + secretDownstreamBody + "\"}").getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(422, bytes.length);
                exchange.getResponseBody().write(bytes);
            }
        });
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                byte[] bytes = sseBody.get().getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, 0);
                exchange.getResponseBody().write(bytes);
            }
        });

        Logger gatewayLogger = (Logger) LoggerFactory.getLogger(AiGatewayService.class);
        Level originalLevel = gatewayLogger.getLevel();
        gatewayLogger.setLevel(Level.DEBUG);
        ListAppender<ILoggingEvent> appender = new ListAppender<>();
        appender.start();
        gatewayLogger.addAppender(appender);

        try {
            TrackingPermitRepository permitRepo = new TrackingPermitRepository(2);
            AiGatewayService gateway = newGateway(server.getAddress().getPort(), permitRepo, 8);
            gateway.configureCircuitBreakers(false, 5, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ZERO, Clock.systemUTC());

            // 1. 常规 500 错误响应：绝不回显下游错误体或服务密钥，且无 cause 泄露。
            AppException err500 = assertThrows(AppException.class, () -> gateway.query(sampleQuery(secretPrompt)));
            assertRedacted(err500, ResponseCode.AI_UNAVAILABLE.getCode(), secretPrompt, secretDownstreamBody);
            assertNull(err500.getCause());

            // 2. 超大 200KB 500 错误体：BoundedDiscardingBodySubscriber 有界丢弃并主动取消，绝不 OOM 或泄露正文。
            String giantErr = "{\"detail\":\"" + secretDownstreamBody + "\",\"pad\":\"" + "z".repeat(200_000) + "\"}";
            queryBody.set(giantErr.getBytes(StandardCharsets.UTF_8));
            AppException giant500 = assertThrows(AppException.class, () -> gateway.query(sampleQuery(secretPrompt)));
            assertRedacted(giant500, ResponseCode.AI_UNAVAILABLE.getCode(), secretPrompt, secretDownstreamBody);
            assertNull(giant500.getCause());

            // 3. 200 畸形 JSON 响应：严禁把含下游正文的 Jackson JsonProcessingException 挂为 cause。
            queryStatus.set(200);
            queryBody.set(("{\"answer\":\"" + secretDownstreamBody + "\",\"prompt\":\"" + secretPrompt + "\" broken").getBytes(StandardCharsets.UTF_8));
            AppException corrupt200 = assertThrows(AppException.class, () -> gateway.query(sampleQuery(secretPrompt)));
            assertRedacted(corrupt200, ResponseCode.AI_UNAVAILABLE.getCode(), secretPrompt, secretDownstreamBody);
            assertNull(corrupt200.getCause(), "畸形 200 JSON 必须以 cause == null 抛出 AppException");

            // 4. /v1/extract 422 上传拒绝：返回 UPLOAD_INVALID 且不泄露远端正文。
            AppException extractReject = assertThrows(AppException.class, () ->
                gateway.extract(new AiGatewayDTO.Extract("bad.bin", "application/octet-stream", "eA=="))
            );
            assertRedacted(extractReject, ResponseCode.UPLOAD_INVALID.getCode(), secretPrompt, secretDownstreamBody);
            assertNull(extractReject.getCause());

            // 5. SSE completed 畸形帧与 failed 帧均严格脱敏且 cause == null。
            AppException corruptSse = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery(secretPrompt), null));
            assertRedacted(corruptSse, ResponseCode.AI_UNAVAILABLE.getCode(), secretPrompt, secretDownstreamBody);
            assertNull(corruptSse.getCause());

            sseBody.set("event: failed\ndata: " + secretDownstreamBody + "\n\n");
            AppException failedSse = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery(secretPrompt), null));
            assertRedacted(failedSse, ResponseCode.AI_UNAVAILABLE.getCode(), secretPrompt, secretDownstreamBody);
            assertNull(failedSse.getCause());

            // 6. 缺失或过短服务密钥在请求发出前直接拒绝。
            ReflectionTestUtils.setField(gateway, "key", "too-short-key");
            AppException shortKey = assertThrows(AppException.class, () -> gateway.query(sampleQuery(secretPrompt)));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), shortKey.getCode());
            assertEquals(0, permitRepo.inFlight());

            for (ILoggingEvent event : appender.list) {
                String msg = event.getFormattedMessage();
                assertFalse(msg.contains(SERVICE_KEY), "日志不得泄露服务密钥: " + msg);
                assertFalse(msg.contains(secretPrompt), "日志不得泄露提示词: " + msg);
                assertFalse(msg.contains(secretDownstreamBody), "日志不得泄露下游错误体: " + msg);
            }
        } finally {
            gatewayLogger.detachAppender(appender);
            gatewayLogger.setLevel(originalLevel);
        }
    }

    @Test
    void httpTransportSeparates4xx429CancelAndLocalSaturationFrom5xxAndCorrupt200CircuitBreakerFailures() throws Exception {
        AtomicInteger recallStatus = new AtomicInteger(429);
        AtomicReference<String> recallBody = new AtomicReference<>("{\"detail\":\"rate limited\"}");
        AtomicInteger recallHits = new AtomicInteger();

        AtomicInteger streamStatus = new AtomicInteger(429);
        AtomicBoolean slowStream = new AtomicBoolean(false);
        AtomicInteger streamHits = new AtomicInteger();
        AtomicReference<CountDownLatch> slowStreamEntered = new AtomicReference<>();

        HttpServer server = startLoopbackServer();
        server.createContext("/v1/recall", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                recallHits.incrementAndGet();
                byte[] bytes = recallBody.get().getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(recallStatus.get(), bytes.length);
                exchange.getResponseBody().write(bytes);
            }
        });
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                streamHits.incrementAndGet();
                int st = streamStatus.get();
                if (st != 200) {
                    byte[] bytes = "{\"detail\":\"client/backpressure\"}".getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(st, bytes.length);
                    exchange.getResponseBody().write(bytes);
                    return;
                }
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
                exchange.sendResponseHeaders(200, 0);
                try (OutputStream out = exchange.getResponseBody()) {
                    if (slowStream.get()) {
                        out.write("event: started\ndata: {\"mode\":\"STREAMING\"}\n\n".getBytes(StandardCharsets.UTF_8));
                        out.flush();
                        CountDownLatch entered = slowStreamEntered.get();
                        if (entered != null) entered.countDown();
                        try {
                            Thread.sleep(5_000);
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                        }
                        return;
                    }
                    String okSse =
                        "event: proposal_preview\ndata: {\"skuIds\":[\"sku-1\"],\"note\":\"预览\"}\n\n" +
                        "event: delta\ndata: {\"text\":\"片段\"}\n\n" +
                        "event: completed\ndata: {\"answer\":\"ok\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
                        "\"rewrittenQuery\":\"q\",\"warning\":null,\"citations\":[],\"recommendations\":[],\"latencyMs\":2}\n\n";
                    out.write(okSse.getBytes(StandardCharsets.UTF_8));
                    out.flush();
                } catch (IOException ignored) {}
            }
        });

        TrackingPermitRepository permitRepo = new TrackingPermitRepository(2);
        AiGatewayService gateway = newGateway(server.getAddress().getPort(), permitRepo, 6);
        MutableClock clock = new MutableClock(BASE_TIME);
        gateway.configureCircuitBreakers(true, 2, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ZERO, clock);

        AiGatewayDTO.RecallRequest recallReq = new AiGatewayDTO.RecallRequest("乌龙茶", List.of());
        AiGatewayDTO.Query streamReq = sampleQuery("乌龙茶");

        // 1. 4xx / 429 与 SSE 422 均属中性结果，绝不累积熔断故障。
        for (int status : new int[] { 400, 401, 403, 404, 429 }) {
            recallStatus.set(status);
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), assertThrows(AppException.class, () -> gateway.recall(recallReq)).getCode());
            streamStatus.set(status);
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), assertThrows(AppException.class, () -> gateway.queryStream(streamReq, null)).getCode());
        }
        streamStatus.set(422);
        assertEquals(422, assertThrows(AiGatewayService.RemoteStatusException.class, () -> gateway.queryStream(streamReq, null)).status());
        assertEquals(0, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).snapshot().recentFailures());
        assertEquals(0, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());
        assertEquals(0, permitRepo.inFlight());

        // 2. 回调主动取消（delta/preview）与线程中断均属中性结果，释放许可且不计入故障。
        streamStatus.set(200);
        assertThrows(AiTurnCancelledException.class, () ->
            gateway.queryStream(streamReq, null, text -> {
                throw new AiTurnCancelledException();
            })
        );
        assertThrows(AiTurnCancelledException.class, () ->
            gateway.queryStream(streamReq, null, null, preview -> {
                throw new AiTurnCancelledException();
            })
        );
        CountDownLatch entered = new CountDownLatch(1);
        slowStreamEntered.set(entered);
        slowStream.set(true);
        ExecutorService pool = Executors.newSingleThreadExecutor();
        startedExecutors.add(pool);
        AtomicReference<Throwable> interruptedOutcome = new AtomicReference<>();
        AtomicBoolean interruptFlagRestored = new AtomicBoolean(false);
        Future<?> worker = pool.submit(() -> {
            try {
                gateway.queryStream(streamReq, null);
            } catch (Throwable t) {
                interruptedOutcome.set(t);
                interruptFlagRestored.set(Thread.currentThread().isInterrupted());
            }
        });
        assertTrue(entered.await(3, TimeUnit.SECONDS), "应进入慢流读取等待");
        worker.cancel(true);
        pool.shutdownNow();
        assertTrue(pool.awaitTermination(3, TimeUnit.SECONDS));
        assertInstanceOf(AppException.class, interruptedOutcome.get());
        assertTrue(interruptFlagRestored.get(), "线程中断必须恢复中断标记");
        assertEquals(0, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());
        assertEquals(0, permitRepo.inFlight());
        slowStream.set(false);

        // 3. 坏 200 JSON（故障 #1）+ HTTP 503（故障 #2）共同达到阈值触发 OPEN，OPEN 期间快速失败不消耗许可。
        recallStatus.set(200);
        recallBody.set("{corrupt-json");
        assertThrows(AppException.class, () -> gateway.recall(recallReq));
        assertEquals(1, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).snapshot().recentFailures());

        recallStatus.set(503);
        recallBody.set("{\"detail\":\"down\"}");
        assertThrows(AppException.class, () -> gateway.recall(recallReq));
        assertEquals(CircuitBreaker.State.OPEN, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).state());

        int hitsAtOpen = recallHits.get();
        int acquiresAtOpen = permitRepo.acquireCalls();
        assertThrows(AppException.class, () -> gateway.recall(recallReq));
        assertEquals(hitsAtOpen, recallHits.get(), "OPEN 状态不得发出下游请求");
        assertEquals(acquiresAtOpen, permitRepo.acquireCalls(), "OPEN 快速失败不得占用共享并发许可");

        // 4. 半开探测遇到 429（中性释放）不得卡死半开探测槽，随后 200 探测立即成功闭合熔断器。
        clock.advance(Duration.ofSeconds(15));
        recallStatus.set(429);
        assertThrows(AppException.class, () -> gateway.recall(recallReq));
        assertEquals(CircuitBreaker.State.HALF_OPEN, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).state());

        recallStatus.set(200);
        recallBody.set("{\"query\":\"乌龙茶\",\"terms\":[\"乌龙茶\"]}");
        assertEquals("乌龙茶", gateway.recall(recallReq).query());
        assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).state());
        assertEquals(0, permitRepo.inFlight());

        // 5. 本地准入耗尽不计入下游熔断。
        IAiResourceRepository saturated = mock(IAiResourceRepository.class);
        when(saturated.acquire()).thenThrow(new AppException(ResponseCode.AI_UNAVAILABLE));
        ReflectionTestUtils.setField(gateway, "resources", saturated);
        assertThrows(AppException.class, () -> gateway.recall(recallReq));
        assertThrows(AppException.class, () -> gateway.queryStream(streamReq, null));
        assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_RECALL).state());
        assertEquals(CircuitBreaker.State.CLOSED, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).state());
    }

    @Test
    void decompositionKeepsCollaboratorsPackagePrivateAndClosesResourcesCleanlyOnPreHeaderTimeoutAbort() throws Exception {
        // 1. 验证拆分边界：协作器保持包私有封装，AiGatewayService 保持 public @Service 门面。
        Class<?> transportClass = Class.forName("cn.bugstack.ai.infrastructure.gateway.AiGatewayHttpTransport");
        Class<?> parserClass = Class.forName("cn.bugstack.ai.infrastructure.gateway.AiSseStreamParser");
        assertFalse(Modifier.isPublic(transportClass.getModifiers()), "AiGatewayHttpTransport 应保持包私有");
        assertFalse(Modifier.isPublic(parserClass.getModifiers()), "AiSseStreamParser 应保持包私有");
        assertTrue(Modifier.isPublic(AiGatewayService.class.getModifiers()));
        assertTrue(AiGatewayService.class.isAnnotationPresent(Service.class));

        // 2. 验证响应头尚未返回前的提前超时中止围栏：准入许可立即释放且熔断器记一次故障。
        CountDownLatch requestReceived = new CountDownLatch(1);
        CountDownLatch releaseServer = new CountDownLatch(1);
        ServerSocket rawServer = new ServerSocket(0, 8, InetAddress.getLoopbackAddress());
        startedRawSockets.add(rawServer);
        ExecutorService executor = Executors.newCachedThreadPool();
        startedExecutors.add(executor);
        executor.submit(() -> {
            try (Socket client = rawServer.accept()) {
                readHttpRequestHeaders(client.getInputStream());
                requestReceived.countDown();
                releaseServer.await(5, TimeUnit.SECONDS);
            } catch (Exception ignored) {}
        });

        TrackingPermitRepository permitRepo = new TrackingPermitRepository(1);
        AiGatewayService gateway = newGateway(rawServer.getLocalPort(), permitRepo, 1);
        MutableClock clock = new MutableClock(BASE_TIME);
        gateway.configureCircuitBreakers(true, 3, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ZERO, clock);

        long started = System.nanoTime();
        AppException timeoutEx = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("hang-headers"), null));
        long elapsedMs = (System.nanoTime() - started) / 1_000_000L;
        releaseServer.countDown();

        assertTrue(requestReceived.await(2, TimeUnit.SECONDS));
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), timeoutEx.getCode());
        assertTrue(elapsedMs < 3500L, "响应头挂起应在 ~1s 内触发超时中止，实际 elapsedMs=" + elapsedMs);
        assertEquals(0, permitRepo.inFlight(), "超时中止后必须立即释放共享并发许可");
        assertEquals(1, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());
    }

    @Test
    void slowDripJsonAndSseResponsesAbortWithinWallClockDeadlineCloseSocketAndPropagateDeadlineHeader() throws Exception {
        // CR-07 慢滴流对抗测试：每 100ms 发 1 字节持续 10s，总截止 1s；验证墙钟及时中止、底层连接断开、许可归零且透传 X-Deadline-Ms。
        CountDownLatch jsonClientDisconnected = new CountDownLatch(1);
        CountDownLatch sseClientDisconnected = new CountDownLatch(1);
        AtomicReference<String> seenJsonDeadline = new AtomicReference<>();
        AtomicReference<String> seenSseDeadline = new AtomicReference<>();
        ServerSocket rawServer = new ServerSocket(0, 8, InetAddress.getLoopbackAddress());
        startedRawSockets.add(rawServer);
        ExecutorService executor = Executors.newCachedThreadPool();
        startedExecutors.add(executor);
        executor.submit(() -> {
            for (int i = 0; i < 2; i++) {
                try {
                    Socket client = rawServer.accept();
                    executor.submit(() -> {
                        try (Socket s = client) {
                            String headers = readHttpRequestHeaders(s.getInputStream());
                            boolean isSse = headers.startsWith("POST /v1/query/stream ");
                            String deadlineHdr = headers
                                .lines()
                                .filter(line -> line.toLowerCase(java.util.Locale.ROOT).startsWith("x-deadline-ms:"))
                                .map(line -> line.substring(line.indexOf(':') + 1).trim())
                                .findFirst()
                                .orElse(null);
                            if (isSse) seenSseDeadline.set(deadlineHdr);
                            else seenJsonDeadline.set(deadlineHdr);
                            var out = s.getOutputStream();
                            String respHead = isSse
                                ? "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
                                : "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";
                            out.write(respHead.getBytes(StandardCharsets.UTF_8));
                            out.flush();
                            for (int tick = 0; tick < 100; tick++) {
                                out.write("1\r\n \r\n".getBytes(StandardCharsets.UTF_8));
                                out.flush();
                                Thread.sleep(100L);
                            }
                        } catch (Exception ignored) {
                            if (seenSseDeadline.get() != null) sseClientDisconnected.countDown();
                            else jsonClientDisconnected.countDown();
                        }
                    });
                } catch (Exception ignored) {
                    break;
                }
            }
        });

        TrackingPermitRepository permitRepo = new TrackingPermitRepository(1);
        AiGatewayService gateway = newGateway(rawServer.getLocalPort(), permitRepo, 1);
        gateway.configureCircuitBreakers(true, 10, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ZERO, Clock.systemUTC());

        long jsonStart = System.nanoTime();
        assertThrows(AppException.class, () -> gateway.recall(new AiGatewayDTO.RecallRequest("slow-drip", List.of())));
        long jsonElapsedMs = (System.nanoTime() - jsonStart) / 1_000_000L;
        assertTrue(jsonElapsedMs <= 1450L, "JSON 慢滴流必须在 1s 墙钟截止附近中止，实际 elapsedMs=" + jsonElapsedMs);
        assertEquals(0, permitRepo.inFlight(), "JSON 慢滴流中止后必须立即释放并发许可");
        assertNotNull(seenJsonDeadline.get(), "必须透传 X-Deadline-Ms 请求头");
        assertTrue(Long.parseLong(seenJsonDeadline.get()) <= 1000L);
        assertTrue(jsonClientDisconnected.await(2, TimeUnit.SECONDS), "JSON 超时必须主动关闭底层 TCP 订阅");

        long sseStart = System.nanoTime();
        assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("slow-drip-sse"), null));
        long sseElapsedMs = (System.nanoTime() - sseStart) / 1_000_000L;
        assertTrue(sseElapsedMs <= 1450L, "SSE 慢滴流必须在 1s 墙钟截止附近中止，实际 elapsedMs=" + sseElapsedMs);
        assertEquals(0, permitRepo.inFlight(), "SSE 慢滴流中止后必须立即释放并发许可");
        assertNotNull(seenSseDeadline.get(), "SSE 请求必须透传 X-Deadline-Ms");
        assertTrue(sseClientDisconnected.await(2, TimeUnit.SECONDS), "SSE 超时必须主动关闭底层 TCP 订阅");
    }

    @Test
    void serviceKeyCrlfMalformedUrlAndCorrelationHeadersAreSanitizedWithoutLeaksOrFalseBreakerTrips() throws Exception {
        String dirtyKey = "secret-service-key-9876543210\r\nX-Injected: evil";
        String dirtyUrl = "http://secret-host-9988:bad port/path\r\n";
        AtomicInteger serverHits = new AtomicInteger();
        AtomicReference<String> seenRequestId = new AtomicReference<>();
        AtomicReference<String> seenTraceparent = new AtomicReference<>();

        HttpServer server = startLoopbackServer();
        server.createContext("/v1/recall", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                serverHits.incrementAndGet();
                seenRequestId.set(exchange.getRequestHeaders().getFirst("X-Request-ID"));
                seenTraceparent.set(exchange.getRequestHeaders().getFirst("traceparent"));
                byte[] body = "{\"query\":\"茶\",\"terms\":[\"茶\"]}".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });

        Logger gatewayLogger = (Logger) LoggerFactory.getLogger(AiGatewayService.class);
        Level originalLevel = gatewayLogger.getLevel();
        gatewayLogger.setLevel(Level.DEBUG);
        ListAppender<ILoggingEvent> appender = new ListAppender<>();
        appender.start();
        gatewayLogger.addAppender(appender);

        try {
            TrackingPermitRepository permitRepo = new TrackingPermitRepository(2);
            AiGatewayService gateway = newGateway(server.getAddress().getPort(), permitRepo, 6);
            MutableClock clock = new MutableClock(BASE_TIME);
            gateway.configureCircuitBreakers(true, 2, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ZERO, clock);

            // 1. 含 CRLF 控制字符的服务密钥必须在发请求前被拦截，cause == null，不触发熔断也不泄露密钥。
            ReflectionTestUtils.setField(gateway, "key", dirtyKey);
            AppException jsonKeyErr = assertThrows(AppException.class, () -> gateway.query(sampleQuery("test")));
            AppException sseKeyErr = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("test"), null));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), jsonKeyErr.getCode());
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), sseKeyErr.getCode());
            assertNull(jsonKeyErr.getCause(), "含控制字符服务密钥失败不得挂载原始 cause");
            assertNull(sseKeyErr.getCause(), "SSE 含控制字符服务密钥失败不得挂载原始 cause");
            assertEquals(0, serverHits.get());
            assertEquals(0, permitRepo.inFlight());
            assertEquals(0, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());

            // 2. 非法 URI 与空白 baseUrl 均返回脱敏 AI_UNAVAILABLE（cause == null），不泄露 URL 且不计入下游熔断。
            ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
            ReflectionTestUtils.setField(gateway, "url", dirtyUrl);
            AppException jsonUrlErr = assertThrows(AppException.class, () -> gateway.query(sampleQuery("test")));
            AppException sseUrlErr = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("test"), null));
            assertNull(jsonUrlErr.getCause(), "非法 URI 不得通过 IllegalArgumentException cause 泄露地址");
            assertNull(sseUrlErr.getCause(), "SSE 非法 URI 不得通过 IllegalArgumentException cause 泄露地址");

            ReflectionTestUtils.setField(gateway, "url", "   ");
            AppException blankJsonErr = assertThrows(AppException.class, () -> gateway.query(sampleQuery("test")));
            AppException blankSseErr = assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("test"), null));
            assertNull(blankJsonErr.getCause());
            assertNull(blankSseErr.getCause());
            assertEquals(0, permitRepo.inFlight());
            assertEquals(0, gateway.circuitBreaker(AiGatewayService.CAPABILITY_QUERY).snapshot().recentFailures());

            // 3. MDC 中含 CRLF/控制字符的 requestId 与 traceparent 被严格消毒，合法 W3C traceparent 透传。
            ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:" + server.getAddress().getPort());
            MDC.put("requestId", "bad-req\r\nX-Injected: 1");
            MDC.put("traceparent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\r\nX-Evil: 1");
            AiGatewayDTO.RecallResponse ok = gateway.recall(new AiGatewayDTO.RecallRequest("茶", List.of()));
            assertEquals("茶", ok.query());
            assertNotNull(seenRequestId.get());
            assertDoesNotThrow(() -> UUID.fromString(seenRequestId.get()), "含 CRLF 的 requestId 必须替换为合法 UUID");
            assertNull(seenTraceparent.get(), "含 CRLF 的 traceparent 必须被丢弃");

            String validTrace = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
            MDC.put("requestId", "safe-req-4a-01");
            MDC.put("traceparent", validTrace);
            gateway.recall(new AiGatewayDTO.RecallRequest("茶", List.of()));
            assertEquals("safe-req-4a-01", seenRequestId.get());
            assertEquals(validTrace, seenTraceparent.get());

            for (ILoggingEvent event : appender.list) {
                String msg = event.getFormattedMessage();
                assertFalse(msg.contains("secret-service-key-9876543210"), "日志不得泄露非法服务密钥: " + msg);
                assertFalse(msg.contains("secret-host-9988"), "日志不得泄露非法 URL: " + msg);
            }
        } finally {
            gatewayLogger.detachAppender(appender);
            gatewayLogger.setLevel(originalLevel);
        }
    }

    @Test
    void malformedProposalPreviewFloodAbortsEvenWithoutPreviewListenerAndSinglePacketEofNeverDropsFinalChunk() throws Exception {
        AtomicInteger malformedCount = new AtomicInteger(17);
        HttpServer server = startLoopbackServer();
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < malformedCount.get(); i++) {
                    sb.append("event: proposal_preview\ndata: {broken-preview-").append(i).append("\n\n");
                }
                sb.append(
                    "event: completed\ndata: {\"answer\":\"预览洪泛恢复\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
                        "\"rewrittenQuery\":\"q\",\"warning\":null,\"citations\":[],\"recommendations\":[],\"latencyMs\":3}\n\n"
                );
                byte[] payload = sb.toString().getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                exchange.sendResponseHeaders(200, payload.length);
                exchange.getResponseBody().write(payload);
            }
        });

        TrackingPermitRepository permitRepo = new TrackingPermitRepository(2);
        AiGatewayService gateway = newGateway(server.getAddress().getPort(), permitRepo, 8);
        gateway.configureCircuitBreakers(false, 5, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ZERO, Clock.systemUTC());

        // 1. 即使 proposalPreviewListener == null，超过 16 个畸形 proposal_preview 帧也必须立即中止。
        malformedCount.set(17);
        assertEquals(
            ResponseCode.AI_UNAVAILABLE.getCode(),
            assertThrows(AppException.class, () -> gateway.queryStream(sampleQuery("preview-flood"), null)).getCode()
        );
        assertEquals(0, permitRepo.inFlight());

        // 2. 16 个畸形 proposal_preview 帧仍在容忍边界内，应正常收敛。
        malformedCount.set(16);
        assertEquals("预览洪泛恢复", gateway.queryStream(sampleQuery("preview-ok"), null).answer());
        assertEquals(0, permitRepo.inFlight());

        // 3. 连续 30 次单包 completed + 立即 EOF，验证 StreamChunkQueue.poll 在 eofReceived 竞态下绝不丢弃末分片。
        malformedCount.set(0);
        for (int i = 0; i < 30; i++) {
            AiGatewayDTO.Answer ans = gateway.queryStream(sampleQuery("eof-race-" + i), null);
            assertEquals("预览洪泛恢复", ans.answer());
        }
        assertEquals(0, permitRepo.inFlight());
    }

    // ==================== Test Fixtures ====================

    private HttpServer startLoopbackServer() throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        ExecutorService executor = Executors.newCachedThreadPool();
        startedExecutors.add(executor);
        server.setExecutor(executor);
        server.start();
        startedServers.add(server);
        return server;
    }

    private int startChunkedRawSseServer(byte[] rawPayload, int[] chunkPattern, boolean pauseBetweenChunks) throws IOException {
        ServerSocket serverSocket = new ServerSocket(0, 8, InetAddress.getLoopbackAddress());
        startedRawSockets.add(serverSocket);
        ExecutorService executor = Executors.newSingleThreadExecutor();
        startedExecutors.add(executor);
        executor.submit(() -> {
            try (Socket socket = serverSocket.accept()) {
                socket.setTcpNoDelay(true);
                readHttpRequestHeaders(socket.getInputStream());
                OutputStream out = socket.getOutputStream();
                String headers =
                    "HTTP/1.1 200 OK\r\n" +
                    "Content-Type: text/event-stream; charset=utf-8\r\n" +
                    "Transfer-Encoding: chunked\r\n" +
                    "Connection: close\r\n\r\n";
                out.write(headers.getBytes(StandardCharsets.US_ASCII));
                out.flush();

                int offset = 0;
                int step = 0;
                while (offset < rawPayload.length) {
                    int size = Math.min(chunkPattern[step % chunkPattern.length], rawPayload.length - offset);
                    step++;
                    out.write((Integer.toHexString(size) + "\r\n").getBytes(StandardCharsets.US_ASCII));
                    out.write(rawPayload, offset, size);
                    out.write("\r\n".getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                    offset += size;
                    if (pauseBetweenChunks) {
                        Thread.sleep(1);
                    }
                }
                out.write("0\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                out.flush();
            } catch (Exception ignored) {}
        });
        return serverSocket.getLocalPort();
    }

    private static String readHttpRequestHeaders(InputStream input) throws IOException {
        BufferedInputStream in = new BufferedInputStream(input);
        StringBuilder headers = new StringBuilder();
        int prev = -1;
        int cur;
        int contentLength = 0;
        while ((cur = in.read()) != -1) {
            headers.append((char) cur);
            if (prev == '\r' && cur == '\n' && headers.toString().endsWith("\r\n\r\n")) {
                break;
            }
            prev = cur;
        }
        for (String line : headers.toString().split("\r\n")) {
            if (line.toLowerCase().startsWith("content-length:")) {
                contentLength = Integer.parseInt(line.substring("content-length:".length()).trim());
            }
        }
        int remaining = contentLength;
        while (remaining > 0) {
            int skipped = in.read(new byte[Math.min(remaining, 1024)]);
            if (skipped < 0) break;
            remaining -= skipped;
        }
        return headers.toString();
    }

    private static AiGatewayService newGateway(int port, IAiResourceRepository permitRepo, int timeoutSeconds) {
        AiGatewayService gateway = new AiGatewayService();
        ReflectionTestUtils.setField(gateway, "resources", permitRepo);
        ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:" + port);
        ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "timeoutSeconds", timeoutSeconds);
        ReflectionTestUtils.setField(gateway, "mapper", MAPPER);
        return gateway;
    }

    private static AiGatewayDTO.Query sampleQuery(String question) {
        return new AiGatewayDTO.Query(question, List.of(), List.of(), List.of(), question, List.of(), List.of());
    }

    private static String buildMalformedFloodPayload(int malformedCount) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < malformedCount; i++) {
            if (i % 2 == 0) {
                sb.append("event: delta\ndata: {broken-delta-").append(i).append("\n\n");
            } else {
                sb.append("event: progress\ndata: {\"bytes\":-1}\n\n");
            }
        }
        sb.append(
            "event: completed\ndata: {\"answer\":\"容错恢复答案\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
                "\"rewrittenQuery\":\"q\",\"warning\":null,\"citations\":[],\"recommendations\":[],\"latencyMs\":4}\n\n"
        );
        return sb.toString();
    }

    private static void assertRedacted(AppException ex, String expectedCode, String secretPrompt, String secretBody) {
        assertEquals(expectedCode, ex.getCode());
        String info = ex.getInfo() == null ? "" : ex.getInfo();
        String message = ex.getMessage() == null ? "" : ex.getMessage();
        assertFalse(info.contains(SERVICE_KEY) || message.contains(SERVICE_KEY), "异常不得泄露服务密钥");
        assertFalse(info.contains(secretPrompt) || message.contains(secretPrompt), "异常不得泄露提示词");
        assertFalse(info.contains(secretBody) || message.contains(secretBody), "异常不得泄露下游错误体");
    }

    private static final class TrackingPermitRepository implements IAiResourceRepository {

        private final Semaphore semaphore;
        private final AtomicInteger inFlight = new AtomicInteger();
        private final AtomicInteger acquireCalls = new AtomicInteger();

        TrackingPermitRepository(int permits) {
            this.semaphore = new Semaphore(permits);
        }

        @Override
        public Permit acquire() {
            acquireCalls.incrementAndGet();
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
        public boolean coordinateProductSync(Runnable task) {
            task.run();
            return true;
        }

        int inFlight() {
            return inFlight.get();
        }

        int acquireCalls() {
            return acquireCalls.get();
        }
    }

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
}
