package cn.bugstack.ai.api.dto;

import java.util.Map;
import lombok.*;

/** 在线拉取上游可用模型列表请求体（支持已保存供应商或未保存草稿直连探测）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class DiscoverAiModelsRequestDTO {

    private String providerId;
    private String keyId;
    private String protocol;
    private String baseUrl;
    private String egressProxyUrl;
    private String apiKey;
    private Map<String, String> extraHeaders;
    private AiProviderEndpointPathsDTO endpointPaths;
    private Integer timeoutMs;
    /** 为 false 时仅拉取并返回上游可用模型供勾选，不自动全量落库覆盖；缺省或为 true 保持原有合并持久化行为。 */
    private Boolean persist;
}
