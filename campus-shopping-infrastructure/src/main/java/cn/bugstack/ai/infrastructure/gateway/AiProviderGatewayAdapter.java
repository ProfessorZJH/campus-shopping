package cn.bugstack.ai.infrastructure.gateway;

import cn.bugstack.ai.domain.aiprovider.adapter.port.IAiProviderSyncPort;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiCapability;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiHealthState;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiKeyRuntimeHealthVO;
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
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.Resource;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Python ai-service 内部供应商路由同步、探活、模型发现、演练与运行观测 HTTP 适配器。
 * 复用 AiGatewayHttpTransport（X-Service-Key + 关联头 + 有界响应体），严禁声明任何数据库事务。
 */
@Component
public class AiProviderGatewayAdapter implements IAiProviderSyncPort {

    private static final Logger log = LoggerFactory.getLogger(AiProviderGatewayAdapter.class);
    private static final int CONTROL_TIMEOUT_SECONDS = 15;
    private static final int HEALTH_TIMEOUT_SECONDS = 5;

    @Value("${campus.ai.url:http://127.0.0.1:8100}")
    private String baseUrl;

    @Value("${campus.ai.service-key:}")
    private String serviceKey;

    @Resource
    private ObjectMapper mapper;

    @Resource
    private IAiResourceRepository resources;

    private final AiGatewayHttpTransport transport = new AiGatewayHttpTransport(log);

    @Override
    public boolean isConfigured() {
        return baseUrl != null && !baseUrl.isBlank() && transport.hasValidServiceKey(serviceKey);
    }

    @Override
    public AiSyncAckVO pushSnapshot(AiSyncSnapshotVO snapshot) {
        transport.requireServiceKey(serviceKey);
        String requestId = transport.resolveRequestId();
        SnapshotRequest payload = toSnapshotRequest(snapshot);
        SnapshotAckResponse response = transport.putJson(
            baseUrl,
            serviceKey,
            CONTROL_TIMEOUT_SECONDS,
            mapper,
            resources,
            null,
            null,
            requestId,
            "/v1/internal/providers/snapshot",
            payload,
            SnapshotAckResponse.class
        );
        return new AiSyncAckVO(
            Boolean.TRUE.equals(response.applied()),
            response.currentRevision() == null ? 0L : response.currentRevision(),
            response.providerCount() == null ? 0 : response.providerCount(),
            response.activeCapabilities() == null ? List.of() : response.activeCapabilities()
        );
    }

    @Override
    public AiProviderProbeResultVO probe(AiProviderProbeCommandVO command) {
        transport.requireServiceKey(serviceKey);
        String requestId = transport.resolveRequestId();
        int timeoutSeconds = Math.max(5, Math.min(40, (command.timeoutMs() + 999) / 1000 + 5));
        ProbeRequest payload = new ProbeRequest(
            command.capability().name(),
            command.protocol().name(),
            command.baseUrl(),
            command.egressProxyUrl() == null ? "" : command.egressProxyUrl(),
            command.apiKey(),
            command.model(),
            command.dimensions(),
            command.extraHeaders(),
            command.endpointPaths().toFullMap(),
            command.compatOptions().toMap(),
            command.timeoutMs()
        );
        ProbeResponse response = transport.postJson(
            baseUrl,
            serviceKey,
            timeoutSeconds,
            mapper,
            resources,
            null,
            null,
            requestId,
            "/v1/internal/providers/probe",
            payload,
            ProbeResponse.class
        );
        return new AiProviderProbeResultVO(
            Boolean.TRUE.equals(response.ok()),
            response.httpStatus(),
            response.ttftMs(),
            response.totalMs() == null ? 0 : response.totalMs(),
            response.detectedDimensions(),
            response.errorCategory() == null ? "" : response.errorCategory(),
            response.safeMessage() == null ? "" : response.safeMessage()
        );
    }

