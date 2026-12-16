package cn.bugstack.ai.infrastructure.redis;

import java.time.Clock;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import lombok.extern.slf4j.Slf4j;
import org.redisson.api.RedissonClient;
import org.redisson.api.redisnode.RedisNode;
import org.redisson.api.redisnode.RedisNodes;
import org.redisson.api.redisnode.RedisSingle;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * 单 Redis 75% 内存水位非关键缓存写熔断探针（ADR-026）：
 * 每 {@code sampleIntervalMs}（默认 10 秒）最多采样一次 {@code INFO memory}；
 * 当 {@code maxmemory > 0 && used_memory / maxmemory >= threshold}（默认 0.75）时主动跳过可丢弃缓存写入，
 * 预留独立内存余量保障会话、限流、分布式锁、取餐码与防爆破状态零驱逐。
 */
@Slf4j
@Component
public class RedisMemoryWatermarkProbe {

    public static final double DEFAULT_WATERMARK_THRESHOLD = 0.75d;
    public static final int DEFAULT_SAMPLE_SECONDS = 10;
    private static final long WARN_LOG_INTERVAL_MS = 30_000L;

    private final double threshold;
    private final long sampleIntervalMs;
    private final Clock clock;
    private final Function<RedissonClient, Map<String, String>> infoReader;
    private final AtomicReference<MemorySample> lastSample = new AtomicReference<>();
    private final AtomicLong shedWrites = new AtomicLong();
    private final AtomicLong lastWarnAtMs = new AtomicLong(Long.MIN_VALUE);

    @Autowired
    public RedisMemoryWatermarkProbe(
        @Value("${campus.redis.watermark-threshold:0.75}") double threshold,
        @Value("${campus.redis.watermark-sample-seconds:10}") int sampleSeconds
    ) {
        this(threshold, sampleSeconds, Clock.systemUTC(), RedisMemoryWatermarkProbe::queryRedisMemoryInfo);
    }

    public RedisMemoryWatermarkProbe(Clock clock) {
        this(DEFAULT_WATERMARK_THRESHOLD, DEFAULT_SAMPLE_SECONDS, clock, RedisMemoryWatermarkProbe::queryRedisMemoryInfo);
    }

    public RedisMemoryWatermarkProbe(double threshold, int sampleSeconds, Clock clock, Function<RedissonClient, Map<String, String>> infoReader) {
        this.threshold = Double.isFinite(threshold) ? Math.max(0.10d, Math.min(0.99d, threshold)) : DEFAULT_WATERMARK_THRESHOLD;
        int boundedSeconds = Math.max(1, Math.min(sampleSeconds, 300));
        this.sampleIntervalMs = boundedSeconds * 1000L;
        this.clock = clock == null ? Clock.systemUTC() : clock;
        this.infoReader = Objects.requireNonNullElse(infoReader, RedisMemoryWatermarkProbe::queryRedisMemoryInfo);
    }

    /** 判断本次可丢弃缓存写入是否应因内存水位熔断而 fail-open 跳过。 */
    public boolean shouldShedWrite(RedissonClient client, String scope) {
        if (client == null) return false;
        MemorySample sample = currentSample(client);
        if (!sample.shedding()) return false;
        long total = shedWrites.incrementAndGet();
        long now = clock.millis();
        long prevWarn = lastWarnAtMs.get();
        if ((prevWarn == Long.MIN_VALUE || now - prevWarn >= WARN_LOG_INTERVAL_MS) && lastWarnAtMs.compareAndSet(prevWarn, now)) {
            double ratio = sample.maxBytes() > 0L ? (double) sample.usedBytes() / (double) sample.maxBytes() : 0.0d;
            log.warn(
                "redis_cache_write_shed scope={} used_bytes={} max_bytes={} ratio={} threshold={} shed_total={}",
                scope == null ? "cache" : scope,
                sample.usedBytes(),
                sample.maxBytes(),
                String.format(Locale.ROOT, "%.4f", ratio),
                threshold,
                total
            );
        }
        return true;
    }

    public long shedWrites() {
        return shedWrites.get();
    }

    public double threshold() {
        return threshold;
    }

    public long lastUsedMemoryBytes() {
        MemorySample sample = lastSample.get();
        return sample == null ? 0L : sample.usedBytes();
    }

    public long lastMaxMemoryBytes() {
        MemorySample sample = lastSample.get();
        return sample == null ? 0L : sample.maxBytes();
    }

    public void invalidateSample() {
        lastSample.set(null);
    }

    private MemorySample currentSample(RedissonClient client) {
        long now = clock.millis();
        MemorySample existing = lastSample.get();
        if (existing != null && existing.client() == client && now - existing.sampledAtMs() >= 0L && now - existing.sampledAtMs() < sampleIntervalMs) {
            return existing;
        }
        MemorySample refreshed = sampleNow(client, now);
        lastSample.set(refreshed);
        return refreshed;
    }

    private MemorySample sampleNow(RedissonClient client, long now) {
        try {
            Map<String, String> info = infoReader.apply(client);
            if (info == null || info.isEmpty()) {
                return new MemorySample(client, now, 0L, 0L, false);
            }
            long used = parseNonNegativeLong(info.get("used_memory"));
            long max = parseNonNegativeLong(info.get("maxmemory"));
            boolean shedding = max > 0L && (double) used / (double) max >= threshold;
            return new MemorySample(client, now, used, max, shedding);
        } catch (RuntimeException error) {
            log.debug("redis_watermark_sample_degraded error={}", error.getClass().getSimpleName());
            return new MemorySample(client, now, 0L, 0L, false);
        }
    }

    private static Map<String, String> queryRedisMemoryInfo(RedissonClient client) {
        RedisSingle single = client.getRedisNodes(RedisNodes.SINGLE);
        if (single == null || single.getInstance() == null) {
            return Map.of();
        }
        Map<String, String> info = single.getInstance().info(RedisNode.InfoSection.MEMORY);
        return info == null ? Map.of() : info;
    }

    private static long parseNonNegativeLong(String raw) {
        if (raw == null || raw.isBlank()) return 0L;
        try {
            long parsed = Long.parseLong(raw.trim());
            return Math.max(0L, parsed);
        } catch (NumberFormatException ignored) {
            return 0L;
        }
    }

    private record MemorySample(RedissonClient client, long sampledAtMs, long usedBytes, long maxBytes, boolean shedding) {}
}
