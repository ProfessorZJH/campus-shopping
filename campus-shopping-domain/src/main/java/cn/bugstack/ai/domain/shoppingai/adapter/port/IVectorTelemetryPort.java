package cn.bugstack.ai.domain.shoppingai.adapter.port;

import java.util.Map;

/** Wave 2 向量检索与补偿运行态可观测性端口（供 Prometheus 指标导出与平台治理告警消费）。 */
public interface IVectorTelemetryPort {
    record SearchCounterKey(String scope, String configuredBackend, String effectiveBackend, boolean degraded, String status) {}

    record FallbackCounterKey(String scope, String reason) {}

    Map<SearchCounterKey, Long> vectorSearchCounts();

    Map<FallbackCounterKey, Long> vectorFallbackCounts();

    Map<String, Long> productSyncBacklogByStatus();

    Map<String, Long> knowledgeSyncBacklogByStatus();

    long alertingVectorSyncFailureCount();

    default void recordVectorSearch(String scope, String configuredBackend, String effectiveBackend, boolean degraded, String status) {}

    default void recordVectorFallback(String scope, String reason) {}
}
