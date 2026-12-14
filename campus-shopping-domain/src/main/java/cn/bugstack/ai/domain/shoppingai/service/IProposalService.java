package cn.bugstack.ai.domain.shoppingai.service;

import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import java.time.Instant;
import java.util.List;
import java.util.Map;

/** 按业务能力限定的领域端口。 */
public interface IProposalService {
    ProposalVO create(String actor, String conversation, List<ProposalItemVO> items, Instant expiresAt);
    ProposalVO proposal(String actor, String id);
    ProposalVO lockedProposal(String actor, String id);
    List<ProposalVO> proposals(String actor, String conversation);
    ProposalVO confirmSelection(String actor, String id, List<String> selected);

    /** 确认提案并支持可选按 SKU 覆盖加购数量；默认向后兼容仅实现三参确认的旧调用方。 */
    default ProposalVO confirmSelection(String actor, String id, List<String> selected, Map<String, Integer> itemQuantities) {
        if (itemQuantities == null || itemQuantities.isEmpty()) {
            return confirmSelection(actor, id, selected);
        }
        throw new cn.bugstack.ai.types.exception.AppException(cn.bugstack.ai.types.enums.ResponseCode.ILLEGAL_PARAMETER);
    }

    void reject(String actor, String id);
}
