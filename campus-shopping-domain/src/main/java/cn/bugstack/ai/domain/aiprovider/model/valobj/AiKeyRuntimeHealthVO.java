package cn.bugstack.ai.domain.aiprovider.model.valobj;

/** 单条 API Key 在 Python 数据面的实时健康与冷却遥测值对象。 */
public record AiKeyRuntimeHealthVO(
    String capability,
    String providerId,
    String keyId,
    AiHealthState state,
    int cooldownRemainingSec,
    Integer ewmaTtftMs,
    String lastErrorCategory,
    Integer lastHttpStatus,
    long successCount,
    long failureCount,
    long failoverCount,
    String circuitState,
    int failuresInWindow,
    long promptTokens,
    long completionTokens,
    long totalTokens,
    String lastSuccessAt,
    String lastFailureAt
) {
    public AiKeyRuntimeHealthVO {
        state = state == null ? AiHealthState.UNKNOWN : state;
        cooldownRemainingSec = Math.max(0, cooldownRemainingSec);
        if (ewmaTtftMs != null && ewmaTtftMs <= 0) {
            ewmaTtftMs = null;
        }
        lastErrorCategory = lastErrorCategory == null ? "" : lastErrorCategory;
        successCount = Math.max(0L, successCount);
        failureCount = Math.max(0L, failureCount);
        failoverCount = Math.max(0L, failoverCount);
        circuitState = circuitState == null || circuitState.isBlank() ? "CLOSED" : circuitState.trim();
        failuresInWindow = Math.max(0, failuresInWindow);
        promptTokens = Math.max(0L, promptTokens);
        completionTokens = Math.max(0L, completionTokens);
        totalTokens = Math.max(0L, totalTokens);
        lastSuccessAt = lastSuccessAt == null || lastSuccessAt.isBlank() ? null : lastSuccessAt.trim();
        lastFailureAt = lastFailureAt == null || lastFailureAt.isBlank() ? null : lastFailureAt.trim();
    }

    public static AiKeyRuntimeHealthVO unknown(String providerId, String keyId) {
        return new AiKeyRuntimeHealthVO("", providerId, keyId, AiHealthState.UNKNOWN, 0, null, "", null, 0L, 0L, 0L, "CLOSED", 0, 0L, 0L, 0L, null, null);
    }
}
