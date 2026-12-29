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
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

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

        // 验证超过 512 缓存容量时仅淘汰最老槽位，绝不 clear() 误杀其他并发活跃用户草稿
        CommitDraftResponse recentDraft = null;
        TurnCapabilityTokenService.Claims recentClaims = null;
        for (int i = 0; i < 530; i++) {
            TurnCapabilityTokenService.Claims cN = new TurnCapabilityTokenService.Claims("u-" + i, "c-" + i, "t-" + i, "fp-1", Instant.now().plusSeconds(300));
            CommitDraftResponse r = gw.commitRecommendationDraft(
                cN,
                new CommitDraftRequest("并发草稿" + i, List.of(new DraftItemInput("sku-b", 1, null, "ok")), 2000L, List.of(), List.of(), "native")
            );
            assertEquals("LOCKED", r.status());
            if (i == 510) {
                recentDraft = r;
                recentClaims = cN;
            }
        }
        assertNotNull(recentDraft);
        assertTrue(gw.consumeLockedDraft(recentClaims, recentDraft.draft().draftId()).isPresent(), "扩容淘汰不得误杀较新的并发活跃用户草稿");

        // 红队验签：跨实例/缓存淘汰恢复必须绑定每一条 SKU 的价格、数量、商户、版本与预算，禁止篡改价格/SKU 绕过 HMAC
        @SuppressWarnings("unchecked")
        Map<String, Object> validWire = MAPPER.convertValue(locked.draft(), Map.class);
        assertTrue(gw.verifyAndRecoverSignedDraft(claims, validWire).isPresent(), "未篡改的签名草稿应允许安全恢复");

        @SuppressWarnings("unchecked")
        Map<String, Object> tamperedPriceWire = MAPPER.convertValue(locked.draft(), Map.class);
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> tamperedItems = (List<Map<String, Object>>) tamperedPriceWire.get("items");
        tamperedItems.get(0).put("priceCent", 1L);
        tamperedPriceWire.put("totalCent", 2L);
        assertTrue(gw.verifyAndRecoverSignedDraft(claims, tamperedPriceWire).isEmpty(), "篡改 priceCent 必须被条目级 HMAC 拦截");

        @SuppressWarnings("unchecked")
        Map<String, Object> tamperedSkuWire = MAPPER.convertValue(locked.draft(), Map.class);
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> tamperedSkuItems = (List<Map<String, Object>>) tamperedSkuWire.get("items");
        tamperedSkuItems.get(0).put("skuId", "sku-c");
        assertTrue(gw.verifyAndRecoverSignedDraft(claims, tamperedSkuWire).isEmpty(), "篡改 skuId 必须被条目级 HMAC 拦截");

        // 全字段 drf-sig-v3 验签：篡改 title / specKey / imageUrl / reason / planTitle / renderMode / sameStore 均须拒绝
        for (String field : List.of("title", "specKey", "imageUrl", "reason")) {
            @SuppressWarnings("unchecked")
            Map<String, Object> wire = MAPPER.convertValue(locked.draft(), Map.class);
            @SuppressWarnings("unchecked")
            List<Map<String, Object>> items = (List<Map<String, Object>>) wire.get("items");
            items.get(0).put(field, "tampered-" + field);
            assertTrue(gw.verifyAndRecoverSignedDraft(claims, wire).isEmpty(), "篡改条目字段 " + field + " 必须被全字段 HMAC 拦截");
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> tamperedPlanTitle = MAPPER.convertValue(locked.draft(), Map.class);
        tamperedPlanTitle.put("planTitle", "被篡改方案名");
        assertTrue(gw.verifyAndRecoverSignedDraft(claims, tamperedPlanTitle).isEmpty(), "篡改 planTitle 必须被全字段 HMAC 拦截");
        @SuppressWarnings("unchecked")
        Map<String, Object> tamperedRenderMode = MAPPER.convertValue(locked.draft(), Map.class);
        tamperedRenderMode.put("renderMode", "native");
        assertTrue(gw.verifyAndRecoverSignedDraft(claims, tamperedRenderMode).isEmpty(), "篡改 renderMode 必须被全字段 HMAC 拦截");
        @SuppressWarnings("unchecked")
        Map<String, Object> tamperedSameStore = MAPPER.convertValue(locked.draft(), Map.class);
        tamperedSameStore.put("sameStore", false);
        assertTrue(gw.verifyAndRecoverSignedDraft(claims, tamperedSameStore).isEmpty(), "篡改 sameStore 必须被全字段 HMAC 拦截");

        // 含分隔符标题签发与权威目录回填验证（恢复时以实时目录商品元数据覆盖）
        CommitDraftResponse delimDraft = gw.commitRecommendationDraft(
            claims,
            new CommitDraftRequest("东区|精选:20元", List.of(new DraftItemInput("sku-b", 1, null, "好喝|实惠:推荐")), 2000L, List.of(), List.of(), "native")
        );
        assertEquals("LOCKED", delimDraft.status());
        @SuppressWarnings("unchecked")
        Map<String, Object> delimWire = MAPPER.convertValue(delimDraft.draft(), Map.class);
        SkuOfferVO updatedB = offer("sku-b", "m-east", "商品B权威新名", 900L, "low_sugar", "sweet", 350);
        when(catalog.availableOffers(anyList())).thenReturn(List.of(updatedB));
        var recovered = gw.verifyAndRecoverSignedDraft(claims, delimWire);
        assertTrue(recovered.isPresent(), "含分隔符的合法签名草稿应恢复成功");
        assertEquals("商品B权威新名", recovered.get().proposalItems().get(0).title(), "跨实例恢复必须以权威目录实时元数据回填");
        assertEquals("350ml", recovered.get().proposalItems().get(0).specKey());
        assertEquals("/img/sku-b.png", recovered.get().proposalItems().get(0).imageUrl());

        // 若实时目录返回非空集合但该 SKU 已下架/缺失，必须拒绝恢复
        when(catalog.availableOffers(anyList())).thenReturn(List.of(a));
        assertTrue(gw.verifyAndRecoverSignedDraft(claims, delimWire).isEmpty(), "实时目录确认 SKU 已缺失时应拒绝恢复");

        // S2: 若实时目录返回空集合（草稿内全部 SKU 均已下架/删除），同样必须拒绝恢复，严禁跳过回填放行旧快照
        when(catalog.availableOffers(anyList())).thenReturn(List.of());
        assertTrue(gw.verifyAndRecoverSignedDraft(claims, delimWire).isEmpty(), "实时目录返回空集合（全部下架）时必须拒绝恢复");

        // 实时目录价格或报价版本已变更时，跨实例恢复必须拒绝旧价快照，防止展示过期价格
        SkuOfferVO repricedB = offer("sku-b", "m-east", "商品B涨价后", 950L, "low_sugar", "sweet", 350);
        when(catalog.availableOffers(anyList())).thenReturn(List.of(repricedB));
        assertTrue(gw.verifyAndRecoverSignedDraft(claims, delimWire).isEmpty(), "实时目录价格已变化时必须拒绝恢复旧价草稿");

        SkuOfferVO bumpedVersionB = new SkuOfferVO(
            "sku-b",
            "prod-sku-b",
            "m-east",
            "store-m-east",
            "商品B新版本",
            "350ml",
            900L,
            2L,
            "PUBLISHED",
            "ACTIVE",
            "/img/sku-b.png",
            "desc",
            "drink",
            ProductAttributesVO.empty(),
            null
        );
        when(catalog.availableOffers(anyList())).thenReturn(List.of(bumpedVersionB));
        assertTrue(gw.verifyAndRecoverSignedDraft(claims, delimWire).isEmpty(), "实时目录 quoteVersion 已递增时必须拒绝恢复旧版本草稿");
    }

    @Test
    void searchCatalogComputesUnitPriceFromSpecAttributesAndSpecKeyFallback() {
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        IProposalService proposals = mock(IProposalService.class);
        IMerchantService merchants = mock(IMerchantService.class);

        SkuOfferVO withAttr = new SkuOfferVO(
            "sku-attr",
            "prod-attr",
            "m-east",
            "store-m-east",
            "结构化属性乌龙茶",
            "999ml 干扰规格",
            900L,
            1L,
            "PUBLISHED",
            "ACTIVE",
            "/img/a.png",
            "desc",
            "drink",
            ProductAttributesVO.empty(),
            new SkuSpecAttributesVO(500, null, 2, null, null, null, null, null)
        );
        SkuOfferVO specMl = specOnlyOffer("sku-ml", "无糖茉莉茶", "500ml 单瓶", 450L);
        SkuOfferVO specLargeMl = specOnlyOffer("sku-lml", "大瓶乌龙茶", "900ml 大瓶", 600L);
        SkuOfferVO specLiter = specOnlyOffer("sku-l", "分享装苏打水", "1.25L 分享装", 500L);
        SkuOfferVO specMultiTimes = specOnlyOffer("sku-mx", "提装矿泉水", "550ml×6 提装", 1320L);
        SkuOfferVO specMultiStar = specOnlyOffer("sku-ms", "整提气泡水", "550ml*6", 1650L);
        SkuOfferVO specGram = specOnlyOffer("sku-g", "坚果小包", "150g 独立小包", 600L);
        SkuOfferVO specKg = specOnlyOffer("sku-kg", "大袋燕麦", "1.5kg", 3000L);
        SkuOfferVO specCount = specOnlyOffer("sku-cnt", "中性笔套装", "4支装", 1200L);
        SkuOfferVO specBottles = specOnlyOffer("sku-btl", "酸奶整排", "6瓶装", 1800L);
        SkuOfferVO specPlain = specOnlyOffer("sku-plain", "笔记本", "标准装", 500L);

        List<SkuOfferVO> allOffers = List.of(
            withAttr,
            specMl,
            specLargeMl,
            specLiter,
            specMultiTimes,
            specMultiStar,
            specGram,
            specKg,
            specCount,
            specBottles,
            specPlain
        );
        when(catalog.candidateRecall(anyList(), eq(200))).thenReturn(
            allOffers
                .stream()
                .map(o -> new ProductCandidateSnapshot(o.productId(), List.of(o.skuId())))
                .toList()
        );
        when(catalog.availableOffers(anyList())).thenReturn(allOffers);
        when(inventory.stocks(anyList())).thenReturn(
            allOffers
                .stream()
                .map(o -> new StockVO("m-east", "store-m-east", o.skuId(), 10, 0, 1L))
                .toList()
        );
        when(merchants.findAll(anyList())).thenReturn(
            List.of(new MerchantVO("m-east", "app-1", "东区便利店", "food", "ACTIVE", "store-m-east", "东区", "东区1楼", "", "08:00-22:00", ""))
        );

        AgentToolGateway gw = new AgentToolGateway(
            catalog,
            inventory,
            knowledge,
            new KnowledgeEgressPolicy("", ""),
            proposals,
            null,
            merchants,
            "cap-sec",
            "svc-sec"
        );
        TurnCapabilityTokenService.Claims claims = new TurnCapabilityTokenService.Claims("u-1", "c-1", "t-1", "fp-1", Instant.now().plusSeconds(300));

        SearchCatalogResponse res = gw.searchCatalog(
            claims,
            new SearchCatalogRequest("", null, null, null, Map.of(), Map.of(), List.of(), List.of(), "price_asc", 20)
        );
        Map<String, String> bySku = new java.util.HashMap<>();
        for (CatalogItemView item : res.items()) {
            bySku.put(item.skuId(), item.unitPriceLabel());
        }
        assertEquals("¥0.90/100ml", bySku.get("sku-attr"), "skuSpecAttributes 优先于 specKey");
        assertEquals("¥0.90/100ml", bySku.get("sku-ml"));
        assertEquals("¥0.67/100ml", bySku.get("sku-lml"));
        assertEquals("¥0.40/100ml", bySku.get("sku-l"));
        assertEquals("¥0.40/100ml", bySku.get("sku-mx"));
        assertEquals("¥0.50/100ml", bySku.get("sku-ms"));
        assertEquals("¥4.00/100g", bySku.get("sku-g"));
        assertEquals("¥2.00/100g", bySku.get("sku-kg"));
        assertEquals("¥3.00/支", bySku.get("sku-cnt"));
        assertEquals("¥3.00/瓶", bySku.get("sku-btl"));
        assertEquals("", bySku.get("sku-plain"));
    }

    @Test
    @SuppressWarnings("unchecked")
    void multiCategorySearchCatalogExtractsBothDrinkAndFoodTermsWithinEightTermCap() {
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        IProposalService proposals = mock(IProposalService.class);
        IOrderQueryCase orderQuery = mock(IOrderQueryCase.class);
        IMerchantService merchants = mock(IMerchantService.class);

        when(catalog.candidateRecall(anyList(), eq(200))).thenReturn(List.of());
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

        gw.searchCatalog(
            claims,
            new SearchCatalogRequest(
                "25元以内帮我配一杯冰美式和一份解馋小食",
                null,
                null,
                null,
                Map.of(),
                Map.of(),
                List.of(),
                List.of(),
                List.of(),
                "relevance",
                12
            )
        );
        gw.searchCatalog(
            claims,
            new SearchCatalogRequest(
                "预算30元以内，帮我配一份今晚宿舍熬夜写代码的夜宵和无糖饮品，顺便看下怎么搭最划算",
                null,
                null,
                null,
                Map.of(),
                Map.of(),
                List.of(),
                List.of(),
                List.of(),
                "relevance",
                12
            )
        );

        ArgumentCaptor<List<String>> termsCaptor = ArgumentCaptor.forClass(List.class);
        verify(catalog, times(2)).candidateRecall(termsCaptor.capture(), eq(200));
        List<List<String>> capturedTerms = termsCaptor.getAllValues();
        assertEquals(2, capturedTerms.size());
        for (List<String> terms : capturedTerms) {
            assertTrue(terms.size() <= 8, "CatalogService 词数上限 8: " + terms);
            assertTrue(terms.stream().allMatch(t -> t.length() >= 2 && t.length() <= 20), "词长须为 2..20: " + terms);
            assertTrue(terms.contains("drink") || terms.contains("美式") || terms.contains("乌龙"), "须包含饮品/咖啡召回词: " + terms);
            assertTrue(terms.contains("food") || terms.contains("零食") || terms.contains("泡面"), "须包含夜宵/零食召回词: " + terms);
        }
    }

    @Test
    void emptySecretDerivesIndependentEphemeralSigningKeys() {
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        IProposalService proposals = mock(IProposalService.class);

        SkuOfferVO tea = offer("sku-ephem", "m-east", "无糖茶", 450L, "sugar_free", "original", 500);
        when(catalog.availableOffers(anyList())).thenReturn(List.of(tea));
        when(inventory.stocks(anyList())).thenReturn(List.of(new StockVO("m-east", "store-m-east", "sku-ephem", 10, 0, 1L)));

        AgentToolGateway gwEmpty = new AgentToolGateway(catalog, inventory, knowledge, new KnowledgeEgressPolicy("", ""), proposals, null, null, "", "");
        AgentToolGateway gwBlank = new AgentToolGateway(catalog, inventory, knowledge, new KnowledgeEgressPolicy("", ""), proposals, null, null, null, "   ");
        TurnCapabilityTokenService.Claims claims = new TurnCapabilityTokenService.Claims("u-1", "c-1", "t-1", "fp-1", Instant.now().plusSeconds(300));

        CommitDraftResponse locked = gwEmpty.commitRecommendationDraft(
            claims,
            new CommitDraftRequest("测试临时密钥", List.of(new DraftItemInput("sku-ephem", 1, null, "现货")), 1000L, List.of(), List.of(), "native")
        );
        assertEquals("LOCKED", locked.status());
        assertNotNull(locked.draft());
        assertTrue(gwEmpty.verifySignedDraftPayload(claims, locked.draft()));
        assertFalse(gwBlank.verifySignedDraftPayload(claims, locked.draft()), "空串/空白密钥必须派生独立随机临时密钥，不得退化为固定公开 HMAC 密钥");
    }

    @Test
    void simulateCartPlanValidatesInputsMergesDuplicatesAndEnforcesExplicitSkuCap() {
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        IProposalService proposals = mock(IProposalService.class);

        List<SkuOfferVO> offers = new ArrayList<>();
        List<StockVO> stocks = new ArrayList<>();
        for (int i = 1; i <= 21; i++) {
            String id = "sku-" + i;
            offers.add(offer(id, "m-east", "商品" + i, 300L, "sugar_free", "original", 500));
            stocks.add(new StockVO("m-east", "store-m-east", id, i == 1 ? 5 : 10, 0, 1L));
        }
        when(catalog.availableOffers(anyList())).thenAnswer(inv -> {
            List<String> ids = inv.getArgument(0);
            return offers
                .stream()
                .filter(o -> ids.contains(o.skuId()))
                .toList();
        });
        when(inventory.stocks(anyList())).thenAnswer(inv -> {
            List<String> ids = inv.getArgument(0);
            return stocks
                .stream()
                .filter(s -> ids.contains(s.skuId()))
                .toList();
        });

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

        // 1. 拒绝 null 元素与非法数量（<=0 / >99）
        AppException nullElemEx = assertThrows(AppException.class, () ->
            gw.simulateCartPlan(claims, new SimulateCartPlanRequest(Arrays.asList(new CartPlanItemInput("sku-1", 1), null), 2000L, false, "none"))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), nullElemEx.getCode());

        AppException negQtyEx = assertThrows(AppException.class, () ->
            gw.simulateCartPlan(claims, new SimulateCartPlanRequest(List.of(new CartPlanItemInput("sku-1", -1)), 2000L, false, "none"))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), negQtyEx.getCode());

        AppException overQtyEx = assertThrows(AppException.class, () ->
            gw.simulateCartPlan(claims, new SimulateCartPlanRequest(List.of(new CartPlanItemInput("sku-1", 100)), 2000L, false, "none"))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), overQtyEx.getCode());

        // 2. 重复 SKU 合并数量校验库存（sku-1 库存 5，重复 3+3=6 必须判 INSUFFICIENT_STOCK 且不重复计行）
        SimulateCartPlanResponse dupRes = gw.simulateCartPlan(
            claims,
            new SimulateCartPlanRequest(List.of(new CartPlanItemInput("sku-1", 3), new CartPlanItemInput("sku-1", 3)), 5000L, false, "none")
        );
        assertFalse(dupRes.valid());
        assertEquals(1, dupRes.lines().size());
        assertEquals(6, dupRes.lines().get(0).requestedQty());
        assertEquals(1800L, dupRes.totalCent());
        assertEquals("INSUFFICIENT_STOCK", dupRes.lines().get(0).issueCode());

        // 3. 12 款不同有效 SKU（>10 且 <=20）必须全部正常试算，禁止静默截断为 UNAVAILABLE
        List<CartPlanItemInput> twelveItems = new ArrayList<>();
        for (int i = 1; i <= 12; i++) {
            twelveItems.add(new CartPlanItemInput("sku-" + i, 1));
        }
        SimulateCartPlanResponse twelveRes = gw.simulateCartPlan(claims, new SimulateCartPlanRequest(twelveItems, 5000L, true, "none"));
        assertTrue(twelveRes.valid());
        assertEquals(12, twelveRes.lines().size());
        assertTrue(twelveRes.lines().stream().allMatch(CartPlanLineEvaluation::ok));
        assertEquals(3600L, twelveRes.totalCent());

        // 4. 超过上限 20 款不同 SKU 必须显式返回 ILLEGAL_PARAMETER
        List<CartPlanItemInput> twentyOneItems = new ArrayList<>();
        for (int i = 1; i <= 21; i++) {
            twentyOneItems.add(new CartPlanItemInput("sku-" + i, 1));
        }
        AppException overCapEx = assertThrows(AppException.class, () ->
            gw.simulateCartPlan(claims, new SimulateCartPlanRequest(twentyOneItems, 10000L, false, "none"))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), overCapEx.getCode());
    }

    @Test
    void searchCatalogHandlesNullValuesInRequiredAndExcludedAttributesWithoutNpe() {
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        IProposalService proposals = mock(IProposalService.class);

        SkuOfferVO tea = offer("sku-tea", "m-east", "无糖乌龙茶", 450L, "sugar_free", "original", 500);
        SkuOfferVO spicy = offer("sku-spicy", "m-east", "香辣面", 600L, "sugar_free", "spicy", 500);
        when(catalog.candidateRecall(anyList(), eq(200))).thenReturn(
            List.of(new ProductCandidateSnapshot("prod-sku-tea", List.of("sku-tea")), new ProductCandidateSnapshot("prod-sku-spicy", List.of("sku-spicy")))
        );
        when(catalog.availableOffers(anyList())).thenReturn(List.of(tea, spicy));
        when(inventory.stocks(anyList())).thenReturn(
            List.of(new StockVO("m-east", "store-m-east", "sku-tea", 10, 0, 1L), new StockVO("m-east", "store-m-east", "sku-spicy", 10, 0, 1L))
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

        Map<String, List<String>> required = new LinkedHashMap<>();
        required.put("sugarLevel", Arrays.asList(null, "sugar_free"));
        required.put("brand", Collections.singletonList(null));
        Map<String, List<String>> excluded = new LinkedHashMap<>();
        excluded.put("flavor", Arrays.asList(null, "spicy"));

        SearchCatalogResponse res = gw.searchCatalog(
            claims,
            new SearchCatalogRequest("无糖", null, null, null, required, excluded, List.of(), List.of(), "relevance", 10)
        );
        assertEquals(1, res.items().size());
        assertEquals("sku-tea", res.items().get(0).skuId());
    }

    private static SkuOfferVO specOnlyOffer(String skuId, String title, String specKey, long priceCent) {
        return new SkuOfferVO(
            skuId,
            "prod-" + skuId,
            "m-east",
            "store-m-east",
            title,
            specKey,
            priceCent,
            1L,
            "PUBLISHED",
            "ACTIVE",
            "/img/" + skuId + ".png",
            title + "描述",
            "drink",
            ProductAttributesVO.empty(),
            null
        );
    }
}
