package cn.bugstack.ai.cases.shoppingai.agent;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.agent.AgentToolContracts.*;
import cn.bugstack.ai.cases.shoppingai.impl.ConversationTurnCaseImpl;
import cn.bugstack.ai.cases.shoppingai.impl.EvidenceAssembler;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentStreamEventVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentTurnModels;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IUserPreferenceMemoryService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CancellationException;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * Campus Buyer Agent v5 轮次编排器（Propagation.NEVER 严禁持有长事务与行锁）：
 * 1. 抢占 600 秒 turn_token 租约并签发绑定 (actor, conversationId, turnToken, knowledgeFingerprint) 的 HMAC 能力令牌；
 * 2. 装配真实交替 user/assistant 多轮历史（最近 8 轮）、跨会话受控结构化偏好记忆与前端画布态；
 * 3. 流式或同步驱动 Python Agent Runtime（原生 6-Tool 循环 + 真相先锁 + SSE v3）；
 * 4. 终态复核权限快照与轮次活性，直接基于 Java 锁定的 LockedDraftSnapshot 短事务原子落库并释放租约。
 */
@Service
@Transactional(propagation = Propagation.NEVER)
public class AgentTurnOrchestrator {

    private static final int HISTORY_LIMIT = 16;

    private final IConversationService conversations;
    private final IConversationTurnCase turns;
    private final IKnowledgeCase knowledge;
    private final KnowledgeEgressPolicy egress;
    private final IAiEnginePort engine;
    private final TurnCapabilityTokenService tokenService;
    private final AgentToolGateway toolGateway;
    private final IUserPreferenceMemoryService memoryService;
    private final EvidenceAssembler evidenceAssembler;
    private final Clock clock;

    @Value("${campus.ai.agent.java-tool-base-url:http://127.0.0.1:${server.port:8091}}")
    private String javaToolBaseUrl = "http://127.0.0.1:8091";

    @Value("${campus.proposal.minutes:10}")
    private long proposalMinutes = 10;

