package cn.bugstack.ai.domain.shoppingai.model.agent;

import static cn.bugstack.ai.types.common.Checks.optional;
import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.types.enums.ResponseCode;

/** 经 Java/MySQL 实时复验后的公开在售 SKU 比价行。 */
public record AgentCompareOfferItemVO(
    String productId,
    String skuId,
    String title,
    String specKey,
    long priceCent,
    long priceVersion,
    long availableQuantity,
    String merchantId,
    String merchantName,
    String storeId,
    String storeName,
    String storeLocation,
    boolean factVerified
) {
    public AgentCompareOfferItemVO {
        productId = text(productId, "商品编号", 64);
        skuId = text(skuId, "规格编号", 64);
        title = text(title, "商品标题", 200);
        specKey = text(specKey, "规格名称", 100);
        require(priceCent > 0 && priceVersion >= 0 && availableQuantity > 0, ResponseCode.PRODUCT_UNAVAILABLE);
        merchantId = text(merchantId, "商户编号", 64);
        merchantName = text(merchantName, "商户名称", 200);
        storeId = text(storeId, "门店编号", 64);
        storeName = text(storeName, "门店名称", 200);
        storeLocation = optional(storeLocation, 200);
        require(factVerified, ResponseCode.STATE_CONFLICT);
    }
}
