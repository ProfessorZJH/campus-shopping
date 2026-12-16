package cn.bugstack.ai.cases.aiprovider.impl;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.cases.aiprovider.IAdminAiProviderCase;
import cn.bugstack.ai.cases.aiprovider.model.AdminAiProviderModels;
import cn.bugstack.ai.domain.aiprovider.adapter.port.IAiOutboundUrlValidatorPort;
import cn.bugstack.ai.domain.aiprovider.adapter.port.IAiProviderSyncPort;
import cn.bugstack.ai.domain.aiprovider.adapter.port.IAiSecretCipherPort;
import cn.bugstack.ai.domain.aiprovider.adapter.repository.IAiProviderRepository;
import cn.bugstack.ai.domain.aiprovider.model.aggregate.AiProviderAggregate;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderKeyEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderModelEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRouteTargetEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRoutingPolicyEntity;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiCapability;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiHealthState;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiKeyRuntimeHealthVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiKeyStatus;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiModelDiscoveryCommandVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiModelDiscoveryResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiModelSource;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiPlaygroundRequestVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiPlaygroundResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProtocol;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderCompatOptionsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderEndpointPathsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderPresetVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderProbeCommandVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderProbeResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderStatus;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiResetHealthResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRoutingObservabilityVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRoutingStrategy;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRuntimeHealthSnapshotVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiSyncAckVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiSyncSnapshotVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiSyncStatus;
import cn.bugstack.ai.domain.aiprovider.service.IAiProviderDomainService;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Supplier;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * 平台管理员 AI 供应商、多加密 Key 池、持久模型目录与按能力槽位路由控制面用例实现。
 * 严格遵循短事务（TransactionTemplate）写 MySQL 与 sys_audit、零事务上下文执行 Python 热同步、模型发现、演练、观测与在线探活；
 * 绝不在任何日志、审计明细或返回值中输出明文 API Key、提示词或下游响应正文。
 */
@Service
public class AdminAiProviderCaseImpl implements IAdminAiProviderCase {

    private static final Logger log = LoggerFactory.getLogger(AdminAiProviderCaseImpl.class);
    private static final int MAX_TARGETS_PER_CAPABILITY = 20;
    private static final int MAX_BATCH_KEYS = 50;
    private static final int MAX_CATALOG_MODELS = 500;
    private static final int MAX_PLAYGROUND_TEXT_LEN = 4000;
    private static final int MAX_PLAYGROUND_DOCS = 20;
    private static final int MAX_PLAYGROUND_DOC_LEN = 2000;
    private static final int MAX_PLAYGROUND_IMAGE_BASE64_LEN = 2_800_000;
    private static final int MAX_AUDIT_MASKS_PREVIEW = 8;

    private final IAccessService accessService;
    private final IAiProviderDomainService domainService;
    private final IAiProviderRepository repository;
    private final IAiSecretCipherPort secretCipher;
    private final IAiOutboundUrlValidatorPort urlValidator;
    private final IAiProviderSyncPort syncPort;
    private final PlatformTransactionManager transactionManager;
    private final Clock clock;

