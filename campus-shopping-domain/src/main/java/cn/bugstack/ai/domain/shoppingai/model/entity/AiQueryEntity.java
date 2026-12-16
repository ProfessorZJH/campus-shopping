package cn.bugstack.ai.domain.shoppingai.model.entity;

import java.util.List;

/** 检索白名单只能由受控 Java 用例构造。 */
public record AiQueryEntity(
    String question,
    List<String> allowedDocumentIds,
    List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO> offers,
    List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO> history,
    String retrievalQuery,
    List<String> semanticSkuIds,
    List<String> externalDocumentIds,
    cn.bugstack.ai.domain.shoppingai.model.valobj.AiPriorProposalVO priorProposal,
    List<String> excludeSkuIds,
    cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO uiState
) {
    public AiQueryEntity {
        excludeSkuIds = excludeSkuIds == null ? List.of() : List.copyOf(excludeSkuIds);
        uiState = uiState == null || uiState.isEmpty() ? null : uiState;
    }

    public AiQueryEntity(
        String question,
        List<String> allowedDocumentIds,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO> offers,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO> history,
        String retrievalQuery,
        List<String> semanticSkuIds,
        List<String> externalDocumentIds,
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiPriorProposalVO priorProposal,
        List<String> excludeSkuIds
    ) {
        this(question, allowedDocumentIds, offers, history, retrievalQuery, semanticSkuIds, externalDocumentIds, priorProposal, excludeSkuIds, null);
    }

    public AiQueryEntity(
        String question,
        List<String> allowedDocumentIds,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO> offers,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO> history,
        String retrievalQuery,
        List<String> semanticSkuIds,
        List<String> externalDocumentIds,
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiPriorProposalVO priorProposal
    ) {
        this(question, allowedDocumentIds, offers, history, retrievalQuery, semanticSkuIds, externalDocumentIds, priorProposal, List.of());
    }

    public AiQueryEntity(
        String question,
        List<String> allowedDocumentIds,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO> offers,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO> history,
        String retrievalQuery,
        List<String> semanticSkuIds,
        List<String> externalDocumentIds
    ) {
        this(question, allowedDocumentIds, offers, history, retrievalQuery, semanticSkuIds, externalDocumentIds, null, List.of());
    }

    public AiQueryEntity(
        String question,
        List<String> ids,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO> offers,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO> history,
        String query,
        List<String> skus
    ) {
        this(question, ids, offers, history, query, skus, List.of(), null, List.of());
    }

    public AiQueryEntity(
        String question,
        List<String> allowedDocumentIds,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO> offers,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO> history,
        String retrievalQuery
    ) {
        this(question, allowedDocumentIds, offers, history, retrievalQuery, List.of(), List.of(), null, List.of());
    }

    public AiQueryEntity(
        String question,
        List<String> allowedDocumentIds,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO> offers,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO> history
    ) {
        this(question, allowedDocumentIds, offers, history, "", List.of(), List.of(), null, List.of());
    }
}
