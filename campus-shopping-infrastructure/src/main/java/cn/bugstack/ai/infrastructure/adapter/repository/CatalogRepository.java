package cn.bugstack.ai.infrastructure.adapter.repository;

import cn.bugstack.ai.domain.catalog.adapter.repository.ICatalogRepository;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.*;
import cn.bugstack.ai.infrastructure.dao.ICatalogDao;
import cn.bugstack.ai.infrastructure.dao.po.*;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.util.*;
import org.springframework.stereotype.Repository;

/** 商品聚合与数据库 PO 映射。 */
@Repository
public class CatalogRepository implements ICatalogRepository {

    @Resource
    private ICatalogDao dao;

    @Resource
    private cn.bugstack.ai.infrastructure.redis.DisplayCache cache;

    public record ProductDisplay(String title, String description, String categoryCode, String imageUrl, Map<String, Object> attributes) {
        public ProductDisplay(String title, String description, String categoryCode, String imageUrl) {
            this(title, description, categoryCode, imageUrl, Map.of());
        }
    }

    public ProductAggregate findForDisplay(String id) {
        ProductPO facts = dao.productFacts(id);
        if (facts == null) return null;
        ProductDisplay display = cache.read(
            "product:" + id + ":" + facts.getVersion(),
            40,
            new com.fasterxml.jackson.core.type.TypeReference<ProductDisplay>() {},
            () -> {
                ProductPO p = dao.product(id, false);
                return p == null
                    ? null
                    : new ProductDisplay(
                          p.getTitle(),
                          p.getDescription(),
                          p.getCategoryCode(),
                          p.getImageUrl(),
                          ProductAttributesVO.nonNull(p.getAttributesJson()).toCanonicalMap()
                      );
            }
        );
        if (display == null) return null;
        facts.setTitle(display.title());
        facts.setDescription(display.description());
        facts.setCategoryCode(display.categoryCode());
        facts.setImageUrl(display.imageUrl());
        facts.setAttributesJson(ProductAttributesVO.fromDatabaseMap(display.attributes()));
        return aggregate(facts, dao.skus(List.of(id)));
    }

    public List<CategoryVO> displayCategories() {
        // 类目表规模小且没有版本号，直接读取事实源避免旧值晚回填。
        return categories();
    }

    public ProductAggregate find(String id, boolean lock) {
        ProductPO p = dao.product(id, lock);
        return p == null ? null : aggregate(p, lock ? dao.skusForUpdate(id) : dao.skus(List.of(id)));
    }

    public void insert(ProductAggregate p) {
        dao.insertProduct(po(p));
        for (ProductSkuEntity s : p.getSkus()) dao.insertSku(sku(p, s));
    }

    public void save(ProductAggregate p) {
        if (dao.saveProduct(po(p)) != 1) throw new AppException(ResponseCode.STATE_CONFLICT);
        cache.evictAfterCommit("product:" + p.getId() + ":" + p.getVersion());
        Set<String> old = new HashSet<>(dao.skusForUpdate(p.getId()).stream().map(SkuPO::getId).toList());
        for (ProductSkuEntity s : p.getSkus()) {
            if (old.contains(s.id())) dao.saveSku(sku(p, s));
            else dao.insertSku(sku(p, s));
        }
    }

    public List<SkuOfferVO> offers(List<String> ids, boolean lock) {
        if (ids.isEmpty()) return List.of();
        return (lock ? lockedOffers(ids) : dao.offers(ids))
            .stream()
            .map(p ->
                new SkuOfferVO(
                    p.getSkuId(),
                    p.getProductId(),
                    p.getMerchantId(),
                    p.getStoreId(),
                    p.getTitle(),
                    p.getSpecKey(),
                    p.getPriceCent(),
                    p.getVersion(),
                    p.getProductStatus(),
                    p.getSkuStatus(),
                    p.getImageUrl(),
                    p.getDescription(),
                    p.getCategoryCode(),
                    p.getAttributesJson(),
                    p.getSpecAttributesJson()
                )
            )
            .toList();
    }