    @Autowired
    public AdminAiProviderCaseImpl(
        IAccessService accessService,
        IAiProviderDomainService domainService,
        IAiProviderRepository repository,
        IAiSecretCipherPort secretCipher,
        IAiOutboundUrlValidatorPort urlValidator,
        IAiProviderSyncPort syncPort,
        @Nullable PlatformTransactionManager transactionManager,
        @Nullable Clock clock
    ) {
        this.accessService = accessService;
        this.domainService = domainService;
        this.repository = repository;
        this.secretCipher = secretCipher;
        this.urlValidator = urlValidator;
        this.syncPort = syncPort;
        this.transactionManager = transactionManager;
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    @Override
    public List<AiProviderPresetVO> presets(String actor) {
        accessService.requireAdmin(actor);
        return domainService.presets();
    }

    @Override
    public AdminAiProviderModels.ProviderListView listProviders(String actor) {
        accessService.requireAdmin(actor);
        List<AiProviderAggregate> providers = repository.findAllProvidersWithKeys();
        long dbRevision = repository.currentRevision();
        AdminAiProviderModels.HealthMergeContext health = resolveAndAutoResyncHealth(dbRevision);

        List<AdminAiProviderModels.ProviderView> items = providers
            .stream()
            .map(provider -> toProviderView(provider, health.keyHealthById()))
            .toList();
        return new AdminAiProviderModels.ProviderListView(dbRevision, health.syncStatus(), health.pythonRevision(), items);
    }

    @Override
    public AdminAiProviderModels.ProviderMutationResult createProvider(String actor, AdminAiProviderModels.CreateProviderCommand cmd) {
        accessService.requireAdmin(actor);
        require(cmd != null, ResponseCode.ILLEGAL_PARAMETER);

        String name = domainService.normalizeProviderName(cmd.name());
        String presetCode = domainService.normalizePresetCode(cmd.presetCode());
        AiProtocol protocol = AiProtocol.fromCodeOrDefault(cmd.protocol(), AiProtocol.OPENAI_COMPAT);
        String baseUrl = domainService.validateUrlShape(cmd.baseUrl(), true);
        urlValidator.validateBaseUrl(baseUrl);
        String egressProxyUrl = domainService.validateUrlShape(cmd.egressProxyUrl(), false);
        urlValidator.validateOptionalProxyUrl(egressProxyUrl);
        int connectTimeoutMs = domainService.normalizeConnectTimeoutMs(cmd.connectTimeoutMs());
        int readTimeoutMs = domainService.normalizeReadTimeoutMs(cmd.readTimeoutMs());
        AiProviderStatus status = AiProviderStatus.fromCodeOrDefault(cmd.status(), AiProviderStatus.ENABLED);
        String remark = domainService.normalizeRemark(cmd.remark());
        Map<String, String> extraHeaders = domainService.normalizeExtraHeaders(cmd.extraHeaders());
        AiProviderEndpointPathsVO endpointPaths = domainService.normalizeEndpointPaths(cmd.endpointPaths());
        AiProviderCompatOptionsVO compatOptions = domainService.normalizeCompatOptions(cmd.compatOptions());

        boolean hasInitialKey = cmd.initialApiKey() != null && !cmd.initialApiKey().isBlank();
        String initialKeyLabel = hasInitialKey ? domainService.normalizeKeyLabel(cmd.initialKeyLabel(), "主账号") : null;
        int initialKeyWeight = hasInitialKey ? domainService.normalizeWeight(cmd.initialKeyWeight()) : 100;
        String initialKeyMask = null;
        String initialCiphertext = null;
        if (hasInitialKey) {
            String plainKey = domainService.normalizePlainApiKey(cmd.initialApiKey());
            initialKeyMask = domainService.maskApiKey(plainKey);
            initialCiphertext = secretCipher.encrypt(plainKey);
        }

        Instant now = now();
        String providerId = UUID.randomUUID().toString();
        String keyId = hasInitialKey ? UUID.randomUUID().toString() : null;
        String finalKeyMask = initialKeyMask;
        String finalCiphertext = initialCiphertext;

        PersistedProvider persisted = inShortTransaction(() -> {
            if (repository.existsProviderByNameExcluding(name, null)) {
                throw new AppException(ResponseCode.STATE_CONFLICT.getCode(), "已存在同名 AI 供应商");
            }
            List<AiProviderKeyEntity> keys = new ArrayList<>();
            AiProviderKeyEntity initialKey = null;
            if (hasInitialKey) {
                initialKey = new AiProviderKeyEntity(
                    keyId,
                    providerId,
                    initialKeyLabel,
                    finalCiphertext,
                    finalKeyMask,
                    initialKeyWeight,
                    AiKeyStatus.ACTIVE,
                    null,
                    null,
                    null,
                    "",
                    null,
                    now,
                    now
                );
                keys.add(initialKey);
            }
            AiProviderAggregate aggregate = new AiProviderAggregate(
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
                extraHeaders,
                endpointPaths,
                compatOptions,
                null,
                now,
                now,
                keys,
                List.of()
            );
            // 固定写表序：ai_provider -> ai_provider_key -> ai_routing_policy -> sys_audit
            repository.insertProvider(aggregate);
            if (initialKey != null) {
                repository.insertKey(initialKey);
            }
            long revision = repository.bumpGlobalRevision(now);
            String detail =
                "新增 AI 供应商 providerId=" + providerId + " name=" + name + (finalKeyMask != null ? " keyId=" + keyId + " keyMask=" + finalKeyMask : "");
            accessService.audit(actor, "AI_PROVIDER_CREATED", providerId, null, detail);
            return new PersistedProvider(aggregate, revision);
        });

        SyncOutcome syncOutcome = pushSnapshotBestEffort(persisted.revision());
        return new AdminAiProviderModels.ProviderMutationResult(toProviderView(persisted.provider(), Map.of()), persisted.revision(), syncOutcome.status());
    }

    @Override
    public AdminAiProviderModels.ProviderMutationResult updateProvider(String actor, String providerId, AdminAiProviderModels.UpdateProviderCommand cmd) {
        accessService.requireAdmin(actor);
        require(providerId != null && !providerId.isBlank() && cmd != null, ResponseCode.ILLEGAL_PARAMETER);

        String name = domainService.normalizeProviderName(cmd.name());
        String presetCode = domainService.normalizePresetCode(cmd.presetCode());
        AiProtocol protocol = AiProtocol.fromCodeOrDefault(cmd.protocol(), AiProtocol.OPENAI_COMPAT);
        String baseUrl = domainService.validateUrlShape(cmd.baseUrl(), true);
        urlValidator.validateBaseUrl(baseUrl);
        String egressProxyUrl = domainService.validateUrlShape(cmd.egressProxyUrl(), false);
        urlValidator.validateOptionalProxyUrl(egressProxyUrl);
        int connectTimeoutMs = domainService.normalizeConnectTimeoutMs(cmd.connectTimeoutMs());
        int readTimeoutMs = domainService.normalizeReadTimeoutMs(cmd.readTimeoutMs());
        AiProviderStatus status = AiProviderStatus.fromCodeOrDefault(cmd.status(), AiProviderStatus.ENABLED);
        String remark = domainService.normalizeRemark(cmd.remark());
        Instant now = now();

        PersistedProvider persisted = inShortTransaction(() -> {
            AiProviderAggregate existing = repository.findProviderWithKeys(providerId);
            require(existing != null, ResponseCode.NOT_FOUND);
            if (repository.existsProviderByNameExcluding(name, providerId)) {
                throw new AppException(ResponseCode.STATE_CONFLICT.getCode(), "已存在同名 AI 供应商");
            }
            Map<String, String> extraHeaders = cmd.extraHeaders() == null ? existing.extraHeaders() : domainService.normalizeExtraHeaders(cmd.extraHeaders());
            AiProviderEndpointPathsVO endpointPaths =
                cmd.endpointPaths() == null ? existing.endpointPaths() : domainService.normalizeEndpointPaths(cmd.endpointPaths());
            AiProviderCompatOptionsVO compatOptions =
                cmd.compatOptions() == null ? existing.compatOptions() : domainService.normalizeCompatOptions(cmd.compatOptions());
            // 更新供应商基础信息时严格保持原有加密 API Key 池与持久模型目录不变。
            AiProviderAggregate updated = new AiProviderAggregate(
                existing.providerId(),
                name,
                presetCode,
                protocol,
                baseUrl,
                egressProxyUrl,
                connectTimeoutMs,
                readTimeoutMs,
                status,
                remark,
                extraHeaders,
                endpointPaths,
                compatOptions,
                existing.modelsSyncedAt(),
                existing.createdAt(),
                now,
                existing.keys(),
                existing.models()
            );
            require(repository.updateProvider(updated), ResponseCode.NOT_FOUND);
            long revision = repository.bumpGlobalRevision(now);
            accessService.audit(
                actor,
                "AI_PROVIDER_UPDATED",
                providerId,
                null,
                "更新 AI 供应商 providerId=" + providerId + " name=" + name + " status=" + status.name() + " revision=" + revision
            );
            return new PersistedProvider(updated, revision);
        });

        SyncOutcome syncOutcome = pushSnapshotBestEffort(persisted.revision());
        return new AdminAiProviderModels.ProviderMutationResult(toProviderView(persisted.provider(), Map.of()), persisted.revision(), syncOutcome.status());
    }

    @Override
    public AdminAiProviderModels.SyncResult deleteProvider(String actor, String providerId) {
        accessService.requireAdmin(actor);
        require(providerId != null && !providerId.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        Instant now = now();

        long revision = inShortTransaction(() -> {
            AiProviderAggregate existing = repository.findProviderWithKeys(providerId);
            require(existing != null, ResponseCode.NOT_FOUND);
            // 删除保护：若存在已启用的路由目标引用该供应商，拒绝删除避免出现悬空路由。
            if (repository.countEnabledRouteTargetsByProvider(providerId) > 0) {
                throw new AppException(ResponseCode.STATE_CONFLICT.getCode(), "该供应商仍被已启用的能力路由目标引用，请先解除或停用关联路由");
            }
            repository.deleteDisabledRouteTargetsByProvider(providerId);
            repository.deleteKeysByProviderId(providerId);
            repository.deleteModelsByProviderId(providerId);
            require(repository.deleteProvider(providerId), ResponseCode.NOT_FOUND);
            long nextRevision = repository.bumpGlobalRevision(now);
            accessService.audit(
                actor,
                "AI_PROVIDER_DELETED",
                providerId,
                null,
                "删除 AI 供应商 providerId=" + providerId + " name=" + existing.name() + " revision=" + nextRevision
            );
            return nextRevision;
        });

        SyncOutcome syncOutcome = pushSnapshotBestEffort(revision);
        String msg = switch (syncOutcome.status()) {
            case SYNCED -> "已删除并同步";
            case SKIPPED -> "已删除（当前未启用 Python 同步通道）";
            case DEGRADED -> "已删除（数据面暂不可达，待自动补推）";
        };
        return new AdminAiProviderModels.SyncResult(revision, syncOutcome.status(), syncOutcome.pythonRevision(), msg);
    }

    @Override
    public AdminAiProviderModels.KeyMutationResult createKey(String actor, String providerId, AdminAiProviderModels.CreateKeyCommand cmd) {
        accessService.requireAdmin(actor);
        require(providerId != null && !providerId.isBlank() && cmd != null, ResponseCode.ILLEGAL_PARAMETER);

        String plainKey = domainService.normalizePlainApiKey(cmd.apiKey());
        String keyMask = domainService.maskApiKey(plainKey);
        String ciphertext = secretCipher.encrypt(plainKey);
        String label = domainService.normalizeKeyLabel(cmd.label(), "备用密钥");
        int weight = domainService.normalizeWeight(cmd.weight());
        AiKeyStatus status = AiKeyStatus.fromCodeOrDefault(cmd.status(), AiKeyStatus.ACTIVE);
        Instant now = now();
        String keyId = UUID.randomUUID().toString();

        PersistedKey persisted = inShortTransaction(() -> {
            AiProviderAggregate provider = repository.findProviderWithKeys(providerId);
            require(provider != null, ResponseCode.NOT_FOUND);
            AiProviderKeyEntity entity = new AiProviderKeyEntity(
                keyId,
                providerId,
                label,
                ciphertext,
                keyMask,
                weight,
                status,
                null,
                null,
                null,
                "",
                null,
                now,
                now
            );
            repository.insertKey(entity);
            long revision = repository.bumpGlobalRevision(now);
            accessService.audit(
                actor,
                "AI_PROVIDER_KEY_CREATED",
                keyId,
                null,
                "新增 API Key providerId=" + providerId + " keyId=" + keyId + " keyMask=" + keyMask + " revision=" + revision
            );
            return new PersistedKey(entity, revision, false);
        });

        SyncOutcome syncOutcome = pushSnapshotBestEffort(persisted.key().providerId(), persisted.revision());
        return new AdminAiProviderModels.KeyMutationResult(
            new AdminAiProviderModels.ProviderKeyView(persisted.key(), AiKeyRuntimeHealthVO.unknown(providerId, keyId)),
            persisted.revision(),
            syncOutcome.status()
        );
    }

    @Override
    public AdminAiProviderModels.BatchCreateKeysResult batchCreateKeys(String actor, String providerId, List<AdminAiProviderModels.CreateKeyCommand> items) {
        accessService.requireAdmin(actor);
        require(providerId != null && !providerId.isBlank() && items != null, ResponseCode.ILLEGAL_PARAMETER);
        require(!items.isEmpty() && items.size() <= MAX_BATCH_KEYS, ResponseCode.ILLEGAL_PARAMETER);

        Instant now = now();
        Set<String> seenPlainKeys = new HashSet<>(items.size());
        List<AiProviderKeyEntity> prepared = new ArrayList<>(items.size());
        int skippedCount = 0;

        for (AdminAiProviderModels.CreateKeyCommand item : items) {
            require(item != null, ResponseCode.ILLEGAL_PARAMETER);
            String plainKey = domainService.normalizePlainApiKey(item.apiKey());
            if (!seenPlainKeys.add(plainKey)) {
                skippedCount++;
                continue;
            }
            String label = domainService.normalizeKeyLabel(item.label(), "批量密钥-" + (prepared.size() + 1));
            int weight = domainService.normalizeWeight(item.weight());
            AiKeyStatus status = AiKeyStatus.fromCodeOrDefault(item.status(), AiKeyStatus.ACTIVE);
            String keyMask = domainService.maskApiKey(plainKey);
            String ciphertext = secretCipher.encrypt(plainKey);
            prepared.add(
                new AiProviderKeyEntity(
                    UUID.randomUUID().toString(),
                    providerId.trim(),
                    label,
                    ciphertext,
                    keyMask,
                    weight,
                    status,
                    null,
                    null,
                    null,
                    "",
                    null,
                    now,
                    now
                )
            );
        }

        int finalSkippedCount = skippedCount;
        String trimmedProviderId = providerId.trim();
        PersistedBatchKeys persisted = inShortTransaction(() -> {
            AiProviderAggregate provider = repository.findProviderWithKeys(trimmedProviderId);
            require(provider != null, ResponseCode.NOT_FOUND);
            for (AiProviderKeyEntity entity : prepared) {
                repository.insertKey(entity);
            }
            long revision = repository.bumpGlobalRevision(now);
            List<String> maskSample = prepared.stream().limit(MAX_AUDIT_MASKS_PREVIEW).map(AiProviderKeyEntity::keyMask).toList();
            // 审计日志仅记录计数与脱敏掩码样本，严禁出现明文 API Key。
            String detail =
                "批量导入 API Key providerId=" +
                trimmedProviderId +
                " created=" +
                prepared.size() +
                " skipped=" +
                finalSkippedCount +
                " masks=" +
                String.join(",", maskSample) +
                " revision=" +
                revision;
            accessService.audit(actor, "AI_PROVIDER_KEYS_BATCH_CREATED", trimmedProviderId, null, detail);
            return new PersistedBatchKeys(prepared, revision);
        });

        SyncOutcome syncOutcome = pushSnapshotBestEffort(persisted.revision());
        List<AdminAiProviderModels.ProviderKeyView> keyViews = persisted
            .keys()
            .stream()
            .map(k -> new AdminAiProviderModels.ProviderKeyView(k, AiKeyRuntimeHealthVO.unknown(trimmedProviderId, k.keyId())))
            .toList();
        return new AdminAiProviderModels.BatchCreateKeysResult(keyViews.size(), finalSkippedCount, keyViews, persisted.revision(), syncOutcome.status());
    }

    @Override
    public AdminAiProviderModels.KeyMutationResult updateKey(String actor, String providerId, String keyId, AdminAiProviderModels.UpdateKeyCommand cmd) {
        accessService.requireAdmin(actor);
        require(providerId != null && !providerId.isBlank() && keyId != null && !keyId.isBlank() && cmd != null, ResponseCode.ILLEGAL_PARAMETER);

        boolean rotated = cmd.apiKey() != null && !cmd.apiKey().isBlank();
        String newMask = null;
        String newCiphertext = null;
        if (rotated) {
            String plainKey = domainService.normalizePlainApiKey(cmd.apiKey());
            newMask = domainService.maskApiKey(plainKey);
            newCiphertext = secretCipher.encrypt(plainKey);
        }
        String finalNewMask = newMask;
        String finalNewCiphertext = newCiphertext;
        Instant now = now();

        PersistedKey persisted = inShortTransaction(() -> {
            AiProviderAggregate provider = repository.findProviderWithKeys(providerId);
            require(provider != null, ResponseCode.NOT_FOUND);
            AiProviderKeyEntity existing = repository.findKeyById(providerId, keyId);
            require(existing != null, ResponseCode.NOT_FOUND);

            String label = cmd.label() == null || cmd.label().isBlank() ? existing.label() : domainService.normalizeKeyLabel(cmd.label(), existing.label());
            int weight = cmd.weight() == null ? existing.weight() : domainService.normalizeWeight(cmd.weight());
            AiKeyStatus requestedStatus =
                cmd.status() == null || cmd.status().isBlank() ? existing.status() : AiKeyStatus.fromCodeOrDefault(cmd.status(), existing.status());
            // 轮换新密钥时，除非管理员显式禁用，自动将 EXHAUSTED 复位为 ACTIVE 并触发数据面冷却清零。
            AiKeyStatus effectiveStatus = rotated && requestedStatus == AiKeyStatus.EXHAUSTED ? AiKeyStatus.ACTIVE : requestedStatus;
            boolean shouldResetRuntime = rotated || (existing.status() == AiKeyStatus.EXHAUSTED && effectiveStatus == AiKeyStatus.ACTIVE);

            AiProviderKeyEntity updated = new AiProviderKeyEntity(
                existing.keyId(),
                existing.providerId(),
                label,
                rotated ? finalNewCiphertext : existing.apiKeyCiphertext(),
                rotated ? finalNewMask : existing.keyMask(),
                weight,
                effectiveStatus,
                existing.lastProbeOk(),
                existing.lastProbeHttpStatus(),
                existing.lastProbeLatencyMs(),
                existing.lastProbeError(),
                existing.lastProbeAt(),
                existing.createdAt(),
                now
            );
            require(repository.updateKey(updated), ResponseCode.NOT_FOUND);
            long revision = repository.bumpGlobalRevision(now);
            String action = rotated ? "AI_PROVIDER_KEY_ROTATED" : "AI_PROVIDER_KEY_UPDATED";
            accessService.audit(
                actor,
                action,
                keyId,
                null,
                (rotated ? "轮换" : "更新") +
                    " API Key providerId=" +
                    providerId +
                    " keyId=" +
                    keyId +
                    " keyMask=" +
                    updated.keyMask() +
                    " status=" +
                    updated.status().name() +
                    " revision=" +
                    revision
            );
            return new PersistedKey(updated, revision, shouldResetRuntime);
        });

        SyncOutcome syncOutcome = pushSnapshotBestEffort(persisted.revision());
        if (persisted.shouldResetRuntime() && syncPort.isConfigured()) {
            try {
                syncPort.resetHealth("", providerId, keyId);
            } catch (RuntimeException e) {
                log.warn("ai_key_rotate_reset_health_degraded providerId={} keyId={} diagnostic={}", providerId, keyId, FailureDiagnostics.describe(e));
            }
        }
        return new AdminAiProviderModels.KeyMutationResult(
            new AdminAiProviderModels.ProviderKeyView(persisted.key(), AiKeyRuntimeHealthVO.unknown(providerId, keyId)),
            persisted.revision(),
            syncOutcome.status()
        );
    }

    @Override
    public AdminAiProviderModels.SyncResult deleteKey(String actor, String providerId, String keyId) {
        accessService.requireAdmin(actor);
        require(providerId != null && !providerId.isBlank() && keyId != null && !keyId.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        Instant now = now();

        long revision = inShortTransaction(() -> {
            AiProviderKeyEntity existing = repository.findKeyById(providerId, keyId);
            require(existing != null, ResponseCode.NOT_FOUND);
            require(repository.deleteKey(providerId, keyId), ResponseCode.NOT_FOUND);
            long nextRevision = repository.bumpGlobalRevision(now);
            accessService.audit(
                actor,
                "AI_PROVIDER_KEY_DELETED",
                keyId,
                null,
                "删除 API Key providerId=" + providerId + " keyId=" + keyId + " keyMask=" + existing.keyMask() + " revision=" + nextRevision
            );
            return nextRevision;
        });

        SyncOutcome syncOutcome = pushSnapshotBestEffort(revision);
        String msg = syncOutcome.status() == AiSyncStatus.SYNCED ? "密钥已删除并同步" : "密钥已删除（待同步）";
        return new AdminAiProviderModels.SyncResult(revision, syncOutcome.status(), syncOutcome.pythonRevision(), msg);
    }

    @Override
    public AiProviderProbeResultVO probe(String actor, AdminAiProviderModels.ProbeCommand cmd) {
        accessService.requireAdmin(actor);
        require(cmd != null, ResponseCode.ILLEGAL_PARAMETER);

        AiCapability capability = AiCapability.fromCode(cmd.capability());
        int timeoutMs = domainService.normalizeProbeTimeoutMs(cmd.timeoutMs());
        Integer dimensions = domainService.normalizeDimensions(capability, cmd.dimensions());
        boolean hasProviderId = cmd.providerId() != null && !cmd.providerId().isBlank();
        boolean hasKeyId = cmd.keyId() != null && !cmd.keyId().isBlank();

        AiProtocol protocol;
        String baseUrl;
        String egressProxyUrl;
        String plainApiKey;
        String model;
        Map<String, String> extraHeaders;
        AiProviderEndpointPathsVO endpointPaths;
        AiProviderCompatOptionsVO compatOptions;
        String savedProviderId = null;
        String savedKeyId = null;

        if (hasProviderId && hasKeyId) {
            AiProviderAggregate provider = repository.findProviderWithKeys(cmd.providerId().trim());
            require(provider != null, ResponseCode.NOT_FOUND);
            AiProviderKeyEntity key = provider.keyById(cmd.keyId().trim());
            require(key != null && key.hasKey(), ResponseCode.NOT_FOUND);
            protocol = provider.protocol();
            baseUrl = domainService.validateUrlShape(provider.baseUrl(), true);
            urlValidator.validateBaseUrl(baseUrl);
            egressProxyUrl = domainService.validateUrlShape(provider.egressProxyUrl(), false);
            urlValidator.validateOptionalProxyUrl(egressProxyUrl);
            plainApiKey = secretCipher.decrypt(key.apiKeyCiphertext());
            model = resolveProbeModel(capability, provider, cmd.model());
            extraHeaders = cmd.extraHeaders() != null ? domainService.normalizeExtraHeaders(cmd.extraHeaders()) : provider.extraHeaders();
            endpointPaths = cmd.endpointPaths() != null ? domainService.normalizeEndpointPaths(cmd.endpointPaths()) : provider.endpointPaths();
            compatOptions = cmd.compatOptions() != null ? domainService.normalizeCompatOptions(cmd.compatOptions()) : provider.compatOptions();
            savedProviderId = provider.providerId();
            savedKeyId = key.keyId();
        } else {
            AiProviderAggregate savedProvider = hasProviderId ? repository.findProviderWithKeys(cmd.providerId().trim()) : null;
            if (hasProviderId && savedProvider == null) {
                throw new AppException(ResponseCode.NOT_FOUND);
            }
            protocol =
                cmd.protocol() != null && !cmd.protocol().isBlank()
                    ? AiProtocol.fromCodeOrDefault(cmd.protocol(), AiProtocol.OPENAI_COMPAT)
                    : savedProvider != null
                      ? savedProvider.protocol()
                      : AiProtocol.OPENAI_COMPAT;
            String rawBaseUrl = cmd.baseUrl() != null && !cmd.baseUrl().isBlank() ? cmd.baseUrl() : savedProvider != null ? savedProvider.baseUrl() : "";
            baseUrl = domainService.validateUrlShape(rawBaseUrl, true);
            urlValidator.validateBaseUrl(baseUrl);
            String rawProxy =
                cmd.egressProxyUrl() != null && !cmd.egressProxyUrl().isBlank()
                    ? cmd.egressProxyUrl()
                    : savedProvider != null
                      ? savedProvider.egressProxyUrl()
                      : "";
            egressProxyUrl = domainService.validateUrlShape(rawProxy, false);
            urlValidator.validateOptionalProxyUrl(egressProxyUrl);
            plainApiKey = domainService.normalizePlainApiKey(cmd.apiKey());
            model = domainService.normalizeModelName(cmd.model());
            extraHeaders =
                cmd.extraHeaders() != null
                    ? domainService.normalizeExtraHeaders(cmd.extraHeaders())
                    : savedProvider != null
                      ? savedProvider.extraHeaders()
                      : Map.of();
            endpointPaths =
                cmd.endpointPaths() != null
                    ? domainService.normalizeEndpointPaths(cmd.endpointPaths())
                    : savedProvider != null
                      ? savedProvider.endpointPaths()
                      : AiProviderEndpointPathsVO.empty();
            compatOptions =
                cmd.compatOptions() != null
                    ? domainService.normalizeCompatOptions(cmd.compatOptions())
                    : savedProvider != null
                      ? savedProvider.compatOptions()
                      : AiProviderCompatOptionsVO.defaults();
        }

        if (!syncPort.isConfigured()) {
            return new AiProviderProbeResultVO(false, null, null, 0, null, "SYNC_UNCONFIGURED", "未配置 Python AI 服务连接密钥，无法执行探活");
        }

        // 零事务上下文执行远程探活，绝不持数据库行锁等待上游网络响应。
        AiProviderProbeResultVO result;
        try {
            result = syncPort.probe(
                new AiProviderProbeCommandVO(
                    capability,
                    protocol,
                    baseUrl,
                    egressProxyUrl,
                    plainApiKey,
                    model,
                    dimensions,
                    extraHeaders,
                    endpointPaths,
                    compatOptions,
                    timeoutMs
                )
            );
        } catch (RuntimeException e) {
            log.warn("ai_provider_probe_failed capability={} diagnostic={}", capability.name(), FailureDiagnostics.describe(e));
            result = new AiProviderProbeResultVO(false, null, null, 0, null, "GATEWAY_UNAVAILABLE", "Python AI 服务暂不可达，请稍后重试");
        }

        if (savedProviderId != null && savedKeyId != null) {
            final String pId = savedProviderId;
            final String kId = savedKeyId;
            final AiProviderProbeResultVO finalResult = result;
            final Instant probedAt = now();
            inShortTransaction(() -> {
                Integer latency = finalResult.ttftMs() != null ? finalResult.ttftMs() : finalResult.totalMs();
                String err = finalResult.ok()
                    ? ""
                    : finalResult.errorCategory().isEmpty()
                      ? finalResult.safeMessage()
                      : finalResult.errorCategory() + ": " + finalResult.safeMessage();
                repository.updateKeyProbeResult(pId, kId, finalResult.ok(), finalResult.httpStatus(), latency, err, probedAt);
                return null;
            });
        }
        return result;
    }

    @Override
    public AdminAiProviderModels.ModelDiscoveryResult discoverModels(String actor, AdminAiProviderModels.DiscoverModelsCommand cmd) {
        accessService.requireAdmin(actor);
        require(cmd != null, ResponseCode.ILLEGAL_PARAMETER);

        int timeoutMs = domainService.normalizeDiscoverTimeoutMs(cmd.timeoutMs());
        boolean hasProviderId = cmd.providerId() != null && !cmd.providerId().isBlank();

        AiProviderAggregate savedProvider = null;
        AiProtocol protocol;
        String baseUrl;
        String egressProxyUrl;
        String plainApiKey;
        Map<String, String> extraHeaders;
        AiProviderEndpointPathsVO endpointPaths;

        if (hasProviderId) {
            savedProvider = repository.findProviderWithKeys(cmd.providerId().trim());
            require(savedProvider != null, ResponseCode.NOT_FOUND);
            protocol = savedProvider.protocol();
            baseUrl = domainService.validateUrlShape(savedProvider.baseUrl(), true);
            urlValidator.validateBaseUrl(baseUrl);
            egressProxyUrl = domainService.validateUrlShape(savedProvider.egressProxyUrl(), false);
            urlValidator.validateOptionalProxyUrl(egressProxyUrl);
            extraHeaders = cmd.extraHeaders() != null ? domainService.normalizeExtraHeaders(cmd.extraHeaders()) : savedProvider.extraHeaders();
            endpointPaths = cmd.endpointPaths() != null ? domainService.normalizeEndpointPaths(cmd.endpointPaths()) : savedProvider.endpointPaths();

            if (cmd.keyId() != null && !cmd.keyId().isBlank()) {
                AiProviderKeyEntity key = savedProvider.keyById(cmd.keyId().trim());
                require(key != null && key.hasKey(), ResponseCode.NOT_FOUND);
                plainApiKey = secretCipher.decrypt(key.apiKeyCiphertext());
            } else if (cmd.apiKey() != null && !cmd.apiKey().isBlank()) {
                plainApiKey = domainService.normalizePlainApiKey(cmd.apiKey());
            } else {
                AiProviderKeyEntity activeKey = savedProvider.firstActiveKey();
                if (activeKey == null) {
                    throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "该供应商尚无可用 ACTIVE 密钥，请先添加或启用密钥");
                }
                plainApiKey = secretCipher.decrypt(activeKey.apiKeyCiphertext());
            }
        } else {
            protocol = AiProtocol.fromCodeOrDefault(cmd.protocol(), AiProtocol.OPENAI_COMPAT);
            baseUrl = domainService.validateUrlShape(cmd.baseUrl(), true);
            urlValidator.validateBaseUrl(baseUrl);
            egressProxyUrl = domainService.validateUrlShape(cmd.egressProxyUrl(), false);
            urlValidator.validateOptionalProxyUrl(egressProxyUrl);
            plainApiKey = domainService.normalizePlainApiKey(cmd.apiKey());
            extraHeaders = domainService.normalizeExtraHeaders(cmd.extraHeaders());
            endpointPaths = domainService.normalizeEndpointPaths(cmd.endpointPaths());
        }

        if (!syncPort.isConfigured()) {
            return new AdminAiProviderModels.ModelDiscoveryResult(
                false,
                null,
                0,
                "SYNC_UNCONFIGURED",
                "未配置 Python AI 服务连接密钥，无法拉取上游模型目录",
                false,
                savedProvider == null ? null : savedProvider.modelsSyncedAt(),
                savedProvider == null ? List.of() : savedProvider.models()
            );
        }

        // 零事务上下文调用 Python 上游模型发现端点，绝不持有数据库行锁。
        AiModelDiscoveryResultVO remote;
        try {
            remote = syncPort.discoverModels(
                new AiModelDiscoveryCommandVO(protocol, baseUrl, egressProxyUrl, plainApiKey, extraHeaders, endpointPaths, timeoutMs)
            );
        } catch (RuntimeException e) {
            log.warn("ai_provider_discover_models_failed diagnostic={}", FailureDiagnostics.describe(e));
            return new AdminAiProviderModels.ModelDiscoveryResult(
                false,
                null,
                0,
                "GATEWAY_UNAVAILABLE",
                "Python AI 服务暂不可达，请稍后重试",
                false,
                savedProvider == null ? null : savedProvider.modelsSyncedAt(),
                savedProvider == null ? List.of() : savedProvider.models()
            );
        }

        if (!remote.ok()) {
            return new AdminAiProviderModels.ModelDiscoveryResult(
                false,
                remote.httpStatus(),
                remote.totalMs(),
                remote.errorCategory(),
                remote.safeMessage(),
                false,
                savedProvider == null ? null : savedProvider.modelsSyncedAt(),
                savedProvider == null ? List.of() : savedProvider.models()
            );
        }

        // 草稿模式或仅预览拉取模式（persist=false）：绝不写数据库或审计日志，仅返回上游实时模型清单供管理员按需勾选。
        if (savedProvider == null || Boolean.FALSE.equals(cmd.persist())) {
            List<AiProviderModelEntity> transientModels = toTransientDiscoveredModels(remote.models());
            return new AdminAiProviderModels.ModelDiscoveryResult(
                true,
                remote.httpStatus(),
                remote.totalMs(),
                "",
                remote.safeMessage(),
                false,
                savedProvider == null ? null : savedProvider.modelsSyncedAt(),
                transientModels
            );
        }

        // 已保存供应商模式：短事务内合并持久化目录，严格保留 manualOverride=true 覆写与 source=MANUAL 条目。
        final String providerId = savedProvider.providerId();
        final Instant syncedAt = now();
        List<AiProviderModelEntity> persistedModels = inShortTransaction(() -> {
            List<AiProviderModelEntity> existingList = repository.findModelsByProviderId(providerId);
            Map<String, AiProviderModelEntity> existingByModelId = new LinkedHashMap<>();
            for (AiProviderModelEntity item : existingList) {
                existingByModelId.put(item.modelId(), item);
            }

            Map<String, AiProviderModelEntity> mergedByModelId = new LinkedHashMap<>();
            for (AiModelDiscoveryResultVO.DiscoveredModel discovered : remote.models()) {
                if (discovered == null || discovered.modelId() == null || discovered.modelId().isBlank()) {
                    continue;
                }
                if (mergedByModelId.size() >= MAX_CATALOG_MODELS) {
                    break;
                }
                String modelId = safeNormalizeDiscoveredModelId(discovered.modelId());
                if (modelId == null || mergedByModelId.containsKey(modelId)) {
                    continue;
                }
                List<String> caps = safeNormalizeDiscoveredCapabilities(discovered.capabilities());
                Integer dims = safeNormalizeDiscoveredDimensions(discovered.suggestedDimensions());
                Integer ctxLen = safeNormalizeDiscoveredContextLength(discovered.contextLength());
                String displayName = safeNormalizeDiscoveredDisplayName(discovered.displayName(), modelId);

                AiProviderModelEntity prev = existingByModelId.get(modelId);
                if (prev != null && (prev.manualOverride() || prev.source() == AiModelSource.MANUAL)) {
                    // 保留管理员手工覆写的名称、能力标签、建议维度、来源与启用态。
                    mergedByModelId.put(
                        modelId,
                        new AiProviderModelEntity(
                            prev.id(),
                            providerId,
                            modelId,
                            prev.displayName(),
                            prev.capabilities(),
                            prev.suggestedDimensions(),
                            prev.contextLength() != null ? prev.contextLength() : ctxLen,
                            prev.source(),
                            prev.manualOverride(),
                            prev.enabled(),
                            prev.createdAt(),
                            syncedAt
                        )
                    );
                } else if (prev != null) {
                    // 已发现的非覆写模型刷新分类与上下文元数据，同时保留管理员调整过的启用开关。
                    mergedByModelId.put(
                        modelId,
                        new AiProviderModelEntity(
                            prev.id(),
                            providerId,
                            modelId,
                            displayName,
                            caps,
                            dims,
                            ctxLen,
                            AiModelSource.DISCOVERED,
                            false,
                            prev.enabled(),
                            prev.createdAt(),
                            syncedAt
                        )
                    );
                } else {
                    mergedByModelId.put(
                        modelId,
                        new AiProviderModelEntity(
                            UUID.randomUUID().toString(),
                            providerId,
                            modelId,
                            displayName,
                            caps,
                            dims,
                            ctxLen,
                            AiModelSource.DISCOVERED,
                            false,
                            true,
                            syncedAt,
                            syncedAt
                        )
                    );
                }
            }

            // 保留所有不在本次发现结果中的手工维护模型（source=MANUAL），防止被刷新覆盖丢失。
            for (AiProviderModelEntity prev : existingList) {
                if (prev.source() == AiModelSource.MANUAL && !mergedByModelId.containsKey(prev.modelId())) {
                    mergedByModelId.put(prev.modelId(), prev);
                }
            }

            List<AiProviderModelEntity> mergedList = List.copyOf(mergedByModelId.values());
            repository.replaceProviderModels(providerId, mergedList, syncedAt, true);
            long enabledCount = mergedList.stream().filter(AiProviderModelEntity::enabled).count();
            accessService.audit(
                actor,
                "AI_PROVIDER_MODELS_SYNCED",
                providerId,
                null,
                "拉取并合并模型目录 providerId=" +
                    providerId +
                    " discovered=" +
                    remote.models().size() +
                    " total=" +
                    mergedList.size() +
                    " enabled=" +
                    enabledCount
            );
            return mergedList;
        });

        return new AdminAiProviderModels.ModelDiscoveryResult(
            true,
            remote.httpStatus(),
            remote.totalMs(),
            "",
            remote.safeMessage(),
            true,
            syncedAt,
            persistedModels
        );
    }

    @Override
    public AdminAiProviderModels.ModelCatalogResult saveProviderModels(
        String actor,
        String providerId,
        List<AdminAiProviderModels.ModelUpsertCommand> rawModels
    ) {
        accessService.requireAdmin(actor);
        require(providerId != null && !providerId.isBlank() && rawModels != null, ResponseCode.ILLEGAL_PARAMETER);
        require(rawModels.size() <= MAX_CATALOG_MODELS, ResponseCode.ILLEGAL_PARAMETER);

        String trimmedProviderId = providerId.trim();
        Instant now = now();
        Set<String> seenModelIds = new HashSet<>(rawModels.size());
        List<NormalizedModelInput> validated = new ArrayList<>(rawModels.size());
        for (AdminAiProviderModels.ModelUpsertCommand item : rawModels) {
            require(item != null, ResponseCode.ILLEGAL_PARAMETER);
            String modelId = domainService.normalizeModelName(item.modelId());
            if (!seenModelIds.add(modelId)) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "模型目录中存在重复模型标识: " + modelId);
            }
            String displayName = domainService.normalizeModelDisplayName(item.displayName(), modelId);
            List<String> capabilities = domainService.normalizeModelCapabilities(item.capabilities());
            Integer suggestedDimensions = domainService.normalizeModelSuggestedDimensions(item.suggestedDimensions());
            Integer contextLength = domainService.normalizeModelContextLength(item.contextLength());
            AiModelSource source = AiModelSource.fromCodeOrDefault(item.source(), AiModelSource.MANUAL);
            boolean manualOverride = Boolean.TRUE.equals(item.manualOverride());
            boolean enabled = item.enabled() == null || item.enabled();
            validated.add(new NormalizedModelInput(modelId, displayName, capabilities, suggestedDimensions, contextLength, source, manualOverride, enabled));
        }

        return inShortTransaction(() -> {
            AiProviderAggregate existing = repository.findProviderWithKeys(trimmedProviderId);
            require(existing != null, ResponseCode.NOT_FOUND);
            Map<String, AiProviderModelEntity> existingByModelId = new LinkedHashMap<>();
            for (AiProviderModelEntity m : existing.models()) {
                existingByModelId.put(m.modelId(), m);
            }
            List<AiProviderModelEntity> toPersist = new ArrayList<>(validated.size());
            int enabledCount = 0;
            for (NormalizedModelInput in : validated) {
                AiProviderModelEntity prev = existingByModelId.get(in.modelId());
                if (in.enabled()) {
                    enabledCount++;
                }
                toPersist.add(
                    new AiProviderModelEntity(
                        prev != null ? prev.id() : UUID.randomUUID().toString(),
                        trimmedProviderId,
                        in.modelId(),
                        in.displayName(),
                        in.capabilities(),
                        in.suggestedDimensions(),
                        in.contextLength(),
                        in.source(),
                        in.manualOverride(),
                        in.enabled(),
                        prev != null && prev.createdAt() != null ? prev.createdAt() : now,
                        now
                    )
                );
            }
            repository.replaceProviderModels(trimmedProviderId, toPersist, existing.modelsSyncedAt(), false);
            accessService.audit(
                actor,
                "AI_PROVIDER_MODELS_UPDATED",
                trimmedProviderId,
                null,
                "更新供应商模型目录 providerId=" + trimmedProviderId + " total=" + toPersist.size() + " enabled=" + enabledCount
            );
            return new AdminAiProviderModels.ModelCatalogResult(trimmedProviderId, existing.modelsSyncedAt(), enabledCount, toPersist.size(), toPersist);
        });
    }

