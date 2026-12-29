package cn.bugstack.ai.trigger.http;

import jakarta.servlet.http.HttpServletRequest;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Deque;

/**
 * 应用内安全路径归一化工具：统一剥离绝对 URI scheme/authority、查询与片段、contextPath、矩阵参数（;...）、
 * 重复斜杠（//）、点段（/./、/../）与段尾点号，并校验百分号编码与 UTF-8 合法性，绝不依赖外部代理传入的可伪造路径头。
 */
final class RequestPath {

    private static final int MAX_PERCENT_DECODE_ROUNDS = 2;

    private RequestPath() {}

    /** 返回归一化后的应用内路径；若含畸形编码则以替换符保留段结构以便限流前缀仍可命中。 */
    static String applicationPath(HttpServletRequest request) {
        if (request == null) {
            return "/";
        }
        String uri = rawRequestUri(request);
        if (uri == null || uri.isEmpty()) {
            return "/";
        }
        String normalizedUri = normalizeRawPath(uri, false);
        String rawContext = request.getContextPath();
        if (rawContext != null && !rawContext.isEmpty()) {
            String normalizedCtx = normalizeRawPath(rawContext, false);
            if (
                !"/".equals(normalizedCtx) &&
                normalizedUri.startsWith(normalizedCtx) &&
                (normalizedUri.length() == normalizedCtx.length() || normalizedUri.charAt(normalizedCtx.length()) == '/')
            ) {
                String stripped = normalizedUri.substring(normalizedCtx.length());
                return stripped.isEmpty() ? "/" : stripped;
            }
        }
        return normalizedUri;
    }

    /** 严格检测请求路径或 contextPath 是否包含畸形百分号序列、非法 UTF-8 字节或控制字符（含 %00）。 */
    static boolean hasMalformedEncoding(HttpServletRequest request) {
        if (request == null) {
            return true;
        }
        String uri = rawRequestUri(request);
        if (uri != null && !uri.isEmpty() && normalizeRawPath(uri, true) == null) {
            return true;
        }
        String rawContext = request.getContextPath();
        return rawContext != null && !rawContext.isEmpty() && normalizeRawPath(rawContext, true) == null;
    }

    private static String rawRequestUri(HttpServletRequest request) {
        String uri = request.getRequestURI();
        if (uri != null && !uri.isEmpty()) {
            return uri;
        }
        String servletPath = request.getServletPath();
        String pathInfo = request.getPathInfo();
        if (servletPath != null && !servletPath.isEmpty()) {
            return pathInfo == null || pathInfo.isEmpty() ? servletPath : servletPath + pathInfo;
        }
        return pathInfo;
    }

    private static String normalizeRawPath(String raw, boolean strict) {
        String candidate = stripQueryAndFragment(raw);
        if (strict && containsControlChar(candidate)) {
            return null;
        }
        candidate = stripAbsoluteSchemeAndAuthority(candidate);
        candidate = percentDecodeBounded(candidate, strict);
        if (candidate == null) {
            return null;
        }
        candidate = stripAbsoluteSchemeAndAuthority(candidate);
        Deque<String> segments = new ArrayDeque<>();
        int len = candidate.length();
        int i = 0;
        while (i < len) {
            while (i < len && isPathSeparator(candidate.charAt(i))) {
                i++;
            }
            if (i >= len) {
                break;
            }
            int segStart = i;
            while (i < len && !isPathSeparator(candidate.charAt(i))) {
                i++;
            }
            String segment = cleanSegment(candidate, segStart, i);
            if (segment.isEmpty() || ".".equals(segment)) {
                continue;
            }
            if ("..".equals(segment)) {
                if (!segments.isEmpty()) {
                    segments.removeLast();
                }
                continue;
            }
            int end = segment.length();
            while (end > 0 && segment.charAt(end - 1) == '.') {
                end--;
            }
            if (end > 0) {
                segments.addLast(end == segment.length() ? segment : segment.substring(0, end));
            }
        }
        if (segments.isEmpty()) {
            return "/";
        }
        StringBuilder out = new StringBuilder(Math.min(len + 1, 256));
        for (String segment : segments) {
            out.append('/').append(segment);
        }
        return out.toString();
    }

