package cn.bugstack.ai.api.dto;

import java.util.Map;
import lombok.*;

/** 更新 AI 供应商基础配置请求体（不改动已保存的加密 API Key）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class UpdateAiProviderRequestDTO {

    private String name;
    private String presetCode;
    private String protocol;
    private String baseUrl;
    private String egressProxyUrl;
    private Integer connectTimeoutMs;
    private Integer readTimeoutMs;
    private String status;
    private String remark;
    private Map<String, String> extraHeaders;
    private AiProviderEndpointPathsDTO endpointPaths;
    private AiProviderCompatOptionsDTO compatOptions;
}
