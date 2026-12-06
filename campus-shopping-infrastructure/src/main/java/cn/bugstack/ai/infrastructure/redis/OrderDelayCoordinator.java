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
    private static final long SHUTDOWN_JOIN_TIMEOUT_MS = 2000L;

    private final ObjectProvider<RedisClients> clients;
    private final ObjectProvider<IOrderExpiryHandler> expiryHandler;
    private final ObjectProvider<ICampusRedisPort> redisHub;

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
    private final AtomicLong handlerFailures = new AtomicLong();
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

    public long cancelledCount() {
        return cancelledCount.get();
    }

    public long expiredHandledCount() {
        return expiredHandledCount.get();
    }

    public long offerDegradedCount() {
        return offerDegradedCount.get();
    }

    public long handlerFailures() {
        return handlerFailures.get();
    }

    public boolean isRunning() {
        return running.get();
    }

    /** 计算 Redis 轮询连续失败后的结构化指数退避毫秒数（1s -> 2s -> 4s -> 8s -> 16s -> 30s 上限）。 */
    public static long computePollBackoffMs(int consecutiveErrors) {
        return computePollBackoffMs(consecutiveErrors, DEFAULT_INITIAL_POLL_BACKOFF_MS, DEFAULT_MAX_POLL_BACKOFF_MS);
    }

    private static long computePollBackoffMs(int consecutiveErrors, long initialMs, long maxMs) {
        long safeInitial = Math.max(1L, initialMs);
        long safeMax = Math.max(safeInitial, maxMs);
        int shift = Math.min(Math.max(consecutiveErrors - 1, 0), 5);
        long candidate = safeInitial << shift;
        return candidate <= 0L ? safeMax : Math.min(candidate, safeMax);
    }

    @PostConstruct
    public void start() {
        ICampusRedisPort hub = redisHub == null ? null : redisHub.getIfAvailable();
        if (hub != null) {
            hub.setDelayedExpiryQueueSizeSupplier(this::queueSize);
        }
        RedisClients redis = clients == null ? null : clients.getIfAvailable();
        if (!jobsEnabled || redis == null) return;
        stopped.set(false);
        if (!running.compareAndSet(false, true)) return;
        RDelayedQueue<String> createdQueue = null;
        try {
            Thread startedWorker;
            synchronized (queueLock) {
                if (stopped.get() || !running.get()) {
                    return;
                }
                if (delayedQueue == null || blockingDeque == null) {
                    String key = redis.namespace() + ":delay:order-expire";
                    RBlockingDeque<String> deque = redis.cache().getBlockingDeque(key, StringCodec.INSTANCE);
                    RDelayedQueue<String> queue = redis.cache().getDelayedQueue(deque);
                    blockingDeque = deque;
                    delayedQueue = queue;
                    createdQueue = queue;
                }
                startedWorker = new Thread(this::pollLoop, "order-delay-expiry");
                startedWorker.setDaemon(true);
                worker = startedWorker;
            }
            startedWorker.start();
        } catch (RuntimeException error) {
            running.set(false);
            synchronized (queueLock) {
                worker = null;
                if (createdQueue != null && delayedQueue == createdQueue) {
                    delayedQueue = null;
                    blockingDeque = null;
                }
            }
            if (createdQueue != null) {
                try {
                    createdQueue.destroy();
                } catch (RuntimeException ignored) {
                    // 忽略启动失败回滚清理时的次生异常。
                }
            }
            log.warn("order_delay_coordinator_start_degraded diagnostic={}", FailureDiagnostics.describe(error));
        }
    }

    @PreDestroy
    public void stop() {
        stopped.set(true);
        boolean wasRunning = running.getAndSet(false);
        Thread t;
        RDelayedQueue<String> dq;
        synchronized (queueLock) {
            t = worker;
            worker = null;
            dq = delayedQueue;
            delayedQueue = null;
            blockingDeque = null;
        }
        if (t != null) {
            t.interrupt();
        }
        if (dq != null) {
            try {
                dq.destroy();
            } catch (RuntimeException error) {
                log.debug("order_delay_queue_destroy_ignored diagnostic={}", FailureDiagnostics.describe(error));
            }
        }
        if (t != null && t != Thread.currentThread()) {
            try {
                t.join(SHUTDOWN_JOIN_TIMEOUT_MS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
        if (wasRunning) {
            log.info(
                "order_delay_coordinator_stopped offered={} cancelled={} expired_handled={} offer_degraded={} handler_failures={}",
                offeredCount.get(),
                cancelledCount.get(),
                expiredHandledCount.get(),
                offerDegradedCount.get(),
                handlerFailures.get()
            );
        }
    }

    @Override
    public void scheduleOrderExpiryAfterCommit(String orderId, long delaySeconds) {
        if (orderId == null || orderId.isBlank()) return;
        long effectiveDelay = Math.max(1, delaySeconds);
        Runnable offerTask = () -> offerNow(orderId, effectiveDelay);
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
        if (orderId == null || orderId.isBlank()) return;
        RDelayedQueue<String> dq = ensureQueue();
        if (dq == null) {
            offerDegradedCount.incrementAndGet();
            return;
        }
        try {
            dq.offer(orderId, Math.max(1, delaySeconds), TimeUnit.SECONDS);
            offeredCount.incrementAndGet();
        } catch (RuntimeException error) {
            offerDegradedCount.incrementAndGet();
            log.warn("order_delay_offer_degraded orderId={} diagnostic={}", orderId, FailureDiagnostics.describe(error));
        }
    }

    @Override
    public void cancelOrderExpiryAfterCommit(String orderId) {
        if (orderId == null || orderId.isBlank()) return;
        Runnable cancelTask = () -> cancelNow(orderId);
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
        if (orderId == null || orderId.isBlank()) return;
        RDelayedQueue<String> dq = ensureQueue();
        if (dq == null) return;
        try {
            dq.remove(orderId);
            RBlockingDeque<String> deque = blockingDeque;
            if (deque != null) {
                deque.remove(orderId);
            }
            cancelledCount.incrementAndGet();
        } catch (RuntimeException error) {
            log.warn("order_delay_cancel_degraded orderId={} diagnostic={}", orderId, FailureDiagnostics.describe(error));
        }
    }

    public long queueSize() {
        RDelayedQueue<String> dq = delayedQueue;
        if (dq == null) return 0L;
        try {
            return dq.size();
        } catch (RuntimeException ignored) {
            return 0L;
        }
    }

    private RDelayedQueue<String> ensureQueue() {
        if (stopped.get()) return null;
        RDelayedQueue<String> existing = delayedQueue;
        if (existing != null) return existing;
        synchronized (queueLock) {
            if (stopped.get()) return null;
            if (delayedQueue != null) return delayedQueue;
            RedisClients redis = clients == null ? null : clients.getIfAvailable();
            if (redis == null) return null;
            try {
                String key = redis.namespace() + ":delay:order-expire";
                RBlockingDeque<String> deque = redis.cache().getBlockingDeque(key, StringCodec.INSTANCE);
                RDelayedQueue<String> queue = redis.cache().getDelayedQueue(deque);
                blockingDeque = deque;
                delayedQueue = queue;
                return queue;
            } catch (RuntimeException ignored) {
                blockingDeque = null;
                delayedQueue = null;
                return null;
            }
        }
    }

    private void pollLoop() {
        int consecutivePollErrors = 0;
        while (running.get() && !Thread.currentThread().isInterrupted()) {
            try {
                RBlockingDeque<String> deque = blockingDeque;
                if (deque == null) break;
                String orderId = deque.poll(2, TimeUnit.SECONDS);
                consecutivePollErrors = 0;
                if (orderId != null && !orderId.isBlank()) {
                    IOrderExpiryHandler handler = expiryHandler == null ? null : expiryHandler.getIfAvailable();
                    if (handler != null) {
                        try {
                            handler.expire(orderId);
                            expiredHandledCount.incrementAndGet();
                        } catch (Exception error) {
                            handlerFailures.incrementAndGet();
                            log.warn("order_delay_expire_failed orderId={} diagnostic={}", orderId, FailureDiagnostics.describe(error));
                        }
                    }
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            } catch (RuntimeException error) {
                if (!running.get() || Thread.currentThread().isInterrupted() || isInterruptedCause(error)) {
                    if (isInterruptedCause(error)) {
                        Thread.currentThread().interrupt();
                    }
                    break;
                }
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
    }

    private boolean isInterruptedCause(Throwable error) {
        for (Throwable cursor = error; cursor != null; cursor = cursor.getCause()) {
            if (cursor instanceof InterruptedException) {
                return true;
            }
        }
        return false;
    }
}
