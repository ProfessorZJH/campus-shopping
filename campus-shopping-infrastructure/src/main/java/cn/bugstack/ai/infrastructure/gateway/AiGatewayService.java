package cn.bugstack.ai.infrastructure.gateway;

import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.infrastructure.gateway.dto.AiGatewayDTO;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.Resource;
import java.time.Clock;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongConsumer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

/**
 * 固定服务端地址的 AI 网关门面：编排按能力隔离的熔断器与契约校验，
 * 并将 HTTP 传输与 SSE 有界流解析分别委托给同包协作器，不允许请求指定任意 URL。
 */
@Service
public class AiGatewayService {

    private static final Logger log = LoggerFactory.getLogger(AiGatewayService.class);
    public static final String CAPABILITY_RECALL = "recall";
    public static final String CAPABILITY_QUERY = "query";
    public static final String CAPABILITY_PRODUCT_SEARCH = "product_search";
    public static final String CAPABILITY_INDEX = "index";

    private static final int MAX_KNOWLEDGE_CHUNKS = 162;
    private static final int MAX_EXTRACTED_TEXT_LENGTH = 100_000;
    private static final Set<String> ALLOWED_KNOWLEDGE_INDEX_MODES = Set.of("REMOTE_EMBEDDING", "LOCAL_CHAR_NGRAM_DEMO");
    private static final Set<String> ALLOWED_PRODUCT_INDEX_MODES = Set.of("EXACT", "MILVUS", "MILVUS_FALLBACK_EXACT");
    private static final Set<String> ALLOWED_PRODUCT_DELETE_MODES = Set.of("EXACT", "MILVUS", "MILVUS_FALLBACK_EXACT", "EMPTY_INDEX");

    @Value("${campus.ai.url:http://127.0.0.1:8100}")
    private String url;

    @Value("${campus.ai.service-key:}")
    private String key;

    @Value("${campus.ai.timeout-seconds:115}")
    private int timeoutSeconds = 115;

    @Value("${campus.ai.stream.max-line-chars:65536}")
    private int maxSseLineChars = AiSseStreamParser.DEFAULT_MAX_SSE_LINE_CHARS;

    @Value("${campus.ai.stream.max-event-chars:262144}")
    private int maxSseEventChars = AiSseStreamParser.DEFAULT_MAX_SSE_EVENT_CHARS;

    @Value("${campus.ai.stream.max-total-bytes:4194304}")
    private long maxSseTotalBytes = AiSseStreamParser.DEFAULT_MAX_SSE_TOTAL_BYTES;

    @Value("${campus.ai.circuit-breaker.enabled:true}")
    private boolean circuitBreakerEnabled = true;

    @Value("${campus.ai.circuit-breaker.failure-threshold:5}")
    private int circuitBreakerFailureThreshold = 5;

    @Value("${campus.ai.circuit-breaker.sliding-window-seconds:30}")
    private int circuitBreakerSlidingWindowSeconds = 30;

    @Value("${campus.ai.circuit-breaker.open-duration-seconds:15}")
    private int circuitBreakerOpenDurationSeconds = 15;

    @Value("${campus.ai.circuit-breaker.slow-call-threshold-ms:110000}")
    private long circuitBreakerSlowCallThresholdMs = 110_000L;

    @Resource
    private ObjectMapper mapper;

    @Resource
    private IAiResourceRepository resources;

    private volatile Map<String, GatewayCircuitBreaker> breakers = createBreakers(Clock.systemUTC());
    private final AiGatewayHttpTransport transport = new AiGatewayHttpTransport(log);
    private final AiSseStreamParser sseParser = new AiSseStreamParser(log);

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

    public Map<String, GatewayCircuitBreaker.Snapshot> circuitBreakerSnapshots() {
        Map<String, GatewayCircuitBreaker.Snapshot> snapshots = new LinkedHashMap<>();
        breakers.forEach((capability, breaker) -> snapshots.put(capability, breaker.snapshot()));
        return Map.copyOf(snapshots);
    }

    public GatewayCircuitBreaker circuitBreaker(String capability) {
        return breakers.get(capability);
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
        return queryStream(request, progress, deltaListener, proposalPreviewListener, null);
    }

    /**
     * 读取 Python 流式桥接的 SSE v2 协议；支持同时接收 delta、proposal_preview 与独立 reset 安全回滚事件。
     */
    public AiGatewayDTO.Answer queryStream(
        AiGatewayDTO.Query request,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener,
        Consumer<AiGatewayDTO.StreamReset> resetListener
    ) {
        return queryStream(request, progress, deltaListener, proposalPreviewListener, resetListener, null);
    }

