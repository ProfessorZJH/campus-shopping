package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** AI 路由运行观测总览响应（滚动指标、错误分布、降级矩阵与近期故障转移事件流）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiRoutingObservabilityResponseDTO {

    private long revision;
    private long pythonRevision;
    private String syncStatus;
    private int windowSeconds;
    private AiObservabilitySummaryResponseDTO summary;
    private List<AiErrorBreakdownItemResponseDTO> errorBreakdown;
    private List<AiDegradedHealthItemResponseDTO> degradedItems;
    private List<AiRoutingEventResponseDTO> recentEvents;
}
