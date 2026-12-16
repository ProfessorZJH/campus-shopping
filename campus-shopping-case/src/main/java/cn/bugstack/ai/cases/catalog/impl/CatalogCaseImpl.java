package cn.bugstack.ai.cases.catalog.impl;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.cases.catalog.ICatalogCase;
import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.domain.catalog.adapter.repository.IProductImageRepository;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductCreateCommandEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuSpecAttributesVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 跨领域商品写用例；商品和新规格的库存初始化在同一事务内完成。 */
@Service
public class CatalogCaseImpl implements ICatalogCase {

    private static final Logger log = LoggerFactory.getLogger(CatalogCaseImpl.class);

    private final ICatalogService catalog;
    private final IInventoryService inventory;
    private final IMerchantService merchants;
    private final IAccessService access;
    private final IProductImageRepository images;
    private final ApplicationEventPublisher eventPublisher;
    private final IVectorSyncRepository vectorSync;

    public CatalogCaseImpl(
        ICatalogService catalog,
        IInventoryService inventory,
        IMerchantService merchants,
        IAccessService access,
        IProductImageRepository images
    ) {
        this(catalog, inventory, merchants, access, images, null, null);
    }

    public CatalogCaseImpl(
        ICatalogService catalog,
        IInventoryService inventory,
        IMerchantService merchants,
        IAccessService access,
        IProductImageRepository images,
        @Nullable ApplicationEventPublisher eventPublisher
    ) {
        this(catalog, inventory, merchants, access, images, eventPublisher, null);
    }

