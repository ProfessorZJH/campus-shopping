package cn.bugstack.ai.cases.shoppingai;

import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.cases.shoppingai.model.KnowledgeDebugResult;
import cn.bugstack.ai.cases.shoppingai.model.ProposalView;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamBlockEventVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamStageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import java.util.List;
import java.util.Map;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongConsumer;

/** 导购问答只产生提案，明确确认后才允许调用购物车写能力。 */
public interface IShoppingAiCase {
    ChatResult chat(String actor, String conversation, String question);

    /** 是否原生支持携带客户端画布双向 uiState；默认 false 以兼容既有测试替身。 */
    default boolean supportsUiState() {
        return false;
    }

    /** 导购问答并可选携带清洗后的画布双向交互态；旧调用方继续复用三参 chat。 */
    default ChatResult chat(String actor, String conversation, String question, AiUiStateVO uiState) {
        return chat(actor, conversation, question);
    }

    KnowledgeDebugResult debugRetrieval(String actor, String question, boolean answerPreview);
    ChatResult chatStream(String actor, String conversation, String question, Consumer<String> conversationReady, LongConsumer progress);

    default ChatResult chatStream(
        String actor,
        String conversation,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        LongConsumer progress
    ) {
        return chatStream(actor, conversation, question, conversationReady, progress);
    }

    default ChatResult chatStream(
        String actor,
        String conversation,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        LongConsumer progress
    ) {
        return chatStream(actor, conversation, question, conversationReady, stageListener, progress);
    }

    /** 流式导购并可选透传经 Java 复核的候选提案预览；旧调用方继续复用原有重载。 */
    default ChatResult chatStream(
        String actor,
        String conversation,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        LongConsumer progress
    ) {
        return chatStream(actor, conversation, question, conversationReady, stageListener, deltaListener, progress);
    }

    /** 是否原生支持独立安全回滚 reset 事件；默认 false 以向后兼容仅实现或 mock 旧 8 参重载的调用方。 */
    default boolean supportsStreamReset() {
        return false;
    }

    /** 流式导购并支持透传独立安全回滚 reset 事件；旧调用方继续复用原有重载。 */
    default ChatResult chatStream(
        String actor,
        String conversation,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        LongConsumer progress
    ) {
        return chatStream(actor, conversation, question, conversationReady, stageListener, deltaListener, proposalPreviewListener, progress);
    }

    /** 是否原生支持流式穿插生成式 UI 块级事件（block_start / block_delta / ui_block / block_end）。 */
    default boolean supportsStreamBlocks() {
        return false;
    }

    /** 流式导购并支持透传经服务端水合的块级 GenUI 事件与独立 reset 事件；旧调用方继续复用原有重载。 */
    default ChatResult chatStream(
        String actor,
        String conversation,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<AiStreamBlockEventVO> blockEventListener,
        LongConsumer progress
    ) {
        return chatStream(actor, conversation, question, conversationReady, stageListener, deltaListener, proposalPreviewListener, resetListener, progress);
    }

    /** 是否原生支持携带画布 uiState 与结构化事实阶段遥测 stage 事件的流式导购。 */
    default boolean supportsStreamStageTelemetry() {
        return false;
    }

    /** 流式导购并支持双向 uiState、结构化事实阶段遥测、块级 GenUI 事件与独立 reset 事件；旧调用方继续复用原有重载。 */
    default ChatResult chatStream(
        String actor,
        String conversation,
        String question,
        AiUiStateVO uiState,
        Consumer<String> conversationReady,
        Consumer<AiStreamStageVO> stageEventListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<AiStreamBlockEventVO> blockEventListener,
        LongConsumer progress
    ) {
        Consumer<String> legacyStage = stageEventListener == null ? null : stage -> stageEventListener.accept(AiStreamStageVO.of(stage));
        return chatStream(
            actor,
            conversation,
            question,
            conversationReady,
            legacyStage,
            deltaListener,
            proposalPreviewListener,
            resetListener,
            blockEventListener,
            progress
        );
    }