    @Override
    public AdminAiProviderModels.RoutingOverviewView getRouting(String actor) {
        accessService.requireAdmin(actor);
        List<AiProviderAggregate> providers = repository.findAllProvidersWithKeys();
        Map<String, AiProviderAggregate> providersById = new LinkedHashMap<>();
        for (AiProviderAggregate provider : providers) {
            providersById.put(provider.providerId(), provider);
        }
        List<AiRoutingPolicyEntity> storedPolicies = repository.findAllRoutingPoliciesWithTargets();
        Map<AiCapability, AiRoutingPolicyEntity> policyByCap = new LinkedHashMap<>();
        for (AiRoutingPolicyEntity policy : storedPolicies) {
            policyByCap.put(policy.capability(), policy);
        }
        long dbRevision = repository.currentRevision();
        AdminAiProviderModels.HealthMergeContext health = resolveAndAutoResyncHealth(dbRevision);

        List<AdminAiProviderModels.RoutingPolicyView> policyViews = new ArrayList<>(AiCapability.ordered().size());
        for (AiCapability cap : AiCapability.ordered()) {
            AiRoutingPolicyEntity entity = policyByCap.getOrDefault(cap, domainService.defaultPolicy(cap));
            boolean envFallbackAvail = health.envFallbackCapabilities().contains(cap.name());
            List<AdminAiProviderModels.RouteTargetView> targetViews = entity
                .targets()
                .stream()
                .map(target -> toRouteTargetView(target, providersById.get(target.providerId()), health.rawKeyHealth()))
                .toList();
            policyViews.add(new AdminAiProviderModels.RoutingPolicyView(entity, envFallbackAvail, targetViews));
        }
        return new AdminAiProviderModels.RoutingOverviewView(dbRevision, health.pythonRevision(), health.syncStatus(), policyViews);
    }