    @Autowired
    public AgentTurnOrchestrator(
        IConversationService conversations,
        IConversationTurnCase turns,
        IKnowledgeCase knowledge,
        KnowledgeEgressPolicy egress,
        IAiEnginePort engine,
        TurnCapabilityTokenService tokenService,
        AgentToolGateway toolGateway,
        @Autowired(required = false) IUserPreferenceMemoryService memoryService,
        Clock clock
    ) {
        this.conversations = conversations;
        this.turns = turns;
        this.knowledge = knowledge;
        this.egress = egress;
        this.engine = engine;
        this.tokenService = tokenService;
        this.toolGateway = toolGateway;
        this.memoryService = memoryService;
        this.evidenceAssembler = new EvidenceAssembler(knowledge);
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    public ChatResult runTurn(
        String actor,
        String conversationId,
        String question,
        AiUiStateVO uiState,
        Consumer<String> conversationReady,
        Consumer<AiAgentStreamEventVO> streamEventListener,
        BooleanSupplier externalCancelled
    ) {
        ConversationTurnVO turn = beginOwnedTurn(actor, conversationId, question);
        boolean completed = false;
        try {
            if (externalCancelled != null && externalCancelled.getAsBoolean()) {
                throw new AiTurnCancelledException();
            }
            if (conversationReady != null) {
                conversationReady.accept(turn.conversationId());
            }

            List<KnowledgeScopeVO> scope = Optional.ofNullable(knowledge.readableScope(actor)).orElse(List.of());
            String fingerprint = AgentToolGateway.computeScopeFingerprint(scope);
            List<String> nonPublicTitles = scope
                .stream()
                .filter(s -> !egress.allows(s.visibility(), s.baseId(), s.merchantId()))
                .map(KnowledgeScopeVO::title)
                .filter(t -> t != null && !t.isBlank())
                .distinct()
                .toList();

            List<MessageVO> rawHistory = Optional.ofNullable(conversations.messages(actor, turn.conversationId(), HISTORY_LIMIT)).orElse(List.of());
            List<AiAgentTurnModels.HistoryMessage> historyMsgs = new ArrayList<>(rawHistory.size());
            for (MessageVO m : rawHistory) {
                if (m == null || (!"user".equals(m.role()) && !"assistant".equals(m.role()))) continue;
                historyMsgs.add(new AiAgentTurnModels.HistoryMessage(m.role(), m.content(), null));
            }

            UserPreferenceMemoryVO memory = memoryService == null ? UserPreferenceMemoryVO.empty(actor) : memoryService.get(actor);
            Map<String, Object> prefHints = memory == null || memory.isEmpty() ? Map.of() : memory.toAgentHintMap();

            Map<String, Object> canvasState = toCanvasStateMap(uiState);
            String capToken = tokenService.issue(actor, turn.conversationId(), turn.token(), fingerprint, Duration.ofSeconds(600));
            TurnCapabilityTokenService.Claims claims = tokenService.verify(capToken);

            AiAgentTurnModels.AgentTurnRequest req = new AiAgentTurnModels.AgentTurnRequest(
                question,
                List.copyOf(historyMsgs),
                null,
                prefHints,
                canvasState,
                javaToolBaseUrl,
                capToken,
                nonPublicTitles,
                true
            );

            AiAgentTurnModels.AgentTurnResponse resp;
            try {
                resp = streamEventListener != null ? engine.streamAgentTurn(req, streamEventListener, externalCancelled) : engine.runAgentTurn(req);
            } catch (CancellationException cancelled) {
                throw new AiTurnCancelledException();
            }
            require(resp != null, ResponseCode.AI_UNAVAILABLE);

            // 终态落库前再次复核知识权限快照与轮次活性
            List<KnowledgeScopeVO> latestScope = Optional.ofNullable(knowledge.readableScope(actor)).orElse(List.of());
            require(fingerprint.equals(AgentToolGateway.computeScopeFingerprint(latestScope)), ResponseCode.KNOWLEDGE_NOT_READY);
            ensureTurnActive(actor, turn.conversationId(), externalCancelled);

            // 真相锁定提取：所有提案商品均只能源自本轮 Java 权威签发的 LockedDraftSnapshot，绝不信任未锁定的文本或列表
            List<ProposalItemVO> lockedProposalItems = List.of();
            List<AiCitationVO> verifiedCitations = List.of();
            Long budgetMaxCent = null;
            if (resp.lockedDraft() != null && resp.lockedDraft().get("draftId") instanceof String draftId && !draftId.isBlank()) {
                Optional<AgentToolGateway.CachedLockedDraft> cached = toolGateway.consumeLockedDraft(claims, draftId);
                if (cached.isPresent()) {
                    lockedProposalItems = cached.get().proposalItems();
                    verifiedCitations = cached.get().verifiedCitations();
                    budgetMaxCent = cached.get().snapshot().budgetCent();
                }
            }
            if (verifiedCitations.isEmpty() && resp.citations() != null && !resp.citations().isEmpty()) {
                verifiedCitations = verifyReturnedCitations(actor, resp.citations(), latestScope);
            }

            List<MessageBlockVO> blocks = buildArtifactBlocks(resp.answer(), resp.artifacts());
            Instant expiresAt = clock.instant().plus(Duration.ofMinutes(Math.max(1L, proposalMinutes)));
            ProposalVO proposal = turns.supportsTurnDiagnostics()
                ? turns.complete(turn, question, resp.answer(), lockedProposalItems, verifiedCitations, blocks, expiresAt, fingerprint, resp.diagnostics())
                : turns.complete(turn, question, resp.answer(), lockedProposalItems, verifiedCitations, blocks, expiresAt, fingerprint);
            completed = true;

            List<AiRecommendationVO> recs = lockedProposalItems
                .stream()
                .map(it -> new AiRecommendationVO(it.skuId(), it.quantity(), it.reason()))
                .toList();
            AiAnswerVO answerVo = new AiAnswerVO(
                resp.answer(),
                resp.mode(),
                "AGENT_V5_TOOL_LOOP",
                question,
                "",
                verifiedCitations,
                recs,
                resp.latencyMs(),
                budgetMaxCent,
                false,
                blocks,
                null,
                resp.diagnostics()
            );
            return new ChatResult(turn.conversationId(), answerVo, proposal);
        } finally {
            if (!completed) {
                releaseTurnSafely(actor, turn);
            }
        }
    }

    private ConversationTurnVO beginOwnedTurn(String actor, String conversationId, String question) {
        if (turns instanceof ConversationTurnCaseImpl impl) {
            return impl.beginTurn(actor, conversationId, question);
        }
        return conversations.beginTurn(actor, conversationId, question);
    }

    private void ensureTurnActive(String actor, String conversationId, BooleanSupplier externalCancelled) {
        if (externalCancelled != null && externalCancelled.getAsBoolean()) {
            throw new AiTurnCancelledException();
        }
        ConversationTurnStatusVO status = conversations.turnStatus(actor, conversationId);
        if (status == null || !"RUNNING".equals(status.status())) {
            throw new AiTurnCancelledException();
        }
    }

    private void releaseTurnSafely(String actor, ConversationTurnVO turn) {
        boolean interrupted = Thread.interrupted();
        try {
            if (turns instanceof ConversationTurnCaseImpl impl) {
                impl.releaseTurn(actor, turn);
            } else {
                conversations.releaseTurn(turn);
            }
        } catch (RuntimeException ignored) {
            // 释放异常不覆盖原始业务异常
        } finally {
            if (interrupted) Thread.currentThread().interrupt();
        }
    }

    private static Map<String, Object> toCanvasStateMap(AiUiStateVO uiState) {
        if (uiState == null || uiState.isEmpty()) return Map.of();
        Map<String, Object> out = new LinkedHashMap<>();
        if (uiState.selectedSkuIds() != null && !uiState.selectedSkuIds().isEmpty()) {
            out.put("selectedSkuIds", uiState.selectedSkuIds());
        }
        if (uiState.itemQuantities() != null && !uiState.itemQuantities().isEmpty()) {
            out.put("itemQuantities", uiState.itemQuantities());
        }
        if (uiState.activeCanvasTab() != null && !uiState.activeCanvasTab().isBlank()) {
            out.put("activeCanvasTab", uiState.activeCanvasTab());
        }
        return out;
    }

    @SuppressWarnings("unchecked")
    private static List<MessageBlockVO> buildArtifactBlocks(String answer, List<Map<String, Object>> artifacts) {
        List<MessageBlockVO> out = new ArrayList<>();
        if (artifacts != null) {
            int idx = 0;
            for (Map<String, Object> art : artifacts) {
                if (art == null) continue;
                String type = String.valueOf(art.getOrDefault("artifactType", ""));
                Map<String, Object> payload = art.get("payload") instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();
                String component = switch (type) {
                    case "recommendation" -> "proposal_cards";
                    case "compare" -> "compare_matrix";
                    case "order" -> "order_status";
                    case "citation" -> "citation_cards";
                    case "intelligent_ui" -> "intelligent_ui";
                    default -> "";
                };
                if (!component.isEmpty()) {
                    out.add(MessageBlockVO.ui("art-" + ++idx, component, payload));
                }
            }
        }
        if (answer != null && !answer.isBlank()) {
            out.add(MessageBlockVO.markdown("blk-md-final", answer));
        }
        return List.copyOf(out);
    }

    private List<AiCitationVO> verifyReturnedCitations(String actor, List<Map<String, Object>> rawCitations, List<KnowledgeScopeVO> latestScope) {
        java.util.Set<String> allowedIds = latestScope.stream().map(KnowledgeScopeVO::id).collect(java.util.stream.Collectors.toSet());
        List<String> docIds = rawCitations
            .stream()
            .filter(m -> m != null && m.get("documentId") instanceof String id && !id.isBlank())
            .map(m -> ((String) m.get("documentId")).trim())
            .distinct()
            .limit(6)
            .toList();
        if (docIds.isEmpty()) return List.of();
        require(allowedIds.containsAll(docIds), ResponseCode.KNOWLEDGE_NOT_READY);
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO> docs = Optional.ofNullable(knowledge.citationDocuments(actor, docIds)).orElse(
            List.of()
        );
        List<AiCitationVO> out = new ArrayList<>(docs.size());
        for (var doc : docs) {
            boolean pub = "PUBLIC".equals(doc.visibility());
            String content = doc.content() == null ? "" : doc.content().replace("\u0000", "").trim();
            String snippet = !pub ? "内部资料来源，原文片段不公开展示" : content.length() <= 300 ? content : content.substring(0, 300);
            out.add(new AiCitationVO(doc.id(), doc.id() + ":0", doc.title(), snippet, 1.0, doc.rootId(), doc.version(), 0, ""));
        }
        return List.copyOf(out);
    }
}
