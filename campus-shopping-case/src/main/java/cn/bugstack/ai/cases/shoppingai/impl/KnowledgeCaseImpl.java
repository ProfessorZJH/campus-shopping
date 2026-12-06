package cn.bugstack.ai.cases.shoppingai.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeBaseVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeUploadPayloadVO;
import cn.bugstack.ai.domain.shoppingai.service.IKnowledgeService;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 知识发布指针是权限事实，Qdrant 里的旧向量不决定可见性。 */
@Service
public class KnowledgeCaseImpl implements IKnowledgeCase {

    private static final Logger log = LoggerFactory.getLogger(KnowledgeCaseImpl.class);

    private final cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy egress;

    private final IKnowledgeService state;
    private final IAiEnginePort engine;
    private final IAccessService access;
    private final IUserAccountService accounts;
    private final IMerchantService merchants;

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
        KnowledgeBaseVO b = state.base(id);
        // 平台身份只授权平台自有库；商户经营权限始终来自有效成员授权。
        if (b.merchantId() == null) {
            access.requireAdmin(actor);
        } else {
            access.requirePermission(actor, b.merchantId(), permission);
        }
        return b;
    }

    public List<KnowledgeBaseVO> managedBases(String actor) {
        accounts.requireActive(actor);
        boolean admin = access.isAdmin(actor);
        Set<String> managed = knowledgeReadMerchants(actor);
        return state
            .bases()
            .stream()
            .filter(b -> b.merchantId() == null ? admin : managed.contains(b.merchantId()))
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
        String normalizedMerchant = merchant == null || merchant.isBlank() ? null : merchant.strip();
        if (normalizedMerchant == null) {
            access.requireAdmin(actor);
        } else {
            access.requirePermission(actor, normalizedMerchant, "knowledge.manage");
            merchants.find(normalizedMerchant);
        }
        require(state.bases().size() < 1000, ResponseCode.ILLEGAL_PARAMETER);
        KnowledgeBaseVO b = state.createBase(name, normalizedMerchant, visibility, actor);
        access.audit(actor, "KNOWLEDGE_BASE_CREATED", b.id(), normalizedMerchant, "创建知识库");
        return b;
    }

    public List<KnowledgeDocumentVO> documents(String actor, String base, int page, int size) {
        manage(actor, base, "knowledge.read");
        return state.documents(base, page, size);
    }

    public long countDocuments(String actor, String base) {
        manage(actor, base, "knowledge.read");
        return state.countDocuments(base);
    }

    public KnowledgeDocumentVO document(String actor, String id) {
        accounts.requireActive(actor);
        var d = state.document(id);
        manage(actor, d.baseId(), "knowledge.read");
        return d;
    }

    /** 提取和建索引发生在数据库短事务之外，不持锁等待模型/向量库。 */
    @Transactional(propagation = org.springframework.transaction.annotation.Propagation.NEVER)
    public KnowledgeDocumentVO upload(String actor, String base, String root, String title, String filename, String mime, byte[] bytes) {
        manage(actor, base, "knowledge.manage");
        String normalizedTitle = text(title, "文档标题", 120);
        String normalizedRoot = root == null || root.isBlank() ? null : text(root, "文档根标识", 36);
        KnowledgeUploadPayloadVO payload = KnowledgeUploadPayloadVO.validate(filename, mime, bytes);
        String extracted = engine.extract(payload.filename(), payload.contentType(), bytes);
        String content = KnowledgeUploadPayloadVO.requireValidExtractedContent(extracted);
        manage(actor, base, "knowledge.manage");
        var d = state.createDocument(normalizedRoot, base, normalizedTitle, content);
        return index(actor, d.id());
    }

    @Transactional(propagation = org.springframework.transaction.annotation.Propagation.NEVER)
    public KnowledgeDocumentVO index(String actor, String id) {
        accounts.requireActive(actor);
        var d = state.document(id);
        manage(actor, d.baseId(), "knowledge.manage");
        var attempt = state.beginIndex(id);
        boolean indexed = false;
        try {
            boolean external = egress.allows(d.visibility(), d.baseId(), d.merchantId());
            if (external) access.audit(actor, "AI_EXTERNAL_INDEX_REQUESTED", id, d.merchantId(), "知识嵌入范围：已批准知识版本；不记录正文");
            engine.index(id, d.title(), d.content(), d.version(), external);
            indexed = true;
        } catch (AppException e) {
            if (!ResponseCode.AI_UNAVAILABLE.getCode().equals(e.getCode())) {
                log.warn("知识索引构建中断 documentId={} code={} diagnostic={}", id, e.getCode(), FailureDiagnostics.describe(e));
                state.completeIndex(attempt, false, "索引构建中断，请重试");
                throw e;
            }
            String diagnostic = FailureDiagnostics.describe(e);
            log.error("知识索引构建失败 documentId={} diagnostic={}", id, diagnostic);
            require(state.completeIndex(attempt, false, sanitizeIndexFailure(diagnostic)), ResponseCode.STATE_CONFLICT);
        } catch (RuntimeException e) {
            String diagnostic = FailureDiagnostics.describe(e);
            log.error("知识索引构建异常 documentId={} diagnostic={}", id, diagnostic);
            require(state.completeIndex(attempt, false, sanitizeIndexFailure(diagnostic)), ResponseCode.STATE_CONFLICT);
            throw e;
        }
        if (indexed) {
            require(state.completeIndex(attempt, true, ""), ResponseCode.STATE_CONFLICT);
        }
        return state.document(id);
    }

    private static String sanitizeIndexFailure(String diagnostic) {
        if (diagnostic == null || diagnostic.isBlank()) {
            return "索引构建失败，可检查服务配置后重试";
        }
        String prefix = "索引构建失败，可检查服务配置后重试 [";
        String full = prefix + diagnostic + "]";
        if (full.length() <= 500) {
            return full;
        }
        StringBuilder compact = new StringBuilder(prefix);
        String[] causes = diagnostic.split(" caused by ");
        for (int i = 0; i < causes.length; i++) {
            if (i > 0) compact.append(" caused by ");
            String segment = causes[i];
            int firstAt = segment.indexOf(" at ");
            int secondAt = firstAt >= 0 ? segment.indexOf(" at ", firstAt + 4) : -1;
            compact.append(secondAt > 0 ? segment.substring(0, secondAt) : segment);
        }
        compact.append(']');
        String summary = compact.toString();
        return summary.length() <= 500 ? summary : summary.substring(0, 500);
    }

    @Transactional(rollbackFor = Exception.class)
    public void publish(String actor, String id) {
        accounts.requireActive(actor);
        var d = state.document(id);
        manage(actor, d.baseId(), "knowledge.manage");
        state.publish(id);
        access.audit(actor, "KNOWLEDGE_PUBLISHED", id, d.merchantId(), "发布生效知识版本");
    }

    @Transactional(rollbackFor = Exception.class)
    public void withdraw(String actor, String id) {
        accounts.requireActive(actor);
        var d = state.document(id);
        manage(actor, d.baseId(), "knowledge.manage");
        state.withdraw(id);
        access.audit(actor, "KNOWLEDGE_WITHDRAWN", id, d.merchantId(), "撤回知识版本，后续检索立即排除");
    }

    // NEVER长调用可能保留MyBatis会话缓存；每次复权用独立短只读事务重载数据库事实。
    // 返回scope后立即结束事务，远程模型调用仍不持有数据库事务。
    @Transactional(readOnly = true, propagation = org.springframework.transaction.annotation.Propagation.REQUIRES_NEW)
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
                case "MERCHANT_INTERNAL" -> member.contains(b.merchantId());
                case "PLATFORM_INTERNAL" -> admin;
                default -> false;
            };
            if (readable) allowed.add(b.id());
        }
        return state.visibleScope(allowed);
    }

    /** 原文仅按模型实际引用批量加载，调用者不能借此越过当前授权。 */
    @Transactional(readOnly = true, propagation = org.springframework.transaction.annotation.Propagation.REQUIRES_NEW)
    public List<KnowledgeDocumentVO> citationDocuments(String actor, List<String> ids) {
        require(ids != null && ids.size() <= 20, ResponseCode.ILLEGAL_PARAMETER);
        Set<String> allowed = readableScope(actor).stream().map(KnowledgeScopeVO::id).collect(Collectors.toSet());
        require(allowed.containsAll(ids), ResponseCode.KNOWLEDGE_NOT_READY);
        return state.documentsByIds(ids);
    }
}
