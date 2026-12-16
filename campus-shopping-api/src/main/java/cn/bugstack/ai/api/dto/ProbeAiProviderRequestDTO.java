package cn.bugstack.ai.api.dto;

import java.util.Map;
import lombok.*;

/** AI 供应商在线连通性探活测速请求体（支持已保存 providerId+keyId 或草稿 baseUrl+apiKey）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class ProbeAiProviderRequestDTO {

    private String capability;
    private String providerId;
    private String keyId;
    private String protocol;
    private String baseUrl;
    private String egressProxyUrl;
    private String apiKey;
    private String model;
    private Integer dimensions;
    private Map<String, String> extraHeaders;
    private AiProviderEndpointPathsDTO endpointPaths;
    private AiProviderCompatOptionsDTO compatOptions;
    private Integer timeoutMs;
}
