package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.api.dto.ChatRequestDTO;
import cn.bugstack.ai.api.dto.UiStateDTO;
import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.IProposalConfirmationCase;
import cn.bugstack.ai.cases.shoppingai.impl.ConversationTurnCaseImpl;
import cn.bugstack.ai.cases.shoppingai.impl.EvidenceAssembler;
import cn.bugstack.ai.cases.shoppingai.impl.ShoppingAiCaseImpl;
import cn.bugstack.ai.domain.catalog.model.valobj.CategoryVO;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IConversationRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IProposalRepository;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamBlockEventVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamStageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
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
import cn.bugstack.ai.domain.shoppingai.service.impl.ConversationServiceImpl;
import cn.bugstack.ai.domain.shoppingai.service.impl.ProposalServiceImpl;
import cn.bugstack.ai.infrastructure.adapter.port.AiEnginePort;
import cn.bugstack.ai.infrastructure.adapter.repository.AiResourceRepository;
import cn.bugstack.ai.infrastructure.adapter.repository.ConversationRepository;
import cn.bugstack.ai.infrastructure.dao.IAiDao;
import cn.bugstack.ai.infrastructure.dao.po.MessagePO;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.AiStreamEndpoint;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.test.util.ReflectionTestUtils;

/**
 * 流式穿插生成式 UI（Streamed Interleaved GenUI）Java 全链路测试：
 * 覆盖 GenUiBlockHydrator 权威价格/库存水合与白名单安全策略、AiSseStreamParser 块级 SSE 解析、
 * ShoppingAiTurnCoordinator 流中实时水合与幻觉块丢弃、ConversationRepository blocks_json 持久化往返、
 * 以及 EvidenceAssembler 撤权同步清空 blocks。
 */
class AiStreamGenUiBlocksProtocolTest {

    private static final String SERVICE_KEY = "genui-stream-blocks-test-key-24chars";
    private final List<HttpServer> servers = new ArrayList<>();
    private final List<AiStreamEndpoint> endpoints = new ArrayList<>();

    @AfterEach
    void tearDown() {
        for (AiStreamEndpoint endpoint : endpoints) {
            try {
                endpoint.stop();
            } catch (RuntimeException ignored) {}
        }
        endpoints.clear();
        for (HttpServer server : servers) {
            try {
                server.stop(0);
            } catch (RuntimeException ignored) {}
        }
        servers.clear();
    }

    @Test
    @SuppressWarnings("unchecked")
    void hydratorEnforcesServerAuthorityPricesStockAndBlocksForbiddenComponents() {
        ProposalItemVO realTea = new ProposalItemVO("sku-tea", "m-1", "无糖乌龙茶", "500ml", 450L, 3L, 1, "/img/tea.png", "p-tea", "清爽解腻", 12L);
        ProposalItemVO realNoodle = new ProposalItemVO("sku-noodle", "m-1", "红烧牛肉面", "桶装", 650L, 5L, 1, "/img/noodle.png", "p-noodle", "夜宵管饱", 8L);
        Map<String, ProposalItemVO> quotes = Map.of("sku-tea", realTea, "sku-noodle", realNoodle);
        Map<String, Long> avail = Map.of("sku-tea", 12L, "sku-noodle", 8L);

        // 1. 模型伪造价格/库存/预算，Java 必须强制以实时快照覆写
        Optional<MessageBlockVO> hydrated = GenUiBlockHydrator.hydrateDraftUiBlock(
            "blk-ui-1",
            GenUiBlockHydrator.COMP_PROPOSAL_CARDS,
            Map.of("title", "<script>alert(1)</script>", "skuIds", List.of("sku-tea", "sku-hallucinated", "sku-noodle"), "priceCent", 1L, "available", 999L),
            quotes,
            avail,
            List.of(realTea, realNoodle),
            2000L,
            List.of(),
            null,
            false,
            false
        );
        assertTrue(hydrated.isPresent());
        MessageBlockVO block = hydrated.get();
        assertEquals("已核验校内现货方案", block.props().get("title"));
        List<Map<String, Object>> items = (List<Map<String, Object>>) block.props().get("items");
        assertEquals(2, items.size());
        assertEquals("sku-tea", items.get(0).get("skuId"));
        assertEquals(450L, items.get(0).get("priceCent"));
        assertEquals(12L, items.get(0).get("available"));
        assertEquals(3L, items.get(0).get("quoteVersion"));
        assertEquals(1100L, block.props().get("totalCent"));
        assertEquals(false, block.props().get("commitReady"));

        // 2. 模型伪造 order_status 或全部为幻觉 SKU 一律拒绝
        assertTrue(
            GenUiBlockHydrator.hydrateDraftUiBlock(
                "blk-ui-order",
                GenUiBlockHydrator.COMP_ORDER_STATUS,
                Map.of("orders", List.of()),
                quotes,
                avail,
                List.of(),
                2000L,
                List.of(),
                null,
                false,
                false
            ).isEmpty()
        );
        assertTrue(
            GenUiBlockHydrator.hydrateDraftUiBlock(
                "blk-ui-fake",
                GenUiBlockHydrator.COMP_PROPOSAL_CARDS,
                Map.of("skuIds", List.of("sku-does-not-exist")),
                quotes,
                avail,
                List.of(realTea),
                2000L,
                List.of(),
                null,
                false,
                false
            ).isEmpty()
        );

        // 3. budget_meter 强制基于实盘计算剩余预算
        Optional<MessageBlockVO> budget = GenUiBlockHydrator.hydrateDraftUiBlock(
            "blk-ui-budget",
            GenUiBlockHydrator.COMP_BUDGET_METER,
            Map.of("title", "夜宵预算进度", "skuIds", List.of("sku-tea", "sku-noodle"), "remainingCent", 999999L),
            quotes,
            avail,
            List.of(realTea, realNoodle),
            2000L,
            List.of(),
            null,
            false,
            false
        );
        assertTrue(budget.isPresent());
        assertEquals(2000L, budget.get().props().get("budgetMaxCent"));
        assertEquals(1100L, budget.get().props().get("selectedCent"));
        assertEquals(900L, budget.get().props().get("remainingCent"));
        assertEquals(false, budget.get().props().get("overBudget"));
    }

