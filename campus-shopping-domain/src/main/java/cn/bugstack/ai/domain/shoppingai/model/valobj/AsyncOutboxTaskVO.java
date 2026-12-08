package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.time.Instant;

/** 持久化异步 Outbox 任务值对象。 */
public record AsyncOutboxTaskVO(
    String id,
    String taskType,
    String dedupeKey,
    String aggregateId,
    String payloadJson,
    String status,
    int attemptCount,
    int maxAttempts,
    String attemptToken,
    Instant leaseExpiresAt,
    Instant nextRunAt,
    String lastError,
    Instant createdAt,
    Instant updatedAt
) {
    public AsyncOutboxTaskTypeEnumVO taskTypeEnum() {
        return AsyncOutboxTaskTypeEnumVO.fromCode(taskType);
    }

    public AsyncOutboxTaskStatusEnumVO statusEnum() {
        return AsyncOutboxTaskStatusEnumVO.fromCode(status);
    }
}
