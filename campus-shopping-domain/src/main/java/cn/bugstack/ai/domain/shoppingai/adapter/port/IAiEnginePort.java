package cn.bugstack.ai.domain.shoppingai.adapter.port;

import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import java.util.function.LongConsumer;

/** 远程 Python AI 引擎端口；与本地 Repository 明确分工。 */
public interface IAiEnginePort {
    cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO recall(
        String question,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO> history
    );

    /** 是否原生支持携带 priorProposal 与 excludeSkuIds 的多轮召回；默认 false 以兼容仅 mock 两参 recall 的测试替身。 */
    default boolean supportsContextualRecall() {
        return false;
    }

    /** 多轮上下文召回：可选透传上一轮提案摘要与明确排除的 SKU 列表，辅助 Python 生成精准替代召回词。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO recall(
        String question,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO> history,
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiPriorProposalVO priorProposal,
        java.util.List<String> excludeSkuIds
    ) {
        return recall(question, history);
    }

    /** 是否原生支持携带画布双向 uiState 的上下文召回；默认 false 以兼容既有测试替身。 */
    default boolean supportsUiStateRecall() {
        return false;
    }

    /** 多轮上下文召回：在 priorProposal 与 excludeSkuIds 基础上可选透传经清洗的画布 uiState。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO recall(
        String question,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO> history,
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiPriorProposalVO priorProposal,
        java.util.List<String> excludeSkuIds,
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO uiState
    ) {
        return recall(question, history, priorProposal, excludeSkuIds);
    }

    AiAnswerVO query(AiQueryEntity query);

    default AiAnswerVO query(AiQueryEntity query, boolean answerPreview) {
        return answerPreview ? query(query) : retrieve(query);
    }

    default AiAnswerVO retrieve(AiQueryEntity query) {
        return query(query);
    }

    /** 受控流式查询；供应商进度只以字节数回调，最终仍返回完整且已校验的答案。 */
    default AiAnswerVO queryStream(AiQueryEntity query, LongConsumer progress) {
        return query(query);
    }

    /** 流式查询并回调文本增量；不支持流式增量时回退为标准流式查询。 */
    default AiAnswerVO queryStream(AiQueryEntity query, LongConsumer progress, java.util.function.Consumer<String> deltaListener) {
        return queryStream(query, progress);
    }

    /** 流式查询并可选回调提案预览；不支持预览事件时回退为标准增量流式查询。 */
    default AiAnswerVO queryStream(
        AiQueryEntity query,
        LongConsumer progress,
        java.util.function.Consumer<String> deltaListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO> previewListener
    ) {
        return queryStream(query, progress, deltaListener);
    }

    /** 是否原生支持下游独立 reset 事件回调；默认 false 以向后兼容仅实现或 mock 旧重载的端口。 */
    default boolean supportsStreamReset() {
        return false;
    }

    /** 流式查询并可选回调提案预览与独立安全回滚 reset 事件；旧端口默认回退为四参流式查询。 */
    default AiAnswerVO queryStream(
        AiQueryEntity query,
        LongConsumer progress,
        java.util.function.Consumer<String> deltaListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO> previewListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO> resetListener
    ) {
        return queryStream(query, progress, deltaListener, previewListener);
    }

    /** 是否原生支持流式块级 GenUI 事件（block_start / block_delta / ui_block / block_end）。 */
    default boolean supportsStreamBlocks() {
        return false;
    }

    /** 流式查询并支持透传块级 GenUI 事件与独立安全回滚 reset 事件；旧端口默认回退为五参流式查询。 */
    default AiAnswerVO queryStream(
        AiQueryEntity query,
        LongConsumer progress,
        java.util.function.Consumer<String> deltaListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO> previewListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO> resetListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamBlockEventVO> blockEventListener
    ) {
        return queryStream(query, progress, deltaListener, previewListener, resetListener);
    }

    /** 是否原生支持透传下游 SSE 事实阶段遥测事件（event: stage）。 */
    default boolean supportsStreamStageEvents() {
        return false;
    }

    /** 流式查询并同时支持透传块级 GenUI 事件、reset 与下游事实阶段遥测 stage 事件。 */
    default AiAnswerVO queryStream(
        AiQueryEntity query,
        LongConsumer progress,
        java.util.function.Consumer<String> deltaListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO> previewListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO> resetListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamBlockEventVO> blockEventListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamStageVO> stageEventListener
    ) {
        return queryStream(query, progress, deltaListener, previewListener, resetListener, blockEventListener);
    }

    /** 是否原生支持向底层流式 HTTP/SSE 传输实时透传取消信号；默认 false 以兼容既有测试替身。 */
    default boolean supportsStreamCancellation() {
        return false;
    }

    /** 流式查询并向底层传输实时透传取消信号（客户端断连或轮次取消时及时中止上游流）。 */
    default AiAnswerVO queryStream(
        AiQueryEntity query,
        LongConsumer progress,
        java.util.function.Consumer<String> deltaListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO> previewListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO> resetListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamBlockEventVO> blockEventListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamStageVO> stageEventListener,
        java.util.function.BooleanSupplier cancelled
    ) {
        return queryStream(query, progress, deltaListener, previewListener, resetListener, blockEventListener, stageEventListener);
    }

