package cn.bugstack.ai.domain.catalog.model.aggregate;

import static cn.bugstack.ai.types.common.Checks.optional;
import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductImageRef;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductStatusEnumVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuStatusEnumVO;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** 商品聚合统一约束规格唯一、售价和发布状态；历史 SKU 不物理删除。 */
public final class ProductAggregate {

    public static final long MIN_PRICE_CENT = 1L;
    /** 单价上限 100 万元（分），乘以单品最大购买量 99 与最大明细数 20 绝不溢出 long。 */
    public static final long MAX_PRICE_CENT = 100_000_000L;
    public static final int MAX_SKU_COUNT = 20;

    private final String id, merchantId, storeId;
    private String title, description, categoryCode, imageUrl;
    private ProductAttributesVO attributes;
    private ProductStatusEnumVO status;
    private final long version;
    private final Instant createdAt;
    private final List<ProductSkuEntity> skus;

    public ProductAggregate(
        String id,
        String merchantId,
        String storeId,
        String title,
        String description,
        String categoryCode,
        String imageUrl,
        String status,
        long version,
        List<ProductSkuEntity> skus
    ) {
        this(id, merchantId, storeId, title, description, categoryCode, imageUrl, status, version, skus, ProductAttributesVO.empty(), null);
    }

    public ProductAggregate(
        String id,
        String merchantId,
        String storeId,
        String title,
        String description,
        String categoryCode,
        String imageUrl,
        String status,
        long version,
        List<ProductSkuEntity> skus,
        ProductAttributesVO attributes
    ) {
        this(id, merchantId, storeId, title, description, categoryCode, imageUrl, status, version, skus, attributes, null);
    }

    public ProductAggregate(
        String id,
        String merchantId,
        String storeId,
        String title,
        String description,
        String categoryCode,
        String imageUrl,
        String status,
        long version,
        List<ProductSkuEntity> skus,
        ProductAttributesVO attributes,
        Instant createdAt
    ) {
        this.id = cleanText(id, "商品ID", 36);
        this.merchantId = cleanText(merchantId, "商户ID", 36);
        this.storeId = cleanText(storeId, "门店ID", 36);
        this.title = cleanText(title, "商品名称", 100);
        this.description = cleanOptional(description, 5000);
        this.categoryCode = cleanText(categoryCode, "类别", 32);
        this.imageUrl = cleanImageUrl(imageUrl);
        this.attributes = ProductAttributesVO.nonNull(attributes);
        require(version >= 0, ResponseCode.STATE_CONFLICT);
        this.status = ProductStatusEnumVO.fromCode(status);
        this.version = version;
        this.createdAt = createdAt;
        this.skus = new ArrayList<>();
        if (skus != null) for (ProductSkuEntity sku : skus) addSku(sku);
    }

    public void requireOwner(String merchant) {
        require(merchantId.equals(merchant), ResponseCode.AUTH_FORBIDDEN);
    }

    public void addSku(ProductSkuEntity sku) {
        require(sku != null && skus.size() < MAX_SKU_COUNT, ResponseCode.ILLEGAL_PARAMETER);
        String cleanSkuId = cleanText(sku.id(), "SKU", 64);
        require(sku.version() >= 0, ResponseCode.STATE_CONFLICT);
        validatePrice(sku.priceCent());
        String key = cleanText(sku.specKey(), "规格", 100);
        String normalizedKey = normalizeSpecKey(key);
        require(!normalizedKey.isEmpty(), ResponseCode.ILLEGAL_PARAMETER);
        require(skus.stream().noneMatch(s -> s.id().equals(cleanSkuId) || normalizeSpecKey(s.specKey()).equals(normalizedKey)), ResponseCode.SKU_DUPLICATE);
        skus.add(new ProductSkuEntity(cleanSkuId, key, sku.priceCent(), sku.status(), sku.version(), sku.specAttributes()));
    }

    public void changePrice(String skuId, long price, long expectedVersion) {
        require(expectedVersion >= 0, ResponseCode.ILLEGAL_PARAMETER);
        String cleanSkuId = cleanText(skuId, "SKU", 64);
        validatePrice(price);
        require(version == expectedVersion, ResponseCode.STATE_CONFLICT);
        for (int i = 0; i < skus.size(); i++) {
            ProductSkuEntity s = skus.get(i);
            if (s.id().equals(cleanSkuId)) {
                skus.set(i, new ProductSkuEntity(s.id(), s.specKey(), price, s.status(), s.version() + 1, s.specAttributes()));
                return;
            }
        }
        throw new cn.bugstack.ai.types.exception.AppException(ResponseCode.NOT_FOUND);
    }

