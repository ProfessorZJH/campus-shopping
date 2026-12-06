package cn.bugstack.ai.infrastructure.redis;

import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.model.valobj.RedisTelemetryVO;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BiConsumer;
import java.util.function.LongSupplier;
import lombok.extern.slf4j.Slf4j;
import org.redisson.api.RBucket;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * 双 Redis 7 支柱协同门面（兼容 Redis 3.2 与 Redis 7.4）：
 * - redis-security（委托 {@link RedisSecuritySupport}）：取餐叫号、6 位核销码原子消费、防爆破锁定、IP 惩戒封禁与防爬/防刷计数；
 * - redis-cache（委托 {@link RedisHotRankingSupport}、{@link RedisRealtimeBrokerSupport} 与 {@link RedisAsyncRetrySupport}）：
 *   校园热搜/热销日分桶衰减榜、ItemCF 共购、用户足迹、实时事件 Pub/Sub 扇出、有界异步补偿与定时任务游标。
 */
@Slf4j
@Component
public class CampusRedisHub implements ICampusRedisPort {

    private final ObjectProvider<RedisClients> clients;
    private final ObjectProvider<DisplayCache> displayCache;
    private final AtomicLong degradedRedisFallbacks = new AtomicLong();

    @Value("${campus.redis.ranking.window-days:7}")
    private volatile int rankingWindowDays = RedisHotRankingSupport.DEFAULT_WINDOW_DAYS;

    @Value("${campus.redis.ranking.half-life-days:3.0}")
    private volatile double rankingHalfLifeDays = RedisHotRankingSupport.DEFAULT_HALF_LIFE_DAYS;

    @Value("${campus.redis.retry.max-queue-size:256}")
    private volatile int retryMaxQueueSize = RedisAsyncRetrySupport.DEFAULT_MAX_QUEUE_SIZE;

    @Value("${campus.redis.retry.max-attempts:3}")
    private volatile int retryMaxAttempts = RedisAsyncRetrySupport.DEFAULT_MAX_ATTEMPTS;

    @Value("${campus.redis.retry.initial-delay-ms:200}")
    private volatile long retryInitialDelayMs = RedisAsyncRetrySupport.DEFAULT_INITIAL_DELAY_MS;

    private final RedisAsyncRetrySupport retrySupport;
    private final RedisSecuritySupport securitySupport;
    private final RedisHotRankingSupport hotRankingSupport;
    private final RedisRealtimeBrokerSupport realtimeBrokerSupport;

    private volatile String localExpiryCursor = "";
    private volatile LongSupplier delayedQueueSizeSupplier = () -> 0L;

    @Autowired
    public CampusRedisHub(ObjectProvider<RedisClients> clients, ObjectMapper mapper, ObjectProvider<DisplayCache> displayCache) {
        this(clients, mapper, displayCache, Clock.systemUTC());
    }

    public CampusRedisHub(ObjectProvider<RedisClients> clients, ObjectMapper mapper) {
        this(clients, mapper, null, Clock.systemUTC());
    }

    public CampusRedisHub(ObjectProvider<RedisClients> clients, ObjectMapper mapper, ObjectProvider<DisplayCache> displayCache, Clock clock) {
        Clock effectiveClock = clock == null ? Clock.systemUTC() : clock;
        ObjectMapper effectiveMapper = mapper == null ? new ObjectMapper() : mapper;
        this.clients = clients;
        this.displayCache = displayCache;
        this.retrySupport = new RedisAsyncRetrySupport(() -> retryMaxQueueSize, () -> retryMaxAttempts, () -> retryInitialDelayMs);
        this.securitySupport = new RedisSecuritySupport(this::redis, effectiveClock, degradedRedisFallbacks);
        this.hotRankingSupport = new RedisHotRankingSupport(
            this::redis,
            retrySupport,
            effectiveClock,
            () -> rankingWindowDays,
            () -> rankingHalfLifeDays,
            degradedRedisFallbacks
        );
        this.realtimeBrokerSupport = new RedisRealtimeBrokerSupport(this::redis, effectiveMapper, retrySupport, degradedRedisFallbacks);
    }

