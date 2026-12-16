package cn.bugstack.ai.api.dto;

import lombok.*;

/** 能力槽位下单个上游路由目标配置项请求体。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiRouteTargetRequestDTO {

    private String targetId;
    private String providerId;
    private String upstreamModel;
    private Integer priority;
    private Integer weight;
    private Integer dimensions;
    private Boolean enabled;
}
