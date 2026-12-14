package cn.bugstack.ai.infrastructure.adapter.port;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamBlockEventVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamStageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductIndexVO;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.gateway.dto.AiGatewayDTO;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.util.Base64;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.function.LongConsumer;
import org.springframework.stereotype.Component;

/** 远程协议防腐适配，不访问 MySQL 或业务 DAO。 */
@Component
public class AiEnginePort implements IAiEnginePort {

    @Resource
    private AiGatewayService gateway;

    public AiRecallVO recall(String question, List<MessageVO> history) {
        return recall(question, history, null, List.of());
    }

    @Override
    public boolean supportsContextualRecall() {
        return true;
    }

    @Override
    public AiRecallVO recall(
        String question,
        List<MessageVO> history,
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiPriorProposalVO priorProposal,
        List<String> excludeSkuIds
    ) {
        return recall(question, history, priorProposal, excludeSkuIds, null);
    }

    @Override
    public boolean supportsUiStateRecall() {
        return true;
    }

    @Override
    public AiRecallVO recall(
        String question,
        List<MessageVO> history,
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiPriorProposalVO priorProposal,
        List<String> excludeSkuIds,
        AiUiStateVO uiState
    ) {
        var response = gateway.recall(
            new AiGatewayDTO.RecallRequest(
                question,
                history
                    .stream()
                    .map(m -> new AiGatewayDTO.History(m.role(), m.content()))
                    .toList(),
                toPriorProposal(priorProposal),
                sanitizeExcludeSkuIds(excludeSkuIds),
                toUiState(uiState)
            )
        );
        require(response != null && text(response.query(), 2000) && response.terms() != null && response.terms().size() <= 8, ResponseCode.AI_UNAVAILABLE);
        require(
            response
                .terms()
                .stream()
                .allMatch(t -> text(t, 20) && t.length() >= 2 && t.matches("[\\p{L}\\p{N}_-]+")),
            ResponseCode.AI_UNAVAILABLE
        );
        return new AiRecallVO(response.query(), List.copyOf(response.terms()));
    }

    public AiAnswerVO query(AiQueryEntity query) {
        return toAnswer(queryGatewayWithFallback(toRequest(query, true)));
    }

    @Override
    public AiAnswerVO query(AiQueryEntity query, boolean answerPreview) {
        return answerPreview ? query(query) : retrieve(query);
    }

    @Override
    public AiAnswerVO retrieve(AiQueryEntity query) {
        return toAnswer(queryGatewayWithFallback(toRequest(query, false)));
    }

    public AiAnswerVO queryStream(AiQueryEntity query, LongConsumer progress) {
        return queryStream(query, progress, null);
    }

    @Override
    public AiAnswerVO queryStream(AiQueryEntity query, LongConsumer progress, java.util.function.Consumer<String> deltaListener) {
        AiGatewayDTO.Query request = toRequest(query, true, true);
        try {
            return toAnswer(gateway.queryStream(request, progress, deltaListener));
        } catch (AiGatewayService.RemoteStatusException rejected) {
            if (rejected.status() != 422) throw rejected;
            return toAnswer(queryGatewayWithFallback(toRequest(query, true, false)));
        }
    }

    @Override
    public boolean supportsStreamReset() {
        return true;
    }

    @Override
    public AiAnswerVO queryStream(
        AiQueryEntity query,
        LongConsumer progress,
        java.util.function.Consumer<String> deltaListener,
        java.util.function.Consumer<AiProposalPreviewVO> previewListener
    ) {
        if (previewListener == null) return queryStream(query, progress, deltaListener);
        AiGatewayDTO.Query request = toRequest(query, true, true);
        try {
            return toAnswer(
                gateway.queryStream(request, progress, deltaListener, rawPreview -> {
                    AiProposalPreviewVO mapped = toProposalPreview(rawPreview);
                    if (mapped != null) previewListener.accept(mapped);
                })
            );
        } catch (AiGatewayService.RemoteStatusException rejected) {
            if (rejected.status() != 422) throw rejected;
            return toAnswer(queryGatewayWithFallback(toRequest(query, true, false)));
        }
    }

