package cn.bugstack.ai.domain.catalog.model.entity;

import cn.bugstack.ai.domain.catalog.model.valobj.SkuSpecAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuStatusEnumVO;

/** 商品聚合内的 SKU 实体快照。 */
public record ProductSkuEntity(String id, String specKey, long priceCent, String status, long version, SkuSpecAttributesVO specAttributes) {
    public ProductSkuEntity(String id, String specKey, long priceCent, String status, long version) {
        this(id, specKey, priceCent, status, version, SkuSpecAttributesVO.empty());
    }

    public ProductSkuEntity {
        SkuStatusEnumVO.fromCode(status);
        specAttributes = SkuSpecAttributesVO.nonNull(specAttributes);
    }

    public SkuStatusEnumVO state() {
        return SkuStatusEnumVO.fromCode(status);
    }
}
