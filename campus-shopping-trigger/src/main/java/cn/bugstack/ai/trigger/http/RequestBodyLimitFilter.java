package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.types.enums.ResponseCode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.*;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Enumeration;
import java.util.IdentityHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.http.MediaType;
import org.springframework.web.filter.OncePerRequestFilter;

/** 对 JSON/base64 上传按路由设置读取上限，同时严格拦截畸形 Content-Length 与未知长度分块流溢出。 */
public final class RequestBodyLimitFilter extends OncePerRequestFilter {

    /** 知识文档与图片 base64 上传路由请求体上限（3 MB，兼容 <= 2 MB 原文件 base64 编码与 JSON 包装）。 */
    public static final long MAX_BODY_BYTES = 3_000_000L;

    /** 普通 JSON 接口请求体上限（256 KiB），缩小大报文与慢速分块内存放大面。 */
    public static final long MAX_JSON_BODY_BYTES = 262_144L;

    /** 仅允许合法单段路径的文档/图片上传与多模态识图路由使用 3 MB 上限，使用 \\A...\\z 拒绝路径穿越与尾部换行伪造路由。 */
    private static final Pattern UPLOAD_ROUTE_PATTERN = Pattern.compile(
        "\\A/api/v1/(?:knowledge/bases/[^/]+/documents|merchants/[^/]+/(?:store/)?images|ai/image-search)\\z"
    );
    private static final Pattern DIGITS_ONLY = Pattern.compile("\\A[0-9]+\\z");

    private final ObjectMapper mapper;

    public RequestBodyLimitFilter(ObjectMapper mapper) {
        this.mapper = mapper;
    }

    public static final class PayloadTooLargeException extends IOException {

        public PayloadTooLargeException() {
            super("请求体超过允许大小");
        }
    }

    /** 按请求方法与路由解析当前请求的严格字节上限。 */
    public static long resolveMaxBodyBytes(HttpServletRequest request) {
        if (request == null || !"POST".equalsIgnoreCase(request.getMethod())) {
            return MAX_JSON_BODY_BYTES;
        }
        String uri = request.getRequestURI();
        if (uri == null || uri.isEmpty()) {
            return MAX_JSON_BODY_BYTES;
        }
        String contextPath = request.getContextPath();
        String path = uri;
        if (contextPath != null && !contextPath.isEmpty()) {
            if (uri.equals(contextPath)) {
                path = "";
            } else if (uri.startsWith(contextPath) && uri.charAt(contextPath.length()) == '/') {
                path = uri.substring(contextPath.length());
            }
        }
        if (hasUnsafeRouteChar(path) || path.contains("..")) {
            return MAX_JSON_BODY_BYTES;
        }
        return UPLOAD_ROUTE_PATTERN.matcher(path).matches() ? MAX_BODY_BYTES : MAX_JSON_BODY_BYTES;
    }

    private static boolean hasUnsafeRouteChar(String path) {
        for (int i = 0; i < path.length(); i++) {
            char ch = path.charAt(i);
            if (ch < 0x20 || ch == 0x7F || ch == '\\' || ch == '%' || ch == ';') {
                return true;
            }
        }
        return false;
    }

    static boolean isTooLarge(Throwable exception) {
        return containsTooLarge(exception, 0, Collections.newSetFromMap(new IdentityHashMap<>()));
    }

    private static boolean containsTooLarge(Throwable exception, int depth, Set<Throwable> visited) {
        if (exception == null || depth >= 20 || !visited.add(exception)) {
            return false;
        }
        if (exception instanceof PayloadTooLargeException) {
            return true;
        }
        if (containsTooLarge(exception.getCause(), depth + 1, visited)) {
            return true;
        }
        for (Throwable suppressed : exception.getSuppressed()) {
            if (containsTooLarge(suppressed, depth + 1, visited)) {
                return true;
            }
        }
        return false;
    }

    private enum ContentLengthDecision {
        ALLOW,
        INVALID,
        TOO_LARGE,
    }

