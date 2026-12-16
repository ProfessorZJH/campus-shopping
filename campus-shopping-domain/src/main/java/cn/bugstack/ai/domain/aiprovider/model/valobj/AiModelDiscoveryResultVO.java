package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.List;

/** Python 数据面返回的上游模型发现与能力分类结果值对象。 */
public record AiModelDiscoveryResultVO(boolean ok, Integer httpStatus, int totalMs, String errorCategory, String safeMessage, List<DiscoveredModel> models) {
    public AiModelDiscoveryResultVO {
        totalMs = Math.max(0, totalMs);
        errorCategory = errorCategory == null ? "" : errorCategory;
        safeMessage = safeMessage == null ? "" : safeMessage;
        models = models == null ? List.of() : List.copyOf(models);
    }

    public record DiscoveredModel(
        String modelId,
        String displayName,
        String ownedBy,
        List<String> capabilities,
        Integer suggestedDimensions,
        Integer contextLength
    ) {
        public DiscoveredModel {
            displayName = displayName == null || displayName.isBlank() ? (modelId == null ? "" : modelId) : displayName;
            ownedBy = ownedBy == null ? "" : ownedBy;
            capabilities = capabilities == null || capabilities.isEmpty() ? List.of("CHAT_MAIN") : List.copyOf(capabilities);
        }
    }
}
