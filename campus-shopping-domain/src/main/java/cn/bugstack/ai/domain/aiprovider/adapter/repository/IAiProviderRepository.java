package cn.bugstack.ai.domain.aiprovider.adapter.repository;

import cn.bugstack.ai.domain.aiprovider.model.aggregate.AiProviderAggregate;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderKeyEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderModelEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRouteTargetEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRoutingPolicyEntity;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiCapability;
import java.time.Instant;
import java.util.List;

/** AI 供应商、加密 Key 池与能力路由权威仓储端口（固定表写序：ai_provider -> ai_provider_key -> ai_routing_policy -> ai_route_target）。 */
public interface IAiProviderRepository {
    List<AiProviderAggregate> findAllProvidersWithKeys();

    AiProviderAggregate findProviderWithKeys(String providerId);

    boolean existsProviderByNameExcluding(String name, String excludeProviderId);

    void insertProvider(AiProviderAggregate provider);

    boolean updateProvider(AiProviderAggregate provider);

    boolean deleteProvider(String providerId);

    AiProviderKeyEntity findKeyById(String providerId, String keyId);

    void insertKey(AiProviderKeyEntity key);

    boolean updateKey(AiProviderKeyEntity key);

    boolean updateKeyProbeResult(String providerId, String keyId, boolean ok, Integer httpStatus, Integer latencyMs, String error, Instant probedAt);

    boolean deleteKey(String providerId, String keyId);

    int deleteKeysByProviderId(String providerId);

    List<AiProviderModelEntity> findModelsByProviderId(String providerId);

    void replaceProviderModels(String providerId, List<AiProviderModelEntity> models, Instant syncedAt, boolean updateSyncedAt);

    int deleteModelsByProviderId(String providerId);

    int restoreExhaustedKeysByProviderIds(List<String> providerIds, Instant now);

    int restoreAllExhaustedKeys(Instant now);

    int countEnabledRouteTargetsByProvider(String providerId);

    int deleteDisabledRouteTargetsByProvider(String providerId);

    List<AiRoutingPolicyEntity> findAllRoutingPoliciesWithTargets();

    AiRoutingPolicyEntity findRoutingPolicyWithTargets(AiCapability capability);

    void upsertRoutingPolicy(AiRoutingPolicyEntity policy);

    void replaceRouteTargets(AiCapability capability, List<AiRouteTargetEntity> targets);

    long currentRevision();

    /** 在短事务内单调递增全局配置 revision，确保多 Java 实例并发推送快照不乱序覆盖。 */
    long bumpGlobalRevision(Instant now);

    /** 在短事务内锁定策略版本、递增 revision 并原子替换指定能力槽位的策略与路由目标链。 */
    long saveRoutingPolicyWithTargets(AiRoutingPolicyEntity policy, List<AiRouteTargetEntity> targets, Instant now);
}
