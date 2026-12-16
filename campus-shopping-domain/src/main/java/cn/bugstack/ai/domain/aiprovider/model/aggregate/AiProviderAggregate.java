package cn.bugstack.ai.domain.aiprovider.model.aggregate;

import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderKeyEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderModelEntity;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProtocol;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderCompatOptionsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderEndpointPathsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderStatus;
import java.time.Instant;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** AI 供应商聚合根：维护供应商连接参数、协议兼容配置、强类型启停状态、持久模型目录及其 1:N 多加密 API Key 池。 */
public final class AiProviderAggregate {

    private final String providerId;
    private final String name;
    private final String presetCode;
    private final AiProtocol protocol;
    private final String baseUrl;
    private final String egressProxyUrl;
    private final int connectTimeoutMs;
    private final int readTimeoutMs;
    private final AiProviderStatus status;
    private final String remark;
    private final Map<String, String> extraHeaders;
    private final AiProviderEndpointPathsVO endpointPaths;
    private final AiProviderCompatOptionsVO compatOptions;
    private final Instant modelsSyncedAt;
    private final Instant createdAt;
    private final Instant updatedAt;
    private final List<AiProviderKeyEntity> keys;
    private final List<AiProviderModelEntity> models;

    public AiProviderAggregate(
        String providerId,
        String name,
        String presetCode,
        AiProtocol protocol,
        String baseUrl,
        String egressProxyUrl,
        int connectTimeoutMs,
        int readTimeoutMs,
        AiProviderStatus status,
        String remark,
        Instant createdAt,
        Instant updatedAt,
        List<AiProviderKeyEntity> keys
    ) {
        this(
            providerId,
            name,
            presetCode,
            protocol,
            baseUrl,
            egressProxyUrl,
            connectTimeoutMs,
            readTimeoutMs,
            status,
            remark,
            Map.of(),
            AiProviderEndpointPathsVO.empty(),
            AiProviderCompatOptionsVO.defaults(),
            null,
            createdAt,
            updatedAt,
            keys,
            List.of()
        );
    }

    public AiProviderAggregate(
        String providerId,
        String name,
        String presetCode,
        AiProtocol protocol,
        String baseUrl,
        String egressProxyUrl,
        int connectTimeoutMs,
        int readTimeoutMs,
        AiProviderStatus status,
        String remark,
        Map<String, String> extraHeaders,
        AiProviderEndpointPathsVO endpointPaths,
        AiProviderCompatOptionsVO compatOptions,
        Instant modelsSyncedAt,
        Instant createdAt,
        Instant updatedAt,
        List<AiProviderKeyEntity> keys,
        List<AiProviderModelEntity> models
    ) {
        this.providerId = providerId;
        this.name = name;
        this.presetCode = presetCode == null || presetCode.isBlank() ? "custom" : presetCode;
        this.protocol = protocol == null ? AiProtocol.OPENAI_COMPAT : protocol;
        this.baseUrl = baseUrl;
        this.egressProxyUrl = egressProxyUrl == null ? "" : egressProxyUrl;
        this.connectTimeoutMs = connectTimeoutMs;
        this.readTimeoutMs = readTimeoutMs;
        this.status = status == null ? AiProviderStatus.ENABLED : status;
        this.remark = remark == null ? "" : remark;
        this.extraHeaders = extraHeaders == null || extraHeaders.isEmpty() ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(extraHeaders));
        this.endpointPaths = endpointPaths == null ? AiProviderEndpointPathsVO.empty() : endpointPaths;
        this.compatOptions = compatOptions == null ? AiProviderCompatOptionsVO.defaults() : compatOptions;
        this.modelsSyncedAt = modelsSyncedAt;
        this.createdAt = createdAt;
        this.updatedAt = updatedAt;
        this.keys = keys == null ? List.of() : List.copyOf(keys);
        this.models = models == null ? List.of() : List.copyOf(models);
    }

    public String providerId() {
        return providerId;
    }

    public String name() {
        return name;
    }

    public String presetCode() {
        return presetCode;
    }

    public AiProtocol protocol() {
        return protocol;
    }

    public String baseUrl() {
        return baseUrl;
    }

    public String egressProxyUrl() {
        return egressProxyUrl;
    }

    public int connectTimeoutMs() {
        return connectTimeoutMs;
    }

    public int readTimeoutMs() {
        return readTimeoutMs;
    }

    public AiProviderStatus status() {
        return status;
    }

    public String remark() {
        return remark;
    }

    public Map<String, String> extraHeaders() {
        return extraHeaders;
    }

    public AiProviderEndpointPathsVO endpointPaths() {
        return endpointPaths;
    }

    public AiProviderCompatOptionsVO compatOptions() {
        return compatOptions;
    }

    public Instant modelsSyncedAt() {
        return modelsSyncedAt;
    }

    public Instant createdAt() {
        return createdAt;
    }

    public Instant updatedAt() {
        return updatedAt;
    }

    public List<AiProviderKeyEntity> keys() {
        return keys;
    }

    public List<AiProviderModelEntity> models() {
        return models;
    }

    public int totalModelCount() {
        return models.size();
    }

    public int enabledModelCount() {
        int count = 0;
        for (AiProviderModelEntity model : models) {
            if (model != null && model.enabled()) {
                count++;
            }
        }
        return count;
    }

    public AiProviderKeyEntity firstActiveKey() {
        for (AiProviderKeyEntity key : keys) {
            if (key != null && key.isActive()) {
                return key;
            }
        }
        return null;
    }

    public boolean isEnabled() {
        return status == AiProviderStatus.ENABLED;
    }

    public int activeKeyCount() {
        int count = 0;
        for (AiProviderKeyEntity key : keys) {
            if (key != null && key.isActive()) {
                count++;
            }
        }
        return count;
    }

    public AiProviderKeyEntity keyById(String keyId) {
        if (keyId == null || keyId.isBlank()) {
            return null;
        }
        for (AiProviderKeyEntity key : keys) {
            if (key != null && keyId.equals(key.keyId())) {
                return key;
            }
        }
        return null;
    }
}
