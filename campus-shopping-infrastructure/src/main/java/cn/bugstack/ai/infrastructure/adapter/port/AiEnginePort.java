package cn.bugstack.ai.infrastructure.adapter.port;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IVectorTelemetryPort;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamBlockEventVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamStageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiTurnDiagnosticsVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductIndexVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorMetaVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorRuntimeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.gateway.dto.AiGatewayDTO;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.function.LongConsumer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

/** 远程协议防腐适配，不访问 MySQL 或业务 DAO。 */
@Component
public class AiEnginePort implements IAiEnginePort {

    private static final Logger log = LoggerFactory.getLogger(AiEnginePort.class);

    @Resource
    private AiGatewayService gateway;

    @Autowired(required = false)
    private IVectorTelemetryPort vectorTelemetry;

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
        return new AiRecallVO(response.query(), List.copyOf(response.terms()), toDiagnostics(response.llmMeta(), null, null));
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
        VectorMetaVO vectorMeta = toVectorMeta(response.vectorMeta());
        if (vectorMeta != null) {
            if (vectorMeta.degraded()) {
                log.warn(
                    "knowledge_vector_search_degraded vector_degraded=true configured_backend={} effective_backend={} degrade_reason={} fallback_validated={}",
                    vectorMeta.configuredBackend(),
                    vectorMeta.effectiveBackend(),
                    vectorMeta.degradeReason(),
                    vectorMeta.fallbackValidated()
                );
            }
            if (vectorTelemetry != null) {
                vectorTelemetry.recordVectorSearch("knowledge", vectorMeta.configuredBackend(), vectorMeta.effectiveBackend(), vectorMeta.degraded(), "ok");
                if (vectorMeta.degraded()) {
                    vectorTelemetry.recordVectorFallback("knowledge", vectorMeta.degradeReason() != null ? vectorMeta.degradeReason() : "BACKEND_DOWNGRADE");
                }
            }
        }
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
            toMessageBlocks(response.blocks()),
            vectorMeta,
            toDiagnostics(response.diagnostics(), response.mode(), response.warning())
        );
    }

    private AiTurnDiagnosticsVO toDiagnostics(AiGatewayDTO.Diagnostics raw, String mode, String warning) {
        if (raw == null) return null;
        String source =
            optional(raw.answerSource(), 40) && raw.answerSource() != null && !raw.answerSource().isBlank() ? raw.answerSource().strip() : "LLM_UNCONFIGURED";
        String fb = optional(raw.fallbackReason(), 64) ? raw.fallbackReason() : null;
        String parseStatus =
            optional(raw.genUiParseStatus(), 32) && raw.genUiParseStatus() != null && !raw.genUiParseStatus().isBlank()
                ? raw.genUiParseStatus().strip()
                : "NOT_APPLICABLE";
        int dropped = raw.droppedBlockCount() == null ? 0 : Math.max(0, Math.min(64, raw.droppedBlockCount()));
        String host = optional(raw.providerHost(), 128) ? raw.providerHost() : null;
        String model = optional(raw.model(), 128) ? raw.model() : null;
        Integer pt = raw.promptTokens() != null && raw.promptTokens() >= 0 ? raw.promptTokens() : null;
        Integer ct = raw.completionTokens() != null && raw.completionTokens() >= 0 ? raw.completionTokens() : null;
        Integer rt = raw.reasoningTokens() != null && raw.reasoningTokens() >= 0 ? raw.reasoningTokens() : null;
        Integer tt = raw.totalTokens() != null && raw.totalTokens() >= 0 ? raw.totalTokens() : null;
        Integer httpStatus =
            raw.upstreamHttpStatus() != null && raw.upstreamHttpStatus() >= 100 && raw.upstreamHttpStatus() <= 599 ? raw.upstreamHttpStatus() : null;
        int calls = raw.llmCalls() == null ? 0 : Math.max(0, Math.min(64, raw.llmCalls()));
        Integer primaryCalls = raw.primaryLlmCalls() != null && raw.primaryLlmCalls() >= 0 ? Math.min(32, raw.primaryLlmCalls()) : null;
        Integer auxCalls = raw.auxLlmCalls() != null && raw.auxLlmCalls() >= 0 ? Math.min(32, raw.auxLlmCalls()) : null;
        Integer httpReqs = raw.upstreamHttpRequests() != null && raw.upstreamHttpRequests() >= 0 ? Math.min(128, raw.upstreamHttpRequests()) : null;
        Integer retries = raw.retryCount() != null && raw.retryCount() >= 0 ? Math.min(128, raw.retryCount()) : null;
        Integer succeeded = raw.succeededCalls() != null && raw.succeededCalls() >= 0 ? Math.min(64, raw.succeededCalls()) : null;
        Integer failed = raw.failedCalls() != null && raw.failedCalls() >= 0 ? Math.min(64, raw.failedCalls()) : null;
        Integer missing = raw.usageMissingCalls() != null && raw.usageMissingCalls() >= 0 ? Math.min(64, raw.usageMissingCalls()) : null;
        String usageStatus = optional(raw.usageStatus(), 32) ? raw.usageStatus() : null;
        String usageSource = optional(raw.usageSource(), 32) ? raw.usageSource() : null;
        return new AiTurnDiagnosticsVO(
            source,
            fb,
            parseStatus,
            dropped,
            host,
            model,
            pt,
            ct,
            tt,
            httpStatus,
            calls,
            mode,
            warning,
            null,
            null,
            primaryCalls,
            auxCalls,
            httpReqs,
            retries,
            succeeded,
            failed,
            rt,
            missing,
            usageStatus,
            usageSource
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
        return semanticProductSearch(query, limit).ranks();
    }

    @Override
    public VectorSyncModels.SemanticSearchResult semanticProductSearch(String query, int limit) {
        require(query != null && !query.isBlank() && query.length() <= 2000 && limit >= 1 && limit <= 100, ResponseCode.ILLEGAL_PARAMETER);
        var result = gateway.semanticProducts(new AiGatewayDTO.ProductSearch(query, limit));
        require(result != null && result.productIds() != null && result.productIds().size() <= limit, ResponseCode.AI_UNAVAILABLE);
        String mode = result.mode() == null || result.mode().isBlank() ? "EXACT" : result.mode().strip();
        require(!"DISABLED".equalsIgnoreCase(mode), ResponseCode.AI_UNAVAILABLE);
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
        VectorMetaVO vectorMeta = toVectorMeta(result.vectorMeta());
        return new VectorSyncModels.SemanticSearchResult(List.copyOf(output), mode, vectorMeta);
    }

    @Override
    public VectorRuntimeVO vectorRuntime() {
        AiGatewayDTO.VectorRuntimeResponse res = gateway.vectorRuntime();
        require(res != null && text(res.configuredBackend(), 32), ResponseCode.AI_UNAVAILABLE);
        return new VectorRuntimeVO(
            res.configuredBackend(),
            res.failurePolicy(),
            res.embeddingConfigured(),
            res.embeddingModel(),
            res.embeddingDim(),
            res.productCollection(),
            res.knowledgeCollection(),
            res.exactMaxMemoryMb(),
            res.exactProductCount(),
            res.exactKnowledgeChunkCount(),
            res.milvusHealthy()
        );
    }

    @Override
    public VectorSyncModels.EmbedBatchResult embedVectors(String inputType, List<VectorSyncModels.EmbedItem> items) {
        String safeType = "query".equals(inputType) ? "query" : "passage";
        require(items != null && !items.isEmpty() && items.size() <= 100, ResponseCode.ILLEGAL_PARAMETER);
        AiGatewayDTO.VectorEmbedResponse res = gateway.embedVectors(
            new AiGatewayDTO.VectorEmbedRequest(
                safeType,
                items
                    .stream()
                    .map(it -> new AiGatewayDTO.VectorEmbedItem(it.id(), it.sourceVersion(), it.contentHash(), it.text()))
                    .toList()
            )
        );
        require(
            res != null &&
                text(res.embeddingModel(), 128) &&
                res.embeddingDim() >= 1 &&
                res.embeddingDim() <= 8192 &&
                VectorSyncModels.ENCODING_F32_LE_L2NORM_B64.equals(res.encoding()) &&
                res.vectors() != null &&
                res.vectors().size() == items.size(),
            ResponseCode.AI_UNAVAILABLE
        );
        List<VectorSyncModels.EmbeddedVector> decoded = new ArrayList<>(res.vectors().size());
        for (AiGatewayDTO.VectorEmbeddedItem v : res.vectors()) {
            require(v != null && text(v.id(), 64) && Double.isFinite(v.vectorNorm()) && v.vectorNorm() > 0.0d, ResponseCode.AI_UNAVAILABLE);
            byte[] blob = VectorSyncModels.decodeAndValidateFloat32Base64(v.vectorBase64(), res.embeddingDim());
            decoded.add(
                new VectorSyncModels.EmbeddedVector(
                    v.id(),
                    v.sourceVersion(),
                    v.contentHash() == null ? "" : v.contentHash(),
                    blob,
                    v.vectorBase64(),
                    v.vectorNorm()
                )
            );
        }
        return new VectorSyncModels.EmbedBatchResult(res.embeddingModel().strip(), res.embeddingDim(), decoded);
    }

    @Override
    public VectorSyncModels.KnowledgeChunkEmbedResult chunkEmbedKnowledge(
        String documentId,
        int documentVersion,
        String title,
        String content,
        boolean externalAllowed
    ) {
        require(text(documentId, 64) && documentVersion >= 1 && text(title, 120) && text(content, 100_000), ResponseCode.ILLEGAL_PARAMETER);
        AiGatewayDTO.KnowledgeChunkEmbedResponse res = gateway.chunkEmbedKnowledge(
            new AiGatewayDTO.KnowledgeChunkEmbedRequest(documentId, documentVersion, title, content, externalAllowed)
        );
        require(
            res != null &&
                documentId.equals(res.documentId()) &&
                text(res.embeddingModel(), 128) &&
                res.embeddingDim() >= 1 &&
                res.embeddingDim() <= 8192 &&
                VectorSyncModels.ENCODING_F32_LE_L2NORM_B64.equals(res.encoding()) &&
                res.chunks() != null &&
                !res.chunks().isEmpty() &&
                res.chunks().size() <= 162,
            ResponseCode.AI_UNAVAILABLE
        );
        if (!externalAllowed) {
            require(VectorSyncModels.LOCAL_INTERNAL_MODEL.equals(res.embeddingModel().strip()), ResponseCode.AI_UNAVAILABLE);
        }
        List<VectorSyncModels.EmbeddedKnowledgeChunk> chunks = new ArrayList<>(res.chunks().size());
        for (AiGatewayDTO.EmbeddedChunkItem c : res.chunks()) {
            require(
                c != null &&
                    text(c.chunkId(), 64) &&
                    c.ordinal() >= 0 &&
                    text(c.title(), 120) &&
                    text(c.body(), 100_000) &&
                    text(c.contentHash(), 64) &&
                    Double.isFinite(c.vectorNorm()) &&
                    c.vectorNorm() > 0.0d,
                ResponseCode.AI_UNAVAILABLE
            );
            byte[] blob = VectorSyncModels.decodeAndValidateFloat32Base64(c.vectorBase64(), res.embeddingDim());
            chunks.add(
                new VectorSyncModels.EmbeddedKnowledgeChunk(
                    c.chunkId(),
                    c.ordinal(),
                    c.title(),
                    c.body(),
                    c.contentHash(),
                    blob,
                    c.vectorBase64(),
                    c.vectorNorm()
                )
            );
        }
        return new VectorSyncModels.KnowledgeChunkEmbedResult(
            res.documentId(),
            res.documentVersion(),
            res.embeddingModel().strip(),
            res.embeddingDim(),
            chunks
        );
    }

    @Override
    public void upsertProductVectors(String embeddingModel, int embeddingDim, List<VectorSyncModels.ProductUpsertItem> items) {
        require(
            text(embeddingModel, 128) && embeddingDim >= 1 && embeddingDim <= 8192 && items != null && !items.isEmpty() && items.size() <= 100,
            ResponseCode.ILLEGAL_PARAMETER
        );
        gateway.upsertProductVectors(
            new AiGatewayDTO.ProductVectorUpsertRequest(
                embeddingModel.strip(),
                embeddingDim,
                items
                    .stream()
                    .map(it ->
                        new AiGatewayDTO.ProductVectorUpsertItem(
                            it.productId(),
                            it.merchantId(),
                            it.categoryCode() == null ? "" : it.categoryCode(),
                            it.active(),
                            it.sourceVersion(),
                            it.contentHash() == null ? "" : it.contentHash(),
                            new AiGatewayDTO.ProductFilterMeta(Math.max(0L, it.minPriceCent()), it.attributes()),
                            it.vectorBase64(),
                            it.vectorNorm() > 0.0d ? it.vectorNorm() : 1.0d,
                            it.indexText() == null ? "" : it.indexText()
                        )
                    )
                    .toList()
            )
        );
    }

    @Override
    public void deleteProductVectors(List<VectorSyncModels.ProductDeleteItem> items) {
        require(items != null && !items.isEmpty() && items.size() <= 100, ResponseCode.ILLEGAL_PARAMETER);
        gateway.deleteProductVectors(
            new AiGatewayDTO.ProductVectorDeleteRequest(
                items
                    .stream()
                    .map(it -> new AiGatewayDTO.ProductVectorDeleteItem(it.productId(), it.sourceVersion()))
                    .toList()
            )
        );
    }

    @Override
    public void invalidateProductVectors(List<VectorSyncModels.ProductDeleteItem> items) {
        require(items != null && !items.isEmpty() && items.size() <= 100, ResponseCode.ILLEGAL_PARAMETER);
        gateway.invalidateProductVectors(
            new AiGatewayDTO.ProductVectorDeleteRequest(
                items
                    .stream()
                    .map(it -> new AiGatewayDTO.ProductVectorDeleteItem(it.productId(), it.sourceVersion()))
                    .toList()
            )
        );
    }

    @Override
    public void upsertKnowledgeVectors(String embeddingModel, int embeddingDim, List<VectorSyncModels.KnowledgeUpsertItem> items) {
        require(
            text(embeddingModel, 128) &&
                !VectorSyncModels.LOCAL_INTERNAL_MODEL.equals(embeddingModel.strip()) &&
                embeddingDim >= 1 &&
                embeddingDim <= 8192 &&
                items != null &&
                !items.isEmpty() &&
                items.size() <= 100,
            ResponseCode.ILLEGAL_PARAMETER
        );
        // 物理零外发红线：内部文档切片严禁通过本接口外发至 Milvus。
        require(items.stream().allMatch(VectorSyncModels.KnowledgeUpsertItem::externalAllowed), ResponseCode.AUTH_FORBIDDEN);
        gateway.upsertKnowledgeVectors(
            new AiGatewayDTO.KnowledgeVectorUpsertRequest(
                embeddingModel.strip(),
                embeddingDim,
                items
                    .stream()
                    .map(it ->
                        new AiGatewayDTO.KnowledgeChunkUpsertItem(
                            it.chunkId(),
                            it.documentId(),
                            it.rootId() == null ? "" : it.rootId(),
                            it.baseId() == null ? "" : it.baseId(),
                            it.merchantId(),
                            it.visibility() == null ? "PUBLIC" : it.visibility(),
                            it.documentVersion(),
                            it.sourceVersion(),
                            it.ordinal(),
                            it.title() == null ? "" : it.title(),
                            it.body() == null ? "" : it.body(),
                            it.contentHash() == null ? "" : it.contentHash(),
                            true,
                            it.active(),
                            it.vectorBase64(),
                            it.vectorNorm() > 0.0d ? it.vectorNorm() : 1.0d
                        )
                    )
                    .toList()
            )
        );
    }

    @Override
    public void deleteKnowledgeVectors(String documentId) {
        require(text(documentId, 64), ResponseCode.ILLEGAL_PARAMETER);
        gateway.deleteKnowledgeVectors(new AiGatewayDTO.KnowledgeVectorDeleteRequest(documentId.strip()));
    }

    private static VectorMetaVO toVectorMeta(AiGatewayDTO.VectorMeta raw) {
        if (raw == null) return null;
        return new VectorMetaVO(
            raw.configuredBackend(),
            raw.effectiveBackend(),
            raw.indexType(),
            raw.embeddingModel(),
            raw.embeddingDim(),
            raw.degraded(),
            raw.degradeReason(),
            raw.fallbackValidated(),
            raw.vectorCountScanned(),
            raw.latencyMs()
        );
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

    @Override
    public boolean supportsAgentV5() {
        return true;
    }

    @Override
    public cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels.AgentTurnResponse runAgentTurn(
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels.AgentTurnRequest request
    ) {
        java.util.Map<String, Object> raw = gateway.agentRun(toAgentRequestMap(request));
        return toAgentTurnResponse(raw);
    }

    @Override
    public cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels.AgentTurnResponse streamAgentTurn(
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels.AgentTurnRequest request,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentStreamEventVO> eventListener,
        java.util.function.BooleanSupplier cancelled
    ) {
        java.util.Map<String, Object> raw = gateway.agentStream(
            toAgentRequestMap(request),
            (ev, payload) -> {
                if (eventListener != null) {
                    eventListener.accept(new cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentStreamEventVO(ev, payload));
                }
            },
            cancelled
        );
        return toAgentTurnResponse(raw);
    }

    private static final com.fasterxml.jackson.databind.ObjectMapper AGENT_JSON = new com.fasterxml.jackson.databind.ObjectMapper();

    private static java.util.Map<String, Object> toAgentRequestMap(cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels.AgentTurnRequest req) {
        java.util.Map<String, Object> body = new java.util.LinkedHashMap<>();
        body.put("question", req.question());
        List<java.util.Map<String, Object>> hist = new ArrayList<>();
        if (req.history() != null) {
            for (var h : req.history()) {
                java.util.Map<String, Object> item = new java.util.LinkedHashMap<>();
                item.put("role", h.role());
                item.put("content", h.content());
                if (h.turnSummary() != null && !h.turnSummary().isEmpty()) {
                    item.put("turnSummary", h.turnSummary());
                }
                hist.add(item);
            }
        }
        body.put("history", hist);
        if (req.rollingSummary() != null && !req.rollingSummary().isEmpty()) body.put("rollingSummary", req.rollingSummary());
        if (req.userPreferences() != null && !req.userPreferences().isEmpty()) body.put("userPreferences", req.userPreferences());
        if (req.uiCanvasState() != null && !req.uiCanvasState().isEmpty()) body.put("uiCanvasState", req.uiCanvasState());
        body.put("javaToolBaseUrl", req.javaToolBaseUrl());
        body.put("capabilityToken", req.capabilityToken());
        // 内部知识文档标题物理零外发：绝不向 Python 推理进程发送 nonPublicTitles
        body.put("nonPublicTitles", List.of());
        body.put("enableIntelligentUi", req.enableIntelligentUi());
        if (req.preVerifiedCandidates() != null && !req.preVerifiedCandidates().isEmpty()) {
            body.put("preVerifiedCandidates", req.preVerifiedCandidates());
        }
        return body;
    }

    @SuppressWarnings("unchecked")
    private static cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels.AgentTurnResponse toAgentTurnResponse(java.util.Map<String, Object> raw) {
        require(raw != null, ResponseCode.AI_UNAVAILABLE);
        String answer = raw.get("answer") instanceof String s ? s : "";
        String mode = raw.get("mode") instanceof String s ? s : "AGENT_V5";
        java.util.Map<String, Object> lockedDraft = raw.get("lockedDraft") instanceof java.util.Map<?, ?> m ? (java.util.Map<String, Object>) m : null;
        List<java.util.Map<String, Object>> artifacts = raw.get("artifacts") instanceof List<?> l ? (List<java.util.Map<String, Object>>) l : List.of();
        List<java.util.Map<String, Object>> citations = raw.get("citations") instanceof List<?> l ? (List<java.util.Map<String, Object>>) l : List.of();
        List<java.util.Map<String, Object>> toolTrace = raw.get("toolTrace") instanceof List<?> l ? (List<java.util.Map<String, Object>>) l : List.of();
        String turnSummaryJson = safeToJson("turnSummary", raw.get("turnSummary"));
        String thoughtSummaryJson = safeToJson("thoughtSummary", raw.get("thoughtSummary"));
        long latencyMs = raw.get("latencyMs") instanceof Number n ? n.longValue() : 0L;
        return new cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels.AgentTurnResponse(
            answer,
            mode,
            lockedDraft,
            artifacts,
            citations,
            toolTrace,
            turnSummaryJson,
            thoughtSummaryJson,
            null,
            latencyMs
        );
    }

    private static String safeToJson(String field, Object obj) {
        if (obj == null) return null;
        try {
            return AGENT_JSON.writeValueAsString(obj);
        } catch (Exception ex) {
            log.warn("ai_agent_summary_serialize_failed field={} diagnostic={}", field, FailureDiagnostics.describe(ex));
            return null;
        }
    }

    private static boolean text(String value, int max) {
        return value != null && !value.isBlank() && value.codePointCount(0, value.length()) <= max;
    }

    private static boolean optional(String value, int max) {
        return value == null || value.length() <= max;
    }
}
