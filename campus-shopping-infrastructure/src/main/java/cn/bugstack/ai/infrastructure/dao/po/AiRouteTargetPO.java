package cn.bugstack.ai.infrastructure.dao.po;

import java.time.Instant;
import lombok.*;

/** AI 能力槽位路由目标映射持久化对象（对应表 ai_route_target）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiRouteTargetPO {

    private String id;
    private String capability;
    private String providerId;
    private String upstreamModel;
    private Integer priority;
    private Integer weight;
    private Integer dimensions;
    private Boolean enabled;
    private Instant createdAt;
    private Instant updatedAt;
}
