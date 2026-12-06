package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeCommandVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeStageVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentScopeVO;
import cn.bugstack.ai.infrastructure.config.ProductImageStorageProperties;
import cn.bugstack.ai.infrastructure.gateway.AgentRuntimeGateway;
import cn.bugstack.ai.infrastructure.gateway.AgentRuntimeSignature;
import cn.bugstack.ai.infrastructure.gateway.BoundedHttpBodySubscriber;
import cn.bugstack.ai.infrastructure.gateway.DownstreamCircuitBreaker;
import cn.bugstack.ai.infrastructure.gateway.QiniuObjectGateway;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.core.json.JsonReadFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.qiniu.storage.BucketManager;
import com.qiniu.storage.Configuration;
import com.qiniu.storage.Region;
import com.qiniu.storage.UpCompletionHandler;
import com.qiniu.storage.UploadManager;
import com.qiniu.storage.model.DefaultPutRet;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Flow;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.core.annotation.AnnotatedElementUtils;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.annotation.Transactional;

/**
 * Wave 6 网关传输与媒体安全加固测试：覆盖 AgentRuntimeGateway 有界读取、重定向阻断、
 * 畸形/NaN/非 JSON 载荷拒绝、头注入拦截、截止预算内单次重试、密钥脱敏，以及 QiniuObjectGateway
 * 对象键防穿越、PNG/JPEG/WEBP 扩展名与魔数强绑定、多态脚本拦截、SSRF 防护与零凭据泄露。
 */
@ExtendWith(OutputCaptureExtension.class)
class GatewayTransportAndMediaHardeningTest {

    private static final Instant FIXED_NOW = Instant.parse("2026-12-07T00:00:00Z");
    private static final Clock FIXED_CLOCK = Clock.fixed(FIXED_NOW, ZoneOffset.UTC);
    private static final String SERVICE_KEY = "service-key-w6-hardening-secret-9876543210";
    private static final String CAPABILITY = "cap-w6-hardening-secret-token-abcdef";
    private static final String VALID_TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

    private final ObjectMapper mapper = new ObjectMapper();
    private HttpServer primaryServer;
    private HttpServer secondaryServer;

    @AfterEach
    void tearDown() {
        MDC.clear();
        if (primaryServer != null) {
            primaryServer.stop(0);
            primaryServer = null;
        }
        if (secondaryServer != null) {
            secondaryServer.stop(0);
            secondaryServer = null;
        }
    }

    // ==================== 1. AgentRuntimeGateway 传输与协议加固 ====================

