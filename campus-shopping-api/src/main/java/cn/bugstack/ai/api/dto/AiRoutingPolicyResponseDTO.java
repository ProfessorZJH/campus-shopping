package cn.bugstack.ai.api.dto;

import java.time.Instant;
import java.util.List;
import lombok.*;

/** 单个能力槽位路由策略、熔断参数与候选目标链响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiRoutingPolicyResponseDTO {

    private String capability;
    private String strategy;
    private int maxAttempts;
    private int firstTokenTimeoutMs;
    private boolean fallbackToEnv;
    private int cbFailureThreshold;
    private int cbCooldownSeconds;
    private long revision;
    private Instant updatedAt;
    private boolean envFallbackAvailable;
    private List<AiRouteTargetResponseDTO> targets;
}
