package cn.bugstack.ai.infrastructure.gateway;

import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.ConnectException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;

/**
 * Python AI 网关 HTTP/1.1 传输协作器：负责鉴权头、W3C 关联头消毒、有界响应与错误体排空、
 * 熔断器中性/故障归类及异常脱敏，绝不向外泄露服务密钥、用户提示词或下游响应正文。
 */
final class AiGatewayHttpTransport {

    static final int MIN_SERVICE_KEY_LENGTH = 24;
    static final int MAX_TIMEOUT_SECONDS = 120;
    static final int MAX_JSON_RESPONSE_BYTES = 1_000_000;
    static final int MAX_ERROR_DRAIN_BYTES = 65_536;
    private static final int MAX_VECTOR_ERROR_CODE_BYTES = 4_096;
    static final String DEADLINE_HEADER = "X-Deadline-Ms";

    private static final int TRACEPARENT_LENGTH = 55;
    private static final int MAX_REQUEST_ID_LENGTH = 128;
    private static final long CANCEL_POLL_SLICE_NANOS = TimeUnit.MILLISECONDS.toNanos(50);
    private static final byte[] EMPTY_BYTES = new byte[0];
    private static final Set<Integer> EXTRACT_CLIENT_REJECT_STATUSES = Set.of(400, 413, 415, 422);

    private final Logger log;
    private final HttpClient client;