    private static String stripQueryAndFragment(String raw) {
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c == '?' || c == '#') {
                return raw.substring(0, i);
            }
        }
        return raw;
    }

    private static String stripAbsoluteSchemeAndAuthority(String raw) {
        int schemeSep = raw.indexOf("://");
        if (schemeSep <= 0 || !isValidUriScheme(raw, schemeSep)) {
            return raw;
        }
        for (int i = schemeSep + 3; i < raw.length(); i++) {
            if (isPathSeparator(raw.charAt(i))) {
                return raw.substring(i);
            }
        }
        return "/";
    }

    private static boolean isValidUriScheme(String raw, int endExclusive) {
        char first = raw.charAt(0);
        if (!((first >= 'a' && first <= 'z') || (first >= 'A' && first <= 'Z'))) {
            return false;
        }
        for (int i = 1; i < endExclusive; i++) {
            char c = raw.charAt(i);
            boolean valid = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.';
            if (!valid) {
                return false;
            }
        }
        return true;
    }

    private static String percentDecodeBounded(String raw, boolean strict) {
        String current = raw;
        for (int round = 0; round < MAX_PERCENT_DECODE_ROUNDS; round++) {
            if (current.indexOf('%') < 0) {
                break;
            }
            boolean requireEveryPercentHex = strict && round == 0;
            String decoded = percentDecodeOnce(current, strict, requireEveryPercentHex);
            if (decoded == null) {
                return null;
            }
            if (decoded.equals(current)) {
                break;
            }
            current = decoded;
        }
        return current;
    }

    private static String percentDecodeOnce(String s, boolean strict, boolean requireEveryPercentHex) {
        int len = s.length();
        StringBuilder out = new StringBuilder(len);
        byte[] utf8Buf = null;
        int utf8Len = 0;
        int i = 0;
        while (i < len) {
            char c = s.charAt(i);
            if (c == '%') {
                if (i + 2 < len) {
                    int hi = hexDigit(s.charAt(i + 1));
                    int lo = hexDigit(s.charAt(i + 2));
                    if (hi >= 0 && lo >= 0) {
                        if (utf8Buf == null) {
                            utf8Buf = new byte[Math.min(len, 256)];
                        }
                        if (utf8Len == utf8Buf.length) {
                            utf8Buf = Arrays.copyOf(utf8Buf, utf8Buf.length * 2);
                        }
                        utf8Buf[utf8Len++] = (byte) ((hi << 4) | lo);
                        i += 3;
                        continue;
                    }
                }
                if (requireEveryPercentHex) {
                    return null;
                }
                if (!flushUtf8Buffer(out, utf8Buf, utf8Len, strict)) {
                    return null;
                }
                utf8Len = 0;
                // 首轮宽松拯救模式下将畸形 % 替换为替换字符，避免畸形后缀偶然拼接成静态白名单路径。
                out.append(strict ? '%' : '\uFFFD');
                i++;
                continue;
            }
            if (utf8Len > 0) {
                if (!flushUtf8Buffer(out, utf8Buf, utf8Len, strict)) {
                    return null;
                }
                utf8Len = 0;
            }
            if (strict && isControlChar(c)) {
                return null;
            }
            out.append(c);
            i++;
        }
        if (utf8Len > 0 && !flushUtf8Buffer(out, utf8Buf, utf8Len, strict)) {
            return null;
        }
        return out.toString();
    }

    private static boolean flushUtf8Buffer(StringBuilder out, byte[] utf8Buf, int utf8Len, boolean strict) {
        if (utf8Len <= 0) {
            return true;
        }
        if (!strict) {
            out.append(new String(utf8Buf, 0, utf8Len, StandardCharsets.UTF_8));
            return true;
        }
        CharsetDecoder decoder = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT);
        try {
            CharBuffer decoded = decoder.decode(ByteBuffer.wrap(utf8Buf, 0, utf8Len));
            for (int idx = 0; idx < decoded.length(); idx++) {
                if (isControlChar(decoded.charAt(idx))) {
                    return false;
                }
            }
            out.append(decoded);
            return true;
        } catch (CharacterCodingException ex) {
            return false;
        }
    }

    private static boolean containsControlChar(String s) {
        for (int i = 0; i < s.length(); i++) {
            if (isControlChar(s.charAt(i))) {
                return true;
            }
        }
        return false;
    }

    private static boolean isControlChar(char c) {
        return c < 0x20 || c == 0x7f;
    }

    private static int hexDigit(char c) {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    }

    private static boolean isPathSeparator(char c) {
        return c == '/' || c == '\\';
    }

    private static String cleanSegment(String source, int start, int end) {
        StringBuilder sb = new StringBuilder(end - start);
        for (int i = start; i < end; i++) {
            char c = source.charAt(i);
            if (c == ';') {
                break;
            }
            if (isControlChar(c)) {
                continue;
            }
            sb.append(c);
        }
        return sb.toString();
    }
}
