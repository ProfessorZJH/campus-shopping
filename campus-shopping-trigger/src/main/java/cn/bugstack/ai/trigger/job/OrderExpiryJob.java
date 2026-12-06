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
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/** 每条候选在独立用例事务中重新检查截止时间和状态，多个实例重复扫描仍安全；配置 Redis 时额外加分布式锁减少争抢。 */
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
    private final AtomicLong failures = new AtomicLong();
    private final AtomicLong scans = new AtomicLong();
    private final AtomicLong expiredCount = new AtomicLong();
    private final AtomicLong skippedBackoffCount = new AtomicLong();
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
            if (redisHub != null && (cursor == null || cursor.isEmpty())) {
                String saved = redisHub.loadExpiryCursor();
                if (saved != null && !saved.isEmpty()) cursor = saved;
            }
            // 每轮最多2000笔；游标跨轮保留，连续失败毒单进入指数退避冷却，不阻塞后续健康订单关单。
            for (int batch = 0; batch < 20; batch++) {
                var ids = trading.expiredAfter(cursor, 100);
                for (String id : ids) {
                    Instant now = now();
                    FailureBackoff backoff = failureBackoffs.get(id);
                    if (backoff != null && now.isBefore(backoff.nextRetryAt())) {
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
                if (redisHub != null) redisHub.saveExpiryCursor(cursor);
                if (ids.size() < 100) {
                    cursor = "";
                    if (redisHub != null) redisHub.saveExpiryCursor("");
                    return;
                }
            }
        } catch (Exception error) {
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
        if (previous == null && failureBackoffs.size() >= MAX_BACKOFF_ENTRIES) {
            evictBackoffEntries(now);
        }
        FailureBackoff updated = new FailureBackoff(consecutive, nextRetryAt, now);
        failureBackoffs.put(orderId, updated);
        return updated;
    }

    private long computeCooldownSeconds(int consecutiveFailures) {
        if (consecutiveFailures < BACKOFF_ACTIVATION_FAILURES) {
            return 0L;
        }
        int shift = Math.min(consecutiveFailures - BACKOFF_ACTIVATION_FAILURES, 4);
        return Math.min(INITIAL_BACKOFF_SECONDS << shift, MAX_BACKOFF_SECONDS);
    }

    /** 退避表受 512 条上限约束；容量满时优先清理陈旧或最早失败的记录，避免异常积压导致内存泄漏。 */
    private void evictBackoffEntries(Instant now) {
        failureBackoffs
            .entrySet()
            .removeIf(entry -> !now.isBefore(entry.getValue().nextRetryAt()) && entry.getValue().consecutiveFailures() < BACKOFF_ACTIVATION_FAILURES);
        if (failureBackoffs.size() < MAX_BACKOFF_ENTRIES) {
            return;
        }
        failureBackoffs.entrySet().removeIf(entry -> now.isAfter(entry.getValue().nextRetryAt().plusSeconds(MAX_BACKOFF_SECONDS)));
        while (failureBackoffs.size() >= MAX_BACKOFF_ENTRIES) {
            String oldestKey = null;
            Instant oldestTime = null;
            for (var entry : failureBackoffs.entrySet()) {
                Instant failedAt = entry.getValue().lastFailedAt();
                if (oldestTime == null || failedAt.isBefore(oldestTime)) {
                    oldestTime = failedAt;
                    oldestKey = entry.getKey();
                }
            }
            if (oldestKey == null) {
                break;
            }
            failureBackoffs.remove(oldestKey);
        }
    }

    private Instant now() {
        Clock activeClock = clock;
        return (activeClock == null ? Clock.systemUTC() : activeClock).instant();
    }

    private record FailureBackoff(int consecutiveFailures, Instant nextRetryAt, Instant lastFailedAt) {}
}
