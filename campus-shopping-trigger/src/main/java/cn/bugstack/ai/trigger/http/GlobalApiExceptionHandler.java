package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.TypeMismatchException;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.dao.DeadlockLoserDataAccessException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.core.AuthenticationException;
import org.springframework.security.web.csrf.CsrfException;
import org.springframework.validation.BindException;
import org.springframework.validation.FieldError;
import org.springframework.web.HttpMediaTypeNotAcceptableException;
import org.springframework.web.HttpMediaTypeNotSupportedException;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.MissingRequestHeaderException;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.bind.ServletRequestBindingException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.context.request.async.AsyncRequestNotUsableException;
import org.springframework.web.context.request.async.AsyncRequestTimeoutException;
import org.springframework.web.method.annotation.HandlerMethodValidationException;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;
import org.springframework.web.multipart.MaxUploadSizeExceededException;
import org.springframework.web.servlet.NoHandlerFoundException;
import org.springframework.web.servlet.resource.NoResourceFoundException;

/**
 * 唯一全站 API 全局异常处理器（ADR-027）：
 * 仅拦截 /api/** 且未提交响应头的请求；非 /api/** 交回默认处理，已提交响应（如 SSE 流）绝不二次写体。
 */
@Slf4j
@RestControllerAdvice
@Order(Ordered.HIGHEST_PRECEDENCE)
public class GlobalApiExceptionHandler {

    private static final String OBSERVABILITY_METRICS_SUFFIX = "/admin/observability/metrics";
    private static final String CONSTRAINT_VIOLATION_CLASS_NAME = "jakarta.validation.ConstraintViolationException";
    private static final Class<?> CONSTRAINT_VIOLATION_EXCEPTION_TYPE = resolveOptionalClass(CONSTRAINT_VIOLATION_CLASS_NAME);
    private static final int MAX_FIELD_ERRORS = 20;
    private static final int MAX_FIELD_NAME_LEN = 64;
    private static final int MAX_REASON_LEN = 120;

    private final ObjectMapper objectMapper;

    public GlobalApiExceptionHandler(ObjectMapper objectMapper) {
        this.objectMapper = objectMapper == null ? new ObjectMapper() : objectMapper;
    }

