package cn.bugstack.ai.cases.catalog.impl;

import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.IDiscoveryCase;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.model.valobj.RedisTelemetryVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import java.util.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 发现页榜单、ItemCF 共购推荐、收藏夹与管理员 Redis 遥测编排。 */
@Service
public class DiscoveryCaseImpl implements IDiscoveryCase {

    private final ICatalogReadService catalogService;
    private final ICatalogQueryCase catalogQuery;
    private final IUserAccountService accounts;
    private final IAccessService access;

    @Autowired(required = false)
    private ICampusRedisPort redisHub;

    public DiscoveryCaseImpl(ICatalogReadService catalogService, ICatalogQueryCase catalogQuery, IUserAccountService accounts, IAccessService access) {
        this.catalogService = catalogService;
        this.catalogQuery = catalogQuery;
        this.accounts = accounts;
        this.access = access;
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
        List<String> hotKeywords = redisHub == null ? List.of() : redisHub.topHotKeywords(10);
        List<String> hotIds = catalogService.hotProductIds();
        List<String> favoriteIds = actorOrNull == null ? List.of() : catalogService.favoriteProductIds(actorOrNull, 100);
        List<String> recentIds = actorOrNull == null || redisHub == null ? List.of() : redisHub.recentFootprintProductIds(actorOrNull, 8);
        List<String> recommendedIds = catalogService.homeRecommendationIds(actorOrNull, recentIds);

        // 合并去重后一次性批量水化商品、SKU、库存、商户与图片，避免首页重复 3 次批量查库。
        LinkedHashSet<String> allIds = new LinkedHashSet<>();
        if (hotIds != null) allIds.addAll(hotIds);
        if (recentIds != null) allIds.addAll(recentIds);
        if (recommendedIds != null) allIds.addAll(recommendedIds);
        Map<String, ProductReadModel> hydrated = new HashMap<>();
        if (!allIds.isEmpty()) {
            for (ProductReadModel item : catalogQuery.publicByIds(new ArrayList<>(allIds))) {
                hydrated.putIfAbsent(item.product().getId(), item);
            }
        }
        List<ProductReadModel> hotProducts = projectOrdered(hotIds, hydrated);
        List<ProductReadModel> recentProducts = projectOrdered(recentIds, hydrated);
        List<ProductReadModel> recommended = projectOrdered(recommendedIds, hydrated);
        return new DiscoveryHomeSnapshot(hotKeywords, hotProducts, recommended, recentProducts, favoriteIds);
    }

    private List<ProductReadModel> projectOrdered(List<String> ids, Map<String, ProductReadModel> hydrated) {
        if (ids == null || ids.isEmpty() || hydrated.isEmpty()) return List.of();
        List<ProductReadModel> out = new ArrayList<>(ids.size());
        Set<String> seen = new HashSet<>();
        for (String id : ids) {
            if (id == null || id.isBlank() || !seen.add(id)) continue;
            ProductReadModel item = hydrated.get(id);
            if (item != null) out.add(item);
        }
        return List.copyOf(out);
    }

    @Override
    @Transactional(readOnly = true)
    public ProductRecommendationsSnapshot recommendations(String productId) {
        ProductReadModel target = catalogQuery.detail(productId);
        List<String> coIds =
            redisHub == null
                ? List.of()
                : redisHub
                      .coPurchasedProductIds(productId, 8)
                      .stream()
                      .filter(id -> !productId.equals(id))
                      .limit(6)
                      .toList();
        List<ProductReadModel> boughtTogether = catalogQuery.publicByIds(coIds);
        List<ProductReadModel> sameStoreHot = catalogQuery
            .publicProductsSorted(target.product().getMerchantId(), "", null, null, null, 1, 7, "SALES_DESC")
            .stream()
            .filter(p -> !productId.equals(p.product().getId()))
            .limit(6)
            .toList();
        return new ProductRecommendationsSnapshot(boughtTogether, sameStoreHot);
    }

    @Override
    public RedisTelemetryVO redisTelemetry(String actor) {
        access.requireAdmin(actor);
        return redisHub != null ? redisHub.telemetry() : new RedisTelemetryVO(false, false, false, "disabled", 0, 0, 0, 0, 0, List.of(), List.of(), 0, 0);
    }
}
