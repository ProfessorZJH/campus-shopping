package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.adapter.repository.IRequestQuotaRepository;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.Enumeration;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.LongSupplier;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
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

    private static final Logger log = LoggerFactory.getLogger(PublicAntiCrawlerFilter.class);
    private static final long REDIS_WARN_INTERVAL_MS = 10_000L;
    private static final Pattern MALICIOUS_UA = Pattern.compile("sqlmap|nikto|masscan|zgrab|scrapy|python-urllib/bot", Pattern.CASE_INSENSITIVE);
    private static final Pattern SAFE_SUBJECT_KEY = Pattern.compile("^[0-9a-zA-Z.:_-]{1,64}$");
    private static final Pattern POSITIVE_DIGITS = Pattern.compile("^\\+?\\d+$");
    private static final int MAX_UA_INSPECT_LENGTH = 2048;
    private static final int MAX_INSPECTED_HEADERS = 16;
    private static final int MAX_INSPECTED_PARAMS = 32;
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
    private final AtomicLong lastRedisWarnAtMillis = new AtomicLong(0L);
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
        if (
            path.equals("/api/v1/products") ||
            path.startsWith("/api/v1/products/") ||
            path.equals("/api/v1/merchants/public") ||
            path.startsWith("/api/v1/merchants/public/") ||
            path.equals("/api/v1/discovery") ||
            path.startsWith("/api/v1/discovery/")
        ) {
            return false;
        }
        return !(
            RequestPath.hasMalformedEncoding(request) &&
            (path.startsWith("/api/v1/products") || path.startsWith("/api/v1/merchants/public") || path.startsWith("/api/v1/discovery"))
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
        if (RequestPath.hasMalformedEncoding(request)) {
            response.setHeader("Cache-Control", "no-store");
            ApiErrorWriter.write(mapper, response, ResponseCode.ILLEGAL_PARAMETER);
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
        } catch (RuntimeException error) {
            warnRedisDegradedRateLimited("record_crawler_blocked", error);
        }
    }

    private boolean isIpBannedSafely(String ip) {
        if (redisHub == null) return false;
        try {
            return redisHub.isIpBanned(ip);
        } catch (RuntimeException error) {
            warnRedisDegradedRateLimited("check_ip_banned", error);
            return false;
        }
    }

    private long recordHubViolationSafely(String ip) {
        if (redisHub == null) return 0L;
        try {
            return redisHub.recordRateViolationAndMaybeBan(ip);
        } catch (RuntimeException error) {
            warnRedisDegradedRateLimited("record_rate_violation", error);
            return 0L;
        }
    }

    private void warnRedisDegradedRateLimited(String operation, RuntimeException error) {
        long now = clockMillis.getAsLong();
        long prev = lastRedisWarnAtMillis.get();
        if ((prev == 0L || now - prev >= REDIS_WARN_INTERVAL_MS) && lastRedisWarnAtMillis.compareAndSet(prev, now)) {
            log.warn("public_anti_crawler_redis_degraded operation={} diagnostic={}", operation, FailureDiagnostics.describe(error));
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
     * 归一化应用内路径：统一复用 {@link RequestPath#applicationPath(HttpServletRequest)} 消除路径变体绕过。
     */
    static String safeApplicationPath(HttpServletRequest request) {
        return RequestPath.applicationPath(request);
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
