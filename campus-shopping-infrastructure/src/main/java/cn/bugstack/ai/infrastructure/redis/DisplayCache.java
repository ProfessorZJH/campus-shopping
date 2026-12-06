package cn.bugstack.ai.infrastructure.redis;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Clock;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.redisson.api.RBucket;
import org.redisson.client.codec.StringCodec;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * 仅显式展示投影可调用；采用进程内微 TTL L1（JSON 快照隔离防可变污染）+ Redis L2 + 进程内有界单飞合流，
 * 缓存故障自动降级且绝不覆盖数据库提交结果。
 */
@Slf4j
@Component
public class DisplayCache {

    private static final String KEY_PREFIX = ":display:v1:";
    private static final String LOCK_PREFIX = ":sf:v1:";
    private static final String NULL_SENTINEL = "__NULL__";
    private static final long DEFAULT_L1_TTL_MS = 5_000L;
    private static final long MAX_L1_TTL_MS = 300_000L;
    private static final int DEFAULT_L1_MAX_ENTRIES = 512;
    private static final int MAX_L1_MAX_ENTRIES = 4_096;
    private static final int MAX_L1_ENTRY_JSON_CHARS = 262_144;
    private static final int MAX_L2_ENTRY_JSON_CHARS = 1_048_576;
    private static final int MAX_CACHE_KEY_LENGTH = 256;
    private static final int MAX_L2_TTL_SECONDS = 86_400;
    private static final int DEFAULT_MAX_IN_FLIGHT_KEYS = 512;
    private static final long DEFAULT_SINGLE_FLIGHT_TIMEOUT_MS = 5_000L;
    private static final long NULL_SENTINEL_L2_TTL_SECONDS = 15L;
    private static final int EVICT_EPOCH_STRIPES = 256;

    private final ObjectProvider<RedisClients> clients;
    private final ObjectMapper mapper;
    private final Clock clock;

    @Value("${campus.cache.l1.ttl-ms:5000}")
    private volatile long l1TtlMs = DEFAULT_L1_TTL_MS;

    @Value("${campus.cache.l1.max-entries:512}")
    private volatile int l1MaxEntries = DEFAULT_L1_MAX_ENTRIES;

