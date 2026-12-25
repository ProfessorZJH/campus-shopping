package cn.bugstack.ai.domain.shoppingai.adapter.repository;

import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import java.time.Instant;
import java.util.List;

/** 按业务能力限定的领域端口。 */
public interface IConversationRepository {
    void createConversation(ConversationVO conversation);
    ConversationVO conversation(String id);
    List<ConversationVO> conversations(String user, int offset, int size);
    List<MessageVO> messages(String conversation, int limit);
    void append(MessageVO message);
    boolean updateActivity(String id, String actor, Instant lastActiveAt, String summary);
    boolean claimTurn(String id, String actor, String token);
    boolean finishTurn(ConversationTurnVO turn);
    void releaseTurn(ConversationTurnVO turn);
    ConversationTurnStatusVO turnStatus(String id, String actor);
    boolean requestTurnCancel(String id, String actor);

    /** 校验指定 turn_token 是否仍为该会话当前处于 RUNNING 且未过期的活跃租约令牌（不向外暴露令牌原文）。 */
    default boolean isTurnTokenActive(String id, String actor, String token) {
        return false;
    }

    /** 仅按归属人条件更新会话标题，不修改摘要或租约字段。 */
    default boolean renameConversation(String id, String actor, String title) {
        return false;
    }
}
