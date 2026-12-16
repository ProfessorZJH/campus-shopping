package cn.bugstack.ai.infrastructure.adapter.repository;

import cn.bugstack.ai.domain.aiprovider.adapter.repository.IAiProviderRepository;
import cn.bugstack.ai.domain.aiprovider.model.aggregate.AiProviderAggregate;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderKeyEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderModelEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRouteTargetEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRoutingPolicyEntity;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiCapability;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiKeyStatus;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiModelSource;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProtocol;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderCompatOptionsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderEndpointPathsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderStatus;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRoutingStrategy;
import cn.bugstack.ai.infrastructure.dao.IAiProviderDao;
import cn.bugstack.ai.infrastructure.dao.po.AiProviderKeyPO;
import cn.bugstack.ai.infrastructure.dao.po.AiProviderModelPO;
import cn.bugstack.ai.infrastructure.dao.po.AiProviderPO;
import cn.bugstack.ai.infrastructure.dao.po.AiRouteTargetPO;
import cn.bugstack.ai.infrastructure.dao.po.AiRoutingPolicyPO;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.Resource;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Repository;

/** AI 供应商、加密 Key 池、持久模型目录与能力路由 MyBatis 仓储适配器；唯一名冲突统一翻译为 STATE_CONFLICT。 */
@Repository
public class AiProviderRepository implements IAiProviderRepository {

    private static final int MAX_PROBE_ERROR_LEN = 160;
    private static final int MAX_EXTRA_HEADERS_JSON_LEN = 2048;
    private static final int MAX_ENDPOINT_PATHS_JSON_LEN = 1024;
    private static final int MAX_COMPAT_OPTIONS_JSON_LEN = 1024;
    private static final int MAX_CAPABILITIES_JSON_LEN = 256;
    private static final ObjectMapper FALLBACK_MAPPER = new ObjectMapper();
    private static final TypeReference<LinkedHashMap<String, String>> STRING_MAP_TYPE = new TypeReference<>() {};
    private static final TypeReference<List<String>> STRING_LIST_TYPE = new TypeReference<>() {};

    @Resource
    private IAiProviderDao dao;

    @Autowired(required = false)
    private ObjectMapper objectMapper;

    @Override
    public List<AiProviderAggregate> findAllProvidersWithKeys() {
        List<AiProviderPO> providers = dao.listProviders();
        if (providers == null || providers.isEmpty()) {
            return List.of();
        }
        List<AiProviderKeyPO> allKeys = dao.listAllKeys();
        Map<String, List<AiProviderKeyEntity>> keysByProvider = new LinkedHashMap<>();
        if (allKeys != null) {
            for (AiProviderKeyPO keyPo : allKeys) {
                keysByProvider.computeIfAbsent(keyPo.getProviderId(), k -> new ArrayList<>()).add(toKeyEntity(keyPo));
            }
        }
        List<AiProviderModelPO> allModels = dao.listAllModels();
        Map<String, List<AiProviderModelEntity>> modelsByProvider = new LinkedHashMap<>();
        if (allModels != null) {
            for (AiProviderModelPO modelPo : allModels) {
                modelsByProvider.computeIfAbsent(modelPo.getProviderId(), k -> new ArrayList<>()).add(toModelEntity(modelPo));
            }
        }
        List<AiProviderAggregate> result = new ArrayList<>(providers.size());
        for (AiProviderPO po : providers) {
            result.add(toProviderAggregate(po, keysByProvider.getOrDefault(po.getId(), List.of()), modelsByProvider.getOrDefault(po.getId(), List.of())));
        }
        return List.copyOf(result);
    }

    @Override
    public AiProviderAggregate findProviderWithKeys(String providerId) {
        if (providerId == null || providerId.isBlank()) {
            return null;
        }
        AiProviderPO po = dao.findProviderById(providerId);
        if (po == null) {
            return null;
        }
        List<AiProviderKeyPO> keyPos = dao.listKeysByProviderId(providerId);
        List<AiProviderKeyEntity> keys = keyPos == null ? List.of() : keyPos.stream().map(AiProviderRepository::toKeyEntity).toList();
        List<AiProviderModelPO> modelPos = dao.listModelsByProviderId(providerId);
        List<AiProviderModelEntity> models = modelPos == null ? List.of() : modelPos.stream().map(this::toModelEntity).toList();
        return toProviderAggregate(po, keys, models);
    }

