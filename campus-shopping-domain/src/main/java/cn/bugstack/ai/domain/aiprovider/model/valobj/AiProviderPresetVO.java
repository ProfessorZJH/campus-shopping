package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.List;

/** 内置 OpenAI 兼容供应商预设模板值对象。 */
public record AiProviderPresetVO(
    String presetCode,
    String displayName,
    AiProtocol protocol,
    String defaultBaseUrl,
    List<String> suggestedChatModels,
    List<String> suggestedEmbeddingModels,
    List<String> suggestedVisionModels,
    List<String> suggestedRerankerModels,
    String description
) {
    public AiProviderPresetVO {
        suggestedChatModels = suggestedChatModels == null ? List.of() : List.copyOf(suggestedChatModels);
        suggestedEmbeddingModels = suggestedEmbeddingModels == null ? List.of() : List.copyOf(suggestedEmbeddingModels);
        suggestedVisionModels = suggestedVisionModels == null ? List.of() : List.copyOf(suggestedVisionModels);
        suggestedRerankerModels = suggestedRerankerModels == null ? List.of() : List.copyOf(suggestedRerankerModels);
    }
}
