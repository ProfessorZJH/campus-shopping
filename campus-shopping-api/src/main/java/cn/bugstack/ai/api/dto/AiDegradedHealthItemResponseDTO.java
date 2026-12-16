package cn.bugstack.ai.api.dto;

import lombok.*;

/** AI 路由运行观测降级、冷却或熔断节点明细响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiDegradedHealthItemResponseDTO {

    private String capability;
    private String providerId;
    private String providerName;
    private String keyId;
    private String keyLabel;
    private String keyMask;
    private String state;
    private String circuitState;
    private int cooldownRemainingSec;
    private String lastErrorCategory;
    private Integer lastHttpStatus;
    private long failureCount;
}
