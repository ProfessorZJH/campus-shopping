package cn.bugstack.ai.trigger.http;

import java.lang.management.GarbageCollectorMXBean;
import java.lang.management.ManagementFactory;
import java.lang.management.MemoryMXBean;
import java.lang.management.MemoryUsage;
import java.lang.management.RuntimeMXBean;
import java.lang.management.ThreadMXBean;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicLongArray;
import java.util.concurrent.atomic.LongAccumulator;
import java.util.concurrent.atomic.LongAdder;
import java.util.regex.Pattern;
import org.springframework.stereotype.Component;

/**
 * 零外部依赖的进程内可观测性指标注册中心。
 * 采用有界路由桶（最多 128 个）与无锁 512 采样环形缓冲区，实时计算 P50/P95/P99 延迟并渲染 Prometheus 0.0.4 文本。
 */
@Component
public class ObservabilityMetricsRegistry {

    static final int RING_CAPACITY = 512;
    static final int MAX_ROUTE_BUCKETS = 128;
    static final int MAX_CUSTOM_COUNTERS = 64;
    static final int MAX_RAW_PATH_LENGTH = 512;
    static final int MAX_NORMALIZED_PATH_LENGTH = 128;
    static final int MAX_PATH_SEGMENTS = 12;
    private static final String OVERFLOW_ROUTE = "/_other";
    private static final String OTHER_METHOD = "OTHER";
    private static final Set<String> ALLOWED_METHODS = Set.of("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS");
    // 预留 8 个标准方法+OTHER 的 /_other 溢出桶槽位，确保并发与任意方法下 routes.size() 恒定不超过 MAX_ROUTE_BUCKETS。
    private static final int MAX_NORMAL_ROUTE_BUCKETS = MAX_ROUTE_BUCKETS - (ALLOWED_METHODS.size() + 1);

    private static final Pattern UUID_SEGMENT = Pattern.compile("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");
    private static final Pattern NUMERIC_SEGMENT = Pattern.compile("^\\d+$");
    private static final Pattern SAFE_COUNTER_NAME = Pattern.compile("^[a-zA-Z0-9_.-]{1,64}$");

    private static final Set<String> ENTITY_PARENT_SEGMENTS = Set.of(
        "merchants",
        "products",
        "orders",
        "skus",
        "stocks",
        "invitations",
        "bases",
        "documents",
        "conversations",
        "proposals",
        "merchant-applications",
        "members",
        "roles",
        "media",
        "public",
        "cart",
        "qiniu",
        "images"
    );

    private static final Set<String> STATIC_SUB_SEGMENTS = Set.of(
        "public",
        "page",
        "mine",
        "home",
        "reviews",
        "recommendations",
        "profile",
        "images",
        "products",
        "orders",
        "stocks",
        "stock-movements",
        "statistics",
        "operations",
        "aftersales",
        "pickups",
        "quick-verify",
        "rbac",
        "permissions",
        "roles",
        "invitations",
        "members",
        "audit-logs",
        "qiniu",
        "stream",
        "debug",
        "turn",
        "bases",
        "documents",
        "store",
        "snapshot",
        "metrics"
    );

    private final Instant startedAt = Instant.now();
    private final LongAdder inFlight = new LongAdder();
    private final LongAdder totalRequests = new LongAdder();
    private final LongAdder status2xx = new LongAdder();
    private final LongAdder status4xx = new LongAdder();
    private final LongAdder status5xx = new LongAdder();
    private final ConcurrentHashMap<String, RouteStats> routes = new ConcurrentHashMap<>();
    private final AtomicInteger normalRouteCount = new AtomicInteger();
    private final ConcurrentHashMap<String, LongAdder> customCounters = new ConcurrentHashMap<>();
    private final AtomicInteger customCounterCount = new AtomicInteger();

    public void onRequestStart() {
        inFlight.increment();
    }

    public void onRequestEnd() {
        inFlight.decrement();
    }

    public void recordHttpRequest(String rawMethod, String rawPath, int status, long elapsedNanos) {
        String method = normalizeMethod(rawMethod);
        String route = normalizePath(rawPath);
        long safeNanos = Math.max(0L, elapsedNanos);
        totalRequests.increment();
        if (status >= 200 && status < 300) status2xx.increment();
        else if (status >= 400 && status < 500) status4xx.increment();
        else if (status >= 500) status5xx.increment();

        RouteStats stats = resolveRouteBucket(method, route);
        stats.record(status, safeNanos);
    }