    @Override
    public AdminAiProviderModels.RoutingMutationResult updateRouting(String actor, String capabilityCode, AdminAiProviderModels.UpdateRoutingCommand cmd) {
        accessService.requireAdmin(actor);
        require(cmd != null, ResponseCode.ILLEGAL_PARAMETER);

        AiCapability capability = AiCapability.fromCode(capabilityCode);
        AiRoutingStrategy strategy = AiRoutingStrategy.fromCodeOrDefault(cmd.strategy(), AiRoutingStrategy.PRIORITY_FAILOVER);
        int maxAttempts = domainService.normalizeMaxAttempts(cmd.maxAttempts());
        int firstTokenTimeoutMs = domainService.normalizeFirstTokenTimeoutMs(cmd.firstTokenTimeoutMs());
        boolean fallbackToEnv = cmd.fallbackToEnv() == null || cmd.fallbackToEnv();
        int cbFailureThreshold = domainService.normalizeCbFailureThreshold(cmd.cbFailureThreshold());
        int cbCooldownSeconds = domainService.normalizeCbCooldownSeconds(cmd.cbCooldownSeconds());

        List<AdminAiProviderModels.RouteTargetCommand> rawTargets = cmd.targets() == null ? List.of() : cmd.targets();
        require(rawTargets.size() <= MAX_TARGETS_PER_CAPABILITY, ResponseCode.ILLEGAL_PARAMETER);

        Instant now = now();
        List<AiRouteTargetEntity> normalizedTargets = new ArrayList<>(rawTargets.size());
        for (AdminAiProviderModels.RouteTargetCommand item : rawTargets) {
            require(item != null && item.providerId() != null && !item.providerId().isBlank(), ResponseCode.ILLEGAL_PARAMETER);
            String targetId =
                item.targetId() != null && !item.targetId().isBlank() && item.targetId().trim().length() <= 36
                    ? item.targetId().trim()
                    : UUID.randomUUID().toString();
            String providerId = item.providerId().trim();
            String upstreamModel = domainService.normalizeModelName(item.upstreamModel());
            int priority = domainService.normalizePriority(item.priority());
            int weight = domainService.normalizeWeight(item.weight());
            Integer dimensions = domainService.normalizeDimensions(capability, item.dimensions());
            boolean enabled = item.enabled() == null || item.enabled();
            normalizedTargets.add(new AiRouteTargetEntity(targetId, capability, providerId, upstreamModel, priority, weight, dimensions, enabled, now, now));
        }
        domainService.validateEmbeddingTargetDimensions(capability, normalizedTargets);

        PersistedRouting persisted = inShortTransaction(() -> {
            Map<String, AiProviderAggregate> providersById = new LinkedHashMap<>();
            for (AiProviderAggregate provider : repository.findAllProvidersWithKeys()) {
                providersById.put(provider.providerId(), provider);
            }
            for (AiRouteTargetEntity target : normalizedTargets) {
                if (!providersById.containsKey(target.providerId())) {
                    throw new AppException(ResponseCode.NOT_FOUND.getCode(), "路由目标引用的 AI 供应商不存在");
                }
            }
            AiRoutingPolicyEntity draft = new AiRoutingPolicyEntity(
                capability,
                strategy,
                maxAttempts,
                firstTokenTimeoutMs,
                fallbackToEnv,
                cbFailureThreshold,
                cbCooldownSeconds,
                1L,
                now,
                normalizedTargets
            );
            long revision = repository.saveRoutingPolicyWithTargets(draft, normalizedTargets, now);
            AiRoutingPolicyEntity saved = new AiRoutingPolicyEntity(
                capability,
                strategy,
                maxAttempts,
                firstTokenTimeoutMs,
                fallbackToEnv,
                cbFailureThreshold,
                cbCooldownSeconds,
                revision,
                now,
                normalizedTargets
            );
            accessService.audit(
                actor,
                "AI_ROUTING_POLICY_UPDATED",
                capability.name(),
                null,
                "更新能力路由 capability=" +
                    capability.name() +
                    " strategy=" +
                    strategy.name() +
                    " targets=" +
                    normalizedTargets.size() +
                    " revision=" +
                    revision
            );
            return new PersistedRouting(saved, providersById, revision);
        });

        SyncOutcome syncOutcome = pushSnapshotBestEffort(persisted.revision());
        List<AdminAiProviderModels.RouteTargetView> targetViews = persisted
            .policy()
            .targets()
            .stream()
            .map(target -> toRouteTargetView(target, persisted.providersById().get(target.providerId()), List.of()))
            .toList();
        AdminAiProviderModels.RoutingPolicyView policyView = new AdminAiProviderModels.RoutingPolicyView(persisted.policy(), false, targetViews);
        return new AdminAiProviderModels.RoutingMutationResult(policyView, persisted.revision(), syncOutcome.status());
    }