    @Autowired
    public CatalogCaseImpl(
        ICatalogService catalog,
        IInventoryService inventory,
        IMerchantService merchants,
        IAccessService access,
        IProductImageRepository images,
        @Nullable ApplicationEventPublisher eventPublisher,
        @Nullable IVectorSyncRepository vectorSync
    ) {
        this.catalog = catalog;
        this.inventory = inventory;
        this.merchants = merchants;
        this.access = access;
        this.images = images;
        this.eventPublisher = eventPublisher;
        this.vectorSync = vectorSync;
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public ProductReadModel createProduct(String actor, String merchant, ProductCreateCommandEntity command) {
        access.requirePermission(actor, merchant, "product.write");
        MerchantVO owner = merchants.requireActiveForNewTrade(merchant);
        ProductAggregate product = catalog.create(merchant, owner.storeId(), command);
        // 统一按 skuId 升序初始化并加锁库存行，遵守全库库存锁顺序契约。
        List<String> orderedSkuIds = product
            .getSkus()
            .stream()
            .map(sku -> sku.id())
            .sorted(Comparator.naturalOrder())
            .toList();
        for (String skuId : orderedSkuIds) inventory.initialize(product.getMerchantId(), owner.storeId(), skuId);
        // 新建库存已知为零；复用事务内取得的商户，提交后不再为响应额外查库。
        Map<String, StockVO> stocks = product
            .getSkus()
            .stream()
            .collect(java.util.stream.Collectors.toMap(sku -> sku.id(), sku -> new StockVO(product.getMerchantId(), owner.storeId(), sku.id(), 0, 0, 0)));
        ProductReadModel readModel = ProductReadModel.from(product, owner.name(), owner.storeName(), owner.location(), stocks, images.findAll(product.getId()));
        syncProductVectorInTransaction(product, owner);
        publishCatalogChanged(product.getId(), "PRODUCT_CREATED");
        return readModel;
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public ProductReadModel addSkuToProduct(String actor, String merchant, String productId, String spec, long price) {
        return addSkuToProduct(actor, merchant, productId, spec, price, SkuSpecAttributesVO.empty());
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public ProductReadModel addSkuToProduct(String actor, String merchant, String productId, String spec, long price, SkuSpecAttributesVO specAttributes) {
        access.requirePermission(actor, merchant, "product.write");
        MerchantVO owner = merchants.requireActiveForNewTrade(merchant);
        ProductAggregate product =
            specAttributes == null || specAttributes.isEmpty()
                ? catalog.addSku(merchant, productId, spec, price)
                : catalog.addSku(merchant, productId, spec, price, specAttributes);
        List<String> orderedSkuIds = product
            .getSkus()
            .stream()
            .map(sku -> sku.id())
            .sorted(Comparator.naturalOrder())
            .toList();
        for (String skuId : orderedSkuIds) inventory.initialize(product.getMerchantId(), owner.storeId(), skuId);
        Map<String, StockVO> stocks = inventory
            .stocksForProductWrite(orderedSkuIds)
            .stream()
            .collect(java.util.stream.Collectors.toMap(StockVO::skuId, stock -> stock));
        // 商品行已锁定；图片需当前读，不能将旧事务快照混入写操作响应。
        ProductReadModel readModel = ProductReadModel.from(
            product,
            owner.name(),
            owner.storeName(),
            owner.location(),
            stocks,
            images.findAllForUpdate(product.getId())
        );
        syncProductVectorInTransaction(product, owner);
        publishCatalogChanged(product.getId(), "SKU_CREATED");
        return readModel;
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public void changeSkuStatus(String actor, String merchant, String product, String sku, boolean active, long version) {
        access.requirePermission(actor, merchant, "product.write");
        if (active) merchants.requireActiveForNewTrade(merchant);
        catalog.changeSkuStatus(merchant, product, sku, active, version);
        syncProductVectorById(product, merchant);
        publishCatalogChanged(product, "SKU_STATUS_CHANGED");
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public void changeSkuPrice(String actor, String merchant, String product, String sku, long price, long version) {
        access.requirePermission(actor, merchant, "product.write");
        MerchantVO owner = merchants.requireActiveForNewTrade(merchant);
        catalog.changePrice(merchant, product, sku, price, version);
        syncProductVectorInTransaction(catalog.find(product), owner);
        publishCatalogChanged(product, "SKU_PRICE_CHANGED");
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public void editProduct(
        String actor,
        String merchant,
        String product,
        String title,
        String desc,
        String category,
        String image,
        java.util.List<String> imageUrls,
        long version
    ) {
        editProduct(actor, merchant, product, title, desc, category, image, imageUrls, null, version);
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public void editProduct(
        String actor,
        String merchant,
        String product,
        String title,
        String desc,
        String category,
        String image,
        java.util.List<String> imageUrls,
        @Nullable ProductAttributesVO attributes,
        long version
    ) {
        access.requirePermission(actor, merchant, "product.write");
        MerchantVO owner = merchants.requireActiveForNewTrade(merchant);
        if (attributes == null) {
            catalog.edit(merchant, product, title, desc, category, image, imageUrls, version);
        } else {
            catalog.edit(merchant, product, title, desc, category, image, imageUrls, attributes, version);
        }
        syncProductVectorInTransaction(catalog.find(product), owner);
        publishCatalogChanged(product, "PRODUCT_UPDATED");
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public void setProductPublished(String actor, String merchant, String product, boolean published) {
        access.requirePermission(actor, merchant, "product.write");
        MerchantVO owner = published ? merchants.requireActiveForNewTrade(merchant) : merchants.find(merchant);
        catalog.publish(merchant, product, published);
        syncProductVectorInTransaction(catalog.find(product), owner);
        publishCatalogChanged(product, published ? "PRODUCT_PUBLISHED" : "PRODUCT_UNPUBLISHED");
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public void forceUnpublishProduct(String actor, String product) {
        access.requireAdmin(actor);
        catalog.forceUnpublish(product);
        String cleanProductId = product == null ? "" : product.strip();
        access.audit(actor, "PRODUCT_FORCE_UNPUBLISH", cleanProductId, null, "平台下架商品");
        syncProductVectorById(cleanProductId, null);
        publishCatalogChanged(cleanProductId, "PRODUCT_FORCE_UNPUBLISHED");
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public void replenishStock(String actor, String merchant, String sku, int quantity, String key) {
        access.requirePermission(actor, merchant, "stock.replenish");
        MerchantVO owner = merchants.requireActiveForNewTrade(merchant);
        require(sku != null, ResponseCode.ILLEGAL_PARAMETER);
        SkuOfferVO offer = catalog.offersForUpdate(List.of(sku)).get(0);
        String ownerId = owner.id() == null ? merchant : owner.id();
        require(offer.merchantId().equals(ownerId) && offer.storeId().equals(owner.storeId()), ResponseCode.AUTH_FORBIDDEN);
        inventory.replenish(ownerId, owner.storeId(), offer.skuId(), quantity, key);
    }

    @Override
    public String uploadProductImage(String actor, String merchant, byte[] bytes) {
        access.requirePermission(actor, merchant, "product.write");
        MerchantVO owner = merchants.find(merchant);
        require(owner != null, ResponseCode.NOT_FOUND);
        require("ACTIVE".equals(owner.status()), ResponseCode.MERCHANT_SUSPENDED);
        return catalog.storeImage(merchant, bytes);
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public void upsertCategory(String actor, String code, String name, boolean active) {
        access.requireAdmin(actor);
        catalog.category(code, name, active);
        access.audit(actor, "CATEGORY_CHANGED", code == null ? "" : code.strip(), null, "维护平台商品类目");
    }

    private void syncProductVectorById(String productId, @Nullable String fallbackMerchantId) {
        if (vectorSync == null || productId == null || productId.isBlank()) return;
        ProductAggregate loaded = catalog.find(productId.strip());
        if (loaded == null) return;
        String merchantId = loaded.getMerchantId() != null ? loaded.getMerchantId() : fallbackMerchantId;
        MerchantVO owner = merchantId == null || merchantId.isBlank() ? null : merchants.find(merchantId);
        syncProductVectorInTransaction(loaded, owner);
    }

    private void syncProductVectorInTransaction(@Nullable ProductAggregate product, @Nullable MerchantVO owner) {
        if (vectorSync == null || product == null) return;
        boolean merchantActive = owner != null && "ACTIVE".equals(owner.status());
        ProductVectorMutationSupport.recordProductMutation(vectorSync, eventPublisher, product, merchantActive);
    }

    /** 写操作完成后在事务内发布变更事件；监听端仅在提交后处理，且任何通知异常不得回滚主交易事务。 */
    private void publishCatalogChanged(String productId, String reason) {
        if (eventPublisher == null || productId == null || productId.isBlank()) {
            return;
        }
        try {
            eventPublisher.publishEvent(new ProductCatalogChangedEvent(productId.strip(), reason));
        } catch (RuntimeException error) {
            log.warn("catalog_change_event_publish_failed diagnostic={}", FailureDiagnostics.describe(error));
        }
    }
}