    /** 是否原生支持客户端断连或轮次取消信号的实时透传；默认 false 以兼容既有测试替身。 */
    default boolean supportsStreamCancellation() {
        return false;
    }

    /** 是否启用 Agent v5 原生 Tool-Calling 循环与 SSE v3 六事件协议。 */
    default boolean supportsAgentV5() {
        return false;
    }

    /** Agent v5 SSE v3 流式导购入口（直接透传 thought_delta / tool_call / tool_result / artifact_locked / answer_delta）。 */
    default ChatResult chatAgentStream(
        String actor,
        String conversation,
        String question,
        AiUiStateVO uiState,
        Consumer<String> conversationReady,
        Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentStreamEventVO> agentEventListener,
        BooleanSupplier cancelled
    ) {
        throw new cn.bugstack.ai.types.exception.AppException(cn.bugstack.ai.types.enums.ResponseCode.AI_UNAVAILABLE);
    }

    /** 流式导购并透传客户端断连/取消信号（BooleanSupplier）；旧调用方继续复用原有重载。 */
    default ChatResult chatStream(
        String actor,
        String conversation,
        String question,
        AiUiStateVO uiState,
        Consumer<String> conversationReady,
        Consumer<AiStreamStageVO> stageEventListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<AiStreamBlockEventVO> blockEventListener,
        LongConsumer progress,
        BooleanSupplier cancelled
    ) {
        return chatStream(
            actor,
            conversation,
            question,
            uiState,
            conversationReady,
            stageEventListener,
            deltaListener,
            proposalPreviewListener,
            resetListener,
            blockEventListener,
            progress
        );
    }

    List<MessageVO> history(String actor, String conversation);
    List<ConversationVO> conversations(String actor, int page, int size);

    /** 重命名本人导购会话标题；校验 1..60 字与会话归属权。 */
    default ConversationVO renameConversation(String actor, String conversation, String title) {
        throw new cn.bugstack.ai.types.exception.AppException(cn.bugstack.ai.types.enums.ResponseCode.UN_ERROR);
    }

    ConversationTurnStatusVO turnStatus(String actor, String conversation);
    ConversationTurnStatusVO requestTurnCancel(String actor, String conversation);
    List<ProposalVO> proposals(String actor, String conversation);
    List<ProposalView> proposalViews(String actor, String conversation);
    ProposalVO confirm(String actor, String proposal, List<String> selectedSkus);

    /** 明确确认提案并可选按 SKU 指定加购数量（1..99），缺省回退提案默认数量。 */
    default ProposalVO confirm(String actor, String proposal, List<String> selectedSkus, Map<String, Integer> itemQuantities) {
        if (itemQuantities == null || itemQuantities.isEmpty()) {
            return confirm(actor, proposal, selectedSkus);
        }
        throw new cn.bugstack.ai.types.exception.AppException(cn.bugstack.ai.types.enums.ResponseCode.ILLEGAL_PARAMETER);
    }

    void reject(String actor, String proposal);

    /** 多模态以图搜商品：校验真实图片与用户身份，远端识别后由 MySQL 实时复验在售商品。 */
    default cn.bugstack.ai.cases.shoppingai.model.ImageSearchResult imageSearch(
        String actor,
        String filename,
        String contentType,
        byte[] bytes,
        String hint,
        String merchantId,
        int limit
    ) {
        throw new cn.bugstack.ai.types.exception.AppException(cn.bugstack.ai.types.enums.ResponseCode.AI_UNAVAILABLE);
    }

    /** 读取本人跨会话受控结构化偏好记忆。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO userMemory(String actor) {
        return cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO.empty(actor);
    }

    /** 删除本人单条偏好记忆胶囊。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO removeUserMemoryItem(String actor, String field, String value) {
        return cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO.empty(actor);
    }

    /** 清空本人全部偏好记忆。 */
    default cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO clearUserMemory(String actor) {
        return cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO.empty(actor);
    }
}
