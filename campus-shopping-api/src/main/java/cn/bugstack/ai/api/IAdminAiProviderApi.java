package cn.bugstack.ai.api;

import cn.bugstack.ai.api.dto.AiProviderKeyMutationResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderListResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderModelCatalogResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderModelDiscoveryResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderMutationResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderPresetResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderProbeResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingMutationResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingObservabilityResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingOverviewResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingPlaygroundRequestDTO;
import cn.bugstack.ai.api.dto.AiRoutingPlaygroundResponseDTO;
import cn.bugstack.ai.api.dto.AiSyncResultResponseDTO;
import cn.bugstack.ai.api.dto.BatchCreateAiProviderKeysRequestDTO;
import cn.bugstack.ai.api.dto.BatchCreateAiProviderKeysResponseDTO;
import cn.bugstack.ai.api.dto.CreateAiProviderKeyRequestDTO;
import cn.bugstack.ai.api.dto.CreateAiProviderRequestDTO;
import cn.bugstack.ai.api.dto.DiscoverAiModelsRequestDTO;
import cn.bugstack.ai.api.dto.ProbeAiProviderRequestDTO;
import cn.bugstack.ai.api.dto.ResetAiHealthRequestDTO;
import cn.bugstack.ai.api.dto.SaveAiProviderModelsRequestDTO;
import cn.bugstack.ai.api.dto.UpdateAiProviderKeyRequestDTO;
import cn.bugstack.ai.api.dto.UpdateAiProviderRequestDTO;
import cn.bugstack.ai.api.dto.UpdateAiRoutingPolicyRequestDTO;
import cn.bugstack.ai.api.response.Response;
import java.security.Principal;
import java.util.List;

/** 平台管理员 AI 供应商、多加密 Key 池与按能力槽位路由控制面 HTTP 契约，由 AdminAiProviderController 实现。 */
public interface IAdminAiProviderApi {
    /** 查询内置 OpenAI 兼容供应商预设模板列表。 */
    Response<List<AiProviderPresetResponseDTO>> presets(Principal principal);

    /** 查询全部 AI 供应商、脱敏 Key 池及实时健康遥测。 */
    Response<AiProviderListResponseDTO> listProviders(Principal principal);

    /** 创建 AI 供应商并可选附带初始加密 API Key。 */
    Response<AiProviderMutationResponseDTO> createProvider(CreateAiProviderRequestDTO request, Principal principal);

    /** 更新 AI 供应商基础配置（不影响既有加密 API Key）。 */
    Response<AiProviderMutationResponseDTO> updateProvider(String providerId, UpdateAiProviderRequestDTO request, Principal principal);

    /** 删除未被引用的 AI 供应商及其密钥池。 */
    Response<AiSyncResultResponseDTO> deleteProvider(String providerId, Principal principal);

    /** 为指定 AI 供应商追加新的加密 API Key。 */
    Response<AiProviderKeyMutationResponseDTO> createKey(String providerId, CreateAiProviderKeyRequestDTO request, Principal principal);

    /** 更新或轮换指定 API Key（apiKey 留空时保持既有密文不变）。 */
    Response<AiProviderKeyMutationResponseDTO> updateKey(String providerId, String keyId, UpdateAiProviderKeyRequestDTO request, Principal principal);

    /** 删除指定 AI 供应商下的单条 API Key。 */
    Response<AiSyncResultResponseDTO> deleteKey(String providerId, String keyId, Principal principal);

    /** 对已保存 Key 或草稿配置发起有界最小连通性探活测速。 */
    Response<AiProviderProbeResponseDTO> probe(ProbeAiProviderRequestDTO request, Principal principal);

    /** 查询五类能力槽位路由策略、目标映射与运行态健康总览。 */
    Response<AiRoutingOverviewResponseDTO> getRouting(Principal principal);

    /** 声明式全量替换指定能力槽位的路由策略与目标链并热同步至 Python。 */
    Response<AiRoutingMutationResponseDTO> updateRouting(String capability, UpdateAiRoutingPolicyRequestDTO request, Principal principal);

    /** 复位指定能力槽位或节点（支持 ALL）的冷却、耗尽与熔断状态。 */
    Response<AiSyncResultResponseDTO> resetHealth(String capability, ResetAiHealthRequestDTO request, Principal principal);

    /** 手动触发权威配置快照立即全量热同步至 Python AI 服务。 */
    Response<AiSyncResultResponseDTO> syncRouting(Principal principal);

    /** 在线拉取上游可用模型列表；已保存供应商自动合并持久化目录，草稿模式仅探测不落库。 */
    Response<AiProviderModelDiscoveryResponseDTO> discoverModels(DiscoverAiModelsRequestDTO request, Principal principal);

    /** 声明式保存指定 AI 供应商的模型目录（支持启用开关、能力标签覆写与手动追加模型）。 */
    Response<AiProviderModelCatalogResponseDTO> saveProviderModels(String providerId, SaveAiProviderModelsRequestDTO request, Principal principal);

    /** 在单次短事务内批量加密导入多条 API Key 并一次性热同步至 Python 数据面。 */
    Response<BatchCreateAiProviderKeysResponseDTO> batchCreateKeys(String providerId, BatchCreateAiProviderKeysRequestDTO request, Principal principal);

    /** 对指定能力槽位执行实时路由演练与逐跳故障转移追踪（支持安全模拟首跳故障）。 */
    Response<AiRoutingPlaygroundResponseDTO> playground(String capability, AiRoutingPlaygroundRequestDTO request, Principal principal);

    /** 查询 AI 路由滚动运行观测指标、错误分布、降级矩阵与近期故障转移脱敏事件流。 */
    Response<AiRoutingObservabilityResponseDTO> observability(Principal principal);
}
