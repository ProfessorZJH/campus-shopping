package cn.bugstack.ai.domain.trading.model.aggregate;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.OrderStatusEnumVO;
import cn.bugstack.ai.domain.trading.model.valobj.PickupSlotPolicy;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Instant;
import java.util.*;

/**
 * 订单聚合：金额、明细与状态转移矩阵均在服务端强约束，终态不可逆且外部不能任意 setStatus。
 */
public final class OrderAggregate {

    public static final int MAX_ITEM_COUNT = 20;
    public static final int MAX_ITEM_QUANTITY = 99;
    public static final long MIN_UNIT_PRICE_CENT = 1L;
    /** 单价上限 100 万元（分），结合最大单品件数与最大明细数防止金额溢出。 */
    public static final long MAX_UNIT_PRICE_CENT = 100_000_000L;
    private static final Set<String> SUPPORTED_PAYMENT_CHANNELS = Set.of("WECHAT_PAY", "ALIPAY", "CAMPUS_CARD");
    /** 显式有向状态转移表：终态（COMPLETED/CANCELED/REFUNDED）出边为空，绝不允许逆向迁移。 */
    private static final Map<OrderStatusEnumVO, Set<OrderStatusEnumVO>> ALLOWED_TRANSITIONS = Map.of(
        OrderStatusEnumVO.PENDING_PAYMENT,
        Set.of(OrderStatusEnumVO.PAID, OrderStatusEnumVO.CANCELED),
        OrderStatusEnumVO.PAID,
        Set.of(OrderStatusEnumVO.COMPLETED, OrderStatusEnumVO.REFUNDED),
        OrderStatusEnumVO.COMPLETED,
        Set.of(),
        OrderStatusEnumVO.CANCELED,
        Set.of(),
        OrderStatusEnumVO.REFUNDED,
        Set.of()
    );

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
        this.paymentChannel = cleanStoredPaymentChannel(paymentChannel);
        this.paymentTradeNo = cleanOptional(paymentTradeNo, 64);
        require(items != null && !items.isEmpty() && items.size() <= MAX_ITEM_COUNT, ResponseCode.ILLEGAL_PARAMETER);
        Set<String> seen = new HashSet<>();
        List<OrderItemEntity> normalizedItems = new ArrayList<>(items.size());
        long total = 0L;
        for (OrderItemEntity item : items) {
            require(item != null, ResponseCode.ILLEGAL_PARAMETER);
            String cleanSkuId = cleanId(item.skuId(), "SKU", 64);
            require(seen.add(cleanSkuId), ResponseCode.ILLEGAL_PARAMETER);
            String cleanTitle = cleanId(item.title(), "商品名称", 100);
            String cleanSpecKey = cleanId(item.specKey(), "规格", 100);
            String cleanImageUrl = cleanOptional(item.imageUrl(), 255);
            long lineTotal = exactLineTotalCent(item.unitPriceCent(), item.quantity());
            total = exactAddCent(total, lineTotal);
            normalizedItems.add(
                cleanSkuId.equals(item.skuId()) &&
                    cleanTitle.equals(item.title()) &&
                    cleanSpecKey.equals(item.specKey()) &&
                    cleanImageUrl.equals(item.imageUrl())
                    ? item
                    : new OrderItemEntity(cleanSkuId, cleanTitle, cleanSpecKey, item.unitPriceCent(), item.quantity(), cleanImageUrl)
            );
        }
        require(total > 0L, ResponseCode.ILLEGAL_PARAMETER);
        this.items = List.copyOf(normalizedItems);
        this.totalCent = total;
        this.status = OrderStatusEnumVO.fromCode(status);
        require(deadline != null && createdAt != null, ResponseCode.ILLEGAL_PARAMETER);
        this.deadline = deadline;
        this.createdAt = createdAt;
    }

    /** 精确计算单行成交金额（分），拒绝非正/越界单价、非正/超限件数与任何整数溢出。 */
    public static long exactLineTotalCent(long unitPriceCent, int quantity) {
        require(
            unitPriceCent >= MIN_UNIT_PRICE_CENT && unitPriceCent <= MAX_UNIT_PRICE_CENT && quantity > 0 && quantity <= MAX_ITEM_QUANTITY,
            ResponseCode.ILLEGAL_PARAMETER
        );
        return exactMultiplyCent(unitPriceCent, (long) quantity);
    }

    /** 精确乘法，捕获算术溢出并统一映射为 ILLEGAL_PARAMETER，绝不发生静默回绕。 */
    public static long exactMultiplyCent(long unitPriceCent, long quantity) {
        require(unitPriceCent > 0L && quantity > 0L, ResponseCode.ILLEGAL_PARAMETER);
        try {
            return Math.multiplyExact(unitPriceCent, quantity);
        } catch (ArithmeticException ex) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER, ex);
        }
    }

    /** 精确累加金额（分），捕获算术溢出并统一映射为 ILLEGAL_PARAMETER。 */
    public static long exactAddCent(long leftCent, long rightCent) {
        require(leftCent >= 0L && rightCent >= 0L, ResponseCode.ILLEGAL_PARAMETER);
        try {
            return Math.addExact(leftCent, rightCent);
        } catch (ArithmeticException ex) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER, ex);
        }
    }

    public void requireBuyer(String actor) {
        require(actor != null && !hasControlChar(actor) && buyerId.equals(actor), ResponseCode.AUTH_FORBIDDEN);
    }

    public void requireMerchant(String merchant) {
        require(merchant != null && !hasControlChar(merchant) && merchantId.equals(merchant), ResponseCode.AUTH_FORBIDDEN);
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
        require(now != null, ResponseCode.ILLEGAL_PARAMETER);
        require(channel == null || (!hasControlChar(channel) && channel.length() <= 24), ResponseCode.ILLEGAL_PARAMETER);
        String normalizedChannel = channel == null || channel.isBlank() ? "WECHAT_PAY" : channel.strip().toUpperCase(Locale.ROOT);
        require(SUPPORTED_PAYMENT_CHANNELS.contains(normalizedChannel), ResponseCode.ILLEGAL_PARAMETER);
        String cleanTradeNo = cleanOptional(tradeNo, 64);
        // 已支付/已完成幂等重放只返回 false，严禁改写原支付渠道或流水号。
        if (status == OrderStatusEnumVO.PAID || status == OrderStatusEnumVO.COMPLETED) return false;
        require(canTransitionTo(OrderStatusEnumVO.PAID), ResponseCode.ORDER_STATE_INVALID);
        require(now.isBefore(deadline), ResponseCode.ORDER_EXPIRED);
        this.paymentChannel = normalizedChannel;
        this.paymentTradeNo = cleanTradeNo;
        status = OrderStatusEnumVO.PAID;
        return true;
    }

    public boolean cancel() {
        if (status == OrderStatusEnumVO.CANCELED) return false;
        require(canTransitionTo(OrderStatusEnumVO.CANCELED), ResponseCode.ORDER_STATE_INVALID);
        status = OrderStatusEnumVO.CANCELED;
        return true;
    }

    public boolean expire(Instant now) {
        require(now != null, ResponseCode.ILLEGAL_PARAMETER);
        if (!canTransitionTo(OrderStatusEnumVO.CANCELED) || now.isBefore(deadline)) return false;
        status = OrderStatusEnumVO.CANCELED;
        return true;
    }

    public void complete() {
        require(canTransitionTo(OrderStatusEnumVO.COMPLETED), ResponseCode.ORDER_STATE_INVALID);
        status = OrderStatusEnumVO.COMPLETED;
    }

    public void refund() {
        require(canTransitionTo(OrderStatusEnumVO.REFUNDED), ResponseCode.ORDER_STATE_INVALID);
        status = OrderStatusEnumVO.REFUNDED;
    }

    /** 判定当前状态是否允许直接迁移到目标状态；终态对任意目标均返回 false。 */
    public boolean canTransitionTo(OrderStatusEnumVO target) {
        return target != null && ALLOWED_TRANSITIONS.getOrDefault(status, Set.of()).contains(target);
    }

    private static String cleanStoredPaymentChannel(String channel) {
        if (channel == null) return "";
        require(!hasControlChar(channel) && channel.length() <= 24, ResponseCode.ILLEGAL_PARAMETER);
        if (channel.isBlank()) return "";
        String normalized = channel.strip().toUpperCase(Locale.ROOT);
        require(SUPPORTED_PAYMENT_CHANNELS.contains(normalized), ResponseCode.ILLEGAL_PARAMETER);
        return normalized;
    }

    private static String cleanId(String value, String field, int max) {
        require(value != null && !hasControlChar(value) && value.length() <= max, ResponseCode.ILLEGAL_PARAMETER);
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
        return ALLOWED_TRANSITIONS.getOrDefault(status, Set.of()).isEmpty();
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
