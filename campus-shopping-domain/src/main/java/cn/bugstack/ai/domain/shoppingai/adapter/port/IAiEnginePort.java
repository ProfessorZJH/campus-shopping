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

    /** 是否原生支持下游 GenUI 流式 ui_patch 事件回调；默认 false 以向后兼容旧端口实现或 mock。 */
    default boolean supportsUiPatch() {
        return false;
    }

    /** 流式查询并可选回调提案预览、reset 事件与 GenUI ui_patch 帧；旧端口默认回退为五参流式查询。 */
    default AiAnswerVO queryStream(
        AiQueryEntity query,
        LongConsumer progress,
        java.util.function.Consumer<String> deltaListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO> previewListener,
        java.util.function.Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO> resetListener,
        java.util.function.Consumer<java.util.Map<String, Object>> uiPatchListener
    ) {
        return queryStream(query, progress, deltaListener, previewListener, resetListener);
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

    /** 从 Java 商品领域获取公开快照以构建向量索引，不接受前端商品数据。 */
    void indexProducts(java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.ProductIndexVO> products);
    void deleteProducts(java.util.List<String> productIds);
    void index(String documentId, String title, String content);
    void index(String documentId, String title, String content, boolean externalAllowed);

    default void index(String documentId, String title, String content, int documentVersion, boolean externalAllowed) {
        index(documentId, title, content, externalAllowed);
    }

    String extract(String filename, String contentType, byte[] bytes);
}
