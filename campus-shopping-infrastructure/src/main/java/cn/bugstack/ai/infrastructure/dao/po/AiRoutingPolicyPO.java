package cn.bugstack.ai.infrastructure.dao.po;

import java.time.Instant;
import lombok.*;

/** AI 能力槽位路由策略持久化对象（对应表 ai_routing_policy）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiRoutingPolicyPO {

    private String capability;
    private String strategy;
    private Integer maxAttempts;
    private Integer firstTokenTimeoutMs;
    private Boolean fallbackToEnv;
    private Integer cbFailureThreshold;
    private Integer cbCooldownSeconds;
    private Long revision;
    private Instant updatedAt;
}