    @Override
    public AiModelDiscoveryResultVO discoverModels(AiModelDiscoveryCommandVO command) {
        transport.requireServiceKey(serviceKey);
        String requestId = transport.resolveRequestId();
        int timeoutSeconds = Math.max(5, Math.min(40, (command.timeoutMs() + 999) / 1000 + 5));
        DiscoverModelsRequest payload = new DiscoverModelsRequest(
            command.protocol().name(),
            command.baseUrl(),
            command.egressProxyUrl() == null ? "" : command.egressProxyUrl(),
            command.apiKey(),
            command.extraHeaders(),
            command.endpointPaths().toFullMap(),
            command.timeoutMs()
        );
        DiscoverModelsResponse response = transport.postJson(
            baseUrl,
            serviceKey,
            timeoutSeconds,
            mapper,
            resources,
            null,
            null,
            requestId,
            "/v1/internal/providers/discover-models",
            payload,
            DiscoverModelsResponse.class
        );
        List<AiModelDiscoveryResultVO.DiscoveredModel> models =
            response.models() == null
                ? List.of()
                : response
                      .models()
                      .stream()
                      .filter(m -> m != null && m.modelId() != null && !m.modelId().isBlank())
                      .map(m ->
                          new AiModelDiscoveryResultVO.DiscoveredModel(
                              m.modelId().trim(),
                              m.displayName(),
                              m.ownedBy(),
                              m.capabilities(),
                              m.suggestedDimensions(),
                              m.contextLength()
                          )
                      )
                      .toList();
        return new AiModelDiscoveryResultVO(
            Boolean.TRUE.equals(response.ok()),
            response.httpStatus(),
            response.totalMs() == null ? 0 : response.totalMs(),
            response.errorCategory() == null ? "" : response.errorCategory(),
            response.safeMessage() == null ? "" : response.safeMessage(),
            models
        );
    }

    @Override
    public AiPlaygroundResultVO runPlayground(AiPlaygroundRequestVO request) {
        transport.requireServiceKey(serviceKey);
        String requestId = transport.resolveRequestId();
        int timeoutSeconds = Math.max(10, Math.min(70, (request.timeoutMs() + 999) / 1000 + 8));
        PlaygroundRequest payload = new PlaygroundRequest(
            request.capability().name(),
            request.prompt(),
            request.secondText(),
            request.documents(),
            request.imageBase64(),
            request.simulatePrimaryFailure(),
            request.maxTokens(),
            request.timeoutMs()
        );
        PlaygroundResponse response = transport.postJson(
            baseUrl,
            serviceKey,
            timeoutSeconds,
            mapper,
            resources,
            null,
            null,
            requestId,
            "/v1/internal/providers/playground",
            payload,
            PlaygroundResponse.class
        );
        AiCapability cap =
            response.capability() == null || response.capability().isBlank() ? request.capability() : AiCapability.fromCode(response.capability());
        List<AiPlaygroundResultVO.RerankItem> reranks =
            response.rerankResults() == null
                ? List.of()
                : response
                      .rerankResults()
                      .stream()
                      .filter(r -> r != null)
                      .map(r ->
                          new AiPlaygroundResultVO.RerankItem(
                              r.index() == null ? 0 : r.index(),
                              r.score() == null ? 0.0 : r.score(),
                              r.text() == null ? "" : r.text()
                          )
                      )
                      .toList();
        List<AiPlaygroundResultVO.Hop> hops =
            response.hops() == null
                ? List.of()
                : response
                      .hops()
                      .stream()
                      .filter(h -> h != null)
                      .map(h ->
                          new AiPlaygroundResultVO.Hop(
                              h.attempt() == null ? 1 : h.attempt(),
                              h.tierCode() == null ? "" : h.tierCode(),
                              h.providerId() == null ? "" : h.providerId(),
                              h.providerName() == null ? "" : h.providerName(),
                              h.keyMask() == null ? "" : h.keyMask(),
                              h.model() == null ? "" : h.model(),
                              Boolean.TRUE.equals(h.ok()),
                              h.httpStatus(),
                              h.errorCategory() == null ? "" : h.errorCategory(),
                              h.safeMessage() == null ? "" : h.safeMessage(),
                              h.ttftMs(),
                              h.totalMs() == null ? 0 : h.totalMs(),
                              Boolean.TRUE.equals(h.simulated())
                          )
                      )
                      .toList();
        return new AiPlaygroundResultVO(
            Boolean.TRUE.equals(response.ok()),
            cap,
            response.strategy(),
            response.winningProviderId(),
            response.winningProviderName(),
            response.winningKeyMask(),
            response.winningModel(),
            Boolean.TRUE.equals(response.usedEnvFallback()),
            response.ttftMs(),
            response.totalMs() == null ? 0 : response.totalMs(),
            response.tokensPerSec(),
            response.promptTokens() == null ? 0 : response.promptTokens(),
            response.completionTokens() == null ? 0 : response.completionTokens(),
            response.totalTokens() == null ? 0 : response.totalTokens(),
            response.outputPreview(),
            response.detectedDimensions(),
            response.embeddingSimilarity(),
            reranks,
            response.errorCategory(),
            response.safeMessage(),
            hops
        );
    }

