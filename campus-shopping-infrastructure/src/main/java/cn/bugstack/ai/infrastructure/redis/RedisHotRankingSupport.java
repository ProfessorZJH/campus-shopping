package cn.bugstack.ai.infrastructure.redis;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.function.DoubleSupplier;
import java.util.function.IntSupplier;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.redisson.api.RBatch;
import org.redisson.api.RFuture;
import org.redisson.api.RScoredSortedSet;
import org.redisson.api.RScoredSortedSetAsync;
import org.redisson.client.codec.StringCodec;
import org.redisson.client.protocol.ScoredEntry;

/**
 * 热搜榜、热销榜（UTC 日分桶指数半衰期衰减）、ItemCF 共购关联与用户足迹协作者（单 Redis 7.4，ADR-026）：
 * Redis 写入采用单次 RBatch 管线零额外 RTT，非幂等 ZINCRBY 仅在 afterCommit 后做单次 best-effort 写入、严禁异步重试翻倍；
 * 无 Redis 或 Redis 异常时回落严格有界的本地内存结构并记录降级与回落诊断计数。
 */
@Slf4j
final class RedisHotRankingSupport {

    private static final DateTimeFormatter DAY_FMT = DateTimeFormatter.BASIC_ISO_DATE;
    static final int MAX_RANK_ZSET_CARDINALITY = 2000;
    static final int MAX_COPURCHASE_ZSET_CARDINALITY = 64;
    private static final int MAX_FOOTPRINTS = 30;
    private static final Duration DAILY_BUCKET_TTL = Duration.ofDays(14);
    private static final Duration CUMULATIVE_RANK_TTL = Duration.ofDays(90);
    private static final Duration COPURCHASE_TTL = Duration.ofDays(30);
    private static final Duration FOOTPRINT_TTL = Duration.ofDays(30);
    static final int MAX_DAILY_WINDOW_DAYS = 14;
    static final int DEFAULT_WINDOW_DAYS = 7;
    static final double DEFAULT_HALF_LIFE_DAYS = 3.0d;
    private static final int MAX_LOCAL_RANK_ENTRIES = 2048;
    private static final int MAX_LOCAL_COPURCHASE_PRODUCTS = 1024;
    private static final int MAX_LOCAL_COPURCHASE_PEERS = 64;
    private static final int MAX_LOCAL_FOOTPRINT_USERS = 2048;
    private static final int MAX_COPURCHASE_PAIR_ITEMS = 32;

    private final Supplier<RedisClients> redisSupplier;
    private final Consumer<Runnable> afterCommitRunner;
    private final Clock clock;
    private final IntSupplier rankingWindowDaysSupplier;
    private final DoubleSupplier rankingHalfLifeDaysSupplier;
    private final AtomicLong degradedRedisFallbacks;
    private final RedisMemoryWatermarkProbe watermarkProbe;
    private final AtomicLong hotRankingFallbackHits = new AtomicLong();

