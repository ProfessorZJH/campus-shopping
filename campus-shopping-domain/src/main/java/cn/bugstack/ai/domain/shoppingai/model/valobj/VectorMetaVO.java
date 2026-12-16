package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.Objects;

/**
 * 双运行模式（Exact + Milvus）检索降级与运行态元数据值对象（ADR-026）：
 * 只要 {@code effectiveBackend != configuredBackend} 或发生降级，{@code degraded} 强制为 {@code true}。
 */
public record VectorMetaVO(
    String configuredBackend,
    String effectiveBackend,
    String indexType,
    String embeddingModel,
    int embeddingDim,
    boolean degraded,
    String degradeReason,
    boolean fallbackValidated,
    int vectorCountScanned,
    long latencyMs
) {
    public VectorMetaVO {
        configuredBackend = configuredBackend == null || configuredBackend.isBlank() ? "exact" : configuredBackend.strip();
        effectiveBackend = effectiveBackend == null || effectiveBackend.isBlank() ? configuredBackend : effectiveBackend.strip();
        indexType = indexType == null || indexType.isBlank() ? "NONE" : indexType.strip();
        embeddingModel = embeddingModel == null ? "" : embeddingModel.strip();
        embeddingDim = Math.max(0, embeddingDim);
        if (!Objects.equals(configuredBackend, effectiveBackend) || (degradeReason != null && !degradeReason.isBlank())) {
            degraded = true;
        }
        degradeReason = degradeReason != null && !degradeReason.isBlank() ? degradeReason.strip() : null;
        if (!degraded) {
            fallbackValidated = false;
        }
        vectorCountScanned = Math.max(0, vectorCountScanned);
        latencyMs = Math.max(0L, latencyMs);
    }
}
