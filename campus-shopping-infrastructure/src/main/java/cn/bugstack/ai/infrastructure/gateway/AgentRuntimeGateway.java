package cn.bugstack.ai.infrastructure.gateway;

import cn.bugstack.ai.domain.shoppingai.adapter.port.IAgentRuntimePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeCommandVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeToolCallVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentToolRegistry;
import cn.bugstack.ai.infrastructure.gateway.dto.AgentRuntimeDTO;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.json.JsonReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.ObjectReader;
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
import java.util.Collection;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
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
    /** 禁止把 AI Runtime 端点配置到云元数据或链路本地地址，防止配置漂移导致 SSRF。 */
    private static final Set<String> FORBIDDEN_METADATA_HOSTS = Set.of(
        "metadata",
        "metadata.goog",
        "metadata.google.internal",
        "metadata.tencentyun.com",
        "metadata.azure.com",
        "metadata.aliyuncs.com",
        "metadata.oraclecloud.com",
        "metadata.digitalocean.com",
        "metadata.packet.net",
        "instance-data",
        "instance-data.ec2.internal"
    );
    private final ObjectMapper mapper;
    private final ObjectReader strictResultReader;
    private final HttpClient client;
    private final String baseUrl;
    private final String serviceKey;
    private final boolean enabled;
    private final int timeoutSeconds;
    private final ObjectProvider<IAiResourceRepository> resources;
    private final GatewayCircuitBreaker circuitBreaker;

    public AgentRuntimeGateway(ObjectMapper mapper, String baseUrl, String serviceKey, boolean enabled, int timeoutSeconds) {
        this(mapper, baseUrl, serviceKey, enabled, timeoutSeconds, null, new GatewayCircuitBreaker("agent-runtime"));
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
        this(mapper, baseUrl, serviceKey, enabled, timeoutSeconds, resources, new GatewayCircuitBreaker("agent-runtime"));
    }

    public AgentRuntimeGateway(
        ObjectMapper mapper,
        String baseUrl,
        String serviceKey,
        boolean enabled,
        int timeoutSeconds,
        ObjectProvider<IAiResourceRepository> resources,
        GatewayCircuitBreaker circuitBreaker
    ) {
        this.mapper = mapper;
        this.strictResultReader =
            mapper == null
                ? null
                : mapper
                      .readerFor(AgentRuntimeDTO.Result.class)
                      .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                      .with(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
                      .without(JsonReadFeature.ALLOW_NON_NUMERIC_NUMBERS)
                      .without(JsonReadFeature.ALLOW_JAVA_COMMENTS)
                      .without(JsonReadFeature.ALLOW_YAML_COMMENTS)
                      .without(JsonReadFeature.ALLOW_SINGLE_QUOTES)
                      .without(JsonReadFeature.ALLOW_UNQUOTED_FIELD_NAMES);
        this.baseUrl = baseUrl;
        this.serviceKey = serviceKey;
        this.enabled = enabled;
        this.timeoutSeconds = Math.max(1, Math.min(timeoutSeconds, 120));
        this.resources = resources;
        this.circuitBreaker = circuitBreaker == null ? new GatewayCircuitBreaker("agent-runtime") : circuitBreaker;
        this.client = HttpClient.newBuilder()
            .version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofSeconds(5))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();
    }

    /** 无锁读取当前 Runtime 熔断器状态快照，用于监控与隔离诊断。 */
    public GatewayCircuitBreaker.Snapshot circuitBreakerSnapshot() {
        return circuitBreaker.snapshot();
    }

    @Override
    public AgentRuntimeResultVO run(AgentRuntimeCommandVO command) {
        if (command == null) throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        URI endpoint = resolveEndpointUri(baseUrl);
        if (!enabled || mapper == null || strictResultReader == null || endpoint == null || !isSafeHeaderValue(serviceKey, 512) || serviceKey.length() < 24) {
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
        long started = System.nanoTime();
        String signature;
        String digest;
        try {
            signature = AgentRuntimeSignature.hmacSha256(serviceKey, command.runId(), requestId, expires);
            if (!AgentRuntimeSignature.verify(serviceKey, command.runId(), requestId, expires, signature)) {
                throw unavailable("SignatureVerificationFailed", requestId, started, null);
            }
            digest = capabilityDigest(command.capabilityToken());
        } catch (AppException error) {
            throw error;
        } catch (RuntimeException error) {
            throw unavailable(error.getClass().getSimpleName(), requestId, started, error);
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
        long deadlineNanos = started + TimeUnit.SECONDS.toNanos(timeoutSeconds);
        String traceparent = validTraceparent(MDC.get(TRACEPARENT_HEADER));
        GatewayCircuitBreaker.Permit breakerPermit = circuitBreaker.tryAcquire();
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
            throw unavailable(error.getClass().getSimpleName(), requestId, started, error);
        }
        AtomicBoolean neutralClientFailure = new AtomicBoolean(false);
        try (IAiResourceRepository.Permit ignoredPermit = resourcePermit) {
            // 预先序列化请求体并固化全部签名与请求头，保证瞬态重试时 X-Request-ID、traceparent、签名和正文完全一致，
            // 同时每次尝试按剩余截止预算收紧底层 HttpRequest 超时。
            byte[] requestBody = mapper.writeValueAsBytes(payload);
            HttpResponse<byte[]> response = sendWithBoundedRetry(
                endpoint,
                requestBody,
                command.capabilityToken(),
                digest,
                signature,
                requestId,
                traceparent,
                started,
                deadlineNanos,
                neutralClientFailure
            );
            AgentRuntimeDTO.Result dto = parseStrictResult(response.body());
            AgentRuntimeResultVO result = toDomain(dto, command);
            circuitBreaker.recordSuccess(breakerPermit, (System.nanoTime() - started) / 1_000_000L);
            return result;
        } catch (InterruptedException error) {
            circuitBreaker.releaseNeutral(breakerPermit);
            Thread.currentThread().interrupt();
            throw unavailable("interrupted", requestId, started, null);
        } catch (Exception error) {
            if (neutralClientFailure.get()) {
                circuitBreaker.releaseNeutral(breakerPermit);
            } else {
                circuitBreaker.recordFailure(breakerPermit);
            }
            if (error instanceof AppException app) throw app;
            throw unavailable(error.getClass().getSimpleName(), requestId, started, error);
        } finally {
            circuitBreaker.releaseNeutral(breakerPermit);
        }
    }

    private HttpResponse<byte[]> sendWithBoundedRetry(
        URI endpoint,
        byte[] requestBody,
        String capabilityToken,
        String capabilityDigest,
        String signature,
        String requestId,
        String traceparent,
        long started,
        long deadlineNanos,
        AtomicBoolean neutralClientFailure
    ) throws Exception {
        for (int attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
            long remainingMillis = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime());
            if (remainingMillis <= 0) {
                throw unavailable("TimeoutException", requestId, started, null);
            }
            long safeRemainingMillis = Math.max(1L, remainingMillis);
            HttpRequest.Builder requestBuilder = HttpRequest.newBuilder(endpoint)
                .timeout(Duration.ofMillis(safeRemainingMillis))
                .header("Content-Type", "application/json")
                .header("X-Service-Key", serviceKey)
                .header("X-Agent-Capability", capabilityToken)
                .header("X-Agent-Capability-Digest", capabilityDigest)
                .header("X-Agent-Capability-Signature", signature)
                .header("X-Request-ID", requestId)
                .header(AiGatewayHttpTransport.DEADLINE_HEADER, Long.toString(safeRemainingMillis));
            if (traceparent != null) {
                requestBuilder.header(TRACEPARENT_HEADER, traceparent);
            }
            HttpRequest request = requestBuilder.POST(HttpRequest.BodyPublishers.ofByteArray(requestBody)).build();
            AtomicInteger observedStatus = new AtomicInteger(0);
            java.util.concurrent.atomic.AtomicReference<Runnable> activeBodyCancel = new java.util.concurrent.atomic.AtomicReference<>();
            AtomicBoolean attemptAborted = new AtomicBoolean(false);
            CompletableFuture<HttpResponse<byte[]>> future = client.sendAsync(request, responseInfo -> {
                int status = responseInfo.statusCode();
                observedStatus.set(status);
                // 所有非 2xx 响应体（含 3xx 重定向与 4xx/5xx 错误）立即零缓存丢弃并取消订阅，
                // 避免下游正文放大内存、泄露敏感信息或拖慢重试预算。
                if (status / 100 != 2) {
                    return new TerminalBodySubscriber(null);
                }
                if (!hasAcceptableJsonContentType(responseInfo.headers().allValues("Content-Type"))) {
                    return new TerminalBodySubscriber("AI 响应内容类型非法");
                }
                if (!hasValidDeclaredContentLength(responseInfo.headers().allValues("Content-Length"))) {
                    return new TerminalBodySubscriber("AI 响应超过允许大小");
                }
                BoundedHttpBodySubscriber sub = new BoundedHttpBodySubscriber(MAX_RESPONSE_BYTES);
                Runnable prev = activeBodyCancel.getAndSet(sub::cancel);
                if (prev != null) prev.run();
                if (attemptAborted.get()) sub.cancel();
                return sub;
            });
            try {
                HttpResponse<byte[]> response = future.get(safeRemainingMillis, TimeUnit.MILLISECONDS);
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
                throw unavailable("http_" + status, requestId, started, null);
            } catch (InterruptedException error) {
                attemptAborted.set(true);
                Runnable cancelSub = activeBodyCancel.getAndSet(null);
                if (cancelSub != null) cancelSub.run();
                future.cancel(true);
                throw error;
            } catch (TimeoutException error) {
                attemptAborted.set(true);
                Runnable cancelSub = activeBodyCancel.getAndSet(null);
                if (cancelSub != null) cancelSub.run();
                future.cancel(true);
                throw unavailable("TimeoutException", requestId, started, null);
            } catch (ExecutionException error) {
                Throwable cause = error.getCause() == null ? error : error.getCause();
                int status = observedStatus.get();
                if (status >= 400 && status < 500 && status != 429) {
                    neutralClientFailure.set(true);
                }
                // 仅在尚未收到响应体前的传输异常，或明确 502/503/504 网关异常时允许至多一次短退避重试。
                // 已收到 2xx 响应头后的流中断/超限失败绝不重试。
                if (
                    attempt < MAX_TRANSIENT_RETRIES &&
                    isRetryableTransportFailure(cause, status) &&
                    sleepBackoffIfBudgetAllows(deadlineNanos, requestId, attempt, cause.getClass().getSimpleName())
                ) {
                    continue;
                }
                if (cause instanceof AppException app) throw app;
                throw unavailable(cause.getClass().getSimpleName(), requestId, started, cause);
            }
        }
        throw new AppException(ResponseCode.AI_UNAVAILABLE);
    }

    private AgentRuntimeDTO.Result parseStrictResult(byte[] body) throws IOException {
        if (body == null || body.length == 0 || body.length > MAX_RESPONSE_BYTES) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        AgentRuntimeDTO.Result dto = strictResultReader.readValue(body);
        if (dto == null) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        return dto;
    }

    private static boolean hasAcceptableJsonContentType(List<String> headerValues) {
        if (headerValues == null || headerValues.isEmpty()) return true;
        for (String raw : headerValues) {
            if (raw == null || raw.isBlank() || containsControlChars(raw)) return false;
            int semicolon = raw.indexOf(';');
            String mediaType = (semicolon >= 0 ? raw.substring(0, semicolon) : raw).strip().toLowerCase(Locale.ROOT);
            boolean jsonType =
                "application/json".equals(mediaType) ||
                (mediaType.startsWith("application/") && mediaType.endsWith("+json") && mediaType.length() > "application/+json".length());
            if (!jsonType) return false;
        }
        return true;
    }

    private static boolean hasValidDeclaredContentLength(List<String> headerValues) {
        if (headerValues == null || headerValues.isEmpty()) return true;
        long expected = -1L;
        for (String raw : headerValues) {
            if (raw == null || raw.isBlank() || containsControlChars(raw)) return false;
            long parsed;
            try {
                parsed = Long.parseLong(raw.strip());
            } catch (NumberFormatException error) {
                return false;
            }
            if (parsed < 0L || parsed > MAX_RESPONSE_BYTES || (expected >= 0L && expected != parsed)) return false;
            expected = parsed;
        }
        return true;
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
        if (
            (dto.continuationId() != null && !isSafeHeaderValue(dto.continuationId(), 128)) ||
            (dto.errorCode() != null && !isSafeHeaderValue(dto.errorCode(), 64)) ||
            (dto.evidenceStatus() != null && !isSafeHeaderValue(dto.evidenceStatus(), 64)) ||
            (dto.answer() != null && dto.answer().indexOf('\0') >= 0) ||
            dto.durationMs() < 0L ||
            (dto.toolCalls() != null && dto.toolCalls().size() > MAX_TOOL_CALLS_PER_TURN)
        ) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        if (dto.usage() != null) {
            for (Map.Entry<String, Integer> entry : dto.usage().entrySet()) {
                if (
                    entry.getKey() == null ||
                    entry.getKey().isBlank() ||
                    containsControlChars(entry.getKey()) ||
                    entry.getValue() == null ||
                    entry.getValue() < 0
                ) {
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
            }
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
            containsNonFiniteNumber(arguments) ||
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

    private static boolean containsNonFiniteNumber(Object value) {
        if (value instanceof Double d) return !Double.isFinite(d);
        if (value instanceof Float f) return !Float.isFinite(f);
        if (value instanceof Map<?, ?> map) {
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (containsNonFiniteNumber(entry.getValue())) return true;
            }
        } else if (value instanceof Collection<?> items) {
            for (Object item : items) {
                if (containsNonFiniteNumber(item)) return true;
            }
        }
        return false;
    }

    private AppException unavailable(String type, String requestId, long started, Throwable failure) {
        if (failure != null) {
            log.warn(
                "agent_runtime_failed request_id={} exception_type={} duration_ms={} diag={}",
                safeLogToken(requestId),
                type,
                (System.nanoTime() - started) / 1_000_000,
                FailureDiagnostics.describe(failure)
            );
        } else {
            log.warn(
                "agent_runtime_failed request_id={} exception_type={} duration_ms={}",
                safeLogToken(requestId),
                type,
                (System.nanoTime() - started) / 1_000_000
            );
        }
        return new AppException(ResponseCode.AI_UNAVAILABLE);
    }

    private static URI resolveEndpointUri(String rawBaseUrl) {
        if (rawBaseUrl == null || rawBaseUrl.isBlank() || containsControlChars(rawBaseUrl)) return null;
        String stripped = rawBaseUrl.strip();
        for (int i = 0; i < stripped.length(); i++) {
            if (Character.isWhitespace(stripped.charAt(i))) return null;
        }
        String normalized = stripped.replaceAll("/+$", "");
        try {
            URI base = URI.create(normalized);
            String scheme = base.getScheme();
            String host = base.getHost();
            if (
                (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) ||
                host == null ||
                host.isBlank() ||
                base.getRawUserInfo() != null ||
                base.getRawQuery() != null ||
                base.getRawFragment() != null ||
                base.getPort() == 0 ||
                base.getPort() > 65535 ||
                isForbiddenMetadataHost(host)
            ) {
                return null;
            }
            URI uri = URI.create(normalized + "/internal/v1/agent/runtime/turn");
            if (uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null) {
                return null;
            }
            return uri;
        } catch (IllegalArgumentException error) {
            return null;
        }
    }

    private static boolean isForbiddenMetadataHost(String rawHost) {
        String host = rawHost.toLowerCase(Locale.ROOT);
        if (host.startsWith("[") && host.endsWith("]")) host = host.substring(1, host.length() - 1);
        int zoneIndex = host.indexOf('%');
        if (zoneIndex >= 0) host = host.substring(0, zoneIndex);
        while (host.endsWith(".")) host = host.substring(0, host.length() - 1);
        if (host.isEmpty()) return true;
        for (String forbidden : FORBIDDEN_METADATA_HOSTS) {
            if (host.equals(forbidden) || host.endsWith("." + forbidden)) return true;
        }
        if (host.indexOf(':') >= 0) {
            return isForbiddenIpv6(host, false) || isForbiddenIpv6(host, true);
        }
        // 拦截十进制/十六进制/八进制/前导零十进制与短格式混淆后的云元数据地址（169.254.0.0/16 与 100.100.100.200）。
        Long octalFirst = parseObfuscatedIpv4(host, true);
        if (octalFirst != null && isMetadataIpv4(octalFirst)) return true;
        Long decimalFallback = parseObfuscatedIpv4(host, false);
        return decimalFallback != null && isMetadataIpv4(decimalFallback);
    }

    private static boolean isForbiddenIpv6(String host, boolean octalLeadingZero) {
        int[] h = parseIpv6Hextets(host, octalLeadingZero);
        if (h == null) return !octalLeadingZero && parseIpv6Hextets(host, true) == null;
        if ((h[0] & 0xFFC0) == 0xFE80) return true;
        if (h[0] == 0xFD00 && h[1] == 0x0EC2 && h[2] == 0 && h[3] == 0 && h[4] == 0 && h[5] == 0 && h[6] == 0 && h[7] == 0x0254) return true;
        boolean ipv4Embedded =
            (h[0] == 0 && h[1] == 0 && h[2] == 0 && h[3] == 0 && ((h[4] == 0 && (h[5] == 0 || h[5] == 0xFFFF)) || (h[4] == 0xFFFF && h[5] == 0))) ||
            (h[0] == 0x0064 && h[1] == 0xFF9B && h[2] <= 1 && h[3] == 0 && h[4] == 0 && h[5] == 0);
        return ipv4Embedded && isMetadataIpv4(((long) h[6] << 16) | h[7]);
    }

    private static boolean isMetadataIpv4(long value) {
        return (value & 0xFFFF0000L) == 0xA9FE0000L || value == 0x646464C8L;
    }

    private static int[] parseIpv6Hextets(String raw, boolean octalLeadingZero) {
        int lastColon = raw.lastIndexOf(':');
        String tail = raw.substring(lastColon + 1);
        if (tail.indexOf('.') >= 0) {
            Long v4 = parseObfuscatedIpv4(tail, octalLeadingZero);
            if (v4 == null) return null;
            raw = raw.substring(0, lastColon + 1) + Long.toHexString((v4 >>> 16) & 0xFFFFL) + ":" + Long.toHexString(v4 & 0xFFFFL);
        }
        int dc = raw.indexOf("::");
        if (dc >= 0 && raw.indexOf("::", dc + 2) >= 0) return null;
        int[] hextets = new int[8];
        if (dc < 0) {
            String[] groups = raw.split(":", -1);
            return groups.length == 8 && parseHextetGroups(groups, hextets, 0) ? hextets : null;
        }
        String leftPart = raw.substring(0, dc);
        String rightPart = raw.substring(dc + 2);
        String[] left = leftPart.isEmpty() ? new String[0] : leftPart.split(":", -1);
        String[] right = rightPart.isEmpty() ? new String[0] : rightPart.split(":", -1);
        if (left.length + right.length >= 8) return null;
        return parseHextetGroups(left, hextets, 0) && parseHextetGroups(right, hextets, 8 - right.length) ? hextets : null;
    }

    private static boolean parseHextetGroups(String[] groups, int[] target, int offset) {
        for (int i = 0; i < groups.length; i++) {
            String g = groups[i];
            if (g.isEmpty() || g.length() > 4 || !isLowerHexRange(g, 0, g.length())) return false;
            target[offset + i] = Integer.parseInt(g, 16);
        }
        return true;
    }

    private static Long parseObfuscatedIpv4(String host, boolean octalLeadingZero) {
        String[] parts = host.split("\\.", -1);
        if (parts.length < 1 || parts.length > 4) return null;
        long[] nums = new long[parts.length];
        for (int i = 0; i < parts.length; i++) {
            String part = parts[i];
            if (part.isEmpty()) return null;
            try {
                if (part.startsWith("0x")) {
                    if (part.length() <= 2) return null;
                    nums[i] = Long.parseLong(part.substring(2), 16);
                } else if (octalLeadingZero && part.length() > 1 && part.startsWith("0")) {
                    nums[i] = Long.parseLong(part.substring(1), 8);
                } else {
                    nums[i] = Long.parseLong(part, 10);
                }
            } catch (NumberFormatException error) {
                return null;
            }
            if (nums[i] < 0) return null;
        }
        return switch (parts.length) {
            case 1 -> nums[0] <= 0xFFFFFFFFL ? nums[0] : null;
            case 2 -> nums[0] <= 0xFFL && nums[1] <= 0xFFFFFFL ? (nums[0] << 24) | nums[1] : null;
            case 3 -> nums[0] <= 0xFFL && nums[1] <= 0xFFL && nums[2] <= 0xFFFFL ? (nums[0] << 24) | (nums[1] << 16) | nums[2] : null;
            case 4 -> nums[0] <= 0xFFL && nums[1] <= 0xFFL && nums[2] <= 0xFFL && nums[3] <= 0xFFL
                ? (nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]
                : null;
            default -> null;
        };
    }

    @Override
    public String toString() {
        return "AgentRuntimeGateway{enabled=" + enabled + ", timeoutSeconds=" + timeoutSeconds + "}";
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

    /** 非 2xx 丢弃或 2xx 非法头快速拒绝的零缓存终止订阅器：订阅瞬间完成并取消下游流，避免正文放大内存或拖慢重试预算。 */
    private static final class TerminalBodySubscriber implements HttpResponse.BodySubscriber<byte[]> {

        private static final byte[] EMPTY = new byte[0];
        private final String rejectReason;
        private final CompletableFuture<byte[]> result = new CompletableFuture<>();

        private TerminalBodySubscriber(String rejectReason) {
            this.rejectReason = rejectReason;
        }

        @Override
        public CompletionStage<byte[]> getBody() {
            return result;
        }

        @Override
        public void onSubscribe(Flow.Subscription subscription) {
            finish();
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
            if (rejectReason == null) result.complete(EMPTY);
            else result.completeExceptionally(failure);
        }

        @Override
        public void onComplete() {
            finish();
        }

        private void finish() {
            if (rejectReason == null) result.complete(EMPTY);
            else result.completeExceptionally(new IOException(rejectReason));
        }
    }
}
