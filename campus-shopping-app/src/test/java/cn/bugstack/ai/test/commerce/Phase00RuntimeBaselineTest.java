package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.api.dto.ChatRequestDTO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiTurnDiagnosticsVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.service.GenUiBlockHydrator;
import cn.bugstack.ai.domain.shoppingai.service.ShoppingAnswerPolicy;
import cn.bugstack.ai.trigger.http.AiStreamEndpoint;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.security.Principal;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Phase 00 回归测试：水合角标跨店修复、否定式声明防误杀与 SSE 建流前严格校验。 */
class Phase00RuntimeBaselineTest {

    @Test
    void multiStoreProposalItemsMustNotBeLabeledSameStore() {
        ProposalItemVO tea = new ProposalItemVO("sku-tea", "m-east", "东方树叶乌龙茶", "500ml", 550L, 1L, 1, "", "prod-1", "清爽无糖");
        ProposalItemVO coffee = new ProposalItemVO("sku-coffee", "m-west", "美式黑咖啡", "268ml", 650L, 1L, 1, "", "prod-2", "提神黑咖");
        List<MessageBlockVO> blocks = GenUiBlockHydrator.buildFinalAuthorityBlocks(
            List.of(),
            "跨店推荐",
            Map.of("sku-tea", tea, "sku-coffee", coffee),
            Map.of("sku-tea", 10L, "sku-coffee", 10L),
            List.of(tea, coffee),
            null,
            2000L,
            List.of(),
            true,
            false,
            GenUiBlockHydrator.AuthorityMetadata.EMPTY
        );
        MessageBlockVO proposalBlock = blocks
            .stream()
            .filter(b -> b.isUi() && GenUiBlockHydrator.COMP_PROPOSAL_CARDS.equals(b.component()))
            .findFirst()
            .orElseThrow();
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> items = (List<Map<String, Object>>) proposalBlock.props().get("items");
        assertEquals(2, items.size());
        for (Map<String, Object> row : items) {
            assertNotEquals("同店现货", row.get("badge"), "跨店组合不得误标为同店现货");
        }
    }

    @Test
    void negatedOrderDisclaimerPassesWhileFakeExecutionStillBlocked() {
        assertTrue(ShoppingAnswerPolicy.isSafeNaturalAnswer("推荐三得利无糖乌龙茶，确认后只加入购物车，不会自动完成下单或付款。"));
        assertTrue(ShoppingAnswerPolicy.isSafeNaturalAnswer("当前尚未支付，确认提案仅加购。"));
        assertFalse(ShoppingAnswerPolicy.isSafeNaturalAnswer("已为您完成下单并已付款，请前往取餐。"));
        assertFalse(ShoppingAnswerPolicy.isSafeNaturalAnswer("已自动加购并扣款成功。"));
    }

    @Test
    void streamEndpointRejectsOversizedOrControlCharConversationIdPreStream() {
        AiStreamEndpoint endpoint = new AiStreamEndpoint();
        Principal actor = () -> "buyer-phase00";

        ChatRequestDTO tooLong = new ChatRequestDTO();
        tooLong.setQuestion("帮我推荐无糖乌龙茶");
        tooLong.setConversationId("c".repeat(65));
        AppException exLong = assertThrows(AppException.class, () -> endpoint.stream(tooLong, actor));
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), exLong.getCode());

        ChatRequestDTO ctrl = new ChatRequestDTO();
        ctrl.setQuestion("帮我推荐无糖乌龙茶");
        ctrl.setConversationId("conv-\n123");
        AppException exCtrl = assertThrows(AppException.class, () -> endpoint.stream(ctrl, actor));
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), exCtrl.getCode());
    }

    @Test
    void diagnosticsValueObjectPreservesSixStateFieldsCleanly() {
        AiTurnDiagnosticsVO d = new AiTurnDiagnosticsVO(
            "REAL_LLM_PARSE_FALLBACK",
            "GENUI_PARSE_FAILED",
            "FALLBACK_BLOCKS",
            2,
            "api.deepseek.com",
            "deepseek-chat",
            180,
            64,
            244,
            null,
            1,
            "LLM",
            "部分块解析失败",
            false,
            null
        );
        AiTurnDiagnosticsVO updated = d.withOutcome("GUARDRAIL_REWRITE", "JAVA_GUARDRAIL_TEXT_REWRITE", "LLM", "已复验改写", true, "MILVUS_TIMEOUT");
        assertEquals("GUARDRAIL_REWRITE", updated.answerSource());
        assertEquals("JAVA_GUARDRAIL_TEXT_REWRITE", updated.fallbackReason());
        assertEquals(244, updated.totalTokens());
        assertEquals(Boolean.TRUE, updated.vectorDegraded());
        assertEquals("MILVUS_TIMEOUT", updated.vectorDegradeReason());
    }

    @Test
    void diagnosticsMergeAuxLedgerDistinguishesPrimaryAuxRetriesAndMissingUsage() {
        AiTurnDiagnosticsVO primary = new AiTurnDiagnosticsVO(
            "REAL_LLM",
            null,
            "OK",
            0,
            "api.deepseek.com",
            "deepseek-reasoner",
            300,
            120,
            420,
            null,
            1,
            "LLM",
            null,
            false,
            null,
            1,
            0,
            2,
            1,
            1,
            0,
            40,
            0,
            "COMPLETE",
            "PROVIDER_USAGE"
        );
        AiTurnDiagnosticsVO recallAuxMissingUsage = new AiTurnDiagnosticsVO(
            "REAL_LLM",
            null,
            "NOT_APPLICABLE",
            0,
            "api.deepseek.com",
            "deepseek-reasoner",
            null,
            null,
            null,
            null,
            1,
            null,
            null,
            null,
            null,
            0,
            1,
            1,
            0,
            1,
            0,
            null,
            1,
            "UNKNOWN",
            "UNKNOWN"
        );
        AiTurnDiagnosticsVO merged = primary.mergeAuxLedger(recallAuxMissingUsage);
        assertEquals(1, merged.primaryLlmCalls());
        assertEquals(1, merged.auxLlmCalls());
        assertEquals(2, merged.llmCalls());
        assertEquals(3, merged.upstreamHttpRequests());
        assertEquals(1, merged.retryCount());
        assertEquals(2, merged.succeededCalls());
        assertEquals(0, merged.failedCalls());
        assertEquals(420, merged.totalTokens());
        assertEquals(40, merged.reasoningTokens());
        assertEquals(1, merged.usageMissingCalls());
        assertEquals("PARTIAL", merged.usageStatus());
        assertEquals("PROVIDER_USAGE", merged.usageSource());
    }
}