    @Test
    void agentRuntimeGatewayRejectsOversizedChunkedAndDeclaredResponsesBeforeBuffering() throws Exception {
        // 1) 超大 chunked 200 响应：客户端在越界前立即取消订阅且绝不重试，不缓冲完整 8 MiB 载荷。
        AtomicInteger chunkedHits = new AtomicInteger();
        AtomicLong streamedBytes = new AtomicLong();
        ExecutorService executor = Executors.newCachedThreadPool();
        try (ServerSocket socketServer = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))) {
            executor.submit(() -> {
                try (Socket socket = socketServer.accept()) {
                    chunkedHits.incrementAndGet();
                    drainHttpHeaders(socket.getInputStream());
                    OutputStream out = socket.getOutputStream();
                    out.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                    byte[] chunk = new byte[16 * 1024];
                    Arrays.fill(chunk, (byte) 'A');
                    byte[] chunkHeader = (Integer.toHexString(chunk.length) + "\r\n").getBytes(StandardCharsets.US_ASCII);
                    byte[] crlf = "\r\n".getBytes(StandardCharsets.US_ASCII);
                    // 尝试发送 8 MiB，远超 1 MiB 上限。
                    for (int i = 0; i < 512; i++) {
                        out.write(chunkHeader);
                        out.write(chunk);
                        out.write(crlf);
                        out.flush();
                        streamedBytes.addAndGet(chunk.length);
                    }
                    out.write("0\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                } catch (IOException ignored) {
                    // 客户端超过 MAX_RESPONSE_BYTES 后主动断开连接的预期中断。
                }
            });

            AgentRuntimeGateway gw = new AgentRuntimeGateway(
                mapper,
                "http://127.0.0.1:" + socketServer.getLocalPort(),
                SERVICE_KEY,
                true,
                5,
                null,
                new DownstreamCircuitBreaker("agent-runtime-w6-chunked")
            );
            AppException err = assertThrows(AppException.class, () -> gw.run(runtimeCommand("run-chunked", "req-chunked", CAPABILITY)));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), err.getCode());
            assertEquals(1, chunkedHits.get(), "200 超限响应体绝不能重试");
            assertTrue(streamedBytes.get() < 8L * 1024 * 1024, "客户端应在完整缓冲 8 MiB 前中止读取");
        } finally {
            executor.shutdownNow();
        }

        // 2) 声明超大 Content-Length 但不发正文：BodyHandler 在读任何字节前立即拒绝，毫秒级返回。
        AtomicInteger declaredHits = new AtomicInteger();
        ExecutorService executor2 = Executors.newCachedThreadPool();
        try (ServerSocket socketServer = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))) {
            executor2.submit(() -> {
                try (Socket socket = socketServer.accept()) {
                    declaredHits.incrementAndGet();
                    drainHttpHeaders(socket.getInputStream());
                    OutputStream out = socket.getOutputStream();
                    String headers = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 999999999\r\n\r\n";
                    out.write(headers.getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                    Thread.sleep(3000L);
                } catch (Exception ignored) {
                    // 预期客户端立即取消订阅并关闭连接。
                }
            });

            long startNanos = System.nanoTime();
            AgentRuntimeGateway gw = new AgentRuntimeGateway(
                mapper,
                "http://127.0.0.1:" + socketServer.getLocalPort(),
                SERVICE_KEY,
                true,
                3,
                null,
                new DownstreamCircuitBreaker("agent-runtime-w6-declared")
            );
            AppException err = assertThrows(AppException.class, () -> gw.run(runtimeCommand("run-declared", "req-declared", CAPABILITY)));
            long elapsedMs = Duration.ofNanos(System.nanoTime() - startNanos).toMillis();
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), err.getCode());
            assertEquals(1, declaredHits.get());
            assertTrue(elapsedMs < 1500L, "超大 Content-Length 应在读取正文前立即失败，实际耗时 ms=" + elapsedMs);
        } finally {
            executor2.shutdownNow();
        }
    }

    @Test
    void boundedHttpBodySubscriberPreservesSplitUtf8AcrossByteBuffersAndCancelsOnOverflow() throws Exception {
        // 1) 多字节 UTF-8（中文与 emoji）跨 ByteBuffer 边界与多次 onNext 完整保留，绝不出现乱码截断。
        String text = "校园导购🍵推荐🎉多字节UTF8";
        byte[] raw = text.getBytes(StandardCharsets.UTF_8);
        BoundedHttpBodySubscriber okSub = new BoundedHttpBodySubscriber(raw.length);
        AtomicBoolean okCancelled = new AtomicBoolean();
        okSub.onSubscribe(
            new Flow.Subscription() {
                @Override
                public void request(long n) {}

                @Override
                public void cancel() {
                    okCancelled.set(true);
                }
            }
        );
        // 故意在第 1/2/4/7 字节等 UTF-8 多字节字符中间切分，单次 onNext 传多块 List<ByteBuffer>。
        okSub.onNext(List.of(ByteBuffer.wrap(raw, 0, 1), ByteBuffer.wrap(raw, 1, 3), ByteBuffer.wrap(raw, 4, 5)));
        okSub.onNext(List.of(ByteBuffer.wrap(raw, 9, raw.length - 9)));
        okSub.onComplete();
        assertFalse(okCancelled.get());
        assertEquals(text, new String(okSub.getBody().toCompletableFuture().get(), StandardCharsets.UTF_8));

        // 2) List<ByteBuffer> 中途越界时立即调用 subscription.cancel() 并停止缓冲后续 ByteBuffer。
        BoundedHttpBodySubscriber overSub = new BoundedHttpBodySubscriber(10);
        AtomicBoolean overCancelled = new AtomicBoolean();
        overSub.onSubscribe(
            new Flow.Subscription() {
                @Override
                public void request(long n) {}

                @Override
                public void cancel() {
                    overCancelled.set(true);
                }
            }
        );
        ByteBuffer first = ByteBuffer.wrap(new byte[6]);
        ByteBuffer second = ByteBuffer.wrap(new byte[5]);
        ByteBuffer third = ByteBuffer.wrap(new byte[1024]);
        overSub.onNext(List.of(first, second, third));
        assertTrue(overCancelled.get(), "超限时必须立即取消订阅");
        assertEquals(5, second.remaining(), "越界 buffer 不得被读取缓冲");
        assertEquals(1024, third.remaining(), "越界后的剩余 buffer 不得被读取缓冲");
        ExecutionException ex = assertThrows(ExecutionException.class, () -> overSub.getBody().toCompletableFuture().get());
        assertTrue(ex.getCause() instanceof IOException);
    }

    @Test
    void agentRuntimeGatewayAllowsLoopbackEndpointsHandlesSplitUtf8ChunksAndHasZeroTransactionalAnnotations() throws Exception {
        // 验证 AgentRuntimeGateway 类与全部方法均不含 @Transactional 注解。
        assertFalse(AnnotatedElementUtils.hasAnnotation(AgentRuntimeGateway.class, Transactional.class));
        for (Method method : AgentRuntimeGateway.class.getDeclaredMethods()) {
            assertFalse(
                AnnotatedElementUtils.hasAnnotation(method, Transactional.class),
                "AgentRuntimeGateway 方法不得声明 @Transactional: " + method.getName()
            );
        }

        // 验证 http://127.0.0.1:<port> 与 http://localhost:<port> 回环地址均可正常工作，且跨块拆分的多字节 UTF-8 响应正确解码。
        String utf8Json =
            "{\"protocolVersion\":\"1.0\",\"runId\":\"run-utf8\",\"requestId\":\"req-utf8\",\"status\":\"FINAL\"," +
            "\"continuationId\":\"cont-utf8\",\"answer\":\"校园台灯🍵推荐🎉\",\"evidenceStatus\":\"STUB\",\"usage\":{\"total_tokens\":4},\"durationMs\":6}";
        byte[] jsonBytes = utf8Json.getBytes(StandardCharsets.UTF_8);
        ExecutorService executor = Executors.newCachedThreadPool();
        try (ServerSocket socketServer = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))) {
            executor.submit(() -> {
                for (int conn = 0; conn < 2; conn++) {
                    try (Socket socket = socketServer.accept()) {
                        drainHttpHeaders(socket.getInputStream());
                        OutputStream out = socket.getOutputStream();
                        out.write(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".getBytes(
                                StandardCharsets.US_ASCII
                            )
                        );
                        // 按 5 字节块切分，强制在 3/4 字节 UTF-8 字符中间断开。
                        for (int offset = 0; offset < jsonBytes.length; offset += 5) {
                            int len = Math.min(5, jsonBytes.length - offset);
                            out.write((Integer.toHexString(len) + "\r\n").getBytes(StandardCharsets.US_ASCII));
                            out.write(jsonBytes, offset, len);
                            out.write("\r\n".getBytes(StandardCharsets.US_ASCII));
                            out.flush();
                        }
                        out.write("0\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                        out.flush();
                    } catch (IOException ignored) {
                        break;
                    }
                }
            });

            int port = socketServer.getLocalPort();
            for (String baseUrl : List.of("http://127.0.0.1:" + port, "http://localhost:" + port)) {
                AgentRuntimeGateway gw = new AgentRuntimeGateway(
                    mapper,
                    baseUrl,
                    SERVICE_KEY,
                    true,
                    5,
                    null,
                    new DownstreamCircuitBreaker("agent-runtime-w6-loopback")
                );
                AgentRuntimeResultVO result = gw.run(runtimeCommand("run-utf8", "req-utf8", CAPABILITY));
                assertEquals(AgentRuntimeStatusVO.FINAL, result.status());
                assertEquals("校园台灯🍵推荐🎉", result.answer());
            }
        } finally {
            executor.shutdownNow();
        }
    }

    @Test
    void agentRuntimeGatewayRejectsNonJsonTruncatedTrailingTokensDuplicateKeysAndNanPayloads() throws Exception {
        // 即使外部注入开启了 ALLOW_NON_NUMERIC_NUMBERS 的宽松 ObjectMapper，网关内部也必须拒绝 NaN/Infinity。
        ObjectMapper permissiveMapper = new ObjectMapper();
        permissiveMapper.configure(JsonReadFeature.ALLOW_NON_NUMERIC_NUMBERS.mappedFeature(), true);

        List<String[]> badResponses = List.of(
            new String[] { "text/html", "<html><body>error page</body></html>" },
            new String[] { "text/plain", "not json at all" },
            new String[] { "application/json", "" },
            new String[] { "application/json", "{\"protocolVersion\":\"1.0\",\"runId\":\"run-json\"" },
            new String[] {
                "application/json",
                "{\"protocolVersion\":\"1.0\",\"runId\":\"run-json\",\"requestId\":\"req-json\",\"status\":\"FINAL\",\"answer\":\"ok\",\"durationMs\":NaN}",
            },
            new String[] {
                "application/json",
                "{\"protocolVersion\":\"1.0\",\"runId\":\"run-json\",\"requestId\":\"req-json\",\"status\":\"TOOL_CALLS\",\"continuationId\":\"c1\",\"toolCalls\":[{\"callId\":\"tc1\",\"name\":\"search_products\",\"arguments\":{\"query\":\"茶\",\"limit\":NaN}}],\"durationMs\":5}",
            },
            new String[] { "application/json", finalBody("run-json", "req-json") + " TRAILING_GARBAGE" },
            new String[] {
                "application/json",
                "{\"protocolVersion\":\"1.0\",\"runId\":\"run-json\",\"requestId\":\"req-json\",\"status\":\"FINAL\",\"status\":\"TOOL_CALLS\",\"answer\":\"ok\",\"durationMs\":5}",
            },
            new String[] {
                "application/json",
                "{\"protocolVersion\":\"1.0\",\"runId\":\"run-json\",\"requestId\":\"req-json\",\"status\":\"FINAL\",\"answer\":\"ok\",\"durationMs\":-1}",
            }
        );

        AtomicInteger index = new AtomicInteger(0);
        AtomicInteger hits = new AtomicInteger(0);
        primaryServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        primaryServer.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            hits.incrementAndGet();
            String[] spec = badResponses.get(index.get());
            respond(exchange, 200, spec[0], spec[1]);
        });
        primaryServer.start();

        for (int i = 0; i < badResponses.size(); i++) {
            index.set(i);
            AgentRuntimeGateway gw = new AgentRuntimeGateway(
                permissiveMapper,
                "http://127.0.0.1:" + primaryServer.getAddress().getPort(),
                SERVICE_KEY,
                true,
                5,
                null,
                new DownstreamCircuitBreaker("agent-runtime-w6-json-" + i)
            );
            AppException err = assertThrows(AppException.class, () -> gw.run(runtimeCommand("run-json", "req-json", CAPABILITY)), "case=" + i);
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), err.getCode());
        }
        assertEquals(badResponses.size(), hits.get(), "畸形/非 JSON/NaN 200 响应绝不能重试");
    }

    @Test
    void agentRuntimeGatewayBlocksAutoRedirectsAndUnsafeMetadataOrUserinfoBaseUrls(CapturedOutput output) throws Exception {
        AtomicInteger metadataTargetHits = new AtomicInteger();
        secondaryServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        secondaryServer.createContext("/latest/meta-data/iam", exchange -> {
            metadataTargetHits.incrementAndGet();
            respond(exchange, 200, "application/json", "{\"secret\":\"metadata-credential-should-never-be-fetched\"}");
        });
        secondaryServer.start();

        String redirectLocation = "http://127.0.0.1:" + secondaryServer.getAddress().getPort() + "/latest/meta-data/iam?token=redirect-secret-999";
        AtomicInteger redirectHits = new AtomicInteger();
        List<Integer> redirectStatuses = List.of(301, 302, 303, 307, 308);
        AtomicInteger statusIdx = new AtomicInteger();
        primaryServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        primaryServer.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            redirectHits.incrementAndGet();
            int status = redirectStatuses.get(statusIdx.get());
            exchange.getResponseHeaders().set("Location", redirectLocation);
            respond(exchange, status, "text/plain", "redirect-body-secret-888");
        });
        primaryServer.start();

        for (int i = 0; i < redirectStatuses.size(); i++) {
            final int caseIndex = i;
            statusIdx.set(caseIndex);
            AgentRuntimeGateway gw = new AgentRuntimeGateway(
                mapper,
                "http://127.0.0.1:" + primaryServer.getAddress().getPort(),
                SERVICE_KEY,
                true,
                5,
                null,
                new DownstreamCircuitBreaker("agent-runtime-w6-redir-" + caseIndex)
            );
            AppException err = assertThrows(AppException.class, () -> gw.run(runtimeCommand("run-redir", "req-redir-" + caseIndex, CAPABILITY)));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), err.getCode());
            assertFalse(String.valueOf(err.getMessage()).contains("redirect-secret-999"));
            assertFalse(String.valueOf(err.getMessage()).contains("redirect-body-secret-888"));
        }
        assertEquals(redirectStatuses.size(), redirectHits.get(), "3xx 重定向绝不能重试");
        assertEquals(0, metadataTargetHits.get(), "禁止自动跟随重定向到内网/云元数据目标");
        assertFalse(output.getAll().contains("redirect-secret-999"));
        assertFalse(output.getAll().contains("redirect-body-secret-888"));

        // 含 userinfo、query、fragment 或云元数据/尾随点/IPv6/混淆元数据地址的 baseUrl 必须在发起任何连接前拒绝。
        for (String unsafeBaseUrl : List.of(
            "http://user:pass@127.0.0.1:8100",
            "http://127.0.0.1:8100?evil=1",
            "http://127.0.0.1:8100#frag",
            "http://169.254.169.254",
            "http://169.254.169.254.",
            "http://100.100.100.200",
            "http://100.100.100.200.",
            "http://metadata.google.internal",
            "http://metadata.google.internal.",
            "http://metadata.goog",
            "http://metadata.goog.",
            "http://METADATA.GOOG",
            "http://METADATA.GOOG.",
            "http://sub.metadata.goog.",
            "http://sub.metadata.aliyuncs.com",
            "http://2852039166",
            "http://169.254.43518",
            "http://169.16689662",
            "http://0xa9fea9fe",
            "http://0251.0376.0251.0376",
            "http://0169.254.169.254",
            "http://0169.0254.0169.0254",
            "http://[fe80::1]",
            "http://[fe80::1%25eth0]",
            "http://[fe90::1]",
            "http://[febf::1]",
            "http://[fd00:ec2::254]",
            "http://[::ffff:169.254.169.254]",
            "http://[::ffff:0:169.254.169.254]",
            "http://[0:0:0:0:0:ffff:169.254.169.254]",
            "http://[0:0:0:0:0:ffff:a9fe:a9fe]",
            "http://[::ffff:0:a9fe:a9fe]",
            "http://[::169.254.169.254]",
            "http://[64:ff9b::169.254.169.254]",
            "http://[::ffff:0:100.100.100.200]",
            "ftp://127.0.0.1:8100"
        )) {
            AgentRuntimeGateway badGw = new AgentRuntimeGateway(
                mapper,
                unsafeBaseUrl,
                SERVICE_KEY,
                true,
                5,
                null,
                new DownstreamCircuitBreaker("agent-runtime-w6-url")
            );
            AppException err = assertThrows(AppException.class, () -> badGw.run(runtimeCommand("run-url", "req-url", CAPABILITY)), "baseUrl=" + unsafeBaseUrl);
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), err.getCode());
        }
    }

    @Test
    void agentRuntimeGatewayRejectsCrlfHeaderInjectionAndSanitizesTraceparent() throws Exception {
        AtomicInteger hits = new AtomicInteger();
        AtomicReference<String> seenTraceparent = new AtomicReference<>();
        AtomicReference<String> seenRequestId = new AtomicReference<>();
        primaryServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        primaryServer.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            hits.incrementAndGet();
            seenTraceparent.set(exchange.getRequestHeaders().getFirst("traceparent"));
            seenRequestId.set(exchange.getRequestHeaders().getFirst("X-Request-ID"));
            respond(exchange, 200, "application/json", finalBody("run-hdr", "req-hdr"));
        });
        primaryServer.start();

        AgentRuntimeGateway gw = new AgentRuntimeGateway(
            mapper,
            "http://127.0.0.1:" + primaryServer.getAddress().getPort(),
            SERVICE_KEY,
            true,
            5,
            null,
            new DownstreamCircuitBreaker("agent-runtime-w6-hdr")
        );

        // X-Request-ID / runId / capabilityToken / continuationId 含 CRLF/NUL/控制符/竖线全部在发请求前拒绝。
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gw.run(runtimeCommand("run-hdr", "req\r\nX-Injected: 1", CAPABILITY)));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gw.run(runtimeCommand("run-hdr", "req\nX-Injected: 1", CAPABILITY)));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gw.run(runtimeCommand("run-hdr", "req\0nul", CAPABILITY)));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gw.run(runtimeCommand("run-hdr", "req|pipe", CAPABILITY)));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gw.run(runtimeCommand("run\r\ninject", "req-hdr", CAPABILITY)));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gw.run(runtimeCommand("run-hdr", "req-hdr", "cap\r\ninject")));
        assertEquals(0, hits.get(), "非法头字段绝不能触发 HTTP 请求");

        // 含 CRLF / 非法版本 ff / 全零 trace-id 的 traceparent 静默丢弃；标准 W3C traceparent 透传。
        for (String badTrace : List.of(
            VALID_TRACEPARENT + "\r\nX-Evil: 1",
            VALID_TRACEPARENT + "\n",
            "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
            "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01"
        )) {
            MDC.put("traceparent", badTrace);
            AgentRuntimeResultVO res = gw.run(runtimeCommand("run-hdr", "req-hdr", CAPABILITY));
            assertEquals(AgentRuntimeStatusVO.FINAL, res.status());
            assertNull(seenTraceparent.get(), "非法 traceparent 必须被剥离: " + badTrace);
        }

        MDC.put("traceparent", VALID_TRACEPARENT);
        AgentRuntimeResultVO ok = gw.run(runtimeCommand("run-hdr", "req-hdr", CAPABILITY));
        assertEquals(AgentRuntimeStatusVO.FINAL, ok.status());
        assertEquals(VALID_TRACEPARENT, seenTraceparent.get());
        assertEquals("req-hdr", seenRequestId.get());
    }

    @Test
    void agentRuntimeGatewayNeverRetries4xxAndStrictlyRespectsDeadlineBudgetOn503Retry() throws Exception {
        // 1) 4xx 响应（400/401/403/404/422/429）绝不重试。
        List<Integer> fourXxStatuses = List.of(400, 401, 403, 404, 422, 429);
        AtomicInteger statusIdx = new AtomicInteger();
        AtomicInteger fourXxHits = new AtomicInteger();
        primaryServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        primaryServer.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            fourXxHits.incrementAndGet();
            respond(exchange, fourXxStatuses.get(statusIdx.get()), "application/json", "{\"error\":\"client error\"}");
        });
        primaryServer.start();

        for (int i = 0; i < fourXxStatuses.size(); i++) {
            final int caseIndex = i;
            statusIdx.set(caseIndex);
            AgentRuntimeGateway gw = new AgentRuntimeGateway(
                mapper,
                "http://127.0.0.1:" + primaryServer.getAddress().getPort(),
                SERVICE_KEY,
                true,
                5,
                null,
                new DownstreamCircuitBreaker("agent-runtime-w6-4xx-" + caseIndex)
            );
            assertCode(ResponseCode.AI_UNAVAILABLE, () -> gw.run(runtimeCommand("run-4xx", "req-4xx-" + caseIndex, CAPABILITY)));
        }
        assertEquals(fourXxStatuses.size(), fourXxHits.get(), "所有 4xx 均只能命中一次，绝不重试");
        primaryServer.stop(0);

        // 2) 503 预算充足时仅重试一次且携带完全一致且校验通过的 HMAC 签名。
        AtomicInteger retryHits = new AtomicInteger();
        List<String> signatures = new CopyOnWriteArrayList<>();
        primaryServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        primaryServer.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            signatures.add(exchange.getRequestHeaders().getFirst("X-Agent-Capability-Signature"));
            if (retryHits.incrementAndGet() == 1) {
                respond(exchange, 503, "application/json", "{\"error\":\"overload\"}");
                return;
            }
            respond(exchange, 200, "application/json", finalBody("run-503", "req-503"));
        });
        primaryServer.start();

        AgentRuntimeCommandVO cmd503 = runtimeCommand("run-503", "req-503", CAPABILITY);
        AgentRuntimeGateway retryGw = new AgentRuntimeGateway(
            mapper,
            "http://127.0.0.1:" + primaryServer.getAddress().getPort(),
            SERVICE_KEY,
            true,
            5,
            null,
            new DownstreamCircuitBreaker("agent-runtime-w6-503-ok")
        );
        AgentRuntimeResultVO recovered = retryGw.run(cmd503);
        assertEquals(AgentRuntimeStatusVO.FINAL, recovered.status());
        assertEquals(2, retryHits.get());
        assertEquals(signatures.get(0), signatures.get(1));
        assertTrue(AgentRuntimeSignature.verify(SERVICE_KEY, "run-503", "req-503", cmd503.scope().turnExpiresAt().toEpochMilli() / 1000.0, signatures.get(0)));
        primaryServer.stop(0);

        // 3) 剩余截止时间不足（timeout=1s，首次 503 已耗时 880ms）时放弃重试，不突破整体截止预算。
        AtomicInteger tightBudgetHits = new AtomicInteger();
        primaryServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        primaryServer.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            tightBudgetHits.incrementAndGet();
            try {
                Thread.sleep(880L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            respond(exchange, 503, "application/json", "{\"error\":\"slow-overload\"}");
        });
        primaryServer.start();

        AgentRuntimeGateway tightGw = new AgentRuntimeGateway(
            mapper,
            "http://127.0.0.1:" + primaryServer.getAddress().getPort(),
            SERVICE_KEY,
            true,
            1,
            null,
            new DownstreamCircuitBreaker("agent-runtime-w6-503-budget")
        );
        assertCode(ResponseCode.AI_UNAVAILABLE, () -> tightGw.run(runtimeCommand("run-budget", "req-budget", CAPABILITY)));
        assertEquals(1, tightBudgetHits.get(), "剩余截止预算不足退避+执行窗口时必须停止重试");
    }

    @Test
    void agentRuntimeGatewayRedactsServiceKeyCapabilityPromptAndDownstreamBodyInExceptionsAndLogs(CapturedOutput output) throws Exception {
        Logger gwLogger = (Logger) LoggerFactory.getLogger(AgentRuntimeGateway.class);
        ListAppender<ILoggingEvent> appender = new ListAppender<>();
        appender.start();
        gwLogger.addAppender(appender);
        try {
            String promptSentinel = "PROMPT-SENSITIVE-USER-QUERY-774411";
            String downstreamSecret = "UPSTREAM-SECRET-KEY-sk-live-889900";

            primaryServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            primaryServer.createContext("/internal/v1/agent/runtime/turn", exchange ->
                respond(exchange, 200, "application/json", "{\"broken\": \"" + downstreamSecret + "\"")
            );
            primaryServer.start();

            AgentRuntimeGateway gw = new AgentRuntimeGateway(
                mapper,
                "http://127.0.0.1:" + primaryServer.getAddress().getPort(),
                SERVICE_KEY,
                true,
                5,
                null,
                new DownstreamCircuitBreaker("agent-runtime-w6-redact")
            );
            AgentRuntimeCommandVO cmd = new AgentRuntimeCommandVO(
                "run-redact",
                "req-redact",
                CAPABILITY,
                AgentRuntimeStageVO.START,
                promptSentinel,
                new AgentScopeVO(
                    "buyer-1",
                    AgentScopeVO.CONSUMER,
                    null,
                    Set.of(),
                    Set.of(AgentScopeVO.PRODUCT_SEARCH_PERMISSION),
                    "conv-1",
                    "turn-1",
                    FIXED_NOW.plusSeconds(600)
                ),
                Set.of("search_products"),
                null,
                List.of()
            );

            AppException err = assertThrows(AppException.class, () -> gw.run(cmd));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), err.getCode());
            assertNull(err.getCause());

            String logText = appender.list
                .stream()
                .map(ILoggingEvent::getFormattedMessage)
                .reduce("", (a, b) -> a + "\n" + b);
            String combined = logText + "\n" + output.getAll() + "\n" + gw + "\n" + err.getMessage() + "\n" + err.getInfo();
            assertFalse(combined.contains(SERVICE_KEY), "不得泄露 serviceKey");
            assertFalse(combined.contains(CAPABILITY), "不得泄露 capabilityToken");
            assertFalse(combined.contains(promptSentinel), "不得泄露用户 prompt");
            assertFalse(combined.contains(downstreamSecret), "不得泄露下游错误或畸形正文");
            assertTrue(logText.contains("diag="), "异常日志应通过 FailureDiagnostics 记录脱敏诊断类型与栈位置");
        } finally {
            gwLogger.detachAppender(appender);
            appender.stop();
        }
    }

    // ==================== 2. QiniuObjectGateway 媒体、对象键与 SSRF 加固 ====================

    @Test
    void qiniuGatewayRejectsPathTraversalEncodedTraversalControlCharsAndOversizedObjectKeys() throws Exception {
        QiniuObjectGateway gateway = qiniuGateway("ak-w6-key", "sk-w6-key", "cdn.example.com", true);
        UploadManager uploadManager = mock(UploadManager.class);
        BucketManager bucketManager = mock(BucketManager.class);
        ReflectionTestUtils.setField(gateway, "uploadManager", uploadManager);
        ReflectionTestUtils.setField(gateway, "bucketManager", bucketManager);

        byte[] png = realPng();
        String uuid = UUID.randomUUID().toString();
        List<String> maliciousKeys = Arrays.asList(
            null,
            "",
            "../qiniu/" + uuid + ".png",
            "qiniu/../" + uuid + ".png",
            "qiniu/..\\" + uuid + ".png",
            "/qiniu/" + uuid + ".png",
            "\\qiniu\\" + uuid + ".png",
            "qiniu/%2e%2e/" + uuid + ".png",
            "qiniu/%2E%2E/" + uuid + ".png",
            "qiniu/%2f" + uuid + ".png",
            "qiniu/%2F" + uuid + ".png",
            "qiniu/" + uuid + "%00.png",
            "qiniu/" + uuid + ".png\0",
            "qiniu/" + uuid + ".png\r\nX-Inject: 1",
            "qiniu/" + uuid + ".png\n",
            "qiniu/" + uuid + ".svg",
            "qiniu/" + uuid + ".html",
            "qiniu/" + uuid + ".gif",
            "qiniu/" + uuid + ".PNG",
            "qiniu/" + uuid.toUpperCase() + ".png",
            "qiniu/" + uuid + ".png?download=1",
            "qiniu/" + uuid + ".png#frag",
            "qiniu/" + "a".repeat(256) + ".png",
            "qiniu/" + uuid + "$.png"
        );
        for (String badKey : maliciousKeys) {
            assertFalse(QiniuObjectGateway.isValidObjectKey(badKey), "非法对象键必须拒绝: " + badKey);
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.upload(png, badKey));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.upload(png, badKey, "image/png"));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.delete(badKey));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.downloadUrl(badKey));
        }

        verifyNoInteractions(uploadManager, bucketManager);
        assertEquals(0, gateway.uploadCircuitBreaker().snapshot().recentFailures());
    }

    @Test
    void qiniuGatewayEnforcesExtensionMagicMatchAndRejectsZeroByteTruncatedOversizedAndPolyglotImages() throws Exception {
        QiniuObjectGateway gateway = qiniuGateway("ak-w6-media", "sk-w6-media", "cdn.example.com", true);
        UploadManager uploadManager = mock(UploadManager.class);
        ReflectionTestUtils.setField(gateway, "uploadManager", uploadManager);

        byte[] validPng = realPng();
        byte[] validJpeg = realJpeg();
        byte[] validWebp = validWebp();

        String pngKey = "qiniu/" + UUID.randomUUID() + ".png";
        String jpgKey = "qiniu/" + UUID.randomUUID() + ".jpg";
        String jpegKey = "qiniu/" + UUID.randomUUID() + ".jpeg";
        String webpKey = "qiniu/" + UUID.randomUUID() + ".webp";

        // 1) 零字节、空数组、超大文件拒绝。
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.upload(null, pngKey));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.upload(new byte[0], pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(null, pngKey, "image/png"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(new byte[0], pngKey, "image/png"));
        byte[] oversized = new byte[QiniuObjectGateway.MAX_UPLOAD_BYTES + 1];
        System.arraycopy(validPng, 0, oversized, 0, validPng.length);
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(oversized, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(oversized, pngKey, "image/png"));

        // 2) 截断魔数头拒绝（PNG 缺 IHDR、JPEG 仅 2/3 字节或非法标记、WEBP 缺 WEBP 或 VP8 chunk）。
        byte[] truncatedPng4 = new byte[] { (byte) 0x89, 0x50, 0x4E, 0x47 };
        byte[] truncatedPng8 = new byte[] { (byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
        byte[] truncatedJpeg2 = new byte[] { (byte) 0xFF, (byte) 0xD8 };
        byte[] truncatedJpeg3 = new byte[] { (byte) 0xFF, (byte) 0xD8, (byte) 0xFF };
        byte[] badJpegMarker = new byte[] { (byte) 0xFF, (byte) 0xD8, (byte) 0xFF, 0x00, 0x10, 0x20 };
        byte[] truncatedWebp8 = "RIFF\u0020\u0000\u0000\u0000".getBytes(StandardCharsets.ISO_8859_1);
        byte[] truncatedWebp12 = "RIFF\u0020\u0000\u0000\u0000WEBP".getBytes(StandardCharsets.ISO_8859_1);
        byte[] fakeRiffAvi = "RIFF\u0020\u0000\u0000\u0000AVI list".getBytes(StandardCharsets.ISO_8859_1);

        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedPng4, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedPng8, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedPng8, pngKey, "image/png"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedJpeg2, jpgKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedJpeg3, jpgKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(badJpegMarker, jpgKey, "image/jpeg"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedWebp8, webpKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedWebp12, webpKey, "image/webp"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(fakeRiffAvi, webpKey, "image/webp"));

        // 3) 扩展名与实际魔数或 MIME 不匹配全部拒绝。
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validJpeg, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validWebp, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validPng, jpgKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validWebp, jpegKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validPng, webpKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validJpeg, webpKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validPng, pngKey, "image/jpeg"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validJpeg, jpgKey, "image/png"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validWebp, webpKey, "image/png"));

        // 4) 伪装为合法 PNG/JPEG/WEBP 的 SVG/HTML/Script 多态载荷全部拒绝；含二进制噪声的合法图片不得误杀。
        byte[] pngScriptPolyglot = concat(validPng, "<script>alert(1)</script>");
        byte[] pngSvgPolyglot = concat(validPng, "<SVG xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>");
        byte[] pngSlashSvgPolyglot = concat(validPng, "<svg/onload=alert(1)>");
        byte[] jpegHtmlPolyglot = concat(validJpeg, "<!DOCTYPE html><html><body onerror=alert(1)></body></html>");
        byte[] webpIframePolyglot = concat(validWebp, "<iframe src=\"javascript:alert(1)\"></iframe>");

        assertTrue(QiniuObjectGateway.containsActiveMarkupPolyglot(pngScriptPolyglot));
        assertTrue(QiniuObjectGateway.containsActiveMarkupPolyglot(pngSvgPolyglot));
        assertTrue(QiniuObjectGateway.containsActiveMarkupPolyglot(pngSlashSvgPolyglot));
        assertTrue(QiniuObjectGateway.containsActiveMarkupPolyglot(jpegHtmlPolyglot));
        assertTrue(QiniuObjectGateway.containsActiveMarkupPolyglot(webpIframePolyglot));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(pngScriptPolyglot, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(pngSvgPolyglot, pngKey, "image/png"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(pngSlashSvgPolyglot, pngKey, "image/png"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(jpegHtmlPolyglot, jpgKey, "image/jpeg"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(webpIframePolyglot, webpKey, "image/webp"));

        // 合法二进制压缩流偶然出现未闭合控制字节噪声（如 <svg\0 / <script\x81 / onload=\0）时不得产生误报。
        byte[] benignBinaryWithNoise = concatBytes(validPng, new byte[] {
            '<',
            'S',
            'v',
            'g',
            ' ',
            0x00,
            (byte) 0xFF,
            '<',
            's',
            'c',
            'r',
            'i',
            'p',
            't',
            (byte) 0x81,
            'o',
            'n',
            'l',
            'o',
            'a',
            'd',
            '=',
            0x00,
        });
        assertFalse(QiniuObjectGateway.containsActiveMarkupPolyglot(benignBinaryWithNoise));
        assertTrue(QiniuObjectGateway.isValidImagePayload(benignBinaryWithNoise, pngKey));

        // 伪造 0x0 宽高或非法 IHDR 长度的 24 字节 PNG 必须拒绝。
        byte[] zeroDimPng = new byte[] {
            (byte) 0x89,
            0x50,
            0x4E,
            0x47,
            0x0D,
            0x0A,
            0x1A,
            0x0A,
            0x00,
            0x00,
            0x00,
            0x0D,
            'I',
            'H',
            'D',
            'R',
            0x00,
            0x00,
            0x00,
            0x00,
            0x00,
            0x00,
            0x00,
            0x01,
        };
        assertFalse(QiniuObjectGateway.isValidImagePayload(zeroDimPng, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(zeroDimPng, pngKey, "image/png"));

        verifyNoInteractions(uploadManager);
        assertEquals(0, gateway.uploadCircuitBreaker().snapshot().recentFailures());

        // 5) 合法 1x1 与常规 PNG / JPEG / WEBP（VP8/VP8L/VP8X）魔数 + 匹配扩展名 + 匹配 MIME 均可通过并传递精确 MIME。
        byte[] tinyPng1x1 = realPng(1, 1);
        byte[] tinyJpeg1x1 = realJpeg(1, 1);
        byte[] vp8lWebp = Arrays.copyOf(validWebp, validWebp.length);
        vp8lWebp[15] = 'L';
        byte[] vp8xWebp = Arrays.copyOf(validWebp, validWebp.length);
        vp8xWebp[15] = 'X';
        assertTrue(QiniuObjectGateway.isValidPngHeader(validPng));
        assertTrue(QiniuObjectGateway.isValidJpegHeader(validJpeg));
        assertTrue(QiniuObjectGateway.isValidWebpHeader(validWebp));
        assertTrue(QiniuObjectGateway.isValidImagePayload(validPng, pngKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(tinyPng1x1, pngKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(validJpeg, jpgKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(tinyJpeg1x1, jpgKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(validJpeg, jpegKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(validWebp, webpKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(vp8lWebp, webpKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(vp8xWebp, webpKey));

        doAnswer(inv -> {
            String key = inv.getArgument(1);
            UpCompletionHandler cb = inv.getArgument(6);
            com.qiniu.http.Response ok = mock(com.qiniu.http.Response.class);
            when(ok.isOK()).thenReturn(true);
            DefaultPutRet ret = new DefaultPutRet();
            ret.key = key;
            ret.hash = "hash-ok";
            when(ok.jsonToObject(DefaultPutRet.class)).thenReturn(ret);
            cb.complete(key, ok);
            return null;
        })
            .when(uploadManager)
            .asyncPut(any(byte[].class), anyString(), anyString(), any(), anyString(), anyBoolean(), any());

        assertEquals(pngKey, gateway.upload(validPng, pngKey, "image/png"));
        assertEquals(jpgKey, gateway.upload(validJpeg, jpgKey, "image/jpeg"));
        assertEquals(jpegKey, gateway.upload(validJpeg, jpegKey, "image/jpeg"));
        assertEquals(webpKey, gateway.upload(validWebp, webpKey, "image/webp"));

        verify(uploadManager).asyncPut(any(byte[].class), eq(pngKey), anyString(), any(), eq("image/png"), eq(true), any());
        verify(uploadManager).asyncPut(any(byte[].class), eq(jpgKey), anyString(), any(), eq("image/jpeg"), eq(true), any());
        verify(uploadManager).asyncPut(any(byte[].class), eq(jpegKey), anyString(), any(), eq("image/jpeg"), eq(true), any());
        verify(uploadManager).asyncPut(any(byte[].class), eq(webpKey), anyString(), any(), eq("image/webp"), eq(true), any());
    }

    @Test
    void qiniuGatewayBlocksMetadataIpv6MappedObfuscatedIpsUserinfoAndDnsRebindingWhileKeepingStubCompat() {
        List<String> blockedHosts = List.of(
            // 云元数据（含尾随点、大写与子域）
            "169.254.169.254",
            "100.100.100.200",
            "metadata.goog",
            "metadata.goog.",
            "METADATA.GOOG",
            "METADATA.GOOG.",
            "sub.metadata.goog",
            "metadata.google.internal",
            "metadata.tencentyun.com",
            "metadata.azure.com",
            "metadata.aliyuncs.com",
            "sub.metadata.aliyuncs.com",
            "instance-data.ec2.internal",
            // IPv6 链路本地（含 zone ID）/ ULA / IPv4-mapped & IPv4-translated / 回环
            "fe80::1",
            "[fe80::1]",
            "fe80::1%eth0",
            "fe80::1%25eth0",
            "[fe80::1%25eth0]",
            "fd00::1",
            "[fd00::1]",
            "fc00::1",
            "::1",
            "[::1]",
            "::ffff:127.0.0.1",
            "[::ffff:127.0.0.1]",
            "::ffff:169.254.169.254",
            "[::ffff:169.254.169.254]",
            "::ffff:0:169.254.169.254",
            "[::ffff:0:169.254.169.254]",
            // DNS 重绑定后缀与根域
            "nip.io",
            "127.0.0.1.nip.io",
            "sslip.io",
            "169.254.169.254.sslip.io",
            "xip.io",
            "10.0.0.1.xip.io",
            "rbndr.us",
            "7f000001.a9fea9fe.rbndr.us",
            "localtest.me",
            "sub.localtest.me",
            "sub.lvh.me",
            "sub.vcap.me",
            "sub.traefik.me",
            "sub.localho.st",
            // URL userinfo 与定界符走私
            "user:pass@cdn.example.com",
            "https://user:pass@cdn.example.com",
            "cdn.example.com@169.254.169.254",
            "https://cdn.example.com",
            "cdn.example.com:443",
            "cdn.example.com/path",
            // 混淆整数 / 八进制 / 十六进制 / 短格式 IP
            "2130706433",
            "2852039166",
            "1684300900",
            "0x7f000001",
            "0X7F000001",
            "0xa9fea9fe",
            "0x7f.0x0.0x0.0x1",
            "0xa9.0xfe.0xa9.0xfe",
            "0177.0.0.1",
            "017700000001",
            "0251.0376.0251.0376",
            "127.1",
            "169.254.43518"
        );
        for (String host : blockedHosts) {
            assertFalse(QiniuObjectGateway.isSafeDownloadHost(host), "SSRF 主机必须拒绝: " + host);
        }

        // 构造期与运行期篡改均拦截
        assertThrows(IllegalStateException.class, () ->
            new QiniuObjectGateway(qiniuProps("ak-ssrf", "sk-ssrf", "metadata.google.internal", true), FIXED_CLOCK)
        );
        assertThrows(IllegalStateException.class, () -> new QiniuObjectGateway(qiniuProps("ak-ssrf", "sk-ssrf", "169.254.169.254.nip.io", true), FIXED_CLOCK));

        ProductImageStorageProperties mutableProps = qiniuProps("ak-ssrf", "sk-ssrf", "cdn.example.com", true);
        QiniuObjectGateway gw = new QiniuObjectGateway(mutableProps, FIXED_CLOCK);
        String key = "qiniu/" + UUID.randomUUID() + ".png";
        assertTrue(gw.downloadUrl(key).startsWith("https://cdn.example.com/" + key + "?"));

        for (String mutated : List.of("::ffff:169.254.169.254", "2852039166", "0x7f000001", "user:pass@cdn.example.com", "169.254.169.254.sslip.io")) {
            mutableProps.getQiniu().setDownloadDomain(mutated);
            assertCode(ResponseCode.UN_ERROR, () -> gw.downloadUrl(key));
        }

        // 保留测试构造器传入本机 127.0.0.1 上传 stub Configuration 的兼容性（下载域名仍为公网域名）。
        Region localStubRegion = new Region.Builder().srcUpHost("http://127.0.0.1:18080").build();
        Configuration stubConfig = Configuration.create(localStubRegion);
        stubConfig.useHttpsDomains = false;
        QiniuObjectGateway stubCompatGateway = new QiniuObjectGateway(qiniuProps("ak-stub", "sk-stub", "cdn.example.com", true), FIXED_CLOCK, stubConfig);
        assertTrue(stubCompatGateway.uploadEnabled());
        assertTrue(stubCompatGateway.downloadUrl(key).startsWith("https://cdn.example.com/" + key + "?"));
    }

    @Test
    void qiniuGatewayNeverLeaksCredentialsUploadTokenOrDownloadSignedToken(CapturedOutput output) throws Exception {
        String ak = "ak_w6_secret_access_key_4455";
        String sk = "sk_w6_secret_signing_key_6677";
        ProductImageStorageProperties props = qiniuProps(ak, sk, "cdn.example.com", true);
        QiniuObjectGateway gateway = new QiniuObjectGateway(props, FIXED_CLOCK);
        UploadManager uploadManager = mock(UploadManager.class);
        BucketManager bucketManager = mock(BucketManager.class);
        ReflectionTestUtils.setField(gateway, "uploadManager", uploadManager);
        ReflectionTestUtils.setField(gateway, "bucketManager", bucketManager);

        String key = "qiniu/" + UUID.randomUUID() + ".png";
        String signedUrl = gateway.downloadUrl(key);
        assertNotNull(signedUrl);
        String signedToken = signedUrl.substring(signedUrl.indexOf("token=") + "token=".length());

        AtomicReference<String> capturedUploadToken = new AtomicReference<>();
        doAnswer(inv -> {
            String tok = inv.getArgument(2);
            capturedUploadToken.set(tok);
            throw new IOException("Upload failed ak=" + ak + " sk=" + sk + " token=" + tok + " dl=" + signedToken);
        })
            .when(uploadManager)
            .asyncPut(any(byte[].class), anyString(), anyString(), any(), anyString(), anyBoolean(), any());

        AppException uploadEx = assertThrows(AppException.class, () -> gateway.upload(realPng(), key, "image/png"));
        assertEquals(ResponseCode.UN_ERROR.getCode(), uploadEx.getCode());
        assertNull(uploadEx.getCause());
        assertNotNull(capturedUploadToken.get());

        doThrow(new RuntimeException("Delete failed ak=" + ak + " sk=" + sk + " token=" + capturedUploadToken.get()))
            .when(bucketManager)
            .delete("fake-bucket", key);
        AppException deleteEx = assertThrows(AppException.class, () -> gateway.delete(key));
        assertEquals(ResponseCode.UN_ERROR.getCode(), deleteEx.getCode());
        assertNull(deleteEx.getCause());

        props.getQiniu().setSignatureTtlSeconds(10L);
        AppException dlEx = assertThrows(AppException.class, () -> gateway.downloadUrl(key));
        assertEquals(ResponseCode.UN_ERROR.getCode(), dlEx.getCode());
        assertNull(dlEx.getCause());

        String all = output.getAll() + "\n" + gateway + "\n" + uploadEx.getMessage() + "\n" + deleteEx.getMessage() + "\n" + dlEx.getMessage();
        assertFalse(all.contains(ak), "严禁泄露七牛 accessKey");
        assertFalse(all.contains(sk), "严禁泄露七牛 secretKey");
        assertFalse(all.contains(capturedUploadToken.get()), "严禁泄露七牛 uploadToken");
        assertFalse(all.contains(signedToken), "严禁泄露七牛下载签名 token");
    }

    // ==================== Helpers ====================

    private static void assertCode(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode());
    }

    private static AgentRuntimeCommandVO runtimeCommand(String runId, String requestId, String capability) {
        return new AgentRuntimeCommandVO(
            runId,
            requestId,
            capability,
            AgentRuntimeStageVO.START,
            "推荐宿舍台灯",
            new AgentScopeVO(
                "buyer-1",
                AgentScopeVO.CONSUMER,
                null,
                Set.of(),
                Set.of(AgentScopeVO.PRODUCT_SEARCH_PERMISSION),
                "conv-1",
                "turn-1",
                FIXED_NOW.plusSeconds(600)
            ),
            Set.of("search_products"),
            null,
            List.of()
        );
    }

    private static String finalBody(String runId, String requestId) {
        return (
            "{\"protocolVersion\":\"1.0\",\"runId\":\"" +
            runId +
            "\",\"requestId\":\"" +
            requestId +
            "\",\"status\":\"FINAL\",\"continuationId\":\"cont-1\",\"answer\":\"ok\",\"evidenceStatus\":\"STUB\",\"usage\":{\"total_tokens\":2},\"durationMs\":9}"
        );
    }

    private static void respond(HttpExchange exchange, int status, String contentType, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", contentType);
        exchange.sendResponseHeaders(status, bytes.length);
        try (OutputStream out = exchange.getResponseBody()) {
            out.write(bytes);
        }
    }

    private static void drainHttpHeaders(InputStream input) throws IOException {
        int matched = 0;
        byte[] delimiter = { '\r', '\n', '\r', '\n' };
        int value;
        while ((value = input.read()) != -1) {
            if (value == delimiter[matched]) {
                matched++;
                if (matched == delimiter.length) return;
            } else {
                matched = value == delimiter[0] ? 1 : 0;
            }
        }
    }

    private static ProductImageStorageProperties qiniuProps(String ak, String sk, String domain, boolean privateBucket) {
        ProductImageStorageProperties props = new ProductImageStorageProperties();
        props.setProvider("QINIU");
        ProductImageStorageProperties.Qiniu qiniu = props.getQiniu();
        qiniu.setAccessKey(ak);
        qiniu.setSecretKey(sk);
        qiniu.setBucket("fake-bucket");
        qiniu.setDownloadDomain(domain);
        qiniu.setPrivateBucket(privateBucket);
        qiniu.setRegion("z0");
        return props;
    }

    private static QiniuObjectGateway qiniuGateway(String ak, String sk, String domain, boolean privateBucket) {
        return new QiniuObjectGateway(qiniuProps(ak, sk, domain, privateBucket), FIXED_CLOCK);
    }

    private static byte[] realPng() throws IOException {
        return realPng(4, 4);
    }

    private static byte[] realPng(int width, int height) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB), "png", out);
        return out.toByteArray();
    }

    private static byte[] realJpeg() throws IOException {
        return realJpeg(4, 4);
    }

    private static byte[] realJpeg(int width, int height) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB), "jpg", out);
        return out.toByteArray();
    }

    private static byte[] validWebp() {
        return new byte[] {
            'R',
            'I',
            'F',
            'F',
            0x14,
            0x00,
            0x00,
            0x00,
            'W',
            'E',
            'B',
            'P',
            'V',
            'P',
            '8',
            ' ',
            0x08,
            0x00,
            0x00,
            0x00,
            0x30,
            0x01,
            0x00,
            (byte) 0x9D,
            0x01,
            0x2A,
            0x04,
            0x00,
        };
    }

    private static byte[] concat(byte[] prefix, String asciiSuffix) {
        return concatBytes(prefix, asciiSuffix.getBytes(StandardCharsets.UTF_8));
    }

    private static byte[] concatBytes(byte[] prefix, byte[] suffix) {
        byte[] merged = Arrays.copyOf(prefix, prefix.length + suffix.length);
        System.arraycopy(suffix, 0, merged, prefix.length, suffix.length);
        return merged;
    }
}
