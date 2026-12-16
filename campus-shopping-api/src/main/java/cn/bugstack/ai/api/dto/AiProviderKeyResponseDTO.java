package cn.bugstack.ai.api.dto;

import java.time.Instant;
import lombok.*;

/** 单条脱敏 API Key 池条目响应（绝不包含明文密钥，仅返回脱敏掩码与探活/健康态）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderKeyResponseDTO {

    private String keyId;
    private String providerId;
    private String label;
    private String keyMask;
    private boolean hasKey;
    private int weight;
    private String status;
    private Boolean lastProbeOk;
    private Integer lastProbeHttpStatus;
    private Integer lastProbeLatencyMs;
    private String lastProbeError;
    private Instant lastProbeAt;
    private AiKeyRuntimeHealthResponseDTO runtimeHealth;
    private Instant createdAt;
    private Instant updatedAt;
}
