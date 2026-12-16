package cn.bugstack.ai.domain.catalog.model.valobj;

/** 实时可售报价快照，包含商品/SKU 类型安全状态与结构化属性，不包含可变库存真值。 */
public record SkuOfferVO(
    String skuId,
    String productId,
    String merchantId,
    String storeId,
    String title,
    String specKey,
    long priceCent,
    long version,
    String productStatus,
    String skuStatus,
    String imageUrl,
    String description,
    String categoryCode,
    ProductAttributesVO productAttributes,
    SkuSpecAttributesVO skuSpecAttributes
) {
    public SkuOfferVO(
        String skuId,
        String productId,
        String merchantId,
        String storeId,
        String title,
        String specKey,
        long priceCent,
        long version,
        String productStatus,
        String skuStatus,
        String imageUrl,
        String description,
        String categoryCode
    ) {
        this(
            skuId,
            productId,
            merchantId,
            storeId,
            title,
            specKey,
            priceCent,
            version,
            productStatus,
            skuStatus,
            imageUrl,
            description,
            categoryCode,
            ProductAttributesVO.empty(),
            SkuSpecAttributesVO.empty()
        );
    }

    public SkuOfferVO(
        String skuId,
        String productId,
        String merchantId,
        String storeId,
        String title,
        String specKey,
        long priceCent,
        long version,
        String productStatus,
        String skuStatus,
        String imageUrl,
        String description
    ) {
        this(skuId, productId, merchantId, storeId, title, specKey, priceCent, version, productStatus, skuStatus, imageUrl, description, "");
    }

    public SkuOfferVO {
        ProductStatusEnumVO.fromCode(productStatus);
        SkuStatusEnumVO.fromCode(skuStatus);
        productAttributes = ProductAttributesVO.nonNull(productAttributes);
        skuSpecAttributes = SkuSpecAttributesVO.nonNull(skuSpecAttributes);
    }

    public ProductStatusEnumVO productStatusEnum() {
        return ProductStatusEnumVO.fromCode(productStatus);
    }

    public SkuStatusEnumVO skuStatusEnum() {
        return SkuStatusEnumVO.fromCode(skuStatus);
    }
}
