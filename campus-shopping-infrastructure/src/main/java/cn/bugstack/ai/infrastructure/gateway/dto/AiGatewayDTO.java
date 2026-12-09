package cn.bugstack.ai.infrastructure.gateway.dto;

import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;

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

    public record Query(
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
            this(question, allowedDocumentIds, offers, history, retrievalQuery, semanticSkuIds, externalDocumentIds, answerPreview, false);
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
            this(question, allowedDocumentIds, offers, history, retrievalQuery, semanticSkuIds, externalDocumentIds, true, false);
        }
    }

    public record RecallRequest(String question, List<History> history) {}

    public record RecallResponse(String query, List<String> terms) {}

    public record ProductIndex(String productId, String merchantId, String title, String description, String categoryCode, List<String> specs) {}

    public record ProductIndexRequest(List<ProductIndex> products) {}

    public record ProductDeleteRequest(List<String> productIds) {}

    public record ProductSearch(String query, int limit) {}

    public record ProductSearchResult(List<String> productIds, String mode, java.util.Map<String, Integer> productRanks) {
        public ProductSearchResult(List<String> productIds, String mode) {
            this(productIds, mode, java.util.Map.of());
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
    public record ProposalPreview(List<Recommendation> recommendations, String note) {
        public ProposalPreview {
            recommendations = recommendations == null ? List.of() : List.copyOf(recommendations);
            note = note == null ? "" : note;
        }
    }

    /** 流式输出过程中的独立安全回滚事件载荷；用于替换当前展示文本并按需清理预览卡片。 */
    public record StreamReset(String reason, boolean clearPreview, String replacementText, int revision) {
        public StreamReset {
            reason = reason == null || reason.isBlank() ? "STREAM_RECONCILED" : reason.trim();
            replacementText = replacementText == null ? "" : replacementText;
            revision = Math.max(1, revision);
        }
    }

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
        Boolean specConstrained
    ) {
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
            this(answer, mode, retrievalMode, rewrittenQuery, warning, citations, recommendations, latencyMs, null, null);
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
}
