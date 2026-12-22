package cn.bugstack.ai.domain.shoppingai.service;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.Test;

class GenUiOmegaHydrationTest {

    private static ProposalItemVO sampleQuote(String skuId, String title, long priceCent, long avail) {
        return new ProposalItemVO(skuId, "m-1", title, "500ml/瓶", priceCent, 2, 1, "/media/img1.png", "p-1", "无糖清爽", avail);
    }

    @Test
    void hydrateOmegaUiBlockBindsOnlyAuthoritativeJavaDataAndRejectsForbiddenCalls() {
        ProposalItemVO oolong = sampleQuote("sku-oolong", "无糖乌龙茶", 600L, 18L);
        Map<String, ProposalItemVO> quotes = Map.of("sku-oolong", oolong);
        Map<String, Long> avail = Map.of("sku-oolong", 18L);
        List<AiCitationVO> cites = List.of(new AiCitationVO("doc-1", "chk-1", "自提规则", "凭取件码自提", 0.95));
        GenUiBlockHydrator.AuthorityMetadata meta = new GenUiBlockHydrator.AuthorityMetadata(
            Map.of("m-1", "学一食堂店"),
            Map.of("sku-oolong", "drink"),
            Map.of("drink", "饮品"),
            Map.of("sku-oolong", Map.of("糖度", "无糖"))
        );

        String openui =
            "root = Stack([cons, section1, c], \"md\")\n" +
            "cons = ConstraintSummary(\"筛选条件\", [{\"label\":\"预算\",\"value\":\"30元\",\"met\":true}])\n" +
            "section1 = Section(\"推荐\", \"校内自提\", [c])\n" +
            "c = ProductCard(\"sku-oolong\", \"推荐\", \"主推\", 1, true, true)";
        Optional<MessageBlockVO> hydrated = GenUiBlockHydrator.hydrateDraftUiBlock(
            "blk-omega-1",
            GenUiBlockHydrator.COMP_OMEGA_UI,
            Map.of("openuiSource", openui, "streaming", true),
            quotes,
            avail,
            List.of(oolong),
            3000L,
            cites,
            null,
            false,
            false,
            meta
        );

        assertTrue(hydrated.isPresent());
        MessageBlockVO blk = hydrated.get();
        assertEquals("omega_ui", blk.component());
        assertEquals("genui-omega-v1", blk.props().get("protocolVersion"));
        assertEquals(false, blk.props().get("commitReady"));
        @SuppressWarnings("unchecked")
        Map<String, Object> authority = (Map<String, Object>) blk.props().get("authority");
        assertNotNull(authority);
        @SuppressWarnings("unchecked")
        Map<String, Map<String, Object>> itemsBySku = (Map<String, Map<String, Object>>) authority.get("itemsBySku");
        assertEquals(600L, itemsBySku.get("sku-oolong").get("priceCent"));
        assertEquals(18L, itemsBySku.get("sku-oolong").get("available"));
        assertEquals("学一食堂店", itemsBySku.get("sku-oolong").get("storeName"));
        assertEquals(false, authority.get("commitReady"));

        // Forbidden OrderStatus or script injection MUST be rejected
        assertTrue(
            GenUiBlockHydrator.hydrateDraftUiBlock(
                "blk-bad-1",
                GenUiBlockHydrator.COMP_OMEGA_UI,
                Map.of("openuiSource", "root = OrderStatus(\"fake\")"),
                quotes,
                avail,
                List.of(oolong),
                3000L,
                cites,
                null,
                false,
                false,
                meta
            ).isEmpty()
        );
        assertTrue(
            GenUiBlockHydrator.hydrateDraftUiBlock(
                "blk-bad-2",
                GenUiBlockHydrator.COMP_OMEGA_UI,
                Map.of("openuiSource", "root = Text(\"<script>alert(1)</script>\")"),
                quotes,
                avail,
                List.of(oolong),
                3000L,
                cites,
                null,
                false,
                false,
                meta
            ).isEmpty()
        );
    }

    @Test
    void bindCommittedProposalAndReconcileHistoryUpdateOmegaAuthorityWithoutLlmRecall() {
        ProposalItemVO oolong = sampleQuote("sku-oolong", "无糖乌龙茶", 600L, 18L);
        String openui = "root = Stack([c], \"md\")\nc = ProductCard(\"sku-oolong\", \"推荐\", \"主推\", 1, true, true)";
        List<MessageBlockVO> finals = GenUiBlockHydrator.buildFinalAuthorityBlocks(
            List.of(
                MessageBlockVO.markdown("blk-md-0", "为你推荐无糖乌龙茶。"),
                MessageBlockVO.ui("blk-omega-1", GenUiBlockHydrator.COMP_OMEGA_UI, Map.of("openuiSource", openui))
            ),
            "为你推荐无糖乌龙茶。",
            Map.of("sku-oolong", oolong),
            Map.of("sku-oolong", 18L),
            List.of(oolong),
            null,
            1000L,
            List.of(),
            false,
            false
        );
        // Should NOT append redundant duplicate legacy proposal_cards when omega_ui succeeded
        assertEquals(1L, finals.stream().filter(MessageBlockVO::isUi).count());
        assertEquals("omega_ui", finals.stream().filter(MessageBlockVO::isUi).findFirst().orElseThrow().component());

        // Bind committed proposal
        ProposalVO pending = new ProposalVO("prop-1", "u-1", "conv-1", "PENDING", List.of(oolong), "hash-1", Instant.now().plusSeconds(600));
        List<MessageBlockVO> bound = GenUiBlockHydrator.bindCommittedProposal(finals, pending);
        MessageBlockVO omegaBlk = bound.stream().filter(MessageBlockVO::isUi).findFirst().orElseThrow();
        @SuppressWarnings("unchecked")
        Map<String, Object> boundAuth = (Map<String, Object>) omegaBlk.props().get("authority");
        assertEquals("prop-1", boundAuth.get("proposalId"));
        assertEquals("PENDING", boundAuth.get("proposalStatus"));
        assertEquals(true, boundAuth.get("commitReady"));

        // History reconciliation updates status to CONFIRMED without LLM re-call
        ProposalVO confirmed = new ProposalVO("prop-1", "u-1", "conv-1", "CONFIRMED", List.of(oolong), "hash-1", Instant.now().plusSeconds(600));
        List<MessageBlockVO> reconciled = GenUiBlockHydrator.reconcileProposalBlocks(bound, Map.of("prop-1", confirmed), Instant.now());
        @SuppressWarnings("unchecked")
        Map<String, Object> recAuth = (Map<String, Object>) reconciled.stream().filter(MessageBlockVO::isUi).findFirst().orElseThrow().props().get("authority");
        assertEquals("CONFIRMED", recAuth.get("proposalStatus"));

        // Strip leaked :::ui[omega_ui] directive from plain text
        String stripped = GenUiBlockHydrator.stripFenceArtifacts("导语\n:::ui[omega_ui]\nroot = Text(\"hi\")\n:::\n尾注");
        assertFalse(stripped.contains("omega_ui"));
        assertTrue(stripped.contains("导语"));
    }
}