    private final Object l1Lock = new Object();
    private final Map<String, L1Entry> l1Cache = new LinkedHashMap<>(64, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, L1Entry> eldest) {
            return size() > effectiveL1MaxEntries();
        }
    };
    private final ConcurrentHashMap<String, FlightHandle> inFlight = new ConcurrentHashMap<>();
    private final AtomicLong[] evictEpochs = createEvictEpochs();

    private final AtomicLong l1Hits = new AtomicLong();
    private final AtomicLong l2Hits = new AtomicLong();
    private final AtomicLong misses = new AtomicLong();
    private final AtomicLong coalescedWaiters = new AtomicLong();
    private final AtomicLong failures = new AtomicLong();

    @Autowired
    public DisplayCache(ObjectProvider<RedisClients> clients, ObjectMapper mapper) {
        this(clients, mapper, Clock.systemUTC(), DEFAULT_L1_TTL_MS, DEFAULT_L1_MAX_ENTRIES);
    }

    /** 便于测试注入受控时钟与自定义 L1 微 TTL / 容量上限。 */
    public DisplayCache(ObjectProvider<RedisClients> clients, ObjectMapper mapper, Clock clock, long l1TtlMs, int l1MaxEntries) {
        this.clients = clients;
        this.mapper = mapper;
        this.clock = clock == null ? Clock.systemUTC() : clock;
        this.l1TtlMs = clampL1TtlMs(l1TtlMs);
        this.l1MaxEntries = clampL1MaxEntries(l1MaxEntries);
    }

    public <T> T read(String key, int seconds, TypeReference<T> type, Supplier<T> loader) {
        return readInternal(key, seconds, type, loader, false);
    }

    /**
     * 带空值哨兵与双层单飞保护的展示读取：防止缓存穿透（缺失 ID 写入 15s 空哨兵）和热点击穿（进程内单飞 + Redisson 短 tryLock）。
     */
    public <T> T readWithNullSentinel(String key, int seconds, TypeReference<T> type, Supplier<T> loader) {
        return readInternal(key, seconds, type, loader, true);
    }

    public void evictAfterCommit(String key) {
        if (key == null) return;
        if (!isValidKey(key)) {
            diagnostic();
            return;
        }
        Runnable action = () -> {
            invalidateLocal(key);
            try {
                RedisClients redis = resolveRedisClients();
                if (redis != null) {
                    try {
                        redis
                            .cache()
                            .getBucket(redis.namespace() + KEY_PREFIX + key, StringCodec.INSTANCE)
                            .delete();
                    } catch (RuntimeException error) {
                        diagnostic();
                    }
                }
            } finally {
                // 删除 L2 后再次清理本机 L1 并推进失效纪元，关闭 L2 删除往返期间旧值回填 L1 的竞态窗口。
                invalidateLocal(key);
            }
        };
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(
                new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        action.run();
                    }
                }
            );
        } else {
            action.run();
        }
    }

    /** 立即清理本机 L1 缓存与空哨兵，推进分段失效纪元并摘除该键在途单飞句柄，防止旧值回填或被新请求搭便车。 */
    public void invalidateLocal(String key) {
        if (key == null) return;
        if (!isValidKey(key)) {
            diagnostic();
            return;
        }
        // 在 l1Lock 内原子推进分段纪元并移除 L1，彻底消除“检查纪元通过后、写 L1 前发生失效”的 TOCTOU 窗口。
        synchronized (l1Lock) {
            evictEpochs[stripeIndex(key)].incrementAndGet();
            l1Cache.remove(key);
        }
        invalidateAndDetachFlight("R:" + key);
        invalidateAndDetachFlight("N:" + key);
    }

    /** 清空本机全部 L1 缓存，并阻止当前所有在途单飞结果回填旧值。 */
    public void clearLocal() {
        synchronized (l1Lock) {
            for (AtomicLong epoch : evictEpochs) {
                epoch.incrementAndGet();
            }
            l1Cache.clear();
        }
        for (Map.Entry<String, FlightHandle> entry : inFlight.entrySet()) {
            FlightHandle handle = entry.getValue();
            handle.invalidated.set(true);
            inFlight.remove(entry.getKey(), handle);
            handle.future.complete(FlightResult.ofInvalidated());
        }
    }

    public long l1Hits() {
        return l1Hits.get();
    }

    public long l2Hits() {
        return l2Hits.get();
    }

    public long misses() {
        return misses.get();
    }

    public long coalescedWaiters() {
        return coalescedWaiters.get();
    }

    public long failures() {
        return failures.get();
    }

    public int l1Size() {
        synchronized (l1Lock) {
            return l1Cache.size();
        }
    }

    /** 当前在途单飞槽位数量，供诊断与韧性测试确认异常退出后无槽位泄漏。 */
    public int inFlightSize() {
        return inFlight.size();
    }

    private <T> T readInternal(String key, int seconds, TypeReference<T> type, Supplier<T> loader, boolean allowNullSentinel) {
        if (key == null) return loader.get();
        if (!isValidKey(key)) {
            diagnostic();
            return loader.get();
        }
        // 非正 TTL 或缺失类型元数据时安全旁路缓存直达回源，不抛异常也不写入 L1/L2。
        if (seconds <= 0 || type == null) {
            return loader.get();
        }
        int clampedSeconds = Math.min(seconds, MAX_L2_TTL_SECONDS);

        // 1. 优先命中进程内微 TTL L1（零 Redis RTT；每次反序列化 JSON 快照防止调用方修改污染共享缓存）。
        L1Entry l1 = getFreshL1(key);
        if (l1 != null) {
            if (l1.nullSentinel()) {
                if (allowNullSentinel) {
                    l1Hits.incrementAndGet();
                    return null;
                }
            } else {
                T cached = deserializeL1(key, l1, type);
                if (cached != null) {
                    l1Hits.incrementAndGet();
                    return cached;
                }
            }
        }

        // 2. L1 未命中时查 L2 Redis；命中后回填 L1；损坏 JSON 仅 CAS 删除本次读到的旧值实现自愈。
        RedisClients redis = resolveRedisClients();
        boolean redisAvailable = redis != null;
        if (redisAvailable) {
            long epochBeforeL2 = evictEpoch(key);
            RBucket<String> bucket = null;
            String data = null;
            try {
                bucket = redis.cache().getBucket(redis.namespace() + KEY_PREFIX + key, StringCodec.INSTANCE);
                data = bucket.get();
            } catch (RuntimeException error) {
                diagnostic();
                redisAvailable = false;
            }
            if (redisAvailable && data != null) {
                if (NULL_SENTINEL.equals(data)) {
                    if (allowNullSentinel) {
                        putL1NullSentinelIfEpochMatches(key, null, epochBeforeL2);
                        l2Hits.incrementAndGet();
                        return null;
                    }
                } else {
                    T cached = data.length() <= MAX_L2_ENTRY_JSON_CHARS ? deserializePayloadSafely(data, type) : null;
                    if (cached != null) {
                        putL1JsonIfEpochMatches(key, data, clampedSeconds, null, epochBeforeL2);
                        l2Hits.incrementAndGet();
                        return cached;
                    }
                    // 损坏、超长或反序列化为 null 时可自愈；只 CAS 删除本次读到的值，保留其他请求已修复的内容。
                    diagnostic();
                    try {
                        if (bucket != null) {
                            bucket.compareAndSet(data, null);
                        }
                    } catch (RuntimeException error) {
                        diagnostic();
                        redisAvailable = false;
                    }
                }
            }
        }

        // 3. L2 未命中或 Redis 不可用/降级时启用有界进程内单飞合流，避免并发冷启动击穿数据库。
        String flightKey = (allowNullSentinel ? "N:" : "R:") + key;
        FlightHandle existing = inFlight.get(flightKey);
        FlightHandle owned = null;
        if (existing == null && inFlight.size() < DEFAULT_MAX_IN_FLIGHT_KEYS) {
            FlightHandle candidate = new FlightHandle();
            existing = inFlight.putIfAbsent(flightKey, candidate);
            if (existing == null) {
                owned = candidate;
            }
        }
        if (owned != null) {
            return executeAsLeader(key, flightKey, owned, clampedSeconds, type, loader, allowNullSentinel, redis, redisAvailable);
        }
        if (existing != null) {
            return awaitFlight(existing, type, loader);
        }
        FlightResult direct = loadAndPopulate(key, clampedSeconds, type, loader, allowNullSentinel, redis, redisAvailable, null);
        return unpackResult(direct, type, loader);
    }

    private <T> T executeAsLeader(
        String key,
        String flightKey,
        FlightHandle handle,
        int seconds,
        TypeReference<T> type,
        Supplier<T> loader,
        boolean allowNullSentinel,
        RedisClients redis,
        boolean redisAvailable
    ) {
        try {
            // 抢占单飞领队后复查一次 L1，防止紧邻前一次回填刚完成时重复回源。
            L1Entry refreshed = getFreshL1(key);
            if (refreshed != null) {
                if (refreshed.nullSentinel() && allowNullSentinel) {
                    l1Hits.incrementAndGet();
                    inFlight.remove(flightKey, handle);
                    handle.future.complete(FlightResult.ofNullSentinel());
                    return null;
                }
                if (!refreshed.nullSentinel()) {
                    T cached = deserializeL1(key, refreshed, type);
                    if (cached != null) {
                        l1Hits.incrementAndGet();
                        inFlight.remove(flightKey, handle);
                        handle.future.complete(FlightResult.ofJson(refreshed.payloadJson(), cached));
                        return cached;
                    }
                }
            }
            FlightResult result = loadAndPopulate(key, seconds, type, loader, allowNullSentinel, redis, redisAvailable, handle);
            // 先摘除在途单飞句柄再唤醒等待方，杜绝重试或新请求读到已完成/已失败的旧 Future。
            inFlight.remove(flightKey, handle);
            handle.future.complete(result);
            return unpackResult(result, type, loader);
        } catch (Throwable error) {
            inFlight.remove(flightKey, handle);
            handle.future.completeExceptionally(error);
            throw error;
        } finally {
            inFlight.remove(flightKey, handle);
            if (!handle.future.isDone()) {
                handle.future.completeExceptionally(new IllegalStateException("single-flight leader exited without result"));
            }
        }
    }

    private <T> FlightResult loadAndPopulate(
        String key,
        int seconds,
        TypeReference<T> type,
        Supplier<T> loader,
        boolean allowNullSentinel,
        RedisClients redis,
        boolean redisAvailable,
        FlightHandle handle
    ) {
        long epochBeforeLoad = evictEpoch(key);
        RBucket<String> bucket = null;
        if (redisAvailable && redis != null) {
            try {
                bucket = redis.cache().getBucket(redis.namespace() + KEY_PREFIX + key, StringCodec.INSTANCE);
            } catch (RuntimeException error) {
                diagnostic();
            }
        }
        org.redisson.api.RLock lock = null;
        boolean locked = false;
        if (allowNullSentinel && bucket != null) {
            try {
                lock = redis.cache().getLock(redis.namespace() + LOCK_PREFIX + key);
                locked = lock != null && lock.tryLock(150, 3000, TimeUnit.MILLISECONDS);
                if (locked) {
                    String second = bucket.get();
                    if (NULL_SENTINEL.equals(second)) {
                        putL1NullSentinelIfEpochMatches(key, handle, epochBeforeLoad);
                        l2Hits.incrementAndGet();
                        return FlightResult.ofNullSentinel();
                    }
                    if (second != null) {
                        T cached = second.length() <= MAX_L2_ENTRY_JSON_CHARS ? deserializePayloadSafely(second, type) : null;
                        if (cached != null) {
                            putL1JsonIfEpochMatches(key, second, seconds, handle, epochBeforeLoad);
                            l2Hits.incrementAndGet();
                            return FlightResult.ofJson(second, cached);
                        }
                        diagnostic();
                        try {
                            bucket.compareAndSet(second, null);
                        } catch (RuntimeException error) {
                            diagnostic();
                            bucket = null;
                        }
                    }
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            } catch (RuntimeException error) {
                diagnostic();
                bucket = null;
            }
        }
        try {
            misses.incrementAndGet();
            T value = loader.get();
            if (value == null) {
                if (allowNullSentinel) {
                    boolean writeL1 = !isInvalidated(handle, key, epochBeforeLoad);
                    if (writeL1 && bucket != null) {
                        writeL1 = writeL2IfAbsent(
                            bucket,
                            NULL_SENTINEL,
                            Duration.ofSeconds(NULL_SENTINEL_L2_TTL_SECONDS),
                            handle,
                            key,
                            epochBeforeLoad
                        );
                    }
                    if (writeL1) {
                        putL1NullSentinelIfEpochMatches(key, handle, epochBeforeLoad);
                    }
                    return FlightResult.ofNullSentinel();
                }
                return FlightResult.ofEmpty();
            }
            String json;
            try {
                json = mapper.writeValueAsString(value);
            } catch (JsonProcessingException | RuntimeException error) {
                diagnostic();
                return FlightResult.ofRawOnly(value);
            }
            if (json.length() > MAX_L2_ENTRY_JSON_CHARS) {
                // 超大负载跳过 L1/L2 缓存写入，防止 Redis 内存放大与堆 OOM，同时正常返回原值。
                return FlightResult.ofRawOnly(value);
            }
            if (!isInvalidated(handle, key, epochBeforeLoad)) {
                boolean writeL1 = true;
                if (bucket != null) {
                    writeL1 = writeL2IfAbsent(bucket, json, l2Duration(seconds), handle, key, epochBeforeLoad);
                }
                if (writeL1) {
                    putL1JsonIfEpochMatches(key, json, seconds, handle, epochBeforeLoad);
                }
            }
            return FlightResult.ofJson(json, value);
        } finally {
            if (locked && lock != null) {
                try {
                    if (lock.isHeldByCurrentThread()) lock.unlock();
                } catch (RuntimeException ignored) {
                    diagnostic();
                }
            }
        }
    }

    private boolean writeL2IfAbsent(
        RBucket<String> bucket,
        String payload,
        Duration ttl,
        FlightHandle handle,
        String key,
        long epochBeforeLoad
    ) {
        try {
            boolean won = bucket.setIfAbsent(payload, ttl);
            if (won) {
                // 写入 L2 后再次核验失效纪元：若写入往返期间发生并发失效，立即 CAS 撤销本次写入的旧值，杜绝 L2 脏留存。
                if (isInvalidated(handle, key, epochBeforeLoad)) {
                    try {
                        bucket.compareAndSet(payload, null);
                    } catch (RuntimeException ignored) {
                        diagnostic();
                    }
                    return false;
                }
                return true;
            }
            // 若 L2 已被其他并发写入者抢先写入新值或随后被异地驱逐，绝不把落败的旧值写进 L1，防止 L1/L2 分裂或脏回填。
            return false;
        } catch (RuntimeException error) {
            diagnostic();
            return !isInvalidated(handle, key, epochBeforeLoad);
        }
    }

    private Duration l2Duration(int seconds) {
        int base = Math.min(MAX_L2_TTL_SECONDS, Math.max(1, seconds));
        int jitterBound = Math.max(1, base / 5);
        int jitter = ThreadLocalRandom.current().nextInt(jitterBound);
        return Duration.ofSeconds((long) base + jitter);
    }

    private <T> T awaitFlight(FlightHandle existing, TypeReference<T> type, Supplier<T> loader) {
        coalescedWaiters.incrementAndGet();
        if (existing.invalidated.get()) {
            return loader.get();
        }
        try {
            FlightResult result = existing.future.get(DEFAULT_SINGLE_FLIGHT_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            if (result == null) {
                diagnostic();
                return loader.get();
            }
            if (result.invalidated() || existing.invalidated.get()) {
                return loader.get();
            }
            if (result.nullSentinel()) return null;
            if (result.json() != null) {
                T decoded = deserializePayloadSafely(result.json(), type);
                if (decoded != null) return decoded;
                diagnostic();
                return loader.get();
            }
            @SuppressWarnings("unchecked")
            T raw = (T) result.rawValue();
            return raw;
        } catch (ExecutionException error) {
            Throwable cause = error.getCause();
            if (cause instanceof RuntimeException runtime) throw runtime;
            if (cause instanceof Error err) throw err;
            throw new IllegalStateException(cause);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return loader.get();
        } catch (TimeoutException timeout) {
            diagnostic();
            return loader.get();
        }
    }

    private <T> T unpackResult(FlightResult result, TypeReference<T> type, Supplier<T> loader) {
        if (result == null) return loader.get();
        if (result.nullSentinel()) return null;
        if (result.json() != null) {
            // 领队同样返回基于 JSON 快照的独立副本，避免调用方修改影响共享源对象。
            T decoded = deserializePayloadSafely(result.json(), type);
            if (decoded != null) return decoded;
            diagnostic();
        }
        @SuppressWarnings("unchecked")
        T raw = (T) result.rawValue();
        return raw;
    }

    private L1Entry getFreshL1(String key) {
        if (clampL1TtlMs(l1TtlMs) <= 0L || effectiveL1MaxEntries() <= 0) return null;
        long now = clock.millis();
        synchronized (l1Lock) {
            L1Entry entry = l1Cache.get(key);
            if (entry == null) return null;
            if (entry.isExpired(now)) {
                l1Cache.remove(key);
                return null;
            }
            return entry;
        }
    }

    private <T> T deserializeL1(String key, L1Entry entry, TypeReference<T> type) {
        T decoded = deserializePayloadSafely(entry.payloadJson(), type);
        if (decoded != null) {
            return decoded;
        }
        diagnostic();
        synchronized (l1Lock) {
            if (l1Cache.get(key) == entry) {
                l1Cache.remove(key);
            }
        }
        return null;
    }

    private <T> T deserializePayloadSafely(String payload, TypeReference<T> type) {
        if (payload == null || payload.isBlank()) return null;
        try {
            return mapper.readValue(payload, type);
        } catch (JsonProcessingException | RuntimeException error) {
            return null;
        }
    }

    private void putL1JsonIfEpochMatches(String key, String json, int seconds, FlightHandle handle, long expectedEpoch) {
        long ttlMs = effectiveL1TtlMs(seconds);
        if (ttlMs <= 0L || json == null || json.length() > MAX_L1_ENTRY_JSON_CHARS) return;
        putL1EntryIfEpochMatches(key, new L1Entry(json, false, clock.millis() + ttlMs), handle, expectedEpoch);
    }

    private void putL1NullSentinelIfEpochMatches(String key, FlightHandle handle, long expectedEpoch) {
        long ttlMs = Math.min(clampL1TtlMs(l1TtlMs), NULL_SENTINEL_L2_TTL_SECONDS * 1000L);
        if (ttlMs <= 0L) return;
        putL1EntryIfEpochMatches(key, new L1Entry(null, true, clock.millis() + ttlMs), handle, expectedEpoch);
    }

    private void putL1EntryIfEpochMatches(String key, L1Entry entry, FlightHandle handle, long expectedEpoch) {
        int maxEntries = effectiveL1MaxEntries();
        if (maxEntries <= 0) return;
        synchronized (l1Lock) {
            if (isInvalidated(handle, key, expectedEpoch)) {
                return;
            }
            l1Cache.put(key, entry);
            while (l1Cache.size() > maxEntries) {
                var iterator = l1Cache.entrySet().iterator();
                if (!iterator.hasNext()) break;
                iterator.next();
                iterator.remove();
            }
        }
    }

    private long effectiveL1TtlMs(int seconds) {
        long configured = clampL1TtlMs(l1TtlMs);
        if (configured == 0L || seconds <= 0) return 0L;
        return Math.min(configured, (long) Math.min(seconds, MAX_L2_TTL_SECONDS) * 1000L);
    }

    private int effectiveL1MaxEntries() {
        return clampL1MaxEntries(l1MaxEntries);
    }

    private static long clampL1TtlMs(long rawMs) {
        if (rawMs <= 0L) return 0L;
        return Math.min(rawMs, MAX_L1_TTL_MS);
    }

    private static int clampL1MaxEntries(int rawMax) {
        if (rawMax <= 0) return 0;
        return Math.min(rawMax, MAX_L1_MAX_ENTRIES);
    }

    private RedisClients resolveRedisClients() {
        if (clients == null) return null;
        try {
            return clients.getIfAvailable();
        } catch (RuntimeException error) {
            diagnostic();
            return null;
        }
    }

    /** 校验缓存键合法性：拒绝空白、超长（>256）、控制字符与空白符，防止 Redis 键污染与内存放大。 */
    static boolean isValidKey(String key) {
        if (key == null || key.isEmpty() || key.length() > MAX_CACHE_KEY_LENGTH) {
            return false;
        }
        for (int i = 0; i < key.length(); i++) {
            char c = key.charAt(i);
            if (c <= 0x20 || c == 0x7f || Character.isISOControl(c) || Character.isWhitespace(c)) {
                return false;
            }
        }
        return true;
    }

    private void invalidateAndDetachFlight(String flightKey) {
        FlightHandle handle = inFlight.get(flightKey);
        if (handle != null) {
            handle.invalidated.set(true);
            inFlight.remove(flightKey, handle);
            // 立即唤醒已挂起的等待方重新回源，防止其阻塞等待过时领队并读到失效前的旧数据。
            handle.future.complete(FlightResult.ofInvalidated());
        }
    }

    private boolean isInvalidated(FlightHandle handle, String key, long epochBeforeLoad) {
        return (handle != null && handle.invalidated.get()) || evictEpoch(key) != epochBeforeLoad;
    }

    private long evictEpoch(String key) {
        return evictEpochs[stripeIndex(key)].get();
    }

    private static int stripeIndex(String key) {
        int hash = key.hashCode();
        return (hash ^ (hash >>> 16)) & (EVICT_EPOCH_STRIPES - 1);
    }

    private static AtomicLong[] createEvictEpochs() {
        AtomicLong[] stripes = new AtomicLong[EVICT_EPOCH_STRIPES];
        for (int i = 0; i < EVICT_EPOCH_STRIPES; i++) {
            stripes[i] = new AtomicLong();
        }
        return stripes;
    }

    private void diagnostic() {
        long count = failures.incrementAndGet();
        if (count == 1 || count % 100 == 0) log.warn("display_cache_degraded failure_total={}", count);
    }

    private record L1Entry(String payloadJson, boolean nullSentinel, long expiresAtMillis) {
        boolean isExpired(long nowMillis) {
            return nowMillis >= expiresAtMillis;
        }
    }

    private static final class FlightHandle {

        final CompletableFuture<FlightResult> future = new CompletableFuture<>();
        final AtomicBoolean invalidated = new AtomicBoolean(false);
    }

    private record FlightResult(String json, boolean nullSentinel, boolean invalidated, Object rawValue) {
        static FlightResult ofJson(String json, Object rawValue) {
            return new FlightResult(json, false, false, rawValue);
        }

        static FlightResult ofNullSentinel() {
            return new FlightResult(null, true, false, null);
        }

        static FlightResult ofInvalidated() {
            return new FlightResult(null, false, true, null);
        }

        static FlightResult ofEmpty() {
            return new FlightResult(null, false, false, null);
        }

        static FlightResult ofRawOnly(Object rawValue) {
            return new FlightResult(null, false, false, rawValue);
        }
    }
}