    @Override
    public AdminAiProviderModels.SyncResult resetHealth(String actor, String capabilityCode, String providerId, String keyId) {
        accessService.requireAdmin(actor);
        require(capabilityCode != null && !capabilityCode.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        String trimmedCap = capabilityCode.trim().toUpperCase(Locale.ROOT);
        String pythonCap;
        AiCapability parsedCap = null;
        if ("ALL".equals(trimmedCap)) {
            pythonCap = "";
        } else {
            parsedCap = AiCapability.fromCode(trimmedCap);
            pythonCap = parsedCap.name();
        }
        String safeProviderId = providerId == null ? "" : providerId.trim();
        String safeKeyId = keyId == null ? "" : keyId.trim();
        AiCapability finalCap = parsedCap;
        Instant now = now();

        ResetPrep prep = inShortTransaction(() -> {
            int restoredDbKeys = 0;
            long revision = repository.currentRevision();
            if (!safeProviderId.isEmpty() && !safeKeyId.isEmpty()) {
                AiProviderKeyEntity key = repository.findKeyById(safeProviderId, safeKeyId);
                if (key != null && key.status() == AiKeyStatus.EXHAUSTED) {
                    AiProviderKeyEntity reactivated = new AiProviderKeyEntity(
                        key.keyId(),
                        key.providerId(),
                        key.label(),
                        key.apiKeyCiphertext(),
                        key.keyMask(),
                        key.weight(),
                        AiKeyStatus.ACTIVE,
                        key.lastProbeOk(),
                        key.lastProbeHttpStatus(),
                        key.lastProbeLatencyMs(),
                        key.lastProbeError(),
                        key.lastProbeAt(),
                        key.createdAt(),
                        now
                    );
                    if (repository.updateKey(reactivated)) {
                        restoredDbKeys = 1;
                    }
                }
            } else if (!safeProviderId.isEmpty()) {
                restoredDbKeys = repository.restoreExhaustedKeysByProviderIds(List.of(safeProviderId), now);
            } else if ("ALL".equals(trimmedCap)) {
                // 全量复位同时恢复数据库内所有 EXHAUSTED 密钥为 ACTIVE，防止内存清零后快照重推又将其覆盖回耗尽态。
                restoredDbKeys = repository.restoreAllExhaustedKeys(now);
            } else if (finalCap != null) {
                AiRoutingPolicyEntity policy = repository.findRoutingPolicyWithTargets(finalCap);
                if (policy != null && !policy.targets().isEmpty()) {
                    List<String> providerIds = policy
                        .targets()
                        .stream()
                        .map(AiRouteTargetEntity::providerId)
                        .filter(pid -> pid != null && !pid.isBlank())
                        .distinct()
                        .toList();
                    if (!providerIds.isEmpty()) {
                        restoredDbKeys = repository.restoreExhaustedKeysByProviderIds(providerIds, now);
                    }
                }
            }
            boolean dbUpdated = restoredDbKeys > 0;
            if (dbUpdated) {
                revision = repository.bumpGlobalRevision(now);
            }
            String target = !safeKeyId.isEmpty() ? safeKeyId : !safeProviderId.isEmpty() ? safeProviderId : trimmedCap;
            accessService.audit(
                actor,
                "AI_HEALTH_RESET",
                target,
                null,
                "复位 AI 节点健康态 capability=" +
                    trimmedCap +
                    " providerId=" +
                    safeProviderId +
                    " keyId=" +
                    safeKeyId +
                    " restoredDbKeys=" +
                    restoredDbKeys +
                    " revision=" +
                    revision
            );
            return new ResetPrep(revision, dbUpdated);
        });

        if (prep.dbUpdated()) {
            pushSnapshotBestEffort(prep.revision());
        }
        if (!syncPort.isConfigured()) {
            return new AdminAiProviderModels.SyncResult(prep.revision(), AiSyncStatus.SKIPPED, 0L, "未配置 Python 服务密钥，已跳过数据面复位");
        }
        try {
            AiResetHealthResultVO res = syncPort.resetHealth(pythonCap, safeProviderId, safeKeyId);
            return new AdminAiProviderModels.SyncResult(
                prep.revision(),
                AiSyncStatus.SYNCED,
                res.currentRevision(),
                "已复位 " + res.resetCount() + " 个运行态节点"
            );
        } catch (RuntimeException e) {
            log.warn("ai_provider_reset_health_degraded capability={} diagnostic={}", trimmedCap, FailureDiagnostics.describe(e));
            return new AdminAiProviderModels.SyncResult(prep.revision(), AiSyncStatus.DEGRADED, 0L, "数据面暂不可达，复位稍后自动生效");
        }
    }

    @Override
    public AdminAiProviderModels.SyncResult syncRouting(String actor) {
        accessService.requireAdmin(actor);
        long dbRevision = repository.currentRevision();
        SyncOutcome outcome = pushSnapshotBestEffort(dbRevision);
        inShortTransaction(() -> {
            accessService.audit(
                actor,
                "AI_ROUTING_SYNC_TRIGGERED",
                "routing",
                null,
                "手动触发快照热同步 revision=" + dbRevision + " pythonRevision=" + outcome.pythonRevision() + " syncStatus=" + outcome.status().name()
            );
            return null;
        });
        String message = switch (outcome.status()) {
            case SYNCED -> "权威路由快照已热同步至 Python AI 服务";
            case SKIPPED -> "未配置 AI_SERVICE_KEY，跳过快照热同步";
            case DEGRADED -> "Python AI 服务暂不可达，快照同步已降级";
        };
        return new AdminAiProviderModels.SyncResult(dbRevision, outcome.status(), outcome.pythonRevision(), message);
    }

    @Override
    public AiPlaygroundResultVO playground(String actor, String capabilityCode, AdminAiProviderModels.PlaygroundCommand cmd) {
        accessService.requireAdmin(actor);
        require(cmd != null, ResponseCode.ILLEGAL_PARAMETER);

        AiCapability capability = AiCapability.fromCode(capabilityCode);
        String prompt = cmd.prompt() == null ? "" : cmd.prompt().trim();
        String secondText = cmd.secondText() == null ? "" : cmd.secondText().trim();
        require(prompt.length() <= MAX_PLAYGROUND_TEXT_LEN, ResponseCode.ILLEGAL_PARAMETER);
        require(secondText.length() <= MAX_PLAYGROUND_TEXT_LEN, ResponseCode.ILLEGAL_PARAMETER);

        List<String> docs = new ArrayList<>();
        if (cmd.documents() != null) {
            require(cmd.documents().size() <= MAX_PLAYGROUND_DOCS, ResponseCode.ILLEGAL_PARAMETER);
            for (String rawDoc : cmd.documents()) {
                if (rawDoc == null || rawDoc.isBlank()) {
                    continue;
                }
                String trimmedDoc = rawDoc.trim();
                require(trimmedDoc.length() <= MAX_PLAYGROUND_DOC_LEN, ResponseCode.ILLEGAL_PARAMETER);
                docs.add(trimmedDoc);
            }
        }
        String imageBase64 = cmd.imageBase64() == null ? "" : cmd.imageBase64().trim();
        require(imageBase64.length() <= MAX_PLAYGROUND_IMAGE_BASE64_LEN, ResponseCode.ILLEGAL_PARAMETER);

        switch (capability) {
            case CHAT_MAIN, CHAT_FAST, EMBEDDING -> require(!prompt.isEmpty(), ResponseCode.ILLEGAL_PARAMETER);
            case RERANKER -> require(!prompt.isEmpty() && !docs.isEmpty(), ResponseCode.ILLEGAL_PARAMETER);
            case VISION -> {
                if (prompt.isEmpty()) {
                    prompt = "请简述图片内容";
                }
            }
        }

        int maxTokens = domainService.normalizePlaygroundMaxTokens(cmd.maxTokens());
        int timeoutMs = domainService.normalizePlaygroundTimeoutMs(cmd.timeoutMs());
        boolean simulatePrimaryFailure = Boolean.TRUE.equals(cmd.simulatePrimaryFailure());

        AiRoutingPolicyEntity storedPolicy = repository.findRoutingPolicyWithTargets(capability);
        String fallbackStrategy = storedPolicy != null ? storedPolicy.strategy().name() : AiRoutingStrategy.PRIORITY_FAILOVER.name();

        if (!syncPort.isConfigured()) {
            return new AiPlaygroundResultVO(
                false,
                capability,
                fallbackStrategy,
                "",
                "",
                "",
                "",
                false,
                null,
                0,
                null,
                0,
                0,
                0,
                "",
                null,
                null,
                List.of(),
                "SYNC_UNCONFIGURED",
                "未配置 Python AI 服务连接密钥，无法执行实时路由演练",
                List.of()
            );
        }

        Map<String, String> providerNamesById = new LinkedHashMap<>();
        for (AiProviderAggregate provider : repository.findAllProvidersWithKeys()) {
            providerNamesById.put(provider.providerId(), provider.name());
        }

        // 零事务上下文执行路由演练；严禁将提示词、图片或模型输出写入 sys_audit 或日志。
        AiPlaygroundResultVO result;
        try {
            result = syncPort.runPlayground(
                new AiPlaygroundRequestVO(capability, prompt, secondText, docs, imageBase64, simulatePrimaryFailure, maxTokens, timeoutMs)
            );
        } catch (RuntimeException e) {
            log.warn("ai_routing_playground_failed capability={} diagnostic={}", capability.name(), FailureDiagnostics.describe(e));
            return new AiPlaygroundResultVO(
                false,
                capability,
                fallbackStrategy,
                "",
                "",
                "",
                "",
                false,
                null,
                0,
                null,
                0,
                0,
                0,
                "",
                null,
                null,
                List.of(),
                "GATEWAY_UNAVAILABLE",
                "Python AI 服务暂不可达，请稍后重试",
                List.of()
            );
        }

        return enrichPlaygroundProviderNames(result, providerNamesById);
    }

    @Override
    public AdminAiProviderModels.ObservabilityView observability(String actor) {
        accessService.requireAdmin(actor);
        List<AiProviderAggregate> providers = repository.findAllProvidersWithKeys();
        long dbRevision = repository.currentRevision();

        Map<String, AiProviderAggregate> providersById = new LinkedHashMap<>();
        Map<String, AiProviderKeyEntity> keysById = new LinkedHashMap<>();
        for (AiProviderAggregate provider : providers) {
            providersById.put(provider.providerId(), provider);
            for (AiProviderKeyEntity key : provider.keys()) {
                keysById.put(key.keyId(), key);
            }
        }

        if (!syncPort.isConfigured()) {
            AiRoutingObservabilityVO empty = AiRoutingObservabilityVO.unreachable();
            return new AdminAiProviderModels.ObservabilityView(
                dbRevision,
                0L,
                AiSyncStatus.SKIPPED,
                empty.windowSeconds(),
                empty.summary(),
                empty.errorBreakdown(),
                empty.degradedItems(),
                empty.recentEvents()
            );
        }

        AiRoutingObservabilityVO remote = syncPort.fetchObservability();
        if (!remote.reachable()) {
            return new AdminAiProviderModels.ObservabilityView(
                dbRevision,
                0L,
                AiSyncStatus.DEGRADED,
                remote.windowSeconds(),
                remote.summary(),
                remote.errorBreakdown(),
                remote.degradedItems(),
                remote.recentEvents()
            );
        }

        long pythonRevision = remote.revision();
        if (dbRevision > 0L && pythonRevision < dbRevision) {
            SyncOutcome resync = pushSnapshotBestEffort(dbRevision);
            if (resync.status() == AiSyncStatus.SYNCED) {
                AiRoutingObservabilityVO refreshed = syncPort.fetchObservability();
                if (refreshed.reachable()) {
                    remote = refreshed;
                    pythonRevision = Math.max(refreshed.revision(), resync.pythonRevision());
                } else {
                    pythonRevision = resync.pythonRevision();
                }
            }
        }

        AiSyncStatus syncStatus = dbRevision == 0L || pythonRevision >= dbRevision ? AiSyncStatus.SYNCED : AiSyncStatus.DEGRADED;
        List<AiRoutingObservabilityVO.DegradedItem> enrichedDegraded = remote
            .degradedItems()
            .stream()
            .map(item -> {
                AiProviderAggregate provider = providersById.get(item.providerId());
                AiProviderKeyEntity key = keysById.get(item.keyId());
                String pName = item.providerName().isEmpty() && provider != null ? provider.name() : item.providerName();
                String kLabel = item.keyLabel().isEmpty() && key != null ? key.label() : item.keyLabel();
                String kMask = item.keyMask().isEmpty() && key != null ? key.keyMask() : item.keyMask();
                return new AiRoutingObservabilityVO.DegradedItem(
                    item.capability(),
                    item.providerId(),
                    pName,
                    item.keyId(),
                    kLabel,
                    kMask,
                    item.state(),
                    item.circuitState(),
                    item.cooldownRemainingSec(),
                    item.lastErrorCategory(),
                    item.lastHttpStatus(),
                    item.failureCount()
                );
            })
            .toList();

        return new AdminAiProviderModels.ObservabilityView(
            dbRevision,
            pythonRevision,
            syncStatus,
            remote.windowSeconds(),
            remote.summary(),
            remote.errorBreakdown(),
            enrichedDegraded,
            remote.recentEvents()
        );
    }

    @Override
    public void syncOnStartup() {
        if (!syncPort.isConfigured()) {
            return;
        }
        try {
            long dbRevision = repository.currentRevision();
            List<AiProviderAggregate> providers = repository.findAllProvidersWithKeys();
            if (dbRevision <= 0L && providers.isEmpty()) {
                return;
            }
            AiSyncSnapshotVO snapshot = buildSnapshot(Math.max(1L, dbRevision), providers, repository.findAllRoutingPoliciesWithTargets());
            AiSyncAckVO ack = syncPort.pushSnapshot(snapshot);
            log.info(
                "ai_provider_startup_sync_done revision={} pythonRevision={} applied={} providers={}",
                snapshot.revision(),
                ack.currentRevision(),
                ack.applied(),
                ack.providerCount()
            );
        } catch (RuntimeException e) {
            log.warn("ai_provider_startup_sync_degraded diagnostic={}", FailureDiagnostics.describe(e));
        }
    }

    @Override
    public void reconcileSnapshotIfLagging() {
        if (!syncPort.isConfigured()) {
            return;
        }
        long dbRevision = repository.currentRevision();
        if (dbRevision <= 0L) {
            return;
        }
        AiRuntimeHealthSnapshotVO health = syncPort.fetchHealth();
        if (!health.reachable()) {
            return;
        }
        if (health.currentRevision() < dbRevision) {
            SyncOutcome outcome = pushSnapshotBestEffort(dbRevision);
            log.info(
                "ai_provider_reconcile_sync dbRevision={} previousPythonRevision={} newPythonRevision={} status={}",
                dbRevision,
                health.currentRevision(),
                outcome.pythonRevision(),
                outcome.status().name()
            );
        }
    }

    private AdminAiProviderModels.HealthMergeContext resolveAndAutoResyncHealth(long dbRevision) {
        if (!syncPort.isConfigured()) {
            return new AdminAiProviderModels.HealthMergeContext(0L, AiSyncStatus.SKIPPED, Map.of(), java.util.Set.of(), List.of());
        }
        AiRuntimeHealthSnapshotVO health = syncPort.fetchHealth();
        if (!health.reachable()) {
            return new AdminAiProviderModels.HealthMergeContext(0L, AiSyncStatus.DEGRADED, Map.of(), java.util.Set.of(), List.of());
        }
        long pythonRevision = health.currentRevision();
        // Python 重启后内存快照归零（pythonRevision < dbRevision）时，控制面自动触发无事务重推自愈。
        if (dbRevision > 0L && pythonRevision < dbRevision) {
            SyncOutcome resync = pushSnapshotBestEffort(dbRevision);
            if (resync.status() == AiSyncStatus.SYNCED) {
                AiRuntimeHealthSnapshotVO refreshed = syncPort.fetchHealth();
                if (refreshed.reachable()) {
                    health = refreshed;
                    pythonRevision = Math.max(refreshed.currentRevision(), resync.pythonRevision());
                } else {
                    pythonRevision = resync.pythonRevision();
                }
            }
        }
        AiSyncStatus syncStatus = dbRevision == 0L || pythonRevision >= dbRevision ? AiSyncStatus.SYNCED : AiSyncStatus.DEGRADED;
        Map<String, AiKeyRuntimeHealthVO> mergedByKey = mergeHealthByKey(health.keys());
        return new AdminAiProviderModels.HealthMergeContext(pythonRevision, syncStatus, mergedByKey, health.envFallbackCapabilities(), health.keys());
    }

    private SyncOutcome pushSnapshotBestEffort(long revision) {
        return pushSnapshotBestEffort(null, revision);
    }

    private SyncOutcome pushSnapshotBestEffort(String ignoredContext, long revision) {
        if (!syncPort.isConfigured()) {
            return new SyncOutcome(AiSyncStatus.SKIPPED, 0L);
        }
        try {
            List<AiProviderAggregate> providers = repository.findAllProvidersWithKeys();
            List<AiRoutingPolicyEntity> policies = repository.findAllRoutingPoliciesWithTargets();
            AiSyncSnapshotVO snapshot = buildSnapshot(revision, providers, policies);
            AiSyncAckVO ack = syncPort.pushSnapshot(snapshot);
            boolean synced = ack.applied() || ack.currentRevision() >= revision;
            return new SyncOutcome(synced ? AiSyncStatus.SYNCED : AiSyncStatus.DEGRADED, ack.currentRevision());
        } catch (RuntimeException e) {
            // 热同步失败不得回滚已提交的数据库配置，统一降级返回 DEGRADED。
            log.warn("ai_provider_snapshot_sync_degraded revision={} diagnostic={}", revision, FailureDiagnostics.describe(e));
            return new SyncOutcome(AiSyncStatus.DEGRADED, 0L);
        }
    }

    private AiSyncSnapshotVO buildSnapshot(long revision, List<AiProviderAggregate> providers, List<AiRoutingPolicyEntity> storedPolicies) {
        List<AiSyncSnapshotVO.SnapshotProvider> snapProviders = new ArrayList<>(providers.size());
        for (AiProviderAggregate provider : providers) {
            List<AiSyncSnapshotVO.SnapshotKey> snapKeys = new ArrayList<>(provider.keys().size());
            for (AiProviderKeyEntity key : provider.keys()) {
                if (!key.hasKey()) {
                    continue;
                }
                String decrypted = secretCipher.decrypt(key.apiKeyCiphertext());
                snapKeys.add(new AiSyncSnapshotVO.SnapshotKey(key.keyId(), key.label(), decrypted, key.keyMask(), key.weight(), key.status()));
            }
            snapProviders.add(
                new AiSyncSnapshotVO.SnapshotProvider(
                    provider.providerId(),
                    provider.name(),
                    provider.protocol(),
                    provider.baseUrl(),
                    provider.egressProxyUrl(),
                    provider.connectTimeoutMs(),
                    provider.readTimeoutMs(),
                    provider.isEnabled(),
                    provider.extraHeaders(),
                    provider.endpointPaths(),
                    provider.compatOptions(),
                    snapKeys
                )
            );
        }
        Map<AiCapability, AiRoutingPolicyEntity> byCap = new LinkedHashMap<>();
        for (AiRoutingPolicyEntity policy : storedPolicies) {
            byCap.put(policy.capability(), policy);
        }
        List<AiSyncSnapshotVO.SnapshotPolicy> snapPolicies = new ArrayList<>(AiCapability.ordered().size());
        for (AiCapability cap : AiCapability.ordered()) {
            AiRoutingPolicyEntity policy = byCap.getOrDefault(cap, domainService.defaultPolicy(cap));
            List<AiSyncSnapshotVO.SnapshotTarget> snapTargets = policy
                .targets()
                .stream()
                .map(t ->
                    new AiSyncSnapshotVO.SnapshotTarget(t.targetId(), t.providerId(), t.upstreamModel(), t.priority(), t.weight(), t.dimensions(), t.enabled())
                )
                .toList();
            snapPolicies.add(
                new AiSyncSnapshotVO.SnapshotPolicy(
                    cap,
                    policy.strategy(),
                    policy.maxAttempts(),
                    policy.firstTokenTimeoutMs(),
                    policy.fallbackToEnv(),
                    policy.cbFailureThreshold(),
                    policy.cbCooldownSeconds(),
                    snapTargets
                )
            );
        }
        return new AiSyncSnapshotVO(revision, snapProviders, snapPolicies);
    }

    private String resolveProbeModel(AiCapability capability, AiProviderAggregate provider, String requestedModel) {
        if (requestedModel != null && !requestedModel.isBlank()) {
            return domainService.normalizeModelName(requestedModel);
        }
        AiRoutingPolicyEntity policy = repository.findRoutingPolicyWithTargets(capability);
        if (policy != null) {
            for (AiRouteTargetEntity target : policy.targets()) {
                if (provider.providerId().equals(target.providerId()) && target.upstreamModel() != null && !target.upstreamModel().isBlank()) {
                    return target.upstreamModel();
                }
            }
        }
        for (AiProviderModelEntity model : provider.models()) {
            if (model != null && model.enabled() && model.capabilities().contains(capability.name())) {
                return model.modelId();
            }
        }
        for (AiProviderPresetVO preset : domainService.presets()) {
            if (preset.presetCode().equalsIgnoreCase(provider.presetCode())) {
                List<String> suggestions = switch (capability) {
                    case CHAT_MAIN, CHAT_FAST -> preset.suggestedChatModels();
                    case EMBEDDING -> preset.suggestedEmbeddingModels();
                    case VISION -> preset.suggestedVisionModels();
                    case RERANKER -> preset.suggestedRerankerModels();
                };
                if (!suggestions.isEmpty()) {
                    return suggestions.get(0);
                }
            }
        }
        throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "请提供待探活的上游模型名称");
    }

