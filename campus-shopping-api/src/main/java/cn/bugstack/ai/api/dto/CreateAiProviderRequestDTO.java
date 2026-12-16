package cn.bugstack.ai.api.dto;

import java.util.Map;
import lombok.*;

/** 创建 AI 供应商请求体（可选附带初始明文 API Key，服务端加密落库后永不回显）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class CreateAiProviderRequestDTO {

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
    private String initialKeyLabel;
    private String initialApiKey;
    private Integer initialKeyWeight;
}
