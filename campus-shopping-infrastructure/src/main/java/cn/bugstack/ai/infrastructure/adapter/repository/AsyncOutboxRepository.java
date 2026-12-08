package cn.bugstack.ai.infrastructure.adapter.repository;

import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAsyncOutboxRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxTaskStatusEnumVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxTaskTypeEnumVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxTaskVO;
import cn.bugstack.ai.infrastructure.dao.IAsyncOutboxDao;
import cn.bugstack.ai.infrastructure.dao.po.AsyncOutboxTaskPO;
import jakarta.annotation.Resource;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** 统一 MySQL 持久化异步 Outbox 仓储适配器：同事务入队、短事务 SKIP LOCKED 领取、CAS 令牌确认。 */
@Repository
public class AsyncOutboxRepository implements IAsyncOutboxRepository {

    private static final int MAX_ERROR_LENGTH = 500;
    private static final int MAX_BATCH_SIZE = 100;

    @Resource
    private IAsyncOutboxDao dao;

    @Resource
    private Clock clock;

    @Override
    @Transactional(rollbackFor = Exception.class)
    public AsyncOutboxTaskVO enqueueIfAbsentActive(String taskType, String dedupeKey, String aggregateId, String payloadJson, int maxAttempts) {
        boolean mutableProductSync = AsyncOutboxTaskTypeEnumVO.PRODUCT_VECTOR_SYNC.getCode().equals(taskType);
        Instant now = now();
        Instant nextRunAt = now;
        if (mutableProductSync) {
            // 商品增量同步属于可变聚合：仅合并尚未领取的 PENDING 任务；若已有在途 PROCESSING 任务，必须登记一条后继 PENDING 防止遗漏新变更。
            AsyncOutboxTaskPO pending = dao.findPendingByDedupe(taskType, dedupeKey);
            if (pending != null) {
                return toVO(pending);
            }
            AsyncOutboxTaskPO inFlight = dao.findActiveByDedupe(taskType, dedupeKey);
            if (inFlight != null && AsyncOutboxTaskStatusEnumVO.PROCESSING.getCode().equals(inFlight.getStatus())) {
                nextRunAt = now.plusSeconds(2);
            }
        } else {
            AsyncOutboxTaskPO existing = dao.findActiveByDedupe(taskType, dedupeKey);
            if (existing != null) {
                return toVO(existing);
            }
        }
        int safeMaxAttempts = Math.max(1, Math.min(20, maxAttempts));
        AsyncOutboxTaskPO created = AsyncOutboxTaskPO.builder()
            .id(UUID.randomUUID().toString())
            .taskType(taskType)
            .dedupeKey(dedupeKey)
            .aggregateId(aggregateId)
            .payloadJson(payloadJson == null ? "{}" : payloadJson)
            .status(AsyncOutboxTaskStatusEnumVO.PENDING.getCode())
            .attemptCount(0)
            .maxAttempts(safeMaxAttempts)
            .attemptToken(null)
            .leaseExpiresAt(null)
            .nextRunAt(nextRunAt)
            .lastError("")
            .createdAt(now)
            .updatedAt(now)
            .build();
        dao.insert(created);
        return toVO(created);
    }

    @Override
    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    public List<AsyncOutboxTaskVO> claimBatch(int limit, int leaseSeconds) {
        int safeLimit = Math.max(1, Math.min(MAX_BATCH_SIZE, limit));
        int safeLease = Math.max(5, leaseSeconds);
        Instant now = now();
        Instant leaseUntil = now.plusSeconds(safeLease);
        List<AsyncOutboxTaskPO> rows = dao.lockDueForClaim(now, safeLimit);
        if (rows == null || rows.isEmpty()) {
            return List.of();
        }
        List<AsyncOutboxTaskVO> claimed = new ArrayList<>(rows.size());
        for (AsyncOutboxTaskPO row : rows) {
            String token = UUID.randomUUID().toString();
            if (dao.markClaimed(row.getId(), token, leaseUntil, now) == 1) {
                row.setStatus(AsyncOutboxTaskStatusEnumVO.PROCESSING.getCode());
                row.setAttemptCount(row.getAttemptCount() + 1);
                row.setAttemptToken(token);
                row.setLeaseExpiresAt(leaseUntil);
                row.setUpdatedAt(now);
                claimed.add(toVO(row));
            }
        }
        return List.copyOf(claimed);
    }

