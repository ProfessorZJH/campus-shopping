package cn.bugstack.ai.cases.shoppingai;

import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import java.util.List;
import java.util.Map;

public interface IProposalConfirmationCase {
    ProposalVO confirm(String actor, String id, List<String> selected);

    /** 确认提案并可选按 SKU 指定加购数量（1..99），缺省回退提案默认数量；实时复验 MySQL 可售库存。 */
    default ProposalVO confirm(String actor, String id, List<String> selected, Map<String, Integer> itemQuantities) {
        if (itemQuantities == null || itemQuantities.isEmpty()) {
            return confirm(actor, id, selected);
        }
        throw new cn.bugstack.ai.types.exception.AppException(cn.bugstack.ai.types.enums.ResponseCode.ILLEGAL_PARAMETER);
    }
}