    AiGatewayHttpTransport(Logger log) {
        this(
            log,
            HttpClient.newBuilder()
                // 内部 FastAPI/Uvicorn 为 HTTP/1.1，禁止默认 h2c 升级破坏带正文请求。
                .version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(5))
                .followRedirects(HttpClient.Redirect.NEVER)
                .build()
        );
    }

    AiGatewayHttpTransport(Logger log, HttpClient client) {
        this.log = log == null ? LoggerFactory.getLogger(AiGatewayHttpTransport.class) : log;
        this.client = client;
    }

    /** 流式 2xx 响应体消费回调，由 SSE 解析协作器在共享准入与总超时预算内读取完整流。 */
    @FunctionalInterface
    interface SseResponseReader<T> {
        T read(AiSseStreamParser.StreamChunkQueue stream, long deadlineNanos) throws IOException, InterruptedException;
    }

    boolean hasValidServiceKey(String key) {
        return isValidServiceKey(key);
    }

    void requireServiceKey(String key) {
        if (!isValidServiceKey(key)) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
    }

    private static boolean isValidServiceKey(String key) {
        return key != null && key.length() >= MIN_SERVICE_KEY_LENGTH && isSafeHeaderToken(key);
    }

    private static boolean isSafeHeaderToken(String value) {
        if (value == null || value.isEmpty()) return false;
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch <= 0x20 || ch >= 0x7f) return false;
        }
        return true;
    }

    private static boolean isSafeHeaderValue(String value) {
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch < 0x20 || ch >= 0x7f) return false;
        }
        return true;
    }

    int clampTimeoutSeconds(int timeoutSeconds) {
        return Math.max(1, Math.min(timeoutSeconds, MAX_TIMEOUT_SECONDS));
    }

    /** 执行有界 JSON POST 请求：4xx/429/本地准入耗尽归为中性，5xx/传输/超时/坏 200 归为下游故障。 */
    <T> T postJson(
        String baseUrl,
        String key,
        int timeoutSeconds,
        ObjectMapper mapper,
        IAiResourceRepository resources,
        GatewayCircuitBreaker breaker,
        GatewayCircuitBreaker.Permit breakerPermit,
        String requestId,
        String path,
        Object payload,
        Class<T> type
    ) {
        return sendJson("POST", baseUrl, key, timeoutSeconds, mapper, resources, breaker, breakerPermit, requestId, path, payload, type);
    }

    /** 执行有界 JSON GET 请求（用于控制面拉取 Python 数据面健康遥测）。 */
    <T> T getJson(
        String baseUrl,
        String key,
        int timeoutSeconds,
        ObjectMapper mapper,
        IAiResourceRepository resources,
        GatewayCircuitBreaker breaker,
        GatewayCircuitBreaker.Permit breakerPermit,
        String requestId,
        String path,
        Class<T> type
    ) {
        return sendJson("GET", baseUrl, key, timeoutSeconds, mapper, resources, breaker, breakerPermit, requestId, path, null, type);
    }

    private <T> T sendJson(
        String method,
        String baseUrl,
        String key,
        int timeoutSeconds,
        ObjectMapper mapper,
        IAiResourceRepository resources,
        GatewayCircuitBreaker breaker,
        GatewayCircuitBreaker.Permit breakerPermit,
        String requestId,
        String path,
        Object payload,
        Class<T> type
    ) {
        CompletableFuture<HttpResponse<byte[]>> pending = null;
        AtomicReference<Runnable> activeBodyCancel = new AtomicReference<>();
        AtomicBoolean aborted = new AtomicBoolean(false);
        long started = System.nanoTime();
        int timeout = clampTimeoutSeconds(timeoutSeconds);
        // CR-07：在获取并发许可与序列化之前即锁定单调纳秒总截止时间，共享于全链路预算。
        long deadlineNanos = started + TimeUnit.SECONDS.toNanos(timeout);
        int status = 0;
        boolean success = false;
        String failureType = "RemoteStatus";
        try (var permit = resources.acquire()) {
            String requestBody = null;
            if (!"GET".equals(method)) {
                try {
                    requestBody = mapper.writeValueAsString(payload);
                } catch (JsonProcessingException e) {
                    failureType = e.getClass().getSimpleName();
                    log.debug("ai_request_serialize_failed operation={} diagnostic={}", path, FailureDiagnostics.describe(e));
                    releaseBreakerNeutral(breaker, breakerPermit);
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
            }
            long remainingNanos = deadlineNanos - System.nanoTime();
            if (remainingNanos <= 0L) {
                throw new TimeoutException("AI 请求总截止时间已耗尽");
            }
            long remainingMillis = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(remainingNanos));
            HttpRequest request;
            try {
                request = buildJsonRequest(method, baseUrl, path, key, requestBody, null, remainingMillis, requestId);
            } catch (AppException | IllegalArgumentException e) {
                failureType = e.getClass().getSimpleName();
                log.debug("ai_request_build_failed operation={} diagnostic={}", path, FailureDiagnostics.describe(e));
                releaseBreakerNeutral(breaker, breakerPermit);
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            boolean captureVectorErrorCode = isVectorErrorCodePath(path);
            pending = client.sendAsync(request, responseInfo -> {
                int rc = responseInfo.statusCode();
                if (rc / 100 == 2) {
                    BoundedHttpBodySubscriber sub = new BoundedHttpBodySubscriber(MAX_JSON_RESPONSE_BYTES);
                    Runnable prev = activeBodyCancel.getAndSet(sub::cancel);
                    if (prev != null) prev.run();
                    if (aborted.get()) sub.cancel();
                    return sub;
                }
                if (captureVectorErrorCode && (rc == 429 || rc == 503)) {
                    BoundedHttpBodySubscriber sub = new BoundedHttpBodySubscriber(MAX_VECTOR_ERROR_CODE_BYTES);
                    Runnable prev = activeBodyCancel.getAndSet(sub::cancel);
                    if (prev != null) prev.run();
                    if (aborted.get()) sub.cancel();
                    return sub;
                }
                BoundedDiscardingBodySubscriber sub = new BoundedDiscardingBodySubscriber(MAX_ERROR_DRAIN_BYTES);
                Runnable prev = activeBodyCancel.getAndSet(sub::cancel);
                if (prev != null) prev.run();
                if (aborted.get()) sub.cancel();
                return sub;
            });
            long waitNanos = deadlineNanos - System.nanoTime();
            if (waitNanos <= 0L) {
                throw new TimeoutException("AI 请求总截止时间已耗尽");
            }
            HttpResponse<byte[]> response = pending.get(waitNanos, TimeUnit.NANOSECONDS);
            status = response.statusCode();
            if (status / 100 != 2) {
                // 提取服务明确拒绝的文件输入属于用户可纠正的上传错误；不回显远端正文，也不计为下游故障。
                if ("/v1/extract".equals(path) && EXTRACT_CLIENT_REJECT_STATUSES.contains(status)) {
                    releaseBreakerNeutral(breaker, breakerPermit);
                    throw new AppException(ResponseCode.UPLOAD_INVALID);
                }
                classifyNon2xxBreaker(status, breaker, breakerPermit);
                if (captureVectorErrorCode) {
                    throw parseWhitelistedVectorUnavailable(status, response.body(), mapper);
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
        } catch (ExecutionException e) {
            Throwable rawCause = e.getCause();
            if (rawCause instanceof Error err) {
                failureType = err.getClass().getSimpleName();
                releaseBreakerNeutral(breaker, breakerPermit);
                throw err;
            }
            Exception cause = rawCause instanceof Exception ex ? ex : e;
            failureType = cause.getClass().getSimpleName();
            recordBreakerFailure(breaker, breakerPermit);
            if ((cause instanceof HttpTimeoutException || cause instanceof TimeoutException) && isVectorErrorCodePath(path)) {
                String timeoutCode = path != null && path.contains("embed") ? "EMBEDDING_TIMEOUT" : "MILVUS_TIMEOUT";
                throw new VectorSyncModels.VectorUnavailableException(timeoutCode, true, cause);
            }
            if ((cause instanceof ConnectException || cause instanceof IOException) && isVectorErrorCodePath(path)) {
                String ioCode = path != null && path.contains("embed") ? "EMBEDDING_UNAVAILABLE" : "MILVUS_UNAVAILABLE";
                throw new VectorSyncModels.VectorUnavailableException(ioCode, true, cause);
            }
            throw unavailable(cause);
        } catch (IOException | TimeoutException e) {
            failureType = e.getClass().getSimpleName();
            recordBreakerFailure(breaker, breakerPermit);
            if ((e instanceof TimeoutException || e instanceof HttpTimeoutException) && isVectorErrorCodePath(path)) {
                String timeoutCode = path != null && path.contains("embed") ? "EMBEDDING_TIMEOUT" : "MILVUS_TIMEOUT";
                throw new VectorSyncModels.VectorUnavailableException(timeoutCode, true, e);
            }
            if (e instanceof IOException && isVectorErrorCodePath(path)) {
                String ioCode = path != null && path.contains("embed") ? "EMBEDDING_UNAVAILABLE" : "MILVUS_UNAVAILABLE";
                throw new VectorSyncModels.VectorUnavailableException(ioCode, true, e);
            }
            throw unavailable(e);
        } catch (IllegalArgumentException e) {
            failureType = e.getClass().getSimpleName();
            log.debug("ai_request_invalid operation={} diagnostic={}", path, FailureDiagnostics.describe(e));
            releaseBreakerNeutral(breaker, breakerPermit);
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        } finally {
            if (!success) {
                aborted.set(true);
                // CR-07：必须先 cancel 底层 Flow.Subscription 强关 TCP，再 cancel CompletableFuture。
                Runnable cancelSub = activeBodyCancel.getAndSet(null);
                if (cancelSub != null) cancelSub.run();
            }
            releaseBreakerNeutral(breaker, breakerPermit);
            if (pending != null && !pending.isDone()) pending.cancel(true);
            if (!success) {
                log.warn(
                    "ai_dependency_failed operation={} request_id={} http_status={} exception_type={} duration_ms={}",
                    path,
                    requestId,
                    status,
                    failureType,
                    (System.nanoTime() - started) / 1_000_000
                );
            }
        }
    }

    /**
     * 执行流式 SSE POST 请求；通过原子中止围栏确保超时、中断或取消时无条件关闭底层订阅，
     * 同时在完整流读取结束前始终持有共享 AI 准入槽位。
     */
    <T> T postSseStream(
        String baseUrl,
        String key,
        int timeoutSeconds,
        ObjectMapper mapper,
        IAiResourceRepository resources,
        GatewayCircuitBreaker breaker,
        GatewayCircuitBreaker.Permit breakerPermit,
        String requestId,
        String path,
        Object payload,
        SseResponseReader<T> reader
    ) {
        return postSseStream(baseUrl, key, timeoutSeconds, mapper, resources, breaker, breakerPermit, requestId, path, payload, null, reader);
    }

    <T> T postSseStream(
        String baseUrl,
        String key,
        int timeoutSeconds,
        ObjectMapper mapper,
        IAiResourceRepository resources,
        GatewayCircuitBreaker breaker,
        GatewayCircuitBreaker.Permit breakerPermit,
        String requestId,
        String path,
        Object payload,
        BooleanSupplier cancelled,
        SseResponseReader<T> reader
    ) {
        long started = System.nanoTime();
        int timeout = clampTimeoutSeconds(timeoutSeconds);
        // CR-07：总截止时间覆盖许可排队、序列化、建连与完整 SSE 消费全周期。
        long deadline = started + TimeUnit.SECONDS.toNanos(timeout);
        CompletableFuture<HttpResponse<AiSseStreamParser.StreamChunkQueue>> future = null;
        AtomicReference<AiSseStreamParser.StreamChunkQueue> createdStream = new AtomicReference<>();
        AtomicBoolean aborted = new AtomicBoolean(false);
        boolean streamOpened = false;
        int status = 0;
        boolean success = false;
        boolean clientCancelled = false;
        String failureType = "RemoteStatus";
        try (var permit = resources.acquire()) {
            try {
                if (isCancelled(cancelled)) {
                    throw new CancellationException("AI stream cancelled");
                }
                String requestBody;
                try {
                    requestBody = mapper.writeValueAsString(payload);
                } catch (JsonProcessingException e) {
                    failureType = e.getClass().getSimpleName();
                    log.debug("ai_request_serialize_failed operation={} diagnostic={}", path, FailureDiagnostics.describe(e));
                    releaseBreakerNeutral(breaker, breakerPermit);
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
                long preSendRemainingNanos = deadline - System.nanoTime();
                if (preSendRemainingNanos <= 0L) {
                    failureType = "TimeoutException";
                    recordBreakerFailure(breaker, breakerPermit);
                    throw unavailable(new TimeoutException("AI 流式请求总截止时间已耗尽"));
                }
                long remainingMillis = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(preSendRemainingNanos));
                HttpRequest httpRequest;
                try {
                    httpRequest = buildJsonPostRequest(baseUrl, path, key, requestBody, "text/event-stream", remainingMillis, requestId);
                } catch (AppException | IllegalArgumentException e) {
                    failureType = e.getClass().getSimpleName();
                    log.debug("ai_request_build_failed operation={} diagnostic={}", path, FailureDiagnostics.describe(e));
                    releaseBreakerNeutral(breaker, breakerPermit);
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
                if (isCancelled(cancelled)) {
                    throw new CancellationException("AI stream cancelled");
                }
                future = client.sendAsync(httpRequest, responseInfo -> {
                    // 非 2xx 响应无需缓冲错误正文，直接有界丢弃并保持连接干净。
                    AiSseStreamParser.StreamChunkQueue subscriber = new AiSseStreamParser.StreamChunkQueue(
                        responseInfo.statusCode() / 100 != 2,
                        MAX_ERROR_DRAIN_BYTES
                    );
                    AiSseStreamParser.StreamChunkQueue previous = createdStream.getAndSet(subscriber);
                    if (previous != null) previous.close();
                    if (aborted.get() || isCancelled(cancelled)) subscriber.close();
                    return subscriber;
                });
                HttpResponse<AiSseStreamParser.StreamChunkQueue> response;
                try {
                    response = awaitSseResponse(future, deadline, cancelled, aborted, createdStream);
                } catch (TimeoutException e) {
                    failureType = e.getClass().getSimpleName();
                    aborted.set(true);
                    AiSseStreamParser.StreamChunkQueue sub = createdStream.get();
                    if (sub != null) sub.close();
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
                try (AiSseStreamParser.StreamChunkQueue stream = response.body()) {
                    if (status == 422) {
                        releaseBreakerNeutral(breaker, breakerPermit);
                        throw new AiGatewayService.RemoteStatusException(422);
                    }
                    if (status / 100 != 2) {
                        classifyNon2xxBreaker(status, breaker, breakerPermit);
                        throw new AppException(ResponseCode.AI_UNAVAILABLE);
                    }
                    T answer = reader.read(stream, deadline);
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
            } catch (IOException e) {
                failureType = e.getClass().getSimpleName();
                recordBreakerFailure(breaker, breakerPermit);
                throw unavailable(e);
            } catch (IllegalArgumentException e) {
                failureType = e.getClass().getSimpleName();
                log.debug("ai_request_invalid operation={} diagnostic={}", path, FailureDiagnostics.describe(e));
                releaseBreakerNeutral(breaker, breakerPermit);
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            } catch (RuntimeException e) {
                if (e instanceof AiGatewayService.RemoteStatusException) {
                    failureType = "RemoteStatus";
                } else if (e instanceof CancellationException || isCancelled(cancelled)) {
                    clientCancelled = true;
                    releaseBreakerNeutral(breaker, breakerPermit);
                } else {
                    failureType = e.getClass().getSimpleName();
                    recordBreakerFailure(breaker, breakerPermit);
                }
                throw e;
            }
        } finally {
            if (!streamOpened) {
                aborted.set(true);
            }
            if (future != null && !streamOpened) {
                if (!future.cancel(true) && future.isDone() && !future.isCancelled() && !future.isCompletedExceptionally()) {
                    HttpResponse<AiSseStreamParser.StreamChunkQueue> late = future.getNow(null);
                    if (late != null && late.body() != null) late.body().close();
                }
            }
            AiSseStreamParser.StreamChunkQueue subscriber = createdStream.get();
            if (subscriber != null) subscriber.close();
            // 若因本地准入拥塞或客户端取消等非下游健康原因退出，确保释放半开探测槽且不计入故障。
            releaseBreakerNeutral(breaker, breakerPermit);
            if (!success && !clientCancelled) {
                log.warn(
                    "ai_dependency_failed operation={} request_id={} http_status={} exception_type={} duration_ms={}",
                    path,
                    requestId,
                    status,
                    failureType,
                    (System.nanoTime() - started) / 1_000_000
                );
            }
        }
    }

    private static HttpResponse<AiSseStreamParser.StreamChunkQueue> awaitSseResponse(
        CompletableFuture<HttpResponse<AiSseStreamParser.StreamChunkQueue>> future,
        long deadline,
        BooleanSupplier cancelled,
        AtomicBoolean aborted,
        AtomicReference<AiSseStreamParser.StreamChunkQueue> createdStream
    ) throws InterruptedException, ExecutionException, TimeoutException {
        while (true) {
            if (isCancelled(cancelled)) {
                aborted.set(true);
                AiSseStreamParser.StreamChunkQueue sub = createdStream.get();
                if (sub != null) sub.close();
                future.cancel(true);
                throw new CancellationException("AI stream cancelled");
            }
            long remainingNanos = deadline - System.nanoTime();
            if (remainingNanos <= 0L) {
                throw new TimeoutException("AI 流式请求总截止时间已耗尽");
            }
            long waitNanos = cancelled == null ? remainingNanos : Math.min(remainingNanos, CANCEL_POLL_SLICE_NANOS);
            try {
                return future.get(waitNanos, TimeUnit.NANOSECONDS);
            } catch (TimeoutException sliceTimeout) {
                if (cancelled == null || deadline - System.nanoTime() <= 0L) {
                    throw sliceTimeout;
                }
            }
        }
    }

    private static boolean isCancelled(BooleanSupplier cancelled) {
        return cancelled != null && cancelled.getAsBoolean();
    }

    HttpRequest buildJsonPostRequest(String baseUrl, String path, String key, String requestBody, String acceptHeader, int timeoutSeconds, String requestId) {
        return buildJsonPostRequest(baseUrl, path, key, requestBody, acceptHeader, TimeUnit.SECONDS.toMillis(clampTimeoutSeconds(timeoutSeconds)), requestId);
    }

    HttpRequest buildJsonPostRequest(String baseUrl, String path, String key, String requestBody, String acceptHeader, long timeoutMillis, String requestId) {
        return buildJsonRequest("POST", baseUrl, path, key, requestBody, acceptHeader, timeoutMillis, requestId);
    }

    HttpRequest buildJsonRequest(
        String method,
        String baseUrl,
        String path,
        String key,
        String requestBody,
        String acceptHeader,
        long timeoutMillis,
        String requestId
    ) {
        if (baseUrl == null || baseUrl.isBlank() || !isValidServiceKey(key)) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        long safeMillis = Math.max(1L, Math.min(timeoutMillis, TimeUnit.SECONDS.toMillis(MAX_TIMEOUT_SECONDS)));
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl.replaceAll("/$", "") + path))
            .timeout(Duration.ofMillis(safeMillis))
            .header("X-Service-Key", key)
            .header(DEADLINE_HEADER, Long.toString(safeMillis));
        if (!"GET".equals(method)) {
            builder.header("Content-Type", "application/json");
        }
        if (acceptHeader != null && !acceptHeader.isBlank()) {
            if (!isSafeHeaderValue(acceptHeader)) {
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            builder.header("Accept", acceptHeader);
        }
        applyCorrelationHeaders(builder, requestId);
        if ("GET".equals(method)) {
            return builder.GET().build();
        }
        HttpRequest.BodyPublisher bodyPublisher = HttpRequest.BodyPublishers.ofString(requestBody == null ? "" : requestBody, StandardCharsets.UTF_8);
        if ("PUT".equals(method)) {
            return builder.PUT(bodyPublisher).build();
        }
        return builder.POST(bodyPublisher).build();
    }

    /** 4xx（含 429 限流/背压与调用方校验失败）不计入下游熔断故障；仅 5xx/非预期状态触发熔断统计。 */
    static void classifyNon2xxBreaker(int status, GatewayCircuitBreaker breaker, GatewayCircuitBreaker.Permit breakerPermit) {
        if (isClientOrRateLimitStatus(status)) {
            releaseBreakerNeutral(breaker, breakerPermit);
        } else {
            recordBreakerFailure(breaker, breakerPermit);
        }
    }

    static boolean isClientOrRateLimitStatus(int status) {
        return status >= 400 && status < 500;
    }

    static void recordBreakerSuccess(GatewayCircuitBreaker breaker, GatewayCircuitBreaker.Permit permit) {
        if (breaker != null && permit != null) breaker.recordSuccess(permit);
    }

    static void recordBreakerFailure(GatewayCircuitBreaker breaker, GatewayCircuitBreaker.Permit permit) {
        if (breaker != null && permit != null) breaker.recordFailure(permit);
    }

    static void releaseBreakerNeutral(GatewayCircuitBreaker breaker, GatewayCircuitBreaker.Permit permit) {
        if (breaker != null && permit != null) breaker.releaseNeutral(permit);
    }

    /** 校验 MDC 中的 requestId，严格拒绝控制字符与头注入内容；无效时生成新 UUID。 */
    String resolveRequestId() {
        return sanitizeRequestId(MDC.get("requestId"));
    }

    String sanitizeRequestId(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > MAX_REQUEST_ID_LENGTH || !isSafeHeaderToken(raw)) {
            return UUID.randomUUID().toString();
        }
        return raw;
    }

    /** 向下游透传安全请求 ID 与符合 W3C Trace Context Level 1 的 traceparent（严格拒绝 CRLF/控制字符）。 */
    void applyCorrelationHeaders(HttpRequest.Builder builder, String requestId) {
        builder.header("X-Request-ID", sanitizeRequestId(requestId));
        String traceparent = validTraceparent(MDC.get("traceparent"));
        if (traceparent != null) {
            builder.header("traceparent", traceparent);
        }
    }

    /** 校验 W3C traceparent（00-<32位小写hex>-<16位小写hex>-<2位小写hex>），在裁剪前拒绝一切控制字符与非 ASCII。 */
    String validTraceparent(String raw) {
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

    private static boolean isVectorErrorCodePath(String path) {
        return path != null && (path.startsWith("/v1/vectors/") || "/v1/products/search".equals(path));
    }

    /** 仅提取白名单静态枚举 errorCode 与布尔 retryable，绝不保留 detail/reason 或任何原始错误字节。 */
    private static VectorSyncModels.VectorUnavailableException parseWhitelistedVectorUnavailable(int status, byte[] body, ObjectMapper mapper) {
        String defaultCode = status == 429 ? "EMBEDDING_RATE_LIMITED" : "AI_UNAVAILABLE";
        boolean retryable = status == 429 || status >= 500;
        if (body != null && body.length > 0 && body.length <= MAX_VECTOR_ERROR_CODE_BYTES && mapper != null) {
            try {
                JsonNode root = mapper.readTree(body);
                if (root != null && root.isObject()) {
                    String rawCode = root.path("errorCode").asText("");
                    if (!rawCode.isBlank()) {
                        defaultCode = VectorSyncModels.sanitizeErrorCode(rawCode);
                    }
                    if (root.has("retryable") && root.get("retryable").isBoolean()) {
                        retryable = root.get("retryable").asBoolean();
                    }
                }
            } catch (Exception ignored) {
                // 忽略格式异常，统一回退至静态白名单默认故障码。
            }
        }
        return new VectorSyncModels.VectorUnavailableException(defaultCode, retryable);
    }

    private static AppException unavailable(Exception cause) {
        return new AppException(ResponseCode.AI_UNAVAILABLE.getCode(), ResponseCode.AI_UNAVAILABLE.getInfo(), cause);
    }

    /** 有界丢弃非 2xx 错误响应体：避免读取下游正文或被超大错误包拖垮，并在取消时立刻强关底层流。 */
    static final class BoundedDiscardingBodySubscriber implements HttpResponse.BodySubscriber<byte[]> {

        private final int limit;
        private final CompletableFuture<byte[]> result = new CompletableFuture<>();
        private final AtomicReference<Flow.Subscription> subscriptionRef = new AtomicReference<>();
        private final AtomicBoolean cancelled = new AtomicBoolean(false);
        private int discarded;

        BoundedDiscardingBodySubscriber(int limit) {
            this.limit = Math.max(1, limit);
        }

        void cancel() {
            cancelled.set(true);
            Flow.Subscription sub = subscriptionRef.getAndSet(null);
            if (sub != null) sub.cancel();
            result.complete(EMPTY_BYTES);
        }

        @Override
        public CompletionStage<byte[]> getBody() {
            return result;
        }

        @Override
        public void onSubscribe(Flow.Subscription subscription) {
            if (cancelled.get()) {
                subscription.cancel();
                result.complete(EMPTY_BYTES);
                return;
            }
            subscriptionRef.set(subscription);
            if (cancelled.get()) {
                Flow.Subscription current = subscriptionRef.getAndSet(null);
                if (current != null) current.cancel();
                result.complete(EMPTY_BYTES);
                return;
            }
            subscription.request(Long.MAX_VALUE);
        }

        @Override
        public void onNext(List<ByteBuffer> buffers) {
            if (cancelled.get() || result.isDone()) return;
            for (ByteBuffer buffer : buffers) {
                int remaining = buffer.remaining();
                buffer.position(buffer.limit());
                if (remaining > limit - discarded) {
                    Flow.Subscription sub = subscriptionRef.getAndSet(null);
                    if (sub != null) sub.cancel();
                    result.complete(EMPTY_BYTES);
                    return;
                }
                discarded += remaining;
            }
        }

        @Override
        public void onError(Throwable failure) {
            subscriptionRef.set(null);
            result.complete(EMPTY_BYTES);
        }

        @Override
        public void onComplete() {
            subscriptionRef.set(null);
            result.complete(EMPTY_BYTES);
        }
    }
}
