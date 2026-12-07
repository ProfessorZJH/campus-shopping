package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** 平台运营治理健康总览快照响应；全量指标由服务端只读聚合确定性计算。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class PlatformGovernanceOverviewResponseDTO {

    private int windowDays;
    private String generatedAt;
    private String healthLevel;
    private long totalMerchants;
    private long activeMerchants;
    private long suspendedMerchants;
    private long pendingApplications;
    private long totalProducts;
    private long publishedProducts;
    private long openAfterSales;
    private long platformReviewAfterSales;
    private long failedKnowledgeDocs;
    private long indexingKnowledgeDocs;
    private List<GovernanceRiskAlertResponseDTO> riskAlerts;
    private List<String> actionHints;
}
