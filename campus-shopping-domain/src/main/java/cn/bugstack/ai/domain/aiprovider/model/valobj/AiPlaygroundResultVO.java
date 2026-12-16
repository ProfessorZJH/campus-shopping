package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.List;

/** 能力槽位实时路由演练结果值对象；toString 省略 outputPreview 避免输出正文进入日志。 */
public record AiPlaygroundResultVO(
    boolean ok,
    AiCapability capability,
    String strategy,
    String winningProviderId,
    String winningProviderName,
    String winningKeyMask,
    String winningModel,
    boolean usedEnvFallback,
    Integer ttftMs,
    int totalMs,
    Double tokensPerSec,
    int promptTokens,
    int completionTokens,
    int totalTokens,
    String outputPreview,
    Integer detectedDimensions,
    Double embeddingSimilarity,
    List<RerankItem> rerankResults,
    String errorCategory,
    String safeMessage,
    List<Hop> hops
) {
    public AiPlaygroundResultVO {
        strategy = strategy == null || strategy.isBlank() ? AiRoutingStrategy.PRIORITY_FAILOVER.name() : strategy;
        winningProviderId = winningProviderId == null ? "" : winningProviderId;
        winningProviderName = winningProviderName == null ? "" : winningProviderName;
        winningKeyMask = winningKeyMask == null ? "" : winningKeyMask;
        winningModel = winningModel == null ? "" : winningModel;
        totalMs = Math.max(0, totalMs);
        promptTokens = Math.max(0, promptTokens);
        completionTokens = Math.max(0, completionTokens);
        totalTokens = Math.max(0, totalTokens);
        outputPreview = outputPreview == null ? "" : outputPreview;
        rerankResults = rerankResults == null ? List.of() : List.copyOf(rerankResults);
        errorCategory = errorCategory == null ? "" : errorCategory;
        safeMessage = safeMessage == null ? "" : safeMessage;
        hops = hops == null ? List.of() : List.copyOf(hops);
    }

    @Override
    public String toString() {
        return (
            "AiPlaygroundResultVO[ok=" +
            ok +
            ", capability=" +
            capability +
            ", strategy=" +
            strategy +
            ", winningProviderId=" +
            winningProviderId +
            ", winningModel=" +
            winningModel +
            ", totalMs=" +
            totalMs +
            ", hops=" +
            hops.size() +
            "]"
        );
    }

    public record Hop(
        int attempt,
        String tierCode,
        String providerId,
        String providerName,
        String keyMask,
        String model,
        boolean ok,
        Integer httpStatus,
        String errorCategory,
        String safeMessage,
        Integer ttftMs,
        int totalMs,
        boolean simulated
    ) {
        public Hop {
            attempt = Math.max(1, attempt);
            tierCode = tierCode == null ? "" : tierCode;
            providerId = providerId == null ? "" : providerId;
            providerName = providerName == null ? "" : providerName;
            keyMask = keyMask == null ? "" : keyMask;
            model = model == null ? "" : model;
            errorCategory = errorCategory == null ? "" : errorCategory;
            safeMessage = safeMessage == null ? "" : safeMessage;
            totalMs = Math.max(0, totalMs);
        }
    }

    public record RerankItem(int index, double score, String text) {
        public RerankItem {
            text = text == null ? "" : text;
        }
    }
}
