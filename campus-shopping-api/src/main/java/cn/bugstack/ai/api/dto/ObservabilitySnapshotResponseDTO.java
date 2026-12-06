package cn.bugstack.ai.api.dto;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import lombok.*;

/** 平台可观测性运行快照响应（含 HTTP 分位延迟、在途请求与 JVM 指标，仅平台管理员可见）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class ObservabilitySnapshotResponseDTO {

    private Instant generatedAt;
    private Long uptimeSeconds;
    private Long inFlightRequests;
    private Long totalRequests;
    private Long status2xxCount;
    private Long status4xxCount;
    private Long status5xxCount;
    private Double errorRate;
    private Long heapUsedBytes;
    private Long heapMaxBytes;
    private Long nonHeapUsedBytes;
    private Integer liveThreads;
    private Integer peakThreads;
    private Long gcCount;
    private Long gcTimeMs;
    private List<RouteMetricResponseDTO> routes;
    private Map<String, Long> customCounters;
}
