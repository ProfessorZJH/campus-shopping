package cn.bugstack.ai.cases.catalog.impl;

import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.IDiscoveryCase;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.model.valobj.RedisTelemetryVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import java.time.Clock;
import java.util.*;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 发现页榜单、ItemCF 共购推荐、收藏夹与管理员 Redis 遥测编排。 */
@Service
public class DiscoveryCaseImpl implements IDiscoveryCase {

    private static final int CO_PURCHASE_FETCH_LIMIT = 12;

    private final ICatalogReadService catalogService;
    private final ICatalogQueryCase catalogQuery;
    private final IUserAccountService accounts;
    private final IAccessService access;
    private final DiscoveryRankingPolicy rankingPolicy;

    @Autowired(required = false)
    private ICampusRedisPort redisHub;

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
    @Transactional(rollbackFor = Exception.class)
    public boolean addFavorite(String actor, String productId) {
        accounts.requireActive(actor);
        catalogQuery.detail(productId);
        catalogService.addFavorite(actor, productId);
        return true;
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public boolean removeFavorite(String actor, String productId) {
        accounts.requireActive(actor);
        catalogService.removeFavorite(actor, productId);
        return false;
    }

    @Override
    @Transactional(readOnly = true)
    public List<ProductReadModel> favorites(String actor) {
        accounts.requireActive(actor);
        List<String> ids = catalogService.favoriteProductIds(actor, 100);
        return catalogQuery.publicByIds(ids);
    }

    @Override
    @Transactional(readOnly = true)
    public DiscoveryHomeSnapshot home(String actorOrNull) {
        String normalizedActor = actorOrNull == null || actorOrNull.isBlank() ? null : actorOrNull;
        List<String> hotKeywords = redisHub == null ? List.of() : safeList(redisHub.topHotKeywords(10));
        // 仅对公开热榜编号做 15s 短 TTL 投影缓存，并与 Redis 时间衰减热销榜柔和融合；后续统一走 MySQL 实时水化复验。
        List<String> mysqlHotIds = rankingPolicy.getOrLoadHotProductIds(catalogService::hotProductIds);
        List<String> redisTopSellingIds = redisHub == null ? List.of() : safeList(redisHub.topSellingProductIds(DiscoveryRankingPolicy.MAX_HOME_SECTION_SIZE));
        List<String> blendedHotIds = rankingPolicy.blendHotProductIds(mysqlHotIds, redisTopSellingIds);

        // 用户收藏与最近浏览足迹严格按请求实时读取，严禁进入共享投影缓存，避免跨用户泄漏。
        List<String> favoriteIds = normalizedActor == null ? List.of() : safeList(catalogService.favoriteProductIds(normalizedActor, 100));
        List<String> recentIds = normalizedActor == null || redisHub == null ? List.of() : safeList(redisHub.recentFootprintProductIds(normalizedActor, 8));

        boolean anonymousColdStart = normalizedActor == null && recentIds.isEmpty();
        List<String> recommendedIds = anonymousColdStart
            ? rankingPolicy.getOrLoadAnonymousHomeRecommendationIds(() -> catalogService.homeRecommendationIds(null, List.of()))
            : safeList(catalogService.homeRecommendationIds(normalizedActor, recentIds));

        // 合并去重后一次性批量水化商品、SKU、库存、商户与图片，避免首页重复多次批量查库并实时过滤下架/无库存商品。
        LinkedHashSet<String> allIds = new LinkedHashSet<>();
        allIds.addAll(blendedHotIds);
        allIds.addAll(recentIds);
        allIds.addAll(recommendedIds);
        Map<String, ProductReadModel> hydrated = hydratePublicByIds(allIds);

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
        return new DiscoveryHomeSnapshot(hotKeywords, hotProducts, recommended, recentProducts, favoriteIds);
    }

    @Override
    @Transactional(readOnly = true)
    public ProductRecommendationsSnapshot recommendations(String productId) {
        ProductReadModel target = catalogQuery.detail(productId);
        String merchantId = target.product().getMerchantId();
        List<String> coIds =
            redisHub == null
                ? List.of()
                : safeList(redisHub.coPurchasedProductIds(productId, CO_PURCHASE_FETCH_LIMIT))
                      .stream()
                      .filter(id -> id != null && !id.isBlank() && !productId.equals(id))
                      .distinct()
                      .toList();

        Optional<List<String>> cachedSameStoreIds = rankingPolicy.getCachedSameStoreHotIds(merchantId);
        if (cachedSameStoreIds.isPresent()) {
            List<String> storeIds = cachedSameStoreIds
                .get()
                .stream()
                .filter(id -> id != null && !id.isBlank() && !productId.equals(id))
                .distinct()
                .toList();
            LinkedHashSet<String> allIds = new LinkedHashSet<>();
            allIds.addAll(coIds);
            allIds.addAll(storeIds);
            Map<String, ProductReadModel> hydrated = hydratePublicByIds(allIds);
            List<ProductReadModel> boughtTogether = limitList(projectSellableOrdered(coIds, hydrated), DiscoveryRankingPolicy.MAX_RECOMMENDATION_SECTION_SIZE);
            Set<String> excludedIds = buildExclusionIds(productId, boughtTogether);
            List<ProductReadModel> sameStoreHot = limitList(
                projectSellableExcluding(storeIds, hydrated, excludedIds),
                DiscoveryRankingPolicy.MAX_RECOMMENDATION_SECTION_SIZE
            );
            return new ProductRecommendationsSnapshot(boughtTogether, sameStoreHot);
        }

        // 未命中同店热销投影时执行销量排序回源，仅缓存可售商品编号（20s TTL），后续请求均经 publicByIds 实时复验。
        long expectedInvalidationVersion = rankingPolicy.currentInvalidationVersion();
        List<ProductReadModel> freshStoreRows = safeList(catalogQuery.publicProductsSorted(merchantId, "", null, null, null, 1, 7, "SALES_DESC"));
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
        Set<String> excludedIds = buildExclusionIds(productId, boughtTogether);
        List<ProductReadModel> sameStoreHot = filterSellableUnique(freshStoreRows, excludedIds, DiscoveryRankingPolicy.MAX_RECOMMENDATION_SECTION_SIZE);
        return new ProductRecommendationsSnapshot(boughtTogether, sameStoreHot);
    }

    @Override
    public RedisTelemetryVO redisTelemetry(String actor) {
        access.requireAdmin(actor);
        return redisHub != null ? redisHub.telemetry() : new RedisTelemetryVO(false, false, false, "disabled", 0, 0, 0, 0, 0, List.of(), List.of(), 0, 0);
    }

    private Map<String, ProductReadModel> hydratePublicByIds(Collection<String> ids) {
        if (ids == null || ids.isEmpty()) {
            return Map.of();
        }
        List<ProductReadModel> rows = catalogQuery.publicByIds(new ArrayList<>(ids));
        if (rows == null || rows.isEmpty()) {
            return Map.of();
        }
        Map<String, ProductReadModel> hydrated = new HashMap<>(rows.size() * 2);
        for (ProductReadModel item : rows) {
            if (item != null && item.product() != null) {
                hydrated.putIfAbsent(item.product().getId(), item);
            }
        }
        return hydrated;
    }

    private List<ProductReadModel> projectOrdered(List<String> ids, Map<String, ProductReadModel> hydrated) {
        if (ids == null || ids.isEmpty() || hydrated.isEmpty()) {
            return List.of();
        }
        List<ProductReadModel> out = new ArrayList<>(ids.size());
        Set<String> seen = new HashSet<>();
        for (String id : ids) {
            if (id == null || id.isBlank() || !seen.add(id)) {
                continue;
            }
            ProductReadModel item = hydrated.get(id);
            if (item != null) {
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
            if (id == null || id.isBlank() || excludedIds.contains(id) || !seen.add(id)) {
                continue;
            }
            ProductReadModel item = hydrated.get(id);
            if (DiscoveryRankingPolicy.isSellable(item)) {
                out.add(item);
            }
        }
        return List.copyOf(out);
    }

    private List<ProductReadModel> filterSellableUnique(List<ProductReadModel> rows, Set<String> excludedIds, int limit) {
        if (rows == null || rows.isEmpty() || limit <= 0) {
            return List.of();
        }
        List<ProductReadModel> out = new ArrayList<>(Math.min(limit, rows.size()));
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
            if (out.size() >= limit) {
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

    private static <T> List<T> safeList(List<T> items) {
        return items == null ? List.of() : items;
    }

    private static <T> List<T> limitList(List<T> items, int limit) {
        if (items == null || items.isEmpty() || limit <= 0) {
            return List.of();
        }
        return items.size() <= limit ? List.copyOf(items) : List.copyOf(items.subList(0, limit));
    }
}
