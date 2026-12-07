package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.cases.trading.impl.CartCaseImpl;
import cn.bugstack.ai.cases.trading.impl.CheckoutCaseImpl;
import cn.bugstack.ai.cases.trading.impl.OrderLifecycleCaseImpl;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.fulfillment.adapter.repository.IFulfillmentRepository;
import cn.bugstack.ai.domain.fulfillment.model.aggregate.PickupAggregate;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupStatusEnumVO;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupTokenVO;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.domain.fulfillment.service.impl.FulfillmentServiceImpl;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.model.aggregate.UserAccountAggregate;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.adapter.repository.IInventoryQueryRepository;
import cn.bugstack.ai.domain.inventory.adapter.repository.IInventoryRepository;
import cn.bugstack.ai.domain.inventory.model.valobj.ReservationVO;
import cn.bugstack.ai.domain.inventory.model.valobj.StockMovementVO;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.impl.InventoryServiceImpl;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.trading.adapter.repository.IAfterSaleRepository;
import cn.bugstack.ai.domain.trading.adapter.repository.ICartRepository;
import cn.bugstack.ai.domain.trading.adapter.repository.IOrderEventRepository;
import cn.bugstack.ai.domain.trading.adapter.repository.IOrderRepository;
import cn.bugstack.ai.domain.trading.model.aggregate.AfterSaleAggregate;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.CheckoutItemEntity;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.AfterSaleStatusEnumVO;
import cn.bugstack.ai.domain.trading.model.valobj.AfterSaleVO;
import cn.bugstack.ai.domain.trading.model.valobj.CartItemVO;
import cn.bugstack.ai.domain.trading.model.valobj.CheckoutRequestVO;
import cn.bugstack.ai.domain.trading.model.valobj.OperationsStatisticsVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderEventVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderReviewVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderStatusEnumVO;
import cn.bugstack.ai.domain.trading.model.valobj.TradingStatsVO;
import cn.bugstack.ai.domain.trading.service.impl.AfterSaleServiceImpl;
import cn.bugstack.ai.domain.trading.service.impl.CartServiceImpl;
import cn.bugstack.ai.domain.trading.service.impl.OrderEventServiceImpl;
import cn.bugstack.ai.domain.trading.service.impl.OrderServiceImpl;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.test.util.ReflectionTestUtils;

/**
 * Wave 3 Track 3C：订单、自提履约与售后状态机全量转移矩阵及多线程并发硬化测试套件。
 * 使用 CountDownLatch 与确定性行锁事务基座模拟并发竞态，零 Thread.sleep 依赖。
 */
class OrderAndAfterSaleStateMachineTest {

    private static final Instant BASE_NOW = Instant.parse("2026-12-06T08:00:00Z");
    private static final String MERCHANT_ID = "merchant-3c";
    private static final String OTHER_MERCHANT_ID = "merchant-other";
    private static final String STORE_ID = "store-3c";
    private static final String OWNER_ID = "owner-3c";
    private static final String ADMIN_ID = "admin-3c";

