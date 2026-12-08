package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.domain.shoppingai.model.valobj.*;
import cn.bugstack.ai.domain.shoppingai.service.*;
import java.util.*;
import org.junit.jupiter.api.Test;

class PurchaseConstraintTest {

    @Test
    void multiItemBundleProposalsAreNotTruncatedAndRespectProposalSkuAndQuantityCaps() {
        List<ProposalItemVO> quotes = new ArrayList<>();
        List<AiRecommendationVO> recs = new ArrayList<>();
        Map<String, Long> stocks = new HashMap<>();
        for (int i = 1; i <= 12; i++) {
            String sku = "bundle-sku-" + i;
            quotes.add(new ProposalItemVO(sku, "m-1", "组合商品" + i, "标准装", 500L, 1L, 1));
            recs.add(new AiRecommendationVO(sku, 1, "组合互补项" + i));
            stocks.put(sku, 20L);
        }
        // ADR-02：废除旧单品截断，允许最多 10 个 SKU 的多品组合完整保留，同时截断超限恶意提案。
        List<ProposalItemVO> selected = RecommendationPolicy.select(recs, quotes, stocks);
        assertEquals(RecommendationPolicy.MAX_PROPOSAL_SKUS, selected.size());
        assertEquals("bundle-sku-1", selected.get(0).skuId());
        assertEquals("bundle-sku-10", selected.get(9).skuId());

        // 单提案总件数硬上限 <= 50 件：3 个 SKU 各 20 件（共 60 件）仅接受前 2 项（40 件），拦截第 3 项。
        List<AiRecommendationVO> heavyRecs = List.of(
            new AiRecommendationVO("bundle-sku-1", 20, "批量1"),
            new AiRecommendationVO("bundle-sku-2", 20, "批量2"),
            new AiRecommendationVO("bundle-sku-3", 20, "超限第3项")
        );
        List<ProposalItemVO> cappedByTotalQty = RecommendationPolicy.select(heavyRecs, quotes, stocks);
        assertEquals(2, cappedByTotalQty.size());
        assertEquals(40, cappedByTotalQty.stream().mapToInt(ProposalItemVO::quantity).sum());
    }

    @Test
    void adversarialPythonRecommendationsAreBlockedBySixStructuralTradeGuardrails() {
        var quotes = List.of(
            new ProposalItemVO("s1", "m-1", "全麦吐司", "切片装", 600L, 2L, 1),
            new ProposalItemVO("s2", "m-1", "植物燕麦奶", "250ml", 600L, 3L, 1),
            new ProposalItemVO("s-bad-price", "m-1", "异常零价", "默认", 0L, 1L, 1),
            new ProposalItemVO("s-bad-ver", "m-1", "异常负版本", "默认", 300L, -1L, 1)
        );
        var stocks = Map.of("s1", 5L, "s2", 5L, "s-bad-price", 5L, "s-bad-ver", 5L);

        // 1. 显式结构化 budgetMaxCent 实时累计核验（1000 分预算下 2×600 分仅接受首项；负预算全拒绝；防 Long 乘法溢出）
        var pair = List.of(new AiRecommendationVO("s1", 1, ""), new AiRecommendationVO("s2", 1, ""));
        assertEquals(1, RecommendationPolicy.select(pair, quotes, stocks, 1000L).size());
        assertEquals(2, RecommendationPolicy.select(pair, quotes, stocks, 1200L).size());
        assertTrue(RecommendationPolicy.select(pair, quotes, stocks, -1L).isEmpty());
        var hugeQuote = List.of(new ProposalItemVO("s-huge", "m-1", "超大价", "标准装", Long.MAX_VALUE, 1L, 1));
        assertTrue(RecommendationPolicy.select(List.of(new AiRecommendationVO("s-huge", 2, "")), hugeQuote, Map.of("s-huge", 10L), 10000L).isEmpty());

        // 2. 恶意 Python 返回幻觉 SKU、非法数量（0/-1/100）、超库存、零价、负版本与重复 SKU 全部被拦截
        var adversarial = List.of(
            new AiRecommendationVO("hallucinated-sku", 1, "编造"),
            new AiRecommendationVO("s-bad-price", 1, "零价"),
            new AiRecommendationVO("s-bad-ver", 1, "负版本"),
            new AiRecommendationVO("s1", 0, "零件"),
            new AiRecommendationVO("s1", -2, "负件"),
            new AiRecommendationVO("s1", 100, "超99件"),
            new AiRecommendationVO("s1", 6, "超实时库存5"),
            new AiRecommendationVO("s1", 2, "合法首项"),
            new AiRecommendationVO("s1", 1, "重复SKU")
        );
        var verified = RecommendationPolicy.select(adversarial, quotes, stocks, 2000L);
        assertEquals(1, verified.size());
        assertEquals("s1", verified.get(0).skuId());
        assertEquals(2, verified.get(0).quantity());
        assertEquals(600L, verified.get(0).priceCent());
        assertEquals(2L, verified.get(0).quoteVersion());
    }

    @Test
    void unverifiedAnswerCannotClaimPaymentOrRefund() {
        String safe = ShoppingAnswerPolicy.evidenceAnswer(List.of(new AiCitationVO("doc", "c", "退款规则", "请在订单页申请售后", 1)));
        assertTrue(safe.contains("申请售后"));
        assertFalse(safe.contains("已付款"));
        assertTrue(ShoppingAnswerPolicy.evidenceAnswer(List.of()).contains("未执行"));
    }

    @Test
    void mixedShoppingAndServiceInquiryAttachesAuthorizedKnowledgeBrief() {
        assertTrue(ShoppingAnswerPolicy.hasServiceInquiry("预算20元推荐无糖乌龙茶，顺便问自提几点关门？"));
        assertFalse(ShoppingAnswerPolicy.hasServiceInquiry("预算20元推荐两瓶无糖乌龙茶"));
        assertFalse(ShoppingAnswerPolicy.knowledgeQuestion("买两瓶无糖乌龙茶，顺便问下自提超时怎么处理？"));
        assertTrue(ShoppingAnswerPolicy.knowledgeQuestion("买了两瓶无糖乌龙茶，怎么申请退款？"));
        String brief = ShoppingAnswerPolicy.evidenceBrief(List.of(new AiCitationVO("doc-1", "c-1", "自提时间与售后规则", "每日08:00-22:30营业自提", 0.92)));
        assertTrue(brief.contains("《自提时间与售后规则》"));
        assertTrue(brief.contains("08:00-22:30"));
        assertEquals("", ShoppingAnswerPolicy.evidenceBrief(List.of()));
    }

    @Test
    void semanticRankControlsFusionInsteadOfMapIterationOrder() {
        var ranks = new HashMap<String, Integer>();
        ranks.put("semantic-late", 2);
        ranks.put("semantic-first", 1);
        assertEquals(List.of("semantic-first", "semantic-late"), RecommendationPolicy.fuse(List.of(), ranks));
    }
}