    @Override
    public AiRoutingObservabilityVO fetchObservability() {
        if (!isConfigured()) {
            return AiRoutingObservabilityVO.unreachable();
        }
        String requestId = transport.resolveRequestId();
        try {
            ObservabilityResponse response = transport.getJson(
                baseUrl,
                serviceKey,
                HEALTH_TIMEOUT_SECONDS,
                mapper,
                resources,
                null,
                null,
                requestId,
                "/v1/internal/providers/observability",
                ObservabilityResponse.class
            );
            ObservabilitySummaryPayload s = response.summary();
            AiRoutingObservabilityVO.Summary summary =
                s == null
                    ? null
                    : new AiRoutingObservabilityVO.Summary(
                          s.totalRequests() == null ? 0L : s.totalRequests(),
                          s.successRequests() == null ? 0L : s.successRequests(),
                          s.failedRequests() == null ? 0L : s.failedRequests(),
                          s.failoverSuccessCount() == null ? 0L : s.failoverSuccessCount(),
                          s.successRate() == null ? 0.0 : s.successRate(),
                          positiveOrNull(s.avgTtftMs()),
                          positiveOrNull(s.p50TtftMs()),
                          positiveOrNull(s.p95TtftMs()),
                          s.promptTokens() == null ? 0L : s.promptTokens(),
                          s.completionTokens() == null ? 0L : s.completionTokens(),
                          s.totalTokens() == null ? 0L : s.totalTokens(),
                          s.activeCooldownCount() == null ? 0 : s.activeCooldownCount(),
                          s.circuitOpenCount() == null ? 0 : s.circuitOpenCount(),
                          s.exhaustedKeyCount() == null ? 0 : s.exhaustedKeyCount()
                      );
            List<AiRoutingObservabilityVO.ErrorBreakdownItem> errors =
                response.errorBreakdown() == null
                    ? List.of()
                    : response
                          .errorBreakdown()
                          .stream()
                          .filter(e -> e != null)
                          .map(e -> new AiRoutingObservabilityVO.ErrorBreakdownItem(e.category(), e.count() == null ? 0L : e.count()))
                          .toList();
            List<AiRoutingObservabilityVO.DegradedItem> degraded =
                response.degradedItems() == null
                    ? List.of()
                    : response
                          .degradedItems()
                          .stream()
                          .filter(d -> d != null)
                          .map(d ->
                              new AiRoutingObservabilityVO.DegradedItem(
                                  d.capability(),
                                  d.providerId(),
                                  d.providerName(),
                                  d.keyId(),
                                  d.keyLabel(),
                                  d.keyMask(),
                                  AiHealthState.fromCodeSafe(d.state()),
                                  d.circuitState(),
                                  d.cooldownRemainingSec() == null ? 0 : d.cooldownRemainingSec(),
                                  d.lastErrorCategory(),
                                  d.lastHttpStatus(),
                                  d.failureCount() == null ? 0L : d.failureCount()
                              )
                          )
                          .toList();
            List<AiRoutingObservabilityVO.RoutingEvent> events =
                response.recentEvents() == null
                    ? List.of()
                    : response
                          .recentEvents()
                          .stream()
                          .filter(ev -> ev != null)
                          .map(ev ->
                              new AiRoutingObservabilityVO.RoutingEvent(
                                  ev.eventId(),
                                  ev.timestamp(),
                                  ev.capability(),
                                  ev.strategy(),
                                  ev.outcome(),
                                  Boolean.TRUE.equals(ev.failoverOccurred()),
                                  ev.totalMs() == null ? 0 : ev.totalMs(),
                                  positiveOrNull(ev.ttftMs()),
                                  ev.promptTokens() == null ? 0 : ev.promptTokens(),
                                  ev.completionTokens() == null ? 0 : ev.completionTokens(),
                                  ev.winningProviderName(),
                                  ev.winningKeyMask(),
                                  ev.winningModel(),
                                  ev.errorCategory(),
                                  ev.attemptsCount() == null ? 0 : ev.attemptsCount(),
                                  ev.hopsSummary()
                              )
                          )
                          .toList();
            return new AiRoutingObservabilityVO(
                true,
                response.revision() == null ? 0L : response.revision(),
                response.windowSeconds() == null ? 3600 : response.windowSeconds(),
                summary,
                errors,
                degraded,
                events
            );
        } catch (RuntimeException e) {
            return AiRoutingObservabilityVO.unreachable();
        }
    }

