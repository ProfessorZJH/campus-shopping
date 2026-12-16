package cn.bugstack.ai.infrastructure.dao.po;

import java.time.Instant;
import lombok.*;

/** AI 供应商加密 API Key 池持久化对象（对应表 ai_provider_key；不存明文）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderKeyPO {

    private String id;
    private String providerId;
    private String label;
    private String apiKeyCiphertext;
    private String keyMask;
    private Integer weight;
    private String status;
    private Boolean lastProbeOk;
    private Integer lastProbeHttpStatus;
    private Integer lastProbeLatencyMs;
    private String lastProbeError;
    private Instant lastProbeAt;
    private Instant createdAt;
    private Instant updatedAt;
}
