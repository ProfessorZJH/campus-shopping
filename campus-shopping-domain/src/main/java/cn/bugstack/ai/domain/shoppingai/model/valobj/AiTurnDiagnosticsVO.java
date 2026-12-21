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
    String vectorDegradeReason,
    Integer primaryLlmCalls,
    Integer auxLlmCalls,
    Integer upstreamHttpRequests,
    Integer retryCount,
    Integer succeededCalls,
    Integer failedCalls,
    Integer reasoningTokens,
    Integer usageMissingCalls,
    String usageStatus,
    String usageSource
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
        primaryLlmCalls = primaryLlmCalls == null ? null : Math.max(0, primaryLlmCalls);
        auxLlmCalls = auxLlmCalls == null ? null : Math.max(0, auxLlmCalls);
        upstreamHttpRequests = upstreamHttpRequests == null ? null : Math.max(0, upstreamHttpRequests);
        retryCount = retryCount == null ? null : Math.max(0, retryCount);
        succeededCalls = succeededCalls == null ? null : Math.max(0, succeededCalls);
        failedCalls = failedCalls == null ? null : Math.max(0, failedCalls);
        reasoningTokens = reasoningTokens == null ? null : Math.max(0, reasoningTokens);
        usageMissingCalls = usageMissingCalls == null ? null : Math.max(0, usageMissingCalls);
        usageStatus = usageStatus == null || usageStatus.isBlank() ? null : usageStatus.trim();
        usageSource = usageSource == null || usageSource.isBlank() ? null : usageSource.trim();
    }

    public AiTurnDiagnosticsVO(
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
        this(
            answerSource,
            fallbackReason,
            genUiParseStatus,
            droppedBlockCount,
            providerHost,
            model,
            promptTokens,
            completionTokens,
            totalTokens,
            upstreamHttpStatus,
            llmCalls,
            mode,
            warning,
            vectorDegraded,
            vectorDegradeReason,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null
        );
    }

    public AiTurnDiagnosticsVO withOutcome(
        String nextAnswerSource,
        String nextFallbackReason,
        String nextMode,
        String nextWarning,
        Boolean nextVectorDegraded,
        String nextVectorDegradeReason
    ) {
        return withOutcome(nextAnswerSource, nextFallbackReason, null, nextMode, nextWarning, nextVectorDegraded, nextVectorDegradeReason);
    }

    public AiTurnDiagnosticsVO withOutcome(
        String nextAnswerSource,
        String nextFallbackReason,
        String nextGenUiParseStatus,
        String nextMode,
        String nextWarning,
        Boolean nextVectorDegraded,
        String nextVectorDegradeReason
    ) {
        return new AiTurnDiagnosticsVO(
            nextAnswerSource != null ? nextAnswerSource : this.answerSource,
            nextFallbackReason != null ? nextFallbackReason : this.fallbackReason,
            nextGenUiParseStatus != null ? nextGenUiParseStatus : this.genUiParseStatus,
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
            nextVectorDegradeReason != null ? nextVectorDegradeReason : this.vectorDegradeReason,
            this.primaryLlmCalls,
            this.auxLlmCalls,
            this.upstreamHttpRequests,
            this.retryCount,
            this.succeededCalls,
            this.failedCalls,
            this.reasoningTokens,
            this.usageMissingCalls,
            this.usageStatus,
            this.usageSource
        );
    }

    /** 合并同轮预召回阶段（/v1/recall）的辅助模型调用账本，确保全链路零漏计。 */
    public AiTurnDiagnosticsVO mergeAuxLedger(AiTurnDiagnosticsVO aux) {
        if (aux == null) return this;
        int extraAux = aux.auxLlmCalls() != null ? aux.auxLlmCalls() : aux.llmCalls();
        int extraHttp = aux.upstreamHttpRequests() != null ? aux.upstreamHttpRequests() : 0;
        if (extraAux <= 0 && extraHttp <= 0) return this;
        int basePrimary = this.primaryLlmCalls != null ? this.primaryLlmCalls : Math.max(0, this.llmCalls - (this.auxLlmCalls != null ? this.auxLlmCalls : 0));
        int baseAux = this.auxLlmCalls != null ? this.auxLlmCalls : 0;
        int mergedAux = baseAux + extraAux;
        int mergedTotal = basePrimary + mergedAux;
        int mergedHttp = (this.upstreamHttpRequests != null ? this.upstreamHttpRequests : 0) + extraHttp;
        int mergedRetries = (this.retryCount != null ? this.retryCount : 0) + (aux.retryCount() != null ? aux.retryCount() : 0);
        int mergedSucceeded = (this.succeededCalls != null ? this.succeededCalls : 0) + (aux.succeededCalls() != null ? aux.succeededCalls() : 0);
        int mergedFailed = (this.failedCalls != null ? this.failedCalls : 0) + (aux.failedCalls() != null ? aux.failedCalls() : 0);
        Integer mergedPt = addNullable(this.promptTokens, aux.promptTokens());
        Integer mergedCt = addNullable(this.completionTokens, aux.completionTokens());
        Integer mergedTt = addNullable(this.totalTokens, aux.totalTokens());
        Integer mergedRt = addNullable(this.reasoningTokens, aux.reasoningTokens());
        int mergedMissing = (this.usageMissingCalls != null ? this.usageMissingCalls : 0) + (aux.usageMissingCalls() != null ? aux.usageMissingCalls() : 0);
        boolean hasTokens = mergedPt != null || mergedCt != null || mergedTt != null;
        String mergedStatus =
            mergedSucceeded <= 0 && !hasTokens ? "NOT_APPLICABLE" : hasTokens && mergedMissing == 0 ? "COMPLETE" : hasTokens ? "PARTIAL" : "UNKNOWN";
        String mergedSource = mergedSucceeded <= 0 && !hasTokens ? "NOT_APPLICABLE" : hasTokens ? "PROVIDER_USAGE" : "UNKNOWN";
        return new AiTurnDiagnosticsVO(
            this.answerSource,
            this.fallbackReason,
            this.genUiParseStatus,
            this.droppedBlockCount,
            this.providerHost != null ? this.providerHost : aux.providerHost(),
            this.model != null ? this.model : aux.model(),
            mergedPt,
            mergedCt,
            mergedTt,
            this.upstreamHttpStatus != null ? this.upstreamHttpStatus : aux.upstreamHttpStatus(),
            mergedTotal,
            this.mode,
            this.warning,
            this.vectorDegraded,
            this.vectorDegradeReason,
            basePrimary,
            mergedAux,
            mergedHttp,
            mergedRetries,
            mergedSucceeded,
            mergedFailed,
            mergedRt,
            mergedMissing,
            mergedStatus,
            mergedSource
        );
    }

    private static Integer addNullable(Integer a, Integer b) {
        if (a == null && b == null) return null;
        return (a == null ? 0 : a) + (b == null ? 0 : b);
    }

    public static AiTurnDiagnosticsVO ruleFastPath(String reason, String mode, String warning) {
        return new AiTurnDiagnosticsVO(
            "RULE_FAST_PATH",
            reason,
            "NOT_APPLICABLE",
            0,
            null,
            null,
            null,
            null,
            null,
            null,
            0,
            mode,
            warning,
            false,
            null,
            0,
            0,
            0,
            0,
            0,
            0,
            null,
            0,
            "NOT_APPLICABLE",
            "NOT_APPLICABLE"
        );
    }
}
