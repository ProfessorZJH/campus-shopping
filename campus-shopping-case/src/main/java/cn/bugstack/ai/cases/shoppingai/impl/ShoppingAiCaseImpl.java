package cn.bugstack.ai.cases.shoppingai.impl;

import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.IProposalConfirmationCase;
import cn.bugstack.ai.cases.shoppingai.IShoppingAiCase;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.cases.shoppingai.model.KnowledgeDebugResult;
import cn.bugstack.ai.cases.shoppingai.model.ProposalView;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import java.util.function.LongConsumer;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** Java 负责复权、商品事实和用户确认；模型文本从不直接变成写命令。 */
@Service
public class ShoppingAiCaseImpl implements IShoppingAiCase, SmartLifecycle, DisposableBean {

    private final IConversationService conversations;
    private final IProposalService proposals;
    private final IAiEnginePort engine;
    private final IKnowledgeCase knowledge;
    private final ICatalogService catalog;
    private final IUserAccountService accounts;
    private final IProposalConfirmationCase confirmation;
    private final CandidateResolver candidateResolver;
    private final ShoppingAiTurnCoordinator turnCoordinator;
    private final AtomicBoolean recallLifecycleRunning = new AtomicBoolean(false);

    @Value("${campus.proposal.minutes:10}")
    private long proposalMinutes = 10;

    @Value("${campus.ai.recall.core-pool-size:4}")
    private int recallCorePoolSize = 4;

    @Value("${campus.ai.recall.max-pool-size:16}")
    private int recallMaxPoolSize = 16;

    @Value("${campus.ai.recall.queue-capacity:64}")
    private int recallQueueCapacity = 64;

    @Value("${campus.ai.recall.semantic-timeout-ms:2500}")
    private long semanticRecallTimeoutMs = CandidateResolver.DEFAULT_SEMANTIC_TIMEOUT_MS;

    @Value("${campus.ai.recall.shutdown-timeout-seconds:5}")
    private int recallShutdownTimeoutSeconds = 5;

    public ShoppingAiCaseImpl(
        IConversationService conversations,
        IProposalService proposals,
        IAiEnginePort engine,
        IKnowledgeCase knowledge,
        ICatalogService catalog,
        IInventoryService inventory,
        IUserAccountService accounts,
        Clock clock,
        IConversationTurnCase turns,
        IProposalConfirmationCase confirmation,
        KnowledgeEgressPolicy egress
    ) {
        this(conversations, proposals, engine, knowledge, catalog, inventory, accounts, clock, turns, confirmation, egress, null);
    }

    @Autowired
    public ShoppingAiCaseImpl(
        IConversationService conversations,
        IProposalService proposals,
        IAiEnginePort engine,
        IKnowledgeCase knowledge,
        ICatalogService catalog,
        IInventoryService inventory,
        IUserAccountService accounts,
        Clock clock,
        IConversationTurnCase turns,
        IProposalConfirmationCase confirmation,
        KnowledgeEgressPolicy egress,
        IOrderQueryCase orderQuery
    ) {
        this.conversations = conversations;
        this.proposals = proposals;
        this.engine = engine;
        this.knowledge = knowledge;
        this.catalog = catalog;
        this.accounts = accounts;
        this.confirmation = confirmation;
        this.candidateResolver = new CandidateResolver(engine, catalog, inventory);
        EvidenceAssembler evidenceAssembler = new EvidenceAssembler(knowledge);
        this.turnCoordinator = new ShoppingAiTurnCoordinator(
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
            () -> this.proposalMinutes
        );
    }

    @Override
    public void start() {
        if (recallLifecycleRunning.compareAndSet(false, true)) {
            candidateResolver.configureManagedExecutor(
                recallCorePoolSize,
                recallMaxPoolSize,
                recallQueueCapacity,
                semanticRecallTimeoutMs,
                recallShutdownTimeoutSeconds
            );
        }
    }

    @Override
    public void stop() {
        recallLifecycleRunning.set(false);
        candidateResolver.shutdown();
    }

    @Override
    public void destroy() {
        stop();
    }

    @Override
    public boolean isRunning() {
        return recallLifecycleRunning.get();
    }

    @Override
    public int getPhase() {
        return Integer.MAX_VALUE - 2000;
    }

