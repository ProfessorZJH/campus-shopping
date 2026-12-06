package cn.bugstack.ai.infrastructure.redis;

import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.trading.service.IOrderDelayScheduler;
import cn.bugstack.ai.domain.trading.service.IOrderExpiryHandler;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import lombok.extern.slf4j.Slf4j;
import org.redisson.api.RBlockingDeque;
import org.redisson.api.RDelayedQueue;
import org.redisson.client.codec.StringCodec;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * 基于 Redisson RDelayedQueue 的精准订单超时关闭协调器；
 * 仅在事务提交后投递延时消息，由后台守护线程触发幂等关单，仍保留 OrderExpiryJob 作为兜底扫描。
 */
@Slf4j
@Component
public class OrderDelayCoordinator implements IOrderDelayScheduler {

    private static final long DEFAULT_INITIAL_POLL_BACKOFF_MS = 1000L;
    private static final long DEFAULT_MAX_POLL_BACKOFF_MS = 30_000L;
    private static final long MAX_DELAY_SECONDS = 30L * 24L * 3600L;
    private static final long SHUTDOWN_JOIN_TIMEOUT_MS = 2000L;
    private static final int MAX_ORDER_ID_LENGTH = 64;
    private static final AtomicLong INSTANCE_SEQ = new AtomicLong();

    private final ObjectProvider<RedisClients> clients;
    private final ObjectProvider<IOrderExpiryHandler> expiryHandler;
    private final ObjectProvider<ICampusRedisPort> redisHub;
    private final String workerThreadName = "order-delay-expiry-" + INSTANCE_SEQ.incrementAndGet();

    @Value("${campus.jobs.enabled:true}")
    private boolean jobsEnabled = true;

    private volatile long initialPollBackoffMs = DEFAULT_INITIAL_POLL_BACKOFF_MS;
    private volatile long maxPollBackoffMs = DEFAULT_MAX_POLL_BACKOFF_MS;

    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean stopped = new AtomicBoolean(false);
    private final Object queueLock = new Object();
    private final AtomicLong offeredCount = new AtomicLong();
    private final AtomicLong cancelledCount = new AtomicLong();
    private final AtomicLong expiredHandledCount = new AtomicLong();
    private final AtomicLong offerDegradedCount = new AtomicLong();
    private final AtomicLong redisFailures = new AtomicLong();
    private final AtomicLong handlerFailures = new AtomicLong();
    private final AtomicLong deadLetteredCount = new AtomicLong();
    private final AtomicLong skippedCount = new AtomicLong();
    private volatile Thread worker;
    private volatile RBlockingDeque<String> blockingDeque;
    private volatile RDelayedQueue<String> delayedQueue;

    public OrderDelayCoordinator(
        ObjectProvider<RedisClients> clients,
        ObjectProvider<IOrderExpiryHandler> expiryHandler,
        ObjectProvider<ICampusRedisPort> redisHub
    ) {
        this.clients = clients;
        this.expiryHandler = expiryHandler;
        this.redisHub = redisHub;
    }

    public long offeredCount() {
        return offeredCount.get();
    }

    public long enqueuedCount() {
        return offeredCount.get();
    }

    public long cancelledCount() {
        return cancelledCount.get();
    }

    public long expiredHandledCount() {
        return expiredHandledCount.get();
    }

    public long consumedCount() {
        return expiredHandledCount.get();
    }

    public long offerDegradedCount() {
        return offerDegradedCount.get();
    }

    public long redisFailures() {
        return redisFailures.get();
    }

    public long handlerFailures() {
        return handlerFailures.get();
    }

    public long deadLetteredCount() {
        return deadLetteredCount.get();
    }

    public long skippedCount() {
        return skippedCount.get();
    }

    public boolean isRunning() {
        return running.get();
    }

    public String workerThreadName() {
        return workerThreadName;
    }

    /** 返回协调器只读诊断快照，便于监控与回归断言。 */
    public DelayTelemetrySnapshot telemetrySnapshot() {
        return new DelayTelemetrySnapshot(
            offeredCount.get(),
            expiredHandledCount.get(),
            cancelledCount.get(),
            offerDegradedCount.get(),
            redisFailures.get(),
            handlerFailures.get(),
            deadLetteredCount.get(),
            skippedCount.get(),
            queueSize(),
            running.get()
        );
    }

