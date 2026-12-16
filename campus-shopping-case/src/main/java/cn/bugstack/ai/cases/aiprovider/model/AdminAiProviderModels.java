package cn.bugstack.ai.cases.aiprovider.model;

import cn.bugstack.ai.domain.aiprovider.model.aggregate.AiProviderAggregate;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderKeyEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderModelEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRoutingPolicyEntity;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiHealthState;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiKeyRuntimeHealthVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderCompatOptionsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderEndpointPathsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderStatus;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRoutingObservabilityVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiSyncStatus;
import java.time.Instant;
import java.util.List;
import java.util.Map;

/** 平台管理员 AI 供应商与能力路由控制面用例命令与视图模型集合。 */
public final class AdminAiProviderModels {

    private AdminAiProviderModels() {}

    public record CreateProviderCommand(
        String name,
        String presetCode,
        String protocol,
        String baseUrl,
        String egressProxyUrl,
        Integer connectTimeoutMs,
        Integer readTimeoutMs,
        String status,
        String remark,
        Map<String, String> extraHeaders,
        AiProviderEndpointPathsVO endpointPaths,
        AiProviderCompatOptionsVO compatOptions,
        String initialKeyLabel,
        String initialApiKey,
        Integer initialKeyWeight
    ) {}

    public record UpdateProviderCommand(
        String name,
        String presetCode,
        String protocol,
        String baseUrl,
        String egressProxyUrl,
        Integer connectTimeoutMs,
        Integer readTimeoutMs,
        String status,
        String remark,
        Map<String, String> extraHeaders,
        AiProviderEndpointPathsVO endpointPaths,
        AiProviderCompatOptionsVO compatOptions
    ) {}

    public record CreateKeyCommand(String label, String apiKey, Integer weight, String status) {}

    public record UpdateKeyCommand(String label, String apiKey, Integer weight, String status) {}

    public record ProbeCommand(
        String capability,
        String providerId,
        String keyId,
        String protocol,
        String baseUrl,
        String egressProxyUrl,
        String apiKey,
        String model,
        Integer dimensions,
        Map<String, String> extraHeaders,
        AiProviderEndpointPathsVO endpointPaths,
        AiProviderCompatOptionsVO compatOptions,
        Integer timeoutMs
    ) {}

    public record DiscoverModelsCommand(
        String providerId,
        String keyId,
        String protocol,
        String baseUrl,
        String egressProxyUrl,
        String apiKey,
        Map<String, String> extraHeaders,
        AiProviderEndpointPathsVO endpointPaths,
        Integer timeoutMs,
        Boolean persist
    ) {}

    public record ModelUpsertCommand(
        String modelId,
        String displayName,
        List<String> capabilities,
        Integer suggestedDimensions,
        Integer contextLength,
        String source,
        Boolean manualOverride,
        Boolean enabled
    ) {}

    public record PlaygroundCommand(
        String prompt,
        String secondText,
        List<String> documents,
        String imageBase64,
        Boolean simulatePrimaryFailure,
        Integer maxTokens,
        Integer timeoutMs
    ) {}

    public record RouteTargetCommand(
        String targetId,
        String providerId,
        String upstreamModel,
        Integer priority,
        Integer weight,
        Integer dimensions,
        Boolean enabled
    ) {}

    public record UpdateRoutingCommand(
        String strategy,
        Integer maxAttempts,
        Integer firstTokenTimeoutMs,
        Boolean fallbackToEnv,
        Integer cbFailureThreshold,
        Integer cbCooldownSeconds,
        List<RouteTargetCommand> targets
    ) {}

    public record ProviderKeyView(AiProviderKeyEntity key, AiKeyRuntimeHealthVO runtimeHealth) {}

    public record ProviderView(AiProviderAggregate provider, List<ProviderKeyView> keys) {}

    public record ProviderListView(long revision, AiSyncStatus syncStatus, long pythonRevision, List<ProviderView> items) {}

    public record ProviderMutationResult(ProviderView provider, long revision, AiSyncStatus syncStatus) {}

    public record KeyMutationResult(ProviderKeyView key, long revision, AiSyncStatus syncStatus) {}

    public record BatchCreateKeysResult(int createdCount, int skippedCount, List<ProviderKeyView> keys, long revision, AiSyncStatus syncStatus) {}

    public record ModelDiscoveryResult(
        boolean ok,
        Integer httpStatus,
        int totalMs,
        String errorCategory,
        String safeMessage,
        boolean persisted,
        Instant modelsSyncedAt,
        List<AiProviderModelEntity> models
    ) {}

    public record ModelCatalogResult(
        String providerId,
        Instant modelsSyncedAt,
        int enabledModelCount,
        int totalModelCount,
        List<AiProviderModelEntity> models
    ) {}

    public record SyncResult(long revision, AiSyncStatus syncStatus, long pythonRevision, String message) {}

    public record RouteTargetView(
        String targetId,
        String capability,
        String providerId,
        String providerName,
        AiProviderStatus providerStatus,
        String upstreamModel,
        int priority,
        int weight,
        Integer dimensions,
        boolean enabled,
        int activeKeyCount,
        AiHealthState healthState,
        Integer ewmaTtftMs,
        long failoverCount
    ) {}

    public record RoutingPolicyView(AiRoutingPolicyEntity policy, boolean envFallbackAvailable, List<RouteTargetView> targets) {}

    public record RoutingOverviewView(long revision, long pythonRevision, AiSyncStatus syncStatus, List<RoutingPolicyView> policies) {}

    public record RoutingMutationResult(RoutingPolicyView policy, long revision, AiSyncStatus syncStatus) {}

    public record ObservabilityView(
        long revision,
        long pythonRevision,
        AiSyncStatus syncStatus,
        int windowSeconds,
        AiRoutingObservabilityVO.Summary summary,
        List<AiRoutingObservabilityVO.ErrorBreakdownItem> errorBreakdown,
        List<AiRoutingObservabilityVO.DegradedItem> degradedItems,
        List<AiRoutingObservabilityVO.RoutingEvent> recentEvents
    ) {}

    public record HealthMergeContext(
        long pythonRevision,
        AiSyncStatus syncStatus,
        Map<String, AiKeyRuntimeHealthVO> keyHealthById,
        java.util.Set<String> envFallbackCapabilities,
        List<AiKeyRuntimeHealthVO> rawKeyHealth
    ) {}
}