    @Test
    void gatewayAndPortParseInterleavedBlockSseFrames() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        servers.add(server);
        String sse =
            "event: started\ndata: {\"mode\":\"UPSTREAM_STREAMING_JSON\"}\n\n" +
            "event: block_start\ndata: {\"schemaVersion\":2,\"revision\":1,\"blockId\":\"blk-md-0\",\"index\":0,\"kind\":\"markdown\",\"status\":\"streaming\"}\n\n" +
            "event: block_delta\ndata: {\"schemaVersion\":2,\"revision\":1,\"blockId\":\"blk-md-0\",\"index\":0,\"kind\":\"markdown\",\"status\":\"streaming\",\"text\":\"先看预算：\"}\n\n" +
            "event: block_end\ndata: {\"schemaVersion\":2,\"revision\":1,\"blockId\":\"blk-md-0\",\"index\":0,\"kind\":\"markdown\",\"status\":\"done\"}\n\n" +
            "event: block_start\ndata: {\"schemaVersion\":2,\"revision\":1,\"blockId\":\"blk-ui-1\",\"index\":1,\"kind\":\"ui\",\"component\":\"budget_meter\",\"status\":\"skeleton\"}\n\n" +
            "event: ui_block\ndata: {\"schemaVersion\":2,\"revision\":1,\"blockId\":\"blk-ui-1\",\"index\":1,\"kind\":\"ui\",\"component\":\"budget_meter\",\"status\":\"hydrated\",\"props\":{\"title\":\"预算进度\",\"skuIds\":[\"sku-1\"]}}\n\n" +
            "event: block_end\ndata: {\"schemaVersion\":2,\"revision\":1,\"blockId\":\"blk-ui-1\",\"index\":1,\"kind\":\"ui\",\"component\":\"budget_meter\",\"status\":\"done\"}\n\n" +
            "event: completed\ndata: {\"answer\":\"先看预算：\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
            "\"rewrittenQuery\":\"茶\",\"warning\":\"\",\"citations\":[],\"recommendations\":[],\"blocks\":[{\"id\":\"blk-md-0\",\"kind\":\"markdown\",\"text\":\"先看预算：\",\"status\":\"done\"}]," +
            "\"latencyMs\":18}\n\n";
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                exchange.sendResponseHeaders(200, bytes.length);
                try (OutputStream out = exchange.getResponseBody()) {
                    out.write(bytes);
                }
            }
        });
        server.start();

        AiGatewayService gateway = new AiGatewayService();
        ReflectionTestUtils.setField(gateway, "resources", new AiResourceRepository(new DefaultListableBeanFactory().getBeanProvider(RedisClients.class), 4));
        ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:" + server.getAddress().getPort());
        ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "mapper", new ObjectMapper());

        AiEnginePort port = new AiEnginePort();
        ReflectionTestUtils.setField(port, "gateway", gateway);
        assertTrue(port.supportsStreamBlocks());

        AiQueryEntity query = new AiQueryEntity("推荐无糖茶", List.of(), List.of(), List.of(), "无糖茶", List.of(), List.of());
        List<AiStreamBlockEventVO> blockEvents = new ArrayList<>();
        AiAnswerVO ans = port.queryStream(query, b -> {}, d -> {}, p -> {}, r -> {}, blockEvents::add);
        assertEquals(6, blockEvents.size());
        assertEquals(
            List.of("block_start", "block_delta", "block_end", "block_start", "ui_block", "block_end"),
            blockEvents.stream().map(AiStreamBlockEventVO::eventType).toList()
        );
        assertEquals("budget_meter", blockEvents.get(4).component());
        assertEquals(1, ans.blocks().size());
    }

    @Test
    @SuppressWarnings("unchecked")
    void turnCoordinatorHydratesLiveUiBlockAndDropsHallucinatedBlock() {
        var conversations = mock(IConversationService.class);
        var proposals = mock(IProposalService.class);
        var engine = mock(IAiEnginePort.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        var turns = mock(IConversationTurnCase.class);
        Clock fixedClock = Clock.fixed(Instant.parse("2026-12-11T08:00:00Z"), ZoneOffset.UTC);

        var turn = new ConversationTurnVO("conv-genui-1", "buyer-1", "tok-genui-1");
        when(conversations.beginTurn("buyer-1", "conv-genui-1", "预算20元推荐无糖茶")).thenReturn(turn);
        when(conversations.turnStatus("buyer-1", "conv-genui-1")).thenReturn(new ConversationTurnStatusVO("conv-genui-1", "RUNNING", null));
        when(conversations.messages("buyer-1", "conv-genui-1", 12)).thenReturn(List.of());
        when(proposals.proposals("buyer-1", "conv-genui-1")).thenReturn(List.of());
        when(knowledge.readableScope("buyer-1")).thenReturn(List.of());
        when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO("无糖茶", List.of("无糖茶")));
        when(engine.semanticProductRanks(anyString(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of(new ProductCandidateSnapshot("p-tea", List.of("sku-tea"))));
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(List.of("sku-tea"))).thenReturn(
            List.of(new SkuOfferVO("sku-tea", "p-tea", "m-1", "s-1", "无糖乌龙茶", "500ml", 450L, 2L, "PUBLISHED", "ACTIVE", "/tea.png", "无糖解腻"))
        );
        when(inventory.stocks(List.of("sku-tea"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-tea", 9L, 0L, 1L)));
        when(engine.supportsStreamBlocks()).thenReturn(true);
        when(engine.supportsStreamReset()).thenReturn(true);

        ProposalItemVO committedItem = new ProposalItemVO("sku-tea", "m-1", "无糖乌龙茶", "500ml", 450L, 2L, 1, "/tea.png", "p-tea", "清爽解腻", 9L);
        ProposalVO committedProposal = new ProposalVO(
            "prop-99",
            "buyer-1",
            "conv-genui-1",
            "PENDING",
            List.of(committedItem),
            null,
            fixedClock.instant().plusSeconds(900)
        );
        when(turns.supportsMessageBlocks()).thenReturn(true);
        when(turns.complete(any(), anyString(), anyString(), anyList(), anyList(), anyList(), any(), any())).thenReturn(committedProposal);

        doAnswer(inv -> {
            Consumer<AiStreamBlockEventVO> blockCb = inv.getArgument(5);
            // 合法 proposal_cards 草稿（夹带伪造 priceCent=1）
            blockCb.accept(AiStreamBlockEventVO.blockStart("blk-ui-1", 1, "ui", "proposal_cards", "skeleton", Map.of()));
            blockCb.accept(
                AiStreamBlockEventVO.uiBlock("blk-ui-1", 1, "proposal_cards", Map.of("title", "现货茶饮", "skuIds", List.of("sku-tea"), "priceCent", 1L), false)
            );
            blockCb.accept(AiStreamBlockEventVO.blockEnd("blk-ui-1", 1, "ui", "proposal_cards", "done"));
            // 幻觉 SKU 草稿，应被服务端直接 dropped
            blockCb.accept(AiStreamBlockEventVO.blockStart("blk-ui-2", 2, "ui", "proposal_cards", "skeleton", Map.of()));
            blockCb.accept(AiStreamBlockEventVO.uiBlock("blk-ui-2", 2, "proposal_cards", Map.of("skuIds", List.of("sku-ghost")), false));
            blockCb.accept(AiStreamBlockEventVO.blockEnd("blk-ui-2", 2, "ui", "proposal_cards", "done"));
            // 禁止组件 order_status，应完全屏蔽
            blockCb.accept(AiStreamBlockEventVO.blockStart("blk-ui-3", 3, "ui", "order_status", "skeleton", Map.of()));
            return new AiAnswerVO(
                "为你推荐无糖乌龙茶，确认后只加入购物车，不会自动下单或付款。",
                "LLM",
                "LOCAL_CHAR_NGRAM_DEMO",
                "无糖茶",
                "",
                List.of(),
                List.of(new AiRecommendationVO("sku-tea", 1, "清爽解腻")),
                22L,
                2000L,
                false,
                List.of(
                    MessageBlockVO.markdown("blk-md-0", "为你推荐无糖乌龙茶，确认后只加入购物车，不会自动下单或付款。"),
                    MessageBlockVO.ui("blk-ui-1", "proposal_cards", Map.of("title", "现货茶饮", "skuIds", List.of("sku-tea")))
                )
            );
        })
            .when(engine)
            .queryStream(any(), any(), any(), any(), any(), any());

        var aiCase = new ShoppingAiCaseImpl(
            conversations,
            proposals,
            engine,
            knowledge,
            catalog,
            inventory,
            accounts,
            fixedClock,
            turns,
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", ""),
            null
        );

        List<AiStreamBlockEventVO> forwarded = new ArrayList<>();
        var result = aiCase.chatStream("buyer-1", "conv-genui-1", "预算20元推荐无糖茶", id -> {}, s -> {}, d -> {}, p -> {}, r -> {}, forwarded::add, b -> {});

        // 1. 流中合法 ui_block 已由 Java 实时水合为 450 分与库存 9，且 commitReady=false
        AiStreamBlockEventVO liveUi = forwarded
            .stream()
            .filter(e -> "ui_block".equals(e.eventType()))
            .findFirst()
            .orElseThrow();
        List<Map<String, Object>> liveItems = (List<Map<String, Object>>) liveUi.props().get("items");
        assertEquals(450L, liveItems.get(0).get("priceCent"));
        assertEquals(9L, liveItems.get(0).get("available"));
        assertFalse(liveUi.commitReady());

        // 2. 幻觉块发出 block_end(status=dropped)，且 order_status 从未放行
        assertTrue(forwarded.stream().anyMatch(e -> "blk-ui-2".equals(e.blockId()) && "dropped".equals(e.status())));
        assertTrue(forwarded.stream().noneMatch(e -> "order_status".equals(e.component())));

        // 3. 终态 ChatResult.answer.blocks 已绑定落库 proposalId 并置 commitReady=true
        MessageBlockVO finalProposalBlock = result
            .answer()
            .blocks()
            .stream()
            .filter(b -> b.isUi() && "proposal_cards".equals(b.component()))
            .findFirst()
            .orElseThrow();
        assertEquals("prop-99", finalProposalBlock.props().get("proposalId"));
        assertEquals(true, finalProposalBlock.props().get("commitReady"));
    }

    @Test
    void repositoryRoundTripsBlocksJsonAndEvidenceAssemblerClearsBlocksOnScopeDrift() {
        IAiDao dao = mock(IAiDao.class);
        ConversationRepository repo = new ConversationRepository();
        ReflectionTestUtils.setField(repo, "dao", dao);

        List<MessageBlockVO> originalBlocks = List.of(
            MessageBlockVO.markdown("blk-md-0", "先看预算条"),
            MessageBlockVO.ui("blk-ui-1", "budget_meter", Map.of("budgetMaxCent", 3000, "selectedCent", 1100))
        );
        MessageVO toSave = new MessageVO(
            "msg-1",
            "conv-1",
            "assistant",
            "先看预算条",
            Instant.parse("2026-12-11T08:00:00Z"),
            "fp-old",
            List.of(),
            true,
            true,
            originalBlocks
        );
        repo.append(toSave);

        ArgumentCaptor<MessagePO> poCaptor = ArgumentCaptor.forClass(MessagePO.class);
        verify(dao).messageInsert(poCaptor.capture());
        MessagePO savedPo = poCaptor.getValue();
        assertNotNull(savedPo.getBlocksJson());
        assertTrue(savedPo.getBlocksJson().contains("budget_meter"));

        when(dao.messages("conv-1", 20)).thenReturn(List.of(savedPo));
        when(dao.messageCitations(List.of("msg-1"))).thenReturn(List.of());
        List<MessageVO> restored = repo.messages("conv-1", 20);
        assertEquals(1, restored.size());
        assertEquals(2, restored.get(0).blocks().size());
        assertEquals("budget_meter", restored.get(0).blocks().get(1).component());

        // 权限指纹变化时，历史回答与 blocks 必须同步清空，防止通过 blocks_json 旁路泄密
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        EvidenceAssembler assembler = new EvidenceAssembler(knowledge);
        List<MessageVO> sanitized = ReflectionTestUtils.invokeMethod(assembler, "sanitizeHistory", "buyer-1", restored, "fp-new", List.<KnowledgeScopeVO>of());
        assertNotNull(sanitized);
        assertTrue(sanitized.get(0).content().contains("已隐藏"));
        assertTrue(sanitized.get(0).blocks().isEmpty());
    }

    @Test
    @SuppressWarnings("unchecked")
    void persistedBlocksBindCommittedProposalForFourItemBundleAndHistoryReconcilesStatus() {
        Clock fixedClock = Clock.fixed(Instant.parse("2026-12-12T08:00:00Z"), ZoneOffset.UTC);
        List<MessageVO> persistedMessages = new ArrayList<>();
        Map<String, ProposalVO> persistedProposals = new java.util.LinkedHashMap<>();
        IConversationRepository convRepo = new IConversationRepository() {
            private ConversationVO conv = new ConversationVO("conv-4item", "buyer-1", "四人夜宵", fixedClock.instant());
            private String activeToken = "tok-4item";

            @Override
            public void createConversation(ConversationVO c) {
                this.conv = c;
            }

            @Override
            public ConversationVO conversation(String id) {
                return "conv-4item".equals(id) ? conv : null;
            }

            @Override
            public List<ConversationVO> conversations(String user, int offset, int size) {
                return List.of(conv);
            }

            @Override
            public List<MessageVO> messages(String id, int limit) {
                return List.copyOf(persistedMessages);
            }

            @Override
            public void append(MessageVO m) {
                persistedMessages.add(m);
            }

            @Override
            public boolean updateActivity(String id, String actor, Instant lastActiveAt, String summary) {
                return true;
            }

            @Override
            public boolean claimTurn(String id, String actor, String token) {
                this.activeToken = token;
                return true;
            }

            @Override
            public boolean finishTurn(ConversationTurnVO turn) {
                if (activeToken == null || !activeToken.equals(turn.token())) return false;
                activeToken = null;
                return true;
            }

            @Override
            public void releaseTurn(ConversationTurnVO turn) {
                activeToken = null;
            }

            @Override
            public ConversationTurnStatusVO turnStatus(String id, String actor) {
                return new ConversationTurnStatusVO(id, activeToken == null ? "IDLE" : "RUNNING", null);
            }

            @Override
            public boolean requestTurnCancel(String id, String actor) {
                return false;
            }
        };
        IProposalRepository propRepo = new IProposalRepository() {
            @Override
            public void insert(ProposalVO proposal) {
                persistedProposals.put(proposal.id(), proposal);
            }

            @Override
            public ProposalVO proposal(String id, boolean lock) {
                return persistedProposals.get(id);
            }

            @Override
            public List<ProposalVO> proposals(String actor, String conversation) {
                return List.copyOf(persistedProposals.values());
            }

            @Override
            public void proposalState(String id, String status, String selectionHash) {
                ProposalVO old = persistedProposals.get(id);
                if (old != null) {
                    persistedProposals.put(
                        id,
                        new ProposalVO(old.id(), old.userId(), old.conversationId(), status, old.items(), selectionHash, old.expiresAt())
                    );
                }
            }
        };

        ConversationServiceImpl conversationService = new ConversationServiceImpl(convRepo, fixedClock);
        ProposalServiceImpl proposalService = new ProposalServiceImpl(propRepo, fixedClock, conversationService);
        ConversationTurnCaseImpl turnCase = new ConversationTurnCaseImpl(conversationService, proposalService);

        List<ProposalItemVO> fourItems = List.of(
            new ProposalItemVO("sku-1", "m-1", "无糖乌龙茶", "500ml", 450L, 1L, 1, "", "p-1", "解腻", 10L),
            new ProposalItemVO("sku-2", "m-1", "海盐薯片", "70g", 550L, 1L, 1, "", "p-2", "酥脆", 10L),
            new ProposalItemVO("sku-3", "m-1", "全麦面包", "200g", 600L, 1L, 1, "", "p-3", "扛饿", 10L),
            new ProposalItemVO("sku-4", "m-1", "牛奶布丁", "150g", 700L, 1L, 1, "", "p-4", "甜品", 10L)
        );
        List<MessageBlockVO> snapshotBlocks = GenUiBlockHydrator.buildFinalAuthorityBlocks(
            List.of(),
            "为你搭配 4 件校内现货组合。",
            Map.of(),
            Map.of(),
            fourItems,
            null,
            3000L,
            List.of(),
            false,
            false
        );
        ConversationTurnVO turn = new ConversationTurnVO("conv-4item", "buyer-1", "tok-4item");
        ProposalVO committed = turnCase.complete(
            turn,
            "30元以内配4件夜宵",
            "为你搭配 4 件校内现货组合。",
            fourItems,
            List.of(),
            snapshotBlocks,
            fixedClock.instant().plusSeconds(600),
            "fp-empty"
        );
        assertNotNull(committed, "4 件商品组合必须正常落库，不得触发 ILLEGAL_PARAMETER");
        assertEquals(4, committed.items().size());

        // 1. 持久化在 ai_message.blocks 中的 proposal_cards 必须已经绑定真实 proposalId / commitReady=true / COMMITTED / expiresAt
        MessageVO savedAssistant = persistedMessages.get(1);
        MessageBlockVO savedProposalBlock = savedAssistant
            .blocks()
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()))
            .findFirst()
            .orElseThrow();
        assertEquals(committed.id(), savedProposalBlock.props().get("proposalId"));
        assertEquals(true, savedProposalBlock.props().get("commitReady"));
        assertEquals("COMMITTED", savedProposalBlock.props().get("verificationStage"));
        assertEquals("PENDING", savedProposalBlock.props().get("proposalStatus"));
        assertEquals(committed.expiresAt().toString(), savedProposalBlock.props().get("expiresAt"));
        assertEquals(4, ((List<?>) savedProposalBlock.props().get("items")).size());

        // 2. 提案在 DB 变为 CONFIRMED 后，通过 history() 重载会话时 proposal_cards 自动对账为 CONFIRMED
        propRepo.proposalState(committed.id(), "CONFIRMED", "hash-1");
        var knowledge = mock(IKnowledgeCase.class);
        when(knowledge.readableScope("buyer-1")).thenReturn(List.of());
        var accounts = mock(IUserAccountService.class);
        var aiCase = new ShoppingAiCaseImpl(
            conversationService,
            proposalService,
            mock(IAiEnginePort.class),
            knowledge,
            mock(ICatalogService.class),
            mock(IInventoryService.class),
            accounts,
            fixedClock,
            turnCase,
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", ""),
            null
        );
        // 同步持久化记录的 accessFingerprint 与当前空范围指纹一致
        String emptyFp = cn.bugstack.ai.types.common.Fingerprints.of();
        persistedMessages.set(
            1,
            new MessageVO(
                savedAssistant.id(),
                savedAssistant.conversationId(),
                savedAssistant.role(),
                savedAssistant.content(),
                savedAssistant.createdAt(),
                emptyFp,
                savedAssistant.citations(),
                true,
                true,
                savedAssistant.blocks()
            )
        );
        List<MessageVO> reloaded = aiCase.history("buyer-1", "conv-4item");
        MessageBlockVO reloadedCard = reloaded
            .get(1)
            .blocks()
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()))
            .findFirst()
            .orElseThrow();
        assertEquals("CONFIRMED", reloadedCard.props().get("proposalStatus"));
        assertEquals(committed.id(), reloadedCard.props().get("proposalId"));
        assertEquals(true, reloadedCard.props().get("commitReady"));
    }

    @Test
    @SuppressWarnings("unchecked")
    void hydratorStripsBareFencesNeverEmitsEmptyClarifyGroupsAndGuardsEmptyProposals() {
        String leaked =
            "推荐参考如下：\n" +
            ":::proposal_cards {\"skuIds\":[\"sku-1\"]}:::\n" +
            ":::citation_cards\n{\"documentIds\":[\"doc-1\"]}\n:::\n" +
            ":::ui[budget_meter]\n{\"budgetMaxCent\":2000}\n:::\n" +
            "以上仅供参考。";
        String stripped = GenUiBlockHydrator.stripFenceArtifacts(leaked);
        assertFalse(stripped.contains("proposal_cards"));
        assertFalse(stripped.contains("citation_cards"));
        assertFalse(stripped.contains("budget_meter"));
        assertFalse(stripped.contains(":::"));
        assertTrue(stripped.contains("推荐参考如下："));
        assertTrue(stripped.contains("以上仅供参考。"));

        // 截断流未闭合的 :::ui[proposal_cards] { ... 与裸 :::proposal_cards { ... 尾巴也必须完整剥离，杜绝裸 JSON 泄漏
        String unclosedUiTail = "已为你挑好两款校内现货：\n:::ui[proposal_cards]\n{\"items\":[{\"skuId\":\"sku-1\",\"qty\":1";
        assertEquals("已为你挑好两款校内现货：", GenUiBlockHydrator.stripFenceArtifacts(unclosedUiTail));
        String unclosedBareTail = "预算内推荐如下：\n:::proposal_cards {\"skuIds\":[\"sku-1\"]";
        assertEquals("预算内推荐如下：", GenUiBlockHydrator.stripFenceArtifacts(unclosedBareTail));

        // clarify_selector 即使收到 groups: [] 也必须注入确定性校园兜底选项组
        Optional<MessageBlockVO> clarify = GenUiBlockHydrator.hydrateDraftUiBlock(
            "blk-clarify",
            GenUiBlockHydrator.COMP_CLARIFY_SELECTOR,
            Map.of("title", "请补充偏好", "groups", List.of()),
            Map.of(),
            Map.of(),
            List.of(),
            null,
            List.of(),
            null,
            false,
            false
        );
        assertTrue(clarify.isPresent());
        List<Map<String, Object>> groups = (List<Map<String, Object>>) clarify.get().props().get("groups");
        assertEquals(3, groups.size(), "clarify_selector 绝不允许输出空 groups: []");
        assertFalse(((List<?>) groups.get(0).get("options")).isEmpty());

        // 当本轮 verifiedItems 为空时，buildFinalAuthorityBlocks 绝不把模型草稿渲染成 proposal_cards 或 budget_meter
        ProposalItemVO quote = new ProposalItemVO("sku-tea", "m-1", "无糖乌龙茶", "500ml", 450L, 1L, 1, "", "p-tea", "", 10L);
        List<MessageBlockVO> blocks = GenUiBlockHydrator.buildFinalAuthorityBlocks(
            List.of(
                MessageBlockVO.markdown("blk-md-0", "这是一条售后规则说明。"),
                MessageBlockVO.ui("blk-ui-1", GenUiBlockHydrator.COMP_PROPOSAL_CARDS, Map.of("skuIds", List.of("sku-tea"))),
                MessageBlockVO.ui("blk-ui-2", GenUiBlockHydrator.COMP_BUDGET_METER, Map.of("skuIds", List.of("sku-tea")))
            ),
            "这是一条售后规则说明。",
            Map.of("sku-tea", quote),
            Map.of("sku-tea", 10L),
            List.of(),
            null,
            2000L,
            List.of(),
            false,
            false
        );
        assertTrue(blocks.stream().noneMatch(b -> b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component())));
        assertTrue(blocks.stream().noneMatch(b -> b.isUi() && GenUiBlockHydrator.COMP_BUDGET_METER.equals(b.component())));
    }

    @Test
    @SuppressWarnings("unchecked")
    void midStreamHydrationHandlesChineseBudgetCitationsHydratedResetAndWhitespaceDrift() {
        var conversations = mock(IConversationService.class);
        var proposals = mock(IProposalService.class);
        var engine = mock(IAiEnginePort.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        var turns = mock(IConversationTurnCase.class);
        Clock fixedClock = Clock.fixed(Instant.parse("2026-12-12T09:00:00Z"), ZoneOffset.UTC);

        var turn = new ConversationTurnVO("conv-stream-hydrate", "buyer-1", "tok-sh-1");
        String question = "三十元以内推荐无糖茶并说明自提时间";
        when(conversations.beginTurn("buyer-1", "conv-stream-hydrate", question)).thenReturn(turn);
        when(conversations.turnStatus("buyer-1", "conv-stream-hydrate")).thenReturn(new ConversationTurnStatusVO("conv-stream-hydrate", "RUNNING", null));
        when(conversations.messages("buyer-1", "conv-stream-hydrate", 12)).thenReturn(List.of());
        when(proposals.proposals("buyer-1", "conv-stream-hydrate")).thenReturn(List.of());
        KnowledgeScopeVO pubScope = new KnowledgeScopeVO("doc-pub", "自提须知", "PUBLIC");
        when(knowledge.readableScope("buyer-1")).thenReturn(List.of(pubScope));
        when(knowledge.citationDocuments("buyer-1", List.of("doc-pub"))).thenReturn(
            List.of(
                new KnowledgeDocumentVO(
                    "doc-pub",
                    "root-pub",
                    "base-1",
                    "自提须知",
                    null,
                    "PUBLIC",
                    1,
                    "PUBLISHED",
                    "READY",
                    "每日8:00-22:00可凭取餐码到西门自提点取货。",
                    "",
                    fixedClock.instant()
                )
            )
        );
        when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO("无糖茶 自提", List.of("无糖茶", "自提")));
        when(engine.semanticProductRanks(anyString(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of(new ProductCandidateSnapshot("p-tea", List.of("sku-tea"))));
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(List.of("sku-tea"))).thenReturn(
            List.of(new SkuOfferVO("sku-tea", "p-tea", "m-1", "s-1", "无糖乌龙茶", "500ml", 450L, 2L, "PUBLISHED", "ACTIVE", "/tea.png", "无糖"))
        );
        when(inventory.stocks(List.of("sku-tea"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-tea", 9L, 0L, 1L)));
        when(engine.supportsStreamBlocks()).thenReturn(true);
        when(engine.supportsStreamReset()).thenReturn(true);
        when(turns.supportsMessageBlocks()).thenReturn(true);

        ProposalItemVO teaItem = new ProposalItemVO("sku-tea", "m-1", "无糖乌龙茶", "500ml", 450L, 2L, 1, "/tea.png", "p-tea", "清爽解腻", 9L);
        ProposalVO committed = new ProposalVO(
            "prop-sh-1",
            "buyer-1",
            "conv-stream-hydrate",
            "PENDING",
            List.of(teaItem),
            null,
            fixedClock.instant().plusSeconds(600)
        );
        when(turns.complete(any(), anyString(), anyString(), anyList(), anyList(), anyList(), any(), any())).thenReturn(committed);

        doAnswer(inv -> {
            Consumer<String> deltaCb = inv.getArgument(2);
            Consumer<AiProposalPreviewVO> previewCb = inv.getArgument(3);
            Consumer<AiStreamResetVO> resetCb = inv.getArgument(4);
            Consumer<AiStreamBlockEventVO> blockCb = inv.getArgument(5);

            // 1. proposal_preview 带 budgetMaxCent=3000
            previewCb.accept(new AiProposalPreviewVO(List.of(new AiRecommendationVO("sku-tea", 1, "清爽解腻")), "", 3000L));
            // 2. 流中 citation_cards 与 budget_meter 应平滑水合而非 dropped
            blockCb.accept(AiStreamBlockEventVO.blockStart("blk-ui-cite", 1, "ui", "citation_cards", "skeleton", Map.of()));
            blockCb.accept(AiStreamBlockEventVO.uiBlock("blk-ui-cite", 1, "citation_cards", Map.of("documentIds", List.of("doc-pub")), false));
            blockCb.accept(AiStreamBlockEventVO.blockEnd("blk-ui-cite", 1, "ui", "citation_cards", "done"));
            blockCb.accept(AiStreamBlockEventVO.blockStart("blk-ui-budget", 2, "ui", "budget_meter", "skeleton", Map.of()));
            blockCb.accept(AiStreamBlockEventVO.uiBlock("blk-ui-budget", 2, "budget_meter", Map.of("skuIds", List.of("sku-tea")), false));
            blockCb.accept(AiStreamBlockEventVO.blockEnd("blk-ui-budget", 2, "ui", "budget_meter", "done"));
            // 3. Python 发送 reset(POST_VERIFICATION_RECONCILED) 带未水合草稿 props，Java 必须水合后再转发
            resetCb.accept(
                new AiStreamResetVO(
                    "POST_VERIFICATION_RECONCILED",
                    false,
                    "推荐无糖乌龙茶。\n\n确认提案后只加入购物车，不会自动下单或付款。\n",
                    2,
                    List.of(
                        MessageBlockVO.markdown("blk-md-0", "推荐无糖乌龙茶。\n\n确认提案后只加入购物车，不会自动下单或付款。"),
                        MessageBlockVO.ui("blk-ui-prop", "proposal_cards", Map.of("skuIds", List.of("sku-tea"), "reasonBySku", Map.of("sku-tea", "清爽"))),
                        MessageBlockVO.ui("blk-ui-budget", "budget_meter", Map.of("skuIds", List.of("sku-tea"))),
                        MessageBlockVO.ui("blk-ui-cite", "citation_cards", Map.of("documentIds", List.of("doc-pub")))
                    )
                )
            );
            return new AiAnswerVO(
                "推荐无糖乌龙茶。\n确认提案后只加入购物车，不会自动下单或付款。",
                "LLM",
                "LOCAL_CHAR_NGRAM_DEMO",
                "无糖茶 自提",
                "",
                List.of(new AiCitationVO("doc-pub", "doc-pub:0", "自提须知", "每日8:00-22:00可凭取餐码到西门自提点取货。", 0.9)),
                List.of(new AiRecommendationVO("sku-tea", 1, "清爽")),
                25L,
                3000L,
                false,
                List.of(
                    MessageBlockVO.markdown("blk-md-0", "推荐无糖乌龙茶。\n确认提案后只加入购物车，不会自动下单或付款。"),
                    MessageBlockVO.ui("blk-ui-prop", "proposal_cards", Map.of("skuIds", List.of("sku-tea"))),
                    MessageBlockVO.ui("blk-ui-budget", "budget_meter", Map.of("skuIds", List.of("sku-tea"))),
                    MessageBlockVO.ui("blk-ui-cite", "citation_cards", Map.of("documentIds", List.of("doc-pub")))
                )
            );
        })
            .when(engine)
            .queryStream(any(), any(), any(), any(), any(), any());

        var aiCase = new ShoppingAiCaseImpl(
            conversations,
            proposals,
            engine,
            knowledge,
            catalog,
            inventory,
            accounts,
            fixedClock,
            turns,
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", ""),
            null
        );

        List<AiStreamBlockEventVO> forwardedBlocks = new ArrayList<>();
        List<AiStreamResetVO> forwardedResets = new ArrayList<>();
        aiCase.chatStream("buyer-1", "conv-stream-hydrate", question, id -> {}, s -> {}, d -> {}, p -> {}, forwardedResets::add, forwardedBlocks::add, b -> {});

        // 1. 流中 citation_cards 和 budget_meter 均成功水合，未出现 dropped
        assertTrue(forwardedBlocks.stream().noneMatch(e -> "dropped".equals(e.status())));
        assertTrue(forwardedBlocks.stream().anyMatch(e -> "ui_block".equals(e.eventType()) && "citation_cards".equals(e.component())));
        assertTrue(forwardedBlocks.stream().anyMatch(e -> "ui_block".equals(e.eventType()) && "budget_meter".equals(e.component())));

        // 2. 仅有 1 次 reset（POST_VERIFICATION_RECONCILED），空白换行差异未误触发 FINAL_ANSWER_RECONCILED
        assertEquals(1, forwardedResets.size(), "仅换行符差异不得误触发二次 FINAL_ANSWER_RECONCILED reset");
        AiStreamResetVO hydratedReset = forwardedResets.get(0);
        assertEquals("POST_VERIFICATION_RECONCILED", hydratedReset.reason());
        MessageBlockVO resetProposal = hydratedReset
            .replacementBlocks()
            .stream()
            .filter(b -> b.isUi() && "proposal_cards".equals(b.component()))
            .findFirst()
            .orElseThrow();
        List<Map<String, Object>> resetItems = (List<Map<String, Object>>) resetProposal.props().get("items");
        assertNotNull(resetItems, "reset replacementBlocks 中的 proposal_cards 必须已完成水合，包含 items");
        assertEquals(450L, resetItems.get(0).get("priceCent"));
        assertFalse(resetProposal.props().containsKey("skuIds"), "不得透传未水合的原始草稿 skuIds");
    }

    @Test
    @SuppressWarnings("unchecked")
    void finalAuthorityBlocksAndBindCommittedProposalStrictlyAlignItemsToCommittedProposal() {
        ProposalItemVO soda = new ProposalItemVO("sku-soda", "m-1", "无糖苏打水", "330ml", 350L, 2L, 1, "/soda.png", "p-soda", "清爽无糖", 20L);
        ProposalItemVO chips = new ProposalItemVO("sku-chips", "m-1", "海苔味薯片", "70g", 550L, 1L, 1, "/chips.png", "p-chips", "酥脆解馋", 15L);
        ProposalItemVO tea = new ProposalItemVO("sku-tea", "m-1", "无糖乌龙茶", "500ml", 450L, 3L, 1, "/tea.png", "p-tea", "解腻回甘", 18L);
        Map<String, ProposalItemVO> allQuotes = Map.of("sku-soda", soda, "sku-chips", chips, "sku-tea", tea);
        Map<String, Long> allAvail = Map.of("sku-soda", 20L, "sku-chips", 15L, "sku-tea", 18L);

        // 1. 候选池有 3 个在售 SKU，但最终核验提案只有 1 个 SKU（sku-soda）；模型 proposal_cards 与 budget_meter 混入未入选 SKU 时必须强收口。
        List<MessageBlockVO> authorityBlocks = GenUiBlockHydrator.buildFinalAuthorityBlocks(
            List.of(
                MessageBlockVO.markdown("blk-md-0", "为你筛选无糖饮品。"),
                MessageBlockVO.ui("blk-ui-budget", GenUiBlockHydrator.COMP_BUDGET_METER, Map.of("skuIds", List.of("sku-soda", "sku-chips", "sku-tea"))),
                MessageBlockVO.ui(
                    "blk-ui-prop",
                    GenUiBlockHydrator.COMP_PROPOSAL_CARDS,
                    Map.of(
                        "title",
                        "无糖饮品方案",
                        "skuIds",
                        List.of("sku-soda", "sku-chips", "sku-tea"),
                        "reasonBySku",
                        Map.of("sku-soda", "零糖气泡更解腻", "sku-chips", "不应出现在最终提案中")
                    )
                )
            ),
            "为你筛选无糖饮品。",
            allQuotes,
            allAvail,
            List.of(soda),
            null,
            2000L,
            List.of(),
            false,
            false
        );

        MessageBlockVO cardBlock = authorityBlocks
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()))
            .findFirst()
            .orElseThrow();
        List<Map<String, Object>> cardItems = (List<Map<String, Object>>) cardBlock.props().get("items");
        assertEquals(1, cardItems.size(), "终态 proposal_cards 不得泄漏未入选的候选池 SKU");
        assertEquals("sku-soda", cardItems.get(0).get("skuId"));
        assertEquals("零糖气泡更解腻", cardItems.get(0).get("reason"), "匹配 SKU 的合法推荐理由应保留");
        assertEquals(1, cardBlock.props().get("itemCount"));
        assertEquals(350L, cardBlock.props().get("totalCent"));

        MessageBlockVO budgetBlock = authorityBlocks
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_BUDGET_METER.equals(b.component()))
            .findFirst()
            .orElseThrow();
        assertEquals(1, budgetBlock.props().get("itemCount"));
        assertEquals(350L, budgetBlock.props().get("selectedCent"));
        assertEquals(1650L, budgetBlock.props().get("remainingCent"));

        // 2. 模型 proposal_cards 全部引用了不在最终提案内的候选 SKU 时，仍兜底回退到精确权威列表（sku-soda）。
        List<MessageBlockVO> disjointBlocks = GenUiBlockHydrator.buildFinalAuthorityBlocks(
            List.of(MessageBlockVO.ui("blk-ui-prop", GenUiBlockHydrator.COMP_PROPOSAL_CARDS, Map.of("skuIds", List.of("sku-chips", "sku-tea")))),
            "为你筛选无糖饮品。",
            allQuotes,
            allAvail,
            List.of(soda),
            null,
            2000L,
            List.of(),
            false,
            false
        );
        MessageBlockVO disjointCard = disjointBlocks
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()))
            .findFirst()
            .orElseThrow();
        List<Map<String, Object>> disjointItems = (List<Map<String, Object>>) disjointCard.props().get("items");
        assertEquals(
            List.of("sku-soda"),
            disjointItems
                .stream()
                .map(m -> (String) m.get("skuId"))
                .toList()
        );

        // 3. bindCommittedProposal 面对陈旧多 SKU 卡片时，必须直接重算 items / itemCount / totalCent 与 DB ProposalVO.items 100% 一致，确认加购绝不触发 0002。
        Instant now = Instant.parse("2026-12-13T09:00:00Z");
        ProposalVO committed = cn.bugstack.ai.domain.shoppingai.model.aggregate.ProposalAggregate.create(
            "buyer-1",
            "conv-align",
            List.of(soda),
            now.plusSeconds(600),
            now
        );
        Map<String, Object> staleProps = new java.util.LinkedHashMap<>();
        staleProps.put("title", "旧快照方案");
        staleProps.put(
            "items",
            List.of(
                Map.of("skuId", "sku-soda", "title", "无糖苏打水", "priceCent", 350L, "quantity", 1, "reason", "冰镇更爽"),
                Map.of("skuId", "sku-chips", "title", "海苔味薯片", "priceCent", 550L, "quantity", 1, "reason", "多余项"),
                Map.of("skuId", "sku-tea", "title", "无糖乌龙茶", "priceCent", 450L, "quantity", 1, "reason", "多余项")
            )
        );
        staleProps.put("itemCount", 3);
        staleProps.put("totalCent", 1350L);
        Map<String, Object> staleBudgetProps = new java.util.LinkedHashMap<>();
        staleBudgetProps.put("title", "实时预算核验");
        staleBudgetProps.put("budgetMaxCent", 2000L);
        staleBudgetProps.put("selectedCent", 1350L);
        staleBudgetProps.put("remainingCent", 650L);
        staleBudgetProps.put("itemCount", 3);

        List<MessageBlockVO> bound = GenUiBlockHydrator.bindCommittedProposal(
            List.of(
                MessageBlockVO.ui("blk-ui-budget", GenUiBlockHydrator.COMP_BUDGET_METER, staleBudgetProps),
                MessageBlockVO.ui("blk-ui-prop", GenUiBlockHydrator.COMP_PROPOSAL_CARDS, staleProps)
            ),
            committed
        );
        MessageBlockVO boundCard = bound
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()))
            .findFirst()
            .orElseThrow();
        List<Map<String, Object>> boundItems = (List<Map<String, Object>>) boundCard.props().get("items");
        List<String> uiSkuIds = boundItems
            .stream()
            .map(m -> (String) m.get("skuId"))
            .toList();
        assertEquals(List.of("sku-soda"), uiSkuIds);
        assertEquals("冰镇更爽", boundItems.get(0).get("reason"));
        assertEquals(1, boundCard.props().get("itemCount"));
        assertEquals(350L, boundCard.props().get("totalCent"));
        assertEquals(committed.id(), boundCard.props().get("proposalId"));
        assertEquals(true, boundCard.props().get("commitReady"));
        assertEquals("COMMITTED", boundCard.props().get("verificationStage"));

        MessageBlockVO boundBudget = bound
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_BUDGET_METER.equals(b.component()))
            .findFirst()
            .orElseThrow();
        assertEquals(1, boundBudget.props().get("itemCount"));
        assertEquals(350L, boundBudget.props().get("selectedCent"));
        assertEquals(1650L, boundBudget.props().get("remainingCent"));

        // 用前端 proposal_cards 勾选出来的 uiSkuIds 直接确认提案必须成功，绝不抛出 0002 非法参数。
        var aggregate = new cn.bugstack.ai.domain.shoppingai.model.aggregate.ProposalAggregate(committed);
        assertTrue(aggregate.confirm("buyer-1", uiSkuIds, now));
    }

    @Test
    @SuppressWarnings("unchecked")
    void hydratorEnrichesMerchantCategoryBadgeStockCompareAttributesAndVerifiesInlineChips() {
        ProposalItemVO tea = new ProposalItemVO("sku-tea", "m-1", "无糖乌龙茶", "500ml", 450L, 3L, 1, "/img/tea.png", "p-tea", "清爽解腻", 15L);
        ProposalItemVO coffee = new ProposalItemVO("sku-coffee", "m-2", "冰美式咖啡", "350ml", 850L, 2L, 1, "/img/coffee.png", "p-coffee", "提神醒脑", 4L);
        Map<String, ProposalItemVO> quotes = Map.of("sku-tea", tea, "sku-coffee", coffee);
        Map<String, Long> avail = Map.of("sku-tea", 15L, "sku-coffee", 4L);
        GenUiBlockHydrator.AuthorityMetadata metadata = new GenUiBlockHydrator.AuthorityMetadata(
            Map.of("m-1", "东区校园超市", "m-2", "图书馆咖啡角"),
            Map.of("sku-tea", "food", "sku-coffee", "drink"),
            Map.of("food", "食品饮料", "drink", "现磨饮品")
        );
        List<AiCitationVO> citations = List.of(new AiCitationVO("doc-pub", "doc-pub:0", "校园自提规则", "凭取餐码 15 分钟内到店取货", 0.95));

        List<MessageBlockVO> blocks = GenUiBlockHydrator.buildFinalAuthorityBlocks(
            List.of(
                MessageBlockVO.markdown(
                    "blk-md-0",
                    "推荐 [[sku:sku-tea|无糖乌龙茶]] 和 [[sku:sku-fake|幻觉奶茶]]，详情见 [[cite:doc-pub|自提规则]] 与 [[cite:doc-secret|内部秘籍]]。"
                ),
                MessageBlockVO.ui(
                    "blk-ui-compare",
                    GenUiBlockHydrator.COMP_COMPARE_MATRIX,
                    Map.of(
                        "title",
                        "饮品横向对比",
                        "skuIds",
                        List.of("sku-tea", "sku-coffee"),
                        "winnerSkuId",
                        "sku-tea",
                        "badgeBySku",
                        Map.of("sku-tea", "¥1.99零糖解腻推荐超长截断", "sku-coffee", "<script>alert(1)</script>")
                    )
                ),
                MessageBlockVO.ui(
                    "blk-ui-prop",
                    GenUiBlockHydrator.COMP_PROPOSAL_CARDS,
                    Map.of(
                        "title",
                        "推荐方案",
                        "skuIds",
                        List.of("sku-tea", "sku-coffee"),
                        "badgeBySku",
                        Map.of("sku-tea", "低糖解腻", "sku-coffee", "¥99元假价")
                    )
                )
            ),
            "兜底文案",
            quotes,
            avail,
            List.of(tea, coffee),
            null,
            2000L,
            citations,
            false,
            false,
            metadata
        );

        // 1. 内联实体芯片服务端校验：授权 SKU/Citation 保留芯片格式，幻觉 SKU 与未授权文档降级为纯文本。
        MessageBlockVO md = blocks.stream().filter(MessageBlockVO::isMarkdown).findFirst().orElseThrow();
        assertTrue(md.text().contains("[[sku:sku-tea|无糖乌龙茶]]"));
        assertTrue(md.text().contains("[[cite:doc-pub|自提规则]]"));
        assertFalse(md.text().contains("[[sku:sku-fake"));
        assertFalse(md.text().contains("[[cite:doc-secret"));
        assertTrue(md.text().contains("幻觉奶茶"));
        assertTrue(md.text().contains("内部秘籍"));

        // 2. compare_matrix 注入 merchantName/categoryCode/categoryName/badge/stockText/attributes 与合法 winnerSkuId。
        MessageBlockVO compare = blocks
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_COMPARE_MATRIX.equals(b.component()))
            .findFirst()
            .orElseThrow();
        assertEquals("sku-tea", compare.props().get("winnerSkuId"));
        List<Map<String, Object>> compareItems = (List<Map<String, Object>>) compare.props().get("items");
        assertEquals(2, compareItems.size());
        Map<String, Object> teaRow = compareItems.get(0);
        Map<String, Object> coffeeRow = compareItems.get(1);
        assertEquals("东区校园超市", teaRow.get("merchantName"));
        assertEquals("food", teaRow.get("categoryCode"));
        assertEquals("食品饮料", teaRow.get("categoryName"));
        assertEquals("现货充足", teaRow.get("stockText"));
        assertEquals("零糖解腻推荐超长", teaRow.get("badge"), "badge 必须剥离货币价格并收敛到 <= 8 字");
        Map<String, String> teaAttrs = (Map<String, String>) teaRow.get("attributes");
        assertEquals("¥4.50", teaAttrs.get("单价"));
        assertEquals("500ml", teaAttrs.get("规格"));
        assertEquals("东区校园超市", teaAttrs.get("门店"));
        assertEquals("现货充足", teaAttrs.get("余量"));

        assertEquals("图书馆咖啡角", coffeeRow.get("merchantName"));
        assertEquals("drink", coffeeRow.get("categoryCode"));
        assertEquals("现磨饮品", coffeeRow.get("categoryName"));
        assertEquals("仅剩 4 件", coffeeRow.get("stockText"));
        assertEquals("校内现货", coffeeRow.get("badge"), "跨店商品含 XSS 的 badge 必须回退到安全确定性兜底标签（非误标同店现货）");
        Map<String, String> coffeeAttrs = (Map<String, String>) coffeeRow.get("attributes");
        assertEquals("¥8.50", coffeeAttrs.get("单价"));
        assertEquals("仅剩 4 件", coffeeAttrs.get("余量"));

        // 3. 幻觉 winnerSkuId 不得透出。
        Optional<MessageBlockVO> badWinnerCompare = GenUiBlockHydrator.hydrateDraftUiBlock(
            "blk-cmp-bad",
            GenUiBlockHydrator.COMP_COMPARE_MATRIX,
            Map.of("skuIds", List.of("sku-tea", "sku-coffee"), "winnerSkuId", "sku-hallucinated"),
            quotes,
            avail,
            List.of(tea, coffee),
            2000L,
            List.of(),
            null,
            false,
            false,
            metadata
        );
        assertTrue(badWinnerCompare.isPresent());
        assertNull(badWinnerCompare.get().props().get("winnerSkuId"), "不在水合条目中的 winnerSkuId 必须被丢弃");

        // 4. proposal_cards 与 bindCommittedProposal 保留权威元数据与净化后的 badge。
        Instant now = Instant.parse("2026-12-13T10:00:00Z");
        ProposalVO committed = cn.bugstack.ai.domain.shoppingai.model.aggregate.ProposalAggregate.create(
            "buyer-1",
            "conv-rich",
            List.of(tea, coffee),
            now.plusSeconds(600),
            now
        );
        List<MessageBlockVO> bound = GenUiBlockHydrator.bindCommittedProposal(blocks, committed);
        MessageBlockVO propCard = bound
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()))
            .findFirst()
            .orElseThrow();
        List<Map<String, Object>> propItems = (List<Map<String, Object>>) propCard.props().get("items");
        assertEquals("东区校园超市", propItems.get(0).get("merchantName"));
        assertEquals("food", propItems.get(0).get("categoryCode"));
        assertEquals("食品饮料", propItems.get(0).get("categoryName"));
        assertEquals("低糖解腻", propItems.get(0).get("badge"));
        assertEquals("现货充足", propItems.get(0).get("stockText"));
        assertEquals("假价", propItems.get(1).get("badge"), "proposal_cards badge 也必须剥离模型伪造价格");
        assertEquals("仅剩 4 件", propItems.get(1).get("stockText"));
    }

    @Test
    @SuppressWarnings("unchecked")
    void streamEndpointForwardsSafeFactualStageTelemetryAndBidirectionalUiState() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        servers.add(server);
        AtomicReference<String> recallRequestBody = new AtomicReference<>("");
        AtomicReference<String> streamRequestBody = new AtomicReference<>("");
        server.createContext("/v1/recall", exchange -> {
            try (exchange) {
                recallRequestBody.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
                byte[] resp = "{\"query\":\"无糖乌龙茶\",\"terms\":[\"乌龙茶\"]}".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                exchange.sendResponseHeaders(200, resp.length);
                try (OutputStream out = exchange.getResponseBody()) {
                    out.write(resp);
                }
            }
        });
        String sse =
            "event: started\ndata: {\"mode\":\"UPSTREAM_STREAMING_JSON\"}\n\n" +
            "event: stage\ndata: {\"stage\":\"ranking\",\"detail\":\"正在综合性价比排序候选商品\",\"candidateCount\":2,\"merchantCount\":1}\n\n" +
            "event: stage\ndata: {\"stage\":\"generating\",\"detail\":\"SELECT * FROM iam_user http://127.0.0.1:8100\",\"candidateCount\":2}\n\n" +
            "event: stage\ndata: {\"stage\":\"evil_stage\",\"detail\":\"不应透出\"}\n\n" +
            "event: completed\ndata: {\"answer\":\"为您挑选了东区校园超市的无糖乌龙茶。\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
            "\"rewrittenQuery\":\"无糖乌龙茶\",\"warning\":\"\",\"citations\":[],\"recommendations\":[{\"skuId\":\"sku-tea\",\"quantity\":1,\"reason\":\"清爽\"}]," +
            "\"blocks\":[{\"id\":\"blk-md-0\",\"kind\":\"markdown\",\"text\":\"为您挑选了 [[sku:sku-tea|无糖乌龙茶]]。\",\"status\":\"done\"}],\"latencyMs\":12}\n\n";
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                streamRequestBody.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
                byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                exchange.sendResponseHeaders(200, bytes.length);
                try (OutputStream out = exchange.getResponseBody()) {
                    out.write(bytes);
                }
            }
        });
        server.start();

        AiGatewayService gateway = new AiGatewayService();
        ReflectionTestUtils.setField(gateway, "resources", new AiResourceRepository(new DefaultListableBeanFactory().getBeanProvider(RedisClients.class), 4));
        ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:" + server.getAddress().getPort());
        ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "mapper", new ObjectMapper());
        AiEnginePort port = new AiEnginePort();
        ReflectionTestUtils.setField(port, "gateway", gateway);

        var conversations = mock(IConversationService.class);
        var proposals = mock(IProposalService.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        var turns = mock(IConversationTurnCase.class);
        var merchants = mock(IMerchantService.class);
        Clock fixedClock = Clock.fixed(Instant.parse("2026-12-13T10:00:00Z"), ZoneOffset.UTC);

        when(conversations.beginTurn(eq("buyer-1"), isNull(), anyString())).thenReturn(new ConversationTurnVO("conv-stage", "buyer-1", "tok-stage"));
        when(conversations.turnStatus("buyer-1", "conv-stage")).thenReturn(new ConversationTurnStatusVO("conv-stage", "RUNNING", null));
        when(conversations.messages("buyer-1", "conv-stage", 12)).thenReturn(List.of());
        when(proposals.proposals("buyer-1", "conv-stage")).thenReturn(List.of());
        when(knowledge.readableScope("buyer-1")).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of(new ProductCandidateSnapshot("p-tea", List.of("sku-tea"))));
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(List.of("sku-tea"))).thenReturn(
            List.of(new SkuOfferVO("sku-tea", "p-tea", "m-1", "s-1", "无糖乌龙茶", "500ml", 450L, 1L, "PUBLISHED", "ACTIVE", "", "清爽", "food"))
        );
        when(catalog.categories()).thenReturn(List.of(new CategoryVO("food", "食品饮料", true)));
        when(inventory.stocks(List.of("sku-tea"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-tea", 12, 0, 1)));
        when(merchants.findAll(List.of("m-1"))).thenReturn(
            List.of(new MerchantVO("m-1", "app-1", "东区校园超市", "食品", "ACTIVE", "s-1", "东区一楼自提点", "宿舍楼下", "", "", ""))
        );
        when(turns.supportsMessageBlocks()).thenReturn(true);
        when(turns.complete(any(), anyString(), anyString(), anyList(), anyList(), anyList(), any(), anyString())).thenAnswer(inv ->
            cn.bugstack.ai.domain.shoppingai.model.aggregate.ProposalAggregate.create(
                "buyer-1",
                "conv-stage",
                inv.getArgument(3),
                fixedClock.instant().plusSeconds(600),
                fixedClock.instant()
            )
        );

        ShoppingAiCaseImpl aiCase = new ShoppingAiCaseImpl(
            conversations,
            proposals,
            port,
            knowledge,
            catalog,
            inventory,
            accounts,
            fixedClock,
            turns,
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", "")
        );
        ReflectionTestUtils.setField(aiCase, "merchants", merchants);

        List<Map<String, Object>> capturedStageEvents = new java.util.concurrent.CopyOnWriteArrayList<>();
        java.util.concurrent.CountDownLatch completedLatch = new java.util.concurrent.CountDownLatch(1);
        AiStreamEndpoint endpoint = new AiStreamEndpoint(aiCase, 2, 4, 2) {
            @Override
            protected org.springframework.web.servlet.mvc.method.annotation.SseEmitter createEmitter(long timeoutMs) {
                return new org.springframework.web.servlet.mvc.method.annotation.SseEmitter(timeoutMs) {
                    @Override
                    public void send(SseEventBuilder builder) {
                        var chunks = builder.build();
                        String eventName = null;
                        Object dataObj = null;
                        for (var part : chunks) {
                            Object d = part.getData();
                            if (d instanceof String s) {
                                for (String line : s.split("\n")) {
                                    if (line.startsWith("event:")) {
                                        eventName = line.substring("event:".length()).trim();
                                    }
                                }
                            } else if (d instanceof Map<?, ?> map) {
                                dataObj = map;
                            }
                        }
                        if ("stage".equals(eventName) && dataObj instanceof Map<?, ?> env && env.get("data") instanceof Map<?, ?> stageData) {
                            capturedStageEvents.add((Map<String, Object>) stageData);
                        }
                        if ("completed".equals(eventName) || "failed".equals(eventName)) {
                            completedLatch.countDown();
                        }
                    }

                    @Override
                    public void complete() {
                        completedLatch.countDown();
                    }
                };
            }
        };
        endpoints.add(endpoint);
        endpoint.start();

        ChatRequestDTO req = new ChatRequestDTO();
        req.setQuestion("帮我对比无糖茶");
        req.setUiState(UiStateDTO.builder().selectedSkuIds(List.of("sku-tea")).itemQuantities(Map.of("sku-tea", 2)).activeCanvasTab("compare").build());
        endpoint.stream(req, () -> "buyer-1");
        assertTrue(completedLatch.await(5, java.util.concurrent.TimeUnit.SECONDS), "SSE 流应在超时前完成");

        // 1. 双向 uiState 准确透传至 Python /v1/recall 与 /v1/query/stream（camelCase）。
        ObjectMapper json = new ObjectMapper();
        var recallJson = json.readTree(recallRequestBody.get());
        assertEquals("compare", recallJson.path("uiState").path("activeCanvasTab").asText());
        assertEquals("sku-tea", recallJson.path("uiState").path("selectedSkuIds").get(0).asText());
        assertEquals(2, recallJson.path("uiState").path("itemQuantities").path("sku-tea").asInt());

        var queryJson = json.readTree(streamRequestBody.get());
        assertEquals("compare", queryJson.path("uiState").path("activeCanvasTab").asText());
        assertEquals("sku-tea", queryJson.path("uiState").path("selectedSkuIds").get(0).asText());
        assertEquals(2, queryJson.path("uiState").path("itemQuantities").path("sku-tea").asInt());

        // 2. 事实 stage 遥测包含 Java recall/verifying 与 Python ranking 阶段，恶意 detail 被剥离，未知阶段被拦截。
        assertTrue(
            capturedStageEvents.stream().anyMatch(m -> "recall".equals(m.get("stage")) && Integer.valueOf(1).equals(m.get("candidateCount"))),
            "Java recall 阶段应透传 candidateCount 与 merchantCount"
        );
        assertTrue(
            capturedStageEvents
                .stream()
                .anyMatch(
                    m ->
                        "ranking".equals(m.get("stage")) &&
                        "正在综合性价比排序候选商品".equals(m.get("detail")) &&
                        Integer.valueOf(2).equals(m.get("candidateCount")) &&
                        Integer.valueOf(1).equals(m.get("merchantCount"))
                ),
            "Python 合法 stage 遥测事件应完整透传"
        );
        assertTrue(
            capturedStageEvents.stream().anyMatch(m -> "verifying".equals(m.get("stage")) && String.valueOf(m.get("detail")).contains("营业门店")),
            "Java verifying 阶段应透传门店核验提示"
        );
        assertTrue(capturedStageEvents.stream().noneMatch(m -> "evil_stage".equals(m.get("stage"))), "非白名单 stage 名称必须被拦截");
        assertTrue(
            capturedStageEvents
                .stream()
                .noneMatch(m -> String.valueOf(m.get("detail")).contains("SELECT") || String.valueOf(m.get("detail")).contains("127.0.0.1")),
            "含 SQL 或内网 URL 的 stage detail 必须被剥离"
        );
        // 确认省略 null 可选字段（无 null value 键）。
        for (Map<String, Object> stageData : capturedStageEvents) {
            assertFalse(stageData.containsValue(null), "event: stage 必须省略为 null 的可选字段: " + stageData);
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void crossPropagatesCompareMatrixBadgesToProposalCardsAndReconcilesConfirmedSubsetAndQuantities() {
        ProposalItemVO tea = new ProposalItemVO("sku-tea", "m-1", "无糖乌龙茶", "500ml", 450L, 3L, 1, "/img/tea.png", "p-tea", "清爽解腻", 15L);
        ProposalItemVO coffee = new ProposalItemVO("sku-coffee", "m-2", "冰美式咖啡", "350ml", 850L, 2L, 1, "/img/coffee.png", "p-coffee", "提神醒脑", 8L);
        ProposalItemVO cake = new ProposalItemVO("sku-cake", "m-1", "半熟芝士蛋糕", "90g", 650L, 1L, 1, "/img/cake.png", "p-cake", "绵密微甜", 6L);
        Map<String, ProposalItemVO> quotes = Map.of("sku-tea", tea, "sku-coffee", coffee, "sku-cake", cake);
        Map<String, Long> avail = Map.of("sku-tea", 15L, "sku-coffee", 8L, "sku-cake", 6L);
        GenUiBlockHydrator.AuthorityMetadata metadata = new GenUiBlockHydrator.AuthorityMetadata(
            Map.of("m-1", "东区校园超市", "m-2", "图书馆咖啡角"),
            Map.of("sku-tea", "food", "sku-coffee", "drink", "sku-cake", "food"),
            Map.of("food", "食品饮料", "drink", "现磨饮品")
        );

        // 1. compare_matrix 提供 badgeBySku（仅覆盖 2 款，省略 sku-cake），proposal_cards 未提供 badgeBySku：
        //    终态水合必须将 compare_matrix 的 badge 交叉同步到 proposal_cards，并对遗漏的 sku-cake 补齐非空确定性兜底标签。
        List<MessageBlockVO> authorityBlocks = GenUiBlockHydrator.buildFinalAuthorityBlocks(
            List.of(
                MessageBlockVO.markdown("blk-md-0", "为你对比并搭配下午茶三件套。"),
                MessageBlockVO.ui(
                    "blk-ui-compare",
                    GenUiBlockHydrator.COMP_COMPARE_MATRIX,
                    Map.of(
                        "title",
                        "下午茶参数对比",
                        "skuIds",
                        List.of("sku-tea", "sku-coffee", "sku-cake"),
                        "badgeBySku",
                        Map.of("sku-tea", "综合最优", "sku-coffee", "提神担当")
                    )
                ),
                MessageBlockVO.ui(
                    "blk-ui-prop",
                    GenUiBlockHydrator.COMP_PROPOSAL_CARDS,
                    Map.of("title", "下午茶推荐方案", "skuIds", List.of("sku-tea", "sku-coffee", "sku-cake"))
                )
            ),
            "为你对比并搭配下午茶三件套。",
            quotes,
            avail,
            List.of(tea, coffee, cake),
            null,
            2500L,
            List.of(),
            false,
            false,
            metadata
        );

        MessageBlockVO proposalBlock = authorityBlocks
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()))
            .findFirst()
            .orElseThrow();
        List<Map<String, Object>> proposalItems = (List<Map<String, Object>>) proposalBlock.props().get("items");
        assertEquals(3, proposalItems.size());
        assertEquals("综合最优", proposalItems.get(0).get("badge"), "compare_matrix 的权衡徽章必须传播到 proposal_cards");
        assertEquals("提神担当", proposalItems.get(1).get("badge"), "compare_matrix 的权衡徽章必须传播到 proposal_cards");
        assertEquals("校内现货", proposalItems.get(2).get("badge"), "跨店组合中 LLM 未提供 badge 的 SKU 必须回退到确定性非空权衡标签（非误标同店现货）");

        // 反向验证：proposal_cards 提供 badgeBySku 而 compare_matrix 未提供，且最低价单品未提供 badge 时回退“性价比优选”
        List<MessageBlockVO> reverseBlocks = GenUiBlockHydrator.buildFinalAuthorityBlocks(
            List.of(
                MessageBlockVO.ui(
                    "blk-ui-prop-2",
                    GenUiBlockHydrator.COMP_PROPOSAL_CARDS,
                    Map.of("skuIds", List.of("sku-tea", "sku-coffee"), "badgeBySku", Map.of("sku-coffee", "换口味"))
                ),
                MessageBlockVO.ui("blk-ui-cmp-2", GenUiBlockHydrator.COMP_COMPARE_MATRIX, Map.of("skuIds", List.of("sku-tea", "sku-coffee")))
            ),
            "两款饮品对比。",
            quotes,
            avail,
            List.of(tea, coffee),
            null,
            2000L,
            List.of(),
            false,
            false,
            metadata
        );
        MessageBlockVO reverseCompare = reverseBlocks
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_COMPARE_MATRIX.equals(b.component()))
            .findFirst()
            .orElseThrow();
        List<Map<String, Object>> reverseCompareItems = (List<Map<String, Object>>) reverseCompare.props().get("items");
        assertEquals("性价比优选", reverseCompareItems.get(0).get("badge"), "最低价且省略 badge 的 SKU 应回退到性价比优选");
        assertEquals("换口味", reverseCompareItems.get(1).get("badge"), "proposal_cards 的 badge 同样反向同步至 compare_matrix");

        // 2. bindCommittedProposal 完整保留交叉传播后的 badge，且确认部分 SKU + 调整数量后 reconcileProposalBlocks 精确反映已确认明细与总价
        Instant now = Instant.parse("2026-12-13T12:00:00Z");
        ProposalVO pending = cn.bugstack.ai.domain.shoppingai.model.aggregate.ProposalAggregate.create(
            "buyer-1",
            "conv-badge-hist",
            List.of(tea, coffee, cake),
            now.plusSeconds(600),
            now
        );
        List<MessageBlockVO> committedBlocks = GenUiBlockHydrator.bindCommittedProposal(authorityBlocks, pending);
        MessageBlockVO boundCard = committedBlocks
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()))
            .findFirst()
            .orElseThrow();
        List<Map<String, Object>> boundItems = (List<Map<String, Object>>) boundCard.props().get("items");
        assertEquals("综合最优", boundItems.get(0).get("badge"));
        assertEquals("提神担当", boundItems.get(1).get("badge"));
        assertEquals("校内现货", boundItems.get(2).get("badge"));

        // 买家取消勾选 sku-cake，并将 sku-tea 数量改为 2 后确认加购
        var aggregate = new cn.bugstack.ai.domain.shoppingai.model.aggregate.ProposalAggregate(pending);
        assertTrue(aggregate.confirm("buyer-1", List.of("sku-coffee", "sku-tea"), Map.of("sku-tea", 2, "sku-coffee", 1), now));
        ProposalVO confirmedInDb = new ProposalVO(
            pending.id(),
            pending.userId(),
            pending.conversationId(),
            aggregate.getStatus(),
            pending.items(),
            aggregate.getSelectionHash(),
            pending.expiresAt()
        );

        List<MessageBlockVO> reconciledBlocks = GenUiBlockHydrator.reconcileProposalBlocks(
            committedBlocks,
            Map.of(confirmedInDb.id(), confirmedInDb),
            now.plusSeconds(30)
        );
        MessageBlockVO reconciledCard = reconciledBlocks
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()))
            .findFirst()
            .orElseThrow();
        assertEquals("CONFIRMED", reconciledCard.props().get("proposalStatus"));
        assertEquals(List.of("sku-tea", "sku-coffee"), reconciledCard.props().get("confirmedSkuIds"));
        assertEquals(2, reconciledCard.props().get("itemCount"));
        assertEquals(450L * 2 + 850L, reconciledCard.props().get("totalCent"), "历史重载 totalCent 必须精确等于已确认 SKU 与确认数量之和");
        List<Map<String, Object>> reconciledItems = (List<Map<String, Object>>) reconciledCard.props().get("items");
        assertEquals(2, reconciledItems.size(), "未勾选的 sku-cake 不得在 CONFIRMED 历史摘要中继续展示为已加购");
        assertEquals("sku-tea", reconciledItems.get(0).get("skuId"));
        assertEquals(2, reconciledItems.get(0).get("quantity"));
        assertEquals("综合最优", reconciledItems.get(0).get("badge"));
        assertEquals("sku-coffee", reconciledItems.get(1).get("skuId"));
        assertEquals(1, reconciledItems.get(1).get("quantity"));
        assertEquals("提神担当", reconciledItems.get(1).get("badge"));

        MessageBlockVO reconciledBudget = reconciledBlocks
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_BUDGET_METER.equals(b.component()))
            .findFirst()
            .orElseThrow();
        assertEquals(1750L, reconciledBudget.props().get("selectedCent"));
        assertEquals(750L, reconciledBudget.props().get("remainingCent"));
    }

    @Test
    @SuppressWarnings("unchecked")
    void streamEndpointDeduplicatesOuterGeneratingAndOrdersPythonStageEventsMonotonically() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        servers.add(server);
        server.createContext("/v1/recall", exchange -> {
            try (exchange) {
                byte[] resp = "{\"query\":\"无糖乌龙茶\",\"terms\":[\"乌龙茶\"]}".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                exchange.sendResponseHeaders(200, resp.length);
                try (OutputStream out = exchange.getResponseBody()) {
                    out.write(resp);
                }
            }
        });
        // 模拟真实 Python SSE 依次输出内部 recall -> verifying -> generating（以及重复 generating）
        String sse =
            "event: started\ndata: {\"mode\":\"UPSTREAM_STREAMING_JSON\"}\n\n" +
            "event: stage\ndata: {\"stage\":\"recall\",\"detail\":\"正在理解需求与预算约束\",\"candidateCount\":1,\"merchantCount\":1}\n\n" +
            "event: stage\ndata: {\"stage\":\"verifying\",\"detail\":\"正在核验 1 家营业门店实时报价\",\"candidateCount\":1,\"merchantCount\":1}\n\n" +
            "event: stage\ndata: {\"stage\":\"generating\",\"detail\":\"正在生成可交互搭配方案\",\"candidateCount\":1,\"merchantCount\":1}\n\n" +
            "event: stage\ndata: {\"stage\":\"generating\",\"detail\":\"重复阶段应去重\",\"candidateCount\":1,\"merchantCount\":1}\n\n" +
            "event: completed\ndata: {\"answer\":\"为您挑选了东区校园超市的无糖乌龙茶。\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
            "\"rewrittenQuery\":\"无糖乌龙茶\",\"warning\":\"\",\"citations\":[],\"recommendations\":[{\"skuId\":\"sku-tea\",\"quantity\":1,\"reason\":\"清爽\"}]," +
            "\"blocks\":[{\"id\":\"blk-md-0\",\"kind\":\"markdown\",\"text\":\"为您挑选了 [[sku:sku-tea|无糖乌龙茶]]。\",\"status\":\"done\"}],\"latencyMs\":10}\n\n";
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                byte[] bytes = sse.getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                exchange.sendResponseHeaders(200, bytes.length);
                try (OutputStream out = exchange.getResponseBody()) {
                    out.write(bytes);
                }
            }
        });
        server.start();

        AiGatewayService gateway = new AiGatewayService();
        ReflectionTestUtils.setField(gateway, "resources", new AiResourceRepository(new DefaultListableBeanFactory().getBeanProvider(RedisClients.class), 4));
        ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:" + server.getAddress().getPort());
        ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "mapper", new ObjectMapper());
        AiEnginePort port = new AiEnginePort();
        ReflectionTestUtils.setField(port, "gateway", gateway);

        var conversations = mock(IConversationService.class);
        var proposals = mock(IProposalService.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        var turns = mock(IConversationTurnCase.class);
        Clock fixedClock = Clock.fixed(Instant.parse("2026-12-13T11:00:00Z"), ZoneOffset.UTC);

        when(conversations.beginTurn(eq("buyer-1"), isNull(), anyString())).thenReturn(new ConversationTurnVO("conv-mono", "buyer-1", "tok-mono"));
        when(conversations.turnStatus("buyer-1", "conv-mono")).thenReturn(new ConversationTurnStatusVO("conv-mono", "RUNNING", null));
        when(conversations.messages("buyer-1", "conv-mono", 12)).thenReturn(List.of());
        when(proposals.proposals("buyer-1", "conv-mono")).thenReturn(List.of());
        when(knowledge.readableScope("buyer-1")).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of(new ProductCandidateSnapshot("p-tea", List.of("sku-tea"))));
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(List.of("sku-tea"))).thenReturn(
            List.of(new SkuOfferVO("sku-tea", "p-tea", "m-1", "s-1", "无糖乌龙茶", "500ml", 450L, 1L, "PUBLISHED", "ACTIVE", "", "清爽", "food"))
        );
        when(inventory.stocks(List.of("sku-tea"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-tea", 12, 0, 1)));
        when(turns.supportsMessageBlocks()).thenReturn(true);
        when(turns.complete(any(), anyString(), anyString(), anyList(), anyList(), anyList(), any(), anyString())).thenAnswer(inv ->
            cn.bugstack.ai.domain.shoppingai.model.aggregate.ProposalAggregate.create(
                "buyer-1",
                "conv-mono",
                inv.getArgument(3),
                fixedClock.instant().plusSeconds(600),
                fixedClock.instant()
            )
        );

        ShoppingAiCaseImpl aiCase = new ShoppingAiCaseImpl(
            conversations,
            proposals,
            port,
            knowledge,
            catalog,
            inventory,
            accounts,
            fixedClock,
            turns,
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", "")
        );

        List<Map<String, Object>> capturedStageEvents = new java.util.concurrent.CopyOnWriteArrayList<>();
        java.util.concurrent.CountDownLatch completedLatch = new java.util.concurrent.CountDownLatch(1);
        AiStreamEndpoint endpoint = new AiStreamEndpoint(aiCase, 2, 4, 2) {
            @Override
            protected org.springframework.web.servlet.mvc.method.annotation.SseEmitter createEmitter(long timeoutMs) {
                return new org.springframework.web.servlet.mvc.method.annotation.SseEmitter(timeoutMs) {
                    @Override
                    public void send(SseEventBuilder builder) {
                        var chunks = builder.build();
                        String eventName = null;
                        Object dataObj = null;
                        for (var part : chunks) {
                            Object d = part.getData();
                            if (d instanceof String s) {
                                for (String line : s.split("\n")) {
                                    if (line.startsWith("event:")) eventName = line.substring("event:".length()).trim();
                                }
                            } else if (d instanceof Map<?, ?> map) {
                                dataObj = map;
                            }
                        }
                        if ("stage".equals(eventName) && dataObj instanceof Map<?, ?> env && env.get("data") instanceof Map<?, ?> stageData) {
                            capturedStageEvents.add((Map<String, Object>) stageData);
                        }
                        if ("completed".equals(eventName) || "failed".equals(eventName)) {
                            completedLatch.countDown();
                        }
                    }

                    @Override
                    public void complete() {
                        completedLatch.countDown();
                    }
                };
            }
        };
        endpoints.add(endpoint);
        endpoint.start();

        ChatRequestDTO req = new ChatRequestDTO();
        req.setQuestion("推荐无糖茶");
        endpoint.stream(req, () -> "buyer-1");
        assertTrue(completedLatch.await(5, java.util.concurrent.TimeUnit.SECONDS));

        List<String> stageSequence = capturedStageEvents
            .stream()
            .map(m -> String.valueOf(m.get("stage")))
            .toList();
        assertEquals(
            List.of("recall", "verifying", "generating"),
            stageSequence,
            "SSE stage 序列必须严格单调无重复，不得出现外层提前 generating 或重复 recall/verifying: " + capturedStageEvents
        );
        assertEquals("已召回 1 款校内现货", capturedStageEvents.get(0).get("detail"));
    }

    @Test
    @SuppressWarnings("unchecked")
    void hydrateCompareMatrixAlwaysPopulatesCleanCompareAttributesAndNonBlankFields() {
        ProposalItemVO sparseItem = new ProposalItemVO("sku-sparse", "m-unknown", "校园定制保温杯", "   ", 2990L, 1, 1, "", "p-cup", "便携保温", 2L);
        ProposalItemVO richItem = new ProposalItemVO("sku-rich", "m-east", "冰镇无糖乌龙茶", "500ml", 450L, 1, 1, "", "p-tea", "清爽零糖", 18L);
        Map<String, ProposalItemVO> quotes = Map.of("sku-sparse", sparseItem, "sku-rich", richItem);
        Map<String, Long> avail = Map.of("sku-sparse", 2L, "sku-rich", 18L);
        GenUiBlockHydrator.AuthorityMetadata meta = new GenUiBlockHydrator.AuthorityMetadata(
            Map.of("m-east", "东区便利店"),
            Map.of("sku-rich", "drink"),
            Map.of("drink", "冰饮茶水")
        );

        Optional<MessageBlockVO> blockOpt = GenUiBlockHydrator.hydrateDraftUiBlock(
            "blk-cmp-enrich",
            GenUiBlockHydrator.COMP_COMPARE_MATRIX,
            Map.of("skuIds", List.of("sku-sparse", "sku-rich"), "badgeBySku", Map.of("sku-rich", "¥4.5 零糖解腻")),
            quotes,
            avail,
            List.of(sparseItem, richItem),
            4000L,
            List.of(),
            null,
            false,
            false,
            meta
        );
        assertTrue(blockOpt.isPresent());
        MessageBlockVO block = blockOpt.get();
        List<String> dims = (List<String>) block.props().get("dimensions");
        assertTrue(dims.containsAll(List.of("单价", "规格", "品类", "门店", "余量")));
        List<Map<String, Object>> items = (List<Map<String, Object>>) block.props().get("items");
        assertEquals(2, items.size());

        Map<String, Object> sparseRow = items.get(0);
        assertEquals("标准规格", sparseRow.get("spec"));
        assertEquals("校内自提点", sparseRow.get("merchantName"));
        assertEquals("校内优选", sparseRow.get("categoryName"));
        assertEquals("仅剩 2 件", sparseRow.get("stockText"));
        assertFalse(String.valueOf(sparseRow.get("badge")).isBlank());
        Map<String, String> sparseAttrs = (Map<String, String>) sparseRow.get("attributes");
        assertEquals("标准规格", sparseAttrs.get("规格"));
        assertEquals("校内优选", sparseAttrs.get("品类"));
        assertEquals("校内自提点", sparseAttrs.get("门店"));
        assertEquals("仅剩 2 件", sparseAttrs.get("余量"));

        Map<String, Object> richRow = items.get(1);
        assertEquals("500ml", richRow.get("spec"));
        assertEquals("东区便利店", richRow.get("merchantName"));
        assertEquals("冰饮茶水", richRow.get("categoryName"));
        assertEquals("现货充足", richRow.get("stockText"));
        assertEquals("零糖解腻", richRow.get("badge"));
        Map<String, String> richAttrs = (Map<String, String>) richRow.get("attributes");
        assertEquals("冰饮茶水", richAttrs.get("品类"));
        assertEquals("零糖解腻", richAttrs.get("标签"));
    }

    @Test
    void fastSseCancelAndClientDisconnectAbortSlowTtftUpstreamAndReleaseLease() throws Exception {
        java.util.concurrent.CountDownLatch upstreamEntered = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.CountDownLatch upstreamRelease = new java.util.concurrent.CountDownLatch(1);
        HttpServer slowServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        servers.add(slowServer);
        slowServer.createContext("/v1/recall", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                byte[] resp = "{\"query\":\"无糖饮料\",\"terms\":[\"无糖\"]}".getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                exchange.sendResponseHeaders(200, resp.length);
                try (OutputStream out = exchange.getResponseBody()) {
                    out.write(resp);
                }
            }
        });
        slowServer.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                upstreamEntered.countDown();
                // 模拟慢 TTFT：长时间不回写响应头与正文，验证客户端断连与 cancelTurn 能快速中断并释放租约。
                upstreamRelease.await(15, java.util.concurrent.TimeUnit.SECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        });
        slowServer.setExecutor(java.util.concurrent.Executors.newCachedThreadPool());
        slowServer.start();

        try {
            String baseUrl = "http://127.0.0.1:" + slowServer.getAddress().getPort();
            AiGatewayService gateway = createGateway(baseUrl);
            AiEnginePort port = new AiEnginePort();
            ReflectionTestUtils.setField(port, "gateway", gateway);

            // 场景 1：AiStreamEndpoint 客户端断连（onError -> clientGone）快速中断慢 TTFT 并释放 turn_token 租约。
            IConversationService conversations = mock(IConversationService.class);
            IProposalService proposals = mock(IProposalService.class);
            IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
            ICatalogService catalog = mock(ICatalogService.class);
            IInventoryService inventory = mock(IInventoryService.class);
            IUserAccountService accounts = mock(IUserAccountService.class);
            IConversationTurnCase turns = mock(IConversationTurnCase.class);
            Clock fixedClock = Clock.fixed(Instant.parse("2026-12-14T01:00:00Z"), ZoneOffset.UTC);

            ConversationTurnVO disconnectTurn = new ConversationTurnVO("conv-fast-disc", "buyer-1", "tok-fast-disc");
            java.util.concurrent.CountDownLatch disconnectLeaseReleased = new java.util.concurrent.CountDownLatch(1);
            when(conversations.beginTurn(eq("buyer-1"), eq("conv-fast-disc"), anyString())).thenReturn(disconnectTurn);
            when(conversations.messages("buyer-1", "conv-fast-disc", 12)).thenReturn(List.of());
            when(conversations.turnStatus("buyer-1", "conv-fast-disc")).thenReturn(new ConversationTurnStatusVO("conv-fast-disc", "RUNNING", null));
            doAnswer(inv -> {
                disconnectLeaseReleased.countDown();
                return null;
            })
                .when(conversations)
                .releaseTurn(disconnectTurn);
            when(knowledge.readableScope("buyer-1")).thenReturn(List.of());
            when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of());
            when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
            when(catalog.saleOffers(anyList())).thenReturn(List.of());
            when(catalog.availableOffers(anyList())).thenReturn(List.of());
            when(inventory.stocks(anyList())).thenReturn(List.of());

            ShoppingAiCaseImpl aiCase = new ShoppingAiCaseImpl(
                conversations,
                proposals,
                port,
                knowledge,
                catalog,
                inventory,
                accounts,
                fixedClock,
                turns,
                mock(IProposalConfirmationCase.class),
                new KnowledgeEgressPolicy("", "")
            );

            java.util.concurrent.atomic.AtomicReference<java.util.function.Consumer<Throwable>> onErrorHook =
                new java.util.concurrent.atomic.AtomicReference<>();
            AiStreamEndpoint endpoint = new AiStreamEndpoint(aiCase, 2, 4, 2) {
                @Override
                protected org.springframework.web.servlet.mvc.method.annotation.SseEmitter createEmitter(long timeoutMs) {
                    return new org.springframework.web.servlet.mvc.method.annotation.SseEmitter(timeoutMs) {
                        @Override
                        public void onError(java.util.function.Consumer<Throwable> callback) {
                            onErrorHook.set(callback);
                        }

                        @Override
                        public void send(SseEventBuilder builder) {}

                        @Override
                        public void complete() {}
                    };
                }
            };
            endpoints.add(endpoint);
            endpoint.start();

            ChatRequestDTO req = new ChatRequestDTO("conv-fast-disc", "推荐无糖饮料");
            endpoint.stream(req, () -> "buyer-1");
            assertTrue(upstreamEntered.await(5, java.util.concurrent.TimeUnit.SECONDS), "应已进入上游慢 TTFT 请求");
            long cancelStart = System.nanoTime();
            assertNotNull(onErrorHook.get());
            onErrorHook.get().accept(new java.io.IOException("client disconnected"));
            assertTrue(disconnectLeaseReleased.await(2, java.util.concurrent.TimeUnit.SECONDS), "客户端断连后必须在 2 秒内中止慢 TTFT 并释放租约");
            long elapsedMs = java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - cancelStart);
            assertTrue(elapsedMs < 2000L, "客户端断连取消耗时过长: " + elapsedMs + "ms");
            verifyNoInteractions(turns);

            // 场景 2：显式调用 requestTurnCancel 快速中断另一条慢 TTFT 轮次并安全释放租约。
            java.util.concurrent.CountDownLatch cancelTurnEntered = new java.util.concurrent.CountDownLatch(1);
            HttpServer slowServer2 = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            servers.add(slowServer2);
            slowServer2.createContext("/v1/recall", exchange -> {
                try (exchange) {
                    exchange.getRequestBody().readAllBytes();
                    byte[] resp = "{\"query\":\"提神饮品\",\"terms\":[\"提神\"]}".getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                    exchange.sendResponseHeaders(200, resp.length);
                    try (OutputStream out = exchange.getResponseBody()) {
                        out.write(resp);
                    }
                }
            });
            slowServer2.createContext("/v1/query/stream", exchange -> {
                try (exchange) {
                    exchange.getRequestBody().readAllBytes();
                    cancelTurnEntered.countDown();
                    upstreamRelease.await(15, java.util.concurrent.TimeUnit.SECONDS);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            });
            slowServer2.setExecutor(java.util.concurrent.Executors.newCachedThreadPool());
            slowServer2.start();

            AiGatewayService gateway2 = createGateway("http://127.0.0.1:" + slowServer2.getAddress().getPort());
            AiEnginePort port2 = new AiEnginePort();
            ReflectionTestUtils.setField(port2, "gateway", gateway2);

            ConversationTurnVO explicitCancelTurn = new ConversationTurnVO("conv-fast-cancel", "buyer-1", "tok-fast-cancel");
            java.util.concurrent.CountDownLatch explicitLeaseReleased = new java.util.concurrent.CountDownLatch(1);
            java.util.concurrent.atomic.AtomicReference<String> persistedState = new java.util.concurrent.atomic.AtomicReference<>("RUNNING");
            when(conversations.beginTurn(eq("buyer-1"), eq("conv-fast-cancel"), anyString())).thenReturn(explicitCancelTurn);
            when(conversations.messages("buyer-1", "conv-fast-cancel", 12)).thenReturn(List.of());
            when(conversations.turnStatus("buyer-1", "conv-fast-cancel")).thenAnswer(inv ->
                new ConversationTurnStatusVO("conv-fast-cancel", persistedState.get(), null)
            );
            when(conversations.requestTurnCancel("buyer-1", "conv-fast-cancel")).thenAnswer(inv -> {
                persistedState.set("CANCEL_REQUESTED");
                return new ConversationTurnStatusVO("conv-fast-cancel", "CANCEL_REQUESTED", fixedClock.instant());
            });
            doAnswer(inv -> {
                explicitLeaseReleased.countDown();
                return null;
            })
                .when(conversations)
                .releaseTurn(explicitCancelTurn);

            ShoppingAiCaseImpl aiCase2 = new ShoppingAiCaseImpl(
                conversations,
                proposals,
                port2,
                knowledge,
                catalog,
                inventory,
                accounts,
                fixedClock,
                turns,
                mock(IProposalConfirmationCase.class),
                new KnowledgeEgressPolicy("", "")
            );

            java.util.concurrent.atomic.AtomicReference<Throwable> streamError = new java.util.concurrent.atomic.AtomicReference<>();
            Thread runner = new Thread(() -> {
                try {
                    aiCase2.chatStream("buyer-1", "conv-fast-cancel", "推荐提神饮品", id -> {}, s -> {}, d -> {}, b -> {});
                } catch (Throwable t) {
                    streamError.set(t);
                }
            });
            runner.start();
            assertTrue(cancelTurnEntered.await(5, java.util.concurrent.TimeUnit.SECONDS));
            long cancelCallStart = System.nanoTime();
            aiCase2.requestTurnCancel("buyer-1", "conv-fast-cancel");
            assertTrue(explicitLeaseReleased.await(2, java.util.concurrent.TimeUnit.SECONDS), "cancelTurn 后必须在 2 秒内中止慢 TTFT 并释放租约");
            runner.join(2000L);
            assertInstanceOf(cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException.class, streamError.get());
            assertTrue(java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - cancelCallStart) < 2000L);
            verifyNoInteractions(turns);
        } finally {
            upstreamRelease.countDown();
        }
    }

    private static AiGatewayService createGateway(String baseUrl) {
        AiGatewayService gateway = new AiGatewayService();
        ReflectionTestUtils.setField(gateway, "resources", new AiResourceRepository(new DefaultListableBeanFactory().getBeanProvider(RedisClients.class), 4));
        ReflectionTestUtils.setField(gateway, "url", baseUrl);
        ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "mapper", new ObjectMapper());
        return gateway;
    }
}
