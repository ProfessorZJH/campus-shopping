package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.adapter.repository.IRequestQuotaRepository;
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
 * 2) 深分页抓取防护（page > 100 或 size > 100）；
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
    private final int maxLocalEntries;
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
        this.maxLocalEntries = maxLocalEntries;
        this.clockMillis = Objects.requireNonNull(clockMillis, "clockMillis");
        this.localBrowseWindows = new BoundedWindowStore(maxLocalEntries);
        this.localViolations = new BoundedWindowStore(maxLocalEntries);
        this.localBans = new BoundedWindowStore(maxLocalEntries);
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        if (!enabled || !"GET".equals(request.getMethod())) return true;
        String path = RequestPath.applicationPath(request);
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
        if ("1".equals(scraperFlag) || (ua != null && MALICIOUS_UA.matcher(ua.toLowerCase(Locale.ROOT)).find())) {
            recordCrawlerBlockedSafely(ip);
            writeRateLimited(mapper, response, MALICIOUS_UA_RETRY_SECONDS);
            return;
        }
        if (exceedsPagination(request.getParameter("page"), 100) || exceedsPagination(request.getParameter("size"), 100)) {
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
            boolean allowHubPropagation = !redisDegraded && localViolations.size() < maxLocalEntries;
            long violationWindowRetry = localViolations.acquire("public-browse-violation", ip, BAN_VIOLATION_THRESHOLD - 1, BAN_WINDOW_SECONDS, now);
            long localBan = violationWindowRetry > 0 ? localBans.putDeadline(ip, BAN_DURATION_SECONDS, now) : 0L;
            long hubBan = allowHubPropagation ? recordHubViolationSafely(ip) : 0L;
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

    private static boolean exceedsPagination(String raw, int max) {
        if (raw == null || raw.isBlank()) return false;
        try {
            return Long.parseLong(raw.trim()) > max;
        } catch (NumberFormatException ignored) {
            return false;
        }
    }

    /** 仅提取容器已核验的对端地址，忽略 X-Forwarded-For / X-Real-IP / Forwarded 等客户端可伪造头。 */
    static String safeClientIp(HttpServletRequest request) {
        String remoteAddr = request.getRemoteAddr();
        if (remoteAddr == null) return "unknown";
        String trimmed = remoteAddr.trim();
        if (trimmed.isEmpty()) return "unknown";
        int zoneIndex = trimmed.indexOf('%');
        if (zoneIndex > 0) {
            trimmed = trimmed.substring(0, zoneIndex);
        }
        if (trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length() > 2) {
            trimmed = trimmed.substring(1, trimmed.length() - 1);
        }
        return trimmed.isEmpty() ? "unknown" : trimmed;
    }

    static void writeRateLimited(ObjectMapper mapper, HttpServletResponse response, long retryAfterSeconds) throws IOException {
        response.setHeader("Retry-After", Long.toString(Math.max(1L, retryAfterSeconds)));
        ApiErrorWriter.write(mapper, response, 429, ResponseCode.AUTH_RATE_LIMITED);
    }

    /**
     * 严格容量上限的本地计数窗口存储：
     * 容量满时优先清理已过期窗口；若全为活跃键则按最早写入顺序淘汰最旧条目，保证内存上限恒定且单次操作均摊 O(1)。
     */
    static final class BoundedWindowStore {

        private final int maxEntries;
        private final LinkedHashMap<String, WindowEntry> entries;
        private long earliestUntilMillis = Long.MAX_VALUE;

        BoundedWindowStore(int maxEntries) {
            this.maxEntries = maxEntries;
            this.entries = new LinkedHashMap<>(Math.min(maxEntries, 256), 0.75f, false);
        }

        synchronized long acquire(String policy, String subject, int permits, int windowSeconds, long nowMillis) {
            String key = policy + ":" + subject;
            WindowEntry existing = entries.get(key);
            if (existing != null && existing.untilMillis > nowMillis) {
                existing.count++;
                return existing.count <= permits ? 0L : remainingSeconds(existing.untilMillis, nowMillis);
            }
            if (existing != null) {
                entries.remove(key);
            }
            ensureCapacityForNewKey(nowMillis);
            long untilMillis = nowMillis + windowSeconds * 1000L;
            entries.put(key, new WindowEntry(untilMillis, 1));
            if (untilMillis < earliestUntilMillis) {
                earliestUntilMillis = untilMillis;
            }
            return 1 <= permits ? 0L : Math.max(1L, windowSeconds);
        }

        synchronized long putDeadline(String key, int durationSeconds, long nowMillis) {
            entries.remove(key);
            ensureCapacityForNewKey(nowMillis);
            long untilMillis = nowMillis + durationSeconds * 1000L;
            entries.put(key, new WindowEntry(untilMillis, 1));
            if (untilMillis < earliestUntilMillis) {
                earliestUntilMillis = untilMillis;
            }
            return Math.max(1L, durationSeconds);
        }

        synchronized long remainingSeconds(String key, long nowMillis) {
            WindowEntry existing = entries.get(key);
            if (existing == null) {
                return 0L;
            }
            if (existing.untilMillis <= nowMillis) {
                entries.remove(key);
                return 0L;
            }
            return remainingSeconds(existing.untilMillis, nowMillis);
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