    /** 只返回可能相关的商品ID，不包含价格与库存；故障时由调用者降级关键词检索。 */
    java.util.List<String> semanticProducts(String question, int limit);

    /** 保留语义检索返回的 1-based rank；旧实现默认按返回顺序标记为降级 rank。 */
    default java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO> semanticProductRanks(String question, int limit) {
        var ids = semanticProducts(question, limit);
        var result = new java.util.ArrayList<cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO>();
        for (int i = 0; i < ids.size(); i++) result.add(new cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO(ids.get(i), i + 1, true));
        return java.util.List.copyOf(result);
    }

    /** 双模式统一商品语义检索：返回候选 rank 与显式 vectorMeta 降级元数据。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels.SemanticSearchResult semanticProductSearch(String question, int limit) {
        return new cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels.SemanticSearchResult(semanticProductRanks(question, limit), "EXACT", null);
    }

    /** 是否原生支持 Agent v5 多轮 Tool-Calling 与 SSE v3 透明思考流。 */
    default boolean supportsAgentV5() {
        return false;
    }

    /** 同步执行 Agent v5 轮次。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels.AgentTurnResponse runAgentTurn(
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels.AgentTurnRequest request
    ) {
        throw new cn.bugstack.ai.types.exception.AppException(cn.bugstack.ai.types.enums.ResponseCode.AI_UNAVAILABLE);
    }

    /** 流式执行 Agent v5 轮次并透传 SSE v3 六类正交事件。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels.AgentTurnResponse streamAgentTurn(
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels.AgentTurnRequest request,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentStreamEventVO> eventListener,
        java.util.function.BooleanSupplier cancelled
    ) {
        return runAgentTurn(request);
    }

    /** Wave 2 运行态探针（GET /v1/vectors/runtime），用于模型/维度漂移检测。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.VectorRuntimeVO vectorRuntime() {
        throw new UnsupportedOperationException("vectorRuntime not implemented");
    }

    /** Wave 2 无状态批量文本向量化（POST /v1/vectors/embed）。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels.EmbedBatchResult embedVectors(
        String inputType,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels.EmbedItem> items
    ) {
        throw new UnsupportedOperationException("embedVectors not implemented");
    }

    /** Wave 2 无状态知识切片与向量化（POST /v1/vectors/knowledge/chunk-embed）；externalAllowed=false 物理零外发。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels.KnowledgeChunkEmbedResult chunkEmbedKnowledge(
        String documentId,
        int documentVersion,
        String title,
        String content,
        boolean externalAllowed
    ) {
        throw new UnsupportedOperationException("chunkEmbedKnowledge not implemented");
    }

    /** Wave 2 将已持久化的商品向量同步至 Milvus / 通知 Exact 刷新（POST /v1/vectors/products/upsert，零重复 Embedding）。 */
    default void upsertProductVectors(
        String embeddingModel,
        int embeddingDim,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels.ProductUpsertItem> items
    ) {
        throw new UnsupportedOperationException("upsertProductVectors not implemented");
    }

    /** Wave 2 确认删除 Milvus 商品向量（POST /v1/vectors/products/delete）。 */
    default void deleteProductVectors(java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels.ProductDeleteItem> items) {
        deleteProducts(items.stream().map(cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels.ProductDeleteItem::productId).toList());
    }

    /** Wave 2 提交后即时驱逐 Exact 内存索引与 Milvus 商品向量（POST /v1/vectors/products/invalidate）。 */
    default void invalidateProductVectors(java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels.ProductDeleteItem> items) {
        deleteProductVectors(items);
    }

    /** Wave 2 将外发白名单知识切片向量同步至 Milvus（POST /v1/vectors/knowledge/upsert，严禁传入 externalAllowed=false）。 */
    default void upsertKnowledgeVectors(
        String embeddingModel,
        int embeddingDim,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels.KnowledgeUpsertItem> items
    ) {
        throw new UnsupportedOperationException("upsertKnowledgeVectors not implemented");
    }

    /** Wave 2 删除/失效知识文档向量（POST /v1/vectors/knowledge/delete）。 */
    default void deleteKnowledgeVectors(String documentId) {}

    /** 从 Java 商品领域获取公开快照以构建向量索引，不接受前端商品数据。 */
    void indexProducts(java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.ProductIndexVO> products);
    void deleteProducts(java.util.List<String> productIds);
    void index(String documentId, String title, String content);
    void index(String documentId, String title, String content, boolean externalAllowed);

    default void index(String documentId, String title, String content, int documentVersion, boolean externalAllowed) {
        index(documentId, title, content, externalAllowed);
    }

    String extract(String filename, String contentType, byte[] bytes);

    /** 多模态以图搜商品：远端仅做视觉识别与候选排序，最终在售状态与价格库存由 Java 领域实时复验。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.AiImageSearchVO imageSearch(
        String filename,
        String contentType,
        byte[] bytes,
        String hint,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiImageSearchOfferVO> offers,
        int limit
    ) {
        return new cn.bugstack.ai.domain.shoppingai.model.valobj.AiImageSearchVO(
            "LOCAL_FALLBACK",
            "校园商品",
            "",
            java.util.List.of(),
            "当前未启用远端多模态视觉服务，已降级为本地目录检索",
            java.util.List.of(),
            "多模态视觉引擎未接入"
        );
    }
}