    /**
     * 读取 Python 流式桥接的 SSE v2 协议；支持同时接收块级 GenUI 事件、delta、proposal_preview 与独立 reset 事件。
     */
    public AiGatewayDTO.Answer queryStream(
        AiGatewayDTO.Query request,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener,
        Consumer<AiGatewayDTO.StreamReset> resetListener,
        Consumer<AiGatewayDTO.StreamBlockEvent> blockEventListener
    ) {
        return queryStream(request, progress, deltaListener, proposalPreviewListener, resetListener, blockEventListener, null);
    }

    /**
     * 读取 Python 流式桥接的 SSE v2 协议；支持同时接收块级 GenUI 事件、事实阶段遥测 stage、delta、proposal_preview 与独立 reset 事件。
     */
    public AiGatewayDTO.Answer queryStream(
        AiGatewayDTO.Query request,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener,
        Consumer<AiGatewayDTO.StreamReset> resetListener,
        Consumer<AiGatewayDTO.StreamBlockEvent> blockEventListener,
        Consumer<AiGatewayDTO.StreamStage> stageListener
    ) {
        return queryStream(request, progress, deltaListener, proposalPreviewListener, resetListener, blockEventListener, stageListener, null);
    }

    /**
     * 读取 Python 流式桥接的 SSE v2 协议；支持透传客户端断连或轮次取消信号，在慢 TTFT 阶段亦能及时关闭上游流。
     */
    public AiGatewayDTO.Answer queryStream(
        AiGatewayDTO.Query request,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener,
        Consumer<AiGatewayDTO.StreamReset> resetListener,
        Consumer<AiGatewayDTO.StreamBlockEvent> blockEventListener,
        Consumer<AiGatewayDTO.StreamStage> stageListener,
        BooleanSupplier cancelled
    ) {
        transport.requireServiceKey(key);
        AiGatewayDTO.Query payload = ensureStreamFlags(request, blockEventListener != null);
        String requestId = transport.resolveRequestId();
        GatewayCircuitBreaker breaker = breakerFor(CAPABILITY_QUERY);
        GatewayCircuitBreaker.Permit breakerPermit = acquireBreaker(breaker, "/v1/query/stream", requestId);
        AiSseStreamParser.Limits limits = new AiSseStreamParser.Limits(maxSseLineChars, maxSseEventChars, maxSseTotalBytes);
        return transport.postSseStream(
            url,
            key,
            timeoutSeconds,
            mapper,
            resources,
            breaker,
            breakerPermit,
            requestId,
            "/v1/query/stream",
            payload,
            cancelled,
            (stream, deadlineNanos) ->
                sseParser.readSseAnswer(
                    stream,
                    deadlineNanos,
                    mapper,
                    limits,
                    progress,
                    deltaListener,
                    proposalPreviewListener,
                    resetListener,
                    blockEventListener,
                    stageListener,
                    cancelled
                )
        );
    }

    public AiGatewayDTO.ProductSearchResult semanticProducts(AiGatewayDTO.ProductSearch request) {
        return post("/v1/products/search", request, AiGatewayDTO.ProductSearchResult.class, CAPABILITY_PRODUCT_SEARCH);
    }

    public AiGatewayDTO.ImageSearchResponse imageSearch(AiGatewayDTO.ImageSearchRequest request) {
        return post("/v1/products/image-search", request, AiGatewayDTO.ImageSearchResponse.class, CAPABILITY_PRODUCT_SEARCH);
    }

    /** Agent v5 同步执行入口（调用 Python /v1/agent/run）。 */
    @SuppressWarnings("unchecked")
    public java.util.Map<String, Object> agentRun(java.util.Map<String, Object> request) {
        return post("/v1/agent/run", request, java.util.Map.class, CAPABILITY_QUERY);
    }

    /** Agent v5 SSE v3 流式执行入口（调用 Python /v1/agent/stream 并实时转发 6 类正交事件）。 */
    public java.util.Map<String, Object> agentStream(
        java.util.Map<String, Object> request,
        java.util.function.BiConsumer<String, java.util.Map<String, Object>> eventConsumer,
        BooleanSupplier cancelled
    ) {
        transport.requireServiceKey(key);
        String requestId = transport.resolveRequestId();
        GatewayCircuitBreaker breaker = breakerFor(CAPABILITY_QUERY);
        GatewayCircuitBreaker.Permit breakerPermit = acquireBreaker(breaker, "/v1/agent/stream", requestId);
        AiSseStreamParser.Limits limits = new AiSseStreamParser.Limits(maxSseLineChars, maxSseEventChars, maxSseTotalBytes);
        return transport.postSseStream(
            url,
            key,
            timeoutSeconds,
            mapper,
            resources,
            breaker,
            breakerPermit,
            requestId,
            "/v1/agent/stream",
            request,
            cancelled,
            (stream, deadlineNanos) -> sseParser.readAgentSse(stream, deadlineNanos, mapper, limits, eventConsumer, cancelled)
        );
    }