    private List<AiProviderModelEntity> toTransientDiscoveredModels(List<AiModelDiscoveryResultVO.DiscoveredModel> discoveredList) {
        Map<String, AiProviderModelEntity> out = new LinkedHashMap<>();
        for (AiModelDiscoveryResultVO.DiscoveredModel discovered : discoveredList) {
            if (discovered == null || discovered.modelId() == null || discovered.modelId().isBlank()) {
                continue;
            }
            if (out.size() >= MAX_CATALOG_MODELS) {
                break;
            }
            String modelId = safeNormalizeDiscoveredModelId(discovered.modelId());
            if (modelId == null || out.containsKey(modelId)) {
                continue;
            }
            out.put(
                modelId,
                new AiProviderModelEntity(
                    "",
                    "",
                    modelId,
                    safeNormalizeDiscoveredDisplayName(discovered.displayName(), modelId),
                    safeNormalizeDiscoveredCapabilities(discovered.capabilities()),
                    safeNormalizeDiscoveredDimensions(discovered.suggestedDimensions()),
                    safeNormalizeDiscoveredContextLength(discovered.contextLength()),
                    AiModelSource.DISCOVERED,
                    false,
                    true,
                    null,
                    null
                )
            );
        }
        return List.copyOf(out.values());
    }

    private String safeNormalizeDiscoveredModelId(String raw) {
        try {
            return domainService.normalizeModelName(raw);
        } catch (AppException e) {
            return null;
        }
    }

