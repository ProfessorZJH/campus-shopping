package cn.bugstack.ai.domain.aiprovider.model.entity;

import cn.bugstack.ai.domain.aiprovider.model.valobj.AiCapability;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRoutingStrategy;
import java.time.Instant;
import java.util.List;

/** 单个 AI 能力槽位的路由策略、熔断参数与目标链实体。 */
public record AiRoutingPolicyEntity(
    AiCapability capability,
    AiRoutingStrategy strategy,
    int maxAttempts,
    int firstTokenTimeoutMs,
    boolean fallbackToEnv,
    int cbFailureThreshold,
    int cbCooldownSeconds,
    long revision,
    Instant updatedAt,
    List<AiRouteTargetEntity> targets
) {
    public AiRoutingPolicyEntity {
        strategy = strategy == null ? AiRoutingStrategy.PRIORITY_FAILOVER : strategy;
        targets = targets == null ? List.of() : List.copyOf(targets);
    }
}
