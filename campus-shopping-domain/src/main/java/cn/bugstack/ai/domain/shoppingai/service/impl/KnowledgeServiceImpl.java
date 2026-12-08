package cn.bugstack.ai.domain.shoppingai.service.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.shoppingai.adapter.repository.IKnowledgeRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeBaseVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeIndexAttemptVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeIndexStatusEnumVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.service.IKnowledgeService;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Knowledge 领域能力；仓储仅维护对应业务事实。 */
@Service
public class KnowledgeServiceImpl implements IKnowledgeService {

    private static final int MAX_ID_LENGTH = 36;
    private static final int MAX_BASE_NAME_LENGTH = 100;
    private static final int MAX_TITLE_LENGTH = 120;
    private static final int MAX_CONTENT_CHARS = 100_000;
    private static final int MAX_VISIBLE_SCOPE = 1000;
    private static final int MAX_CITATION_IDS = 20;
    private static final int MAX_OWNER_DOCUMENTS = 1000;
    private static final long MAX_OWNER_CONTENT_BYTES = 100L * 1024 * 1024;
    private static final int MAX_INDEX_PER_MINUTE = 60;
    private static final int MAX_CONCURRENT_INDEXES = 4;
    private static final int MAX_ERROR_LENGTH = 500;

    private final IKnowledgeRepository repository;

    public KnowledgeServiceImpl(IKnowledgeRepository repository) {
        this.repository = repository;
    }

    @Transactional(rollbackFor = Exception.class)
    public KnowledgeBaseVO createBase(String name, String merchant, String visibility, String actor) {
        String normalizedActor = requireSafeId(actor);
        require(merchant == null || !containsControlChar(merchant), ResponseCode.ILLEGAL_PARAMETER);
        String normalizedMerchant = merchant == null || merchant.isBlank() ? null : merchant.strip();
        require(normalizedMerchant == null || normalizedMerchant.length() <= MAX_ID_LENGTH, ResponseCode.ILLEGAL_PARAMETER);
        require(
            visibility != null &&
                !containsControlChar(visibility) &&
                (normalizedMerchant == null
                    ? Set.of("PUBLIC", "PLATFORM_INTERNAL").contains(visibility)
                    : Set.of("PUBLIC", "MERCHANT_INTERNAL").contains(visibility)),
            ResponseCode.ILLEGAL_PARAMETER
        );
        KnowledgeBaseVO b = new KnowledgeBaseVO(
            UUID.randomUUID().toString(),
            requireSingleLineText(name, "知识库名称", MAX_BASE_NAME_LENGTH),
            normalizedMerchant,
            visibility
        );
        repository.createBase(b, normalizedActor);
        return b;
    }

    public List<KnowledgeBaseVO> bases() {
        return repository.bases();
    }

    public KnowledgeBaseVO base(String id) {
        String normalizedId = requireSafeId(id);
        var b = repository.base(normalizedId);
        require(b != null, ResponseCode.NOT_FOUND);
        return b;
    }

    @Transactional(rollbackFor = Exception.class)
    public KnowledgeDocumentVO createDocument(String root, String base, String title, String content) {
        String normalizedBase = requireSafeId(base);
        base(normalizedBase);
        require(root == null || !containsControlChar(root), ResponseCode.ILLEGAL_PARAMETER);
        String normalizedRoot = root == null || root.isBlank() ? null : requireSingleLineText(root, "文档根标识", MAX_ID_LENGTH);
        String normalizedTitle = requireSingleLineText(title, "文档标题", MAX_TITLE_LENGTH);
        String body = text(content, "文档正文", MAX_CONTENT_CHARS);
        require(content.indexOf('\0') < 0 && body.indexOf('\0') < 0, ResponseCode.UPLOAD_INVALID);
        long contentBytes = body.getBytes(StandardCharsets.UTF_8).length;
        require(contentBytes > 0 && contentBytes <= MAX_OWNER_CONTENT_BYTES, ResponseCode.ILLEGAL_PARAMETER);
        repository.reserveDocumentQuota(normalizedBase, contentBytes, MAX_OWNER_DOCUMENTS, MAX_OWNER_CONTENT_BYTES);
        KnowledgeDocumentVO created = repository.createDocument(UUID.randomUUID().toString(), normalizedRoot, normalizedBase, normalizedTitle, body);
        if (created != null) {
            // 校验版本链 rootId 一致性与版本号单调递增，防止持久化层异常返回破坏版本链不变量。
            require(created.version() >= 1, ResponseCode.STATE_CONFLICT);
            if (normalizedRoot != null) {
                require(normalizedRoot.equals(created.rootId()) && created.version() >= 2, ResponseCode.STATE_CONFLICT);
            }
        }
        return created;
    }