    @Override
    public AiAnswerVO queryStream(
        AiQueryEntity query,
        LongConsumer progress,
        java.util.function.Consumer<String> deltaListener,
        java.util.function.Consumer<AiProposalPreviewVO> previewListener,
        java.util.function.Consumer<AiStreamResetVO> resetListener
    ) {
        if (resetListener == null) return queryStream(query, progress, deltaListener, previewListener);
        AiGatewayDTO.Query request = toRequest(query, true, true);
        java.util.function.Consumer<AiGatewayDTO.ProposalPreview> mappedPreview =
            previewListener == null
                ? null
                : rawPreview -> {
                      AiProposalPreviewVO mapped = toProposalPreview(rawPreview);
                      if (mapped != null) previewListener.accept(mapped);
                  };
        java.util.function.Consumer<AiGatewayDTO.StreamReset> mappedReset = rawReset -> {
            if (rawReset != null) {
                resetListener.accept(new AiStreamResetVO(rawReset.reason(), rawReset.clearPreview(), rawReset.replacementText(), rawReset.revision()));
            }
        };
        try {
            return toAnswer(gateway.queryStream(request, progress, deltaListener, mappedPreview, mappedReset));
        } catch (AiGatewayService.RemoteStatusException rejected) {
            if (rejected.status() != 422) throw rejected;
            return toAnswer(queryGatewayWithFallback(toRequest(query, true, false)));
        }
    }

    @Override
    public boolean supportsStreamBlocks() {
        return true;
    }

    @Override
    public AiAnswerVO queryStream(
        AiQueryEntity query,
        LongConsumer progress,
        java.util.function.Consumer<String> deltaListener,
        java.util.function.Consumer<AiProposalPreviewVO> previewListener,
        java.util.function.Consumer<AiStreamResetVO> resetListener,
        java.util.function.Consumer<AiStreamBlockEventVO> blockEventListener
    ) {
        if (blockEventListener == null) return queryStream(query, progress, deltaListener, previewListener, resetListener);
        AiGatewayDTO.Query request = toRequest(query, true, true, true);
        java.util.function.Consumer<AiGatewayDTO.ProposalPreview> mappedPreview =
            previewListener == null
                ? null
                : rawPreview -> {
                      AiProposalPreviewVO mapped = toProposalPreview(rawPreview);
                      if (mapped != null) previewListener.accept(mapped);
                  };
        java.util.function.Consumer<AiGatewayDTO.StreamReset> mappedReset =
            resetListener == null
                ? null
                : rawReset -> {
                      if (rawReset != null) {
                          resetListener.accept(
                              new AiStreamResetVO(
                                  rawReset.reason(),
                                  rawReset.clearPreview(),
                                  rawReset.replacementText(),
                                  rawReset.revision(),
                                  toMessageBlocks(rawReset.replacementBlocks())
                              )
                          );
                      }
                  };
        java.util.function.Consumer<AiGatewayDTO.StreamBlockEvent> mappedBlock = rawBlock -> {
            if (rawBlock != null) {
                blockEventListener.accept(
                    new AiStreamBlockEventVO(
                        rawBlock.eventType(),
                        rawBlock.blockId(),
                        rawBlock.index(),
                        rawBlock.kind(),
                        rawBlock.component(),
                        rawBlock.status(),
                        rawBlock.text(),
                        rawBlock.props(),
                        false
                    )
                );
            }
        };
        try {
            return toAnswer(gateway.queryStream(request, progress, deltaListener, mappedPreview, mappedReset, mappedBlock));
        } catch (AiGatewayService.RemoteStatusException rejected) {
            if (rejected.status() != 422) throw rejected;
            return toAnswer(queryGatewayWithFallback(toRequest(query, true, false, false)));
        }
    }

    @Override
    public boolean supportsStreamStageEvents() {
        return true;
    }

