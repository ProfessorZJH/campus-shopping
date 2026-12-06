package cn.bugstack.ai.infrastructure.gateway;

import cn.bugstack.ai.domain.shoppingai.adapter.port.IAgentRuntimePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeCommandVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeToolCallVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentToolRegistry;
import cn.bugstack.ai.infrastructure.gateway.dto.AgentRuntimeDTO;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.math.BigInteger;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpConnectTimeoutException;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Flow;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Service;

/** 受控 Java→Python Runtime 适配器；不暴露公开用户路由。 */
@Service
@ConditionalOnProperty(prefix = "campus.ai.agent-runtime", name = "enabled", havingValue = "true")
public class AgentRuntimeGateway implements IAgentRuntimePort {

    private static final Logger log = LoggerFactory.getLogger(AgentRuntimeGateway.class);
    private static final String PROTOCOL = "1.0";
    private static final String TRACEPARENT_HEADER = "traceparent";
    private static final int TRACEPARENT_LENGTH = 55;
    private static final int MAX_TRANSIENT_RETRIES = 1;
    private static final long RETRY_BACKOFF_MIN_MS = 50L;
    private static final long RETRY_BACKOFF_MAX_MS = 100L;
    public static final int MAX_RESPONSE_BYTES = 1_000_000;
    private static final int MAX_TOOL_CALLS_PER_TURN = 8;
    /** M2 Python Runtime contract; consumer tools remain gated until both sides are released together. */
    private static final Set<String> EXECUTABLE_BRIDGE_TOOLS = Set.of(AgentToolRegistry.SEARCH_PRODUCTS);
    private final ObjectMapper mapper;
    private final HttpClient client;
    private final String baseUrl;
    private final String serviceKey;
    private final boolean enabled;
    private final int timeoutSeconds;
    private final ObjectProvider<IAiResourceRepository> resources;
    private final DownstreamCircuitBreaker circuitBreaker;

    public AgentRuntimeGateway(ObjectMapper mapper, String baseUrl, String serviceKey, boolean enabled, int timeoutSeconds) {
        this(mapper, baseUrl, serviceKey, enabled, timeoutSeconds, null, new DownstreamCircuitBreaker("agent-runtime"));
    }

    @Autowired
    public AgentRuntimeGateway(
        ObjectMapper mapper,
        @Value("${campus.ai.url:http://127.0.0.1:8100}") String baseUrl,
        @Value("${campus.ai.service-key:}") String serviceKey,
        @Value("${campus.ai.agent-runtime.enabled:false}") boolean enabled,
        @Value("${campus.ai.agent-runtime.timeout-seconds:60}") int timeoutSeconds,
        ObjectProvider<IAiResourceRepository> resources
    ) {
        this(mapper, baseUrl, serviceKey, enabled, timeoutSeconds, resources, new DownstreamCircuitBreaker("agent-runtime"));
    }

