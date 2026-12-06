package cn.bugstack.ai.infrastructure.redis;

import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import java.util.function.IntSupplier;
import java.util.function.LongSupplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * 事务提交后（afterCommit）回调编排与有界异步补偿重试协作者：
 * 当 Redis 写入或广播因瞬时抖动失败时，在有界深度队列内按指数退避补偿，绝不阻塞或回滚已提交数据库事务。
 */
@Slf4j
final class RedisAsyncRetrySupport {

    static final int DEFAULT_MAX_QUEUE_SIZE = 256;
    static final int DEFAULT_MAX_ATTEMPTS = 3;
    static final long DEFAULT_INITIAL_DELAY_MS = 200L;
    private static final long MAX_BACKOFF_DELAY_MS = 60_000L;
    private static final AtomicLong INSTANCE_SEQ = new AtomicLong();

    private final IntSupplier maxQueueSizeSupplier;
    private final IntSupplier maxAttemptsSupplier;
    private final LongSupplier initialDelayMsSupplier;
    private final String retryThreadName = "campus-redis-retry-" + INSTANCE_SEQ.incrementAndGet();

    private final AtomicLong asyncRetryQueued = new AtomicLong();
    private final AtomicLong asyncRetrySucceeded = new AtomicLong();
    private final AtomicLong asyncRetryDropped = new AtomicLong();
    private final AtomicInteger pendingRetryCount = new AtomicInteger();
    private final AtomicBoolean shuttingDown = new AtomicBoolean(false);
    private final Object retrySchedulerLock = new Object();
    private volatile ScheduledExecutorService retryScheduler;

    RedisAsyncRetrySupport(IntSupplier maxQueueSizeSupplier, IntSupplier maxAttemptsSupplier, LongSupplier initialDelayMsSupplier) {
        this.maxQueueSizeSupplier = maxQueueSizeSupplier;
        this.maxAttemptsSupplier = maxAttemptsSupplier;
        this.initialDelayMsSupplier = initialDelayMsSupplier;
    }

    /** 活跃事务内推迟到提交后执行，避免事务回滚时污染 Redis 榜单或提前广播实时事件。 */
    void afterCommit(Runnable task) {
        if (task == null) return;
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(
                new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        try {
                            task.run();
                        } catch (RuntimeException error) {
                            log.warn("redis_after_commit_task_failed error={}", error.getClass().getSimpleName());
                        }
                    }
                }
            );
        } else {
            task.run();
        }
    }

    /** 提交有界异步补偿任务（默认最多 256 排队深度、最多 3 次指数退避），停机或满载时快速丢弃并计数。 */
    void enqueue(String operation, BooleanSupplier action) {
        if (action == null || shuttingDown.get() || !tryReserveRetrySlot()) {
            asyncRetryDropped.incrementAndGet();
            log.warn("redis_async_retry_dropped operation={} pending={}", operation, pendingRetryCount.get());
            return;
        }
        asyncRetryQueued.incrementAndGet();
        scheduleRetryAttempt(operation, action, 1);
    }

    boolean isShuttingDown() {
        return shuttingDown.get();
    }

    long queuedCount() {
        return asyncRetryQueued.get();
    }

    long succeededCount() {
        return asyncRetrySucceeded.get();
    }

    long droppedCount() {
        return asyncRetryDropped.get();
    }

    int pendingCount() {
        return pendingRetryCount.get();
    }

    String retryThreadName() {
        return retryThreadName;
    }

    void shutdown() {
        shuttingDown.set(true);
        ScheduledExecutorService scheduler;
        synchronized (retrySchedulerLock) {
            scheduler = this.retryScheduler;
            this.retryScheduler = null;
        }
        if (scheduler != null) {
            List<Runnable> cancelled = scheduler.shutdownNow();
            if (!cancelled.isEmpty()) {
                int dropped = cancelled.size();
                pendingRetryCount.updateAndGet(current -> Math.max(0, current - dropped));
                asyncRetryDropped.addAndGet(dropped);
            }
            try {
                scheduler.awaitTermination(2L, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private boolean tryReserveRetrySlot() {
        int maxQueue = Math.max(1, maxQueueSizeSupplier.getAsInt());
        while (true) {
            int current = pendingRetryCount.get();
            if (current >= maxQueue) return false;
            if (pendingRetryCount.compareAndSet(current, current + 1)) return true;
        }
    }

    private long computeDelayMs(int attempt) {
        long base = Math.max(1L, initialDelayMsSupplier.getAsLong());
        long cap = Math.max(base, MAX_BACKOFF_DELAY_MS);
        int shift = Math.min(Math.max(attempt - 1, 0), 10);
        long factor = 1L << shift;
        return base > cap / factor ? cap : base * factor;
    }

    private void scheduleRetryAttempt(String operation, BooleanSupplier action, int attempt) {
        long delayMs = computeDelayMs(attempt);
        ScheduledExecutorService scheduler = ensureRetryScheduler();
        if (scheduler == null || shuttingDown.get()) {
            pendingRetryCount.updateAndGet(current -> Math.max(0, current - 1));
            asyncRetryDropped.incrementAndGet();
            return;
        }
        try {
            scheduler.schedule(
                () -> {
                    boolean rescheduled = false;
                    try {
                        if (shuttingDown.get()) {
                            asyncRetryDropped.incrementAndGet();
                            return;
                        }
                        boolean ok = false;
                        try {
                            ok = action.getAsBoolean();
                        } catch (RuntimeException error) {
                            log.debug(
                                "redis_async_retry_attempt_failed operation={} attempt={} error={}",
                                operation,
                                attempt,
                                error.getClass().getSimpleName()
                            );
                        }
                        if (ok) {
                            asyncRetrySucceeded.incrementAndGet();
                            return;
                        }
                        int maxAttempts = Math.max(1, maxAttemptsSupplier.getAsInt());
                        if (attempt < maxAttempts && !shuttingDown.get()) {
                            rescheduled = true;
                            scheduleRetryAttempt(operation, action, attempt + 1);
                        } else {
                            asyncRetryDropped.incrementAndGet();
                            log.warn("redis_async_retry_exhausted operation={} attempts={}", operation, attempt);
                        }
                    } finally {
                        if (!rescheduled) {
                            pendingRetryCount.updateAndGet(current -> Math.max(0, current - 1));
                        }
                    }
                },
                delayMs,
                TimeUnit.MILLISECONDS
            );
        } catch (RejectedExecutionException rejected) {
            pendingRetryCount.updateAndGet(current -> Math.max(0, current - 1));
            asyncRetryDropped.incrementAndGet();
        }
    }

    private ScheduledExecutorService ensureRetryScheduler() {
        if (shuttingDown.get()) return null;
        ScheduledExecutorService existing = this.retryScheduler;
        if (existing != null && !existing.isShutdown()) return existing;
        synchronized (retrySchedulerLock) {
            if (shuttingDown.get()) return null;
            if (this.retryScheduler == null || this.retryScheduler.isShutdown()) {
                this.retryScheduler = Executors.newSingleThreadScheduledExecutor(runnable -> {
                    Thread thread = new Thread(runnable, retryThreadName);
                    thread.setDaemon(true);
                    return thread;
                });
            }
            return this.retryScheduler;
        }
    }
}
