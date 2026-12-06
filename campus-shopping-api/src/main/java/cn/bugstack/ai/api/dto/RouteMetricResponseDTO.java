package cn.bugstack.ai.api.dto;

import lombok.*;

/** 单条归一化 HTTP 路由的吞吐量、状态码分布与分位延迟指标。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class RouteMetricResponseDTO {

    private String method;
    private String route;
    private Long count;
    private Long status2xx;
    private Long status4xx;
    private Long status5xx;
    private Double avgLatencyMs;
    private Double p50LatencyMs;
    private Double p95LatencyMs;
    private Double p99LatencyMs;
    private Double maxLatencyMs;
}