    public void configureRanking(int windowDays, double halfLifeDays) {
        this.rankingWindowDays = Math.max(1, Math.min(windowDays, RedisHotRankingSupport.MAX_DAILY_WINDOW_DAYS));
        this.rankingHalfLifeDays = Double.isFinite(halfLifeDays) && halfLifeDays > 0.0d ? halfLifeDays : RedisHotRankingSupport.DEFAULT_HALF_LIFE_DAYS;
    }

    public void configureRetry(int maxQueueSize, int maxAttempts, long initialDelayMs) {
        this.retryMaxQueueSize = Math.max(1, maxQueueSize);
        this.retryMaxAttempts = Math.max(1, maxAttempts);
        this.retryInitialDelayMs = Math.max(1L, initialDelayMs);
    }

    public long asyncRetryQueued() {
        return retrySupport.queuedCount();
    }

    public long asyncRetrySucceeded() {
        return retrySupport.succeededCount();
    }

    public long asyncRetryDropped() {
        return retrySupport.droppedCount();
    }

    public int pendingAsyncRetries() {
        return retrySupport.pendingCount();
    }

    public long degradedRedisFallbacks() {
        return degradedRedisFallbacks.get();
    }

    public long realtimeDroppedPayloads() {
        return realtimeBrokerSupport.droppedPayloads();
    }

    public long realtimeSanitizedPayloads() {
        return realtimeBrokerSupport.sanitizedPayloads();
    }

    public long realtimeListenerFailures() {
        return realtimeBrokerSupport.listenerFailures();
    }

    public long hotRankingFallbackHits() {
        return hotRankingSupport.fallbackHits();
    }

    public String retryThreadName() {
        return retrySupport.retryThreadName();
    }

    @PreDestroy
    public void shutdown() {
        realtimeBrokerSupport.shutdown();
        retrySupport.shutdown();
    }

    @Override
    public String nextPickupQueueCode(String storeId) {
        return securitySupport.nextPickupQueueCode(storeId);
    }

    @Override
    public void storePickupPin(String merchantId, String pinCode, String orderId, String rawToken, long ttlSeconds) {
        securitySupport.storePickupPin(merchantId, pinCode, orderId, rawToken, ttlSeconds);
    }

    @Override
    public String peekOrConsumePickupPin(String merchantId, String pinCode, boolean consume) {
        return securitySupport.peekOrConsumePickupPin(merchantId, pinCode, consume);
    }

    @Override
    public void checkPinBruteForce(String merchantId, String actor) {
        securitySupport.checkPinBruteForce(merchantId, actor);
    }

    @Override
    public void recordPinFailure(String merchantId, String actor) {
        securitySupport.recordPinFailure(merchantId, actor);
    }

    @Override
    public boolean isIpBanned(String ip) {
        return securitySupport.isIpBanned(ip);
    }

    @Override
    public long recordRateViolationAndMaybeBan(String ip) {
        return securitySupport.recordRateViolationAndMaybeBan(ip);
    }

    @Override
    public void recordCrawlerBlocked(String ip) {
        securitySupport.recordCrawlerBlocked(ip);
    }

    @Override
    public void recordOrderBrushBlocked() {
        securitySupport.recordOrderBrushBlocked();
    }

    @Override
    public void recordOrderPaid(List<String> productIds, Map<String, String> categories, Map<String, Integer> quantities) {
        hotRankingSupport.recordOrderPaid(productIds, categories, quantities);
    }

    @Override
    public void recordSearchKeyword(String keyword) {
        hotRankingSupport.recordSearchKeyword(keyword);
    }

    @Override
    public void recordFootprint(String userId, String productId) {
        hotRankingSupport.recordFootprint(userId, productId);
    }

    @Override
    public List<String> topHotKeywords(int limit) {
        return hotRankingSupport.topHotKeywords(limit);
    }

    /** 按指数半衰期聚合近 N 天 UTC 热搜词；无日分桶数据时自动回落累计榜。 */
    public List<String> topDecayedHotKeywords(int limit, int days) {
        return hotRankingSupport.topDecayedHotKeywords(limit, days);
    }

    @Override
    public List<String> topSellingProductIds(int limit) {
        return hotRankingSupport.topSellingProductIds(limit);
    }

