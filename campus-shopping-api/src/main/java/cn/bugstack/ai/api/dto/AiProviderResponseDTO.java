package cn.bugstack.ai.api.dto;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import lombok.*;

/** 单个 AI 供应商详情及其脱敏多 Key 池响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderResponseDTO {

    private String providerId;
    private String name;
    private String presetCode;
    private String protocol;
    private String baseUrl;
    private String egressProxyUrl;
    private int connectTimeoutMs;
    private int readTimeoutMs;
    private String status;
    private String remark;
    private Map<String, String> extraHeaders;
    private AiProviderEndpointPathsDTO endpointPaths;
    private AiProviderCompatOptionsDTO compatOptions;
    private Instant modelsSyncedAt;
    private int enabledModelCount;
    private int totalModelCount;
    private List<AiProviderModelResponseDTO> models;
    private Instant createdAt;
    private Instant updatedAt;
    private int activeKeyCount;
    private List<AiProviderKeyResponseDTO> keys;
}
