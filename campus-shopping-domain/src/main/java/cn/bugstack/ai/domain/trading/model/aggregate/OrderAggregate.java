package cn.bugstack.ai.domain.trading.model.aggregate;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.OrderStatusEnumVO;
import cn.bugstack.ai.domain.trading.model.valobj.PickupSlotPolicy;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Instant;
import java.util.*;

/**
 * 订单聚合：金额和状态在服务端维护，外部不能任意 setStatus。
 */
public final class OrderAggregate {

    private final String id, buyerId, merchantId, storeId, pickupStoreName, pickupLocation, buyerRemark, pickupSlot;
    private String paymentChannel, paymentTradeNo;
    private final List<OrderItemEntity> items;
    private final long totalCent;
    private final Instant deadline, createdAt;
    private OrderStatusEnumVO status;

    /** 兼容旧调用；未提供快照时明确保存为空，不读取当前门店资料。 */
    public OrderAggregate(
        String id,
        String buyerId,
        String merchantId,
        String storeId,
        List<OrderItemEntity> items,
        String status,
        Instant deadline,
        Instant createdAt
    ) {
        this(id, buyerId, merchantId, storeId, "", "", "", "IMMEDIATE", "", "", items, status, deadline, createdAt);
    }

    public OrderAggregate(
        String id,
        String buyerId,
        String merchantId,
        String storeId,
        String pickupStoreName,
        String pickupLocation,
        List<OrderItemEntity> items,
        String status,
        Instant deadline,
        Instant createdAt
    ) {
        this(id, buyerId, merchantId, storeId, pickupStoreName, pickupLocation, "", "IMMEDIATE", "", "", items, status, deadline, createdAt);
    }

    public OrderAggregate(
        String id,
        String buyerId,
        String merchantId,
        String storeId,
        String pickupStoreName,
        String pickupLocation,
        String buyerRemark,
        String pickupSlot,
        String paymentChannel,
        String paymentTradeNo,
        List<OrderItemEntity> items,
        String status,
        Instant deadline,
        Instant createdAt
    ) {
        this.id = cleanId(id, "订单ID", 64);
        this.buyerId = cleanId(buyerId, "买家ID", 64);
        this.merchantId = cleanId(merchantId, "商户ID", 64);
        this.storeId = cleanId(storeId, "门店ID", 64);
        this.pickupStoreName = cleanOptional(pickupStoreName, 100);
        this.pickupLocation = cleanOptional(pickupLocation, 200);
        this.buyerRemark = cleanOptional(buyerRemark, 200);
        this.pickupSlot = PickupSlotPolicy.normalize(pickupSlot);
        this.paymentChannel = cleanOptional(paymentChannel, 24);
        this.paymentTradeNo = cleanOptional(paymentTradeNo, 64);
        require(items != null && !items.isEmpty() && items.size() <= 20, ResponseCode.ILLEGAL_PARAMETER);
        Set<String> seen = new HashSet<>();
        List<OrderItemEntity> normalizedItems = new ArrayList<>(items.size());
        long total = 0;
        for (OrderItemEntity item : items) {
            require(item != null, ResponseCode.ILLEGAL_PARAMETER);
            String cleanSkuId = cleanId(item.skuId(), "SKU", 64);
            require(
                seen.add(cleanSkuId) && item.quantity() > 0 && item.quantity() <= 99 && item.unitPriceCent() > 0 && item.unitPriceCent() <= 100000000L,
                ResponseCode.ILLEGAL_PARAMETER
            );
            normalizedItems.add(
                cleanSkuId.equals(item.skuId())
                    ? item
                    : new OrderItemEntity(cleanSkuId, item.title(), item.specKey(), item.unitPriceCent(), item.quantity(), item.imageUrl())
            );
            total = Math.addExact(total, Math.multiplyExact(item.unitPriceCent(), (long) item.quantity()));
        }
        require(total > 0, ResponseCode.ILLEGAL_PARAMETER);
        this.items = List.copyOf(normalizedItems);
        this.totalCent = total;
        this.status = OrderStatusEnumVO.fromCode(status);
        this.deadline = Objects.requireNonNull(deadline);
        this.createdAt = Objects.requireNonNull(createdAt);
    }

    public void requireBuyer(String actor) {
        require(actor != null && buyerId.equals(actor), ResponseCode.AUTH_FORBIDDEN);
    }

    public void requireMerchant(String merchant) {
        require(merchant != null && merchantId.equals(merchant), ResponseCode.AUTH_FORBIDDEN);
    }

    /** 备货与签发自提凭证仅允许在已支付未终态订单上执行。 */
    public void requirePaidForFulfillment() {
        require(status == OrderStatusEnumVO.PAID, ResponseCode.ORDER_STATE_INVALID);
    }

