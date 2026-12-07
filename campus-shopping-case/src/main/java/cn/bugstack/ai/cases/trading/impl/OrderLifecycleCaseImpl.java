package cn.bugstack.ai.cases.trading.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.cases.trading.IOrderLifecycleCase;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupTokenVO;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.domain.fulfillment.service.IFulfillmentService;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.model.aggregate.UserAccountAggregate;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.trading.model.aggregate.AfterSaleAggregate;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.AfterSaleStatusEnumVO;
import cn.bugstack.ai.domain.trading.model.valobj.AfterSaleVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderReviewVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderStatusEnumVO;
import cn.bugstack.ai.domain.trading.service.IAfterSaleService;
import cn.bugstack.ai.domain.trading.service.IOrderDelayScheduler;
import cn.bugstack.ai.domain.trading.service.IOrderEventService;
import cn.bugstack.ai.domain.trading.service.IOrderService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.stream.Collectors;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/** 跨域写入不吞异常；事务代理回滚后才由 Controller 转换失败响应。 */
@Service
public class OrderLifecycleCaseImpl implements IOrderLifecycleCase {

    private static final int MAX_APPEAL_ROUNDS = 3;
    private static final DateTimeFormatter TRADE_TS = DateTimeFormatter.ofPattern("yyyyMMddHHmmss").withZone(ZoneId.of("Asia/Shanghai"));

    private final IOrderService trading;
    private final IOrderEventService events;
    private final IAfterSaleService afterSales;
    private final IFulfillmentService fulfillment;
    private final IInventoryService inventory;
    private final IAccessService access;
    private final IUserAccountService accounts;
    private final IMerchantService merchants;
    private final IOrderQueryCase query;
    private final Clock clock;

    @Autowired(required = false)
    private ICampusRedisPort redisHub;

    @Autowired(required = false)
    private ICatalogService catalogService;

    @Autowired(required = false)
    private IOrderDelayScheduler delayScheduler;

    public OrderLifecycleCaseImpl(
        IOrderService trading,
        IOrderEventService events,
        IAfterSaleService afterSales,
        IFulfillmentService fulfillment,
        IInventoryService inventory,
        IAccessService access,
        IUserAccountService accounts,
        IMerchantService merchants,
        IOrderQueryCase query,
        Clock clock
    ) {
        this.trading = trading;
        this.events = events;
        this.afterSales = afterSales;
        this.fulfillment = fulfillment;
        this.inventory = inventory;
        this.access = access;
        this.accounts = accounts;
        this.merchants = merchants;
        this.query = query;
        this.clock = clock;
    }

