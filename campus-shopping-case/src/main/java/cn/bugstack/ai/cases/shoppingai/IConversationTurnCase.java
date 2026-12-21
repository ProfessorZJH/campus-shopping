package cn.bugstack.ai.cases.shoppingai;

import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import java.time.Instant;
import java.util.List;

/** 模型回答完成后的短事务提交能力。 */
public interface IConversationTurnCase {
    ProposalVO complete(
        ConversationTurnVO turn,
        String question,
        String answer,
        List<ProposalItemVO> items,
        List<AiCitationVO> citations,
        Instant expiresAt,
        String fingerprint
    );

    /** 是否原生支持结构化 blocks[] 持久化；默认 false 以向后兼容仅 mock 7 参重载的历史测试。 */
    default boolean supportsMessageBlocks() {
        return false;
    }

    /** 是否原生支持单轮脱敏诊断元数据持久化；默认 false 以向后兼容仅 mock 8 参重载的历史测试。 */
    default boolean supportsTurnDiagnostics() {
        return false;
    }

    default ProposalVO complete(
        ConversationTurnVO turn,
        String question,
        String answer,
        List<ProposalItemVO> items,
        List<AiCitationVO> citations,
        List<MessageBlockVO> blocks,
        Instant expiresAt,
        String fingerprint
    ) {
        return complete(turn, question, answer, items, citations, expiresAt, fingerprint);
    }

    default ProposalVO complete(
        ConversationTurnVO turn,
        String question,
        String answer,
        List<ProposalItemVO> items,
        List<AiCitationVO> citations,
        List<MessageBlockVO> blocks,
        Instant expiresAt,
        String fingerprint,
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiTurnDiagnosticsVO diagnostics
    ) {
        return complete(turn, question, answer, items, citations, blocks, expiresAt, fingerprint);
    }

    default ProposalVO complete(ConversationTurnVO turn, String question, String answer, List<ProposalItemVO> items, Instant expiresAt, String fingerprint) {
        return complete(turn, question, answer, items, List.of(), expiresAt, fingerprint);
    }
}