    /** 约束延时秒数落在 [1s, 30d] 安全区间，防止负值或极大延时参数污染延时队列。 */
    public static long boundDelaySeconds(long delaySeconds) {
        return Math.max(1L, Math.min(delaySeconds, MAX_DELAY_SECONDS));
    }

    /** 计算 Redis 轮询连续失败后的结构化指数退避毫秒数（1s -> 2s -> 4s -> 8s -> 16s -> 30s 上限）。 */
    public static long computePollBackoffMs(int consecutiveErrors) {
        return computePollBackoffMs(consecutiveErrors, DEFAULT_INITIAL_POLL_BACKOFF_MS, DEFAULT_MAX_POLL_BACKOFF_MS);
    }

    private static long computePollBackoffMs(int consecutiveErrors, long initialMs, long maxMs) {
        long safeInitial = Math.max(1L, initialMs);
        long safeMax = Math.max(safeInitial, maxMs);
        int shift = Math.min(Math.max(consecutiveErrors - 1, 0), 5);
        long factor = 1L << shift;
        return safeInitial > safeMax / factor ? safeMax : safeInitial * factor;
    }

    @PostConstruct
    public void start() {
        ICampusRedisPort hub;
        try {
            hub = redisHub == null ? null : redisHub.getIfAvailable();
        } catch (RuntimeException error) {
            hub = null;
            log.debug("order_delay_hub_lookup_degraded diagnostic={}", FailureDiagnostics.describe(error));
        }
        if (hub != null) {
            hub.setDelayedExpiryQueueSizeSupplier(this::queueSize);
        }
        RedisClients redis;
        try {
            redis = clients == null ? null : clients.getIfAvailable();
        } catch (RuntimeException error) {
            redisFailures.incrementAndGet();
            log.warn("order_delay_coordinator_start_degraded diagnostic={}", FailureDiagnostics.describe(error));
            return;
        }
        if (stopped.get() || !jobsEnabled || redis == null) return;
        RDelayedQueue<String> queueToDestroy = null;
        try {
            synchronized (queueLock) {
                if (stopped.get() || !jobsEnabled || running.get() || (worker != null && worker.isAlive())) {
                    return;
                }
                RDelayedQueue<String> createdQueue = null;
                if (delayedQueue == null || blockingDeque == null) {
                    String key = redis.namespace() + ":delay:order-expire";
                    RBlockingDeque<String> deque = redis.cache().getBlockingDeque(key, StringCodec.INSTANCE);
                    if (deque == null) {
                        return;
                    }
                    RDelayedQueue<String> queue = redis.cache().getDelayedQueue(deque);
                    if (stopped.get()) {
                        queueToDestroy = queue;
                        return;
                    }
                    blockingDeque = deque;
                    delayedQueue = queue;
                    createdQueue = queue;
                }
                // 停机可能在复用或初始化队列后到达；锁内二次确认后再启动后台线程，杜绝孤儿线程。
                if (stopped.get()) {
                    if (createdQueue != null && delayedQueue == createdQueue) {
                        delayedQueue = null;
                        blockingDeque = null;
                        queueToDestroy = createdQueue;
                    }
                    return;
                }
                Thread candidate = new Thread(this::pollLoop, workerThreadName);
                candidate.setDaemon(true);
                running.set(true);
                worker = candidate;
                try {
                    candidate.start();
                } catch (Throwable error) {
                    worker = null;
                    running.set(false);
                    if (createdQueue != null && delayedQueue == createdQueue) {
                        delayedQueue = null;
                        blockingDeque = null;
                        queueToDestroy = createdQueue;
                    }
                    throw error;
                }
            }
        } catch (RuntimeException error) {
            redisFailures.incrementAndGet();
            log.warn("order_delay_coordinator_start_degraded diagnostic={}", FailureDiagnostics.describe(error));
        } finally {
            destroyQuietly(queueToDestroy);
        }
    }

