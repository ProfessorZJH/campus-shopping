package cn.bugstack.ai.trigger.job;

import cn.bugstack.ai.cases.trading.IOrderLifecycleCase;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.trading.service.IOrderExpiryCoordinator;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import jakarta.annotation.Resource;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/**
 * 订单超时关闭兜底定时任务：
 * 本类不开启跨批次数据库事务，每条候选在独立用例事务（{@link IOrderLifecycleCase#expire(String)}）中重新检查截止时间与状态；
 * 配置 Redis 时额外通过分布式锁减少多实例争抢，并通过有界毒单指数退避表（上限 512）防止坏单阻塞健康订单。
 */
@Slf4j
@Component
@ConditionalOnProperty(name = "campus.jobs.enabled", havingValue = "true", matchIfMissing = true)
public class OrderExpiryJob {

    private static final int MAX_BACKOFF_ENTRIES = 512;
    private static final int BACKOFF_ACTIVATION_FAILURES = 2;
    private static final long INITIAL_BACKOFF_SECONDS = 30L;
    private static final long MAX_BACKOFF_SECONDS = 300L;

    @Resource
    private IOrderQueryService trading;

    @Resource
    private IOrderLifecycleCase lifecycle;

    @Autowired(required = false)
    private IOrderExpiryCoordinator coordinator;

    @Autowired(required = false)
    private ICampusRedisPort redisHub;

    @Autowired(required = false)
    private Clock clock = Clock.systemUTC();

    private String cursor = "";
    private long sweepGeneration = 0L;
    private boolean fullLocalSweepInProgress = false;
    private final AtomicLong failures = new AtomicLong();
    private final AtomicLong scans = new AtomicLong();
    private final AtomicLong expiredCount = new AtomicLong();
    private final AtomicLong skippedBackoffCount = new AtomicLong();
    private final AtomicLong evictedBackoffCount = new AtomicLong();
    private final AtomicLong lastScanDurationMs = new AtomicLong();
    private final ConcurrentHashMap<String, FailureBackoff> failureBackoffs = new ConcurrentHashMap<>();

    public long failures() {
        return failures.get();
    }

    public long expiredCount() {
        return expiredCount.get();
    }

    public long skippedBackoffCount() {
        return skippedBackoffCount.get();
    }

    public long evictedBackoffCount() {
        return evictedBackoffCount.get();
    }

    public long lastScanDurationMs() {
        return lastScanDurationMs.get();
    }

    public int backoffTrackedCount() {
        return failureBackoffs.size();
    }

    @Scheduled(fixedDelayString = "${campus.order.expiry-scan-ms:15000}")
    public synchronized void closeExpired() {
        if (coordinator == null) {
            scanOnce();
        } else {
            coordinator.coordinateExpiryScan(this::scanOnce);
        }
    }