    @Override
    public AiRuntimeHealthSnapshotVO fetchHealth() {
        if (!isConfigured()) {
            return AiRuntimeHealthSnapshotVO.unreachable();
        }
        String requestId = transport.resolveRequestId();
        try {
            HealthResponse response = transport.getJson(
                baseUrl,
                serviceKey,
                HEALTH_TIMEOUT_SECONDS,
                mapper,
                resources,
                null,
                null,
                requestId,
                "/v1/internal/providers/health",
                HealthResponse.class
            );
            List<AiKeyRuntimeHealthVO> keyList =
                response.keys() == null
                    ? List.of()
                    : response
                          .keys()
                          .stream()
                          .map(item ->
                              new AiKeyRuntimeHealthVO(
                                  item.capability() == null ? "" : item.capability(),
                                  item.providerId() == null ? "" : item.providerId(),
                                  item.keyId() == null ? "" : item.keyId(),
                                  AiHealthState.fromCodeSafe(item.state()),
                                  item.cooldownRemainingSec() == null ? 0 : item.cooldownRemainingSec(),
                                  positiveOrNull(item.ewmaTtftMs()),
                                  item.lastErrorCategory() == null ? "" : item.lastErrorCategory(),
                                  item.lastHttpStatus(),
                                  item.successCount() == null ? 0L : item.successCount(),
                                  item.failureCount() == null ? 0L : item.failureCount(),
                                  item.failoverCount() == null ? 0L : item.failoverCount(),
                                  item.circuitState(),
                                  item.failuresInWindow() == null ? 0 : item.failuresInWindow(),
                                  item.promptTokens() == null ? 0L : item.promptTokens(),
                                  item.completionTokens() == null ? 0L : item.completionTokens(),
                                  item.totalTokens() == null ? 0L : item.totalTokens(),
                                  item.lastSuccessAt(),
                                  item.lastFailureAt()
                              )
                          )
                          .toList();
            Set<String> envCaps = response.envFallbackCapabilities() == null ? Set.of() : Set.copyOf(response.envFallbackCapabilities());
            return new AiRuntimeHealthSnapshotVO(true, response.currentRevision() == null ? 0L : response.currentRevision(), envCaps, keyList);
        } catch (RuntimeException e) {
            // 数据面暂不可达时降级返回不可达态，避免阻塞后台配置查看。
            return AiRuntimeHealthSnapshotVO.unreachable();
        }
    }

    @Override
    public AiResetHealthResultVO resetHealth(String capability, String providerId, String keyId) {
        transport.requireServiceKey(serviceKey);
        String requestId = transport.resolveRequestId();
        ResetHealthRequest payload = new ResetHealthRequest(
            capability == null ? "" : capability,
            providerId == null ? "" : providerId,
            keyId == null ? "" : keyId
        );
        ResetHealthResponse response = transport.postJson(
            baseUrl,
            serviceKey,
            CONTROL_TIMEOUT_SECONDS,
            mapper,
            resources,
            null,
            null,
            requestId,
            "/v1/internal/providers/reset-health",
            payload,
            ResetHealthResponse.class
        );
        return new AiResetHealthResultVO(
            response.resetCount() == null ? 0 : response.resetCount(),
            response.currentRevision() == null ? 0L : response.currentRevision()
        );
    }

