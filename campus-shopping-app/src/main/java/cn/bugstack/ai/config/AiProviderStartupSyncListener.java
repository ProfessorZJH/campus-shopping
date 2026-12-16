package cn.bugstack.ai.config;

import cn.bugstack.ai.cases.aiprovider.IAdminAiProviderCase;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/**
 * 应用就绪后向 Python ai-service 自动推送一次权威 AI 供应商与路由快照。
 * 在隔离单测（campus.jobs.enabled=false）或未配置 AI_SERVICE_KEY 时自动跳过，不阻塞应用启动。
 */
@Component
@ConditionalOnProperty(name = "campus.jobs.enabled", havingValue = "true", matchIfMissing = true)
public class AiProviderStartupSyncListener {

    private final IAdminAiProviderCase adminAiProviderCase;

    public AiProviderStartupSyncListener(IAdminAiProviderCase adminAiProviderCase) {
        this.adminAiProviderCase = adminAiProviderCase;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void onApplicationReady() {
        adminAiProviderCase.syncOnStartup();
    }
}
