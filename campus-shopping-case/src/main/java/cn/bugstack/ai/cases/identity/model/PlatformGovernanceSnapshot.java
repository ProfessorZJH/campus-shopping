package cn.bugstack.ai.cases.identity.model;

import java.time.Instant;
import java.util.List;
import java.util.Objects;

/** 平台治理健康总览只读快照（全量指标与告警均由服务端确定性聚合计算）。 */
public record PlatformGovernanceSnapshot(
    int windowDays,
    Instant generatedAt,
    String healthLevel,
    long totalMerchants,
    long activeMerchants,
    long suspendedMerchants,
    long pendingApplications,
    long totalProducts,
    long publishedProducts,
    long openAfterSales,
    long platformReviewAfterSales,
    long failedKnowledgeDocs,
    long indexingKnowledgeDocs,
    List<RiskAlert> riskAlerts,
    List<String> actionHints
) {
    public PlatformGovernanceSnapshot {
        riskAlerts = riskAlerts == null ? List.of() : riskAlerts.stream().filter(Objects::nonNull).toList();
        actionHints = actionHints == null ? List.of() : actionHints.stream().filter(Objects::nonNull).toList();
    }

    /** 平台级单条确定性风险告警项。 */
    public record RiskAlert(String code, String severity, String title, long count, String detail, String targetRoute) {}
}
