package cn.bugstack.ai.infrastructure.gateway;

import cn.bugstack.ai.infrastructure.gateway.dto.AiGatewayDTO;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.Resource;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Flow;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import java.util.function.LongConsumer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/** 固定服务端地址的 HTTP 客户端；超时覆盖完整响应体，不允许请求指定任意 URL。 */
@Service
public class AiGatewayService {

    private static final Logger log = LoggerFactory.getLogger(AiGatewayService.class);
    public static final String CAPABILITY_RECALL = "recall";
    public static final String CAPABILITY_QUERY = "query";
    public static final String CAPABILITY_PRODUCT_SEARCH = "product_search";
    public static final String CAPABILITY_INDEX = "index";

    private static final int TRACEPARENT_LENGTH = 55;
    private static final int MAX_REQUEST_ID_LENGTH = 128;
    private static final int MAX_SSE_EVENT_NAME_CHARS = 64;
    private static final int DEFAULT_MAX_SSE_LINE_CHARS = 65_536;
    private static final int DEFAULT_MAX_SSE_EVENT_CHARS = 262_144;
    private static final long DEFAULT_MAX_SSE_TOTAL_BYTES = 4_194_304L;
    private static final int MAX_MALFORMED_SSE_FRAMES = 16;
    private static final int MAX_ERROR_DRAIN_BYTES = 65_536;

    @Value("${campus.ai.url:http://127.0.0.1:8100}")
    private String url;

    @Value("${campus.ai.service-key:}")
    private String key;

    @Value("${campus.ai.timeout-seconds:90}")
    private int timeoutSeconds = 90;

    @Value("${campus.ai.stream.max-line-chars:65536}")
    private int maxSseLineChars = DEFAULT_MAX_SSE_LINE_CHARS;

    @Value("${campus.ai.stream.max-event-chars:262144}")
    private int maxSseEventChars = DEFAULT_MAX_SSE_EVENT_CHARS;

    @Value("${campus.ai.stream.max-total-bytes:4194304}")
    private long maxSseTotalBytes = DEFAULT_MAX_SSE_TOTAL_BYTES;

    @Value("${campus.ai.circuit-breaker.enabled:true}")
    private boolean circuitBreakerEnabled = true;

    @Value("${campus.ai.circuit-breaker.failure-threshold:5}")
    private int circuitBreakerFailureThreshold = 5;

    @Value("${campus.ai.circuit-breaker.sliding-window-seconds:30}")
    private int circuitBreakerSlidingWindowSeconds = 30;

    @Value("${campus.ai.circuit-breaker.open-duration-seconds:15}")
    private int circuitBreakerOpenDurationSeconds = 15;

    @Value("${campus.ai.circuit-breaker.slow-call-threshold-ms:15000}")
    private long circuitBreakerSlowCallThresholdMs = 15_000L;

    @Resource
    private ObjectMapper mapper;

    @Resource
    private cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository resources;

    private volatile Map<String, DownstreamCircuitBreaker> breakers = createBreakers(Clock.systemUTC());

    private final HttpClient client = HttpClient.newBuilder()
        // 内部 FastAPI/Uvicorn 为 HTTP/1.1，禁止默认 h2c 升级破坏带正文请求。
        .version(HttpClient.Version.HTTP_1_1)
        .connectTimeout(Duration.ofSeconds(5))
        .followRedirects(HttpClient.Redirect.NEVER)
        .build();

    @PostConstruct
    void initCircuitBreakers() {
        this.breakers = createBreakers(Clock.systemUTC());
    }

    /** 便于测试注入确定性时钟或重置配置后重建各能力独立熔断器。 */
    public void configureCircuitBreakers(
        boolean enabled,
        int failureThreshold,
        Duration slidingWindow,
        Duration openDuration,
        Duration slowCallThreshold,
        Clock clock
    ) {
        this.circuitBreakerEnabled = enabled;
        this.circuitBreakerFailureThreshold = Math.max(1, failureThreshold);
        this.circuitBreakerSlidingWindowSeconds = (int) Math.max(1L, slidingWindow.toSeconds());
        this.circuitBreakerOpenDurationSeconds = (int) Math.max(1L, openDuration.toSeconds());
        this.circuitBreakerSlowCallThresholdMs = slowCallThreshold == null ? 0L : Math.max(0L, slowCallThreshold.toMillis());
        this.breakers = createBreakers(clock == null ? Clock.systemUTC() : clock);
    }

    public Map<String, DownstreamCircuitBreaker.Snapshot> circuitBreakerSnapshots() {
        Map<String, DownstreamCircuitBreaker.Snapshot> snapshots = new LinkedHashMap<>();
        breakers.forEach((capability, breaker) -> snapshots.put(capability, breaker.snapshot()));
        return Map.copyOf(snapshots);
    }

    public DownstreamCircuitBreaker circuitBreaker(String capability) {
        return breakers.get(capability);
    }