    @ExceptionHandler(AppException.class)
    public ResponseEntity<Response<Void>> handleAppException(AppException ex, HttpServletRequest request, HttpServletResponse response) throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        ControllerFailures.record(log, ex);
        ResponseCode code = ex.getResponseCode();
        HttpHeaders headers = buildSecurityHeaders(code.getHttpStatus(), ex.getRetryAfterSeconds(), null);
        return buildErrorResponse(request, response, code.getHttpStatus(), code, ex.getInfo(), ex.getDetails(), headers);
    }

    @ExceptionHandler(AiTurnCancelledException.class)
    public ResponseEntity<Response<Void>> handleAiTurnCancelled(AiTurnCancelledException ex, HttpServletRequest request, HttpServletResponse response)
        throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        log.warn("业务请求拒绝 code={}", ResponseCode.AI_TURN_CANCELLED.getCode());
        return buildErrorResponse(
            request,
            response,
            ResponseCode.AI_TURN_CANCELLED.getHttpStatus(),
            ResponseCode.AI_TURN_CANCELLED,
            ResponseCode.AI_TURN_CANCELLED.getInfo(),
            null,
            null
        );
    }

    @ExceptionHandler({ RequestBodyLimitFilter.PayloadTooLargeException.class, MaxUploadSizeExceededException.class })
    public ResponseEntity<Response<Void>> handlePayloadTooLarge(Exception ex, HttpServletRequest request, HttpServletResponse response) throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        return buildErrorResponse(
            request,
            response,
            ResponseCode.REQUEST_TOO_LARGE.getHttpStatus(),
            ResponseCode.REQUEST_TOO_LARGE,
            ResponseCode.REQUEST_TOO_LARGE.getInfo(),
            null,
            null
        );
    }

    @ExceptionHandler({ MethodArgumentNotValidException.class, BindException.class, HandlerMethodValidationException.class })
    public ResponseEntity<Response<Void>> handleValidationFailure(Exception ex, HttpServletRequest request, HttpServletResponse response) throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        List<Map<String, String>> fields = extractValidationFields(ex);
        Map<String, Object> details = fields.isEmpty() ? null : Map.of("fields", fields);
        return buildErrorResponse(
            request,
            response,
            ResponseCode.ILLEGAL_PARAMETER.getHttpStatus(),
            ResponseCode.ILLEGAL_PARAMETER,
            ResponseCode.ILLEGAL_PARAMETER.getInfo(),
            details,
            null
        );
    }

    @ExceptionHandler({
        HttpMessageNotReadableException.class,
        MethodArgumentTypeMismatchException.class,
        TypeMismatchException.class,
        ServletRequestBindingException.class,
        MissingServletRequestParameterException.class,
        MissingRequestHeaderException.class,
    })
    public ResponseEntity<Response<Void>> handleProtocolBadRequest(Exception ex, HttpServletRequest request, HttpServletResponse response) throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        if (RequestBodyLimitFilter.isTooLarge(ex)) {
            return buildErrorResponse(
                request,
                response,
                ResponseCode.REQUEST_TOO_LARGE.getHttpStatus(),
                ResponseCode.REQUEST_TOO_LARGE,
                ResponseCode.REQUEST_TOO_LARGE.getInfo(),
                null,
                null
            );
        }
        String safeInfo = ResponseCode.ILLEGAL_PARAMETER.getInfo();
        if (ex instanceof MethodArgumentTypeMismatchException mismatch) {
            String name = mismatch.getName();
            if ("minPriceCent".equals(name) || "maxPriceCent".equals(name)) {
                safeInfo = "价格条件必须为非负整数（单位：分）";
            }
        }
        return buildErrorResponse(request, response, ResponseCode.ILLEGAL_PARAMETER.getHttpStatus(), ResponseCode.ILLEGAL_PARAMETER, safeInfo, null, null);
    }

    @ExceptionHandler(AuthenticationException.class)
    public ResponseEntity<Response<Void>> handleAuthentication(AuthenticationException ex, HttpServletRequest request, HttpServletResponse response)
        throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed(HttpStatus.UNAUTHORIZED);
        }
        HttpHeaders headers = buildSecurityHeaders(ResponseCode.AUTH_UNAUTHENTICATED.getHttpStatus(), 0L, null);
        return buildErrorResponse(
            request,
            response,
            ResponseCode.AUTH_UNAUTHENTICATED.getHttpStatus(),
            ResponseCode.AUTH_UNAUTHENTICATED,
            ResponseCode.AUTH_UNAUTHENTICATED.getInfo(),
            null,
            headers
        );
    }

    @ExceptionHandler(AccessDeniedException.class)
    public ResponseEntity<Response<Void>> handleAccessDenied(AccessDeniedException ex, HttpServletRequest request, HttpServletResponse response)
        throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed(HttpStatus.FORBIDDEN);
        }
        ResponseCode code = ex instanceof CsrfException ? ResponseCode.AUTH_CSRF_INVALID : ResponseCode.AUTH_FORBIDDEN;
        HttpHeaders headers = buildSecurityHeaders(code.getHttpStatus(), 0L, null);
        return buildErrorResponse(request, response, code.getHttpStatus(), code, code.getInfo(), null, headers);
    }

    @ExceptionHandler({ NoResourceFoundException.class, NoHandlerFoundException.class })
    public ResponseEntity<Response<Void>> handleNotFound(Exception ex, HttpServletRequest request, HttpServletResponse response) throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        return buildErrorResponse(
            request,
            response,
            ResponseCode.NOT_FOUND.getHttpStatus(),
            ResponseCode.NOT_FOUND,
            ResponseCode.NOT_FOUND.getInfo(),
            null,
            null
        );
    }

    @ExceptionHandler(HttpRequestMethodNotSupportedException.class)
    public ResponseEntity<Response<Void>> handleMethodNotAllowed(
        HttpRequestMethodNotSupportedException ex,
        HttpServletRequest request,
        HttpServletResponse response
    ) throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        List<String> allowed = new ArrayList<>();
        Set<HttpMethod> methods = ex.getSupportedHttpMethods();
        if (methods != null) {
            for (HttpMethod method : methods) {
                allowed.add(method.name());
            }
        } else if (ex.getSupportedMethods() != null) {
            Collections.addAll(allowed, ex.getSupportedMethods());
        }
        Collections.sort(allowed);
        HttpHeaders headers = new HttpHeaders();
        if (!allowed.isEmpty()) {
            headers.set(HttpHeaders.ALLOW, String.join(", ", allowed));
        }
        Map<String, Object> details = allowed.isEmpty() ? null : Map.of("allowMethods", List.copyOf(allowed));
        return buildErrorResponse(
            request,
            response,
            ResponseCode.METHOD_NOT_ALLOWED.getHttpStatus(),
            ResponseCode.METHOD_NOT_ALLOWED,
            ResponseCode.METHOD_NOT_ALLOWED.getInfo(),
            details,
            headers
        );
    }

    @ExceptionHandler(HttpMediaTypeNotSupportedException.class)
    public ResponseEntity<Response<Void>> handleUnsupportedMediaType(
        HttpMediaTypeNotSupportedException ex,
        HttpServletRequest request,
        HttpServletResponse response
    ) throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        return buildErrorResponse(
            request,
            response,
            ResponseCode.MEDIA_TYPE_UNSUPPORTED.getHttpStatus(),
            ResponseCode.MEDIA_TYPE_UNSUPPORTED,
            ResponseCode.MEDIA_TYPE_UNSUPPORTED.getInfo(),
            null,
            null
        );
    }

    @ExceptionHandler(HttpMediaTypeNotAcceptableException.class)
    public ResponseEntity<Response<Void>> handleNotAcceptable(HttpMediaTypeNotAcceptableException ex, HttpServletRequest request, HttpServletResponse response)
        throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        if (response != null) {
            ApiErrorWriter.write(objectMapper, response, ResponseCode.MEDIA_TYPE_NOT_ACCEPTABLE);
            return null;
        }
        return ResponseEntity.status(ResponseCode.MEDIA_TYPE_NOT_ACCEPTABLE.getHttpStatus())
            .contentType(MediaType.APPLICATION_JSON)
            .body(ApiResponses.rejected(ResponseCode.MEDIA_TYPE_NOT_ACCEPTABLE, ResponseCode.MEDIA_TYPE_NOT_ACCEPTABLE.getInfo(), null));
    }

    @ExceptionHandler({ OptimisticLockingFailureException.class, CannotAcquireLockException.class, DeadlockLoserDataAccessException.class })
    public ResponseEntity<Response<Void>> handleDataConflict(Exception ex, HttpServletRequest request, HttpServletResponse response) throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        log.warn("数据并发冲突 code={} diagnostic={}", ResponseCode.STATE_CONFLICT.getCode(), FailureDiagnostics.describe(ex));
        return buildErrorResponse(
            request,
            response,
            ResponseCode.STATE_CONFLICT.getHttpStatus(),
            ResponseCode.STATE_CONFLICT,
            ResponseCode.STATE_CONFLICT.getInfo(),
            null,
            null
        );
    }

    @ExceptionHandler(DuplicateKeyException.class)
    public ResponseEntity<Response<Void>> handleDuplicateKey(DuplicateKeyException ex, HttpServletRequest request, HttpServletResponse response)
        throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        // 已知业务唯一键冲突应由仓储显式译为 AppException；未翻译的兜底为 500，避免伪装为业务 409。
        ControllerFailures.unexpected(log, ex);
        return buildErrorResponse(request, response, ResponseCode.UN_ERROR.getHttpStatus(), ResponseCode.UN_ERROR, ResponseCode.UN_ERROR.getInfo(), null, null);
    }

    @ExceptionHandler({ AsyncRequestNotUsableException.class, AsyncRequestTimeoutException.class })
    public ResponseEntity<Response<Void>> handleClientDisconnect(Exception ex, HttpServletRequest request, HttpServletResponse response) throws Exception {
        if (!isApiRequest(request)) {
            throw ex;
        }
        log.debug("async_client_disconnected diagnostic={}", FailureDiagnostics.describe(ex));
        return null;
    }

    @ExceptionHandler(Exception.class)
    public ResponseEntity<Response<Void>> handleUnexpected(Exception ex, HttpServletRequest request, HttpServletResponse response) throws Exception {
        if (!checkApiScope(ex, request, response)) {
            return null;
        }
        if (isClientDisconnect(ex)) {
            log.debug("client_io_disconnected diagnostic={}", FailureDiagnostics.describe(ex));
            return null;
        }
        if (isObservabilityMetrics(request)) {
            return metricsFailClosed();
        }
        if (RequestBodyLimitFilter.isTooLarge(ex)) {
            return buildErrorResponse(
                request,
                response,
                ResponseCode.REQUEST_TOO_LARGE.getHttpStatus(),
                ResponseCode.REQUEST_TOO_LARGE,
                ResponseCode.REQUEST_TOO_LARGE.getInfo(),
                null,
                null
            );
        }
        if (isConstraintViolationException(ex)) {
            List<Map<String, String>> fields = extractConstraintViolationFields(ex);
            Map<String, Object> details = fields.isEmpty() ? null : Map.of("fields", fields);
            return buildErrorResponse(
                request,
                response,
                ResponseCode.ILLEGAL_PARAMETER.getHttpStatus(),
                ResponseCode.ILLEGAL_PARAMETER,
                ResponseCode.ILLEGAL_PARAMETER.getInfo(),
                details,
                null
            );
        }
        if (isRedisFailure(ex)) {
            ControllerFailures.unexpected(log, ex);
            HttpHeaders headers = buildSecurityHeaders(ResponseCode.SERVICE_UNAVAILABLE.getHttpStatus(), 0L, null);
            return buildErrorResponse(
                request,
                response,
                ResponseCode.SERVICE_UNAVAILABLE.getHttpStatus(),
                ResponseCode.SERVICE_UNAVAILABLE,
                ResponseCode.SERVICE_UNAVAILABLE.getInfo(),
                null,
                headers
            );
        }
        ControllerFailures.unexpected(log, ex);
        return buildErrorResponse(request, response, ResponseCode.UN_ERROR.getHttpStatus(), ResponseCode.UN_ERROR, ResponseCode.UN_ERROR.getInfo(), null, null);
    }

    private boolean checkApiScope(Exception ex, HttpServletRequest request, HttpServletResponse response) throws Exception {
        if (response != null && response.isCommitted()) {
            log.debug("response_already_committed diagnostic={}", FailureDiagnostics.describe(ex));
            return false;
        }
        if (!isApiRequest(request)) {
            throw ex;
        }
        return true;
    }

    private ResponseEntity<Response<Void>> buildErrorResponse(
        HttpServletRequest request,
        HttpServletResponse response,
        int status,
        ResponseCode code,
        String safeInfo,
        Map<String, Object> details,
        HttpHeaders extraHeaders
    ) throws IOException {
        if (response != null && !acceptsJson(request)) {
            if (extraHeaders != null) {
                extraHeaders.forEach((name, values) -> {
                    if (values != null && !values.isEmpty()) {
                        response.setHeader(name, String.join(", ", values));
                    }
                });
            }
            ApiErrorWriter.write(objectMapper, response, status, code, safeInfo, details);
            return null;
        }
        ResponseEntity.BodyBuilder builder = ResponseEntity.status(status).contentType(MediaType.APPLICATION_JSON);
        if (extraHeaders != null && !extraHeaders.isEmpty()) {
            builder.headers(extraHeaders);
        }
        return builder.body(ApiResponses.rejected(code, safeInfo, details));
    }

    private static HttpHeaders buildSecurityHeaders(int status, long retryAfterSeconds, String allowHeader) {
        HttpHeaders headers = new HttpHeaders();
        if (retryAfterSeconds > 0L) {
            headers.set(HttpHeaders.RETRY_AFTER, Long.toString(retryAfterSeconds));
        }
        if (status == 401 || status == 403 || status == 429 || status == 503) {
            headers.set(HttpHeaders.CACHE_CONTROL, "no-store");
        }
        if (allowHeader != null && !allowHeader.isBlank()) {
            headers.set(HttpHeaders.ALLOW, allowHeader);
        }
        return headers;
    }

    private static ResponseEntity<Response<Void>> metricsFailClosed() {
        return metricsFailClosed(HttpStatus.INTERNAL_SERVER_ERROR);
    }

    private static ResponseEntity<Response<Void>> metricsFailClosed(HttpStatus status) {
        return ResponseEntity.status(status)
            .header(HttpHeaders.CACHE_CONTROL, "no-store")
            .header(HttpHeaders.PRAGMA, "no-cache")
            .header("X-Content-Type-Options", "nosniff")
            .build();
    }

    private static boolean isApiRequest(HttpServletRequest request) {
        if (request == null) {
            return true;
        }
        String uri = request.getRequestURI();
        if (uri == null || uri.isEmpty()) {
            return false;
        }
        String ctx = request.getContextPath();
        String prefix = (ctx == null ? "" : ctx) + "/api/";
        return uri.startsWith(prefix);
    }

    private static boolean isObservabilityMetrics(HttpServletRequest request) {
        if (request == null) {
            return false;
        }
        String uri = request.getRequestURI();
        return uri != null && uri.endsWith(OBSERVABILITY_METRICS_SUFFIX);
    }

    private static boolean acceptsJson(HttpServletRequest request) {
        if (request == null) {
            return true;
        }
        String accept = request.getHeader(HttpHeaders.ACCEPT);
        if (accept == null || accept.isBlank()) {
            return true;
        }
        String lower = accept.toLowerCase(Locale.ROOT);
        return lower.contains("application/json") || lower.contains("*/*") || lower.contains("application/*");
    }

    private static boolean isRedisFailure(Throwable error) {
        Throwable cause = error;
        for (int i = 0; cause != null && i < 20; i++, cause = cause.getCause()) {
            String name = cause.getClass().getName();
            if (name.startsWith("org.redisson.") || "org.springframework.data.redis.RedisConnectionFailureException".equals(name)) {
                return true;
            }
        }
        return false;
    }

    private static boolean isClientDisconnect(Throwable error) {
        Throwable cause = error;
        for (int i = 0; cause != null && i < 20; i++, cause = cause.getCause()) {
            if (cause instanceof AsyncRequestNotUsableException || cause instanceof AsyncRequestTimeoutException) {
                return true;
            }
            if (cause instanceof IOException) {
                String msg = cause.getMessage();
                if (msg != null) {
                    String lower = msg.toLowerCase(Locale.ROOT);
                    if (lower.contains("broken pipe") || lower.contains("connection reset") || lower.contains("aborted") || lower.contains("closed")) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    private static Class<?> resolveOptionalClass(String className) {
        try {
            return Class.forName(className, false, GlobalApiExceptionHandler.class.getClassLoader());
        } catch (ClassNotFoundException | LinkageError ignored) {
            return null;
        }
    }

    private static boolean isConstraintViolationException(Throwable ex) {
        if (ex == null) {
            return false;
        }
        if (CONSTRAINT_VIOLATION_EXCEPTION_TYPE != null && CONSTRAINT_VIOLATION_EXCEPTION_TYPE.isInstance(ex)) {
            return true;
        }
        for (Class<?> type = ex.getClass(); type != null && type != Object.class; type = type.getSuperclass()) {
            if (CONSTRAINT_VIOLATION_CLASS_NAME.equals(type.getName())) {
                return true;
            }
        }
        return false;
    }

    private static List<Map<String, String>> extractValidationFields(Exception ex) {
        List<Map<String, String>> fields = new ArrayList<>();
        if (ex instanceof BindException bindException) {
            for (FieldError err : bindException.getBindingResult().getFieldErrors()) {
                fields.add(Map.of("field", sanitizeFieldName(err.getField()), "reason", sanitizeReason(err.getDefaultMessage())));
                if (fields.size() >= MAX_FIELD_ERRORS) {
                    break;
                }
            }
        } else if (ex instanceof HandlerMethodValidationException validationException) {
            for (var result : validationException.getParameterValidationResults()) {
                String paramName = result.getMethodParameter().getParameterName();
                for (var error : result.getResolvableErrors()) {
                    fields.add(Map.of("field", sanitizeFieldName(paramName), "reason", sanitizeReason(error.getDefaultMessage())));
                    if (fields.size() >= MAX_FIELD_ERRORS) {
                        return List.copyOf(fields);
                    }
                }
            }
        }
        return fields.isEmpty() ? List.of() : List.copyOf(fields);
    }

    private static List<Map<String, String>> extractConstraintViolationFields(Exception ex) {
        List<Map<String, String>> fields = new ArrayList<>();
        try {
            Method getter = ex.getClass().getMethod("getConstraintViolations");
            Object result = getter.invoke(ex);
            if (result instanceof Collection<?> violations) {
                for (Object violation : violations) {
                    if (violation == null) continue;
                    Object path = violation.getClass().getMethod("getPropertyPath").invoke(violation);
                    Object msg = violation.getClass().getMethod("getMessage").invoke(violation);
                    fields.add(
                        Map.of("field", sanitizeFieldName(path == null ? null : path.toString()), "reason", sanitizeReason(msg == null ? null : msg.toString()))
                    );
                    if (fields.size() >= MAX_FIELD_ERRORS) {
                        break;
                    }
                }
            }
        } catch (ReflectiveOperationException error) {
            log.warn("constraint_violation_extract_failed diagnostic={}", FailureDiagnostics.describe(error));
        }
        return fields.isEmpty() ? List.of() : List.copyOf(fields);
    }

    private static String sanitizeFieldName(String raw) {
        if (raw == null || raw.isBlank()) {
            return "parameter";
        }
        StringBuilder sb = new StringBuilder(Math.min(raw.length(), MAX_FIELD_NAME_LEN));
        for (int i = 0; i < raw.length() && sb.length() < MAX_FIELD_NAME_LEN; i++) {
            char ch = raw.charAt(i);
            if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '.' || ch == '_' || ch == '[' || ch == ']') {
                sb.append(ch);
            }
        }
        return sb.isEmpty() ? "parameter" : sb.toString();
    }

    private static String sanitizeReason(String raw) {
        if (raw == null || raw.isBlank()) {
            return "参数校验失败";
        }
        String trimmed = raw.strip();
        if (trimmed.length() > MAX_REASON_LEN) {
            return "参数校验失败";
        }
        for (int i = 0; i < trimmed.length(); i++) {
            char ch = trimmed.charAt(i);
            if (Character.isISOControl(ch)) {
                return "参数校验失败";
            }
        }
        String sanitized = ObservabilityMetricsRegistry.sanitizeText(trimmed);
        return sanitized.isBlank() ? "参数校验失败" : sanitized;
    }
}