    /** 校验显式 Content-Length/Transfer-Encoding 请求头及容器解析值，防范负数、溢出、控制字符、CL+TE 走私与冲突双头。 */
    private static ContentLengthDecision inspectDeclaredContentLength(HttpServletRequest request, long maxBytes) {
        Enumeration<String> headers = request.getHeaders("Content-Length");
        boolean sawContentLength = false;
        String firstNormalized = null;
        Long firstParsed = null;
        boolean anyTooLarge = false;
        if (headers != null) {
            while (headers.hasMoreElements()) {
                sawContentLength = true;
                String raw = headers.nextElement();
                if (raw == null || hasDisallowedHeaderChar(raw)) {
                    return ContentLengthDecision.INVALID;
                }
                String trimmed = trimHttpOws(raw);
                if (trimmed.isEmpty() || !DIGITS_ONLY.matcher(trimmed).matches()) {
                    return ContentLengthDecision.INVALID;
                }
                String normalized = stripLeadingZeros(trimmed);
                if (firstNormalized != null && !firstNormalized.equals(normalized)) {
                    return ContentLengthDecision.INVALID;
                }
                firstNormalized = normalized;
                try {
                    long parsed = Long.parseLong(normalized);
                    if (parsed > maxBytes) {
                        anyTooLarge = true;
                    } else {
                        firstParsed = parsed;
                    }
                } catch (NumberFormatException overflow) {
                    // 纯非负十进制数字但超出 signed long 上限，待全部头一致性校验通过后按超大请求体拒绝。
                    anyTooLarge = true;
                }
            }
        }
        Enumeration<String> transferEncodings = request.getHeaders("Transfer-Encoding");
        boolean hasTransferEncoding = false;
        if (transferEncodings != null) {
            while (transferEncodings.hasMoreElements()) {
                String raw = transferEncodings.nextElement();
                if (raw == null || hasDisallowedHeaderChar(raw)) {
                    return ContentLengthDecision.INVALID;
                }
                if (!trimHttpOws(raw).isEmpty()) {
                    hasTransferEncoding = true;
                }
            }
        }
        // RFC 9112 §6.3：同时声明 Transfer-Encoding 与 Content-Length 属于请求走私高危形态，一律 400 拒绝。
        if (sawContentLength && hasTransferEncoding) {
            return ContentLengthDecision.INVALID;
        }
        if (anyTooLarge) {
            return ContentLengthDecision.TOO_LARGE;
        }
        long declared = request.getContentLengthLong();
        if (declared < -1L) {
            return ContentLengthDecision.INVALID;
        }
        if (sawContentLength && firstParsed != null && declared >= 0L && declared != firstParsed.longValue()) {
            return ContentLengthDecision.INVALID;
        }
        if (declared > maxBytes) {
            return ContentLengthDecision.TOO_LARGE;
        }
        return ContentLengthDecision.ALLOW;
    }

