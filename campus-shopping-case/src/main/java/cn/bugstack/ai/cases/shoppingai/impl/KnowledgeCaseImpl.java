package cn.bugstack.ai.cases.shoppingai.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeBaseVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeChunkVectorVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeIndexAttemptVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeUploadPayloadVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.domain.shoppingai.service.IKnowledgeService;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

/** 知识发布指针与 MySQL ai_knowledge_chunk 为唯一权限与持久化事实源（ADR-026），向量索引不决定可见性。 */
@Service
public class KnowledgeCaseImpl implements IKnowledgeCase {

    private static final Logger log = LoggerFactory.getLogger(KnowledgeCaseImpl.class);
    private static final int MAX_ID_LENGTH = 36;
    private static final int MAX_BASE_NAME_LENGTH = 100;
    private static final int MAX_TITLE_LENGTH = 120;
    private static final int MAX_CITATION_IDS = 20;
    private static final String SAFE_INDEX_FAIL_MSG = "索引构建失败，可检查服务配置后重试";
    private static final String SAFE_INDEX_ABORT_MSG = "索引构建中断，请重试";

    private final cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy egress;
    private final IKnowledgeService state;
    private final IAiEnginePort engine;
    private final IAccessService access;
    private final IUserAccountService accounts;
    private final IMerchantService merchants;

    @Autowired(required = false)
    private IVectorSyncRepository vectorSync;

    @Autowired(required = false)
    private PlatformTransactionManager transactionManager;

    @Autowired(required = false)
    private ApplicationEventPublisher eventPublisher;

    @Value("${campus.ai.knowledge-index.async-only:false}")
    private boolean asyncIndexOnly;

    @Value("${campus.ai.vector.backend:exact}")
    private String configuredVectorBackend = "exact";

    public KnowledgeCaseImpl(
        IKnowledgeService state,
        IAiEnginePort engine,
        IAccessService access,
        IUserAccountService accounts,
        IMerchantService merchants,
        cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy egress
    ) {
        this.egress = egress;
        this.state = state;
        this.engine = engine;
        this.access = access;
        this.accounts = accounts;
        this.merchants = merchants;
    }

    @Override
    public void requireDebugAccess(String actor) {
        accounts.requireActive(actor);
        boolean allowed = access.isAdmin(actor) || !knowledgeReadMerchants(actor).isEmpty();
        require(allowed, ResponseCode.AUTH_FORBIDDEN);
    }

    private KnowledgeBaseVO manage(String actor, String id, String permission) {
        accounts.requireActive(actor);
        String normalizedBaseId = requireSafeId(id);
        KnowledgeBaseVO b = state.base(normalizedBaseId);
        // 平台自有库与 PLATFORM_INTERNAL 范围只授权平台管理员；商户经营权限始终来自有效成员授权。
        if (b.merchantId() == null || "PLATFORM_INTERNAL".equals(b.visibility())) {
            access.requireAdmin(actor);
        } else {
            access.requirePermission(actor, b.merchantId(), permission);
        }
        return b;
    }

    private KnowledgeDocumentVO loadAuthorizedDocument(String actor, String id, String permission) {
        accounts.requireActive(actor);
        String normalizedDocId = requireSafeId(id);
        var d = state.document(normalizedDocId);
        KnowledgeBaseVO base = manage(actor, d.baseId(), permission);
        // 防止文档与所属库元数据漂移绕过 PLATFORM_INTERNAL 或跨商户隔离。
        boolean docPlatformScoped = d.merchantId() == null || "PLATFORM_INTERNAL".equals(d.visibility());
        boolean basePlatformScoped = base.merchantId() == null || "PLATFORM_INTERNAL".equals(base.visibility());
        if (docPlatformScoped && !basePlatformScoped) {
            access.requireAdmin(actor);
        }
        require(Objects.equals(base.merchantId(), d.merchantId()) && Objects.equals(base.visibility(), d.visibility()), ResponseCode.AUTH_FORBIDDEN);
        return d;
    }

    public List<KnowledgeBaseVO> managedBases(String actor) {
        accounts.requireActive(actor);
        boolean admin = access.isAdmin(actor);
        Set<String> managed = knowledgeReadMerchants(actor);
        return state
            .bases()
            .stream()
            .filter(b -> b.merchantId() == null || "PLATFORM_INTERNAL".equals(b.visibility()) ? admin : managed.contains(b.merchantId()))
            .toList();
    }

