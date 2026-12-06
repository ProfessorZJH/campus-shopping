package cn.bugstack.ai.domain.trading.service.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.trading.adapter.repository.IOrderRepository;
import cn.bugstack.ai.domain.trading.model.aggregate.AfterSaleAggregate;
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
        require(cleanFingerprint.equals(r.fingerprint()), ResponseCode.REQUEST_CONFLICT);
        return r.orderId();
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
        return repository.orders(buyer, merchant, OrderStatusEnumVO.filter(status), offset(page, size), size, optional(q, 100));
    }

    @Override
    public List<OrderAggregate> orders(String buyer, String merchant, String status, int page, int size, String q, Instant since) {
        return repository.orders(buyer, merchant, OrderStatusEnumVO.filter(status), offset(page, size), size, optional(q, 100), since);
    }

    public long countOrders(String buyer, String merchant, String status) {
        return countOrders(buyer, merchant, status, "");
    }

    public long countOrders(String buyer, String merchant, String status, String q) {
        return repository.countOrders(buyer, merchant, OrderStatusEnumVO.filter(status), optional(q, 100));
    }

    @Override
    public long countOrders(String buyer, String merchant, String status, String q, Instant since) {
        return repository.countOrders(buyer, merchant, OrderStatusEnumVO.filter(status), optional(q, 100), since);
    }

    @Override
    public List<OrderAggregate> ordersByPickupState(String buyer, String merchant, String status, int page, int size, String q, String pickupState) {
        String requiredMerchant = text(merchant, "商户编号", 64);
        return repository.ordersByPickupState(
            buyer,
            requiredMerchant,
            OrderStatusEnumVO.filter(status),
            offset(page, size),
            size,
            optional(q, 100),
            pickupStateFilter(pickupState)
        );
    }

    @Override
    public long countOrdersByPickupState(String buyer, String merchant, String status, String q, String pickupState) {
        String requiredMerchant = text(merchant, "商户编号", 64);
        return repository.countOrdersByPickupState(buyer, requiredMerchant, OrderStatusEnumVO.filter(status), optional(q, 100), pickupStateFilter(pickupState));
    }

    private String pickupStateFilter(String value) {
        if (value == null || value.isBlank()) return "";
        String state = value.trim().toUpperCase(Locale.ROOT);
        require(Set.of("WAIT_PREP", "PREPARING", "READY", "COMPLETED", "CANCELED").contains(state), ResponseCode.ILLEGAL_PARAMETER);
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
        return repository.expired(clock.instant());
    }

    public List<String> expiredAfter(String after, int limit) {
        cn.bugstack.ai.types.common.Checks.require(limit >= 1 && limit <= 100, cn.bugstack.ai.types.enums.ResponseCode.ILLEGAL_PARAMETER);
        return repository.expiredAfter(clock.instant(), after == null ? "" : after, limit);
    }

    public Instant oldestExpired() {
        return repository.oldestExpired(clock.instant());
    }

    @Override
    public boolean coordinateExpiryScan(Runnable task) {
        return repository.coordinateExpiryScan(task);
    }

    public TradingStatsVO statistics(String merchant) {
        return repository.statistics(merchant);
    }

    public OperationsStatisticsVO operationsStatistics(String merchant, Instant start, Instant end, Instant asOf, String timezone) {
        return repository.operationsStatistics(merchant, start, end, asOf, timezone);
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public void insertReview(OrderReviewVO review) {
        repository.insertReview(review);
    }

    @Override
    public boolean hasOrderReviews(String orderId) {
        return repository.hasOrderReviews(cleanId(orderId, "订单编号", 64));
    }

    @Override
    public List<OrderReviewVO> reviewsByProduct(String productId, int limit) {
        return repository.reviewsByProduct(text(productId, "商品编号", 64), limit);
    }

    @Override
    public Set<String> reviewedOrderIds(List<String> orderIds) {
        return repository.reviewedOrderIds(orderIds);
    }

    private static String cleanId(String value, String field, int max) {
        require(value != null && !hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, max);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
