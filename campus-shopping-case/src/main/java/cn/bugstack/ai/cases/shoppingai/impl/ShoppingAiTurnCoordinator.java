package cn.bugstack.ai.cases.shoppingai.impl;

import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.cases.shoppingai.model.KnowledgeDebugResult;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.service.GenUiAuthoritySanitizer;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.domain.shoppingai.service.RecommendationPolicy;
import cn.bugstack.ai.domain.shoppingai.service.ShoppingAnswerPolicy;
import cn.bugstack.ai.domain.shoppingai.service.SkuConstraintPolicy;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.function.LongConsumer;
import java.util.function.LongSupplier;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * 导购轮次协调器（包级私有协作者）：
 * 统一负责输入净化、上下文与知识范围装配、流式/同步远程执行、中断安全 600 秒租约清理、
 * 幻觉 SKU 剔除、降级文案脱敏与短事务提交收口；绝不开启数据库长事务。
 */
final class ShoppingAiTurnCoordinator {

    private static final Logger log = LoggerFactory.getLogger(ShoppingAiTurnCoordinator.class);

    static final int MAX_ID_LENGTH = 64;
    static final int MAX_CHAT_QUESTION_LENGTH = 2000;
    static final int MAX_DEBUG_QUESTION_LENGTH = 1000;
    static final int HISTORY_CONTEXT_LIMIT = 12;
    static final int HISTORY_VIEW_LIMIT = 100;
    static final int MAX_PREVIEW_ITEMS = 6;
    static final int MAX_WARNING_LENGTH = 200;
    static final String REDACTED_WARNING_FALLBACK = "智能服务已降级为安全模式，未执行任何购物操作。";

    private static final int MAX_RAW_PROMPT_PADDING = 128;
    private static final int MAX_REASON_LENGTH = 120;
    private static final long CANCEL_POLL_INTERVAL_NANOS = 200_000_000L;
    private static final Pattern REPLACEMENT_PATTERN = Pattern.compile("换一个|换一款|还有别的|类似的|便宜点|便宜一些|更便宜");
    private static final Pattern SENSITIVE_DIAGNOSTIC_PATTERN = Pattern.compile(
        "(?is)(?:" +
            "bearer\\s+[a-z0-9._\\-+/=]{4,}" +
            "|(?:^|[^a-z0-9])sk-[a-z0-9_\\-]{6,}" +
            "|\\bx-service-key\\b" +
            "|(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|authorization)\\s*[:=]" +
            "|(?:https?|rediss?|mysql|postgres(?:ql)?|mongodb|amqps?|wss?|ftp)://\\S+" +
            "|[a-z][a-z0-9+.\\-]*://[^\\s/@]+:[^\\s/@]+@\\S+" +
            "|jdbc:[a-z0-9_:\\-/]+" +
            "|\\b(?:127\\.0\\.0\\.1|localhost):\\d+" +
            "|traceback\\s*\\(most recent call last\\)" +
            "|file\\s+\"[^\"]+\\.py\",\\s*line\\s+\\d+" +
            "|\\bcaused by:" +
            "|\\bat\\s+[a-z0-9_.$]+\\([a-z0-9_.$]+\\.java:\\d+\\)" +
            "|\\b(?:java|javax|jakarta|org\\.springframework|org\\.apache|com\\.mysql|" +
            "cn\\.bugstack|org\\.redisson|io\\.lettuce|com\\.zaxxer|org\\.mybatis)\\.[a-z0-9_.$]+(?:exception|error)\\b" +
            "|\\b(?:select\\s+.+\\s+from|insert\\s+into|update\\s+\\S+\\s+set|delete\\s+from)\\b" +
            "|\\bhttp/\\d(?:\\.\\d)?\\s+[45]\\d\\d\\b" +
            "|\"(?:error|detail|stack|trace)\"\\s*:" +
            ")"
    );

    private final KnowledgeEgressPolicy egress;
    private final IConversationService conversations;
    private final IProposalService proposals;
    private final IAiEnginePort engine;
    private final IKnowledgeCase knowledge;
    private final Clock clock;
    private final IConversationTurnCase turns;
    private final IOrderQueryCase orderQuery;
    private final CandidateResolver candidateResolver;
    private final EvidenceAssembler evidenceAssembler;
    private final LongSupplier proposalMinutesSupplier;

    ShoppingAiTurnCoordinator(
        KnowledgeEgressPolicy egress,
        IConversationService conversations,
        IProposalService proposals,
        IAiEnginePort engine,
        IKnowledgeCase knowledge,
        Clock clock,
        IConversationTurnCase turns,
        IOrderQueryCase orderQuery,
        CandidateResolver candidateResolver,
        EvidenceAssembler evidenceAssembler,
        LongSupplier proposalMinutesSupplier
    ) {
        this.egress = egress;
        this.conversations = conversations;
        this.proposals = proposals;
        this.engine = engine;
        this.knowledge = knowledge;
        this.clock = clock;
        this.turns = turns;
        this.orderQuery = orderQuery;
        this.candidateResolver = candidateResolver;
        this.evidenceAssembler = evidenceAssembler;
        this.proposalMinutesSupplier = proposalMinutesSupplier;
    }

    /** 校验非空标识符：拒绝 NUL/CR/LF 等所有控制字符与超长输入。 */
    static String cleanId(String value, String field) {
        require(value != null && !hasAnyControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, MAX_ID_LENGTH);
    }

    /** 校验可选会话编号：null 或空串视为新建会话；空白串、控制字符或超长一律拒绝。 */
    static String cleanOptionalId(String value, String field) {
        if (value == null || value.isEmpty()) return null;
        return cleanId(value, field);
    }

