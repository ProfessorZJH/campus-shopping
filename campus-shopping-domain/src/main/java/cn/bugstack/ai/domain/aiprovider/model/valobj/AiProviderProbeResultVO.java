package cn.bugstack.ai.domain.aiprovider.model.valobj;

/** 在线连通性探活与首字延迟测速结果值对象（仅含脱敏错误分类、向量实测维度与安全提示）。 */
public record AiProviderProbeResultVO(
    boolean ok,
    Integer httpStatus,
    Integer ttftMs,
    int totalMs,
    Integer detectedDimensions,
    String errorCategory,
    String safeMessage
) {
    public AiProviderProbeResultVO {
        totalMs = Math.max(0, totalMs);
        errorCategory = errorCategory == null ? "" : errorCategory;
        safeMessage = safeMessage == null ? "" : safeMessage;
    }
}