    @PreDestroy
    public void stop() {
        stopped.set(true);
        boolean wasRunning = running.getAndSet(false);
        Thread t;
        RDelayedQueue<String> dq;
        synchronized (queueLock) {
            if (running.getAndSet(false)) {
                wasRunning = true;
            }
            // 保留 worker 引用直至线程真正退出，避免首次 stop() 被中断或并发 stop() 跳过 join 留下存活线程。
            t = worker;
            dq = delayedQueue;
            delayedQueue = null;
            blockingDeque = null;
        }
        if (t != null) {
            t.interrupt();
        }
        destroyQuietly(dq);
        if (t != null && t != Thread.currentThread()) {
            try {
                t.join(SHUTDOWN_JOIN_TIMEOUT_MS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            if (!t.isAlive()) {
                synchronized (queueLock) {
                    if (worker == t) {
                        worker = null;
                    }
                }
            }
        }
        if (wasRunning) {
            log.info(
                "order_delay_coordinator_stopped offered={} cancelled={} expired_handled={} offer_degraded={} " +
                    "redis_failures={} handler_failures={} dead_lettered={} skipped={}",
                offeredCount.get(),
                cancelledCount.get(),
                expiredHandledCount.get(),
                offerDegradedCount.get(),
                redisFailures.get(),
                handlerFailures.get(),
                deadLetteredCount.get(),
                skippedCount.get()
            );
        }
    }

    @Override
    public void scheduleOrderExpiryAfterCommit(String orderId, long delaySeconds) {
        String normalizedId = normalizeOrderId(orderId);
        if (normalizedId == null) {
            skippedCount.incrementAndGet();
            return;
        }
        long effectiveDelay = boundDelaySeconds(delaySeconds);
        Runnable offerTask = () -> offerNow(normalizedId, effectiveDelay);
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(
                new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        offerTask.run();
                    }
                }
            );
        } else {
            offerTask.run();
        }
    }

    public void offerNow(String orderId, long delaySeconds) {
        String normalizedId = normalizeOrderId(orderId);
        if (normalizedId == null) {
            skippedCount.incrementAndGet();
            return;
        }
        if (stopped.get()) {
            offerDegradedCount.incrementAndGet();
            return;
        }
        RDelayedQueue<String> dq = ensureQueue();
        if (dq == null) {
            offerDegradedCount.incrementAndGet();
            return;
        }
        try {
            dq.offer(normalizedId, boundDelaySeconds(delaySeconds), TimeUnit.SECONDS);
            offeredCount.incrementAndGet();
        } catch (RuntimeException error) {
            offerDegradedCount.incrementAndGet();
            redisFailures.incrementAndGet();
            log.warn("order_delay_offer_degraded orderId={} diagnostic={}", normalizedId, FailureDiagnostics.describe(error));
        }
    }

    @Override
    public void cancelOrderExpiryAfterCommit(String orderId) {
        String normalizedId = normalizeOrderId(orderId);
        if (normalizedId == null) {
            skippedCount.incrementAndGet();
            return;
        }
        Runnable cancelTask = () -> cancelNow(normalizedId);
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(
                new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        cancelTask.run();
                    }
                }
            );
        } else {
            cancelTask.run();
        }
    }

    /** 订单已支付、取消或关闭后立即移除延时队列与就绪队列中的残留任务，避免遥测虚高。 */
    public void cancelNow(String orderId) {
        String normalizedId = normalizeOrderId(orderId);
        if (normalizedId == null) {
            skippedCount.incrementAndGet();
            return;
        }
        if (stopped.get()) return;
        RDelayedQueue<String> dq = ensureQueue();
        if (dq == null) return;
        try {
            dq.remove(normalizedId);
            RBlockingDeque<String> deque = blockingDeque;
            if (deque != null) {
                deque.remove(normalizedId);
            }
            cancelledCount.incrementAndGet();
        } catch (RuntimeException error) {
            redisFailures.incrementAndGet();
            log.warn("order_delay_cancel_degraded orderId={} diagnostic={}", normalizedId, FailureDiagnostics.describe(error));
        }
    }

    public long queueSize() {
        if (stopped.get()) return 0L;
        RDelayedQueue<String> dq = delayedQueue;
        if (dq == null) return 0L;
        try {
            return dq.size();
        } catch (RuntimeException error) {
            redisFailures.incrementAndGet();
            return 0L;
        }
    }

    private RDelayedQueue<String> ensureQueue() {
        if (stopped.get()) return null;
        RDelayedQueue<String> existing = delayedQueue;
        if (existing != null) return existing;
        RDelayedQueue<String> queueToDestroy = null;
        try {
            synchronized (queueLock) {
                if (stopped.get()) return null;
                if (delayedQueue != null) return delayedQueue;
                RDelayedQueue<String> created = null;
                try {
                    RedisClients redis = clients == null ? null : clients.getIfAvailable();
                    if (redis == null) return null;
                    String key = redis.namespace() + ":delay:order-expire";
                    RBlockingDeque<String> deque = redis.cache().getBlockingDeque(key, StringCodec.INSTANCE);
                    created = deque == null ? null : redis.cache().getDelayedQueue(deque);
                    if (deque == null || created == null) return null;
                    // 停机可能在 getDelayedQueue 阻塞期间到达，绝不向外部暴露已失效句柄，并在锁外销毁。
                    if (stopped.get()) {
                        queueToDestroy = created;
                        return null;
                    }
                    blockingDeque = deque;
                    delayedQueue = created;
                    return created;
                } catch (RuntimeException error) {
                    redisFailures.incrementAndGet();
                    blockingDeque = null;
                    delayedQueue = null;
                    queueToDestroy = created;
                    return null;
                }
            }
        } finally {
            destroyQuietly(queueToDestroy);
        }
    }

    private void pollLoop() {
        int consecutivePollErrors = 0;
        try {
            while (running.get() && !stopped.get() && !Thread.currentThread().isInterrupted()) {
                try {
                    RBlockingDeque<String> deque = blockingDeque;
                    if (deque == null) break;
                    String rawOrderId = deque.poll(2, TimeUnit.SECONDS);
                    consecutivePollErrors = 0;
                    if (rawOrderId == null) {
                        continue;
                    }
                    String orderId = normalizeOrderId(rawOrderId);
                    if (orderId == null) {
                        skippedCount.incrementAndGet();
                        continue;
                    }
                    IOrderExpiryHandler handler = expiryHandler == null ? null : expiryHandler.getIfAvailable();
                    if (handler == null) {
                        skippedCount.incrementAndGet();
                        continue;
                    }
                    try {
                        handler.expire(orderId);
                        expiredHandledCount.incrementAndGet();
                    } catch (Exception error) {
                        handlerFailures.incrementAndGet();
                        deadLetteredCount.incrementAndGet();
                        // 单条关单异常移交 OrderExpiryJob 兜底退避扫描，不在此无限重入队列造成活锁。
                        log.warn("order_delay_expire_failed orderId={} diagnostic={}", orderId, FailureDiagnostics.describe(error));
                    }
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    break;
                } catch (RuntimeException error) {
                    if (!running.get() || stopped.get() || Thread.currentThread().isInterrupted() || isInterruptedCause(error)) {
                        if (isInterruptedCause(error)) {
                            Thread.currentThread().interrupt();
                        }
                        break;
                    }
                    redisFailures.incrementAndGet();
                    consecutivePollErrors++;
                    long backoffMs = computePollBackoffMs(consecutivePollErrors, initialPollBackoffMs, maxPollBackoffMs);
                    // 连续轮询异常按首错及每 10 次采样记录，避免 Redis 短暂故障期间日志刷屏。
                    if (consecutivePollErrors == 1 || consecutivePollErrors % 10 == 0) {
                        log.warn(
                            "order_delay_poll_failed consecutive_errors={} backoff_ms={} diagnostic={}",
                            consecutivePollErrors,
                            backoffMs,
                            FailureDiagnostics.describe(error)
                        );
                    }
                    try {
                        Thread.sleep(backoffMs);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
            }
        } finally {
            synchronized (queueLock) {
                if (worker == Thread.currentThread()) {
                    worker = null;
                    running.set(false);
                }
            }
        }
    }

    private void destroyQuietly(RDelayedQueue<String> queue) {
        if (queue == null) return;
        try {
            queue.destroy();
        } catch (RuntimeException error) {
            log.debug("order_delay_queue_destroy_ignored diagnostic={}", FailureDiagnostics.describe(error));
        }
    }

    /** 过滤空值、控制字符、内部空白与超长损坏载荷，防止脏消息污染日志或进入关单链路。 */
    private static String normalizeOrderId(String orderId) {
        if (orderId == null || hasControlChar(orderId)) return null;
        String trimmed = orderId.strip();
        if (trimmed.isEmpty() || trimmed.length() > MAX_ORDER_ID_LENGTH) return null;
        for (int i = 0; i < trimmed.length(); i++) {
            if (Character.isWhitespace(trimmed.charAt(i))) return null;
        }
        return trimmed;
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    private boolean isInterruptedCause(Throwable error) {
        for (Throwable cursor = error; cursor != null; cursor = cursor.getCause()) {
            if (cursor instanceof InterruptedException) {
                return true;
            }
        }
        return false;
    }

    public record DelayTelemetrySnapshot(
        long enqueued,
        long consumed,
        long cancelled,
        long offerDegraded,
        long redisFailures,
        long handlerFailures,
        long deadLettered,
        long skipped,
        long queueSize,
        boolean running
    ) {}
}