    public KnowledgeDocumentVO document(String id) {
        String normalizedId = requireSafeId(id);
        var d = repository.document(normalizedId);
        require(d != null, ResponseCode.NOT_FOUND);
        return d;
    }

    public List<KnowledgeDocumentVO> documents(String base, int page, int size) {
        String normalizedBase = requireSafeId(base);
        return repository.documents(normalizedBase, offset(page, size), size);
    }

    public long countDocuments(String base) {
        String normalizedBase = requireSafeId(base);
        return repository.countDocuments(normalizedBase);
    }

    public Map<String, Long> countDocumentsByIndexStatus() {
        Map<String, Long> counts = repository.countDocumentsByIndexStatus();
        return counts == null ? Map.of() : Map.copyOf(counts);
    }

    public List<KnowledgeScopeVO> visibleScope(List<String> bases) {
        if (bases == null || bases.isEmpty()) return List.of();
        List<String> normalizedBases = bases.stream().map(KnowledgeServiceImpl::requireSafeId).distinct().toList();
        List<KnowledgeScopeVO> scope = repository.visibleScope(normalizedBases);
        if (scope == null) return List.of();
        require(scope.size() <= MAX_VISIBLE_SCOPE, ResponseCode.KNOWLEDGE_SCOPE_TOO_LARGE);
        return scope;
    }

    public List<KnowledgeDocumentVO> documentsByIds(List<String> ids) {
        require(ids != null && ids.size() <= MAX_CITATION_IDS, ResponseCode.ILLEGAL_PARAMETER);
        List<String> normalized = ids.stream().map(KnowledgeServiceImpl::requireSafeId).distinct().toList();
        return normalized.isEmpty() ? List.of() : repository.documentsByIds(normalized);
    }

    @Transactional(rollbackFor = Exception.class)
    public KnowledgeIndexAttemptVO beginIndex(String id) {
        String normalizedId = requireSafeId(id);
        repository.reserveIndexQuota(normalizedId, MAX_INDEX_PER_MINUTE, MAX_CONCURRENT_INDEXES);
        var attempt = new KnowledgeIndexAttemptVO(normalizedId, UUID.randomUUID().toString());
        repository.beginIndex(normalizedId, attempt.token());
        return attempt;
    }

    @Transactional(rollbackFor = Exception.class)
    public boolean completeIndex(KnowledgeIndexAttemptVO attempt, boolean ready, String error) {
        require(attempt != null, ResponseCode.ILLEGAL_PARAMETER);
        String normalizedDocId = requireSafeId(attempt.documentId());
        String normalizedToken = requireSafeId(attempt.token());
        KnowledgeIndexAttemptVO normalizedAttempt =
            normalizedDocId.equals(attempt.documentId()) && normalizedToken.equals(attempt.token())
                ? attempt
                : new KnowledgeIndexAttemptVO(normalizedDocId, normalizedToken);
        var status = ready ? KnowledgeIndexStatusEnumVO.READY : KnowledgeIndexStatusEnumVO.FAILED;
        String normalizedError = ready ? "" : sanitizeError(error);
        return repository.completeIndex(normalizedAttempt, status.getCode(), normalizedError);
    }

    @Transactional(rollbackFor = Exception.class)
    public void publish(String id) {
        String normalizedId = requireSafeId(id);
        var publication = repository.lockPublication(normalizedId);
        publication.publish();
        repository.savePublication(publication);
    }

    @Transactional(rollbackFor = Exception.class)
    public void withdraw(String id) {
        String normalizedId = requireSafeId(id);
        var publication = repository.lockPublication(normalizedId);
        publication.withdraw();
        repository.savePublication(publication);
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

    private static String sanitizeError(String error) {
        if (error == null || error.isEmpty()) return "";
        int start = 0;
        int length = error.length();
        while (start < length && (Character.isWhitespace(error.charAt(start)) || Character.isISOControl(error.charAt(start)))) {
            start++;
        }
        if (start >= length) return "";
        int limit = Math.min(length, start + MAX_ERROR_LENGTH);
        if (limit < length && limit > start && Character.isHighSurrogate(error.charAt(limit - 1))) {
            limit--;
        }
        StringBuilder cleaned = new StringBuilder(limit - start);
        for (int i = start; i < limit; i++) {
            char c = error.charAt(i);
            cleaned.append(Character.isISOControl(c) ? ' ' : c);
        }
        return cleaned.toString().strip();
    }
}
