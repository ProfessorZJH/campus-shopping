package cn.bugstack.ai.infrastructure.dao.po;

import java.time.Instant;
import lombok.*;

/** AI 供应商持久化对象（对应表 ai_provider）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderPO {

    private String id;
    private String name;
    private String presetCode;
    private String protocol;
    private String baseUrl;
    private String egressProxyUrl;
    private Integer connectTimeoutMs;
    private Integer readTimeoutMs;
    private String status;
    private String remark;
    private String extraHeadersJson;
    private String endpointPathsJson;
    private String compatOptionsJson;
    private Instant modelsSyncedAt;
    private Instant createdAt;
    private Instant updatedAt;
}
