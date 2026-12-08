package cn.bugstack.ai.infrastructure.dao;

import cn.bugstack.ai.infrastructure.dao.po.AsyncOutboxTaskPO;
import java.time.Instant;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

/** 统一持久化异步 Outbox 任务数据访问接口。 */
@Mapper
public interface IAsyncOutboxDao {
    int insert(@Param("p") AsyncOutboxTaskPO p);

    AsyncOutboxTaskPO findActiveByDedupe(@Param("taskType") String taskType, @Param("dedupeKey") String dedupeKey);

    AsyncOutboxTaskPO findPendingByDedupe(@Param("taskType") String taskType, @Param("dedupeKey") String dedupeKey);

    AsyncOutboxTaskPO findById(@Param("id") String id);

    List<AsyncOutboxTaskPO> lockDueForClaim(@Param("now") Instant now, @Param("limit") int limit);

    AsyncOutboxTaskPO lockClaimableById(@Param("id") String id, @Param("now") Instant now);

    int markClaimed(
        @Param("id") String id,
        @Param("attemptToken") String attemptToken,
        @Param("leaseExpiresAt") Instant leaseExpiresAt,
        @Param("now") Instant now
    );

    int markSucceeded(@Param("id") String id, @Param("attemptToken") String attemptToken, @Param("now") Instant now);

    int markFailed(
        @Param("id") String id,
        @Param("attemptToken") String attemptToken,
        @Param("status") String status,
        @Param("nextRunAt") Instant nextRunAt,
        @Param("lastError") String lastError,
        @Param("now") Instant now
    );

    long countByStatus(@Param("status") String status);
}
