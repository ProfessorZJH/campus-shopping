package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.adapter.repository.IRequestQuotaRepository;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Deque;
import java.util.Enumeration;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.function.LongSupplier;
import java.util.regex.Pattern;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * 公开只读目录与发现接口 4 层防爬/防刷盾牌：
 * 1) 恶意爬虫 UA 与标记拦截；
 * 2) 深分页抓取防护（page > 100 或 size/pageSize > 100）；
 * 3) Penalty-Box 临时封禁 IP 拦截；
 * 4) 校园 NAT 友好突发限流（600 次 / 60s），连续触发 3 次升级 300s 封禁。
 *
 * <p>来源 IP 仅读取 {@link HttpServletRequest#getRemoteAddr()}（只有在可信边缘代理清洗转发头且显式开启
 * {@code FORWARD_HEADERS_STRATEGY=framework} 时由容器改写），绝不直接信任客户端可伪造的 {@code X-Forwarded-For}。
 * 安全 Redis 降级时切换至严格容量上限的本地窗口兜底，防止随机源 IP 洪泛引发 JVM OOM。</p>
 */
public final class PublicAntiCrawlerFilter extends OncePerRequestFilter {

    public static final int DEFAULT_MAX_LOCAL_ENTRIES = 10_000;

    private static final Pattern MALICIOUS_UA = Pattern.compile("sqlmap|nikto|masscan|zgrab|scrapy|python-urllib/bot", Pattern.CASE_INSENSITIVE);
    private static final Pattern SAFE_SUBJECT_KEY = Pattern.compile("^[0-9a-zA-Z.:_-]{1,64}$");
    private static final Pattern POSITIVE_DIGITS = Pattern.compile("^\\+?\\d+$");
    private static final int MAX_UA_INSPECT_LENGTH = 2048;
    private static final int MAX_INSPECTED_HEADERS = 16;
    private static final int MAX_INSPECTED_PARAMS = 32;
    private static final int MAX_PERCENT_DECODE_ROUNDS = 2;
    private static final int MAX_STORE_KEY_LENGTH = 128;
    private static final int EVICTION_SCAN_LIMIT = 16;
    private static final int BROWSE_PERMITS = 600;
    private static final int BROWSE_WINDOW_SECONDS = 60;
    private static final int MALICIOUS_UA_RETRY_SECONDS = 60;
    private static final int BAN_VIOLATION_THRESHOLD = 3;
    private static final int BAN_WINDOW_SECONDS = 60;
    private static final int BAN_DURATION_SECONDS = 300;

    private final ObjectMapper mapper;
    private final boolean enabled;
    private final IRequestQuotaRepository quotas;
    private final ICampusRedisPort redisHub;
    private final LongSupplier clockMillis;
    private final Object localFallbackLock = new Object();
    private final BoundedWindowStore localBrowseWindows;
    private final BoundedWindowStore localViolations;
    private final BoundedWindowStore localBans;

    public PublicAntiCrawlerFilter(ObjectMapper mapper, boolean enabled, IRequestQuotaRepository quotas, ICampusRedisPort redisHub) {
        this(mapper, enabled, quotas, redisHub, DEFAULT_MAX_LOCAL_ENTRIES, System::currentTimeMillis);
    }

    public PublicAntiCrawlerFilter(
        ObjectMapper mapper,
        boolean enabled,
        IRequestQuotaRepository quotas,
        ICampusRedisPort redisHub,
        int maxLocalEntries,
        LongSupplier clockMillis
    ) {
        if (maxLocalEntries < 1) {
            throw new IllegalArgumentException("本地降级窗口容量上限必须大于 0");
        }
        this.mapper = Objects.requireNonNull(mapper, "mapper");
        this.enabled = enabled;
        this.quotas = quotas;
        this.redisHub = redisHub;
        this.clockMillis = Objects.requireNonNull(clockMillis, "clockMillis");
        this.localBrowseWindows = new BoundedWindowStore(maxLocalEntries);
        this.localViolations = new BoundedWindowStore(maxLocalEntries);
        this.localBans = new BoundedWindowStore(maxLocalEntries);
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        if (!enabled) return true;
        String method = request.getMethod();
        if (!"GET".equalsIgnoreCase(method) && !"HEAD".equalsIgnoreCase(method)) return true;
        String path = safeApplicationPath(request).toLowerCase(Locale.ROOT);
        return !(
            path.equals("/api/v1/products") ||
            path.startsWith("/api/v1/products/") ||
            path.equals("/api/v1/merchants/public") ||
            path.startsWith("/api/v1/merchants/public/") ||
            path.equals("/api/v1/discovery") ||
            path.startsWith("/api/v1/discovery/")
        );
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain) throws ServletException, IOException {
        String ip = safeClientIp(request);
        long now = clockMillis.getAsLong();

        if (isMaliciousCrawler(request)) {
            recordCrawlerBlockedSafely(ip);
            writeRateLimited(mapper, response, MALICIOUS_UA_RETRY_SECONDS);
            return;
        }
        if (exceedsPaginationParam(request, "page", 100) || exceedsPaginationParam(request, "size", 100) || exceedsPaginationParam(request, "pageSize", 100)) {
            response.setHeader("Cache-Control", "no-store");
            ApiErrorWriter.write(mapper, response, ResponseCode.ILLEGAL_PARAMETER);
            return;
        }

        long localBanSeconds;
        synchronized (localFallbackLock) {
            localBanSeconds = localBans.remainingSeconds(ip, now);
        }
        if (localBanSeconds > 0) {
            writeRateLimited(mapper, response, localBanSeconds);
            return;
        }
        if (isIpBannedSafely(ip)) {
            writeRateLimited(mapper, response, BAN_DURATION_SECONDS);
            return;
        }

        boolean redisDegraded = quotas == null;
        long retry;
        long localBan = 0L;
        if (quotas != null) {
            try {
                retry = quotas.acquire("public-browse-ip", ip, BROWSE_PERMITS, BROWSE_WINDOW_SECONDS);
            } catch (RuntimeException ignored) {
                // 安全 Redis 故障时退回有界本地滑窗限流：既保持公开目录可用性，又阻断趁故障高频抓取与内存膨胀。
                redisDegraded = true;
                retry = -1L;
            }
        } else {
            retry = -1L;
        }

        if (redisDegraded) {
            // 将本地封禁检查、滑窗计数与违约升封收敛于同一临界区，彻底消除并发下的 599/601 TOCTOU 竞态。
            synchronized (localFallbackLock) {
                long currentBan = localBans.remainingSeconds(ip, now);
                if (currentBan > 0L) {
                    retry = currentBan;
                    localBan = currentBan;
                } else {
                    retry = localBrowseWindows.acquire("public-browse-ip", ip, BROWSE_PERMITS, BROWSE_WINDOW_SECONDS, now);
                    if (retry > 0L) {
                        long violationWindowRetry = localViolations.acquire(
                            "public-browse-violation",
                            ip,
                            BAN_VIOLATION_THRESHOLD - 1,
                            BAN_WINDOW_SECONDS,
                            now
                        );
                        if (violationWindowRetry > 0L) {
                            localBan = localBans.putDeadline(ip, BAN_DURATION_SECONDS, now);
                        }
                    }
                }
            }
        } else if (retry > 0L) {
            synchronized (localFallbackLock) {
                long violationWindowRetry = localViolations.acquire("public-browse-violation", ip, BAN_VIOLATION_THRESHOLD - 1, BAN_WINDOW_SECONDS, now);
                if (violationWindowRetry > 0L) {
                    localBan = localBans.putDeadline(ip, BAN_DURATION_SECONDS, now);
                }
            }
        }

        if (retry > 0L) {
            long hubBan = !redisDegraded ? recordHubViolationSafely(ip) : 0L;
            long effectiveBan = Math.max(localBan, hubBan);
            writeRateLimited(mapper, response, effectiveBan > 0L ? effectiveBan : retry);
            return;
        }

        chain.doFilter(request, response);
    }

    public int localBrowseWindowCount() {
        return localBrowseWindows.size();
    }

    public int localViolationCount() {
        return localViolations.size();
    }

    public int localBanCount() {
        return localBans.size();
    }

    private void recordCrawlerBlockedSafely(String ip) {
        if (redisHub == null) return;
        try {
            redisHub.recordCrawlerBlocked(ip);
        } catch (RuntimeException ignored) {}
    }

    private boolean isIpBannedSafely(String ip) {
        if (redisHub == null) return false;
        try {
            return redisHub.isIpBanned(ip);
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    private long recordHubViolationSafely(String ip) {
        if (redisHub == null) return 0L;
        try {
            return redisHub.recordRateViolationAndMaybeBan(ip);
        } catch (RuntimeException ignored) {
            return 0L;
        }
    }

    private static boolean isMaliciousCrawler(HttpServletRequest request) {
        Enumeration<String> scraperFlags = request.getHeaders("X-Scraper-Bot");
        if (scraperFlags != null) {
            int seen = 0;
            while (scraperFlags.hasMoreElements() && seen++ < MAX_INSPECTED_HEADERS) {
                String flag = scraperFlags.nextElement();
                if (flag != null && "1".equals(flag.trim())) {
                    return true;
                }
            }
        } else {
            String scraperFlag = request.getHeader("X-Scraper-Bot");
            if (scraperFlag != null && "1".equals(scraperFlag.trim())) {
                return true;
            }
        }
        Enumeration<String> userAgents = request.getHeaders("User-Agent");
        if (userAgents != null) {
            int seen = 0;
            while (userAgents.hasMoreElements() && seen++ < MAX_INSPECTED_HEADERS) {
                if (matchesMaliciousUa(userAgents.nextElement())) {
                    return true;
                }
            }
        } else if (matchesMaliciousUa(request.getHeader("User-Agent"))) {
            return true;
        }
        return false;
    }

    private static boolean matchesMaliciousUa(String ua) {
        if (ua == null || ua.isEmpty()) {
            return false;
        }
        String boundedUa = ua.length() > MAX_UA_INSPECT_LENGTH ? ua.substring(0, MAX_UA_INSPECT_LENGTH) : ua;
        return MALICIOUS_UA.matcher(boundedUa).find();
    }

    private static boolean exceedsPaginationParam(HttpServletRequest request, String name, int max) {
        String[] values = request.getParameterValues(name);
        if (values != null && values.length > 0) {
            if (values.length > MAX_INSPECTED_PARAMS) {
                return true;
            }
            for (String value : values) {
                if (exceedsPagination(value, max)) {
                    return true;
                }
            }
            return false;
        }
        return exceedsPagination(request.getParameter(name), max);
    }

    private static boolean exceedsPagination(String raw, int max) {
        if (raw == null || raw.isBlank()) return false;
        String trimmed = raw.trim();
        try {
            return Long.parseLong(trimmed) > max;
        } catch (NumberFormatException ignored) {
            // 防止超大纯数字绕过 Long.parseLong 溢出检测从而逃逸深分页拦截。
            return POSITIVE_DIGITS.matcher(trimmed).matches();
        }
    }

    /**
     * 归一化应用内路径：剥离绝对 URI scheme/authority、查询与片段、有界百分号解码、统一斜杠、
     * 剥离矩阵参数（;...）、折叠点段（./..）与段尾点号，并在边界处剥离 contextPath，防止路径变体绕过限流过滤器。
     */
    static String safeApplicationPath(HttpServletRequest request) {
        String uri = request.getRequestURI();
        if (uri == null || uri.isEmpty()) {
            return "/";
        }
        String normalizedUri = normalizeRawPath(uri);
        String rawContext = request.getContextPath();
        if (rawContext != null && !rawContext.isEmpty()) {
            String normalizedCtx = normalizeRawPath(rawContext);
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

    private static String normalizeRawPath(String raw) {
        String candidate = stripQueryAndFragment(raw);
        candidate = stripAbsoluteSchemeAndAuthority(candidate);
        candidate = percentDecodeBounded(candidate);
        candidate = stripQueryAndFragment(candidate);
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

    private static String percentDecodeBounded(String raw) {
        String current = raw;
        for (int round = 0; round < MAX_PERCENT_DECODE_ROUNDS; round++) {
            if (current.indexOf('%') < 0) {
                break;
            }
            String decoded = percentDecodeOnce(current);
            if (decoded.equals(current)) {
                break;
            }
            current = decoded;
        }
        return current;
    }

    private static String percentDecodeOnce(String s) {
        int len = s.length();
        StringBuilder out = new StringBuilder(len);
        byte[] utf8Buf = null;
        int utf8Len = 0;
        int i = 0;
        while (i < len) {
            char c = s.charAt(i);
            if (c == '%' && i + 2 < len) {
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
            if (utf8Len > 0) {
                out.append(new String(utf8Buf, 0, utf8Len, StandardCharsets.UTF_8));
                utf8Len = 0;
            }
            out.append(c);
            i++;
        }
        if (utf8Len > 0) {
            out.append(new String(utf8Buf, 0, utf8Len, StandardCharsets.UTF_8));
        }
        return out.toString();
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
            if (c < 0x20 || c == 0x7f) {
                continue;
            }
            sb.append(c);
        }
        return sb.toString();
    }

    /**
     * 仅提取容器已核验的对端地址，忽略 X-Forwarded-For / X-Real-IP / Forwarded 等客户端可伪造头；
     * 统一剥离 IPv6 方括号与作用域后缀并小写化，对畸形/控制字符/超长键做定长确定性摘要，防止内存膨胀或限流绕过。
     */
    static String safeClientIp(HttpServletRequest request) {
        String remoteAddr = request.getRemoteAddr();
        if (remoteAddr == null) return "unknown";
        String trimmed = remoteAddr.trim();
        if (trimmed.isEmpty()) return "unknown";
        if (trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length() > 2) {
            trimmed = trimmed.substring(1, trimmed.length() - 1).trim();
        }
        int zoneIndex = trimmed.indexOf('%');
        if (zoneIndex > 0) {
            trimmed = trimmed.substring(0, zoneIndex).trim();
        }
        if (trimmed.isEmpty()) return "unknown";
        return normalizeSubjectKey(trimmed.toLowerCase(Locale.ROOT));
    }

    /** 规范化限流主体键：合法短键原样保留，含控制字符/非法字符或超长输入统一折叠为定长安全摘要键。 */
    static String normalizeSubjectKey(String raw) {
        if (raw == null) return "unknown";
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return "unknown";
        if (SAFE_SUBJECT_KEY.matcher(trimmed).matches()) {
            return trimmed;
        }
        return "malformed:" + Fingerprints.sha256(trimmed).substring(0, 16);
    }

    static void writeRateLimited(ObjectMapper mapper, HttpServletResponse response, long retryAfterSeconds) throws IOException {
        long safeRetry = Math.max(1L, retryAfterSeconds);
        response.setHeader("Retry-After", Long.toString(safeRetry));
        response.setHeader("Cache-Control", "no-store");
        ApiErrorWriter.write(
            mapper,
            response,
            ResponseCode.AUTH_RATE_LIMITED,
            ResponseCode.AUTH_RATE_LIMITED.getInfo(),
            Map.of("retryAfterSeconds", safeRetry)
        );
    }

    /**
     * 严格容量上限的本地计数窗口存储：
     * 容量满时优先清理已过期窗口；若全为活跃键则按最近最少使用（LRU）顺序淘汰冷条目，保证内存上限恒定且持续高频源不被冷流量挤出。
     */
    static final class BoundedWindowStore {

        private final int maxEntries;
        private final LinkedHashMap<String, WindowEntry> entries;
        private long earliestUntilMillis = Long.MAX_VALUE;

        BoundedWindowStore(int maxEntries) {
            this.maxEntries = maxEntries;
            this.entries = new LinkedHashMap<>(Math.min(maxEntries, 256), 0.75f, true);
        }

        synchronized long acquire(String policy, String subject, int permits, int windowSeconds, long nowMillis) {
            int safeWindowSeconds = Math.max(1, windowSeconds);
            String key = sanitizeStoreKey(policy + ":" + subject);
            WindowEntry existing = entries.get(key);
            if (existing != null && existing.untilMillis > nowMillis) {
                if (existing.count < Integer.MAX_VALUE) {
                    existing.count++;
                }
                return existing.count <= permits ? 0L : remainingSeconds(existing.untilMillis, nowMillis);
            }
            if (existing != null) {
                entries.remove(key);
            }
            ensureCapacityForNewKey(nowMillis);
            long untilMillis = deadlineMillis(nowMillis, safeWindowSeconds);
            entries.put(key, new WindowEntry(untilMillis, 1));
            if (untilMillis < earliestUntilMillis) {
                earliestUntilMillis = untilMillis;
            }
            return 1 <= permits ? 0L : safeWindowSeconds;
        }

        synchronized long putDeadline(String key, int durationSeconds, long nowMillis) {
            int safeDurationSeconds = Math.max(1, durationSeconds);
            String safeKey = sanitizeStoreKey(key);
            entries.remove(safeKey);
            ensureCapacityForNewKey(nowMillis);
            long untilMillis = deadlineMillis(nowMillis, safeDurationSeconds);
            entries.put(safeKey, new WindowEntry(untilMillis, 1));
            if (untilMillis < earliestUntilMillis) {
                earliestUntilMillis = untilMillis;
            }
            return safeDurationSeconds;
        }

        private static long deadlineMillis(long nowMillis, int durationSeconds) {
            long deltaMillis = durationSeconds * 1000L;
            return nowMillis > Long.MAX_VALUE - deltaMillis ? Long.MAX_VALUE : nowMillis + deltaMillis;
        }

        synchronized long remainingSeconds(String key, long nowMillis) {
            String safeKey = sanitizeStoreKey(key);
            WindowEntry existing = entries.get(safeKey);
            if (existing == null) {
                return 0L;
            }
            if (existing.untilMillis <= nowMillis) {
                entries.remove(safeKey);
                return 0L;
            }
            return remainingSeconds(existing.untilMillis, nowMillis);
        }

        private static String sanitizeStoreKey(String raw) {
            if (raw == null || raw.isEmpty()) {
                return "empty";
            }
            if (raw.length() <= MAX_STORE_KEY_LENGTH && !containsControlChar(raw)) {
                return raw;
            }
            return "hash:" + Fingerprints.sha256(raw).substring(0, 24);
        }

        private static boolean containsControlChar(String value) {
            for (int i = 0; i < value.length(); i++) {
                if (Character.isISOControl(value.charAt(i))) {
                    return true;
                }
            }
            return false;
        }

        synchronized int size() {
            return entries.size();
        }

        private void ensureCapacityForNewKey(long nowMillis) {
            if (entries.size() < maxEntries) {
                return;
            }
            if (nowMillis >= earliestUntilMillis) {
                long nextEarliest = Long.MAX_VALUE;
                Iterator<Map.Entry<String, WindowEntry>> iterator = entries.entrySet().iterator();
                while (iterator.hasNext()) {
                    WindowEntry entry = iterator.next().getValue();
                    if (entry.untilMillis <= nowMillis) {
                        iterator.remove();
                    } else if (entry.untilMillis < nextEarliest) {
                        nextEarliest = entry.untilMillis;
                    }
                }
                earliestUntilMillis = nextEarliest;
            }
            while (entries.size() >= maxEntries) {
                String victimKey = null;
                int victimCount = Integer.MAX_VALUE;
                int scanned = 0;
                for (Map.Entry<String, WindowEntry> entry : entries.entrySet()) {
                    int count = entry.getValue().count;
                    if (count < victimCount) {
                        victimCount = count;
                        victimKey = entry.getKey();
                        if (victimCount <= 1) {
                            break;
                        }
                    }
                    if (++scanned >= EVICTION_SCAN_LIMIT) {
                        break;
                    }
                }
                if (victimKey == null) {
                    earliestUntilMillis = Long.MAX_VALUE;
                    break;
                }
                entries.remove(victimKey);
            }
        }

        private static long remainingSeconds(long untilMillis, long nowMillis) {
            return Math.max(1L, (untilMillis - nowMillis + 999L) / 1000L);
        }
    }

    private static final class WindowEntry {

        final long untilMillis;
        int count;

        WindowEntry(long untilMillis, int count) {
            this.untilMillis = untilMillis;
            this.count = count;
        }
    }
}
