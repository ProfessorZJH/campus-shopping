package cn.bugstack.ai.cases.shoppingai.model;

import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorMetaVO;

/** 跨域用例结果，由 Trigger 映射为对外 DTO，同时承载语义检索显式降级诊断上下文（ADR-026）。 */
public record ChatResult(
    String conversationId,
    AiAnswerVO answer,
    ProposalVO proposal,
    boolean semanticDegraded,
    String semanticDegradeReason,
    VectorMetaVO productVectorMeta
) {
    public ChatResult(String conversationId, AiAnswerVO answer, ProposalVO proposal) {
        this(
            conversationId,
            answer,
            proposal,
            answer != null && answer.vectorMeta() != null && answer.vectorMeta().degraded(),
            answer != null && answer.vectorMeta() != null ? answer.vectorMeta().degradeReason() : null,
            null
        );
    }
}