    private static boolean hasDisallowedHeaderChar(String raw) {
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            if ((ch < 0x20 && ch != '\t') || ch == 0x7F) {
                return true;
            }
        }
        return false;
    }

    private static String trimHttpOws(String raw) {
        int start = 0;
        int end = raw.length();
        while (start < end && (raw.charAt(start) == ' ' || raw.charAt(start) == '\t')) {
            start++;
        }
        while (end > start && (raw.charAt(end - 1) == ' ' || raw.charAt(end - 1) == '\t')) {
            end--;
        }
        return raw.substring(start, end);
    }

    private static String stripLeadingZeros(String digits) {
        int idx = 0;
        int last = digits.length() - 1;
        while (idx < last && digits.charAt(idx) == '0') {
            idx++;
        }
        return digits.substring(idx);
    }

    private void writeErrorSafely(HttpServletResponse response, int status, ResponseCode code) throws IOException {
        if (response.isCommitted()) {
            return;
        }
        response.resetBuffer();
        try {
            ApiErrorWriter.write(mapper, response, status, code);
        } catch (IllegalStateException outputStreamAlreadyOpened) {
            response.setStatus(status);
            response.setCharacterEncoding(StandardCharsets.UTF_8.name());
            response.setContentType(MediaType.APPLICATION_JSON_VALUE);
            byte[] payload = mapper.writeValueAsBytes(Response.<Void>builder().code(code.getCode()).info(code.getInfo()).build());
            ServletOutputStream out = response.getOutputStream();
            out.write(payload);
            out.flush();
        }
    }

    @Override
    protected void doFilterInternal(HttpServletRequest r, HttpServletResponse p, FilterChain c) throws IOException, ServletException {
        long maxBytes = resolveMaxBodyBytes(r);
        ContentLengthDecision decision = inspectDeclaredContentLength(r, maxBytes);
        if (decision == ContentLengthDecision.TOO_LARGE) {
            writeErrorSafely(p, 413, ResponseCode.REQUEST_TOO_LARGE);
            return;
        }
        if (decision == ContentLengthDecision.INVALID) {
            writeErrorSafely(p, 400, ResponseCode.ILLEGAL_PARAMETER);
            return;
        }
        BoundedBodyRequestWrapper wrapped = new BoundedBodyRequestWrapper(r, maxBytes);
        try {
            c.doFilter(wrapped, p);
        } catch (IOException | ServletException | RuntimeException e) {
            if (wrapped.isExceeded() || isTooLarge(e)) {
                if (!p.isCommitted()) {
                    writeErrorSafely(p, 413, ResponseCode.REQUEST_TOO_LARGE);
                    return;
                }
            }
            throw e;
        }
        if (wrapped.isExceeded() && !p.isCommitted()) {
            writeErrorSafely(p, 413, ResponseCode.REQUEST_TOO_LARGE);
        }
    }

    /** 流式字节计数包装器：不缓存请求体到内存，读到第 maxBytes + 1 字节立即中止。 */
    private static final class BoundedBodyRequestWrapper extends HttpServletRequestWrapper {

        private final long maxBytes;
        private BoundedServletInputStream stream;
        private BufferedReader reader;
        private boolean formBodyChecked;

        private BoundedBodyRequestWrapper(HttpServletRequest request, long maxBytes) {
            super(request);
            this.maxBytes = maxBytes;
        }

        private boolean isExceeded() {
            return stream != null && stream.exceeded;
        }

        @Override
        public ServletInputStream getInputStream() throws IOException {
            if (stream == null) {
                stream = new BoundedServletInputStream(super.getInputStream(), maxBytes);
            }
            return stream;
        }

        @Override
        public BufferedReader getReader() throws IOException {
            if (reader == null) {
                reader = new BufferedReader(new InputStreamReader(getInputStream(), resolveCharset()));
            }
            return reader;
        }

        @Override
        public String getParameter(String name) {
            ensureChunkedFormBodyWithinLimit();
            return super.getParameter(name);
        }

        @Override
        public Map<String, String[]> getParameterMap() {
            ensureChunkedFormBodyWithinLimit();
            return super.getParameterMap();
        }

        @Override
        public Enumeration<String> getParameterNames() {
            ensureChunkedFormBodyWithinLimit();
            return super.getParameterNames();
        }

        @Override
        public String[] getParameterValues(String name) {
            ensureChunkedFormBodyWithinLimit();
            return super.getParameterValues(name);
        }

        /** 防范容器解析未知长度分块表单体（如 CsrfFilter 读取 _csrf 参数）时绕过流式上限。 */
        private void ensureChunkedFormBodyWithinLimit() {
            if (formBodyChecked || stream != null) {
                return;
            }
            String contentType = getContentType();
            if (contentType == null) {
                return;
            }
            String normalized = contentType.trim().toLowerCase(Locale.ROOT);
            if (!normalized.startsWith("application/x-www-form-urlencoded")) {
                return;
            }
            if (getContentLengthLong() >= 0L) {
                formBodyChecked = true;
                return;
            }
            formBodyChecked = true;
            try {
                ServletInputStream in = getInputStream();
                byte[] discard = new byte[4096];
                while (in.read(discard) >= 0) {
                    // 仅流式计数校验上限，绝不将未知长度分块表单体缓存在内存中。
                }
            } catch (IOException e) {
                throw new UncheckedIOException(e);
            }
        }

        private Charset resolveCharset() {
            String encoding = getCharacterEncoding();
            if (encoding == null || encoding.isBlank()) {
                return StandardCharsets.UTF_8;
            }
            try {
                return Charset.forName(encoding);
            } catch (IllegalArgumentException ignored) {
                return StandardCharsets.UTF_8;
            }
        }
    }

    private static final class BoundedServletInputStream extends ServletInputStream {

        private final ServletInputStream delegate;
        private final long maxBytes;
        private long count;
        private boolean exceeded;

        private BoundedServletInputStream(ServletInputStream delegate, long maxBytes) {
            this.delegate = delegate;
            this.maxBytes = Math.max(0L, maxBytes);
        }

        @Override
        public int read() throws IOException {
            if (exceeded) {
                throw new PayloadTooLargeException();
            }
            int v = delegate.read();
            if (v >= 0) {
                // 先判边界再自增，彻底避免 count + 1 发生有符号 long 溢出绕过。
                if (count >= maxBytes) {
                    exceeded = true;
                    throw new PayloadTooLargeException();
                }
                count++;
            }
            return v;
        }

        @Override
        public int read(byte[] b) throws IOException {
            Objects.requireNonNull(b, "buffer");
            return read(b, 0, b.length);
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            Objects.requireNonNull(b, "buffer");
            Objects.checkFromIndexSize(off, len, b.length);
            if (exceeded) {
                throw new PayloadTooLargeException();
            }
            if (len == 0) {
                return 0;
            }
            long remaining = maxBytes - count;
            int toRead;
            if (remaining <= 0L) {
                toRead = 1;
            } else {
                long probeLimit = remaining == Long.MAX_VALUE ? Long.MAX_VALUE : remaining + 1L;
                toRead = (int) Math.min((long) len, probeLimit);
            }
            int n = delegate.read(b, off, toRead);
            if (n > 0) {
                // 使用差值比较而非 count + n > maxBytes，避免大额累加产生有符号长整型回绕。
                if (n > remaining) {
                    exceeded = true;
                    throw new PayloadTooLargeException();
                }
                count += n;
            }
            return n;
        }

        @Override
        public int available() throws IOException {
            if (exceeded) {
                return 0;
            }
            long remaining = maxBytes - count;
            int cap = remaining >= Integer.MAX_VALUE ? Integer.MAX_VALUE : (int) remaining + 1;
            return Math.min(delegate.available(), cap);
        }

        @Override
        public void close() throws IOException {
            delegate.close();
        }

        @Override
        public boolean isFinished() {
            return exceeded || delegate.isFinished();
        }

        @Override
        public boolean isReady() {
            return delegate.isReady();
        }

        @Override
        public void setReadListener(ReadListener l) {
            delegate.setReadListener(l);
        }
    }
}
