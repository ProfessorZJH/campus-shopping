package cn.bugstack.ai.cases.shoppingai;

import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.cases.shoppingai.model.KnowledgeDebugResult;
import cn.bugstack.ai.cases.shoppingai.model.ProposalView;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import java.util.function.LongConsumer;

/** 导购问答只产生提案，明确确认后才允许调用购物车写能力。 */
public interface IShoppingAiCase {
    ChatResult chat(String actor, String conversation, String question);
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

    /** 是否原生支持 GenUI 流式 ui_patch 事件；默认 false 以向后兼容仅实现或 mock 旧 9 参重载的调用方。 */
    default boolean supportsUiPatch() {
        return false;
    }

    /** 流式导购并支持透传经 Java 权威门控净化与报价水合的 ui_patch 事件；旧调用方继续复用原有重载。 */
    default ChatResult chatStream(
        String actor,
        String conversation,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<Map<String, Object>> uiPatchListener,
        LongConsumer progress
    ) {
        return chatStream(actor, conversation, question, conversationReady, stageListener, deltaListener, proposalPreviewListener, resetListener, progress);
    }

    List<MessageVO> history(String actor, String conversation);
    List<ConversationVO> conversations(String actor, int page, int size);
    ConversationTurnStatusVO turnStatus(String actor, String conversation);
    ConversationTurnStatusVO requestTurnCancel(String actor, String conversation);
    List<ProposalVO> proposals(String actor, String conversation);
    List<ProposalView> proposalViews(String actor, String conversation);
    ProposalVO confirm(String actor, String proposal, List<String> selectedSkus);
    void reject(String actor, String proposal);
}
