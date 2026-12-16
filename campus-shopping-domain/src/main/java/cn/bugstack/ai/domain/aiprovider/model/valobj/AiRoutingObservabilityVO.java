package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.List;

/** Python 数据面返回的 AI 路由滚动运行观测遥测值对象（仅脱敏元数据，服务不可达时降级返回空快照）。 */
public record AiRoutingObservabilityVO(
    boolean reachable,
    long revision,
    int windowSeconds,
    Summary summary,
    List<ErrorBreakdownItem> errorBreakdown,
    List<DegradedItem> degradedItems,
    List<RoutingEvent> recentEvents
) {
    private static final Summary EMPTY_SUMMARY = new Summary(0L, 0L, 0L, 0L, 0.0, null, null, null, 0L, 0L, 0L, 0, 0, 0);

    public AiRoutingObservabilityVO {
        revision = Math.max(0L, revision);
        windowSeconds = windowSeconds <= 0 ? 3600 : windowSeconds;
        summary = summary == null ? EMPTY_SUMMARY : summary;
        errorBreakdown = errorBreakdown == null ? List.of() : List.copyOf(errorBreakdown);
        degradedItems = degradedItems == null ? List.of() : List.copyOf(degradedItems);
        recentEvents = recentEvents == null ? List.of() : List.copyOf(recentEvents);
    }

    public static AiRoutingObservabilityVO unreachable() {
        return new AiRoutingObservabilityVO(false, 0L, 3600, EMPTY_SUMMARY, List.of(), List.of(), List.of());
    }

    public record Summary(
        long totalRequests,
        long successRequests,
        long failedRequests,
        long failoverSuccessCount,
        double successRate,
        Integer avgTtftMs,
        Integer p50TtftMs,
        Integer p95TtftMs,
        long promptTokens,
        long completionTokens,
        long totalTokens,
        int activeCooldownCount,
        int circuitOpenCount,
        int exhaustedKeyCount
    ) {
        public Summary {
            totalRequests = Math.max(0L, totalRequests);
            successRequests = Math.max(0L, successRequests);
            failedRequests = Math.max(0L, failedRequests);
            failoverSuccessCount = Math.max(0L, failoverSuccessCount);
            promptTokens = Math.max(0L, promptTokens);
            completionTokens = Math.max(0L, completionTokens);
            totalTokens = Math.max(0L, totalTokens);
            activeCooldownCount = Math.max(0, activeCooldownCount);
            circuitOpenCount = Math.max(0, circuitOpenCount);
            exhaustedKeyCount = Math.max(0, exhaustedKeyCount);
        }
    }

    public record ErrorBreakdownItem(String category, long count) {
        public ErrorBreakdownItem {
            category = category == null ? "" : category;
            count = Math.max(0L, count);
        }
    }

    public record DegradedItem(
        String capability,
        String providerId,
        String providerName,
        String keyId,
        String keyLabel,
        String keyMask,
        AiHealthState state,
        String circuitState,
        int cooldownRemainingSec,
        String lastErrorCategory,
        Integer lastHttpStatus,
        long failureCount
    ) {
        public DegradedItem {
            capability = capability == null ? "" : capability;
            providerId = providerId == null ? "" : providerId;
            providerName = providerName == null ? "" : providerName;
            keyId = keyId == null ? "" : keyId;
            keyLabel = keyLabel == null ? "" : keyLabel;
            keyMask = keyMask == null ? "" : keyMask;
            state = state == null ? AiHealthState.UNKNOWN : state;
            circuitState = circuitState == null || circuitState.isBlank() ? "CLOSED" : circuitState;
            cooldownRemainingSec = Math.max(0, cooldownRemainingSec);
            lastErrorCategory = lastErrorCategory == null ? "" : lastErrorCategory;
            failureCount = Math.max(0L, failureCount);
        }
    }

    public record RoutingEvent(
        String eventId,
        String timestamp,
        String capability,
        String strategy,
        String outcome,
        boolean failoverOccurred,
        int totalMs,
        Integer ttftMs,
        int promptTokens,
        int completionTokens,
        String winningProviderName,
        String winningKeyMask,
        String winningModel,
        String errorCategory,
        int attemptsCount,
        String hopsSummary
    ) {
        public RoutingEvent {
            eventId = eventId == null ? "" : eventId;
            timestamp = timestamp == null ? "" : timestamp;
            capability = capability == null ? "" : capability;
            strategy = strategy == null ? "" : strategy;
            outcome = outcome == null ? "" : outcome;
            totalMs = Math.max(0, totalMs);
            promptTokens = Math.max(0, promptTokens);
            completionTokens = Math.max(0, completionTokens);
            winningProviderName = winningProviderName == null ? "" : winningProviderName;
            winningKeyMask = winningKeyMask == null ? "" : winningKeyMask;
            winningModel = winningModel == null ? "" : winningModel;
            errorCategory = errorCategory == null ? "" : errorCategory;
            attemptsCount = Math.max(0, attemptsCount);
            hopsSummary = hopsSummary == null ? "" : hopsSummary;
        }
    }
}
