package cn.bugstack.ai.api.dto;

import lombok.*;

/** 更新指定能力槽位路由策略结果响应（含最新版本号与热同步状态）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiRoutingMutationResponseDTO {

    private AiRoutingPolicyResponseDTO policy;
    private long revision;
    private String syncStatus;
}
