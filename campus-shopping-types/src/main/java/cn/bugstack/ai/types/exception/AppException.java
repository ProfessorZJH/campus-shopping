package cn.bugstack.ai.types.exception;

import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

/**
 * 统一业务异常。
 * 业务码供客户端识别，错误详情保存在 RuntimeException 的 message 中，方便日志与异常链排查。
 */
public class AppException extends RuntimeException {

    private static final long serialVersionUID = 5317680961212299217L;
    private static final Set<String> ALLOWED_DETAIL_KEYS = Set.of("fields", "retryAfterSeconds", "allowMethods");

    /** 强类型业务响应码 */
    private final ResponseCode responseCode;

    /** 业务异常码 */
    private final String code;

    /** 可安全向调用者展示的业务提示 */
    private final String info;

    /** 可选限流重试等待秒数（<=0 表示未指定） */
    private final long retryAfterSeconds;

    /** 可选白名单脱敏上下文 */
    private final Map<String, Object> details;

    public ResponseCode getResponseCode() {
        return responseCode;
    }

    public int getHttpStatus() {
        return responseCode.getHttpStatus();
    }

    public String getCode() {
        return code;
    }

    public String getInfo() {
        return info;
    }

    public long getRetryAfterSeconds() {
        return retryAfterSeconds;
    }

    public Map<String, Object> getDetails() {
        return details;
    }

    public AppException(ResponseCode responseCode) {
        this(responseCode, null, null, 0L, null);
    }

    public AppException(ResponseCode responseCode, Throwable cause) {
        this(responseCode, null, null, 0L, cause);
    }

    public AppException(ResponseCode responseCode, String message) {
        this(responseCode, message, null, 0L, null);
    }

    public AppException(ResponseCode responseCode, String message, Throwable cause) {
        this(responseCode, message, null, 0L, cause);
    }

    public AppException(ResponseCode responseCode, long retryAfterSeconds) {
        this(responseCode, null, null, retryAfterSeconds, null);
    }

    public AppException(ResponseCode responseCode, long retryAfterSeconds, Throwable cause) {
        this(responseCode, null, null, retryAfterSeconds, cause);
    }

    public AppException(ResponseCode responseCode, String message, Map<String, Object> details, long retryAfterSeconds, Throwable cause) {
        super(safeInfo(requireKnown(responseCode), message), cause);
        ResponseCode known = requireKnown(responseCode);
        this.responseCode = known;
        this.code = known.getCode();
        this.info = safeInfo(known, message);
        this.retryAfterSeconds = Math.max(0L, retryAfterSeconds);
        this.details = sanitizeDetails(details, this.retryAfterSeconds);
    }

    public AppException(String code) {
        this(ResponseCode.fromCode(code));
    }

    public AppException(String code, Throwable cause) {
        this(ResponseCode.fromCode(code), cause);
    }

    public AppException(String code, String message) {
        this(code, message, null);
    }

    public AppException(String code, String message, Throwable cause) {
        this(ResponseCode.fromCode(code), message, null, 0L, cause);
    }

    public static AppException rateLimited(ResponseCode responseCode, long retryAfterSeconds) {
        return new AppException(responseCode, null, null, Math.max(1L, retryAfterSeconds), null);
    }

    public static AppException rateLimited(ResponseCode responseCode, long retryAfterSeconds, Throwable cause) {
        return new AppException(responseCode, null, null, Math.max(1L, retryAfterSeconds), cause);
    }

    private static ResponseCode requireKnown(ResponseCode responseCode) {
        if (responseCode == null) {
            throw new IllegalArgumentException("响应码不能为空");
        }
        return responseCode;
    }

    private static String safeInfo(ResponseCode known, String message) {
        return message == null || message.isBlank() ? known.getInfo() : message;
    }

    private static Map<String, Object> sanitizeDetails(Map<String, Object> raw, long retryAfterSeconds) {
        if ((raw == null || raw.isEmpty()) && retryAfterSeconds <= 0L) {
            return null;
        }
        Map<String, Object> safe = new LinkedHashMap<>();
        if (raw != null) {
            for (Map.Entry<String, Object> entry : raw.entrySet()) {
                if (entry.getKey() != null && ALLOWED_DETAIL_KEYS.contains(entry.getKey()) && entry.getValue() != null) {
                    safe.put(entry.getKey(), entry.getValue());
                }
            }
        }
        if (retryAfterSeconds > 0L) {
            safe.put("retryAfterSeconds", retryAfterSeconds);
        }
        return safe.isEmpty() ? null : Collections.unmodifiableMap(safe);
    }

    public boolean isOperationalFailure() {
        return responseCode.isOperationalFailure();
    }
}