    public void incrementCounter(String name) {
        incrementCounter(name, 1L);
    }

    public void incrementCounter(String name, long delta) {
        if (name == null || delta <= 0L || !SAFE_COUNTER_NAME.matcher(name).matches()) return;
        LongAdder adder = customCounters.get(name);
        if (adder == null) {
            if (!tryReserveSlot(customCounterCount, MAX_CUSTOM_COUNTERS)) return;
            LongAdder created = new LongAdder();
            LongAdder raced = customCounters.putIfAbsent(name, created);
            if (raced != null) {
                customCounterCount.decrementAndGet();
                adder = raced;
            } else {
                adder = created;
            }
        }
        adder.add(delta);
    }

    public Snapshot snapshot() {
        long total = totalRequests.sum();
        long s2 = status2xx.sum();
        long s4 = status4xx.sum();
        long s5 = status5xx.sum();
        long currentInFlight = Math.max(0L, inFlight.sum());
        double errorRate = total == 0L ? 0.0 : round4(Math.min(1.0, (double) s5 / (double) total));

        List<RouteSnapshot> routeSnapshots = new ArrayList<>(routes.size());
        for (RouteStats stats : routes.values()) {
            routeSnapshots.add(stats.snapshot());
        }
        routeSnapshots.sort(Comparator.comparingLong(RouteSnapshot::count).reversed().thenComparing(RouteSnapshot::route).thenComparing(RouteSnapshot::method));

        Map<String, Long> counterSnapshot = new LinkedHashMap<>();
        customCounters
            .entrySet()
            .stream()
            .sorted(Map.Entry.comparingByKey())
            .forEach(entry -> counterSnapshot.put(entry.getKey(), entry.getValue().sum()));

        MemoryMXBean memoryBean = ManagementFactory.getMemoryMXBean();
        MemoryUsage heap = memoryBean.getHeapMemoryUsage();
        MemoryUsage nonHeap = memoryBean.getNonHeapMemoryUsage();
        ThreadMXBean threadBean = ManagementFactory.getThreadMXBean();
        RuntimeMXBean runtimeBean = ManagementFactory.getRuntimeMXBean();

        long gcCount = 0L;
        long gcTimeMs = 0L;
        for (GarbageCollectorMXBean gc : ManagementFactory.getGarbageCollectorMXBeans()) {
            long c = gc.getCollectionCount();
            long t = gc.getCollectionTime();
            if (c > 0L) gcCount += c;
            if (t > 0L) gcTimeMs += t;
        }

        long uptimeSec = Math.max(0L, runtimeBean.getUptime() / 1000L);
        return new Snapshot(
            Instant.now(),
            startedAt,
            uptimeSec,
            currentInFlight,
            total,
            s2,
            s4,
            s5,
            errorRate,
            Math.max(0L, heap.getUsed()),
            Math.max(0L, heap.getMax()),
            Math.max(0L, nonHeap.getUsed()),
            threadBean.getThreadCount(),
            threadBean.getPeakThreadCount(),
            gcCount,
            gcTimeMs,
            List.copyOf(routeSnapshots),
            Map.copyOf(counterSnapshot)
        );
    }

