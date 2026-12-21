package cn.bugstack.ai.domain.shoppingai.model.valobj;

/** 导购单轮真实模型与降级可观测诊断元数据（仅脱敏结构化字段，不含凭据、提示词或下游正文）。 */
public record AiTurnDiagnosticsVO(
    String answerSource,
    String fallbackReason,
    String genUiParseStatus,
    int droppedBlockCount,
    String providerHost,
    String model,
    Integer promptTokens,
    Integer completionTokens,
    Integer totalTokens,
    Integer upstreamHttpStatus,
    int llmCalls,
    String mode,
    String warning,
    Boolean vectorDegraded,
    String vectorDegradeReason
) {
    public AiTurnDiagnosticsVO {
        answerSource = answerSource == null || answerSource.isBlank() ? "LLM_UNCONFIGURED" : answerSource.trim();
        fallbackReason = fallbackReason == null || fallbackReason.isBlank() ? null : fallbackReason.trim();
        genUiParseStatus = genUiParseStatus == null || genUiParseStatus.isBlank() ? "NOT_APPLICABLE" : genUiParseStatus.trim();
        droppedBlockCount = Math.max(0, droppedBlockCount);
        providerHost = providerHost == null || providerHost.isBlank() ? null : providerHost.trim();
        model = model == null || model.isBlank() ? null : model.trim();
        llmCalls = Math.max(0, llmCalls);
        mode = mode == null || mode.isBlank() ? null : mode.trim();
        warning = warning == null || warning.isBlank() ? null : warning.trim();
        vectorDegradeReason = vectorDegradeReason == null || vectorDegradeReason.isBlank() ? null : vectorDegradeReason.trim();
    }

    public AiTurnDiagnosticsVO withOutcome(
        String nextAnswerSource,
        String nextFallbackReason,
        String nextMode,
        String nextWarning,
        Boolean nextVectorDegraded,
        String nextVectorDegradeReason
    ) {
        return new AiTurnDiagnosticsVO(
            nextAnswerSource != null ? nextAnswerSource : this.answerSource,
            nextFallbackReason != null ? nextFallbackReason : this.fallbackReason,
            this.genUiParseStatus,
            this.droppedBlockCount,
            this.providerHost,
            this.model,
            this.promptTokens,
            this.completionTokens,
            this.totalTokens,
            this.upstreamHttpStatus,
            this.llmCalls,
            nextMode != null ? nextMode : this.mode,
            nextWarning != null ? nextWarning : this.warning,
            nextVectorDegraded != null ? nextVectorDegraded : this.vectorDegraded,
            nextVectorDegradeReason != null ? nextVectorDegradeReason : this.vectorDegradeReason
        );
    }

    public static AiTurnDiagnosticsVO ruleFastPath(String reason, String mode, String warning) {
        return new AiTurnDiagnosticsVO("RULE_FAST_PATH", reason, "NOT_APPLICABLE", 0, null, null, null, null, null, null, 0, mode, warning, false, null);
    }
}
