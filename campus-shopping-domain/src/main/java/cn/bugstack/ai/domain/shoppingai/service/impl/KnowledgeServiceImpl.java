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
import java.util.Set;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Knowledge 领域能力；仓储仅维护对应业务事实。 */
@Service
public class KnowledgeServiceImpl implements IKnowledgeService {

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
        require(actor != null && !actor.isBlank() && actor.length() <= 36, ResponseCode.ILLEGAL_PARAMETER);
        String normalizedMerchant = merchant == null || merchant.isBlank() ? null : merchant.strip();
        require(normalizedMerchant == null || normalizedMerchant.length() <= 36, ResponseCode.ILLEGAL_PARAMETER);
        require(
            visibility != null &&
                (normalizedMerchant == null
                    ? Set.of("PUBLIC", "PLATFORM_INTERNAL").contains(visibility)
                    : Set.of("PUBLIC", "MERCHANT_INTERNAL").contains(visibility)),
            ResponseCode.ILLEGAL_PARAMETER
        );
        KnowledgeBaseVO b = new KnowledgeBaseVO(UUID.randomUUID().toString(), text(name, "知识库名称", 100), normalizedMerchant, visibility);
        repository.createBase(b, actor);
        return b;
    }

    public List<KnowledgeBaseVO> bases() {
        return repository.bases();
    }

    public KnowledgeBaseVO base(String id) {
        require(id != null && !id.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        var b = repository.base(id);
        require(b != null, ResponseCode.NOT_FOUND);
        return b;
    }

    @Transactional(rollbackFor = Exception.class)
    public KnowledgeDocumentVO createDocument(String root, String base, String title, String content) {
        base(base);
        String normalizedRoot = root == null || root.isBlank() ? null : text(root, "文档根标识", 36);
        String normalizedTitle = text(title, "文档标题", 120);
        String body = text(content, "文档正文", 100000);
        require(body.indexOf('\0') < 0, ResponseCode.UPLOAD_INVALID);
        long contentBytes = body.getBytes(StandardCharsets.UTF_8).length;
        require(contentBytes > 0 && contentBytes <= MAX_OWNER_CONTENT_BYTES, ResponseCode.ILLEGAL_PARAMETER);
        repository.reserveDocumentQuota(base, contentBytes, MAX_OWNER_DOCUMENTS, MAX_OWNER_CONTENT_BYTES);
        return repository.createDocument(UUID.randomUUID().toString(), normalizedRoot, base, normalizedTitle, body);
    }

    public KnowledgeDocumentVO document(String id) {
        require(id != null && !id.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        var d = repository.document(id);
        require(d != null, ResponseCode.NOT_FOUND);
        return d;
    }

    public List<KnowledgeDocumentVO> documents(String base, int page, int size) {
        require(base != null && !base.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        return repository.documents(base, offset(page, size), size);
    }

    public long countDocuments(String base) {
        require(base != null && !base.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        return repository.countDocuments(base);
    }

    public List<KnowledgeScopeVO> visibleScope(List<String> bases) {
        List<KnowledgeScopeVO> scope = repository.visibleScope(bases);
        require(scope.size() <= 1000, ResponseCode.KNOWLEDGE_SCOPE_TOO_LARGE);
        return scope;
    }

    public List<KnowledgeDocumentVO> documentsByIds(List<String> ids) {
        require(ids != null && ids.size() <= 20 && ids.stream().allMatch(id -> id != null && !id.isBlank()), ResponseCode.ILLEGAL_PARAMETER);
        return ids.isEmpty() ? List.of() : repository.documentsByIds(ids.stream().distinct().toList());
    }

    @Transactional(rollbackFor = Exception.class)
    public KnowledgeIndexAttemptVO beginIndex(String id) {
        require(id != null && !id.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        repository.reserveIndexQuota(id, MAX_INDEX_PER_MINUTE, MAX_CONCURRENT_INDEXES);
        var attempt = new KnowledgeIndexAttemptVO(id, UUID.randomUUID().toString());
        repository.beginIndex(id, attempt.token());
        return attempt;
    }

    @Transactional(rollbackFor = Exception.class)
    public boolean completeIndex(KnowledgeIndexAttemptVO attempt, boolean ready, String error) {
        require(attempt != null, ResponseCode.ILLEGAL_PARAMETER);
        var status = ready ? KnowledgeIndexStatusEnumVO.READY : KnowledgeIndexStatusEnumVO.FAILED;
        String normalizedError = ready ? "" : sanitizeError(error);
        return repository.completeIndex(attempt, status.getCode(), normalizedError);
    }

    @Transactional(rollbackFor = Exception.class)
    public void publish(String id) {
        require(id != null && !id.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        var publication = repository.lockPublication(id);
        publication.publish();
        repository.savePublication(publication);
    }

    @Transactional(rollbackFor = Exception.class)
    public void withdraw(String id) {
        require(id != null && !id.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        var publication = repository.lockPublication(id);
        publication.withdraw();
        repository.savePublication(publication);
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
