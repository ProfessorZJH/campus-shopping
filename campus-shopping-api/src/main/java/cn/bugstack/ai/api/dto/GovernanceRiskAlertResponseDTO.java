package cn.bugstack.ai.api.dto;

import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** 平台治理单条风险告警响应；仅返回聚合计数与安全中文摘要，绝不暴露敏感信息。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class GovernanceRiskAlertResponseDTO {

    private String code;
    private String severity;
    private String title;
    private long count;
    private String detail;
    private String targetRoute;
}