    private static Integer positiveOrNull(Integer value) {
        return value != null && value > 0 ? value : null;
    }

    private static SnapshotRequest toSnapshotRequest(AiSyncSnapshotVO snapshot) {
        List<SnapshotProviderPayload> providers = snapshot
            .providers()
            .stream()
            .map(p ->
                new SnapshotProviderPayload(
                    p.providerId(),
                    p.name(),
                    p.protocol().name(),
                    p.baseUrl(),
                    p.egressProxyUrl(),
                    p.connectTimeoutMs(),
                    p.readTimeoutMs(),
                    p.enabled(),
                    p.extraHeaders(),
                    p.endpointPaths().toFullMap(),
                    p.compatOptions().toMap(),
                    p
                        .keys()
                        .stream()
                        .map(k -> new SnapshotKeyPayload(k.keyId(), k.label(), k.apiKey(), k.keyMask(), k.weight(), k.status().name()))
                        .toList()
                )
            )
            .toList();
        List<SnapshotPolicyPayload> policies = snapshot
            .policies()
            .stream()
            .map(pol ->
                new SnapshotPolicyPayload(
                    pol.capability().name(),
                    pol.strategy().name(),
                    pol.maxAttempts(),
                    pol.firstTokenTimeoutMs(),
                    pol.fallbackToEnv(),
                    pol.cbFailureThreshold(),
                    pol.cbCooldownSeconds(),
                    pol
                        .targets()
                        .stream()
                        .map(t ->
                            new SnapshotTargetPayload(t.targetId(), t.providerId(), t.upstreamModel(), t.priority(), t.weight(), t.dimensions(), t.enabled())
                        )
                        .toList()
                )
            )
            .toList();
        return new SnapshotRequest(snapshot.revision(), providers, policies);
    }

    private record SnapshotRequest(long revision, List<SnapshotProviderPayload> providers, List<SnapshotPolicyPayload> policies) {}

    private record SnapshotProviderPayload(
        String providerId,
        String name,
        String protocol,
        String baseUrl,
        String egressProxyUrl,
        int connectTimeoutMs,
        int readTimeoutMs,
        boolean enabled,
        Map<String, String> extraHeaders,
        Map<String, String> endpointPaths,
        Map<String, Object> compatOptions,
        List<SnapshotKeyPayload> keys
    ) {}

    private record SnapshotKeyPayload(String keyId, String label, String apiKey, String keyMask, int weight, String status) {}

    private record SnapshotPolicyPayload(
        String capability,
        String strategy,
        int maxAttempts,
        int firstTokenTimeoutMs,
        boolean fallbackToEnv,
        int cbFailureThreshold,
        int cbCooldownSeconds,
        List<SnapshotTargetPayload> targets
    ) {}