    @Override
    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    public AsyncOutboxTaskVO claimById(String taskId, int leaseSeconds) {
        if (taskId == null || taskId.isBlank()) {
            return null;
        }
        int safeLease = Math.max(5, leaseSeconds);
        Instant now = now();
        Instant leaseUntil = now.plusSeconds(safeLease);
        AsyncOutboxTaskPO row = dao.lockClaimableById(taskId, now);
        if (row == null) {
            return null;
        }
        String token = UUID.randomUUID().toString();
        if (dao.markClaimed(row.getId(), token, leaseUntil, now) != 1) {
            return null;
        }
        row.setStatus(AsyncOutboxTaskStatusEnumVO.PROCESSING.getCode());
        row.setAttemptCount(row.getAttemptCount() + 1);
        row.setAttemptToken(token);
        row.setLeaseExpiresAt(leaseUntil);
        row.setUpdatedAt(now);
        return toVO(row);
    }

    @Override
    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    public boolean completeSucceeded(String taskId, String attemptToken) {
        if (taskId == null || taskId.isBlank() || attemptToken == null || attemptToken.isBlank()) {
            return false;
        }
        return dao.markSucceeded(taskId, attemptToken, now()) == 1;
    }

    @Override
    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    public boolean completeFailed(String taskId, String attemptToken, boolean dead, Instant nextRunAt, String error) {
        if (taskId == null || taskId.isBlank() || attemptToken == null || attemptToken.isBlank()) {
            return false;
        }
        Instant now = now();
        Instant effectiveNextRun = nextRunAt == null || nextRunAt.isBefore(now) ? now : nextRunAt;
        String targetStatus = dead ? AsyncOutboxTaskStatusEnumVO.DEAD.getCode() : AsyncOutboxTaskStatusEnumVO.PENDING.getCode();
        return dao.markFailed(taskId, attemptToken, targetStatus, effectiveNextRun, sanitizeError(error), now) == 1;
    }

    @Override
    public AsyncOutboxTaskVO findById(String taskId) {
        if (taskId == null || taskId.isBlank()) {
            return null;
        }
        return toVO(dao.findById(taskId));
    }

    @Override
    public long countByStatus(String status) {
        if (status == null || status.isBlank()) {
            return 0L;
        }
        return Math.max(0L, dao.countByStatus(status));
    }

    private Instant now() {
        return clock == null ? Instant.now() : clock.instant();
    }

    private static String sanitizeError(String raw) {
        if (raw == null || raw.isBlank()) {
            return "";
        }
        StringBuilder cleaned = new StringBuilder(Math.min(raw.length(), MAX_ERROR_LENGTH));
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c < 0x20 || c == 0x7f) {
                cleaned.append(' ');
            } else {
                cleaned.append(c);
            }
        }
        String normalized = cleaned.toString().strip();
        if (normalized.length() <= MAX_ERROR_LENGTH) {
            return normalized;
        }
        int end = MAX_ERROR_LENGTH;
        if (Character.isHighSurrogate(normalized.charAt(end - 1))) {
            end--;
        }
        return normalized.substring(0, end);
    }

    private static AsyncOutboxTaskVO toVO(AsyncOutboxTaskPO po) {
        if (po == null) {
            return null;
        }
        return new AsyncOutboxTaskVO(
            po.getId(),
            po.getTaskType(),
            po.getDedupeKey(),
            po.getAggregateId(),
            po.getPayloadJson(),
            po.getStatus(),
            po.getAttemptCount(),
            po.getMaxAttempts(),
            po.getAttemptToken(),
            po.getLeaseExpiresAt(),
            po.getNextRunAt(),
            po.getLastError() == null ? "" : po.getLastError(),
            po.getCreatedAt(),
            po.getUpdatedAt()
        );
    }
}
