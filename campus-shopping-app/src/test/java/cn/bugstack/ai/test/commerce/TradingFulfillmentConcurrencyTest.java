package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.trading.IOrderQueryCase;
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
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.adapter.repository.IInventoryQueryRepository;
import cn.bugstack.ai.domain.inventory.adapter.repository.IInventoryRepository;
import cn.bugstack.ai.domain.inventory.model.valobj.ReservationStatusEnumVO;
import cn.bugstack.ai.domain.inventory.model.valobj.ReservationVO;
import cn.bugstack.ai.domain.inventory.model.valobj.SkuQuantityVO;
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
import cn.bugstack.ai.domain.trading.model.valobj.OrderStatusEnumVO;
import cn.bugstack.ai.domain.trading.model.valobj.PickupSlotPolicy;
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
import java.time.LocalTime;
import java.time.ZoneOffset;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

/**
 * 交易、库存预占与自提履约的高并发竞态、锁顺序与状态机全覆盖回归套件。
 * 使用带行锁与事务回滚语义的内存仓储仿真 InnoDB FOR UPDATE 并发语义，确保不依赖外部数据库即可高强度验证不变量。
 */
class TradingFulfillmentConcurrencyTest {

    private static final Instant BASE_NOW = Instant.parse("2026-11-28T04:00:00Z");
    private static final String MERCHANT_ID = "merchant-1";
    private static final String STORE_ID = "store-1";
    private static final String OWNER_ID = "owner-1";
    private static final String ADMIN_ID = "admin-1";

