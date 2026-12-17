package cn.bugstack.ai.domain.catalog.model.entity;

import cn.bugstack.ai.domain.catalog.model.valobj.ProductAttributesVO;
import java.util.*;

/** 创建商品的领域命令，SKU ID 由服务端分配。 */
public record ProductCreateCommandEntity(
    String title,
    String description,
    String categoryCode,
    String imageUrl,
    List<ProductSkuEntity> skus,
    List<String> imageUrls,
    ProductAttributesVO attributes
) {
    public ProductCreateCommandEntity {
        attributes = ProductAttributesVO.nonNull(attributes);
    }

    public ProductCreateCommandEntity(
        String title,
        String description,
        String categoryCode,
        String imageUrl,
        List<ProductSkuEntity> skus,
        List<String> imageUrls
    ) {
        this(title, description, categoryCode, imageUrl, skus, imageUrls, ProductAttributesVO.empty());
    }

    public ProductCreateCommandEntity(String title, String description, String categoryCode, String imageUrl, List<ProductSkuEntity> skus) {
        this(
            title,
            description,
            categoryCode,
            imageUrl,
            skus,
            imageUrl == null || (imageUrl.isBlank() && imageUrl.chars().noneMatch(Character::isISOControl)) ? List.of() : List.of(imageUrl),
            ProductAttributesVO.empty()
        );
    }
}