    public AgentRuntimeGateway(
        ObjectMapper mapper,
        String baseUrl,
        String serviceKey,
        boolean enabled,
        int timeoutSeconds,
        ObjectProvider<IAiResourceRepository> resources,
        DownstreamCircuitBreaker circuitBreaker
    ) {
        this.mapper = mapper;
        this.baseUrl = baseUrl;
        this.serviceKey = serviceKey;
        this.enabled = enabled;
        this.timeoutSeconds = Math.max(1, Math.min(timeoutSeconds, 120));
        this.resources = resources;
        this.circuitBreaker = circuitBreaker == null ? new DownstreamCircuitBreaker("agent-runtime") : circuitBreaker;
        this.client = HttpClient.newBuilder()
            .version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofSeconds(5))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();
    }

    /** 无锁读取当前 Runtime 熔断器状态快照，用于监控与隔离诊断。 */
    public DownstreamCircuitBreaker.Snapshot circuitBreakerSnapshot() {
        return circuitBreaker.snapshot();
    }

    @Override
    public AgentRuntimeResultVO run(AgentRuntimeCommandVO command) {
        if (command == null) throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        URI endpoint = resolveEndpointUri(baseUrl);
        if (!enabled || endpoint == null || !isSafeHeaderValue(serviceKey, 512) || serviceKey.length() < 24) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        // 在构造任何 HTTP 请求头、签名前或写日志前严格拒绝 CR/LF/NUL/控制字符、非可见 ASCII 和规范串分隔符。
        if (
            !isSafeCanonicalHeaderToken(command.runId(), 64) ||
            !isSafeCanonicalHeaderToken(command.requestId(), 128) ||
            !isSafeHeaderValue(command.capabilityToken(), 256) ||
            (command.continuationId() != null && !isSafeHeaderValue(command.continuationId(), 128))
        ) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
        if (
            command
                .allowedTools()
                .stream()
                .anyMatch(name -> !EXECUTABLE_BRIDGE_TOOLS.contains(name))
        ) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        if (command.scope() == null || command.scope().turnExpiresAt() == null) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
        String requestId = command.requestId();
        double expires = command.scope().turnExpiresAt().toEpochMilli() / 1000.0;
        if (!Double.isFinite(expires) || expires <= 0.0) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
        String signature = AgentRuntimeSignature.hmacSha256(serviceKey, command.runId(), requestId, expires);
        if (!AgentRuntimeSignature.verify(serviceKey, command.runId(), requestId, expires, signature)) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        AgentRuntimeDTO.Command payload = new AgentRuntimeDTO.Command(
            PROTOCOL,
            command.runId(),
            requestId,
            command.stage().name(),
            command.question(),
            new AgentRuntimeDTO.Scope(
                command.scope().userId(),
                command.scope().identityKind(),
                command.scope().identityId(),
                command.scope().authorizedMerchantIds(),
                command.scope().permissions(),
                command.scope().conversationId(),
                command.scope().turnToken(),
                expires
            ),
            command
                .allowedTools()
                .stream()
                .map(name -> new AgentRuntimeDTO.ToolDefinition(name, "受控只读工具", toolParameters(name), true))
                .toList(),
            command.continuationId(),
            command
                .toolResults()
                .stream()
                .map(item -> new AgentRuntimeDTO.ToolResult(item.callId(), item.name(), item.result(), item.errorCode()))
                .toList()
        );
        long started = System.nanoTime();
        long deadlineNanos = started + TimeUnit.SECONDS.toNanos(timeoutSeconds);
        String traceparent = validTraceparent(MDC.get(TRACEPARENT_HEADER));
        DownstreamCircuitBreaker.Permit breakerPermit = circuitBreaker.tryAcquire();
        if (breakerPermit == null) {
            log.warn("agent_runtime_circuit_open request_id={}", safeLogToken(requestId));
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        IAiResourceRepository resourceRepo = resources == null ? null : resources.getIfAvailable();
        IAiResourceRepository.Permit resourcePermit;
        try {
            resourcePermit = resourceRepo == null ? () -> {} : resourceRepo.acquire();
        } catch (RuntimeException error) {
            // 本地/共享并发准入拒绝不属于下游健康故障，中性释放熔断凭证避免误熔断健康下游。
            circuitBreaker.releaseNeutral(breakerPermit);
            if (error instanceof AppException app) throw app;
            throw unavailable(error.getClass().getSimpleName(), requestId, started);
        }
        AtomicBoolean neutralClientFailure = new AtomicBoolean(false);
        try (IAiResourceRepository.Permit ignoredPermit = resourcePermit) {
            // 预先构造唯一请求对象，保证瞬态重试时 X-Request-ID、traceparent、签名和正文完全一致。
            HttpRequest.Builder requestBuilder = HttpRequest.newBuilder(endpoint)
                .timeout(Duration.ofSeconds(timeoutSeconds))
                .header("Content-Type", "application/json")
                .header("X-Service-Key", serviceKey)
                .header("X-Agent-Capability", command.capabilityToken())
                .header("X-Agent-Capability-Digest", capabilityDigest(command.capabilityToken()))
                .header("X-Agent-Capability-Signature", signature)
                .header("X-Request-ID", requestId);
            if (traceparent != null) {
                requestBuilder.header(TRACEPARENT_HEADER, traceparent);
            }
            HttpRequest request = requestBuilder.POST(HttpRequest.BodyPublishers.ofString(mapper.writeValueAsString(payload), StandardCharsets.UTF_8)).build();

            HttpResponse<byte[]> response = sendWithBoundedRetry(request, requestId, started, deadlineNanos, neutralClientFailure);
            AgentRuntimeDTO.Result dto = mapper.readValue(response.body(), AgentRuntimeDTO.Result.class);
            AgentRuntimeResultVO result = toDomain(dto, command);
            circuitBreaker.recordSuccess(breakerPermit, (System.nanoTime() - started) / 1_000_000L);
            return result;
        } catch (InterruptedException error) {
            circuitBreaker.releaseNeutral(breakerPermit);
            Thread.currentThread().interrupt();
            throw unavailable("interrupted", requestId, started);
        } catch (Exception error) {
            if (neutralClientFailure.get()) {
                circuitBreaker.releaseNeutral(breakerPermit);
            } else {
                circuitBreaker.recordFailure(breakerPermit);
            }
            if (error instanceof AppException app) throw app;
            throw unavailable(error.getClass().getSimpleName(), requestId, started);
        } finally {
            circuitBreaker.releaseNeutral(breakerPermit);
        }
    }

    private HttpResponse<byte[]> sendWithBoundedRetry(
        HttpRequest request,
        String requestId,
        long started,
        long deadlineNanos,
        AtomicBoolean neutralClientFailure
    ) throws Exception {
        for (int attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
            long remainingMillis = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime());
            if (remainingMillis <= 0) {
                throw unavailable("TimeoutException", requestId, started);
            }
            AtomicInteger observedStatus = new AtomicInteger(0);
            CompletableFuture<HttpResponse<byte[]>> future = client.sendAsync(request, responseInfo -> {
                int status = responseInfo.statusCode();
                observedStatus.set(status);
                // 所有非 2xx 响应体立即零缓存丢弃并取消订阅，避免下游错误正文放大内存、泄露敏感信息或拖慢重试预算。
                if (status / 100 != 2) {
                    return new ImmediateDiscardingBodySubscriber();
                }
                long declaredLength = responseInfo.headers().firstValueAsLong("Content-Length").orElse(-1L);
                if (declaredLength > MAX_RESPONSE_BYTES) {
                    return new RejectingBodySubscriber("AI 响应超过允许大小");
                }
                return new BoundedHttpBodySubscriber(MAX_RESPONSE_BYTES);
            });
            try {
                HttpResponse<byte[]> response = future.get(remainingMillis, TimeUnit.MILLISECONDS);
                int status = response.statusCode();
                if (status / 100 == 2) {
                    return response;
                }
                if (status >= 400 && status < 500 && status != 429) {
                    neutralClientFailure.set(true);
                }
                if (
                    attempt < MAX_TRANSIENT_RETRIES &&
                    isRetryableStatus(status) &&
                    sleepBackoffIfBudgetAllows(deadlineNanos, requestId, attempt, "http_" + status)
                ) {
                    continue;
                }
                throw unavailable("http_" + status, requestId, started);
            } catch (InterruptedException error) {
                future.cancel(true);
                throw error;
            } catch (TimeoutException error) {
                future.cancel(true);
                throw unavailable("TimeoutException", requestId, started);
            } catch (ExecutionException error) {
                Throwable cause = error.getCause() == null ? error : error.getCause();
                int status = observedStatus.get();
                if (status >= 400 && status < 500 && status != 429) {
                    neutralClientFailure.set(true);
                }
                // 仅在尚未收到响应体前的传输异常，或明确 502/503/504 网关异常时允许至多一次短退避重试。
                if (
                    attempt < MAX_TRANSIENT_RETRIES &&
                    isRetryableTransportFailure(cause, status) &&
                    sleepBackoffIfBudgetAllows(deadlineNanos, requestId, attempt, cause.getClass().getSimpleName())
                ) {
                    continue;
                }
                if (cause instanceof AppException app) throw app;
                throw unavailable(cause.getClass().getSimpleName(), requestId, started);
            }
        }
        throw new AppException(ResponseCode.AI_UNAVAILABLE);
    }

    private static boolean isRetryableStatus(int status) {
        return status == 502 || status == 503 || status == 504;
    }

    private static boolean isRetryableTransportFailure(Throwable cause, int observedStatus) {
        if (!(cause instanceof IOException)) return false;
        if (hasNonConnectTimeout(cause)) return false;
        return observedStatus == 0 || isRetryableStatus(observedStatus);
    }

    private static boolean hasNonConnectTimeout(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (current instanceof HttpTimeoutException && !(current instanceof HttpConnectTimeoutException)) {
                return true;
            }
        }
        return false;
    }

    private boolean sleepBackoffIfBudgetAllows(long deadlineNanos, String requestId, int attempt, String reason) throws InterruptedException {
        long backoffMs = ThreadLocalRandom.current().nextLong(RETRY_BACKOFF_MIN_MS, RETRY_BACKOFF_MAX_MS + 1);
        long remainingMillis = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime());
        if (remainingMillis <= backoffMs + 100L) {
            return false;
        }
        log.warn("agent_runtime_retry request_id={} attempt={} reason={} backoff_ms={}", safeLogToken(requestId), attempt + 1, reason, backoffMs);
        Thread.sleep(backoffMs);
        return true;
    }

    /** 校验 W3C Trace Context Level 1 的 traceparent 头，拒绝非标准值及潜在头注入字符。 */
    private static String validTraceparent(String raw) {
        if (raw == null) return null;
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            // 任何控制字符（含 CR/LF/NUL）在裁剪前直接拒绝，杜绝尾部换行走私。
            if (ch < 0x20 || ch == 0x7f) return null;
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

    private Map<String, Object> toolParameters(String name) {
        if ("search_products".equals(name)) {
            Map<String, Object> properties = new LinkedHashMap<>();
            properties.put("query", Map.of("type", "string", "minLength", 1, "maxLength", 2000));
            properties.put("limit", Map.of("type", "integer", "minimum", 1, "maximum", 20, "default", 10));
            Map<String, Object> merchantId = new LinkedHashMap<>();
            merchantId.put("anyOf", List.of(Map.of("type", "string", "minLength", 1, "maxLength", 64), Map.of("type", "null")));
            merchantId.put("default", null);
            properties.put("merchantId", merchantId);
            return Map.of("type", "object", "additionalProperties", false, "properties", properties, "required", List.of("query"));
        }
        return Map.of("type", "object", "additionalProperties", false);
    }

    private String capabilityDigest(String capabilityToken) {
        try {
            return java.util.HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(capabilityToken.getBytes(StandardCharsets.UTF_8)));
        } catch (java.security.NoSuchAlgorithmException error) {
            throw new IllegalStateException("capability digest unavailable", error);
        }
    }

    private AgentRuntimeResultVO toDomain(AgentRuntimeDTO.Result dto, AgentRuntimeCommandVO command) {
        if (
            dto == null || !PROTOCOL.equals(dto.protocolVersion()) || !command.runId().equals(dto.runId()) || !command.requestId().equals(dto.requestId())
        ) throw new AppException(ResponseCode.AI_UNAVAILABLE);
        AgentRuntimeStatusVO status;
        try {
            status = AgentRuntimeStatusVO.valueOf(dto.status());
        } catch (RuntimeException error) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        if (status != AgentRuntimeStatusVO.TOOL_CALLS && dto.toolCalls() != null && !dto.toolCalls().isEmpty()) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        if (dto.continuationId() != null && !isSafeHeaderValue(dto.continuationId(), 128)) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        if (dto.errorCode() != null && !isSafeHeaderValue(dto.errorCode(), 64)) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        if (dto.evidenceStatus() != null && !isSafeHeaderValue(dto.evidenceStatus(), 64)) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        if (dto.answer() != null && dto.answer().indexOf('\0') >= 0) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        if (dto.toolCalls() != null && dto.toolCalls().size() > MAX_TOOL_CALLS_PER_TURN) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        Set<String> seenCallIds = new HashSet<>();
        List<AgentRuntimeToolCallVO> calls =
            dto.toolCalls() == null
                ? List.of()
                : dto
                      .toolCalls()
                      .stream()
                      .map(call -> {
                          if (
                              call == null ||
                              !isSafeCanonicalHeaderToken(call.callId(), 128) ||
                              !seenCallIds.add(call.callId()) ||
                              !command.allowedTools().contains(call.name()) ||
                              !EXECUTABLE_BRIDGE_TOOLS.contains(call.name())
                          ) {
                              throw new AppException(ResponseCode.AI_UNAVAILABLE);
                          }
                          validateSearchArguments(call.arguments());
                          return new AgentRuntimeToolCallVO(call.callId(), call.name(), call.arguments());
                      })
                      .toList();
        return new AgentRuntimeResultVO(
            dto.runId(),
            dto.requestId(),
            status,
            dto.continuationId(),
            calls,
            dto.answer(),
            dto.evidenceStatus(),
            dto.usage(),
            dto.durationMs(),
            dto.errorCode()
        );
    }

    private void validateSearchArguments(Map<String, Object> arguments) {
        if (
            arguments == null ||
            arguments
                .keySet()
                .stream()
                .anyMatch(key -> !Set.of("query", "limit", "merchantId").contains(key))
        ) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        Object query = arguments.get("query");
        if (!(query instanceof String)) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        String queryText = (String) query;
        if (queryText.isBlank() || queryText.indexOf('\0') >= 0 || queryText.length() > 2000) throw new AppException(ResponseCode.AI_UNAVAILABLE);
        Object limit = arguments.get("limit");
        if (limit != null && !isExactIntInRange(limit, 1, 20)) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        Object merchantId = arguments.get("merchantId");
        if (merchantId != null) {
            if (!(merchantId instanceof String)) throw new AppException(ResponseCode.AI_UNAVAILABLE);
            String merchantText = (String) merchantId;
            if (merchantText.isBlank() || containsControlChars(merchantText) || merchantText.length() > 64) throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
    }

    private static boolean isExactIntInRange(Object value, int min, int max) {
        if (value instanceof Integer || value instanceof Short || value instanceof Byte) {
            int n = ((Number) value).intValue();
            return n >= min && n <= max;
        }
        if (value instanceof Long longValue) {
            return longValue >= min && longValue <= max;
        }
        if (value instanceof BigInteger bigInt) {
            return bigInt.compareTo(BigInteger.valueOf(min)) >= 0 && bigInt.compareTo(BigInteger.valueOf(max)) <= 0;
        }
        return false;
    }

    private AppException unavailable(String type, String requestId, long started) {
        log.warn(
            "agent_runtime_failed request_id={} exception_type={} duration_ms={}",
            safeLogToken(requestId),
            type,
            (System.nanoTime() - started) / 1_000_000
        );
        return new AppException(ResponseCode.AI_UNAVAILABLE);
    }

    private static URI resolveEndpointUri(String rawBaseUrl) {
        if (rawBaseUrl == null || rawBaseUrl.isBlank() || containsControlChars(rawBaseUrl)) return null;
        String normalized = rawBaseUrl.strip().replaceAll("/+$", "");
        try {
            URI uri = URI.create(normalized + "/internal/v1/agent/runtime/turn");
            String scheme = uri.getScheme();
            if ((!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) || uri.getHost() == null || uri.getHost().isBlank()) {
                return null;
            }
            return uri;
        } catch (IllegalArgumentException error) {
            return null;
        }
    }

    private static boolean isSafeCanonicalHeaderToken(String value, int maxLength) {
        if (!isSafeHeaderValue(value, maxLength)) return false;
        return value.indexOf('|') < 0;
    }

    private static boolean isSafeHeaderValue(String value, int maxLength) {
        if (value == null || value.isBlank() || value.length() > maxLength) return false;
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            // 仅允许可见 ASCII（0x21..0x7E），拒绝 CR/LF/NUL/控制字符、空白与非 ASCII 字符，避免头注入或代理归一化破坏签名。
            if (ch < 0x21 || ch > 0x7e) return false;
        }
        return true;
    }

    private static boolean containsControlChars(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    private static String safeLogToken(String value) {
        if (value == null || value.isBlank()) return "-";
        int limit = Math.min(value.length(), 128);
        StringBuilder clean = new StringBuilder(limit);
        for (int i = 0; i < limit; i++) {
            char ch = value.charAt(i);
            clean.append(ch < 0x20 || ch >= 0x7f ? '_' : ch);
        }
        return clean.toString();
    }

    /** 非 2xx 响应体的零缓存立即丢弃订阅器；订阅瞬间完成空字节并取消下游流，零保留下游正文且杜绝慢响应拖垮重试预算。 */
    private static final class ImmediateDiscardingBodySubscriber implements HttpResponse.BodySubscriber<byte[]> {

        private static final byte[] EMPTY = new byte[0];
        private final CompletableFuture<byte[]> result = new CompletableFuture<>();

        @Override
        public CompletionStage<byte[]> getBody() {
            return result;
        }

        @Override
        public void onSubscribe(Flow.Subscription subscription) {
            result.complete(EMPTY);
            subscription.cancel();
        }

        @Override
        public void onNext(List<ByteBuffer> buffers) {
            for (ByteBuffer buffer : buffers) {
                buffer.position(buffer.limit());
            }
        }

        @Override
        public void onError(Throwable failure) {
            result.complete(EMPTY);
        }

        @Override
        public void onComplete() {
            result.complete(EMPTY);
        }
    }

    /** 2xx 响应声明的 Content-Length 超过上限时，在读取任何字节前直接失败并取消订阅。 */
    private static final class RejectingBodySubscriber implements HttpResponse.BodySubscriber<byte[]> {

        private final String reason;
        private final CompletableFuture<byte[]> result = new CompletableFuture<>();

        private RejectingBodySubscriber(String reason) {
            this.reason = reason;
        }

        @Override
        public CompletionStage<byte[]> getBody() {
            return result;
        }

        @Override
        public void onSubscribe(Flow.Subscription subscription) {
            result.completeExceptionally(new IOException(reason));
            subscription.cancel();
        }

        @Override
        public void onNext(List<ByteBuffer> item) {}

        @Override
        public void onError(Throwable throwable) {
            result.completeExceptionally(throwable);
        }

        @Override
        public void onComplete() {
            result.completeExceptionally(new IOException(reason));
        }
    }
}
