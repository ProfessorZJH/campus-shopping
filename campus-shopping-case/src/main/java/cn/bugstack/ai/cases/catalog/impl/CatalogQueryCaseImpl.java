package cn.bugstack.ai.cases.catalog.impl;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.model.ProductPage;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.cases.catalog.model.StockPage;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.CategoryVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockMovementVO;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 每页批量读取商户与库存；同一个只读事务保持商品、库存和总数的一致快照。 */
@Service
@Transactional(readOnly = true)
public class CatalogQueryCaseImpl implements ICatalogQueryCase {

    private final ICatalogReadService catalogService;
    private final IInventoryService inventoryService;
    private final IMerchantService merchantService;
    private final IAccessService access;
    private final cn.bugstack.ai.domain.catalog.adapter.repository.IProductImageRepository images;

    @Autowired
    public CatalogQueryCaseImpl(
        ICatalogReadService catalogService,
        IInventoryService inventoryService,
        IMerchantService merchantService,
        IAccessService access,
        cn.bugstack.ai.domain.catalog.adapter.repository.IProductImageRepository images
    ) {
        this.catalogService = catalogService;
        this.inventoryService = inventoryService;
        this.merchantService = merchantService;
        this.access = access;
        this.images = java.util.Objects.requireNonNull(images);
    }

    @Override
    public List<ProductReadModel> publicProducts(String merchant, String query, String category, Long minPriceCent, Long maxPriceCent, int page, int size) {
        return views(catalogService.search(merchant, query, category, true, page, size, minPriceCent, maxPriceCent));
    }

    @Override
    public List<ProductReadModel> publicProductsSorted(
        String merchant,
        String query,
        String category,
        Long minPriceCent,
        Long maxPriceCent,
        int page,
        int size,
        String sort
    ) {
        return views(catalogService.searchSorted(merchant, query, category, true, page, size, sort, minPriceCent, maxPriceCent));
    }

    @Override
    public ProductPage publicPage(String merchant, String query, String category, Long minPriceCent, Long maxPriceCent, int page, int size, String sort) {
        List<ProductReadModel> items = views(catalogService.searchSorted(merchant, query, category, true, page, size, sort, minPriceCent, maxPriceCent));
        return new ProductPage(items, catalogService.count(merchant, query, category, true, minPriceCent, maxPriceCent));
    }

    @Override
    public ProductReadModel detail(String product) {
        ProductAggregate found = catalogService.findForDisplay(product);
        MerchantVO merchant = merchantService.find(found.getMerchantId());
        require("PUBLISHED".equals(found.getStatus()) && "ACTIVE".equals(merchant.status()), ResponseCode.PRODUCT_UNAVAILABLE);
        return views(List.of(found), Map.of(merchant.id(), merchant)).get(0);
    }

    @Override
    public List<ProductReadModel> publicByIds(List<String> ids) {
        if (ids == null || ids.isEmpty()) return List.of();
        List<String> ordered = ids
            .stream()
            .filter(id -> id != null && !id.isBlank())
            .distinct()
            .limit(100)
            .toList();
        if (ordered.isEmpty()) return List.of();
        Map<String, ProductReadModel> byId = views(catalogService.publicByIds(ordered))
            .stream()
            .collect(Collectors.toMap(m -> m.product().getId(), m -> m, (a, b) -> a));
        return ordered.stream().map(byId::get).filter(java.util.Objects::nonNull).toList();
    }

    @Override
    public List<ProductReadModel> managedProducts(String actor, String merchant, int page, int size) {
        access.requirePermission(actor, merchant, "product.read");
        return views(catalogService.search(merchant, "", null, false, page, size));
    }

    @Override
    public ProductPage managedPage(String actor, String merchant, String query, String category, String status, int page, int size, String sort) {
        access.requirePermission(actor, merchant, "product.read");
        List<ProductReadModel> items = views(catalogService.searchManagedSorted(merchant, query, category, status, page, size, sort));
        return new ProductPage(items, catalogService.countManaged(merchant, query, category, status));
    }

    @Override
    public List<ProductReadModel> adminProducts(String actor, String merchant, String query, int page, int size) {
        access.requireAdmin(actor);
        return views(catalogService.search(merchant, query, null, false, page, size));
    }

