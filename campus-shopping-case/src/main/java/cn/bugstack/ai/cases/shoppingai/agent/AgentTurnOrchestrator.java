package cn.bugstack.ai.cases.shoppingai.agent;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.agent.AgentToolContracts.*;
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
import cn.bugstack.ai.domain.shoppingai.service.GenUiBlockHydrator;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IUserPreferenceMemoryService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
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

    private static final Logger log = LoggerFactory.getLogger(AgentTurnOrchestrator.class);
    private static final int HISTORY_LIMIT = 16;
    private static final int PRE_VERIFIED_CANDIDATE_LIMIT = 20;
    private static final int PRE_VERIFIED_FETCH_LIMIT = 24;
    private static final Pattern CONTROL_CHARS_RE = Pattern.compile("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]");
    private static final Pattern NON_SHOPPING_STATUS_RE = Pattern.compile(
        "(我的订单|查订单|查下订单|订单状态|订单进度|订单详情|订单备好|备好货|取件码|提货码|自提码|核销码|核销进度|退款进度|退款状态|申请退款|退货|售后|投诉|取消订单)"
    );
    private static final Pattern PURE_POLICY_RE = Pattern.compile(
        "(营业时间|退货规则|退款规则|自提规则|平台规则|隐私政策|配送范围|怎么取货|怎么自提|如何退款|如何核销)"
    );
    private static final Pattern SHOPPING_ACTION_RE = Pattern.compile(
        "(推荐|想买|购买|买点|买什么|买|搭配|对比|比较|平替|同店|凑单|预算|价格|多少钱|划算|性价比|便宜|套餐|组合|清单|工作台|想喝|想吃|有什么好|哪款|哪种|挑|\\d+\\s*(?:元|块)|¥|￥)"
    );
    private static final Pattern SHOPPING_TOPIC_RE = Pattern.compile(
        "(夜宵|宵夜|咖啡|拿铁|美式|乌龙茶|绿茶|红茶|奶茶|花茶|茶|牛奶|酸奶|纯奶|豆浆|奶|饮料|饮品|汽水|可乐|果汁|矿泉水|气泡水" +
            "|泡面|方便面|拌面|拉面|汤面|牛肉面|火鸡面|面条|零食|薯片|饼干|面包|巧克力|坚果|水果|苹果|香蕉|橙子" +
            "|中性笔|钢笔|签字笔|圆珠笔|铅笔|荧光笔|记号笔|文具|本子|笔记本|便签" +
            "|台灯|耳机|充电宝|数据线|充电器|鼠标|键盘|u盘|抽纸|卷纸|卫生纸|纸巾|湿巾|草稿纸|打印纸" +
            "|洗发水|沐浴露|牙膏|牙刷|洗衣液|垃圾袋|毛巾|雨伞|宿舍|日用|数码|食品|无糖|低糖|低卡|冰镇|常温|解馋|提神|熬夜)"
    );
    private static final Pattern CONCRETE_PRODUCT_NOUN_RE = Pattern.compile(
        "(咖啡|拿铁|美式|乌龙茶|绿茶|红茶|奶茶|花茶|茶|牛奶|酸奶|纯奶|豆浆|奶|饮料|饮品|汽水|可乐|果汁|矿泉水|气泡水" +
            "|泡面|方便面|拌面|拉面|汤面|牛肉面|火鸡面|面条|零食|薯片|饼干|面包|巧克力|坚果|水果|苹果|香蕉|橙子" +
            "|中性笔|钢笔|签字笔|圆珠笔|铅笔|荧光笔|记号笔|文具|本子|笔记本|便签" +
            "|台灯|耳机|充电宝|数据线|充电器|鼠标|键盘|u盘|抽纸|卷纸|卫生纸|纸巾|湿巾|草稿纸|打印纸" +
            "|洗发水|沐浴露|牙膏|牙刷|洗衣液|垃圾袋|毛巾|雨伞)"
    );
    private static final Pattern FOLLOWUP_ADJUSTMENT_RE = Pattern.compile(
        "(当前搭配|当前方案|当前组合|这套|上面那|刚才那|把当前|换成|调整为|改成|合并成|同一家|同店|少跑一趟)"
    );
    private static final Set<String> GREETINGS = Set.of(
        "你好",
        "您好",
        "在吗",
        "嗨",
        "哈喽",
        "谢谢",
        "感谢",
        "再见",
        "拜拜",
        "hi",
        "hello",
        "hey",
        "ok",
        "好的"
    );
    private static final String REDACTED_INTERNAL_HISTORY = "[已按权限边界脱敏的历史内部资料回复]";
    private static final int MAX_ARTIFACT_SCRUB_DEPTH = 12;
    private static final Pattern SHA256_HEX_RE = Pattern.compile("^[0-9a-fA-F]{64}$");
    private static final Set<String> IMMUTABLE_ARTIFACT_KEYS = Set.of(
        "skuId",
        "productId",
        "merchantId",
        "draftId",
        "draftHash",
        "signedPayload",
        "proposalId",
        "proposalRevision",
        "proposalStatus",
        "expiresAt",
        "documentId",
        "chunkId",
        "contentHash",
        "imageUrl",
        "protocolVersion",
        "codeHash",
        "verificationStage",
        "renderMode",
        "categoryCode",
        "artifactType",
        "format",
        "messageId",
        "conversationId",
        "priceYuan",
        "priceLabel",
        "unitPriceLabel",
        "selectableSkuIds",
        "defaultSkuIds",
        "skuIds"
    );

    private final IConversationService conversations;
    private final IConversationTurnCase turns;
    private final IKnowledgeCase knowledge;
    private final KnowledgeEgressPolicy egress;
    private final IAiEnginePort engine;
    private final TurnCapabilityTokenService tokenService;
    private final AgentToolGateway toolGateway;
    private final IUserPreferenceMemoryService memoryService;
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
            // 内部文档标题仅驻留 Java 内存用于本机历史清洗与输出兜底，严禁通过网络下发给 Python / 外部模型
            List<String> localNonPublicTitles = scope
                .stream()
                .filter(s -> !egress.allows(s.visibility(), s.baseId(), s.merchantId()))
                .map(KnowledgeScopeVO::title)
                .filter(t -> t != null && !t.isBlank())
                .distinct()
                .toList();
            Set<String> publicDocIds = scope
                .stream()
                .filter(s -> egress.allows(s.visibility(), s.baseId(), s.merchantId()))
                .map(KnowledgeScopeVO::id)
                .collect(Collectors.toSet());

            List<MessageVO> rawHistory = Optional.ofNullable(conversations.messages(actor, turn.conversationId(), HISTORY_LIMIT)).orElse(List.of());
            List<AiAgentTurnModels.HistoryMessage> historyMsgs = sanitizeHistoryForEgress(rawHistory, fingerprint, publicDocIds, localNonPublicTitles);

            UserPreferenceMemoryVO memory = memoryService == null ? UserPreferenceMemoryVO.empty(actor) : memoryService.get(actor);
            Map<String, Object> prefHints = memory == null || memory.isEmpty() ? Map.of() : memory.toAgentHintMap();

            Map<String, Object> canvasState = toCanvasStateMap(uiState);
            String capToken = tokenService.issue(actor, turn.conversationId(), turn.token(), fingerprint, Duration.ofSeconds(600));
            TurnCapabilityTokenService.Claims claims = tokenService.verify(capToken);
            List<Map<String, Object>> preVerifiedCandidates =
                streamEventListener != null ? buildPreVerifiedCandidatePool(claims, question, historyMsgs) : List.of();

            AiAgentTurnModels.AgentTurnRequest req = new AiAgentTurnModels.AgentTurnRequest(
                question,
                List.copyOf(historyMsgs),
                null,
                prefHints,
                canvasState,
                javaToolBaseUrl,
                capToken,
                List.of(),
                true,
                preVerifiedCandidates
            );

            LocalStreamTitleScrubber streamScrubber =
                streamEventListener != null && !localNonPublicTitles.isEmpty() ? new LocalStreamTitleScrubber(localNonPublicTitles, streamEventListener) : null;
            Consumer<AiAgentStreamEventVO> guardedStreamListener = null;
            if (streamEventListener != null) {
                Consumer<AiAgentStreamEventVO> baseListener = streamScrubber != null ? streamScrubber::accept : streamEventListener;
                guardedStreamListener = ev -> {
                    if (
                        ev != null &&
                        ("artifact_delta".equals(ev.type()) || "artifact_locked".equals(ev.type())) &&
                        ev.payload() != null &&
                        "order".equals(String.valueOf(ev.payload().getOrDefault("artifactType", "")))
                    ) {
                        return;
                    }
                    baseListener.accept(ev);
                };
            }

            AiAgentTurnModels.AgentTurnResponse resp;
            try {
                resp = guardedStreamListener != null ? engine.streamAgentTurn(req, guardedStreamListener, externalCancelled) : engine.runAgentTurn(req);
            } catch (CancellationException cancelled) {
                throw new AiTurnCancelledException();
            }
            if (streamScrubber != null) {
                streamScrubber.flushAll();
            }
            require(resp != null, ResponseCode.AI_UNAVAILABLE);

            // 终态落库前再次复核知识权限快照与活跃 turn_token 活性
            List<KnowledgeScopeVO> latestScope = Optional.ofNullable(knowledge.readableScope(actor)).orElse(List.of());
            require(fingerprint.equals(AgentToolGateway.computeScopeFingerprint(latestScope)), ResponseCode.KNOWLEDGE_NOT_READY);
            ensureTurnActive(actor, turn.conversationId(), turn.token(), externalCancelled);

            // 真相锁定提取：所有提案商品均只能源自本轮 Java 权威签发的 LockedDraftSnapshot，绝不信任未锁定的文本或列表
            List<ProposalItemVO> lockedProposalItems = List.of();
            List<AiCitationVO> verifiedCitations = List.of();
            Long budgetMaxCent = null;
            if (resp.lockedDraft() != null && resp.lockedDraft().get("draftId") instanceof String draftId && !draftId.isBlank()) {
                Optional<AgentToolGateway.CachedLockedDraft> cached = toolGateway.consumeLockedDraft(claims, draftId);
                if (cached.isEmpty()) {
                    cached = toolGateway.verifyAndRecoverSignedDraft(claims, resp.lockedDraft());
                }
                if (cached.isPresent()) {
                    lockedProposalItems = cached.get().proposalItems();
                    verifiedCitations = cached.get().verifiedCitations();
                    budgetMaxCent = cached.get().snapshot().budgetCent();
                }
            }
            if (verifiedCitations.isEmpty() && resp.citations() != null && !resp.citations().isEmpty()) {
                verifiedCitations = verifyReturnedCitations(actor, resp.citations(), latestScope);
            }

            String safeFinalAnswer = scrubTextLocally(resp.answer(), localNonPublicTitles);
            List<MessageBlockVO> blocks = buildArtifactBlocks(safeFinalAnswer, resp.artifacts(), localNonPublicTitles);
            Instant expiresAt = clock.instant().plus(Duration.ofMinutes(Math.max(1L, proposalMinutes)));
            ProposalVO proposal = turns.supportsTurnDiagnostics()
                ? turns.complete(turn, question, safeFinalAnswer, lockedProposalItems, verifiedCitations, blocks, expiresAt, fingerprint, resp.diagnostics())
                : turns.complete(turn, question, safeFinalAnswer, lockedProposalItems, verifiedCitations, blocks, expiresAt, fingerprint);
            completed = true;

            List<AiRecommendationVO> recs = lockedProposalItems
                .stream()
                .map(it -> new AiRecommendationVO(it.skuId(), it.quantity(), it.reason()))
                .toList();
            AiAnswerVO answerVo = new AiAnswerVO(
                safeFinalAnswer,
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
        if (turns != null && turns.supportsTurnLifecycle()) {
            return turns.beginTurn(actor, conversationId, question);
        }
        return conversations.beginTurn(actor, conversationId, question);
    }

    private void ensureTurnActive(String actor, String conversationId, String turnToken, BooleanSupplier externalCancelled) {
        if (externalCancelled != null && externalCancelled.getAsBoolean()) {
            throw new AiTurnCancelledException();
        }
        if (!conversations.isTurnTokenActive(actor, conversationId, turnToken)) {
            throw new AiTurnCancelledException();
        }
    }

    /** 仅对导购/比价/预算类问题在进程内通过单次混合目录检索预取实时库存价格复验候选池，支持多轮追问上下文补齐与跨品类轮询均衡。 */
    private List<Map<String, Object>> buildPreVerifiedCandidatePool(
        TurnCapabilityTokenService.Claims claims,
        String question,
        List<AiAgentTurnModels.HistoryMessage> historyMsgs
    ) {
        if (toolGateway == null || claims == null || !shouldPrefetchCatalog(question)) {
            return List.of();
        }
        try {
            String topicSource = question;
            String lowerQuestion = question.toLowerCase(Locale.ROOT);
            boolean hasConcreteProduct = CONCRETE_PRODUCT_NOUN_RE.matcher(lowerQuestion).find();
            boolean isFollowupAdjustment = FOLLOWUP_ADJUSTMENT_RE.matcher(lowerQuestion).find();
            if ((!hasConcreteProduct || isFollowupAdjustment) && historyMsgs != null && !historyMsgs.isEmpty()) {
                for (int i = historyMsgs.size() - 1; i >= 0; i--) {
                    AiAgentTurnModels.HistoryMessage prev = historyMsgs.get(i);
                    if (prev != null && "user".equals(prev.role()) && prev.content() != null && !prev.content().isBlank()) {
                        String prevLower = prev.content().toLowerCase(Locale.ROOT);
                        if (CONCRETE_PRODUCT_NOUN_RE.matcher(prevLower).find() || SHOPPING_TOPIC_RE.matcher(prevLower).find()) {
                            topicSource = prev.content() + " " + question;
                            break;
                        }
                    }
                }
            }

            SearchCatalogResponse response = toolGateway.searchCatalog(
                claims,
                new SearchCatalogRequest(
                    topicSource,
                    null,
                    null,
                    null,
                    Map.of(),
                    Map.of(),
                    List.of(),
                    List.of(),
                    List.of(),
                    "relevance",
                    PRE_VERIFIED_FETCH_LIMIT
                )
            );
            if (response == null || response.items() == null || response.items().isEmpty()) {
                return List.of();
            }

            Map<String, List<CatalogItemView>> byCategory = new LinkedHashMap<>();
            for (CatalogItemView item : response.items()) {
                if (item == null || item.skuId() == null || item.skuId().isBlank()) {
                    continue;
                }
                String catKey = item.categoryCode() == null || item.categoryCode().isBlank() ? "_default" : item.categoryCode();
                byCategory.computeIfAbsent(catKey, k -> new ArrayList<>()).add(item);
            }
            if (byCategory.isEmpty()) {
                return List.of();
            }

            List<List<CatalogItemView>> categoryStreams = List.copyOf(byCategory.values());
            Map<String, Map<String, Object>> dedupedBySku = new LinkedHashMap<>();
            int maxLen = categoryStreams.stream().mapToInt(List::size).max().orElse(0);
            for (int cursor = 0; cursor < maxLen && dedupedBySku.size() < PRE_VERIFIED_CANDIDATE_LIMIT; cursor++) {
                for (List<CatalogItemView> stream : categoryStreams) {
                    if (cursor >= stream.size()) continue;
                    CatalogItemView item = stream.get(cursor);
                    if (!dedupedBySku.containsKey(item.skuId())) {
                        dedupedBySku.put(item.skuId(), toPreVerifiedCandidateMap(item));
                        if (dedupedBySku.size() >= PRE_VERIFIED_CANDIDATE_LIMIT) {
                            break;
                        }
                    }
                }
            }
            return dedupedBySku.isEmpty() ? List.of() : List.copyOf(dedupedBySku.values());
        } catch (RuntimeException ex) {
            log.debug("SSE pre-verified candidate prefetch skipped on error: {}", ex.getClass().getSimpleName());
            return List.of();
        }
    }

    private static boolean shouldPrefetchCatalog(String question) {
        if (question == null || question.isBlank()) {
            return false;
        }
        String trimmed = question.trim();
        if (trimmed.length() < 2) {
            return false;
        }
        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (GREETINGS.contains(lower)) {
            return false;
        }
        boolean hasShoppingAction = SHOPPING_ACTION_RE.matcher(lower).find();
        if ((NON_SHOPPING_STATUS_RE.matcher(lower).find() || PURE_POLICY_RE.matcher(lower).find()) && !hasShoppingAction) {
            return false;
        }
        return hasShoppingAction || SHOPPING_TOPIC_RE.matcher(lower).find();
    }

    private static Map<String, Object> toPreVerifiedCandidateMap(CatalogItemView item) {
        Map<String, Object> candidate = new LinkedHashMap<>();
        candidate.put("skuId", item.skuId());
        candidate.put("productId", item.productId());
        candidate.put("merchantId", item.merchantId());
        candidate.put("merchantName", item.merchantName() == null ? "" : item.merchantName());
        candidate.put("categoryCode", item.categoryCode() == null ? "" : item.categoryCode());
        candidate.put("title", item.title() == null ? "" : item.title());
        candidate.put("specKey", item.specKey() == null ? "" : item.specKey());
        candidate.put("priceCent", item.priceCent());
        candidate.put("priceYuan", item.priceYuan() == null ? "" : item.priceYuan());
        candidate.put("unitPriceLabel", item.unitPriceLabel() == null ? "" : item.unitPriceLabel());
        candidate.put("available", item.available());
        candidate.put("imageUrl", item.imageUrl() == null ? "" : item.imageUrl());
        candidate.put("attributes", item.attributes() == null ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(item.attributes())));
        return Collections.unmodifiableMap(candidate);
    }

    /** 清洗历史消息再出境：物理过滤不可见引用、权限变化后的旧引用、非公开文档引用及含内部标题的历史正文。 */
    private List<AiAgentTurnModels.HistoryMessage> sanitizeHistoryForEgress(
        List<MessageVO> rawHistory,
        String currentFingerprint,
        Set<String> publicDocIds,
        List<String> localNonPublicTitles
    ) {
        List<AiAgentTurnModels.HistoryMessage> out = new ArrayList<>(rawHistory.size());
        for (MessageVO m : rawHistory) {
            if (m == null || (!"user".equals(m.role()) && !"assistant".equals(m.role()))) continue;
            String rawContent = m.content() == null ? "" : CONTROL_CHARS_RE.matcher(m.content()).replaceAll("").trim();
            if (rawContent.isEmpty()) continue;

            boolean hasNonPublicCitation =
                m.citations() != null &&
                m
                    .citations()
                    .stream()
                    .anyMatch(c -> c != null && c.documentId() != null && !publicDocIds.contains(c.documentId()));
            boolean scopeRevoked =
                "assistant".equals(m.role()) &&
                m.citationsRecorded() &&
                m.citations() != null &&
                !m.citations().isEmpty() &&
                m.accessFingerprint() != null &&
                !m.accessFingerprint().isBlank() &&
                !currentFingerprint.equals(m.accessFingerprint());
            boolean containsInternalTitle = containsAnyTitle(rawContent, localNonPublicTitles);

            if (!m.citationsVisible() || hasNonPublicCitation || scopeRevoked || containsInternalTitle) {
                // 含内部文档内容/标题或权限已变更的历史回复严禁原文外发，仅保留占位摘要维持对话轮次对齐
                out.add(new AiAgentTurnModels.HistoryMessage(m.role(), REDACTED_INTERNAL_HISTORY, null));
                continue;
            }
            Map<String, Object> safeSummary = parseSafeTurnSummary(m.turnSummaryJson(), publicDocIds, localNonPublicTitles);
            out.add(new AiAgentTurnModels.HistoryMessage(m.role(), rawContent, safeSummary));
        }
        return out;
    }

    private static boolean containsAnyTitle(String text, List<String> titles) {
        if (text == null || text.isEmpty() || titles == null || titles.isEmpty()) return false;
        String lower = text.toLowerCase(Locale.ROOT);
        for (String title : titles) {
            if (title != null && title.length() >= 2 && lower.contains(title.toLowerCase(Locale.ROOT))) {
                return true;
            }
        }
        return false;
    }

    private static String scrubTextLocally(String text, List<String> nonPublicTitles) {
        if (text == null || text.isEmpty() || nonPublicTitles == null || nonPublicTitles.isEmpty()) {
            return text == null ? "" : text;
        }
        String result = text;
        for (String title : nonPublicTitles) {
            if (title != null && title.length() >= 2 && result.toLowerCase(Locale.ROOT).contains(title.toLowerCase(Locale.ROOT))) {
                result = result.replaceAll("(?i)" + Pattern.quote(title), "[内部资料]");
            }
        }
        return result;
    }

    /**
     * Java 侧跨分片流式内部标题脱敏器：
     * Python 与外部模型永不接收内部文档标题，因此 Java 仅在分片尾部命中非公开标题前缀时按需保留最小前缀窗口，
     * 正常正文零拆分零延迟透传，同时防止纯中文内部文档标题跨 SSE delta 拆分泄漏。
     */
    private static final class LocalStreamTitleScrubber {

        private final List<String> titles;
        private final List<String> lowerTitles;
        private final Consumer<AiAgentStreamEventVO> downstream;
        private final StringBuilder thoughtBuf = new StringBuilder();
        private final StringBuilder answerBuf = new StringBuilder();

        LocalStreamTitleScrubber(List<String> nonPublicTitles, Consumer<AiAgentStreamEventVO> downstream) {
            this.titles = nonPublicTitles
                .stream()
                .filter(t -> t != null && t.length() >= 2)
                .toList();
            this.lowerTitles = this.titles
                .stream()
                .map(t -> t.toLowerCase(Locale.ROOT))
                .toList();
            this.downstream = downstream;
        }

        @SuppressWarnings("unchecked")
        void accept(AiAgentStreamEventVO ev) {
            if (ev == null) return;
            if (
                ("thought_delta".equals(ev.type()) || "answer_delta".equals(ev.type())) &&
                ev.payload() != null &&
                ev.payload().get("text") instanceof String text
            ) {
                StringBuilder buf = "thought_delta".equals(ev.type()) ? thoughtBuf : answerBuf;
                buf.append(text);
                emitSafePrefix(ev.type(), buf, ev.payload(), false);
                return;
            }
            flushAll();
            if (("artifact_delta".equals(ev.type()) || "artifact_locked".equals(ev.type())) && ev.payload() != null && !titles.isEmpty()) {
                Map<String, Object> scrubbedPayload = scrubArtifactMap(ev.payload(), titles, 0);
                downstream.accept(new AiAgentStreamEventVO(ev.type(), scrubbedPayload));
                return;
            }
            downstream.accept(ev);
        }

        void flushAll() {
            if (!thoughtBuf.isEmpty()) {
                emitSafePrefix("thought_delta", thoughtBuf, Map.of(), true);
            }
            if (!answerBuf.isEmpty()) {
                emitSafePrefix("answer_delta", answerBuf, Map.of(), true);
            }
        }

        private void emitSafePrefix(String type, StringBuilder buf, Map<String, Object> basePayload, boolean flushAll) {
            if (buf.isEmpty()) return;
            String scrubbed = scrubTextLocally(buf.toString(), titles);
            buf.setLength(0);
            if (flushAll) {
                if (!scrubbed.isEmpty()) {
                    emitText(type, basePayload, scrubbed);
                }
                return;
            }
            int hold = computePartialPrefixHold(scrubbed);
            if (hold <= 0) {
                if (!scrubbed.isEmpty()) {
                    emitText(type, basePayload, scrubbed);
                }
                return;
            }
            if (scrubbed.length() <= hold) {
                buf.append(scrubbed);
                return;
            }
            int cut = scrubbed.length() - hold;
            String safeOut = scrubbed.substring(0, cut);
            buf.append(scrubbed.substring(cut));
            if (!safeOut.isEmpty()) {
                emitText(type, basePayload, safeOut);
            }
        }

        private int computePartialPrefixHold(String text) {
            if (text.isEmpty() || lowerTitles.isEmpty()) return 0;
            String lower = text.toLowerCase(Locale.ROOT);
            int maxHold = 0;
            for (String lt : lowerTitles) {
                int maxK = Math.min(lt.length() - 1, lower.length());
                for (int k = maxK; k >= 1; k--) {
                    if (lower.endsWith(lt.substring(0, k))) {
                        if (k > maxHold) maxHold = k;
                        break;
                    }
                }
            }
            return maxHold;
        }

        private void emitText(String type, Map<String, Object> basePayload, String text) {
            Map<String, Object> patched = new LinkedHashMap<>(basePayload);
            patched.put("text", text);
            downstream.accept(new AiAgentStreamEventVO(type, patched));
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> parseSafeTurnSummary(String json, Set<String> publicDocIds, List<String> localNonPublicTitles) {
        if (json == null || json.isBlank() || json.length() > 8192) return null;
        try {
            Object raw = new MiniJsonReader(json).parse();
            if (!(raw instanceof Map<?, ?> parsed) || parsed.isEmpty()) return null;
            Map<String, Object> safe = new LinkedHashMap<>();
            if (parsed.get("draftId") instanceof String s && !s.isBlank()) safe.put("draftId", s);
            if (parsed.get("totalCent") instanceof Number n) safe.put("totalCent", n.longValue());
            if (parsed.get("totalYuan") instanceof String s && !s.isBlank()) safe.put("totalYuan", s);
            if (parsed.get("lockedSlots") instanceof List<?> slots && !slots.isEmpty()) {
                List<Map<String, Object>> safeSlots = new ArrayList<>();
                for (Object slotObj : slots) {
                    if (!(slotObj instanceof Map<?, ?> sm)) continue;
                    Map<String, Object> cleanSlot = new LinkedHashMap<>();
                    if (sm.get("slot") instanceof Number n) cleanSlot.put("slot", n.intValue());
                    if (sm.get("skuId") instanceof String s) cleanSlot.put("skuId", s);
                    if (sm.get("title") instanceof String s && !containsAnyTitle(s, localNonPublicTitles)) cleanSlot.put("title", s);
                    if (sm.get("priceYuan") instanceof String s) cleanSlot.put("priceYuan", s);
                    if (sm.get("quantity") instanceof Number n) cleanSlot.put("quantity", n.intValue());
                    if (!cleanSlot.isEmpty()) safeSlots.add(cleanSlot);
                }
                if (!safeSlots.isEmpty()) safe.put("lockedSlots", safeSlots);
            }
            if (parsed.get("citationDocumentIds") instanceof List<?> ids) {
                List<String> safeDocIds = ids
                    .stream()
                    .filter(x -> x instanceof String s && publicDocIds.contains(s))
                    .map(String::valueOf)
                    .toList();
                if (!safeDocIds.isEmpty()) safe.put("citationDocumentIds", safeDocIds);
            }
            return safe.isEmpty() ? null : safe;
        } catch (Exception ex) {
            log.debug("Ignored malformed turn summary json: errorType={}", ex.getClass().getSimpleName());
            return null;
        }
    }

    /** 零外部依赖轻量只读 JSON 解析器，保持 campus-shopping-case 严守 DDD 零 Jackson 边界。 */
    private static final class MiniJsonReader {

        private final String s;
        private int pos;

        MiniJsonReader(String s) {
            this.s = s;
        }

        Object parse() {
            skipWs();
            Object v = readValue(0);
            skipWs();
            return pos == s.length() ? v : null;
        }

        private Object readValue(int depth) {
            if (depth > 16) throw new IllegalArgumentException("depth");
            skipWs();
            if (pos >= s.length()) throw new IllegalArgumentException("eof");
            char c = s.charAt(pos);
            return switch (c) {
                case '{' -> readObject(depth + 1);
                case '[' -> readArray(depth + 1);
                case '"' -> readString();
                case 't' -> expect("true", Boolean.TRUE);
                case 'f' -> expect("false", Boolean.FALSE);
                case 'n' -> expect("null", null);
                default -> readNumber();
            };
        }

        private Map<String, Object> readObject(int depth) {
            pos++;
            Map<String, Object> map = new LinkedHashMap<>();
            skipWs();
            if (pos < s.length() && s.charAt(pos) == '}') {
                pos++;
                return map;
            }
            while (pos < s.length()) {
                skipWs();
                String key = readString();
                skipWs();
                if (pos >= s.length() || s.charAt(pos++) != ':') throw new IllegalArgumentException("colon");
                map.put(key, readValue(depth));
                skipWs();
                if (pos < s.length() && s.charAt(pos) == ',') {
                    pos++;
                    continue;
                }
                if (pos < s.length() && s.charAt(pos) == '}') {
                    pos++;
                    return map;
                }
                throw new IllegalArgumentException("obj");
            }
            throw new IllegalArgumentException("eof");
        }

        private List<Object> readArray(int depth) {
            pos++;
            List<Object> list = new ArrayList<>();
            skipWs();
            if (pos < s.length() && s.charAt(pos) == ']') {
                pos++;
                return list;
            }
            while (pos < s.length()) {
                list.add(readValue(depth));
                skipWs();
                if (pos < s.length() && s.charAt(pos) == ',') {
                    pos++;
                    continue;
                }
                if (pos < s.length() && s.charAt(pos) == ']') {
                    pos++;
                    return list;
                }
                throw new IllegalArgumentException("arr");
            }
            throw new IllegalArgumentException("eof");
        }

        private String readString() {
            if (s.charAt(pos++) != '"') throw new IllegalArgumentException("str");
            StringBuilder sb = new StringBuilder();
            while (pos < s.length()) {
                char c = s.charAt(pos++);
                if (c == '"') return sb.toString();
                if (c == '\\' && pos < s.length()) {
                    char esc = s.charAt(pos++);
                    switch (esc) {
                        case '"', '\\', '/' -> sb.append(esc);
                        case 'b' -> sb.append('\b');
                        case 'f' -> sb.append('\f');
                        case 'n' -> sb.append('\n');
                        case 'r' -> sb.append('\r');
                        case 't' -> sb.append('\t');
                        case 'u' -> {
                            sb.append((char) Integer.parseInt(s.substring(pos, pos + 4), 16));
                            pos += 4;
                        }
                        default -> throw new IllegalArgumentException("esc");
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("str-eof");
        }

        private Number readNumber() {
            int start = pos;
            if (s.charAt(pos) == '-') pos++;
            while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
            boolean dbl = false;
            if (pos < s.length() && s.charAt(pos) == '.') {
                dbl = true;
                pos++;
                while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
            }
            if (pos < s.length() && (s.charAt(pos) == 'e' || s.charAt(pos) == 'E')) {
                dbl = true;
                pos++;
                if (pos < s.length() && (s.charAt(pos) == '+' || s.charAt(pos) == '-')) pos++;
                while (pos < s.length() && Character.isDigit(s.charAt(pos))) pos++;
            }
            String num = s.substring(start, pos);
            return dbl ? Double.parseDouble(num) : Long.parseLong(num);
        }

        private Object expect(String lit, Object val) {
            if (!s.startsWith(lit, pos)) throw new IllegalArgumentException(lit);
            pos += lit.length();
            return val;
        }

        private void skipWs() {
            while (pos < s.length() && s.charAt(pos) <= ' ') pos++;
        }
    }

    private void releaseTurnSafely(String actor, ConversationTurnVO turn) {
        boolean interrupted = Thread.interrupted();
        try {
            if (turns != null && turns.supportsTurnLifecycle()) {
                turns.releaseTurn(actor, turn);
            } else {
                conversations.releaseTurn(turn);
            }
        } catch (RuntimeException ex) {
            // 释放异常不覆盖原始业务异常，但记录脱敏告警防止静默吞错
            log.warn(
                "Agent turn lease release failed: conversationId={} errorType={}",
                turn == null ? "unknown" : turn.conversationId(),
                ex.getClass().getSimpleName()
            );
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
        if (uiState.canvasVariables() != null && !uiState.canvasVariables().isEmpty()) {
            out.put("canvasVariables", uiState.canvasVariables());
        }
        return out;
    }

    @SuppressWarnings("unchecked")
    private static List<MessageBlockVO> buildArtifactBlocks(String answer, List<Map<String, Object>> artifacts, List<String> localNonPublicTitles) {
        List<MessageBlockVO> out = new ArrayList<>();
        boolean interleavedProseEmitted = false;
        if (artifacts != null) {
            int idx = 0;
            for (Map<String, Object> art : artifacts) {
                if (art == null) continue;
                String type = String.valueOf(art.getOrDefault("artifactType", ""));
                Map<String, Object> rawPayload = art.get("payload") instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();
                // order_status 仅允许 Java 订单直查路径生成，严禁 LLM/Agent 通过 artifact 伪造订单状态块
                String component = switch (type) {
                    case "recommendation" -> "proposal_cards";
                    case "compare" -> "compare_matrix";
                    case "citation" -> "citation_cards";
                    case "intelligent_ui" -> "intelligent_ui";
                    default -> "";
                };
                if (component.isEmpty()) {
                    continue;
                }
                if ("intelligent_ui".equals(type) && !GenUiBlockHydrator.isValidIntelligentUiPayload(rawPayload)) {
                    continue;
                }
                Map<String, Object> payload = scrubArtifactMap(rawPayload, localNonPublicTitles, 0);
                if ("intelligent_ui".equals(type)) {
                    if (!GenUiBlockHydrator.isValidIntelligentUiPayload(payload)) {
                        continue;
                    }
                    String rawLead = payload.get("leadMarkdown") instanceof String s ? s : null;
                    String rawTail = payload.get("tailMarkdown") instanceof String s ? s : null;
                    String safeLead = rawLead == null ? "" : rawLead.trim();
                    String safeTail = rawTail == null ? "" : rawTail.trim();
                    if (!safeLead.isBlank() || !safeTail.isBlank()) {
                        Map<String, Object> cleanedPayload = new LinkedHashMap<>(payload);
                        if (rawLead != null) {
                            cleanedPayload.put("leadMarkdown", safeLead);
                        }
                        if (rawTail != null) {
                            cleanedPayload.put("tailMarkdown", safeTail);
                        }
                        if (!safeLead.isBlank()) {
                            out.add(MessageBlockVO.markdown("blk-md-lead", safeLead));
                        }
                        out.add(MessageBlockVO.ui("art-" + ++idx, "intelligent_ui", Collections.unmodifiableMap(cleanedPayload)));
                        if (!safeTail.isBlank()) {
                            out.add(MessageBlockVO.markdown("blk-md-tail", safeTail));
                        }
                        interleavedProseEmitted = true;
                        continue;
                    }
                }
                out.add(MessageBlockVO.ui("art-" + ++idx, component, payload));
            }
        }
        if (!interleavedProseEmitted && answer != null && !answer.isBlank()) {
            out.add(MessageBlockVO.markdown("blk-md-final", answer));
        }
        return List.copyOf(out);
    }

    /** 递归清洗 artifact 载荷中的非公开内部文档标题，同时严格保护不可变标识/金额/签名字段不被改写。 */
    private static Map<String, Object> scrubArtifactMap(Map<?, ?> raw, List<String> nonPublicTitles, int depth) {
        if (raw == null || raw.isEmpty()) {
            return Map.of();
        }
        if (nonPublicTitles == null || nonPublicTitles.isEmpty() || depth >= MAX_ARTIFACT_SCRUB_DEPTH) {
            Map<String, Object> copy = new LinkedHashMap<>();
            for (Map.Entry<?, ?> entry : raw.entrySet()) {
                if (entry.getKey() != null) {
                    copy.put(String.valueOf(entry.getKey()), entry.getValue());
                }
            }
            return Collections.unmodifiableMap(copy);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        boolean codeChanged = false;
        String scrubbedCode = null;
        for (Map.Entry<?, ?> entry : raw.entrySet()) {
            if (entry.getKey() == null) continue;
            String key = String.valueOf(entry.getKey());
            Object value = entry.getValue();
            if (IMMUTABLE_ARTIFACT_KEYS.contains(key)) {
                out.put(key, value);
                continue;
            }
            Object scrubbed = scrubArtifactValue(value, nonPublicTitles, depth + 1);
            if ("code".equals(key) && value instanceof String origCode && scrubbed instanceof String nextCode && !origCode.equals(nextCode)) {
                codeChanged = true;
                scrubbedCode = nextCode;
            }
            out.put(key, scrubbed);
        }
        if (codeChanged && scrubbedCode != null && out.get("codeHash") instanceof String oldHash && SHA256_HEX_RE.matcher(oldHash).matches()) {
            out.put("codeHash", AgentToolGateway.sha256Hex(scrubbedCode));
        }
        return Collections.unmodifiableMap(out);
    }

    private static Object scrubArtifactValue(Object value, List<String> nonPublicTitles, int depth) {
        if (value == null || depth > MAX_ARTIFACT_SCRUB_DEPTH) {
            return value;
        }
        if (value instanceof String s) {
            return scrubTextLocally(s, nonPublicTitles);
        }
        if (value instanceof Map<?, ?> m) {
            return scrubArtifactMap(m, nonPublicTitles, depth);
        }
        if (value instanceof List<?> list) {
            List<Object> out = new ArrayList<>(list.size());
            for (Object item : list) {
                out.add(scrubArtifactValue(item, nonPublicTitles, depth + 1));
            }
            return Collections.unmodifiableList(out);
        }
        return value;
    }

    private List<AiCitationVO> verifyReturnedCitations(String actor, List<Map<String, Object>> rawCitations, List<KnowledgeScopeVO> latestScope) {
        java.util.Set<String> allowedIds = latestScope.stream().map(KnowledgeScopeVO::id).collect(java.util.stream.Collectors.toSet());
        Map<String, Integer> ordinalByDocId = new LinkedHashMap<>();
        for (Map<String, Object> m : rawCitations) {
            if (m != null && m.get("documentId") instanceof String id && !id.isBlank()) {
                String cleanId = id.trim();
                if (!ordinalByDocId.containsKey(cleanId) && ordinalByDocId.size() < 6) {
                    int ordinal = m.get("ordinal") instanceof Number n ? Math.max(0, n.intValue()) : 0;
                    ordinalByDocId.put(cleanId, ordinal);
                }
            }
        }
        List<String> docIds = List.copyOf(ordinalByDocId.keySet());
        if (docIds.isEmpty()) return List.of();
        require(allowedIds.containsAll(docIds), ResponseCode.KNOWLEDGE_NOT_READY);
        List<cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO> docs = Optional.ofNullable(knowledge.citationDocuments(actor, docIds)).orElse(
            List.of()
        );
        List<AiCitationVO> out = new ArrayList<>(docs.size());
        for (var doc : docs) {
            if (doc == null) continue;
            boolean pub = "PUBLIC".equals(doc.visibility()) && egress.allows(doc.visibility(), doc.baseId(), doc.merchantId());
            int ordinal = ordinalByDocId.getOrDefault(doc.id(), 0);
            String body = AgentToolGateway.extractChunk(doc.content() == null ? "" : doc.content(), ordinal);
            String cId = AgentToolGateway.chunkId(doc.id(), ordinal);
            String hash = AgentToolGateway.sha256Hex(body);
            String safeTitle = pub ? doc.title() : "校内内部资料";
            String snippet = !pub ? "内部资料来源，原文片段不公开展示" : body.length() <= 300 ? body : body.substring(0, 300);
            out.add(new AiCitationVO(doc.id(), cId, safeTitle, snippet, 1.0, doc.rootId(), doc.version(), ordinal, hash));
        }
        return List.copyOf(out);
    }
}