    private void scanOnce() {
        long startedNanos = System.nanoTime();
        try {
            var oldest = trading.oldestExpired();
            // 有逾期积压时逐轮记录，保证监控能及时发现持续增长；无积压时每 100 轮采样一次。
            long scanNumber = scans.incrementAndGet();
            if (oldest != null || scanNumber % 100 == 1) {
                log.info(
                    "order_expiry_scan oldest_overdue_seconds={} failure_total={} expired_total={} skipped_backoff_total={} last_scan_ms={}",
                    oldest == null ? 0 : Math.max(0, Duration.between(oldest, now()).toSeconds()),
                    failures.get(),
                    expiredCount.get(),
                    skippedBackoffCount.get(),
                    lastScanDurationMs.get()
                );
            }
            if (cursor == null || cursor.isEmpty()) {
                String saved = loadExpiryCursorSafe();
                if (saved != null && !saved.isEmpty()) cursor = saved;
            }
            if (cursor == null || cursor.isEmpty()) {
                fullLocalSweepInProgress = true;
            }
            // 每轮最多 2000 笔；游标跨轮保留，每笔订单在独立用例事务内执行，连续失败毒单进入指数退避冷却。
            for (int batch = 0; batch < 20; batch++) {
                List<String> ids = trading.expiredAfter(cursor, 100);
                if (ids == null) {
                    ids = List.of();
                }
                for (String id : ids) {
                    if (id == null || id.isBlank()) {
                        continue;
                    }
                    Instant now = now();
                    FailureBackoff backoff = failureBackoffs.get(id);
                    if (backoff != null && now.isBefore(backoff.nextRetryAt())) {
                        if (backoff.lastSeenSweep() != sweepGeneration) {
                            failureBackoffs.put(id, backoff.withLastSeenSweep(sweepGeneration));
                        }
                        skippedBackoffCount.incrementAndGet();
                        cursor = id;
                        continue;
                    }
                    try {
                        lifecycle.expire(id);
                        failureBackoffs.remove(id);
                        expiredCount.incrementAndGet();
                    } catch (Exception error) {
                        failures.incrementAndGet();
                        FailureBackoff updated = recordFailure(id, now);
                        long cooldownSeconds = Math.max(0L, Duration.between(now, updated.nextRetryAt()).toSeconds());
                        log.warn(
                            "order_expiry_failed consecutive_failures={} cooldown_seconds={} diagnostic={}",
                            updated.consecutiveFailures(),
                            cooldownSeconds,
                            FailureDiagnostics.describe(error)
                        );
                    }
                    cursor = id;
                }
                saveExpiryCursorSafe(cursor);
                if (ids.size() < 100) {
                    cursor = "";
                    saveExpiryCursorSafe("");
                    if (fullLocalSweepInProgress) {
                        long completedSweep = sweepGeneration;
                        // 本实例完整扫完一轮后，未再出现的退避项已支付/取消或由延时队列关闭，直接回收避免幽灵占用。
                        pruneResolvedBackoffEntries(completedSweep);
                        sweepGeneration++;
                        fullLocalSweepInProgress = false;
                    }
                    return;
                }
            }
        } catch (Exception error) {
            fullLocalSweepInProgress = false;
            failures.incrementAndGet();
            log.error("order_expiry_scan_failed diagnostic={}", FailureDiagnostics.describe(error));
        } finally {
            lastScanDurationMs.set(Math.max(0L, (System.nanoTime() - startedNanos) / 1_000_000L));
        }
    }

    /** 单次偶发冲突保留下轮即时重试；连续失败达到阈值后按 30s -> 60s -> 120s -> 240s -> 300s 指数冷却。 */
    private FailureBackoff recordFailure(String orderId, Instant now) {
        FailureBackoff previous = failureBackoffs.get(orderId);
        int consecutive = previous == null ? 1 : previous.consecutiveFailures() + 1;
        long cooldownSeconds = computeCooldownSeconds(consecutive);
        Instant nextRetryAt = cooldownSeconds > 0L ? now.plusSeconds(cooldownSeconds) : now;
        FailureBackoff updated = new FailureBackoff(consecutive, nextRetryAt, now, sweepGeneration);
        if (previous != null) {
            failureBackoffs.put(orderId, updated);
            return updated;
        }
        if (failureBackoffs.size() >= MAX_BACKOFF_ENTRIES) {
            evictStaleOrEldestExpired(now);
        }
        // 容量仍满说明已有 512 条当轮/冷却期内活跃毒单被追踪；不驱逐活跃项以避免全量抖动导致活锁。
        if (failureBackoffs.size() < MAX_BACKOFF_ENTRIES) {
            failureBackoffs.put(orderId, updated);
        }
        return updated;
    }

    private long computeCooldownSeconds(int consecutiveFailures) {
        if (consecutiveFailures < BACKOFF_ACTIVATION_FAILURES) {
            return 0L;
        }
        int shift = Math.min(consecutiveFailures - BACKOFF_ACTIVATION_FAILURES, 4);
        return Math.min(INITIAL_BACKOFF_SECONDS << shift, MAX_BACKOFF_SECONDS);
    }

