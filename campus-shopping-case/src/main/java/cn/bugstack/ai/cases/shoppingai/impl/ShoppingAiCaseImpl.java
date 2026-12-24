package cn.bugstack.ai.cases.shoppingai.impl;

import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.IProposalConfirmationCase;
import cn.bugstack.ai.cases.shoppingai.IShoppingAiCase;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.cases.shoppingai.model.KnowledgeDebugResult;
import cn.bugstack.ai.cases.shoppingai.model.ProposalView;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.domain.catalog.model.valobj.CategoryVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IVectorTelemetryPort;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamBlockEventVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamStageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO;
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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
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
    private final Clock clock;
    private final ShoppingAiTurnCoordinator turnCoordinator;
    private final AtomicBoolean recallLifecycleRunning = new AtomicBoolean(false);

    @Autowired(required = false)
    private cn.bugstack.ai.cases.catalog.ICatalogQueryCase catalogQuery;

    @Autowired(required = false)
    private IMerchantService merchants;

    @Autowired(required = false)
    private cn.bugstack.ai.domain.shoppingai.service.IUserPreferenceMemoryService memoryService;

    @Autowired(required = false)
    private cn.bugstack.ai.cases.shoppingai.agent.AgentTurnOrchestrator agentOrchestrator;

    @Value("${campus.proposal.minutes:10}")
    private long proposalMinutes = 10;

    @Value("${campus.ai.vector.backend:exact}")
    private String configuredVectorBackend = "exact";

    @Autowired(required = false)
    private IVectorTelemetryPort vectorTelemetry;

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
        this.clock = clock == null ? Clock.systemUTC() : clock;
        EvidenceAssembler evidenceAssembler = new EvidenceAssembler(knowledge);
        this.turnCoordinator = new ShoppingAiTurnCoordinator(
            egress,
            conversations,
            proposals,
            engine,
            knowledge,
            catalog,
            inventory,
            clock,
            turns,
            evidenceAssembler,
            () -> this.proposalMinutes
        );
    }

    private Map<String, String> resolveMerchantNames(List<String> merchantIds) {
        if (merchants == null || merchantIds == null || merchantIds.isEmpty()) return Map.of();
        Map<String, String> result = new LinkedHashMap<>();
        for (int start = 0; start < merchantIds.size(); start += 100) {
            List<String> batch = merchantIds.subList(start, Math.min(start + 100, merchantIds.size()));
            List<MerchantVO> loaded = merchants.findAll(batch);
            if (loaded == null) continue;
            for (MerchantVO merchant : loaded) {
                if (merchant == null || merchant.id() == null || merchant.id().isBlank()) continue;
                String displayName =
                    merchant.name() != null && !merchant.name().isBlank()
                        ? merchant.name().strip()
                        : merchant.storeName() != null
                          ? merchant.storeName().strip()
                          : "";
                if (!displayName.isEmpty()) {
                    result.putIfAbsent(merchant.id(), displayName);
                }
            }
        }
        return result;
    }

    private Map<String, String> resolveCategoryNames() {
        if (catalog == null) return Map.of();
        List<CategoryVO> loaded = catalog.categories();
        if (loaded == null || loaded.isEmpty()) return Map.of();
        Map<String, String> result = new LinkedHashMap<>();
        for (CategoryVO category : loaded) {
            if (category == null || category.code() == null || category.code().isBlank()) continue;
            if (category.name() != null && !category.name().isBlank()) {
                result.putIfAbsent(category.code().strip(), category.name().strip());
            }
        }
        return result;
    }

    @Override
    public void start() {
        recallLifecycleRunning.set(true);
    }

    @Override
    public void stop() {
        recallLifecycleRunning.set(false);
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
        return chat(actor, conversationId, question, null);
    }

    @Override
    public boolean supportsUiState() {
        return true;
    }

    @Override
    public boolean supportsAgentV5() {
        return agentOrchestrator != null && engine != null && engine.supportsAgentV5();
    }

    @Transactional(propagation = Propagation.NEVER)
    @Override
    public ChatResult chat(String actor, String conversationId, String question, AiUiStateVO uiState) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        accounts.requireActive(cleanActor);
        if (supportsAgentV5()) {
            return agentOrchestrator.runTurn(cleanActor, conversationId, question, uiState, null, null, null);
        }
        return turnCoordinator.runTurn(cleanActor, conversationId, question, uiState, null, null, null, null, null, null, null, null);
    }

    @Transactional(propagation = Propagation.NEVER)
    @Override
    public ChatResult chatAgentStream(
        String actor,
        String conversationId,
        String question,
        AiUiStateVO uiState,
        Consumer<String> conversationReady,
        Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentStreamEventVO> agentEventListener,
        BooleanSupplier cancelled
    ) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        accounts.requireActive(cleanActor);
        if (!supportsAgentV5()) {
            throw new cn.bugstack.ai.types.exception.AppException(cn.bugstack.ai.types.enums.ResponseCode.AI_UNAVAILABLE);
        }
        return agentOrchestrator.runTurn(cleanActor, conversationId, question, uiState, conversationReady, agentEventListener, cancelled);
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
    public boolean supportsStreamBlocks() {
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
        Consumer<AiStreamBlockEventVO> blockEventListener,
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
            blockEventListener,
            progress
        );
    }

    @Override
    public boolean supportsStreamStageTelemetry() {
        return true;
    }

    @Transactional(propagation = Propagation.NEVER)
    @Override
    public ChatResult chatStream(
        String actor,
        String conversationId,
        String question,
        AiUiStateVO uiState,
        Consumer<String> conversationReady,
        Consumer<AiStreamStageVO> stageEventListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<AiStreamBlockEventVO> blockEventListener,
        LongConsumer progress
    ) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        accounts.requireActive(cleanActor);
        return turnCoordinator.runTurn(
            cleanActor,
            conversationId,
            question,
            uiState,
            conversationReady,
            null,
            stageEventListener,
            deltaListener,
            proposalPreviewListener,
            resetListener,
            blockEventListener,
            progress
        );
    }

    @Override
    public boolean supportsStreamCancellation() {
        return true;
    }

    @Transactional(propagation = Propagation.NEVER)
    @Override
    public ChatResult chatStream(
        String actor,
        String conversationId,
        String question,
        AiUiStateVO uiState,
        Consumer<String> conversationReady,
        Consumer<AiStreamStageVO> stageEventListener,
        Consumer<String> deltaListener,
        Consumer<List<ProposalItemVO>> proposalPreviewListener,
        Consumer<AiStreamResetVO> resetListener,
        Consumer<AiStreamBlockEventVO> blockEventListener,
        LongConsumer progress,
        BooleanSupplier cancelled
    ) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        accounts.requireActive(cleanActor);
        return turnCoordinator.runTurn(
            cleanActor,
            conversationId,
            question,
            uiState,
            conversationReady,
            null,
            stageEventListener,
            deltaListener,
            proposalPreviewListener,
            resetListener,
            blockEventListener,
            progress,
            cancelled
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
        ConversationTurnStatusVO status = conversations.requestTurnCancel(cleanActor, cleanConversation);
        turnCoordinator.signalLocalCancel(cleanConversation);
        return status;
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
    public ConversationVO renameConversation(String actor, String conversation, String title) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        String cleanConversation = ShoppingAiTurnCoordinator.cleanId(conversation, "会话编号");
        accounts.requireActive(cleanActor);
        return conversations.renameConversation(cleanActor, cleanConversation, title);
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
        return ProposalViewAssembler.assemble(proposals.proposals(cleanActor, cleanConversation), catalog, clock.instant());
    }

    @Override
    public ProposalVO confirm(String actor, String id, List<String> selected) {
        return confirmation.confirm(actor, id, selected);
    }

    @Override
    public ProposalVO confirm(String actor, String id, List<String> selected, Map<String, Integer> itemQuantities) {
        return confirmation.confirm(actor, id, selected, itemQuantities);
    }

    @Override
    public void reject(String actor, String proposal) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        String cleanProposal = ShoppingAiTurnCoordinator.cleanId(proposal, "提案编号");
        accounts.requireActive(cleanActor);
        proposals.reject(cleanActor, cleanProposal);
    }

    @Override
    public cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO userMemory(String actor) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        accounts.requireActive(cleanActor);
        return memoryService == null ? cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO.empty(cleanActor) : memoryService.get(cleanActor);
    }

    @Override
    public cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO removeUserMemoryItem(String actor, String field, String value) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        accounts.requireActive(cleanActor);
        return memoryService == null
            ? cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO.empty(cleanActor)
            : memoryService.removeItem(cleanActor, field, value);
    }

    @Override
    public cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO clearUserMemory(String actor) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        accounts.requireActive(cleanActor);
        return memoryService == null ? cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO.empty(cleanActor) : memoryService.clear(cleanActor);
    }

    @Override
    public cn.bugstack.ai.cases.shoppingai.model.ImageSearchResult imageSearch(
        String actor,
        String filename,
        String contentType,
        byte[] bytes,
        String hint,
        String merchantId,
        int limit
    ) {
        String cleanActor = ShoppingAiTurnCoordinator.cleanId(actor, "用户编号");
        accounts.requireActive(cleanActor);
        if (bytes == null || bytes.length < 1 || bytes.length > 2_000_000) {
            throw new cn.bugstack.ai.types.exception.AppException(
                cn.bugstack.ai.types.enums.ResponseCode.ILLEGAL_PARAMETER.getCode(),
                "图片大小须为 1 字节至 2MB"
            );
        }
        String detectedMime = detectImageMime(bytes);
        if (detectedMime == null) {
            throw new cn.bugstack.ai.types.exception.AppException(
                cn.bugstack.ai.types.enums.ResponseCode.ILLEGAL_PARAMETER.getCode(),
                "仅支持有效的 JPG、PNG、WebP 或 GIF 图片"
            );
        }
        int safeLimit = Math.max(1, Math.min(12, limit));
        String normalizedMerchant = merchantId == null || merchantId.isBlank() ? null : merchantId.strip();
        String safeHint = hint == null ? "" : hint.strip();
        String safeFilename = filename == null ? "" : filename.strip();

        List<cn.bugstack.ai.cases.catalog.model.ProductReadModel> liveCatalog = new java.util.ArrayList<>();
        if (catalogQuery != null) {
            var firstPage = catalogQuery.publicPage(normalizedMerchant, "", null, null, null, 1, 100, "STOCK_DESC");
            if (firstPage != null && firstPage.items() != null) {
                liveCatalog.addAll(firstPage.items());
                if (firstPage.items().size() == 100 && firstPage.total() > 100) {
                    var secondPage = catalogQuery.publicPage(normalizedMerchant, "", null, null, null, 2, 100, "STOCK_DESC");
                    if (secondPage != null && secondPage.items() != null) {
                        liveCatalog.addAll(secondPage.items());
                    }
                }
            }
        }
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.AiImageSearchOfferVO> offers = liveCatalog
            .stream()
            .filter(p -> p != null && p.product() != null)
            .map(p -> {
                var prod = p.product();
                var activeSkus =
                    prod.skus() == null
                        ? List.<cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity>of()
                        : prod
                              .skus()
                              .stream()
                              .filter(s -> s != null && "ACTIVE".equals(s.status()))
                              .toList();
                long minPrice = activeSkus.stream().mapToLong(cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity::priceCent).min().orElse(0L);
                long totalAvail = activeSkus
                    .stream()
                    .mapToLong(s -> p.availableBySku() == null ? 0L : Math.max(0L, p.availableBySku().getOrDefault(s.id(), 0L)))
                    .sum();
                List<String> specs = activeSkus.stream().map(cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity::specKey).limit(8).toList();
                return new cn.bugstack.ai.domain.shoppingai.model.valobj.AiImageSearchOfferVO(
                    prod.id(),
                    prod.title(),
                    prod.categoryCode(),
                    prod.description(),
                    specs,
                    minPrice,
                    totalAvail
                );
            })
            .toList();

        // 长耗时的视觉模型调用在无数据库事务上下文执行，严禁占用事务连接或行锁。
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiImageSearchVO aiResult = engine.imageSearch(
            safeFilename,
            detectedMime,
            bytes,
            safeHint,
            offers,
            safeLimit
        );

        List<cn.bugstack.ai.cases.catalog.model.ProductReadModel> hydrated = List.of();
        if (catalogQuery != null) {
            List<String> rankedIds = aiResult.productIds() == null ? List.of() : aiResult.productIds();
            if (!rankedIds.isEmpty()) {
                var fetched = catalogQuery.publicByIds(rankedIds);
                java.util.Map<String, cn.bugstack.ai.cases.catalog.model.ProductReadModel> byId = new java.util.LinkedHashMap<>();
                for (var item : fetched) {
                    if (item == null || item.product() == null) continue;
                    if (!"PUBLISHED".equals(item.product().status())) continue;
                    if (normalizedMerchant != null && !normalizedMerchant.equals(item.product().merchantId())) continue;
                    byId.putIfAbsent(item.product().id(), item);
                }
                List<cn.bugstack.ai.cases.catalog.model.ProductReadModel> ordered = new java.util.ArrayList<>();
                for (String id : rankedIds) {
                    var found = byId.get(id);
                    if (found != null) ordered.add(found);
                    if (ordered.size() >= safeLimit) break;
                }
                hydrated = List.copyOf(ordered);
            }
            if (hydrated.isEmpty() && aiResult.recognizedCategory() != null && !aiResult.recognizedCategory().isBlank()) {
                hydrated = catalogQuery.publicPage(normalizedMerchant, "", aiResult.recognizedCategory(), null, null, 1, safeLimit, "STOCK_DESC").items();
            }
        }
        return new cn.bugstack.ai.cases.shoppingai.model.ImageSearchResult(
            aiResult.mode(),
            aiResult.recognizedName(),
            aiResult.recognizedCategory(),
            aiResult.keywords(),
            aiResult.summary(),
            aiResult.warning(),
            hydrated
        );
    }

    private static String detectImageMime(byte[] data) {
        if (data.length >= 3 && (data[0] & 0xFF) == 0xFF && (data[1] & 0xFF) == 0xD8 && (data[2] & 0xFF) == 0xFF) {
            return "image/jpeg";
        }
        if (
            data.length >= 8 &&
            (data[0] & 0xFF) == 0x89 &&
            data[1] == 'P' &&
            data[2] == 'N' &&
            data[3] == 'G' &&
            data[4] == 0x0D &&
            data[5] == 0x0A &&
            data[6] == 0x1A &&
            data[7] == 0x0A
        ) {
            return "image/png";
        }
        if (
            data.length >= 12 &&
            data[0] == 'R' &&
            data[1] == 'I' &&
            data[2] == 'F' &&
            data[3] == 'F' &&
            data[8] == 'W' &&
            data[9] == 'E' &&
            data[10] == 'B' &&
            data[11] == 'P'
        ) {
            return "image/webp";
        }
        if (data.length >= 6 && data[0] == 'G' && data[1] == 'I' && data[2] == 'F' && data[3] == '8' && (data[4] == '7' || data[4] == '9') && data[5] == 'a') {
            return "image/gif";
        }
        return null;
    }
}
