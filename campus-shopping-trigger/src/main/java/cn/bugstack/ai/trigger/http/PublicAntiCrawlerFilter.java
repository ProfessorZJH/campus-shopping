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
    private static final int MAX_STORE_KEY_LENGTH = 128;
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
        if (!enabled || !"GET".equals(request.getMethod())) return true;
        String path = safeApplicationPath(request);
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

        String ua = request.getHeader("User-Agent");
        String scraperFlag = request.getHeader("X-Scraper-Bot");
        if (isMaliciousCrawler(ua, scraperFlag)) {
            recordCrawlerBlockedSafely(ip);
            writeRateLimited(mapper, response, MALICIOUS_UA_RETRY_SECONDS);
            return;
        }
        if (
            exceedsPagination(request.getParameter("page"), 100) ||
            exceedsPagination(request.getParameter("size"), 100) ||
            exceedsPagination(request.getParameter("pageSize"), 100)
        ) {
            response.setHeader("Cache-Control", "no-store");
            ApiErrorWriter.write(mapper, response, 400, ResponseCode.ILLEGAL_PARAMETER);
            return;
        }

        long localBanSeconds = localBans.remainingSeconds(ip, now);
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
        if (quotas != null) {
            try {
                retry = quotas.acquire("public-browse-ip", ip, BROWSE_PERMITS, BROWSE_WINDOW_SECONDS);
            } catch (RuntimeException ignored) {
                // 安全 Redis 故障时退回有界本地滑窗限流：既保持公开目录可用性，又阻断趁故障高频抓取与内存膨胀。
                redisDegraded = true;
                retry = localBrowseWindows.acquire("public-browse-ip", ip, BROWSE_PERMITS, BROWSE_WINDOW_SECONDS, now);
            }
        } else {
            retry = localBrowseWindows.acquire("public-browse-ip", ip, BROWSE_PERMITS, BROWSE_WINDOW_SECONDS, now);
        }

        if (retry > 0) {
            long violationWindowRetry = localViolations.acquire("public-browse-violation", ip, BAN_VIOLATION_THRESHOLD - 1, BAN_WINDOW_SECONDS, now);
            long localBan = violationWindowRetry > 0 ? localBans.putDeadline(ip, BAN_DURATION_SECONDS, now) : 0L;
            long hubBan = !redisDegraded ? recordHubViolationSafely(ip) : 0L;
            long effectiveBan = Math.max(localBan, hubBan);
            writeRateLimited(mapper, response, effectiveBan > 0 ? effectiveBan : retry);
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

    private static boolean isMaliciousCrawler(String ua, String scraperFlag) {
        if (scraperFlag != null && "1".equals(scraperFlag.trim())) {
            return true;
        }
        if (ua == null || ua.isEmpty()) {
            return false;
        }
        String boundedUa = ua.length() > MAX_UA_INSPECT_LENGTH ? ua.substring(0, MAX_UA_INSPECT_LENGTH) : ua;
        return MALICIOUS_UA.matcher(boundedUa).find();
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

    /** 归一化应用内路径：剥离 contextPath、矩阵参数（;...）、重复斜杠与尾部斜杠，防止路径参数绕过限流过滤器。 */
    static String safeApplicationPath(HttpServletRequest request) {
        String uri = request.getRequestURI();
        if (uri == null || uri.isEmpty()) {
            return "/";
        }
        String contextPath = request.getContextPath();
        String path = contextPath != null && !contextPath.isEmpty() && uri.startsWith(contextPath) ? uri.substring(contextPath.length()) : uri;
        if (path.isEmpty()) {
            return "/";
        }
        StringBuilder normalized = new StringBuilder(Math.min(path.length(), 256));
        boolean skippingMatrix = false;
        boolean prevSlash = false;
        for (int i = 0; i < path.length(); i++) {
            char c = path.charAt(i);
            if (c == '/') {
                skippingMatrix = false;
                if (!prevSlash) {
                    normalized.append('/');
                    prevSlash = true;
                }
            } else if (c == ';') {
                skippingMatrix = true;
            } else if (!skippingMatrix) {
                normalized.append(c);
                prevSlash = false;
            }
        }
        int len = normalized.length();
        if (len > 1 && normalized.charAt(len - 1) == '/') {
            normalized.setLength(len - 1);
        }
        return len == 0 ? "/" : normalized.toString();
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
        response.setHeader("Retry-After", Long.toString(Math.max(1L, retryAfterSeconds)));
        response.setHeader("Cache-Control", "no-store");
        ApiErrorWriter.write(mapper, response, 429, ResponseCode.AUTH_RATE_LIMITED);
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
                existing.count++;
                return existing.count <= permits ? 0L : remainingSeconds(existing.untilMillis, nowMillis);
            }
            if (existing != null) {
                entries.remove(key);
            }
            ensureCapacityForNewKey(nowMillis);
            long untilMillis = nowMillis + safeWindowSeconds * 1000L;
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
            long untilMillis = nowMillis + safeDurationSeconds * 1000L;
            entries.put(safeKey, new WindowEntry(untilMillis, 1));
            if (untilMillis < earliestUntilMillis) {
                earliestUntilMillis = untilMillis;
            }
            return safeDurationSeconds;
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
                Iterator<Map.Entry<String, WindowEntry>> iterator = entries.entrySet().iterator();
                if (!iterator.hasNext()) {
                    earliestUntilMillis = Long.MAX_VALUE;
                    break;
                }
                iterator.next();
                iterator.remove();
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
