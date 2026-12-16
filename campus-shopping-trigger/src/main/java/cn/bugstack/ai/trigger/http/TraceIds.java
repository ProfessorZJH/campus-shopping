package cn.bugstack.ai.trigger.http;

import org.slf4j.MDC;

/** 读取当前请求 MDC 链路标识，与 RequestCorrelationFilter 写入的 X-Request-ID / traceparent 一致。 */
public final class TraceIds {

    private TraceIds() {}

    public static String current() {
        String traceId = MDC.get("traceId");
        if (traceId != null && !traceId.isBlank()) {
            return traceId;
        }
        String requestId = MDC.get("requestId");
        if (requestId != null && !requestId.isBlank()) {
            return requestId;
        }
        return null;
    }
}
