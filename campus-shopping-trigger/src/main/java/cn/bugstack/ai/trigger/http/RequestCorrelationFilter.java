package cn.bugstack.ai.trigger.http;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * 服务端生成关联 ID，不信任调用方提交的 requestId；同时支持 W3C traceparent 链路透传校验与 HTTP 延迟指标采集。
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class RequestCorrelationFilter extends OncePerRequestFilter {

    static final String TRACEPARENT_HEADER = "traceparent";
    private static final Pattern TRACEPARENT_PATTERN = Pattern.compile("^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$");
    private static final String ZERO_TRACE_ID = "00000000000000000000000000000000";
    private static final String ZERO_SPAN_ID = "0000000000000000";

    private final ObservabilityMetricsRegistry metrics;

    @Autowired
    public RequestCorrelationFilter(ObservabilityMetricsRegistry metrics) {
        this.metrics = metrics;
    }

    public RequestCorrelationFilter() {
        this(null);
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain) throws ServletException, IOException {
        String prevRequestId = MDC.get("requestId");
        String prevTraceId = MDC.get("traceId");
        String prevSpanId = MDC.get("spanId");
        String prevTraceparent = MDC.get("traceparent");

        String requestId = UUID.randomUUID().toString();
        TraceContext trace = resolveTrace(request.getHeader(TRACEPARENT_HEADER));

        MDC.put("requestId", requestId);
        MDC.put("traceId", trace.traceId());
        MDC.put("spanId", trace.spanId());
        MDC.put("traceparent", trace.traceparent());
        response.setHeader("X-Request-ID", requestId);
        response.setHeader(TRACEPARENT_HEADER, trace.traceparent());

        long startNanos = System.nanoTime();
        if (metrics != null) metrics.onRequestStart();
        boolean failed = false;
        try {
            chain.doFilter(request, response);
        } catch (ServletException | IOException | RuntimeException | Error e) {
            failed = true;
            throw e;
        } finally {
            if (metrics != null) {
                int status = response.getStatus();
                if (failed && status < 400) status = HttpServletResponse.SC_INTERNAL_SERVER_ERROR;
                metrics.recordHttpRequest(request.getMethod(), request.getRequestURI(), status, System.nanoTime() - startNanos);
                metrics.onRequestEnd();
            }
            restoreMdc("requestId", prevRequestId);
            restoreMdc("traceId", prevTraceId);
            restoreMdc("spanId", prevSpanId);
            restoreMdc("traceparent", prevTraceparent);
        }
    }

    static TraceContext resolveTrace(String incomingHeader) {
        String traceId = null;
        String flags = "01";
        if (incomingHeader != null) {
            Matcher matcher = TRACEPARENT_PATTERN.matcher(incomingHeader.trim());
            if (matcher.matches()) {
                String candidateTrace = matcher.group(1);
                String candidateParentSpan = matcher.group(2);
                if (!ZERO_TRACE_ID.equals(candidateTrace) && !ZERO_SPAN_ID.equals(candidateParentSpan)) {
                    traceId = candidateTrace;
                    flags = matcher.group(3);
                }
            }
        }
        if (traceId == null) {
            traceId = randomHex128NonZero();
        }
        String localSpanId = randomHex64NonZero();
        return new TraceContext(traceId, localSpanId, "00-" + traceId + "-" + localSpanId + "-" + flags);
    }

    private static String randomHex128NonZero() {
        ThreadLocalRandom rng = ThreadLocalRandom.current();
        long hi;
        long lo;
        do {
            hi = rng.nextLong();
            lo = rng.nextLong();
        } while (hi == 0L && lo == 0L);
        return String.format(Locale.ROOT, "%016x%016x", hi, lo);
    }

    private static String randomHex64NonZero() {
        ThreadLocalRandom rng = ThreadLocalRandom.current();
        long value;
        do {
            value = rng.nextLong();
        } while (value == 0L);
        return String.format(Locale.ROOT, "%016x", value);
    }

    private static void restoreMdc(String key, String previous) {
        if (previous == null) MDC.remove(key);
        else MDC.put(key, previous);
    }

    record TraceContext(String traceId, String spanId, String traceparent) {}
}
