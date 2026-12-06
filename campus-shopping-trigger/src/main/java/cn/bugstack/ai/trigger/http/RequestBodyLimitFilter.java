package cn.bugstack.ai.trigger.http;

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
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.web.filter.OncePerRequestFilter;

/** 对 JSON/base64 上传按路由设置读取上限，同时严格拦截畸形 Content-Length 与未知长度分块流溢出。 */
public final class RequestBodyLimitFilter extends OncePerRequestFilter {

    /** 知识文档与图片 base64 上传路由请求体上限（3 MB，兼容 <= 2 MB 原文件 base64 编码与 JSON 包装）。 */
    public static final long MAX_BODY_BYTES = 3_000_000L;

    /** 普通 JSON 接口请求体上限（256 KiB），缩小大报文与慢速分块内存放大面。 */
    public static final long MAX_JSON_BODY_BYTES = 262_144L;

    /** 仅允许合法单段路径的文档/图片上传路由使用 3 MB 上限，拒绝路径穿越伪造路由。 */
    private static final Pattern UPLOAD_ROUTE_PATTERN = Pattern.compile("^/api/v1/(?:knowledge/bases/[^/]+/documents|merchants/[^/]+/(?:store/)?images)$");
    private static final Pattern DIGITS_ONLY = Pattern.compile("^[0-9]+$");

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
        String path = contextPath != null && !contextPath.isEmpty() && uri.startsWith(contextPath) ? uri.substring(contextPath.length()) : uri;
        if (path.contains("..") || path.indexOf('\\') >= 0 || path.indexOf('\0') >= 0) {
            return MAX_JSON_BODY_BYTES;
        }
        return UPLOAD_ROUTE_PATTERN.matcher(path).matches() ? MAX_BODY_BYTES : MAX_JSON_BODY_BYTES;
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

    /** 校验显式 Content-Length 请求头及容器解析值，防范负数、整数溢出、非数字与冲突双头。 */
    private static ContentLengthDecision inspectDeclaredContentLength(HttpServletRequest request, long maxBytes) {
        Enumeration<String> headers = request.getHeaders("Content-Length");
        Long firstValid = null;
        if (headers != null) {
            while (headers.hasMoreElements()) {
                String raw = headers.nextElement();
                if (raw == null) {
                    return ContentLengthDecision.INVALID;
                }
                String trimmed = raw.trim();
                if (trimmed.isEmpty()) {
                    return ContentLengthDecision.INVALID;
                }
                if (!DIGITS_ONLY.matcher(trimmed).matches()) {
                    return ContentLengthDecision.INVALID;
                }
                long parsed;
                try {
                    parsed = Long.parseLong(trimmed);
                } catch (NumberFormatException overflow) {
                    // 纯非负十进制数字但超出 signed long 上限，按超大请求体拒绝。
                    return ContentLengthDecision.TOO_LARGE;
                }
                if (parsed > maxBytes) {
                    return ContentLengthDecision.TOO_LARGE;
                }
                if (firstValid != null && firstValid.longValue() != parsed) {
                    return ContentLengthDecision.INVALID;
                }
                firstValid = parsed;
            }
        }
        long declared = request.getContentLengthLong();
        if (declared < -1L) {
            return ContentLengthDecision.INVALID;
        }
        if (declared > maxBytes) {
            return ContentLengthDecision.TOO_LARGE;
        }
        return ContentLengthDecision.ALLOW;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest r, HttpServletResponse p, FilterChain c) throws IOException, ServletException {
        long maxBytes = resolveMaxBodyBytes(r);
        ContentLengthDecision decision = inspectDeclaredContentLength(r, maxBytes);
        if (decision == ContentLengthDecision.TOO_LARGE) {
            ApiErrorWriter.write(mapper, p, 413, ResponseCode.REQUEST_TOO_LARGE);
            return;
        }
        if (decision == ContentLengthDecision.INVALID) {
            ApiErrorWriter.write(mapper, p, 400, ResponseCode.ILLEGAL_PARAMETER);
            return;
        }
        BoundedBodyRequestWrapper wrapped = new BoundedBodyRequestWrapper(r, maxBytes);
        try {
            c.doFilter(wrapped, p);
        } catch (IOException | ServletException | RuntimeException e) {
            if (!p.isCommitted() && (wrapped.isExceeded() || isTooLarge(e))) {
                ApiErrorWriter.write(mapper, p, 413, ResponseCode.REQUEST_TOO_LARGE);
                return;
            }
            throw e;
        }
    }

    /** 流式字节计数包装器：不缓存请求体到内存，读到第 maxBytes + 1 字节立即中止。 */
    private static final class BoundedBodyRequestWrapper extends HttpServletRequestWrapper {

        private final long maxBytes;
        private BoundedServletInputStream stream;
        private BufferedReader reader;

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
            this.maxBytes = maxBytes;
        }

        @Override
        public int read() throws IOException {
            if (exceeded) {
                throw new PayloadTooLargeException();
            }
            int v = delegate.read();
            if (v >= 0) {
                count++;
                if (count > maxBytes) {
                    exceeded = true;
                    throw new PayloadTooLargeException();
                }
            }
            return v;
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
            long allowed = maxBytes - count + 1L;
            int toRead = (int) Math.min((long) len, allowed);
            int n = delegate.read(b, off, toRead);
            if (n > 0) {
                count += n;
                if (count > maxBytes) {
                    exceeded = true;
                    throw new PayloadTooLargeException();
                }
            }
            return n;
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