    @Override
    public boolean existsProviderByNameExcluding(String name, String excludeProviderId) {
        return dao.countProviderByNameExcluding(name, excludeProviderId) > 0;
    }

    @Override
    public void insertProvider(AiProviderAggregate provider) {
        try {
            dao.insertProvider(toProviderPO(provider));
        } catch (DuplicateKeyException e) {
            throw new AppException(ResponseCode.STATE_CONFLICT.getCode(), "已存在同名 AI 供应商");
        }
    }

    @Override
    public boolean updateProvider(AiProviderAggregate provider) {
        try {
            return dao.updateProvider(toProviderPO(provider)) == 1;
        } catch (DuplicateKeyException e) {
            throw new AppException(ResponseCode.STATE_CONFLICT.getCode(), "已存在同名 AI 供应商");
        }
    }

    @Override
    public boolean deleteProvider(String providerId) {
        dao.deleteModelsByProviderId(providerId);
        return dao.deleteProvider(providerId) == 1;
    }

    @Override
    public AiProviderKeyEntity findKeyById(String providerId, String keyId) {
        if (providerId == null || providerId.isBlank() || keyId == null || keyId.isBlank()) {
            return null;
        }
        AiProviderKeyPO po = dao.findKeyById(providerId, keyId);
        return po == null ? null : toKeyEntity(po);
    }

    @Override
    public void insertKey(AiProviderKeyEntity key) {
        dao.insertKey(toKeyPO(key));
    }

    @Override
    public boolean updateKey(AiProviderKeyEntity key) {
        return dao.updateKey(toKeyPO(key)) == 1;
    }

    @Override
    public boolean updateKeyProbeResult(String providerId, String keyId, boolean ok, Integer httpStatus, Integer latencyMs, String error, Instant probedAt) {
        String safeError = truncate(error, MAX_PROBE_ERROR_LEN);
        return dao.updateKeyProbeResult(providerId, keyId, ok, httpStatus, latencyMs, safeError, probedAt) == 1;
    }

    @Override
    public boolean deleteKey(String providerId, String keyId) {
        return dao.deleteKey(providerId, keyId) == 1;
    }

    @Override
    public int deleteKeysByProviderId(String providerId) {
        return dao.deleteKeysByProviderId(providerId);
    }

    @Override
    public List<AiProviderModelEntity> findModelsByProviderId(String providerId) {
        if (providerId == null || providerId.isBlank()) {
            return List.of();
        }
        List<AiProviderModelPO> rows = dao.listModelsByProviderId(providerId);
        return rows == null ? List.of() : rows.stream().map(this::toModelEntity).toList();
    }

    @Override
    public void replaceProviderModels(String providerId, List<AiProviderModelEntity> models, Instant syncedAt, boolean updateSyncedAt) {
        dao.deleteModelsByProviderId(providerId);
        if (models != null) {
            for (AiProviderModelEntity model : models) {
                dao.insertModel(toModelPO(model));
            }
        }
        if (updateSyncedAt && syncedAt != null) {
            dao.updateProviderModelsSyncedAt(providerId, syncedAt, syncedAt);
        }
    }

    @Override
    public int deleteModelsByProviderId(String providerId) {
        return dao.deleteModelsByProviderId(providerId);
    }

    @Override
    public int restoreExhaustedKeysByProviderIds(List<String> providerIds, Instant now) {
        if (providerIds == null || providerIds.isEmpty()) {
            return 0;
        }
        return dao.restoreExhaustedKeysByProviderIds(providerIds, now);
    }

    @Override
    public int restoreAllExhaustedKeys(Instant now) {
        return dao.restoreAllExhaustedKeys(now);
    }

