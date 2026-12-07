package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.List;

/** 流式导购过程中下游返回的候选提案预览；仅作提示，必须经 Java 报价与库存复核后才可输出。 */
public record AiProposalPreviewVO(List<AiRecommendationVO> recommendations, String note) {
    public AiProposalPreviewVO {
        recommendations = recommendations == null ? List.of() : List.copyOf(recommendations);
        note = note == null ? "" : note;
    }
}