    private record SnapshotTargetPayload(
        String targetId,
        String providerId,
        String upstreamModel,
        int priority,
        int weight,
        Integer dimensions,
        boolean enabled
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record SnapshotAckResponse(Boolean applied, Long currentRevision, Integer providerCount, List<String> activeCapabilities) {}

    private record ProbeRequest(
        String capability,
        String protocol,
        String baseUrl,
        String egressProxyUrl,
        String apiKey,
        String model,
        Integer dimensions,
        Map<String, String> extraHeaders,
        Map<String, String> endpointPaths,
        Map<String, Object> compatOptions,
        int timeoutMs
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record ProbeResponse(
        Boolean ok,
        Integer httpStatus,
        Integer ttftMs,
        Integer totalMs,
        Integer detectedDimensions,
        String errorCategory,
        String safeMessage
    ) {}

    private record DiscoverModelsRequest(
        String protocol,
        String baseUrl,
        String egressProxyUrl,
        String apiKey,
        Map<String, String> extraHeaders,
        Map<String, String> endpointPaths,
        int timeoutMs
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record DiscoverModelsResponse(
        Boolean ok,
        Integer httpStatus,
        Integer totalMs,
        String errorCategory,
        String safeMessage,
        List<DiscoveredModelPayload> models
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record DiscoveredModelPayload(
        String modelId,
        String displayName,
        String ownedBy,
        List<String> capabilities,
        Integer suggestedDimensions,
        Integer contextLength
    ) {}

    private record PlaygroundRequest(
        String capability,
        String prompt,
        String secondText,
        List<String> documents,
        String imageBase64,
        boolean simulatePrimaryFailure,
        int maxTokens,
        int timeoutMs
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record PlaygroundResponse(
        Boolean ok,
        String capability,
        String strategy,
        String winningProviderId,
        String winningProviderName,
        String winningKeyMask,
        String winningModel,
        Boolean usedEnvFallback,
        Integer ttftMs,
        Integer totalMs,
        Double tokensPerSec,
        Integer promptTokens,
        Integer completionTokens,
        Integer totalTokens,
        String outputPreview,
        Integer detectedDimensions,
        Double embeddingSimilarity,
        List<PlaygroundRerankItemPayload> rerankResults,
        String errorCategory,
        String safeMessage,
        List<PlaygroundHopPayload> hops
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record PlaygroundRerankItemPayload(Integer index, Double score, String text) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record PlaygroundHopPayload(
        Integer attempt,
        String tierCode,
        String providerId,
        String providerName,
        String keyMask,
        String model,
        Boolean ok,
        Integer httpStatus,
        String errorCategory,
        String safeMessage,
        Integer ttftMs,
        Integer totalMs,
        Boolean simulated
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record ObservabilityResponse(
        Long revision,
        Integer windowSeconds,
        ObservabilitySummaryPayload summary,
        List<ErrorBreakdownPayload> errorBreakdown,
        List<DegradedHealthItemPayload> degradedItems,
        List<RoutingEventPayload> recentEvents
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record ObservabilitySummaryPayload(
        Long totalRequests,
        Long successRequests,
        Long failedRequests,
        Long failoverSuccessCount,
        Double successRate,
        Integer avgTtftMs,
        Integer p50TtftMs,
        Integer p95TtftMs,
        Long promptTokens,
        Long completionTokens,
        Long totalTokens,
        Integer activeCooldownCount,
        Integer circuitOpenCount,
        Integer exhaustedKeyCount
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record ErrorBreakdownPayload(String category, Long count) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record DegradedHealthItemPayload(
        String capability,
        String providerId,
        String providerName,
        String keyId,
        String keyLabel,
        String keyMask,
        String state,
        String circuitState,
        Integer cooldownRemainingSec,
        String lastErrorCategory,
        Integer lastHttpStatus,
        Long failureCount
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record RoutingEventPayload(
        String eventId,
        String timestamp,
        String capability,
        String strategy,
        String outcome,
        Boolean failoverOccurred,
        Integer totalMs,
        Integer ttftMs,
        Integer promptTokens,
        Integer completionTokens,
        String winningProviderName,
        String winningKeyMask,
        String winningModel,
        String errorCategory,
        Integer attemptsCount,
        String hopsSummary
    ) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record HealthResponse(Long currentRevision, List<String> envFallbackCapabilities, List<HealthKeyItem> keys) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record HealthKeyItem(
        String capability,
        String providerId,
        String keyId,
        String state,
        Integer cooldownRemainingSec,
        Integer ewmaTtftMs,
        String lastErrorCategory,
        Integer lastHttpStatus,
        Long successCount,
        Long failureCount,
        Long failoverCount,
        String circuitState,
        Integer failuresInWindow,
        Long promptTokens,
        Long completionTokens,
        Long totalTokens,
        String lastSuccessAt,
        String lastFailureAt
    ) {}

    private record ResetHealthRequest(String capability, String providerId, String keyId) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    private record ResetHealthResponse(Integer resetCount, Long currentRevision) {}
}
