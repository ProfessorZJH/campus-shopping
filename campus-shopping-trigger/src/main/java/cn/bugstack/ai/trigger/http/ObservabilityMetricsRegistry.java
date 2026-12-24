package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IVectorTelemetryPort;
import io.micrometer.core.instrument.FunctionCounter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.prometheusmetrics.PrometheusConfig;
import io.micrometer.prometheusmetrics.PrometheusMeterRegistry;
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
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicLongArray;
import java.util.concurrent.atomic.LongAccumulator;
import java.util.concurrent.atomic.LongAdder;
import java.util.regex.Pattern;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

/**
 * 进程内可观测性指标注册中心（基于 Micrometer / PrometheusMeterRegistry 输出标准 Prometheus 0.0.4 文本）。
 * 采用有界路由桶（最多 128 个）与无锁 512 采样环形缓冲区，实时计算 P50/P95/P99 延迟并同步绑定至 Micrometer。
 */
@Component
public class ObservabilityMetricsRegistry {

    static final int RING_CAPACITY = 512;
    static final int MAX_ROUTE_BUCKETS = 128;
    static final int MAX_CUSTOM_COUNTERS = 64;
    static final int MAX_RAW_PATH_LENGTH = 512;
    static final int MAX_NORMALIZED_PATH_LENGTH = 128;
    static final int MAX_PATH_SEGMENTS = 12;
    static final String OVERFLOW_COUNTER = "__other__";
    private static final String OVERFLOW_ROUTE = "/_other";
    private static final String REDACTED_SEGMENT = "{redacted}";
    private static final String OTHER_METHOD = "OTHER";
    private static final Set<String> ALLOWED_METHODS = Set.of("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS");
    // 预留 8 个标准方法+OTHER 的 /_other 溢出桶槽位，确保并发与任意方法下 routes.size() 恒定不超过 MAX_ROUTE_BUCKETS。
    private static final int MAX_NORMAL_ROUTE_BUCKETS = MAX_ROUTE_BUCKETS - (ALLOWED_METHODS.size() + 1);
    // 预留 1 个 __other__ 溢出槽位，确保高基数自定义计数器确定性折叠且 customCounters.size() 恒定不超过 MAX_CUSTOM_COUNTERS。
    private static final int MAX_NORMAL_CUSTOM_COUNTERS = MAX_CUSTOM_COUNTERS - 1;
    // 单次请求耗时上限 24 小时，防止极端/畸形输入导致 totalNanos 累加溢出为负数。
    private static final long MAX_DURATION_NANOS = TimeUnit.DAYS.toNanos(1);
    private static final double MAX_DURATION_MS = (double) MAX_DURATION_NANOS / 1_000_000.0;

