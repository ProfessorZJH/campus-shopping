package cn.bugstack.ai.cases.catalog.impl;

import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.cases.catalog.model.ProductSnapshot;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductStatusEnumVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuStatusEnumVO;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalTime;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.function.Supplier;
import java.util.stream.Collectors;

/**
 * 发现页只读投影短 TTL 缓存与校园时段柔和重排策略。
 * 仅缓存公开匿名商品编号投影，不缓存价格、库存、上下架状态或用户私有收藏/足迹；所有展示结果均须经 MySQL 实时水化复验。
 */
public class DiscoveryRankingPolicy {

    public static final ZoneId CAMPUS_ZONE = ZoneId.of("Asia/Shanghai");
    public static final int MAX_HOME_SECTION_SIZE = 8;
    public static final int MAX_BLENDED_HOT_CANDIDATES = 12;
    public static final int MAX_RECOMMENDATION_SECTION_SIZE = 6;
    public static final int MAX_RERANK_LIMIT = 100;
    public static final int MAX_SANITIZED_IDS = 100;
    public static final int MAX_ID_LENGTH = 64;
    public static final int MAX_CATEGORY_LENGTH = 64;
    public static final int MAX_KEYWORD_LENGTH = 64;
    public static final int MAX_SEARCHABLE_TEXT_LENGTH = 4096;
    public static final int MIN_WINDOW_DAYS = 1;
    public static final int MAX_WINDOW_DAYS = 90;

    static final Duration HOT_IDS_TTL = Duration.ofSeconds(15);
    static final Duration ANONYMOUS_HOME_IDS_TTL = Duration.ofSeconds(15);
    static final Duration SAME_STORE_HOT_TTL = Duration.ofSeconds(20);
    static final int MAX_STORE_CACHE_ENTRIES = 256;

    private static final double RRF_K = 6.0d;
    private static final double MYSQL_HOT_WEIGHT = 1.0d;
    private static final double REDIS_TRENDING_WEIGHT = 0.65d;
    private static final double POSITION_DECAY_SLOPE = 0.06d;
    private static final double DAYPART_PRIMARY_BONUS = 0.26d;
    private static final double DAYPART_SECONDARY_BONUS = 0.08d;

    private static final LocalTime MORNING_START = LocalTime.of(6, 0);
    private static final LocalTime MORNING_END = LocalTime.of(10, 30);
    private static final LocalTime LUNCH_START = LocalTime.of(11, 0);
    private static final LocalTime LUNCH_END = LocalTime.of(14, 0);
    private static final LocalTime STUDY_START = LocalTime.of(14, 0);
    private static final LocalTime STUDY_END = LocalTime.of(21, 0);
    private static final LocalTime LATE_NIGHT_END = LocalTime.of(2, 0);

    private static final List<String> MORNING_PRIMARY_KEYWORDS = List.of(
        "咖啡",
        "拿铁",
        "美式",
        "冰萃",
        "早餐",
        "早八",
        "牛奶",
        "鲜奶",
        "纯奶",
        "燕麦",
        "面包",
        "三明治",
        "吐司",
        "豆浆",
        "coffee",
        "latte",
        "espresso",
        "breakfast",
        "milk",
        "oat",
        "bread"
    );

    private static final List<String> LUNCH_PRIMARY_KEYWORDS = List.of(
        "午餐",
        "午饭",
        "便当",
        "盒饭",
        "套餐",
        "盖饭",
        "轻食",
        "沙拉",
        "简餐",
        "主食",
        "饭团",
        "三明治",
        "饮品",
        "茶饮",
        "乌龙",
        "果茶",
        "果汁",
        "气泡水",
        "苏打",
        "矿泉水",
        "meal",
        "lunch",
        "bento",
        "salad",
        "drink",
        "tea",
        "juice",
        "water"
    );