    @Override
    public int countEnabledRouteTargetsByProvider(String providerId) {
        return dao.countEnabledRouteTargetsByProvider(providerId);
    }

    @Override
    public int deleteDisabledRouteTargetsByProvider(String providerId) {
        return dao.deleteDisabledRouteTargetsByProvider(providerId);
    }

    @Override
    public List<AiRoutingPolicyEntity> findAllRoutingPoliciesWithTargets() {
        List<AiRoutingPolicyPO> policies = dao.listRoutingPolicies();
        List<AiRouteTargetPO> allTargets = dao.listAllRouteTargets();
        Map<String, List<AiRouteTargetEntity>> targetsByCap = new LinkedHashMap<>();
        if (allTargets != null) {
            for (AiRouteTargetPO po : allTargets) {
                targetsByCap.computeIfAbsent(po.getCapability(), k -> new ArrayList<>()).add(toTargetEntity(po));
            }
        }
        if (policies == null || policies.isEmpty()) {
            return List.of();
        }
        List<AiRoutingPolicyEntity> result = new ArrayList<>(policies.size());
        for (AiRoutingPolicyPO po : policies) {
            result.add(toPolicyEntity(po, targetsByCap.getOrDefault(po.getCapability(), List.of())));
        }
        return List.copyOf(result);
    }

    @Override
    public AiRoutingPolicyEntity findRoutingPolicyWithTargets(AiCapability capability) {
        AiRoutingPolicyPO po = dao.findRoutingPolicy(capability.name());
        if (po == null) {
            return null;
        }
        List<AiRouteTargetPO> targetPos = dao.listRouteTargetsByCapability(capability.name());
        List<AiRouteTargetEntity> targets = targetPos == null ? List.of() : targetPos.stream().map(AiProviderRepository::toTargetEntity).toList();
        return toPolicyEntity(po, targets);
    }

    @Override
    public void upsertRoutingPolicy(AiRoutingPolicyEntity policy) {
        dao.upsertRoutingPolicy(
            AiRoutingPolicyPO.builder()
                .capability(policy.capability().name())
                .strategy(policy.strategy().name())
                .maxAttempts(policy.maxAttempts())
                .firstTokenTimeoutMs(policy.firstTokenTimeoutMs())
                .fallbackToEnv(policy.fallbackToEnv())
                .cbFailureThreshold(policy.cbFailureThreshold())
                .cbCooldownSeconds(policy.cbCooldownSeconds())
                .revision(policy.revision())
                .updatedAt(policy.updatedAt())
                .build()
        );
    }

    @Override
    public void replaceRouteTargets(AiCapability capability, List<AiRouteTargetEntity> targets) {
        dao.deleteRouteTargetsByCapability(capability.name());
        if (targets == null || targets.isEmpty()) {
            return;
        }
        for (AiRouteTargetEntity target : targets) {
            dao.insertRouteTarget(
                AiRouteTargetPO.builder()
                    .id(target.targetId())
                    .capability(capability.name())
                    .providerId(target.providerId())
                    .upstreamModel(target.upstreamModel())
                    .priority(target.priority())
                    .weight(target.weight())
                    .dimensions(target.dimensions())
                    .enabled(target.enabled())
                    .createdAt(target.createdAt())
                    .updatedAt(target.updatedAt())
                    .build()
            );
        }
    }

    @Override
    public long currentRevision() {
        Long value = dao.selectMaxRevision();
        return value == null ? 0L : Math.max(0L, value);
    }

