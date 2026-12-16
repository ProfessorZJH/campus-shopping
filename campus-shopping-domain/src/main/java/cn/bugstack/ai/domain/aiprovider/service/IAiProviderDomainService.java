package cn.bugstack.ai.domain.aiprovider.service;

import cn.bugstack.ai.domain.aiprovider.model.entity.AiRouteTargetEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRoutingPolicyEntity;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiCapability;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderCompatOptionsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderEndpointPathsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderPresetVO;
import java.util.List;
import java.util.Map;

/** AI 供应商与能力路由纯领域规则服务（预设模板、密钥脱敏、参数边界与纯字符 URL 形态校验）。 */
public interface IAiProviderDomainService {
    List<AiProviderPresetVO> presets();

    String normalizeProviderName(String raw);

    String normalizePresetCode(String raw);

    String normalizeRemark(String raw);

    String normalizeKeyLabel(String raw, String fallback);

    String normalizeModelName(String raw);

    String validateUrlShape(String raw, boolean required);

    String normalizePlainApiKey(String raw);

    String maskApiKey(String rawPlainApiKey);

    int normalizeConnectTimeoutMs(Integer raw);

    int normalizeReadTimeoutMs(Integer raw);

    int normalizeProbeTimeoutMs(Integer raw);

    int normalizeWeight(Integer raw);

    int normalizePriority(Integer raw);

    int normalizeMaxAttempts(Integer raw);

    int normalizeFirstTokenTimeoutMs(Integer raw);

    int normalizeCbFailureThreshold(Integer raw);

    int normalizeCbCooldownSeconds(Integer raw);

    Integer normalizeDimensions(AiCapability capability, Integer raw);

    void validateEmbeddingTargetDimensions(AiCapability capability, List<AiRouteTargetEntity> targets);

    AiRoutingPolicyEntity defaultPolicy(AiCapability capability);

    Map<String, String> normalizeExtraHeaders(Map<String, String> raw);

    AiProviderEndpointPathsVO normalizeEndpointPaths(AiProviderEndpointPathsVO raw);

    AiProviderCompatOptionsVO normalizeCompatOptions(AiProviderCompatOptionsVO raw);

    String normalizeModelDisplayName(String raw, String fallbackModelId);

    List<String> normalizeModelCapabilities(List<String> raw);

    Integer normalizeModelSuggestedDimensions(Integer raw);

    Integer normalizeModelContextLength(Integer raw);

    int normalizeDiscoverTimeoutMs(Integer raw);

    int normalizePlaygroundTimeoutMs(Integer raw);

    int normalizePlaygroundMaxTokens(Integer raw);
}