    @Override
    public AiAnswerVO queryStream(
        AiQueryEntity query,
        LongConsumer progress,
        java.util.function.Consumer<String> deltaListener,
        java.util.function.Consumer<AiProposalPreviewVO> previewListener,
        java.util.function.Consumer<AiStreamResetVO> resetListener,
        java.util.function.Consumer<AiStreamBlockEventVO> blockEventListener,
        java.util.function.Consumer<AiStreamStageVO> stageEventListener
    ) {
        if (stageEventListener == null) return queryStream(query, progress, deltaListener, previewListener, resetListener, blockEventListener);
        return queryStream(query, progress, deltaListener, previewListener, resetListener, blockEventListener, stageEventListener, null);
    }

    @Override
    public boolean supportsStreamCancellation() {
        return true;
    }

    @Override
    public AiAnswerVO queryStream(
        AiQueryEntity query,
        LongConsumer progress,
        java.util.function.Consumer<String> deltaListener,
        java.util.function.Consumer<AiProposalPreviewVO> previewListener,
        java.util.function.Consumer<AiStreamResetVO> resetListener,
        java.util.function.Consumer<AiStreamBlockEventVO> blockEventListener,
        java.util.function.Consumer<AiStreamStageVO> stageEventListener,
        java.util.function.BooleanSupplier cancelled
    ) {
        boolean wantBlocks = blockEventListener != null;
        AiGatewayDTO.Query request = toRequest(query, true, true, wantBlocks);
        java.util.function.Consumer<AiGatewayDTO.ProposalPreview> mappedPreview =
            previewListener == null
                ? null
                : rawPreview -> {
                      AiProposalPreviewVO mapped = toProposalPreview(rawPreview);
                      if (mapped != null) previewListener.accept(mapped);
                  };
        java.util.function.Consumer<AiGatewayDTO.StreamReset> mappedReset =
            resetListener == null
                ? null
                : rawReset -> {
                      if (rawReset != null) {
                          resetListener.accept(
                              new AiStreamResetVO(
                                  rawReset.reason(),
                                  rawReset.clearPreview(),
                                  rawReset.replacementText(),
                                  rawReset.revision(),
                                  toMessageBlocks(rawReset.replacementBlocks())
                              )
                          );
                      }
                  };
        java.util.function.Consumer<AiGatewayDTO.StreamBlockEvent> mappedBlock =
            blockEventListener == null
                ? null
                : rawBlock -> {
                      if (rawBlock != null) {
                          blockEventListener.accept(
                              new AiStreamBlockEventVO(
                                  rawBlock.eventType(),
                                  rawBlock.blockId(),
                                  rawBlock.index(),
                                  rawBlock.kind(),
                                  rawBlock.component(),
                                  rawBlock.status(),
                                  rawBlock.text(),
                                  rawBlock.props(),
                                  false
                              )
                          );
                      }
                  };
        java.util.function.Consumer<AiGatewayDTO.StreamStage> mappedStage =
            stageEventListener == null
                ? null
                : rawStage -> {
                      if (rawStage == null) return;
                      AiStreamStageVO safeStage = AiStreamStageVO.of(rawStage.stage(), rawStage.detail(), rawStage.candidateCount(), rawStage.merchantCount());
                      if (safeStage != null) {
                          stageEventListener.accept(safeStage);
                      }
                  };
        try {
            return toAnswer(gateway.queryStream(request, progress, deltaListener, mappedPreview, mappedReset, mappedBlock, mappedStage, cancelled));
        } catch (AiGatewayService.RemoteStatusException rejected) {
            if (rejected.status() != 422) throw rejected;
            return toAnswer(queryGatewayWithFallback(toRequest(query, true, false, false)));
        }
    }

    private AiProposalPreviewVO toProposalPreview(AiGatewayDTO.ProposalPreview raw) {
        if (raw == null) return null;
        List<AiRecommendationVO> recs = raw
            .recommendations()
            .stream()
            .filter(r -> r != null && text(r.skuId(), 64) && r.quantity() >= 1 && r.quantity() <= 99 && optional(r.reason(), 300))
            .map(r -> new AiRecommendationVO(r.skuId(), r.quantity(), r.reason()))
            .toList();
        String note = optional(raw.note(), 300) ? raw.note() : "";
        Long budgetMaxCent = raw.budgetMaxCent() != null && raw.budgetMaxCent() > 0L && raw.budgetMaxCent() <= 1_000_000_000L ? raw.budgetMaxCent() : null;
        if (recs.isEmpty() && note.isBlank() && budgetMaxCent == null) return null;
        return new AiProposalPreviewVO(recs, note, budgetMaxCent);
    }

