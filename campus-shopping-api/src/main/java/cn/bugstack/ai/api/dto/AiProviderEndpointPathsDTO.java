package cn.bugstack.ai.api.dto;

import lombok.*;

/** AI 供应商相对端点路径覆写配置（留空则沿用标准 OpenAI 兼容默认路径）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderEndpointPathsDTO {

    private String chatPath;
    private String embeddingPath;
    private String rerankPath;
    private String modelsPath;
}