    private static void assertAppCode(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode());
    }

    @Test
    void exhaustiveOrderAggregateMatrixAndAmountGuards() {
        Instant deadline = BASE_NOW.plusSeconds(900);
        List<OrderItemEntity> items = List.of(new OrderItemEntity("sku-1", "中性笔", "黑", 1200L, 2));

        // 覆盖全部 5 个状态的全部合法/非法转移与领域守卫
        for (OrderStatusEnumVO state : OrderStatusEnumVO.values()) {
            OrderAggregate o = new OrderAggregate("ord-" + state, "buyer-1", MERCHANT_ID, STORE_ID, items, state.getCode(), deadline, BASE_NOW);
            assertEquals(2400L, o.getTotalCent());

            // 跨租户与金额边界守卫在任意状态均生效
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> o.requireBuyer("buyer-other"));
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> o.requireBuyer(null));
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> o.requireMerchant(OTHER_MERCHANT_ID));
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> o.requireMerchant(null));
            assertDoesNotThrow(() -> o.requireValidRefundAmount(1L));
            assertDoesNotThrow(() -> o.requireValidRefundAmount(2400L));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> o.requireValidRefundAmount(0L));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> o.requireValidRefundAmount(-100L));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> o.requireValidRefundAmount(2401L));

            // 控制字符支付渠道与超长/控制字符流水号无论是否幂等重放均须拒绝
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> o.pay(BASE_NOW, "WECHAT_PAY\n", "TX1"));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> o.pay(BASE_NOW, "WECHAT_PAY", "TX\u00001"));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> o.pay(BASE_NOW, "WECHAT_PAY", "T".repeat(65)));

            switch (state) {
                case PENDING_PAYMENT -> {
                    assertFalse(o.isTerminal());
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::requirePaidForFulfillment);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::requirePickupVerifiable);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::requireCompletedForReview);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, o::requirePaidForRefund);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::complete);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::refund);
                    assertAppCode(ResponseCode.ORDER_EXPIRED, () -> o.pay(deadline, "ALIPAY", "ALI1"));
                    assertFalse(o.expire(deadline.minusSeconds(1)));
                    assertTrue(o.pay(BASE_NOW, "ALIPAY", "ALI1"));
                    assertEquals(OrderStatusEnumVO.PAID, o.state());
                }
                case PAID -> {
                    assertFalse(o.isTerminal());
                    assertDoesNotThrow(o::requirePaidForFulfillment);
                    assertDoesNotThrow(o::requirePickupVerifiable);
                    assertDoesNotThrow(o::requirePaidForRefund);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::requireCompletedForReview);
                    assertFalse(o.pay(BASE_NOW, "WECHAT_PAY", "WX1"));
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::cancel);
                    assertFalse(o.expire(deadline.plusSeconds(60)));
                    o.complete();
                    assertEquals(OrderStatusEnumVO.COMPLETED, o.state());
                }
                case COMPLETED -> {
                    assertTrue(o.isTerminal());
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::requirePaidForFulfillment);
                    assertDoesNotThrow(o::requirePickupVerifiable);
                    assertDoesNotThrow(o::requireCompletedForReview);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, o::requirePaidForRefund);
                    assertFalse(o.pay(BASE_NOW, "WECHAT_PAY", "WX1"));
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::cancel);
                    assertFalse(o.expire(deadline.plusSeconds(60)));
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::complete);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::refund);
                }
                case CANCELED -> {
                    assertTrue(o.isTerminal());
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::requirePaidForFulfillment);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::requirePickupVerifiable);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::requireCompletedForReview);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, o::requirePaidForRefund);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> o.pay(BASE_NOW, "WECHAT_PAY", "WX1"));
                    assertFalse(o.cancel());
                    assertFalse(o.expire(deadline.plusSeconds(60)));
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::complete);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::refund);
                }
                case REFUNDED -> {
                    assertTrue(o.isTerminal());
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::requirePaidForFulfillment);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::requirePickupVerifiable);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::requireCompletedForReview);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, o::requirePaidForRefund);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> o.pay(BASE_NOW, "WECHAT_PAY", "WX1"));
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::cancel);
                    assertFalse(o.expire(deadline.plusSeconds(60)));
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::complete);
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, o::refund);
                }
            }
        }
    }

    @Test
    void exhaustivePickupAggregateMatrixAndTokenControlCharGuards() {
        for (PickupStatusEnumVO state : PickupStatusEnumVO.values()) {
            PickupAggregate p = new PickupAggregate(new PickupVO("pk-" + state, "ord-" + state, MERCHANT_ID, STORE_ID, "buyer-1", state.getCode(), null, null));
            switch (state) {
                case WAIT_PREP -> {
                    assertFalse(p.isTerminal());
                    assertAppCode(ResponseCode.PICKUP_NOT_READY, () -> p.issue("tok-1", "123456", BASE_NOW.plusSeconds(600)));
                    assertAppCode(ResponseCode.PICKUP_INVALID, () -> p.verify("tok-1", BASE_NOW));
                    assertTrue(p.prepare());
                    assertEquals(PickupStatusEnumVO.PREPARING, p.state());
                }
                case PREPARING -> {
                    assertFalse(p.isTerminal());
                    assertFalse(p.prepare());
                    assertAppCode(ResponseCode.PICKUP_NOT_READY, () -> p.issue("tok-1", "123456", BASE_NOW.plusSeconds(600)));
                    assertTrue(p.ready());
                    assertEquals(PickupStatusEnumVO.READY, p.state());
                }
                case READY -> {
                    assertFalse(p.isTerminal());
                    assertFalse(p.prepare());
                    assertFalse(p.ready());
                    // 拒绝空白、控制字符、含管道符、超长令牌及非法 6 位码
                    assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.issue("   ", "123456", BASE_NOW.plusSeconds(600)));
                    assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.issue("tok\n1", "123456", BASE_NOW.plusSeconds(600)));
                    assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.issue("tok\u00001", "123456", BASE_NOW.plusSeconds(600)));
                    assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.issue("tok|1", "123456", BASE_NOW.plusSeconds(600)));
                    assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.issue(" tok-1 ", "123456", BASE_NOW.plusSeconds(600)));
                    assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.issue("t".repeat(129), "123456", BASE_NOW.plusSeconds(600)));
                    assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.issue("tok-1", "12345", BASE_NOW.plusSeconds(600)));
                    assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.issue("tok-1", "123456\n", BASE_NOW.plusSeconds(600)));
                    p.issue("valid-token-3c", "654321", BASE_NOW.plusSeconds(600));
                    // 核销严格拒绝空白、控制字符尾缀、过期与错误令牌
                    assertAppCode(ResponseCode.PICKUP_INVALID, () -> p.verify("", BASE_NOW));
                    assertAppCode(ResponseCode.PICKUP_INVALID, () -> p.verify("   ", BASE_NOW));
                    assertAppCode(ResponseCode.PICKUP_INVALID, () -> p.verify("valid-token-3c\n", BASE_NOW));
                    assertAppCode(ResponseCode.PICKUP_INVALID, () -> p.verify("654321\r", BASE_NOW));
                    assertAppCode(ResponseCode.PICKUP_INVALID, () -> p.verify("valid-token-3c\u0000", BASE_NOW));
                    assertAppCode(ResponseCode.PICKUP_INVALID, () -> p.verify("valid-token-3c", BASE_NOW.plusSeconds(600)));
                    assertTrue(p.verify("CS1|ord-READY|valid-token-3c", BASE_NOW.plusSeconds(10)));
                    assertEquals(PickupStatusEnumVO.COMPLETED, p.state());
                }
                case COMPLETED -> {
                    assertTrue(p.isTerminal());
                    assertAppCode(ResponseCode.PICKUP_STATE_INVALID, p::prepare);
                    assertAppCode(ResponseCode.PICKUP_STATE_INVALID, p::ready);
                    assertAppCode(ResponseCode.PICKUP_NOT_READY, () -> p.issue("tok-2", "111111", BASE_NOW.plusSeconds(600)));
                    assertAppCode(ResponseCode.PICKUP_STATE_INVALID, p::cancel);
                }
                case CANCELED -> {
                    assertTrue(p.isTerminal());
                    assertDoesNotThrow(p::cancel);
                    assertAppCode(ResponseCode.PICKUP_STATE_INVALID, p::prepare);
                    assertAppCode(ResponseCode.PICKUP_STATE_INVALID, p::ready);
                    assertAppCode(ResponseCode.PICKUP_NOT_READY, () -> p.issue("tok-3", "333333", BASE_NOW.plusSeconds(600)));
                    assertAppCode(ResponseCode.PICKUP_INVALID, () -> p.verify("tok-3", BASE_NOW));
                }
            }
        }
    }

    @Test
    void exhaustiveAfterSaleAggregateMatrixAndReasonGuards() {
        Instant deadline = BASE_NOW.plusSeconds(900);
        List<OrderItemEntity> items = List.of(new OrderItemEntity("sku-1", "中性笔", "黑", 1200L, 1));
        OrderAggregate paidOrder = new OrderAggregate("ord-as", "buyer-1", MERCHANT_ID, STORE_ID, items, "PAID", deadline, BASE_NOW);
        OrderAggregate foreignMerchantOrder = new OrderAggregate("ord-as", "buyer-1", OTHER_MERCHANT_ID, STORE_ID, items, "PAID", deadline, BASE_NOW);

        // 申请原因控制字符与超长校验
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AfterSaleAggregate.request(paidOrder, "buyer-1", "bad\u0000reason", "", null, "as-x", BASE_NOW));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AfterSaleAggregate.request(paidOrder, "buyer-1", "原因\n注入", "", null, "as-x", BASE_NOW));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AfterSaleAggregate.request(paidOrder, "buyer-1", "超".repeat(501), "", null, "as-x", BASE_NOW));

        for (AfterSaleStatusEnumVO state : AfterSaleStatusEnumVO.values()) {
            AfterSaleVO vo = new AfterSaleVO("as-" + state, "ord-as", "buyer-1", MERCHANT_ID, state.getCode(), "原始原因", "原意见", BASE_NOW);
            AfterSaleAggregate agg = new AfterSaleAggregate(vo);

            // 任何状态下空白/控制字符/超长审核理由均不得绕过校验（含 REJECTED 幂等重放）
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> agg.reject("   "));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> agg.reject("bad\u0000"));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> agg.reject("长".repeat(501)));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> agg.approve(" "));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> agg.approve("bad\r\n"));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> agg.approve("长".repeat(501)));

            // 跨商户订单不得申诉或伪造重放
            assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> agg.appeal(foreignMerchantOrder, "buyer-1"));
            assertAppCode(ResponseCode.REFUND_STATE_INVALID, () ->
                AfterSaleAggregate.request(foreignMerchantOrder, "buyer-1", "原始原因", "", vo, "ignored", BASE_NOW)
            );

            switch (state) {
                case REQUESTED -> {
                    assertFalse(agg.isTerminal());
                    assertSame(vo, AfterSaleAggregate.request(paidOrder, "buyer-1", "原始原因", "", vo, "ignored", BASE_NOW));
                    assertDoesNotThrow(agg::requireMerchantReview);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, agg::requirePlatformReview);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, agg::requirePickupAllowed);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> agg.appeal(paidOrder, "buyer-1"));
                    assertTrue(agg.reject("商户合理驳回"));
                    assertEquals(AfterSaleStatusEnumVO.REJECTED, agg.state());
                }
                case REJECTED -> {
                    assertFalse(agg.isTerminal());
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, () ->
                        AfterSaleAggregate.request(paidOrder, "buyer-1", "原始原因", "", vo, "ignored", BASE_NOW)
                    );
                    assertDoesNotThrow(agg::requireMerchantReview);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, agg::requirePlatformReview);
                    assertDoesNotThrow(agg::requirePickupAllowed);
                    assertFalse(agg.reject("有效重复驳回"));
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> agg.approve("已驳回不可直接同意"));
                    assertTrue(agg.appeal(paidOrder, "buyer-1"));
                    assertEquals(AfterSaleStatusEnumVO.DISPUTED, agg.state());
                }
                case DISPUTED -> {
                    assertFalse(agg.isTerminal());
                    assertAppCode(ResponseCode.AUTH_FORBIDDEN, agg::requireMerchantReview);
                    assertDoesNotThrow(agg::requirePlatformReview);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, agg::requirePickupAllowed);
                    assertFalse(agg.appeal(paidOrder, "buyer-1"));
                    agg.approve("平台复核同意");
                    assertEquals(AfterSaleStatusEnumVO.APPROVED, agg.state());
                }
                case APPROVED -> {
                    assertTrue(agg.isTerminal());
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, agg::requireMerchantReview);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, agg::requirePlatformReview);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, agg::requirePickupAllowed);
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> agg.reject("终态不可驳回"));
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> agg.approve("终态不可重复同意"));
                    assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> agg.appeal(paidOrder, "buyer-1"));
                }
            }
        }
    }

    @Test
    void dedupeKeyAndIdempotencyKeyNormalizationAreLengthBoundedAndCollisionSafe() {
        StateMachineHarness h = new StateMachineHarness(BASE_NOW);

        // 1) 标准短键保持原有可读格式
        h.eventService.record("ord-k1", "as-1", "REFUND_REQUESTED", "buyer-1", "BUYER", "原因");
        assertEquals("as-1:REFUND_REQUESTED", h.eventRepo.lastDedupeKey);

        // 2) 超长 afterSaleId 触发定长域分离哈希（<=80），且不同轮次不碰撞
        String longSale = "as-" + "a".repeat(61);
        h.eventService.record("ord-k2", longSale, "PLATFORM_REJECTED", ADMIN_ID, "PLATFORM", "驳回1");
        String firstHash = h.eventRepo.lastDedupeKey;
        h.eventService.record("ord-k2", longSale, "PLATFORM_REJECTED", ADMIN_ID, "PLATFORM", "驳回2");
        String secondHash = h.eventRepo.lastDedupeKey;
        assertTrue(firstHash.startsWith("h:") && firstHash.length() == 66 && firstHash.length() <= 80);
        assertTrue(secondHash.startsWith("h:") && secondHash.length() == 66 && secondHash.length() <= 80);
        assertNotEquals(firstHash, secondHash, "同一超长售后单的不同平台驳回轮次必须生成独立去重键");

        // 3) 含冒号的异常 afterSaleId 自动走长度前缀哈希，杜绝分隔符碰撞
        h.eventService.record("ord-k3", "sale:part", "REFUND_DISPUTED", "buyer-1", "BUYER", "");
        String colonHash1 = h.eventRepo.lastDedupeKey;
        h.eventService.record("ord-k3", "sale:part", "REFUND_DISPUTED", "buyer-1", "BUYER", "");
        String colonHash2 = h.eventRepo.lastDedupeKey;
        assertTrue(colonHash1.startsWith("h:") && colonHash1.length() <= 80);
        assertNotEquals(colonHash1, colonHash2);

        // 4) 事件记录拒绝控制字符
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.eventService.record("ord\n1", null, "CANCELED", "b", "BUYER", ""));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.eventService.record("ord-1", "as\u0000", "CANCELED", "b", "BUYER", ""));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.eventService.record("ord-1", null, "CANCELED", "b", "BUYER", "bad\u0000detail"));

        // 5) OrderServiceImpl.beginCheckout / finishCheckout 规范化空白键并拒绝控制字符与非法状态记账
        String fp = "a".repeat(64);
        assertNull(h.tx(() -> h.orderService.beginCheckout(" buyer-1 ", " key-norm ", fp)));
        assertDoesNotThrow(() ->
            h.tx(() -> {
                h.orderService.finishCheckout(" buyer-1 ", " key-norm ", " ord-norm-1 ");
                return null;
            })
        );
        assertEquals("ord-norm-1", h.tx(() -> h.orderService.beginCheckout("buyer-1", "key-norm", fp)));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.tx(() -> h.orderService.beginCheckout("buyer-1", "key\n1", fp)));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.tx(() -> h.orderService.beginCheckout("buyer-1", "key-2", null)));

        OrderAggregate pending = new OrderAggregate(
            "ord-unpaid",
            "buyer-1",
            MERCHANT_ID,
            STORE_ID,
            List.of(new OrderItemEntity("sku-1", "笔", "黑", 500L, 1)),
            "PENDING_PAYMENT",
            BASE_NOW.plusSeconds(600),
            BASE_NOW
        );
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> h.orderService.recordPayment(pending));
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> h.orderService.recordRefund(pending));
    }

    @Test
    @Timeout(20)
    void concurrentThreeWayPayCancelExpireRaceSelectsSingleWinnerAndConservesStock() throws Exception {
        StateMachineHarness h = new StateMachineHarness(BASE_NOW);
        h.seedSku("sku-3way", "冰美式", "大杯", 1500L, 0L, 100);

        ExecutorService pool = Executors.newFixedThreadPool(3);
        int paidCount = 0;
        int canceledCount = 0;
        try {
            for (int round = 0; round < 20; round++) {
                h.setNow(BASE_NOW);
                String buyer = "buyer-3way-" + round;
                String reqKey = "key-3way-" + round;
                OrderReadModel created = h.tx(() -> h.checkout.checkout(buyer, MERCHANT_ID, List.of(new CheckoutItemEntity("sku-3way", 2, 1500L, 0L)), reqKey));
                String orderId = created.orderId();
                long reservedBefore = h.stock("sku-3way").reserved();
                boolean pastDeadline = round % 2 == 1;
                h.setNow(pastDeadline ? BASE_NOW.plus(Duration.ofMinutes(16)) : BASE_NOW.plus(Duration.ofMinutes(5)));

                CountDownLatch ready = new CountDownLatch(3);
                CountDownLatch start = new CountDownLatch(1);
                Future<String> payF = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> h.lifecycle.pay(buyer, orderId, "WECHAT_PAY"));
                        return "PAID";
                    } catch (AppException e) {
                        assertTrue(
                            ResponseCode.ORDER_STATE_INVALID.getCode().equals(e.getCode()) || ResponseCode.ORDER_EXPIRED.getCode().equals(e.getCode()),
                            "Unexpected pay error: " + e.getCode()
                        );
                        return "PAY_REJECTED";
                    }
                });
                Future<String> cancelF = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> h.lifecycle.cancel(buyer, orderId));
                        return "CANCELED";
                    } catch (AppException e) {
                        assertEquals(ResponseCode.ORDER_STATE_INVALID.getCode(), e.getCode());
                        return "CANCEL_REJECTED";
                    }
                });
                Future<String> expireF = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    h.tx(() -> {
                        h.lifecycle.expire(orderId);
                        return null;
                    });
                    return "EXPIRE_DONE";
                });

                assertTrue(ready.await(5, TimeUnit.SECONDS));
                start.countDown();
                String payRes = payF.get(5, TimeUnit.SECONDS);
                String cancelRes = cancelF.get(5, TimeUnit.SECONDS);
                expireF.get(5, TimeUnit.SECONDS);

                OrderAggregate finalOrder = h.orderService.order(orderId);
                List<String> evTypes = h.eventService.events(orderId).stream().map(OrderEventVO::type).toList();
                if (finalOrder.state() == OrderStatusEnumVO.PAID) {
                    paidCount++;
                    assertFalse(pastDeadline, "超过付款截止时间后不得成交");
                    assertEquals("PAID", payRes);
                    assertEquals("CANCEL_REJECTED", cancelRes);
                    assertEquals(reservedBefore, h.stock("sku-3way").reserved());
                    assertNotNull(h.fulfillmentService.pickup(orderId));
                    assertEquals(List.of("ORDER_CREATED", "PAYMENT_SUCCEEDED"), evTypes);
                } else {
                    canceledCount++;
                    assertEquals(OrderStatusEnumVO.CANCELED, finalOrder.state());
                    assertEquals("PAY_REJECTED", payRes);
                    assertEquals(reservedBefore - 2, h.stock("sku-3way").reserved());
                    assertNull(h.fulfillmentService.pickup(orderId));
                    assertTrue(
                        evTypes.equals(List.of("ORDER_CREATED", "CANCELED")) || evTypes.equals(List.of("ORDER_CREATED", "EXPIRED")),
                        "Unexpected events: " + evTypes
                    );
                    // 已取消/过期订单绝对不能签发或核销自提凭证
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> h.tx(() -> h.lifecycle.issuePickupToken(buyer, orderId)));
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, orderId, "any")));
                }
            }
            assertEquals(20, paidCount + canceledCount);
            StockVO stock = h.stock("sku-3way");
            assertEquals(100L, stock.onHand());
            assertEquals(paidCount * 2L, stock.reserved());
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    @Timeout(20)
    void concurrentPickupVerifyVersusAfterSaleApproveEnforcesStrictMutualExclusion() throws Exception {
        StateMachineHarness h = new StateMachineHarness(BASE_NOW);
        h.seedSku("sku-mutex", "校徽帆布袋", "米白", 2900L, 0L, 100);

        ExecutorService pool = Executors.newFixedThreadPool(3);
        int completedWins = 0;
        int refundedWins = 0;
        int blockedInRequested = 0;
        try {
            for (int round = 0; round < 20; round++) {
                String buyer = "buyer-mutex-" + round;
                String reqKey = "key-mutex-" + round;
                OrderReadModel created = h.tx(() ->
                    h.checkout.checkout(buyer, MERCHANT_ID, List.of(new CheckoutItemEntity("sku-mutex", 2, 2900L, 0L)), reqKey)
                );
                String orderId = created.orderId();
                h.tx(() -> h.lifecycle.pay(buyer, orderId, "ALIPAY"));
                h.tx(() -> {
                    h.lifecycle.startPreparing(OWNER_ID, MERCHANT_ID, orderId);
                    h.lifecycle.markReady(OWNER_ID, MERCHANT_ID, orderId);
                    return null;
                });
                PickupTokenVO token = h.tx(() -> h.lifecycle.issuePickupToken(buyer, orderId));

                // 线程 1 执行自提核销，线程 2 申请退款后立即尝试审批退款（真正竞争终态互斥）
                CountDownLatch ready = new CountDownLatch(2);
                CountDownLatch start = new CountDownLatch(1);
                Future<String> verifyFuture = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, orderId, token.pinCode()));
                        return "VERIFIED";
                    } catch (AppException e) {
                        assertTrue(
                            ResponseCode.REFUND_STATE_INVALID.getCode().equals(e.getCode()) || ResponseCode.ORDER_STATE_INVALID.getCode().equals(e.getCode()),
                            "Unexpected verify code: " + e.getCode()
                        );
                        return "VERIFY_BLOCKED";
                    }
                });
                Future<String> refundAndApproveFuture = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> h.lifecycle.requestRefund(buyer, orderId, "临时不需要"));
                    } catch (AppException e) {
                        assertEquals(ResponseCode.REFUND_STATE_INVALID.getCode(), e.getCode());
                        return "REFUND_BLOCKED";
                    }
                    try {
                        h.tx(() -> {
                            h.lifecycle.merchantApproveRefund(OWNER_ID, MERCHANT_ID, orderId, "同意全额退款");
                            return null;
                        });
                        return "REFUNDED";
                    } catch (AppException e) {
                        assertEquals(ResponseCode.REFUND_STATE_INVALID.getCode(), e.getCode());
                        return "APPROVE_BLOCKED";
                    }
                });

                assertTrue(ready.await(5, TimeUnit.SECONDS));
                start.countDown();
                verifyFuture.get(5, TimeUnit.SECONDS);
                refundAndApproveFuture.get(5, TimeUnit.SECONDS);

                OrderAggregate order = h.orderService.order(orderId);
                PickupVO pickup = h.fulfillmentService.pickup(orderId);
                AfterSaleVO afterSale = h.afterSaleRepo.afterSale(orderId, false);
                if (order.state() == OrderStatusEnumVO.COMPLETED) {
                    completedWins++;
                    assertEquals(PickupStatusEnumVO.COMPLETED, pickup.state());
                    assertNull(afterSale);
                    assertFalse(h.orderRepo.refunds.contains(orderId));
                } else if (order.state() == OrderStatusEnumVO.REFUNDED) {
                    refundedWins++;
                    assertEquals(PickupStatusEnumVO.CANCELED, pickup.state());
                    assertEquals(AfterSaleStatusEnumVO.APPROVED, afterSale.state());
                    assertTrue(h.orderRepo.refunds.contains(orderId));
                    // 退款后原凭证与 6 位码均不得再核销或重签
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> h.tx(() -> h.lifecycle.issuePickupToken(buyer, orderId)));
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, orderId, token.token())));
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, () ->
                        h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, orderId, token.pinCode()))
                    );
                } else {
                    blockedInRequested++;
                    assertEquals(OrderStatusEnumVO.PAID, order.state());
                    assertEquals(AfterSaleStatusEnumVO.REQUESTED, afterSale.state());
                }
            }
            assertEquals(20, completedWins + refundedWins + blockedInRequested);
            StockVO finalStock = h.stock("sku-mutex");
            assertEquals(100L - completedWins * 2L, finalStock.onHand());
            assertEquals(blockedInRequested * 2L, finalStock.reserved());
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    @Timeout(20)
    void concurrentIdempotentReplaysNeverDuplicateEventsOrDoubleReleaseStock() throws Exception {
        StateMachineHarness h = new StateMachineHarness(BASE_NOW);
        h.seedSku("sku-idem", "运动水杯", "600ml", 3200L, 0L, 50);

        int threads = 6;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        try {
            // 1) 并发重放 checkout + cancel
            OrderReadModel ordCancel = runConcurrent(pool, threads, () ->
                h.tx(() -> h.checkout.checkout("buyer-c", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-idem", 3, 3200L, 0L)), "idem-cancel-key"))
            ).get(0);
            runConcurrent(pool, threads, () -> h.tx(() -> h.lifecycle.cancel("buyer-c", ordCancel.orderId())));
            assertEquals(OrderStatusEnumVO.CANCELED, h.orderService.order(ordCancel.orderId()).state());
            assertEquals(50L, h.stock("sku-idem").onHand());
            assertEquals(0L, h.stock("sku-idem").reserved());
            assertEquals(List.of("ORDER_CREATED", "CANCELED"), h.eventService.events(ordCancel.orderId()).stream().map(OrderEventVO::type).toList());

            // 2) 并发重放 pay + requestRefund + merchantApproveRefund
            OrderReadModel ordRefund = h.tx(() ->
                h.checkout.checkout("buyer-r", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-idem", 4, 3200L, 0L)), "idem-refund-key")
            );
            runConcurrent(pool, threads, () -> h.tx(() -> h.lifecycle.pay("buyer-r", ordRefund.orderId(), "CAMPUS_CARD")));
            assertEquals(4L, h.stock("sku-idem").reserved());
            runConcurrent(pool, threads, () -> h.tx(() -> h.lifecycle.requestRefund("buyer-r", ordRefund.orderId(), "买重了")));
            runConcurrent(pool, threads, () ->
                h.tx(() -> {
                    h.lifecycle.merchantApproveRefund(OWNER_ID, MERCHANT_ID, ordRefund.orderId(), "同意退款");
                    return null;
                })
            );
            assertEquals(OrderStatusEnumVO.REFUNDED, h.orderService.order(ordRefund.orderId()).state());
            assertEquals(50L, h.stock("sku-idem").onHand());
            assertEquals(0L, h.stock("sku-idem").reserved());
            assertEquals(
                List.of("ORDER_CREATED", "PAYMENT_SUCCEEDED", "REFUND_REQUESTED", "MERCHANT_APPROVED", "REFUND_COMPLETED"),
                h.eventService.events(ordRefund.orderId()).stream().map(OrderEventVO::type).toList()
            );
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    @Timeout(20)
    void concurrentReversedMultiSkuCheckoutAndCancelIsDeadlockFreeAndConservesStock() throws Exception {
        StateMachineHarness h = new StateMachineHarness(BASE_NOW);
        h.seedSku("sku-a", "A商品", "标准", 500L, 0L, 100);
        h.seedSku("sku-b", "B商品", "标准", 800L, 0L, 100);
        h.seedSku("sku-c", "C商品", "标准", 1100L, 0L, 100);

        // 先创建一批多 SKU 订单供取消线程与新下单线程高并发交错抢锁
        List<String> preCreated = new ArrayList<>();
        for (int i = 0; i < 8; i++) {
            final int idx = i;
            OrderReadModel created = h.tx(() ->
                h.checkout.checkout(
                    "pre-buyer-" + idx,
                    MERCHANT_ID,
                    List.of(
                        new CheckoutItemEntity("sku-c", 1, 1100L, 0L),
                        new CheckoutItemEntity("sku-b", 1, 800L, 0L),
                        new CheckoutItemEntity("sku-a", 1, 500L, 0L)
                    ),
                    "pre-key-" + idx
                )
            );
            preCreated.add(created.orderId());
        }

        int totalThreads = 16;
        ExecutorService pool = Executors.newFixedThreadPool(totalThreads);
        CountDownLatch ready = new CountDownLatch(totalThreads);
        CountDownLatch start = new CountDownLatch(1);
        List<List<String>> lockTraces = Collections.synchronizedList(new ArrayList<>());
        List<Future<Void>> futures = new ArrayList<>();
        AtomicInteger newCheckouts = new AtomicInteger();

        try {
            // 8 个线程逆序/正序交替下单
            for (int i = 0; i < 8; i++) {
                final int idx = i;
                final List<CheckoutItemEntity> items =
                    idx % 2 == 0
                        ? List.of(
                              new CheckoutItemEntity("sku-c", 1, 1100L, 0L),
                              new CheckoutItemEntity("sku-a", 1, 500L, 0L),
                              new CheckoutItemEntity("sku-b", 1, 800L, 0L)
                          )
                        : List.of(
                              new CheckoutItemEntity("sku-b", 1, 800L, 0L),
                              new CheckoutItemEntity("sku-c", 1, 1100L, 0L),
                              new CheckoutItemEntity("sku-a", 1, 500L, 0L)
                          );
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(start.await(5, TimeUnit.SECONDS));
                        List<String> trace = new ArrayList<>();
                        h.stockLockTrace.set(trace);
                        try {
                            h.tx(() -> h.checkout.checkout("new-buyer-" + idx, MERCHANT_ID, items, "new-key-" + idx));
                            newCheckouts.incrementAndGet();
                            lockTraces.add(List.copyOf(trace));
                            return null;
                        } finally {
                            h.stockLockTrace.remove();
                        }
                    })
                );
            }
            // 8 个线程同时取消预置多 SKU 订单（释放预占并锁定全部 3 个 SKU 库存）
            for (int i = 0; i < 8; i++) {
                final int idx = i;
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(start.await(5, TimeUnit.SECONDS));
                        List<String> trace = new ArrayList<>();
                        h.stockLockTrace.set(trace);
                        try {
                            h.tx(() -> h.lifecycle.cancel("pre-buyer-" + idx, preCreated.get(idx)));
                            lockTraces.add(List.copyOf(trace));
                            return null;
                        } finally {
                            h.stockLockTrace.remove();
                        }
                    })
                );
            }

            assertTrue(ready.await(5, TimeUnit.SECONDS));
            start.countDown();
            for (Future<Void> f : futures) {
                f.get(10, TimeUnit.SECONDS);
            }
        } finally {
            pool.shutdownNow();
        }

        assertEquals(8, newCheckouts.get());
        for (List<String> trace : lockTraces) {
            assertEquals(List.of("sku-a", "sku-b", "sku-c"), trace, "下单与取消均须严格按 skuId 升序获取库存锁");
        }
        for (String sku : List.of("sku-a", "sku-b", "sku-c")) {
            StockVO s = h.stock(sku);
            assertEquals(100L, s.onHand());
            assertEquals(8L, s.reserved(), "8笔取消释放+8笔新单预占后，每个 SKU 预占应严格等于 8");
        }
    }

    @Test
    void boundaryInputsAndCrossTenantAttemptsAreRejectedCleanly() {
        StateMachineHarness h = new StateMachineHarness(BASE_NOW);
        h.seedSku("sku-b1", "涂改带", "白色", 600L, 0L, 20);

        // 1) 下单边界输入：空白/重复 SKU、数量 0/-1/100、超长备注、控制字符键与备注
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() ->
                h.checkout.checkout(
                    "buyer-1",
                    MERCHANT_ID,
                    List.of(new CheckoutItemEntity("sku-b1", 1, 600L, 0L), new CheckoutItemEntity(" sku-b1 ", 1, 600L, 0L)),
                    "k-dup"
                )
            )
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> h.checkout.checkout("buyer-1", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-b1", 0, 600L, 0L)), "k-q0"))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> h.checkout.checkout("buyer-1", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-b1", -1, 600L, 0L)), "k-qneg"))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> h.checkout.checkout("buyer-1", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-b1", 100, 600L, 0L)), "k-q100"))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() ->
                h.checkout.checkout("buyer-1", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-b1", 1, 600L, 0L)), "k-note", "备".repeat(201), "IMMEDIATE")
            )
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> h.checkout.checkout("buyer-1", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-b1", 1, 600L, 0L)), "k-bad\nkey", "", "IMMEDIATE"))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() ->
                h.checkout.checkout("buyer-1", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-b1", 1, 600L, 0L)), "k-bad-note", "bad\u0000note", "IMMEDIATE")
            )
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> h.checkout.checkout("buyer-1", MERCHANT_ID, List.of(new CheckoutItemEntity("sku\u0000b1", 1, 600L, 0L)), "k-bad-sku"))
        );

        // 2) 购物车数量/空白伪装/控制字符守卫
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.cartCase.set("buyer-1", "sku-b1", 0));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.cartCase.set("buyer-1", "sku-b1", -1));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.cartCase.set("buyer-1", "sku-b1", 100));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.cartCase.add("buyer-1", "sku-b1\n", 1));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.cartCase.delete("buyer-1", "sku\u00001"));
        h.tx(() -> {
            h.cartService.setCart("buyer-1", MERCHANT_ID, " sku-b1 ", 60);
            return null;
        });
        assertAppCode(ResponseCode.CART_QUANTITY_LIMIT, () -> h.tx(() -> h.cartService.addCart("buyer-1", MERCHANT_ID, "sku-b1", 40)));

        // 3) 跨租户访问（AUTH_FORBIDDEN）与超长/控制字符原因及核销码
        OrderReadModel created = h.tx(() -> h.checkout.checkout("buyer-1", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-b1", 1, 600L, 0L)), "k-tenant"));
        String orderId = created.orderId();

        // 其他买家无法支付、取消、签发凭证、申请退款、申诉
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> h.tx(() -> h.lifecycle.pay("stranger", orderId, "WECHAT_PAY")));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> h.tx(() -> h.lifecycle.cancel("stranger", orderId)));

        h.tx(() -> h.lifecycle.pay("buyer-1", orderId, "WECHAT_PAY"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () ->
            h.tx(() -> {
                h.lifecycle.startPreparing(OWNER_ID, OTHER_MERCHANT_ID, orderId);
                return null;
            })
        );
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () ->
            h.tx(() -> {
                h.lifecycle.markReady(OWNER_ID, OTHER_MERCHANT_ID, orderId);
                return null;
            })
        );
        h.tx(() -> {
            h.lifecycle.markReady(OWNER_ID, MERCHANT_ID, orderId);
            return null;
        });
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> h.tx(() -> h.lifecycle.issuePickupToken("stranger", orderId)));
        PickupTokenVO tok = h.tx(() -> h.lifecycle.issuePickupToken("buyer-1", orderId));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, OTHER_MERCHANT_ID, orderId, tok.token())));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.tx(() -> h.lifecycle.quickVerifyPickup(OWNER_ID, MERCHANT_ID, tok.qrPayload() + "\n")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.tx(() -> h.lifecycle.quickVerifyPickup(OWNER_ID, MERCHANT_ID, "   ")));

        // 跨买家退款/申诉与跨商户裁决
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> h.tx(() -> h.lifecycle.requestRefund("stranger", orderId, "越权申请")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.tx(() -> h.lifecycle.requestRefund("buyer-1", orderId, "超".repeat(501))));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.tx(() -> h.lifecycle.requestRefund("buyer-1", orderId, "含\u0000控制符")));
        h.tx(() -> h.lifecycle.requestRefund("buyer-1", orderId, "商品破损"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () ->
            h.tx(() -> {
                h.lifecycle.merchantApproveRefund(OWNER_ID, OTHER_MERCHANT_ID, orderId, "越权审批");
                return null;
            })
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> {
                h.lifecycle.merchantRejectRefund(OWNER_ID, MERCHANT_ID, orderId, "   ");
                return null;
            })
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> {
                h.lifecycle.merchantRejectRefund(OWNER_ID, MERCHANT_ID, orderId, "坏\n理由");
                return null;
            })
        );
        h.tx(() -> {
            h.lifecycle.merchantRejectRefund(OWNER_ID, MERCHANT_ID, orderId, "核实无误");
            return null;
        });
        // 已驳回重放时空白理由依然必须被拦截
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> {
                h.lifecycle.merchantRejectRefund(OWNER_ID, MERCHANT_ID, orderId, "  ");
                return null;
            })
        );
        // 陌生人申诉立即返回 AUTH_FORBIDDEN
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () ->
            h.tx(() -> {
                h.lifecycle.appeal("stranger", orderId);
                return null;
            })
        );
        h.tx(() -> {
            h.lifecycle.appeal("buyer-1", orderId);
            return null;
        });
        // 平台介入争议期间，商户不得审批或驳回
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () ->
            h.tx(() -> {
                h.lifecycle.merchantApproveRefund(OWNER_ID, MERCHANT_ID, orderId, "商户越权介入");
                return null;
            })
        );
        h.tx(() -> {
            h.lifecycle.platformApproveRefund(ADMIN_ID, orderId, "平台裁定退款");
            return null;
        });
        // 已同意退款重放时空白/超长理由依然必须被拦截
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> {
                h.lifecycle.platformApproveRefund(ADMIN_ID, orderId, " ");
                return null;
            })
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> {
                h.lifecycle.platformApproveRefund(ADMIN_ID, orderId, "超".repeat(501));
                return null;
            })
        );
    }

    @Test
    void whitespacePaddedOrderIdCannotBypassRefundMutexAppealCapOrReviewDedup() {
        StateMachineHarness h = new StateMachineHarness(BASE_NOW);
        h.seedSku("sku-ws", "复习资料册", "A4", 1800L, 0L, 10);

        OrderReadModel created = h.tx(() -> h.checkout.checkout("buyer-ws", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-ws", 1, 1800L, 0L)), "k-ws-1"));
        String orderId = created.orderId();
        String paddedOrderId = "  " + orderId + "  ";

        h.tx(() -> h.lifecycle.pay("buyer-ws", paddedOrderId, "WECHAT_PAY"));
        h.tx(() -> {
            h.lifecycle.startPreparing(OWNER_ID, MERCHANT_ID, paddedOrderId);
            h.lifecycle.markReady(OWNER_ID, MERCHANT_ID, paddedOrderId);
            return null;
        });
        PickupTokenVO token = h.tx(() -> h.lifecycle.issuePickupToken("buyer-ws", paddedOrderId));

        // 发起退款后，首尾带空白的 orderId 绝不能绕过售后互斥直接签发或核销提货凭证
        h.tx(() -> h.lifecycle.requestRefund("buyer-ws", paddedOrderId, "课程取消"));
        // 幂等重放（含空白 orderId）不得写入重复 REFUND_REQUESTED 事件
        h.tx(() -> h.lifecycle.requestRefund("buyer-ws", paddedOrderId, "课程取消"));
        assertEquals(
            1L,
            h.eventService
                .events(orderId)
                .stream()
                .filter(e -> "REFUND_REQUESTED".equals(e.type()))
                .count()
        );
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> h.tx(() -> h.lifecycle.issuePickupToken("buyer-ws", paddedOrderId)));
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, paddedOrderId, token.token())));
        assertEquals(OrderStatusEnumVO.PAID, h.orderService.order(orderId).state());

        // 商户使用带空白 orderId 驳回售后应正常匹配同一售后单
        h.tx(() -> {
            h.lifecycle.merchantRejectRefund(OWNER_ID, MERCHANT_ID, paddedOrderId, "商品完好");
            return null;
        });

        // 连续 3 轮申诉 + 平台驳回：重放 DISPUTED（含空白 orderId）不得刷出重复 REFUND_DISPUTED，且第 4 轮申诉必须被拒绝
        for (int round = 1; round <= 3; round++) {
            h.tx(() -> {
                h.lifecycle.appeal("buyer-ws", paddedOrderId);
                return null;
            });
            // DISPUTED 期间带空白 orderId 的提货核销与重复申诉均须受控
            assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, paddedOrderId, token.token())));
            h.tx(() -> {
                h.lifecycle.appeal("buyer-ws", paddedOrderId);
                return null;
            });
            assertEquals(
                round,
                h.eventService
                    .events(orderId)
                    .stream()
                    .filter(e -> "REFUND_DISPUTED".equals(e.type()))
                    .count()
            );
            final int currentRound = round;
            h.tx(() -> {
                h.lifecycle.platformRejectRefund(ADMIN_ID, paddedOrderId, "平台第" + currentRound + "轮驳回");
                return null;
            });
        }
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () ->
            h.tx(() -> {
                h.lifecycle.appeal("buyer-ws", paddedOrderId);
                return null;
            })
        );

        // 售后最终停留在 REJECTED 后买家正常核销完成，随后所有逆向终态迁移均被拦截
        h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, paddedOrderId, token.token()));
        assertEquals(OrderStatusEnumVO.COMPLETED, h.orderService.order(orderId).state());
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> h.tx(() -> h.lifecycle.cancel("buyer-ws", paddedOrderId)));
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> h.tx(() -> h.lifecycle.requestRefund("buyer-ws", paddedOrderId, "已提货")));
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () ->
            h.tx(() -> {
                h.lifecycle.appeal("buyer-ws", paddedOrderId);
                return null;
            })
        );
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () ->
            h.tx(() -> {
                h.lifecycle.merchantApproveRefund(OWNER_ID, MERCHANT_ID, paddedOrderId, "已核销不可退款");
                return null;
            })
        );

        // 已完成订单提交评价后，带空白 orderId 不得绕过重复评价校验
        List<OrderReviewVO> reviews = h.tx(() -> h.lifecycle.submitOrderReview("buyer-ws", paddedOrderId, 5, "准时", "体验很好"));
        assertEquals(1, reviews.size());
        assertEquals(orderId, reviews.get(0).orderId());
        assertAppCode(ResponseCode.STATE_CONFLICT, () -> h.tx(() -> h.lifecycle.submitOrderReview("buyer-ws", paddedOrderId, 5, "准时", "重复刷评价")));
        assertAppCode(ResponseCode.STATE_CONFLICT, () -> h.tx(() -> h.lifecycle.submitOrderReview("buyer-ws", orderId, 5, "准时", "重复刷评价")));
    }

    @Test
    void quickVerifyRedisPinFailureRecordsBruteForceAndDomainInputGuardsRejectBadValues() {
        StateMachineHarness h = new StateMachineHarness(BASE_NOW);
        h.seedSku("sku-pin", "双面胶", "标准", 400L, 0L, 10);

        OrderReadModel created = h.tx(() -> h.checkout.checkout("buyer-pin", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-pin", 1, 400L, 0L)), "k-pin-1"));
        String orderId = created.orderId();
        h.tx(() -> h.lifecycle.pay("buyer-pin", orderId, "WECHAT_PAY"));
        h.tx(() -> {
            h.lifecycle.markReady(OWNER_ID, MERCHANT_ID, orderId);
            return null;
        });
        PickupTokenVO issued = h.tx(() -> h.lifecycle.issuePickupToken("buyer-pin", orderId));

        // Redis 6 位短码解析成长令牌后若已过期，quickVerifyPickup 必须严格记录一次失败（不漏记也不双记）
        ICampusRedisPort redisHub = mock(ICampusRedisPort.class);
        when(redisHub.peekOrConsumePickupPin(MERCHANT_ID, issued.pinCode(), true)).thenReturn(orderId + "|" + issued.token());
        ReflectionTestUtils.setField(h.lifecycle, "redisHub", redisHub);
        h.setNow(BASE_NOW.plusSeconds(1201));
        assertAppCode(ResponseCode.PICKUP_INVALID, () -> h.tx(() -> h.lifecycle.quickVerifyPickup(OWNER_ID, MERCHANT_ID, issued.pinCode())));
        verify(redisHub, times(1)).recordPinFailure(MERCHANT_ID, OWNER_ID);

        // 售后凭证图拒绝仅含控制字符的输入；自提短码查询拒绝超长/控制字符商户号；购物车与事件批量查询规范化输入
        OrderAggregate paidOrder = h.orderService.order(orderId);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AfterSaleAggregate.request(paidOrder, "buyer-pin", "有瑕疵", "\n", null, "as-ctrl-1", BASE_NOW));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AfterSaleAggregate.request(paidOrder, "buyer-pin", "有瑕疵", "\r\t", null, "as-ctrl-2", BASE_NOW));
        assertNull(h.fulfillmentService.findReadyByMerchantAndPin("m".repeat(65), issued.pinCode()));
        assertNull(h.fulfillmentService.findReadyByMerchantAndPin(MERCHANT_ID + "\n", issued.pinCode()));

        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.cartService.cart("buyer\n1"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> {
                h.cartService.lockCart("buyer\u00001");
                return null;
            })
        );
        h.tx(() -> {
            h.cartService.lockCart(" buyer-pin ");
            h.cartService.setCart("buyer-pin", MERCHANT_ID, "sku-pin", 2);
            return null;
        });
        assertEquals(1, h.cartService.cart(" buyer-pin ").size());

        assertEquals(1, h.eventService.eventsByOrders(List.of(orderId, " " + orderId + " ")).size());
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.eventService.eventsByOrders(List.of("ord\n1")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> {
                h.orderService.save(null);
                return null;
            })
        );
    }

    @Test
    @Timeout(20)
    void concurrentApproveVersusRejectAndVerifyReplayMaintainStrictInvariants() throws Exception {
        StateMachineHarness h = new StateMachineHarness(BASE_NOW);
        h.seedSku("sku-race", "校园徽章", "金色", 2500L, 0L, 100);

        int threads = 6;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        int approvedWins = 0;
        int rejectedWins = 0;
        try {
            // 1) 商户并发审批同意 vs 驳回竞态：严格单胜者且库存守恒
            for (int round = 0; round < 16; round++) {
                String buyer = "buyer-ar-" + round;
                String reqKey = "k-ar-" + round;
                OrderReadModel created = h.tx(() -> h.checkout.checkout(buyer, MERCHANT_ID, List.of(new CheckoutItemEntity("sku-race", 1, 2500L, 0L)), reqKey));
                String orderId = created.orderId();
                h.tx(() -> h.lifecycle.pay(buyer, orderId, "WECHAT_PAY"));
                h.tx(() -> h.lifecycle.requestRefund(buyer, orderId, "换购其他款式"));

                CountDownLatch ready = new CountDownLatch(2);
                CountDownLatch start = new CountDownLatch(1);
                Future<String> approveF = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> {
                            h.lifecycle.merchantApproveRefund(OWNER_ID, MERCHANT_ID, orderId, "同意退款");
                            return null;
                        });
                        return "APPROVED";
                    } catch (AppException e) {
                        assertEquals(ResponseCode.REFUND_STATE_INVALID.getCode(), e.getCode());
                        return "APPROVE_REJECTED";
                    }
                });
                Future<String> rejectF = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> {
                            h.lifecycle.merchantRejectRefund(OWNER_ID, MERCHANT_ID, orderId, "拒绝退款");
                            return null;
                        });
                        return "REJECTED";
                    } catch (AppException e) {
                        assertEquals(ResponseCode.REFUND_STATE_INVALID.getCode(), e.getCode());
                        return "REJECT_REJECTED";
                    }
                });

                assertTrue(ready.await(5, TimeUnit.SECONDS));
                start.countDown();
                String appRes = approveF.get(5, TimeUnit.SECONDS);
                String rejRes = rejectF.get(5, TimeUnit.SECONDS);

                OrderAggregate finalOrder = h.orderService.order(orderId);
                AfterSaleVO finalSale = h.afterSaleRepo.afterSale(orderId, false);
                if (finalOrder.state() == OrderStatusEnumVO.REFUNDED) {
                    approvedWins++;
                    assertEquals("APPROVED", appRes);
                    assertEquals("REJECT_REJECTED", rejRes);
                    assertEquals(AfterSaleStatusEnumVO.APPROVED, finalSale.state());
                    assertEquals(PickupStatusEnumVO.CANCELED, h.fulfillmentService.pickup(orderId).state());
                } else {
                    rejectedWins++;
                    assertEquals(OrderStatusEnumVO.PAID, finalOrder.state());
                    assertEquals("REJECTED", rejRes);
                    assertEquals("APPROVE_REJECTED", appRes);
                    assertEquals(AfterSaleStatusEnumVO.REJECTED, finalSale.state());
                }
            }
            assertEquals(16, approvedWins + rejectedWins);
            assertEquals(100L, h.stock("sku-race").onHand());
            assertEquals((long) rejectedWins, h.stock("sku-race").reserved());

            // 2) 6 线程并发重放合法提货核销：库存只实扣 1 次，PICKED_UP 事件只记录 1 条
            OrderReadModel ordVerify = h.tx(() ->
                h.checkout.checkout("buyer-vrep", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-race", 3, 2500L, 0L)), "k-vrep")
            );
            String verifyOrderId = ordVerify.orderId();
            h.tx(() -> h.lifecycle.pay("buyer-vrep", verifyOrderId, "ALIPAY"));
            h.tx(() -> {
                h.lifecycle.markReady(OWNER_ID, MERCHANT_ID, verifyOrderId);
                return null;
            });
            PickupTokenVO tok = h.tx(() -> h.lifecycle.issuePickupToken("buyer-vrep", verifyOrderId));
            long onHandBefore = h.stock("sku-race").onHand();
            long reservedBefore = h.stock("sku-race").reserved();

            runConcurrent(pool, threads, () -> h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, verifyOrderId, tok.token())));

            assertEquals(OrderStatusEnumVO.COMPLETED, h.orderService.order(verifyOrderId).state());
            assertEquals(PickupStatusEnumVO.COMPLETED, h.fulfillmentService.pickup(verifyOrderId).state());
            assertEquals(onHandBefore - 3L, h.stock("sku-race").onHand());
            assertEquals(reservedBefore - 3L, h.stock("sku-race").reserved());
            assertEquals(
                1L,
                h.eventService
                    .events(verifyOrderId)
                    .stream()
                    .filter(e -> "PICKED_UP".equals(e.type()))
                    .count()
            );
        } finally {
            pool.shutdownNow();
        }
    }

    private static <T> List<T> runConcurrent(ExecutorService pool, int threads, Callable<T> task) throws Exception {
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<T>> futures = new ArrayList<>(threads);
        for (int i = 0; i < threads; i++) {
            futures.add(
                pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    return task.call();
                })
            );
        }
        assertTrue(ready.await(5, TimeUnit.SECONDS));
        start.countDown();
        List<T> results = new ArrayList<>(threads);
        for (Future<T> f : futures) {
            results.add(f.get(10, TimeUnit.SECONDS));
        }
        return results;
    }

    /** 确定性行锁与回滚内存交易基座（零 Thread.sleep）。 */
    private static final class StateMachineHarness {

        private final MutableClock clock;
        private final LockManager locks = new LockManager();
        final InMemoryOrderRepository orderRepo;
        final InMemoryAfterSaleRepository afterSaleRepo;
        final InMemoryOrderEventRepository eventRepo;
        final InMemoryCartRepository cartRepo;
        final InMemoryInventoryRepository inventoryRepo;
        final InMemoryFulfillmentRepository fulfillmentRepo;
        final Map<String, SkuOfferVO> catalogOffers = new ConcurrentHashMap<>();

        final OrderServiceImpl orderService;
        final AfterSaleServiceImpl afterSaleService;
        final OrderEventServiceImpl eventService;
        final CartServiceImpl cartService;
        final InventoryServiceImpl inventoryService;
        final FulfillmentServiceImpl fulfillmentService;
        final CheckoutCaseImpl checkout;
        final OrderLifecycleCaseImpl lifecycle;
        final CartCaseImpl cartCase;

        final ThreadLocal<List<String>> stockLockTrace = new ThreadLocal<>();

        StateMachineHarness(Instant start) {
            this.clock = new MutableClock(start);
            this.orderRepo = new InMemoryOrderRepository(locks);
            this.afterSaleRepo = new InMemoryAfterSaleRepository(locks);
            this.eventRepo = new InMemoryOrderEventRepository(locks);
            this.cartRepo = new InMemoryCartRepository(locks);
            this.inventoryRepo = new InMemoryInventoryRepository(locks, this);
            this.fulfillmentRepo = new InMemoryFulfillmentRepository(locks);

            this.orderService = new OrderServiceImpl(orderRepo, clock);
            this.afterSaleService = new AfterSaleServiceImpl(afterSaleRepo, clock);
            this.eventService = new OrderEventServiceImpl(eventRepo, clock);
            this.cartService = new CartServiceImpl(cartRepo);
            this.inventoryService = new InventoryServiceImpl(inventoryRepo, mock(IInventoryQueryRepository.class));
            this.fulfillmentService = new FulfillmentServiceImpl(fulfillmentRepo, clock);

            UserAccountAggregate activeUser = mock(UserAccountAggregate.class, withSettings().stubOnly());
            when(activeUser.getDisplayName()).thenReturn("测试同学");

            IUserAccountService accounts = mock(IUserAccountService.class, withSettings().stubOnly());
            when(accounts.requireActive(anyString())).thenReturn(activeUser);

            IMerchantService merchants = mock(IMerchantService.class, withSettings().stubOnly());
            MerchantVO merchantVO = new MerchantVO(MERCHANT_ID, "app-3c", "校园旗舰店", "文具", "ACTIVE", STORE_ID, "东门自提点", "东门一楼", "", "", "");
            when(merchants.requireActiveForNewTrade(MERCHANT_ID)).thenReturn(merchantVO);

            ICatalogService catalog = mock(ICatalogService.class, withSettings().stubOnly());
            when(catalog.saleOffers(anyList())).thenAnswer(inv -> resolveCatalogOffers(inv.getArgument(0)));
            when(catalog.saleOffersForUpdate(anyList())).thenAnswer(inv -> resolveCatalogOffers(inv.getArgument(0)));

            IAccessService access = mock(IAccessService.class, withSettings().stubOnly());
            doNothing().when(access).requirePermission(anyString(), anyString(), anyString());
            doNothing().when(access).requireAdmin(anyString());
            doNothing().when(access).audit(anyString(), anyString(), anyString(), anyString(), anyString());

            IOrderQueryCase query = mock(IOrderQueryCase.class, withSettings().stubOnly());
            when(query.view(any(OrderAggregate.class))).thenAnswer(inv -> {
                OrderAggregate o = inv.getArgument(0);
                return new OrderReadModel(
                    o,
                    "校园旗舰店",
                    fulfillmentRepo.pickup(o.getId(), false),
                    afterSaleRepo.afterSale(o.getId(), false),
                    eventRepo.events(o.getId()),
                    false
                );
            });

            this.checkout = new CheckoutCaseImpl(accounts, merchants, catalog, inventoryService, orderService, eventService, cartService, query, clock);
            this.lifecycle = new OrderLifecycleCaseImpl(
                orderService,
                eventService,
                afterSaleService,
                fulfillmentService,
                inventoryService,
                access,
                accounts,
                merchants,
                query,
                clock
            );
            this.cartCase = new CartCaseImpl(cartService, catalog, merchants, accounts, inventoryService);
        }

        private List<SkuOfferVO> resolveCatalogOffers(List<String> skuIds) {
            List<SkuOfferVO> out = new ArrayList<>();
            for (String skuId : skuIds) {
                SkuOfferVO offer = catalogOffers.get(skuId);
                if (offer == null) throw new AppException(ResponseCode.PRODUCT_UNAVAILABLE);
                out.add(offer);
            }
            return out;
        }

        void setNow(Instant now) {
            clock.set(now);
        }

        void seedSku(String skuId, String title, String specKey, long priceCent, long version, long onHand) {
            catalogOffers.put(
                skuId,
                new SkuOfferVO(skuId, "prod-" + skuId, MERCHANT_ID, STORE_ID, title, specKey, priceCent, version, "PUBLISHED", "ACTIVE", "", "")
            );
            inventoryRepo.stocks.put(STORE_ID + "|" + skuId, new StockVO(MERCHANT_ID, STORE_ID, skuId, onHand, 0L, 0L));
        }

        StockVO stock(String skuId) {
            return inventoryRepo.stocks.get(STORE_ID + "|" + skuId);
        }

        <T> T tx(Supplier<T> work) {
            TxContext ctx = locks.begin();
            try {
                T result = work.get();
                locks.commit(ctx);
                return result;
            } catch (RuntimeException | Error ex) {
                locks.rollback(ctx);
                throw ex;
            }
        }
    }

    private static final class MutableClock extends Clock {

        private final AtomicReference<Instant> current;

        MutableClock(Instant initial) {
            this.current = new AtomicReference<>(initial);
        }

        void set(Instant next) {
            current.set(next);
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return current.get();
        }
    }

    private static final class TxContext {

        final Deque<ReentrantLock> acquiredLocks = new ArrayDeque<>();
        final Deque<Runnable> undoActions = new ArrayDeque<>();
    }

    private static final class LockManager {

        private final ConcurrentHashMap<String, ReentrantLock> rowLocks = new ConcurrentHashMap<>();
        private final ThreadLocal<TxContext> currentTx = new ThreadLocal<>();

        TxContext begin() {
            if (currentTx.get() != null) throw new IllegalStateException("nested tx not supported");
            TxContext ctx = new TxContext();
            currentTx.set(ctx);
            return ctx;
        }

        void lock(String key) {
            TxContext ctx = currentTx.get();
            if (ctx == null) return;
            ReentrantLock lock = rowLocks.computeIfAbsent(key, k -> new ReentrantLock(true));
            if (!lock.isHeldByCurrentThread()) {
                lock.lock();
                ctx.acquiredLocks.push(lock);
            }
        }

        void onRollback(Runnable undo) {
            TxContext ctx = currentTx.get();
            if (ctx != null) ctx.undoActions.push(undo);
        }

        void commit(TxContext ctx) {
            try {
                while (!ctx.acquiredLocks.isEmpty()) ctx.acquiredLocks.pop().unlock();
            } finally {
                currentTx.remove();
            }
        }

        void rollback(TxContext ctx) {
            try {
                while (!ctx.undoActions.isEmpty()) ctx.undoActions.pop().run();
            } finally {
                try {
                    while (!ctx.acquiredLocks.isEmpty()) ctx.acquiredLocks.pop().unlock();
                } finally {
                    currentTx.remove();
                }
            }
        }
    }

    private static final class InMemoryOrderRepository implements IOrderRepository {

        private final LockManager locks;
        final ConcurrentHashMap<String, CheckoutRequestVO> requests = new ConcurrentHashMap<>();
        final ConcurrentHashMap<String, OrderAggregate> orders = new ConcurrentHashMap<>();
        final Set<String> payments = ConcurrentHashMap.newKeySet();
        final Set<String> refunds = ConcurrentHashMap.newKeySet();
        final ConcurrentHashMap<String, List<OrderReviewVO>> reviewsByOrder = new ConcurrentHashMap<>();

        InMemoryOrderRepository(LockManager locks) {
            this.locks = locks;
        }

        @Override
        public CheckoutRequestVO begin(String user, String key, String fingerprint) {
            String gateKey = user + "|" + key;
            locks.lock("gate:" + gateKey);
            CheckoutRequestVO existing = requests.get(gateKey);
            if (existing != null) return existing;
            CheckoutRequestVO created = new CheckoutRequestVO(user, key, fingerprint, null);
            requests.put(gateKey, created);
            locks.onRollback(() -> requests.remove(gateKey));
            return created;
        }

        @Override
        public void finishRequest(String user, String key, String order) {
            String gateKey = user + "|" + key;
            locks.lock("gate:" + gateKey);
            CheckoutRequestVO prev = requests.get(gateKey);
            if (prev == null || prev.orderId() != null) throw new AppException(ResponseCode.REQUEST_CONFLICT);
            requests.put(gateKey, new CheckoutRequestVO(user, key, prev.fingerprint(), order));
            locks.onRollback(() -> requests.put(gateKey, prev));
        }

        @Override
        public void insert(OrderAggregate order) {
            locks.lock("order:" + order.getId());
            orders.put(order.getId(), cloneOrder(order));
            locks.onRollback(() -> orders.remove(order.getId()));
        }

        @Override
        public OrderAggregate order(String id, boolean lock) {
            if (lock) locks.lock("order:" + id);
            OrderAggregate stored = orders.get(id);
            return stored == null ? null : cloneOrder(stored);
        }

        @Override
        public void save(OrderAggregate order) {
            locks.lock("order:" + order.getId());
            OrderAggregate prev = orders.get(order.getId());
            if (prev == null) throw new AppException(ResponseCode.NOT_FOUND);
            orders.put(order.getId(), cloneOrder(order));
            locks.onRollback(() -> orders.put(order.getId(), prev));
        }

        private static OrderAggregate cloneOrder(OrderAggregate o) {
            return new OrderAggregate(
                o.getId(),
                o.getBuyerId(),
                o.getMerchantId(),
                o.getStoreId(),
                o.getPickupStoreName(),
                o.getPickupLocation(),
                o.getBuyerRemark(),
                o.getPickupSlot(),
                o.getPaymentChannel(),
                o.getPaymentTradeNo(),
                o.getItems(),
                o.getStatus(),
                o.getDeadline(),
                o.getCreatedAt()
            );
        }

        @Override
        public void payment(String order, long amount) {
            if (payments.add(order)) locks.onRollback(() -> payments.remove(order));
        }

        @Override
        public void refund(String order, long amount) {
            if (refunds.add(order)) locks.onRollback(() -> refunds.remove(order));
        }

        @Override
        public void insertReview(OrderReviewVO review) {
            List<OrderReviewVO> bucket = reviewsByOrder.computeIfAbsent(review.orderId(), k -> Collections.synchronizedList(new ArrayList<>()));
            bucket.add(review);
            locks.onRollback(() -> bucket.remove(review));
        }

        @Override
        public boolean hasOrderReviews(String orderId) {
            List<OrderReviewVO> bucket = reviewsByOrder.get(orderId);
            return bucket != null && !bucket.isEmpty();
        }

        @Override
        public long countOrders(String buyer, String merchant, String status) {
            return 0;
        }

        @Override
        public long countOrders(String buyer, String merchant, String status, String q) {
            return 0;
        }

        @Override
        public List<OrderAggregate> orders(String buyer, String merchant, String status, int offset, int size) {
            return List.of();
        }

        @Override
        public List<OrderAggregate> orders(String buyer, String merchant, String status, int offset, int size, String q) {
            return List.of();
        }

        @Override
        public List<OrderAggregate> ordersByPickupState(String buyer, String merchant, String status, int offset, int size, String q, String pickupState) {
            return List.of();
        }

        @Override
        public long countOrdersByPickupState(String buyer, String merchant, String status, String q, String pickupState) {
            return 0;
        }

        @Override
        public List<String> expired(Instant now) {
            return List.of();
        }

        @Override
        public List<String> expiredAfter(Instant now, String after, int limit) {
            return List.of();
        }

        @Override
        public Instant oldestExpired(Instant now) {
            return null;
        }

        @Override
        public TradingStatsVO statistics(String merchant) {
            return null;
        }

        @Override
        public OperationsStatisticsVO operationsStatistics(String merchant, Instant start, Instant end, Instant asOf, String timezone) {
            return null;
        }
    }

    private static final class InMemoryInventoryRepository implements IInventoryRepository {

        private final LockManager locks;
        private final StateMachineHarness harness;
        final ConcurrentHashMap<String, StockVO> stocks = new ConcurrentHashMap<>();
        final ConcurrentHashMap<String, ReservationVO> reservations = new ConcurrentHashMap<>();
        final List<StockMovementVO> movements = Collections.synchronizedList(new ArrayList<>());

        InMemoryInventoryRepository(LockManager locks, StateMachineHarness harness) {
            this.locks = locks;
            this.harness = harness;
        }

        @Override
        public StockVO stock(String store, String sku, boolean lock) {
            String key = store + "|" + sku;
            if (lock) {
                locks.lock("stock:" + key);
                List<String> trace = harness.stockLockTrace.get();
                if (trace != null) trace.add(sku);
            }
            return stocks.get(key);
        }

        @Override
        public void save(StockVO stock) {
            String key = stock.storeId() + "|" + stock.skuId();
            locks.lock("stock:" + key);
            StockVO prev = stocks.get(key);
            if (prev == null || prev.version() != stock.version()) throw new AppException(ResponseCode.STATE_CONFLICT);
            stocks.put(key, new StockVO(stock.merchantId(), stock.storeId(), stock.skuId(), stock.onHand(), stock.reserved(), stock.version() + 1));
            locks.onRollback(() -> stocks.put(key, prev));
        }

        @Override
        public ReservationVO reservation(String order, String sku) {
            return reservations.get(order + "|" + sku);
        }

        @Override
        public List<ReservationVO> reservations(String order) {
            return reservations
                .values()
                .stream()
                .filter(r -> order.equals(r.orderId()))
                .toList();
        }

        @Override
        public void reserve(ReservationVO reservation) {
            String key = reservation.orderId() + "|" + reservation.skuId();
            locks.lock("res:" + key);
            reservations.put(key, reservation);
            locks.onRollback(() -> reservations.remove(key));
        }

        @Override
        public void transition(String order, String sku, String status) {
            String key = order + "|" + sku;
            locks.lock("res:" + key);
            ReservationVO prev = reservations.get(key);
            if (prev == null) throw new AppException(ResponseCode.STATE_CONFLICT);
            reservations.put(key, new ReservationVO(prev.orderId(), prev.storeId(), prev.skuId(), prev.quantity(), status));
            locks.onRollback(() -> reservations.put(key, prev));
        }

        @Override
        public void movement(StockVO stock, String type, int quantity, String key) {
            StockMovementVO mv = new StockMovementVO(UUID.randomUUID().toString(), stock.skuId(), type, quantity, key, Instant.now());
            movements.add(mv);
            locks.onRollback(() -> movements.remove(mv));
        }

        @Override
        public long countMovements(String merchant) {
            return movements.size();
        }

        @Override
        public void initialize(String merchant, String store, String sku) {}

        @Override
        public List<StockVO> stocks(List<String> skus) {
            return List.of();
        }

        @Override
        public List<StockVO> stocksForUpdate(List<String> skus) {
            List<StockVO> out = new ArrayList<>();
            for (String sku : skus) {
                StockVO s = stock(STORE_ID, sku, true);
                if (s != null) out.add(s);
            }
            return out;
        }

        @Override
        public Integer movementQuantity(String store, String sku, String type, String key) {
            return null;
        }

        @Override
        public List<StockMovementVO> movements(String merchant, int offset, int size) {
            return List.of();
        }
    }

    private static final class InMemoryFulfillmentRepository implements IFulfillmentRepository {

        private final LockManager locks;
        final ConcurrentHashMap<String, PickupVO> pickups = new ConcurrentHashMap<>();

        InMemoryFulfillmentRepository(LockManager locks) {
            this.locks = locks;
        }

        @Override
        public PickupVO pickup(String order, boolean lock) {
            if (lock) locks.lock("pickup:" + order);
            return pickups.get(order);
        }

        @Override
        public void insert(PickupVO task) {
            locks.lock("pickup:" + task.orderId());
            pickups.put(task.orderId(), task);
            locks.onRollback(() -> pickups.remove(task.orderId()));
        }

        @Override
        public void save(PickupVO task) {
            locks.lock("pickup:" + task.orderId());
            PickupVO prev = pickups.get(task.orderId());
            if (prev == null) throw new AppException(ResponseCode.NOT_FOUND);
            pickups.put(task.orderId(), task);
            locks.onRollback(() -> pickups.put(task.orderId(), prev));
        }

        @Override
        public void verify(String pickup, String actor) {}

        @Override
        public List<PickupVO> pickupsByOrders(List<String> orders) {
            return List.of();
        }

        @Override
        public List<PickupVO> list(String merchant, String status, int offset, int size) {
            return List.of();
        }
    }

    private static final class InMemoryAfterSaleRepository implements IAfterSaleRepository {

        private final LockManager locks;
        final ConcurrentHashMap<String, AfterSaleVO> byOrder = new ConcurrentHashMap<>();
        final ConcurrentHashMap<String, String> orderById = new ConcurrentHashMap<>();

        InMemoryAfterSaleRepository(LockManager locks) {
            this.locks = locks;
        }

        @Override
        public AfterSaleVO afterSale(String order, boolean lock) {
            if (lock) locks.lock("aftersale:" + order);
            return byOrder.get(order);
        }

        @Override
        public void insertAfterSale(AfterSaleVO a) {
            locks.lock("aftersale:" + a.orderId());
            byOrder.put(a.orderId(), a);
            orderById.put(a.id(), a.orderId());
            locks.onRollback(() -> {
                byOrder.remove(a.orderId());
                orderById.remove(a.id());
            });
        }

        @Override
        public void saveAfterSale(String id, String status, String reason) {
            String orderId = orderById.get(id);
            if (orderId == null) throw new AppException(ResponseCode.NOT_FOUND);
            locks.lock("aftersale:" + orderId);
            AfterSaleVO prev = byOrder.get(orderId);
            if (prev == null) throw new AppException(ResponseCode.NOT_FOUND);
            AfterSaleVO next = new AfterSaleVO(
                prev.id(),
                prev.orderId(),
                prev.buyerId(),
                prev.merchantId(),
                status,
                prev.reason(),
                reason,
                prev.createdAt(),
                prev.evidenceImageUrl()
            );
            byOrder.put(orderId, next);
            locks.onRollback(() -> byOrder.put(orderId, prev));
        }

        @Override
        public List<AfterSaleVO> afterSalesByOrders(List<String> orders) {
            return List.of();
        }

        @Override
        public long countAfterSales(String buyer, String merchant, String status) {
            return 0;
        }

        @Override
        public List<AfterSaleVO> afterSales(String buyer, String merchant, String status, int offset, int size) {
            return List.of();
        }
    }

    private static final class InMemoryOrderEventRepository implements IOrderEventRepository {

        private final LockManager locks;
        private final ConcurrentHashMap<String, LinkedHashMap<String, OrderEventVO>> eventsByOrder = new ConcurrentHashMap<>();
        volatile String lastDedupeKey = "";

        InMemoryOrderEventRepository(LockManager locks) {
            this.locks = locks;
        }

        @Override
        public synchronized void append(OrderEventVO event, String dedupeKey) {
            lastDedupeKey = dedupeKey;
            LinkedHashMap<String, OrderEventVO> bucket = eventsByOrder.computeIfAbsent(event.orderId(), k -> new LinkedHashMap<>());
            if (!bucket.containsKey(dedupeKey)) {
                bucket.put(dedupeKey, event);
                locks.onRollback(() -> {
                    synchronized (InMemoryOrderEventRepository.this) {
                        bucket.remove(dedupeKey);
                    }
                });
            }
        }

        @Override
        public synchronized List<OrderEventVO> events(String orderId) {
            LinkedHashMap<String, OrderEventVO> bucket = eventsByOrder.get(orderId);
            return bucket == null ? List.of() : List.copyOf(bucket.values());
        }

        @Override
        public synchronized List<OrderEventVO> eventsByOrders(List<String> orderIds) {
            List<OrderEventVO> out = new ArrayList<>();
            for (String id : orderIds) out.addAll(events(id));
            return out;
        }
    }

    private static final class InMemoryCartRepository implements ICartRepository {

        private final LockManager locks;
        private final ConcurrentHashMap<String, CartItemVO> items = new ConcurrentHashMap<>();

        InMemoryCartRepository(LockManager locks) {
            this.locks = locks;
        }

        @Override
        public void lockCart(String user) {
            locks.lock("cart:" + user);
        }

        @Override
        public CartItemVO cartItem(String user, String sku) {
            return items.get(user + "|" + sku);
        }

        @Override
        public int cartSizeForUpdate(String user) {
            return (int) items
                .keySet()
                .stream()
                .filter(k -> k.startsWith(user + "|"))
                .count();
        }

        @Override
        public List<CartItemVO> cart(String user) {
            return items
                .values()
                .stream()
                .filter(i -> user.equals(i.userId()))
                .toList();
        }

        @Override
        public void setCart(String user, String merchant, String sku, int quantity) {
            String key = user + "|" + sku;
            CartItemVO prev = items.get(key);
            items.put(key, new CartItemVO(user, merchant, sku, quantity));
            locks.onRollback(() -> {
                if (prev == null) items.remove(key);
                else items.put(key, prev);
            });
        }

        @Override
        public void deleteCart(String user, String sku) {
            String key = user + "|" + sku;
            CartItemVO prev = items.remove(key);
            if (prev != null) locks.onRollback(() -> items.put(key, prev));
        }
    }
}
