package cn.bugstack.ai.api.dto;

import lombok.*;

/** AI 路由滚动时间窗运行观测核心汇总指标响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiObservabilitySummaryResponseDTO {

    private long totalRequests;
    private long successRequests;
    private long failedRequests;
    private long failoverSuccessCount;
    private double successRate;
    private Integer avgTtftMs;
    private Integer p50TtftMs;
    private Integer p95TtftMs;
    private long promptTokens;
    private long completionTokens;
    private long totalTokens;
    private int activeCooldownCount;
    private int circuitOpenCount;
    private int exhaustedKeyCount;
}
