package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.time.Instant;

/** 消费者自己的导购会话。 */
public record ConversationVO(String id, String userId, String title, Instant createdAt, Instant lastActiveAt, String summary, String rollingSummaryJson) {
    public ConversationVO(String id, String userId, String title, Instant createdAt, Instant lastActiveAt, String summary) {
        this(id, userId, title, createdAt, lastActiveAt, summary, null);
    }

    public ConversationVO(String id, String userId, String title, Instant createdAt) {
        this(id, userId, title, createdAt, createdAt, "", null);
    }

    public ConversationVO {
        if (lastActiveAt == null) lastActiveAt = createdAt;
        if (summary == null) summary = "";
    }
}
