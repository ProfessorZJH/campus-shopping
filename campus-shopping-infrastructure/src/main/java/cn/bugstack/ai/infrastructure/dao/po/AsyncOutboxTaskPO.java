package cn.bugstack.ai.infrastructure.dao.po;

import java.time.Instant;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** 持久化异步 Outbox 任务表映射对象。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AsyncOutboxTaskPO {

    private String id;
    private String taskType;
    private String dedupeKey;
    private String aggregateId;
    private String payloadJson;
    private String status;
    private int attemptCount;
    private int maxAttempts;
    private String attemptToken;
    private Instant leaseExpiresAt;
    private Instant nextRunAt;
    private String lastError;
    private Instant createdAt;
    private Instant updatedAt;
}
