package cn.bugstack.ai.infrastructure.dao.po;

import java.time.Instant;
import lombok.*;

/** AI 供应商持久模型目录持久化对象（对应表 ai_provider_model）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderModelPO {

    private String id;
    private String providerId;
    private String modelId;
    private String displayName;
    private String capabilitiesJson;
    private Integer suggestedDimensions;
    private Integer contextLength;
    private String source;
    private Boolean manualOverride;
    private Boolean enabled;
    private Instant createdAt;
    private Instant updatedAt;
}