    private Map<String, DownstreamCircuitBreaker> createBreakers(Clock clock) {
        int threshold = Math.max(1, circuitBreakerFailureThreshold);
        Duration window = Duration.ofSeconds(Math.max(1, circuitBreakerSlidingWindowSeconds));
        Duration open = Duration.ofSeconds(Math.max(1, circuitBreakerOpenDurationSeconds));
        Duration slow = circuitBreakerSlowCallThresholdMs > 0L ? Duration.ofMillis(circuitBreakerSlowCallThresholdMs) : Duration.ZERO;
        Map<String, DownstreamCircuitBreaker> map = new LinkedHashMap<>();
        map.put(CAPABILITY_RECALL, new DownstreamCircuitBreaker("ai." + CAPABILITY_RECALL, threshold, window, open, slow, clock));
        map.put(CAPABILITY_QUERY, new DownstreamCircuitBreaker("ai." + CAPABILITY_QUERY, threshold, window, open, slow, clock));
        map.put(CAPABILITY_PRODUCT_SEARCH, new DownstreamCircuitBreaker("ai." + CAPABILITY_PRODUCT_SEARCH, threshold, window, open, slow, clock));
        map.put(CAPABILITY_INDEX, new DownstreamCircuitBreaker("ai." + CAPABILITY_INDEX, threshold, window, open, slow, clock));
        return Map.copyOf(map);
    }

    public AiGatewayDTO.RecallResponse recall(AiGatewayDTO.RecallRequest request) {
        return post("/v1/recall", request, AiGatewayDTO.RecallResponse.class, CAPABILITY_RECALL);
    }

    public AiGatewayDTO.Answer query(AiGatewayDTO.Query request) {
        return post("/v1/query", request, AiGatewayDTO.Answer.class, CAPABILITY_QUERY);
    }

    /**
     * 读取 Python 流式桥接的 SSE 协议；只把最终完整答案交给上层，进度回调不包含模型正文。
     * 连接和共享 AI 准入在整个响应体读取完成前保持有效，避免客户端断开后提前释放执行槽。
     */
    public AiGatewayDTO.Answer queryStream(AiGatewayDTO.Query request, LongConsumer progress) {
        return queryStream(request, progress, null, null);
    }

    /**
     * 读取 Python 流式桥接的 SSE 协议；支持透传安全增量文本 delta，并始终在完整答案通过 Java 复核后再落库。
     */
    public AiGatewayDTO.Answer queryStream(AiGatewayDTO.Query request, LongConsumer progress, Consumer<String> deltaListener) {
        return queryStream(request, progress, deltaListener, null);
    }

