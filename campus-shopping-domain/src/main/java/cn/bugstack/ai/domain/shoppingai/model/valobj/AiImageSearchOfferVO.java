package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.List;

/** 供多模态以图搜商品排序使用的公开商品快照，不包含私有知识或交易写权限。 */
public record AiImageSearchOfferVO(
    String productId,
    String title,
    String categoryCode,
    String description,
    List<String> specs,
    long minPriceCent,
    long totalAvailable
) {}
