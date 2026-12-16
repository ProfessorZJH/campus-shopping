package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** 五类 AI 能力槽位路由策略与同步健康总览响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiRoutingOverviewResponseDTO {

    private long revision;
    private long pythonRevision;
    private String syncStatus;
    private List<AiRoutingPolicyResponseDTO> policies;
}
