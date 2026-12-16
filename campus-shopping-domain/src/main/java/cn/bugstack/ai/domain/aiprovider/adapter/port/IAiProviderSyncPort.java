package cn.bugstack.ai.domain.aiprovider.adapter.port;

import cn.bugstack.ai.domain.aiprovider.model.valobj.AiModelDiscoveryCommandVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiModelDiscoveryResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiPlaygroundRequestVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiPlaygroundResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderProbeCommandVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderProbeResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiResetHealthResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRoutingObservabilityVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRuntimeHealthSnapshotVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiSyncAckVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiSyncSnapshotVO;

/** Java 控制面至 Python 数据面的内部同步、探活、模型发现、演练与观测端口（严禁在数据库事务内调用）。 */
public interface IAiProviderSyncPort {
    boolean isConfigured();

    AiSyncAckVO pushSnapshot(AiSyncSnapshotVO snapshot);

    AiProviderProbeResultVO probe(AiProviderProbeCommandVO command);

    AiModelDiscoveryResultVO discoverModels(AiModelDiscoveryCommandVO command);

    AiPlaygroundResultVO runPlayground(AiPlaygroundRequestVO request);

    AiRoutingObservabilityVO fetchObservability();

    AiRuntimeHealthSnapshotVO fetchHealth();

    AiResetHealthResultVO resetHealth(String capability, String providerId, String keyId);
}
