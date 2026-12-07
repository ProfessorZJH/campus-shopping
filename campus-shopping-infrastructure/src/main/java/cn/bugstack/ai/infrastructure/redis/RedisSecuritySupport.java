package cn.bugstack.ai.infrastructure.redis;

import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;
import java.util.function.ToLongFunction;
import lombok.extern.slf4j.Slf4j;
import org.redisson.api.RAtomicLong;
import org.redisson.api.RBucket;
import org.redisson.api.RScript;
import org.redisson.client.codec.StringCodec;

/**
 * 安全与履约防线支柱（redis-security）协作者：
 * 负责门店取餐叫号、6 位核销码 Lua 原子消费、防爆破锁定、IP 限流封禁及安全指标，
 * 在无 Redis 或 Redis 故障时自动切换至严格有界的本地内存窗口，杜绝高基数洪泛导致内存泄漏。
 */
@Slf4j
final class RedisSecuritySupport {

    private static final ZoneId CAMPUS_ZONE = ZoneId.of("Asia/Shanghai");
    private static final DateTimeFormatter DAY_FMT = DateTimeFormatter.BASIC_ISO_DATE;
    private static final String LUA_GET_AND_DEL = "local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]); end; return v;";
    private static final int PIN_MAX_FAILURES = 5;
    private static final int PIN_WINDOW_SECONDS = 300;
    private static final int PIN_LOCKOUT_SECONDS = 180;
    private static final int BAN_VIOLATION_THRESHOLD = 3;
    private static final int BAN_WINDOW_SECONDS = 60;
    private static final int BAN_DURATION_SECONDS = 300;
    static final int DEFAULT_MAX_LOCAL_ENTRIES = 4096;

    private final Supplier<RedisClients> redisSupplier;
    private final Clock clock;
    private final AtomicLong degradedRedisFallbacks;
    private final int maxLocalEntries;

    private final Object queueSeqLock = new Object();
    private final ConcurrentHashMap<String, AtomicLong> localQueueSeq = new ConcurrentHashMap<>();
    private final Object pinsLock = new Object();
    private final ConcurrentHashMap<String, LocalEntry<String>> localPins = new ConcurrentHashMap<>();
    private final Object pinFailuresLock = new Object();
    private final ConcurrentHashMap<String, LocalCounterWindow> localPinFailures = new ConcurrentHashMap<>();
    private final Object pinLocksLock = new Object();
    private final ConcurrentHashMap<String, Long> localPinLocks = new ConcurrentHashMap<>();
    private final Object rateViolationsLock = new Object();
    private final ConcurrentHashMap<String, LocalCounterWindow> localRateViolations = new ConcurrentHashMap<>();
    private final Object ipBansLock = new Object();
    private final ConcurrentHashMap<String, Long> localIpBans = new ConcurrentHashMap<>();

    private final AtomicLong localCrawlerBlocked = new AtomicLong();
    private final AtomicLong localRateLimited = new AtomicLong();
    private final AtomicLong localOrderBrushBlocked = new AtomicLong();
    private final AtomicLong localPinLockout = new AtomicLong();

    RedisSecuritySupport(Supplier<RedisClients> redisSupplier, Clock clock, AtomicLong degradedRedisFallbacks) {
        this(redisSupplier, clock, degradedRedisFallbacks, DEFAULT_MAX_LOCAL_ENTRIES);
    }

    RedisSecuritySupport(Supplier<RedisClients> redisSupplier, Clock clock, AtomicLong degradedRedisFallbacks, int maxLocalEntries) {
        this.redisSupplier = redisSupplier;
        this.clock = clock;
        this.degradedRedisFallbacks = degradedRedisFallbacks;
        this.maxLocalEntries = Math.max(16, maxLocalEntries);
    }

