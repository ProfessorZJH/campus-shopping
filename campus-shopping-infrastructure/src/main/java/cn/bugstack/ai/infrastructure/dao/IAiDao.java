package cn.bugstack.ai.infrastructure.dao;

import cn.bugstack.ai.infrastructure.dao.po.ConversationPO;
import cn.bugstack.ai.infrastructure.dao.po.ConversationTurnStatusPO;
import cn.bugstack.ai.infrastructure.dao.po.DocumentRootPO;
import cn.bugstack.ai.infrastructure.dao.po.KnowledgeBasePO;
import cn.bugstack.ai.infrastructure.dao.po.KnowledgeDocumentPO;
import cn.bugstack.ai.infrastructure.dao.po.KnowledgeIndexStatusCountPO;
import cn.bugstack.ai.infrastructure.dao.po.MessageCitationPO;
import cn.bugstack.ai.infrastructure.dao.po.MessagePO;
import cn.bugstack.ai.infrastructure.dao.po.ProposalPO;
import cn.bugstack.ai.infrastructure.dao.po.UserPreferenceMemoryPO;
import java.time.Instant;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

/** 数据访问映射，业务决定由领域服务作出。 */
@Mapper
public interface IAiDao {
    int reserveBaseQuota();
    int baseInsert(@Param("p") KnowledgeBasePO p, @Param("creator") String creator);
    List<KnowledgeBasePO> bases();
    KnowledgeBasePO base(@Param("id") String id);
    int rootInsert(@Param("id") String id, @Param("base") String base);
    DocumentRootPO root(@Param("id") String id);
    int incrementVersion(@Param("id") String id);
    int documentInsert(@Param("p") KnowledgeDocumentPO p);
    KnowledgeDocumentPO document(@Param("id") String id);
    KnowledgeDocumentPO lockDocument(@Param("id") String id);
    int ensureUsage(@Param("owner") String owner);
    String lockUsage(@Param("owner") String owner);
    int reserveDocumentQuota(
        @Param("owner") String owner,
        @Param("bytes") long bytes,
        @Param("maxDocuments") int maxDocuments,
        @Param("maxBytes") long maxBytes
    );
    int reserveIndexRate(@Param("owner") String owner, @Param("limit") int limit);
    List<String> activeIndexes(@Param("owner") String owner);
    List<KnowledgeDocumentPO> documents(@Param("base") String base, @Param("offset") int offset, @Param("limit") int limit);
    long countDocuments(@Param("base") String base);
    List<KnowledgeIndexStatusCountPO> countDocumentsByIndexStatus();
    List<KnowledgeDocumentPO> visibleScope(@Param("baseIds") List<String> baseIds);
    List<KnowledgeDocumentPO> documentsByIds(@Param("ids") List<String> ids);
    int beginIndex(@Param("id") String id, @Param("attempt") String attempt);
    int completeIndex(@Param("id") String id, @Param("attempt") String attempt, @Param("status") String status, @Param("error") String error);
    int documentState(@Param("id") String id, @Param("status") String status);
    int activeDocument(@Param("root") String root, @Param("id") String id);
    int conversationInsert(@Param("p") ConversationPO p);
    ConversationPO conversation(@Param("id") String id);
    List<ConversationPO> conversations(@Param("user") String user, @Param("offset") int offset, @Param("size") int size);
    List<MessagePO> messages(@Param("conversation") String conversation, @Param("limit") int limit);
    List<MessageCitationPO> messageCitations(@Param("messageIds") List<String> messageIds);
    int conversationActivity(
        @Param("id") String id,
        @Param("actor") String actor,
        @Param("lastActiveAt") Instant lastActiveAt,
        @Param("summary") String summary
    );
    int conversationRename(@Param("conversationId") String conversationId, @Param("userId") String userId, @Param("title") String title);
    int conversationRollingSummary(@Param("id") String id, @Param("actor") String actor, @Param("rollingSummaryJson") String rollingSummaryJson);
    int claimTurn(@Param("id") String id, @Param("actor") String actor, @Param("token") String token);
    int finishTurn(@Param("id") String id, @Param("actor") String actor, @Param("token") String token);
    int releaseTurn(@Param("id") String id, @Param("actor") String actor, @Param("token") String token);
    ConversationTurnStatusPO turnStatus(@Param("id") String id, @Param("actor") String actor);
    int countActiveTurnToken(@Param("id") String id, @Param("actor") String actor, @Param("token") String token);
    int requestTurnCancel(@Param("id") String id, @Param("actor") String actor);
    int messageInsert(@Param("p") MessagePO p);
    int messageCitationsInsert(@Param("rows") List<MessageCitationPO> rows);
    int proposalInsert(@Param("p") ProposalPO p);
    ProposalPO proposal(@Param("id") String id, @Param("lock") boolean lock);
    int proposalState(@Param("id") String id, @Param("status") String status, @Param("selectionHash") String selectionHash);
    List<ProposalPO> proposals(@Param("user") String user, @Param("conversation") String conversation);
    UserPreferenceMemoryPO userPreferenceMemory(@Param("userId") String userId);
    int userPreferenceMemoryInsert(@Param("p") UserPreferenceMemoryPO p);
    int userPreferenceMemoryUpdate(
        @Param("userId") String userId,
        @Param("preferencesJson") String preferencesJson,
        @Param("expectedVersion") int expectedVersion
    );
    int userPreferenceMemoryDelete(@Param("userId") String userId);
}