    @Override
    public long bumpGlobalRevision(Instant now) {
        // 锁定 ai_routing_policy 并推进单调递增版本号；若尚未建立策略行则初始化 CHAT_MAIN 锚点行。
        Long current = dao.selectMaxRevisionForUpdate();
        long next = (current == null ? 0L : Math.max(0L, current)) + 1L;
        AiRoutingPolicyPO anchor = dao.findRoutingPolicy(AiCapability.CHAT_MAIN.name());
        if (anchor == null) {
            dao.upsertRoutingPolicy(
                AiRoutingPolicyPO.builder()
                    .capability(AiCapability.CHAT_MAIN.name())
                    .strategy(AiRoutingStrategy.PRIORITY_FAILOVER.name())
                    .maxAttempts(3)
                    .firstTokenTimeoutMs(15000)
                    .fallbackToEnv(true)
                    .cbFailureThreshold(3)
                    .cbCooldownSeconds(20)
                    .revision(next)
                    .updatedAt(now)
                    .build()
            );
        } else {
            dao.updatePolicyRevision(AiCapability.CHAT_MAIN.name(), next, now);
        }
        return next;
    }

    @Override
    public long saveRoutingPolicyWithTargets(AiRoutingPolicyEntity policy, List<AiRouteTargetEntity> targets, Instant now) {
        Long current = dao.selectMaxRevisionForUpdate();
        long next = (current == null ? 0L : Math.max(0L, current)) + 1L;
        AiRoutingPolicyEntity versioned = new AiRoutingPolicyEntity(
            policy.capability(),
            policy.strategy(),
            policy.maxAttempts(),
            policy.firstTokenTimeoutMs(),
            policy.fallbackToEnv(),
            policy.cbFailureThreshold(),
            policy.cbCooldownSeconds(),
            next,
            now,
            targets
        );
        upsertRoutingPolicy(versioned);
        replaceRouteTargets(policy.capability(), targets);
        return next;
    }

    private AiProviderPO toProviderPO(AiProviderAggregate agg) {
        return AiProviderPO.builder()
            .id(agg.providerId())
            .name(agg.name())
            .presetCode(agg.presetCode())
            .protocol(agg.protocol().name())
            .baseUrl(agg.baseUrl())
            .egressProxyUrl(agg.egressProxyUrl().isBlank() ? null : agg.egressProxyUrl())
            .connectTimeoutMs(agg.connectTimeoutMs())
            .readTimeoutMs(agg.readTimeoutMs())
            .status(agg.status().name())
            .remark(agg.remark())
            .extraHeadersJson(serializeJson(agg.extraHeaders(), "{}", MAX_EXTRA_HEADERS_JSON_LEN, "自定义请求头序列化超长"))
            .endpointPathsJson(serializeJson(agg.endpointPaths().toNonEmptyMap(), "{}", MAX_ENDPOINT_PATHS_JSON_LEN, "端点路径覆写序列化超长"))
            .compatOptionsJson(serializeJson(agg.compatOptions().toMap(), "{}", MAX_COMPAT_OPTIONS_JSON_LEN, "协议兼容选项序列化超长"))
            .modelsSyncedAt(agg.modelsSyncedAt())
            .createdAt(agg.createdAt())
            .updatedAt(agg.updatedAt())
            .build();
    }

    private AiProviderAggregate toProviderAggregate(AiProviderPO po, List<AiProviderKeyEntity> keys, List<AiProviderModelEntity> models) {
        return new AiProviderAggregate(
            po.getId(),
            po.getName(),
            po.getPresetCode(),
            AiProtocol.fromCodeOrDefault(po.getProtocol(), AiProtocol.OPENAI_COMPAT),
            po.getBaseUrl(),
            po.getEgressProxyUrl() == null ? "" : po.getEgressProxyUrl(),
            po.getConnectTimeoutMs() == null ? 8000 : po.getConnectTimeoutMs(),
            po.getReadTimeoutMs() == null ? 60000 : po.getReadTimeoutMs(),
            AiProviderStatus.fromCodeOrDefault(po.getStatus(), AiProviderStatus.ENABLED),
            po.getRemark() == null ? "" : po.getRemark(),
            deserializeExtraHeaders(po.getExtraHeadersJson()),
            deserializeEndpointPaths(po.getEndpointPathsJson()),
            deserializeCompatOptions(po.getCompatOptionsJson()),
            po.getModelsSyncedAt(),
            po.getCreatedAt(),
            po.getUpdatedAt(),
            keys,
            models
        );
    }

