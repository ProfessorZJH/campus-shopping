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
import lombok.extern.slf4j.Slf4j;
import org.redisson.api.RBucket;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * 单 Redis 7.4 协同门面（ADR-026）：
 * - 安全与履约防线（委托 {@link RedisSecuritySupport}）：取餐叫号、6 位核销码原子消费、防爆破锁定、IP 惩戒封禁与防爬/防刷计数（永不跳过写入）；
 * - 榜单与实时扇出（委托 {@link RedisHotRankingSupport} 与 {@link RedisRealtimeBrokerSupport}）：
 *   校园热搜/热销日分桶衰减榜（2,000 封顶 + TTL）、ItemCF 共购（64 封顶 + 30d TTL）、用户足迹、75% 水位缓存写熔断与实时事件 Pub/Sub 扇出。
 */
@Slf4j
@Component
public class CampusRedisHub implements ICampusRedisPort {

    private final ObjectProvider<RedisClients> clients;
    private final ObjectProvider<DisplayCache> displayCache;
    private final RedisMemoryWatermarkProbe watermarkProbe;
    private final AtomicLong degradedRedisFallbacks = new AtomicLong();

    @Value("${campus.redis.ranking.window-days:7}")
    private volatile int rankingWindowDays = RedisHotRankingSupport.DEFAULT_WINDOW_DAYS;

    @Value("${campus.redis.ranking.half-life-days:3.0}")
    private volatile double rankingHalfLifeDays = RedisHotRankingSupport.DEFAULT_HALF_LIFE_DAYS;

    private final RedisSecuritySupport securitySupport;
    private final RedisHotRankingSupport hotRankingSupport;
    private final RedisRealtimeBrokerSupport realtimeBrokerSupport;

    private volatile String localExpiryCursor = "";

    @Autowired
    public CampusRedisHub(
        ObjectProvider<RedisClients> clients,
        ObjectMapper mapper,
        ObjectProvider<DisplayCache> displayCache,
        ObjectProvider<RedisMemoryWatermarkProbe> probeProvider
    ) {
        this(clients, mapper, displayCache, Clock.systemUTC(), probeProvider == null ? null : probeProvider.getIfAvailable());
    }

    public CampusRedisHub(ObjectProvider<RedisClients> clients, ObjectMapper mapper, ObjectProvider<DisplayCache> displayCache) {
        this(clients, mapper, displayCache, Clock.systemUTC(), null);
    }

    public CampusRedisHub(ObjectProvider<RedisClients> clients, ObjectMapper mapper) {
        this(clients, mapper, null, Clock.systemUTC(), null);
    }

    public CampusRedisHub(ObjectProvider<RedisClients> clients, ObjectMapper mapper, ObjectProvider<DisplayCache> displayCache, Clock clock) {
        this(clients, mapper, displayCache, clock, null);
    }

    public CampusRedisHub(
        ObjectProvider<RedisClients> clients,
        ObjectMapper mapper,
        ObjectProvider<DisplayCache> displayCache,
        Clock clock,
        RedisMemoryWatermarkProbe watermarkProbe
    ) {
        Clock effectiveClock = clock == null ? Clock.systemUTC() : clock;
        ObjectMapper effectiveMapper = mapper == null ? new ObjectMapper() : mapper;
        this.clients = clients;
        this.displayCache = displayCache;
        this.watermarkProbe = watermarkProbe != null ? watermarkProbe : new RedisMemoryWatermarkProbe(effectiveClock);
        this.securitySupport = new RedisSecuritySupport(this::redis, effectiveClock, degradedRedisFallbacks);
        this.hotRankingSupport = new RedisHotRankingSupport(
            this::redis,
            CampusRedisHub::afterCommit,
            effectiveClock,
            () -> rankingWindowDays,
            () -> rankingHalfLifeDays,
            degradedRedisFallbacks,
            this.watermarkProbe
        );
        this.realtimeBrokerSupport = new RedisRealtimeBrokerSupport(this::redis, effectiveMapper, CampusRedisHub::afterCommit, degradedRedisFallbacks);
    }

    /** 活跃事务内推迟到提交后执行，避免事务回滚时污染 Redis 榜单或提前广播实时事件。 */
    static void afterCommit(Runnable task) {
        if (task == null) return;
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(
                new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        try {
                            task.run();
                        } catch (RuntimeException error) {
                            log.warn("redis_after_commit_task_failed error={}", error.getClass().getSimpleName());
                        }
                    }
                }
            );
        } else {
            task.run();
        }
    }

    public void configureRanking(int windowDays, double halfLifeDays) {
        this.rankingWindowDays = Math.max(1, Math.min(windowDays, RedisHotRankingSupport.MAX_DAILY_WINDOW_DAYS));
        this.rankingHalfLifeDays = Double.isFinite(halfLifeDays) && halfLifeDays > 0.0d ? halfLifeDays : RedisHotRankingSupport.DEFAULT_HALF_LIFE_DAYS;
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

    @Override
    public long cacheWritesShed() {
        long shed = watermarkProbe.shedWrites();
        DisplayCache dc = displayCache == null ? null : displayCache.getIfAvailable();
        if (dc != null && dc.watermarkProbe() != watermarkProbe) {
            shed += dc.watermarkProbe().shedWrites();
        }
        return shed;
    }

    @PreDestroy
    public void shutdown() {
        realtimeBrokerSupport.shutdown();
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
        if (redis != null && redis.client() != null) {
            try {
                RBucket<String> bucket = redis.client().getBucket(redis.namespace() + ":coord:expiry-cursor", StringCodec.INSTANCE);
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
        if (redis != null && redis.client() != null) {
            try {
                RBucket<String> bucket = redis.client().getBucket(redis.namespace() + ":coord:expiry-cursor", StringCodec.INSTANCE);
                bucket.set(val, Duration.ofHours(24));
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.debug("redis_expiry_cursor_save_degraded error={}", error.getClass().getSimpleName());
            }
        }
    }

    @Override
    public RedisTelemetryVO telemetry() {
        RedisClients redis = redis();
        boolean enabled = redis != null && redis.client() != null;
        boolean connected = enabled && ping(redis.client());
        String ns = enabled ? redis.namespace() : "disabled";
        long crawlerBlocked = securitySupport.readCrawlerBlocked(redis);
        long rateLimited = securitySupport.readRateLimited(redis);
        long orderBrushBlocked = securitySupport.readOrderBrushBlocked(redis);
        long pinLockout = securitySupport.readPinLockout(redis);
        DisplayCache dc = displayCache == null ? null : displayCache.getIfAvailable();
        long cacheFailures = dc == null ? 0L : dc.failures();
        return new RedisTelemetryVO(
            enabled,
            connected,
            connected,
            ns,
            crawlerBlocked,
            rateLimited,
            orderBrushBlocked,
            pinLockout,
            cacheFailures,
            topHotKeywords(10),
            topSellingProductIds(10),
            realtimeBrokerSupport.activeSubscriberCount(),
            0L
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