    public void indexProducts(AiGatewayDTO.ProductIndexRequest request) {
        AiGatewayDTO.ProductIndexResult result = post("/v1/products/index", request, AiGatewayDTO.ProductIndexResult.class, CAPABILITY_INDEX);
        if (
            result == null ||
            !ALLOWED_PRODUCT_INDEX_MODES.contains(Objects.toString(result.mode(), "")) ||
            result.indexed() < 0 ||
            result.unchanged() < 0 ||
            (long) result.indexed() + result.unchanged() != request.products().size()
        ) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
    }

    public void deleteProducts(AiGatewayDTO.ProductDeleteRequest request) {
        AiGatewayDTO.ProductDeleteResult result = post("/v1/products/delete", request, AiGatewayDTO.ProductDeleteResult.class, CAPABILITY_INDEX);
        if (
            result == null ||
            !ALLOWED_PRODUCT_DELETE_MODES.contains(Objects.toString(result.mode(), "")) ||
            result.deleted() == null ||
            result.deleted() < 0 ||
            result.deleted() > request.productIds().size() ||
            ("EMPTY_INDEX".equals(result.mode()) && result.deleted() != 0)
        ) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
    }

    public AiGatewayDTO.VectorRuntimeResponse vectorRuntime() {
        return get("/v1/vectors/runtime", AiGatewayDTO.VectorRuntimeResponse.class, CAPABILITY_INDEX);
    }

    public AiGatewayDTO.VectorEmbedResponse embedVectors(AiGatewayDTO.VectorEmbedRequest request) {
        return post("/v1/vectors/embed", request, AiGatewayDTO.VectorEmbedResponse.class, CAPABILITY_INDEX);
    }

    public AiGatewayDTO.KnowledgeChunkEmbedResponse chunkEmbedKnowledge(AiGatewayDTO.KnowledgeChunkEmbedRequest request) {
        return post("/v1/vectors/knowledge/chunk-embed", request, AiGatewayDTO.KnowledgeChunkEmbedResponse.class, CAPABILITY_INDEX);
    }

    public AiGatewayDTO.ProductVectorUpsertResponse upsertProductVectors(AiGatewayDTO.ProductVectorUpsertRequest request) {
        AiGatewayDTO.ProductVectorUpsertResponse res = post(
            "/v1/vectors/products/upsert",
            request,
            AiGatewayDTO.ProductVectorUpsertResponse.class,
            CAPABILITY_INDEX
        );
        if (res == null || res.upserted() < 0) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        return res;
    }

    public AiGatewayDTO.ProductVectorDeleteResponse deleteProductVectors(AiGatewayDTO.ProductVectorDeleteRequest request) {
        AiGatewayDTO.ProductVectorDeleteResponse res = post(
            "/v1/vectors/products/delete",
            request,
            AiGatewayDTO.ProductVectorDeleteResponse.class,
            CAPABILITY_INDEX
        );
        if (res == null) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        return res;
    }

    public AiGatewayDTO.ProductVectorDeleteResponse invalidateProductVectors(AiGatewayDTO.ProductVectorDeleteRequest request) {
        AiGatewayDTO.ProductVectorDeleteResponse res = post(
            "/v1/vectors/products/invalidate",
            request,
            AiGatewayDTO.ProductVectorDeleteResponse.class,
            CAPABILITY_INDEX
        );
        if (res == null) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        return res;
    }

    public AiGatewayDTO.KnowledgeVectorUpsertResponse upsertKnowledgeVectors(AiGatewayDTO.KnowledgeVectorUpsertRequest request) {
        AiGatewayDTO.KnowledgeVectorUpsertResponse res = post(
            "/v1/vectors/knowledge/upsert",
            request,
            AiGatewayDTO.KnowledgeVectorUpsertResponse.class,
            CAPABILITY_INDEX
        );
        if (res == null || res.upserted() < 0) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        return res;
    }

    public AiGatewayDTO.KnowledgeVectorDeleteResponse deleteKnowledgeVectors(AiGatewayDTO.KnowledgeVectorDeleteRequest request) {
        AiGatewayDTO.KnowledgeVectorDeleteResponse res = post(
            "/v1/vectors/knowledge/delete",
            request,
            AiGatewayDTO.KnowledgeVectorDeleteResponse.class,
            CAPABILITY_INDEX
        );
        if (res == null) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        return res;
    }