    public boolean changeSkuStatus(String skuId, boolean active, long expectedVersion) {
        require(expectedVersion >= 0, ResponseCode.ILLEGAL_PARAMETER);
        String cleanSkuId = cleanText(skuId, "SKU", 64);
        SkuStatusEnumVO target = active ? SkuStatusEnumVO.ACTIVE : SkuStatusEnumVO.INACTIVE;
        for (int i = 0; i < skus.size(); i++) {
            ProductSkuEntity sku = skus.get(i);
            if (!sku.id().equals(cleanSkuId)) continue;
            // 同目标重放不更新商品或 SKU 版本；不同目标必须匹配当前聚合版本。
            if (sku.state() == target) return false;
            require(version == expectedVersion, ResponseCode.STATE_CONFLICT);
            require(
                active ||
                    status != ProductStatusEnumVO.PUBLISHED ||
                    skus
                        .stream()
                        .filter(s -> s.state() == SkuStatusEnumVO.ACTIVE)
                        .count() > 1,
                ResponseCode.PRODUCT_UNAVAILABLE
            );
            skus.set(i, new ProductSkuEntity(sku.id(), sku.specKey(), sku.priceCent(), target.getCode(), sku.version() + 1, sku.specAttributes()));
            return true;
        }
        throw new cn.bugstack.ai.types.exception.AppException(ResponseCode.NOT_FOUND);
    }

    public void changeInfo(String title, String desc, String category, String image, long expected) {
        changeInfo(title, desc, category, image, null, expected);
    }

    public void changeInfo(String title, String desc, String category, String image, ProductAttributesVO nextAttributes, long expected) {
        require(expected >= 0, ResponseCode.ILLEGAL_PARAMETER);
        String checkedTitle = cleanText(title, "商品名称", 100);
        String checkedDescription = cleanOptional(desc, 5000);
        String checkedCategory = cleanText(category, "类别", 32);
        String checkedImage = cleanImageUrl(image);
        require(expected == version, ResponseCode.STATE_CONFLICT);
        // 聚合校验失败时保留原状态；不依赖数据库回滚来修复内存中的半更新。
        this.title = checkedTitle;
        this.description = checkedDescription;
        this.categoryCode = checkedCategory;
        this.imageUrl = checkedImage;
        if (nextAttributes != null) {
            this.attributes = nextAttributes;
        }
    }

    public void publish() {
        require(skus.stream().anyMatch(s -> s.state() == SkuStatusEnumVO.ACTIVE), ResponseCode.PRODUCT_UNAVAILABLE);
        status = ProductStatusEnumVO.PUBLISHED;
    }

    public void unpublish() {
        status = ProductStatusEnumVO.UNPUBLISHED;
    }

    public static void validatePrice(long p) {
        require(p >= MIN_PRICE_CENT && p <= MAX_PRICE_CENT, ResponseCode.ILLEGAL_PARAMETER);
    }

    private static String normalizeSpecKey(String specKey) {
        return specKey.replaceAll("[\\s\\p{Z}]+", " ").strip().toLowerCase(Locale.ROOT);
    }

    private static String cleanImageUrl(String value) {
        if (value == null) return "";
        require(!hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        if (value.isBlank()) return "";
        require(ProductImageRef.accepts(value), ResponseCode.ILLEGAL_PARAMETER);
        return value;
    }

    private static String cleanText(String value, String field, int max) {
        require(value != null && !hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, max);
    }

    private static String cleanOptional(String value, int max) {
        if (value == null) return "";
        require(!hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return optional(value, max);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    public String getId() {
        return id;
    }

    public String getMerchantId() {
        return merchantId;
    }

    public String getStoreId() {
        return storeId;
    }

    public String getTitle() {
        return title;
    }

    public String getDescription() {
        return description;
    }

    public String getCategoryCode() {
        return categoryCode;
    }

    public String getImageUrl() {
        return imageUrl;
    }

    public String getStatus() {
        return status.getCode();
    }

    public ProductStatusEnumVO state() {
        return status;
    }

    public long getVersion() {
        return version;
    }

    public List<ProductSkuEntity> getSkus() {
        return List.copyOf(skus);
    }

    public ProductAttributesVO getAttributes() {
        return attributes;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }
}
