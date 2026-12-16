package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Java 控制面向 Python 数据面推送的完整权威配置快照（带单调 revision 防乱序覆盖）。 */
public record AiSyncSnapshotVO(long revision, List<SnapshotProvider> providers, List<SnapshotPolicy> policies) {
    public AiSyncSnapshotVO {
        providers = providers == null ? List.of() : List.copyOf(providers);
        policies = policies == null ? List.of() : List.copyOf(policies);
    }

    public record SnapshotProvider(
        String providerId,
        String name,
        AiProtocol protocol,
        String baseUrl,
        String egressProxyUrl,
        int connectTimeoutMs,
        int readTimeoutMs,
        boolean enabled,
        Map<String, String> extraHeaders,
        AiProviderEndpointPathsVO endpointPaths,
        AiProviderCompatOptionsVO compatOptions,
        List<SnapshotKey> keys
    ) {
        public SnapshotProvider {
            keys = keys == null ? List.of() : List.copyOf(keys);
            egressProxyUrl = egressProxyUrl == null ? "" : egressProxyUrl;
            extraHeaders = extraHeaders == null || extraHeaders.isEmpty() ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(extraHeaders));
            endpointPaths = endpointPaths == null ? AiProviderEndpointPathsVO.empty() : endpointPaths;
            compatOptions = compatOptions == null ? AiProviderCompatOptionsVO.defaults() : compatOptions;
        }
    }

    /** 仅在受 X-Service-Key 保护的服务间同步通道内携带解密后的密钥，toString 强制脱敏。 */
    public record SnapshotKey(String keyId, String label, String apiKey, String keyMask, int weight, AiKeyStatus status) {
        @Override
        public String toString() {
            return "SnapshotKey[keyId=" + keyId + ", label=" + label + ", keyMask=" + keyMask + ", weight=" + weight + ", status=" + status + "]";
        }
    }

    public record SnapshotPolicy(
        AiCapability capability,
        AiRoutingStrategy strategy,
        int maxAttempts,
        int firstTokenTimeoutMs,
        boolean fallbackToEnv,
        int cbFailureThreshold,
        int cbCooldownSeconds,
        List<SnapshotTarget> targets
    ) {
        public SnapshotPolicy {
            targets = targets == null ? List.of() : List.copyOf(targets);
        }
    }

    public record SnapshotTarget(String targetId, String providerId, String upstreamModel, int priority, int weight, Integer dimensions, boolean enabled) {}
}