    /** 输出兼容 Prometheus 0.0.4 文本抓取协议的指标报文。 */
    public String renderPrometheus() {
        Snapshot snap = snapshot();
        StringBuilder sb = new StringBuilder(2048);

        sb.append("# HELP campus_http_requests_total Total HTTP requests partitioned by method, normalized route, and status class.\n");
        sb.append("# TYPE campus_http_requests_total counter\n");
        for (RouteSnapshot r : snap.routes()) {
            String m = escapeLabel(r.method());
            String path = escapeLabel(r.route());
            sb.append("campus_http_requests_total{method=\"")
                .append(m)
                .append("\",route=\"")
                .append(path)
                .append("\",status_class=\"2xx\"} ")
                .append(r.status2xx())
                .append('\n');
            sb.append("campus_http_requests_total{method=\"")
                .append(m)
                .append("\",route=\"")
                .append(path)
                .append("\",status_class=\"4xx\"} ")
                .append(r.status4xx())
                .append('\n');
            sb.append("campus_http_requests_total{method=\"")
                .append(m)
                .append("\",route=\"")
                .append(path)
                .append("\",status_class=\"5xx\"} ")
                .append(r.status5xx())
                .append('\n');
        }

        sb.append("# HELP campus_http_request_duration_ms HTTP request latency percentiles in milliseconds.\n");
        sb.append("# TYPE campus_http_request_duration_ms gauge\n");
        for (RouteSnapshot r : snap.routes()) {
            String m = escapeLabel(r.method());
            String path = escapeLabel(r.route());
            sb.append("campus_http_request_duration_ms{method=\"")
                .append(m)
                .append("\",route=\"")
                .append(path)
                .append("\",quantile=\"0.5\"} ")
                .append(formatMs(r.p50LatencyMs()))
                .append('\n');
            sb.append("campus_http_request_duration_ms{method=\"")
                .append(m)
                .append("\",route=\"")
                .append(path)
                .append("\",quantile=\"0.95\"} ")
                .append(formatMs(r.p95LatencyMs()))
                .append('\n');
            sb.append("campus_http_request_duration_ms{method=\"")
                .append(m)
                .append("\",route=\"")
                .append(path)
                .append("\",quantile=\"0.99\"} ")
                .append(formatMs(r.p99LatencyMs()))
                .append('\n');
        }

        sb.append("# HELP campus_http_inflight_requests Current number of in-flight HTTP requests.\n");
        sb.append("# TYPE campus_http_inflight_requests gauge\n");
        sb.append("campus_http_inflight_requests ").append(snap.inFlightRequests()).append('\n');

        sb.append("# HELP campus_jvm_memory_used_bytes JVM memory currently used in bytes.\n");
        sb.append("# TYPE campus_jvm_memory_used_bytes gauge\n");
        sb.append("campus_jvm_memory_used_bytes{area=\"heap\"} ").append(snap.heapUsedBytes()).append('\n');
        sb.append("campus_jvm_memory_used_bytes{area=\"nonheap\"} ").append(snap.nonHeapUsedBytes()).append('\n');

        sb.append("# HELP campus_jvm_memory_max_bytes JVM maximum heap memory in bytes.\n");
        sb.append("# TYPE campus_jvm_memory_max_bytes gauge\n");
        sb.append("campus_jvm_memory_max_bytes{area=\"heap\"} ").append(snap.heapMaxBytes()).append('\n');

        sb.append("# HELP campus_jvm_threads_live Current live JVM thread count.\n");
        sb.append("# TYPE campus_jvm_threads_live gauge\n");
        sb.append("campus_jvm_threads_live ").append(snap.liveThreads()).append('\n');

        sb.append("# HELP campus_jvm_gc_count_total Total JVM garbage collection count.\n");
        sb.append("# TYPE campus_jvm_gc_count_total counter\n");
        sb.append("campus_jvm_gc_count_total ").append(snap.gcCount()).append('\n');

        sb.append("# HELP campus_jvm_gc_time_ms_total Total JVM garbage collection elapsed milliseconds.\n");
        sb.append("# TYPE campus_jvm_gc_time_ms_total counter\n");
        sb.append("campus_jvm_gc_time_ms_total ").append(snap.gcTimeMs()).append('\n');

        sb.append("# HELP campus_uptime_seconds Application JVM uptime in seconds.\n");
        sb.append("# TYPE campus_uptime_seconds gauge\n");
        sb.append("campus_uptime_seconds ").append(snap.uptimeSeconds()).append('\n');

        if (!snap.customCounters().isEmpty()) {
            sb.append("# HELP campus_business_events_total Custom domain and operational counters.\n");
            sb.append("# TYPE campus_business_events_total counter\n");
            for (Map.Entry<String, Long> entry : snap.customCounters().entrySet()) {
                sb.append("campus_business_events_total{name=\"").append(escapeLabel(entry.getKey())).append("\"} ").append(entry.getValue()).append('\n');
            }
        }
        return sb.toString();
    }