    private Set<String> knowledgeReadMerchants(String actor) {
        var memberships = access.memberships(actor);
        if (memberships.isEmpty()) return Set.of();
        return access
            .workspacePermissions(actor, memberships)
            .entrySet()
            .stream()
            .filter(entry -> entry.getValue().contains("knowledge.read"))
            .map(Map.Entry::getKey)
            .collect(Collectors.toSet());
    }

    @Transactional(rollbackFor = Exception.class)
    public KnowledgeBaseVO createBase(String actor, String merchant, String name, String visibility) {
        accounts.requireActive(actor);
        boolean platformVisibility = visibility != null && "PLATFORM_INTERNAL".equals(visibility.strip());
        boolean merchantBlank = merchant == null || merchant.isBlank();
        String normalizedMerchant = merchantBlank ? null : merchant.strip();
        // 权限校验必须先于商户外键存在性、名称与可见性明细校验，杜绝越权探测或非管理员创建 PLATFORM_INTERNAL。
        if (platformVisibility || (normalizedMerchant == null && (merchant == null || !containsControlChar(merchant)))) {
            access.requireAdmin(actor);
        }
        if (merchant != null) {
            require(!containsControlChar(merchant), ResponseCode.ILLEGAL_PARAMETER);
        }
        if (normalizedMerchant != null) {
            require(normalizedMerchant.length() <= MAX_ID_LENGTH, ResponseCode.ILLEGAL_PARAMETER);
            access.requirePermission(actor, normalizedMerchant, "knowledge.manage");
            merchants.find(normalizedMerchant);
        }
        require(visibility != null && !containsControlChar(visibility), ResponseCode.ILLEGAL_PARAMETER);
        String normalizedVisibility = visibility.strip();
        String normalizedName = requireSingleLineText(name, "知识库名称", MAX_BASE_NAME_LENGTH);
        require(state.bases().size() < 1000, ResponseCode.ILLEGAL_PARAMETER);
        KnowledgeBaseVO b = state.createBase(normalizedName, normalizedMerchant, normalizedVisibility, actor);
        access.audit(actor, "KNOWLEDGE_BASE_CREATED", b.id(), normalizedMerchant, "创建知识库");
        return b;
    }

    public List<KnowledgeDocumentVO> documents(String actor, String base, int page, int size) {
        KnowledgeBaseVO authorized = manage(actor, base, "knowledge.read");
        return state.documents(authorized.id(), page, size);
    }

    public long countDocuments(String actor, String base) {
        KnowledgeBaseVO authorized = manage(actor, base, "knowledge.read");
        return state.countDocuments(authorized.id());
    }

    public KnowledgeDocumentVO document(String actor, String id) {
        return loadAuthorizedDocument(actor, id, "knowledge.read");
    }

    /** 提取和建索引发生在数据库短事务之外，不持锁等待模型/向量库；文档以 PENDING 落库，可即时建索引并由 VectorSyncCompensator 兜底重试。 */
    @Transactional(propagation = Propagation.NEVER)
    public KnowledgeDocumentVO upload(String actor, String base, String root, String title, String filename, String mime, byte[] bytes) {
        KnowledgeBaseVO authorized = manage(actor, base, "knowledge.manage");
        String normalizedTitle = requireSingleLineText(title, "文档标题", MAX_TITLE_LENGTH);
        require(root == null || !containsControlChar(root), ResponseCode.ILLEGAL_PARAMETER);
        String normalizedRoot = root == null || root.isBlank() ? null : requireSingleLineText(root, "文档根标识", MAX_ID_LENGTH);
        KnowledgeUploadPayloadVO payload = KnowledgeUploadPayloadVO.validate(filename, mime, bytes);
        String extracted = engine.extract(payload.filename(), payload.contentType(), bytes);
        String content = KnowledgeUploadPayloadVO.requireValidExtractedContent(extracted);
        manage(actor, authorized.id(), "knowledge.manage");
        KnowledgeDocumentVO created = createDocumentInShortTx(normalizedRoot, authorized.id(), normalizedTitle, content);
        if (asyncIndexOnly) {
            return created;
        }
        return index(actor, created.id());
    }

    private KnowledgeDocumentVO createDocumentInShortTx(String root, String baseId, String title, String content) {
        if (transactionManager == null) {
            return state.createDocument(root, baseId, title, content);
        }
        TransactionTemplate tx = new TransactionTemplate(transactionManager);
        KnowledgeDocumentVO created = tx.execute(status -> state.createDocument(root, baseId, title, content));
        require(created != null, ResponseCode.STATE_CONFLICT);
        return created;
    }

