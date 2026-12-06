package cn.bugstack.ai.domain.shoppingai.model.agent;

import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.types.enums.ResponseCode;

/** 消费者自提就绪查询请求；不包含买家、商户覆盖或动态核销码签发参数。 */
public record AgentPickupReadinessRequestVO(String tool, String version, String orderId, int limit) {
    public static final String TOOL = AgentToolRegistry.CHECK_PICKUP_READINESS;
    public static final String VERSION = AgentToolRegistry.VERSION;
    public static final int DEFAULT_LIMIT = 5;
    public static final int MAX_LIMIT = 10;
    public static final int MAX_ORDER_ID_LENGTH = 64;

    public AgentPickupReadinessRequestVO(String orderId) {
        this(TOOL, VERSION, orderId, DEFAULT_LIMIT);
    }

    public AgentPickupReadinessRequestVO(String orderId, int limit) {
        this(TOOL, VERSION, orderId, limit);
    }

    public AgentPickupReadinessRequestVO {
        require(TOOL.equals(tool), ResponseCode.ILLEGAL_PARAMETER);
        require(VERSION.equals(version), ResponseCode.ILLEGAL_PARAMETER);
        if (orderId != null) {
            orderId = text(orderId, "订单编号", MAX_ORDER_ID_LENGTH);
        }
        require(limit >= 1 && limit <= MAX_LIMIT, ResponseCode.ILLEGAL_PARAMETER);
    }
}