    /** 核销入口仅允许已支付订单执行及已完成订单幂等重放，拒绝待付款/已取消/已退款终态。 */
    public void requirePickupVerifiable() {
        require(status == OrderStatusEnumVO.PAID || status == OrderStatusEnumVO.COMPLETED, ResponseCode.ORDER_STATE_INVALID);
    }

    /** 仅已核销完成订单允许评价。 */
    public void requireCompletedForReview() {
        require(status == OrderStatusEnumVO.COMPLETED, ResponseCode.ORDER_STATE_INVALID);
    }

    /** 退款金额必须严格大于 0 且不得超过订单实付总额。 */
    public void requireValidRefundAmount(long amountCent) {
        require(amountCent > 0 && amountCent <= totalCent, ResponseCode.ILLEGAL_PARAMETER);
    }

    /**
     * 已支付/完成的重复付款返回原状态，退款或取消后不能再付款。
     */
    public boolean pay(Instant now) {
        return pay(now, "WECHAT_PAY", "");
    }

    public boolean pay(Instant now, String channel, String tradeNo) {
        Objects.requireNonNull(now, "当前时间不能为空");
        require(channel == null || !hasControlChar(channel), ResponseCode.ILLEGAL_PARAMETER);
        String normalizedChannel = channel == null || channel.isBlank() ? "WECHAT_PAY" : channel.strip().toUpperCase(Locale.ROOT);
        require(Set.of("WECHAT_PAY", "ALIPAY", "CAMPUS_CARD").contains(normalizedChannel), ResponseCode.ILLEGAL_PARAMETER);
        String cleanTradeNo = cleanOptional(tradeNo, 64);
        if (status == OrderStatusEnumVO.PAID || status == OrderStatusEnumVO.COMPLETED) return false;
        require(status == OrderStatusEnumVO.PENDING_PAYMENT, ResponseCode.ORDER_STATE_INVALID);
        require(now.isBefore(deadline), ResponseCode.ORDER_EXPIRED);
        this.paymentChannel = normalizedChannel;
        this.paymentTradeNo = cleanTradeNo;
        status = OrderStatusEnumVO.PAID;
        return true;
    }

    public boolean cancel() {
        if (status == OrderStatusEnumVO.CANCELED) return false;
        require(status == OrderStatusEnumVO.PENDING_PAYMENT, ResponseCode.ORDER_STATE_INVALID);
        status = OrderStatusEnumVO.CANCELED;
        return true;
    }

    public boolean expire(Instant now) {
        Objects.requireNonNull(now, "当前时间不能为空");
        if (status != OrderStatusEnumVO.PENDING_PAYMENT || now.isBefore(deadline)) return false;
        status = OrderStatusEnumVO.CANCELED;
        return true;
    }

    public void complete() {
        require(status == OrderStatusEnumVO.PAID, ResponseCode.ORDER_STATE_INVALID);
        status = OrderStatusEnumVO.COMPLETED;
    }

    public void refund() {
        require(status == OrderStatusEnumVO.PAID, ResponseCode.ORDER_STATE_INVALID);
        status = OrderStatusEnumVO.REFUNDED;
    }

    private static String cleanId(String value, String field, int max) {
        require(value != null && !hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, max);
    }

    private static String cleanOptional(String value, int max) {
        if (value == null) return "";
        require(!hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return optional(value, max);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    public String getId() {
        return id;
    }

    public String getBuyerId() {
        return buyerId;
    }

    public String getMerchantId() {
        return merchantId;
    }

    public String getStoreId() {
        return storeId;
    }

    public String getPickupStoreName() {
        return pickupStoreName;
    }

    public String getPickupLocation() {
        return pickupLocation;
    }

    public String getBuyerRemark() {
        return buyerRemark;
    }

    public String getPickupSlot() {
        return pickupSlot;
    }

    public PickupSlotPolicy.SlotMetadata pickupSlotMetadata() {
        return PickupSlotPolicy.describe(pickupSlot);
    }

    public String getPaymentChannel() {
        return paymentChannel;
    }

    public String getPaymentTradeNo() {
        return paymentTradeNo;
    }

    public List<OrderItemEntity> getItems() {
        return items;
    }

    public long getTotalCent() {
        return totalCent;
    }

    public String getStatus() {
        return status.getCode();
    }

    public OrderStatusEnumVO state() {
        return status;
    }

    public boolean isTerminal() {
        return status == OrderStatusEnumVO.COMPLETED || status == OrderStatusEnumVO.CANCELED || status == OrderStatusEnumVO.REFUNDED;
    }

    public void requirePaidForRefund() {
        require(status == OrderStatusEnumVO.PAID, ResponseCode.REFUND_STATE_INVALID);
    }

    public Instant getDeadline() {
        return deadline;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }
}