    /** 校验提问正文：允许正常换行/制表符，拒绝 NUL/ESC/BEL 等非法控制字符与超长输入。 */
    static String cleanPrompt(String value, String field, int maxLength) {
        require(value != null && !hasDisallowedControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        require(value.length() <= maxLength + MAX_RAW_PROMPT_PADDING, ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, maxLength);
    }

    static String scopeFingerprint(List<KnowledgeScopeVO> docs) {
        return Fingerprints.of(docs.stream().map(KnowledgeScopeVO::id).sorted().toArray());
    }

    static List<MessageVO> boundHistory(List<MessageVO> rawMessages, int limit) {
        if (rawMessages == null || rawMessages.isEmpty() || limit <= 0) return List.of();
        List<MessageVO> nonNull = rawMessages
            .stream()
            .filter(m -> m != null)
            .toList();
        if (nonNull.size() <= limit) return nonNull;
        return List.copyOf(nonNull.subList(nonNull.size() - limit, nonNull.size()));
    }

    List<KnowledgeScopeVO> safeReadableScope(String actor) {
        return Optional.ofNullable(knowledge.readableScope(actor)).orElse(List.of());
    }

    List<MessageVO> loadHistory(String actor, String conversationId) {
        List<KnowledgeScopeVO> readable = safeReadableScope(actor);
        List<MessageVO> messages = boundHistory(conversations.messages(actor, conversationId, HISTORY_VIEW_LIMIT), HISTORY_VIEW_LIMIT);
        return evidenceAssembler.sanitizeHistory(actor, messages, scopeFingerprint(readable), readable);
    }

    AiQueryEntity buildDebugQuery(String question, List<KnowledgeScopeVO> readable, AiRecallVO recall) {
        require(recall != null, ResponseCode.AI_UNAVAILABLE);
        return new AiQueryEntity(
            question,
            readable.stream().map(KnowledgeScopeVO::id).toList(),
            List.of(),
            List.of(),
            recall.query(),
            List.of(),
            externalAllowedDocumentIds(readable)
        );
    }

    KnowledgeDebugResult assembleDebugResult(
        String actor,
        String fingerprint,
        String question,
        AiRecallVO recall,
        AiAnswerVO answer,
        boolean answerPreview,
        long startedNanos
    ) {
        require(answer != null, ResponseCode.AI_UNAVAILABLE);
        List<KnowledgeScopeVO> current = safeReadableScope(actor);
        require(fingerprint.equals(scopeFingerprint(current)), ResponseCode.KNOWLEDGE_NOT_READY);
        List<AiCitationVO> rawCitations = answer.citations() == null ? List.of() : answer.citations();
        require(rawCitations.stream().allMatch(c -> c != null), ResponseCode.KNOWLEDGE_NOT_READY);
        List<AiCitationVO> citations = evidenceAssembler.verifyOutput(actor, rawCitations, current);
        Map<String, String> visibilityByDoc = current
            .stream()
            .collect(Collectors.toMap(KnowledgeScopeVO::id, KnowledgeScopeVO::visibility, (first, second) -> first));
        boolean hasNonPublicCitation = citations.stream().anyMatch(c -> !"PUBLIC".equals(visibilityByDoc.get(c.documentId())));
        // 内部文档即便临时放行外发，调试预览正文也不得透出未脱敏原文片段或下游敏感诊断，统一改用已脱敏引用摘要。
        boolean safePreviewCopy = isSafeNaturalAnswer(answer.answer());
        String preview = !answerPreview
            ? null
            : hasNonPublicCitation || !safePreviewCopy
              ? ShoppingAnswerPolicy.evidenceAnswer(citations)
              : answer.answer().trim();
        String warning = sanitizeWarning(answer.warning(), question);
        if (!answerPreview && (warning == null || warning.isBlank())) {
            warning = "未请求回答预览；排名仅用于检索调试，不代表答案正确性。";
        }
        return new KnowledgeDebugResult(
            sanitizeRewrittenQuery(recall.query()),
            answer.retrievalMode(),
            answer.mode(),
            preview,
            warning,
            citations,
            Duration.ofNanos(System.nanoTime() - startedNanos).toMillis()
        );
    }

    /**
     * 执行完整导购轮次（同步或流式）：
     * 获取 600 秒 turn_token 租约后执行远程 AI 与事实复核；仅在短事务原子提交成功后视作已完成，
     * 任何失败、取消、线程中断或 Error 路径都在 finally 中以中断安全方式释放租约。
     */
    ChatResult runTurn(
        String cleanActor,
        String conversationId,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        LongConsumer progress
    ) {
        return runTurn(
            cleanActor,
            conversationId,
            question,
            conversationReady,
            stageListener,
            deltaListener,
            proposalPreviewListener,
            resetListener,
            null,
            progress
        );
    }

    ChatResult runTurn(
        String cleanActor,
        String conversationId,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<Map<String, Object>> uiPatchListener,
        LongConsumer progress
    ) {
        String cleanConversationId = cleanOptionalId(conversationId, "会话编号");
        String normalizedQuestion = cleanPrompt(question, "问题", MAX_CHAT_QUESTION_LENGTH);
        ConversationTurnVO turn = beginOwnedTurn(cleanActor, cleanConversationId, normalizedQuestion);
        boolean completed = false;
        Throwable failure = null;
        try {
            if (conversationReady != null) conversationReady.accept(turn.conversationId());
            ChatResult result = executeTurn(
                cleanActor,
                turn,
                normalizedQuestion,
                stageListener,
                deltaListener,
                proposalPreviewListener,
                resetListener,
                uiPatchListener,
                progress
            );
            completed = true;
            return result;
        } catch (RuntimeException ex) {
            RuntimeException classified = classifyTurnFailure(turn.conversationId(), ex);
            failure = classified;
            throw classified;
        } catch (Error fatal) {
            failure = fatal;
            throw fatal;
        } finally {
            // 成功提交已经在短事务中原子释放租约；仅未完成路径做 turn_token 条件释放，不能误清除后继请求。
            if (!completed) {
                releaseTurnSafely(turn, failure);
            }
        }
    }

    /** 对直接通过 IAiEnginePort 执行的调用做统一失败分类与脱敏，保留中断标记，绝不泄露下游正文或凭据。 */
    RuntimeException classifyEngineFailure(String stage, String conversationId, RuntimeException failure) {
        if (failure instanceof AiTurnCancelledException cancelled) return cancelled;
        if (hasInterruptedCause(failure)) {
            Thread.currentThread().interrupt();
        }
        if (failure instanceof AppException business) {
            return sanitizeOperationalException(business);
        }
        log.warn("AI 下游调用异常 stage={} conversationId={} diagnostic={}", stage, safeLogId(conversationId), FailureDiagnostics.describe(failure));
        return new AppException(ResponseCode.AI_UNAVAILABLE, failure);
    }

    private ConversationTurnVO beginOwnedTurn(String cleanActor, String cleanConversationId, String normalizedQuestion) {
        ConversationTurnVO turn = conversations.beginTurn(cleanActor, cleanConversationId, normalizedQuestion);
        require(
            turn != null && turn.conversationId() != null && !turn.conversationId().isBlank() && turn.token() != null && !turn.token().isBlank(),
            ResponseCode.STATE_CONFLICT
        );
        if (!cleanActor.equals(turn.userId())) {
            throw new AppException(ResponseCode.AUTH_FORBIDDEN);
        }
        if (cleanConversationId != null && !cleanConversationId.equals(turn.conversationId())) {
            AppException mismatch = new AppException(ResponseCode.STATE_CONFLICT);
            releaseTurnSafely(turn, mismatch);
            throw mismatch;
        }
        return turn;
    }

    private ChatResult executeTurn(
        String actor,
        ConversationTurnVO turn,
        String question,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<Map<String, Object>> uiPatchListener,
        LongConsumer progress
    ) {
        String conversation = turn.conversationId();
        if (orderQuery != null && ShoppingAnswerPolicy.personalOrderInquiry(question)) {
            return answerPersonalOrderInquiry(actor, turn, question, stageListener, deltaListener, uiPatchListener);
        }
        if (stageListener != null) stageListener.accept("recall");
        TurnContext context = assembleContext(actor, conversation, question);

        ensureTurnActive(actor, conversation);
        if (stageListener != null) stageListener.accept("generating");
        StreamEmissionState emission = new StreamEmissionState();
        AiAnswerVO answer = invokeAiEngine(actor, context, deltaListener, proposalPreviewListener, resetListener, uiPatchListener, progress, emission);
        require(answer != null, ResponseCode.AI_UNAVAILABLE);

        ensureTurnActive(actor, conversation);
        if (stageListener != null) stageListener.accept("verifying");
        // 远程响应返回前重新校验整个知识授权快照，撤权/撤稿期间不输出已生成内容。
        List<KnowledgeScopeVO> current = safeReadableScope(actor);
        require(context.fingerprint().equals(scopeFingerprint(current)), ResponseCode.KNOWLEDGE_NOT_READY);
        List<AiCitationVO> rawCitations = answer.citations() == null ? List.of() : answer.citations();
        require(rawCitations.stream().allMatch(c -> c != null), ResponseCode.KNOWLEDGE_NOT_READY);
        List<AiCitationVO> citations = evidenceAssembler.verifyOutput(actor, rawCitations, current);
        List<AiRecommendationVO> rawRecommendations = answer.recommendations() == null ? List.of() : answer.recommendations();
        List<ProposalItemVO> items = reconcileProposalItems(context, rawRecommendations);
        Map<String, String> visibilityByDoc = current
            .stream()
            .collect(Collectors.toMap(KnowledgeScopeVO::id, KnowledgeScopeVO::visibility, (first, second) -> first));
        boolean hasNonPublicCitation = citations.stream().anyMatch(c -> !"PUBLIC".equals(visibilityByDoc.get(c.documentId())));
        AiAnswerVO safe = buildSafeAnswer(context, answer, citations, rawRecommendations, items, current);

        // 落库前执行最终权限与轮次活性复核，确保撤销授权或迟到取消绝不写入旧结果。
        require(context.fingerprint().equals(scopeFingerprint(safeReadableScope(actor))), ResponseCode.KNOWLEDGE_NOT_READY);
        ensureTurnActive(actor, conversation);
        ProposalVO proposal = completeTurn(actor, turn, question, safe.answer(), items, citations, context.fingerprint());
        reconcileStreamEmission(conversation, safe.answer(), items, deltaListener, resetListener, emission);
        emitFinalAuthoritativeUiPatch(conversation, safe, items, citations, context, proposal, hasNonPublicCitation, emission, uiPatchListener);
        return new ChatResult(conversation, safe, proposal);
    }

    private TurnContext assembleContext(String actor, String conversationId, String question) {
        List<KnowledgeScopeVO> documents = safeReadableScope(actor);
        String fingerprint = scopeFingerprint(documents);
        Map<String, String> visibilityByDoc = documents
            .stream()
            .collect(Collectors.toMap(KnowledgeScopeVO::id, KnowledgeScopeVO::visibility, (first, second) -> first));
        List<MessageVO> rawHistory = boundHistory(conversations.messages(actor, conversationId, HISTORY_CONTEXT_LIMIT), HISTORY_CONTEXT_LIMIT);
        List<MessageVO> history = evidenceAssembler.sanitizeHistory(actor, rawHistory, fingerprint, documents);
        AiRecallVO recall;
        try {
            recall = engine.recall(question, history);
        } catch (RuntimeException ex) {
            throw classifyEngineFailure("recall", conversationId, ex);
        }
        require(recall != null, ResponseCode.AI_UNAVAILABLE);
        ProposalVO prior = Optional.ofNullable(proposals.proposals(actor, conversationId))
            .orElse(List.of())
            .stream()
            .filter(
                p -> p != null && (p.userId() == null || actor.equals(p.userId())) && (p.conversationId() == null || conversationId.equals(p.conversationId()))
            )
            .findFirst()
            .orElse(null);
        CandidateResolver.CandidateSnapshot candidateSnapshot = candidateResolver.resolve(question, recall, prior);
        AiQueryEntity aiQuery = new AiQueryEntity(
            question,
            documents.stream().map(KnowledgeScopeVO::id).toList(),
            candidateSnapshot.candidates(),
            history,
            recall.query(),
            candidateSnapshot.semanticSkuIds(),
            externalAllowedDocumentIds(documents)
        );
        return new TurnContext(
            conversationId,
            question,
            fingerprint,
            history,
            candidateSnapshot,
            aiQuery,
            ShoppingAnswerPolicy.knowledgeQuestion(question),
            visibilityByDoc
        );
    }

    /** 零延迟直通 + 64 字已发尾窗快检（不叠加二次 hold-back 缓冲）；命中风险即刻中断原流并交终态发 reset。 */
    private AiAnswerVO invokeAiEngine(
        String actor,
        TurnContext context,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<Map<String, Object>> uiPatchListener,
        LongConsumer progress,
        StreamEmissionState emission
    ) {
        AtomicLong lastCancellationCheck = new AtomicLong(0);
        Runnable throttledTurnCheck = () -> {
            long now = System.nanoTime();
            long previous = lastCancellationCheck.get();
            if (previous == 0 || now - previous >= CANCEL_POLL_INTERVAL_NANOS) {
                if (lastCancellationCheck.compareAndSet(previous, now)) {
                    ensureTurnActive(actor, context.conversationId());
                }
            }
        };
        LongConsumer guardedProgress =
            progress == null
                ? null
                : bytes -> {
                      throttledTurnCheck.run();
                      progress.accept(bytes);
                  };
        Consumer<String> guardedDelta =
            deltaListener == null
                ? null
                : delta -> {
                      throttledTurnCheck.run();
                      if (delta == null || delta.isEmpty() || emission.streamAborted) return;
                      String window = emission.emittedTail.toString() + delta;
                      if (isUnsafeStreamFragment(delta, window)) {
                          emission.streamAborted = true;
                          emission.emittedTail.setLength(0);
                          log.warn("ai_stream_gate_bypass_triggered conversationId={} reason=SENSITIVE_DELTA_WINDOW", safeLogId(context.conversationId()));
                          return;
                      }
                      emission.appendEmitted(delta);
                      deltaListener.accept(delta);
                  };
        Consumer<AiStreamResetVO> guardedReset =
            resetListener == null
                ? null
                : reset -> {
                      throttledTurnCheck.run();
                      if (reset == null || emission.streamAborted) return;
                      String replacement = reset.replacementText();
                      if (isUnsafeStreamFragment(replacement, replacement)) {
                          emission.streamAborted = true;
                          emission.emittedTail.setLength(0);
                          log.warn("ai_stream_gate_bypass_triggered conversationId={} reason=SENSITIVE_RESET_PAYLOAD", safeLogId(context.conversationId()));
                          return;
                      }
                      emission.applyReset(replacement, reset.clearPreview());
                      resetListener.accept(reset);
                  };
        Consumer<AiProposalPreviewVO> verifiedPreviewForwarder = null;
        if (proposalPreviewListener != null) {
            Map<String, ProposalItemVO> quotesBySku = indexQuotesBySku(context.candidateSnapshot().quotes());
            Map<String, Long> available = context.candidateSnapshot().available();
            verifiedPreviewForwarder = rawPreview -> {
                throttledTurnCheck.run();
                if (
                    emission.streamAborted ||
                    context.knowledgeOnly() ||
                    rawPreview == null ||
                    rawPreview.recommendations() == null ||
                    rawPreview.recommendations().isEmpty()
                ) {
                    return;
                }
                List<ProposalItemVO> verifiedItems = verifyProposalPreview(rawPreview, quotesBySku, available);
                if (!verifiedItems.isEmpty()) {
                    emission.previewEmitted = true;
                    proposalPreviewListener.accept(verifiedItems);
                }
            };
        }
        Consumer<Map<String, Object>> guardedUiPatch = null;
        if (uiPatchListener != null) {
            Map<String, GenUiAuthoritySanitizer.AuthoritativeQuote> liveQuotes = GenUiAuthoritySanitizer.buildLiveQuoteMap(
                context.candidateSnapshot().quotes(),
                context.candidateSnapshot().available(),
                context.candidateSnapshot().candidates()
            );
            guardedUiPatch = rawPatch -> {
                throttledTurnCheck.run();
                if (rawPatch == null || emission.streamAborted) return;
                if (hasNonPublicCitationInPatch(rawPatch, context.visibilityByDoc())) {
                    emission.streamAborted = true;
                    log.warn("ai_stream_gate_bypass_triggered conversationId={} reason=NON_PUBLIC_UI_CITATION", safeLogId(context.conversationId()));
                    return;
                }
                Map<String, Object> sanitized = emission.sanitizer.sanitizePatch(rawPatch, liveQuotes, null, false);
                if (emission.sanitizer.lastPatchBlockedSensitive()) {
                    emission.streamAborted = true;
                    emission.emittedTail.setLength(0);
                    log.warn("ai_stream_gate_bypass_triggered conversationId={} reason=SENSITIVE_UI_PATCH", safeLogId(context.conversationId()));
                    return;
                }
                if (sanitized != null) {
                    emission.recordUiPatch(sanitized);
                    uiPatchListener.accept(sanitized);
                }
            };
        }
        try {
            if (progress == null && deltaListener == null && proposalPreviewListener == null && resetListener == null && uiPatchListener == null) {
                return engine.query(context.aiQuery());
            }
            if (uiPatchListener != null && engine.supportsUiPatch()) {
                return engine.queryStream(context.aiQuery(), guardedProgress, guardedDelta, verifiedPreviewForwarder, guardedReset, guardedUiPatch);
            }
            if (resetListener != null && engine.supportsStreamReset()) {
                return engine.queryStream(context.aiQuery(), guardedProgress, guardedDelta, verifiedPreviewForwarder, guardedReset);
            }
            if (verifiedPreviewForwarder == null) return engine.queryStream(context.aiQuery(), guardedProgress, guardedDelta);
            return engine.queryStream(context.aiQuery(), guardedProgress, guardedDelta, verifiedPreviewForwarder);
        } catch (RuntimeException ex) {
            String stage =
                progress == null && deltaListener == null && proposalPreviewListener == null && resetListener == null && uiPatchListener == null
                    ? "query"
                    : "stream";
            throw classifyEngineFailure(stage, context.conversationId(), ex);
        }
    }

    private static boolean isUnsafeStreamFragment(String fragment, String window) {
        return (
            hasDisallowedControlChar(fragment) ||
            containsSensitiveDiagnostic(fragment) ||
            containsSensitiveDiagnostic(window) ||
            (!window.isBlank() && !ShoppingAnswerPolicy.isSafeNaturalAnswer(window))
        );
    }

    /** 终态正文一致性收口：若流曾被安全中断，或终态安全正文/提案与已发流不一致，则发独立 reset(clearPreview=true, replacementText=safeText)。 */
    private void reconcileStreamEmission(
        String conversationId,
        String safeAnswer,
        List<ProposalItemVO> finalItems,
        Consumer<String> deltaListener,
        Consumer<AiStreamResetVO> resetListener,
        StreamEmissionState emission
    ) {
        if (deltaListener == null && resetListener == null) return;
        String safeText = safeAnswer == null ? "" : safeAnswer;
        String emitted = emission.emittedText.toString();
        boolean previewInvalidated = emission.previewEmitted && (finalItems == null || finalItems.isEmpty());
        if (emission.streamAborted) {
            emission.reconciled = true;
            if (resetListener != null) resetListener.accept(new AiStreamResetVO("JAVA_STREAM_GUARD_ABORTED", true, safeText));
            return;
        }
        if (emission.emittedAnyLiveDelta && (!safeText.startsWith(emitted) || previewInvalidated)) {
            emission.reconciled = true;
            String reason = previewInvalidated ? "PREVIEW_INVALIDATED" : "FINAL_ANSWER_RECONCILED";
            log.warn("ai_stream_gate_bypass_triggered conversationId={} reason={}", safeLogId(conversationId), reason);
            if (resetListener != null) resetListener.accept(new AiStreamResetVO(reason, true, safeText));
            return;
        }
        if (emission.emittedAnyLiveDelta && safeText.length() > emitted.length() && deltaListener != null) {
            deltaListener.accept(safeText.substring(emitted.length()));
        } else if (!emission.emittedAnyLiveDelta && previewInvalidated && resetListener != null) {
            emission.reconciled = true;
            log.warn("ai_stream_gate_bypass_triggered conversationId={} reason=PREVIEW_INVALIDATED", safeLogId(conversationId));
            resetListener.accept(new AiStreamResetVO("PREVIEW_INVALIDATED", true, safeText));
        }
    }

    /** 在提案短事务落库后向前端下发终态权威 ui_patch（final=true），严格以 Java 实时报价与持久化 PENDING 提案水合。 */
    private static void emitFinalAuthoritativeUiPatch(
        String conversationId,
        AiAnswerVO safe,
        List<ProposalItemVO> items,
        List<AiCitationVO> citations,
        TurnContext context,
        ProposalVO proposal,
        boolean hasNonPublicCitation,
        StreamEmissionState emission,
        Consumer<Map<String, Object>> uiPatchListener
    ) {
        if (uiPatchListener == null) return;
        boolean resetSurface = emission.streamAborted || hasNonPublicCitation || emission.reconciled || !emission.uiEmitted;
        int finalRevision = resetSurface ? emission.uiRevision + 1 : emission.uiRevision;
        Map<String, GenUiAuthoritySanitizer.AuthoritativeQuote> liveQuotes = GenUiAuthoritySanitizer.buildLiveQuoteMap(
            context.candidateSnapshot().quotes(),
            context.candidateSnapshot().available(),
            context.candidateSnapshot().candidates()
        );
        List<AiCitationVO> safeUiCitations = hasNonPublicCitation ? List.of() : citations;
        Map<String, Object> finalPatch = emission.sanitizer.buildFinalAuthoritativePatch(
            conversationId,
            finalRevision,
            safe.answer(),
            items,
            safeUiCitations,
            liveQuotes,
            proposal,
            resetSurface
        );
        if (finalPatch != null) {
            emission.recordUiPatch(finalPatch);
            uiPatchListener.accept(finalPatch);
        }
    }

    private static boolean hasNonPublicCitationInPatch(Map<String, Object> rawPatch, Map<String, String> visibilityByDoc) {
        if (rawPatch == null) return false;
        Object rawOps = rawPatch.get("ops");
        if (!(rawOps instanceof List<?> ops)) return false;
        for (Object item : ops) {
            if (!(item instanceof Map<?, ?> opMap)) continue;
            Object op = opMap.get("op");
            if ("upsert_data".equals(op)) {
                Object pathObj = opMap.get("path") != null ? opMap.get("path") : opMap.get("key");
                if (pathObj instanceof String path && path.startsWith("citation:")) {
                    String docId = path.substring("citation:".length()).trim();
                    if (!"PUBLIC".equals(visibilityByDoc.get(docId))) return true;
                }
            }
            if (opMap.get("props") instanceof Map<?, ?> props) {
                for (Map.Entry<?, ?> entry : props.entrySet()) {
                    if (!(entry.getKey() instanceof String rawKey)) continue;
                    String low = rawKey.trim().toLowerCase(java.util.Locale.ROOT);
                    if (
                        ("docref".equals(low) || "citationref".equals(low) || "doc".equals(low) || "documentid".equals(low)) &&
                        entry.getValue() instanceof String rawDoc &&
                        !rawDoc.isBlank()
                    ) {
                        String docId = extractCitationDocId(rawDoc);
                        if (!"PUBLIC".equals(visibilityByDoc.get(docId))) return true;
                    }
                }
            }
        }
        return false;
    }

    private static String extractCitationDocId(String raw) {
        String s = raw.trim();
        if (s.startsWith("$citation:")) s = s.substring(10);
        else if (s.startsWith("citation:")) s = s.substring(9);
        else if (s.startsWith("$doc:")) s = s.substring(5);
        else if (s.startsWith("doc:")) s = s.substring(4);
        else if (s.startsWith("$")) s = s.substring(1);
        return s;
    }

    /** 提案预览只允许输出经过 Java 报价与实时库存复核的候选 SKU，杜绝模型幻觉 SKU 或伪造价格穿透。 */
    List<ProposalItemVO> verifyProposalPreview(AiProposalPreviewVO preview, Map<String, ProposalItemVO> quotesBySku, Map<String, Long> available) {
        if (preview == null || preview.recommendations() == null || preview.recommendations().isEmpty()) return List.of();
        List<ProposalItemVO> verified = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        for (AiRecommendationVO rec : preview.recommendations()) {
            if (verified.size() >= MAX_PREVIEW_ITEMS) break;
            if (
                rec == null || rec.skuId() == null || hasAnyControlChar(rec.skuId()) || rec.quantity() < 1 || rec.quantity() > 99 || !seen.add(rec.skuId())
            ) continue;
            ProposalItemVO quote = quotesBySku.get(rec.skuId());
            if (!isLiveSellableQuote(quote)) continue;
            long avail = available.getOrDefault(rec.skuId(), 0L);
            if (avail <= 0L) continue;
            int qty = Math.max(1, Math.min(rec.quantity(), (int) Math.min(99L, avail)));
            String reason = sanitizeReason(rec.reason(), quote.specKey());
            verified.add(
                new ProposalItemVO(
                    quote.skuId(),
                    quote.merchantId(),
                    quote.title(),
                    quote.specKey(),
                    quote.priceCent(),
                    quote.quoteVersion(),
                    qty,
                    quote.imageUrl(),
                    quote.productId(),
                    reason
                )
            );
        }
        return List.copyOf(verified);
    }

    /** 最终提案条目必须经过 RecommendationPolicy 与 Java 实时候选快照双重校验，零幻觉 SKU 穿透。 */
    private List<ProposalItemVO> reconcileProposalItems(TurnContext context, List<AiRecommendationVO> rawRecommendations) {
        if (context.knowledgeOnly() || rawRecommendations.isEmpty()) return List.of();
        List<AiRecommendationVO> cleanRecommendations = rawRecommendations
            .stream()
            .filter(r -> r != null && r.skuId() != null && !hasAnyControlChar(r.skuId()))
            .toList();
        if (cleanRecommendations.isEmpty()) return List.of();
        List<ProposalItemVO> quotes = context.candidateSnapshot().quotes();
        Map<String, Long> available = context.candidateSnapshot().available();
        List<String> userHistory = context
            .history()
            .stream()
            .filter(m -> "user".equals(m.role()))
            .map(MessageVO::content)
            .toList();
        List<ProposalItemVO> selected = RecommendationPolicy.select(cleanRecommendations, quotes, available, context.question(), userHistory);
        if (selected.isEmpty()) return List.of();
        Map<String, ProposalItemVO> quotesBySku = indexQuotesBySku(quotes);
        List<ProposalItemVO> reconciled = new ArrayList<>(selected.size());
        Set<String> seen = new HashSet<>();
        for (ProposalItemVO item : selected) {
            if (item == null || item.skuId() == null || !seen.add(item.skuId())) continue;
            ProposalItemVO live = quotesBySku.get(item.skuId());
            if (!isLiveSellableQuote(live)) continue;
            long avail = available.getOrDefault(live.skuId(), 0L);
            if (item.quantity() < 1 || item.quantity() > 99 || avail < item.quantity()) continue;
            reconciled.add(
                new ProposalItemVO(
                    live.skuId(),
                    live.merchantId(),
                    live.title(),
                    live.specKey(),
                    live.priceCent(),
                    live.quoteVersion(),
                    item.quantity(),
                    live.imageUrl(),
                    live.productId(),
                    sanitizeOptionalReason(item.reason())
                )
            );
        }
        return List.copyOf(reconciled);
    }

    private AiAnswerVO buildSafeAnswer(
        TurnContext context,
        AiAnswerVO answer,
        List<AiCitationVO> citations,
        List<AiRecommendationVO> rawRecommendations,
        List<ProposalItemVO> items,
        List<KnowledgeScopeVO> currentScope
    ) {
        // 不把模型提出但未通过 Java SKU/库存复核的条目输出给前端。
        List<AiRecommendationVO> verified = items
            .stream()
            .map(i -> new AiRecommendationVO(i.skuId(), i.quantity(), sanitizeReason(i.reason(), i.specKey())))
            .toList();
        List<ProposalItemVO> quotes = context.candidateSnapshot().quotes();
        var specs = SkuConstraintPolicy.resolve(
            context.question(),
            context
                .history()
                .stream()
                .filter(m -> "user".equals(m.role()))
                .map(MessageVO::content)
                .toList(),
            quotes.stream().map(ProposalItemVO::specKey).toList(),
            quotes.stream().map(ProposalItemVO::title).toList()
        );
        Map<String, String> visibilityByDoc = currentScope
            .stream()
            .collect(Collectors.toMap(KnowledgeScopeVO::id, KnowledgeScopeVO::visibility, (first, second) -> first));
        boolean hasNonPublicCitation = citations.stream().anyMatch(c -> !"PUBLIC".equals(visibilityByDoc.get(c.documentId())));
        boolean replacementRequest = REPLACEMENT_PATTERN.matcher(context.question()).find();
        boolean rejectedRecommendation = !context.knowledgeOnly() && items.isEmpty() && (replacementRequest || !rawRecommendations.isEmpty() || specs.active());
        String safeText;
        if ("LLM".equals(answer.mode()) && !hasNonPublicCitation && !rejectedRecommendation && isSafeNaturalAnswer(answer.answer())) {
            String natural = answer.answer().trim();
            if (!items.isEmpty() && !natural.contains("不会自动下单") && !natural.contains("加入购物车")) {
                natural = natural + "\n\n确认提案后只加入购物车，不会自动下单或付款。";
            }
            safeText = natural;
        } else {
            safeText = ShoppingAnswerPolicy.evidenceAnswer(citations);
            if (!context.knowledgeOnly() && (replacementRequest || !items.isEmpty() || !rawRecommendations.isEmpty() || specs.active())) {
                String recommendationText = items.isEmpty()
                    ? replacementRequest
                        ? "当前没有找到符合要求的替代商品，请放宽规格或预算后重试。"
                        : "当前没有可核实且满足要求的商品，请明确规格、数量或预算。"
                    : "可查看以下商品：" +
                      items
                          .stream()
                          .map(i -> i.title() + "（" + i.specKey() + "）×" + i.quantity())
                          .collect(Collectors.joining("；")) +
                      "。确认后只加入购物车，不会自动下单或付款。";
                boolean appendKnowledge = !items.isEmpty() && !citations.isEmpty() && ShoppingAnswerPolicy.hasServiceInquiry(context.question());
                safeText = appendKnowledge ? ShoppingAnswerPolicy.evidenceBrief(citations) + "\n" + recommendationText : recommendationText;
            }
        }
        return new AiAnswerVO(
            safeText,
            answer.mode(),
            answer.retrievalMode(),
            sanitizeRewrittenQuery(answer.rewrittenQuery()),
            sanitizeWarning(answer.warning(), context.question()),
            List.copyOf(citations),
            verified,
            answer.latencyMs()
        );
    }

    private ChatResult answerPersonalOrderInquiry(
        String actor,
        ConversationTurnVO turn,
        String question,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        Consumer<Map<String, Object>> uiPatchListener
    ) {
        long started = System.nanoTime();
        if (stageListener != null) stageListener.accept("verifying");
        List<KnowledgeScopeVO> documents = safeReadableScope(actor);
        String fingerprint = scopeFingerprint(documents);
        var page = orderQuery.mine(actor, null, 1, 3);
        List<OrderReadModel> recent = page == null || page.items() == null ? List.of() : page.items();
        String summary;
        if (recent.isEmpty()) {
            summary = "您当前暂无订单记录。如需选购校园好物，可以直接告诉我预算或想要的品类，我会为您推荐并核实实时库存。";
        } else {
            StringBuilder sb = new StringBuilder("为您查到最近 ").append(recent.size()).append(" 笔订单实时进度：\n");
            for (int idx = 0; idx < recent.size(); idx++) {
                OrderReadModel o = recent.get(idx);
                var orderItems = o.items();
                String titles =
                    orderItems == null
                        ? ""
                        : orderItems
                              .stream()
                              .map(i -> i.title() + "×" + i.quantity())
                              .collect(Collectors.joining("、"));
                String statusLabel = orderStatusLabel(o.status(), o.pickup() == null ? null : o.pickup().status());
                sb.append(idx + 1)
                    .append(". ")
                    .append(titles)
                    .append(" — ")
                    .append(statusLabel);
                if (o.pickup() != null && o.pickup().pickupCode() != null && !o.pickup().pickupCode().isBlank()) {
                    sb.append("，取餐号：").append(o.pickup().pickupCode());
                }
                if (o.pickupStoreName() != null && !o.pickupStoreName().isBlank()) {
                    sb.append("（自提点：").append(o.pickupStoreName());
                    if (o.pickupLocation() != null && !o.pickupLocation().isBlank()) {
                        sb.append(" · ").append(o.pickupLocation());
                    }
                    sb.append("）");
                }
                sb.append("\n");
            }
            sb.append("以上为服务端实时只读状态；如需出示自提核销码或申请退款，请前往「我的订单」页面操作。");
            summary = sb.toString();
        }
        if (deltaListener != null) deltaListener.accept(summary);
        long latencyMs = Duration.ofNanos(System.nanoTime() - started).toMillis();
        String rewritten = sanitizeRewrittenQuery(question.replaceAll("\\s+", " "));
        AiAnswerVO safe = new AiAnswerVO(summary, "LOCAL_RETRIEVAL_DEMO", "LOCAL_CHAR_NGRAM_DEMO", rewritten, "", List.of(), List.of(), latencyMs);
        ensureTurnActive(actor, turn.conversationId());
        ProposalVO proposal = completeTurn(actor, turn, question, summary, List.of(), List.of(), fingerprint);
        if (uiPatchListener != null) {
            Map<String, Object> finalPatch = new GenUiAuthoritySanitizer().buildFinalAuthoritativePatch(
                turn.conversationId(),
                1,
                summary,
                List.of(),
                List.of(),
                Map.of(),
                proposal,
                false
            );
            if (finalPatch != null) {
                uiPatchListener.accept(finalPatch);
            }
        }
        return new ChatResult(turn.conversationId(), safe, proposal);
    }

    private static String orderStatusLabel(String orderStatus, String pickupStatus) {
        if ("PENDING_PAYMENT".equals(orderStatus)) return "待付款";
        if ("CANCELED".equals(orderStatus)) return "已取消";
        if ("REFUNDED".equals(orderStatus)) return "已退款";
        if ("COMPLETED".equals(orderStatus)) return "已完成自提";
        if ("PAID".equals(orderStatus)) {
            if ("READY".equals(pickupStatus)) return "已备好，可凭取餐号/核销码到店自提";
            if ("PREPARING".equals(pickupStatus)) return "商家正在备货中";
            return "已付款，等待商家接单备货";
        }
        return orderStatus;
    }

    /** 在独立短事务内提交轮次结果与租约释放；迟到/过期/已取消令牌绝不覆盖新轮次。 */
    private ProposalVO completeTurn(
        String actor,
        ConversationTurnVO turn,
        String question,
        String answerText,
        List<ProposalItemVO> items,
        List<AiCitationVO> citations,
        String fingerprint
    ) {
        long boundedMinutes = Math.max(1L, Math.min(proposalMinutesSupplier.getAsLong(), 30L));
        try {
            return turns.complete(turn, question, answerText, items, citations, clock.instant().plusSeconds(boundedMinutes * 60L), fingerprint);
        } catch (AppException failure) {
            // 取消请求可能在最终状态复核与 finishTurn 条件更新之间抢先落库，统一归类为轮次已取消。
            if (ResponseCode.STATE_CONFLICT.getCode().equals(failure.getCode())) {
                ConversationTurnStatusVO status = null;
                try {
                    status = conversations.turnStatus(actor, turn.conversationId());
                } catch (RuntimeException statusCheckFailure) {
                    failure.addSuppressed(statusCheckFailure);
                }
                if (status != null && "CANCEL_REQUESTED".equals(status.status())) {
                    throw new AiTurnCancelledException();
                }
            }
            throw failure;
        }
    }

    /** 按当前 turn_token 条件释放 600 秒租约；临时清理中断标记确保停机/取消中断路径下数据库释放可靠完成，并在 finally 恢复中断状态。 */
    void releaseTurnSafely(ConversationTurnVO turn, Throwable failure) {
        if (turn == null) return;
        boolean interrupted = Thread.interrupted();
        try {
            conversations.releaseTurn(turn);
        } catch (RuntimeException releaseFailure) {
            if (failure != null) failure.addSuppressed(releaseFailure);
            log.error("会话租约释放失败 conversationId={} diagnostic={}", safeLogId(turn.conversationId()), FailureDiagnostics.describe(releaseFailure));
        } finally {
            if (interrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private void ensureTurnActive(String actor, String conversation) {
        ConversationTurnStatusVO status = conversations.turnStatus(actor, conversation);
        if (status == null) return;
        if ("CANCEL_REQUESTED".equals(status.status())) throw new AiTurnCancelledException();
        // 租约已过期或已释放（IDLE）时立即中止当前旧轮次，避免继续消费下游配额或写入陈旧结果。
        if ("IDLE".equals(status.status())) throw new AppException(ResponseCode.STATE_CONFLICT);
    }

    private RuntimeException classifyTurnFailure(String conversationId, RuntimeException failure) {
        if (failure instanceof AiTurnCancelledException cancelled) return cancelled;
        if (hasInterruptedCause(failure)) {
            Thread.currentThread().interrupt();
        }
        if (failure instanceof AppException business) {
            return sanitizeOperationalException(business);
        }
        log.warn("导购轮次执行异常 conversationId={} diagnostic={}", safeLogId(conversationId), FailureDiagnostics.describe(failure));
        return new AppException(ResponseCode.UN_ERROR, failure);
    }

    private static AppException sanitizeOperationalException(AppException failure) {
        ResponseCode canonical = ResponseCode.fromCode(failure.getCode());
        boolean unsafeInfo = failure.isOperationalFailure() || hasAnyControlChar(failure.getInfo()) || containsSensitiveDiagnostic(failure.getInfo());
        if (!unsafeInfo || canonical.getInfo().equals(failure.getInfo())) return failure;
        return new AppException(canonical, failure);
    }

    private List<String> externalAllowedDocumentIds(List<KnowledgeScopeVO> documents) {
        return documents
            .stream()
            .filter(d -> egress.allows(d.visibility(), d.baseId(), d.merchantId()))
            .map(KnowledgeScopeVO::id)
            .toList();
    }

    private static boolean isLiveSellableQuote(ProposalItemVO quote) {
        return (
            quote != null &&
            quote.priceCent() > 0 &&
            quote.quoteVersion() >= 0 &&
            quote.merchantId() != null &&
            !quote.merchantId().isBlank() &&
            !hasAnyControlChar(quote.merchantId())
        );
    }

    private static Map<String, ProposalItemVO> indexQuotesBySku(List<ProposalItemVO> quotes) {
        if (quotes == null || quotes.isEmpty()) return Map.of();
        return quotes.stream().collect(Collectors.toMap(ProposalItemVO::skuId, item -> item, (first, second) -> first));
    }

    static String sanitizeRewrittenQuery(String rawRewrittenQuery) {
        if (rawRewrittenQuery == null) return "";
        String trimmed = rawRewrittenQuery.trim();
        if (trimmed.isEmpty() || hasAnyControlChar(trimmed) || containsSensitiveDiagnostic(trimmed)) return "";
        return trimmed.length() <= MAX_CHAT_QUESTION_LENGTH ? trimmed : trimmed.substring(0, MAX_CHAT_QUESTION_LENGTH);
    }

    static String sanitizeWarning(String rawWarning, String question) {
        if (rawWarning == null) return null;
        if (rawWarning.isBlank()) return "";
        String trimmed = rawWarning.trim();
        if (trimmed.length() > MAX_WARNING_LENGTH || hasAnyControlChar(trimmed) || containsSensitiveDiagnostic(trimmed) || leaksPrompt(trimmed, question)) {
            return REDACTED_WARNING_FALLBACK;
        }
        return trimmed;
    }

    static boolean isSafeNaturalAnswer(String text) {
        return ShoppingAnswerPolicy.isSafeNaturalAnswer(text) && !hasDisallowedControlChar(text) && !containsSensitiveDiagnostic(text);
    }

    static boolean containsSensitiveDiagnostic(String text) {
        return text != null && SENSITIVE_DIAGNOSTIC_PATTERN.matcher(text).find();
    }

    private static boolean leaksPrompt(String candidateText, String question) {
        if (candidateText == null || question == null) return false;
        String trimmedQuestion = question.trim();
        return trimmedQuestion.length() >= 12 && candidateText.contains(trimmedQuestion);
    }

    private static String sanitizeOptionalReason(String rawReason) {
        if (rawReason == null || rawReason.isBlank()) return "";
        String trimmed = rawReason.trim();
        if (hasAnyControlChar(trimmed) || containsSensitiveDiagnostic(trimmed)) return "";
        return trimmed.length() <= MAX_REASON_LENGTH ? trimmed : trimmed.substring(0, MAX_REASON_LENGTH);
    }

    private static String sanitizeReason(String rawReason, String specKey) {
        String cleaned = sanitizeOptionalReason(rawReason);
        return cleaned.isEmpty() ? "规格：" + specKey + "；以当前商品卡片为准" : cleaned;
    }

    private static boolean hasAnyControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    private static boolean hasDisallowedControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (Character.isISOControl(ch) && ch != '\n' && ch != '\r' && ch != '\t') return true;
        }
        return false;
    }

    private static boolean hasInterruptedCause(Throwable failure) {
        Set<Throwable> seen = Collections.newSetFromMap(new IdentityHashMap<>());
        Throwable current = failure;
        for (int depth = 0; current != null && depth < 16 && seen.add(current); depth++, current = current.getCause()) {
            if (current instanceof InterruptedException) return true;
        }
        return false;
    }

    private static String safeLogId(String id) {
        if (id == null || id.isBlank() || id.length() > MAX_ID_LENGTH || hasAnyControlChar(id)) return "-";
        return id;
    }

    private static final class StreamEmissionState {

        private final GenUiAuthoritySanitizer sanitizer = new GenUiAuthoritySanitizer();
        private final StringBuilder emittedText = new StringBuilder();
        private final StringBuilder emittedTail = new StringBuilder(64);
        private boolean streamAborted;
        private boolean emittedAnyLiveDelta;
        private boolean previewEmitted;
        private boolean uiEmitted;
        private boolean reconciled;
        private int uiRevision = 1;

        private void appendEmitted(String delta) {
            emittedAnyLiveDelta = true;
            emittedText.append(delta);
            String combined = emittedTail.toString() + delta;
            int tailStart = Math.max(0, combined.length() - 64);
            emittedTail.setLength(0);
            emittedTail.append(combined, tailStart, combined.length());
        }

        private void applyReset(String replacementText, boolean clearPreview) {
            emittedAnyLiveDelta = true;
            emittedText.setLength(0);
            emittedText.append(replacementText);
            int tailStart = Math.max(0, replacementText.length() - 64);
            emittedTail.setLength(0);
            emittedTail.append(replacementText, tailStart, replacementText.length());
            if (clearPreview) previewEmitted = false;
        }

        private void recordUiPatch(Map<String, Object> sanitizedPatch) {
            uiEmitted = true;
            Object revObj = sanitizedPatch.get("revision");
            int patchRev = revObj instanceof Number n ? Math.max(1, n.intValue()) : uiRevision;
            if (Boolean.TRUE.equals(sanitizedPatch.get("reset"))) {
                uiRevision = Math.max(uiRevision + 1, patchRev);
            } else {
                uiRevision = Math.max(uiRevision, patchRev);
            }
        }
    }

    private record TurnContext(
        String conversationId,
        String question,
        String fingerprint,
        List<MessageVO> history,
        CandidateResolver.CandidateSnapshot candidateSnapshot,
        AiQueryEntity aiQuery,
        boolean knowledgeOnly,
        Map<String, String> visibilityByDoc
    ) {}
}
