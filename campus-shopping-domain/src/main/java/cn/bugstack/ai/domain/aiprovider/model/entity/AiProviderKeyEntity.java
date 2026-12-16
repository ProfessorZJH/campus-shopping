package cn.bugstack.ai.domain.aiprovider.model.entity;

import cn.bugstack.ai.domain.aiprovider.model.valobj.AiKeyStatus;
import java.time.Instant;

/** 供应商多 Key 池中的单条加密密钥实体；toString 永不输出密文。 */
public record AiProviderKeyEntity(
    String keyId,
    String providerId,
    String label,
    String apiKeyCiphertext,
    String keyMask,
    int weight,
    AiKeyStatus status,
    Boolean lastProbeOk,
    Integer lastProbeHttpStatus,
    Integer lastProbeLatencyMs,
    String lastProbeError,
    Instant lastProbeAt,
    Instant createdAt,
    Instant updatedAt
) {
    public AiProviderKeyEntity {
        status = status == null ? AiKeyStatus.ACTIVE : status;
        lastProbeError = lastProbeError == null ? "" : lastProbeError;
    }

    public boolean hasKey() {
        return apiKeyCiphertext != null && !apiKeyCiphertext.isBlank();
    }

    public boolean isActive() {
        return status == AiKeyStatus.ACTIVE && hasKey();
    }

    @Override
    public String toString() {
        return (
            "AiProviderKeyEntity[keyId=" +
            keyId +
            ", providerId=" +
            providerId +
            ", label=" +
            label +
            ", keyMask=" +
            keyMask +
            ", weight=" +
            weight +
            ", status=" +
            status +
            "]"
        );
    }
}