    private List<OfferPO> lockedOffers(List<String> ids) {
        // SKU 归属创建后不变且不物理删除，普通投影只用于解析归属；交易事实必须来自下面的当前读。
        List<OfferPO> hints = dao.offers(ids);
        if (hints.size() != ids.stream().distinct().count()) throw new AppException(ResponseCode.PRODUCT_UNAVAILABLE);
        Map<String, ProductPO> products = new HashMap<>();
        for (String productId : hints.stream().map(OfferPO::getProductId).distinct().sorted().toList()) {
            ProductPO product = dao.product(productId, true);
            if (product == null) throw new AppException(ResponseCode.PRODUCT_UNAVAILABLE);
            products.put(productId, product);
        }
        // 所有 Product 已按序锁定，再逐个按 SKU ID 加锁；不依赖 JOIN 优化器或 ORDER BY 决定拿锁顺序。
        List<OfferPO> offers = new ArrayList<>();
        for (String id : ids.stream().distinct().sorted().toList()) {
            SkuPO sku = dao.skuForUpdate(id);
            if (sku == null) continue;
            ProductPO product = products.get(sku.getProductId());
            if (product == null) throw new AppException(ResponseCode.PRODUCT_UNAVAILABLE);
            offers.add(
                OfferPO.builder()
                    .skuId(sku.getId())
                    .productId(product.getId())
                    .merchantId(product.getMerchantId())
                    .storeId(product.getStoreId())
                    .title(product.getTitle())
                    .specKey(sku.getSpecKey())
                    .priceCent(sku.getPriceCent())
                    .version(product.getVersion())
                    .productStatus(product.getStatus())
                    .skuStatus(sku.getStatus())
                    .imageUrl(product.getImageUrl())
                    .description(product.getDescription())
                    .categoryCode(product.getCategoryCode())
                    .attributesJson(product.getAttributesJson())
                    .specAttributesJson(sku.getSpecAttributesJson())
                    .build()
            );
        }
        return offers;
    }

    public List<CategoryVO> categories() {
        return dao
            .categories()
            .stream()
            .map(p -> new CategoryVO(p.getCode(), p.getName(), p.getActive()))
            .toList();
    }

    public void category(String c, String n, boolean a) {
        dao.category(c, n, a);
    }

    @Override
    public void addFavorite(String userId, String productId) {
        dao.addFavorite(userId, productId);
    }

    @Override
    public void removeFavorite(String userId, String productId) {
        dao.removeFavorite(userId, productId);
    }

    @Override
    public List<String> favoriteProductIds(String userId, int limit) {
        return dao.favoriteProductIds(userId, Math.max(1, Math.min(limit, 100)));
    }

    @Override
    public boolean isFavorited(String userId, String productId) {
        return dao.isFavorited(userId, productId) > 0;
    }

    private ProductAggregate aggregate(ProductPO p, List<SkuPO> ss) {
        return new ProductAggregate(
            p.getId(),
            p.getMerchantId(),
            p.getStoreId(),
            p.getTitle(),
            p.getDescription(),
            p.getCategoryCode(),
            p.getImageUrl(),
            p.getStatus(),
            p.getVersion(),
            ss
                .stream()
                .map(s ->
                    new ProductSkuEntity(
                        s.getId(),
                        s.getSpecKey(),
                        s.getPriceCent(),
                        s.getStatus(),
                        s.getVersion(),
                        SkuSpecAttributesVO.nonNull(s.getSpecAttributesJson())
                    )
                )
                .toList(),
            ProductAttributesVO.nonNull(p.getAttributesJson()),
            p.getCreatedAt()
        );
    }

    private ProductPO po(ProductAggregate p) {
        return ProductPO.builder()
            .id(p.getId())
            .merchantId(p.getMerchantId())
            .storeId(p.getStoreId())
            .title(p.getTitle())
            .description(p.getDescription())
            .categoryCode(p.getCategoryCode())
            .imageUrl(p.getImageUrl())
            .status(p.getStatus())
            .version(p.getVersion())
            .createdAt(p.getCreatedAt())
            .attributesJson(p.getAttributes())
            .build();
    }

    private SkuPO sku(ProductAggregate p, ProductSkuEntity s) {
        return SkuPO.builder()
            .id(s.id())
            .productId(p.getId())
            .merchantId(p.getMerchantId())
            .storeId(p.getStoreId())
            .specKey(s.specKey())
            .priceCent(s.priceCent())
            .status(s.status())
            .version(s.version())
            .specAttributesJson(s.specAttributes())
            .build();
    }
}
