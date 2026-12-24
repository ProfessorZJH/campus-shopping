package cn.bugstack.ai.cases.shoppingai.agent;

import java.util.List;
import java.util.Map;

/**
 * Campus Buyer Agent v5 最小正交 6-Tool 内部网关双向契约 DTO。
 * 所有工具严格限定为只读查询或只读推荐草稿复验，零交易写权限。
 */
public final class AgentToolContracts {

    private AgentToolContracts() {}

    public record SearchCatalogRequest(
        String query,
        String categoryCode,
        Long priceMinCent,
        Long priceMaxCent,
        Map<String, List<String>> attributes,
        Map<String, List<String>> excludedAttributes,
        List<String> excludeSkuIds,
        List<String> semanticSkuIds,
        List<String> semanticProductIds,
        String sort,
        Integer limit
    ) {
        public SearchCatalogRequest(
            String query,
            String categoryCode,
            Long priceMinCent,
            Long priceMaxCent,
            Map<String, List<String>> attributes,
            Map<String, List<String>> excludedAttributes,
            List<String> excludeSkuIds,
            List<String> semanticSkuIds,
            String sort,
            Integer limit
        ) {
            this(query, categoryCode, priceMinCent, priceMaxCent, attributes, excludedAttributes, excludeSkuIds, semanticSkuIds, List.of(), sort, limit);
        }
    }

    public record CatalogItemView(
        String skuId,
        String productId,
        String merchantId,
        String merchantName,
        String categoryCode,
        String title,
        String specKey,
        long priceCent,
        String priceYuan,
        String unitPriceLabel,
        long available,
        String imageUrl,
        Map<String, String> attributes
    ) {}

    public record SearchCatalogResponse(List<CatalogItemView> items, int totalMatched, int distinctMerchants) {}

    public record GetSkuDetailsRequest(List<String> skuIds) {}

    public record GetSkuDetailsResponse(List<CatalogItemView> items, List<String> unavailableSkuIds) {}

    public record SearchPolicyRequest(String query, Integer limit, List<PolicyHitCandidate> vectorHits) {}

    /** Python 侧向量/BM25 召回的知识切片候选（仅传 ID/分数，正文与权限均由 Java 权威核验）。 */
    public record PolicyHitCandidate(String documentId, String chunkId, int ordinal, double score) {}

    /** 物理零外发气闸后的知识响应项：external_allowed=0 时 redacted=true 且 title/snippet 物理为空。 */
    public record SafePolicyItem(
        String docRef,
        String documentId,
        String visibility,
        boolean redacted,
        String title,
        String snippet,
        Integer documentVersion,
        String chunkId,
        String contentHash,
        String notice
    ) {}

    public record SearchPolicyResponse(List<SafePolicyItem> items, boolean hasRedactedInternal) {}

    public record GetUserContextRequest(List<String> scopes, Map<String, Object> uiCanvasState) {}

    public record SafeOrderSummary(
        String orderId,
        String status,
        long payableCent,
        String payableYuan,
        String merchantName,
        String itemSummary,
        String createdAt
    ) {}

    public record PriorProposalSummary(String proposalId, String status, long totalCent, String totalYuan, List<PriorProposalSlot> items) {}

    public record PriorProposalSlot(int slot, String skuId, String title, String specKey, long priceCent, String priceYuan, int quantity) {}

    public record GetUserContextResponse(List<SafeOrderSummary> recentOrders, Map<String, Object> canvasState, PriorProposalSummary priorProposal) {}

    public record CartPlanItemInput(String skuId, int quantity) {}

    public record SimulateCartPlanRequest(List<CartPlanItemInput> items, Long budgetCent, Boolean sameStoreOnly, String optimize) {}

    public record CartPlanLineEvaluation(
        String skuId,
        String title,
        String merchantId,
        String merchantName,
        long unitPriceCent,
        int requestedQty,
        long availableStock,
        long lineTotalCent,
        boolean ok,
        String issueCode
    ) {}

    public record SimulateCartPlanResponse(
        boolean valid,
        long totalCent,
        String totalYuan,
        Long budgetCent,
        Long remainingBudgetCent,
        boolean withinBudget,
        boolean sameStore,
        int distinctMerchants,
        List<CartPlanLineEvaluation> lines,
        List<String> issues
    ) {}

    public record DraftItemInput(String skuId, int quantity, String badge, String reason) {}

    public record CommitDraftRequest(
        String planTitle,
        List<DraftItemInput> items,
        Long budgetCent,
        List<String> compareDims,
        List<String> citationDocumentIds,
        String renderMode
    ) {}

    public record LockedSlotItem(
        int slot,
        String skuId,
        String productId,
        String merchantId,
        String merchantName,
        String categoryCode,
        String title,
        String specKey,
        long priceCent,
        String priceYuan,
        String unitPriceLabel,
        long quoteVersion,
        int quantity,
        long available,
        String imageUrl,
        String badge,
        String reason,
        Map<String, String> attributes
    ) {}

    public record DraftRejectionDetail(String skuId, String code, String message) {}

    public record LockedDraftSnapshot(
        String draftId,
        String draftHash,
        String planTitle,
        String renderMode,
        long totalCent,
        String totalYuan,
        Long budgetCent,
        Long remainingBudgetCent,
        boolean sameStore,
        List<LockedSlotItem> items,
        List<String> compareDims,
        List<SafePolicyItem> citations,
        String signedPayload
    ) {}

    public record CommitDraftResponse(String status, LockedDraftSnapshot draft, List<DraftRejectionDetail> rejections, String feedbackMessage) {}
}