    private final Object hotwordsLock = new Object();
    private final ConcurrentHashMap<String, Double> localHotwords = new ConcurrentHashMap<>();
    private final Object salesRankLock = new Object();
    private final ConcurrentHashMap<String, Double> localSalesRank = new ConcurrentHashMap<>();
    private final Object dailyHotwordsLock = new Object();
    private final ConcurrentHashMap<String, ConcurrentHashMap<String, Double>> localDailyHotwords = new ConcurrentHashMap<>();
    private final Object dailySalesLock = new Object();
    private final ConcurrentHashMap<String, ConcurrentHashMap<String, Double>> localDailySalesRank = new ConcurrentHashMap<>();
    private final Object coPurchaseLock = new Object();
    private final ConcurrentHashMap<String, ConcurrentHashMap<String, Double>> localCoPurchase = new ConcurrentHashMap<>();
    private final Object footprintsLock = new Object();
    private final Map<String, LinkedHashMap<String, Long>> localFootprints = new LinkedHashMap<>(64, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, LinkedHashMap<String, Long>> eldest) {
            return size() > MAX_LOCAL_FOOTPRINT_USERS;
        }
    };

    RedisHotRankingSupport(
        Supplier<RedisClients> redisSupplier,
        Consumer<Runnable> afterCommitRunner,
        Clock clock,
        IntSupplier rankingWindowDaysSupplier,
        DoubleSupplier rankingHalfLifeDaysSupplier,
        AtomicLong degradedRedisFallbacks,
        RedisMemoryWatermarkProbe watermarkProbe
    ) {
        this.redisSupplier = redisSupplier;
        this.afterCommitRunner = afterCommitRunner;
        this.clock = clock;
        this.rankingWindowDaysSupplier = rankingWindowDaysSupplier;
        this.rankingHalfLifeDaysSupplier = rankingHalfLifeDaysSupplier;
        this.degradedRedisFallbacks = degradedRedisFallbacks;
        this.watermarkProbe = watermarkProbe != null ? watermarkProbe : new RedisMemoryWatermarkProbe(clock);
    }

    long fallbackHits() {
        return hotRankingFallbackHits.get();
    }

    void recordOrderPaid(List<String> productIds, Map<String, String> categories, Map<String, Integer> quantities) {
        if (productIds == null || productIds.isEmpty()) return;
        List<String> distinct = productIds
            .stream()
            .filter(id -> id != null && !id.isBlank())
            .distinct()
            .toList();
        if (distinct.isEmpty()) return;
        Map<String, String> categorySnapshot = copyNullableMap(categories);
        Map<String, Integer> quantitySnapshot = copyNullableMap(quantities);
        afterCommitRunner.accept(() -> updateSalesRank(distinct, categorySnapshot, quantitySnapshot));
    }

    void recordSearchKeyword(String keyword) {
        if (keyword == null) return;
        String clean = keyword.trim();
        if (clean.length() < 2 || clean.length() > 30) return;
        String utcDay = todayUtcKey();
        RedisClients redis = redisSupplier.get();
        if (redis != null && redis.client() != null && !watermarkProbe.shouldShedWrite(redis.client(), "hotwords")) {
            try {
                // 单次 RBatch 同时写入累计热搜（上限 2,000 + 90 天 TTL）与 UTC 日分桶热搜（上限 2,000 + 14 天 TTL），零额外 RTT。
                RBatch batch = redis.client().createBatch();
                RScoredSortedSetAsync<String> hotwords = batch.getScoredSortedSet(redis.namespace() + ":rank:hotwords", StringCodec.INSTANCE);
                RScoredSortedSetAsync<String> dailyHotwords = batch.getScoredSortedSet(
                    redis.namespace() + ":rank:hotwords:day:" + utcDay,
                    StringCodec.INSTANCE
                );
                hotwords.addScoreAsync(clean, 1.0);
                hotwords.removeRangeByRankAsync(0, -(MAX_RANK_ZSET_CARDINALITY + 1));
                hotwords.expireAsync(CUMULATIVE_RANK_TTL);
                dailyHotwords.addScoreAsync(clean, 1.0);
                dailyHotwords.removeRangeByRankAsync(0, -(MAX_RANK_ZSET_CARDINALITY + 1));
                dailyHotwords.expireAsync(DAILY_BUCKET_TTL);
                batch.execute();
                return;
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_hotword_degraded error={}", error.getClass().getSimpleName());
            }
        }
        mergeBoundedScore(localHotwords, hotwordsLock, clean, 1.0, MAX_LOCAL_RANK_ENTRIES);
        ConcurrentHashMap<String, Double> dayBucket = localDailyHotwords.computeIfAbsent(utcDay, k -> new ConcurrentHashMap<>());
        mergeBoundedScore(dayBucket, dailyHotwordsLock, clean, 1.0, MAX_LOCAL_RANK_ENTRIES);
        pruneOldLocalBuckets(localDailyHotwords);
    }

    void recordFootprint(String userId, String productId) {
        if (userId == null || userId.isBlank() || productId == null || productId.isBlank()) return;
        long now = clock.millis();
        RedisClients redis = redisSupplier.get();
        if (redis != null && redis.client() != null && !watermarkProbe.shouldShedWrite(redis.client(), "footprint")) {
            try {
                // 单次管线完成足迹写入、按排名裁剪至最新 30 条与续期，避免每次商品详情页产生 4 次串行 RTT。
                RBatch batch = redis.client().createBatch();
                RScoredSortedSetAsync<String> set = batch.getScoredSortedSet(redis.namespace() + ":footprint:" + userId, StringCodec.INSTANCE);
                set.addAsync((double) now, productId);
                set.removeRangeByRankAsync(0, -(MAX_FOOTPRINTS + 1));
                set.expireAsync(FOOTPRINT_TTL);
                batch.execute();
                return;
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_footprint_degraded error={}", error.getClass().getSimpleName());
            }
        }
        synchronized (footprintsLock) {
            LinkedHashMap<String, Long> map = localFootprints.computeIfAbsent(userId, k -> new LinkedHashMap<>());
            map.remove(productId);
            map.put(productId, now);
            while (map.size() > MAX_FOOTPRINTS) {
                String oldest = map.keySet().iterator().next();
                map.remove(oldest);
            }
        }
    }

    List<String> topHotKeywords(int limit) {
        return topDecayedHotKeywords(limit, rankingWindowDays());
    }

    /** 按指数半衰期聚合近 N 天 UTC 热搜词；无日分桶数据时自动回落累计榜。 */
    List<String> topDecayedHotKeywords(int limit, int days) {
        int cap = Math.max(1, Math.min(limit, 50));
        int windowDays = clampWindowDays(days);
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            try {
                List<String> decayed = readDecayedRankFromRedis(redis, ":rank:hotwords:day:", cap, windowDays);
                if (!decayed.isEmpty()) return decayed;
                hotRankingFallbackHits.incrementAndGet();
                RScoredSortedSet<String> legacy = redis.client().getScoredSortedSet(redis.namespace() + ":rank:hotwords", StringCodec.INSTANCE);
                return safeCopyStrings(legacy.valueRangeReversed(0, cap - 1));
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_top_hotwords_degraded error={}", error.getClass().getSimpleName());
            }
        }
        hotRankingFallbackHits.incrementAndGet();
        List<String> localDecayed = aggregateLocalDecayed(localDailyHotwords, cap, windowDays);
        return localDecayed.isEmpty() ? topFromLocalMap(localHotwords, cap) : localDecayed;
    }

    List<String> topSellingProductIds(int limit) {
        return topDecayedSellingProductIds(limit, rankingWindowDays());
    }

    /** 按指数半衰期聚合近 N 天 UTC 热销商品；无日分桶数据时自动回落累计榜。 */
    List<String> topDecayedSellingProductIds(int limit, int days) {
        int cap = Math.max(1, Math.min(limit, 50));
        int windowDays = clampWindowDays(days);
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            try {
                List<String> decayed = readDecayedRankFromRedis(redis, ":rank:sales:campus:day:", cap, windowDays);
                if (!decayed.isEmpty()) return decayed;
                hotRankingFallbackHits.incrementAndGet();
                RScoredSortedSet<String> legacy = redis.client().getScoredSortedSet(redis.namespace() + ":rank:sales:campus", StringCodec.INSTANCE);
                return safeCopyStrings(legacy.valueRangeReversed(0, cap - 1));
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_top_selling_degraded error={}", error.getClass().getSimpleName());
            }
        }
        hotRankingFallbackHits.incrementAndGet();
        List<String> localDecayed = aggregateLocalDecayed(localDailySalesRank, cap, windowDays);
        return localDecayed.isEmpty() ? topFromLocalMap(localSalesRank, cap) : localDecayed;
    }

    List<String> coPurchasedProductIds(String productId, int limit) {
        if (productId == null || productId.isBlank()) return List.of();
        int cap = Math.max(1, Math.min(limit, 30));
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            try {
                RScoredSortedSet<String> set = redis.client().getScoredSortedSet(redis.namespace() + ":rec:copurchase:" + productId, StringCodec.INSTANCE);
                return safeCopyStrings(set.valueRangeReversed(0, cap - 1));
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_copurchase_degraded error={}", error.getClass().getSimpleName());
            }
        }
        Map<String, Double> peers = localCoPurchase.get(productId);
        return peers == null ? List.of() : topFromLocalMap(peers, cap);
    }

    List<String> recentFootprintProductIds(String userId, int limit) {
        if (userId == null || userId.isBlank()) return List.of();
        int cap = Math.max(1, Math.min(limit, MAX_FOOTPRINTS));
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            try {
                RScoredSortedSet<String> set = redis.client().getScoredSortedSet(redis.namespace() + ":footprint:" + userId, StringCodec.INSTANCE);
                return safeCopyStrings(set.valueRangeReversed(0, cap - 1));
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_footprint_read_degraded error={}", error.getClass().getSimpleName());
            }
        }
        List<String> list;
        synchronized (footprintsLock) {
            LinkedHashMap<String, Long> map = localFootprints.get(userId);
            if (map == null || map.isEmpty()) return List.of();
            list = new ArrayList<>(map.keySet());
        }
        Collections.reverse(list);
        return list.size() <= cap ? List.copyOf(list) : List.copyOf(list.subList(0, cap));
    }

    private void updateSalesRank(List<String> distinct, Map<String, String> categories, Map<String, Integer> quantities) {
        String utcDay = todayUtcKey();
        RedisClients redis = redisSupplier.get();
        if (redis != null && redis.client() != null && !watermarkProbe.shouldShedWrite(redis.client(), "sales_rank")) {
            try {
                writeSalesRankToRedis(redis, distinct, categories, quantities, utcDay);
                return;
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                hotRankingFallbackHits.incrementAndGet();
                log.warn("redis_sales_rank_degraded mode=best_effort_no_retry error={}", error.getClass().getSimpleName());
                // 非幂等 ZINCRBY（热销榜/共购计数）超时或异常后可能已在服务端生效，严禁入队重试导致销量翻倍；
                // 失败时仅做本地热榜兜底与降级计数，绝不阻塞已提交的数据库事务。
                updateLocalSalesRank(distinct, quantities, utcDay);
                return;
            }
        }
        updateLocalSalesRank(distinct, quantities, utcDay);
    }

    private void writeSalesRankToRedis(
        RedisClients redis,
        List<String> distinct,
        Map<String, String> categories,
        Map<String, Integer> quantities,
        String utcDay
    ) {
        // 使用单次 Redis 管线批量更新累计热销榜（2,000 封顶 + 90d TTL）、日分桶热销榜（2,000 封顶 + 14d TTL）与共购矩阵（64 封顶 + 30d TTL）。
        RBatch batch = redis.client().createBatch();
        RScoredSortedSetAsync<String> campusRank = batch.getScoredSortedSet(redis.namespace() + ":rank:sales:campus", StringCodec.INSTANCE);
        RScoredSortedSetAsync<String> dailySalesRank = batch.getScoredSortedSet(redis.namespace() + ":rank:sales:campus:day:" + utcDay, StringCodec.INSTANCE);
        Map<String, RScoredSortedSetAsync<String>> touchedCategories = new LinkedHashMap<>();
        for (String pid : distinct) {
            Integer rawQty = quantities.get(pid);
            int qty = rawQty == null ? 1 : Math.max(1, rawQty);
            campusRank.addScoreAsync(pid, qty);
            dailySalesRank.addScoreAsync(pid, qty);
            String cat = categories.get(pid);
            if (cat != null && !cat.isBlank()) {
                RScoredSortedSetAsync<String> catRank = touchedCategories.computeIfAbsent(cat, c ->
                    batch.getScoredSortedSet(redis.namespace() + ":rank:sales:cat:" + c, StringCodec.INSTANCE)
                );
                catRank.addScoreAsync(pid, qty);
            }
        }
        campusRank.removeRangeByRankAsync(0, -(MAX_RANK_ZSET_CARDINALITY + 1));
        campusRank.expireAsync(CUMULATIVE_RANK_TTL);
        dailySalesRank.removeRangeByRankAsync(0, -(MAX_RANK_ZSET_CARDINALITY + 1));
        dailySalesRank.expireAsync(DAILY_BUCKET_TTL);
        for (RScoredSortedSetAsync<String> catRank : touchedCategories.values()) {
            catRank.removeRangeByRankAsync(0, -(MAX_RANK_ZSET_CARDINALITY + 1));
            catRank.expireAsync(CUMULATIVE_RANK_TTL);
        }
        int pairLimit = Math.min(distinct.size(), MAX_COPURCHASE_PAIR_ITEMS);
        if (pairLimit >= 2) {
            for (int i = 0; i < pairLimit; i++) {
                String a = distinct.get(i);
                RScoredSortedSetAsync<String> coSet = batch.getScoredSortedSet(redis.namespace() + ":rec:copurchase:" + a, StringCodec.INSTANCE);
                for (int j = 0; j < pairLimit; j++) {
                    if (i != j) coSet.addScoreAsync(distinct.get(j), 1.0);
                }
                coSet.removeRangeByRankAsync(0, -(MAX_COPURCHASE_ZSET_CARDINALITY + 1));
                coSet.expireAsync(COPURCHASE_TTL);
            }
        }
        batch.execute();
    }

    private void updateLocalSalesRank(List<String> distinct, Map<String, Integer> quantities, String utcDay) {
        ConcurrentHashMap<String, Double> dayBucket = localDailySalesRank.computeIfAbsent(utcDay, k -> new ConcurrentHashMap<>());
        for (String pid : distinct) {
            Integer rawQty = quantities.get(pid);
            int qty = rawQty == null ? 1 : Math.max(1, rawQty);
            mergeBoundedScore(localSalesRank, salesRankLock, pid, qty, MAX_LOCAL_RANK_ENTRIES);
            mergeBoundedScore(dayBucket, dailySalesLock, pid, qty, MAX_LOCAL_RANK_ENTRIES);
        }
        pruneOldLocalBuckets(localDailySalesRank);
        int pairLimit = Math.min(distinct.size(), MAX_COPURCHASE_PAIR_ITEMS);
        if (pairLimit >= 2) {
            for (int i = 0; i < pairLimit; i++) {
                String a = distinct.get(i);
                ConcurrentHashMap<String, Double> peers = acquireBoundedPeerMap(a);
                for (int j = 0; j < pairLimit; j++) {
                    if (i != j) {
                        mergeBoundedScore(peers, coPurchaseLock, distinct.get(j), 1.0, MAX_LOCAL_COPURCHASE_PEERS);
                    }
                }
            }
        }
    }

    private ConcurrentHashMap<String, Double> acquireBoundedPeerMap(String productId) {
        ConcurrentHashMap<String, Double> existing = localCoPurchase.get(productId);
        if (existing != null) return existing;
        synchronized (coPurchaseLock) {
            ConcurrentHashMap<String, Double> current = localCoPurchase.get(productId);
            if (current != null) return current;
            while (localCoPurchase.size() >= MAX_LOCAL_COPURCHASE_PRODUCTS) {
                String victim = localCoPurchase.keySet().stream().findFirst().orElse(null);
                if (victim == null) break;
                localCoPurchase.remove(victim);
            }
            ConcurrentHashMap<String, Double> created = new ConcurrentHashMap<>();
            localCoPurchase.put(productId, created);
            return created;
        }
    }

    private List<String> readDecayedRankFromRedis(RedisClients redis, String dailyKeyPrefix, int cap, int windowDays) {
        LocalDate today = todayUtcDate();
        int fetchLimit = Math.min(200, Math.max(cap * 4, 50));
        RBatch batch = redis.client().createBatch();
        List<RFuture<Collection<ScoredEntry<String>>>> futures = new ArrayList<>(windowDays);
        for (int age = 0; age < windowDays; age++) {
            String dayKey = redis.namespace() + dailyKeyPrefix + today.minusDays(age).format(DAY_FMT);
            RScoredSortedSetAsync<String> set = batch.getScoredSortedSet(dayKey, StringCodec.INSTANCE);
            futures.add(set.entryRangeReversedAsync(0, fetchLimit - 1));
        }
        batch.execute();
        double halfLife = rankingHalfLifeDays();
        Map<String, Double> scores = new HashMap<>();
        for (int age = 0; age < futures.size(); age++) {
            RFuture<Collection<ScoredEntry<String>>> future = futures.get(age);
            if (future == null) continue;
            var cf = future.toCompletableFuture();
            Collection<ScoredEntry<String>> entries = cf == null ? null : cf.getNow(null);
            if (entries == null || entries.isEmpty()) continue;
            double weight = Math.pow(0.5d, age / halfLife);
            for (ScoredEntry<String> entry : entries) {
                if (entry == null || entry.getValue() == null || entry.getScore() == null) continue;
                double rawScore = entry.getScore();
                if (!Double.isFinite(rawScore) || rawScore <= 0.0d) continue;
                scores.merge(entry.getValue(), rawScore * weight, Double::sum);
            }
        }
        return scores.isEmpty() ? List.of() : topFromLocalMap(scores, cap);
    }

    private List<String> aggregateLocalDecayed(Map<String, ConcurrentHashMap<String, Double>> dailyBuckets, int cap, int windowDays) {
        if (dailyBuckets.isEmpty()) return List.of();
        LocalDate today = todayUtcDate();
        double halfLife = rankingHalfLifeDays();
        Map<String, Double> scores = new HashMap<>();
        for (int age = 0; age < windowDays; age++) {
            Map<String, Double> bucket = dailyBuckets.get(today.minusDays(age).format(DAY_FMT));
            if (bucket == null || bucket.isEmpty()) continue;
            double weight = Math.pow(0.5d, age / halfLife);
            bucket.forEach((key, value) -> {
                if (key != null && value != null && Double.isFinite(value) && value > 0.0d) {
                    scores.merge(key, value * weight, Double::sum);
                }
            });
        }
        return scores.isEmpty() ? List.of() : topFromLocalMap(scores, cap);
    }

    private int rankingWindowDays() {
        return clampWindowDays(rankingWindowDaysSupplier.getAsInt());
    }

    private double rankingHalfLifeDays() {
        double raw = rankingHalfLifeDaysSupplier.getAsDouble();
        return Double.isFinite(raw) && raw > 0.0d ? raw : DEFAULT_HALF_LIFE_DAYS;
    }

    private static int clampWindowDays(int days) {
        return Math.max(1, Math.min(days, MAX_DAILY_WINDOW_DAYS));
    }

    private LocalDate todayUtcDate() {
        return Instant.now(clock).atZone(ZoneOffset.UTC).toLocalDate();
    }

    private String todayUtcKey() {
        return todayUtcDate().format(DAY_FMT);
    }

    private void pruneOldLocalBuckets(ConcurrentHashMap<String, ConcurrentHashMap<String, Double>> dailyBuckets) {
        if (dailyBuckets.size() <= MAX_DAILY_WINDOW_DAYS + 2) return;
        String minKeepKey = todayUtcDate().minusDays(MAX_DAILY_WINDOW_DAYS).format(DAY_FMT);
        dailyBuckets.keySet().removeIf(dayKey -> dayKey.compareTo(minKeepKey) < 0);
    }

    /** 允许值为 null 的不可变快照副本，避免在活跃数据库事务内因 Map.copyOf 触发空指针回滚。 */
    private static <V> Map<String, V> copyNullableMap(Map<String, V> source) {
        if (source == null || source.isEmpty()) return Map.of();
        Map<String, V> copy = new LinkedHashMap<>(source.size());
        source.forEach((k, v) -> {
            if (k != null) copy.put(k, v);
        });
        return Collections.unmodifiableMap(copy);
    }

    private static void mergeBoundedScore(ConcurrentHashMap<String, Double> map, Object lock, String key, double delta, int maxEntries) {
        if (key == null || !Double.isFinite(delta) || delta <= 0.0d) return;
        if (map.computeIfPresent(key, (k, v) -> v + delta) != null) return;
        synchronized (lock) {
            if (map.computeIfPresent(key, (k, v) -> v + delta) != null) return;
            while (map.size() >= maxEntries) {
                String lowestKey = findLowestScoreKey(map);
                if (lowestKey == null) break;
                map.remove(lowestKey);
            }
            map.put(key, delta);
        }
    }

    private static String findLowestScoreKey(Map<String, Double> map) {
        String victim = null;
        double lowest = Double.POSITIVE_INFINITY;
        for (Map.Entry<String, Double> entry : map.entrySet()) {
            double score = entry.getValue() == null ? 0.0d : entry.getValue();
            if (victim == null || score < lowest) {
                victim = entry.getKey();
                lowest = score;
            }
        }
        return victim;
    }

    private static List<String> safeCopyStrings(Collection<String> raw) {
        if (raw == null || raw.isEmpty()) return List.of();
        return raw.stream().filter(Objects::nonNull).toList();
    }

    private static List<String> topFromLocalMap(Map<String, Double> map, int limit) {
        return map
            .entrySet()
            .stream()
            .filter(entry -> entry.getKey() != null && entry.getValue() != null && Double.isFinite(entry.getValue()) && entry.getValue() > 0.0d)
            .sorted(Map.Entry.<String, Double>comparingByValue().reversed().thenComparing(Map.Entry::getKey))
            .limit(limit)
            .map(Map.Entry::getKey)
            .toList();
    }
}
