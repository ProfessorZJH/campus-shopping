package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** 内置 OpenAI 兼容 AI 供应商预设模板响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderPresetResponseDTO {

    private String presetCode;
    private String displayName;
    private String protocol;
    private String defaultBaseUrl;
    private List<String> suggestedChatModels;
    private List<String> suggestedEmbeddingModels;
    private List<String> suggestedVisionModels;
    private List<String> suggestedRerankerModels;
    private String description;
}
