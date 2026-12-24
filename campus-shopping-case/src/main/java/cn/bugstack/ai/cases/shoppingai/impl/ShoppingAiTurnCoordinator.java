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
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiPriorProposalVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamBlockEventVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamStageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiTurnDiagnosticsVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.service.GenUiBlockHydrator;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.domain.shoppingai.service.RecommendationPolicy;
import cn.bugstack.ai.domain.shoppingai.service.ShoppingAnswerPolicy;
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
import java.util.concurrent.CancellationException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.LongConsumer;
import java.util.function.LongSupplier;
import java.util.function.Supplier;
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
    private static final Pattern REPLACEMENT_PATTERN = Pattern.compile(
        "换成另一款|换成别的|换成其他|换掉|换一个|换一款|还有别的|类似的|替换|便宜点|便宜一些|更便宜"
    );
    private static final Pattern BUDGET_HINT_PATTERN = Pattern.compile(
        "(?:预算|不超过|最多|控制在|限制在|以内|内)\\s*[¥￥]?\\s*(\\d{1,4}(?:\\.\\d{1,2})?)\\s*(?:元|块|rmb|RMB)?|[¥￥]?\\s*(\\d{1,4}(?:\\.\\d{1,2})?)\\s*(?:元|块)\\s*(?:以内|以下|内|左右|预算)?"
    );
    private static final Pattern CHINESE_BUDGET_HINT_PATTERN = Pattern.compile(
        "(?:预算|不超过|最多|控制在|限制在)\\s*([零一二两三四五六七八九十百千]{1,6})\\s*(?:元|块)?|([零一二两三四五六七八九十百千]{1,6})\\s*(?:元|块)\\s*(?:以内|以下|内|左右|预算)?|([零一二两三四五六七八九十百千]{1,6})\\s*(?:以内|以下)"
    );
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
    private final Function<List<String>, Map<String, String>> merchantNameResolver;
    private final Supplier<Map<String, String>> categoryNameResolver;
    private final ConcurrentHashMap<String, Set<AtomicBoolean>> localCancelFlags = new ConcurrentHashMap<>();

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
        this(
            egress,
            conversations,
            proposals,
            engine,
            knowledge,
            clock,
            turns,
            orderQuery,
            candidateResolver,
            evidenceAssembler,
            proposalMinutesSupplier,
            ids -> Map.of(),
            Map::of
        );
    }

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
        LongSupplier proposalMinutesSupplier,
        Function<List<String>, Map<String, String>> merchantNameResolver,
        Supplier<Map<String, String>> categoryNameResolver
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
        this.merchantNameResolver = merchantNameResolver == null ? ids -> Map.of() : merchantNameResolver;
        this.categoryNameResolver = categoryNameResolver == null ? Map::of : categoryNameResolver;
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
        List<MessageVO> sanitized = evidenceAssembler.sanitizeHistory(actor, messages, scopeFingerprint(readable), readable);
        boolean hasProposalBlocks = sanitized.stream().anyMatch(
            m ->
                m != null &&
                m.blocks() != null &&
                m
                    .blocks()
                    .stream()
                    .anyMatch(b -> b != null && b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()))
        );
        if (!hasProposalBlocks) {
            return sanitized;
        }
        List<ProposalVO> liveProposals = Optional.ofNullable(proposals.proposals(actor, conversationId)).orElse(List.of());
        if (liveProposals.isEmpty()) {
            return sanitized;
        }
        Map<String, ProposalVO> proposalsById = liveProposals
            .stream()
            .filter(
                p ->
                    p != null &&
                    p.id() != null &&
                    (p.userId() == null || actor.equals(p.userId())) &&
                    (p.conversationId() == null || conversationId.equals(p.conversationId()))
            )
            .collect(Collectors.toMap(ProposalVO::id, p -> p, (first, second) -> first));
        if (proposalsById.isEmpty()) {
            return sanitized;
        }
        var now = clock.instant();
        return sanitized
            .stream()
            .map(m -> {
                if (m == null || m.blocks() == null || m.blocks().isEmpty()) return m;
                List<MessageBlockVO> reconciled = GenUiBlockHydrator.reconcileProposalBlocks(m.blocks(), proposalsById, now);
                if (reconciled.equals(m.blocks())) return m;
                return new MessageVO(
                    m.id(),
                    m.conversationId(),
                    m.role(),
                    m.content(),
                    m.createdAt(),
                    m.accessFingerprint(),
                    m.citations(),
                    m.citationsRecorded(),
                    m.citationsVisible(),
                    reconciled
                );
            })
            .toList();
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
        Consumer<AiStreamBlockEventVO> blockEventListener,
        LongConsumer progress
    ) {
        return runTurn(
            cleanActor,
            conversationId,
            question,
            null,
            conversationReady,
            stageListener,
            null,
            deltaListener,
            proposalPreviewListener,
            resetListener,
            blockEventListener,
            progress
        );
    }

    ChatResult runTurn(
        String cleanActor,
        String conversationId,
        String question,
        AiUiStateVO uiState,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<AiStreamStageVO> stageEventListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<AiStreamBlockEventVO> blockEventListener,
        LongConsumer progress
    ) {
        return runTurn(
            cleanActor,
            conversationId,
            question,
            uiState,
            conversationReady,
            stageListener,
            stageEventListener,
            deltaListener,
            proposalPreviewListener,
            resetListener,
            blockEventListener,
            progress,
            null
        );
    }

    ChatResult runTurn(
        String cleanActor,
        String conversationId,
        String question,
        AiUiStateVO uiState,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<AiStreamStageVO> stageEventListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<AiStreamBlockEventVO> blockEventListener,
        LongConsumer progress,
        BooleanSupplier externalCancelled
    ) {
        String cleanConversationId = cleanOptionalId(conversationId, "会话编号");
        String normalizedQuestion = cleanPrompt(question, "问题", MAX_CHAT_QUESTION_LENGTH);
        AiUiStateVO cleanUiState = uiState == null || uiState.isEmpty() ? null : uiState;
        ConversationTurnVO turn = beginOwnedTurn(cleanActor, cleanConversationId, normalizedQuestion);
        AtomicBoolean localCancelled = new AtomicBoolean(false);
        registerLocalCancelFlag(turn.conversationId(), localCancelled);
        BooleanSupplier immediateCancelled = () -> localCancelled.get() || (externalCancelled != null && externalCancelled.getAsBoolean());
        boolean completed = false;
        Throwable failure = null;
        try {
            if (immediateCancelled.getAsBoolean()) {
                throw new AiTurnCancelledException();
            }
            if (conversationReady != null) conversationReady.accept(turn.conversationId());
            ChatResult result = executeTurn(
                cleanActor,
                turn,
                normalizedQuestion,
                cleanUiState,
                stageListener,
                stageEventListener,
                deltaListener,
                proposalPreviewListener,
                resetListener,
                blockEventListener,
                progress,
                immediateCancelled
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
            unregisterLocalCancelFlag(turn.conversationId(), localCancelled);
            // 成功提交已经在短事务中原子释放租约；仅未完成路径做 turn_token 条件释放，不能误清除后继请求。
            if (!completed) {
                releaseTurnSafely(turn, failure);
            }
        }
    }

    /** 同实例收到 cancelTurn 请求时立即置位本机活跃轮次取消标志，避免慢 TTFT 阶段等待数据库轮询。 */
    void signalLocalCancel(String conversationId) {
        if (conversationId == null || conversationId.isBlank()) return;
        Set<AtomicBoolean> flags = localCancelFlags.get(conversationId);
        if (flags != null) {
            for (AtomicBoolean flag : flags) {
                flag.set(true);
            }
        }
    }

    private void registerLocalCancelFlag(String conversationId, AtomicBoolean flag) {
        localCancelFlags.compute(conversationId, (key, existing) -> {
            Set<AtomicBoolean> target = existing != null ? existing : ConcurrentHashMap.newKeySet();
            target.add(flag);
            return target;
        });
    }

    private void unregisterLocalCancelFlag(String conversationId, AtomicBoolean flag) {
        localCancelFlags.computeIfPresent(conversationId, (key, existing) -> {
            existing.remove(flag);
            return existing.isEmpty() ? null : existing;
        });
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
        if (turn == null || turn.conversationId() == null || turn.conversationId().isBlank() || turn.token() == null || turn.token().isBlank()) {
            throw new AppException(ResponseCode.STATE_CONFLICT.getCode(), "当前会话正在生成回复，请等待本轮完成或停止后再提问");
        }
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
        AiUiStateVO uiState,
        Consumer<String> stageListener,
        Consumer<AiStreamStageVO> stageEventListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<AiStreamBlockEventVO> blockEventListener,
        LongConsumer progress,
        BooleanSupplier immediateCancelled
    ) {
        String conversation = turn.conversationId();
        if (orderQuery != null && ShoppingAnswerPolicy.personalOrderInquiry(question)) {
            return answerPersonalOrderInquiry(actor, turn, question, stageListener, stageEventListener, deltaListener, blockEventListener);
        }
        if (stageEventListener == null && stageListener != null) {
            stageListener.accept("recall");
        }
        TurnContext context = assembleContext(actor, conversation, question, uiState);
        int offerCount = context.candidateSnapshot().candidates().size();
        int merchantCount = countDistinctMerchants(context.candidateSnapshot().candidates());
        StreamEmissionState emission = new StreamEmissionState();
        if (stageEventListener != null) {
            String recallDetail = offerCount > 0 ? "已召回 " + offerCount + " 款校内现货" : "正在匹配校内门店商品与规则";
            emitStage(null, stageEventListener, "recall", recallDetail, offerCount, merchantCount);
            emission.lastStageRank = stageRank("recall");
        }

        ensureTurnActive(actor, conversation, immediateCancelled);
        if (stageEventListener == null || !engine.supportsStreamStageEvents()) {
            emitStage(
                stageListener,
                stageEventListener,
                "generating",
                offerCount > 0 ? "正在生成推荐与对比方案" : "正在整理导购回复",
                offerCount,
                merchantCount
            );
            if (stageEventListener != null) {
                emission.lastStageRank = stageRank("generating");
            }
        }
        AiAnswerVO answer = invokeAiEngine(
            actor,
            context,
            stageEventListener,
            deltaListener,
            proposalPreviewListener,
            resetListener,
            blockEventListener,
            progress,
            emission,
            immediateCancelled
        );
        require(answer != null, ResponseCode.AI_UNAVAILABLE);

        ensureTurnActive(actor, conversation, immediateCancelled);
        String verifyDetail = merchantCount > 0 ? "正在核验 " + merchantCount + " 家营业门店实时价格与库存" : "正在核验实时价格、库存与知识权限";
        if (stageEventListener == null) {
            emitStage(stageListener, null, "verifying", verifyDetail, offerCount, merchantCount);
        } else if (!emission.emittedVerifyingStage) {
            emitStage(null, stageEventListener, "verifying", verifyDetail, offerCount, merchantCount);
            emission.emittedVerifyingStage = true;
        }
        // 远程响应返回前重新校验整个知识授权快照，撤权/撤稿期间不输出已生成内容。
        List<KnowledgeScopeVO> current = safeReadableScope(actor);
        require(context.fingerprint().equals(scopeFingerprint(current)), ResponseCode.KNOWLEDGE_NOT_READY);
        List<AiCitationVO> rawCitations = answer.citations() == null ? List.of() : answer.citations();
        require(rawCitations.stream().allMatch(c -> c != null), ResponseCode.KNOWLEDGE_NOT_READY);
        List<AiCitationVO> citations = evidenceAssembler.verifyOutput(actor, rawCitations, current);
        List<AiRecommendationVO> rawRecommendations = answer.recommendations() == null ? List.of() : answer.recommendations();
        List<ProposalItemVO> items = reconcileProposalItems(context, rawRecommendations, answer.budgetMaxCent());
        boolean hasIntelligentUiBlock =
            answer.blocks() != null &&
            answer.blocks().stream().anyMatch(b -> b != null && b.isUi() && GenUiBlockHydrator.COMP_INTELLIGENT_UI.equals(b.component()));
        AiAnswerVO safe = buildSafeAnswer(context, answer, citations, rawRecommendations, items, current);
        List<ProposalItemVO> confirmableProposalItems = hasIntelligentUiBlock
            ? expandConfirmableProposalItems(context, items)
            : items;

        // 落库前执行最终权限与轮次活性复核，确保撤销授权或迟到取消绝不写入旧结果。
        require(context.fingerprint().equals(scopeFingerprint(safeReadableScope(actor))), ResponseCode.KNOWLEDGE_NOT_READY);
        ensureTurnActive(actor, conversation, immediateCancelled);
        boolean productDegraded = context.candidateSnapshot().semanticDegraded();
        boolean knowledgeDegraded = safe.vectorMeta() != null && safe.vectorMeta().degraded();
        String degradeReason =
            context.candidateSnapshot().semanticDegradeReason() != null
                ? context.candidateSnapshot().semanticDegradeReason()
                : safe.vectorMeta() != null
                  ? safe.vectorMeta().degradeReason()
                  : null;
        AiTurnDiagnosticsVO finalDiagnostics = finalizeDiagnostics(safe, context.recallLlmMeta(), productDegraded || knowledgeDegraded, degradeReason);
        ProposalVO proposal = completeTurn(
            actor,
            turn,
            question,
            safe.answer(),
            confirmableProposalItems,
            citations,
            safe.blocks(),
            context.fingerprint(),
            finalDiagnostics
        );
        List<MessageBlockVO> committedBlocks = GenUiBlockHydrator.bindCommittedProposal(safe.blocks(), proposal);
        AiAnswerVO finalAnswer = new AiAnswerVO(
            safe.answer(),
            safe.mode(),
            safe.retrievalMode(),
            safe.rewrittenQuery(),
            safe.warning(),
            safe.citations(),
            safe.recommendations(),
            safe.latencyMs(),
            safe.budgetMaxCent(),
            safe.specConstrained(),
            committedBlocks,
            safe.vectorMeta(),
            finalDiagnostics
        );
        reconcileStreamEmission(conversation, finalAnswer.answer(), committedBlocks, items, deltaListener, resetListener, blockEventListener, emission);
        if (finalDiagnostics != null) {
            log.info(
                "ai_turn_completed conversationId={} mode={} answerSource={} fallbackReason={} genUiParseStatus={} droppedBlocks={} model={} totalTokens={} reasoningTokens={} usageStatus={} primaryCalls={} auxCalls={} httpReqs={} retries={} vectorDegraded={} latencyMs={}",
                safeLogId(conversation),
                finalAnswer.mode(),
                finalDiagnostics.answerSource(),
                finalDiagnostics.fallbackReason() == null ? "none" : finalDiagnostics.fallbackReason(),
                finalDiagnostics.genUiParseStatus(),
                finalDiagnostics.droppedBlockCount(),
                finalDiagnostics.model() == null ? "none" : finalDiagnostics.model(),
                finalDiagnostics.totalTokens(),
                finalDiagnostics.reasoningTokens(),
                finalDiagnostics.usageStatus() == null ? "UNKNOWN" : finalDiagnostics.usageStatus(),
                finalDiagnostics.primaryLlmCalls(),
                finalDiagnostics.auxLlmCalls(),
                finalDiagnostics.upstreamHttpRequests(),
                finalDiagnostics.retryCount(),
                finalDiagnostics.vectorDegraded(),
                finalAnswer.latencyMs()
            );
        }
        return new ChatResult(
            conversation,
            finalAnswer,
            proposal,
            productDegraded || knowledgeDegraded,
            degradeReason,
            context.candidateSnapshot().productVectorMeta()
        );
    }

    private static AiTurnDiagnosticsVO finalizeDiagnostics(
        AiAnswerVO safe,
        AiTurnDiagnosticsVO recallLlmMeta,
        boolean vectorDegraded,
        String vectorDegradeReason
    ) {
        AiTurnDiagnosticsVO base = safe.diagnostics();
        if (base == null) {
            String source = "LLM".equals(safe.mode()) ? "REAL_LLM" : "LOCAL_FALLBACK".equals(safe.mode()) ? "LOCAL_FALLBACK" : "LLM_UNCONFIGURED";
            String fb = "LLM".equals(safe.mode()) ? null : source;
            int calls = "LLM".equals(safe.mode()) ? 1 : 0;
            base = new AiTurnDiagnosticsVO(
                source,
                fb,
                "NOT_APPLICABLE",
                0,
                null,
                null,
                null,
                null,
                null,
                null,
                calls,
                safe.mode(),
                safe.warning(),
                vectorDegraded,
                vectorDegradeReason,
                calls,
                0,
                calls,
                0,
                calls,
                0,
                null,
                calls,
                calls > 0 ? "UNKNOWN" : "NOT_APPLICABLE",
                calls > 0 ? "UNKNOWN" : "NOT_APPLICABLE"
            );
            return base.mergeAuxLedger(recallLlmMeta);
        }
        return base.withOutcome(null, null, safe.mode(), safe.warning(), vectorDegraded, vectorDegradeReason).mergeAuxLedger(recallLlmMeta);
    }

    private static void emitStage(
        Consumer<String> legacyStageListener,
        Consumer<AiStreamStageVO> stageEventListener,
        String stage,
        String detail,
        Integer candidateCount,
        Integer merchantCount
    ) {
        if (stageEventListener != null) {
            AiStreamStageVO event = AiStreamStageVO.of(stage, detail, candidateCount, merchantCount);
            if (event != null) {
                stageEventListener.accept(event);
            }
        } else if (legacyStageListener != null && stage != null) {
            legacyStageListener.accept(stage);
        }
    }

    private static int stageRank(String stage) {
        if (stage == null) return 0;
        return switch (stage) {
            case "recall" -> 10;
            case "intent" -> 20;
            case "retrieval" -> 30;
            case "ranking" -> 40;
            case "solving" -> 50;
            case "verifying" -> 60;
            case "generating" -> 70;
            case "streaming" -> 80;
            default -> 0;
        };
    }

    private static int countDistinctMerchants(List<AiOfferVO> offers) {
        if (offers == null || offers.isEmpty()) return 0;
        return (int) offers
            .stream()
            .map(AiOfferVO::merchantId)
            .filter(id -> id != null && !id.isBlank())
            .distinct()
            .count();
    }

    private TurnContext assembleContext(String actor, String conversationId, String question, AiUiStateVO uiState) {
        List<KnowledgeScopeVO> documents = safeReadableScope(actor);
        String fingerprint = scopeFingerprint(documents);
        List<MessageVO> rawHistory = boundHistory(conversations.messages(actor, conversationId, HISTORY_CONTEXT_LIMIT), HISTORY_CONTEXT_LIMIT);
        List<MessageVO> history = evidenceAssembler.sanitizeHistory(actor, rawHistory, fingerprint, documents);
        ProposalVO prior = Optional.ofNullable(proposals.proposals(actor, conversationId))
            .orElse(List.of())
            .stream()
            .filter(
                p -> p != null && (p.userId() == null || actor.equals(p.userId())) && (p.conversationId() == null || conversationId.equals(p.conversationId()))
            )
            .findFirst()
            .orElse(null);
        AiPriorProposalVO priorProposal = AiPriorProposalVO.from(prior);
        List<String> preRecallExcludeSkuIds = CandidateResolver.resolveExcludedPriorSkus(question, prior);
        AiRecallVO recall;
        try {
            if (uiState != null && engine.supportsUiStateRecall()) {
                recall = engine.recall(question, history, priorProposal, preRecallExcludeSkuIds, uiState);
            } else if (engine.supportsContextualRecall() && (priorProposal != null || !preRecallExcludeSkuIds.isEmpty())) {
                recall = engine.recall(question, history, priorProposal, preRecallExcludeSkuIds);
            } else {
                recall = engine.recall(question, history);
            }
        } catch (RuntimeException ex) {
            throw classifyEngineFailure("recall", conversationId, ex);
        }
        require(recall != null, ResponseCode.AI_UNAVAILABLE);
        CandidateResolver.CandidateSnapshot candidateSnapshot = candidateResolver.resolve(question, recall, prior, uiState);
        GenUiBlockHydrator.AuthorityMetadata authorityMetadata = resolveAuthorityMetadata(candidateSnapshot);
        AiQueryEntity aiQuery = new AiQueryEntity(
            question,
            documents.stream().map(KnowledgeScopeVO::id).toList(),
            candidateSnapshot.candidates(),
            history,
            recall.query(),
            candidateSnapshot.semanticSkuIds(),
            externalAllowedDocumentIds(documents),
            priorProposal,
            candidateSnapshot.excludeSkuIds(),
            uiState
        );
        return new TurnContext(
            conversationId,
            question,
            fingerprint,
            documents,
            history,
            candidateSnapshot,
            authorityMetadata,
            aiQuery,
            ShoppingAnswerPolicy.knowledgeQuestion(question),
            ShoppingAnswerPolicy.personalOrderInquiry(question),
            recall.llmMeta()
        );
    }

    private GenUiBlockHydrator.AuthorityMetadata resolveAuthorityMetadata(CandidateResolver.CandidateSnapshot snapshot) {
        if (snapshot == null) return GenUiBlockHydrator.AuthorityMetadata.EMPTY;
        Set<String> merchantIdSet = new java.util.LinkedHashSet<>();
        Map<String, Map<String, String>> attributesBySku = new java.util.LinkedHashMap<>();
        for (AiOfferVO offer : snapshot.candidates()) {
            if (offer != null) {
                if (offer.merchantId() != null && !offer.merchantId().isBlank()) {
                    merchantIdSet.add(offer.merchantId());
                }
                if (offer.skuId() != null && !offer.skuId().isBlank() && offer.attributes() != null && !offer.attributes().isEmpty()) {
                    attributesBySku.putIfAbsent(offer.skuId(), offer.attributes());
                }
            }
        }
        for (ProposalItemVO quote : snapshot.quotes()) {
            if (quote != null && quote.merchantId() != null && !quote.merchantId().isBlank()) {
                merchantIdSet.add(quote.merchantId());
            }
        }
        Map<String, String> merchantNames = Map.of();
        if (!merchantIdSet.isEmpty()) {
            try {
                Map<String, String> resolved = merchantNameResolver.apply(List.copyOf(merchantIdSet));
                if (resolved != null && !resolved.isEmpty()) {
                    merchantNames = resolved;
                }
            } catch (RuntimeException ignored) {
                // 商户展示名加载失败不阻断导购主链路。
            }
        }
        Map<String, String> categoryNames = Map.of();
        if (!snapshot.categoryCodeBySku().isEmpty()) {
            try {
                Map<String, String> resolved = categoryNameResolver.get();
                if (resolved != null && !resolved.isEmpty()) {
                    categoryNames = resolved;
                }
            } catch (RuntimeException ignored) {
                // 品类展示名回退内置默认字典，不阻断导购主链路。
            }
        }
        return new GenUiBlockHydrator.AuthorityMetadata(merchantNames, snapshot.categoryCodeBySku(), categoryNames, attributesBySku);
    }

    /** 零延迟直通 + 64 字已发尾窗快检（不叠加二次 hold-back 缓冲）；命中风险即刻中断原流并交终态发 reset。 */
    private AiAnswerVO invokeAiEngine(
        String actor,
        TurnContext context,
        Consumer<AiStreamStageVO> stageEventListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<AiStreamBlockEventVO> blockEventListener,
        LongConsumer progress,
        StreamEmissionState emission,
        BooleanSupplier immediateCancelled
    ) {
        AtomicLong lastCancellationCheck = new AtomicLong(0);
        BooleanSupplier streamCancelled = () -> {
            if (immediateCancelled != null && immediateCancelled.getAsBoolean()) {
                return true;
            }
            long now = System.nanoTime();
            long previous = lastCancellationCheck.get();
            if (previous == 0 || now - previous >= CANCEL_POLL_INTERVAL_NANOS) {
                if (lastCancellationCheck.compareAndSet(previous, now)) {
                    ConversationTurnStatusVO status = conversations.turnStatus(actor, context.conversationId());
                    if (status != null && ("CANCEL_REQUESTED".equals(status.status()) || "IDLE".equals(status.status()))) {
                        return true;
                    }
                }
            }
            return false;
        };
        Runnable throttledTurnCheck = () -> {
            if (immediateCancelled != null && immediateCancelled.getAsBoolean()) {
                throw new AiTurnCancelledException();
            }
            long now = System.nanoTime();
            long previous = lastCancellationCheck.get();
            if (previous == 0 || now - previous >= CANCEL_POLL_INTERVAL_NANOS) {
                if (lastCancellationCheck.compareAndSet(previous, now)) {
                    ensureTurnActive(actor, context.conversationId(), immediateCancelled);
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
        Map<String, ProposalItemVO> quotesBySku = indexQuotesBySku(context.candidateSnapshot().quotes());
        Map<String, Long> available = context.candidateSnapshot().available();
        Long liveBudgetHint = resolveLiveBudgetHint(context.question(), context.history());
        Consumer<AiStreamResetVO> guardedReset =
            resetListener == null
                ? null
                : reset -> {
                      throttledTurnCheck.run();
                      if (reset == null || emission.streamAborted) return;
                      String replacement = GenUiBlockHydrator.stripFenceArtifacts(reset.replacementText());
                      if (isUnsafeStreamFragment(replacement, replacement)) {
                          emission.streamAborted = true;
                          emission.emittedTail.setLength(0);
                          log.warn("ai_stream_gate_bypass_triggered conversationId={} reason=SENSITIVE_RESET_PAYLOAD", safeLogId(context.conversationId()));
                          return;
                      }
                      Long effectiveBudget = emission.previewBudgetMaxCent != null ? emission.previewBudgetMaxCent : liveBudgetHint;
                      List<MessageBlockVO> hydratedReplacementBlocks = hydrateResetBlocks(
                          actor,
                          context,
                          reset.replacementBlocks(),
                          quotesBySku,
                          available,
                          emission.lastVerifiedPreviewItems,
                          effectiveBudget,
                          emission.observedBadgesBySku
                      );
                      AiStreamResetVO safeReset = new AiStreamResetVO(
                          reset.reason(),
                          reset.clearPreview(),
                          replacement,
                          reset.revision(),
                          hydratedReplacementBlocks
                      );
                      emission.applyReset(replacement, reset.clearPreview(), hydratedReplacementBlocks);
                      resetListener.accept(safeReset);
                  };
        Consumer<AiProposalPreviewVO> verifiedPreviewForwarder = null;
        if (proposalPreviewListener != null || blockEventListener != null) {
            verifiedPreviewForwarder = rawPreview -> {
                throttledTurnCheck.run();
                if (emission.streamAborted || context.knowledgeOnly() || context.personalOrderInquiry() || rawPreview == null) {
                    return;
                }
                if (rawPreview.budgetMaxCent() != null && rawPreview.budgetMaxCent() > 0L) {
                    emission.previewBudgetMaxCent = rawPreview.budgetMaxCent();
                }
                if (rawPreview.recommendations() == null || rawPreview.recommendations().isEmpty()) {
                    return;
                }
                List<ProposalItemVO> verifiedItems = verifyProposalPreview(rawPreview, quotesBySku, available);
                if (!verifiedItems.isEmpty()) {
                    emission.previewEmitted = true;
                    emission.lastVerifiedPreviewItems = verifiedItems;
                    if (proposalPreviewListener != null) {
                        proposalPreviewListener.accept(verifiedItems);
                    }
                }
            };
        }
        Consumer<AiStreamBlockEventVO> guardedBlockForwarder =
            blockEventListener == null
                ? null
                : rawBlock -> {
                      throttledTurnCheck.run();
                      if (rawBlock == null || emission.streamAborted) return;
                      String eventType = rawBlock.eventType();
                      String blockId = rawBlock.blockId();
                      if (AiStreamBlockEventVO.EVENT_BLOCK_START.equals(eventType)) {
                          if (MessageBlockVO.KIND_UI.equals(rawBlock.kind())) {
                              if (
                                  !GenUiBlockHydrator.isAllowedLlmComponent(rawBlock.component()) || isBlockedShoppingComponent(context, rawBlock.component())
                              ) {
                                  emission.suppressedBlockIds.add(blockId);
                                  return;
                              }
                          }
                          emission.emittedAnyBlockEvent = true;
                          blockEventListener.accept(rawBlock);
                      } else if (AiStreamBlockEventVO.EVENT_BLOCK_DELTA.equals(eventType)) {
                          if (emission.suppressedBlockIds.contains(blockId)) return;
                          String piece = rawBlock.text();
                          if (piece == null || piece.isEmpty()) return;
                          String window = emission.blockTail.toString() + piece;
                          if (isUnsafeStreamFragment(piece, window)) {
                              emission.streamAborted = true;
                              emission.blockTail.setLength(0);
                              log.warn(
                                  "ai_stream_gate_bypass_triggered conversationId={} reason=SENSITIVE_BLOCK_DELTA_WINDOW",
                                  safeLogId(context.conversationId())
                              );
                              return;
                          }
                          emission.appendBlockTail(piece);
                          emission.emittedAnyBlockEvent = true;
                          blockEventListener.accept(rawBlock);
                      } else if (AiStreamBlockEventVO.EVENT_UI_BLOCK.equals(eventType)) {
                          if (emission.suppressedBlockIds.contains(blockId)) return;
                          if (isBlockedShoppingComponent(context, rawBlock.component())) {
                              emission.suppressedBlockIds.add(blockId);
                              return;
                          }
                          Long effectiveBudget = emission.previewBudgetMaxCent != null ? emission.previewBudgetMaxCent : liveBudgetHint;
                          List<AiCitationVO> midStreamCitations =
                              GenUiBlockHydrator.COMP_CITATION_CARDS.equals(rawBlock.component()) ||
                              GenUiBlockHydrator.COMP_OMEGA_UI.equals(rawBlock.component())
                                  ? resolveMidStreamCitations(actor, rawBlock.props(), context.readableDocuments())
                                  : List.of();
                          Map<String, Object> enrichedDraftProps = enrichDraftPropsWithSharedBadges(
                              rawBlock.component(),
                              rawBlock.props(),
                              emission.observedBadgesBySku
                          );
                          // 强制 Server-Hydrated GenUI：流式 UI 块立即由 Java 实时报价、库存、商户名、品类与授权文档复验水合，绝不透传模型原始价格与库存。
                          Optional<MessageBlockVO> hydrated = GenUiBlockHydrator.hydrateDraftUiBlock(
                              blockId,
                              rawBlock.component(),
                              enrichedDraftProps,
                              quotesBySku,
                              available,
                              emission.lastVerifiedPreviewItems,
                              effectiveBudget,
                              midStreamCitations,
                              null,
                              false,
                              false,
                              context.authorityMetadata()
                          );
                          if (hydrated.isPresent()) {
                              emission.emittedAnyBlockEvent = true;
                              emission.emittedUiBlockIds.add(blockId);
                              blockEventListener.accept(
                                  AiStreamBlockEventVO.uiBlock(blockId, rawBlock.index(), hydrated.get().component(), hydrated.get().props(), false)
                              );
                          } else {
                              emission.droppedBlockIds.add(blockId);
                              blockEventListener.accept(
                                  AiStreamBlockEventVO.blockEnd(
                                      blockId,
                                      rawBlock.index(),
                                      MessageBlockVO.KIND_UI,
                                      rawBlock.component(),
                                      MessageBlockVO.STATUS_DROPPED
                                  )
                              );
                          }
                      } else if (AiStreamBlockEventVO.EVENT_BLOCK_END.equals(eventType)) {
                          if (emission.suppressedBlockIds.contains(blockId) || emission.droppedBlockIds.contains(blockId)) {
                              return;
                          }
                          emission.emittedAnyBlockEvent = true;
                          blockEventListener.accept(rawBlock);
                      }
                  };
        Consumer<AiStreamStageVO> guardedStageForwarder =
            stageEventListener == null
                ? null
                : rawStage -> {
                      throttledTurnCheck.run();
                      if (rawStage == null || emission.streamAborted) return;
                      String safeDetail = rawStage.detail();
                      if (
                          safeDetail != null &&
                          (hasAnyControlChar(safeDetail) || containsSensitiveDiagnostic(safeDetail) || leaksPrompt(safeDetail, context.question()))
                      ) {
                          safeDetail = null;
                      }
                      AiStreamStageVO clean = AiStreamStageVO.of(rawStage.stage(), safeDetail, rawStage.candidateCount(), rawStage.merchantCount());
                      if (clean != null) {
                          int rank = stageRank(clean.stage());
                          if (rank <= emission.lastStageRank) {
                              return;
                          }
                          emission.lastStageRank = rank;
                          if ("verifying".equals(clean.stage())) {
                              emission.emittedVerifyingStage = true;
                          }
                          stageEventListener.accept(clean);
                      }
                  };
        try {
            if (
                progress == null &&
                deltaListener == null &&
                proposalPreviewListener == null &&
                resetListener == null &&
                blockEventListener == null &&
                guardedStageForwarder == null
            ) return engine.query(context.aiQuery());
            if (engine.supportsStreamCancellation()) {
                return engine.queryStream(
                    context.aiQuery(),
                    guardedProgress,
                    guardedDelta,
                    verifiedPreviewForwarder,
                    guardedReset,
                    guardedBlockForwarder,
                    guardedStageForwarder,
                    streamCancelled
                );
            }
            if (guardedStageForwarder != null && engine.supportsStreamStageEvents()) {
                return engine.queryStream(
                    context.aiQuery(),
                    guardedProgress,
                    guardedDelta,
                    verifiedPreviewForwarder,
                    guardedReset,
                    guardedBlockForwarder,
                    guardedStageForwarder
                );
            }
            if (guardedBlockForwarder != null && engine.supportsStreamBlocks()) {
                return engine.queryStream(context.aiQuery(), guardedProgress, guardedDelta, verifiedPreviewForwarder, guardedReset, guardedBlockForwarder);
            }
            if (resetListener != null && engine.supportsStreamReset()) {
                return engine.queryStream(context.aiQuery(), guardedProgress, guardedDelta, verifiedPreviewForwarder, guardedReset);
            }
            if (verifiedPreviewForwarder == null) return engine.queryStream(context.aiQuery(), guardedProgress, guardedDelta);
            return engine.queryStream(context.aiQuery(), guardedProgress, guardedDelta, verifiedPreviewForwarder);
        } catch (CancellationException cancelled) {
            if (immediateCancelled != null && immediateCancelled.getAsBoolean()) {
                throw new AiTurnCancelledException();
            }
            ensureTurnActive(actor, context.conversationId(), immediateCancelled);
            throw new AiTurnCancelledException();
        } catch (RuntimeException ex) {
            String stage =
                progress == null &&
                deltaListener == null &&
                proposalPreviewListener == null &&
                resetListener == null &&
                blockEventListener == null &&
                guardedStageForwarder == null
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

    /** 终态正文与块结构一致性收口：规整空白差异避免误触发 reset，且对块增删和预览失效执行干净对齐。 */
    private void reconcileStreamEmission(
        String conversationId,
        String safeAnswer,
        List<MessageBlockVO> finalBlocks,
        List<ProposalItemVO> finalItems,
        Consumer<String> deltaListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<AiStreamBlockEventVO> blockEventListener,
        StreamEmissionState emission
    ) {
        if (deltaListener == null && resetListener == null && blockEventListener == null) return;
        String safeText = safeAnswer == null ? "" : safeAnswer;
        String emitted = emission.emittedText.toString();
        boolean previewInvalidated = emission.previewEmitted && (finalItems == null || finalItems.isEmpty());
        Set<String> finalUiIds =
            finalBlocks == null
                ? Set.of()
                : finalBlocks
                      .stream()
                      .filter(b -> b != null && b.isUi())
                      .map(MessageBlockVO::id)
                      .collect(Collectors.toSet());
        boolean emittedUiRemoved = !emission.emittedUiBlockIds.isEmpty() && emission.emittedUiBlockIds.stream().anyMatch(id -> !finalUiIds.contains(id));

        if (emission.streamAborted) {
            if (resetListener != null) resetListener.accept(new AiStreamResetVO("JAVA_STREAM_GUARD_ABORTED", true, safeText, 1, finalBlocks));
            return;
        }
        if (previewInvalidated || emittedUiRemoved) {
            String reason = previewInvalidated ? "PREVIEW_INVALIDATED" : "BLOCKS_RECONCILED";
            log.warn("ai_stream_gate_bypass_triggered conversationId={} reason={}", safeLogId(conversationId), reason);
            if (resetListener != null) resetListener.accept(new AiStreamResetVO(reason, true, safeText, 1, finalBlocks));
            return;
        }
        if (emission.emittedAnyLiveDelta) {
            if (safeText.startsWith(emitted)) {
                if (safeText.length() > emitted.length() && deltaListener != null) {
                    deltaListener.accept(safeText.substring(emitted.length()));
                }
            } else if (normalizeForStreamMatch(safeText).equals(normalizeForStreamMatch(emitted))) {
                // 仅存在空白/换行符规整差异，不触发全量 reset 闪烁。
            } else if (!emitted.trim().isEmpty() && safeText.trim().startsWith(emitted.trim())) {
                String trimmedSafe = safeText.trim();
                String trimmedEmitted = emitted.trim();
                if (trimmedSafe.length() > trimmedEmitted.length() && deltaListener != null) {
                    deltaListener.accept(trimmedSafe.substring(trimmedEmitted.length()));
                }
            } else {
                log.warn("ai_stream_gate_bypass_triggered conversationId={} reason=FINAL_ANSWER_RECONCILED", safeLogId(conversationId));
                if (resetListener != null) resetListener.accept(new AiStreamResetVO("FINAL_ANSWER_RECONCILED", true, safeText, 1, finalBlocks));
                return;
            }
        }
        if (blockEventListener != null && emission.emittedAnyBlockEvent && finalBlocks != null && !finalBlocks.isEmpty()) {
            for (int i = 0; i < finalBlocks.size(); i++) {
                MessageBlockVO block = finalBlocks.get(i);
                if (block != null && block.isUi() && !emission.emittedUiBlockIds.contains(block.id())) {
                    boolean commitReady = Boolean.TRUE.equals(block.props().get("commitReady"));
                    blockEventListener.accept(
                        AiStreamBlockEventVO.blockStart(block.id(), i, MessageBlockVO.KIND_UI, block.component(), MessageBlockVO.STATUS_SKELETON, Map.of())
                    );
                    blockEventListener.accept(AiStreamBlockEventVO.uiBlock(block.id(), i, block.component(), block.props(), commitReady));
                    blockEventListener.accept(
                        AiStreamBlockEventVO.blockEnd(block.id(), i, MessageBlockVO.KIND_UI, block.component(), MessageBlockVO.STATUS_DONE)
                    );
                    emission.emittedUiBlockIds.add(block.id());
                }
            }
        }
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
                    reason,
                    avail
                )
            );
        }
        return List.copyOf(verified);
    }

    /** 最终提案条目必须经过 ADR-02 纯结构化交易护栏（含 Python 结构化预算上限）与 Java 实时候选快照双重校验，零幻觉 SKU 穿透。 */
    private List<ProposalItemVO> reconcileProposalItems(TurnContext context, List<AiRecommendationVO> rawRecommendations, Long budgetMaxCent) {
        if (context.knowledgeOnly() || context.personalOrderInquiry() || rawRecommendations.isEmpty()) return List.of();
        List<AiRecommendationVO> cleanRecommendations = rawRecommendations
            .stream()
            .filter(r -> r != null && r.skuId() != null && !hasAnyControlChar(r.skuId()))
            .toList();
        if (cleanRecommendations.isEmpty()) return List.of();
        List<ProposalItemVO> quotes = context.candidateSnapshot().quotes();
        Map<String, Long> available = context.candidateSnapshot().available();
        List<ProposalItemVO> selected = RecommendationPolicy.select(cleanRecommendations, quotes, available, budgetMaxCent);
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
                    sanitizeOptionalReason(item.reason()),
                    avail
                )
            );
        }
        return List.copyOf(reconciled);
    }

    /**
     * Intelligent UI 允许用户在模型自由拼装的交互界面中勾选或替换本轮任何合法可售候选 SKU。
     * 这里将持久化 Proposal.items 范围扩展到本轮候选池（最多 MAX_PROPOSAL_SKUS=20，默认推荐排在前面），
     * 同时 authority.defaultSkuIds 仍精确记录求解器初始默认选中项，消除“看得见选不了”。
     */
    private List<ProposalItemVO> expandConfirmableProposalItems(TurnContext context, List<ProposalItemVO> defaultItems) {
        if (context.knowledgeOnly() || context.personalOrderInquiry()) return defaultItems;
        List<ProposalItemVO> quotes = context.candidateSnapshot().quotes();
        Map<String, Long> available = context.candidateSnapshot().available();
        if (quotes == null || quotes.isEmpty()) return defaultItems;
        List<ProposalItemVO> expanded = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        for (ProposalItemVO item : defaultItems) {
            if (item != null && item.skuId() != null && seen.add(item.skuId()) && expanded.size() < RecommendationPolicy.MAX_PROPOSAL_SKUS) {
                expanded.add(item);
            }
        }
        for (ProposalItemVO quote : quotes) {
            if (expanded.size() >= RecommendationPolicy.MAX_PROPOSAL_SKUS) break;
            if (!isLiveSellableQuote(quote) || quote.skuId() == null || !seen.add(quote.skuId())) continue;
            long avail = available.getOrDefault(quote.skuId(), 0L);
            if (avail < 1L) continue;
            expanded.add(
                new ProposalItemVO(
                    quote.skuId(),
                    quote.merchantId(),
                    quote.title(),
                    quote.specKey(),
                    quote.priceCent(),
                    quote.quoteVersion(),
                    1,
                    quote.imageUrl(),
                    quote.productId(),
                    "",
                    avail
                )
            );
        }
        return List.copyOf(expanded);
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
        Map<String, String> visibilityByDoc = currentScope
            .stream()
            .collect(Collectors.toMap(KnowledgeScopeVO::id, KnowledgeScopeVO::visibility, (first, second) -> first));
        String sanitizedWarning = sanitizeWarning(answer.warning(), context.question());
        boolean hasWarning = sanitizedWarning != null && !sanitizedWarning.isBlank();
        boolean hasNonPublicCitation = citations.stream().anyMatch(c -> !"PUBLIC".equals(visibilityByDoc.get(c.documentId())));
        boolean replacementRequest = REPLACEMENT_PATTERN.matcher(context.question()).find();
        boolean specConstrained = answer.specConstrained();
        String cleanedNatural = isSafeNaturalAnswer(answer.answer()) ? GenUiBlockHydrator.stripFenceArtifacts(answer.answer()) : "";
        boolean floorPriceFastPath =
            ("LOCAL_RETRIEVAL_DEMO".equals(answer.mode()) || "LLM".equals(answer.mode())) &&
            !context.knowledgeOnly() &&
            !context.personalOrderInquiry() &&
            !hasWarning &&
            !specConstrained &&
            rawRecommendations.isEmpty() &&
            items.isEmpty() &&
            citations.isEmpty() &&
            !hasNonPublicCitation &&
            !cleanedNatural.isBlank() &&
            !leaksPrompt(cleanedNatural, context.question()) &&
            (cleanedNatural.contains("最低价") ||
                cleanedNatural.contains("暂无法再便宜") ||
                cleanedNatural.contains("当前搭配") ||
                cleanedNatural.contains("最低单价"));
        boolean hasLiveIuiCandidates =
            answer.blocks() != null &&
            answer.blocks().stream().anyMatch(b -> b != null && b.isUi() && GenUiBlockHydrator.COMP_INTELLIGENT_UI.equals(b.component())) &&
            context.candidateSnapshot() != null &&
            context.candidateSnapshot().quotes() != null &&
            !context.candidateSnapshot().quotes().isEmpty();
        boolean rejectedRecommendation =
            !context.knowledgeOnly() &&
            !context.personalOrderInquiry() &&
            items.isEmpty() &&
            ((replacementRequest && !floorPriceFastPath) || !rawRecommendations.isEmpty() || (specConstrained && !hasLiveIuiCandidates));
        // Python 明确命中的非导购/隐私护栏/未上架/底价快路径（LOCAL_RETRIEVAL_DEMO 且无告警、无被拒推荐、无知识缺口、无敏感/Prompt 泄漏）原样保留。
        boolean cleanLocalFastPath =
            "LOCAL_RETRIEVAL_DEMO".equals(answer.mode()) &&
            !context.knowledgeOnly() &&
            !context.personalOrderInquiry() &&
            !hasNonPublicCitation &&
            !hasWarning &&
            !rejectedRecommendation &&
            rawRecommendations.isEmpty() &&
            items.isEmpty() &&
            citations.isEmpty() &&
            !cleanedNatural.isBlank() &&
            !leaksPrompt(cleanedNatural, context.question());
        String safeText;
        boolean javaRewroteLlm = false;
        String javaRewriteReason = null;
        if ("LLM".equals(answer.mode()) && !hasNonPublicCitation && !rejectedRecommendation && !cleanedNatural.isBlank()) {
            String natural = cleanedNatural;
            if (!items.isEmpty() && !natural.contains("不会自动下单") && !natural.contains("加入购物车")) {
                natural = natural + "\n\n确认提案后只加入购物车，不会自动下单或付款。";
            }
            safeText = natural;
        } else if (cleanLocalFastPath) {
            safeText = cleanedNatural;
        } else {
            if ("LLM".equals(answer.mode())) {
                javaRewroteLlm = true;
                javaRewriteReason = hasNonPublicCitation
                    ? "NON_PUBLIC_CITATION_REWRITE"
                    : rejectedRecommendation
                      ? "REJECTED_RECOMMENDATION_REWRITE"
                      : "JAVA_GUARDRAIL_TEXT_REWRITE";
            }
            safeText = ShoppingAnswerPolicy.evidenceAnswer(citations);
            if (
                !context.knowledgeOnly() &&
                !context.personalOrderInquiry() &&
                (replacementRequest || !items.isEmpty() || !rawRecommendations.isEmpty() || specConstrained)
            ) {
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
        String effectiveWarning = sanitizedWarning;
        if (javaRewroteLlm && (effectiveWarning == null || effectiveWarning.isBlank())) {
            effectiveWarning = "模型输出已由服务端实时权限或库存复验改写为安全核验结果；未执行任何购物操作。";
        }
        AiTurnDiagnosticsVO nextDiagnostics = answer.diagnostics();
        if (javaRewroteLlm) {
            nextDiagnostics =
                nextDiagnostics != null
                    ? nextDiagnostics.withOutcome("GUARDRAIL_REWRITE", javaRewriteReason, "FALLBACK_BLOCKS", answer.mode(), effectiveWarning, null, null)
                    : new AiTurnDiagnosticsVO(
                          "GUARDRAIL_REWRITE",
                          javaRewriteReason,
                          "FALLBACK_BLOCKS",
                          0,
                          null,
                          null,
                          null,
                          null,
                          null,
                          null,
                          1,
                          answer.mode(),
                          effectiveWarning,
                          null,
                          null
                      );
        }
        boolean sameStoreUnavailable = effectiveWarning != null && effectiveWarning.contains("暂无单家自提点同时售卖");
        boolean allowModelBlocks =
            ("LLM".equals(answer.mode()) || cleanLocalFastPath) && !hasNonPublicCitation && !rejectedRecommendation && isSafeNaturalAnswer(answer.answer());
        boolean pythonProvidedBlocks = answer.blocks() != null && !answer.blocks().isEmpty();
        boolean pythonEmittedClarify =
            pythonProvidedBlocks &&
            answer
                .blocks()
                .stream()
                .anyMatch(b -> b != null && b.isUi() && GenUiBlockHydrator.COMP_CLARIFY_SELECTOR.equals(b.component()));
        boolean pythonOmittedClarifyIntentionally = allowModelBlocks && pythonProvidedBlocks && !pythonEmittedClarify;
        boolean policyOrAfterSalesQuestion =
            context.question() != null &&
            context.question().matches(".*(?:几点|关门|开门|营业|售后|怎么退|退款|退货|规则|自提点|核销|取货|保质期).*");
        boolean shouldSuggestClarify =
            !context.knowledgeOnly() &&
            !context.personalOrderInquiry() &&
            !policyOrAfterSalesQuestion &&
            items.isEmpty() &&
            citations.isEmpty() &&
            !isPrivacyRefusal(safeText) &&
            !pythonOmittedClarifyIntentionally &&
            (pythonEmittedClarify || (!cleanLocalFastPath && (safeText.contains("请明确") || safeText.contains("请补充") || safeText.contains("请放宽"))));
        Map<String, ProposalItemVO> liveQuotesBySku = indexQuotesBySku(context.candidateSnapshot().quotes());
        Set<String> authorizedSkuIds = new java.util.LinkedHashSet<>(liveQuotesBySku.keySet());
        for (ProposalItemVO item : items) {
            if (item != null && item.skuId() != null) authorizedSkuIds.add(item.skuId());
        }
        Set<String> authorizedDocIds = citations
            .stream()
            .filter(c -> c != null && c.documentId() != null && !c.documentId().isBlank())
            .map(AiCitationVO::documentId)
            .collect(Collectors.toCollection(java.util.LinkedHashSet::new));
        safeText = GenUiBlockHydrator.sanitizeMarkdownText(safeText, authorizedSkuIds, authorizedDocIds);
        List<MessageBlockVO> authorityBlocks = GenUiBlockHydrator.buildFinalAuthorityBlocks(
            allowModelBlocks ? answer.blocks() : List.of(),
            safeText,
            liveQuotesBySku,
            context.candidateSnapshot().available(),
            items,
            null,
            answer.budgetMaxCent(),
            citations,
            sameStoreUnavailable,
            shouldSuggestClarify,
            context.authorityMetadata()
        );
        return new AiAnswerVO(
            safeText,
            answer.mode(),
            answer.retrievalMode(),
            sanitizeRewrittenQuery(answer.rewrittenQuery()),
            effectiveWarning,
            List.copyOf(citations),
            verified,
            answer.latencyMs(),
            answer.budgetMaxCent(),
            specConstrained,
            authorityBlocks,
            answer.vectorMeta(),
            nextDiagnostics
        );
    }

    private static boolean isPrivacyRefusal(String text) {
        return text != null && (text.contains("隐私") || text.contains("无法查询其他用户") || text.contains("账号与隐私保护"));
    }

    private ChatResult answerPersonalOrderInquiry(
        String actor,
        ConversationTurnVO turn,
        String question,
        Consumer<String> stageListener,
        Consumer<AiStreamStageVO> stageEventListener,
        Consumer<String> deltaListener,
        Consumer<AiStreamBlockEventVO> blockEventListener
    ) {
        long started = System.nanoTime();
        emitStage(stageListener, stageEventListener, "verifying", "正在同步本人实时订单与自提进度", null, null);
        List<KnowledgeScopeVO> documents = safeReadableScope(actor);
        String fingerprint = scopeFingerprint(documents);
        var page = orderQuery.mine(actor, null, 1, 3);
        List<OrderReadModel> recent = page == null || page.items() == null ? List.of() : page.items();
        String summary;
        List<Map<String, Object>> orderSummaries = new ArrayList<>();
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

                Map<String, Object> orderCardRow = new java.util.LinkedHashMap<>();
                orderCardRow.put("orderId", o.orderId());
                orderCardRow.put("merchantId", o.merchantId());
                orderCardRow.put("merchantName", o.pickupStoreName() != null && !o.pickupStoreName().isBlank() ? o.pickupStoreName() : o.merchantName());
                String displayStatus = "PAID".equals(o.status()) && o.pickup() != null && "READY".equals(o.pickup().status()) ? "READY_FOR_PICKUP" : o.status();
                orderCardRow.put("status", displayStatus);
                orderCardRow.put("totalCent", o.totalCent());
                orderCardRow.put("createdAt", o.createdAt() == null ? null : o.createdAt().toString());
                String livePickupCode =
                    o.pickup() != null && o.pickup().pickupCode() != null && !o.pickup().pickupCode().isBlank() ? o.pickup().pickupCode().strip() : null;
                if (livePickupCode != null) {
                    orderCardRow.put("pickupCode", livePickupCode);
                    orderCardRow.put("pickupPin", livePickupCode);
                }
                String livePickupLocation =
                    o.pickupLocation() != null && !o.pickupLocation().isBlank()
                        ? o.pickupLocation().strip()
                        : o.pickupStoreName() != null && !o.pickupStoreName().isBlank()
                          ? o.pickupStoreName().strip()
                          : null;
                if (livePickupLocation != null) {
                    orderCardRow.put("pickupLocation", livePickupLocation);
                }
                orderCardRow.put(
                    "items",
                    orderItems == null
                        ? List.of()
                        : orderItems
                              .stream()
                              .map(i -> Map.<String, Object>of("title", i.title(), "specKey", i.specKey(), "quantity", i.quantity()))
                              .toList()
                );
                orderSummaries.add(orderCardRow);
            }
            sb.append("以上为服务端实时只读状态；如需出示自提核销码或申请退款，请前往「我的订单」页面操作。");
            summary = sb.toString();
        }
        List<MessageBlockVO> orderBlocks = GenUiBlockHydrator.buildOrderStatusBlocks(summary, orderSummaries);
        if (blockEventListener != null) {
            blockEventListener.accept(
                AiStreamBlockEventVO.blockStart("blk-md-0", 0, MessageBlockVO.KIND_MARKDOWN, null, MessageBlockVO.STATUS_STREAMING, Map.of())
            );
            blockEventListener.accept(AiStreamBlockEventVO.blockDelta("blk-md-0", 0, summary));
            blockEventListener.accept(AiStreamBlockEventVO.blockEnd("blk-md-0", 0, MessageBlockVO.KIND_MARKDOWN, null, MessageBlockVO.STATUS_DONE));
            MessageBlockVO orderUi = orderBlocks.get(orderBlocks.size() - 1);
            blockEventListener.accept(
                AiStreamBlockEventVO.blockStart(orderUi.id(), 1, MessageBlockVO.KIND_UI, orderUi.component(), MessageBlockVO.STATUS_SKELETON, Map.of())
            );
            blockEventListener.accept(AiStreamBlockEventVO.uiBlock(orderUi.id(), 1, orderUi.component(), orderUi.props(), true));
            blockEventListener.accept(AiStreamBlockEventVO.blockEnd(orderUi.id(), 1, MessageBlockVO.KIND_UI, orderUi.component(), MessageBlockVO.STATUS_DONE));
        }
        if (deltaListener != null) deltaListener.accept(summary);
        long latencyMs = Duration.ofNanos(System.nanoTime() - started).toMillis();
        String rewritten = sanitizeRewrittenQuery(question.replaceAll("\\s+", " "));
        AiTurnDiagnosticsVO orderDiag = AiTurnDiagnosticsVO.ruleFastPath("JAVA_PERSONAL_ORDER_INQUIRY", "LOCAL_RETRIEVAL_DEMO", "");
        AiAnswerVO safe = new AiAnswerVO(
            summary,
            "LOCAL_RETRIEVAL_DEMO",
            "LOCAL_CHAR_NGRAM_DEMO",
            rewritten,
            "",
            List.of(),
            List.of(),
            latencyMs,
            null,
            false,
            orderBlocks,
            null,
            orderDiag
        );
        ensureTurnActive(actor, turn.conversationId());
        ProposalVO proposal = completeTurn(actor, turn, question, summary, List.of(), List.of(), orderBlocks, fingerprint, orderDiag);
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
        List<MessageBlockVO> blocks,
        String fingerprint,
        AiTurnDiagnosticsVO diagnostics
    ) {
        long boundedMinutes = Math.max(1L, Math.min(proposalMinutesSupplier.getAsLong(), 30L));
        try {
            if (((blocks == null || blocks.isEmpty()) && diagnostics == null) || !turns.supportsMessageBlocks()) {
                return turns.complete(turn, question, answerText, items, citations, clock.instant().plusSeconds(boundedMinutes * 60L), fingerprint);
            }
            if (!turns.supportsTurnDiagnostics()) {
                return turns.complete(turn, question, answerText, items, citations, blocks, clock.instant().plusSeconds(boundedMinutes * 60L), fingerprint);
            }
            return turns.complete(
                turn,
                question,
                answerText,
                items,
                citations,
                blocks,
                clock.instant().plusSeconds(boundedMinutes * 60L),
                fingerprint,
                diagnostics
            );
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
        ensureTurnActive(actor, conversation, null);
    }

    private void ensureTurnActive(String actor, String conversation, BooleanSupplier immediateCancelled) {
        if (immediateCancelled != null && immediateCancelled.getAsBoolean()) {
            throw new AiTurnCancelledException();
        }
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

    private static boolean isBlockedShoppingComponent(TurnContext context, String component) {
        if (component == null) return false;
        if (!context.knowledgeOnly() && !context.personalOrderInquiry()) return false;
        String trimmed = component.trim();
        return (
            GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(trimmed) ||
            GenUiBlockHydrator.COMP_COMPARE_MATRIX.equals(trimmed) ||
            GenUiBlockHydrator.COMP_BUDGET_METER.equals(trimmed)
        );
    }

    private static Map<String, Object> enrichDraftPropsWithSharedBadges(
        String rawComponent,
        Map<String, Object> draftProps,
        Map<String, String> sharedBadgesSink
    ) {
        if (rawComponent == null || sharedBadgesSink == null) return draftProps;
        String component = rawComponent.trim();
        if (!GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(component) && !GenUiBlockHydrator.COMP_COMPARE_MATRIX.equals(component)) {
            return draftProps;
        }
        GenUiBlockHydrator.collectSanitizedBadgesFromProps(draftProps, sharedBadgesSink);
        if (sharedBadgesSink.isEmpty()) return draftProps;
        Map<String, Object> safeDraft = draftProps == null ? Map.of() : draftProps;
        Map<String, Object> mergedBadges = new java.util.LinkedHashMap<>(sharedBadgesSink);
        if (safeDraft.get("badgeBySku") instanceof Map<?, ?> ownMap) {
            for (var entry : ownMap.entrySet()) {
                if (entry.getKey() instanceof String k && entry.getValue() instanceof String v && !k.isBlank() && !v.isBlank()) {
                    mergedBadges.put(k.trim(), v.trim());
                }
            }
        }
        Map<String, Object> enriched = new java.util.LinkedHashMap<>(safeDraft);
        enriched.put("badgeBySku", mergedBadges);
        return enriched;
    }

    private List<MessageBlockVO> hydrateResetBlocks(
        String actor,
        TurnContext context,
        List<MessageBlockVO> rawBlocks,
        Map<String, ProposalItemVO> quotesBySku,
        Map<String, Long> available,
        List<ProposalItemVO> lastVerifiedPreviewItems,
        Long budgetMaxCent,
        Map<String, String> observedBadgesBySku
    ) {
        if (rawBlocks == null || rawBlocks.isEmpty()) return List.of();
        Map<String, String> sharedBadges = new java.util.LinkedHashMap<>();
        if (observedBadgesBySku != null) {
            sharedBadges.putAll(observedBadgesBySku);
        }
        sharedBadges.putAll(GenUiBlockHydrator.collectSanitizedBadges(rawBlocks));
        if (observedBadgesBySku != null) {
            observedBadgesBySku.putAll(sharedBadges);
        }
        Set<String> authorizedDocIds = context
            .readableDocuments()
            .stream()
            .filter(d -> d != null && d.id() != null && !d.id().isBlank())
            .map(KnowledgeScopeVO::id)
            .collect(Collectors.toCollection(java.util.LinkedHashSet::new));
        List<MessageBlockVO> out = new ArrayList<>(rawBlocks.size());
        for (MessageBlockVO block : rawBlocks) {
            if (block == null || out.size() >= GenUiBlockHydrator.MAX_BLOCKS_PER_MESSAGE) break;
            if (block.isMarkdown()) {
                String cleaned = GenUiBlockHydrator.sanitizeMarkdownText(block.text(), quotesBySku.keySet(), authorizedDocIds);
                if (!cleaned.isBlank() && isSafeNaturalAnswer(cleaned)) {
                    out.add(MessageBlockVO.markdown(block.id(), cleaned));
                }
            } else if (block.isUi()) {
                if (!GenUiBlockHydrator.isAllowedLlmComponent(block.component()) || isBlockedShoppingComponent(context, block.component())) {
                    continue;
                }
                List<AiCitationVO> midStreamCitations = GenUiBlockHydrator.COMP_CITATION_CARDS.equals(block.component())
                    ? resolveMidStreamCitations(actor, block.props(), context.readableDocuments())
                    : List.of();
                Map<String, Object> enrichedProps = enrichDraftPropsWithSharedBadges(block.component(), block.props(), sharedBadges);
                GenUiBlockHydrator.hydrateDraftUiBlock(
                    block.id(),
                    block.component(),
                    enrichedProps,
                    quotesBySku,
                    available,
                    lastVerifiedPreviewItems,
                    budgetMaxCent,
                    midStreamCitations,
                    null,
                    false,
                    false,
                    context.authorityMetadata()
                ).ifPresent(out::add);
            }
        }
        return List.copyOf(out);
    }

    /** 流中 citation_cards 权威水合：仅允许当前授权知识范围中的文档，内部文档严格遮蔽原文片段。 */
    private List<AiCitationVO> resolveMidStreamCitations(String actor, Map<String, Object> draftProps, List<KnowledgeScopeVO> readableDocuments) {
        if (draftProps == null || draftProps.isEmpty() || readableDocuments == null || readableDocuments.isEmpty()) return List.of();
        Map<String, KnowledgeScopeVO> scopeById = new java.util.LinkedHashMap<>();
        for (KnowledgeScopeVO doc : readableDocuments) {
            if (doc != null && doc.id() != null) scopeById.putIfAbsent(doc.id(), doc);
        }
        java.util.LinkedHashSet<String> requestedIds = new java.util.LinkedHashSet<>();
        Object rawDocIds = draftProps.get("documentIds");
        if (rawDocIds instanceof java.util.Collection<?> col) {
            for (Object item : col) {
                if (item instanceof String s && scopeById.containsKey(s.trim())) requestedIds.add(s.trim());
            }
        }
        Object rawCitations = draftProps.get("citations");
        if (rawCitations instanceof java.util.Collection<?> col) {
            for (Object item : col) {
                if (item instanceof Map<?, ?> map && map.get("documentId") instanceof String s && scopeById.containsKey(s.trim())) {
                    requestedIds.add(s.trim());
                }
            }
        }
        if (requestedIds.isEmpty()) return List.of();
        List<String> allowedIds = requestedIds.stream().limit(10).toList();
        Map<String, KnowledgeDocumentVO> docsById = new java.util.LinkedHashMap<>();
        try {
            List<KnowledgeDocumentVO> fetched = knowledge.citationDocuments(actor, allowedIds);
            if (fetched != null) {
                for (KnowledgeDocumentVO doc : fetched) {
                    if (doc != null && doc.id() != null) docsById.putIfAbsent(doc.id(), doc);
                }
            }
        } catch (RuntimeException ignored) {
            // 流中预览仅做尽最大努力元数据水合，最终仍由 EvidenceAssembler.verifyOutput 强制复验。
        }
        List<AiCitationVO> result = new ArrayList<>(allowedIds.size());
        for (String docId : allowedIds) {
            KnowledgeScopeVO scope = scopeById.get(docId);
            if (scope == null) continue;
            KnowledgeDocumentVO fullDoc = docsById.get(docId);
            boolean isPublic = "PUBLIC".equals(fullDoc != null ? fullDoc.visibility() : scope.visibility());
            String title = fullDoc != null && fullDoc.title() != null ? fullDoc.title() : scope.title();
            String snippet;
            if (!isPublic) {
                snippet = "内部资料来源，原文片段不公开展示";
            } else if (fullDoc != null && fullDoc.content() != null && !fullDoc.content().isBlank()) {
                String normalized = fullDoc.content().replaceAll("\\s+", " ").trim();
                snippet = normalized.length() <= 160 ? normalized : normalized.substring(0, 160) + "…";
            } else {
                snippet = "";
            }
            result.add(new AiCitationVO(docId, docId + ":0", title == null ? "参考说明" : title, snippet, 1.0));
        }
        return List.copyOf(result);
    }

    private static String normalizeForStreamMatch(String text) {
        if (text == null || text.isEmpty()) return "";
        return text.replace("\r\n", "\n").replace('\r', '\n').replaceAll("[ \\t]*\\n[ \\t\\n]*", "\n").trim();
    }

    static Long resolveLiveBudgetHint(String question, List<MessageVO> history) {
        Long direct = extractBudgetHintCent(question);
        if (direct != null) return direct;
        if (history == null || history.isEmpty()) return null;
        for (int i = history.size() - 1; i >= 0; i--) {
            MessageVO msg = history.get(i);
            if (msg == null) continue;
            if ("assistant".equals(msg.role()) && msg.blocks() != null) {
                for (MessageBlockVO block : msg.blocks()) {
                    if (block == null || !block.isUi() || block.props() == null) continue;
                    Object rawBudget = block.props().get("budgetMaxCent");
                    if (rawBudget instanceof Number num) {
                        long cent = num.longValue();
                        if (cent >= 100L && cent <= 500_000L) return cent;
                    }
                }
            }
            if ("user".equals(msg.role())) {
                Long priorBudget = extractBudgetHintCent(msg.content());
                if (priorBudget != null) return priorBudget;
            }
        }
        return null;
    }

    static Long extractBudgetHintCent(String question) {
        if (question == null || question.isBlank()) return null;
        var matcher = BUDGET_HINT_PATTERN.matcher(question);
        if (matcher.find()) {
            String num = matcher.group(1) != null ? matcher.group(1) : matcher.group(2);
            if (num != null && !num.isBlank()) {
                try {
                    double yuan = Double.parseDouble(num);
                    if (Double.isFinite(yuan) && yuan >= 1.0 && yuan <= 5000.0) {
                        return Math.round(yuan * 100.0);
                    }
                } catch (NumberFormatException ignored) {}
            }
        }
        var cnMatcher = CHINESE_BUDGET_HINT_PATTERN.matcher(question);
        if (cnMatcher.find()) {
            String cn = cnMatcher.group(1) != null ? cnMatcher.group(1) : cnMatcher.group(2) != null ? cnMatcher.group(2) : cnMatcher.group(3);
            Long yuan = parseChineseYuan(cn);
            if (yuan != null && yuan >= 1L && yuan <= 5000L) {
                return yuan * 100L;
            }
        }
        return null;
    }

    private static Long parseChineseYuan(String raw) {
        if (raw == null || raw.isBlank()) return null;
        long total = 0L;
        long current = 0L;
        boolean seenDigit = false;
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            long digit = switch (ch) {
                case '零' -> 0L;
                case '一' -> 1L;
                case '二', '两' -> 2L;
                case '三' -> 3L;
                case '四' -> 4L;
                case '五' -> 5L;
                case '六' -> 6L;
                case '七' -> 7L;
                case '八' -> 8L;
                case '九' -> 9L;
                default -> -1L;
            };
            if (digit >= 0L) {
                current = digit;
                seenDigit = true;
                continue;
            }
            long unit = switch (ch) {
                case '十' -> 10L;
                case '百' -> 100L;
                case '千' -> 1000L;
                default -> -1L;
            };
            if (unit < 0L) return null;
            long factor = seenDigit ? current : 1L;
            total += factor * unit;
            current = 0L;
            seenDigit = false;
        }
        total += current;
        return total > 0L ? total : null;
    }

    private static final class StreamEmissionState {

        private final StringBuilder emittedText = new StringBuilder();
        private final StringBuilder emittedTail = new StringBuilder(64);
        private final StringBuilder blockTail = new StringBuilder(64);
        private final Set<String> suppressedBlockIds = new HashSet<>();
        private final Set<String> droppedBlockIds = new HashSet<>();
        private final Set<String> emittedUiBlockIds = new java.util.LinkedHashSet<>();
        private final Map<String, String> observedBadgesBySku = new java.util.LinkedHashMap<>();
        private List<ProposalItemVO> lastVerifiedPreviewItems = List.of();
        private Long previewBudgetMaxCent;
        private int lastStageRank;
        private boolean emittedVerifyingStage;
        private boolean streamAborted;
        private boolean emittedAnyLiveDelta;
        private boolean emittedAnyBlockEvent;
        private boolean previewEmitted;

        private void appendEmitted(String delta) {
            emittedAnyLiveDelta = true;
            emittedText.append(delta);
            String combined = emittedTail.toString() + delta;
            int tailStart = Math.max(0, combined.length() - 64);
            emittedTail.setLength(0);
            emittedTail.append(combined, tailStart, combined.length());
        }

        private void appendBlockTail(String delta) {
            String combined = blockTail.toString() + delta;
            int tailStart = Math.max(0, combined.length() - 64);
            blockTail.setLength(0);
            blockTail.append(combined, tailStart, combined.length());
        }

        private void applyReset(String replacementText, boolean clearPreview, List<MessageBlockVO> replacementBlocks) {
            emittedAnyLiveDelta = true;
            emittedText.setLength(0);
            emittedText.append(replacementText);
            int tailStart = Math.max(0, replacementText.length() - 64);
            emittedTail.setLength(0);
            emittedTail.append(replacementText, tailStart, replacementText.length());
            blockTail.setLength(0);
            blockTail.append(replacementText, tailStart, replacementText.length());
            if (clearPreview) previewEmitted = false;
            emittedUiBlockIds.clear();
            if (replacementBlocks != null) {
                for (MessageBlockVO block : replacementBlocks) {
                    if (block != null && block.isUi()) {
                        emittedUiBlockIds.add(block.id());
                    }
                }
            }
        }
    }

    private record TurnContext(
        String conversationId,
        String question,
        String fingerprint,
        List<KnowledgeScopeVO> readableDocuments,
        List<MessageVO> history,
        CandidateResolver.CandidateSnapshot candidateSnapshot,
        GenUiBlockHydrator.AuthorityMetadata authorityMetadata,
        AiQueryEntity aiQuery,
        boolean knowledgeOnly,
        boolean personalOrderInquiry,
        AiTurnDiagnosticsVO recallLlmMeta
    ) {}
}
