package cn.bugstack.ai.infrastructure.redis;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.redisson.api.RBucket;
import org.redisson.client.codec.StringCodec;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * 纯 Redisson L2 展示投影缓存（ADR-03 & ADR-026）：
 * 无进程内 L1/单飞状态，内置空值哨兵、±10% TTL 抖动、256 KB 单条上限、75% 内存水位写熔断、损坏 JSON 条件自愈与故障 fail-open。
 */
@Slf4j
@Component
public class DisplayCache {

    public static final int MAX_UTF8_BYTES = 262_144;
    private static final String KEY_PREFIX = ":display:v1:";
    private static final String NULL_SENTINEL = "__NULL__";
    private static final int MAX_KEY_LEN = 256;
    private static final int MAX_TTL_SEC = 86_400;
    private static final long NULL_TTL_SEC = 15L;

    private final ObjectProvider<RedisClients> clients;
    private final ObjectMapper mapper;
    private final RedisMemoryWatermarkProbe watermarkProbe;
    private final AtomicLong l2Hits = new AtomicLong();
    private final AtomicLong misses = new AtomicLong();
    private final AtomicLong failures = new AtomicLong();
    private final AtomicLong localShedWrites = new AtomicLong();

    @Autowired
    public DisplayCache(ObjectProvider<RedisClients> clients, ObjectMapper mapper, ObjectProvider<RedisMemoryWatermarkProbe> probeProvider) {
        this(clients, mapper, Clock.systemUTC(), probeProvider == null ? null : probeProvider.getIfAvailable());
    }

    public DisplayCache(ObjectProvider<RedisClients> clients, ObjectMapper mapper) {
        this(clients, mapper, Clock.systemUTC(), null);
    }

    public DisplayCache(ObjectProvider<RedisClients> clients, ObjectMapper mapper, Clock clock) {
        this(clients, mapper, clock, null);
    }

    public DisplayCache(ObjectProvider<RedisClients> clients, ObjectMapper mapper, Clock clock, RedisMemoryWatermarkProbe watermarkProbe) {
        this.clients = clients;
        this.mapper = mapper;
        Clock effectiveClock = clock == null ? Clock.systemUTC() : clock;
        this.watermarkProbe = watermarkProbe != null ? watermarkProbe : new RedisMemoryWatermarkProbe(effectiveClock);
    }

    public <T> T read(String key, int seconds, TypeReference<T> type, Supplier<T> loader) {
        return readInternal(key, seconds, type, loader, false);
    }

    public <T> T readWithNullSentinel(String key, int seconds, TypeReference<T> type, Supplier<T> loader) {
        return readInternal(key, seconds, type, loader, true);
    }

    public void evictAfterCommit(String key) {
        if (key == null) return;
        if (!isValidKey(key)) {
            failures.incrementAndGet();
            return;
        }
        Runnable action = () -> {
            RedisClients redis = resolveClients();
            if (redis == null || redis.client() == null) return;
            try {
                redis
                    .client()
                    .getBucket(redis.namespace() + KEY_PREFIX + key, StringCodec.INSTANCE)
                    .delete();
            } catch (RuntimeException error) {
                failures.incrementAndGet();
                log.debug("display_cache_evict_failed error={}", error.getClass().getSimpleName());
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
        } else action.run();
    }

    public long l2Hits() {
        return l2Hits.get();
    }

    public long misses() {
        return misses.get();
    }

    public long failures() {
        return failures.get();
    }

    public long shedWrites() {
        return localShedWrites.get();
    }

    RedisMemoryWatermarkProbe watermarkProbe() {
        return watermarkProbe;
    }

    private <T> T readInternal(String key, int seconds, TypeReference<T> type, Supplier<T> loader, boolean allowNull) {
        if (loader == null) return null;
        if (key == null || seconds <= 0 || type == null) return loader.get();
        if (!isValidKey(key)) {
            failures.incrementAndGet();
            return loader.get();
        }
        RedisClients redis = resolveClients();
        RBucket<String> bucket = null;
        if (redis != null && redis.client() != null) {
            try {
                bucket = redis.client().getBucket(redis.namespace() + KEY_PREFIX + key, StringCodec.INSTANCE);
                String raw = bucket.get();
                if (raw != null) {
                    if (NULL_SENTINEL.equals(raw)) {
                        if (allowNull) {
                            l2Hits.incrementAndGet();
                            return null;
                        }
                        bucket.compareAndSet(raw, null);
                    } else if (raw.getBytes(StandardCharsets.UTF_8).length > MAX_UTF8_BYTES) {
                        failures.incrementAndGet();
                        bucket.compareAndSet(raw, null);
                    } else {
                        try {
                            T parsed = mapper.readValue(raw, type);
                            if (parsed != null) {
                                l2Hits.incrementAndGet();
                                return parsed;
                            }
                            failures.incrementAndGet();
                            bucket.compareAndSet(raw, null);
                        } catch (JsonProcessingException | RuntimeException corrupt) {
                            failures.incrementAndGet();
                            bucket.compareAndSet(raw, null);
                        }
                    }
                }
            } catch (RuntimeException error) {
                failures.incrementAndGet();
                bucket = null;
            }
        }
        misses.incrementAndGet();
        T loaded = loader.get();
        if (bucket != null && redis != null) {
            if (watermarkProbe.shouldShedWrite(redis.client(), "display")) {
                localShedWrites.incrementAndGet();
            } else {
                writeL2IfAbsent(bucket, loaded, seconds, allowNull);
            }
        }
        return loaded;
    }

    private <T> void writeL2IfAbsent(RBucket<String> bucket, T value, int seconds, boolean allowNull) {
        try {
            if (value == null) {
                if (allowNull) bucket.setIfAbsent(NULL_SENTINEL, Duration.ofSeconds(NULL_TTL_SEC));
                return;
            }
            String json = mapper.writeValueAsString(value);
            if (json.getBytes(StandardCharsets.UTF_8).length > MAX_UTF8_BYTES) {
                failures.incrementAndGet();
                return;
            }
            int bounded = Math.max(1, Math.min(seconds, MAX_TTL_SEC));
            int span = Math.max(1, bounded / 10);
            int jitter = ThreadLocalRandom.current().nextInt(-span, span + 1);
            bucket.setIfAbsent(json, Duration.ofSeconds(Math.max(1, bounded + jitter)));
        } catch (JsonProcessingException | RuntimeException error) {
            failures.incrementAndGet();
        }
    }

    private RedisClients resolveClients() {
        if (clients == null) return null;
        try {
            return clients.getIfAvailable();
        } catch (RuntimeException error) {
            failures.incrementAndGet();
            return null;
        }
    }

    private static boolean isValidKey(String key) {
        if (key.isBlank() || key.length() > MAX_KEY_LEN) return false;
        for (int i = 0; i < key.length(); i++) {
            char ch = key.charAt(i);
            if (ch <= 0x20 || ch == 0x7f) return false;
        }
        return true;
    }
}