    private static final Pattern UUID_SEGMENT = Pattern.compile("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");
    private static final Pattern NUMERIC_SEGMENT = Pattern.compile("^\\d+$");
    private static final Pattern SAFE_COUNTER_NAME = Pattern.compile("^[a-zA-Z0-9_.-]{1,64}$");
    private static final String SECRET_KEY_PATTERN =
        "(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{0,24}(?:password|passwd|pwd|secret|token|api[-_]?key|authorization|credential|private[-_]?key)";
    private static final Pattern BEARER_SECRET = Pattern.compile("(?i)(?<![A-Za-z0-9])(Bearer)(?:\\s+|%20|[+:._-])[A-Za-z0-9._~+/=%-]{4,}");
    private static final Pattern BASIC_SECRET = Pattern.compile("(?i)(?<![A-Za-z0-9])(Basic)(?:\\s+|%20|\\+)[A-Za-z0-9._~+/=%-]{4,}");
    private static final Pattern API_KEY_SECRET = Pattern.compile(
        "(?i)(?<![A-Za-z0-9])(sk|pk|ak)(?:-[A-Za-z0-9_-]{6,}|_(?:live|test|prod|proj|secret|key)_[A-Za-z0-9_-]{4,})(?![A-Za-z0-9])"
    );
    private static final Pattern JWT_SECRET = Pattern.compile("\\beyJ[A-Za-z0-9_-]{6,}\\.[A-Za-z0-9_-]{6,}(?:\\.[A-Za-z0-9_-]*)?\\b");
    private static final Pattern URL_CREDENTIAL_SECRET = Pattern.compile("([a-zA-Z][a-zA-Z0-9+.-]{1,15}://[^/\\s@:]{0,64}:)([^/\\s@]+)(@)");
    private static final Pattern JSON_SECRET_FIELD = Pattern.compile("(?i)(\"" + SECRET_KEY_PATTERN + "\"\\s*:\\s*\")([^\"]*)(\")");
    private static final Pattern SINGLE_QUOTED_SECRET_FIELD = Pattern.compile("(?i)('" + SECRET_KEY_PATTERN + "'\\s*:\\s*')([^']*)(')");
    private static final Pattern QUOTED_KV_SECRET_FIELD = Pattern.compile("(?i)(" + SECRET_KEY_PATTERN + ")(\\s*[:=]\\s*)([\"'])([^\"']*)(\\3)");
    private static final Pattern KV_SECRET_FIELD = Pattern.compile(
        "(?i)(" + SECRET_KEY_PATTERN + ")(\\s*(?:[:=]|%3[dDaA])\\s*)(?!(?:Bearer|Basic)\\s+\\*\\*\\*)([^\\s,;，；\"'&]+)"
    );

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
    private final AtomicLong inFlight = new AtomicLong();
    private final LongAdder totalRequests = new LongAdder();
    private final LongAdder status2xx = new LongAdder();
    private final LongAdder status4xx = new LongAdder();
    private final LongAdder status5xx = new LongAdder();
    private final ConcurrentHashMap<String, RouteStats> routes = new ConcurrentHashMap<>();
    private final AtomicInteger normalRouteCount = new AtomicInteger();
    private final ConcurrentHashMap<String, LongAdder> customCounters = new ConcurrentHashMap<>();
    private final AtomicInteger customCounterCount = new AtomicInteger();
    private final ObjectProvider<ICampusRedisPort> redisPortProvider;
    private final ObjectProvider<IVectorTelemetryPort> vectorTelemetryProvider;

    public ObservabilityMetricsRegistry() {
        this((MeterRegistry) null, null, null);
    }

    public ObservabilityMetricsRegistry(ObjectProvider<MeterRegistry> meterRegistryProvider) {
        this(meterRegistryProvider == null ? null : meterRegistryProvider.getIfAvailable(), null, null);
    }

    @Autowired
    public ObservabilityMetricsRegistry(
        ObjectProvider<MeterRegistry> meterRegistryProvider,
        ObjectProvider<ICampusRedisPort> redisPortProvider,
        ObjectProvider<IVectorTelemetryPort> vectorTelemetryProvider
    ) {
        this(meterRegistryProvider == null ? null : meterRegistryProvider.getIfAvailable(), redisPortProvider, vectorTelemetryProvider);
    }

    ObservabilityMetricsRegistry(MeterRegistry meterRegistry) {
        this(meterRegistry, null, null);
    }

    ObservabilityMetricsRegistry(
        MeterRegistry meterRegistry,
        ObjectProvider<ICampusRedisPort> redisPortProvider,
        ObjectProvider<IVectorTelemetryPort> vectorTelemetryProvider
    ) {
        this.redisPortProvider = redisPortProvider;
        this.vectorTelemetryProvider = vectorTelemetryProvider;
        if (meterRegistry != null) {
            Gauge.builder("campus_http_inflight_requests", inFlight, AtomicLong::get)
                .description("Current number of in-flight HTTP requests.")
                .register(meterRegistry);
            Gauge.builder("campus_uptime_seconds", this, ignored -> Math.max(0L, ManagementFactory.getRuntimeMXBean().getUptime() / 1000L))
                .description("Application JVM uptime in seconds.")
                .register(meterRegistry);
        }
    }