    private AiProviderModelPO toModelPO(AiProviderModelEntity entity) {
        return AiProviderModelPO.builder()
            .id(entity.id())
            .providerId(entity.providerId())
            .modelId(entity.modelId())
            .displayName(entity.displayName())
            .capabilitiesJson(serializeJson(entity.capabilities(), "[\"CHAT_MAIN\"]", MAX_CAPABILITIES_JSON_LEN, "模型能力标签序列化超长"))
            .suggestedDimensions(entity.suggestedDimensions())
            .contextLength(entity.contextLength())
            .source(entity.source().name())
            .manualOverride(entity.manualOverride())
            .enabled(entity.enabled())
            .createdAt(entity.createdAt())
            .updatedAt(entity.updatedAt())
            .build();
    }

    private AiProviderModelEntity toModelEntity(AiProviderModelPO po) {
        return new AiProviderModelEntity(
            po.getId(),
            po.getProviderId(),
            po.getModelId(),
            po.getDisplayName(),
            deserializeCapabilities(po.getCapabilitiesJson()),
            po.getSuggestedDimensions(),
            po.getContextLength(),
            AiModelSource.fromCodeOrDefault(po.getSource(), AiModelSource.DISCOVERED),
            Boolean.TRUE.equals(po.getManualOverride()),
            po.getEnabled() == null || po.getEnabled(),
            po.getCreatedAt(),
            po.getUpdatedAt()
        );
    }

