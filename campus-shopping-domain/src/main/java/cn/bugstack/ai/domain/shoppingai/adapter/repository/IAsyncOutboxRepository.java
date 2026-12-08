package cn.bugstack.ai.domain.shoppingai.adapter.repository;

import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxTaskVO;
import java.time.Instant;
import java.util.List;

/** 统一 MySQL 持久化异步 Outbox 仓储端口；保证同事务写入、短事务租约领取与 CAS 确认。 */
public interface IAsyncOutboxRepository {
    /** 同事务幂等入队：若同 (taskType, dedupeKey) 已存在未完成的 PENDING/PROCESSING 任务则返回既有任务，不重复放大队列。 */
    AsyncOutboxTaskVO enqueueIfAbsentActive(String taskType, String dedupeKey, String aggregateId, String payloadJson, int maxAttempts);

    /** 短事务领取一批到期 PENDING 或租约过期的 PROCESSING 任务，签发唯一 attempt_token 与新租约。 */
    List<AsyncOutboxTaskVO> claimBatch(int limit, int leaseSeconds);

    /** 短事务按任务 ID 精确领取单条待执行/租约过期任务（供同步快路径或单任务重试复用同一套租约状态机）。 */
    AsyncOutboxTaskVO claimById(String taskId, int leaseSeconds);

    /** 短事务按 attempt_token CAS 标记成功终态；若已被过期接管则返回 false，绝不覆盖新任工作线程结果。 */
    boolean completeSucceeded(String taskId, String attemptToken);

    /** 短事务按 attempt_token CAS 记录失败退避或 DEAD 终态；error 会做单行截断清洗。 */
    boolean completeFailed(String taskId, String attemptToken, boolean dead, Instant nextRunAt, String error);

    AsyncOutboxTaskVO findById(String taskId);

    long countByStatus(String status);
}
