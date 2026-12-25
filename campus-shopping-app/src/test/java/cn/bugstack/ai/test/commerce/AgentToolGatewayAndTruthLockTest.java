package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.agent.AgentToolContracts.*;
import cn.bugstack.ai.cases.shoppingai.agent.AgentToolGateway;
import cn.bugstack.ai.cases.shoppingai.agent.TurnCapabilityTokenService;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.cases.trading.model.OrderPage;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuSpecAttributesVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogCandidateQuery;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/**
 * 验证 Agent v5 权威只读/草稿工具网关（Tasks 2.1, 2.2, 2.3）：
 * - 目录检索、SKU 详情、脱敏订单（物理无取件码）、确定性凑单试算；
 * - 内部知识文档物理零外发气闸（external_allowed=0 原文与标题零字节泄漏）；
 * - 真相先锁草稿（缺货/超预算结构化反馈 + 锁定有序槽位 + HMAC 签名兜底验签）。
 */
class AgentToolGatewayAndTruthLockTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private static SkuOfferVO offer(String skuId, String merchantId, String title, long priceCent, String sugarLevel, String flavor, Integer ml) {
        return new SkuOfferVO(
            skuId,
            "prod-" + skuId,
            merchantId,
            "store-" + merchantId,
            title,
            ml != null ? ml + "ml" : "标准装",
            priceCent,
            3L,
            "PUBLISHED",
            "ACTIVE",
            "/img/" + skuId + ".png",
            title + "描述",
            "drink",
            new ProductAttributesVO(flavor, sugarLevel, "none", List.of(), List.of("dorm"), List.of(), List.of(), "品牌A"),
            new SkuSpecAttributesVO(ml, null, 1, null, null, null, null, null)
        );
    }

    @Test
    void searchCatalogAndUserContextMaskPickupPin() throws Exception {
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        IProposalService proposals = mock(IProposalService.class);
        IOrderQueryCase orderQuery = mock(IOrderQueryCase.class);
        IMerchantService merchants = mock(IMerchantService.class);

        SkuOfferVO tea = offer("sku-tea", "m-east", "东方树叶乌龙茶", 450L, "sugar_free", "original", 500);
        SkuOfferVO spicy = offer("sku-spicy", "m-east", "辣味豆干", 500L, "regular", "spicy", null);

        when(catalog.candidateRecall(anyList(), eq(200))).thenReturn(
            List.of(new ProductCandidateSnapshot("prod-sku-tea", List.of("sku-tea")), new ProductCandidateSnapshot("prod-sku-spicy", List.of("sku-spicy")))
        );
        when(catalog.availableOffers(anyList())).thenReturn(List.of(tea, spicy));
        when(inventory.stocks(anyList())).thenReturn(
            List.of(new StockVO("m-east", "store-m-east", "sku-tea", 12, 0, 1L), new StockVO("m-east", "store-m-east", "sku-spicy", 8, 0, 1L))
        );
        when(merchants.findAll(anyList())).thenReturn(
            List.of(new MerchantVO("m-east", "app-1", "东区便利店", "food", "ACTIVE", "store-m-east", "东区一食堂", "东区1楼", "", "07:30-22:30", ""))
        );

        OrderReadModel order = new OrderReadModel(
            "ord-100",
            "u-1",
            "m-east",
            "store-m-east",
            "东区一食堂",
            "东区1楼",
            "",
            "IMMEDIATE",
            "SIMULATED",
            "tx-1",
            false,
            "PAID",
            450L,
            Instant.now().plusSeconds(900),
            Instant.now(),
            List.of(new OrderItemEntity("sku-tea", "东方树叶乌龙茶", "500ml", 450L, 1, "")),
            "东区便利店",
            new PickupVO("pk-1", "ord-100", "m-east", "store-m-east", "u-1", "READY", "hash1", Instant.now().plusSeconds(3600), "987654", "pinhash"),
            null,
            List.of()
        );
        when(orderQuery.mine("u-1", null, 1, 5)).thenReturn(new OrderPage(List.of(order), 1L));

        AgentToolGateway gw = new AgentToolGateway(
            catalog,
            inventory,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            proposals,
            orderQuery,
            merchants,
            "cap-sec",
            "svc-sec"
        );
        TurnCapabilityTokenService.Claims claims = new TurnCapabilityTokenService.Claims("u-1", "c-1", "t-1", "fp-1", Instant.now().plusSeconds(300));

        SearchCatalogResponse catRes = gw.searchCatalog(
            claims,
            new SearchCatalogRequest(
                "无糖乌龙茶",
                "drink",
                null,
                1000L,
                Map.of("sugarLevel", List.of("sugar_free")),
                Map.of("flavor", List.of("spicy")),
                List.of(),
                List.of(),
                "price_asc",
                8
            )
        );
        assertEquals(1, catRes.items().size());
        assertEquals("sku-tea", catRes.items().get(0).skuId());
        assertEquals("¥0.90/100ml", catRes.items().get(0).unitPriceLabel());

        GetUserContextResponse ctx = gw.getUserContext(claims, new GetUserContextRequest(List.of("orders"), null));
        String serialized = MAPPER.writeValueAsString(ctx);
        assertFalse(serialized.contains("987654"), "取件码绝对不得出现在工具上下文响应中");
        assertEquals(1, ctx.recentOrders().size());
        assertEquals("ord-100", ctx.recentOrders().get(0).orderId());
    }

    @Test
    void searchPolicyPhysicallyRedactsInternalKnowledgeZeroEgress() throws Exception {
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        IProposalService proposals = mock(IProposalService.class);

        KnowledgeScopeVO pubScope = new KnowledgeScopeVO("doc-pub", "东区自提营业时间说明", "PUBLIC", "base-pub", null);
        KnowledgeScopeVO intScope = new KnowledgeScopeVO("doc-int", "绝密内部风控红线手册", "MERCHANT_INTERNAL", "base-int", "m-east");
        List<KnowledgeScopeVO> scope = List.of(pubScope, intScope);
        String fp = AgentToolGateway.computeScopeFingerprint(scope);

        when(knowledge.readableScope("u-1")).thenReturn(scope);
        when(knowledge.citationDocuments(eq("u-1"), anyList())).thenReturn(
            List.of(
                new KnowledgeDocumentVO(
                    "doc-pub",
                    "root-pub",
                    "base-pub",
                    "东区自提营业时间说明",
                    null,
                    "PUBLIC",
                    2,
                    "PUBLISHED",
                    "READY",
                    "东区便利店自提营业时间为每日 07:30 至 22:30。",
                    "",
                    Instant.now()
                ),
                new KnowledgeDocumentVO(
                    "doc-int",
                    "root-int",
                    "base-int",
                    "绝密内部风控红线手册",
                    "m-east",
                    "MERCHANT_INTERNAL",
                    1,
                    "PUBLISHED",
                    "READY",
                    "INTERNAL_SECRET_BODY_DO_NOT_LEAK_9911 退货黑名单阈值规则",
                    "",
                    Instant.now()
                )
            )
        );

        AgentToolGateway gw = new AgentToolGateway(
            catalog,
            inventory,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            proposals,
            null,
            null,
            "cap-sec",
            "svc-sec"
        );
        TurnCapabilityTokenService.Claims claims = new TurnCapabilityTokenService.Claims("u-1", "c-1", "t-1", fp, Instant.now().plusSeconds(300));

        SearchPolicyResponse res = gw.searchPolicy(
            claims,
            new SearchPolicyRequest(
                "营业时间与退货规则",
                4,
                List.of(new PolicyHitCandidate("doc-pub", "ck-1", 0, 0.9), new PolicyHitCandidate("doc-int", "ck-2", 0, 0.85))
            )
        );
        assertTrue(res.hasRedactedInternal());
        assertEquals(2, res.items().size());
        String wireJson = MAPPER.writeValueAsString(res);
        assertTrue(wireJson.contains("东区自提营业时间说明"));
        assertFalse(wireJson.contains("绝密内部风控红线手册"), "内部文档标题绝不能外发给模型");
        assertFalse(wireJson.contains("INTERNAL_SECRET_BODY_DO_NOT_LEAK_9911"), "内部文档正文绝不能外发给模型");
        assertTrue(
            res
                .items()
                .stream()
                .anyMatch(it -> it.redacted() && "INTERNAL#1".equals(it.docRef()) && it.title() == null && it.snippet() == null)
        );
    }

    @Test
    void commitDraftRejectsOutOfStockAndOverBudgetThenLocksWithVerifiedSignature() {
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        IProposalService proposals = mock(IProposalService.class);

        SkuOfferVO a = offer("sku-a", "m-east", "商品A", 800L, "sugar_free", "original", 500);
        SkuOfferVO b = offer("sku-b", "m-east", "商品B", 900L, "low_sugar", "sweet", 300);
        SkuOfferVO c = offer("sku-c", "m-east", "商品C", 1500L, "regular", "savory", null);
        when(catalog.availableOffers(anyList())).thenReturn(List.of(a, b, c));
        when(inventory.stocks(anyList())).thenReturn(
            List.of(
                new StockVO("m-east", "store-m-east", "sku-a", 0, 0, 1L),
                new StockVO("m-east", "store-m-east", "sku-b", 10, 0, 1L),
                new StockVO("m-east", "store-m-east", "sku-c", 5, 0, 1L)
            )
        );

        AgentToolGateway gw = new AgentToolGateway(
            catalog,
            inventory,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            proposals,
            null,
            null,
            "cap-sec",
            "svc-sec"
        );
        TurnCapabilityTokenService.Claims claims = new TurnCapabilityTokenService.Claims("u-1", "c-1", "t-1", "fp-1", Instant.now().plusSeconds(300));

        // 1. 并发售罄 -> REJECTED_WITH_FEEDBACK
        CommitDraftResponse oos = gw.commitRecommendationDraft(
            claims,
            new CommitDraftRequest(
                "测试方案",
                List.of(new DraftItemInput("sku-a", 1, "首选", "清爽无糖"), new DraftItemInput("sku-b", 1, "搭配", "高性价比")),
                2000L,
                List.of(),
                List.of(),
                "native"
            )
        );
        assertEquals("REJECTED_WITH_FEEDBACK", oos.status());
        assertNull(oos.draft());
        assertEquals("OUT_OF_STOCK", oos.rejections().get(0).code());

        // 2. 超预算 -> REJECTED_WITH_FEEDBACK (EXCEEDS_BUDGET)
        CommitDraftResponse overBudget = gw.commitRecommendationDraft(
            claims,
            new CommitDraftRequest(
                "超预算测试",
                List.of(new DraftItemInput("sku-b", 1, null, "好喝"), new DraftItemInput("sku-c", 1, null, "顶饱")),
                2000L,
                List.of(),
                List.of(),
                "native"
            )
        );
        assertEquals("REJECTED_WITH_FEEDBACK", overBudget.status());
        assertEquals("EXCEEDS_BUDGET", overBudget.rejections().get(0).code());

        // 3. 模型自愈重选 sku-b × 2 (1800 <= 2000) -> LOCKED + 有序槽位 + HMAC 验签通过
        CommitDraftResponse locked = gw.commitRecommendationDraft(
            claims,
            new CommitDraftRequest(
                "东区20元实惠饮品",
                List.of(new DraftItemInput("sku-b", 2, "同店现货", "总价不超20元")),
                2000L,
                List.of("价格", "糖度"),
                List.of(),
                "intelligent_ui"
            )
        );
        assertEquals("LOCKED", locked.status());
        assertNotNull(locked.draft());
        assertEquals(1800L, locked.draft().totalCent());
        assertEquals(200L, locked.draft().remainingBudgetCent());
        assertEquals(1, locked.draft().items().get(0).slot());
        assertEquals("intelligent_ui", locked.draft().renderMode());
        assertTrue(gw.verifySignedDraftPayload(claims, locked.draft()));

        // 验证缓存提取与跨实例签名验签
        assertTrue(gw.consumeLockedDraft(claims, locked.draft().draftId()).isPresent());
        assertTrue(gw.consumeLockedDraft(claims, locked.draft().draftId()).isEmpty());
        assertTrue(gw.verifySignedDraftPayload(claims, locked.draft()));
    }
}