    /**
     * 读取 Python 流式桥接的 SSE 协议；同时可选接收 proposal_preview 预览事件，不破坏原有进度与增量解析。
     */
    public AiGatewayDTO.Answer queryStream(
        AiGatewayDTO.Query request,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener
    ) {
        if (key == null || key.length() < 24) throw new AppException(ResponseCode.AI_UNAVAILABLE);
        long started = System.nanoTime();
        String requestId = resolveRequestId();
        DownstreamCircuitBreaker breaker = breakerFor(CAPABILITY_QUERY);
        DownstreamCircuitBreaker.Permit breakerPermit = acquireBreaker(breaker, "/v1/query/stream", requestId);
        AiGatewayDTO.Query payload = request.streamText()
            ? request
            : new AiGatewayDTO.Query(
                  request.question(),
                  request.allowedDocumentIds(),
                  request.offers(),
                  request.history(),
                  request.retrievalQuery(),
                  request.semanticSkuIds(),
                  request.externalDocumentIds(),
                  request.answerPreview(),
                  true
              );
        int timeout = Math.max(1, Math.min(timeoutSeconds, 120));
        CompletableFuture<HttpResponse<StreamChunkQueue>> future = null;
        AtomicReference<StreamChunkQueue> createdStream = new AtomicReference<>();
        AtomicBoolean aborted = new AtomicBoolean(false);
        boolean streamOpened = false;
        int status = 0;
        boolean success = false;
        boolean clientCancelled = false;
        String failureType = "RemoteStatus";
        try (var permit = resources.acquire()) {
            try {
                String requestBody;
                try {
                    requestBody = mapper.writeValueAsString(payload);
                } catch (JsonProcessingException e) {
                    failureType = e.getClass().getSimpleName();
                    log.debug("ai_request_serialize_failed operation=/v1/query/stream diagnostic={}", FailureDiagnostics.describe(e));
                    releaseBreakerNeutral(breaker, breakerPermit);
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
                long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(timeout);
                HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(url.replaceAll("/$", "") + "/v1/query/stream"))
                    .timeout(Duration.ofSeconds(timeout))
                    .header("Content-Type", "application/json")
                    .header("Accept", "text/event-stream")
                    .header("X-Service-Key", key);
                applyCorrelationHeaders(builder, requestId);
                HttpRequest httpRequest = builder.POST(HttpRequest.BodyPublishers.ofString(requestBody, StandardCharsets.UTF_8)).build();
                future = client.sendAsync(httpRequest, responseInfo -> {
                    // 非 2xx 响应无需缓冲错误正文，直接有界丢弃并保持连接干净。
                    StreamChunkQueue subscriber = new StreamChunkQueue(responseInfo.statusCode() / 100 != 2);
                    createdStream.set(subscriber);
                    if (aborted.get()) subscriber.close();
                    return subscriber;
                });
                HttpResponse<StreamChunkQueue> response;
                try {
                    long remainingNanos = Math.max(1L, deadline - System.nanoTime());
                    response = future.get(remainingNanos, TimeUnit.NANOSECONDS);
                } catch (TimeoutException e) {
                    failureType = e.getClass().getSimpleName();
                    future.cancel(true);
                    recordBreakerFailure(breaker, breakerPermit);
                    throw unavailable(e);
                } catch (ExecutionException e) {
                    Throwable cause = e.getCause() instanceof Exception ex ? ex : e;
                    failureType = cause.getClass().getSimpleName();
                    recordBreakerFailure(breaker, breakerPermit);
                    throw unavailable(cause instanceof Exception ex ? ex : e);
                }
                streamOpened = true;
                status = response.statusCode();
                try (StreamChunkQueue stream = response.body()) {
                    if (status == 422) {
                        releaseBreakerNeutral(breaker, breakerPermit);
                        throw new RemoteStatusException(422);
                    }
                    if (status / 100 != 2) {
                        // 4xx（含 429 限流/背压与参数拒绝）属于调用方或受控背压，不计入下游熔断故障；仅 5xx/非预期状态计入故障。
                        if (isClientOrRateLimitStatus(status)) {
                            releaseBreakerNeutral(breaker, breakerPermit);
                        } else {
                            recordBreakerFailure(breaker, breakerPermit);
                        }
                        throw new AppException(ResponseCode.AI_UNAVAILABLE);
                    }
                    AiGatewayDTO.Answer answer = readSseAnswer(stream, deadline, progress, deltaListener, proposalPreviewListener);
                    if (answer != null) {
                        recordBreakerSuccess(breaker, breakerPermit);
                        success = true;
                        return answer;
                    }
                }
                failureType = "IncompleteStream";
                recordBreakerFailure(breaker, breakerPermit);
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            } catch (AppException e) {
                if (ResponseCode.AI_UNAVAILABLE.getCode().equals(e.getCode())) {
                    recordBreakerFailure(breaker, breakerPermit);
                } else {
                    releaseBreakerNeutral(breaker, breakerPermit);
                }
                throw e;
            } catch (InterruptedException e) {
                failureType = e.getClass().getSimpleName();
                Thread.currentThread().interrupt();
                // 停机或上游取消引发的线程中断不计为下游健康故障。
                releaseBreakerNeutral(breaker, breakerPermit);
                throw unavailable(e);
            } catch (IOException | IllegalArgumentException e) {
                failureType = e.getClass().getSimpleName();
                recordBreakerFailure(breaker, breakerPermit);
                throw unavailable(e);
            } catch (RuntimeException e) {
                if (e instanceof RemoteStatusException) {
                    failureType = "RemoteStatus";
                } else {
                    clientCancelled = true;
                }
                throw e;
            }
        } finally {
            if (!streamOpened) {
                aborted.set(true);
            }
            if (future != null && !streamOpened) {
                if (!future.cancel(true) && future.isDone() && !future.isCancelled() && !future.isCompletedExceptionally()) {
                    HttpResponse<StreamChunkQueue> late = future.getNow(null);
                    if (late != null && late.body() != null) late.body().close();
                }
            }
            StreamChunkQueue subscriber = createdStream.get();
            if (subscriber != null) subscriber.close();
            // 若因本地准入拥塞或客户端取消等非下游健康原因退出，确保释放半开探测槽且不计入故障。
            releaseBreakerNeutral(breaker, breakerPermit);
            if (!success && !clientCancelled) {
                log.warn(
                    "ai_dependency_failed operation=/v1/query/stream request_id={} http_status={} exception_type={} duration_ms={}",
                    requestId,
                    status,
                    failureType,
                    (System.nanoTime() - started) / 1_000_000
                );
            }
        }
    }

    private static final byte[] EMPTY_BYTES = new byte[0];