    @Transactional(propagation = Propagation.NEVER)
    public KnowledgeDocumentVO index(String actor, String id) {
        var d = loadAuthorizedDocument(actor, id, "knowledge.manage");
        var attempt = state.beginIndex(d.id());
        require(attempt != null && d.id().equals(attempt.documentId()), ResponseCode.STATE_CONFLICT);
        boolean external = egress.allows(d.visibility(), d.baseId(), d.merchantId());
        if (external) {
            access.audit(actor, "AI_EXTERNAL_INDEX_REQUESTED", d.id(), d.merchantId(), "知识嵌入范围：已批准知识版本；不记录正文");
        }
        if (vectorSync == null) {
            return indexLegacyWithoutVectorRepo(d, attempt, external);
        }
        return indexWithAuthoritativeChunks(d, attempt, external);
    }

    private KnowledgeDocumentVO indexLegacyWithoutVectorRepo(KnowledgeDocumentVO d, KnowledgeIndexAttemptVO attempt, boolean external) {
        boolean indexed = false;
        try {
            engine.index(d.id(), d.title(), d.content(), d.version(), external);
            indexed = true;
        } catch (AppException e) {
            if (!ResponseCode.AI_UNAVAILABLE.getCode().equals(e.getCode())) {
                log.warn("知识索引构建中断 documentId={} code={} diagnostic={}", d.id(), e.getCode(), FailureDiagnostics.describe(e));
                state.completeIndex(attempt, false, SAFE_INDEX_ABORT_MSG);
                throw e;
            }
            String diagnostic = FailureDiagnostics.describe(e);
            log.error("知识索引构建失败 documentId={} diagnostic={}", d.id(), diagnostic);
            require(state.completeIndex(attempt, false, SAFE_INDEX_FAIL_MSG), ResponseCode.STATE_CONFLICT);
        } catch (RuntimeException e) {
            String diagnostic = FailureDiagnostics.describe(e);
            log.error("知识索引构建异常 documentId={} diagnostic={}", d.id(), diagnostic);
            require(state.completeIndex(attempt, false, SAFE_INDEX_FAIL_MSG), ResponseCode.STATE_CONFLICT);
            throw e;
        }
        if (indexed) {
            require(state.completeIndex(attempt, true, ""), ResponseCode.STATE_CONFLICT);
        }
        return state.document(d.id());
    }

