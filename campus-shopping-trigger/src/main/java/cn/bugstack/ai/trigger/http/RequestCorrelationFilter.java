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
import org.springframework.beans.factory.ObjectProvider;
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
    private static final int MAX_TRACEPARENT_HEADER_LENGTH = 128;
    private static final Pattern TRACEPARENT_PATTERN = Pattern.compile("^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$");
    private static final String ZERO_TRACE_ID = "00000000000000000000000000000000";
    private static final String ZERO_SPAN_ID = "0000000000000000";

    private final ObservabilityMetricsRegistry metrics;

    @Autowired
    public RequestCorrelationFilter(ObjectProvider<ObservabilityMetricsRegistry> metricsProvider) {
        this(metricsProvider == null ? null : metricsProvider.getIfAvailable());
    }

    public RequestCorrelationFilter(ObservabilityMetricsRegistry metrics) {
        this.metrics = metrics;
    }

    public RequestCorrelationFilter() {
        this((ObservabilityMetricsRegistry) null);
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
            try {
                if (metrics != null) {
                    try {
                        int status = response.getStatus();
                        if (failed && status < 400) status = HttpServletResponse.SC_INTERNAL_SERVER_ERROR;
                        metrics.recordHttpRequest(request.getMethod(), resolvePath(request), status, System.nanoTime() - startNanos);
                    } finally {
                        metrics.onRequestEnd();
                    }
                }
            } finally {
                restoreMdc("requestId", prevRequestId);
                restoreMdc("traceId", prevTraceId);
                restoreMdc("spanId", prevSpanId);
                restoreMdc("traceparent", prevTraceparent);
            }
        }
    }

    private static String resolvePath(HttpServletRequest request) {
        String uri = request.getRequestURI();
        if (uri == null || uri.isEmpty()) return "/";
        String contextPath = request.getContextPath();
        if (contextPath != null && !contextPath.isEmpty() && uri.startsWith(contextPath)) {
            return uri.substring(contextPath.length());
        }
        return uri;
    }

    static TraceContext resolveTrace(String incomingHeader) {
        String traceId = null;
        String flags = "01";
        String sanitizedHeader = sanitizeIncomingTraceparent(incomingHeader);
        if (sanitizedHeader != null) {
            Matcher matcher = TRACEPARENT_PATTERN.matcher(sanitizedHeader);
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

    /** 严格拒绝超长或含 CR/LF/控制字符的入站 traceparent，仅允许首尾 HTTP OWS（空格与水平制表符）。 */
    private static String sanitizeIncomingTraceparent(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > MAX_TRACEPARENT_HEADER_LENGTH) return null;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if ((c < 0x20 && c != '\t') || c == 0x7f) return null;
        }
        int start = 0;
        int end = raw.length();
        while (start < end && (raw.charAt(start) == ' ' || raw.charAt(start) == '\t')) start++;
        while (end > start && (raw.charAt(end - 1) == ' ' || raw.charAt(end - 1) == '\t')) end--;
        return end - start == 55 ? raw.substring(start, end) : null;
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
