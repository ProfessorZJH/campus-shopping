package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.api.dto.RenameConversationRequestDTO;
import cn.bugstack.ai.cases.shoppingai.*;
import cn.bugstack.ai.cases.shoppingai.impl.ShoppingAiCaseImpl;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IConversationRepository;
import cn.bugstack.ai.domain.shoppingai.model.aggregate.ProposalAggregate;
import cn.bugstack.ai.domain.shoppingai.model.valobj.*;
import cn.bugstack.ai.domain.shoppingai.service.*;
import cn.bugstack.ai.domain.shoppingai.service.impl.ConversationServiceImpl;
import cn.bugstack.ai.trigger.http.ShoppingAiController;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.Principal;
import java.time.*;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.http.MediaType;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders;
import org.springframework.test.web.servlet.result.MockMvcResultMatchers;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/** 测试规则和能力边界；数据库 CAS/原子提交另由真实 MySQL 测试覆盖。 */
class AiConversationBoundaryTest {

    private final Clock clock = Clock.fixed(Instant.parse("2026-10-30T00:00:00Z"), ZoneOffset.UTC);

    @ParameterizedTest
    @ValueSource(strings = { "问题", "这款签字笔怎么申请退款？", "标准装签字笔怎么申请退款？" })
    void onlyActualCitationBodiesAreLoadedAndPermissionIsRecheckedBeforeCommit(String question) {
        var state = mock(IConversationService.class);
        var engine = mock(IAiEnginePort.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        var turns = mock(IConversationTurnCase.class);
        var turn = new ConversationTurnVO("conversation", "buyer", "attempt");
        var scope = List.of(new KnowledgeScopeVO("used", "引用", "PUBLIC"), new KnowledgeScopeVO("unused", "其他", "PUBLIC"));
        when(state.beginTurn("buyer", "conversation", question)).thenReturn(turn);
        when(state.messages("buyer", "conversation", 12)).thenReturn(List.of());
        when(knowledge.readableScope("buyer")).thenReturn(scope);
        when(knowledge.citationDocuments("buyer", List.of("used"))).thenReturn(
            List.of(new KnowledgeDocumentVO("used", "root", "base", "引用", null, "PUBLIC", 1, "PUBLISHED", "READY", "允许引用的正文", "", clock.instant()))
        );
        when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO(question, List.of()));
        when(engine.semanticProducts(anyString(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.saleOffers(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(anyList())).thenReturn(
            List.of(
                new cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO(
                    "sku",
                    "product",
                    "merchant",
                    "store",
                    "签字笔",
                    "标准装",
                    100,
                    1,
                    "PUBLISHED",
                    "ACTIVE",
                    "",
                    ""
                )
            )
        );
        when(inventory.stocks(anyList())).thenReturn(List.of(new cn.bugstack.ai.domain.inventory.model.valobj.StockVO("merchant", "store", "sku", 10, 0, 1)));
        when(engine.query(any())).thenReturn(
            new AiAnswerVO(
                "回答",
                "LOCAL_RETRIEVAL_DEMO",
                "LOCAL_CHAR_NGRAM_DEMO",
                question,
                "",
                List.of(new AiCitationVO("used", "chunk", "引用", "允许引用", 1.0)),
                ShoppingAnswerPolicy.knowledgeQuestion(question) ? List.of(new AiRecommendationVO("sku", 1, "不可信建议")) : List.of(),
                1
            )
        );
        var useCase = new ShoppingAiCaseImpl(
            state,
            mock(IProposalService.class),
            engine,
            knowledge,
            catalog,
            inventory,
            accounts,
            clock,
            turns,
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", "")
        );
        useCase.chat("buyer", "conversation", question);
        verify(knowledge).citationDocuments("buyer", List.of("used"));
        verify(knowledge, times(3)).readableScope("buyer");
        verify(turns).complete(
            eq(turn),
            eq(question),
            eq(ShoppingAnswerPolicy.evidenceAnswer(List.of(new AiCitationVO("used", "chunk", "引用", "允许引用", 1.0)))),
            eq(List.of()),
            eq(List.of(new AiCitationVO("used", "chunk", "引用", "允许引用", 1.0, "root", 1))),
            any(),
            anyString()
        );
        verify(state, never()).releaseTurn(any()); // 成功事务已释放，不再多发可能失败的数据库写。

        reset(turns);
        when(knowledge.readableScope("buyer")).thenReturn(scope, scope, List.of());
        assertThrows(AppException.class, () -> useCase.chat("buyer", "conversation", question));
        verifyNoInteractions(turns);
        verify(state).releaseTurn(turn);
    }

    @Test
    void leaseClaimUsesFullConversationIdentityAndIndependentServicesUsePersistence() {
        var repository = mock(IConversationRepository.class);
        String first = "00000000-0000-0000-0000-000000000000";
        String second = "00000000-0000-0000-0000-000000000022";
        for (String id : List.of(first, second)) {
            when(repository.conversation(id)).thenReturn(new ConversationVO(id, "buyer", "题目", clock.instant()));
            when(repository.claimTurn(eq(id), eq("buyer"), anyString())).thenReturn(true);
        }
        var instanceA = new ConversationServiceImpl(repository, clock);
        var instanceB = new ConversationServiceImpl(repository, clock);
        assertEquals(Math.floorMod(first.hashCode(), 64), Math.floorMod(second.hashCode(), 64));
        var one = instanceA.beginTurn("buyer", first, "问题");
        assertEquals(second, instanceA.beginTurn("buyer", second, "问题").conversationId());
        when(repository.claimTurn(eq(first), eq("buyer"), anyString())).thenReturn(false);
        assertThrows(AppException.class, () -> instanceB.beginTurn("buyer", first, "并发问题"));
        assertNotNull(one.token());
    }

    @Test
    void newConversationDoesNotTreatUncommittedQuestionAsSavedSummary() {
        var repository = mock(IConversationRepository.class);
        when(repository.claimTurn(anyString(), eq("buyer"), anyString())).thenReturn(true);
        var service = new ConversationServiceImpl(repository, clock);

        service.beginTurn("buyer", null, "尚未成功保存的问题");

        var created = ArgumentCaptor.forClass(ConversationVO.class);
        verify(repository).createConversation(created.capture());
        assertEquals(clock.instant(), created.getValue().lastActiveAt());
        assertEquals("", created.getValue().summary());
        verify(repository, never()).updateActivity(anyString(), anyString(), any(), anyString());
    }

    @Test
    void cancellationIsBoundToTheCurrentPersistedTurnState() {
        var repository = mock(IConversationRepository.class);
        String id = "conversation";
        when(repository.conversation(id)).thenReturn(new ConversationVO(id, "buyer", "题目", clock.instant()));
        var requested = new ConversationTurnStatusVO(id, "CANCEL_REQUESTED", clock.instant());
        when(repository.turnStatus(id, "buyer")).thenReturn(requested);
        var service = new ConversationServiceImpl(repository, clock);

        assertEquals(requested, service.requestTurnCancel("buyer", id));
        verify(repository).requestTurnCancel(id, "buyer");
        verify(repository, times(1)).turnStatus(id, "buyer");
        verify(repository, never()).releaseTurn(any());
    }

    @Test
    void statusReadDoesNotExposeLeaseToken() {
        var repository = mock(IConversationRepository.class);
        String id = "conversation";
        when(repository.conversation(id)).thenReturn(new ConversationVO(id, "buyer", "题目", clock.instant()));
        when(repository.turnStatus(id, "buyer")).thenReturn(new ConversationTurnStatusVO(id, "RUNNING", null));

        var status = new ConversationServiceImpl(repository, clock).turnStatus("buyer", id);

        assertEquals(id, status.conversationId());
        assertEquals("RUNNING", status.status());
        assertNull(status.cancelRequestedAt());
        assertFalse(status.toString().contains("token"));
    }

    @Test
    void historicalCitationsAreRevalidatedAndOldMessagesRemainExplicitlyMissing() {
        var state = mock(IConversationService.class);
        var knowledge = mock(IKnowledgeCase.class);
        var accounts = mock(IUserAccountService.class);
        var scope = List.of(new KnowledgeScopeVO("doc", "公开规则", "PUBLIC", "base", null));
        var citation = new AiCitationVO("doc", "chunk-1", "公开规则", "请到店领取", 1.0, "root", 2);
        var message = new MessageVO("message", "conversation", "assistant", "回答", clock.instant(), Fingerprints.of("doc"), List.of(citation), true);
        when(knowledge.readableScope("buyer")).thenReturn(scope);
        when(knowledge.citationDocuments("buyer", List.of("doc"))).thenReturn(
            List.of(new KnowledgeDocumentVO("doc", "root", "base", "公开规则", null, "PUBLIC", 2, "PUBLISHED", "READY", "请到店领取", "", clock.instant()))
        );
        when(state.messages("buyer", "conversation", 100)).thenReturn(List.of(message));
        when(accounts.requireActive("buyer")).thenReturn(null);
        var useCase = new ShoppingAiCaseImpl(
            state,
            mock(IProposalService.class),
            mock(IAiEnginePort.class),
            knowledge,
            mock(ICatalogService.class),
            mock(IInventoryService.class),
            accounts,
            clock,
            mock(IConversationTurnCase.class),
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", "")
        );

        var visible = useCase.history("buyer", "conversation");
        assertEquals(List.of(citation), visible.get(0).citations());
        assertTrue(visible.get(0).citationsVisible());
        verify(knowledge).citationDocuments("buyer", List.of("doc"));

        reset(knowledge);
        when(knowledge.readableScope("buyer")).thenReturn(scope);
        when(knowledge.citationDocuments("buyer", List.of("doc"))).thenReturn(
            List.of(new KnowledgeDocumentVO("doc", "root", "base", "公开规则", null, "PUBLIC", 3, "PUBLISHED", "READY", "请到店领取", "", clock.instant()))
        );
        var versionChanged = useCase.history("buyer", "conversation");
        assertEquals("回答", versionChanged.get(0).content());
        assertTrue(versionChanged.get(0).citations().isEmpty());
        assertFalse(versionChanged.get(0).citationsVisible());

        reset(knowledge);
        when(knowledge.readableScope("buyer")).thenReturn(List.of());
        var hidden = useCase.history("buyer", "conversation");
        assertEquals("资料权限或版本已变化，此历史回答已隐藏，请重新提问。", hidden.get(0).content());
        assertTrue(hidden.get(0).citations().isEmpty());
        assertFalse(hidden.get(0).citationsVisible());

        when(knowledge.readableScope("buyer")).thenReturn(scope);
        when(state.messages("buyer", "conversation", 100)).thenReturn(
            List.of(new MessageVO("old", "conversation", "assistant", "旧回答", clock.instant(), null))
        );
        var missing = useCase.history("buyer", "conversation");
        assertEquals("旧回答", missing.get(0).content());
        assertFalse(missing.get(0).citationsRecorded());
        assertTrue(missing.get(0).citations().isEmpty());
    }

    @Test
    void protectedCitationStoresOnlySafeMarker() {
        var state = mock(IConversationService.class);
        var engine = mock(IAiEnginePort.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        var turns = mock(IConversationTurnCase.class);
        var turn = new ConversationTurnVO("conversation", "buyer", "attempt");
        var scope = List.of(new KnowledgeScopeVO("internal", "商户规则", "MERCHANT_INTERNAL", "base", "merchant"));
        when(state.beginTurn("buyer", "conversation", "退款规则怎么处理？")).thenReturn(turn);
        when(state.messages("buyer", "conversation", 12)).thenReturn(List.of());
        when(knowledge.readableScope("buyer")).thenReturn(scope);
        when(knowledge.citationDocuments("buyer", List.of("internal"))).thenReturn(
            List.of(
                new KnowledgeDocumentVO(
                    "internal",
                    "root",
                    "base",
                    "商户规则",
                    "merchant",
                    "MERCHANT_INTERNAL",
                    1,
                    "PUBLISHED",
                    "READY",
                    "内部退款正文",
                    "",
                    clock.instant()
                )
            )
        );
        when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO("退款规则怎么处理？", List.of()));
        when(engine.semanticProducts(anyString(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(anyList())).thenReturn(List.of());
        when(inventory.stocks(anyList())).thenReturn(List.of());
        when(engine.query(any())).thenReturn(
            new AiAnswerVO(
                "模型原文不应直接写入",
                "LOCAL_RETRIEVAL_DEMO",
                "LOCAL_CHAR_NGRAM_DEMO",
                "退款规则怎么处理？",
                "",
                List.of(new AiCitationVO("internal", "chunk", "商户规则", "内部退款正文", 1.0)),
                List.of(),
                1
            )
        );
        var useCase = new ShoppingAiCaseImpl(
            state,
            mock(IProposalService.class),
            engine,
            knowledge,
            catalog,
            inventory,
            accounts,
            clock,
            turns,
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", "")
        );

        useCase.chat("buyer", "conversation", "退款规则怎么处理？");

        var citations = ArgumentCaptor.forClass(List.class);
        verify(turns).complete(eq(turn), eq("退款规则怎么处理？"), anyString(), eq(List.of()), citations.capture(), any(), anyString());
        var saved = (List<AiCitationVO>) citations.getValue();
        assertEquals(1, saved.size());
        assertEquals("内部资料来源，原文片段不公开展示", saved.get(0).snippet());
        assertFalse(saved.get(0).snippet().contains("内部退款正文"));
    }

    @Test
    void proposalCreationFreezesItemsAndRejectsInvalidSnapshots() {
        var items = new ArrayList<>(List.of(new ProposalItemVO("sku", "merchant", "商品", "规格", 100, 0, 1)));
        var proposal = ProposalAggregate.create("buyer", "conversation", items, clock.instant().plusSeconds(600), clock.instant());
        items.clear();
        assertEquals(1, proposal.items().size());
        assertThrows(UnsupportedOperationException.class, () -> proposal.items().clear());
        assertThrows(AppException.class, () ->
            ProposalAggregate.create(
                "buyer",
                "conversation",
                List.of(new ProposalItemVO("sku", "merchant", "商品", "规格", -1, 0, 1)),
                clock.instant().plusSeconds(600),
                clock.instant()
            )
        );
    }

    @Test
    void internalCitationIsVerifiedByChunkIdentityWithoutTransferringRawSnippet() throws Exception {
        var state = mock(IConversationService.class);
        var engine = mock(IAiEnginePort.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        var turns = mock(IConversationTurnCase.class);
        var turn = new ConversationTurnVO("conversation", "buyer", "attempt");
        String question = "这款签字笔怎么申请退款？";
        String content = "内部退款规则：仅商户可见的售后处理说明。";
        String chunkId = chunkId("internal", 0);
        String chunkHash = Fingerprints.sha256(content);
        var scope = List.of(new KnowledgeScopeVO("internal", "内部退款规则", "MERCHANT_INTERNAL"));
        when(state.beginTurn("buyer", "conversation", question)).thenReturn(turn);
        when(state.messages("buyer", "conversation", 12)).thenReturn(List.of());
        when(knowledge.readableScope("buyer")).thenReturn(scope);
        when(knowledge.citationDocuments("buyer", List.of("internal"))).thenReturn(
            List.of(
                new KnowledgeDocumentVO(
                    "internal",
                    "root",
                    "base",
                    "内部退款规则",
                    null,
                    "MERCHANT_INTERNAL",
                    1,
                    "PUBLISHED",
                    "READY",
                    content,
                    "",
                    clock.instant()
                )
            )
        );
        when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO(question, List.of()));
        when(engine.semanticProducts(anyString(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.saleOffers(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(anyList())).thenReturn(List.of());
        when(inventory.stocks(anyList())).thenReturn(List.of());
        // Python 对未获外发许可的文档只回传受控标识与固定脱敏说明，不携带原文。
        when(engine.query(any())).thenReturn(
            new AiAnswerVO(
                "回答",
                "LOCAL_RETRIEVAL_DEMO",
                "LOCAL_CHAR_NGRAM_DEMO",
                question,
                "",
                List.of(new AiCitationVO("internal", chunkId, "内部资料", "内部资料来源，原文片段不公开展示", 1.0, 1, 0, chunkHash)),
                List.of(),
                1
            )
        );
        var useCase = new ShoppingAiCaseImpl(
            state,
            mock(IProposalService.class),
            engine,
            knowledge,
            catalog,
            inventory,
            accounts,
            clock,
            turns,
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", "")
        );
        useCase.chat("buyer", "conversation", question);
        var query = ArgumentCaptor.forClass(cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity.class);
        var answer = ArgumentCaptor.forClass(String.class);
        verify(engine).query(query.capture());
        verify(turns).complete(eq(turn), eq(question), answer.capture(), eq(List.of()), any(), any(), anyString());
        assertTrue(query.getValue().externalDocumentIds().isEmpty());
        assertTrue(answer.getValue().contains("内部资料来源，原文片段不公开展示"));
        assertFalse(answer.getValue().contains(content));
    }

    private static String chunkId(String document, int ordinal) throws Exception {
        var namespace = UUID.fromString("6ba7b811-9dad-11d1-80b4-00c04fd430c8");
        var bytes = ByteBuffer.allocate(16).putLong(namespace.getMostSignificantBits()).putLong(namespace.getLeastSignificantBits()).array();
        var name = (document + ":" + ordinal).getBytes(StandardCharsets.UTF_8);
        var input = new byte[bytes.length + name.length];
        System.arraycopy(bytes, 0, input, 0, bytes.length);
        System.arraycopy(name, 0, input, bytes.length, name.length);
        byte[] digest = MessageDigest.getInstance("SHA-1").digest(input);
        digest[6] = (byte) ((digest[6] & 0x0f) | 0x50);
        digest[8] = (byte) ((digest[8] & 0x3f) | 0x80);
        var result = ByteBuffer.wrap(digest);
        return new UUID(result.getLong(), result.getLong()).toString();
    }

    @Test
    void proposalConfirmationExpiresAndReplaysOnlyTheSameSelection() {
        var first = new ProposalItemVO("sku-1", "merchant", "商品一", "标准", 100, 1, 1);
        var second = new ProposalItemVO("sku-2", "merchant", "商品二", "标准", 200, 1, 1);
        var now = clock.instant();
        var proposal = ProposalAggregate.create("buyer", "conversation", List.of(first, second), now.plusSeconds(600), now);
        var aggregate = new ProposalAggregate(proposal);

        assertThrows(AppException.class, () -> aggregate.confirm("buyer", List.of("sku-1", "sku-1"), now));
        assertThrows(AppException.class, () -> aggregate.confirm("buyer", List.of("sku-missing"), now));
        assertTrue(aggregate.confirm("buyer", List.of("sku-1"), now));
        assertFalse(aggregate.confirm("buyer", List.of("sku-1"), now.plusSeconds(601)));

        var conflict = assertThrows(AppException.class, () -> aggregate.confirm("buyer", List.of("sku-2"), now.plusSeconds(601)));
        assertEquals(ResponseCode.REQUEST_CONFLICT.getCode(), conflict.getCode());

        var expired = new ProposalAggregate(ProposalAggregate.create("buyer", "conversation", List.of(first), now.plusSeconds(1), now));
        var error = assertThrows(AppException.class, () -> expired.confirm("buyer", List.of("sku-1"), now.plusSeconds(1)));
        assertEquals(ResponseCode.PROPOSAL_EXPIRED.getCode(), error.getCode());
    }

    @Test
    void deriveConciseTitleStripsNoiseAndFollowUpNeverOverwritesTitle() {
        assertEquals("", ConversationServiceImpl.deriveConciseTitle(null));
        assertEquals("", ConversationServiceImpl.deriveConciseTitle("   \t\n  "));
        assertEquals(
            "低糖清爽健康早餐搭配",
            ConversationServiceImpl.deriveConciseTitle("请帮我低糖清爽健康早餐搭配（预算30元以内，优先同一家校内自提点现货）")
        );
        assertEquals("15元以内无糖茶", ConversationServiceImpl.deriveConciseTitle("请问 15元以内无糖茶？(预算15元以内)"));
        assertEquals("宿舍聚餐50元清单", ConversationServiceImpl.deriveConciseTitle("麻烦帮我宿舍聚餐50元清单！（同店自提）"));
        assertEquals("无糖乌龙茶", ConversationServiceImpl.deriveConciseTitle("我想买无糖乌龙茶。"));

        String onlyConstraints = ConversationServiceImpl.deriveConciseTitle("（预算30元以内，优先同一家校内自提点现货）");
        assertFalse(onlyConstraints.isBlank(), "全约束回退后标题不应为空");
        assertTrue(onlyConstraints.length() <= 22, "回退标题长度不得超过 22 字");

        String longPrompt = "请你帮我搭配一套包含无糖饮品、低脂全麦面包、酸奶和新鲜水果的校内宿舍健康早餐方案（预算30元以内，优先同一家校内自提点现货）";
        String condensed = ConversationServiceImpl.deriveConciseTitle(longPrompt);
        assertFalse(condensed.contains("预算30元以内"));
        assertFalse(condensed.contains("优先同一家"));
        assertTrue(condensed.length() <= 22, "紧凑标题必须 <= 22 字，实际=" + condensed);

        // 验证新建会话自动采用紧凑标题，且后续轮次更新 summary 时剥离约束后缀、不超过 120 字且绝不覆盖已有 title。
        Map<String, ConversationVO> store = new LinkedHashMap<>();
        IConversationRepository repo = new IConversationRepository() {
            @Override
            public void createConversation(ConversationVO c) {
                store.put(c.id(), c);
            }

            @Override
            public ConversationVO conversation(String id) {
                return store.get(id);
            }

            @Override
            public List<ConversationVO> conversations(String user, int offset, int size) {
                return store
                    .values()
                    .stream()
                    .filter(c -> user.equals(c.userId()))
                    .toList();
            }

            @Override
            public List<MessageVO> messages(String conversation, int limit) {
                return List.of();
            }

            @Override
            public void append(MessageVO message) {}

            @Override
            public boolean updateActivity(String id, String actor, Instant lastActiveAt, String summary) {
                ConversationVO cur = store.get(id);
                if (cur == null || !actor.equals(cur.userId())) return false;
                store.put(id, new ConversationVO(cur.id(), cur.userId(), cur.title(), cur.createdAt(), lastActiveAt, summary));
                return true;
            }

            @Override
            public boolean claimTurn(String id, String actor, String token) {
                return true;
            }

            @Override
            public boolean finishTurn(ConversationTurnVO turn) {
                return true;
            }

            @Override
            public void releaseTurn(ConversationTurnVO turn) {}

            @Override
            public ConversationTurnStatusVO turnStatus(String id, String actor) {
                return new ConversationTurnStatusVO(id, "IDLE", null);
            }

            @Override
            public boolean requestTurnCancel(String id, String actor) {
                return false;
            }

            @Override
            public boolean renameConversation(String id, String actor, String title) {
                ConversationVO cur = store.get(id);
                if (cur == null || !actor.equals(cur.userId())) return false;
                store.put(id, new ConversationVO(cur.id(), cur.userId(), title, cur.createdAt(), cur.lastActiveAt(), cur.summary()));
                return true;
            }
        };
        ConversationServiceImpl service = new ConversationServiceImpl(repo, clock);
        ConversationTurnVO turn1 = service.beginTurn("buyer-1", null, "请帮我低糖清爽健康早餐搭配（预算30元以内，优先同一家校内自提点现货）");
        assertEquals("低糖清爽健康早餐搭配", store.get(turn1.conversationId()).title());

        String followUp = "换成无糖拿铁并加一盒蓝莓（预算30元以内，优先同一家校内自提点现货）" + "补充偏好说明".repeat(30);
        service.appendTurn(turn1, followUp, "已按偏好调整方案", "fp-1");
        ConversationVO afterTurn1 = store.get(turn1.conversationId());
        assertEquals("低糖清爽健康早餐搭配", afterTurn1.title(), "后续轮次绝不得覆盖已有会话标题");
        assertFalse(afterTurn1.summary().contains("优先同一家"), "summary 应剥离注入约束后缀");
        assertTrue(afterTurn1.summary().length() <= 120, "summary 长度必须 <= 120 字");
    }

    @Test
    void patchRenameConversationEnforcesOwnershipValidationAndPreservesTitleOnFollowUp() throws Exception {
        Map<String, ConversationVO> store = new LinkedHashMap<>();
        IConversationRepository repo = new IConversationRepository() {
            @Override
            public void createConversation(ConversationVO c) {
                store.put(c.id(), c);
            }

            @Override
            public ConversationVO conversation(String id) {
                return store.get(id);
            }

            @Override
            public List<ConversationVO> conversations(String user, int offset, int size) {
                return store
                    .values()
                    .stream()
                    .filter(c -> user.equals(c.userId()))
                    .toList();
            }

            @Override
            public List<MessageVO> messages(String conversation, int limit) {
                return List.of();
            }

            @Override
            public void append(MessageVO message) {}

            @Override
            public boolean updateActivity(String id, String actor, Instant lastActiveAt, String summary) {
                ConversationVO cur = store.get(id);
                if (cur == null || !actor.equals(cur.userId())) return false;
                store.put(id, new ConversationVO(cur.id(), cur.userId(), cur.title(), cur.createdAt(), lastActiveAt, summary));
                return true;
            }

            @Override
            public boolean claimTurn(String id, String actor, String token) {
                return true;
            }

            @Override
            public boolean finishTurn(ConversationTurnVO turn) {
                return true;
            }

            @Override
            public void releaseTurn(ConversationTurnVO turn) {}

            @Override
            public ConversationTurnStatusVO turnStatus(String id, String actor) {
                return new ConversationTurnStatusVO(id, "IDLE", null);
            }

            @Override
            public boolean requestTurnCancel(String id, String actor) {
                return false;
            }

            @Override
            public boolean renameConversation(String id, String actor, String title) {
                ConversationVO cur = store.get(id);
                if (cur == null || !actor.equals(cur.userId())) return false;
                store.put(id, new ConversationVO(cur.id(), cur.userId(), title, cur.createdAt(), cur.lastActiveAt(), cur.summary()));
                return true;
            }
        };
        ConversationServiceImpl service = new ConversationServiceImpl(repo, clock);
        ConversationVO created = service.conversation("buyer-owner", null, "帮我配早餐（预算20元以内）");
        String convId = created.id();

        IUserAccountService accounts = mock(IUserAccountService.class);
        ShoppingAiCaseImpl aiCase = new ShoppingAiCaseImpl(
            service,
            mock(IProposalService.class),
            mock(IAiEnginePort.class),
            mock(IKnowledgeCase.class),
            mock(ICatalogService.class),
            mock(IInventoryService.class),
            accounts,
            clock,
            mock(IConversationTurnCase.class),
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", "")
        );
        ShoppingAiController controller = new ShoppingAiController();
        ReflectionTestUtils.setField(controller, "shopping", aiCase);
        ObjectMapper mapper = new ObjectMapper();
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller)
            .setControllerAdvice(new cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler(mapper))
            .build();
        Principal owner = () -> "buyer-owner";
        Principal intruder = () -> "buyer-other";

        // 1. 本人重命名成功并返回更新后的 ConversationResponseDTO（自动清理首尾空白）
        mvc.perform(
            MockMvcRequestBuilders.patch("/api/v1/ai/conversations/{conversationId}", convId)
                .principal(owner)
                .contentType(MediaType.APPLICATION_JSON)
                .content(mapper.writeValueAsString(new RenameConversationRequestDTO("  我的考试周早餐方案  ")))
        )
            .andExpect(MockMvcResultMatchers.status().isOk())
            .andExpect(MockMvcResultMatchers.jsonPath("$.code").value(ResponseCode.SUCCESS.getCode()))
            .andExpect(MockMvcResultMatchers.jsonPath("$.data.id").value(convId))
            .andExpect(MockMvcResultMatchers.jsonPath("$.data.title").value("我的考试周早餐方案"));

        // 2. 非归属人或不存在会话被拒绝（NOT_FOUND / G0001），未登录被拒绝（AUTH_UNAUTHENTICATED / A0004）
        mvc.perform(
            MockMvcRequestBuilders.patch("/api/v1/ai/conversations/{conversationId}", convId)
                .principal(intruder)
                .contentType(MediaType.APPLICATION_JSON)
                .content(mapper.writeValueAsString(new RenameConversationRequestDTO("越权修改标题")))
        )
            .andExpect(MockMvcResultMatchers.status().isNotFound())
            .andExpect(MockMvcResultMatchers.jsonPath("$.code").value(ResponseCode.NOT_FOUND.getCode()));
        assertEquals("我的考试周早餐方案", store.get(convId).title());

        mvc.perform(
            MockMvcRequestBuilders.patch("/api/v1/ai/conversations/{conversationId}", convId)
                .contentType(MediaType.APPLICATION_JSON)
                .content(mapper.writeValueAsString(new RenameConversationRequestDTO("匿名请求")))
        )
            .andExpect(MockMvcResultMatchers.status().isUnauthorized())
            .andExpect(MockMvcResultMatchers.jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));

        // 3. 空白、控制字符、超长（> 60 字）标题被拒绝（ILLEGAL_PARAMETER / 0002）
        for (String badTitle : List.of("   ", "含换行\n标题", "标".repeat(61))) {
            mvc.perform(
                MockMvcRequestBuilders.patch("/api/v1/ai/conversations/{conversationId}", convId)
                    .principal(owner)
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(mapper.writeValueAsString(new RenameConversationRequestDTO(badTitle)))
            )
                .andExpect(MockMvcResultMatchers.status().isBadRequest())
                .andExpect(MockMvcResultMatchers.jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        }

        // 4. 后续轮次提交绝不覆盖用户手动重命名后的标题
        ConversationTurnVO nextTurn = service.beginTurn("buyer-owner", convId, "再来一瓶无糖乌龙茶（同店自提）");
        service.appendTurn(nextTurn, "再来一瓶无糖乌龙茶（同店自提）", "已为你推荐无糖乌龙茶。", "fp-2");
        assertEquals("我的考试周早餐方案", store.get(convId).title(), "后续提问不得覆盖用户重命名的标题");
        assertEquals("再来一瓶无糖乌龙茶", store.get(convId).summary());
    }
}
