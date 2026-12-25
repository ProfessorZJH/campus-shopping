package cn.bugstack.ai.cases.shoppingai.impl;

import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.cases.shoppingai.model.KnowledgeDebugResult;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamBlockEventVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamStageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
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
import java.time.Instant;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongConsumer;
import java.util.function.LongSupplier;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * 导购轮次基础协作者（包级私有，零事务边界）：
 * 1. 负责输入净化、历史消息权限复核与提案块对账（loadHistory）、检索调试（debugRetrieval）与本地取消标志管理；
 * 2. 正式导购对话由 {@link cn.bugstack.ai.cases.shoppingai.agent.AgentTurnOrchestrator} 统一编排；
 * 3. 已彻底移除旧版正则意图拦截、CandidateResolver、stageRank 与 event: reset 回滚逻辑。
 */
final class ShoppingAiTurnCoordinator {

    private static final Logger log = LoggerFactory.getLogger(ShoppingAiTurnCoordinator.class);

    static final int MAX_ID_LENGTH = 64;
    static final int MAX_CHAT_QUESTION_LENGTH = 2000;
    static final int MAX_DEBUG_QUESTION_LENGTH = 1000;
    static final int HISTORY_CONTEXT_LIMIT = 12;
    static final int HISTORY_VIEW_LIMIT = 100;
    static final int MAX_WARNING_LENGTH = 200;
    static final String REDACTED_WARNING_FALLBACK = "智能服务已降级为安全模式，未执行任何购物操作。";

    private static final int MAX_RAW_PROMPT_PADDING = 128;
    private static final int MAX_REASON_LENGTH = 120;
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
    private final ICatalogService catalog;
    private final IInventoryService inventory;
    private final Clock clock;
    private final IConversationTurnCase turns;
    private final EvidenceAssembler evidenceAssembler;
    private final LongSupplier proposalMinutesSupplier;
    private final ConcurrentHashMap<String, Set<AtomicBoolean>> localCancelFlags = new ConcurrentHashMap<>();

    ShoppingAiTurnCoordinator(
        KnowledgeEgressPolicy egress,
        IConversationService conversations,
        IProposalService proposals,
        IAiEnginePort engine,
        IKnowledgeCase knowledge,
        ICatalogService catalog,
        IInventoryService inventory,
        Clock clock,
        IConversationTurnCase turns,
        EvidenceAssembler evidenceAssembler,
        LongSupplier proposalMinutesSupplier
    ) {
        this.egress = egress;
        this.conversations = conversations;
        this.proposals = proposals;
        this.engine = engine;
        this.knowledge = knowledge;
        this.catalog = catalog;
        this.inventory = inventory;
        this.clock = clock == null ? Clock.systemUTC() : clock;
        this.turns = turns;
        this.evidenceAssembler = evidenceAssembler;
        this.proposalMinutesSupplier = proposalMinutesSupplier == null ? () -> 10L : proposalMinutesSupplier;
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
                    .anyMatch(
                        b ->
                            b != null &&
                            b.isUi() &&
                            (GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()) || GenUiBlockHydrator.COMP_INTELLIGENT_UI.equals(b.component()))
                    )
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
        Instant now = clock.instant();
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
                    reconciled,
                    m.diagnostics(),
                    m.turnSummaryJson(),
                    m.thoughtSummaryJson()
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