    /** 复用正式 AI 检索入口的只读调试链路；不创建会话、不产生提案，且绝不持有数据库事务。 */
    @Transactional(propagation = Propagation.NEVER)
    @Override
    public KnowledgeDebugResult debugRetrieval(String actor, String question, boolean answerPreview) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        knowledge.requireDebugAccess(cleanActor);
        String normalizedQuestion = ShoppingAiTurnCoordinator.cleanPrompt(question, "问题", ShoppingAiTurnCoordinator.MAX_DEBUG_QUESTION_LENGTH);
        long started = System.nanoTime();
        List<KnowledgeScopeVO> readable = turnCoordinator.safeReadableScope(cleanActor);
        String fingerprint = ShoppingAiTurnCoordinator.scopeFingerprint(readable);
        AiRecallVO recall;
        AiAnswerVO answer;
        try {
            recall = engine.recall(normalizedQuestion, List.of());
            AiQueryEntity query = turnCoordinator.buildDebugQuery(normalizedQuestion, readable, recall);
            answer = answerPreview ? engine.query(query) : engine.retrieve(query);
        } catch (RuntimeException failure) {
            throw turnCoordinator.classifyEngineFailure("debug", null, failure);
        }
        return turnCoordinator.assembleDebugResult(cleanActor, fingerprint, normalizedQuestion, recall, answer, answerPreview, started);
    }

    @Transactional(propagation = Propagation.NEVER)
    @Override
    public ChatResult chat(String actor, String conversationId, String question) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        accounts.requireActive(cleanActor);
        return turnCoordinator.runTurn(cleanActor, conversationId, question, null, null, null, null, null, null);
    }

    @Transactional(propagation = Propagation.NEVER)
    @Override
    public ChatResult chatStream(String actor, String conversationId, String question, Consumer<String> conversationReady, LongConsumer progress) {
        return chatStream(actor, conversationId, question, conversationReady, null, null, null, null, progress);
    }

    @Transactional(propagation = Propagation.NEVER)
    @Override
    public ChatResult chatStream(
        String actor,
        String conversationId,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        LongConsumer progress
    ) {
        return chatStream(actor, conversationId, question, conversationReady, stageListener, null, null, null, progress);
    }

    @Transactional(propagation = Propagation.NEVER)
    @Override
    public ChatResult chatStream(
        String actor,
        String conversationId,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        LongConsumer progress
    ) {
        return chatStream(actor, conversationId, question, conversationReady, stageListener, deltaListener, null, null, progress);
    }

    @Transactional(propagation = Propagation.NEVER)
    @Override
    public ChatResult chatStream(
        String actor,
        String conversationId,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        LongConsumer progress
    ) {
        return chatStream(actor, conversationId, question, conversationReady, stageListener, deltaListener, proposalPreviewListener, null, progress);
    }

    @Override
    public boolean supportsStreamReset() {
        return true;
    }

    @Override
    public boolean supportsUiPatch() {
        return true;
    }

    @Transactional(propagation = Propagation.NEVER)
    @Override
    public ChatResult chatStream(
        String actor,
        String conversationId,
        String question,
        Consumer<String> conversationReady,
        Consumer<String> stageListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        LongConsumer progress
    ) {
        return chatStream(
            actor,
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

    @Transactional(propagation = Propagation.NEVER)
    @Override
    public ChatResult chatStream(
        String actor,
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
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        accounts.requireActive(cleanActor);
        return turnCoordinator.runTurn(
            cleanActor,
            conversationId,
            question,
            conversationReady,
            stageListener,
            deltaListener,
            proposalPreviewListener,
            resetListener,
            uiPatchListener,
            progress
        );
    }

    @Override
    public ConversationTurnStatusVO turnStatus(String actor, String conversation) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        String cleanConversation = ShoppingAiTurnCoordinator.cleanId(conversation, "会话编号");
        accounts.requireActive(cleanActor);
        return conversations.turnStatus(cleanActor, cleanConversation);
    }

    @Override
    public ConversationTurnStatusVO requestTurnCancel(String actor, String conversation) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        String cleanConversation = ShoppingAiTurnCoordinator.cleanId(conversation, "会话编号");
        accounts.requireActive(cleanActor);
        return conversations.requestTurnCancel(cleanActor, cleanConversation);
    }

    @Override
    public List<MessageVO> history(String actor, String conversation) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        String cleanConversation = ShoppingAiTurnCoordinator.cleanId(conversation, "会话编号");
        accounts.requireActive(cleanActor);
        return turnCoordinator.loadHistory(cleanActor, cleanConversation);
    }

    @Override
    public List<ConversationVO> conversations(String actor, int page, int size) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        accounts.requireActive(cleanActor);
        return conversations.conversations(cleanActor, page, size);
    }

    @Override
    public List<ProposalVO> proposals(String actor, String conversation) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        String cleanConversation = ShoppingAiTurnCoordinator.cleanId(conversation, "会话编号");
        accounts.requireActive(cleanActor);
        return proposals.proposals(cleanActor, cleanConversation);
    }

    @Override
    public List<ProposalView> proposalViews(String actor, String conversation) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        String cleanConversation = ShoppingAiTurnCoordinator.cleanId(conversation, "会话编号");
        accounts.requireActive(cleanActor);
        return ProposalViewAssembler.assemble(proposals.proposals(cleanActor, cleanConversation), catalog);
    }

    @Override
    public ProposalVO confirm(String actor, String id, List<String> selected) {
        return confirmation.confirm(actor, id, selected);
    }

    @Override
    public void reject(String actor, String proposal) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        String cleanProposal = ShoppingAiTurnCoordinator.cleanId(proposal, "提案编号");
        accounts.requireActive(cleanActor);
        proposals.reject(cleanActor, cleanProposal);
    }
}