    @Override
    public ProductPage adminPage(String actor, String merchant, String query, int page, int size) {
        access.requireAdmin(actor);
        List<ProductReadModel> items = views(catalogService.search(merchant, query, null, false, page, size));
        return new ProductPage(items, catalogService.count(merchant, query, null, false));
    }

    @Override
    public List<CategoryVO> categories() {
        return catalogService.categories();
    }

    @Override
    public StockPage stockPage(String actor, String merchant, int page, int size, String query, Integer availableBelow) {
        access.requirePermission(actor, merchant, "stock.read");
        List<StockVO> stocks =
            availableBelow == null ? inventoryService.list(merchant, page, size, query) : inventoryService.list(merchant, page, size, query, availableBelow);
        Map<String, SkuOfferVO> offers = stockOffers(merchant, stocks.stream().map(StockVO::skuId).toList());
        long total = availableBelow == null ? inventoryService.countStocks(merchant, query) : inventoryService.countStocks(merchant, query, availableBelow);
        return new StockPage(stocks, offers, total);
    }

    @Override
    public StockPage stockPage(String actor, String merchant, int page, int size, String query) {
        return stockPage(actor, merchant, page, size, query, null);
    }

    @Override
    public List<StockVO> stockRows(String actor, String merchant, int page, int size) {
        access.requirePermission(actor, merchant, "stock.read");
        return inventoryService.list(merchant, page, size, "");
    }

    @Override
    public List<StockMovementVO> stockMovements(String actor, String merchant, int page, int size, String query) {
        access.requirePermission(actor, merchant, "stock.read");
        return inventoryService.movements(merchant, page, size, query);
    }

    @Override
    public List<StockMovementVO> stockMovements(String actor, String merchant, int page, int size) {
        return stockMovements(actor, merchant, page, size, "");
    }

    @Override
    public long countStockMovements(String actor, String merchant, String query) {
        access.requirePermission(actor, merchant, "stock.read");
        return inventoryService.countMovements(merchant, query);
    }

    @Override
    public long countStockMovements(String actor, String merchant) {
        return countStockMovements(actor, merchant, "");
    }

    private Map<String, SkuOfferVO> stockOffers(String merchant, List<String> skuIds) {
        if (skuIds.isEmpty()) return Map.of();
        return catalogService
            .offers(skuIds)
            .stream()
            .filter(offer -> merchant.equals(offer.merchantId()))
            .collect(Collectors.toMap(SkuOfferVO::skuId, offer -> offer));
    }

    private List<ProductReadModel> views(List<ProductAggregate> products) {
        return views(products, null);
    }

    private List<ProductReadModel> views(List<ProductAggregate> products, Map<String, MerchantVO> preloadedMerchants) {
        if (products.isEmpty()) return List.of();
        List<String> skuIds = products
            .stream()
            .flatMap(product -> product.getSkus().stream())
            .map(ProductSkuEntity::id)
            .distinct()
            .toList();
        Map<String, StockVO> stocks = new HashMap<>();
        // 每页最多 100 件、每件 20 个 SKU；批次上限与库存查询能力保持一致。
        for (int start = 0; start < skuIds.size(); start += 500) {
            inventoryService.stocks(skuIds.subList(start, Math.min(start + 500, skuIds.size()))).forEach(stock -> stocks.put(stock.skuId(), stock));
        }
        Map<String, MerchantVO> merchants =
            preloadedMerchants != null
                ? preloadedMerchants
                : merchantService
                      .findAll(products.stream().map(ProductAggregate::getMerchantId).distinct().toList())
                      .stream()
                      .collect(Collectors.toMap(MerchantVO::id, merchant -> merchant));
        Map<String, java.util.List<cn.bugstack.ai.domain.catalog.model.valobj.ProductImageVO>> imageMap = images.findAll(
            products.stream().map(ProductAggregate::getId).toList()
        );
        return products
            .stream()
            .map(product -> {
                MerchantVO merchant = merchants.get(product.getMerchantId());
                if (merchant == null) throw new IllegalStateException("商品所属商户丢失");
                return ProductReadModel.from(
                    product,
                    merchant.name(),
                    merchant.storeName(),
                    merchant.location(),
                    stocks,
                    imageMap.getOrDefault(product.getId(), java.util.List.of())
                );
            })
            .toList();
    }
}
