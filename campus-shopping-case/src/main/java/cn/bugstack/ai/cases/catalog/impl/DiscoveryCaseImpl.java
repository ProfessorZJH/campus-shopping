package cn.bugstack.ai.cases.catalog.impl;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.IDiscoveryCase;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.model.valobj.RedisTelemetryVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Clock;
import java.util.*;
import java.util.function.Supplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 发现页榜单、ItemCF 共购推荐、收藏夹与管理员 Redis 遥测编排。 */
@Service
public class DiscoveryCaseImpl implements IDiscoveryCase {

    private static final Logger log = LoggerFactory.getLogger(DiscoveryCaseImpl.class);
    private static final int CO_PURCHASE_FETCH_LIMIT = 12;
    private static final int MAX_HOT_KEYWORDS = 10;
    private static final int MAX_FAVORITE_IDS = 100;
    private static final int MAX_RECOMMENDATION_CANDIDATES = 32;

    private final ICatalogReadService catalogService;
    private final ICatalogQueryCase catalogQuery;
    private final IUserAccountService accounts;
    private final IAccessService access;
    private final DiscoveryRankingPolicy rankingPolicy;

    @Autowired(required = false)
    private ICampusRedisPort redisHub;

    @Autowired(required = false)
    private IMerchantService merchants;

    public DiscoveryCaseImpl(ICatalogReadService catalogService, ICatalogQueryCase catalogQuery, IUserAccountService accounts, IAccessService access) {
        this(catalogService, catalogQuery, accounts, access, DiscoveryRankingPolicy.defaultClock());
    }

    public DiscoveryCaseImpl(
        ICatalogReadService catalogService,
        ICatalogQueryCase catalogQuery,
        IUserAccountService accounts,
        IAccessService access,
        Clock clock
    ) {
        this.catalogService = catalogService;
        this.catalogQuery = catalogQuery;
        this.accounts = accounts;
        this.access = access;
        this.rankingPolicy = new DiscoveryRankingPolicy(clock);
    }

    @Autowired
    public DiscoveryCaseImpl(
        ICatalogReadService catalogService,
        ICatalogQueryCase catalogQuery,
        IUserAccountService accounts,
        IAccessService access,
        ObjectProvider<Clock> clockProvider
    ) {
        this(
            catalogService,
            catalogQuery,
            accounts,
            access,
            clockProvider == null ? DiscoveryRankingPolicy.defaultClock() : clockProvider.getIfAvailable(DiscoveryRankingPolicy::defaultClock)
        );
    }

    /** 显式失效公开热榜、匿名首页冷启动推荐与同店热销的短 TTL 编号投影。 */
    public void invalidateDiscoveryProjections() {
        rankingPolicy.invalidateDiscoveryProjections();
    }

