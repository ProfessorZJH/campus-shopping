package cn.bugstack.ai.trigger.job;

import cn.bugstack.ai.cases.aiprovider.IAdminAiProviderCase;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import jakarta.annotation.PreDestroy;
import java.util.concurrent.atomic.AtomicBoolean;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/**
 * AI 供应商与能力路由快照后台自愈核对任务：
 * 周期检查 Python ai-service 内存快照 revision 是否滞后于数据库权威 revision，
 * 滞后时幂等补推快照，确保 Python 重启后无需管理员手工访问页面即可自动恢复数据库路由配置。
 */
@Slf4j
@Component
@ConditionalOnProperty(name = "campus.jobs.enabled", havingValue = "true", matchIfMissing = true)
public class AiProviderSyncReconcilerJob {

    private final IAdminAiProviderCase adminAiProviderCase;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean stopped = new AtomicBoolean(false);

    public AiProviderSyncReconcilerJob(IAdminAiProviderCase adminAiProviderCase) {
        this.adminAiProviderCase = adminAiProviderCase;
    }

    @PreDestroy
    public void stop() {
        stopped.set(true);
    }

    @Scheduled(fixedDelayString = "${campus.ai.provider-sync-reconcile-ms:30000}", initialDelayString = "${campus.ai.provider-sync-reconcile-initial-ms:15000}")
    public void reconcile() {
        if (stopped.get() || Thread.currentThread().isInterrupted()) {
            return;
        }
        if (!running.compareAndSet(false, true)) {
            return;
        }
        try {
            adminAiProviderCase.reconcileSnapshotIfLagging();
        } catch (RuntimeException error) {
            // 仅记录安全异常诊断，严禁打印凭据或中断调度线程。
            log.warn("ai_provider_reconciler_failed diagnostic={}", FailureDiagnostics.describe(error));
        } finally {
            running.set(false);
        }
    }
}
