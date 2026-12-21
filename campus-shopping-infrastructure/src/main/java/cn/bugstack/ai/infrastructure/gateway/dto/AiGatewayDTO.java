package cn.bugstack.ai.infrastructure.gateway.dto;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;
import java.util.Map;

/** Java 与 Python 的明确 JSON 协议，不包含凭证或数据库连接信息。 */
public final class AiGatewayDTO {

    private AiGatewayDTO() {}

    public record Offer(
        String skuId,
        String merchantId,
        String title,
        String specKey,
        String description,
        java.util.Map<String, String> attributes,
        long priceCent,
        long available
    ) {
        public Offer(String skuId, String merchantId, String title, String specKey, String description, long priceCent, long available) {
            this(skuId, merchantId, title, specKey, description, java.util.Map.of(), priceCent, available);
        }
    }

    public record History(String role, String content) {}

    public record PriorProposalItem(String skuId, String title, String specKey, long priceCent, String merchantId) {}

    public record PriorProposal(String proposalId, long totalPriceCent, List<PriorProposalItem> items) {
        public PriorProposal {
            items = items == null ? List.of() : List.copyOf(items);
        }
    }

    /** 透传给 Python AI 的客户端画布交互态（严格 camelCase，不替代服务端交易与库存复验）。 */
    public record UiState(
        @JsonInclude(JsonInclude.Include.NON_EMPTY) List<String> selectedSkuIds,
        @JsonInclude(JsonInclude.Include.NON_EMPTY) java.util.Map<String, Integer> itemQuantities,
        @JsonInclude(JsonInclude.Include.NON_NULL) String activeCanvasTab
    ) {
        public UiState {
            selectedSkuIds = selectedSkuIds == null ? List.of() : List.copyOf(selectedSkuIds);
            itemQuantities =
                itemQuantities == null || itemQuantities.isEmpty()
                    ? java.util.Map.of()
                    : java.util.Collections.unmodifiableMap(new java.util.LinkedHashMap<>(itemQuantities));
        }
    }

    public record Query(
        String question,
        List<String> allowedDocumentIds,
        List<Offer> offers,
        List<History> history,
        String retrievalQuery,
        List<String> semanticSkuIds,
        List<String> externalDocumentIds,
        boolean answerPreview,
        boolean streamText,
        boolean streamBlocks,
        @JsonInclude(JsonInclude.Include.NON_NULL) PriorProposal priorProposal,
        @JsonInclude(JsonInclude.Include.NON_EMPTY) List<String> excludeSkuIds,
        @JsonInclude(JsonInclude.Include.NON_NULL) UiState uiState
    ) {
        public Query {
            excludeSkuIds = excludeSkuIds == null ? List.of() : List.copyOf(excludeSkuIds);
        }

        public Query(
            String question,
            List<String> allowedDocumentIds,
            List<Offer> offers,
            List<History> history,
            String retrievalQuery,
            List<String> semanticSkuIds,
            List<String> externalDocumentIds,
            boolean answerPreview,
            boolean streamText,
            boolean streamBlocks,
            PriorProposal priorProposal,
            List<String> excludeSkuIds
        ) {
            this(
                question,
                allowedDocumentIds,
                offers,
                history,
                retrievalQuery,
                semanticSkuIds,
                externalDocumentIds,
                answerPreview,
                streamText,
                streamBlocks,
                priorProposal,
                excludeSkuIds,
                null
            );
        }

        public Query(
            String question,
            List<String> allowedDocumentIds,
            List<Offer> offers,
            List<History> history,
            String retrievalQuery,
            List<String> semanticSkuIds,
            List<String> externalDocumentIds,
            boolean answerPreview,
            boolean streamText,
            boolean streamBlocks,
            PriorProposal priorProposal
        ) {
            this(
                question,
                allowedDocumentIds,
                offers,
                history,
                retrievalQuery,
                semanticSkuIds,
                externalDocumentIds,
                answerPreview,
                streamText,
                streamBlocks,
                priorProposal,
                List.of()
            );
        }

        public Query(
            String question,
            List<String> allowedDocumentIds,
            List<Offer> offers,
            List<History> history,
            String retrievalQuery,
            List<String> semanticSkuIds,
            List<String> externalDocumentIds,
            boolean answerPreview,
            boolean streamText,
            boolean streamBlocks
        ) {
            this(
                question,
                allowedDocumentIds,
                offers,
                history,
                retrievalQuery,
                semanticSkuIds,
                externalDocumentIds,
                answerPreview,
                streamText,
                streamBlocks,
                null,
                List.of()
            );
        }

        public Query(
            String question,
            List<String> allowedDocumentIds,
            List<Offer> offers,
            List<History> history,
            String retrievalQuery,
            List<String> semanticSkuIds,
            List<String> externalDocumentIds,
            boolean answerPreview,
            boolean streamText
        ) {
            this(
                question,
                allowedDocumentIds,
                offers,
                history,
                retrievalQuery,
                semanticSkuIds,
                externalDocumentIds,
                answerPreview,
                streamText,
                false,
                null,
                List.of()
            );
        }

        public Query(
            String question,
            List<String> allowedDocumentIds,
            List<Offer> offers,
            List<History> history,
            String retrievalQuery,
            List<String> semanticSkuIds,
            List<String> externalDocumentIds,
            boolean answerPreview
        ) {
            this(
                question,
                allowedDocumentIds,
                offers,
                history,
                retrievalQuery,
                semanticSkuIds,
                externalDocumentIds,
                answerPreview,
                false,
                false,
                null,
                List.of()
            );
        }

        public Query(
            String question,
            List<String> allowedDocumentIds,
            List<Offer> offers,
            List<History> history,
            String retrievalQuery,
            List<String> semanticSkuIds,
            List<String> externalDocumentIds
        ) {
            this(question, allowedDocumentIds, offers, history, retrievalQuery, semanticSkuIds, externalDocumentIds, true, false, false, null, List.of());
        }
    }

