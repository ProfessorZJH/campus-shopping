package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.agent.AgentToolContracts.*;
import cn.bugstack.ai.cases.shoppingai.agent.AgentToolGateway;
import cn.bugstack.ai.cases.shoppingai.agent.AgentTurnOrchestrator;
import cn.bugstack.ai.cases.shoppingai.agent.TurnCapabilityTokenService;
import cn.bugstack.ai.cases.shoppingai.impl.ConversationTurnCaseImpl;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogCandidateQuery;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.valobj.*;
import cn.bugstack.ai.domain.shoppingai.service.GenUiBlockHydrator;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.IUserPreferenceMemoryService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.junit.jupiter.api.Test;

/** 验证 AgentTurnOrchestrator SSE v3 事件顺序、真相锁定持久化与真实多轮历史+偏好注入（Task 3.3）。 */
class AgentV5OrchestratorAndSseV3Test {

    @Test
    @SuppressWarnings("unchecked")
    void orchestratesSseV3WithLockedDraftPersistenceAndNoReset() {
        Clock clock = Clock.fixed(Instant.parse("2026-12-24T12:00:00Z"), ZoneOffset.UTC);
        IConversationService conversations = mock(IConversationService.class);
        IConversationTurnCase turns = mock(IConversationTurnCase.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IProposalService proposals = mock(IProposalService.class);
        IUserPreferenceMemoryService memory = mock(IUserPreferenceMemoryService.class);
        IAiEnginePort engine = mock(IAiEnginePort.class);

        TurnCapabilityTokenService tokenSvc = new TurnCapabilityTokenService("0123456789abcdef0123456789abcdef".getBytes(StandardCharsets.UTF_8), clock);
        AgentToolGateway toolGateway = new AgentToolGateway(
            catalog,
            inventory,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            proposals,
            null,
            null,
            "cap-secret",
            "svc-secret",
            clock
        );

        ConversationTurnVO turn = new ConversationTurnVO("c-100", "u-1", "tok-100");
        when(conversations.beginTurn("u-1", "c-100", "20元买无糖茶")).thenReturn(turn);
        when(conversations.turnStatus("u-1", "c-100")).thenReturn(new ConversationTurnStatusVO("c-100", "RUNNING", null));
        when(conversations.isTurnTokenActive("u-1", "c-100", "tok-100")).thenReturn(true);
        when(conversations.messages("u-1", "c-100", 16)).thenReturn(
            List.of(
                new MessageVO("m-1", "c-100", "user", "平时喜欢无糖", clock.instant(), "fp"),
                new MessageVO("m-2", "c-100", "assistant", "好的，会优先挑无糖现货。", clock.instant(), "fp")
            )
        );
        when(knowledge.readableScope("u-1")).thenReturn(List.of());
        when(memory.get("u-1")).thenReturn(
            new UserPreferenceMemoryVO("u-1", List.of("spicy"), List.of("sugar_free"), "东区", 1000L, 2500L, List.of(), 1, clock.instant())
        );

        SkuOfferVO tea1 = new SkuOfferVO("sku-1", "p-1", "m-1", "s-1", "东方树叶", "500ml", 450L, 2L, "PUBLISHED", "ACTIVE", "", "", "drink");
        SkuOfferVO tea2 = new SkuOfferVO("sku-2", "p-2", "m-1", "s-1", "三得利乌龙茶", "500ml", 500L, 4L, "PUBLISHED", "ACTIVE", "", "", "drink");
        when(catalog.availableOffers(anyList())).thenReturn(List.of(tea1, tea2));
        when(inventory.stocks(anyList())).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-1", 10, 0, 1L), new StockVO("m-1", "s-1", "sku-2", 8, 0, 1L)));

        // 模拟 Python Agent Runtime 流式推送 SSE v3 事件并回调 Java ToolGateway 锁定草稿
        when(engine.streamAgentTurn(any(), any(), any())).thenAnswer(inv -> {
            AiAgentTurnModels.AgentTurnRequest req = inv.getArgument(0);
            Consumer<AiAgentStreamEventVO> listener = inv.getArgument(1);
            // 验证传入的真实多轮历史同时包含 user 和 assistant 以及结构化偏好记忆
            assertEquals(2, req.history().size());
            assertEquals("assistant", req.history().get(1).role());
            assertEquals(List.of("spicy"), req.userPreferences().get("dietaryExclusions"));

            TurnCapabilityTokenService.Claims claims = tokenSvc.verify(req.capabilityToken());
            CommitDraftResponse locked = toolGateway.commitRecommendationDraft(
                claims,
                new CommitDraftRequest(
                    "无糖茶双瓶方案",
                    List.of(new DraftItemInput("sku-1", 1, "首选", "0糖经典"), new DraftItemInput("sku-2", 1, "备选", "回甘清爽")),
                    2000L,
                    List.of(),
                    List.of(),
                    "native"
                )
            );
            assertEquals("LOCKED", locked.status());

            listener.accept(new AiAgentStreamEventVO("thought_delta", Map.of("text", "正在核验两款无糖茶实时库存与价格")));
            listener.accept(new AiAgentStreamEventVO("tool_call", Map.of("callId", "c1", "tool", "commit_recommendation_draft", "label", "锁定推荐方案")));
            listener.accept(
                new AiAgentStreamEventVO("tool_result", Map.of("callId", "c1", "tool", "commit_recommendation_draft", "summary", "已锁定 2 款", "status", "ok"))
            );
            listener.accept(new AiAgentStreamEventVO("artifact_locked", Map.of("draftId", locked.draft().draftId(), "artifactType", "recommendation")));
            listener.accept(new AiAgentStreamEventVO("answer_delta", Map.of("text", "首选 [#1] 东方树叶（¥4.50），次选 [#2] 三得利乌龙茶（¥5）。")));

            return new AiAgentTurnModels.AgentTurnResponse(
                "首选 [#1] 东方树叶（¥4.50），次选 [#2] 三得利乌龙茶（¥5）。",
                "AGENT_V5",
                Map.of("draftId", locked.draft().draftId()),
                List.of(Map.of("artifactType", "recommendation", "payload", Map.of("draftId", locked.draft().draftId()))),
                List.of(),
                List.of(),
                "{}",
                "{}",
                null,
                320L
            );
        });

        List<ProposalItemVO> persistedItems = new ArrayList<>();
        when(turns.supportsTurnDiagnostics()).thenReturn(true);
        when(turns.complete(eq(turn), eq("20元买无糖茶"), anyString(), anyList(), anyList(), anyList(), any(), anyString(), any())).thenAnswer(inv -> {
            persistedItems.addAll(inv.getArgument(3));
            return new ProposalVO("prop-1", "u-1", "c-100", "PENDING", List.copyOf(persistedItems), "h", clock.instant().plusSeconds(600));
        });

        AgentTurnOrchestrator orchestrator = new AgentTurnOrchestrator(
            conversations,
            turns,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            engine,
            tokenSvc,
            toolGateway,
            memory,
            clock
        );

        List<String> eventTypes = new ArrayList<>();
        ChatResult result = orchestrator.runTurn("u-1", "c-100", "20元买无糖茶", null, null, ev -> eventTypes.add(ev.type()), (BooleanSupplier) () -> false);

        assertEquals(List.of("thought_delta", "tool_call", "tool_result", "artifact_locked", "answer_delta"), eventTypes);
        assertFalse(eventTypes.contains("reset"));
        assertNotNull(result.proposal());
        assertEquals(2, persistedItems.size());
        assertEquals("sku-1", persistedItems.get(0).skuId());
        assertEquals("sku-2", persistedItems.get(1).skuId());
        assertEquals(450L, persistedItems.get(0).priceCent());
        assertEquals(500L, persistedItems.get(1).priceCent());
    }

    @Test
    @SuppressWarnings("unchecked")
    void scrubsInternalDocTitleEvenWhenSplitAcrossMultipleSseDeltaChunks() {
        Clock clock = Clock.fixed(Instant.parse("2026-12-24T12:00:00Z"), ZoneOffset.UTC);
        IConversationService conversations = mock(IConversationService.class);
        IConversationTurnCase turns = mock(IConversationTurnCase.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IProposalService proposals = mock(IProposalService.class);
        IAiEnginePort engine = mock(IAiEnginePort.class);

        TurnCapabilityTokenService tokenSvc = new TurnCapabilityTokenService("0123456789abcdef0123456789abcdef".getBytes(StandardCharsets.UTF_8), clock);
        AgentToolGateway toolGateway = new AgentToolGateway(
            catalog,
            inventory,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            proposals,
            null,
            null,
            "cap-secret",
            "svc-secret",
            clock
        );

        ConversationTurnVO turn = new ConversationTurnVO("c-split", "u-owner", "tok-split");
        String internalTitle = "商户内部进货成本红线保密表";
        KnowledgeScopeVO internalDoc = new KnowledgeScopeVO("doc-int-1", internalTitle, "MERCHANT_INTERNAL", "kb-int", "m-1");
        when(conversations.beginTurn("u-owner", "c-split", "问规则")).thenReturn(turn);
        when(conversations.isTurnTokenActive("u-owner", "c-split", "tok-split")).thenReturn(true);
        when(conversations.messages("u-owner", "c-split", 16)).thenReturn(List.of());
        when(knowledge.readableScope("u-owner")).thenReturn(List.of(internalDoc));

        when(engine.streamAgentTurn(any(), any(), any())).thenAnswer(inv -> {
            AiAgentTurnModels.AgentTurnRequest req = inv.getArgument(0);
            Consumer<AiAgentStreamEventVO> listener = inv.getArgument(1);
            // 严禁通过网络下发内部文档标题给 Python
            assertTrue(req.nonPublicTitles().isEmpty());
            // 故意将纯中文内部文档标题拆分在两个相邻 SSE answer_delta 分片中
            listener.accept(new AiAgentStreamEventVO("answer_delta", Map.of("text", "请参考商户内部进货")));
            listener.accept(new AiAgentStreamEventVO("answer_delta", Map.of("text", "成本红线保密表的规定。")));
            return new AiAgentTurnModels.AgentTurnResponse(
                "请参考" + internalTitle + "的规定。",
                "AGENT_V5",
                null,
                List.of(),
                List.of(),
                List.of(),
                "{}",
                "{}",
                null,
                120L
            );
        });
        when(turns.supportsTurnDiagnostics()).thenReturn(true);
        when(turns.complete(eq(turn), eq("问规则"), anyString(), anyList(), anyList(), anyList(), any(), anyString(), any())).thenReturn(null);

        AgentTurnOrchestrator orchestrator = new AgentTurnOrchestrator(
            conversations,
            turns,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            engine,
            tokenSvc,
            toolGateway,
            null,
            clock
        );

        StringBuilder streamedAnswer = new StringBuilder();
        ChatResult res = orchestrator.runTurn(
            "u-owner",
            "c-split",
            "问规则",
            null,
            null,
            ev -> {
                if ("answer_delta".equals(ev.type()) && ev.payload() != null && ev.payload().get("text") instanceof String s) {
                    streamedAnswer.append(s);
                }
            },
            () -> false
        );

        assertFalse(streamedAnswer.toString().contains(internalTitle), "split internal title leaked in SSE stream: " + streamedAnswer);
        assertTrue(streamedAnswer.toString().contains("[内部资料]"), "streamed answer must scrub split internal title: " + streamedAnswer);
        assertTrue(streamedAnswer.toString().endsWith("的规定。"), "tail text after holdback window must be flushed: " + streamedAnswer);
        assertFalse(res.answer().answer().contains(internalTitle));
        assertTrue(res.answer().answer().contains("[内部资料]"));
    }

    @Test
    @SuppressWarnings("unchecked")
    void persistsInterleavedLeadUiTailBlocksAndScrubsInternalTitlesFromLeadAndTail() {
        Clock clock = Clock.fixed(Instant.parse("2026-12-25T08:00:00Z"), ZoneOffset.UTC);
        IConversationService conversations = mock(IConversationService.class);
        IConversationTurnCase turns = mock(IConversationTurnCase.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IProposalService proposals = mock(IProposalService.class);
        IAiEnginePort engine = mock(IAiEnginePort.class);

        TurnCapabilityTokenService tokenSvc = new TurnCapabilityTokenService("0123456789abcdef0123456789abcdef".getBytes(StandardCharsets.UTF_8), clock);
        AgentToolGateway toolGateway = new AgentToolGateway(
            catalog,
            inventory,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            proposals,
            null,
            null,
            "cap-secret",
            "svc-secret",
            clock
        );

        ConversationTurnVO turn = new ConversationTurnVO("c-iui-v3", "u-1", "tok-iui-v3");
        String internalTitle = "商户内部进货成本红线保密表";
        KnowledgeScopeVO internalDoc = new KnowledgeScopeVO("doc-int-9", internalTitle, "MERCHANT_INTERNAL", "kb-int", "m-1");
        when(conversations.beginTurn("u-1", "c-iui-v3", "20元无糖茶工作台")).thenReturn(turn);
        when(conversations.isTurnTokenActive("u-1", "c-iui-v3", "tok-iui-v3")).thenReturn(true);
        when(conversations.messages("u-1", "c-iui-v3", 16)).thenReturn(List.of());
        when(knowledge.readableScope("u-1")).thenReturn(List.of(internalDoc));

        SkuOfferVO tea1 = new SkuOfferVO("sku-1", "p-1", "m-1", "s-1", "东方树叶", "500ml", 450L, 2L, "PUBLISHED", "ACTIVE", "", "", "drink");
        when(catalog.availableOffers(anyList())).thenReturn(List.of(tea1));
        when(inventory.stocks(anyList())).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-1", 10, 0, 1L)));

        when(engine.streamAgentTurn(any(), any(), any())).thenAnswer(inv -> {
            AiAgentTurnModels.AgentTurnRequest req = inv.getArgument(0);
            Consumer<AiAgentStreamEventVO> listener = inv.getArgument(1);
            TurnCapabilityTokenService.Claims claims = tokenSvc.verify(req.capabilityToken());
            CommitDraftResponse locked = toolGateway.commitRecommendationDraft(
                claims,
                new CommitDraftRequest(
                    "无糖茶采购工作台",
                    List.of(new DraftItemInput("sku-1", 2, "首选", "0糖清爽")),
                    2000L,
                    List.of(),
                    List.of(),
                    "intelligent_ui"
                )
            );
            assertEquals("LOCKED", locked.status());

            String rawLead = "已为您搭好无糖茶预算工作台（参考" + internalTitle + "校内报价）。";
            String rawTail = "已锁定 [#1] 东方树叶 ×2（合计 ¥9.00，不含" + internalTitle + "）。确认后仅加入购物车，不会自动下单或付款。";
            Map<String, Object> iuiPayload = Map.of(
                "protocolVersion",
                "genui-iui-v1",
                "draftId",
                locked.draft().draftId(),
                "program",
                Map.of("programVersion", 2, "code", "function __program(){}"),
                "leadMarkdown",
                rawLead,
                "tailMarkdown",
                rawTail
            );

            listener.accept(
                new AiAgentStreamEventVO("artifact_delta", Map.of("draftId", locked.draft().draftId(), "artifactType", "intelligent_ui", "payload", iuiPayload))
            );
            listener.accept(new AiAgentStreamEventVO("answer_delta", Map.of("text", rawLead + "\n\n" + rawTail)));
            listener.accept(
                new AiAgentStreamEventVO(
                    "artifact_locked",
                    Map.of("draftId", locked.draft().draftId(), "artifactType", "intelligent_ui", "payload", iuiPayload)
                )
            );

            return new AiAgentTurnModels.AgentTurnResponse(
                rawLead + "\n\n" + rawTail,
                "AGENT_V5",
                Map.of("draftId", locked.draft().draftId()),
                List.of(Map.of("draftId", locked.draft().draftId(), "artifactType", "intelligent_ui", "payload", iuiPayload)),
                List.of(),
                List.of(),
                "{}",
                "{}",
                null,
                260L
            );
        });

        List<MessageBlockVO> persistedBlocks = new ArrayList<>();
        when(turns.supportsTurnDiagnostics()).thenReturn(true);
        when(turns.complete(eq(turn), eq("20元无糖茶工作台"), anyString(), anyList(), anyList(), anyList(), any(), anyString(), any())).thenAnswer(inv -> {
            persistedBlocks.addAll(inv.getArgument(5));
            return new ProposalVO("prop-iui-1", "u-1", "c-iui-v3", "PENDING", inv.getArgument(3), "h", clock.instant().plusSeconds(600));
        });

        AgentTurnOrchestrator orchestrator = new AgentTurnOrchestrator(
            conversations,
            turns,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            engine,
            tokenSvc,
            toolGateway,
            null,
            clock
        );

        List<AiAgentStreamEventVO> sseEvents = new ArrayList<>();
        ChatResult res = orchestrator.runTurn("u-1", "c-iui-v3", "20元无糖茶工作台", null, null, sseEvents::add, () -> false);

        // 1. Interleaved block order: [blk-md-lead, art-1 (intelligent_ui), blk-md-tail] with NO duplicate blk-md-final
        assertEquals(3, persistedBlocks.size());
        assertEquals("blk-md-lead", persistedBlocks.get(0).id());
        assertEquals("markdown", persistedBlocks.get(0).kind());
        assertEquals("art-1", persistedBlocks.get(1).id());
        assertEquals("ui", persistedBlocks.get(1).kind());
        assertEquals("intelligent_ui", persistedBlocks.get(1).component());
        assertEquals("blk-md-tail", persistedBlocks.get(2).id());
        assertEquals("markdown", persistedBlocks.get(2).kind());
        assertEquals(persistedBlocks, res.answer().blocks());

        // 2. Internal non-public titles scrubbed across blk-md-lead, blk-md-tail, persisted UI payload, and SSE artifact events
        assertFalse(persistedBlocks.get(0).text().contains(internalTitle));
        assertTrue(persistedBlocks.get(0).text().contains("[内部资料]"));
        assertFalse(persistedBlocks.get(2).text().contains(internalTitle));
        assertTrue(persistedBlocks.get(2).text().contains("[内部资料]"));
        assertFalse(String.valueOf(persistedBlocks.get(1).props().get("leadMarkdown")).contains(internalTitle));
        assertFalse(String.valueOf(persistedBlocks.get(1).props().get("tailMarkdown")).contains(internalTitle));

        for (AiAgentStreamEventVO ev : sseEvents) {
            if ("artifact_delta".equals(ev.type()) || "artifact_locked".equals(ev.type())) {
                Map<String, Object> p = (Map<String, Object>) ev.payload().get("payload");
                assertFalse(String.valueOf(p.get("leadMarkdown")).contains(internalTitle));
                assertFalse(String.valueOf(p.get("tailMarkdown")).contains(internalTitle));
            }
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void prefetchesPreVerifiedCandidatesForShoppingQueryAndSkipsForOrderQuery() {
        Clock clock = Clock.fixed(Instant.parse("2026-12-27T12:30:00Z"), ZoneOffset.UTC);
        IConversationService conversations = mock(IConversationService.class);
        IConversationTurnCase turns = mock(IConversationTurnCase.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IProposalService proposals = mock(IProposalService.class);
        IAiEnginePort engine = mock(IAiEnginePort.class);

        TurnCapabilityTokenService tokenSvc = new TurnCapabilityTokenService("0123456789abcdef0123456789abcdef".getBytes(StandardCharsets.UTF_8), clock);
        AgentToolGateway toolGateway = new AgentToolGateway(
            catalog,
            inventory,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            proposals,
            null,
            null,
            "cap-secret",
            "svc-secret",
            clock
        );

        String internalTitle = "商户内部进货成本红线保密表";
        KnowledgeScopeVO internalDoc = new KnowledgeScopeVO("doc-int-pv", internalTitle, "MERCHANT_INTERNAL", "kb-int", "m-1");
        when(knowledge.readableScope("u-1")).thenReturn(List.of(internalDoc));
        when(conversations.isTurnTokenActive(eq("u-1"), anyString(), anyString())).thenReturn(true);
        when(conversations.messages(eq("u-1"), anyString(), eq(16))).thenReturn(List.of());
        when(turns.supportsTurnDiagnostics()).thenReturn(true);
        when(turns.complete(any(), anyString(), anyString(), anyList(), anyList(), anyList(), any(), anyString(), any())).thenReturn(null);

        String shoppingQuestion = "20元以内推荐无糖乌龙茶";
        String orderQuestion = "帮我查下订单备好货了吗";
        ConversationTurnVO shoppingTurn = new ConversationTurnVO("c-pv-1", "u-1", "tok-pv-1");
        ConversationTurnVO orderTurn = new ConversationTurnVO("c-pv-2", "u-1", "tok-pv-2");
        when(conversations.beginTurn("u-1", "c-pv-1", shoppingQuestion)).thenReturn(shoppingTurn);
        when(conversations.beginTurn("u-1", "c-pv-2", orderQuestion)).thenReturn(orderTurn);

        SkuOfferVO oolong = new SkuOfferVO(
            "sku-oolong-1",
            "p-oolong-1",
            "m-1",
            "s-1",
            "东方树叶无糖乌龙茶",
            "500ml",
            450L,
            2L,
            "PUBLISHED",
            "ACTIVE",
            "",
            "",
            "drink"
        );
        when(catalog.candidateRecall(anyList(), intThat(limit -> limit > 100))).thenReturn(
            List.of(new ProductCandidateSnapshot("p-oolong-1", List.of("sku-oolong-1")))
        );
        when(catalog.availableOffers(List.of("sku-oolong-1"))).thenReturn(List.of(oolong));
        when(inventory.stocks(List.of("sku-oolong-1"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-oolong-1", 12, 0, 1L)));

        List<AiAgentTurnModels.AgentTurnRequest> captured = new ArrayList<>();
        when(engine.streamAgentTurn(any(), any(), any())).thenAnswer(inv -> {
            captured.add(inv.getArgument(0));
            return new AiAgentTurnModels.AgentTurnResponse("ok", "AGENT_V5", null, List.of(), List.of(), List.of(), "{}", "{}", null, 50L);
        });
        when(engine.runAgentTurn(any())).thenAnswer(inv -> {
            captured.add(inv.getArgument(0));
            return new AiAgentTurnModels.AgentTurnResponse("ok", "AGENT_V5", null, List.of(), List.of(), List.of(), "{}", "{}", null, 50L);
        });

        AgentTurnOrchestrator orchestrator = new AgentTurnOrchestrator(
            conversations,
            turns,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            engine,
            tokenSvc,
            toolGateway,
            null,
            clock
        );

        ConversationTurnVO syncShoppingTurn = new ConversationTurnVO("c-pv-3", "u-1", "tok-pv-3");
        when(conversations.beginTurn("u-1", "c-pv-3", shoppingQuestion)).thenReturn(syncShoppingTurn);

        orchestrator.runTurn("u-1", "c-pv-1", shoppingQuestion, null, null, ev -> {}, () -> false);
        orchestrator.runTurn("u-1", "c-pv-2", orderQuestion, null, null, ev -> {}, () -> false);
        orchestrator.runTurn("u-1", "c-pv-3", shoppingQuestion, null, null, null, () -> false);

        assertEquals(3, captured.size());

        AiAgentTurnModels.AgentTurnRequest shoppingReq = captured.get(0);
        assertEquals(1, shoppingReq.preVerifiedCandidates().size());
        Map<String, Object> item = shoppingReq.preVerifiedCandidates().get(0);
        assertEquals("sku-oolong-1", item.get("skuId"));
        assertEquals("p-oolong-1", item.get("productId"));
        assertEquals("m-1", item.get("merchantId"));
        assertEquals("drink", item.get("categoryCode"));
        assertEquals("东方树叶无糖乌龙茶", item.get("title"));
        assertEquals("500ml", item.get("specKey"));
        assertEquals(450L, item.get("priceCent"));
        assertEquals("¥4.50", item.get("priceYuan"));
        assertEquals(12L, item.get("available"));
        assertTrue(item.containsKey("attributes"));
        assertTrue(shoppingReq.nonPublicTitles().isEmpty());
        assertFalse(shoppingReq.preVerifiedCandidates().toString().contains(internalTitle));

        AiAgentTurnModels.AgentTurnRequest orderReq = captured.get(1);
        assertEquals(List.of(), orderReq.preVerifiedCandidates());

        // 同步非流式 ai.chat 不执行流式快车道预取，保证评测与混合召回单轮仅由 Agent 工具循环触发一次检索
        AiAgentTurnModels.AgentTurnRequest syncShoppingReq = captured.get(2);
        assertEquals(List.of(), syncShoppingReq.preVerifiedCandidates());
        verify(catalog, times(1)).candidateRecall(anyList(), intThat(limit -> limit > 100));

        // 校验 9 参兼容构造与 null 归一化
        AiAgentTurnModels.AgentTurnRequest legacy = new AiAgentTurnModels.AgentTurnRequest("q", List.of(), null, Map.of(), Map.of(), "", "", List.of(), true);
        assertEquals(List.of(), legacy.preVerifiedCandidates());
        AiAgentTurnModels.AgentTurnRequest nullPool = new AiAgentTurnModels.AgentTurnRequest(
            "q",
            List.of(),
            null,
            Map.of(),
            Map.of(),
            "",
            "",
            List.of(),
            true,
            null
        );
        assertEquals(List.of(), nullPool.preVerifiedCandidates());
    }

    @Test
    @SuppressWarnings("unchecked")
    void disambiguatesPrefetchAndSanitizesCanvasVariables() {
        // 1. 校验 AiUiStateVO.canvasVariables 白名单键名、控制字符剥离、长度截断与 12 项上限
        Map<String, String> dirtyVars = new LinkedHashMap<>();
        dirtyVars.put("1badKey", "drop");
        dirtyVars.put("bad-key", "drop");
        dirtyVars.put("onlyCtrl", "\n\r\t\u0000");
        dirtyVars.put("flavor", "  无糖\n\u0000\t清香  ");
        dirtyVars.put("longText", "一二三四五六七八九十一二三四五六七八九十甲乙丙丁戊");
        for (int i = 0; i < 15; i++) {
            dirtyVars.put("var_" + i, "v" + i);
        }
        AiUiStateVO sanitized = AiUiStateVO.of(List.of(), Map.of(), null, dirtyVars);
        assertNotNull(sanitized, "仅含合法 canvasVariables 时不得判定为空");
        assertFalse(sanitized.isEmpty());
        assertEquals(AiUiStateVO.MAX_CANVAS_VARIABLES, sanitized.canvasVariables().size());
        assertFalse(sanitized.canvasVariables().containsKey("1badKey"));
        assertFalse(sanitized.canvasVariables().containsKey("bad-key"));
        assertFalse(sanitized.canvasVariables().containsKey("onlyCtrl"));
        assertEquals("无糖清香", sanitized.canvasVariables().get("flavor"));
        assertEquals(AiUiStateVO.MAX_CANVAS_VARIABLE_VALUE_LENGTH, sanitized.canvasVariables().get("longText").length());
        assertNull(AiUiStateVO.of(List.of(), Map.of(), null, Map.of("1invalid", "\n\t")), "全部变量被清洗掉后应返回 null");

        // 2. 校验预取消歧：非导购词（页面/方面）不触发预取，复合导购词（30元/牛肉面/茶）触发 SSE 预取并透传 canvasVariables
        Clock clock = Clock.fixed(Instant.parse("2026-12-27T13:00:00Z"), ZoneOffset.UTC);
        IConversationService conversations = mock(IConversationService.class);
        IConversationTurnCase turns = mock(IConversationTurnCase.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IProposalService proposals = mock(IProposalService.class);
        IAiEnginePort engine = mock(IAiEnginePort.class);

        TurnCapabilityTokenService tokenSvc = new TurnCapabilityTokenService("0123456789abcdef0123456789abcdef".getBytes(StandardCharsets.UTF_8), clock);
        AgentToolGateway toolGateway = new AgentToolGateway(
            catalog,
            inventory,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            proposals,
            null,
            null,
            "cap-secret",
            "svc-secret",
            clock
        );
        when(knowledge.readableScope("u-1")).thenReturn(List.of());
        when(conversations.isTurnTokenActive(eq("u-1"), anyString(), anyString())).thenReturn(true);
        when(conversations.messages(eq("u-1"), anyString(), eq(16))).thenReturn(List.of());
        when(turns.supportsTurnDiagnostics()).thenReturn(true);
        when(turns.complete(any(), anyString(), anyString(), anyList(), anyList(), anyList(), any(), anyString(), any())).thenReturn(null);

        String nonShopping = "页面方面有问题怎么反馈";
        String noodleQuery = "30元买红烧牛肉面和无糖茶";
        when(conversations.beginTurn("u-1", "c-dis-1", nonShopping)).thenReturn(new ConversationTurnVO("c-dis-1", "u-1", "tok-dis-1"));
        when(conversations.beginTurn("u-1", "c-dis-2", noodleQuery)).thenReturn(new ConversationTurnVO("c-dis-2", "u-1", "tok-dis-2"));

        SkuOfferVO noodle = new SkuOfferVO("sku-noodle-1", "p-noodle-1", "m-1", "s-1", "红烧牛肉面", "桶装", 600L, 1L, "PUBLISHED", "ACTIVE", "", "", "food");
        when(catalog.candidateRecall(anyList(), intThat(limit -> limit > 100))).thenReturn(
            List.of(new ProductCandidateSnapshot("p-noodle-1", List.of("sku-noodle-1")))
        );
        when(catalog.availableOffers(List.of("sku-noodle-1"))).thenReturn(List.of(noodle));
        when(inventory.stocks(List.of("sku-noodle-1"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-noodle-1", 8, 0, 1L)));

        List<AiAgentTurnModels.AgentTurnRequest> captured = new ArrayList<>();
        when(engine.streamAgentTurn(any(), any(), any())).thenAnswer(inv -> {
            captured.add(inv.getArgument(0));
            return new AiAgentTurnModels.AgentTurnResponse("ok", "AGENT_V5", null, List.of(), List.of(), List.of(), "{}", "{}", null, 20L);
        });

        AgentTurnOrchestrator orchestrator = new AgentTurnOrchestrator(
            conversations,
            turns,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            engine,
            tokenSvc,
            toolGateway,
            null,
            clock
        );

        AiUiStateVO varOnlyState = AiUiStateVO.of(List.of(), Map.of(), null, Map.of("sortMode", "unitPrice"));
        orchestrator.runTurn("u-1", "c-dis-1", nonShopping, varOnlyState, null, ev -> {}, () -> false);
        orchestrator.runTurn("u-1", "c-dis-2", noodleQuery, varOnlyState, null, ev -> {}, () -> false);

        assertEquals(2, captured.size());
        assertEquals(List.of(), captured.get(0).preVerifiedCandidates(), "页面方面等非导购词不得触发目录预取");
        assertEquals(Map.of("sortMode", "unitPrice"), captured.get(0).uiCanvasState().get("canvasVariables"));
        assertFalse(captured.get(1).preVerifiedCandidates().isEmpty(), "30元买红烧牛肉面和无糖茶应触发 SSE 预取");
        verify(catalog, times(1)).candidateRecall(anyList(), intThat(limit -> limit > 100));
    }

    @Test
    @SuppressWarnings("unchecked")
    void rejectsOrderArtifactEnforcesIuiByteLimitScrubsNestedArtifactTitlesAndUnifiesCitations() {
        Clock clock = Clock.fixed(Instant.parse("2026-12-28T09:00:00Z"), ZoneOffset.UTC);
        IConversationService conversations = mock(IConversationService.class);
        IConversationTurnCase turns = mock(IConversationTurnCase.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IProposalService proposals = mock(IProposalService.class);
        IAiEnginePort engine = mock(IAiEnginePort.class);

        TurnCapabilityTokenService tokenSvc = new TurnCapabilityTokenService("0123456789abcdef0123456789abcdef".getBytes(StandardCharsets.UTF_8), clock);
        AgentToolGateway toolGateway = new AgentToolGateway(
            catalog,
            inventory,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            proposals,
            null,
            null,
            "cap-secret",
            "svc-secret",
            clock
        );

        ConversationTurnVO turn = new ConversationTurnVO("c-sec-1", "u-1", "tok-sec-1");
        String internalTitle = "绝密供货底价管控手册";
        KnowledgeScopeVO internalScope = new KnowledgeScopeVO("doc-int-1", internalTitle, "MERCHANT_INTERNAL", "kb-int", "m-1");
        KnowledgeScopeVO publicScope = new KnowledgeScopeVO("doc-pub-1", "校内自提规则", "PUBLIC", "kb-pub", null);
        KnowledgeDocumentVO pubDoc = new KnowledgeDocumentVO(
            "doc-pub-1",
            "root-pub-1",
            "kb-pub",
            "校内自提规则",
            null,
            "PUBLIC",
            2,
            "PUBLISHED",
            "READY",
            "自提点每天8:00至22:00开放凭码核销。",
            "",
            clock.instant()
        );

        when(conversations.beginTurn("u-1", "c-sec-1", "帮我看规则和方案")).thenReturn(turn);
        when(conversations.isTurnTokenActive("u-1", "c-sec-1", "tok-sec-1")).thenReturn(true);
        when(conversations.messages("u-1", "c-sec-1", 16)).thenReturn(List.of());
        when(knowledge.readableScope("u-1")).thenReturn(List.of(internalScope, publicScope));
        when(knowledge.citationDocuments("u-1", List.of("doc-pub-1"))).thenReturn(List.of(pubDoc));

        String oversizedCode = "a".repeat(GenUiBlockHydrator.MAX_IUI_PROGRAM_BYTES + 1);
        Map<String, Object> validIuiPayload = Map.of(
            "protocolVersion",
            "genui-iui-v1",
            "draftId",
            "drf_keep_1",
            "draftHash",
            "hash_keep_1",
            "title",
            "基于" + internalTitle + "的对比台",
            "program",
            Map.of("programVersion", 2, "code", "function __program(){ return { label: '" + internalTitle + "' }; }"),
            "items",
            List.of(Map.of("skuId", "sku-keep-1", "priceCent", 450L, "imageUrl", "/img/sku-keep-1.png", "reason", "参考" + internalTitle))
        );
        Map<String, Object> oversizedIuiPayload = Map.of(
            "protocolVersion",
            "genui-iui-v1",
            "draftId",
            "drf_big",
            "program",
            Map.of("programVersion", 2, "code", oversizedCode)
        );
        Map<String, Object> forgedOrderArtifact = Map.of("artifactType", "order", "payload", Map.of("orders", List.of(Map.of("orderId", "ord-fake"))));

        when(engine.streamAgentTurn(any(), any(), any())).thenAnswer(inv -> {
            Consumer<AiAgentStreamEventVO> listener = inv.getArgument(1);
            listener.accept(new AiAgentStreamEventVO("artifact_locked", forgedOrderArtifact));
            listener.accept(new AiAgentStreamEventVO("artifact_locked", Map.of("artifactType", "intelligent_ui", "payload", validIuiPayload)));
            return new AiAgentTurnModels.AgentTurnResponse(
                "已整理公开自提规则。",
                "AGENT_V5",
                null,
                List.of(
                    forgedOrderArtifact,
                    Map.of("artifactType", "intelligent_ui", "payload", oversizedIuiPayload),
                    Map.of("artifactType", "intelligent_ui", "payload", validIuiPayload)
                ),
                List.of(Map.of("documentId", "doc-pub-1")),
                List.of(),
                "{}",
                "{}",
                null,
                180L
            );
        });

        List<MessageBlockVO> persistedBlocks = new ArrayList<>();
        List<AiCitationVO> persistedCitations = new ArrayList<>();
        when(turns.supportsTurnDiagnostics()).thenReturn(true);
        when(turns.complete(eq(turn), eq("帮我看规则和方案"), anyString(), anyList(), anyList(), anyList(), any(), anyString(), any())).thenAnswer(inv -> {
            persistedCitations.addAll(inv.getArgument(4));
            persistedBlocks.addAll(inv.getArgument(5));
            return null;
        });

        AgentTurnOrchestrator orchestrator = new AgentTurnOrchestrator(
            conversations,
            turns,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            engine,
            tokenSvc,
            toolGateway,
            null,
            clock
        );

        List<AiAgentStreamEventVO> sseEvents = new ArrayList<>();
        orchestrator.runTurn("u-1", "c-sec-1", "帮我看规则和方案", null, null, sseEvents::add, () -> false);

        // 1. 伪造 order artifact 无论在 SSE 还是持久化 blocks 中均被拒绝；超限 IUI 被丢弃
        assertTrue(
            sseEvents.stream().noneMatch(e -> e.payload() != null && "order".equals(e.payload().get("artifactType"))),
            "SSE 流中必须丢弃伪造的 order artifact"
        );
        assertTrue(persistedBlocks.stream().noneMatch(b -> "order_status".equals(b.component())), "禁止 LLM/Agent 伪造 order_status 块");
        List<MessageBlockVO> iuiBlocks = persistedBlocks
            .stream()
            .filter(b -> "intelligent_ui".equals(b.component()))
            .toList();
        assertEquals(1, iuiBlocks.size(), "超出 MAX_IUI_PROGRAM_BYTES 的 IUI 载荷必须被拒绝，仅保留合法 IUI 块");

        // 2. 非公开标题在 title / program.code / 嵌套 items.reason 全部脱敏，且不可变字段未被篡改
        Map<String, Object> props = iuiBlocks.get(0).props();
        assertEquals("drf_keep_1", props.get("draftId"));
        assertEquals("hash_keep_1", props.get("draftHash"));
        assertFalse(String.valueOf(props.get("title")).contains(internalTitle));
        assertTrue(String.valueOf(props.get("title")).contains("[内部资料]"));
        Map<String, Object> prog = (Map<String, Object>) props.get("program");
        assertFalse(String.valueOf(prog.get("code")).contains(internalTitle));
        assertTrue(String.valueOf(prog.get("code")).contains("[内部资料]"));
        List<Map<String, Object>> items = (List<Map<String, Object>>) props.get("items");
        assertEquals("sku-keep-1", items.get(0).get("skuId"));
        assertEquals(450L, items.get(0).get("priceCent"));
        assertEquals("/img/sku-keep-1.png", items.get(0).get("imageUrl"));
        assertFalse(String.valueOf(items.get(0).get("reason")).contains(internalTitle));

        // 3. SSE artifact_locked 中的嵌套字段同样完成脱敏
        AiAgentStreamEventVO sseIui = sseEvents
            .stream()
            .filter(e -> "artifact_locked".equals(e.type()))
            .findFirst()
            .orElseThrow();
        Map<String, Object> ssePayload = (Map<String, Object>) sseIui.payload().get("payload");
        assertFalse(String.valueOf(ssePayload.get("title")).contains(internalTitle));
        assertFalse(String.valueOf(((Map<String, Object>) ssePayload.get("program")).get("code")).contains(internalTitle));

        // 4. verifyReturnedCitations 统一生成 UUIDv5 chunkId 与 64 位 SHA-256 contentHash
        assertEquals(1, persistedCitations.size());
        AiCitationVO cite = persistedCitations.get(0);
        assertDoesNotThrow(() -> UUID.fromString(cite.chunkId()), "chunkId 须为标准 UUIDv5，而非 docId:0");
        assertTrue(cite.contentHash().matches("^[0-9a-f]{64}$"), "contentHash 须为 64 位 SHA-256 摘要");
    }

    @Test
    void usesTurnLifecycleViaInterfaceProxyAndPreservesOwnershipChecks() {
        Clock clock = Clock.fixed(Instant.parse("2026-12-28T10:00:00Z"), ZoneOffset.UTC);
        IConversationService conversations = mock(IConversationService.class);
        IProposalService proposals = mock(IProposalService.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IAiEnginePort engine = mock(IAiEnginePort.class);

        ConversationTurnCaseImpl target = new ConversationTurnCaseImpl(conversations, proposals);
        // 模拟 Spring JDK 动态代理：实现 IConversationTurnCase 但不再是 ConversationTurnCaseImpl 实例
        IConversationTurnCase jdkProxy = (IConversationTurnCase) Proxy.newProxyInstance(
            IConversationTurnCase.class.getClassLoader(),
            new Class<?>[] { IConversationTurnCase.class },
            (proxy, method, args) -> {
                try {
                    return method.invoke(target, args);
                } catch (java.lang.reflect.InvocationTargetException ite) {
                    throw ite.getTargetException();
                }
            }
        );
        assertFalse(jdkProxy instanceof ConversationTurnCaseImpl);
        assertTrue(jdkProxy.supportsTurnLifecycle());

        // 模拟会话归属为他人：通过接口代理 beginTurn 必须触发 AUTH_FORBIDDEN，而不能绕过直接调用 conversations.beginTurn
        when(conversations.conversation("u-attacker", "c-other", "开始会话轮次")).thenReturn(
            new ConversationVO("c-other", "u-owner", "他人会话", clock.instant())
        );

        TurnCapabilityTokenService tokenSvc = new TurnCapabilityTokenService("0123456789abcdef0123456789abcdef".getBytes(StandardCharsets.UTF_8), clock);
        AgentToolGateway toolGateway = new AgentToolGateway(
            catalog,
            inventory,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            proposals,
            null,
            null,
            "cap-secret",
            "svc-secret",
            clock
        );
        AgentTurnOrchestrator orchestrator = new AgentTurnOrchestrator(
            conversations,
            jdkProxy,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            engine,
            tokenSvc,
            toolGateway,
            null,
            clock
        );

        AppException forbidden = assertThrows(AppException.class, () ->
            orchestrator.runTurn("u-attacker", "c-other", "偷看会话", null, null, null, () -> false)
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), forbidden.getCode());
        verify(conversations, never()).beginTurn(anyString(), anyString(), anyString());

        // 正常归属用户：若上游失败且 releaseTurn 抛异常，应通过代理调用 releaseTurn 且不覆盖原始异常
        ConversationTurnVO turn = new ConversationTurnVO("c-mine", "u-owner", "tok-mine");
        when(conversations.conversation("u-owner", "c-mine", "开始会话轮次")).thenReturn(new ConversationVO("c-mine", "u-owner", "我的会话", clock.instant()));
        when(conversations.beginTurn("u-owner", "c-mine", "推荐茶饮")).thenReturn(turn);
        when(conversations.messages("u-owner", "c-mine", 16)).thenReturn(List.of());
        when(knowledge.readableScope("u-owner")).thenReturn(List.of());
        when(engine.runAgentTurn(any())).thenThrow(new AppException(ResponseCode.AI_UNAVAILABLE));
        doThrow(new IllegalStateException("redis down")).when(conversations).releaseTurn(turn);

        AppException upstream = assertThrows(AppException.class, () -> orchestrator.runTurn("u-owner", "c-mine", "推荐茶饮", null, null, null, () -> false));
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), upstream.getCode());
        verify(conversations, times(1)).releaseTurn(turn);
    }
}