    /**
     * 退避表受 512 条上限约束：
     * 1) 优先清理超过陈旧宽限窗口（nextRetryAt + 300s）的过期项；
     * 2) 若仍满载，仅按最老轮次/最早到期/最早失败顺序驱逐 1 条旧轮次已到期项，
     *    避免一次性清空整表引发其余毒单失去退避历史与全表抖动活锁。
     */
    private void evictStaleOrEldestExpired(Instant now) {
        int beforeStale = failureBackoffs.size();
        failureBackoffs.entrySet().removeIf(entry -> now.isAfter(entry.getValue().nextRetryAt().plusSeconds(MAX_BACKOFF_SECONDS)));
        int removedStale = beforeStale - failureBackoffs.size();
        if (removedStale > 0) {
            evictedBackoffCount.addAndGet(removedStale);
        }
        if (failureBackoffs.size() < MAX_BACKOFF_ENTRIES) {
            return;
        }
        long activeSweep = sweepGeneration;
        String eldestKey = null;
        FailureBackoff eldest = null;
        for (Map.Entry<String, FailureBackoff> entry : failureBackoffs.entrySet()) {
            FailureBackoff candidate = entry.getValue();
            // 仅淘汰早于上一轮完整扫描（lastSeenSweep < activeSweep - 1）且冷却已到期的最老条目，
            // 避免字典序靠前的新毒单在当轮刚开始时把上一轮活跃的 512 条毒单链式挤出引发活锁。
            if (candidate.lastSeenSweep() < activeSweep - 1 && !now.isBefore(candidate.nextRetryAt())) {
                if (eldest == null || isOlder(candidate, eldest)) {
                    eldest = candidate;
                    eldestKey = entry.getKey();
                }
            }
        }
        if (eldestKey != null && failureBackoffs.remove(eldestKey, eldest)) {
            evictedBackoffCount.incrementAndGet();
        }
    }

    private void pruneResolvedBackoffEntries(long completedSweep) {
        int before = failureBackoffs.size();
        failureBackoffs.entrySet().removeIf(entry -> entry.getValue().lastSeenSweep() < completedSweep);
        int removed = before - failureBackoffs.size();
        if (removed > 0) {
            evictedBackoffCount.addAndGet(removed);
        }
    }

    private static boolean isOlder(FailureBackoff candidate, FailureBackoff currentEldest) {
        int sweepCmp = Long.compare(candidate.lastSeenSweep(), currentEldest.lastSeenSweep());
        if (sweepCmp != 0) return sweepCmp < 0;
        int retryCmp = candidate.nextRetryAt().compareTo(currentEldest.nextRetryAt());
        if (retryCmp != 0) return retryCmp < 0;
        return candidate.lastFailedAt().isBefore(currentEldest.lastFailedAt());
    }

    private String loadExpiryCursorSafe() {
        if (redisHub == null) return "";
        try {
            String saved = redisHub.loadExpiryCursor();
            return saved == null ? "" : saved;
        } catch (RuntimeException error) {
            log.debug("order_expiry_cursor_load_degraded diagnostic={}", FailureDiagnostics.describe(error));
            return "";
        }
    }

    private void saveExpiryCursorSafe(String value) {
        if (redisHub == null) return;
        try {
            redisHub.saveExpiryCursor(value);
        } catch (RuntimeException error) {
            log.debug("order_expiry_cursor_save_degraded diagnostic={}", FailureDiagnostics.describe(error));
        }
    }

    private Instant now() {
        Clock activeClock = clock;
        return (activeClock == null ? Clock.systemUTC() : activeClock).instant();
    }

    private record FailureBackoff(int consecutiveFailures, Instant nextRetryAt, Instant lastFailedAt, long lastSeenSweep) {
        private FailureBackoff withLastSeenSweep(long sweep) {
            return new FailureBackoff(consecutiveFailures, nextRetryAt, lastFailedAt, sweep);
        }
    }
}