    private AiGatewayDTO.Answer readSseAnswer(
        StreamChunkQueue stream,
        long deadline,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener
    ) throws IOException, InterruptedException {
        CharsetDecoder decoder = StandardCharsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPLACE)
            .onUnmappableCharacter(CodingErrorAction.REPLACE);
        int lineLimit = Math.max(1024, maxSseLineChars);
        int eventLimit = Math.max(lineLimit, maxSseEventChars);
        long totalBytesLimit = Math.max(eventLimit, maxSseTotalBytes);
        StringBuilder currentLine = new StringBuilder(256);
        SseParseState state = new SseParseState();
        byte[] carry = EMPTY_BYTES;
        CharBuffer chars = CharBuffer.allocate(1024);
        long totalBytes = 0L;
        while (true) {
            byte[] chunk = stream.poll(deadline);
            boolean eof = chunk == null;
            if (!eof) {
                totalBytes += chunk.length;
                if (totalBytes > totalBytesLimit) throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            ByteBuffer input;
            if (eof) {
                input = ByteBuffer.wrap(carry);
                carry = EMPTY_BYTES;
            } else if (carry.length == 0) {
                input = ByteBuffer.wrap(chunk);
            } else {
                byte[] combined = new byte[carry.length + chunk.length];
                System.arraycopy(carry, 0, combined, 0, carry.length);
                System.arraycopy(chunk, 0, combined, carry.length, chunk.length);
                input = ByteBuffer.wrap(combined);
                carry = EMPTY_BYTES;
            }
            while (true) {
                var result = decoder.decode(input, chars, eof);
                chars.flip();
                AiGatewayDTO.Answer answer = drainDecodedChars(
                    chars,
                    currentLine,
                    state,
                    lineLimit,
                    eventLimit,
                    progress,
                    deltaListener,
                    proposalPreviewListener
                );
                if (answer != null) return answer;
                chars.clear();
                if (result.isUnderflow()) break;
            }
            if (!eof && input.hasRemaining()) {
                carry = new byte[input.remaining()];
                input.get(carry);
            }
            if (eof) {
                while (true) {
                    var flushResult = decoder.flush(chars);
                    chars.flip();
                    AiGatewayDTO.Answer answer = drainDecodedChars(
                        chars,
                        currentLine,
                        state,
                        lineLimit,
                        eventLimit,
                        progress,
                        deltaListener,
                        proposalPreviewListener
                    );
                    if (answer != null) return answer;
                    chars.clear();
                    if (flushResult.isUnderflow()) break;
                }
                if (!currentLine.isEmpty()) {
                    String trailing = trimCarriageReturn(currentLine);
                    currentLine.setLength(0);
                    AiGatewayDTO.Answer last = processSseLine(trailing, state, eventLimit, progress, deltaListener, proposalPreviewListener);
                    if (last != null) return last;
                }
                return consumeStreamEvent(state, progress, deltaListener, proposalPreviewListener);
            }
        }
    }

    private AiGatewayDTO.Answer drainDecodedChars(
        CharBuffer chars,
        StringBuilder currentLine,
        SseParseState state,
        int lineLimit,
        int eventLimit,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener
    ) throws IOException {
        while (chars.hasRemaining()) {
            char ch = chars.get();
            if (ch == '\n') {
                String line = trimCarriageReturn(currentLine);
                currentLine.setLength(0);
                AiGatewayDTO.Answer answer = processSseLine(line, state, eventLimit, progress, deltaListener, proposalPreviewListener);
                if (answer != null) return answer;
            } else {
                if (currentLine.length() >= lineLimit) throw new AppException(ResponseCode.AI_UNAVAILABLE);
                currentLine.append(ch);
            }
        }
        return null;
    }

    private String trimCarriageReturn(StringBuilder line) {
        int len = line.length();
        return len > 0 && line.charAt(len - 1) == '\r' ? line.substring(0, len - 1) : line.toString();
    }

    private AiGatewayDTO.Answer processSseLine(
        String line,
        SseParseState state,
        int eventLimit,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener
    ) throws IOException {
        if (line.isEmpty()) {
            AiGatewayDTO.Answer answer = consumeStreamEvent(state, progress, deltaListener, proposalPreviewListener);
            state.resetEvent();
            return answer;
        }
        if (line.startsWith("event:")) {
            String name = line.substring("event:".length()).trim();
            if (name.length() > MAX_SSE_EVENT_NAME_CHARS) throw new AppException(ResponseCode.AI_UNAVAILABLE);
            state.event = name;
        } else if (line.startsWith("data:")) {
            String value = line.substring("data:".length()).trim();
            int projected = state.data.length() + (state.hasData ? 1 : 0) + value.length();
            if (projected > eventLimit) throw new AppException(ResponseCode.AI_UNAVAILABLE);
            if (state.hasData) state.data.append('\n');
            state.data.append(value);
            state.hasData = true;
        }
        return null;
    }