    private KnowledgeDocumentVO indexWithAuthoritativeChunks(KnowledgeDocumentVO d, KnowledgeIndexAttemptVO attempt, boolean external) {
        VectorSyncModels.KnowledgeChunkEmbedResult embedResult;
        try {
            embedResult = engine.chunkEmbedKnowledge(d.id(), d.version(), d.title(), d.content(), external);
        } catch (UnsupportedOperationException legacyMock) {
            return indexLegacyWithoutVectorRepo(d, attempt, external);
        } catch (AppException e) {
            if (!ResponseCode.AI_UNAVAILABLE.getCode().equals(e.getCode())) {
                log.warn("知识切片索引中断 documentId={} code={} diagnostic={}", d.id(), e.getCode(), FailureDiagnostics.describe(e));
                state.completeIndex(attempt, false, SAFE_INDEX_ABORT_MSG);
                throw e;
            }
            log.error("知识切片向量化失败 documentId={} diagnostic={}", d.id(), FailureDiagnostics.describe(e));
            require(state.completeIndex(attempt, false, SAFE_INDEX_FAIL_MSG), ResponseCode.STATE_CONFLICT);
            vectorSync.markKnowledgeSyncFailed(d.id(), d.version(), false, 5, extractVectorErrorCode(e));
            return state.document(d.id());
        } catch (RuntimeException e) {
            log.error("知识切片向量化异常 documentId={} diagnostic={}", d.id(), FailureDiagnostics.describe(e));
            require(state.completeIndex(attempt, false, SAFE_INDEX_FAIL_MSG), ResponseCode.STATE_CONFLICT);
            vectorSync.markKnowledgeSyncFailed(d.id(), d.version(), false, 5, "AI_UNAVAILABLE");
            throw e;
        }

        boolean docActive = "PUBLISHED".equals(d.status());
        boolean needExternalUpsert = external && !VectorSyncModels.LOCAL_INTERNAL_MODEL.equals(embedResult.embeddingModel());
        boolean milvusMode = "milvus".equalsIgnoreCase(configuredVectorBackend) && needExternalUpsert;
        String milvusSyncStatus = milvusMode ? "PENDING" : "NOT_REQUIRED";
        String chunkSyncStatus = milvusMode ? "EMBEDDED" : "SYNCED";
        boolean markReadyImmediately = !milvusMode;

        List<KnowledgeChunkVectorVO> chunkVOs = embedResult
            .chunks()
            .stream()
            .map(c ->
                new KnowledgeChunkVectorVO(
                    c.chunkId(),
                    d.id(),
                    d.rootId(),
                    d.baseId(),
                    d.merchantId(),
                    d.visibility(),
                    d.version(),
                    d.version(),
                    c.ordinal(),
                    c.title(),
                    c.body(),
                    c.contentHash(),
                    external,
                    docActive,
                    embedResult.embeddingModel(),
                    embedResult.embeddingDim(),
                    c.vectorBlob(),
                    c.vectorNorm(),
                    chunkSyncStatus,
                    0,
                    null,
                    "",
                    null
                )
            )
            .toList();

        boolean saved = vectorSync.saveKnowledgeChunksAtomically(
            d,
            attempt.token(),
            VectorSyncModels.sha256Hex(d.content()),
            docActive,
            external,
            embedResult.embeddingModel(),
            embedResult.embeddingDim(),
            chunkVOs,
            milvusSyncStatus,
            chunkSyncStatus,
            markReadyImmediately
        );
        require(saved, ResponseCode.STATE_CONFLICT);

        if (needExternalUpsert) {
            List<VectorSyncModels.KnowledgeUpsertItem> upsertItems = embedResult
                .chunks()
                .stream()
                .map(c ->
                    new VectorSyncModels.KnowledgeUpsertItem(
                        c.chunkId(),
                        d.id(),
                        d.rootId(),
                        d.baseId(),
                        d.merchantId(),
                        d.visibility(),
                        d.version(),
                        d.version(),
                        c.ordinal(),
                        c.title(),
                        c.body(),
                        c.contentHash(),
                        true,
                        docActive,
                        c.vectorBase64() != null && !c.vectorBase64().isBlank() ? c.vectorBase64() : VectorSyncModels.encodeBase64(c.vectorBlob()),
                        c.vectorNorm()
                    )
                )
                .toList();
            if (milvusMode) {
                try {
                    engine.upsertKnowledgeVectors(embedResult.embeddingModel(), embedResult.embeddingDim(), upsertItems);
                    vectorSync.markKnowledgeMilvusSynced(d.id(), d.version());
                } catch (AppException e) {
                    if (!ResponseCode.AI_UNAVAILABLE.getCode().equals(e.getCode())) {
                        state.completeIndex(attempt, false, SAFE_INDEX_ABORT_MSG);
                        throw e;
                    }
                    log.error("知识切片 Milvus 同步失败（已持久化向量待补偿） documentId={} diagnostic={}", d.id(), FailureDiagnostics.describe(e));
                    state.completeIndex(attempt, false, SAFE_INDEX_FAIL_MSG);
                    vectorSync.markKnowledgeSyncFailed(d.id(), d.version(), true, 5, extractVectorErrorCode(e));
                } catch (RuntimeException e) {
                    log.error("知识切片 Milvus 同步异常 documentId={} diagnostic={}", d.id(), FailureDiagnostics.describe(e));
                    state.completeIndex(attempt, false, SAFE_INDEX_FAIL_MSG);
                    vectorSync.markKnowledgeSyncFailed(d.id(), d.version(), true, 5, "MILVUS_UNAVAILABLE");
                    throw e;
                }
            } else {
                try {
                    engine.upsertKnowledgeVectors(embedResult.embeddingModel(), embedResult.embeddingDim(), upsertItems);
                } catch (RuntimeException ignored) {
                    // Exact 模式下 MySQL ai_knowledge_chunk 已为权威持久源，热刷新通知失败不影响 READY。
                }
            }
        }
        return state.document(d.id());
    }

    private static String extractVectorErrorCode(AppException error) {
        if (error instanceof VectorSyncModels.VectorUnavailableException vecEx) {
            return vecEx.vectorErrorCode();
        }
        return "AI_UNAVAILABLE";
    }