    private static void assertAppCode(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode());
    }

    @Test
    @Timeout(20)
    void sixteenBuyersConcurrentCheckoutOnLimitedStockHasZeroOversell() throws Exception {
        CommerceHarness h = new CommerceHarness(BASE_NOW);
        h.seedSku("sku-hot", "限量手账本", "A5", 1500L, 0L, 5);

        int threads = 16;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<String>> futures = new ArrayList<>();
        List<String> createdOrderIds = Collections.synchronizedList(new ArrayList<>());
        AtomicInteger stockRejected = new AtomicInteger();

        try {
            for (int i = 0; i < threads; i++) {
                final String buyer = "buyer-" + i;
                final String reqKey = "hot-key-" + i;
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(start.await(5, TimeUnit.SECONDS));
                        try {
                            OrderReadModel order = h.tx(() ->
                                h.checkout.checkout(buyer, MERCHANT_ID, List.of(new CheckoutItemEntity("sku-hot", 1, 1500L, 0L)), reqKey)
                            );
                            createdOrderIds.add(order.orderId());
                            return "OK";
                        } catch (AppException e) {
                            if (ResponseCode.STOCK_NOT_ENOUGH.getCode().equals(e.getCode())) {
                                stockRejected.incrementAndGet();
                                return e.getCode();
                            }
                            throw e;
                        }
                    })
                );
            }
            assertTrue(ready.await(5, TimeUnit.SECONDS));
            start.countDown();
            for (Future<String> future : futures) {
                future.get(10, TimeUnit.SECONDS);
            }
        } finally {
            pool.shutdownNow();
        }

        assertEquals(5, createdOrderIds.size(), "库存为5时严格只能成交5单");
        assertEquals(11, stockRejected.get(), "其余11个并发买家必须收到库存不足错误");
        assertEquals(5, new HashSet<>(createdOrderIds).size());
        StockVO stock = h.stock("sku-hot");
        assertEquals(5L, stock.onHand());
        assertEquals(5L, stock.reserved());
        assertEquals(0L, stock.onHand() - stock.reserved());
        assertTrue(stock.onHand() >= stock.reserved() && stock.reserved() >= 0);
        assertEquals(5, h.orderCount());
        assertEquals(5, h.inventoryRepo.movements.size(), "回滚的并发失败单不得残留库存流水");
        for (String orderId : createdOrderIds) {
            assertEquals(1500L, h.orderService.order(orderId).getTotalCent());
            List<OrderEventVO> timeline = h.eventService.events(orderId);
            assertEquals(List.of("ORDER_CREATED"), timeline.stream().map(OrderEventVO::type).toList());
        }
    }

    @Test
    @Timeout(20)
    void concurrentReverseOrderMultiSkuCheckoutAcquiresCanonicalLockOrderWithoutDeadlock() throws Exception {
        CommerceHarness h = new CommerceHarness(BASE_NOW);
        // sku-a 库存充足(10)，sku-b 库存紧缺(4)，同时验证双向乱序无死锁与部分失败整体回滚不漏锁库存。
        h.seedSku("sku-a", "中性笔", "黑色", 500L, 1L, 10);
        h.seedSku("sku-b", "笔记本", "B5", 1200L, 2L, 4);
        h.stockLockDelayMs = 8;

        int threads = 16;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<String>> futures = new ArrayList<>();
        List<List<String>> lockTraces = Collections.synchronizedList(new ArrayList<>());
        List<List<String>> offerTraces = Collections.synchronizedList(new ArrayList<>());
        List<String> createdOrderIds = Collections.synchronizedList(new ArrayList<>());
        AtomicInteger succeeded = new AtomicInteger();
        AtomicInteger stockFailed = new AtomicInteger();

        try {
            for (int i = 0; i < threads; i++) {
                final boolean reverse = i % 2 == 1;
                final String buyer = "multi-buyer-" + i;
                final String reqKey = "multi-key-" + i;
                final List<CheckoutItemEntity> items = reverse
                    ? List.of(new CheckoutItemEntity("sku-b", 1, 1200L, 2L), new CheckoutItemEntity("sku-a", 1, 500L, 1L))
                    : List.of(new CheckoutItemEntity("sku-a", 1, 500L, 1L), new CheckoutItemEntity("sku-b", 1, 1200L, 2L));
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(start.await(5, TimeUnit.SECONDS));
                        List<String> trace = new ArrayList<>();
                        List<String> offerTrace = new ArrayList<>();
                        h.stockLockTrace.set(trace);
                        h.offerLockTrace.set(offerTrace);
                        try {
                            OrderReadModel created = h.tx(() -> h.checkout.checkout(buyer, MERCHANT_ID, items, reqKey));
                            createdOrderIds.add(created.orderId());
                            succeeded.incrementAndGet();
                            return "OK";
                        } catch (AppException e) {
                            assertEquals(ResponseCode.STOCK_NOT_ENOUGH.getCode(), e.getCode());
                            stockFailed.incrementAndGet();
                            return e.getCode();
                        } finally {
                            lockTraces.add(List.copyOf(trace));
                            offerTraces.add(List.copyOf(offerTrace));
                            h.stockLockTrace.remove();
                            h.offerLockTrace.remove();
                        }
                    })
                );
            }
            assertTrue(ready.await(5, TimeUnit.SECONDS));
            start.countDown();
            for (Future<String> f : futures) {
                f.get(15, TimeUnit.SECONDS);
            }
        } finally {
            pool.shutdownNow();
        }

        assertEquals(4, succeeded.get(), "受限于 sku-b=4，严格只能成交4单");
        assertEquals(12, stockFailed.get());
        for (List<String> trace : offerTraces) {
            assertEquals(List.of("sku-a", "sku-b"), trace, "报价锁必须严格按 skuId 升序请求");
        }
        for (List<String> trace : lockTraces) {
            assertEquals(List.of("sku-a", "sku-b"), trace, "所有线程无论输入顺序如何，都必须严格按 skuId 升序加库存行锁");
        }
        for (String orderId : createdOrderIds) {
            OrderAggregate saved = h.orderService.order(orderId);
            assertEquals(1700L, saved.getTotalCent(), "升序重排不得扭曲订单实付总额");
            assertEquals(List.of("sku-a", "sku-b"), saved.getItems().stream().map(OrderItemEntity::skuId).toList());
        }
        StockVO stockA = h.stock("sku-a");
        StockVO stockB = h.stock("sku-b");
        assertEquals(10L, stockA.onHand());
        assertEquals(4L, stockA.reserved(), "sku-b 失败时，已预占的 sku-a 必须随事务完整回滚");
        assertEquals(4L, stockB.onHand());
        assertEquals(4L, stockB.reserved());
    }

    @Test
    @Timeout(20)
    void concurrentIdempotentCheckoutReplayCreatesSingleOrderAndReservesStockOnce() throws Exception {
        CommerceHarness h = new CommerceHarness(BASE_NOW);
        h.seedSku("sku-a", "签字笔", "0.5mm", 600L, 0L, 10);
        h.seedSku("sku-b", "错题本", "活页", 1800L, 0L, 10);

        int threads = 8;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<String>> futures = new ArrayList<>();

        try {
            for (int i = 0; i < threads; i++) {
                final boolean reverse = i % 2 == 1;
                final String slotVariant = switch (i % 4) {
                    case 0 -> "IMMEDIATE";
                    case 1 -> " immediate ";
                    case 2 -> "";
                    default -> null;
                };
                final List<CheckoutItemEntity> items = reverse
                    ? List.of(new CheckoutItemEntity("sku-b", 2, 1800L, 0L), new CheckoutItemEntity("sku-a", 1, 600L, 0L))
                    : List.of(new CheckoutItemEntity("sku-a", 1, 600L, 0L), new CheckoutItemEntity("sku-b", 2, 1800L, 0L));
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(start.await(5, TimeUnit.SECONDS));
                        OrderReadModel order = h.tx(() -> h.checkout.checkout("buyer-idem", MERCHANT_ID, items, "same-request-key", "", slotVariant));
                        return order.orderId();
                    })
                );
            }
            assertTrue(ready.await(5, TimeUnit.SECONDS));
            start.countDown();
            Set<String> returnedIds = new HashSet<>();
            for (Future<String> f : futures) {
                returnedIds.add(f.get(10, TimeUnit.SECONDS));
            }
            assertEquals(1, returnedIds.size(), "8线程并发重放同一幂等键必须返回完全一致的 orderId");
            String orderId = returnedIds.iterator().next();
            assertEquals(1, h.orderCount());
            assertEquals(4200L, h.orderService.order(orderId).getTotalCent());
            assertEquals(1L, h.stock("sku-a").reserved());
            assertEquals(2L, h.stock("sku-b").reserved());
            assertEquals(1, h.eventService.events(orderId).size());

            // 同一幂等键更换数量或时段必须被 REQUEST_CONFLICT 拦截。
            assertAppCode(ResponseCode.REQUEST_CONFLICT, () ->
                h.tx(() ->
                    h.checkout.checkout(
                        "buyer-idem",
                        MERCHANT_ID,
                        List.of(new CheckoutItemEntity("sku-a", 2, 600L, 0L), new CheckoutItemEntity("sku-b", 2, 1800L, 0L)),
                        "same-request-key",
                        "",
                        "IMMEDIATE"
                    )
                )
            );
            assertAppCode(ResponseCode.REQUEST_CONFLICT, () ->
                h.tx(() ->
                    h.checkout.checkout(
                        "buyer-idem",
                        MERCHANT_ID,
                        List.of(new CheckoutItemEntity("sku-a", 1, 600L, 0L), new CheckoutItemEntity("sku-b", 2, 1800L, 0L)),
                        "same-request-key",
                        "",
                        "12:00-12:30 午休自提"
                    )
                )
            );
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    @Timeout(25)
    void concurrentPayVersusCancelAndExpireRacePreservesMutualExclusionAndStockBalance() throws Exception {
        CommerceHarness h = new CommerceHarness(BASE_NOW);
        h.seedSku("sku-race", "校园咖啡", "中杯", 1200L, 0L, 100);

        ExecutorService pool = Executors.newFixedThreadPool(4);
        try {
            // 1) 10轮：有效期内并发 pay vs cancel
            for (int round = 0; round < 10; round++) {
                final String buyer = "race-buyer-" + round;
                final String reqKey = "pay-cancel-" + round;
                OrderReadModel created = h.tx(() -> h.checkout.checkout(buyer, MERCHANT_ID, List.of(new CheckoutItemEntity("sku-race", 2, 1200L, 0L)), reqKey));
                String orderId = created.orderId();
                long reservedBefore = h.stock("sku-race").reserved();

                CountDownLatch ready = new CountDownLatch(3);
                CountDownLatch start = new CountDownLatch(1);
                Future<String> payFuture = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> h.lifecycle.pay(buyer, orderId, "WECHAT_PAY"));
                        return "PAID";
                    } catch (AppException e) {
                        assertEquals(ResponseCode.ORDER_STATE_INVALID.getCode(), e.getCode());
                        return "PAY_REJECTED";
                    }
                });
                Future<String> cancelFuture = pool.submit(() -> {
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
                Future<String> cancelReplayFuture = pool.submit(() -> {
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

                assertTrue(ready.await(5, TimeUnit.SECONDS));
                start.countDown();
                String payRes = payFuture.get(5, TimeUnit.SECONDS);
                String cancelRes = cancelFuture.get(5, TimeUnit.SECONDS);
                String cancelReplayRes = cancelReplayFuture.get(5, TimeUnit.SECONDS);

                OrderAggregate finalOrder = h.orderService.order(orderId);
                List<String> eventTypes = h.eventService.events(orderId).stream().map(OrderEventVO::type).toList();
                if (finalOrder.state() == OrderStatusEnumVO.PAID) {
                    assertEquals("PAID", payRes);
                    assertEquals("CANCEL_REJECTED", cancelRes);
                    assertEquals("CANCEL_REJECTED", cancelReplayRes);
                    assertTrue(h.orderRepo.payments.contains(orderId));
                    assertNotNull(h.fulfillmentService.pickup(orderId));
                    assertEquals(reservedBefore, h.stock("sku-race").reserved());
                    assertEquals(List.of("ORDER_CREATED", "PAYMENT_SUCCEEDED"), eventTypes);
                } else {
                    assertEquals(OrderStatusEnumVO.CANCELED, finalOrder.state());
                    assertEquals("PAY_REJECTED", payRes);
                    assertEquals("CANCELED", cancelRes);
                    assertEquals("CANCELED", cancelReplayRes);
                    assertFalse(h.orderRepo.payments.contains(orderId));
                    assertNull(h.fulfillmentService.pickup(orderId));
                    assertEquals(reservedBefore - 2, h.stock("sku-race").reserved());
                    assertEquals(List.of("ORDER_CREATED", "CANCELED"), eventTypes);
                }
            }

            // 2) 10轮：跨截止时间边界并发 pay vs expire（时钟推进触发过期）
            for (int round = 0; round < 10; round++) {
                h.setNow(BASE_NOW);
                final String buyer = "expire-buyer-" + round;
                final String reqKey = "pay-expire-" + round;
                OrderReadModel created = h.tx(() -> h.checkout.checkout(buyer, MERCHANT_ID, List.of(new CheckoutItemEntity("sku-race", 1, 1200L, 0L)), reqKey));
                String orderId = created.orderId();
                long reservedBefore = h.stock("sku-race").reserved();
                // 偶数轮在过期前1秒，奇数轮在过期后1秒，覆盖两端竞态。
                final boolean pastDeadline = round % 2 == 1;
                h.setNow(pastDeadline ? BASE_NOW.plus(Duration.ofMinutes(16)) : BASE_NOW.plus(Duration.ofMinutes(14)));

                CountDownLatch ready = new CountDownLatch(2);
                CountDownLatch start = new CountDownLatch(1);
                Future<String> payFuture = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> h.lifecycle.pay(buyer, orderId, "ALIPAY"));
                        return "PAID";
                    } catch (AppException e) {
                        assertTrue(ResponseCode.ORDER_EXPIRED.getCode().equals(e.getCode()) || ResponseCode.ORDER_STATE_INVALID.getCode().equals(e.getCode()));
                        return e.getCode();
                    }
                });
                Future<String> expireFuture = pool.submit(() -> {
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
                payFuture.get(5, TimeUnit.SECONDS);
                expireFuture.get(5, TimeUnit.SECONDS);

                OrderAggregate finalOrder = h.orderService.order(orderId);
                List<String> eventTypes = h.eventService.events(orderId).stream().map(OrderEventVO::type).toList();
                if (pastDeadline) {
                    assertEquals(OrderStatusEnumVO.CANCELED, finalOrder.state());
                    assertFalse(h.orderRepo.payments.contains(orderId));
                    assertNull(h.fulfillmentService.pickup(orderId));
                    assertEquals(reservedBefore - 1, h.stock("sku-race").reserved());
                    assertEquals(List.of("ORDER_CREATED", "EXPIRED"), eventTypes);
                } else {
                    assertEquals(OrderStatusEnumVO.PAID, finalOrder.state());
                    assertTrue(h.orderRepo.payments.contains(orderId));
                    assertNotNull(h.fulfillmentService.pickup(orderId));
                    assertEquals(reservedBefore, h.stock("sku-race").reserved());
                    assertEquals(List.of("ORDER_CREATED", "PAYMENT_SUCCEEDED"), eventTypes);
                }
            }
            StockVO finalStock = h.stock("sku-race");
            assertTrue(finalStock.onHand() >= finalStock.reserved() && finalStock.reserved() >= 0);
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    @Timeout(25)
    void concurrentPickupVerifyVersusRefundRequestEnforcesMutualExclusionAndConsistentStock() throws Exception {
        CommerceHarness h = new CommerceHarness(BASE_NOW);
        h.seedSku("sku-ful", "现磨拿铁", "大杯", 1800L, 0L, 100);

        ExecutorService pool = Executors.newFixedThreadPool(4);
        int pickupWins = 0;
        int refundWins = 0;
        try {
            for (int round = 0; round < 20; round++) {
                final String buyer = "ful-buyer-" + round;
                final String reqKey = "ful-key-" + round;
                OrderReadModel created = h.tx(() -> h.checkout.checkout(buyer, MERCHANT_ID, List.of(new CheckoutItemEntity("sku-ful", 2, 1800L, 0L)), reqKey));
                String orderId = created.orderId();
                h.tx(() -> h.lifecycle.pay(buyer, orderId, "CAMPUS_CARD"));
                h.tx(() -> {
                    h.lifecycle.startPreparing(OWNER_ID, MERCHANT_ID, orderId);
                    h.lifecycle.markReady(OWNER_ID, MERCHANT_ID, orderId);
                    return null;
                });
                PickupTokenVO token = h.tx(() -> h.lifecycle.issuePickupToken(buyer, orderId));
                long onHandBefore = h.stock("sku-ful").onHand();
                long reservedBefore = h.stock("sku-ful").reserved();

                CountDownLatch ready = new CountDownLatch(4);
                CountDownLatch start = new CountDownLatch(1);
                Future<String> verifyA = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, orderId, token.token()));
                        return "VERIFIED";
                    } catch (AppException e) {
                        assertEquals(ResponseCode.REFUND_STATE_INVALID.getCode(), e.getCode());
                        return "VERIFY_BLOCKED";
                    }
                });
                Future<String> verifyB = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, orderId, token.qrPayload()));
                        return "VERIFIED";
                    } catch (AppException e) {
                        assertEquals(ResponseCode.REFUND_STATE_INVALID.getCode(), e.getCode());
                        return "VERIFY_BLOCKED";
                    }
                });
                Future<String> refundA = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> h.lifecycle.requestRefund(buyer, orderId, "临时取消自提"));
                        return "REFUND_REQUESTED";
                    } catch (AppException e) {
                        assertEquals(ResponseCode.REFUND_STATE_INVALID.getCode(), e.getCode());
                        return "REFUND_BLOCKED";
                    }
                });
                Future<String> refundB = pool.submit(() -> {
                    ready.countDown();
                    assertTrue(start.await(5, TimeUnit.SECONDS));
                    try {
                        h.tx(() -> h.lifecycle.requestRefund(buyer, orderId, "临时取消自提"));
                        return "REFUND_REQUESTED";
                    } catch (AppException e) {
                        assertEquals(ResponseCode.REFUND_STATE_INVALID.getCode(), e.getCode());
                        return "REFUND_BLOCKED";
                    }
                });

                assertTrue(ready.await(5, TimeUnit.SECONDS));
                start.countDown();
                String vA = verifyA.get(5, TimeUnit.SECONDS);
                String vB = verifyB.get(5, TimeUnit.SECONDS);
                String rA = refundA.get(5, TimeUnit.SECONDS);
                String rB = refundB.get(5, TimeUnit.SECONDS);

                OrderAggregate order = h.orderService.order(orderId);
                StockVO afterRace = h.stock("sku-ful");
                List<String> eventTypes = h.eventService.events(orderId).stream().map(OrderEventVO::type).toList();
                if (order.state() == OrderStatusEnumVO.COMPLETED) {
                    pickupWins++;
                    assertEquals("VERIFIED", vA);
                    assertEquals("VERIFIED", vB);
                    assertEquals("REFUND_BLOCKED", rA);
                    assertEquals("REFUND_BLOCKED", rB);
                    assertEquals(PickupStatusEnumVO.COMPLETED, h.fulfillmentService.pickup(orderId).state());
                    assertNull(h.afterSaleRepo.afterSale(orderId, false));
                    assertEquals(onHandBefore - 2, afterRace.onHand());
                    assertEquals(reservedBefore - 2, afterRace.reserved());
                    assertEquals(1, eventTypes.stream().filter("PICKED_UP"::equals).count());
                    assertEquals(0, eventTypes.stream().filter("REFUND_REQUESTED"::equals).count());
                } else {
                    refundWins++;
                    assertEquals(OrderStatusEnumVO.PAID, order.state());
                    assertEquals("VERIFY_BLOCKED", vA);
                    assertEquals("VERIFY_BLOCKED", vB);
                    assertEquals("REFUND_REQUESTED", rA);
                    assertEquals("REFUND_REQUESTED", rB);
                    assertEquals(AfterSaleStatusEnumVO.REQUESTED, h.afterSaleRepo.afterSale(orderId, false).state());
                    assertEquals(onHandBefore, afterRace.onHand());
                    assertEquals(reservedBefore, afterRace.reserved());
                    assertEquals(0, eventTypes.stream().filter("PICKED_UP"::equals).count());
                    assertEquals(1, eventTypes.stream().filter("REFUND_REQUESTED"::equals).count());

                    // 商户同意退款（真正双线程并发重复审批必须幂等，不重复释放库存或重复写事件）
                    CountDownLatch approveReady = new CountDownLatch(2);
                    CountDownLatch approveStart = new CountDownLatch(1);
                    Future<Void> approveA = pool.submit(() -> {
                        approveReady.countDown();
                        assertTrue(approveStart.await(5, TimeUnit.SECONDS));
                        h.tx(() -> {
                            h.lifecycle.merchantApproveRefund(OWNER_ID, MERCHANT_ID, orderId, "同意退款");
                            return null;
                        });
                        return null;
                    });
                    Future<Void> approveB = pool.submit(() -> {
                        approveReady.countDown();
                        assertTrue(approveStart.await(5, TimeUnit.SECONDS));
                        h.tx(() -> {
                            h.lifecycle.merchantApproveRefund(OWNER_ID, MERCHANT_ID, orderId, "同意退款");
                            return null;
                        });
                        return null;
                    });
                    assertTrue(approveReady.await(5, TimeUnit.SECONDS));
                    approveStart.countDown();
                    approveA.get(5, TimeUnit.SECONDS);
                    approveB.get(5, TimeUnit.SECONDS);
                    assertEquals(OrderStatusEnumVO.REFUNDED, h.orderService.order(orderId).state());
                    assertTrue(h.orderRepo.refunds.contains(orderId));
                    assertEquals(PickupStatusEnumVO.CANCELED, h.fulfillmentService.pickup(orderId).state());
                    assertEquals(onHandBefore, h.stock("sku-ful").onHand());
                    assertEquals(reservedBefore - 2, h.stock("sku-ful").reserved());
                    List<String> refundedEvents = h.eventService.events(orderId).stream().map(OrderEventVO::type).toList();
                    assertEquals(1, refundedEvents.stream().filter("MERCHANT_APPROVED"::equals).count());
                    assertEquals(1, refundedEvents.stream().filter("REFUND_COMPLETED"::equals).count());
                    assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, orderId, token.token())));
                }
            }
            assertEquals(20, pickupWins + refundWins);
            // 无论上方竞态是否全部由核销胜出，额外保底执行一次 4 线程并发同意退款幂等验证。
            OrderReadModel refundOrder = h.tx(() ->
                h.checkout.checkout("buyer-approve-race", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-ful", 2, 1800L, 0L)), "approve-race-key")
            );
            h.tx(() -> h.lifecycle.pay("buyer-approve-race", refundOrder.orderId(), "WECHAT_PAY"));
            h.tx(() -> h.lifecycle.requestRefund("buyer-approve-race", refundOrder.orderId(), "并发审批测试"));
            CountDownLatch approveAllReady = new CountDownLatch(4);
            CountDownLatch approveAllStart = new CountDownLatch(1);
            List<Future<Void>> approveFutures = new ArrayList<>();
            for (int i = 0; i < 4; i++) {
                approveFutures.add(
                    pool.submit(() -> {
                        approveAllReady.countDown();
                        assertTrue(approveAllStart.await(5, TimeUnit.SECONDS));
                        h.tx(() -> {
                            h.lifecycle.merchantApproveRefund(OWNER_ID, MERCHANT_ID, refundOrder.orderId(), "同意退款");
                            return null;
                        });
                        return null;
                    })
                );
            }
            assertTrue(approveAllReady.await(5, TimeUnit.SECONDS));
            approveAllStart.countDown();
            for (Future<Void> f : approveFutures) f.get(5, TimeUnit.SECONDS);
            assertEquals(OrderStatusEnumVO.REFUNDED, h.orderService.order(refundOrder.orderId()).state());
            assertTrue(h.orderRepo.refunds.contains(refundOrder.orderId()));
            assertEquals(
                1,
                h.eventService
                    .events(refundOrder.orderId())
                    .stream()
                    .filter(e -> "REFUND_COMPLETED".equals(e.type()))
                    .count()
            );
            StockVO end = h.stock("sku-ful");
            assertEquals(0L, end.reserved(), "所有订单终态后预占必须清零");
            assertEquals(100L - pickupWins * 2L, end.onHand(), "实物库存仅按核销完成数扣减");
            assertTrue(end.onHand() >= end.reserved() && end.reserved() >= 0);
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    void duplicateSkuAndBatchLockInputsAreDefendedInCanonicalOrder() {
        CommerceHarness h = new CommerceHarness(BASE_NOW);
        h.seedSku("sku-a", "中性笔", "黑", 500L, 0L, 10);
        h.seedSku("sku-b", "尺子", "15cm", 300L, 0L, 10);

        // 下单拒绝重复 SKU（含首尾空白伪装）、超界数量（0/100）与空白 SKU
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() ->
                h.checkout.checkout(
                    "buyer-dup",
                    MERCHANT_ID,
                    List.of(new CheckoutItemEntity("sku-a", 1, 500L, 0L), new CheckoutItemEntity(" sku-a ", 1, 500L, 0L)),
                    "dup-key-1"
                )
            )
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> h.checkout.checkout("buyer-dup", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-a", 0, 500L, 0L)), "dup-key-qty0"))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> h.checkout.checkout("buyer-dup", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-a", 100, 500L, 0L)), "dup-key-qty100"))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.tx(() -> h.checkout.checkout("buyer-dup", MERCHANT_ID, List.of(new CheckoutItemEntity("   ", 1, 500L, 0L)), "dup-key-2"))
        );

        // OrderAggregate 拒绝空白伪装重复 SKU，规范化首尾空白并保持总额一致
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            new OrderAggregate(
                "ord-dup",
                "u1",
                MERCHANT_ID,
                STORE_ID,
                List.of(new OrderItemEntity("sku-a", "中性笔", "黑", 500L, 1), new OrderItemEntity(" sku-a ", "中性笔", "黑", 500L, 1)),
                "PENDING_PAYMENT",
                BASE_NOW.plusSeconds(900),
                BASE_NOW
            )
        );
        OrderAggregate normalizedOrder = new OrderAggregate(
            "ord-norm",
            "u1",
            MERCHANT_ID,
            STORE_ID,
            List.of(new OrderItemEntity(" sku-b ", "尺子", "15cm", 300L, 3), new OrderItemEntity(" sku-a ", "中性笔", "黑", 500L, 2)),
            "PENDING_PAYMENT",
            BASE_NOW.plusSeconds(900),
            BASE_NOW
        );
        assertEquals(1900L, normalizedOrder.getTotalCent());
        assertEquals(List.of("sku-b", "sku-a"), normalizedOrder.getItems().stream().map(OrderItemEntity::skuId).toList());

        // InventoryServiceImpl.reserve 拒绝空/重复/空白伪装 SKU
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            h.inventoryService.reserve("ord-x", MERCHANT_ID, STORE_ID, List.of(new SkuQuantityVO("sku-a", 1), new SkuQuantityVO(" sku-a ", 1)))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> h.inventoryService.reserve("ord-x", MERCHANT_ID, STORE_ID, List.of(new SkuQuantityVO(null, 1))));

        // stocksForProductWrite / stocksForConfirmation 自动去重并按升序传递锁键，拒绝空元素
        IInventoryRepository mockRepo = mock(IInventoryRepository.class);
        InventoryServiceImpl inv = new InventoryServiceImpl(mockRepo, mock(IInventoryQueryRepository.class));
        when(mockRepo.stocksForUpdate(List.of("sku-a", "sku-b"))).thenReturn(List.of());
        inv.stocksForProductWrite(List.of("sku-b", " sku-a ", "sku-b"));
        inv.stocksForConfirmation(List.of("sku-b", "sku-a", "sku-a"));
        verify(mockRepo, times(2)).stocksForUpdate(List.of("sku-a", "sku-b"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> inv.stocksForConfirmation(Arrays.asList("sku-a", null)));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> inv.stocksForProductWrite(List.of("  ")));

        // CartServiceImpl.consumeCart 按升序合并去重扣减，不出现乱序或 NPE
        ICartRepository cartRepo = mock(ICartRepository.class);
        CartServiceImpl cartSvc = new CartServiceImpl(cartRepo);
        when(cartRepo.cartItem("u1", "sku-a")).thenReturn(new CartItemVO("u1", MERCHANT_ID, "sku-a", 5));
        when(cartRepo.cartItem("u1", "sku-b")).thenReturn(new CartItemVO("u1", MERCHANT_ID, "sku-b", 2));
        cartSvc.consumeCart(
            "u1",
            List.of(
                new OrderItemEntity("sku-b", "尺子", "15cm", 300, 1),
                new OrderItemEntity("sku-a", "中性笔", "黑", 500, 2),
                new OrderItemEntity(" sku-a ", "中性笔", "黑", 500, 1)
            )
        );
        var cartOrder = inOrder(cartRepo);
        cartOrder.verify(cartRepo).lockCart("u1");
        cartOrder.verify(cartRepo).cartItem("u1", "sku-a");
        cartOrder.verify(cartRepo).setCart("u1", MERCHANT_ID, "sku-a", 2);
        cartOrder.verify(cartRepo).cartItem("u1", "sku-b");
        cartOrder.verify(cartRepo).setCart("u1", MERCHANT_ID, "sku-b", 1);

        // CartServiceImpl.consumeCart 合并重复 SKU 时仍须守住单 SKU 1..99 上限，不能绕过边界或整型溢出
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            cartSvc.consumeCart("u1", List.of(new OrderItemEntity("sku-a", "中性笔", "黑", 500, 60), new OrderItemEntity(" sku-a ", "中性笔", "黑", 500, 40)))
        );
    }

    @Test
    void pickupSlotPolicyNormalizesValidCampusWindowsAndRejectsMalformedInput() {
        assertEquals("IMMEDIATE", PickupSlotPolicy.normalize(null));
        assertEquals("IMMEDIATE", PickupSlotPolicy.normalize(""));
        assertEquals("IMMEDIATE", PickupSlotPolicy.normalize("   "));
        assertEquals("IMMEDIATE", PickupSlotPolicy.normalize(" immediate "));
        assertEquals("IMMEDIATE", PickupSlotPolicy.normalize("立即取餐"));
        assertEquals("立即备餐（约8分钟）", PickupSlotPolicy.displayLabel("IMMEDIATE"));
        assertTrue(PickupSlotPolicy.describe("IMMEDIATE").immediate());
        assertEquals(5, PickupSlotPolicy.canonicalPresets().size());

        // 保留纯时间窗与标准校园预设兼容性，并规范化空格与波浪线分隔符
        assertEquals("12:00-12:30", PickupSlotPolicy.normalize("12:00-12:30"));
        assertEquals("12:00-12:30 午休自提", PickupSlotPolicy.normalize("  12:00 ~ 12:30   午休自提 "));
        assertEquals("10:00-10:20 大课间", PickupSlotPolicy.normalize("10:00～10:20 大课间"));
        assertTrue(PickupSlotPolicy.isCanonicalPreset("18:00-18:30 晚课前"));
        assertFalse(PickupSlotPolicy.isCanonicalPreset("14:00-14:30 课后自提"));

        PickupSlotPolicy.SlotMetadata meta = PickupSlotPolicy.describe("21:30-22:15 夜宵时段");
        assertEquals("21:30-22:15 夜宵时段", meta.canonicalValue());
        assertEquals("21:30 夜宵", meta.shortLabel());
        assertEquals(LocalTime.of(21, 30), meta.startTime());
        assertEquals(LocalTime.of(22, 15), meta.endTime());
        assertFalse(meta.immediate());

        PickupSlotPolicy.SlotMetadata plain = PickupSlotPolicy.describe("12:00-12:30");
        assertEquals("12:00-12:30", plain.displayLabel());
        assertEquals("12:00 自提", plain.shortLabel());

        // 拒绝非法时间、倒挂时间窗、控制字符、脚本注入与超长文本
        for (String bad : List.of(
            "18:00-12:00",
            "12:00-12:00",
            "25:00-26:00",
            "10:60-11:00",
            "12:00-12:30\nINJECT",
            "<script>alert(1)</script>",
            "invalid-slot",
            "12:00-12:30 " + "午".repeat(60)
        )) {
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> PickupSlotPolicy.normalize(bad));
        }
    }

    @Test
    void exhaustiveOrderAggregateStateTransitionMatrix() {
        Instant deadline = BASE_NOW.plusSeconds(900);
        List<OrderItemEntity> items = List.of(new OrderItemEntity("sku-1", "中性笔", "黑", 1200L, 2));

        // 1. PENDING_PAYMENT
        OrderAggregate pending = new OrderAggregate("o-1", "u-1", MERCHANT_ID, STORE_ID, items, "PENDING_PAYMENT", deadline, BASE_NOW);
        assertFalse(pending.isTerminal());
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> pending.pay(BASE_NOW, "BITCOIN", "T1"));
        assertAppCode(ResponseCode.ORDER_EXPIRED, () -> pending.pay(deadline, "WECHAT_PAY", "T1"));
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, pending::complete);
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, pending::refund);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, pending::requirePaidForRefund);
        assertFalse(pending.expire(BASE_NOW.plusSeconds(899)));
        assertTrue(pending.pay(BASE_NOW, "ALIPAY", "ALI001"));
        assertEquals(OrderStatusEnumVO.PAID, pending.state());

        // 2. PAID
        assertFalse(pending.isTerminal());
        assertDoesNotThrow(pending::requirePaidForRefund);
        assertFalse(pending.pay(BASE_NOW.plusSeconds(10), "WECHAT_PAY", "WX002"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> pending.pay(BASE_NOW, "INVALID", "X"));
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, pending::cancel);
        assertFalse(pending.expire(deadline.plusSeconds(60)));

        // 3. PAID -> COMPLETED (terminal)
        OrderAggregate completed = new OrderAggregate("o-2", "u-1", MERCHANT_ID, STORE_ID, items, "PAID", deadline, BASE_NOW);
        completed.complete();
        assertTrue(completed.isTerminal());
        assertEquals(OrderStatusEnumVO.COMPLETED, completed.state());
        assertFalse(completed.pay(BASE_NOW));
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, completed::cancel);
        assertFalse(completed.expire(deadline.plusSeconds(60)));
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, completed::complete);
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, completed::refund);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, completed::requirePaidForRefund);

        // 4. PENDING_PAYMENT -> CANCELED (terminal via cancel & expire)
        OrderAggregate canceled = new OrderAggregate("o-3", "u-1", MERCHANT_ID, STORE_ID, items, "PENDING_PAYMENT", deadline, BASE_NOW);
        assertTrue(canceled.cancel());
        assertTrue(canceled.isTerminal());
        assertFalse(canceled.cancel());
        assertFalse(canceled.expire(deadline.plusSeconds(60)));
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> canceled.pay(BASE_NOW));
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, canceled::complete);
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, canceled::refund);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, canceled::requirePaidForRefund);

        OrderAggregate expired = new OrderAggregate("o-4", "u-1", MERCHANT_ID, STORE_ID, items, "PENDING_PAYMENT", deadline, BASE_NOW);
        assertTrue(expired.expire(deadline));
        assertEquals(OrderStatusEnumVO.CANCELED, expired.state());
        assertFalse(expired.expire(deadline.plusSeconds(1)));

        // 5. PAID -> REFUNDED (terminal)
        OrderAggregate refunded = new OrderAggregate("o-5", "u-1", MERCHANT_ID, STORE_ID, items, "PAID", deadline, BASE_NOW);
        refunded.refund();
        assertTrue(refunded.isTerminal());
        assertEquals(OrderStatusEnumVO.REFUNDED, refunded.state());
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> refunded.pay(BASE_NOW));
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, refunded::cancel);
        assertFalse(refunded.expire(deadline.plusSeconds(60)));
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, refunded::complete);
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, refunded::refund);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, refunded::requirePaidForRefund);
    }

    @Test
    void exhaustiveAfterSaleAggregateStateTransitionMatrix() {
        Instant deadline = BASE_NOW.plusSeconds(900);
        List<OrderItemEntity> items = List.of(new OrderItemEntity("sku-1", "中性笔", "黑", 1200L, 1));
        OrderAggregate paidOrder = new OrderAggregate("o-1", "buyer-1", MERCHANT_ID, STORE_ID, items, "PAID", deadline, BASE_NOW);
        OrderAggregate otherOrder = new OrderAggregate("o-2", "buyer-1", MERCHANT_ID, STORE_ID, items, "PAID", deadline, BASE_NOW);

        // 1. REQUESTED
        AfterSaleVO reqVo = AfterSaleAggregate.request(paidOrder, "buyer-1", "漏发商品", "", null, "as-1", BASE_NOW);
        assertSame(reqVo, AfterSaleAggregate.request(paidOrder, "buyer-1", "漏发商品", "", reqVo, "ignored", BASE_NOW));
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> AfterSaleAggregate.request(otherOrder, "buyer-1", "漏发商品", "", reqVo, "ignored", BASE_NOW));
        AfterSaleAggregate requested = new AfterSaleAggregate(reqVo);
        assertEquals(AfterSaleStatusEnumVO.REQUESTED, requested.state());
        assertFalse(requested.isTerminal());
        assertDoesNotThrow(requested::requireMerchantReview);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, requested::requirePlatformReview);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, requested::requirePickupAllowed);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> requested.appeal(paidOrder, "buyer-1"));

        // 2. REQUESTED -> REJECTED
        assertTrue(requested.reject("已备餐完成"));
        assertEquals(AfterSaleStatusEnumVO.REJECTED, requested.state());
        assertFalse(requested.isTerminal());
        assertFalse(requested.reject("重复驳回不覆盖"));
        assertEquals("已备餐完成", requested.view().decisionReason());
        assertDoesNotThrow(requested::requireMerchantReview);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, requested::requirePlatformReview);
        assertDoesNotThrow(requested::requirePickupAllowed);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> requested.approve("已驳回不可直接同意"));
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> requested.appeal(otherOrder, "buyer-1"));

        // 3. REJECTED -> DISPUTED
        assertTrue(requested.appeal(paidOrder, "buyer-1"));
        assertEquals(AfterSaleStatusEnumVO.DISPUTED, requested.state());
        assertFalse(requested.isTerminal());
        assertFalse(requested.appeal(paidOrder, "buyer-1"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, requested::requireMerchantReview);
        assertDoesNotThrow(requested::requirePlatformReview);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, requested::requirePickupAllowed);

        // 4. DISPUTED -> REJECTED -> DISPUTED -> APPROVED (terminal)
        assertTrue(requested.reject("平台首次驳回"));
        assertTrue(requested.appeal(paidOrder, "buyer-1"));
        requested.approve("平台复核同意退款");
        assertEquals(AfterSaleStatusEnumVO.APPROVED, requested.state());
        assertTrue(requested.isTerminal());
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, requested::requireMerchantReview);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, requested::requirePlatformReview);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, requested::requirePickupAllowed);
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> requested.reject("终态不可驳回"));
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> requested.approve("终态不可重复同意"));
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> requested.appeal(paidOrder, "buyer-1"));
    }

    @Test
    void exhaustivePickupAggregateStateTransitionMatrix() {
        // 1. WAIT_PREP
        PickupAggregate waitPrep = new PickupAggregate(new PickupVO("p-1", "o-1", MERCHANT_ID, STORE_ID, "u-1", "WAIT_PREP", null, null));
        assertEquals(PickupStatusEnumVO.WAIT_PREP, waitPrep.state());
        assertFalse(waitPrep.isTerminal());
        assertAppCode(ResponseCode.PICKUP_NOT_READY, () -> waitPrep.issue("tok-1", "123456", BASE_NOW.plusSeconds(600)));
        assertAppCode(ResponseCode.PICKUP_INVALID, () -> waitPrep.verify("tok-1", BASE_NOW));
        assertTrue(waitPrep.prepare());
        assertEquals(PickupStatusEnumVO.PREPARING, waitPrep.state());

        // 2. PREPARING
        assertFalse(waitPrep.isTerminal());
        assertFalse(waitPrep.prepare());
        assertAppCode(ResponseCode.PICKUP_NOT_READY, () -> waitPrep.issue("tok-1", "123456", BASE_NOW.plusSeconds(600)));
        assertTrue(waitPrep.ready());
        assertEquals(PickupStatusEnumVO.READY, waitPrep.state());

        // 3. READY
        assertFalse(waitPrep.isTerminal());
        assertFalse(waitPrep.prepare());
        assertFalse(waitPrep.ready());
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> waitPrep.issue(" ", "123456", BASE_NOW.plusSeconds(600)));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> waitPrep.issue("tok-1", "123456", null));
        waitPrep.issue("tok-1", "654321", BASE_NOW.plusSeconds(600));
        assertAppCode(ResponseCode.PICKUP_INVALID, () -> waitPrep.verify("wrong-token", BASE_NOW));
        assertAppCode(ResponseCode.PICKUP_INVALID, () -> waitPrep.verify("tok-1", BASE_NOW.plusSeconds(600)));
        assertTrue(waitPrep.verify("654321", BASE_NOW.plusSeconds(30)));

        // 4. COMPLETED (terminal)
        assertEquals(PickupStatusEnumVO.COMPLETED, waitPrep.state());
        assertTrue(waitPrep.isTerminal());
        assertAppCode(ResponseCode.PICKUP_STATE_INVALID, waitPrep::prepare);
        assertAppCode(ResponseCode.PICKUP_STATE_INVALID, waitPrep::ready);
        assertAppCode(ResponseCode.PICKUP_NOT_READY, () -> waitPrep.issue("tok-2", "111111", BASE_NOW.plusSeconds(600)));
        assertFalse(waitPrep.verify("CS1|o-1|tok-1", BASE_NOW.plusSeconds(1000)));
        assertAppCode(ResponseCode.PICKUP_INVALID, () -> waitPrep.verify("other", BASE_NOW));
        assertAppCode(ResponseCode.PICKUP_STATE_INVALID, waitPrep::cancel);

        // 5. CANCELED (terminal)
        PickupAggregate canceled = new PickupAggregate(new PickupVO("p-2", "o-2", MERCHANT_ID, STORE_ID, "u-1", "WAIT_PREP", null, null));
        assertTrue(canceled.ready());
        canceled.issue("tok-cancel", "222222", BASE_NOW.plusSeconds(600));
        canceled.cancel();
        assertEquals(PickupStatusEnumVO.CANCELED, canceled.state());
        assertTrue(canceled.isTerminal());
        assertDoesNotThrow(canceled::cancel);
        assertAppCode(ResponseCode.PICKUP_STATE_INVALID, canceled::prepare);
        assertAppCode(ResponseCode.PICKUP_STATE_INVALID, canceled::ready);
        assertAppCode(ResponseCode.PICKUP_NOT_READY, () -> canceled.issue("tok-3", "333333", BASE_NOW.plusSeconds(600)));
        assertAppCode(ResponseCode.PICKUP_NOT_READY, () -> canceled.verify("tok-cancel", BASE_NOW));
    }

    @Test
    void lifecycleTimelineEventsAreDeduplicatedAcrossAllTransitionsAndIdempotentReplays() {
        CommerceHarness h = new CommerceHarness(BASE_NOW);
        h.seedSku("sku-ev", "文具套装", "礼盒装", 2500L, 0L, 10);

        // 1) 正常履约链路 + 每步幂等重试
        OrderReadModel o1 = h.tx(() ->
            h.checkout.checkout("buyer-ev", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-ev", 1, 2500L, 0L)), "ev-happy", "放自提架", "10:00-10:20 大课间")
        );
        h.tx(() ->
            h.checkout.checkout("buyer-ev", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-ev", 1, 2500L, 0L)), "ev-happy", "放自提架", "10:00-10:20 大课间")
        );
        h.tx(() -> h.lifecycle.pay("buyer-ev", o1.orderId(), "WECHAT_PAY"));
        h.tx(() -> h.lifecycle.pay("buyer-ev", o1.orderId(), "WECHAT_PAY"));
        h.tx(() -> {
            h.lifecycle.startPreparing(OWNER_ID, MERCHANT_ID, o1.orderId());
            h.lifecycle.startPreparing(OWNER_ID, MERCHANT_ID, o1.orderId());
            h.lifecycle.markReady(OWNER_ID, MERCHANT_ID, o1.orderId());
            h.lifecycle.markReady(OWNER_ID, MERCHANT_ID, o1.orderId());
            return null;
        });
        PickupTokenVO tok = h.tx(() -> h.lifecycle.issuePickupToken("buyer-ev", o1.orderId()));
        h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, o1.orderId(), tok.token()));
        h.tx(() -> h.lifecycle.verifyPickup(OWNER_ID, MERCHANT_ID, o1.orderId(), tok.token()));
        assertEquals(
            List.of("ORDER_CREATED", "PAYMENT_SUCCEEDED", "PREPARING", "READY", "PICKED_UP"),
            h.eventService.events(o1.orderId()).stream().map(OrderEventVO::type).toList()
        );

        // 2) 售后多轮申诉与平台终审链路 + 幂等重试
        OrderReadModel o2 = h.tx(() -> h.checkout.checkout("buyer-ev", MERCHANT_ID, List.of(new CheckoutItemEntity("sku-ev", 1, 2500L, 0L)), "ev-refund"));
        h.tx(() -> h.lifecycle.pay("buyer-ev", o2.orderId(), "ALIPAY"));
        h.tx(() -> h.lifecycle.requestRefund("buyer-ev", o2.orderId(), "买错了"));
        h.tx(() -> h.lifecycle.requestRefund("buyer-ev", o2.orderId(), "买错了"));
        h.tx(() -> {
            h.lifecycle.merchantRejectRefund(OWNER_ID, MERCHANT_ID, o2.orderId(), "已拆封");
            h.lifecycle.merchantRejectRefund(OWNER_ID, MERCHANT_ID, o2.orderId(), "已拆封");
            return null;
        });
        h.tx(() -> {
            h.lifecycle.appeal("buyer-ev", o2.orderId());
            h.lifecycle.appeal("buyer-ev", o2.orderId());
            return null;
        });
        h.tx(() -> {
            h.lifecycle.platformRejectRefund(ADMIN_ID, o2.orderId(), "证据不足");
            return null;
        });
        h.tx(() -> {
            h.lifecycle.appeal("buyer-ev", o2.orderId());
            return null;
        });
        h.tx(() -> {
            h.lifecycle.platformApproveRefund(ADMIN_ID, o2.orderId(), "补充凭证通过");
            h.lifecycle.platformApproveRefund(ADMIN_ID, o2.orderId(), "补充凭证通过");
            return null;
        });
        assertEquals(
            List.of(
                "ORDER_CREATED",
                "PAYMENT_SUCCEEDED",
                "REFUND_REQUESTED",
                "MERCHANT_REJECTED",
                "REFUND_DISPUTED",
                "PLATFORM_REJECTED",
                "REFUND_DISPUTED",
                "PLATFORM_APPROVED",
                "REFUND_COMPLETED"
            ),
            h.eventService.events(o2.orderId()).stream().map(OrderEventVO::type).toList()
        );

        // 3) 超长 afterSaleId 触发 dedupe_key 长度保护（<= 80 字符），不抛出数据库截断异常
        String longSaleId = "as-" + "x".repeat(61);
        h.eventService.record(o2.orderId(), longSaleId, "PLATFORM_REJECTED", ADMIN_ID, "PLATFORM", "边界测试");
        assertTrue(h.eventRepo.lastDedupeKey.length() <= 80);
    }

    /**
     * 带行级互斥锁与原子回滚能力的内存交易测试基座。
     * 所有业务编排、状态机、库存计算与事件写入均直接执行真实生产代码（CheckoutCaseImpl / OrderLifecycleCaseImpl / Domain Services）。
     */
    private static final class CommerceHarness {

        private final MutableClock clock;
        private final LockManager locks = new LockManager();
        private final InMemoryOrderRepository orderRepo;
        private final InMemoryAfterSaleRepository afterSaleRepo;
        private final InMemoryOrderEventRepository eventRepo;
        private final InMemoryCartRepository cartRepo;
        private final InMemoryInventoryRepository inventoryRepo;
        private final InMemoryFulfillmentRepository fulfillmentRepo;
        private final Map<String, SkuOfferVO> catalogOffers = new ConcurrentHashMap<>();

        final OrderServiceImpl orderService;
        final AfterSaleServiceImpl afterSaleService;
        final OrderEventServiceImpl eventService;
        final CartServiceImpl cartService;
        final InventoryServiceImpl inventoryService;
        final FulfillmentServiceImpl fulfillmentService;
        final CheckoutCaseImpl checkout;
        final OrderLifecycleCaseImpl lifecycle;

        final ThreadLocal<List<String>> stockLockTrace = new ThreadLocal<>();
        final ThreadLocal<List<String>> offerLockTrace = new ThreadLocal<>();
        volatile long stockLockDelayMs = 0;

        CommerceHarness(Instant start) {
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

            IUserAccountService accounts = mock(IUserAccountService.class);
            IMerchantService merchants = mock(IMerchantService.class);
            MerchantVO merchantVO = new MerchantVO(MERCHANT_ID, "app-1", "校园文创店", "文具", "ACTIVE", STORE_ID, "东门旗舰店", "东门一楼", "", "", "");
            when(merchants.requireActiveForNewTrade(MERCHANT_ID)).thenReturn(merchantVO);

            ICatalogService catalog = mock(ICatalogService.class);
            when(catalog.saleOffersForUpdate(anyList())).thenAnswer(inv -> {
                List<String> skuIds = inv.getArgument(0);
                List<String> trace = offerLockTrace.get();
                if (trace != null) trace.addAll(skuIds);
                List<SkuOfferVO> out = new ArrayList<>();
                for (String skuId : skuIds) {
                    SkuOfferVO offer = catalogOffers.get(skuId);
                    if (offer == null) throw new AppException(ResponseCode.PRODUCT_UNAVAILABLE);
                    out.add(offer);
                }
                return out;
            });

            IAccessService access = mock(IAccessService.class);
            doNothing().when(access).requirePermission(anyString(), anyString(), anyString());
            doNothing().when(access).requireAdmin(anyString());
            doNothing().when(access).audit(anyString(), anyString(), anyString(), anyString(), anyString());

            IOrderQueryCase query = mock(IOrderQueryCase.class);
            when(query.view(any(OrderAggregate.class))).thenAnswer(inv -> {
                OrderAggregate o = inv.getArgument(0);
                return new OrderReadModel(
                    o,
                    "校园文创店",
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

        int orderCount() {
            return orderRepo.orders.size();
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
        public java.time.ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(java.time.ZoneId zone) {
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
            TxContext existing = currentTx.get();
            if (existing != null) throw new IllegalStateException("nested tx not supported in harness");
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
            OrderAggregate copy = cloneOrder(order);
            orders.put(order.getId(), copy);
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
        private final CommerceHarness harness;
        final ConcurrentHashMap<String, StockVO> stocks = new ConcurrentHashMap<>();
        final ConcurrentHashMap<String, ReservationVO> reservations = new ConcurrentHashMap<>();
        final List<StockMovementVO> movements = Collections.synchronizedList(new ArrayList<>());

        InMemoryInventoryRepository(LockManager locks, CommerceHarness harness) {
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
                long delay = harness.stockLockDelayMs;
                if (delay > 0) {
                    try {
                        Thread.sleep(delay);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                }
            }
            return stocks.get(key);
        }

        @Override
        public void save(StockVO stock) {
            String key = stock.storeId() + "|" + stock.skuId();
            locks.lock("stock:" + key);
            StockVO prev = stocks.get(key);
            if (prev == null || prev.version() != stock.version()) throw new AppException(ResponseCode.STATE_CONFLICT);
            StockVO next = new StockVO(stock.merchantId(), stock.storeId(), stock.skuId(), stock.onHand(), stock.reserved(), stock.version() + 1);
            stocks.put(key, next);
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
            return List.of();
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

        InMemoryCartRepository(LockManager locks) {
            this.locks = locks;
        }

        @Override
        public void lockCart(String user) {
            locks.lock("cart:" + user);
        }

        @Override
        public CartItemVO cartItem(String user, String sku) {
            return null;
        }

        @Override
        public int cartSizeForUpdate(String user) {
            return 0;
        }

        @Override
        public List<CartItemVO> cart(String user) {
            return List.of();
        }

        @Override
        public void setCart(String user, String merchant, String sku, int quantity) {}

        @Override
        public void deleteCart(String user, String sku) {}
    }
}