    public void index(AiGatewayDTO.Index request) {
        AiGatewayDTO.KnowledgeIndexResult result = post("/v1/index", request, AiGatewayDTO.KnowledgeIndexResult.class, CAPABILITY_INDEX);
        if (
            result == null ||
            result.chunks() == null ||
            result.chunks() < 1 ||
            result.chunks() > MAX_KNOWLEDGE_CHUNKS ||
            !ALLOWED_KNOWLEDGE_INDEX_MODES.contains(Objects.toString(result.mode(), ""))
        ) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
    }

    public String extract(AiGatewayDTO.Extract request) {
        String text = post("/v1/extract", request, AiGatewayDTO.Extracted.class, CAPABILITY_INDEX).text();
        if (text == null || text.isBlank() || text.length() > MAX_EXTRACTED_TEXT_LENGTH) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        return text;
    }

    private <T> T get(String path, Class<T> type, String capability) {
        transport.requireServiceKey(key);
        String requestId = transport.resolveRequestId();
        GatewayCircuitBreaker breaker = breakerFor(capability);
        GatewayCircuitBreaker.Permit breakerPermit = acquireBreaker(breaker, path, requestId);
        return transport.getJson(url, key, timeoutSeconds, mapper, resources, breaker, breakerPermit, requestId, path, type);
    }

    private <T> T post(String path, Object payload, Class<T> type, String capability) {
        transport.requireServiceKey(key);
        String requestId = transport.resolveRequestId();
        GatewayCircuitBreaker breaker = breakerFor(capability);
        GatewayCircuitBreaker.Permit breakerPermit = acquireBreaker(breaker, path, requestId);
        return transport.postJson(url, key, timeoutSeconds, mapper, resources, breaker, breakerPermit, requestId, path, payload, type);
    }

    private static AiGatewayDTO.Query ensureStreamFlags(AiGatewayDTO.Query request, boolean streamBlocks) {
        boolean wantBlocks = request.streamBlocks() || streamBlocks;
        if (request.streamText() && request.streamBlocks() == wantBlocks) return request;
        return new AiGatewayDTO.Query(
            request.question(),
            request.allowedDocumentIds(),
            request.offers(),
            request.history(),
            request.retrievalQuery(),
            request.semanticSkuIds(),
            request.externalDocumentIds(),
            request.answerPreview(),
            true,
            wantBlocks,
            request.priorProposal(),
            request.excludeSkuIds(),
            request.uiState()
        );
    }

    private Map<String, GatewayCircuitBreaker> createBreakers(Clock clock) {
        int threshold = Math.max(1, circuitBreakerFailureThreshold);
        Duration window = Duration.ofSeconds(Math.max(1, circuitBreakerSlidingWindowSeconds));
        Duration open = Duration.ofSeconds(Math.max(1, circuitBreakerOpenDurationSeconds));
        Duration slow = circuitBreakerSlowCallThresholdMs > 0L ? Duration.ofMillis(circuitBreakerSlowCallThresholdMs) : Duration.ZERO;
        Map<String, GatewayCircuitBreaker> map = new LinkedHashMap<>();
        map.put(CAPABILITY_RECALL, new GatewayCircuitBreaker("ai." + CAPABILITY_RECALL, threshold, window, open, slow, clock));
        map.put(CAPABILITY_QUERY, new GatewayCircuitBreaker("ai." + CAPABILITY_QUERY, threshold, window, open, slow, clock));
        map.put(CAPABILITY_PRODUCT_SEARCH, new GatewayCircuitBreaker("ai." + CAPABILITY_PRODUCT_SEARCH, threshold, window, open, slow, clock));
        map.put(CAPABILITY_INDEX, new GatewayCircuitBreaker("ai." + CAPABILITY_INDEX, threshold, window, open, slow, clock));
        return Map.copyOf(map);
    }

    private GatewayCircuitBreaker breakerFor(String capability) {
        Map<String, GatewayCircuitBreaker> current = this.breakers;
        return current == null ? null : current.get(capability);
    }

    private GatewayCircuitBreaker.Permit acquireBreaker(GatewayCircuitBreaker breaker, String path, String requestId) {
        if (!circuitBreakerEnabled || breaker == null) return null;
        GatewayCircuitBreaker.Permit permit = breaker.tryAcquire();
        if (permit == null) {
            log.warn("ai_circuit_open operation={} capability={} request_id={}", path, breaker.name(), requestId);
            if (path != null && (path.startsWith("/v1/vectors/") || "/v1/products/search".equals(path))) {
                throw new VectorSyncModels.VectorUnavailableException("MILVUS_CIRCUIT_OPEN", true);
            }
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        return permit;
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