    /**
     * 将路径中的 UUID、数字或动态实体 ID 折叠为 {id}，同时剥离矩阵参数、拦截控制字符与超长/深层路径，防止高基数或大路径 OOM。
     */
    public static String normalizePath(String rawPath) {
        if (rawPath == null || rawPath.isBlank()) return "/";
        int q = rawPath.indexOf('?');
        int pathEnd = q >= 0 ? q : rawPath.length();
        if (pathEnd == 0) return "/";
        if (pathEnd > MAX_RAW_PATH_LENGTH) return OVERFLOW_ROUTE;

        for (int i = 0; i < pathEnd; i++) {
            char c = rawPath.charAt(i);
            if (c < 0x20 || c == 0x7f) return OVERFLOW_ROUTE;
        }

        StringBuilder normalized = new StringBuilder(Math.min(pathEnd, MAX_NORMALIZED_PATH_LENGTH));
        String prev = "";
        int segmentCount = 0;
        int idx = 0;
        while (idx < pathEnd) {
            int slash = rawPath.indexOf('/', idx);
            int next = slash < 0 || slash > pathEnd ? pathEnd : slash;
            int segEnd = next;
            int semi = rawPath.indexOf(';', idx);
            if (semi >= 0 && semi < segEnd) {
                segEnd = semi;
            }
            if (segEnd > idx) {
                segmentCount++;
                if (segmentCount > MAX_PATH_SEGMENTS) return OVERFLOW_ROUTE;
                String segment = rawPath.substring(idx, segEnd);
                normalized.append('/');
                if (isDynamicSegment(prev, segment)) {
                    normalized.append("{id}");
                    prev = "{id}";
                } else {
                    normalized.append(segment);
                    prev = segment;
                }
                if (normalized.length() > MAX_NORMALIZED_PATH_LENGTH) return OVERFLOW_ROUTE;
            }
            idx = next + 1;
        }
        return normalized.length() == 0 ? "/" : normalized.toString();
    }

    private static boolean isDynamicSegment(String previous, String segment) {
        if (UUID_SEGMENT.matcher(segment).matches() || NUMERIC_SEGMENT.matcher(segment).matches()) {
            return true;
        }
        if (ENTITY_PARENT_SEGMENTS.contains(previous) && !STATIC_SUB_SEGMENTS.contains(segment)) {
            return true;
        }
        return segment.length() > 48;
    }

    private static String normalizeMethod(String rawMethod) {
        if (rawMethod == null || rawMethod.isBlank()) return OTHER_METHOD;
        String upper = rawMethod.strip().toUpperCase(Locale.ROOT);
        return ALLOWED_METHODS.contains(upper) ? upper : OTHER_METHOD;
    }

    private RouteStats resolveRouteBucket(String method, String route) {
        if (OVERFLOW_ROUTE.equals(route)) {
            return overflowBucket(method);
        }
        String key = method + " " + route;
        RouteStats existing = routes.get(key);
        if (existing != null) return existing;
        if (!tryReserveSlot(normalRouteCount, MAX_NORMAL_ROUTE_BUCKETS)) {
            return overflowBucket(method);
        }
        RouteStats created = new RouteStats(method, route);
        RouteStats raced = routes.putIfAbsent(key, created);
        if (raced != null) {
            normalRouteCount.decrementAndGet();
            return raced;
        }
        return created;
    }

    private RouteStats overflowBucket(String method) {
        String overflowKey = method + " " + OVERFLOW_ROUTE;
        return routes.computeIfAbsent(overflowKey, ignored -> new RouteStats(method, OVERFLOW_ROUTE));
    }

    private static boolean tryReserveSlot(AtomicInteger counter, int limit) {
        while (true) {
            int current = counter.get();
            if (current >= limit) return false;
            if (counter.compareAndSet(current, current + 1)) return true;
        }
    }

