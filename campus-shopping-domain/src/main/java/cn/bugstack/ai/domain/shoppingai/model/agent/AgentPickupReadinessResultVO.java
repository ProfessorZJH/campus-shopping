package cn.bugstack.ai.domain.shoppingai.model.agent;

import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.List;

/** 消费者本人订单自提就绪状态的只读查询结果。 */
public record AgentPickupReadinessResultVO(
    String tool,
    String version,
    boolean readOnly,
    String orderId,
    int limit,
    List<AgentPickupReadinessItemVO> items
) {
    public AgentPickupReadinessResultVO {
        require(AgentPickupReadinessRequestVO.TOOL.equals(tool), ResponseCode.ILLEGAL_PARAMETER);
        require(AgentPickupReadinessRequestVO.VERSION.equals(version), ResponseCode.ILLEGAL_PARAMETER);
        require(readOnly, ResponseCode.AUTH_FORBIDDEN);
        if (orderId != null) {
            orderId = text(orderId, "订单编号", AgentPickupReadinessRequestVO.MAX_ORDER_ID_LENGTH);
        }
        require(limit >= 1 && limit <= AgentPickupReadinessRequestVO.MAX_LIMIT, ResponseCode.ILLEGAL_PARAMETER);
        items = List.copyOf(items == null ? List.of() : items);
        require(items.size() <= (orderId != null ? 1 : limit), ResponseCode.REQUEST_TOO_LARGE);
    }
}
