package cn.bugstack.ai.domain.shoppingai.model.agent;

import static cn.bugstack.ai.types.common.Checks.optional;
import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Instant;
import java.util.Set;

/** 单笔本人订单的自提就绪投影；仅保留非敏感取餐排队号，绝不包含动态核销码或令牌摘要。 */
public record AgentPickupReadinessItemVO(
    String orderId,
    String orderStatus,
    String pickupStatus,
    boolean readyForPickup,
    String pickupStoreName,
    String pickupLocation,
    String pickupSlot,
    String pickupQueueCode,
    String merchantName,
    Instant createdAt
) {
    public static final Set<String> PICKUP_STATUSES = Set.of("PREPARING", "READY", "PICKED_UP", "CANCELED", "NOT_READY");

    public AgentPickupReadinessItemVO {
        orderId = text(orderId, "订单编号", 64);
        orderStatus = AgentOrderStateVO.filter(orderStatus);
        require(!orderStatus.isEmpty(), ResponseCode.ILLEGAL_PARAMETER);
        pickupStatus = text(pickupStatus, "自提状态", 32);
        require(PICKUP_STATUSES.contains(pickupStatus), ResponseCode.ILLEGAL_PARAMETER);
        require(readyForPickup == "READY".equals(pickupStatus), ResponseCode.ILLEGAL_PARAMETER);
        pickupStoreName = text(pickupStoreName, "自提门店名称", 200);
        pickupLocation = optional(pickupLocation, 200);
        pickupSlot = optional(pickupSlot, 64);
        pickupQueueCode = optional(pickupQueueCode, 16);
        merchantName = text(merchantName, "商户名称", 200);
        require(createdAt != null, ResponseCode.ILLEGAL_PARAMETER);
    }
}
