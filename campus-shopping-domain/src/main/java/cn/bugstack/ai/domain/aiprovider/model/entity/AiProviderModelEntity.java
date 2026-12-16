package cn.bugstack.ai.domain.aiprovider.model.entity;

import cn.bugstack.ai.domain.aiprovider.model.valobj.AiModelSource;
import java.time.Instant;
import java.util.List;

/** AI 供应商模型目录单条持久实体（区分上游发现与手工维护，保留管理员手工覆写标记）。 */
public record AiProviderModelEntity(
    String id,
    String providerId,
    String modelId,
    String displayName,
    List<String> capabilities,
    Integer suggestedDimensions,
    Integer contextLength,
    AiModelSource source,
    boolean manualOverride,
    boolean enabled,
    Instant createdAt,
    Instant updatedAt
) {
    public AiProviderModelEntity {
        displayName = displayName == null || displayName.isBlank() ? (modelId == null ? "" : modelId) : displayName;
        capabilities = capabilities == null || capabilities.isEmpty() ? List.of("CHAT_MAIN") : List.copyOf(capabilities);
        source = source == null ? AiModelSource.DISCOVERED : source;
    }
}