    @Transactional(rollbackFor = Exception.class)
    public OrderReadModel pay(String buyer, String id) {
        return pay(buyer, id, "WECHAT_PAY");
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public OrderReadModel pay(String buyer, String id, String channel) {
        accounts.requireActive(buyer);
        OrderAggregate o = trading.orderForUpdate(id);
        o.requireBuyer(buyer);
        String orderId = o.getId();
        require(channel == null || !hasControlChar(channel), ResponseCode.ILLEGAL_PARAMETER);
        String normalizedChannel = channel == null || channel.isBlank() ? "WECHAT_PAY" : channel.strip().toUpperCase(Locale.ROOT);
        String tradeNo = generateTradeNo(normalizedChannel, clock.instant());
        if (o.pay(clock.instant(), normalizedChannel, tradeNo)) {
            merchants.requireActiveForNewTrade(o.getMerchantId());
            trading.recordPayment(o);
            String pickupCode = redisHub != null ? redisHub.nextPickupQueueCode(o.getStoreId()) : "";
            fulfillment.create(orderId, o.getMerchantId(), o.getStoreId(), buyer, pickupCode);
            trading.save(o);
            events.record(orderId, null, "PAYMENT_SUCCEEDED", buyer, "BUYER", "");
            recordPaidAnalyticsAndBroadcast(o, pickupCode);
            cancelOrderExpiry(orderId);
        }
        return query.view(o);
    }

    private String generateTradeNo(String channel, Instant now) {
        String prefix = switch (channel) {
            case "ALIPAY" -> "ALI";
            case "CAMPUS_CARD" -> "CARD";
            default -> "WX";
        };
        String hex = UUID.randomUUID().toString().replace("-", "").substring(0, 6).toUpperCase(Locale.ROOT);
        return prefix + TRADE_TS.format(now) + hex;
    }

    private void recordPaidAnalyticsAndBroadcast(OrderAggregate o, String pickupCode) {
        if (redisHub == null) return;
        try {
            if (catalogService != null) {
                List<String> skuIds = o.getItems().stream().map(OrderItemEntity::skuId).toList();
                Map<String, SkuOfferVO> offers = catalogService
                    .resolveOffers(skuIds)
                    .stream()
                    .collect(Collectors.toMap(SkuOfferVO::skuId, offer -> offer, (a, b) -> a));
                Map<String, Integer> quantities = new LinkedHashMap<>();
                Map<String, String> categories = new HashMap<>();
                for (OrderItemEntity item : o.getItems()) {
                    SkuOfferVO offer = offers.get(item.skuId());
                    if (offer != null) {
                        quantities.merge(offer.productId(), item.quantity(), Integer::sum);
                        if (offer.categoryCode() != null) categories.put(offer.productId(), offer.categoryCode());
                    }
                }
                if (!quantities.isEmpty()) {
                    redisHub.recordOrderPaid(List.copyOf(quantities.keySet()), categories, quantities);
                }
            }
        } catch (RuntimeException ignored) {}
        Map<String, Object> merchantPayload = new LinkedHashMap<>();
        merchantPayload.put("type", "ORDER_PAID");
        merchantPayload.put("orderId", o.getId());
        merchantPayload.put("merchantId", o.getMerchantId());
        merchantPayload.put("totalCent", o.getTotalCent());
        merchantPayload.put("paymentChannel", o.getPaymentChannel());
        merchantPayload.put("occurredAt", clock.instant().toString());
        Map<String, Object> buyerPayload = new LinkedHashMap<>(merchantPayload);
        buyerPayload.put("pickupCode", pickupCode == null ? "" : pickupCode);
        // 商户广播频道仅下发轻量通知字段，不附带取餐码，避免越权展示。
        redisHub.publishRealtimeEventAfterCommit("merchant:" + o.getMerchantId(), merchantPayload);
        redisHub.publishRealtimeEventAfterCommit("user:" + o.getBuyerId(), buyerPayload);
    }

    @Transactional(rollbackFor = Exception.class)
    public OrderReadModel cancel(String buyer, String id) {
        accounts.requireActive(buyer);
        OrderAggregate o = trading.orderForUpdate(id);
        o.requireBuyer(buyer);
        String orderId = o.getId();
        if (o.cancel()) {
            inventory.release(orderId);
            trading.save(o);
            events.record(orderId, null, "CANCELED", buyer, "BUYER", "");
            cancelOrderExpiry(orderId);
        }
        return query.view(o);
    }

    @Transactional(rollbackFor = Exception.class)
    public void expire(String id) {
        OrderAggregate o = trading.orderForUpdate(id);
        String orderId = o.getId();
        if (o.expire(clock.instant())) {
            inventory.release(orderId);
            trading.save(o);
            events.record(orderId, null, "EXPIRED", null, "SYSTEM", "");
            cancelOrderExpiry(orderId);
        }
    }

    /** 订单脱离待付款后撤销延时关单任务，避免已支付或已取消订单长期滞留 Redis 延时队列。 */
    private void cancelOrderExpiry(String orderId) {
        if (delayScheduler != null) {
            delayScheduler.cancelOrderExpiryAfterCommit(orderId);
        }
    }

    @Transactional(rollbackFor = Exception.class)
    public void startPreparing(String actor, String merchant, String id) {
        prepare(actor, merchant, id, false);
    }

    @Transactional(rollbackFor = Exception.class)
    public void markReady(String actor, String merchant, String id) {
        prepare(actor, merchant, id, true);
    }

    private void prepare(String actor, String merchant, String id, boolean ready) {
        access.requirePermission(actor, merchant, "order.prepare");
        OrderAggregate o = trading.orderForUpdate(id);
        o.requireMerchant(merchant);
        o.requirePaidForFulfillment();
        String orderId = o.getId();
        boolean changed = ready ? fulfillment.markReady(orderId) : fulfillment.startPreparing(orderId);
        if (changed) {
            events.record(orderId, null, ready ? "READY" : "PREPARING", actor, "MERCHANT", "");
            if (redisHub != null) {
                PickupVO pickup = fulfillment.pickup(orderId);
                Map<String, Object> merchantPayload = new LinkedHashMap<>();
                merchantPayload.put("type", ready ? "ORDER_READY" : "ORDER_PREPARING");
                merchantPayload.put("orderId", orderId);
                merchantPayload.put("merchantId", merchant);
                merchantPayload.put("occurredAt", clock.instant().toString());
                Map<String, Object> buyerPayload = new LinkedHashMap<>(merchantPayload);
                buyerPayload.put("pickupCode", pickup == null ? "" : pickup.pickupCode());
                redisHub.publishRealtimeEventAfterCommit("user:" + o.getBuyerId(), buyerPayload);
                redisHub.publishRealtimeEventAfterCommit("merchant:" + merchant, merchantPayload);
            }
        }
    }

    @Transactional(rollbackFor = Exception.class)
    public PickupTokenVO issuePickupToken(String buyer, String id) {
        accounts.requireActive(buyer);
        OrderAggregate o = trading.orderForUpdate(id);
        o.requireBuyer(buyer);
        o.requirePaidForFulfillment();
        String orderId = o.getId();
        requireNoPendingRefund(orderId);
        PickupTokenVO issued = fulfillment.issue(orderId);
        if (redisHub != null && issued != null && issued.pinCode() != null && !issued.pinCode().isBlank()) {
            redisHub.storePickupPin(o.getMerchantId(), issued.pinCode(), orderId, issued.token(), 1200L);
        }
        return issued;
    }

    @Transactional(rollbackFor = Exception.class)
    public OrderReadModel verifyPickup(String actor, String merchant, String id, String token) {
        access.requirePermission(actor, merchant, "pickup.verify");
        OrderAggregate o = trading.orderForUpdate(id);
        o.requireMerchant(merchant);
        o.requirePickupVerifiable();
        String orderId = o.getId();
        requireNoPendingRefund(orderId);
        boolean changed;
        try {
            changed = fulfillment.verify(orderId, token, actor);
        } catch (AppException e) {
            if (ResponseCode.PICKUP_INVALID.getCode().equals(e.getCode()) && redisHub != null && token != null && token.strip().matches("\\d{6}")) {
                redisHub.recordPinFailure(merchant, actor);
            }
            throw e;
        }
        if (changed) {
            inventory.consume(orderId);
            o.complete();
            trading.save(o);
            access.audit(actor, "PICKUP_COMPLETED", orderId, merchant, "凭证核销成功");
            events.record(orderId, null, "PICKED_UP", actor, "MERCHANT", "");
            if (redisHub != null) {
                if (token != null && token.strip().matches("\\d{6}")) {
                    evictPickupPinAfterCommit(merchant, token.strip());
                }
                Map<String, Object> payload = new LinkedHashMap<>();
                payload.put("type", "ORDER_PICKED_UP");
                payload.put("orderId", orderId);
                payload.put("merchantId", merchant);
                payload.put("occurredAt", clock.instant().toString());
                redisHub.publishRealtimeEventAfterCommit("user:" + o.getBuyerId(), payload);
                redisHub.publishRealtimeEventAfterCommit("merchant:" + merchant, payload);
            }
        }
        return query.view(o);
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public OrderReadModel quickVerifyPickup(String actor, String merchant, String code) {
        access.requirePermission(actor, merchant, "pickup.verify");
        String input = cleanRequired(code, "核销码", 200);
        if (redisHub != null) redisHub.checkPinBruteForce(merchant, actor);
        String orderId = null;
        String verifyToken = input;
        if (input.startsWith("CS1|")) {
            String[] parts = input.split("\\|", 3);
            if (
                parts.length == 3 &&
                !parts[1].isBlank() &&
                parts[1].length() <= 64 &&
                parts[1].equals(parts[1].strip()) &&
                !parts[2].isBlank() &&
                parts[2].equals(parts[2].strip())
            ) {
                orderId = parts[1];
                verifyToken = parts[2];
            }
        } else if (input.matches("\\d{6}")) {
            // 直查数据库活跃 6 位短码唯一索引作为权威定位源，废除事务提交前提前消费 Redis PIN 的竞态。
            PickupVO matched = fulfillment.findReadyByMerchantAndPin(merchant, input);
            if (matched != null) {
                orderId = matched.orderId();
                verifyToken = input;
            }
        }
        if (orderId == null) {
            if (redisHub != null) redisHub.recordPinFailure(merchant, actor);
            throw new AppException(ResponseCode.PICKUP_INVALID);
        }
        try {
            return verifyPickup(actor, merchant, orderId, verifyToken);
        } catch (AppException e) {
            if (ResponseCode.PICKUP_INVALID.getCode().equals(e.getCode()) && redisHub != null && !verifyToken.strip().matches("\\d{6}")) {
                redisHub.recordPinFailure(merchant, actor);
            }
            throw e;
        }
    }

    /** 仅在核销事务真正提交后再清理 Redis 短码缓存，避免事务回滚时提前消耗有效核销凭证。 */
    private void evictPickupPinAfterCommit(String merchant, String pinCode) {
        if (redisHub == null || merchant == null || pinCode == null) return;
        Runnable cleanup = () -> {
            try {
                redisHub.peekOrConsumePickupPin(merchant, pinCode, true);
            } catch (RuntimeException ignored) {
                // Redis 清理属于辅助缓存回收，数据库唯一活跃短码已在事务内释放。
            }
        };
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(
                new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        cleanup.run();
                    }
                }
            );
        } else {
            cleanup.run();
        }
    }

    private void requireNoPendingRefund(String order) {
        afterSales.requirePickupAllowed(order);
    }

    @Transactional(rollbackFor = Exception.class)
    public AfterSaleVO requestRefund(String buyer, String id, String reason) {
        return requestRefund(buyer, id, reason, "");
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public AfterSaleVO requestRefund(String buyer, String id, String reason, String evidenceImageUrl) {
        accounts.requireActive(buyer);
        OrderAggregate o = trading.orderForUpdate(id);
        o.requireBuyer(buyer);
        String orderId = o.getId();
        AfterSaleVO existing = afterSales.afterSaleForUpdate(orderId);
        AfterSaleVO result = afterSales.requestAfterSale(o, buyer, reason, evidenceImageUrl);
        // 仅在首次创建售后申请时写入时间线，避免幂等重试触发重复事件写入。
        if (existing == null) {
            events.record(orderId, result.id(), "REFUND_REQUESTED", buyer, "BUYER", result.reason());
        }
        return result;
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public List<OrderReviewVO> submitOrderReview(String buyer, String orderId, int rating, String tags, String content) {
        UserAccountAggregate account = accounts.requireActive(buyer);
        require(rating >= 1 && rating <= 5, ResponseCode.ILLEGAL_PARAMETER);
        String cleanTags = cleanOptional(tags, 200);
        String cleanContent = cleanRequired(content, "评价内容", 500);
        OrderAggregate o = trading.orderForUpdate(orderId);
        o.requireBuyer(buyer);
        o.requireCompletedForReview();
        String canonicalOrderId = o.getId();
        require(!trading.hasOrderReviews(canonicalOrderId), ResponseCode.STATE_CONFLICT);
        String displayName = account != null && account.getDisplayName() != null && !account.getDisplayName().isBlank() ? account.getDisplayName() : "校园买家";
        List<String> skuIds = o.getItems().stream().map(OrderItemEntity::skuId).toList();
        Map<String, String> skuToProduct = new LinkedHashMap<>();
        if (catalogService != null) {
            catalogService.resolveOffers(skuIds).forEach(offer -> skuToProduct.put(offer.skuId(), offer.productId()));
        }
        Set<String> productIds = new LinkedHashSet<>();
        for (OrderItemEntity item : o.getItems()) {
            productIds.add(skuToProduct.getOrDefault(item.skuId(), item.skuId()));
        }
        Instant now = clock.instant();
        List<OrderReviewVO> created = new ArrayList<>();
        for (String productId : productIds) {
            OrderReviewVO review = new OrderReviewVO(
                UUID.randomUUID().toString(),
                canonicalOrderId,
                productId,
                o.getMerchantId(),
                buyer,
                displayName,
                rating,
                cleanTags,
                cleanContent,
                now
            );
            trading.insertReview(review);
            created.add(review);
        }
        events.record(canonicalOrderId, null, "ORDER_REVIEWED", buyer, "BUYER", cleanContent);
        return List.copyOf(created);
    }

    @Transactional(rollbackFor = Exception.class)
    public void appeal(String buyer, String id) {
        accounts.requireActive(buyer);
        OrderAggregate o = trading.orderForUpdate(id);
        o.requireBuyer(buyer);
        String orderId = canonicalOrderId(o, id);
        AfterSaleVO before = afterSales.afterSaleForUpdate(orderId);
        if (before != null && before.state() != AfterSaleStatusEnumVO.DISPUTED) {
            long disputeRounds = events
                .events(orderId)
                .stream()
                .filter(e -> "REFUND_DISPUTED".equals(e.type()))
                .count();
            require(disputeRounds < MAX_APPEAL_ROUNDS, ResponseCode.REFUND_STATE_INVALID);
        }
        AfterSaleVO result = afterSales.appeal(o, buyer);
        if (before == null || before.state() != AfterSaleStatusEnumVO.DISPUTED) {
            events.record(orderId, result.id(), "REFUND_DISPUTED", buyer, "BUYER", "");
        }
    }

    @Transactional(rollbackFor = Exception.class)
    public void merchantApproveRefund(String actor, String merchant, String id, String reason) {
        merchantDecideRefund(actor, merchant, id, true, reason);
    }

    @Transactional(rollbackFor = Exception.class)
    public void merchantRejectRefund(String actor, String merchant, String id, String reason) {
        merchantDecideRefund(actor, merchant, id, false, reason);
    }

    private void merchantDecideRefund(String actor, String merchant, String id, boolean approved, String reason) {
        access.requirePermission(actor, merchant, "aftersale.review");
        decideRefund(actor, merchant, id, approved, reason, false);
    }

    @Transactional(rollbackFor = Exception.class)
    public void platformApproveRefund(String actor, String id, String reason) {
        platformDecideRefund(actor, id, true, reason);
    }

    @Transactional(rollbackFor = Exception.class)
    public void platformRejectRefund(String actor, String id, String reason) {
        platformDecideRefund(actor, id, false, reason);
    }

    private void platformDecideRefund(String actor, String id, boolean approved, String reason) {
        access.requireAdmin(actor);
        decideRefund(actor, null, id, approved, reason, true);
    }

    private void decideRefund(String actor, String merchant, String id, boolean approved, String reason, boolean platform) {
        OrderAggregate o = trading.orderForUpdate(id);
        if (!platform) o.requireMerchant(merchant);
        String orderId = o.getId();
        AfterSaleVO a = afterSales.afterSaleForUpdate(orderId);
        require(a != null, ResponseCode.NOT_FOUND);
        String cleanReason = cleanRequired(reason, "审核意见", 500);
        if (a.state() == AfterSaleStatusEnumVO.APPROVED && o.state() == OrderStatusEnumVO.REFUNDED && approved) return;
        o.requirePaidForRefund();
        AfterSaleAggregate review = new AfterSaleAggregate(a);
        if (platform) review.requirePlatformReview();
        else review.requireMerchantReview();
        if (approved) {
            afterSales.approveAfterSale(orderId, cleanReason);
            fulfillment.cancel(orderId);
            inventory.release(orderId);
            trading.recordRefund(o);
            o.refund();
            trading.save(o);
            events.record(orderId, a.id(), platform ? "PLATFORM_APPROVED" : "MERCHANT_APPROVED", actor, platform ? "PLATFORM" : "MERCHANT", cleanReason);
            events.record(orderId, a.id(), "REFUND_COMPLETED", actor, "SYSTEM", "");
            access.audit(actor, "REFUND_APPROVED", orderId, o.getMerchantId(), cleanReason);
        } else if (!afterSales.rejectAfterSale(orderId, cleanReason)) {
            return;
        } else {
            events.record(orderId, a.id(), platform ? "PLATFORM_REJECTED" : "MERCHANT_REJECTED", actor, platform ? "PLATFORM" : "MERCHANT", cleanReason);
            access.audit(actor, "REFUND_REJECTED", orderId, o.getMerchantId(), cleanReason);
        }
    }

    private static String cleanRequired(String value, String field, int max) {
        require(value != null && !hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, max);
    }

    private static String cleanOptional(String value, int max) {
        if (value == null) return "";
        require(!hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return optional(value, max);
    }

    private static String canonicalOrderId(OrderAggregate o, String rawId) {
        if (o != null && o.getId() != null && !o.getId().isBlank()) return o.getId().strip();
        return rawId == null ? null : rawId.strip();
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