    /** 兼容旧单测直调路径（零正则拦截、零 stageRank、零 event: reset；生产流量全量走 AgentTurnOrchestrator）。 */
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
        delUnused(stageListener, stageEventListener, resetListener, blockEventListener);
        String cleanConversationId = cleanOptionalId(conversationId, "会话编号");
        String normalizedQuestion = cleanPrompt(question, "问题", MAX_CHAT_QUESTION_LENGTH);
        ConversationTurnVO turn = beginOwnedTurn(cleanActor, cleanConversationId, normalizedQuestion);
        AtomicBoolean localCancelled = new AtomicBoolean(false);
        registerLocalCancelFlag(turn.conversationId(), localCancelled);
        BooleanSupplier immediateCancelled = () ->
            localCancelled.get() || Thread.currentThread().isInterrupted() || (externalCancelled != null && externalCancelled.getAsBoolean());
        boolean committed = false;
        Throwable turnFailure = null;
        try {
            ensureTurnActive(cleanActor, turn.conversationId(), immediateCancelled);
            if (conversationReady != null) conversationReady.accept(turn.conversationId());
            List<KnowledgeScopeVO> readable = safeReadableScope(cleanActor);
            String fingerprint = scopeFingerprint(readable);
            List<MessageVO> history = boundHistory(conversations.messages(cleanActor, turn.conversationId(), HISTORY_CONTEXT_LIMIT), HISTORY_CONTEXT_LIMIT);
            List<MessageVO> safeHistory = evidenceAssembler.sanitizeHistory(cleanActor, history, fingerprint, readable);
            AiRecallVO recall;
            try {
                recall =
                    engine.supportsUiStateRecall() && uiState != null && !uiState.isEmpty()
                        ? engine.recall(normalizedQuestion, safeHistory, null, List.of(), uiState)
                        : engine.recall(normalizedQuestion, safeHistory);
            } catch (RuntimeException failure) {
                throw classifyEngineFailure("recall", turn.conversationId(), failure);
            }
            require(recall != null, ResponseCode.AI_UNAVAILABLE);
            List<ProductCandidateSnapshot> recalled =
                catalog == null ? List.of() : Optional.ofNullable(catalog.candidateRecall(recall.terms(), 60)).orElse(List.of());
            List<String> skuIds = recalled
                .stream()
                .filter(p -> p != null && p.activeSkuIds() != null)
                .flatMap(p -> p.activeSkuIds().stream())
                .distinct()
                .limit(120)
                .toList();
            List<SkuOfferVO> rawOffers =
                catalog == null || skuIds.isEmpty() ? List.of() : Optional.ofNullable(catalog.availableOffers(skuIds)).orElse(List.of());
            Map<String, Long> availableBySku = loadAvailableBySku(rawOffers.stream().map(SkuOfferVO::skuId).distinct().toList());
            List<ProposalItemVO> liveQuotes = rawOffers
                .stream()
                .filter(o -> o != null && o.priceCent() > 0L)
                .map(o ->
                    new ProposalItemVO(
                        o.skuId(),
                        o.merchantId(),
                        o.title(),
                        o.specKey(),
                        o.priceCent(),
                        o.version(),
                        1,
                        o.imageUrl(),
                        o.productId(),
                        "",
                        availableBySku.getOrDefault(o.skuId(), 0L)
                    )
                )
                .toList();
            List<AiOfferVO> offers = rawOffers
                .stream()
                .filter(o -> o != null && o.priceCent() > 0L && availableBySku.getOrDefault(o.skuId(), 0L) > 0L)
                .map(o ->
                    new AiOfferVO(
                        o.skuId(),
                        o.merchantId(),
                        o.title(),
                        o.specKey(),
                        o.description() == null ? "" : o.description(),
                        o.priceCent(),
                        availableBySku.getOrDefault(o.skuId(), 0L)
                    )
                )
                .toList();
            List<KnowledgeScopeVO> preQueryScope = safeReadableScope(cleanActor);
            require(fingerprint.equals(scopeFingerprint(preQueryScope)), ResponseCode.KNOWLEDGE_NOT_READY);
            AiQueryEntity query = new AiQueryEntity(
                normalizedQuestion,
                preQueryScope.stream().map(KnowledgeScopeVO::id).toList(),
                offers,
                safeHistory,
                recall.query(),
                List.of(),
                externalAllowedDocumentIds(preQueryScope),
                null,
                List.of(),
                uiState
            );
            boolean streaming =
                progress != null ||
                deltaListener != null ||
                proposalPreviewListener != null ||
                stageListener != null ||
                stageEventListener != null ||
                blockEventListener != null;
            AiAnswerVO rawAnswer;
            try {
                if (streaming) {
                    LongConsumer safeProgress =
                        progress == null
                            ? null
                            : bytes -> {
                                  ensureTurnActive(cleanActor, turn.conversationId(), immediateCancelled);
                                  progress.accept(bytes);
                              };
                    Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO> safePreview =
                        proposalPreviewListener == null
                            ? null
                            : rawPreview -> {
                                  ensureTurnActive(cleanActor, turn.conversationId(), immediateCancelled);
                                  if (rawPreview == null || rawPreview.recommendations() == null) return;
                                  List<ProposalItemVO> verifiedPreview = reconcilePreviewItems(rawPreview.recommendations(), liveQuotes, availableBySku);
                                  if (!verifiedPreview.isEmpty()) proposalPreviewListener.accept(verifiedPreview);
                              };
                    AtomicBoolean deltaAborted = new AtomicBoolean(false);
                    StringBuilder deltaWindow = new StringBuilder();
                    Consumer<String> safeDelta =
                        deltaListener == null
                            ? null
                            : chunk -> {
                                  ensureTurnActive(cleanActor, turn.conversationId(), immediateCancelled);
                                  if (deltaAborted.get() || chunk == null || chunk.isEmpty()) return;
                                  String combined = deltaWindow + chunk;
                                  if (!isSafeNaturalAnswer(chunk) || !isSafeNaturalAnswer(combined)) {
                                      deltaAborted.set(true);
                                      log.warn("ai_stream_gate_bypass_triggered conversationId={}", turn.conversationId());
                                      return;
                                  }
                                  deltaWindow.append(chunk);
                                  if (deltaWindow.length() > 64) {
                                      deltaWindow.delete(0, deltaWindow.length() - 64);
                                  }
                                  deltaListener.accept(chunk);
                              };
                    if (engine.supportsStreamCancellation()) {
                        rawAnswer = engine.queryStream(
                            query,
                            safeProgress,
                            safeDelta,
                            safePreview,
                            null,
                            blockEventListener,
                            stageEventListener,
                            immediateCancelled
                        );
                    } else if (blockEventListener != null && engine.supportsStreamBlocks()) {
                        rawAnswer = engine.queryStream(query, safeProgress, safeDelta, safePreview, null, blockEventListener);
                    } else if (safePreview != null) {
                        rawAnswer = engine.queryStream(query, safeProgress, safeDelta, safePreview);
                    } else if (safeDelta != null) {
                        rawAnswer = engine.queryStream(query, safeProgress, safeDelta);
                    } else {
                        rawAnswer = engine.queryStream(query, safeProgress);
                    }
                } else {
                    rawAnswer = engine.query(query);
                }
            } catch (RuntimeException failure) {
                if (failure instanceof AiTurnCancelledException) {
                    throw failure;
                }
                if (localCancelled.get() || (externalCancelled != null && externalCancelled.getAsBoolean())) {
                    throw new AiTurnCancelledException();
                }
                throw classifyEngineFailure("query", turn.conversationId(), failure);
            }
            require(rawAnswer != null, ResponseCode.AI_UNAVAILABLE);

            ensureTurnActive(cleanActor, turn.conversationId(), immediateCancelled);
            List<KnowledgeScopeVO> currentScope = safeReadableScope(cleanActor);
            require(fingerprint.equals(scopeFingerprint(currentScope)), ResponseCode.KNOWLEDGE_NOT_READY);
            List<AiCitationVO> rawCitations = rawAnswer.citations() == null ? List.of() : rawAnswer.citations();
            require(rawCitations.stream().allMatch(c -> c != null), ResponseCode.KNOWLEDGE_NOT_READY);
            List<AiCitationVO> citations = evidenceAssembler.verifyOutput(cleanActor, rawCitations, currentScope);
            Map<String, String> visibilityByDoc = currentScope
                .stream()
                .collect(Collectors.toMap(KnowledgeScopeVO::id, KnowledgeScopeVO::visibility, (first, second) -> first));
            boolean hasNonPublicCitation = citations.stream().anyMatch(c -> !"PUBLIC".equals(visibilityByDoc.get(c.documentId())));
            List<AiRecommendationVO> rawRecs = rawAnswer.recommendations() == null ? List.of() : rawAnswer.recommendations();
            List<ProposalItemVO> verifiedItems = reconcileItems(rawRecs, liveQuotes, availableBySku, rawAnswer.budgetMaxCent());
            boolean allRecsRejected = !rawRecs.isEmpty() && verifiedItems.isEmpty();
            String finalCopy = allRecsRejected
                ? "当前没有可核实且满足要求的商品，请明确规格、数量或预算。"
                : hasNonPublicCitation
                  ? ShoppingAnswerPolicy.evidenceAnswer(citations)
                  : !rawAnswer.specConstrained() && "LOCAL_RETRIEVAL_DEMO".equals(rawAnswer.mode()) && !citations.isEmpty() && verifiedItems.isEmpty()
                    ? ShoppingAnswerPolicy.evidenceAnswer(citations)
                    : isSafeNaturalAnswer(rawAnswer.answer())
                      ? ensureCartReminder(rawAnswer.answer().trim(), verifiedItems)
                      : !verifiedItems.isEmpty()
                        ? "已为您核验当前可售商品：" +
                          verifiedItems.stream().map(ProposalItemVO::title).distinct().collect(Collectors.joining("、")) +
                          "，确认后仅加入购物车，不会自动下单或付款。"
                        : !citations.isEmpty()
                          ? ShoppingAnswerPolicy.evidenceAnswer(citations)
                          : "已为您核验当前可售商品与公开说明，未执行任何下单或付款操作。";
            List<MessageBlockVO> blocks = allRecsRejected
                ? List.of(
                      MessageBlockVO.markdown("blk-md-0", finalCopy),
                      GenUiBlockHydrator.hydrateDraftUiBlock(
                          "blk-ui-clarify",
                          GenUiBlockHydrator.COMP_CLARIFY_SELECTOR,
                          Map.of("title", "补充选购条件"),
                          Map.of(),
                          Map.of(),
                          List.of(),
                          null,
                          List.of(),
                          null,
                          false,
                          false,
                          GenUiBlockHydrator.AuthorityMetadata.EMPTY
                      ).orElseGet(() -> MessageBlockVO.ui("blk-ui-clarify", GenUiBlockHydrator.COMP_CLARIFY_SELECTOR, Map.of("title", "补充选购条件")))
                  )
                : rawAnswer.blocks() != null && !rawAnswer.blocks().isEmpty() && isSafeNaturalAnswer(rawAnswer.answer()) && !hasNonPublicCitation
                  ? rawAnswer.blocks()
                  : List.of(MessageBlockVO.markdown("blk-md-0", finalCopy));
            Instant expiresAt = clock.instant().plus(Duration.ofMinutes(Math.max(1L, proposalMinutesSupplier.getAsLong())));
            ProposalVO proposal;
            try {
                proposal = turns.supportsTurnDiagnostics()
                    ? turns.complete(turn, normalizedQuestion, finalCopy, verifiedItems, citations, blocks, expiresAt, fingerprint, rawAnswer.diagnostics())
                    : turns.supportsMessageBlocks()
                      ? turns.complete(turn, normalizedQuestion, finalCopy, verifiedItems, citations, blocks, expiresAt, fingerprint)
                      : turns.complete(turn, normalizedQuestion, finalCopy, verifiedItems, citations, expiresAt, fingerprint);
            } catch (AppException conflict) {
                if (ResponseCode.STATE_CONFLICT.getCode().equals(conflict.getCode())) {
                    ensureTurnActive(cleanActor, turn.conversationId(), immediateCancelled);
                }
                throw conflict;
            }
            committed = true;
            AiAnswerVO safeAnswer = new AiAnswerVO(
                finalCopy,
                rawAnswer.mode(),
                rawAnswer.retrievalMode(),
                sanitizeRewrittenQuery(rawAnswer.rewrittenQuery()),
                sanitizeWarning(rawAnswer.warning(), normalizedQuestion),
                citations,
                verifiedItems
                    .stream()
                    .map(it -> new AiRecommendationVO(it.skuId(), it.quantity(), it.reason()))
                    .toList(),
                rawAnswer.latencyMs(),
                rawAnswer.budgetMaxCent(),
                rawAnswer.specConstrained(),
                blocks,
                rawAnswer.vectorMeta(),
                rawAnswer.diagnostics()
            );
            return new ChatResult(turn.conversationId(), safeAnswer, proposal);
        } catch (RuntimeException failure) {
            RuntimeException classified = classifyTurnFailure(turn.conversationId(), failure);
            turnFailure = classified;
            throw classified;
        } catch (Error error) {
            turnFailure = error;
            throw error;
        } finally {
            unregisterLocalCancelFlag(turn.conversationId(), localCancelled);
            if (!committed) {
                releaseTurnSafely(turn, turnFailure);
            }
        }
    }

    private static void delUnused(Object... ignored) {}

    private static String ensureCartReminder(String answer, List<ProposalItemVO> verifiedItems) {
        if (verifiedItems == null || verifiedItems.isEmpty() || answer.contains("不会自动下单")) {
            return answer;
        }
        return answer + "\n确认提案后只加入购物车，不会自动下单或付款。";
    }

    private Map<String, Long> loadAvailableBySku(List<String> skuIds) {
        if (inventory == null || skuIds == null || skuIds.isEmpty()) return Map.of();
        List<StockVO> snap = inventory.stocks(skuIds);
        if (snap == null || snap.isEmpty()) return Map.of();
        return snap
            .stream()
            .filter(s -> s != null && s.skuId() != null)
            .collect(Collectors.toMap(StockVO::skuId, s -> Math.max(0L, s.onHand() - s.reserved()), (a, b) -> a));
    }

    private List<ProposalItemVO> reconcilePreviewItems(List<AiRecommendationVO> recs, List<ProposalItemVO> quotes, Map<String, Long> availableBySku) {
        if (recs == null || recs.isEmpty() || quotes == null || quotes.isEmpty()) return List.of();
        List<AiRecommendationVO> clamped = new java.util.ArrayList<>();
        for (AiRecommendationVO r : recs) {
            if (r == null || r.skuId() == null) continue;
            if (r.quantity() < RecommendationPolicy.MIN_SKU_QUANTITY || r.quantity() > RecommendationPolicy.MAX_SKU_QUANTITY) continue;
            long avail = availableBySku.getOrDefault(r.skuId(), 0L);
            if (avail <= 0L) continue;
            int qty = Math.min(r.quantity(), (int) Math.min(avail, RecommendationPolicy.MAX_SKU_QUANTITY));
            clamped.add(new AiRecommendationVO(r.skuId(), qty, sanitizeReason(r.reason(), "")));
        }
        return RecommendationPolicy.select(clamped, quotes, availableBySku, null);
    }

    private List<ProposalItemVO> reconcileItems(
        List<AiRecommendationVO> recs,
        List<ProposalItemVO> quotes,
        Map<String, Long> availableBySku,
        Long budgetMaxCent
    ) {
        if (recs == null || recs.isEmpty() || quotes == null || quotes.isEmpty()) return List.of();
        List<AiRecommendationVO> sanitizedRecs = recs
            .stream()
            .filter(r -> r != null && r.skuId() != null)
            .map(r -> new AiRecommendationVO(r.skuId(), r.quantity(), sanitizeReason(r.reason(), "")))
            .toList();
        return RecommendationPolicy.select(sanitizedRecs, quotes, availableBySku, budgetMaxCent);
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

    private void ensureTurnActive(String actor, String conversation, BooleanSupplier immediateCancelled) {
        if (immediateCancelled != null && immediateCancelled.getAsBoolean()) {
            throw new AiTurnCancelledException();
        }
        ConversationTurnStatusVO status = conversations.turnStatus(actor, conversation);
        if (status == null) return;
        if ("CANCEL_REQUESTED".equals(status.status())) throw new AiTurnCancelledException();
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

    private static String sanitizeReason(String rawReason, String specKey) {
        if (rawReason == null || rawReason.isBlank()) return "规格：" + specKey + "；以当前商品卡片为准";
        String trimmed = rawReason.trim();
        if (hasAnyControlChar(trimmed) || containsSensitiveDiagnostic(trimmed)) return "规格：" + specKey + "；以当前商品卡片为准";
        return trimmed.length() <= MAX_REASON_LENGTH ? trimmed : trimmed.substring(0, MAX_REASON_LENGTH);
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
}
