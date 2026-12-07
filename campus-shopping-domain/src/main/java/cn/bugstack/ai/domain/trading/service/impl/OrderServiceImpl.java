package cn.bugstack.ai.domain.trading.service.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.trading.adapter.repository.IOrderRepository;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.*;
import cn.bugstack.ai.domain.trading.service.IOrderExpiryCoordinator;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.domain.trading.service.IOrderService;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.*;
import java.util.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

/** Order 领域能力；跨领域事务由 Case 编排。 */
@Service
public class OrderServiceImpl implements IOrderService, IOrderQueryService, IOrderExpiryCoordinator {

    private static final int MAX_BATCH_ORDER_IDS = 1000;
    private static final Set<String> VALID_PICKUP_STATES = Set.of("WAIT_PREP", "PREPARING", "READY", "COMPLETED", "CANCELED");

    private final IOrderRepository repository;
    private final Clock clock;

    public OrderServiceImpl(IOrderRepository repository, Clock clock) {
        this.repository = repository;
        this.clock = clock;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public String beginCheckout(String user, String key, String fingerprint) {
        String cleanUser = cleanId(user, "买家编号", 64);
        String cleanKey = cleanId(key, "幂等键", 64);
        String cleanFingerprint = cleanId(fingerprint, "请求指纹", 64);
        CheckoutRequestVO r = repository.begin(cleanUser, cleanKey, cleanFingerprint);
        require(
            r != null &&
                cleanFingerprint.equals(r.fingerprint()) &&
                (r.userId() == null || cleanUser.equals(r.userId())) &&
                (r.requestKey() == null || cleanKey.equals(r.requestKey())),
            ResponseCode.REQUEST_CONFLICT
        );
        return r.orderId() == null ? null : cleanId(r.orderId(), "订单编号", 64);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void finishCheckout(String user, String key, String orderId) {
        repository.finishRequest(cleanId(user, "买家编号", 64), cleanId(key, "幂等键", 64), cleanId(orderId, "订单编号", 64));
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public OrderAggregate create(String id, String buyer, String merchant, String store, List<OrderItemEntity> items, Instant deadline) {
        return create(id, buyer, merchant, store, "", "", items, deadline);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public OrderAggregate create(
        String id,
        String buyer,
        String merchant,
        String store,
        String pickupStoreName,
        String pickupLocation,
        List<OrderItemEntity> items,
        Instant deadline
    ) {
        return create(id, buyer, merchant, store, pickupStoreName, pickupLocation, "", "IMMEDIATE", items, deadline);
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public OrderAggregate create(
        String id,
        String buyer,
        String merchant,
        String store,
        String pickupStoreName,
        String pickupLocation,
        String buyerRemark,
        String pickupSlot,
        List<OrderItemEntity> items,
        Instant deadline
    ) {
        OrderAggregate o = new OrderAggregate(
            id,
            buyer,
            merchant,
            store,
            pickupStoreName,
            pickupLocation,
            buyerRemark,
            pickupSlot,
            "",
            "",
            items,
            "PENDING_PAYMENT",
            deadline,
            clock.instant()
        );
        repository.insert(o);
        return o;
    }

    @Override
    public OrderAggregate order(String id) {
        return loadOrder(id, false);
    }

    /** 付款、核销、取消等状态变更统一通过事务内锁定入口。 */
    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public OrderAggregate orderForUpdate(String id) {
        return loadOrder(id, true);
    }

    private OrderAggregate loadOrder(String id, boolean lock) {
        OrderAggregate o = repository.order(cleanId(id, "订单编号", 64), lock);
        require(o != null, ResponseCode.NOT_FOUND);
        return o;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void save(OrderAggregate order) {
        require(order != null, ResponseCode.ILLEGAL_PARAMETER);
        repository.save(order);
    }

    public List<OrderAggregate> orders(String buyer, String merchant, String status, int page, int size) {
        return orders(buyer, merchant, status, page, size, "");
    }

    public List<OrderAggregate> orders(String buyer, String merchant, String status, int page, int size, String q) {
        List<OrderAggregate> rows = repository.orders(
            cleanNullableId(buyer, 64),
            cleanNullableId(merchant, 64),
            cleanStatusFilter(status),
            offset(page, size),
            size,
            cleanOptional(q, 100)
        );
        return rows == null ? List.of() : rows;
    }

    @Override
    public List<OrderAggregate> orders(String buyer, String merchant, String status, int page, int size, String q, Instant since) {
        List<OrderAggregate> rows = repository.orders(
            cleanNullableId(buyer, 64),
            cleanNullableId(merchant, 64),
            cleanStatusFilter(status),
            offset(page, size),
            size,
            cleanOptional(q, 100),
            since
        );
        return rows == null ? List.of() : rows;
    }

    public long countOrders(String buyer, String merchant, String status) {
        return countOrders(buyer, merchant, status, "");
    }

    public long countOrders(String buyer, String merchant, String status, String q) {
        return repository.countOrders(cleanNullableId(buyer, 64), cleanNullableId(merchant, 64), cleanStatusFilter(status), cleanOptional(q, 100));
    }

    @Override
    public long countOrders(String buyer, String merchant, String status, String q, Instant since) {
        return repository.countOrders(cleanNullableId(buyer, 64), cleanNullableId(merchant, 64), cleanStatusFilter(status), cleanOptional(q, 100), since);
    }

    @Override
    public List<OrderAggregate> ordersByPickupState(String buyer, String merchant, String status, int page, int size, String q, String pickupState) {
        String requiredMerchant = cleanId(merchant, "商户编号", 64);
        List<OrderAggregate> rows = repository.ordersByPickupState(
            cleanNullableId(buyer, 64),
            requiredMerchant,
            cleanStatusFilter(status),
            offset(page, size),
            size,
            cleanOptional(q, 100),
            pickupStateFilter(pickupState)
        );
        return rows == null ? List.of() : rows;
    }

    @Override
    public long countOrdersByPickupState(String buyer, String merchant, String status, String q, String pickupState) {
        String requiredMerchant = cleanId(merchant, "商户编号", 64);
        return repository.countOrdersByPickupState(
            cleanNullableId(buyer, 64),
            requiredMerchant,
            cleanStatusFilter(status),
            cleanOptional(q, 100),
            pickupStateFilter(pickupState)
        );
    }

    private String cleanStatusFilter(String status) {
        if (status != null) {
            require(!hasControlChar(status) && status.length() <= 32, ResponseCode.ILLEGAL_PARAMETER);
        }
        return OrderStatusEnumVO.filter(status);
    }

    private String pickupStateFilter(String value) {
        if (value == null) return "";
        require(!hasControlChar(value) && value.length() <= 32, ResponseCode.ILLEGAL_PARAMETER);
        if (value.isBlank()) return "";
        String state = value.strip().toUpperCase(Locale.ROOT);
        require(VALID_PICKUP_STATES.contains(state), ResponseCode.ILLEGAL_PARAMETER);
        return state;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void recordPayment(OrderAggregate o) {
        require(o != null && o.getTotalCent() > 0, ResponseCode.ILLEGAL_PARAMETER);
        require(o.state() == OrderStatusEnumVO.PAID, ResponseCode.ORDER_STATE_INVALID);
        repository.payment(o.getId(), o.getTotalCent());
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void recordRefund(OrderAggregate o) {
        require(o != null, ResponseCode.ILLEGAL_PARAMETER);
        o.requireValidRefundAmount(o.getTotalCent());
        require(o.state() == OrderStatusEnumVO.PAID || o.state() == OrderStatusEnumVO.REFUNDED, ResponseCode.REFUND_STATE_INVALID);
        repository.refund(o.getId(), o.getTotalCent());
    }

    public List<String> expired() {
        List<String> rows = repository.expired(clock.instant());
        return rows == null ? List.of() : rows;
    }

    public List<String> expiredAfter(String after, int limit) {
        require(limit >= 1 && limit <= 100, ResponseCode.ILLEGAL_PARAMETER);
        List<String> rows = repository.expiredAfter(clock.instant(), cleanOptional(after, 64), limit);
        return rows == null ? List.of() : rows;
    }

    public Instant oldestExpired() {
        return repository.oldestExpired(clock.instant());
    }

    @Override
    public boolean coordinateExpiryScan(Runnable task) {
        require(task != null, ResponseCode.ILLEGAL_PARAMETER);
        return repository.coordinateExpiryScan(task);
    }

    public TradingStatsVO statistics(String merchant) {
        return repository.statistics(cleanNullableId(merchant, 64));
    }

    public OperationsStatisticsVO operationsStatistics(String merchant, Instant start, Instant end, Instant asOf, String timezone) {
        String cleanMerchant = cleanNullableId(merchant, 64);
        require(start == null || end == null || !start.isAfter(end), ResponseCode.ILLEGAL_PARAMETER);
        String cleanTimezone = timezone == null ? null : cleanId(timezone, "时区", 64);
        return repository.operationsStatistics(cleanMerchant, start, end, asOf, cleanTimezone);
    }

    @Override
    public Map<String, Long> soldQuantityBySku(String merchantId, Instant start, Instant end) {
        String cleanMerchant = cleanId(merchantId, "商户编号", 64);
        require(start != null && end != null && !start.isAfter(end), ResponseCode.ILLEGAL_PARAMETER);
        if (start.equals(end)) return Map.of();
        Map<String, Long> rows = repository.soldQuantityBySku(cleanMerchant, start, end);
        return rows == null ? Map.of() : Map.copyOf(rows);
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public void insertReview(OrderReviewVO review) {
        require(review != null, ResponseCode.ILLEGAL_PARAMETER);
        String cleanReviewId = cleanId(review.id(), "评价编号", 64);
        String cleanOrderId = cleanId(review.orderId(), "订单编号", 64);
        String cleanProductId = cleanId(review.productId(), "商品编号", 64);
        String cleanMerchantId = cleanId(review.merchantId(), "商户编号", 64);
        String cleanBuyerId = cleanId(review.buyerId(), "买家编号", 64);
        String cleanBuyerName = cleanOptional(review.buyerName(), 64);
        require(review.rating() >= 1 && review.rating() <= 5, ResponseCode.ILLEGAL_PARAMETER);
        String cleanTags = cleanOptional(review.tags(), 200);
        String cleanContent = cleanId(review.content(), "评价内容", 500);
        require(review.createdAt() != null, ResponseCode.ILLEGAL_PARAMETER);
        repository.insertReview(
            new OrderReviewVO(
                cleanReviewId,
                cleanOrderId,
                cleanProductId,
                cleanMerchantId,
                cleanBuyerId,
                cleanBuyerName,
                review.rating(),
                cleanTags,
                cleanContent,
                review.createdAt()
            )
        );
    }

    @Override
    public boolean hasOrderReviews(String orderId) {
        return repository.hasOrderReviews(cleanId(orderId, "订单编号", 64));
    }

    @Override
    public List<OrderReviewVO> reviewsByProduct(String productId, int limit) {
        List<OrderReviewVO> rows = repository.reviewsByProduct(cleanId(productId, "商品编号", 64), Math.max(1, Math.min(limit, 100)));
        return rows == null ? List.of() : rows;
    }

    @Override
    public Set<String> reviewedOrderIds(List<String> orderIds) {
        require(orderIds != null && orderIds.size() <= MAX_BATCH_ORDER_IDS, ResponseCode.ILLEGAL_PARAMETER);
        if (orderIds.isEmpty()) return Set.of();
        List<String> cleaned = new ArrayList<>(orderIds.size());
        for (String orderId : orderIds) {
            cleaned.add(cleanId(orderId, "订单编号", 64));
        }
        Set<String> rows = repository.reviewedOrderIds(cleaned.stream().distinct().toList());
        return rows == null ? Set.of() : Set.copyOf(rows);
    }

    private static String cleanId(String value, String field, int max) {
        require(value != null && !hasControlChar(value) && value.length() <= max, ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, max);
    }

    private static String cleanNullableId(String value, int max) {
        if (value == null) return null;
        require(!hasControlChar(value) && value.length() <= max, ResponseCode.ILLEGAL_PARAMETER);
        String stripped = value.strip();
        return stripped.isEmpty() ? null : stripped;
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
}