    private static final List<String> STUDY_PRIMARY_KEYWORDS = List.of(
        "文具",
        "中性笔",
        "签字笔",
        "荧光笔",
        "标记笔",
        "笔记本",
        "活页本",
        "活页",
        "错题",
        "考试",
        "复习",
        "图书",
        "教材",
        "台灯",
        "护眼",
        "学习",
        "书签",
        "stationery",
        "notebook",
        "pen",
        "highlighter",
        "lamp",
        "study",
        "book",
        "exam"
    );

    private static final List<String> STUDY_SECONDARY_KEYWORDS = List.of("咖啡", "拿铁", "乌龙", "茶", "饮", "水", "coffee", "latte", "tea", "drink", "water");

    private static final List<String> LATE_NIGHT_PRIMARY_KEYWORDS = List.of(
        "夜宵",
        "宵夜",
        "泡面",
        "杯面",
        "方便面",
        "拉面",
        "拌面",
        "鲜面",
        "速食",
        "自热",
        "零食",
        "坚果",
        "薯片",
        "饼干",
        "能量棒",
        "卤味",
        "辣条",
        "海苔",
        "晚安",
        "snack",
        "noodle",
        "ramen",
        "instant",
        "chips",
        "nuts",
        "cookie",
        "biscuit"
    );

    /** 校园消费时段（固定按 Asia/Shanghai 本地墙钟划分）。 */
    public enum CampusDaypart {
        MORNING,
        LUNCH,
        STUDY,
        LATE_NIGHT,
        OFF_PEAK,
    }

    private record TtlIdsEntry(List<String> ids, Instant expiresAt) {}

    private record RankedCandidate(ProductReadModel model, double score, int originalIndex) {}

    private final Clock clock;
    private final Object storeCacheLock = new Object();
    private final LinkedHashMap<String, TtlIdsEntry> sameStoreHotCache;

    private long invalidationVersion;
    private volatile TtlIdsEntry hotIdsEntry;
    private volatile TtlIdsEntry anonymousHomeIdsEntry;

    public DiscoveryRankingPolicy() {
        this(defaultClock());
    }