    private AiGatewayDTO.Query toRequest(AiQueryEntity query, boolean answerPreview) {
        return toRequest(query, answerPreview, false);
    }

    private AiGatewayDTO.Query toRequest(AiQueryEntity query, boolean answerPreview, boolean streamText) {
        return toRequest(query, answerPreview, streamText, false);
    }

    private AiGatewayDTO.Query toRequest(AiQueryEntity query, boolean answerPreview, boolean streamText, boolean streamBlocks) {
        return new AiGatewayDTO.Query(
            query.question(),
            query.allowedDocumentIds(),
            query
                .offers()
                .stream()
                .map(o ->
                    new AiGatewayDTO.Offer(o.skuId(), o.merchantId(), o.title(), o.specKey(), o.description(), o.attributes(), o.priceCent(), o.available())
                )
                .toList(),
            query
                .history()
                .stream()
                .map(m -> new AiGatewayDTO.History(m.role(), m.content()))
                .toList(),
            query.retrievalQuery(),
            query.semanticSkuIds(),
            query.externalDocumentIds(),
            answerPreview,
            streamText,
            streamBlocks,
            toPriorProposal(query.priorProposal()),
            sanitizeExcludeSkuIds(query.excludeSkuIds()),
            toUiState(query.uiState())
        );
    }

    private AiGatewayDTO.UiState toUiState(AiUiStateVO uiState) {
        if (uiState == null || uiState.isEmpty()) return null;
        return new AiGatewayDTO.UiState(uiState.selectedSkuIds(), uiState.itemQuantities(), uiState.activeCanvasTab());
    }

    private List<String> sanitizeExcludeSkuIds(List<String> excludeSkuIds) {
        if (excludeSkuIds == null || excludeSkuIds.isEmpty()) return List.of();
        return excludeSkuIds
            .stream()
            .filter(id -> text(id, 64))
            .map(String::strip)
            .distinct()
            .limit(100)
            .toList();
    }

    private AiGatewayDTO.PriorProposal toPriorProposal(cn.bugstack.ai.domain.shoppingai.model.valobj.AiPriorProposalVO prior) {
        if (prior == null || prior.items() == null || prior.items().isEmpty()) return null;
        List<AiGatewayDTO.PriorProposalItem> items = prior
            .items()
            .stream()
            .filter(i -> i != null && text(i.skuId(), 64))
            .limit(10)
            .map(i -> new AiGatewayDTO.PriorProposalItem(i.skuId(), i.title(), i.specKey(), i.priceCent(), i.merchantId()))
            .toList();
        if (items.isEmpty()) return null;
        return new AiGatewayDTO.PriorProposal(prior.proposalId(), prior.totalPriceCent(), items);
    }

