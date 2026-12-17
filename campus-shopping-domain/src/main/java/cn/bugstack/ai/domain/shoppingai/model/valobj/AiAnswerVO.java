package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.List;

/** 区分真实模型回答、本地演示和故障降级的返回值。 */
public record AiAnswerVO(
    String answer,
    String mode,
    String retrievalMode,
    String rewrittenQuery,
    String warning,
    List<AiCitationVO> citations,
    List<AiRecommendationVO> recommendations,
    long latencyMs,
    Long budgetMaxCent,
    boolean specConstrained,
    List<MessageBlockVO> blocks,
    VectorMetaVO vectorMeta
) {
    public AiAnswerVO {
        blocks = blocks == null ? List.of() : List.copyOf(blocks);
    }

    public AiAnswerVO(
        String answer,
        String mode,
        String retrievalMode,
        String rewrittenQuery,
        String warning,
        List<AiCitationVO> citations,
        List<AiRecommendationVO> recommendations,
        long latencyMs,
        Long budgetMaxCent,
        boolean specConstrained,
        List<MessageBlockVO> blocks
    ) {
        this(answer, mode, retrievalMode, rewrittenQuery, warning, citations, recommendations, latencyMs, budgetMaxCent, specConstrained, blocks, null);
    }

    public AiAnswerVO(
        String answer,
        String mode,
        String retrievalMode,
        String rewrittenQuery,
        String warning,
        List<AiCitationVO> citations,
        List<AiRecommendationVO> recommendations,
        long latencyMs
    ) {
        this(answer, mode, retrievalMode, rewrittenQuery, warning, citations, recommendations, latencyMs, null, false, List.of(), null);
    }

    public AiAnswerVO(
        String answer,
        String mode,
        String retrievalMode,
        String rewrittenQuery,
        String warning,
        List<AiCitationVO> citations,
        List<AiRecommendationVO> recommendations,
        long latencyMs,
        Long budgetMaxCent,
        boolean specConstrained
    ) {
        this(answer, mode, retrievalMode, rewrittenQuery, warning, citations, recommendations, latencyMs, budgetMaxCent, specConstrained, List.of(), null);
    }
}