    String nextPickupQueueCode(String storeId) {
        String day = todayCampusDay();
        String normalizedStore = storeId == null || storeId.isBlank() ? "default" : storeId;
        RedisClients redis = redisSupplier.get();
        long seq;
        if (redis != null) {
            try {
                RAtomicLong counter = redis.security().getAtomicLong(redis.namespace() + ":pickup:seq:" + normalizedStore + ":" + day);
                seq = counter.incrementAndGet();
                if (seq == 1L) counter.expire(Duration.ofHours(36));
                return formatQueueCode(seq);
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_pickup_seq_degraded store={} error={}", normalizedStore, error.getClass().getSimpleName());
            }
        }
        String localKey = normalizedStore + ":" + day;
        AtomicLong counter = localQueueSeq.get(localKey);
        if (counter == null) {
            synchronized (queueSeqLock) {
                counter = localQueueSeq.get(localKey);
                if (counter == null) {
                    if (localQueueSeq.size() >= maxLocalEntries) {
                        String todaySuffix = ":" + day;
                        localQueueSeq.keySet().removeIf(k -> !k.endsWith(todaySuffix));
                        evictOneIfFull(localQueueSeq);
                    }
                    counter = new AtomicLong();
                    localQueueSeq.put(localKey, counter);
                }
            }
        }
        seq = counter.incrementAndGet();
        return formatQueueCode(seq);
    }