    private String serializeJson(Object value, String emptyFallback, int maxLen, String tooLongMsg) {
        if (value == null) {
            return emptyFallback;
        }
        try {
            String json = mapper().writeValueAsString(value);
            if (json.length() > maxLen) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), tooLongMsg);
            }
            return json;
        } catch (JsonProcessingException e) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "供应商扩展配置 JSON 序列化失败");
        }
    }

    private Map<String, String> deserializeExtraHeaders(String raw) {
        if (raw == null || raw.isBlank() || "{}".equals(raw.trim())) {
            return Map.of();
        }
        try {
            LinkedHashMap<String, String> parsed = mapper().readValue(raw, STRING_MAP_TYPE);
            return parsed == null || parsed.isEmpty() ? Map.of() : Collections.unmodifiableMap(parsed);
        } catch (Exception e) {
            return Map.of();
        }
    }

    private AiProviderEndpointPathsVO deserializeEndpointPaths(String raw) {
        if (raw == null || raw.isBlank() || "{}".equals(raw.trim())) {
            return AiProviderEndpointPathsVO.empty();
        }
        try {
            JsonNode node = mapper().readTree(raw);
            return new AiProviderEndpointPathsVO(
                node.path("chatPath").asText(""),
                node.path("embeddingPath").asText(""),
                node.path("rerankPath").asText(""),
                node.path("modelsPath").asText("")
            );
        } catch (Exception e) {
            return AiProviderEndpointPathsVO.empty();
        }
    }

    private AiProviderCompatOptionsVO deserializeCompatOptions(String raw) {
        if (raw == null || raw.isBlank() || "{}".equals(raw.trim())) {
            return AiProviderCompatOptionsVO.defaults();
        }
        try {
            JsonNode node = mapper().readTree(raw);
            String rerank = node.path("rerankAdapter").asText(AiProviderCompatOptionsVO.RERANK_OPENAI_COMPAT);
            String tokenParam = node.path("tokenParam").asText(AiProviderCompatOptionsVO.TOKEN_PARAM_AUTO);
            boolean jsonMode = !node.has("supportsJsonMode") || node.path("supportsJsonMode").asBoolean(true);
            boolean streamUsage = !node.has("supportsStreamUsage") || node.path("supportsStreamUsage").asBoolean(true);
            return new AiProviderCompatOptionsVO(rerank, tokenParam, jsonMode, streamUsage);
        } catch (Exception e) {
            return AiProviderCompatOptionsVO.defaults();
        }
    }

    private List<String> deserializeCapabilities(String raw) {
        if (raw == null || raw.isBlank()) {
            return List.of("CHAT_MAIN");
        }
        try {
            List<String> parsed = mapper().readValue(raw, STRING_LIST_TYPE);
            return parsed == null || parsed.isEmpty() ? List.of("CHAT_MAIN") : List.copyOf(parsed);
        } catch (Exception e) {
            return List.of("CHAT_MAIN");
        }
    }

    private ObjectMapper mapper() {
        return objectMapper != null ? objectMapper : FALLBACK_MAPPER;
    }

    private static AiProviderKeyPO toKeyPO(AiProviderKeyEntity entity) {
        return AiProviderKeyPO.builder()
            .id(entity.keyId())
            .providerId(entity.providerId())
            .label(entity.label())
            .apiKeyCiphertext(entity.apiKeyCiphertext())
            .keyMask(entity.keyMask())
            .weight(entity.weight())
            .status(entity.status().name())
            .lastProbeOk(entity.lastProbeOk())
            .lastProbeHttpStatus(entity.lastProbeHttpStatus())
            .lastProbeLatencyMs(entity.lastProbeLatencyMs())
            .lastProbeError(entity.lastProbeError().isEmpty() ? null : entity.lastProbeError())
            .lastProbeAt(entity.lastProbeAt())
            .createdAt(entity.createdAt())
            .updatedAt(entity.updatedAt())
            .build();
    }

    private static AiProviderKeyEntity toKeyEntity(AiProviderKeyPO po) {
        return new AiProviderKeyEntity(
            po.getId(),
            po.getProviderId(),
            po.getLabel(),
            po.getApiKeyCiphertext(),
            po.getKeyMask(),
            po.getWeight() == null ? 100 : po.getWeight(),
            AiKeyStatus.fromCodeOrDefault(po.getStatus(), AiKeyStatus.ACTIVE),
            po.getLastProbeOk(),
            po.getLastProbeHttpStatus(),
            po.getLastProbeLatencyMs(),
            po.getLastProbeError() == null ? "" : po.getLastProbeError(),
            po.getLastProbeAt(),
            po.getCreatedAt(),
            po.getUpdatedAt()
        );
    }

    private static AiRoutingPolicyEntity toPolicyEntity(AiRoutingPolicyPO po, List<AiRouteTargetEntity> targets) {
        return new AiRoutingPolicyEntity(
            AiCapability.fromCode(po.getCapability()),
            AiRoutingStrategy.fromCodeOrDefault(po.getStrategy(), AiRoutingStrategy.PRIORITY_FAILOVER),
            po.getMaxAttempts() == null ? 3 : po.getMaxAttempts(),
            po.getFirstTokenTimeoutMs() == null ? 15000 : po.getFirstTokenTimeoutMs(),
            po.getFallbackToEnv() == null || po.getFallbackToEnv(),
            po.getCbFailureThreshold() == null ? 3 : po.getCbFailureThreshold(),
            po.getCbCooldownSeconds() == null ? 20 : po.getCbCooldownSeconds(),
            po.getRevision() == null ? 1L : po.getRevision(),
            po.getUpdatedAt(),
            targets
        );
    }

    private static AiRouteTargetEntity toTargetEntity(AiRouteTargetPO po) {
        return new AiRouteTargetEntity(
            po.getId(),
            AiCapability.fromCode(po.getCapability()),
            po.getProviderId(),
            po.getUpstreamModel(),
            po.getPriority() == null ? 10 : po.getPriority(),
            po.getWeight() == null ? 100 : po.getWeight(),
            po.getDimensions(),
            po.getEnabled() == null || po.getEnabled(),
            po.getCreatedAt(),
            po.getUpdatedAt()
        );
    }

    private static String truncate(String raw, int maxLen) {
        if (raw == null || raw.isBlank()) {
            return "";
        }
        String clean = raw.replaceAll("[\\r\\n\\t]+", " ").trim();
        return clean.length() <= maxLen ? clean : clean.substring(0, maxLen);
    }
}