    @Override
    @Transactional(readOnly = true)
    public boolean isFavorited(String actor, String productId) {
        accounts.requireActive(actor);
        String normalizedProductId = requireSafeId(productId);
        return catalogService.isFavorited(actor, normalizedProductId);
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public boolean addFavorite(String actor, String productId) {
        accounts.requireActive(actor);
        String normalizedProductId = requireSafeId(productId);
        ProductReadModel target = catalogQuery.detail(normalizedProductId);
        requirePublicTargetAvailable(target);
        catalogService.addFavorite(actor, normalizedProductId);
        return true;
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public boolean removeFavorite(String actor, String productId) {
        accounts.requireActive(actor);
        String normalizedProductId = requireSafeId(productId);
        catalogService.removeFavorite(actor, normalizedProductId);
        return false;
    }

    @Override
    @Transactional(readOnly = true)
    public List<ProductReadModel> favorites(String actor) {
        accounts.requireActive(actor);
        List<String> ids = DiscoveryRankingPolicy.sanitizeIds(catalogService.favoriteProductIds(actor, MAX_FAVORITE_IDS), MAX_FAVORITE_IDS);
        if (ids.isEmpty()) {
            return List.of();
        }
        return projectOrdered(ids, hydratePublicByIds(ids));
    }

    @Override
    @Transactional(readOnly = true)
    public DiscoveryHomeSnapshot home(String actorOrNull) {
        require(actorOrNull == null || !DiscoveryRankingPolicy.containsControlChar(actorOrNull), ResponseCode.ILLEGAL_PARAMETER);
        String normalizedActor = actorOrNull == null || actorOrNull.isBlank() ? null : actorOrNull.strip();
        List<String> hotKeywords = DiscoveryRankingPolicy.sanitizeKeywords(
            readOptionalList(() -> redisHub == null ? List.of() : redisHub.topHotKeywords(MAX_HOT_KEYWORDS), "hot_keywords"),
            MAX_HOT_KEYWORDS
        );
        // 仅对公开热榜编号做 15s 短 TTL 投影缓存，并与 Redis 时间衰减热销榜柔和融合；后续统一走 MySQL 实时水化复验。
        List<String> mysqlHotIds = rankingPolicy.getOrLoadHotProductIds(() -> readOptionalList(catalogService::hotProductIds, "mysql_hot_ids"));
        List<String> redisTopSellingIds = DiscoveryRankingPolicy.sanitizeIds(
            readOptionalList(
                () -> redisHub == null ? List.of() : redisHub.topSellingProductIds(DiscoveryRankingPolicy.MAX_HOME_SECTION_SIZE),
                "redis_top_selling"
            ),
            DiscoveryRankingPolicy.MAX_HOME_SECTION_SIZE
        );
        List<String> blendedHotIds = rankingPolicy.blendHotProductIds(mysqlHotIds, redisTopSellingIds);

        // 用户收藏与最近浏览足迹严格按请求实时读取，严禁进入共享投影缓存，避免跨用户泄漏。
        List<String> favoriteIds =
            normalizedActor == null
                ? List.of()
                : DiscoveryRankingPolicy.sanitizeIds(catalogService.favoriteProductIds(normalizedActor, MAX_FAVORITE_IDS), MAX_FAVORITE_IDS);
        List<String> recentIds =
            normalizedActor == null
                ? List.of()
                : DiscoveryRankingPolicy.sanitizeIds(
                      readOptionalList(
                          () ->
                              redisHub == null ? List.of() : redisHub.recentFootprintProductIds(normalizedActor, DiscoveryRankingPolicy.MAX_HOME_SECTION_SIZE),
                          "recent_footprints"
                      ),
                      DiscoveryRankingPolicy.MAX_HOME_SECTION_SIZE
                  );

        boolean anonymousColdStart = normalizedActor == null && recentIds.isEmpty();
        List<String> recommendedIds = anonymousColdStart
            ? rankingPolicy.getOrLoadAnonymousHomeRecommendationIds(() ->
                  readOptionalList(() -> catalogService.homeRecommendationIds(null, List.of()), "anonymous_home_recommendations")
              )
            : DiscoveryRankingPolicy.sanitizeIds(
                  readOptionalList(() -> catalogService.homeRecommendationIds(normalizedActor, recentIds), "personalized_home_recommendations"),
                  MAX_RECOMMENDATION_CANDIDATES
              );

        // 合并去重后一次性批量水化商品、SKU、库存、商户与图片，避免首页重复多次批量查库并实时过滤下架/停业商户/无库存商品。
        LinkedHashSet<String> allIds = new LinkedHashSet<>();
        allIds.addAll(blendedHotIds);
        allIds.addAll(recentIds);
        allIds.addAll(recommendedIds);

        List<String> extraFavoriteIds = favoriteIds
            .stream()
            .filter(id -> !allIds.contains(id))
            .toList();
        boolean hydrateFavoritesInMainBatch =
            !extraFavoriteIds.isEmpty() && allIds.size() + extraFavoriteIds.size() <= DiscoveryRankingPolicy.MAX_SANITIZED_IDS;
        if (hydrateFavoritesInMainBatch) {
            allIds.addAll(extraFavoriteIds);
        }
        Map<String, ProductReadModel> hydrated = hydratePublicByIds(allIds);
        Map<String, ProductReadModel> favoriteHydrated = hydrated;
        if (!extraFavoriteIds.isEmpty() && !hydrateFavoritesInMainBatch) {
            Map<String, ProductReadModel> merged = new HashMap<>(hydrated);
            merged.putAll(hydratePublicByIds(extraFavoriteIds));
            favoriteHydrated = merged;
        }

        List<ProductReadModel> hotProducts = rankingPolicy.rerankWithDaypart(
            projectSellableOrdered(blendedHotIds, hydrated),
            DiscoveryRankingPolicy.MAX_HOME_SECTION_SIZE
        );
        List<ProductReadModel> recentProducts = projectOrdered(recentIds, hydrated);
        List<ProductReadModel> sellableRecommended = projectSellableOrdered(recommendedIds, hydrated);
        // 匿名冷启动推荐叠加柔和的校园时段亲和度；登录用户个性化 ItemCF/内容推荐严格保留原排序。
        List<ProductReadModel> recommended = anonymousColdStart
            ? rankingPolicy.rerankWithDaypart(sellableRecommended, DiscoveryRankingPolicy.MAX_HOME_SECTION_SIZE)
            : limitList(sellableRecommended, DiscoveryRankingPolicy.MAX_HOME_SECTION_SIZE);
        // 统一与 favorites() 相同的公开在售与营业商户过滤口径，避免下架或停业商户商品残留在首页收藏 ID 列表中。
        List<ProductReadModel> visibleFavorites = projectOrdered(favoriteIds, favoriteHydrated);
        List<String> visibleFavoriteIds = visibleFavorites
            .stream()
            .map(item -> item.product().getId().strip())
            .toList();

        List<ProductReadModel> seedModels = new ArrayList<>(visibleFavorites.size() + recentProducts.size());
        Set<String> seenSeeds = new HashSet<>();
        for (ProductReadModel fav : visibleFavorites) {
            if (seenSeeds.add(fav.product().getId().strip())) seedModels.add(fav);
        }
        for (ProductReadModel rec : recentProducts) {
            if (seenSeeds.add(rec.product().getId().strip())) seedModels.add(rec);
        }
        Set<String> coPurchasedWithSeeds = new HashSet<>();
        if (!anonymousColdStart && redisHub != null && !seedModels.isEmpty()) {
            int probeCap = Math.min(3, seedModels.size());
            for (int i = 0; i < probeCap; i++) {
                String seedId = seedModels.get(i).product().getId().strip();
                coPurchasedWithSeeds.addAll(
                    DiscoveryRankingPolicy.sanitizeIds(
                        readOptionalList(() -> redisHub.coPurchasedProductIds(seedId, CO_PURCHASE_FETCH_LIMIT), "home_seed_co_purchased"),
                        CO_PURCHASE_FETCH_LIMIT
                    )
                );
            }
        }
        Map<String, RecommendationReason> reasons = rankingPolicy.explainHomeRecommendations(
            recommended,
            hotProducts,
            seedModels,
            new HashSet<>(blendedHotIds),
            coPurchasedWithSeeds,
            anonymousColdStart
        );
        return new DiscoveryHomeSnapshot(hotKeywords, hotProducts, recommended, recentProducts, visibleFavoriteIds, reasons);
    }

    @Override
    @Transactional(readOnly = true)
    public ProductRecommendationsSnapshot recommendations(String productId) {
        String normalizedProductId = requireSafeId(productId);
        ProductReadModel target = catalogQuery.detail(normalizedProductId);
        requirePublicTargetAvailable(target);
        String merchantId = target.product().getMerchantId().strip();
        List<String> coIds = DiscoveryRankingPolicy.sanitizeIds(
            readOptionalList(() -> redisHub == null ? List.of() : redisHub.coPurchasedProductIds(normalizedProductId, CO_PURCHASE_FETCH_LIMIT), "co_purchased"),
            CO_PURCHASE_FETCH_LIMIT
        )
            .stream()
            .filter(id -> !normalizedProductId.equals(id))
            .toList();

        Optional<List<String>> cachedSameStoreIds = rankingPolicy.getCachedSameStoreHotIds(merchantId);
        if (cachedSameStoreIds.isPresent()) {
            List<String> storeIds = cachedSameStoreIds
                .get()
                .stream()
                .filter(id -> DiscoveryRankingPolicy.isSafeIdentifier(id) && !normalizedProductId.equals(id))
                .distinct()
                .toList();
            LinkedHashSet<String> allIds = new LinkedHashSet<>();
            allIds.addAll(coIds);
            allIds.addAll(storeIds);
            Map<String, ProductReadModel> hydrated = hydratePublicByIds(allIds);
            List<ProductReadModel> boughtTogether = limitList(projectSellableOrdered(coIds, hydrated), DiscoveryRankingPolicy.MAX_RECOMMENDATION_SECTION_SIZE);
            Set<String> excludedIds = buildExclusionIds(normalizedProductId, boughtTogether);
            List<ProductReadModel> sameStoreHot = limitList(
                projectSellableExcluding(storeIds, hydrated, excludedIds),
                DiscoveryRankingPolicy.MAX_RECOMMENDATION_SECTION_SIZE
            );
            Map<String, RecommendationReason> reasons = rankingPolicy.explainProductRecommendations(target, boughtTogether, sameStoreHot);
            return new ProductRecommendationsSnapshot(boughtTogether, sameStoreHot, reasons);
        }

        // 未命中同店热销投影时执行销量排序回源，仅缓存可售且所属商户营业中的商品编号（20s TTL），后续请求均经 publicByIds 实时复验。
        long expectedInvalidationVersion = rankingPolicy.currentInvalidationVersion();
        List<ProductReadModel> freshStoreRows = filterActiveMerchantRows(
            safeList(catalogQuery.publicProductsSorted(merchantId, "", null, null, null, 1, 7, "SALES_DESC"))
        );
        List<String> sellableStoreIds = freshStoreRows
            .stream()
            .filter(DiscoveryRankingPolicy::isSellable)
            .map(item -> item.product().getId())
            .distinct()
            .toList();
        rankingPolicy.putSameStoreHotIds(merchantId, sellableStoreIds, expectedInvalidationVersion);

        List<ProductReadModel> boughtTogether = coIds.isEmpty()
            ? List.of()
            : limitList(projectSellableOrdered(coIds, hydratePublicByIds(new LinkedHashSet<>(coIds))), DiscoveryRankingPolicy.MAX_RECOMMENDATION_SECTION_SIZE);
        Set<String> excludedIds = buildExclusionIds(normalizedProductId, boughtTogether);
        List<ProductReadModel> sameStoreHot = filterSellableUnique(freshStoreRows, excludedIds, DiscoveryRankingPolicy.MAX_RECOMMENDATION_SECTION_SIZE);
        Map<String, RecommendationReason> reasons = rankingPolicy.explainProductRecommendations(target, boughtTogether, sameStoreHot);
        return new ProductRecommendationsSnapshot(boughtTogether, sameStoreHot, reasons);
    }

    @Override
    public RedisTelemetryVO redisTelemetry(String actor) {
        accounts.requireActive(actor);
        access.requireAdmin(actor);
        if (redisHub == null) {
            return new RedisTelemetryVO(false, false, false, "disabled", 0, 0, 0, 0, 0, List.of(), List.of(), 0, 0);
        }
        try {
            return redisHub.telemetry();
        } catch (RuntimeException error) {
            log.warn("discovery_redis_telemetry_failed diagnostic={}", FailureDiagnostics.describe(error));
            return new RedisTelemetryVO(true, false, false, "unavailable", 0, 0, 0, 0, 0, List.of(), List.of(), 0, 0);
        }
    }

    private void requirePublicTargetAvailable(ProductReadModel target) {
        require(DiscoveryRankingPolicy.isPubliclyVisible(target), ResponseCode.PRODUCT_UNAVAILABLE);
        if (merchants != null) {
            String merchantId = target.product().getMerchantId().strip();
            Set<String> active = loadActiveMerchantIds(List.of(merchantId));
            require(active.contains(merchantId), ResponseCode.PRODUCT_UNAVAILABLE);
        }
    }

    private Map<String, ProductReadModel> hydratePublicByIds(Collection<String> ids) {
        if (ids == null || ids.isEmpty()) {
            return Map.of();
        }
        List<String> safeIds = DiscoveryRankingPolicy.sanitizeIds(new ArrayList<>(ids), DiscoveryRankingPolicy.MAX_SANITIZED_IDS);
        if (safeIds.isEmpty()) {
            return Map.of();
        }
        List<ProductReadModel> rows = catalogQuery.publicByIds(safeIds);
        if (rows == null || rows.isEmpty()) {
            return Map.of();
        }
        List<ProductReadModel> visibleRows = rows.stream().filter(DiscoveryRankingPolicy::isPubliclyVisible).toList();
        if (visibleRows.isEmpty()) {
            return Map.of();
        }
        List<ProductReadModel> activeMerchantRows = filterActiveMerchantRows(visibleRows);
        Map<String, ProductReadModel> hydrated = new HashMap<>(activeMerchantRows.size() * 2);
        for (ProductReadModel item : activeMerchantRows) {
            hydrated.putIfAbsent(item.product().getId().strip(), item);
        }
        return hydrated;
    }

    /** 若注入商户领域服务，实时复验全部候选商品所属商户处于 ACTIVE 状态，防止停业商户商品透出公开卡片。 */
    private List<ProductReadModel> filterActiveMerchantRows(List<ProductReadModel> rows) {
        if (rows == null || rows.isEmpty()) {
            return List.of();
        }
        if (merchants == null) {
            return rows;
        }
        List<String> merchantIds = rows
            .stream()
            .filter(item -> item != null && item.product() != null && DiscoveryRankingPolicy.isSafeIdentifier(item.product().getMerchantId()))
            .map(item -> item.product().getMerchantId().strip())
            .distinct()
            .toList();
        if (merchantIds.isEmpty()) {
            return List.of();
        }
        Set<String> activeMerchants = loadActiveMerchantIds(merchantIds);
        return rows
            .stream()
            .filter(
                item ->
                    item != null &&
                    item.product() != null &&
                    DiscoveryRankingPolicy.isSafeIdentifier(item.product().getMerchantId()) &&
                    activeMerchants.contains(item.product().getMerchantId().strip())
            )
            .toList();
    }

    private Set<String> loadActiveMerchantIds(List<String> merchantIds) {
        Set<String> active = new HashSet<>();
        for (int start = 0; start < merchantIds.size(); start += 100) {
            List<String> batch = merchantIds.subList(start, Math.min(start + 100, merchantIds.size()));
            List<MerchantVO> loaded = merchants.findAll(batch);
            if (loaded == null) {
                continue;
            }
            for (MerchantVO merchant : loaded) {
                if (merchant != null && merchant.id() != null && "ACTIVE".equals(merchant.status())) {
                    active.add(merchant.id());
                }
            }
        }
        return active;
    }

    private List<String> readOptionalList(Supplier<List<String>> loader, String source) {
        try {
            return safeList(loader.get());
        } catch (RuntimeException error) {
            // 可选榜单/缓存降级不得阻断发现页主展示，且仅输出安全诊断信息。
            log.warn("discovery_optional_source_degraded source={} diagnostic={}", source, FailureDiagnostics.describe(error));
            return List.of();
        }
    }

    private List<ProductReadModel> projectOrdered(List<String> ids, Map<String, ProductReadModel> hydrated) {
        if (ids == null || ids.isEmpty() || hydrated.isEmpty()) {
            return List.of();
        }
        List<ProductReadModel> out = new ArrayList<>(ids.size());
        Set<String> seen = new HashSet<>();
        for (String id : ids) {
            if (!DiscoveryRankingPolicy.isSafeIdentifier(id) || !seen.add(id.strip())) {
                continue;
            }
            ProductReadModel item = hydrated.get(id.strip());
            if (DiscoveryRankingPolicy.isPubliclyVisible(item)) {
                out.add(item);
            }
        }
        return List.copyOf(out);
    }

    private List<ProductReadModel> projectSellableOrdered(List<String> ids, Map<String, ProductReadModel> hydrated) {
        return projectSellableExcluding(ids, hydrated, Set.of());
    }

    private List<ProductReadModel> projectSellableExcluding(List<String> ids, Map<String, ProductReadModel> hydrated, Set<String> excludedIds) {
        if (ids == null || ids.isEmpty() || hydrated.isEmpty()) {
            return List.of();
        }
        List<ProductReadModel> out = new ArrayList<>(ids.size());
        Set<String> seen = new HashSet<>();
        for (String id : ids) {
            if (!DiscoveryRankingPolicy.isSafeIdentifier(id)) {
                continue;
            }
            String key = id.strip();
            if (excludedIds.contains(key) || !seen.add(key)) {
                continue;
            }
            ProductReadModel item = hydrated.get(key);
            if (DiscoveryRankingPolicy.isSellable(item)) {
                out.add(item);
            }
        }
        return List.copyOf(out);
    }

    private List<ProductReadModel> filterSellableUnique(List<ProductReadModel> rows, Set<String> excludedIds, int limit) {
        int boundedLimit = DiscoveryRankingPolicy.clampLimit(limit, DiscoveryRankingPolicy.MAX_RERANK_LIMIT);
        if (rows == null || rows.isEmpty() || boundedLimit <= 0) {
            return List.of();
        }
        List<ProductReadModel> out = new ArrayList<>(Math.min(boundedLimit, rows.size()));
        Set<String> seen = new HashSet<>();
        for (ProductReadModel item : rows) {
            if (!DiscoveryRankingPolicy.isSellable(item)) {
                continue;
            }
            String id = item.product().getId();
            if (excludedIds.contains(id) || !seen.add(id)) {
                continue;
            }
            out.add(item);
            if (out.size() >= boundedLimit) {
                break;
            }
        }
        return List.copyOf(out);
    }

    private Set<String> buildExclusionIds(String targetProductId, List<ProductReadModel> boughtTogether) {
        Set<String> excluded = new HashSet<>();
        excluded.add(targetProductId);
        for (ProductReadModel item : boughtTogether) {
            excluded.add(item.product().getId());
        }
        return excluded;
    }

    private static String requireSafeId(String id) {
        require(DiscoveryRankingPolicy.isSafeIdentifier(id), ResponseCode.ILLEGAL_PARAMETER);
        return id.strip();
    }

    private static <T> List<T> safeList(List<T> items) {
        return items == null ? List.of() : items;
    }

    private static <T> List<T> limitList(List<T> items, int limit) {
        int boundedLimit = DiscoveryRankingPolicy.clampLimit(limit, DiscoveryRankingPolicy.MAX_RERANK_LIMIT);
        if (items == null || items.isEmpty() || boundedLimit <= 0) {
            return List.of();
        }
        return items.size() <= boundedLimit ? List.copyOf(items) : List.copyOf(items.subList(0, boundedLimit));
    }
}
