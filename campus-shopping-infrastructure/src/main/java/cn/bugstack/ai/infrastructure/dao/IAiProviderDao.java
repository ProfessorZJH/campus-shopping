package cn.bugstack.ai.infrastructure.dao;

import cn.bugstack.ai.infrastructure.dao.po.AiProviderKeyPO;
import cn.bugstack.ai.infrastructure.dao.po.AiProviderModelPO;
import cn.bugstack.ai.infrastructure.dao.po.AiProviderPO;
import cn.bugstack.ai.infrastructure.dao.po.AiRouteTargetPO;
import cn.bugstack.ai.infrastructure.dao.po.AiRoutingPolicyPO;
import java.time.Instant;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

/** AI 供应商、多加密 Key 池与能力路由表数据访问接口（全部归属 ai_ 前缀表）。 */
@Mapper
public interface IAiProviderDao {
    List<AiProviderPO> listProviders();

    AiProviderPO findProviderById(@Param("id") String id);

    int countProviderByNameExcluding(@Param("name") String name, @Param("excludeId") String excludeId);

    int insertProvider(@Param("p") AiProviderPO p);

    int updateProvider(@Param("p") AiProviderPO p);

    int deleteProvider(@Param("id") String id);

    List<AiProviderKeyPO> listAllKeys();

    List<AiProviderKeyPO> listKeysByProviderId(@Param("providerId") String providerId);

    AiProviderKeyPO findKeyById(@Param("providerId") String providerId, @Param("id") String id);

    int insertKey(@Param("p") AiProviderKeyPO p);

    int updateKey(@Param("p") AiProviderKeyPO p);

    int updateKeyProbeResult(
        @Param("providerId") String providerId,
        @Param("id") String id,
        @Param("ok") boolean ok,
        @Param("httpStatus") Integer httpStatus,
        @Param("latencyMs") Integer latencyMs,
        @Param("error") String error,
        @Param("probedAt") Instant probedAt
    );

    int deleteKey(@Param("providerId") String providerId, @Param("id") String id);

    int deleteKeysByProviderId(@Param("providerId") String providerId);

    int restoreExhaustedKeysByProviderIds(@Param("providerIds") List<String> providerIds, @Param("updatedAt") Instant updatedAt);

    int restoreAllExhaustedKeys(@Param("updatedAt") Instant updatedAt);

    List<AiProviderModelPO> listAllModels();

    List<AiProviderModelPO> listModelsByProviderId(@Param("providerId") String providerId);

    int deleteModelsByProviderId(@Param("providerId") String providerId);

    int insertModel(@Param("p") AiProviderModelPO p);

    int upsertModel(@Param("p") AiProviderModelPO p);

    int updateProviderModelsSyncedAt(@Param("id") String id, @Param("modelsSyncedAt") Instant modelsSyncedAt, @Param("updatedAt") Instant updatedAt);

    int countEnabledRouteTargetsByProvider(@Param("providerId") String providerId);

    int deleteDisabledRouteTargetsByProvider(@Param("providerId") String providerId);

    List<AiRoutingPolicyPO> listRoutingPolicies();

    AiRoutingPolicyPO findRoutingPolicy(@Param("capability") String capability);

    Long selectMaxRevision();

    Long selectMaxRevisionForUpdate();

    int upsertRoutingPolicy(@Param("p") AiRoutingPolicyPO p);

    int updatePolicyRevision(@Param("capability") String capability, @Param("revision") long revision, @Param("updatedAt") Instant updatedAt);

    List<AiRouteTargetPO> listAllRouteTargets();

    List<AiRouteTargetPO> listRouteTargetsByCapability(@Param("capability") String capability);

    int deleteRouteTargetsByCapability(@Param("capability") String capability);

    int insertRouteTarget(@Param("p") AiRouteTargetPO p);
}