    @Transactional(rollbackFor = Exception.class)
    public void publish(String actor, String id) {
        var d = loadAuthorizedDocument(actor, id, "knowledge.manage");
        state.publish(d.id());
        if (vectorSync != null) {
            vectorSync.activatePublishedDocumentChunks(d.rootId(), d.id());
        }
        access.audit(actor, "KNOWLEDGE_PUBLISHED", d.id(), d.merchantId(), "发布生效知识版本");
    }

    @Transactional(rollbackFor = Exception.class)
    public void withdraw(String actor, String id) {
        var d = loadAuthorizedDocument(actor, id, "knowledge.manage");
        state.withdraw(d.id());
        if (vectorSync != null) {
            vectorSync.deactivateDocumentChunks(d.id());
        }
        if (eventPublisher != null) {
            boolean external = egress.allows(d.visibility(), d.baseId(), d.merchantId());
            try {
                eventPublisher.publishEvent(new VectorSyncModels.KnowledgeVectorInvalidationEvent(d.id(), external));
            } catch (RuntimeException error) {
                log.warn("knowledge_withdraw_invalidation_event_failed diagnostic={}", FailureDiagnostics.describe(error));
            }
        }
        access.audit(actor, "KNOWLEDGE_WITHDRAWN", d.id(), d.merchantId(), "撤回知识版本，后续检索立即排除");
    }

    // NEVER长调用可能保留MyBatis会话缓存；每次复权用独立短只读事务重载数据库事实。
    // 返回scope后立即结束事务，远程模型调用仍不持有数据库事务。
    @Transactional(readOnly = true, propagation = Propagation.REQUIRES_NEW)
    public List<KnowledgeScopeVO> readableScope(String actor) {
        accounts.requireActive(actor);
        boolean admin = access.isAdmin(actor);
        Set<String> member = knowledgeReadMerchants(actor);
        List<KnowledgeBaseVO> bases = state.bases();
        List<String> publicMerchantIds = bases
            .stream()
            .filter(b -> "PUBLIC".equals(b.visibility()) && b.merchantId() != null)
            .map(KnowledgeBaseVO::merchantId)
            .distinct()
            .toList();
        Map<String, Boolean> active = new HashMap<>();
        for (int start = 0; start < publicMerchantIds.size(); start += 100) {
            List<String> batch = publicMerchantIds.subList(start, Math.min(start + 100, publicMerchantIds.size()));
            merchants.findAll(batch).forEach(m -> active.put(m.id(), "ACTIVE".equals(m.status())));
        }
        List<String> allowed = new ArrayList<>();
        for (KnowledgeBaseVO b : bases) {
            boolean readable = switch (b.visibility()) {
                case "PUBLIC" -> b.merchantId() == null || active.getOrDefault(b.merchantId(), false);
                case "MERCHANT_INTERNAL" -> b.merchantId() != null && member.contains(b.merchantId());
                case "PLATFORM_INTERNAL" -> admin && b.merchantId() == null;
                default -> false;
            };
            if (readable) allowed.add(b.id());
        }
        return state.visibleScope(allowed);
    }

    /** 原文仅按模型实际引用批量加载，调用者不能借此越过当前授权。 */
    @Transactional(readOnly = true, propagation = Propagation.REQUIRES_NEW)
    public List<KnowledgeDocumentVO> citationDocuments(String actor, List<String> ids) {
        accounts.requireActive(actor);
        require(ids != null && ids.size() <= MAX_CITATION_IDS, ResponseCode.ILLEGAL_PARAMETER);
        List<String> normalizedIds = ids.stream().map(KnowledgeCaseImpl::requireSafeId).distinct().toList();
        if (normalizedIds.isEmpty()) {
            return List.of();
        }
        Set<String> allowed = readableScope(actor).stream().map(KnowledgeScopeVO::id).collect(Collectors.toSet());
        require(allowed.containsAll(normalizedIds), ResponseCode.KNOWLEDGE_NOT_READY);
        return state.documentsByIds(normalizedIds);
    }

    private static String requireSafeId(String id) {
        require(id != null && !id.isBlank() && !containsControlChar(id), ResponseCode.ILLEGAL_PARAMETER);
        String normalized = id.strip();
        require(normalized.length() <= MAX_ID_LENGTH, ResponseCode.ILLEGAL_PARAMETER);
        return normalized;
    }

    private static String requireSingleLineText(String value, String field, int max) {
        String normalized = text(value, field, max);
        require(!containsControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return normalized;
    }

    private static boolean containsControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