    public void onRequestStart() {
        inFlight.incrementAndGet();
    }

    public void onRequestEnd() {
        inFlight.updateAndGet(v -> v > 0L ? v - 1L : 0L);
    }

    public void recordHttpRequest(String rawMethod, String rawPath, int status, long elapsedNanos) {
        String method = normalizeMethod(rawMethod);
        String route = normalizePath(rawPath);
        long safeNanos = clampDurationNanos(elapsedNanos);
        totalRequests.increment();
        if (status >= 200 && status < 300) status2xx.increment();
        else if (status >= 400 && status < 500) status4xx.increment();
        else if (status >= 500) status5xx.increment();

        RouteStats stats = resolveRouteBucket(method, route);
        stats.record(status, safeNanos);
    }

    /**
     * 记录毫秒浮点延迟观测：自动拦截 NaN / ±Infinity（安全忽略），并将负耗时钳制为 0.0ms，杜绝异常浮点污染分位与 Prometheus 输出。
     */
    public void recordHttpRequestDurationMs(String rawMethod, String rawPath, int status, double elapsedMs) {
        if (!Double.isFinite(elapsedMs)) return;
        long safeNanos = elapsedMs <= 0.0 ? 0L : Math.min(MAX_DURATION_NANOS, Math.round(Math.min(elapsedMs, MAX_DURATION_MS) * 1_000_000.0));
        recordHttpRequest(rawMethod, rawPath, status, safeNanos);
    }

    public void incrementCounter(String name) {
        incrementCounter(name, 1L);
    }

