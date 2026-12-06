package cn.bugstack.ai.trigger.job;

import cn.bugstack.ai.cases.trading.IOrderLifecycleCase;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.trading.service.IOrderExpiryCoordinator;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import jakarta.annotation.PreDestroy;
import jakarta.annotation.Resource;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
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

    private static final int BATCH_SIZE = 100;
    private static final int MAX_BATCHES_PER_TICK = 20;
    private static final int MAX_ORDERS_PER_TICK = BATCH_SIZE * MAX_BATCHES_PER_TICK;
    private static final int MAX_BACKOFF_ENTRIES = 512;
    private static final int BACKOFF_ACTIVATION_FAILURES = 2;
    private static final long INITIAL_BACKOFF_SECONDS = 30L;
    private static final long MAX_BACKOFF_SECONDS = 300L;
    private static final long SHUTDOWN_WAIT_TIMEOUT_MS = 2000L;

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

    private volatile int maxOrdersPerTick = MAX_ORDERS_PER_TICK;
    private volatile String cursor = "";
    private volatile long sweepGeneration = 0L;
    private volatile boolean fullLocalSweepInProgress = false;
    private volatile Thread activeThread;
    private final Object runMonitor = new Object();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean stopped = new AtomicBoolean(false);
    private final AtomicLong failures = new AtomicLong();
    private final AtomicLong scans = new AtomicLong();
    private final AtomicLong expiredCount = new AtomicLong();
    private final AtomicLong skippedBackoffCount = new AtomicLong();
    private final AtomicLong evictedBackoffCount = new AtomicLong();
    private final AtomicLong overlapSkippedCount = new AtomicLong();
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

    public long overlapSkippedCount() {
        return overlapSkippedCount.get();
    }

    public long lastScanDurationMs() {
        return lastScanDurationMs.get();
    }

    public int backoffTrackedCount() {
        return failureBackoffs.size();
    }

    public boolean isRunning() {
        return running.get();
    }

    public boolean isStopped() {
        return stopped.get();
    }

    @PreDestroy
    public void stop() {
        stopped.set(true);
        long deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(SHUTDOWN_WAIT_TIMEOUT_MS);
        synchronized (runMonitor) {
            while (running.get() && activeThread != Thread.currentThread()) {
                long remainingNanos = deadlineNanos - System.nanoTime();
                if (remainingNanos <= 0L) {
                    break;
                }
                long waitMs = remainingNanos / 1_000_000L;
                int waitNanos = (int) (remainingNanos % 1_000_000L);
                try {
                    runMonitor.wait(waitMs, waitNanos);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }
    }

    @Scheduled(fixedDelayString = "${campus.order.expiry-scan-ms:15000}")
    public void closeExpired() {
        if (stopped.get() || Thread.currentThread().isInterrupted()) {
            return;
        }
        // 非阻塞重入锁：并发调度重入时直接跳过并计数，且在 finally 中无条件释放（即使发生 Error）并唤醒停机等待线程。
        synchronized (runMonitor) {
            if (stopped.get() || Thread.currentThread().isInterrupted()) {
                return;
            }
            if (!running.compareAndSet(false, true)) {
                overlapSkippedCount.incrementAndGet();
                return;
            }
            activeThread = Thread.currentThread();
        }
        try {
            if (stopped.get() || Thread.currentThread().isInterrupted()) {
                return;
            }
            if (coordinator == null) {
                scanOnce();
            } else {
                try {
                    coordinator.coordinateExpiryScan(this::scanOnce);
                } catch (Exception error) {
                    fullLocalSweepInProgress = false;
                    failures.incrementAndGet();
                    log.error("order_expiry_scan_failed diagnostic={}", FailureDiagnostics.describe(error));
                }
            }
        } finally {
            synchronized (runMonitor) {
                activeThread = null;
                running.set(false);
                runMonitor.notifyAll();
            }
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
            int tickLimit = Math.max(1, Math.min(maxOrdersPerTick, MAX_ORDERS_PER_TICK));
            int processedInTick = 0;
            boolean tickLimitReached = false;
            Set<String> seenInTick = new HashSet<>();
            // 每轮受 tickLimit（默认 2000 笔）严格约束；游标跨轮保留，每笔订单在独立用例事务内执行，连续失败毒单进入指数退避冷却。
            for (int batch = 0; batch < MAX_BATCHES_PER_TICK; batch++) {
                if (stopped.get() || Thread.currentThread().isInterrupted()) {
                    fullLocalSweepInProgress = false;
                    return;
                }
                String batchStartCursor = cursor == null ? "" : cursor;
                List<String> ids = trading.expiredAfter(batchStartCursor, BATCH_SIZE);
                if (ids == null) {
                    ids = List.of();
                }
                boolean batchHadValidId = false;
                boolean batchHadNewId = false;
                for (String id : ids) {
                    if (stopped.get() || Thread.currentThread().isInterrupted()) {
                        fullLocalSweepInProgress = false;
                        saveExpiryCursorSafe(cursor);
                        return;
                    }
                    if (processedInTick >= tickLimit) {
                        tickLimitReached = true;
                        break;
                    }
                    if (id == null || id.isBlank()) {
                        continue;
                    }
                    batchHadValidId = true;
                    // 单轮内去重：若游标异常未前进并重复返回同一毒单，跳过重复执行，杜绝单轮内死循环或来回震荡。
                    if (!seenInTick.add(id)) {
                        continue;
                    }
                    batchHadNewId = true;
                    processedInTick++;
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
                if (batchHadValidId && !batchHadNewId) {
                    fullLocalSweepInProgress = false;
                    return;
                }
                if (!tickLimitReached && (ids.size() < BATCH_SIZE || !batchHadValidId)) {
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
                if (tickLimitReached || processedInTick >= tickLimit) {
                    return;
                }
            }
        } catch (Exception error) {
            fullLocalSweepInProgress = false;
            failures.incrementAndGet();
            log.error("order_expiry_scan_failed diagnostic={}", FailureDiagnostics.describe(error));
        } catch (Error error) {
            fullLocalSweepInProgress = false;
            throw error;
        } finally {
            lastScanDurationMs.set(Math.max(0L, (System.nanoTime() - startedNanos) / 1_000_000L));
        }
    }

    /** 单次偶发冲突保留下轮即时重试；连续失败达到阈值后按 30s -> 60s -> 120s -> 240s -> 300s 指数冷却。 */
    private FailureBackoff recordFailure(String orderId, Instant now) {
        FailureBackoff previous = failureBackoffs.get(orderId);
        int consecutive = previous == null ? 1 : previous.consecutiveFailures() == Integer.MAX_VALUE ? Integer.MAX_VALUE : previous.consecutiveFailures() + 1;
        long cooldownSeconds = computeCooldownSeconds(consecutive);
        Instant nextRetryAt = cooldownSeconds > 0L ? now.plusSeconds(cooldownSeconds) : now;
        FailureBackoff updated = new FailureBackoff(consecutive, nextRetryAt, now, sweepGeneration);
        if (previous != null) {
            failureBackoffs.put(orderId, updated);
            return updated;
        }
        if (failureBackoffs.size() >= MAX_BACKOFF_ENTRIES) {
            evictStaleEntries(now);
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
     * 优先清理超过陈旧宽限窗口（nextRetryAt + 300s）的过期项；活跃或刚完成上一轮扫描的毒单不被链式驱逐，
     * 已解决/消失的条目在完整本地扫描结束时由 {@link #pruneResolvedBackoffEntries(long)} 即时回收。
     */
    private void evictStaleEntries(Instant now) {
        int beforeStale = failureBackoffs.size();
        failureBackoffs.entrySet().removeIf(entry -> now.isAfter(entry.getValue().nextRetryAt().plusSeconds(MAX_BACKOFF_SECONDS)));
        int removedStale = beforeStale - failureBackoffs.size();
        if (removedStale > 0) {
            evictedBackoffCount.addAndGet(removedStale);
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
