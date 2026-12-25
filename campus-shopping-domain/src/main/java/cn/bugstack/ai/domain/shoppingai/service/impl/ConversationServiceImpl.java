package cn.bugstack.ai.domain.shoppingai.service.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.shoppingai.adapter.repository.IConversationRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.function.Supplier;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Conversation 领域能力；仓储仅维护对应业务事实。 */
@Service
public class ConversationServiceImpl implements IConversationService {

    private static final int MAX_AUTO_TITLE_CHARS = 22;
    private static final int MAX_SUMMARY_CHARS = 120;
    private static final Pattern CONSTRAINT_SUFFIX_PATTERN = Pattern.compile(
        "[（(][^）)]*(?:预算|优先同一家|优先同店|同店自提|校内自提|自提点现货|同一门店|同一家自提)[^）)]*[）)]"
    );
    private static final Pattern POLITE_PREFIX_PATTERN = Pattern.compile("^(?:请你帮我|麻烦帮我|请帮我|帮我|给我|我想买|想要|请问)[\\s，,、：:]*");
    private static final Pattern LEADING_PUNCTUATION_PATTERN = Pattern.compile("^[\\s，,。！？!?;；：:、]+");
    private static final Pattern TRAILING_PUNCTUATION_PATTERN = Pattern.compile("[\\s？?。！!，,；;：:、]+$");

    private final IConversationRepository repository;
    private final Clock clock;

    public ConversationServiceImpl(IConversationRepository repository, Clock clock) {
        this.repository = repository;
        this.clock = clock;
    }

    public ConversationVO conversation(String actor, String id, String question) {
        if (id == null || id.isBlank()) {
            String safeQuestion = text(question, "问题", 2000);
            String title = deriveConciseTitle(safeQuestion);
            ConversationVO c = new ConversationVO(UUID.randomUUID().toString(), actor, title, clock.instant());
            repository.createConversation(c);
            return c;
        }
        ConversationVO c = repository.conversation(id);
        require(c != null && actor.equals(c.userId()), ResponseCode.NOT_FOUND);
        return c;
    }

    public List<ConversationVO> conversations(String actor, int page, int size) {
        return repository.conversations(actor, cn.bugstack.ai.types.common.Checks.offset(page, size), size);
    }

    public List<MessageVO> messages(String actor, String id, int limit) {
        conversation(actor, id, "历史会话");
        require(limit > 0 && limit <= 100, ResponseCode.ILLEGAL_PARAMETER);
        return repository.messages(id, limit);
    }

    /** 租约通过单次 UPDATE 生效；远程模型调用期间没有数据库事务或行锁。 */
    public ConversationTurnVO beginTurn(String actor, String id, String question) {
        var conversation = conversation(actor, id, question);
        String token = UUID.randomUUID().toString();
        if (!repository.claimTurn(conversation.id(), actor, token)) {
            throw new AppException(ResponseCode.STATE_CONFLICT.getCode(), "当前会话正在生成回复，请等待本轮完成或停止后再提问");
        }
        return new ConversationTurnVO(conversation.id(), actor, token);
    }

    /** 必须与提案创建同事务提交；过期或被新请求替换的令牌不能写入消息。 */
    @Transactional(propagation = org.springframework.transaction.annotation.Propagation.MANDATORY)
    public void appendTurn(ConversationTurnVO turn, String question, String answer, String accessFingerprint) {
        appendTurn(turn, question, answer, List.of(), accessFingerprint);
    }

    @Transactional(propagation = org.springframework.transaction.annotation.Propagation.MANDATORY)
    public void appendTurn(ConversationTurnVO turn, String question, String answer, List<AiCitationVO> citations, String accessFingerprint) {
        appendTurn(turn, question, answer, citations, List.of(), accessFingerprint);
    }

