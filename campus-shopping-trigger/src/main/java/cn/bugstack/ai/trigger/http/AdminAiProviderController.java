package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;
import static cn.bugstack.ai.trigger.http.RequestInputs.required;

import cn.bugstack.ai.api.IAdminAiProviderApi;
import cn.bugstack.ai.api.dto.AiDegradedHealthItemResponseDTO;
import cn.bugstack.ai.api.dto.AiErrorBreakdownItemResponseDTO;
import cn.bugstack.ai.api.dto.AiKeyRuntimeHealthResponseDTO;
import cn.bugstack.ai.api.dto.AiObservabilitySummaryResponseDTO;
import cn.bugstack.ai.api.dto.AiPlaygroundHopResponseDTO;
import cn.bugstack.ai.api.dto.AiPlaygroundRerankItemResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderCompatOptionsDTO;
import cn.bugstack.ai.api.dto.AiProviderEndpointPathsDTO;
import cn.bugstack.ai.api.dto.AiProviderKeyMutationResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderKeyResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderListResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderModelCatalogResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderModelDiscoveryResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderModelResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderModelUpsertRequestDTO;
import cn.bugstack.ai.api.dto.AiProviderMutationResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderPresetResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderProbeResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderResponseDTO;
import cn.bugstack.ai.api.dto.AiRouteTargetRequestDTO;
import cn.bugstack.ai.api.dto.AiRouteTargetResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingEventResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingMutationResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingObservabilityResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingOverviewResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingPlaygroundRequestDTO;
import cn.bugstack.ai.api.dto.AiRoutingPlaygroundResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingPolicyResponseDTO;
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
import cn.bugstack.ai.cases.aiprovider.IAdminAiProviderCase;
import cn.bugstack.ai.cases.aiprovider.model.AdminAiProviderModels;
import cn.bugstack.ai.domain.aiprovider.model.aggregate.AiProviderAggregate;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderKeyEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderModelEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRoutingPolicyEntity;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiKeyRuntimeHealthVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiPlaygroundResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderCompatOptionsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderEndpointPathsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderPresetVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderProbeResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRoutingObservabilityVO;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.List;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** 平台管理员 AI 供应商、多加密 Key 池、持久模型目录与按能力槽位路由控制面 HTTP 入口；所有接口强制要求平台管理员身份。 */
@Slf4j
@RestController
@RequestMapping("/api/v1/admin/ai")
public class AdminAiProviderController implements IAdminAiProviderApi {

    @Resource
    private IAdminAiProviderCase adminAiProviderCase;

    @Override
    @GetMapping("/providers/presets")
    public Response<List<AiProviderPresetResponseDTO>> presets(Principal principal) {
        return execute(() -> adminAiProviderCase.presets(actor(principal)).stream().map(AdminAiProviderController::toPresetDto).toList());
    }

    @Override
    @GetMapping("/providers")
    public Response<AiProviderListResponseDTO> listProviders(Principal principal) {
        return execute(() -> {
            AdminAiProviderModels.ProviderListView view = adminAiProviderCase.listProviders(actor(principal));
            return AiProviderListResponseDTO.builder()
                .revision(view.revision())
                .syncStatus(view.syncStatus().name())
                .pythonRevision(view.pythonRevision())
                .items(view.items().stream().map(AdminAiProviderController::toProviderDto).toList())
                .build();
        });
    }

