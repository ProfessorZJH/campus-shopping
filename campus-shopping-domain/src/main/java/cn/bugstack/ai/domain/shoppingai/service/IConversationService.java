package cn.bugstack.ai.domain.shoppingai.service;

import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import java.util.List;

/** 按业务能力限定的领域端口。 */
public interface IConversationService {
    ConversationVO conversation(String actor, String id, String question);
    List<ConversationVO> conversations(String actor, int page, int size);
    List<MessageVO> messages(String actor, String conversation, int limit);
    ConversationTurnVO beginTurn(String actor, String conversation, String question);

    default void appendTurn(ConversationTurnVO turn, String question, String answer, String accessFingerprint) {
        appendTurn(turn, question, answer, java.util.List.of(), accessFingerprint);
    }

    void appendTurn(
        ConversationTurnVO turn,
        String question,
        String answer,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO> citations,
        String accessFingerprint
    );

    default void appendTurn(
        ConversationTurnVO turn,
        String question,
        String answer,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO> citations,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO> blocks,
        String accessFingerprint
    ) {
        appendTurn(turn, question, answer, citations, accessFingerprint);
    }

    /** 在同一事务内先完成租约 CAS 校验再通过回调生成最终绑定了提案元数据的 blocks[]，并持久化脱敏诊断元数据。 */
    default void appendTurn(
        ConversationTurnVO turn,
        String question,
        String answer,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO> citations,
        String accessFingerprint,
        java.util.function.Supplier<java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO>> blocksAfterTurnClaimed,
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiTurnDiagnosticsVO diagnostics
    ) {
        appendTurn(turn, question, answer, citations, accessFingerprint, blocksAfterTurnClaimed);
    }

    /** 在同一事务内先完成租约 CAS 校验再通过回调生成最终绑定了提案元数据的 blocks[]，确保过期/取消令牌零脏写。 */
    default void appendTurn(
        ConversationTurnVO turn,
        String question,
        String answer,
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO> citations,
        String accessFingerprint,
        java.util.function.Supplier<java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO>> blocksAfterTurnClaimed
    ) {
        java.util.List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO> resolved =
            blocksAfterTurnClaimed == null ? java.util.List.of() : blocksAfterTurnClaimed.get();
        if (resolved == null || resolved.isEmpty()) {
            appendTurn(turn, question, answer, citations, accessFingerprint);
        } else {
            appendTurn(turn, question, answer, citations, resolved, accessFingerprint);
        }
    }

    void releaseTurn(ConversationTurnVO turn);
    ConversationTurnStatusVO turnStatus(String actor, String conversation);
    ConversationTurnStatusVO requestTurnCancel(String actor, String conversation);

    /** 实时校验指定 turn_token 是否仍为该会话当前 RUNNING 且未过期的活跃租约令牌（绝不暴露令牌原文）。 */
    default boolean isTurnTokenActive(String actor, String conversation, String turnToken) {
        return false;
    }

    /** 重命名本人导购会话标题；校验 1..60 字且禁止控制字符，仅会话归属人可操作。 */
    default ConversationVO renameConversation(String actor, String conversation, String title) {
        throw new cn.bugstack.ai.types.exception.AppException(cn.bugstack.ai.types.enums.ResponseCode.UN_ERROR);
    }
}
