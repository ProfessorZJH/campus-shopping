package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

/** 统一响应信封构造；成功路径由 Controller 调用，失败路径专供 GlobalApiExceptionHandler / ApiErrorWriter 调用。 */
final class ApiResponses {

    private static final Set<String> ALLOWED_DETAIL_KEYS = Set.of("fields", "retryAfterSeconds", "allowMethods");

    private ApiResponses() {}

    static <T> Response<T> success(T value) {
        return Response.<T>builder().code(ResponseCode.SUCCESS.getCode()).info(ResponseCode.SUCCESS.getInfo()).data(value).traceId(TraceIds.current()).build();
    }

    static Response<Void> rejected(ResponseCode code, String info, Map<String, Object> details) {
        ResponseCode effective = code == null ? ResponseCode.UN_ERROR : code;
        String sanitized = ObservabilityMetricsRegistry.sanitizeText(info);
        String safeInfo = sanitized.isBlank() ? effective.getInfo() : sanitized;
        return Response.<Void>builder()
            .code(effective.getCode())
            .info(safeInfo)
            .data(null)
            .traceId(TraceIds.current())
            .details(sanitizeDetails(details))
            .build();
    }

    static Map<String, Object> sanitizeDetails(Map<String, Object> raw) {
        if (raw == null || raw.isEmpty()) {
            return null;
        }
        Map<String, Object> safe = new LinkedHashMap<>();
        for (Map.Entry<String, Object> entry : raw.entrySet()) {
            if (entry.getKey() != null && ALLOWED_DETAIL_KEYS.contains(entry.getKey()) && entry.getValue() != null) {
                safe.put(entry.getKey(), entry.getValue());
            }
        }
        return safe.isEmpty() ? null : Collections.unmodifiableMap(safe);
    }
}