    public void incrementCounter(String name, long delta) {
        if (name == null || delta <= 0L || !SAFE_COUNTER_NAME.matcher(name).matches()) return;
        if (OVERFLOW_COUNTER.equals(name) || isSensitiveToken(name)) {
            overflowCounter().add(delta);
            return;
        }
        LongAdder adder = customCounters.get(name);
        if (adder == null) {
            if (!tryReserveSlot(customCounterCount, MAX_NORMAL_CUSTOM_COUNTERS)) {
                overflowCounter().add(delta);
                return;
            }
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

    private LongAdder overflowCounter() {
        return customCounters.computeIfAbsent(OVERFLOW_COUNTER, ignored -> new LongAdder());
    }

    public Snapshot snapshot() {
        long total = Math.max(0L, totalRequests.sum());
        long s2 = Math.max(0L, status2xx.sum());
        long s4 = Math.max(0L, status4xx.sum());
        long s5 = Math.max(0L, status5xx.sum());
        long currentInFlight = Math.max(0L, inFlight.get());
        double errorRate = total == 0L ? 0.0 : round4(Math.min(1.0, Math.max(0.0, (double) s5 / (double) total)));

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
            .forEach(entry -> counterSnapshot.put(entry.getKey(), Math.max(0L, entry.getValue().sum())));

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
            Math.max(0, threadBean.getThreadCount()),
            Math.max(0, threadBean.getPeakThreadCount()),
            gcCount,
            gcTimeMs,
            List.copyOf(routeSnapshots),
            Map.copyOf(counterSnapshot)
        );
    }

    /** 通过官方 Micrometer PrometheusMeterRegistry 输出兼容 Prometheus 0.0.4 文本抓取协议的指标报文。 */
    public String renderPrometheus() {
        Snapshot snap = snapshot();
        PrometheusMeterRegistry scrapeRegistry = new PrometheusMeterRegistry(PrometheusConfig.DEFAULT);
        try {
            if (snap.routes().isEmpty()) {
                FunctionCounter.builder("campus_http_requests", snap, Snapshot::totalRequests)
                    .description("Total HTTP requests partitioned by method, normalized route, and status class.")
                    .tags("method", "NONE", "route", "/", "status_class", "2xx")
                    .register(scrapeRegistry);
                Gauge.builder("campus_http_request_duration_ms", snap, ignored -> 0.0)
                    .description("HTTP request latency percentiles in milliseconds.")
                    .tags("method", "NONE", "route", "/", "quantile", "0.5")
                    .register(scrapeRegistry);
            }
            for (RouteSnapshot r : snap.routes()) {
                FunctionCounter.builder("campus_http_requests", r, RouteSnapshot::status2xx)
                    .description("Total HTTP requests partitioned by method, normalized route, and status class.")
                    .tags("method", r.method(), "route", r.route(), "status_class", "2xx")
                    .register(scrapeRegistry);
                FunctionCounter.builder("campus_http_requests", r, RouteSnapshot::status4xx)
                    .description("Total HTTP requests partitioned by method, normalized route, and status class.")
                    .tags("method", r.method(), "route", r.route(), "status_class", "4xx")
                    .register(scrapeRegistry);
                FunctionCounter.builder("campus_http_requests", r, RouteSnapshot::status5xx)
                    .description("Total HTTP requests partitioned by method, normalized route, and status class.")
                    .tags("method", r.method(), "route", r.route(), "status_class", "5xx")
                    .register(scrapeRegistry);
                Gauge.builder("campus_http_request_duration_ms", r, RouteSnapshot::p50LatencyMs)
                    .description("HTTP request latency percentiles in milliseconds.")
                    .tags("method", r.method(), "route", r.route(), "quantile", "0.5")
                    .register(scrapeRegistry);
                Gauge.builder("campus_http_request_duration_ms", r, RouteSnapshot::p95LatencyMs)
                    .description("HTTP request latency percentiles in milliseconds.")
                    .tags("method", r.method(), "route", r.route(), "quantile", "0.95")
                    .register(scrapeRegistry);
                Gauge.builder("campus_http_request_duration_ms", r, RouteSnapshot::p99LatencyMs)
                    .description("HTTP request latency percentiles in milliseconds.")
                    .tags("method", r.method(), "route", r.route(), "quantile", "0.99")
                    .register(scrapeRegistry);
            }

            Gauge.builder("campus_http_inflight_requests", snap, Snapshot::inFlightRequests)
                .description("Current number of in-flight HTTP requests.")
                .register(scrapeRegistry);
            Gauge.builder("campus_jvm_memory_used_bytes", snap, Snapshot::heapUsedBytes)
                .description("JVM memory currently used in bytes.")
                .tag("area", "heap")
                .register(scrapeRegistry);
            Gauge.builder("campus_jvm_memory_used_bytes", snap, Snapshot::nonHeapUsedBytes)
                .description("JVM memory currently used in bytes.")
                .tag("area", "nonheap")
                .register(scrapeRegistry);
            Gauge.builder("campus_jvm_memory_max_bytes", snap, Snapshot::heapMaxBytes)
                .description("JVM maximum heap memory in bytes.")
                .tag("area", "heap")
                .register(scrapeRegistry);
            Gauge.builder("campus_jvm_threads_live", snap, Snapshot::liveThreads).description("Current live JVM thread count.").register(scrapeRegistry);
            FunctionCounter.builder("campus_jvm_gc_count", snap, Snapshot::gcCount).description("Total JVM garbage collection count.").register(scrapeRegistry);
            FunctionCounter.builder("campus_jvm_gc_time_ms", snap, Snapshot::gcTimeMs)
                .description("Total JVM garbage collection elapsed milliseconds.")
                .register(scrapeRegistry);
            Gauge.builder("campus_uptime_seconds", snap, Snapshot::uptimeSeconds).description("Application JVM uptime in seconds.").register(scrapeRegistry);

            for (Map.Entry<String, Long> entry : snap.customCounters().entrySet()) {
                // Map.copyOf() 的 entrySet 迭代返回无强引用临时 KeyValueHolder；
                // Micrometer FunctionCounter 内部以 WeakReference 持有状态对象，必须绑定至整个方法期间强存活的 snap，
                // 避免并发或内存压力触发 Minor GC 时指标值被回收清零。
                final double value = Math.max(0L, entry.getValue());
                FunctionCounter.builder("campus_business_events", snap, ignored -> value)
                    .description("Custom domain and operational counters.")
                    .tag("name", entry.getKey())
                    .register(scrapeRegistry);
            }

            ICampusRedisPort redisPort = resolveProvider(redisPortProvider);
            if (redisPort != null) {
                final double shedCount = Math.max(0L, redisPort.cacheWritesShed());
                FunctionCounter.builder("campus_redis_cache_shed", snap, ignored -> shedCount)
                    .description("Total discardable Redis cache writes shed due to 75% memory watermark.")
                    .register(scrapeRegistry);
            }

            IVectorTelemetryPort vectorTelemetry = resolveProvider(vectorTelemetryProvider);
            if (vectorTelemetry != null) {
                for (Map.Entry<IVectorTelemetryPort.SearchCounterKey, Long> entry : vectorTelemetry.vectorSearchCounts().entrySet()) {
                    IVectorTelemetryPort.SearchCounterKey k = entry.getKey();
                    final double value = Math.max(0L, entry.getValue());
                    FunctionCounter.builder("campus_vector_search", snap, ignored -> value)
                        .description("Total vector search invocations partitioned by scope, backend, and degradation status.")
                        .tags(
                            "scope",
                            k.scope(),
                            "configured_backend",
                            k.configuredBackend(),
                            "effective_backend",
                            k.effectiveBackend(),
                            "degraded",
                            Boolean.toString(k.degraded()),
                            "status",
                            k.status()
                        )
                        .register(scrapeRegistry);
                }
                for (Map.Entry<IVectorTelemetryPort.FallbackCounterKey, Long> entry : vectorTelemetry.vectorFallbackCounts().entrySet()) {
                    IVectorTelemetryPort.FallbackCounterKey k = entry.getKey();
                    final double value = Math.max(0L, entry.getValue());
                    FunctionCounter.builder("campus_vector_fallback", snap, ignored -> value)
                        .description("Total explicit vector backend fallbacks partitioned by scope and reason.")
                        .tags("scope", k.scope(), "reason", k.reason())
                        .register(scrapeRegistry);
                }
                Map<String, Long> productBacklog = vectorTelemetry.productSyncBacklogByStatus();
                for (String st : List.of("PENDING", "EMBEDDED", "FAILED", "PENDING_DELETE")) {
                    double count = Math.max(0L, productBacklog.getOrDefault(st, 0L));
                    Gauge.builder("campus_vector_sync_backlog", snap, ignored -> count)
                        .description("Authoritative unsynced vector backlog in MySQL (never includes SYNCED).")
                        .tags("scope", "product", "sync_status", st)
                        .register(scrapeRegistry);
                }
                Map<String, Long> knowledgeBacklog = vectorTelemetry.knowledgeSyncBacklogByStatus();
                for (String st : List.of("PENDING", "EMBEDDED", "FAILED")) {
                    double count = Math.max(0L, knowledgeBacklog.getOrDefault(st, 0L));
                    Gauge.builder("campus_vector_sync_backlog", snap, ignored -> count)
                        .description("Authoritative unsynced vector backlog in MySQL (never includes SYNCED).")
                        .tags("scope", "knowledge", "sync_status", st)
                        .register(scrapeRegistry);
                }
            }
            String scraped = scrapeRegistry.scrape();
            java.lang.ref.Reference.reachabilityFence(snap);
            return scraped;
        } finally {
            scrapeRegistry.close();
        }
    }

    private static <T> T resolveProvider(ObjectProvider<T> provider) {
        if (provider == null) return null;
        try {
            return provider.getIfAvailable();
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    /**
     * 将路径中的 UUID、数字或动态实体 ID 折叠为 {id}，同时剥离矩阵参数、拦截控制字符与超长/深层路径，防止高基数或大路径 OOM。
     */
    public static String normalizePath(String rawPath) {
        if (rawPath == null || rawPath.isBlank()) return "/";
        int q = rawPath.indexOf('?');
        int hash = rawPath.indexOf('#');
        int pathEnd = rawPath.length();
        if (q >= 0 && q < pathEnd) pathEnd = q;
        if (hash >= 0 && hash < pathEnd) pathEnd = hash;
        if (pathEnd == 0) return "/";
        if (pathEnd > MAX_RAW_PATH_LENGTH) return OVERFLOW_ROUTE;

        for (int i = 0; i < pathEnd; i++) {
            char c = rawPath.charAt(i);
            if (c < 0x20 || c == 0x7f || Character.isISOControl(c) || c == '\u2028' || c == '\u2029') return OVERFLOW_ROUTE;
        }
        if (containsEncodedControl(rawPath, pathEnd)) return OVERFLOW_ROUTE;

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
                if (isSensitiveToken(segment)) {
                    normalized.append(REDACTED_SEGMENT);
                    prev = REDACTED_SEGMENT;
                } else if (isDynamicSegment(prev, segment)) {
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

    private static boolean containsEncodedControl(String rawPath, int pathEnd) {
        for (int i = 0; i + 2 < pathEnd; i++) {
            if (rawPath.charAt(i) == '%' && rawPath.charAt(i + 1) == '0') {
                char third = rawPath.charAt(i + 2);
                if (third == '0' || third == 'a' || third == 'A' || third == 'd' || third == 'D') {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * 对可能承载错误或诊断文本的字符串执行凭据/令牌/密码脱敏，防止敏感信息泄露到可观测性响应或指标标签中。
     */
    public static String redactSensitive(String raw) {
        if (raw == null || raw.isEmpty()) return raw == null ? "" : raw;
        String out = BEARER_SECRET.matcher(raw).replaceAll("$1 ***");
        out = BASIC_SECRET.matcher(out).replaceAll("$1 ***");
        out = API_KEY_SECRET.matcher(out).replaceAll("$1-***");
        out = JWT_SECRET.matcher(out).replaceAll("***");
        out = URL_CREDENTIAL_SECRET.matcher(out).replaceAll("$1***$3");
        out = JSON_SECRET_FIELD.matcher(out).replaceAll("$1***$3");
        out = SINGLE_QUOTED_SECRET_FIELD.matcher(out).replaceAll("$1***$3");
        out = QUOTED_KV_SECRET_FIELD.matcher(out).replaceAll("$1$2$3***$5");
        out = KV_SECRET_FIELD.matcher(out).replaceAll("$1$2***");
        return out;
    }

    /**
     * 对错误提示与可观测性文本字段执行凭据脱敏并剥离 CR/LF 与控制字符，防止响应拆分与敏感凭据外泄。
     */
    public static String sanitizeText(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        String redacted = redactSensitive(raw);
        StringBuilder out = new StringBuilder(redacted.length());
        boolean lastWasSpace = false;
        for (int i = 0; i < redacted.length(); i++) {
            char c = redacted.charAt(i);
            if (c == '\r' || c == '\n' || c == '\u2028' || c == '\u2029') {
                if (!lastWasSpace && out.length() > 0) {
                    out.append(' ');
                    lastWasSpace = true;
                }
            } else if (c >= 0x20 && c != 0x7f && !Character.isISOControl(c)) {
                out.append(c);
                lastWasSpace = c == ' ';
            }
        }
        return out.toString().stripTrailing();
    }

    private static boolean isSensitiveToken(String value) {
        if (value == null || value.isEmpty()) return false;
        return (
            BEARER_SECRET.matcher(value).find() ||
            BASIC_SECRET.matcher(value).find() ||
            API_KEY_SECRET.matcher(value).find() ||
            JWT_SECRET.matcher(value).find() ||
            URL_CREDENTIAL_SECRET.matcher(value).find() ||
            JSON_SECRET_FIELD.matcher(value).find() ||
            SINGLE_QUOTED_SECRET_FIELD.matcher(value).find() ||
            QUOTED_KV_SECRET_FIELD.matcher(value).find() ||
            KV_SECRET_FIELD.matcher(value).find()
        );
    }

    public static String escapeLabel(String value) {
        if (value == null || value.isEmpty()) return "";
        String safe = redactSensitive(value);
        StringBuilder out = new StringBuilder(safe.length());
        for (int i = 0; i < safe.length(); i++) {
            char c = safe.charAt(i);
            switch (c) {
                case '\\' -> out.append("\\\\");
                case '"' -> out.append("\\\"");
                case '\n' -> out.append("\\n");
                case '\r' -> out.append("\\r");
                default -> {
                    if (c >= 0x20 && c != 0x7f && !Character.isISOControl(c) && c != '\u2028' && c != '\u2029') {
                        out.append(c);
                    }
                }
            }
        }
        return out.toString();
    }

    static double sanitizeNonNegative(double value) {
        if (!Double.isFinite(value) || value <= 0.0) return 0.0;
        return value;
    }

    private static long clampDurationNanos(long elapsedNanos) {
        if (elapsedNanos <= 0L) return 0L;
        return Math.min(elapsedNanos, MAX_DURATION_NANOS);
    }

    private static double nanosToMs(long nanos) {
        return round3((double) Math.max(0L, nanos) / 1_000_000.0);
    }

    private static double round3(double v) {
        double safe = sanitizeNonNegative(v);
        return Math.round(safe * 1000.0) / 1000.0;
    }

    private static double round4(double v) {
        double safe = sanitizeNonNegative(v);
        return Math.round(safe * 10000.0) / 10000.0;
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
            long c = Math.max(0L, count.sum());
            long s2 = Math.max(0L, status2xx.sum());
            long s4 = Math.max(0L, status4xx.sum());
            long s5 = Math.max(0L, status5xx.sum());
            long total = Math.max(0L, totalNanos.sum());
            long max = Math.max(0L, maxNanos.get());

            long written = writeIndex.get();
            int scanLimit = written < 0L ? RING_CAPACITY : (int) Math.min(written, RING_CAPACITY);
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
    ) {
        public RouteSnapshot {
            count = Math.max(0L, count);
            status2xx = Math.max(0L, status2xx);
            status4xx = Math.max(0L, status4xx);
            status5xx = Math.max(0L, status5xx);
            avgLatencyMs = sanitizeNonNegative(avgLatencyMs);
            p50LatencyMs = sanitizeNonNegative(p50LatencyMs);
            p95LatencyMs = Math.max(p50LatencyMs, sanitizeNonNegative(p95LatencyMs));
            p99LatencyMs = Math.max(p95LatencyMs, sanitizeNonNegative(p99LatencyMs));
            maxLatencyMs = Math.max(p99LatencyMs, sanitizeNonNegative(maxLatencyMs));
        }
    }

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
    ) {
        public Snapshot {
            uptimeSeconds = Math.max(0L, uptimeSeconds);
            inFlightRequests = Math.max(0L, inFlightRequests);
            totalRequests = Math.max(0L, totalRequests);
            status2xxCount = Math.max(0L, status2xxCount);
            status4xxCount = Math.max(0L, status4xxCount);
            status5xxCount = Math.max(0L, status5xxCount);
            errorRate = Math.min(1.0, sanitizeNonNegative(errorRate));
            heapUsedBytes = Math.max(0L, heapUsedBytes);
            heapMaxBytes = Math.max(0L, heapMaxBytes);
            nonHeapUsedBytes = Math.max(0L, nonHeapUsedBytes);
            liveThreads = Math.max(0, liveThreads);
            peakThreads = Math.max(liveThreads, Math.max(0, peakThreads));
            gcCount = Math.max(0L, gcCount);
            gcTimeMs = Math.max(0L, gcTimeMs);
        }
    }
}