    @Transactional(propagation = org.springframework.transaction.annotation.Propagation.MANDATORY)
    @Override
    public void appendTurn(
        ConversationTurnVO turn,
        String question,
        String answer,
        List<AiCitationVO> citations,
        List<MessageBlockVO> blocks,
        String accessFingerprint
    ) {
        appendTurn(turn, question, answer, citations, accessFingerprint, () -> blocks == null ? List.of() : blocks);
    }

    @Transactional(propagation = org.springframework.transaction.annotation.Propagation.MANDATORY)
    @Override
    public void appendTurn(
        ConversationTurnVO turn,
        String question,
        String answer,
        List<AiCitationVO> citations,
        String accessFingerprint,
        Supplier<List<MessageBlockVO>> blocksAfterTurnClaimed
    ) {
        appendTurn(turn, question, answer, citations, accessFingerprint, blocksAfterTurnClaimed, null);
    }

    @Transactional(propagation = org.springframework.transaction.annotation.Propagation.MANDATORY)
    @Override
    public void appendTurn(
        ConversationTurnVO turn,
        String question,
        String answer,
        List<AiCitationVO> citations,
        String accessFingerprint,
        Supplier<List<MessageBlockVO>> blocksAfterTurnClaimed,
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiTurnDiagnosticsVO diagnostics
    ) {
        List<AiCitationVO> safeCitations = citations == null ? List.of() : List.copyOf(citations);
        require(safeCitations.stream().allMatch(AiCitationVO::hasDocumentSnapshot), ResponseCode.KNOWLEDGE_NOT_READY);
        require(repository.finishTurn(turn), ResponseCode.STATE_CONFLICT);
        List<MessageBlockVO> resolvedBlocks = blocksAfterTurnClaimed == null ? List.of() : blocksAfterTurnClaimed.get();
        List<MessageBlockVO> safeBlocks = resolvedBlocks == null ? List.of() : List.copyOf(resolvedBlocks);
        String safeQuestion = text(question, "问题", 2000);
        Instant activeAt = clock.instant();
        repository.append(new MessageVO(UUID.randomUUID().toString(), turn.conversationId(), "user", safeQuestion, activeAt, null));
        repository.append(
            new MessageVO(
                UUID.randomUUID().toString(),
                turn.conversationId(),
                "assistant",
                text(answer, "回答", 10000),
                activeAt,
                accessFingerprint,
                safeCitations,
                true,
                true,
                safeBlocks,
                diagnostics
            )
        );
        require(repository.updateActivity(turn.conversationId(), turn.userId(), activeAt, summary(safeQuestion)), ResponseCode.STATE_CONFLICT);
    }

    public void releaseTurn(ConversationTurnVO turn) {
        repository.releaseTurn(turn);
    }

    public ConversationTurnStatusVO turnStatus(String actor, String id) {
        conversation(actor, id, "会话状态");
        return normalizeCancelTimestamp(repository.turnStatus(id, actor));
    }

    @Override
    public boolean isTurnTokenActive(String actor, String id, String turnToken) {
        if (actor == null || actor.isBlank() || id == null || id.isBlank() || turnToken == null || turnToken.isBlank()) {
            return false;
        }
        return repository.isTurnTokenActive(id.trim(), actor.trim(), turnToken.trim());
    }

    public ConversationTurnStatusVO requestTurnCancel(String actor, String id) {
        conversation(actor, id, "取消会话轮次");
        repository.requestTurnCancel(id, actor);
        return normalizeCancelTimestamp(repository.turnStatus(id, actor));
    }

    @Override
    public ConversationVO renameConversation(String actor, String id, String title) {
        String cleanActor = text(actor, "用户编号", 64);
        String cleanId = text(id, "会话编号", 64);
        require(title != null && !hasAnyControlChar(title), ResponseCode.ILLEGAL_PARAMETER);
        String cleanTitle = text(title, "会话标题", 60);
        ConversationVO existing = repository.conversation(cleanId);
        require(existing != null && cleanActor.equals(existing.userId()), ResponseCode.NOT_FOUND);
        if (!cleanTitle.equals(existing.title())) {
            require(repository.renameConversation(cleanId, cleanActor, cleanTitle), ResponseCode.NOT_FOUND);
        }
        ConversationVO refreshed = repository.conversation(cleanId);
        if (refreshed != null && cleanActor.equals(refreshed.userId())) {
            return refreshed;
        }
        return new ConversationVO(existing.id(), existing.userId(), cleanTitle, existing.createdAt(), existing.lastActiveAt(), existing.summary());
    }