    /** 按指数半衰期聚合近 N 天 UTC 热销商品；无日分桶数据时自动回落累计榜。 */
    public List<String> topDecayedSellingProductIds(int limit, int days) {
        return hotRankingSupport.topDecayedSellingProductIds(limit, days);
    }

    @Override
    public List<String> coPurchasedProductIds(String productId, int limit) {
        return hotRankingSupport.coPurchasedProductIds(productId, limit);
    }

    @Override
    public List<String> recentFootprintProductIds(String userId, int limit) {
        return hotRankingSupport.recentFootprintProductIds(userId, limit);
    }

    @Override
    public void publishRealtimeEventAfterCommit(String channelKey, Map<String, Object> payload) {
        realtimeBrokerSupport.publishAfterCommit(channelKey, payload);
    }

    @Override
    public AutoCloseable subscribeRealtimeEvents(BiConsumer<String, Map<String, Object>> listener) {
        return realtimeBrokerSupport.subscribe(listener);
    }

    @Override
    public String loadExpiryCursor() {
        RedisClients redis = redis();
        if (redis != null) {
            try {
                RBucket<String> bucket = redis.cache().getBucket(redis.namespace() + ":coord:expiry-cursor", StringCodec.INSTANCE);
                String val = bucket.get();
                return val == null ? "" : val;
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.debug("redis_expiry_cursor_load_degraded error={}", error.getClass().getSimpleName());
            }
        }
        return localExpiryCursor;
    }

    @Override
    public void saveExpiryCursor(String cursor) {
        String val = cursor == null ? "" : cursor;
        localExpiryCursor = val;
        RedisClients redis = redis();
        if (redis != null) {
            try {
                RBucket<String> bucket = redis.cache().getBucket(redis.namespace() + ":coord:expiry-cursor", StringCodec.INSTANCE);
                bucket.set(val, Duration.ofHours(24));
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.debug("redis_expiry_cursor_save_degraded error={}", error.getClass().getSimpleName());
            }
        }
    }

    @Override
    public void setDelayedExpiryQueueSizeSupplier(LongSupplier supplier) {
        this.delayedQueueSizeSupplier = supplier == null ? () -> 0L : supplier;
    }

    @Override
    public RedisTelemetryVO telemetry() {
        RedisClients redis = redis();
        boolean enabled = redis != null;
        boolean securityConnected = false;
        boolean cacheConnected = false;
        String ns = enabled ? redis.namespace() : "disabled";
        if (redis != null) {
            securityConnected = ping(redis.security());
            cacheConnected = ping(redis.cache());
        }
        long crawlerBlocked = securitySupport.readCrawlerBlocked(redis);
        long rateLimited = securitySupport.readRateLimited(redis);
        long orderBrushBlocked = securitySupport.readOrderBrushBlocked(redis);
        long pinLockout = securitySupport.readPinLockout(redis);
        DisplayCache dc = displayCache == null ? null : displayCache.getIfAvailable();
        long cacheFailures = dc == null ? 0L : dc.failures();
        long delaySize = 0L;
        try {
            delaySize = delayedQueueSizeSupplier.getAsLong();
        } catch (RuntimeException ignored) {
            // 遥测读取允许延时队列暂不可用。
        }
        return new RedisTelemetryVO(
            enabled,
            securityConnected,
            cacheConnected,
            ns,
            crawlerBlocked,
            rateLimited,
            orderBrushBlocked,
            pinLockout,
            cacheFailures,
            topHotKeywords(10),
            topSellingProductIds(10),
            realtimeBrokerSupport.activeSubscriberCount(),
            delaySize
        );
    }

    private boolean ping(RedissonClient client) {
        try {
            client.getBucket("__ping__:" + UUID.randomUUID(), StringCodec.INSTANCE).isExists();
            return true;
        } catch (RuntimeException error) {
            return false;
        }
    }

    private RedisClients redis() {
        if (clients == null) return null;
        try {
            return clients.getIfAvailable();
        } catch (RuntimeException error) {
            degradedRedisFallbacks.incrementAndGet();
            log.debug("redis_clients_provider_degraded error={}", error.getClass().getSimpleName());
            return null;
        }
    }
}