    public record RecallRequest(
        String question,
        List<History> history,
        @JsonInclude(JsonInclude.Include.NON_NULL) PriorProposal priorProposal,
        @JsonInclude(JsonInclude.Include.NON_EMPTY) List<String> excludeSkuIds,
        @JsonInclude(JsonInclude.Include.NON_NULL) UiState uiState
    ) {
        public RecallRequest {
            history = history == null ? List.of() : List.copyOf(history);
            excludeSkuIds = excludeSkuIds == null ? List.of() : List.copyOf(excludeSkuIds);
        }

        public RecallRequest(String question, List<History> history, PriorProposal priorProposal, List<String> excludeSkuIds) {
            this(question, history, priorProposal, excludeSkuIds, null);
        }

        public RecallRequest(String question, List<History> history) {
            this(question, history, null, List.of(), null);
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record RecallResponse(String query, List<String> terms, Diagnostics llmMeta) {
        public RecallResponse(String query, List<String> terms) {
            this(query, terms, null);
        }
    }

    public record ProductIndex(String productId, String merchantId, String title, String description, String categoryCode, List<String> specs) {}

    public record ProductIndexRequest(List<ProductIndex> products) {}

    public record ProductDeleteRequest(List<String> productIds) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record VectorMeta(
        String configuredBackend,
        String effectiveBackend,
        String indexType,
        String embeddingModel,
        int embeddingDim,
        boolean degraded,
        String degradeReason,
        boolean fallbackValidated,
        int vectorCountScanned,
        long latencyMs
    ) {}

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ProductSearchFilters(
        List<String> merchantIds,
        List<String> categoryCodes,
        Map<String, String> attributes,
        Long minPriceCent,
        Long maxPriceCent,
        Boolean onlyActive
    ) {}

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ProductSearch(String query, int limit, ProductSearchFilters filters) {
        public ProductSearch(String query, int limit) {
            this(query, limit, null);
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record ProductSearchResult(
        List<String> productIds,
        String mode,
        Map<String, Integer> productRanks,
        Map<String, Double> scores,
        VectorMeta vectorMeta
    ) {
        public ProductSearchResult(List<String> productIds, String mode, Map<String, Integer> productRanks) {
            this(productIds, mode, productRanks, Map.of(), null);
        }

        public ProductSearchResult(List<String> productIds, String mode) {
            this(productIds, mode, Map.of(), Map.of(), null);
        }
    }

    public record Citation(
        String documentId,
        String chunkId,
        String title,
        String snippet,
        double score,
        int documentVersion,
        int ordinal,
        String contentHash
    ) {
        /** 旧 Python 响应缺少新字段时，明确回落到旧协议值。 */
        @JsonCreator
        public Citation(
            @JsonProperty("documentId") String documentId,
            @JsonProperty("chunkId") String chunkId,
            @JsonProperty("title") String title,
            @JsonProperty("snippet") String snippet,
            @JsonProperty("score") double score,
            @JsonProperty("documentVersion") Integer documentVersion,
            @JsonProperty("ordinal") Integer ordinal,
            @JsonProperty("contentHash") String contentHash
        ) {
            this(
                documentId,
                chunkId,
                title,
                snippet,
                score,
                documentVersion == null ? 1 : documentVersion,
                ordinal == null ? -1 : ordinal,
                contentHash == null ? "" : contentHash
            );
        }

        public Citation(String documentId, String chunkId, String title, String snippet, double score) {
            this(documentId, chunkId, title, snippet, score, 1, -1, "");
        }
    }

    public record Recommendation(String skuId, int quantity, String reason) {}

    /** 流式输出过程中的可选候选提案预览载荷；不替代最终已完成答案的 Java 事实复核。 */
    public record ProposalPreview(List<Recommendation> recommendations, String note, Long budgetMaxCent) {
        public ProposalPreview {
            recommendations = recommendations == null ? List.of() : List.copyOf(recommendations);
            note = note == null ? "" : note;
            budgetMaxCent = budgetMaxCent != null && budgetMaxCent > 0L ? budgetMaxCent : null;
        }

        public ProposalPreview(List<Recommendation> recommendations, String note) {
            this(recommendations, note, null);
        }
    }

    /** Python 返回的有序内容块（Markdown 文本块或待 Java 权威水合的 UI 草稿块）。 */
    public record MessageBlock(String id, String kind, String text, String component, String status, java.util.Map<String, Object> props) {
        public MessageBlock {
            id = id == null || id.isBlank() ? "blk-0" : id.trim();
            kind = "ui".equals(kind) ? "ui" : "markdown";
            text = text == null ? "" : text;
            component = component == null || component.isBlank() ? null : component.trim();
            status = status == null || status.isBlank() ? ("ui".equals(kind) ? "hydrated" : "done") : status.trim();
            props = props == null ? java.util.Map.of() : props;
        }
    }

    /** Python 流式块级 SSE 事件（block_start / block_delta / ui_block / block_end）。 */
    public record StreamBlockEvent(
        String eventType,
        String blockId,
        int index,
        String kind,
        String component,
        String status,
        String text,
        java.util.Map<String, Object> props
    ) {
        public StreamBlockEvent {
            eventType = eventType == null || eventType.isBlank() ? "block_delta" : eventType.trim();
            blockId = blockId == null || blockId.isBlank() ? "blk-0" : blockId.trim();
            index = Math.max(0, index);
            kind = "ui".equals(kind) ? "ui" : "markdown";
            component = component == null || component.isBlank() ? null : component.trim();
            status = status == null || status.isBlank() ? "streaming" : status.trim();
            text = text == null ? "" : text;
            props = props == null ? java.util.Map.of() : props;
        }
    }

    /** Python 流式事实阶段遥测事件（event: stage）；进入领域层前须执行白名单与脱敏清洗。 */
    public record StreamStage(String stage, String detail, Integer candidateCount, Integer merchantCount) {}

    /** 流式输出过程中的独立安全回滚事件载荷；用于替换当前展示文本与结构化 blocks[] 并按需清理预览卡片。 */
    public record StreamReset(String reason, boolean clearPreview, String replacementText, int revision, List<MessageBlock> replacementBlocks) {
        public StreamReset {
            reason = reason == null || reason.isBlank() ? "STREAM_RECONCILED" : reason.trim();
            replacementText = replacementText == null ? "" : replacementText;
            revision = Math.max(1, revision);
            replacementBlocks = replacementBlocks == null ? List.of() : List.copyOf(replacementBlocks);
        }

        public StreamReset(String reason, boolean clearPreview, String replacementText, int revision) {
            this(reason, clearPreview, replacementText, revision, List.of());
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Diagnostics(
        String answerSource,
        String fallbackReason,
        String genUiParseStatus,
        Integer droppedBlockCount,
        String providerHost,
        String model,
        Integer promptTokens,
        Integer completionTokens,
        Integer reasoningTokens,
        Integer totalTokens,
        Integer upstreamHttpStatus,
        Integer llmCalls,
        Integer primaryLlmCalls,
        Integer auxLlmCalls,
        Integer upstreamHttpRequests,
        Integer retryCount,
        Integer succeededCalls,
        Integer failedCalls,
        Integer usageMissingCalls,
        String usageStatus,
        String usageSource
    ) {
        public Diagnostics(
            String answerSource,
            String fallbackReason,
            String genUiParseStatus,
            Integer droppedBlockCount,
            String providerHost,
            String model,
            Integer promptTokens,
            Integer completionTokens,
            Integer totalTokens,
            Integer upstreamHttpStatus,
            Integer llmCalls
        ) {
            this(
                answerSource,
                fallbackReason,
                genUiParseStatus,
                droppedBlockCount,
                providerHost,
                model,
                promptTokens,
                completionTokens,
                null,
                totalTokens,
                upstreamHttpStatus,
                llmCalls,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null
            );
        }
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record Answer(
        String answer,
        String mode,
        String retrievalMode,
        String rewrittenQuery,
        String warning,
        List<Citation> citations,
        List<Recommendation> recommendations,
        long latencyMs,
        Long budgetMaxCent,
        Boolean specConstrained,
        List<MessageBlock> blocks,
        VectorMeta vectorMeta,
        Diagnostics diagnostics
    ) {
        public Answer {
            blocks = blocks == null ? List.of() : List.copyOf(blocks);
        }

        public Answer(
            String answer,
            String mode,
            String retrievalMode,
            String rewrittenQuery,
            String warning,
            List<Citation> citations,
            List<Recommendation> recommendations,
            long latencyMs,
            Long budgetMaxCent,
            Boolean specConstrained,
            List<MessageBlock> blocks,
            VectorMeta vectorMeta
        ) {
            this(
                answer,
                mode,
                retrievalMode,
                rewrittenQuery,
                warning,
                citations,
                recommendations,
                latencyMs,
                budgetMaxCent,
                specConstrained,
                blocks,
                vectorMeta,
                null
            );
        }

        public Answer(
            String answer,
            String mode,
            String retrievalMode,
            String rewrittenQuery,
            String warning,
            List<Citation> citations,
            List<Recommendation> recommendations,
            long latencyMs,
            Long budgetMaxCent,
            Boolean specConstrained,
            List<MessageBlock> blocks
        ) {
            this(
                answer,
                mode,
                retrievalMode,
                rewrittenQuery,
                warning,
                citations,
                recommendations,
                latencyMs,
                budgetMaxCent,
                specConstrained,
                blocks,
                null,
                null
            );
        }

        public Answer(
            String answer,
            String mode,
            String retrievalMode,
            String rewrittenQuery,
            String warning,
            List<Citation> citations,
            List<Recommendation> recommendations,
            long latencyMs,
            Long budgetMaxCent,
            Boolean specConstrained
        ) {
            this(
                answer,
                mode,
                retrievalMode,
                rewrittenQuery,
                warning,
                citations,
                recommendations,
                latencyMs,
                budgetMaxCent,
                specConstrained,
                List.of(),
                null,
                null
            );
        }

        public Answer(
            String answer,
            String mode,
            String retrievalMode,
            String rewrittenQuery,
            String warning,
            List<Citation> citations,
            List<Recommendation> recommendations,
            long latencyMs
        ) {
            this(answer, mode, retrievalMode, rewrittenQuery, warning, citations, recommendations, latencyMs, null, null, List.of(), null, null);
        }
    }

    public record Index(String documentId, String title, String content, int documentVersion, boolean externalAllowed) {
        public Index(String documentId, String title, String content, boolean externalAllowed) {
            this(documentId, title, content, 1, externalAllowed);
        }

        public Index(String documentId, String title, String content) {
            this(documentId, title, content, 1, false);
        }
    }

    public record Extract(String filename, String contentType, String base64) {}

    public record Extracted(String text) {}

    public record ProductIndexResult(int indexed, int unchanged, String mode) {}

    public record ProductDeleteResult(Integer deleted, String mode) {}

    public record KnowledgeIndexResult(Integer chunks, String mode) {}

    public record ImageSearchOffer(
        String productId,
        String title,
        String categoryCode,
        String description,
        List<String> specs,
        long minPriceCent,
        long totalAvailable
    ) {}

    public record ImageSearchRequest(String filename, String contentType, String base64, String hint, int limit, List<ImageSearchOffer> offers) {}

    public record ImageSearchResponse(
        String mode,
        String recognizedName,
        String recognizedCategory,
        List<String> keywords,
        String summary,
        List<String> productIds,
        String warning
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record VectorRuntimeResponse(
        String configuredBackend,
        String failurePolicy,
        boolean embeddingConfigured,
        String embeddingModel,
        int embeddingDim,
        String productCollection,
        String knowledgeCollection,
        int exactMaxMemoryMb,
        int exactProductCount,
        int exactKnowledgeChunkCount,
        Boolean milvusHealthy
    ) {}

    public record VectorEmbedItem(String id, long sourceVersion, String contentHash, String text) {}

    public record VectorEmbedRequest(String inputType, List<VectorEmbedItem> items) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record VectorEmbeddedItem(String id, long sourceVersion, String contentHash, String vectorBase64, double vectorNorm) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record VectorEmbedResponse(String embeddingModel, int embeddingDim, String encoding, List<VectorEmbeddedItem> vectors) {}

    public record KnowledgeChunkEmbedRequest(String documentId, int documentVersion, String title, String content, boolean externalAllowed) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record EmbeddedChunkItem(String chunkId, int ordinal, String title, String body, String contentHash, String vectorBase64, double vectorNorm) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record KnowledgeChunkEmbedResponse(
        String documentId,
        int documentVersion,
        String embeddingModel,
        int embeddingDim,
        String encoding,
        List<EmbeddedChunkItem> chunks
    ) {}

    public record ProductFilterMeta(long minPriceCent, Map<String, String> attributes) {}

    public record ProductVectorUpsertItem(
        String productId,
        String merchantId,
        String categoryCode,
        @JsonProperty("isActive") boolean isActive,
        long sourceVersion,
        String contentHash,
        ProductFilterMeta filterMeta,
        String vectorBase64,
        double vectorNorm,
        String indexText
    ) {}

    public record ProductVectorUpsertRequest(String embeddingModel, int embeddingDim, List<ProductVectorUpsertItem> items) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record ProductVectorUpsertResponse(int upserted, Integer skippedStale, String backend, String collection) {}

    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record ProductVectorDeleteItem(String productId, Long sourceVersion) {}

    public record ProductVectorDeleteRequest(List<ProductVectorDeleteItem> items) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record ProductVectorDeleteResponse(Integer deleted, Integer evicted, String backend, String collection, Boolean degraded) {}

    public record KnowledgeChunkUpsertItem(
        String chunkId,
        String documentId,
        String rootId,
        String baseId,
        String merchantId,
        String visibility,
        int documentVersion,
        long sourceVersion,
        int ordinal,
        String title,
        String body,
        String contentHash,
        boolean externalAllowed,
        @JsonProperty("isActive") boolean isActive,
        String vectorBase64,
        double vectorNorm
    ) {}

    public record KnowledgeVectorUpsertRequest(String embeddingModel, int embeddingDim, List<KnowledgeChunkUpsertItem> items) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record KnowledgeVectorUpsertResponse(int upserted, String backend, String collection) {}

    public record KnowledgeVectorDeleteRequest(String documentId) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    public record KnowledgeVectorDeleteResponse(Boolean deleted, Integer evicted, String backend, String collection) {}
}