    void storePickupPin(String merchantId, String pinCode, String orderId, String rawToken, long ttlSeconds) {
        if (merchantId == null || pinCode == null || orderId == null || rawToken == null) return;
        long effectiveTtl = Math.max(10, ttlSeconds);
        String payload = orderId + "|" + rawToken;
        String pinHash = Fingerprints.sha256(pinCode);
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            try {
                RBucket<String> bucket = redis.security().getBucket(redis.namespace() + ":pickup:pin:" + merchantId + ":" + pinHash, StringCodec.INSTANCE);
                bucket.set(payload, Duration.ofSeconds(effectiveTtl));
                return;
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_pickup_pin_store_degraded error={}", error.getClass().getSimpleName());
            }
        }
        long now = clock.millis();
        long expiresAt = effectiveTtl > (Long.MAX_VALUE - now) / 1000L ? Long.MAX_VALUE : now + effectiveTtl * 1000L;
        putBoundedExpiring(localPins, pinsLock, merchantId + ":" + pinHash, new LocalEntry<>(payload, expiresAt), now, LocalEntry::expiresAt);
    }

    String peekOrConsumePickupPin(String merchantId, String pinCode, boolean consume) {
        if (merchantId == null || pinCode == null || pinCode.isBlank()) return null;
        String pinHash = Fingerprints.sha256(pinCode);
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            String key = redis.namespace() + ":pickup:pin:" + merchantId + ":" + pinHash;
            try {
                if (consume) {
                    RScript script = redis.security().getScript(StringCodec.INSTANCE);
                    Object result = script.eval(RScript.Mode.READ_WRITE, LUA_GET_AND_DEL, RScript.ReturnType.VALUE, List.of(key));
                    return result == null ? null : result.toString();
                }
                RBucket<String> bucket = redis.security().getBucket(key, StringCodec.INSTANCE);
                return bucket.get();
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_pickup_pin_read_degraded error={}", error.getClass().getSimpleName());
            }
        }
        String localKey = merchantId + ":" + pinHash;
        LocalEntry<String> entry = consume ? localPins.remove(localKey) : localPins.get(localKey);
        if (entry == null) {
            return null;
        }
        if (entry.expiresAt <= clock.millis()) {
            if (!consume) {
                localPins.remove(localKey, entry);
            }
            return null;
        }
        return entry.value;
    }

    void checkPinBruteForce(String merchantId, String actor) {
        String subject = Fingerprints.of(merchantId == null ? "" : merchantId, actor == null ? "" : actor);
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            try {
                RBucket<String> lock = redis.security().getBucket(redis.namespace() + ":sec:pin:lock:" + subject, StringCodec.INSTANCE);
                if (lock.get() != null) {
                    throw new AppException(ResponseCode.AUTH_RATE_LIMITED.getCode(), "核销码连续错误次数过多，请3分钟后再试");
                }
                return;
            } catch (AppException e) {
                throw e;
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_pin_check_degraded error={}", error.getClass().getSimpleName());
            }
        }
        Long until = localPinLocks.get(subject);
        if (until != null && until > clock.millis()) {
            throw new AppException(ResponseCode.AUTH_RATE_LIMITED.getCode(), "核销码连续错误次数过多，请3分钟后再试");
        }
        if (until != null) localPinLocks.remove(subject, until);
    }

    void recordPinFailure(String merchantId, String actor) {
        String subject = Fingerprints.of(merchantId == null ? "" : merchantId, actor == null ? "" : actor);
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            try {
                RAtomicLong fails = redis.security().getAtomicLong(redis.namespace() + ":sec:pin:fail:" + subject);
                long count = fails.incrementAndGet();
                if (count == 1L) fails.expire(Duration.ofSeconds(PIN_WINDOW_SECONDS));
                if (count >= PIN_MAX_FAILURES) {
                    RBucket<String> lock = redis.security().getBucket(redis.namespace() + ":sec:pin:lock:" + subject, StringCodec.INSTANCE);
                    lock.set("1", Duration.ofSeconds(PIN_LOCKOUT_SECONDS));
                    incrementSecurityMetric(redis, "pinLockoutCount", localPinLockout);
                }
                return;
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_pin_fail_degraded error={}", error.getClass().getSimpleName());
            }
        }
        long now = clock.millis();
        LocalCounterWindow win = acquireCounterWindow(localPinFailures, pinFailuresLock, subject, now, PIN_WINDOW_SECONDS * 1000L);
        int count = win.count.incrementAndGet();
        if (count >= PIN_MAX_FAILURES) {
            putBoundedExpiring(localPinLocks, pinLocksLock, subject, now + PIN_LOCKOUT_SECONDS * 1000L, now, Long::longValue);
            localPinLockout.incrementAndGet();
        }
    }

    boolean isIpBanned(String ip) {
        String subject = normalizeIp(ip);
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            try {
                RBucket<String> ban = redis.security().getBucket(redis.namespace() + ":sec:ban:ip:" + subject, StringCodec.INSTANCE);
                return ban.get() != null;
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_ip_ban_check_degraded error={}", error.getClass().getSimpleName());
            }
        }
        Long until = localIpBans.get(subject);
        if (until != null && until > clock.millis()) return true;
        if (until != null) localIpBans.remove(subject, until);
        return false;
    }

    long recordRateViolationAndMaybeBan(String ip) {
        String subject = normalizeIp(ip);
        RedisClients redis = redisSupplier.get();
        boolean localMetricRecorded = false;
        if (redis != null) {
            try {
                incrementSecurityMetric(redis, "rateLimitedCount", localRateLimited);
                localMetricRecorded = true;
                RAtomicLong violations = redis.security().getAtomicLong(redis.namespace() + ":sec:rl:viol:" + subject);
                long count = violations.incrementAndGet();
                if (count == 1L) violations.expire(Duration.ofSeconds(BAN_WINDOW_SECONDS));
                if (count >= BAN_VIOLATION_THRESHOLD) {
                    RBucket<String> ban = redis.security().getBucket(redis.namespace() + ":sec:ban:ip:" + subject, StringCodec.INSTANCE);
                    ban.set("1", Duration.ofSeconds(BAN_DURATION_SECONDS));
                    return BAN_DURATION_SECONDS;
                }
                return 0L;
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_rate_viol_degraded error={}", error.getClass().getSimpleName());
            }
        }
        if (!localMetricRecorded) {
            localRateLimited.incrementAndGet();
        }
        long now = clock.millis();
        LocalCounterWindow win = acquireCounterWindow(localRateViolations, rateViolationsLock, subject, now, BAN_WINDOW_SECONDS * 1000L);
        if (win.count.incrementAndGet() >= BAN_VIOLATION_THRESHOLD) {
            putBoundedExpiring(localIpBans, ipBansLock, subject, now + BAN_DURATION_SECONDS * 1000L, now, Long::longValue);
            return BAN_DURATION_SECONDS;
        }
        return 0L;
    }

    void recordCrawlerBlocked(String ip) {
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            try {
                incrementSecurityMetric(redis, "crawlerBlockedCount", localCrawlerBlocked);
                return;
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_crawler_metric_degraded error={}", error.getClass().getSimpleName());
            }
        }
        localCrawlerBlocked.incrementAndGet();
    }

    void recordOrderBrushBlocked() {
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            try {
                incrementSecurityMetric(redis, "orderBrushBlockedCount", localOrderBrushBlocked);
                return;
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_brush_metric_degraded error={}", error.getClass().getSimpleName());
            }
        }
        localOrderBrushBlocked.incrementAndGet();
    }

    long readCrawlerBlocked(RedisClients redis) {
        return readSecurityMetric(redis, "crawlerBlockedCount", localCrawlerBlocked);
    }

    long readRateLimited(RedisClients redis) {
        return readSecurityMetric(redis, "rateLimitedCount", localRateLimited);
    }

    long readOrderBrushBlocked(RedisClients redis) {
        return readSecurityMetric(redis, "orderBrushBlockedCount", localOrderBrushBlocked);
    }

    long readPinLockout(RedisClients redis) {
        return readSecurityMetric(redis, "pinLockoutCount", localPinLockout);
    }

    private String todayCampusDay() {
        return Instant.now(clock).atZone(CAMPUS_ZONE).toLocalDate().format(DAY_FMT);
    }

    private String formatQueueCode(long seq) {
        long num = 100 + seq;
        return "A-" + String.format("%03d", num);
    }

    /** 先写 Redis 再累本地兜底计数，避免 Redis 写入失败触发降级路径时重复计数。 */
    private void incrementSecurityMetric(RedisClients redis, String name, AtomicLong fallback) {
        redis
            .security()
            .getAtomicLong(redis.namespace() + ":sec:metric:" + name)
            .incrementAndGet();
        fallback.incrementAndGet();
    }

    private long readSecurityMetric(RedisClients redis, String name, AtomicLong fallback) {
        if (redis != null) {
            try {
                return redis
                    .security()
                    .getAtomicLong(redis.namespace() + ":sec:metric:" + name)
                    .get();
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
            }
        }
        return fallback.get();
    }

    private String normalizeIp(String ip) {
        return ip == null || ip.isBlank() ? "unknown" : Fingerprints.of(ip.trim());
    }

    private LocalCounterWindow acquireCounterWindow(ConcurrentHashMap<String, LocalCounterWindow> map, Object lock, String subject, long now, long windowMs) {
        LocalCounterWindow existing = map.get(subject);
        if (existing != null && existing.until > now) {
            return existing;
        }
        synchronized (lock) {
            LocalCounterWindow current = map.get(subject);
            if (current != null && current.until > now) {
                return current;
            }
            if (current == null && map.size() >= maxLocalEntries) {
                evictExpiredOrEarliest(map, now, w -> w.until);
            }
            LocalCounterWindow fresh = new LocalCounterWindow(now + windowMs);
            map.put(subject, fresh);
            return fresh;
        }
    }

    private <V> void putBoundedExpiring(ConcurrentHashMap<String, V> map, Object lock, String key, V value, long now, ToLongFunction<V> expiryExtractor) {
        if (map.replace(key, value) != null) {
            return;
        }
        synchronized (lock) {
            if (map.containsKey(key)) {
                map.put(key, value);
                return;
            }
            if (map.size() >= maxLocalEntries) {
                evictExpiredOrEarliest(map, now, expiryExtractor);
            }
            map.put(key, value);
        }
    }

    private <V> void evictExpiredOrEarliest(ConcurrentHashMap<String, V> map, long now, ToLongFunction<V> expiryExtractor) {
        map.entrySet().removeIf(entry -> expiryExtractor.applyAsLong(entry.getValue()) <= now);
        while (map.size() >= maxLocalEntries) {
            String earliestKey = null;
            long earliestExpiry = Long.MAX_VALUE;
            for (Map.Entry<String, V> entry : map.entrySet()) {
                long expiry = expiryExtractor.applyAsLong(entry.getValue());
                if (earliestKey == null || expiry < earliestExpiry) {
                    earliestKey = entry.getKey();
                    earliestExpiry = expiry;
                }
            }
            if (earliestKey == null) break;
            map.remove(earliestKey);
        }
    }

    private <V> void evictOneIfFull(ConcurrentHashMap<String, V> map) {
        while (map.size() >= maxLocalEntries) {
            String victim = map.keySet().stream().findFirst().orElse(null);
            if (victim == null) break;
            map.remove(victim);
        }
    }

    private record LocalEntry<T>(T value, long expiresAt) {}

    private static final class LocalCounterWindow {

        final long until;
        final AtomicInteger count = new AtomicInteger();

        LocalCounterWindow(long until) {
            this.until = until;
        }
    }
}
