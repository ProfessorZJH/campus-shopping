package cn.bugstack.ai.trigger.http;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.Enumeration;
import java.util.Locale;
import java.util.Map;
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

    static final String REQUEST_ID_HEADER = "X-Request-ID";
    static final String TRACEPARENT_HEADER = "traceparent";
    private static final int MAX_REQUEST_ID_LENGTH = 64;
    private static final int MAX_TRACEPARENT_HEADER_LENGTH = 128;
    private static final Pattern SAFE_REQUEST_ID_PATTERN = Pattern.compile("^[A-Za-z0-9._-]{1,64}$");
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
        Map<String, String> previousMdc = MDC.getCopyOfContextMap();
        String requestId = UUID.randomUUID().toString();
        TraceContext trace = resolveTrace(readSingleTraceparentHeader(request));

        long startNanos = System.nanoTime();
        String path = resolvePath(request);
        boolean observeMetrics = metrics != null && isObservedApiPath(path);
        boolean metricsStarted = false;
        boolean failed = false;
        try {
            MDC.put("requestId", requestId);
            MDC.put("traceId", trace.traceId());
            MDC.put("spanId", trace.spanId());
            MDC.put("traceparent", trace.traceparent());
            response.setHeader(REQUEST_ID_HEADER, requestId);
            response.setHeader(TRACEPARENT_HEADER, trace.traceparent());

            if (observeMetrics) {
                metrics.onRequestStart();
                metricsStarted = true;
            }
            chain.doFilter(request, response);
        } catch (ServletException | IOException | RuntimeException | Error e) {
            failed = true;
            throw e;
        } finally {
            try {
                if (observeMetrics && metricsStarted) {
                    try {
                        int status = response.getStatus();
                        if (failed && status < 400) status = HttpServletResponse.SC_INTERNAL_SERVER_ERROR;
                        metrics.recordHttpRequest(request.getMethod(), path, status, System.nanoTime() - startNanos);
                    } finally {
                        metrics.onRequestEnd();
                    }
                }
            } finally {
                restoreMdcContext(previousMdc);
            }
        }
    }

    /** 仅对业务 API 路由（/api/**）采集可观测性延迟与状态指标，跳过静态前端资源与页面路由。 */
    static boolean isObservedApiPath(String path) {
        return path != null && path.startsWith("/api/");
    }

    /** 仅接受单一 traceparent 请求头；若存在多个冲突头则视为畸形/走私并丢弃。 */
    private static String readSingleTraceparentHeader(HttpServletRequest request) {
        Enumeration<String> headers = request.getHeaders(TRACEPARENT_HEADER);
        if (headers == null) {
            return request.getHeader(TRACEPARENT_HEADER);
        }
        if (!headers.hasMoreElements()) {
            return null;
        }
        String first = headers.nextElement();
        if (headers.hasMoreElements()) {
            return null;
        }
        return first;
    }

    private static String resolvePath(HttpServletRequest request) {
        String uri = request.getRequestURI();
        if (uri == null || uri.isEmpty()) return "/";
        String contextPath = request.getContextPath();
        if (contextPath != null && !contextPath.isEmpty()) {
            int end = contextPath.length();
            while (end > 0 && contextPath.charAt(end - 1) == '/') {
                end--;
            }
            if (end > 0) {
                String cleanCtx = contextPath.substring(0, end);
                if (
                    uri.startsWith(cleanCtx) &&
                    (uri.length() == cleanCtx.length() || uri.charAt(cleanCtx.length()) == '/' || uri.charAt(cleanCtx.length()) == ';')
                ) {
                    String stripped = uri.substring(cleanCtx.length());
                    return stripped.isEmpty() ? "/" : stripped;
                }
            }
        }
        return uri;
    }

    /** 严格校验请求关联 ID：仅允许有限长度的字母、数字及 -_.，拒绝 CR/LF 与任何控制字符。 */
    static String sanitizeRequestId(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > MAX_REQUEST_ID_LENGTH) {
            return null;
        }
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c < 0x20 || c >= 0x7f) {
                return null;
            }
        }
        return SAFE_REQUEST_ID_PATTERN.matcher(raw).matches() ? raw : null;
    }

    static TraceContext resolveTrace(String incomingHeader) {
        String traceId = null;
        String parentSpanId = null;
        String flags = "01";
        String sanitizedHeader = sanitizeIncomingTraceparent(incomingHeader);
        if (sanitizedHeader != null) {
            Matcher matcher = TRACEPARENT_PATTERN.matcher(sanitizedHeader);
            if (matcher.matches()) {
                String candidateTrace = matcher.group(1);
                String candidateParentSpan = matcher.group(2);
                if (!ZERO_TRACE_ID.equals(candidateTrace) && !ZERO_SPAN_ID.equals(candidateParentSpan)) {
                    traceId = candidateTrace;
                    parentSpanId = candidateParentSpan;
                    flags = matcher.group(3);
                }
            }
        }
        if (traceId == null) {
            traceId = randomHex128NonZero();
        }
        String localSpanId;
        do {
            localSpanId = randomHex64NonZero();
        } while (localSpanId.equals(parentSpanId));
        return new TraceContext(traceId, localSpanId, "00-" + traceId + "-" + localSpanId + "-" + flags);
    }

    /** 严格拒绝超长、非 ASCII 或含 CR/LF/控制字符的入站 traceparent，仅允许首尾 HTTP OWS（空格与水平制表符）。 */
    private static String sanitizeIncomingTraceparent(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > MAX_TRACEPARENT_HEADER_LENGTH) return null;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if ((c < 0x20 && c != '\t') || c >= 0x7f) return null;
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

    private static void restoreMdcContext(Map<String, String> previousMdc) {
        if (previousMdc == null || previousMdc.isEmpty()) {
            MDC.clear();
        } else {
            MDC.setContextMap(previousMdc);
        }
    }

    record TraceContext(String traceId, String spanId, String traceparent) {}
}