    private AiGatewayDTO.Answer consumeStreamEvent(
        SseParseState state,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener
    ) throws IOException {
        String event = state.event;
        if (event == null || event.isBlank()) return null;
        // 下游失败事件直接中止，绝不解析或记录原始错误正文。
        if ("failed".equals(event)) throw new AppException(ResponseCode.AI_UNAVAILABLE);
        if ("started".equals(event)) return null;
        if (!state.hasData) {
            if ("completed".equals(event)) throw new AppException(ResponseCode.AI_UNAVAILABLE);
            return null;
        }
        String data = state.data.toString();
        if (data.isBlank()) {
            if ("completed".equals(event)) throw new AppException(ResponseCode.AI_UNAVAILABLE);
            return null;
        }
        return switch (event) {
            case "proposal_preview" -> {
                if (proposalPreviewListener != null) {
                    JsonNode previewNode = parseNonTerminalObjectFrame(state, "proposal_preview", data);
                    if (previewNode != null) {
                        AiGatewayDTO.ProposalPreview preview = parseProposalPreview(previewNode);
                        if (preview != null && (!preview.recommendations().isEmpty() || !preview.note().isEmpty())) {
                            proposalPreviewListener.accept(preview);
                        }
                    }
                }
                yield null;
            }
            case "delta" -> {
                JsonNode node = parseNonTerminalObjectFrame(state, "delta", data);
                if (node != null && deltaListener != null) {
                    String text = node.path("text").asText("");
                    if (!text.isEmpty()) deltaListener.accept(text);
                }
                yield null;
            }
            case "progress" -> {
                JsonNode node = parseNonTerminalObjectFrame(state, "progress", data);
                if (node != null) {
                    long bytes = node.path("bytes").asLong(-1);
                    if (bytes < 0) {
                        recordMalformedFrame(state, "progress", null);
                    } else if (progress != null) {
                        progress.accept(bytes);
                    }
                }
                yield null;
            }
            case "completed" -> {
                try {
                    JsonNode node = mapper.readTree(data);
                    if (node == null || !node.isObject()) throw new AppException(ResponseCode.AI_UNAVAILABLE);
                    AiGatewayDTO.Answer answer = mapper.treeToValue(node, AiGatewayDTO.Answer.class);
                    if (answer == null || answer.answer() == null || answer.answer().isBlank()) throw new AppException(ResponseCode.AI_UNAVAILABLE);
                    yield answer;
                } catch (JsonProcessingException error) {
                    // 仅记录异常类型与调用栈位置，严禁输出下游载荷或提示词正文。
                    log.debug("ai_stream_completed_malformed diagnostic={}", FailureDiagnostics.describe(error));
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
            }
            default -> null;
        };
    }

    /** 隔离非终态坏 JSON 帧，防止单帧格式损坏拖垮流式会话；同时对连续/累计坏帧数设硬上限防止垃圾流空转。 */
    private JsonNode parseNonTerminalObjectFrame(SseParseState state, String event, String data) {
        try {
            JsonNode node = mapper.readTree(data);
            if (node != null && node.isObject()) return node;
            recordMalformedFrame(state, event, null);
            return null;
        } catch (JsonProcessingException error) {
            recordMalformedFrame(state, event, error);
            return null;
        }
    }

    private void recordMalformedFrame(SseParseState state, String event, Throwable error) {
        state.malformedFrames++;
        if (error != null) {
            log.debug("ai_stream_frame_ignored event={} count={} diagnostic={}", event, state.malformedFrames, FailureDiagnostics.describe(error));
        } else {
            log.debug("ai_stream_frame_ignored event={} count={}", event, state.malformedFrames);
        }
        if (state.malformedFrames > MAX_MALFORMED_SSE_FRAMES) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
    }

    private static final class SseParseState {

        private String event;
        private final StringBuilder data = new StringBuilder(256);
        private boolean hasData;
        private int malformedFrames;

        private void resetEvent() {
            event = null;
            data.setLength(0);
            hasData = false;
        }
    }

    /** 兼容多种 Python 预览字段形状（recommendations/items/skuIds），长度与条目数量严格有界。 */
    private AiGatewayDTO.ProposalPreview parseProposalPreview(JsonNode node) {
        if (node == null || !node.isObject()) return null;
        List<AiGatewayDTO.Recommendation> recommendations = new ArrayList<>();
        JsonNode array = node.has("recommendations") ? node.get("recommendations") : node.has("items") ? node.get("items") : null;
        if (array != null && array.isArray()) {
            for (JsonNode item : array) {
                if (recommendations.size() >= 12) break;
                if (item == null || !item.isObject()) continue;
                String skuId = item.path("skuId").asText("").trim();
                if (skuId.isEmpty() || skuId.length() > 64) continue;
                int quantity = Math.max(1, Math.min(item.path("quantity").asInt(1), 99));
                String reason = item.path("reason").asText("").trim();
                if (reason.length() > 300) reason = reason.substring(0, 300);
                recommendations.add(new AiGatewayDTO.Recommendation(skuId, quantity, reason));
            }
        } else if (node.has("skuIds") && node.get("skuIds").isArray()) {
            for (JsonNode idNode : node.get("skuIds")) {
                if (recommendations.size() >= 12) break;
                String skuId = idNode == null ? "" : idNode.asText("").trim();
                if (!skuId.isEmpty() && skuId.length() <= 64) {
                    recommendations.add(new AiGatewayDTO.Recommendation(skuId, 1, ""));
                }
            }
        } else if (node.has("skuId")) {
            String skuId = node.path("skuId").asText("").trim();
            if (!skuId.isEmpty() && skuId.length() <= 64) {
                int quantity = Math.max(1, Math.min(node.path("quantity").asInt(1), 99));
                String reason = node.path("reason").asText("").trim();
                if (reason.length() > 300) reason = reason.substring(0, 300);
                recommendations.add(new AiGatewayDTO.Recommendation(skuId, quantity, reason));
            }
        }
        String note = node.has("note") ? node.path("note").asText("").trim() : node.path("summary").asText("").trim();
        if (note.length() > 300) note = note.substring(0, 300);
        return new AiGatewayDTO.ProposalPreview(recommendations, note);
    }

    private static final class StreamChunkQueue implements HttpResponse.BodySubscriber<StreamChunkQueue>, AutoCloseable {

        private static final Object EOF = new Object();
        private static final int WINDOW = 64;

        private final boolean discardOnly;
        private final Object subLock = new Object();
        private final CompletableFuture<StreamChunkQueue> ready = new CompletableFuture<>();
        private final LinkedBlockingQueue<Object> queue = new LinkedBlockingQueue<>(WINDOW + 2);
        private Flow.Subscription subscription;
        private int discardedBytes;
        private volatile boolean closed;
        private volatile boolean eofReceived;
        private volatile Throwable terminalError;

        private StreamChunkQueue(boolean discardOnly) {
            this.discardOnly = discardOnly;
        }

        @Override
        public CompletionStage<StreamChunkQueue> getBody() {
            return ready;
        }

        @Override
        public void onSubscribe(Flow.Subscription subscription) {
            boolean shouldCancel;
            synchronized (subLock) {
                this.subscription = subscription;
                shouldCancel = closed;
            }
            ready.complete(this);
            if (shouldCancel) {
                subscription.cancel();
            } else {
                subscription.request(WINDOW);
            }
        }

        @Override
        public void onNext(List<ByteBuffer> item) {
            if (closed) return;
            if (discardOnly) {
                for (ByteBuffer part : item) {
                    int remaining = part.remaining();
                    part.position(part.limit());
                    if (remaining > MAX_ERROR_DRAIN_BYTES - discardedBytes) {
                        close();
                        return;
                    }
                    discardedBytes += remaining;
                }
                requestOne();
                return;
            }
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            for (ByteBuffer part : item) {
                if (part.hasRemaining()) {
                    byte[] bytes = new byte[part.remaining()];
                    part.get(bytes);
                    buffer.writeBytes(bytes);
                }
            }
            byte[] payload = buffer.toByteArray();
            if (payload.length == 0) {
                requestOne();
                return;
            }
            if (!queue.offer(payload)) {
                IOException overflow = new IOException("AI stream queue overflow");
                terminalError = overflow;
                close();
                queue.offer(overflow);
            }
        }

        @Override
        public void onError(Throwable throwable) {
            if (discardOnly) {
                eofReceived = true;
                return;
            }
            Throwable error = throwable == null ? new IOException("AI stream error") : throwable;
            terminalError = error;
            if (!queue.offer(error)) {
                queue.poll();
                queue.offer(error);
            }
        }

        @Override
        public void onComplete() {
            eofReceived = true;
            if (!discardOnly) {
                queue.offer(EOF);
            }
        }

        byte[] poll(long deadlineNanos) throws IOException, InterruptedException {
            if (deadlineNanos - System.nanoTime() <= 0) throw new IOException("AI stream timeout");
            Object immediate = queue.poll();
            if (immediate != null) return unwrapItem(immediate);
            Throwable error = terminalError;
            if (error != null) throw toIoException(error);
            if (eofReceived) return null;
            long remaining = deadlineNanos - System.nanoTime();
            if (remaining <= 0) throw new IOException("AI stream timeout");
            Object item = queue.poll(remaining, TimeUnit.NANOSECONDS);
            if (item == null) {
                Throwable lateError = terminalError;
                if (lateError != null) throw toIoException(lateError);
                if (eofReceived) return null;
                throw new IOException("AI stream timeout");
            }
            return unwrapItem(item);
        }

        private byte[] unwrapItem(Object item) throws IOException {
            if (item == EOF) return null;
            if (item instanceof Throwable error) throw toIoException(error);
            requestOne();
            return (byte[]) item;
        }

        private IOException toIoException(Throwable error) {
            return error instanceof IOException io ? io : new IOException("AI stream failed", error);
        }

        private void requestOne() {
            Flow.Subscription sub;
            synchronized (subLock) {
                sub = closed ? null : subscription;
            }
            if (sub != null) sub.request(1);
        }

        @Override
        public void close() {
            Flow.Subscription sub;
            synchronized (subLock) {
                closed = true;
                sub = subscription;
            }
            if (sub != null) sub.cancel();
            queue.clear();
        }
    }

    /** 有界丢弃非 2xx 错误响应体：避免读取下游正文或被超大错误包拖垮，同时在上限内排空连接复用。 */
    private static final class BoundedDiscardingBodySubscriber implements HttpResponse.BodySubscriber<byte[]> {

        private final int limit;
        private final CompletableFuture<byte[]> result = new CompletableFuture<>();
        private Flow.Subscription subscription;
        private int discarded;

        private BoundedDiscardingBodySubscriber(int limit) {
            this.limit = Math.max(1, limit);
        }

        @Override
        public CompletionStage<byte[]> getBody() {
            return result;
        }

        @Override
        public void onSubscribe(Flow.Subscription subscription) {
            this.subscription = subscription;
            subscription.request(Long.MAX_VALUE);
        }

        @Override
        public void onNext(List<ByteBuffer> buffers) {
            if (result.isDone()) return;
            for (ByteBuffer buffer : buffers) {
                int remaining = buffer.remaining();
                buffer.position(buffer.limit());
                if (remaining > limit - discarded) {
                    if (subscription != null) subscription.cancel();
                    result.complete(EMPTY_BYTES);
                    return;
                }
                discarded += remaining;
            }
        }

        @Override
        public void onError(Throwable failure) {
            result.complete(EMPTY_BYTES);
        }

        @Override
        public void onComplete() {
            result.complete(EMPTY_BYTES);
        }
    }

    public AiGatewayDTO.ProductSearchResult semanticProducts(AiGatewayDTO.ProductSearch request) {
        return post("/v1/products/search", request, AiGatewayDTO.ProductSearchResult.class, CAPABILITY_PRODUCT_SEARCH);
    }

    public void indexProducts(AiGatewayDTO.ProductIndexRequest request) {
        AiGatewayDTO.ProductIndexResult result = post("/v1/products/index", request, AiGatewayDTO.ProductIndexResult.class, CAPABILITY_INDEX);
        if (
            result == null ||
            !"MILVUS".equals(result.mode()) ||
            result.indexed() < 0 ||
            result.unchanged() < 0 ||
            (long) result.indexed() + result.unchanged() != request.products().size()
        ) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
    }

    public void deleteProducts(AiGatewayDTO.ProductDeleteRequest request) {
        var result = post("/v1/products/delete", request, AiGatewayDTO.ProductDeleteResult.class, CAPABILITY_INDEX);
        if (
            result == null ||
            !("MILVUS".equals(result.mode()) || "EMPTY_INDEX".equals(result.mode())) ||
            result.deleted() == null ||
            result.deleted() < 0 ||
            result.deleted() > request.productIds().size() ||
            ("EMPTY_INDEX".equals(result.mode()) && result.deleted() != 0)
        ) throw new AppException(ResponseCode.AI_UNAVAILABLE);
    }

    public void index(AiGatewayDTO.Index request) {
        var result = post("/v1/index", request, AiGatewayDTO.KnowledgeIndexResult.class, CAPABILITY_INDEX);
        if (
            result == null ||
            result.chunks() == null ||
            result.chunks() < 1 ||
            result.chunks() > 162 ||
            !java.util.Set.of("REMOTE_EMBEDDING", "LOCAL_CHAR_NGRAM_DEMO").contains(java.util.Objects.toString(result.mode(), ""))
        ) throw new AppException(ResponseCode.AI_UNAVAILABLE);
    }

    public String extract(AiGatewayDTO.Extract request) {
        String text = post("/v1/extract", request, AiGatewayDTO.Extracted.class, CAPABILITY_INDEX).text();
        if (text == null || text.isBlank() || text.length() > 100000) throw new AppException(ResponseCode.AI_UNAVAILABLE);
        return text;
    }

    private <T> T post(String path, Object payload, Class<T> type, String capability) {
        if (key == null || key.length() < 24) throw new AppException(ResponseCode.AI_UNAVAILABLE);
        CompletableFuture<HttpResponse<byte[]>> pending = null;
        long started = System.nanoTime();
        String requestId = resolveRequestId();
        DownstreamCircuitBreaker breaker = breakerFor(capability);
        DownstreamCircuitBreaker.Permit breakerPermit = acquireBreaker(breaker, path, requestId);
        int status = 0;
        boolean success = false;
        String failureType = "RemoteStatus";
        int timeout = Math.max(1, Math.min(timeoutSeconds, 120));
        try (var permit = resources.acquire()) {
            String requestBody;
            try {
                requestBody = mapper.writeValueAsString(payload);
            } catch (JsonProcessingException e) {
                failureType = e.getClass().getSimpleName();
                log.debug("ai_request_serialize_failed operation={} diagnostic={}", path, FailureDiagnostics.describe(e));
                releaseBreakerNeutral(breaker, breakerPermit);
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(url.replaceAll("/$", "") + path))
                .timeout(Duration.ofSeconds(timeout))
                .header("Content-Type", "application/json")
                .header("X-Service-Key", key);
            applyCorrelationHeaders(builder, requestId);
            HttpRequest request = builder.POST(HttpRequest.BodyPublishers.ofString(requestBody, StandardCharsets.UTF_8)).build();
            pending = client.sendAsync(request, responseInfo ->
                responseInfo.statusCode() / 100 == 2
                    ? new BoundedHttpBodySubscriber(1_000_000)
                    : new BoundedDiscardingBodySubscriber(MAX_ERROR_DRAIN_BYTES)
            );
            HttpResponse<byte[]> response = pending.get(timeout, TimeUnit.SECONDS);
            status = response.statusCode();
            if (status / 100 != 2) {
                // 提取服务明确拒绝的文件输入属于用户可纠正的上传错误；不回显远端正文，也不计为下游故障。
                if (path.equals("/v1/extract") && java.util.Set.of(400, 413, 415, 422).contains(status)) {
                    releaseBreakerNeutral(breaker, breakerPermit);
                    throw new AppException(ResponseCode.UPLOAD_INVALID);
                }
                // 4xx（含 429 限流/背压与调用方校验失败）不计入下游熔断故障；仅 5xx/非预期状态触发熔断统计。
                if (isClientOrRateLimitStatus(status)) {
                    releaseBreakerNeutral(breaker, breakerPermit);
                } else {
                    recordBreakerFailure(breaker, breakerPermit);
                }
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            T result;
            try {
                result = mapper.readValue(response.body(), type);
            } catch (JsonProcessingException e) {
                // 严禁将含原始下游正文片段的 Jackson 异常挂为 cause 透出。
                failureType = e.getClass().getSimpleName();
                log.debug("ai_response_malformed operation={} diagnostic={}", path, FailureDiagnostics.describe(e));
                recordBreakerFailure(breaker, breakerPermit);
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            if (result == null) {
                recordBreakerFailure(breaker, breakerPermit);
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            recordBreakerSuccess(breaker, breakerPermit);
            success = true;
            return result;
        } catch (InterruptedException e) {
            failureType = e.getClass().getSimpleName();
            Thread.currentThread().interrupt();
            releaseBreakerNeutral(breaker, breakerPermit);
            throw unavailable(e);
        } catch (IOException | IllegalArgumentException | ExecutionException | TimeoutException e) {
            failureType = e.getClass().getSimpleName();
            recordBreakerFailure(breaker, breakerPermit);
            throw unavailable(e);
        } finally {
            releaseBreakerNeutral(breaker, breakerPermit);
            if (pending != null && !pending.isDone()) pending.cancel(true);
            if (!success) log.warn(
                "ai_dependency_failed operation={} request_id={} http_status={} exception_type={} duration_ms={}",
                path,
                requestId,
                status,
                failureType,
                (System.nanoTime() - started) / 1_000_000
            );
        }
    }

    private static boolean isClientOrRateLimitStatus(int status) {
        return status >= 400 && status < 500;
    }

    private DownstreamCircuitBreaker breakerFor(String capability) {
        Map<String, DownstreamCircuitBreaker> current = this.breakers;
        return current == null ? null : current.get(capability);
    }

    private DownstreamCircuitBreaker.Permit acquireBreaker(DownstreamCircuitBreaker breaker, String path, String requestId) {
        if (!circuitBreakerEnabled || breaker == null) return null;
        DownstreamCircuitBreaker.Permit permit = breaker.tryAcquire();
        if (permit == null) {
            log.warn("ai_circuit_open operation={} capability={} request_id={}", path, breaker.name(), requestId);
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        return permit;
    }

    private static void recordBreakerSuccess(DownstreamCircuitBreaker breaker, DownstreamCircuitBreaker.Permit permit) {
        if (breaker != null && permit != null) breaker.recordSuccess(permit);
    }

    private static void recordBreakerFailure(DownstreamCircuitBreaker breaker, DownstreamCircuitBreaker.Permit permit) {
        if (breaker != null && permit != null) breaker.recordFailure(permit);
    }

    private static void releaseBreakerNeutral(DownstreamCircuitBreaker breaker, DownstreamCircuitBreaker.Permit permit) {
        if (breaker != null && permit != null) breaker.releaseNeutral(permit);
    }

    /** 校验 MDC 中的 requestId，严格拒绝控制字符与头注入内容；无效时生成新 UUID。 */
    private static String resolveRequestId() {
        String raw = MDC.get("requestId");
        if (raw == null || raw.isEmpty() || raw.length() > MAX_REQUEST_ID_LENGTH) {
            return UUID.randomUUID().toString();
        }
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            if (ch <= 0x20 || ch >= 0x7f) {
                return UUID.randomUUID().toString();
            }
        }
        return raw;
    }

    /** 向下游透传安全请求 ID 与符合 W3C Trace Context Level 1 的 traceparent（严格拒绝 CRLF/控制字符）。 */
    private static void applyCorrelationHeaders(HttpRequest.Builder builder, String requestId) {
        builder.header("X-Request-ID", requestId);
        String traceparent = validTraceparent(MDC.get("traceparent"));
        if (traceparent != null) {
            builder.header("traceparent", traceparent);
        }
    }

    /** 校验 W3C traceparent（00-<32位小写hex>-<16位小写hex>-<2位小写hex>），在裁剪前拒绝一切控制字符与非 ASCII。 */
    private static String validTraceparent(String raw) {
        if (raw == null) return null;
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            if (ch < 0x20 || ch >= 0x7f) return null;
        }
        String candidate = raw.strip();
        if (candidate.length() != TRACEPARENT_LENGTH) return null;
        if (candidate.charAt(2) != '-' || candidate.charAt(35) != '-' || candidate.charAt(52) != '-') return null;
        if (
            !isLowerHexRange(candidate, 0, 2) ||
            !isLowerHexRange(candidate, 3, 35) ||
            !isLowerHexRange(candidate, 36, 52) ||
            !isLowerHexRange(candidate, 53, 55)
        ) {
            return null;
        }
        if (candidate.charAt(0) == 'f' && candidate.charAt(1) == 'f') return null;
        if (isAllZero(candidate, 3, 35) || isAllZero(candidate, 36, 52)) return null;
        return candidate;
    }

    private static boolean isLowerHexRange(String value, int start, int end) {
        for (int i = start; i < end; i++) {
            char ch = value.charAt(i);
            if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) return false;
        }
        return true;
    }

    private static boolean isAllZero(String value, int start, int end) {
        for (int i = start; i < end; i++) {
            if (value.charAt(i) != '0') return false;
        }
        return true;
    }

    private AppException unavailable(Exception cause) {
        return new AppException(ResponseCode.AI_UNAVAILABLE.getCode(), ResponseCode.AI_UNAVAILABLE.getInfo(), cause);
    }

    public static final class RemoteStatusException extends RuntimeException {

        private final int status;

        public RemoteStatusException(int status) {
            this.status = status;
        }

        public int status() {
            return status;
        }
    }
}
