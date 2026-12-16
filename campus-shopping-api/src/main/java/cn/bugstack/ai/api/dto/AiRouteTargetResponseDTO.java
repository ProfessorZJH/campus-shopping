package cn.bugstack.ai.api.dto;

import lombok.*;

/** 能力槽位下单个上游模型路由目标及聚合健康态响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiRouteTargetResponseDTO {

    private String targetId;
    private String capability;
    private String providerId;
    private String providerName;
    private String providerStatus;
    private String upstreamModel;
    private int priority;
    private int weight;
    private Integer dimensions;
    private boolean enabled;
    private int activeKeyCount;
    private String healthState;
    private Integer ewmaTtftMs;
    private long failoverCount;
}
