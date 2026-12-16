package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** 更新指定能力槽位路由策略与候选目标链请求体（声明式全量替换）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class UpdateAiRoutingPolicyRequestDTO {

    private String strategy;
    private Integer maxAttempts;
    private Integer firstTokenTimeoutMs;
    private Boolean fallbackToEnv;
    private Integer cbFailureThreshold;
    private Integer cbCooldownSeconds;
    private List<AiRouteTargetRequestDTO> targets;
}
