package cn.bugstack.ai.trigger.job;

import cn.bugstack.ai.cases.shoppingai.IAsyncOutboxCase;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import jakarta.annotation.PreDestroy;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/** 统一 MySQL Outbox 后台调度工作器：周期领取到期与过期租约任务，停机平滑止流。 */
@Slf4j
@Component
@ConditionalOnProperty(name = "campus.jobs.enabled", havingValue = "true", matchIfMissing = true)
public class AsyncOutboxWorker {

    private final IAsyncOutboxCase outboxCase;
    private final int batchSize;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean stopping = new AtomicBoolean(false);
    private final AtomicLong totalProcessed = new AtomicLong();
    private final AtomicLong totalFailures = new AtomicLong();

    public AsyncOutboxWorker(IAsyncOutboxCase outboxCase, @Value("${campus.outbox.batch-size:20}") int batchSize) {
        this.outboxCase = outboxCase;
        this.batchSize = Math.max(1, Math.min(100, batchSize));
    }

    @PreDestroy
    public void stop() {
        stopping.set(true);
    }

    @Scheduled(initialDelayString = "${campus.outbox.initial-delay-ms:2000}", fixedDelayString = "${campus.outbox.poll-delay-ms:2000}")
    public void poll() {
        if (stopping.get() || Thread.currentThread().isInterrupted()) {
            return;
        }
        if (!running.compareAndSet(false, true)) {
            return;
        }
        try {
            int processed = outboxCase.drainBatch(batchSize);
            if (processed > 0) {
                totalProcessed.addAndGet(processed);
                log.info("async_outbox_batch_processed count={} total={}", processed, totalProcessed.get());
            }
        } catch (RuntimeException error) {
            if (error.getCause() instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            log.error("async_outbox_poll_failed diagnostic={} failures={}", FailureDiagnostics.describe(error), totalFailures.incrementAndGet());
        } finally {
            running.set(false);
        }
    }

    public long totalProcessed() {
        return totalProcessed.get();
    }

    public long totalFailures() {
        return totalFailures.get();
    }
}
