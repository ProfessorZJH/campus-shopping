package cn.bugstack.ai.cases.aiprovider;

import cn.bugstack.ai.cases.aiprovider.model.AdminAiProviderModels;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiPlaygroundResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderPresetVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderProbeResultVO;
import java.util.List;

/** 平台管理员 AI 供应商、多加密 Key 池、模型目录与按能力槽位路由控制面用例接口。 */
public interface IAdminAiProviderCase {
    List<AiProviderPresetVO> presets(String actor);

    AdminAiProviderModels.ProviderListView listProviders(String actor);

    AdminAiProviderModels.ProviderMutationResult createProvider(String actor, AdminAiProviderModels.CreateProviderCommand command);

    AdminAiProviderModels.ProviderMutationResult updateProvider(String actor, String providerId, AdminAiProviderModels.UpdateProviderCommand command);

    AdminAiProviderModels.SyncResult deleteProvider(String actor, String providerId);

    AdminAiProviderModels.KeyMutationResult createKey(String actor, String providerId, AdminAiProviderModels.CreateKeyCommand command);

    AdminAiProviderModels.BatchCreateKeysResult batchCreateKeys(String actor, String providerId, List<AdminAiProviderModels.CreateKeyCommand> items);

    AdminAiProviderModels.KeyMutationResult updateKey(String actor, String providerId, String keyId, AdminAiProviderModels.UpdateKeyCommand command);

    AdminAiProviderModels.SyncResult deleteKey(String actor, String providerId, String keyId);

    AiProviderProbeResultVO probe(String actor, AdminAiProviderModels.ProbeCommand command);

    AdminAiProviderModels.ModelDiscoveryResult discoverModels(String actor, AdminAiProviderModels.DiscoverModelsCommand command);

    AdminAiProviderModels.ModelCatalogResult saveProviderModels(String actor, String providerId, List<AdminAiProviderModels.ModelUpsertCommand> models);

    AdminAiProviderModels.RoutingOverviewView getRouting(String actor);

    AdminAiProviderModels.RoutingMutationResult updateRouting(String actor, String capability, AdminAiProviderModels.UpdateRoutingCommand command);

    AdminAiProviderModels.SyncResult resetHealth(String actor, String capability, String providerId, String keyId);

    AdminAiProviderModels.SyncResult syncRouting(String actor);

    AiPlaygroundResultVO playground(String actor, String capability, AdminAiProviderModels.PlaygroundCommand command);

    AdminAiProviderModels.ObservabilityView observability(String actor);

    /** 应用启动就绪时自动向 Python 数据面推送权威配置快照（不开放 HTTP 入口）。 */
    void syncOnStartup();

    /** 定时后台核对 Python 快照版本滞后时幂等补推权威配置快照（不开放 HTTP 入口）。 */
    void reconcileSnapshotIfLagging();
}