    public static String escapeLabel(String value) {
        if (value == null || value.isEmpty()) return "";
        StringBuilder out = new StringBuilder(value.length());
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '\\' -> out.append("\\\\");
                case '"' -> out.append("\\\"");
                case '\n' -> out.append("\\n");
                case '\r' -> out.append("\\r");
                default -> {
                    if (c >= 0x20 && c != 0x7f) out.append(c);
                }
            }
        }
        return out.toString();
    }

    private static String formatMs(double ms) {
        return String.format(Locale.ROOT, "%.3f", ms);
    }

    private static double nanosToMs(long nanos) {
        return round3((double) nanos / 1_000_000.0);
    }

    private static double round3(double v) {
        return Math.round(v * 1000.0) / 1000.0;
    }

    private static double round4(double v) {
        return Math.round(v * 10000.0) / 10000.0;
    }

    private static long percentile(long[] sorted, double quantile) {
        if (sorted.length == 0) return 0L;
        int index = (int) Math.ceil(quantile * sorted.length) - 1;
        int bounded = Math.min(sorted.length - 1, Math.max(0, index));
        return sorted[bounded];
    }

    private static final class RouteStats {

        private final String method;
        private final String route;
        private final LongAdder count = new LongAdder();
        private final LongAdder status2xx = new LongAdder();
        private final LongAdder status4xx = new LongAdder();
        private final LongAdder status5xx = new LongAdder();
        private final LongAdder totalNanos = new LongAdder();
        private final LongAccumulator maxNanos = new LongAccumulator(Math::max, 0L);
        private final AtomicLongArray samples = new AtomicLongArray(RING_CAPACITY);
        private final AtomicLong writeIndex = new AtomicLong();

        RouteStats(String method, String route) {
            this.method = method;
            this.route = route;
            for (int i = 0; i < RING_CAPACITY; i++) {
                this.samples.set(i, -1L);
            }
        }

        void record(int status, long elapsedNanos) {
            count.increment();
            if (status >= 200 && status < 300) status2xx.increment();
            else if (status >= 400 && status < 500) status4xx.increment();
            else if (status >= 500) status5xx.increment();
            totalNanos.add(elapsedNanos);
            maxNanos.accumulate(elapsedNanos);
            int slot = (int) (writeIndex.getAndIncrement() & (RING_CAPACITY - 1));
            samples.set(slot, elapsedNanos);
        }

        RouteSnapshot snapshot() {
            long c = count.sum();
            long s2 = status2xx.sum();
            long s4 = status4xx.sum();
            long s5 = status5xx.sum();
            long total = totalNanos.sum();
            long max = maxNanos.get();

            long written = writeIndex.get();
            int scanLimit = (int) Math.min(written, RING_CAPACITY);
            long[] buffer = new long[scanLimit];
            int sampleSize = 0;
            for (int i = 0; i < scanLimit; i++) {
                long v = samples.get(i);
                if (v >= 0L) {
                    buffer[sampleSize++] = v;
                }
            }
            long[] copy = sampleSize == scanLimit ? buffer : Arrays.copyOf(buffer, sampleSize);
            Arrays.sort(copy);
            if (copy.length > 0 && copy[copy.length - 1] > max) {
                max = copy[copy.length - 1];
            }

            double avgMs = c == 0L ? 0.0 : round3((double) total / (double) c / 1_000_000.0);
            double p50 = nanosToMs(percentile(copy, 0.50));
            double p95 = nanosToMs(percentile(copy, 0.95));
            double p99 = nanosToMs(percentile(copy, 0.99));
            double maxMs = nanosToMs(max);
            return new RouteSnapshot(method, route, c, s2, s4, s5, avgMs, p50, p95, p99, maxMs);
        }
    }

    public record RouteSnapshot(
        String method,
        String route,
        long count,
        long status2xx,
        long status4xx,
        long status5xx,
        double avgLatencyMs,
        double p50LatencyMs,
        double p95LatencyMs,
        double p99LatencyMs,
        double maxLatencyMs
    ) {}

    public record Snapshot(
        Instant generatedAt,
        Instant startedAt,
        long uptimeSeconds,
        long inFlightRequests,
        long totalRequests,
        long status2xxCount,
        long status4xxCount,
        long status5xxCount,
        double errorRate,
        long heapUsedBytes,
        long heapMaxBytes,
        long nonHeapUsedBytes,
        int liveThreads,
        int peakThreads,
        long gcCount,
        long gcTimeMs,
        List<RouteSnapshot> routes,
        Map<String, Long> customCounters
    ) {}
}