    public DiscoveryRankingPolicy(Clock clock) {
        this.clock = clock == null ? defaultClock() : clock;
        this.sameStoreHotCache = new LinkedHashMap<>(64, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<String, TtlIdsEntry> eldest) {
                return size() > MAX_STORE_CACHE_ENTRIES;
            }
        };
    }

    public static Clock defaultClock() {
        return Clock.system(CAMPUS_ZONE);
    }

    /** 读取当前缓存失效代数，用于避免回源期间被显式失效后又回填旧投影。 */
    public long currentInvalidationVersion() {
        synchronized (storeCacheLock) {
            return invalidationVersion;
        }
    }

    /** 读取或加载全站公开热销商品编号投影（15s 短 TTL）。 */
    public List<String> getOrLoadHotProductIds(Supplier<List<String>> loader) {
        Objects.requireNonNull(loader);
        Instant now = clock.instant();
        TtlIdsEntry cached = hotIdsEntry;
        if (cached != null && now.isBefore(cached.expiresAt())) {
            return cached.ids();
        }
        long expectedVersion = currentInvalidationVersion();
        List<String> loaded = sanitizeIds(loader.get(), MAX_HOME_SECTION_SIZE);
        synchronized (storeCacheLock) {
            if (invalidationVersion == expectedVersion) {
                hotIdsEntry = loaded.isEmpty() ? null : new TtlIdsEntry(loaded, safeExpiresAt(now, HOT_IDS_TTL));
            }
        }
        return loaded;
    }

    /** 仅用于无登录态且无浏览足迹的公开冷启动首页推荐编号投影（15s 短 TTL），杜绝跨用户串号。 */
    public List<String> getOrLoadAnonymousHomeRecommendationIds(Supplier<List<String>> loader) {
        Objects.requireNonNull(loader);
        Instant now = clock.instant();
        TtlIdsEntry cached = anonymousHomeIdsEntry;
        if (cached != null && now.isBefore(cached.expiresAt())) {
            return cached.ids();
        }
        long expectedVersion = currentInvalidationVersion();
        List<String> loaded = sanitizeIds(loader.get(), MAX_HOME_SECTION_SIZE);
        synchronized (storeCacheLock) {
            if (invalidationVersion == expectedVersion) {
                anonymousHomeIdsEntry = loaded.isEmpty() ? null : new TtlIdsEntry(loaded, safeExpiresAt(now, ANONYMOUS_HOME_IDS_TTL));
            }
        }
        return loaded;
    }

    /** 读取指定商户的同店热销公开编号投影（20s 短 TTL，LRU 有界容量）。 */
    public Optional<List<String>> getCachedSameStoreHotIds(String merchantId) {
        if (!isSafeIdentifier(merchantId)) {
            return Optional.empty();
        }
        String key = merchantId.strip();
        Instant now = clock.instant();
        synchronized (storeCacheLock) {
            TtlIdsEntry cached = sameStoreHotCache.get(key);
            if (cached == null) {
                return Optional.empty();
            }
            if (!now.isBefore(cached.expiresAt())) {
                sameStoreHotCache.remove(key);
                return Optional.empty();
            }
            return Optional.of(cached.ids());
        }
    }

    /** 写入指定商户的同店热销编号投影；空列表不写入以免冷启动阶段锁死空态。 */
    public void putSameStoreHotIds(String merchantId, List<String> productIds) {
        putSameStoreHotIds(merchantId, productIds, currentInvalidationVersion());
    }

    /** 仅当失效代数未变化时写入指定商户的同店热销编号投影，避免回源期间发生显式失效后被旧结果覆盖。 */
    public void putSameStoreHotIds(String merchantId, List<String> productIds, long expectedInvalidationVersion) {
        if (!isSafeIdentifier(merchantId)) {
            return;
        }
        String key = merchantId.strip();
        List<String> sanitized = sanitizeIds(productIds, MAX_BLENDED_HOT_CANDIDATES);
        Instant now = clock.instant();
        synchronized (storeCacheLock) {
            if (invalidationVersion != expectedInvalidationVersion) {
                return;
            }
            if (sanitized.isEmpty()) {
                sameStoreHotCache.remove(key);
                return;
            }
            sameStoreHotCache.put(key, new TtlIdsEntry(sanitized, safeExpiresAt(now, SAME_STORE_HOT_TTL)));
        }
    }

    /** 显式清空全部发现页公开投影缓存。 */
    public void invalidateDiscoveryProjections() {
        synchronized (storeCacheLock) {
            invalidationVersion++;
            hotIdsEntry = null;
            anonymousHomeIdsEntry = null;
            sameStoreHotCache.clear();
        }
    }

    /**
     * 融合 MySQL 可售热销榜与 Redis 时间衰减飙升榜。
     * Redis 缺失或为空时严格保持 MySQL 原始顺序；融合结果仅为待水化候选编号，必须经 publicByIds 实时复验。
     */
    public List<String> blendHotProductIds(List<String> mysqlHotIds, List<String> redisTopSellingIds) {
        List<String> mysqlClean = sanitizeIds(mysqlHotIds, MAX_HOME_SECTION_SIZE);
        List<String> redisClean = sanitizeIds(redisTopSellingIds, MAX_HOME_SECTION_SIZE);
        if (redisClean.isEmpty()) {
            return mysqlClean;
        }
        if (mysqlClean.isEmpty()) {
            return redisClean;
        }

        Map<String, Double> scores = new LinkedHashMap<>();
        Map<String, Integer> firstRank = new HashMap<>();
        for (int i = 0; i < mysqlClean.size(); i++) {
            String id = mysqlClean.get(i);
            scores.merge(id, safeRrfContribution(MYSQL_HOT_WEIGHT, i), DiscoveryRankingPolicy::safeAddScores);
            firstRank.putIfAbsent(id, i);
        }
        for (int i = 0; i < redisClean.size(); i++) {
            String id = redisClean.get(i);
            scores.merge(id, safeRrfContribution(REDIS_TRENDING_WEIGHT, i), DiscoveryRankingPolicy::safeAddScores);
            firstRank.putIfAbsent(id, mysqlClean.size() + i);
        }

        return rankIdsByScores(scores, firstRank, MAX_BLENDED_HOT_CANDIDATES);
    }

    /**
     * 按确定性安全分值降序排列商品编号。
     * 屏蔽 NaN / +/-Infinity / 负分与非法控制字符 ID，平局始终按序位与 productId 字典序稳定收敛。
     */
    public static List<String> rankIdsByScores(Map<String, Double> rawScores, Map<String, Integer> tieBreakOrder, int limit) {
        int boundedLimit = clampLimit(limit, MAX_SANITIZED_IDS);
        if (rawScores == null || rawScores.isEmpty() || boundedLimit <= 0) {
            return List.of();
        }
        Map<String, Integer> safeOrder = tieBreakOrder == null ? Map.of() : tieBreakOrder;
        Map<String, Double> normalized = new LinkedHashMap<>();
        for (Map.Entry<String, Double> entry : rawScores.entrySet()) {
            if (entry == null || !isSafeIdentifier(entry.getKey())) {
                continue;
            }
            String id = entry.getKey().strip();
            double safeScore = sanitizeFiniteNonNegative(entry.getValue() == null ? 0.0d : entry.getValue());
            normalized.merge(id, safeScore, DiscoveryRankingPolicy::safeAddScores);
        }
        if (normalized.isEmpty()) {
            return List.of();
        }
        return normalized
            .entrySet()
            .stream()
            .sorted(
                Comparator.comparingDouble((Map.Entry<String, Double> e) -> sanitizeFiniteNonNegative(e.getValue()))
                    .reversed()
                    .thenComparingInt(e -> {
                        Integer order = safeOrder.get(e.getKey());
                        return order == null ? Integer.MAX_VALUE : order;
                    })
                    .thenComparing(Map.Entry::getKey)
            )
            .limit(boundedLimit)
            .map(Map.Entry::getKey)
            .toList();
    }

    /** 仅对已经过 MySQL 水化并确认为可售的候选商品施加校园时段柔和重排；不创造商品，不放行不可售商品。 */
    public List<ProductReadModel> rerankWithDaypart(List<ProductReadModel> sellableCandidates, int limit) {
        int boundedLimit = clampLimit(limit, MAX_RERANK_LIMIT);
        if (sellableCandidates == null || sellableCandidates.isEmpty() || boundedLimit <= 0) {
            return List.of();
        }
        List<ProductReadModel> verified = new ArrayList<>(sellableCandidates.size());
        Set<String> seen = new LinkedHashSet<>();
        for (ProductReadModel item : sellableCandidates) {
            if (!isSellable(item)) {
                continue;
            }
            if (seen.add(item.product().getId())) {
                verified.add(item);
            }
        }
        if (verified.size() <= 1) {
            return verified.size() <= boundedLimit ? List.copyOf(verified) : List.copyOf(verified.subList(0, boundedLimit));
        }

        CampusDaypart daypart = currentDaypart();
        if (daypart == CampusDaypart.OFF_PEAK) {
            return verified.size() <= boundedLimit ? List.copyOf(verified) : List.copyOf(verified.subList(0, boundedLimit));
        }

        List<RankedCandidate> ranked = new ArrayList<>(verified.size());
        for (int i = 0; i < verified.size(); i++) {
            ProductReadModel item = verified.get(i);
            double baseScore = safePositionDecay(i);
            double affinity = sanitizeFiniteNonNegative(daypartAffinity(item, daypart));
            ranked.add(new RankedCandidate(item, safeAddScores(baseScore, affinity), i));
        }
        ranked.sort(
            Comparator.comparingDouble(RankedCandidate::score)
                .reversed()
                .thenComparingInt(RankedCandidate::originalIndex)
                .thenComparing(candidate -> candidate.model().product().getId())
        );

        int cap = Math.min(boundedLimit, ranked.size());
        List<ProductReadModel> result = new ArrayList<>(cap);
        for (int i = 0; i < cap; i++) {
            result.add(ranked.get(i).model());
        }
        return List.copyOf(result);
    }

    /** 依据注入时钟返回当前 Asia/Shanghai 校园消费时段。 */
    public CampusDaypart currentDaypart() {
        return daypartOf(clock.instant());
    }

    /** 纯函数判定指定时间点对应的校园消费时段。 */
    public static CampusDaypart daypartOf(Instant instant) {
        Objects.requireNonNull(instant);
        LocalTime localTime = instant.atZone(CAMPUS_ZONE).toLocalTime();
        if (!localTime.isBefore(MORNING_START) && localTime.isBefore(MORNING_END)) {
            return CampusDaypart.MORNING;
        }
        if (!localTime.isBefore(LUNCH_START) && localTime.isBefore(LUNCH_END)) {
            return CampusDaypart.LUNCH;
        }
        if (!localTime.isBefore(STUDY_START) && localTime.isBefore(STUDY_END)) {
            return CampusDaypart.STUDY;
        }
        if (!localTime.isBefore(STUDY_END) || localTime.isBefore(LATE_NIGHT_END)) {
            return CampusDaypart.LATE_NIGHT;
        }
        return CampusDaypart.OFF_PEAK;
    }

    /** 计算商品在指定校园时段下的确定性亲和度加分（主匹配 +0.26、次匹配 +0.08、无匹配 0）。 */
    public static double daypartAffinity(ProductReadModel item, CampusDaypart daypart) {
        if (item == null || item.product() == null || daypart == null || daypart == CampusDaypart.OFF_PEAK) {
            return 0.0d;
        }
        ProductSnapshot product = item.product();
        String category = normalizeCategory(product.getCategoryCode());
        String searchableText = buildSearchableText(product);
        return switch (daypart) {
            case MORNING -> {
                if (containsAny(searchableText, MORNING_PRIMARY_KEYWORDS)) {
                    yield DAYPART_PRIMARY_BONUS;
                }
                if ("fruit".equals(category)) {
                    yield DAYPART_SECONDARY_BONUS;
                }
                yield 0.0d;
            }
            case LUNCH -> {
                if (containsAny(searchableText, LUNCH_PRIMARY_KEYWORDS)) {
                    yield DAYPART_PRIMARY_BONUS;
                }
                if ("drink".equals(category) || "fruit".equals(category)) {
                    yield DAYPART_SECONDARY_BONUS;
                }
                yield 0.0d;
            }
            case STUDY -> {
                if ("stationery".equals(category) || containsAny(searchableText, STUDY_PRIMARY_KEYWORDS)) {
                    yield DAYPART_PRIMARY_BONUS;
                }
                if ("drink".equals(category) || containsAny(searchableText, STUDY_SECONDARY_KEYWORDS)) {
                    yield DAYPART_SECONDARY_BONUS;
                }
                yield 0.0d;
            }
            case LATE_NIGHT -> {
                if (containsAny(searchableText, LATE_NIGHT_PRIMARY_KEYWORDS)) {
                    yield DAYPART_PRIMARY_BONUS;
                }
                if ("food".equals(category)) {
                    yield DAYPART_SECONDARY_BONUS;
                }
                yield 0.0d;
            }
            case OFF_PEAK -> 0.0d;
        };
    }

    /** 实时可售复验：商品须处于已上架状态且至少存在一个启用、正价并有正可用库存的 SKU。 */
    public static boolean isSellable(ProductReadModel item) {
        if (item == null || item.product() == null) {
            return false;
        }
        ProductSnapshot product = item.product();
        if (!isSafeIdentifier(product.getId()) || !isSafeIdentifier(product.getMerchantId())) {
            return false;
        }
        if (product.state() != ProductStatusEnumVO.PUBLISHED) {
            return false;
        }
        List<ProductSkuEntity> skus = product.getSkus();
        Map<String, Long> availableBySku = item.availableBySku();
        if (skus == null || skus.isEmpty() || availableBySku == null || availableBySku.isEmpty()) {
            return false;
        }
        for (ProductSkuEntity sku : skus) {
            if (sku != null && sku.id() != null && !sku.id().isBlank() && sku.state() == SkuStatusEnumVO.ACTIVE && sku.priceCent() > 0L) {
                Long available = availableBySku.get(sku.id());
                if (available != null && available > 0L) {
                    return true;
                }
            }
        }
        return false;
    }

    /** 公开展示复验（用于足迹/收藏卡片）：商品须为已上架状态且至少存在一个启用、正价且库存非负的 SKU。 */
    public static boolean isPubliclyVisible(ProductReadModel item) {
        if (item == null || item.product() == null) {
            return false;
        }
        ProductSnapshot product = item.product();
        if (!isSafeIdentifier(product.getId()) || !isSafeIdentifier(product.getMerchantId())) {
            return false;
        }
        if (product.state() != ProductStatusEnumVO.PUBLISHED) {
            return false;
        }
        List<ProductSkuEntity> skus = product.getSkus();
        Map<String, Long> availableBySku = item.availableBySku();
        if (skus == null || skus.isEmpty()) {
            return false;
        }
        for (ProductSkuEntity sku : skus) {
            if (sku != null && sku.id() != null && !sku.id().isBlank() && sku.state() == SkuStatusEnumVO.ACTIVE && sku.priceCent() > 0L) {
                Long available = availableBySku == null ? 0L : availableBySku.get(sku.id());
                if (available == null || available >= 0L) {
                    return true;
                }
            }
        }
        return false;
    }

    /** 过滤 NaN / +/-Infinity 与负分，确保排序分值始终为有限非负数。 */
    public static double sanitizeFiniteNonNegative(double value) {
        return Double.isFinite(value) && value > 0.0d ? value : 0.0d;
    }

    /** 溢出保护加法：非有限或负值归零，累加溢出封顶至 Double.MAX_VALUE。 */
    public static double safeAddScores(double left, double right) {
        double a = sanitizeFiniteNonNegative(left);
        double b = sanitizeFiniteNonNegative(right);
        double sum = a + b;
        return Double.isFinite(sum) ? sum : Double.MAX_VALUE;
    }

    /** 溢出与负秩安全的 RRF 贡献计算。 */
    public static double safeRrfContribution(double weight, int rank) {
        double safeWeight = sanitizeFiniteNonNegative(weight);
        if (safeWeight == 0.0d) {
            return 0.0d;
        }
        double safeRank = rank < 0 ? 0.0d : (double) rank;
        double denom = RRF_K + safeRank;
        if (!Double.isFinite(denom) || denom <= 0.0d) {
            return 0.0d;
        }
        return sanitizeFiniteNonNegative(safeWeight / denom);
    }

    /** 溢出与负下标安全的位置衰减基分计算。 */
    public static double safePositionDecay(int index) {
        double safeIndex = index < 0 ? 0.0d : (double) index;
        double denom = 1.0d + POSITION_DECAY_SLOPE * safeIndex;
        if (!Double.isFinite(denom) || denom <= 0.0d) {
            return 0.0d;
        }
        return sanitizeFiniteNonNegative(1.0d / denom);
    }

    /** 严格限制请求条数，拒绝负数并封顶至安全上限。 */
    public static int clampLimit(int requested, int maxAllowed) {
        if (requested <= 0 || maxAllowed <= 0) {
            return 0;
        }
        return Math.min(requested, maxAllowed);
    }

    /** 严格限制统计/榜单时间窗口天数至 [1, 90]，防溢出与负窗口。 */
    public static int clampWindowDays(int requestedDays) {
        if (requestedDays <= MIN_WINDOW_DAYS) {
            return MIN_WINDOW_DAYS;
        }
        return Math.min(requestedDays, MAX_WINDOW_DAYS);
    }

    /** 规范化类目编码：拒绝控制字符与超长字符串，避免异常类目污染亲和度匹配。 */
    public static String normalizeCategory(String category) {
        if (category == null || category.isBlank() || containsControlChar(category)) {
            return "";
        }
        String normalized = category.strip();
        if (normalized.length() > MAX_CATEGORY_LENGTH) {
            return "";
        }
        return normalized.toLowerCase(Locale.ROOT);
    }

    public static boolean containsControlChar(String value) {
        if (value == null) {
            return false;
        }
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) {
                return true;
            }
        }
        return false;
    }

    public static boolean isSafeIdentifier(String value) {
        if (value == null || value.isBlank() || containsControlChar(value)) {
            return false;
        }
        return value.strip().length() <= MAX_ID_LENGTH;
    }

    public static List<String> sanitizeIds(List<String> raw, int limit) {
        int boundedLimit = clampLimit(limit, MAX_SANITIZED_IDS);
        if (raw == null || raw.isEmpty() || boundedLimit <= 0) {
            return List.of();
        }
        LinkedHashSet<String> unique = new LinkedHashSet<>();
        for (String id : raw) {
            if (!isSafeIdentifier(id)) {
                continue;
            }
            unique.add(id.strip());
            if (unique.size() >= boundedLimit) {
                break;
            }
        }
        return List.copyOf(unique);
    }

    public static List<String> sanitizeKeywords(List<String> raw, int limit) {
        int boundedLimit = clampLimit(limit, MAX_SANITIZED_IDS);
        if (raw == null || raw.isEmpty() || boundedLimit <= 0) {
            return List.of();
        }
        LinkedHashSet<String> unique = new LinkedHashSet<>();
        for (String keyword : raw) {
            if (keyword == null || keyword.isBlank() || containsControlChar(keyword)) {
                continue;
            }
            String normalized = keyword.strip();
            if (normalized.length() > MAX_KEYWORD_LENGTH) {
                continue;
            }
            unique.add(normalized);
            if (unique.size() >= boundedLimit) {
                break;
            }
        }
        return List.copyOf(unique);
    }

    private static Instant safeExpiresAt(Instant now, Duration ttl) {
        Instant maxSafe = Instant.MAX.minus(ttl);
        return now.isAfter(maxSafe) ? Instant.MAX : now.plus(ttl);
    }

    private static String buildSearchableText(ProductSnapshot product) {
        StringBuilder sb = new StringBuilder();
        appendSanitizedFragment(sb, product.getTitle());
        appendSanitizedFragment(sb, product.getDescription());
        List<ProductSkuEntity> skus = product.getSkus();
        if (skus != null) {
            for (ProductSkuEntity sku : skus) {
                if (sku != null && sku.state() == SkuStatusEnumVO.ACTIVE && sku.specKey() != null) {
                    appendSanitizedFragment(sb, sku.specKey());
                }
                if (sb.length() >= MAX_SEARCHABLE_TEXT_LENGTH) {
                    break;
                }
            }
        }
        return sb.toString().toLowerCase(Locale.ROOT);
    }

    private static void appendSanitizedFragment(StringBuilder sb, String fragment) {
        if (fragment == null || fragment.isEmpty() || sb.length() >= MAX_SEARCHABLE_TEXT_LENGTH) {
            return;
        }
        if (sb.length() > 0) {
            sb.append(' ');
        }
        int remaining = MAX_SEARCHABLE_TEXT_LENGTH - sb.length();
        int cap = Math.min(fragment.length(), remaining);
        for (int i = 0; i < cap; i++) {
            char c = fragment.charAt(i);
            sb.append(Character.isISOControl(c) ? ' ' : c);
        }
    }

    private static boolean containsAny(String haystack, List<String> needles) {
        for (String needle : needles) {
            if (haystack.contains(needle)) {
                return true;
            }
        }
        return false;
    }
}