    private String safeNormalizeDiscoveredDisplayName(String raw, String fallbackModelId) {
        try {
            return domainService.normalizeModelDisplayName(raw, fallbackModelId);
        } catch (AppException e) {
            return fallbackModelId;
        }
    }

    private List<String> safeNormalizeDiscoveredCapabilities(List<String> raw) {
        if (raw == null || raw.isEmpty()) {
            return List.of("CHAT_MAIN");
        }
        LinkedHashSet<String> valid = new LinkedHashSet<>();
        for (String tag : raw) {
            try {
                valid.addAll(domainService.normalizeModelCapabilities(List.of(tag)));
            } catch (AppException ignored) {
                // 忽略上游扩展的非平台能力标签，避免单条未知标签中断整批模型导入。
            }
        }
        return valid.isEmpty() ? List.of("CHAT_MAIN") : List.copyOf(valid);
    }

    private Integer safeNormalizeDiscoveredDimensions(Integer raw) {
        try {
            return domainService.normalizeModelSuggestedDimensions(raw);
        } catch (AppException e) {
            return null;
        }
    }

    private Integer safeNormalizeDiscoveredContextLength(Integer raw) {
        try {
            return domainService.normalizeModelContextLength(raw);
        } catch (AppException e) {
            return null;
        }
    }

