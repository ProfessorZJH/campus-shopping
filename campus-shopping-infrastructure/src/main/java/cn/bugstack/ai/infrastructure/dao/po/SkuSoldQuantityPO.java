package cn.bugstack.ai.infrastructure.dao.po;

import lombok.*;

/** 窗口期内按 SKU 聚合的有效销量只读投影。 */
@Data
@NoArgsConstructor
@AllArgsConstructor
public class SkuSoldQuantityPO {

    private String skuId;
    private Long soldQuantity;
}