    private AiGatewayDTO.Answer queryGatewayWithFallback(AiGatewayDTO.Query request) {
        try {
            return gateway.query(request);
        } catch (AiGatewayService.RemoteStatusException rejected) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE, rejected);
        }
    }

    private AiAnswerVO toAnswer(AiGatewayDTO.Answer response) {
        require(
            response != null &&
                text(response.answer(), 10000) &&
                response.citations() != null &&
                response.citations().size() <= 20 &&
                response.recommendations() != null &&
                response.recommendations().size() <= 20,
            ResponseCode.AI_UNAVAILABLE
        );
        require(
            Set.of("LOCAL_RETRIEVAL_DEMO", "LLM", "LOCAL_FALLBACK").contains(Objects.toString(response.mode(), "")) &&
                Set.of("REMOTE_EMBEDDING", "LOCAL_CHAR_NGRAM_DEMO", "BM25_DEGRADED").contains(Objects.toString(response.retrievalMode(), "")) &&
                optional(response.rewrittenQuery(), 2000) &&
                optional(response.warning(), 1000) &&
                response.latencyMs() >= 0 &&
                (response.budgetMaxCent() == null || (response.budgetMaxCent() > 0L && response.budgetMaxCent() <= 1_000_000_000L)),
            ResponseCode.AI_UNAVAILABLE
        );
        require(
            response
                .citations()
                .stream()
                .allMatch(
                    c ->
                        c != null &&
                        text(c.documentId(), 64) &&
                        text(c.chunkId(), 100) &&
                        text(c.title(), 120) &&
                        text(c.snippet(), 500) &&
                        ((c.ordinal() < 0 && c.documentVersion() == 1 && c.contentHash().isEmpty()) ||
                            (c.documentVersion() >= 1 && c.ordinal() >= 0 && text(c.contentHash(), 64))) &&
                        Double.isFinite(c.score())
                ),
            ResponseCode.AI_UNAVAILABLE
        );
        require(
            response
                .recommendations()
                .stream()
                .allMatch(r -> r != null && text(r.skuId(), 64) && r.quantity() >= 1 && r.quantity() <= 99 && optional(r.reason(), 1000)),
            ResponseCode.AI_UNAVAILABLE
        );
        return new AiAnswerVO(
            response.answer(),
            response.mode(),
            response.retrievalMode(),
            response.rewrittenQuery(),
            response.warning(),
            response
                .citations()
                .stream()
                .map(c -> new AiCitationVO(c.documentId(), c.chunkId(), c.title(), c.snippet(), c.score(), c.documentVersion(), c.ordinal(), c.contentHash()))
                .toList(),
            response
                .recommendations()
                .stream()
                .map(r -> new AiRecommendationVO(r.skuId(), r.quantity(), r.reason()))
                .toList(),
            response.latencyMs(),
            response.budgetMaxCent(),
            Boolean.TRUE.equals(response.specConstrained()),
            toMessageBlocks(response.blocks())
        );
    }

    private List<MessageBlockVO> toMessageBlocks(List<AiGatewayDTO.MessageBlock> rawBlocks) {
        if (rawBlocks == null || rawBlocks.isEmpty()) return List.of();
        return rawBlocks
            .stream()
            .filter(Objects::nonNull)
            .limit(16)
            .map(b -> new MessageBlockVO(b.id(), b.kind(), b.text(), b.component(), b.status(), b.props()))
            .toList();
    }

    public List<String> semanticProducts(String query, int limit) {
        return semanticProductRanks(query, limit).stream().map(cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO::productId).toList();
    }

    @Override
    public List<cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO> semanticProductRanks(String query, int limit) {
        require(query != null && !query.isBlank() && query.length() <= 2000 && limit >= 1 && limit <= 100, ResponseCode.ILLEGAL_PARAMETER);
        var result = gateway.semanticProducts(new AiGatewayDTO.ProductSearch(query, limit));
        require(result != null && result.productIds() != null && result.productIds().size() <= limit, ResponseCode.AI_UNAVAILABLE);
        require(
            result
                .productIds()
                .stream()
                .allMatch(id -> text(id, 64)),
            ResponseCode.AI_UNAVAILABLE
        );
        var ranks = result.productRanks() == null ? java.util.Map.<String, Integer>of() : result.productRanks();
        var output = new java.util.ArrayList<cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO>();
        for (int i = 0; i < result.productIds().size(); i++) {
            String id = result.productIds().get(i);
            Integer rank = ranks.getOrDefault(id, i + 1);
            require(rank != null && rank >= 1 && rank <= limit, ResponseCode.AI_UNAVAILABLE);
            output.add(new cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO(id, rank, !ranks.containsKey(id)));
        }
        output.sort(
            java.util.Comparator.comparingInt(cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO::rank).thenComparing(
                cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO::productId
            )
        );
        return List.copyOf(output);
    }

    public void indexProducts(List<ProductIndexVO> products) {
        require(products != null && !products.isEmpty() && products.size() <= 100, ResponseCode.ILLEGAL_PARAMETER);
        gateway.indexProducts(
            new AiGatewayDTO.ProductIndexRequest(
                products
                    .stream()
                    .map(p -> new AiGatewayDTO.ProductIndex(p.productId(), p.merchantId(), p.title(), p.description(), p.categoryCode(), p.specs()))
                    .toList()
            )
        );
    }

    public void deleteProducts(List<String> ids) {
        require(
            ids != null && !ids.isEmpty() && ids.size() <= 100 && ids.stream().allMatch(id -> id != null && !id.isBlank() && id.length() <= 64),
            ResponseCode.ILLEGAL_PARAMETER
        );
        gateway.deleteProducts(new AiGatewayDTO.ProductDeleteRequest(ids));
    }

    public void index(String id, String title, String content) {
        index(id, title, content, false);
    }

    public void index(String id, String title, String content, boolean externalAllowed) {
        index(id, title, content, 1, externalAllowed);
    }

    @Override
    public void index(String id, String title, String content, int documentVersion, boolean externalAllowed) {
        require(documentVersion >= 1, ResponseCode.ILLEGAL_PARAMETER);
        var request = new AiGatewayDTO.Index(id, title, content, documentVersion, externalAllowed);
        try {
            gateway.index(request);
        } catch (AiGatewayService.RemoteStatusException rejected) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE, rejected);
        }
    }

    public String extract(String filename, String type, byte[] bytes) {
        return gateway.extract(new AiGatewayDTO.Extract(filename, type, Base64.getEncoder().encodeToString(bytes)));
    }

    @Override
    public cn.bugstack.ai.domain.shoppingai.model.valobj.AiImageSearchVO imageSearch(
        String filename,
        String contentType,
        byte[] bytes,
        String hint,
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiImageSearchOfferVO> offers,
        int limit
    ) {
        require(bytes != null && bytes.length >= 1 && bytes.length <= 2_000_000 && limit >= 1 && limit <= 20, ResponseCode.ILLEGAL_PARAMETER);
        List<AiGatewayDTO.ImageSearchOffer> dtoOffers =
            offers == null
                ? List.of()
                : offers
                      .stream()
                      .limit(200)
                      .map(o ->
                          new AiGatewayDTO.ImageSearchOffer(
                              o.productId(),
                              o.title(),
                              o.categoryCode() == null ? "" : o.categoryCode(),
                              o.description() == null ? "" : o.description().substring(0, Math.min(o.description().length(), 1000)),
                              o.specs() == null ? List.of() : o.specs(),
                              o.minPriceCent(),
                              o.totalAvailable()
                          )
                      )
                      .toList();
        AiGatewayDTO.ImageSearchResponse response = gateway.imageSearch(
            new AiGatewayDTO.ImageSearchRequest(
                filename == null ? "" : filename,
                contentType == null ? "" : contentType,
                Base64.getEncoder().encodeToString(bytes),
                hint == null ? "" : hint,
                limit,
                dtoOffers
            )
        );
        require(response != null && ("VISION_LLM".equals(response.mode()) || "LOCAL_FALLBACK".equals(response.mode())), ResponseCode.AI_UNAVAILABLE);
        List<String> keywords =
            response.keywords() == null
                ? List.of()
                : response
                      .keywords()
                      .stream()
                      .filter(k -> text(k, 32))
                      .limit(8)
                      .toList();
        List<String> productIds =
            response.productIds() == null
                ? List.of()
                : response
                      .productIds()
                      .stream()
                      .filter(id -> text(id, 64))
                      .limit(limit)
                      .toList();
        String recognizedName = text(response.recognizedName(), 60) ? response.recognizedName().strip() : "校园商品";
        String recognizedCategory = optional(response.recognizedCategory(), 32) ? Objects.toString(response.recognizedCategory(), "").strip() : "";
        String summary = optional(response.summary(), 200) ? Objects.toString(response.summary(), "").strip() : "";
        String warning = optional(response.warning(), 200) ? Objects.toString(response.warning(), "").strip() : "";
        return new cn.bugstack.ai.domain.shoppingai.model.valobj.AiImageSearchVO(
            response.mode(),
            recognizedName,
            recognizedCategory,
            keywords,
            summary,
            productIds,
            warning
        );
    }

    private static boolean text(String value, int max) {
        return value != null && !value.isBlank() && value.codePointCount(0, value.length()) <= max;
    }

    private static boolean optional(String value, int max) {
        return value == null || value.length() <= max;
    }
}
