package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.List;

/** 远端多模态视觉识别与候选排序结果；仅返回候选商品编号，实时售价与库存由 Java 领域复验。 */
public record AiImageSearchVO(
    String mode,
    String recognizedName,
    String recognizedCategory,
    List<String> keywords,
    String summary,
    List<String> productIds,
    String warning
) {}