    private static AiPlaygroundResultVO enrichPlaygroundProviderNames(AiPlaygroundResultVO result, Map<String, String> providerNamesById) {
        String winName =
            result.winningProviderName().isEmpty() && !result.winningProviderId().isEmpty()
                ? providerNamesById.getOrDefault(result.winningProviderId(), "")
                : result.winningProviderName();
        List<AiPlaygroundResultVO.Hop> hops = result
            .hops()
            .stream()
            .map(h -> {
                String pName = h.providerName().isEmpty() && !h.providerId().isEmpty() ? providerNamesById.getOrDefault(h.providerId(), "") : h.providerName();
                return new AiPlaygroundResultVO.Hop(
                    h.attempt(),
                    h.tierCode(),
                    h.providerId(),
                    pName,
                    h.keyMask(),
                    h.model(),
                    h.ok(),
                    h.httpStatus(),
                    h.errorCategory(),
                    h.safeMessage(),
                    h.ttftMs(),
                    h.totalMs(),
                    h.simulated()
                );
            })
            .toList();
        return new AiPlaygroundResultVO(
            result.ok(),
            result.capability(),
            result.strategy(),
            result.winningProviderId(),
            winName,
            result.winningKeyMask(),
            result.winningModel(),
            result.usedEnvFallback(),
            result.ttftMs(),
            result.totalMs(),
            result.tokensPerSec(),
            result.promptTokens(),
            result.completionTokens(),
            result.totalTokens(),
            result.outputPreview(),
            result.detectedDimensions(),
            result.embeddingSimilarity(),
            result.rerankResults(),
            result.errorCategory(),
            result.safeMessage(),
            hops
        );
    }

    private static AdminAiProviderModels.ProviderView toProviderView(AiProviderAggregate provider, Map<String, AiKeyRuntimeHealthVO> keyHealthById) {
        List<AdminAiProviderModels.ProviderKeyView> keyViews = provider
            .keys()
            .stream()
            .map(key -> {
                AiKeyRuntimeHealthVO health = keyHealthById.getOrDefault(key.keyId(), AiKeyRuntimeHealthVO.unknown(provider.providerId(), key.keyId()));
                return new AdminAiProviderModels.ProviderKeyView(key, health);
            })
            .toList();
        return new AdminAiProviderModels.ProviderView(provider, keyViews);
    }

    private static AdminAiProviderModels.RouteTargetView toRouteTargetView(
        AiRouteTargetEntity target,
        AiProviderAggregate provider,
        List<AiKeyRuntimeHealthVO> rawKeyHealth
    ) {
        String providerName = provider == null ? "未知供应商" : provider.name();
        AiProviderStatus providerStatus = provider == null ? AiProviderStatus.DISABLED : provider.status();
        int activeKeyCount = provider == null ? 0 : provider.activeKeyCount();

        AiHealthState bestState = AiHealthState.UNKNOWN;
        Integer bestEwma = null;
        long totalFailover = 0L;
        for (AiKeyRuntimeHealthVO item : rawKeyHealth) {
            if (!target.providerId().equals(item.providerId())) {
                continue;
            }
            if (!item.capability().isEmpty() && !target.capability().name().equalsIgnoreCase(item.capability())) {
                continue;
            }
            // 停用密钥（数据面 DISABLED 或数据库 DISABLED）不参与路由目标可用态与延迟聚合，避免遮蔽真实故障。
            if (item.state() == AiHealthState.DISABLED) {
                continue;
            }
            if (provider != null && item.keyId() != null && !item.keyId().isBlank()) {
                AiProviderKeyEntity dbKey = provider.keyById(item.keyId());
                if (dbKey != null && dbKey.status() == AiKeyStatus.DISABLED) {
                    continue;
                }
            }
            bestState = pickTargetAvailabilityState(bestState, item.state());
            Integer sampleEwma = positiveOrNull(item.ewmaTtftMs());
            if (sampleEwma != null) {
                bestEwma = bestEwma == null ? sampleEwma : Integer.valueOf(Math.min(bestEwma, sampleEwma));
            }
            totalFailover += item.failoverCount();
        }
        return new AdminAiProviderModels.RouteTargetView(
            target.targetId(),
            target.capability().name(),
            target.providerId(),
            providerName,
            providerStatus,
            target.upstreamModel(),
            target.priority(),
            target.weight(),
            target.dimensions(),
            target.enabled(),
            activeKeyCount,
            bestState,
            bestEwma,
            totalFailover
        );
    }

    private static Map<String, AiKeyRuntimeHealthVO> mergeHealthByKey(List<AiKeyRuntimeHealthVO> rows) {
        Map<String, AiKeyRuntimeHealthVO> merged = new LinkedHashMap<>();
        for (AiKeyRuntimeHealthVO row : rows) {
            if (row == null || row.keyId() == null || row.keyId().isBlank()) {
                continue;
            }
            merged.merge(row.keyId(), row, AdminAiProviderCaseImpl::combineKeyHealth);
        }
        return merged;
    }

    private static AiKeyRuntimeHealthVO combineKeyHealth(AiKeyRuntimeHealthVO a, AiKeyRuntimeHealthVO b) {
        AiHealthState worst = severityRank(b.state()) > severityRank(a.state()) ? b.state() : a.state();
        int cooldown = Math.max(a.cooldownRemainingSec(), b.cooldownRemainingSec());
        Integer ea = positiveOrNull(a.ewmaTtftMs());
        Integer eb = positiveOrNull(b.ewmaTtftMs());
        // 避免三元表达式将 Integer 分支提升为基本类型 int 导致双 null 自动拆箱空指针。
        Integer ewma;
        if (ea == null) {
            ewma = eb;
        } else if (eb == null) {
            ewma = ea;
        } else {
            ewma = Integer.valueOf((ea + eb) / 2);
        }
        String errCat =
            b.lastErrorCategory() != null && !b.lastErrorCategory().isEmpty()
                ? b.lastErrorCategory()
                : a.lastErrorCategory() != null
                  ? a.lastErrorCategory()
                  : "";
        Integer lastStatus = b.lastHttpStatus() != null ? b.lastHttpStatus() : a.lastHttpStatus();
        return new AiKeyRuntimeHealthVO(
            "",
            a.providerId(),
            a.keyId(),
            worst,
            cooldown,
            ewma,
            errCat,
            lastStatus,
            a.successCount() + b.successCount(),
            a.failureCount() + b.failureCount(),
            a.failoverCount() + b.failoverCount(),
            combineCircuitState(a.circuitState(), b.circuitState()),
            a.failuresInWindow() + b.failuresInWindow(),
            a.promptTokens() + b.promptTokens(),
            a.completionTokens() + b.completionTokens(),
            a.totalTokens() + b.totalTokens(),
            latestTimestamp(a.lastSuccessAt(), b.lastSuccessAt()),
            latestTimestamp(a.lastFailureAt(), b.lastFailureAt())
        );
    }

    private static Integer positiveOrNull(Integer value) {
        return value != null && value > 0 ? value : null;
    }

    private static String combineCircuitState(String a, String b) {
        if ("OPEN".equalsIgnoreCase(a) || "OPEN".equalsIgnoreCase(b)) {
            return "OPEN";
        }
        if (b != null && !b.isBlank() && !"CLOSED".equalsIgnoreCase(b)) {
            return b;
        }
        if (a != null && !a.isBlank() && !"CLOSED".equalsIgnoreCase(a)) {
            return a;
        }
        return "CLOSED";
    }

    private static String latestTimestamp(String a, String b) {
        if (a == null || a.isBlank()) {
            return b == null || b.isBlank() ? null : b;
        }
        if (b == null || b.isBlank()) {
            return a;
        }
        return a.compareTo(b) >= 0 ? a : b;
    }

    private static int severityRank(AiHealthState state) {
        return switch (state) {
            case CIRCUIT_OPEN -> 5;
            case EXHAUSTED -> 4;
            case COOLDOWN -> 3;
            case HEALTHY -> 2;
            case DISABLED -> 1;
            case UNKNOWN -> 0;
        };
    }

    /** 路由目标聚合健康态：只要供应商下存在至少一条 HEALTHY Key 即视为目标 HEALTHY，否则取最轻可恢复态。 */
    private static AiHealthState pickTargetAvailabilityState(AiHealthState current, AiHealthState candidate) {
        if (current == AiHealthState.UNKNOWN || current == AiHealthState.DISABLED) {
            return candidate;
        }
        if (candidate == AiHealthState.UNKNOWN || candidate == AiHealthState.DISABLED) {
            return current;
        }
        return availabilityRank(candidate) > availabilityRank(current) ? candidate : current;
    }

    private static int availabilityRank(AiHealthState state) {
        return switch (state) {
            case HEALTHY -> 4;
            case COOLDOWN -> 3;
            case CIRCUIT_OPEN -> 2;
            case EXHAUSTED -> 1;
            case DISABLED, UNKNOWN -> 0;
        };
    }

    private <T> T inShortTransaction(Supplier<T> work) {
        if (transactionManager == null) {
            return work.get();
        }
        TransactionTemplate tx = new TransactionTemplate(transactionManager);
        return tx.execute(status -> work.get());
    }

    private Instant now() {
        return clock.instant();
    }

    private record PersistedProvider(AiProviderAggregate provider, long revision) {}

    private record PersistedKey(AiProviderKeyEntity key, long revision, boolean shouldResetRuntime) {}

    private record PersistedBatchKeys(List<AiProviderKeyEntity> keys, long revision) {}

    private record PersistedRouting(AiRoutingPolicyEntity policy, Map<String, AiProviderAggregate> providersById, long revision) {}

    private record NormalizedModelInput(
        String modelId,
        String displayName,
        List<String> capabilities,
        Integer suggestedDimensions,
        Integer contextLength,
        AiModelSource source,
        boolean manualOverride,
        boolean enabled
    ) {}

    private record ResetPrep(long revision, boolean dbUpdated) {}

    private record SyncOutcome(AiSyncStatus status, long pythonRevision) {}
}