    @Override
    @PostMapping("/providers")
    public Response<AiProviderMutationResponseDTO> createProvider(@RequestBody CreateAiProviderRequestDTO request, Principal principal) {
        return execute(() -> {
            CreateAiProviderRequestDTO body = required(request);
            AdminAiProviderModels.ProviderMutationResult result = adminAiProviderCase.createProvider(
                actor(principal),
                new AdminAiProviderModels.CreateProviderCommand(
                    body.getName(),
                    body.getPresetCode(),
                    body.getProtocol(),
                    body.getBaseUrl(),
                    body.getEgressProxyUrl(),
                    body.getConnectTimeoutMs(),
                    body.getReadTimeoutMs(),
                    body.getStatus(),
                    body.getRemark(),
                    body.getExtraHeaders(),
                    toEndpointPathsVo(body.getEndpointPaths()),
                    toCompatOptionsVo(body.getCompatOptions()),
                    body.getInitialKeyLabel(),
                    body.getInitialApiKey(),
                    body.getInitialKeyWeight()
                )
            );
            return AiProviderMutationResponseDTO.builder()
                .provider(toProviderDto(result.provider()))
                .revision(result.revision())
                .syncStatus(result.syncStatus().name())
                .build();
        });
    }

    @Override
    @PutMapping("/providers/{providerId}")
    public Response<AiProviderMutationResponseDTO> updateProvider(
        @PathVariable("providerId") String providerId,
        @RequestBody UpdateAiProviderRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            UpdateAiProviderRequestDTO body = required(request);
            AdminAiProviderModels.ProviderMutationResult result = adminAiProviderCase.updateProvider(
                actor(principal),
                providerId,
                new AdminAiProviderModels.UpdateProviderCommand(
                    body.getName(),
                    body.getPresetCode(),
                    body.getProtocol(),
                    body.getBaseUrl(),
                    body.getEgressProxyUrl(),
                    body.getConnectTimeoutMs(),
                    body.getReadTimeoutMs(),
                    body.getStatus(),
                    body.getRemark(),
                    body.getExtraHeaders(),
                    toEndpointPathsVo(body.getEndpointPaths()),
                    toCompatOptionsVo(body.getCompatOptions())
                )
            );
            return AiProviderMutationResponseDTO.builder()
                .provider(toProviderDto(result.provider()))
                .revision(result.revision())
                .syncStatus(result.syncStatus().name())
                .build();
        });
    }

    @Override
    @DeleteMapping("/providers/{providerId}")
    public Response<AiSyncResultResponseDTO> deleteProvider(@PathVariable("providerId") String providerId, Principal principal) {
        return execute(() -> toSyncResultDto(adminAiProviderCase.deleteProvider(actor(principal), providerId)));
    }

    @Override
    @PostMapping("/providers/{providerId}/keys")
    public Response<AiProviderKeyMutationResponseDTO> createKey(
        @PathVariable("providerId") String providerId,
        @RequestBody CreateAiProviderKeyRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            CreateAiProviderKeyRequestDTO body = required(request);
            AdminAiProviderModels.KeyMutationResult result = adminAiProviderCase.createKey(
                actor(principal),
                providerId,
                new AdminAiProviderModels.CreateKeyCommand(body.getLabel(), body.getApiKey(), body.getWeight(), body.getStatus())
            );
            return AiProviderKeyMutationResponseDTO.builder()
                .key(toKeyDto(result.key()))
                .revision(result.revision())
                .syncStatus(result.syncStatus().name())
                .build();
        });
    }

    @Override
    @PostMapping("/providers/{providerId}/keys/batch")
    public Response<BatchCreateAiProviderKeysResponseDTO> batchCreateKeys(
        @PathVariable("providerId") String providerId,
        @RequestBody BatchCreateAiProviderKeysRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            BatchCreateAiProviderKeysRequestDTO body = required(request);
            List<AdminAiProviderModels.CreateKeyCommand> items =
                body.getItems() == null
                    ? List.of()
                    : body
                          .getItems()
                          .stream()
                          .map(item ->
                              item == null
                                  ? null
                                  : new AdminAiProviderModels.CreateKeyCommand(item.getLabel(), item.getApiKey(), item.getWeight(), item.getStatus())
                          )
                          .toList();
            AdminAiProviderModels.BatchCreateKeysResult result = adminAiProviderCase.batchCreateKeys(actor(principal), providerId, items);
            return BatchCreateAiProviderKeysResponseDTO.builder()
                .createdCount(result.createdCount())
                .skippedCount(result.skippedCount())
                .keys(result.keys().stream().map(AdminAiProviderController::toKeyDto).toList())
                .revision(result.revision())
                .syncStatus(result.syncStatus().name())
                .build();
        });
    }

    @Override
    @PutMapping("/providers/{providerId}/keys/{keyId}")
    public Response<AiProviderKeyMutationResponseDTO> updateKey(
        @PathVariable("providerId") String providerId,
        @PathVariable("keyId") String keyId,
        @RequestBody UpdateAiProviderKeyRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            UpdateAiProviderKeyRequestDTO body = required(request);
            AdminAiProviderModels.KeyMutationResult result = adminAiProviderCase.updateKey(
                actor(principal),
                providerId,
                keyId,
                new AdminAiProviderModels.UpdateKeyCommand(body.getLabel(), body.getApiKey(), body.getWeight(), body.getStatus())
            );
            return AiProviderKeyMutationResponseDTO.builder()
                .key(toKeyDto(result.key()))
                .revision(result.revision())
                .syncStatus(result.syncStatus().name())
                .build();
        });
    }

    @Override
    @DeleteMapping("/providers/{providerId}/keys/{keyId}")
    public Response<AiSyncResultResponseDTO> deleteKey(
        @PathVariable("providerId") String providerId,
        @PathVariable("keyId") String keyId,
        Principal principal
    ) {
        return execute(() -> toSyncResultDto(adminAiProviderCase.deleteKey(actor(principal), providerId, keyId)));
    }

    @Override
    @PostMapping("/providers/probe")
    public Response<AiProviderProbeResponseDTO> probe(@RequestBody ProbeAiProviderRequestDTO request, Principal principal) {
        return execute(() -> {
            ProbeAiProviderRequestDTO body = required(request);
            AiProviderProbeResultVO result = adminAiProviderCase.probe(
                actor(principal),
                new AdminAiProviderModels.ProbeCommand(
                    body.getCapability(),
                    body.getProviderId(),
                    body.getKeyId(),
                    body.getProtocol(),
                    body.getBaseUrl(),
                    body.getEgressProxyUrl(),
                    body.getApiKey(),
                    body.getModel(),
                    body.getDimensions(),
                    body.getExtraHeaders(),
                    toEndpointPathsVo(body.getEndpointPaths()),
                    toCompatOptionsVo(body.getCompatOptions()),
                    body.getTimeoutMs()
                )
            );
            return AiProviderProbeResponseDTO.builder()
                .ok(result.ok())
                .httpStatus(result.httpStatus())
                .ttftMs(result.ttftMs())
                .totalMs(result.totalMs())
                .detectedDimensions(result.detectedDimensions())
                .errorCategory(result.errorCategory())
                .safeMessage(result.safeMessage())
                .build();
        });
    }

    @Override
    @PostMapping("/providers/models/discover")
    public Response<AiProviderModelDiscoveryResponseDTO> discoverModels(@RequestBody DiscoverAiModelsRequestDTO request, Principal principal) {
        return execute(() -> {
            DiscoverAiModelsRequestDTO body = required(request);
            AdminAiProviderModels.ModelDiscoveryResult result = adminAiProviderCase.discoverModels(
                actor(principal),
                new AdminAiProviderModels.DiscoverModelsCommand(
                    body.getProviderId(),
                    body.getKeyId(),
                    body.getProtocol(),
                    body.getBaseUrl(),
                    body.getEgressProxyUrl(),
                    body.getApiKey(),
                    body.getExtraHeaders(),
                    toEndpointPathsVo(body.getEndpointPaths()),
                    body.getTimeoutMs(),
                    body.getPersist()
                )
            );
            return AiProviderModelDiscoveryResponseDTO.builder()
                .ok(result.ok())
                .httpStatus(result.httpStatus())
                .totalMs(result.totalMs())
                .errorCategory(result.errorCategory())
                .safeMessage(result.safeMessage())
                .persisted(result.persisted())
                .modelsSyncedAt(result.modelsSyncedAt())
                .models(result.models().stream().map(AdminAiProviderController::toModelDto).toList())
                .build();
        });
    }

    @Override
    @PutMapping("/providers/{providerId}/models")
    public Response<AiProviderModelCatalogResponseDTO> saveProviderModels(
        @PathVariable("providerId") String providerId,
        @RequestBody SaveAiProviderModelsRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            SaveAiProviderModelsRequestDTO body = required(request);
            List<AdminAiProviderModels.ModelUpsertCommand> models =
                body.getModels() == null ? List.of() : body.getModels().stream().map(AdminAiProviderController::toModelUpsertCommand).toList();
            AdminAiProviderModels.ModelCatalogResult result = adminAiProviderCase.saveProviderModels(actor(principal), providerId, models);
            return AiProviderModelCatalogResponseDTO.builder()
                .providerId(result.providerId())
                .modelsSyncedAt(result.modelsSyncedAt())
                .enabledModelCount(result.enabledModelCount())
                .totalModelCount(result.totalModelCount())
                .models(result.models().stream().map(AdminAiProviderController::toModelDto).toList())
                .build();
        });
    }

    @Override
    @GetMapping("/routing")
    public Response<AiRoutingOverviewResponseDTO> getRouting(Principal principal) {
        return execute(() -> {
            AdminAiProviderModels.RoutingOverviewView view = adminAiProviderCase.getRouting(actor(principal));
            return AiRoutingOverviewResponseDTO.builder()
                .revision(view.revision())
                .pythonRevision(view.pythonRevision())
                .syncStatus(view.syncStatus().name())
                .policies(view.policies().stream().map(AdminAiProviderController::toPolicyDto).toList())
                .build();
        });
    }

    @Override
    @PutMapping("/routing/{capability}")
    public Response<AiRoutingMutationResponseDTO> updateRouting(
        @PathVariable("capability") String capability,
        @RequestBody UpdateAiRoutingPolicyRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            UpdateAiRoutingPolicyRequestDTO body = required(request);
            List<AdminAiProviderModels.RouteTargetCommand> targets =
                body.getTargets() == null ? List.of() : body.getTargets().stream().map(AdminAiProviderController::toTargetCommand).toList();
            AdminAiProviderModels.RoutingMutationResult result = adminAiProviderCase.updateRouting(
                actor(principal),
                capability,
                new AdminAiProviderModels.UpdateRoutingCommand(
                    body.getStrategy(),
                    body.getMaxAttempts(),
                    body.getFirstTokenTimeoutMs(),
                    body.getFallbackToEnv(),
                    body.getCbFailureThreshold(),
                    body.getCbCooldownSeconds(),
                    targets
                )
            );
            return AiRoutingMutationResponseDTO.builder()
                .policy(toPolicyDto(result.policy()))
                .revision(result.revision())
                .syncStatus(result.syncStatus().name())
                .build();
        });
    }

    @Override
    @PostMapping("/routing/{capability}/reset-health")
    public Response<AiSyncResultResponseDTO> resetHealth(
        @PathVariable("capability") String capability,
        @RequestBody(required = false) ResetAiHealthRequestDTO request,
        Principal principal
    ) {
        return execute(() ->
            toSyncResultDto(
                adminAiProviderCase.resetHealth(
                    actor(principal),
                    capability,
                    request == null ? "" : request.getProviderId(),
                    request == null ? "" : request.getKeyId()
                )
            )
        );
    }

    @Override
    @PostMapping("/routing/sync")
    public Response<AiSyncResultResponseDTO> syncRouting(Principal principal) {
        return execute(() -> toSyncResultDto(adminAiProviderCase.syncRouting(actor(principal))));
    }

    @Override
    @PostMapping("/routing/{capability}/playground")
    public Response<AiRoutingPlaygroundResponseDTO> playground(
        @PathVariable("capability") String capability,
        @RequestBody AiRoutingPlaygroundRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            AiRoutingPlaygroundRequestDTO body = required(request);
            AiPlaygroundResultVO result = adminAiProviderCase.playground(
                actor(principal),
                capability,
                new AdminAiProviderModels.PlaygroundCommand(
                    body.getPrompt(),
                    body.getSecondText(),
                    body.getDocuments(),
                    body.getImageBase64(),
                    body.getSimulatePrimaryFailure(),
                    body.getMaxTokens(),
                    body.getTimeoutMs()
                )
            );
            return toPlaygroundDto(result);
        });
    }

    @Override
    @GetMapping("/routing/observability")
    public Response<AiRoutingObservabilityResponseDTO> observability(Principal principal) {
        return execute(() -> {
            AdminAiProviderModels.ObservabilityView view = adminAiProviderCase.observability(actor(principal));
            AiRoutingObservabilityVO.Summary s = view.summary();
            return AiRoutingObservabilityResponseDTO.builder()
                .revision(view.revision())
                .pythonRevision(view.pythonRevision())
                .syncStatus(view.syncStatus().name())
                .windowSeconds(view.windowSeconds())
                .summary(
                    AiObservabilitySummaryResponseDTO.builder()
                        .totalRequests(s.totalRequests())
                        .successRequests(s.successRequests())
                        .failedRequests(s.failedRequests())
                        .failoverSuccessCount(s.failoverSuccessCount())
                        .successRate(s.successRate())
                        .avgTtftMs(s.avgTtftMs())
                        .p50TtftMs(s.p50TtftMs())
                        .p95TtftMs(s.p95TtftMs())
                        .promptTokens(s.promptTokens())
                        .completionTokens(s.completionTokens())
                        .totalTokens(s.totalTokens())
                        .activeCooldownCount(s.activeCooldownCount())
                        .circuitOpenCount(s.circuitOpenCount())
                        .exhaustedKeyCount(s.exhaustedKeyCount())
                        .build()
                )
                .errorBreakdown(
                    view
                        .errorBreakdown()
                        .stream()
                        .map(e -> AiErrorBreakdownItemResponseDTO.builder().category(e.category()).count(e.count()).build())
                        .toList()
                )
                .degradedItems(
                    view
                        .degradedItems()
                        .stream()
                        .map(d ->
                            AiDegradedHealthItemResponseDTO.builder()
                                .capability(d.capability())
                                .providerId(d.providerId())
                                .providerName(d.providerName())
                                .keyId(d.keyId())
                                .keyLabel(d.keyLabel())
                                .keyMask(d.keyMask())
                                .state(d.state().name())
                                .circuitState(d.circuitState())
                                .cooldownRemainingSec(d.cooldownRemainingSec())
                                .lastErrorCategory(d.lastErrorCategory())
                                .lastHttpStatus(d.lastHttpStatus())
                                .failureCount(d.failureCount())
                                .build()
                        )
                        .toList()
                )
                .recentEvents(
                    view
                        .recentEvents()
                        .stream()
                        .map(ev ->
                            AiRoutingEventResponseDTO.builder()
                                .eventId(ev.eventId())
                                .timestamp(ev.timestamp())
                                .capability(ev.capability())
                                .strategy(ev.strategy())
                                .outcome(ev.outcome())
                                .failoverOccurred(ev.failoverOccurred())
                                .totalMs(ev.totalMs())
                                .ttftMs(ev.ttftMs())
                                .promptTokens(ev.promptTokens())
                                .completionTokens(ev.completionTokens())
                                .winningProviderName(ev.winningProviderName())
                                .winningKeyMask(ev.winningKeyMask())
                                .winningModel(ev.winningModel())
                                .errorCategory(ev.errorCategory())
                                .attemptsCount(ev.attemptsCount())
                                .hopsSummary(ev.hopsSummary())
                                .build()
                        )
                        .toList()
                )
                .build();
        });
    }

    private static AiProviderEndpointPathsVO toEndpointPathsVo(AiProviderEndpointPathsDTO dto) {
        if (dto == null) {
            return null;
        }
        return new AiProviderEndpointPathsVO(dto.getChatPath(), dto.getEmbeddingPath(), dto.getRerankPath(), dto.getModelsPath());
    }

    private static AiProviderCompatOptionsVO toCompatOptionsVo(AiProviderCompatOptionsDTO dto) {
        if (dto == null) {
            return null;
        }
        boolean jsonMode = dto.getSupportsJsonMode() == null || dto.getSupportsJsonMode();
        boolean streamUsage = dto.getSupportsStreamUsage() == null || dto.getSupportsStreamUsage();
        return new AiProviderCompatOptionsVO(dto.getRerankAdapter(), dto.getTokenParam(), jsonMode, streamUsage);
    }

    private static AdminAiProviderModels.ModelUpsertCommand toModelUpsertCommand(AiProviderModelUpsertRequestDTO dto) {
        if (dto == null) {
            return null;
        }
        return new AdminAiProviderModels.ModelUpsertCommand(
            dto.getModelId(),
            dto.getDisplayName(),
            dto.getCapabilities(),
            dto.getSuggestedDimensions(),
            dto.getContextLength(),
            dto.getSource(),
            dto.getManualOverride(),
            dto.getEnabled()
        );
    }

    private static AdminAiProviderModels.RouteTargetCommand toTargetCommand(AiRouteTargetRequestDTO dto) {
        if (dto == null) {
            return null;
        }
        return new AdminAiProviderModels.RouteTargetCommand(
            dto.getTargetId(),
            dto.getProviderId(),
            dto.getUpstreamModel(),
            dto.getPriority(),
            dto.getWeight(),
            dto.getDimensions(),
            dto.getEnabled()
        );
    }

    private static AiProviderPresetResponseDTO toPresetDto(AiProviderPresetVO vo) {
        return AiProviderPresetResponseDTO.builder()
            .presetCode(vo.presetCode())
            .displayName(vo.displayName())
            .protocol(vo.protocol().name())
            .defaultBaseUrl(vo.defaultBaseUrl())
            .suggestedChatModels(vo.suggestedChatModels())
            .suggestedEmbeddingModels(vo.suggestedEmbeddingModels())
            .suggestedVisionModels(vo.suggestedVisionModels())
            .suggestedRerankerModels(vo.suggestedRerankerModels())
            .description(vo.description())
            .build();
    }

    private static AiProviderResponseDTO toProviderDto(AdminAiProviderModels.ProviderView view) {
        AiProviderAggregate provider = view.provider();
        AiProviderEndpointPathsVO paths = provider.endpointPaths();
        AiProviderCompatOptionsVO compat = provider.compatOptions();
        return AiProviderResponseDTO.builder()
            .providerId(provider.providerId())
            .name(provider.name())
            .presetCode(provider.presetCode())
            .protocol(provider.protocol().name())
            .baseUrl(provider.baseUrl())
            .egressProxyUrl(provider.egressProxyUrl())
            .connectTimeoutMs(provider.connectTimeoutMs())
            .readTimeoutMs(provider.readTimeoutMs())
            .status(provider.status().name())
            .remark(provider.remark())
            .extraHeaders(provider.extraHeaders())
            .endpointPaths(
                AiProviderEndpointPathsDTO.builder()
                    .chatPath(paths.chatPath())
                    .embeddingPath(paths.embeddingPath())
                    .rerankPath(paths.rerankPath())
                    .modelsPath(paths.modelsPath())
                    .build()
            )
            .compatOptions(
                AiProviderCompatOptionsDTO.builder()
                    .rerankAdapter(compat.rerankAdapter())
                    .tokenParam(compat.tokenParam())
                    .supportsJsonMode(compat.supportsJsonMode())
                    .supportsStreamUsage(compat.supportsStreamUsage())
                    .build()
            )
            .modelsSyncedAt(provider.modelsSyncedAt())
            .enabledModelCount(provider.enabledModelCount())
            .totalModelCount(provider.totalModelCount())
            .models(provider.models().stream().map(AdminAiProviderController::toModelDto).toList())
            .createdAt(provider.createdAt())
            .updatedAt(provider.updatedAt())
            .activeKeyCount(provider.activeKeyCount())
            .keys(view.keys().stream().map(AdminAiProviderController::toKeyDto).toList())
            .build();
    }

    private static AiProviderModelResponseDTO toModelDto(AiProviderModelEntity model) {
        return AiProviderModelResponseDTO.builder()
            .modelId(model.modelId())
            .displayName(model.displayName())
            .capabilities(model.capabilities())
            .suggestedDimensions(model.suggestedDimensions())
            .contextLength(model.contextLength())
            .source(model.source().name())
            .manualOverride(model.manualOverride())
            .enabled(model.enabled())
            .updatedAt(model.updatedAt())
            .build();
    }

    private static AiProviderKeyResponseDTO toKeyDto(AdminAiProviderModels.ProviderKeyView view) {
        AiProviderKeyEntity key = view.key();
        AiKeyRuntimeHealthVO health = view.runtimeHealth();
        return AiProviderKeyResponseDTO.builder()
            .keyId(key.keyId())
            .providerId(key.providerId())
            .label(key.label())
            .keyMask(key.keyMask())
            .hasKey(key.hasKey())
            .weight(key.weight())
            .status(key.status().name())
            .lastProbeOk(key.lastProbeOk())
            .lastProbeHttpStatus(key.lastProbeHttpStatus())
            .lastProbeLatencyMs(key.lastProbeLatencyMs())
            .lastProbeError(key.lastProbeError())
            .lastProbeAt(key.lastProbeAt())
            .runtimeHealth(toHealthDto(health))
            .createdAt(key.createdAt())
            .updatedAt(key.updatedAt())
            .build();
    }

    private static AiKeyRuntimeHealthResponseDTO toHealthDto(AiKeyRuntimeHealthVO health) {
        AiKeyRuntimeHealthVO safe = health == null ? AiKeyRuntimeHealthVO.unknown("", "") : health;
        return AiKeyRuntimeHealthResponseDTO.builder()
            .state(safe.state().name())
            .cooldownRemainingSec(safe.cooldownRemainingSec())
            .ewmaTtftMs(safe.ewmaTtftMs())
            .lastErrorCategory(safe.lastErrorCategory())
            .lastHttpStatus(safe.lastHttpStatus())
            .successCount(safe.successCount())
            .failureCount(safe.failureCount())
            .failoverCount(safe.failoverCount())
            .circuitState(safe.circuitState())
            .failuresInWindow(safe.failuresInWindow())
            .promptTokens(safe.promptTokens())
            .completionTokens(safe.completionTokens())
            .totalTokens(safe.totalTokens())
            .lastSuccessAt(safe.lastSuccessAt())
            .lastFailureAt(safe.lastFailureAt())
            .build();
    }

    private static AiRoutingPolicyResponseDTO toPolicyDto(AdminAiProviderModels.RoutingPolicyView view) {
        AiRoutingPolicyEntity policy = view.policy();
        return AiRoutingPolicyResponseDTO.builder()
            .capability(policy.capability().name())
            .strategy(policy.strategy().name())
            .maxAttempts(policy.maxAttempts())
            .firstTokenTimeoutMs(policy.firstTokenTimeoutMs())
            .fallbackToEnv(policy.fallbackToEnv())
            .cbFailureThreshold(policy.cbFailureThreshold())
            .cbCooldownSeconds(policy.cbCooldownSeconds())
            .revision(policy.revision())
            .updatedAt(policy.updatedAt())
            .envFallbackAvailable(view.envFallbackAvailable())
            .targets(view.targets().stream().map(AdminAiProviderController::toTargetDto).toList())
            .build();
    }

    private static AiRouteTargetResponseDTO toTargetDto(AdminAiProviderModels.RouteTargetView target) {
        return AiRouteTargetResponseDTO.builder()
            .targetId(target.targetId())
            .capability(target.capability())
            .providerId(target.providerId())
            .providerName(target.providerName())
            .providerStatus(target.providerStatus().name())
            .upstreamModel(target.upstreamModel())
            .priority(target.priority())
            .weight(target.weight())
            .dimensions(target.dimensions())
            .enabled(target.enabled())
            .activeKeyCount(target.activeKeyCount())
            .healthState(target.healthState().name())
            .ewmaTtftMs(target.ewmaTtftMs())
            .failoverCount(target.failoverCount())
            .build();
    }

    private static AiRoutingPlaygroundResponseDTO toPlaygroundDto(AiPlaygroundResultVO result) {
        return AiRoutingPlaygroundResponseDTO.builder()
            .ok(result.ok())
            .capability(result.capability().name())
            .strategy(result.strategy())
            .winningProviderId(result.winningProviderId())
            .winningProviderName(result.winningProviderName())
            .winningKeyMask(result.winningKeyMask())
            .winningModel(result.winningModel())
            .usedEnvFallback(result.usedEnvFallback())
            .ttftMs(result.ttftMs())
            .totalMs(result.totalMs())
            .tokensPerSec(result.tokensPerSec())
            .promptTokens(result.promptTokens())
            .completionTokens(result.completionTokens())
            .totalTokens(result.totalTokens())
            .outputPreview(result.outputPreview())
            .detectedDimensions(result.detectedDimensions())
            .embeddingSimilarity(result.embeddingSimilarity())
            .rerankResults(
                result
                    .rerankResults()
                    .stream()
                    .map(r -> AiPlaygroundRerankItemResponseDTO.builder().index(r.index()).score(r.score()).text(r.text()).build())
                    .toList()
            )
            .errorCategory(result.errorCategory())
            .safeMessage(result.safeMessage())
            .hops(
                result
                    .hops()
                    .stream()
                    .map(h ->
                        AiPlaygroundHopResponseDTO.builder()
                            .attempt(h.attempt())
                            .tierCode(h.tierCode())
                            .providerId(h.providerId())
                            .providerName(h.providerName())
                            .keyMask(h.keyMask())
                            .model(h.model())
                            .ok(h.ok())
                            .httpStatus(h.httpStatus())
                            .errorCategory(h.errorCategory())
                            .safeMessage(h.safeMessage())
                            .ttftMs(h.ttftMs())
                            .totalMs(h.totalMs())
                            .simulated(h.simulated())
                            .build()
                    )
                    .toList()
            )
            .build();
    }

    private static AiSyncResultResponseDTO toSyncResultDto(AdminAiProviderModels.SyncResult result) {
        return AiSyncResultResponseDTO.builder()
            .revision(result.revision())
            .syncStatus(result.syncStatus().name())
            .pythonRevision(result.pythonRevision())
            .message(result.message())
            .build();
    }

    private <T> Response<T> execute(Supplier<T> action) {
        try {
            return ApiResponses.success(action.get());
        } catch (AppException e) {
            ControllerFailures.record(log, e);
            return ApiResponses.rejected(e);
        } catch (Exception e) {
            ControllerFailures.unexpected(log, e);
            return ApiResponses.unexpected();
        }
    }
}