    private static boolean hasAnyControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    private ConversationTurnStatusVO normalizeCancelTimestamp(ConversationTurnStatusVO status) {
        if (status == null) return null;
        if ("CANCEL_REQUESTED".equals(status.status()) && status.cancelRequestedAt() == null) {
            return new ConversationTurnStatusVO(status.conversationId(), status.status(), clock.instant());
        }
        return status;
    }

    /** 确定性提炼紧凑会话标题（<= 22 字），去除注入约束后缀、寒暄前缀与末尾标点；空结果安全回退原句。 */
    public static String deriveConciseTitle(String rawQuestion) {
        if (rawQuestion == null) return "";
        String normalizedRaw = rawQuestion.replaceAll("\\s+", " ").trim();
        if (normalizedRaw.isEmpty()) return "";

        String cleaned = stripConstraintSuffixes(normalizedRaw);
        String previous;
        do {
            previous = cleaned;
            cleaned = POLITE_PREFIX_PATTERN.matcher(cleaned).replaceFirst("");
            cleaned = LEADING_PUNCTUATION_PATTERN.matcher(cleaned).replaceFirst("");
            cleaned = TRAILING_PUNCTUATION_PATTERN.matcher(cleaned).replaceFirst("");
            cleaned = cleaned.replaceAll("\\s+", " ").trim();
        } while (!cleaned.equals(previous) && !cleaned.isEmpty());

        if (cleaned.isEmpty()) {
            String fallback = TRAILING_PUNCTUATION_PATTERN.matcher(normalizedRaw).replaceFirst("").trim();
            cleaned = fallback.isEmpty() ? normalizedRaw : fallback;
        }
        return condenseToMaxLength(cleaned, MAX_AUTO_TITLE_CHARS);
    }

    private static String stripConstraintSuffixes(String normalized) {
        if (normalized == null || normalized.isEmpty()) return "";
        String stripped = CONSTRAINT_SUFFIX_PATTERN.matcher(normalized).replaceAll(" ");
        return stripped.replaceAll("\\s+", " ").trim();
    }

    private static String condenseToMaxLength(String text, int maxChars) {
        if (text.length() <= maxChars) return text;
        int minBreak = Math.min(maxChars - 2, 12);
        for (int i = maxChars - 1; i >= minBreak; i--) {
            char ch = text.charAt(i);
            if (ch == '，' || ch == ',' || ch == '；' || ch == ';' || ch == '。' || ch == '、' || ch == ' ') {
                String prefix = TRAILING_PUNCTUATION_PATTERN.matcher(text.substring(0, i)).replaceFirst("").trim();
                if (!prefix.isEmpty() && prefix.length() <= maxChars) {
                    return prefix;
                }
            }
        }
        String head = TRAILING_PUNCTUATION_PATTERN.matcher(text.substring(0, maxChars - 1))
            .replaceFirst("")
            .trim();
        if (head.isEmpty()) {
            return text.substring(0, maxChars);
        }
        return head + "…";
    }

    private String summary(String question) {
        String normalizedRaw = question == null ? "" : question.replaceAll("\\s+", " ").trim();
        if (normalizedRaw.isEmpty()) return "";
        String cleaned = stripConstraintSuffixes(normalizedRaw);
        cleaned = TRAILING_PUNCTUATION_PATTERN.matcher(cleaned).replaceFirst("").trim();
        String base = cleaned.isEmpty() ? normalizedRaw : cleaned;
        return base.length() <= MAX_SUMMARY_CHARS ? base : base.substring(0, MAX_SUMMARY_CHARS - 1).stripTrailing() + "…";
    }
}
