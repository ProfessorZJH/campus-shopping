package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.domain.catalog.adapter.port.IProductImageMediaPort;
import cn.bugstack.ai.domain.catalog.adapter.repository.ICatalogQueryRepository;
import cn.bugstack.ai.domain.catalog.adapter.repository.ICatalogRepository;
import cn.bugstack.ai.domain.catalog.adapter.repository.IProductImageRepository;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductCreateCommandEntity;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.CategoryVO;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductImageVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.impl.CatalogServiceImpl;
import cn.bugstack.ai.domain.identity.adapter.repository.IAccessRepository;
import cn.bugstack.ai.domain.identity.adapter.repository.IRoleRepository;
import cn.bugstack.ai.domain.identity.model.valobj.InvitationVO;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.identity.service.impl.AccessServiceImpl;
import cn.bugstack.ai.domain.trading.adapter.repository.IOrderRepository;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.CheckoutRequestVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderReviewVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderStatusEnumVO;
import cn.bugstack.ai.domain.trading.service.impl.OrderServiceImpl;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.lang.reflect.Method;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * 核心领域聚合与服务不变量纵深加固测试：
 * 覆盖 OrderAggregate 全状态转移矩阵与精确金额算术、OrderServiceImpl 强制事务与幂等守卫、
 * AccessServiceImpl 默认拒绝与治理权限隔离、CatalogServiceImpl 升序锁/乐观锁/发布与相册一致性。
 */
class DomainCoreInvariantsHardeningTest {

    private static final Instant NOW = Instant.parse("2026-12-07T08:00:00Z");
    private static final Instant DEADLINE = NOW.plusSeconds(900);
    private static final Clock FIXED_CLOCK = Clock.fixed(NOW, ZoneOffset.UTC);

    private static void assertAppCode(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode(), () -> "预期业务码 " + expected + "，实际为 " + ex.getCode() + " (" + ex.getMessage() + ")");
    }

    private static OrderAggregate orderInState(OrderStatusEnumVO state, String paymentChannel, String paymentTradeNo) {
        return new OrderAggregate(
            "ord-" + state.getCode().toLowerCase(Locale.ROOT),
            "buyer-1",
            "merchant-1",
            "store-1",
            "东门便利店",
            "东门一楼",
            "少冰",
            "IMMEDIATE",
            paymentChannel,
            paymentTradeNo,
            List.of(new OrderItemEntity("sku-1", "冰美式", "大杯", 1200L, 2, "/media/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.png")),
            state.getCode(),
            DEADLINE,
            NOW
        );
    }

    private static ProductAggregate sampleProduct(String id, String status, long version, List<ProductSkuEntity> skus, String cover) {
        return new ProductAggregate(id, "m-1", "s-1", "校园笔记本", "顺滑纸张", "stationery", cover, status, version, skus);
    }

    private static SkuOfferVO offer(String skuId, String productStatus, String skuStatus, long priceCent, long version) {
        return new SkuOfferVO(skuId, "p-" + skuId, "m-1", "s-1", "标题", "标准", priceCent, version, productStatus, skuStatus, "", "", "stationery");
    }

    private static void assertMandatoryTx(Class<?> clazz, String methodName, Class<?>... parameterTypes) throws NoSuchMethodException {
        Method method = clazz.getMethod(methodName, parameterTypes);
        Transactional tx = method.getAnnotation(Transactional.class);
        assertNotNull(tx, () -> clazz.getSimpleName() + "#" + methodName + " 缺少 @Transactional");
        assertEquals(Propagation.MANDATORY, tx.propagation(), () -> clazz.getSimpleName() + "#" + methodName + " 必须使用 Propagation.MANDATORY");
    }

    // ==================== 1. OrderAggregate Exhaustive Transition Matrix & Terminal Immutability ====================

    @Test
    void exhaustiveOrderAggregateTransitionMatrixAndTerminalImmutability() {
        Map<OrderStatusEnumVO, Set<OrderStatusEnumVO>> expectedEdges = Map.of(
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

        // 全 5x5 状态对矩阵验证 canTransitionTo 与 isTerminal
        for (OrderStatusEnumVO from : OrderStatusEnumVO.values()) {
            String initialChannel = from == OrderStatusEnumVO.PENDING_PAYMENT || from == OrderStatusEnumVO.CANCELED ? "" : "WECHAT_PAY";
            String initialTradeNo = initialChannel.isEmpty() ? "" : "WX202612070001";
            OrderAggregate probe = orderInState(from, initialChannel, initialTradeNo);
            assertEquals(expectedEdges.get(from).isEmpty(), probe.isTerminal(), () -> "终态判定错误: " + from);
            assertFalse(probe.canTransitionTo(null));
            for (OrderStatusEnumVO to : OrderStatusEnumVO.values()) {
                assertEquals(expectedEdges.get(from).contains(to), probe.canTransitionTo(to), () -> "状态转移矩阵不匹配: " + from + " -> " + to);
            }

            // 1) pay 转移检验：非法态必须报错且不污染任何字段；PAID/COMPLETED 幂等返回 false 且不改写支付流水
            OrderAggregate payCase = orderInState(from, initialChannel, initialTradeNo);
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> payCase.pay(null, "ALIPAY", "ALI1"));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> payCase.pay(NOW, "BITCOIN", "BTC1"));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> payCase.pay(NOW, "WECHAT_PAY\r", "WX1"));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> payCase.pay(NOW, "WECHAT_PAY", "TX\u00001"));
            assertEquals(from, payCase.state());
            assertEquals(initialChannel, payCase.getPaymentChannel());
            assertEquals(initialTradeNo, payCase.getPaymentTradeNo());

            if (from == OrderStatusEnumVO.PENDING_PAYMENT) {
                assertAppCode(ResponseCode.ORDER_EXPIRED, () -> payCase.pay(DEADLINE, "ALIPAY", "ALI-EXP"));
                assertEquals(OrderStatusEnumVO.PENDING_PAYMENT, payCase.state());
                assertEquals("", payCase.getPaymentChannel());
                assertEquals("", payCase.getPaymentTradeNo());
                assertTrue(payCase.pay(NOW, "ALIPAY", "ALI-OK"));
                assertEquals(OrderStatusEnumVO.PAID, payCase.state());
                assertEquals("ALIPAY", payCase.getPaymentChannel());
                assertEquals("ALI-OK", payCase.getPaymentTradeNo());
            } else if (from == OrderStatusEnumVO.PAID || from == OrderStatusEnumVO.COMPLETED) {
                assertFalse(payCase.pay(NOW, "ALIPAY", "ALI-MUTATE"));
                assertEquals(from, payCase.state());
                assertEquals(initialChannel, payCase.getPaymentChannel());
                assertEquals(initialTradeNo, payCase.getPaymentTradeNo());
            } else {
                assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> payCase.pay(NOW, "ALIPAY", "ALI-BAD"));
                assertEquals(from, payCase.state());
                assertEquals(initialChannel, payCase.getPaymentChannel());
                assertEquals(initialTradeNo, payCase.getPaymentTradeNo());
            }

            // 2) cancel 转移检验
            OrderAggregate cancelCase = orderInState(from, initialChannel, initialTradeNo);
            if (from == OrderStatusEnumVO.PENDING_PAYMENT) {
                assertTrue(cancelCase.cancel());
                assertEquals(OrderStatusEnumVO.CANCELED, cancelCase.state());
            } else if (from == OrderStatusEnumVO.CANCELED) {
                assertFalse(cancelCase.cancel());
                assertEquals(OrderStatusEnumVO.CANCELED, cancelCase.state());
            } else {
                assertAppCode(ResponseCode.ORDER_STATE_INVALID, cancelCase::cancel);
                assertEquals(from, cancelCase.state());
            }

            // 3) expire 转移检验
            OrderAggregate expireCase = orderInState(from, initialChannel, initialTradeNo);
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> expireCase.expire(null));
            assertEquals(from, expireCase.state());
            if (from == OrderStatusEnumVO.PENDING_PAYMENT) {
                assertFalse(expireCase.expire(DEADLINE.minusNanos(1)));
                assertEquals(OrderStatusEnumVO.PENDING_PAYMENT, expireCase.state());
                assertTrue(expireCase.expire(DEADLINE));
                assertEquals(OrderStatusEnumVO.CANCELED, expireCase.state());
                assertFalse(expireCase.expire(DEADLINE.plusSeconds(60)));
            } else {
                assertFalse(expireCase.expire(DEADLINE.plusSeconds(60)));
                assertEquals(from, expireCase.state());
            }

            // 4) complete 转移检验
            OrderAggregate completeCase = orderInState(from, initialChannel, initialTradeNo);
            if (from == OrderStatusEnumVO.PAID) {
                completeCase.complete();
                assertEquals(OrderStatusEnumVO.COMPLETED, completeCase.state());
                assertTrue(completeCase.isTerminal());
            } else {
                assertAppCode(ResponseCode.ORDER_STATE_INVALID, completeCase::complete);
                assertEquals(from, completeCase.state());
            }

            // 5) refund 转移检验
            OrderAggregate refundCase = orderInState(from, initialChannel, initialTradeNo);
            if (from == OrderStatusEnumVO.PAID) {
                refundCase.refund();
                assertEquals(OrderStatusEnumVO.REFUNDED, refundCase.state());
                assertTrue(refundCase.isTerminal());
            } else {
                assertAppCode(ResponseCode.ORDER_STATE_INVALID, refundCase::refund);
                assertEquals(from, refundCase.state());
            }
        }
    }

    // ==================== 2. Exact Money Arithmetic, Overflow & OrderServiceImpl Invariants ====================

    @Test
    void orderAggregateExactArithmeticOverflowAndItemBoundaryGuards() {
        // 精确乘加溢出必须映射为 ILLEGAL_PARAMETER，绝不发生静默整数回绕或裸 ArithmeticException
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactMultiplyCent(Long.MAX_VALUE / 2L + 1L, 2L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactMultiplyCent(Long.MAX_VALUE, 2L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactMultiplyCent(0L, 5L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactMultiplyCent(-10L, 5L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactMultiplyCent(100L, 0L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactMultiplyCent(100L, -1L));

        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactAddCent(Long.MAX_VALUE, 1L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactAddCent(Long.MAX_VALUE - 5L, 10L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactAddCent(-1L, 10L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactAddCent(10L, -1L));

        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactLineTotalCent(0L, 1));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactLineTotalCent(-100L, 1));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactLineTotalCent(Long.MIN_VALUE, 1));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactLineTotalCent(OrderAggregate.MAX_UNIT_PRICE_CENT + 1L, 1));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactLineTotalCent(Long.MAX_VALUE, 99));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactLineTotalCent(100L, 0));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactLineTotalCent(100L, -1));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactLineTotalCent(100L, 100));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> OrderAggregate.exactLineTotalCent(100L, Integer.MAX_VALUE));

        // 构造器边界：最大合法订单（20 项 x 99 件 x 100,000,000 分 = 198,000,000,000 分）精确无溢出
        List<OrderItemEntity> maxValidItems = new ArrayList<>();
        for (int i = 1; i <= OrderAggregate.MAX_ITEM_COUNT; i++) {
            maxValidItems.add(new OrderItemEntity("sku-" + i, "高端礼盒" + i, "尊享版", OrderAggregate.MAX_UNIT_PRICE_CENT, OrderAggregate.MAX_ITEM_QUANTITY));
        }
        OrderAggregate maxOrder = new OrderAggregate("ord-max", "buyer-1", "m-1", "s-1", maxValidItems, "PENDING_PAYMENT", DEADLINE, NOW);
        assertEquals(198_000_000_000L, maxOrder.getTotalCent());

        // 空列表 / null 列表 / 超 20 项 / null 行 / 重复 SKU（含空白规范化后重复）
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> new OrderAggregate("o1", "b1", "m1", "s1", null, "PENDING_PAYMENT", DEADLINE, NOW));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> new OrderAggregate("o1", "b1", "m1", "s1", List.of(), "PENDING_PAYMENT", DEADLINE, NOW));
        List<OrderItemEntity> twentyOneItems = new ArrayList<>(maxValidItems);
        twentyOneItems.add(new OrderItemEntity("sku-21", "超限项", "标准", 100L, 1));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> new OrderAggregate("o1", "b1", "m1", "s1", twentyOneItems, "PENDING_PAYMENT", DEADLINE, NOW));
        List<OrderItemEntity> withNullItem = new ArrayList<>();
        withNullItem.add(null);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> new OrderAggregate("o1", "b1", "m1", "s1", withNullItem, "PENDING_PAYMENT", DEADLINE, NOW));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            new OrderAggregate(
                "o1",
                "b1",
                "m1",
                "s1",
                List.of(new OrderItemEntity("sku-1", "笔", "黑", 100L, 1), new OrderItemEntity(" sku-1 ", "笔", "蓝", 200L, 1)),
                "PENDING_PAYMENT",
                DEADLINE,
                NOW
            )
        );

        // 非正价格 / 超限价格 / 非正数量 / 超限数量 / 控制字符 / 空时间戳 / 非法存储支付渠道 / 非法状态串
        for (OrderItemEntity badItem : List.of(
            new OrderItemEntity("sku-1", "笔", "黑", 0L, 1),
            new OrderItemEntity("sku-1", "笔", "黑", -1L, 1),
            new OrderItemEntity("sku-1", "笔", "黑", Long.MIN_VALUE, 1),
            new OrderItemEntity("sku-1", "笔", "黑", OrderAggregate.MAX_UNIT_PRICE_CENT + 1L, 1),
            new OrderItemEntity("sku-1", "笔", "黑", Long.MAX_VALUE, 2),
            new OrderItemEntity("sku-1", "笔", "黑", 100L, 0),
            new OrderItemEntity("sku-1", "笔", "黑", 100L, -3),
            new OrderItemEntity("sku-1", "笔", "黑", 100L, Integer.MIN_VALUE),
            new OrderItemEntity("sku-1", "笔", "黑", 100L, 100),
            new OrderItemEntity("sku-1", "笔", "黑", 100L, Integer.MAX_VALUE),
            new OrderItemEntity("sku\n1", "笔", "黑", 100L, 1),
            new OrderItemEntity("sku-1", "笔\r", "黑", 100L, 1),
            new OrderItemEntity("sku-1", "笔", "黑\0", 100L, 1),
            new OrderItemEntity("sku-1", "笔", "黑", 100L, 1, "/media/a.png\n")
        )) {
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> new OrderAggregate("o1", "b1", "m1", "s1", List.of(badItem), "PENDING_PAYMENT", DEADLINE, NOW));
        }
        List<OrderItemEntity> validItems = List.of(new OrderItemEntity("sku-1", "笔", "黑", 100L, 1));
        for (String badStatus : Arrays.asList(null, "", "   ", "UNKNOWN", "PAID\n", " PAID ", "paid")) {
            assertThrows(IllegalStateException.class, () -> new OrderAggregate("o1", "b1", "m1", "s1", validItems, badStatus, DEADLINE, NOW));
        }
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> new OrderAggregate("o1", "b1", "m1", "s1", validItems, "PENDING_PAYMENT", null, NOW));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> new OrderAggregate("o1", "b1", "m1", "s1", validItems, "PENDING_PAYMENT", DEADLINE, null));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            new OrderAggregate("o1", "b1", "m1", "s1", "", "", "", "IMMEDIATE", "CRYPTO", "", validItems, "PAID", DEADLINE, NOW)
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> new OrderAggregate("o".repeat(65), "b1", "m1", "s1", validItems, "PENDING_PAYMENT", DEADLINE, NOW));
    }

    @Test
    void orderServiceEnforcesMandatoryTransactionsCanonicalIdsAndDedupeInvariants() throws NoSuchMethodException {
        // 1) 写路径与锁读必须严格声明 Propagation.MANDATORY，杜绝脱离跨域 Case 事务单独写入
        assertMandatoryTx(OrderServiceImpl.class, "beginCheckout", String.class, String.class, String.class);
        assertMandatoryTx(OrderServiceImpl.class, "finishCheckout", String.class, String.class, String.class);
        assertMandatoryTx(OrderServiceImpl.class, "create", String.class, String.class, String.class, String.class, List.class, Instant.class);
        assertMandatoryTx(
            OrderServiceImpl.class,
            "create",
            String.class,
            String.class,
            String.class,
            String.class,
            String.class,
            String.class,
            List.class,
            Instant.class
        );
        assertMandatoryTx(
            OrderServiceImpl.class,
            "create",
            String.class,
            String.class,
            String.class,
            String.class,
            String.class,
            String.class,
            String.class,
            String.class,
            List.class,
            Instant.class
        );
        assertMandatoryTx(OrderServiceImpl.class, "orderForUpdate", String.class);
        assertMandatoryTx(OrderServiceImpl.class, "save", OrderAggregate.class);
        assertMandatoryTx(OrderServiceImpl.class, "recordPayment", OrderAggregate.class);
        assertMandatoryTx(OrderServiceImpl.class, "recordRefund", OrderAggregate.class);
        assertMandatoryTx(OrderServiceImpl.class, "insertReview", OrderReviewVO.class);

        IOrderRepository repo = mock(IOrderRepository.class);
        OrderServiceImpl service = new OrderServiceImpl(repo, FIXED_CLOCK);

        // 2) 非法 ID / 控制字符 / 超长输入在触及仓储前即被拦截
        for (String badId : Arrays.asList(null, "", "   ", "id\n1", "id\0", "x".repeat(65))) {
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.order(badId));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.orderForUpdate(badId));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.beginCheckout(badId, "k-1", "fp-1"));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.beginCheckout("u-1", badId, "fp-1"));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.beginCheckout("u-1", "k-1", badId));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.finishCheckout("u-1", "k-1", badId));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.hasOrderReviews(badId));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.reviewsByProduct(badId, 10));
        }

        // 查询筛选拒绝控制字符、非法状态/自提状态与倒置统计区间
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.orders("u\n1", null, null, 1, 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.orders(null, "m".repeat(65), null, 1, 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.orders(null, null, "\r\n", 1, 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.orders(null, null, "\tPAID\n", 1, 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.orders(null, null, null, 1, 20, "bad\0q"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.ordersByPickupState(null, "m-1", null, 1, 20, "", "READY\n"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.ordersByPickupState(null, "m\n1", null, 1, 20, "", "READY"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.expiredAfter("ord\n1", 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.coordinateExpiryScan(null));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.statistics("m\r\n"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.operationsStatistics("m-1", DEADLINE, NOW, NOW, "Asia/Shanghai"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.operationsStatistics("m-1", NOW, DEADLINE, NOW, "Asia/Shanghai\n"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.reviewedOrderIds(null));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.reviewedOrderIds(Arrays.asList("ord-1", null)));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.reviewedOrderIds(List.of("ord\n1")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.insertReview(null));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.insertReview(new OrderReviewVO("r1", "o1", "p1", "m1", "b1", "张三", 6, "", "好评", NOW)));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            service.insertReview(new OrderReviewVO("r1", "o1", "p1", "m1", "b1", "张三", 5, "", "好评\n", NOW))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.insertReview(new OrderReviewVO("r1", "o1", "p1", "m1", "b1", "张三", 5, "", "好评", null)));
        // 订单创建在聚合构建阶段拒绝重复 SKU / 溢出 / 空项，绝不写入仓储
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.create("o1", "b1", "m1", "s1", List.of(), DEADLINE));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            service.create("o1", "b1", "m1", "s1", List.of(new OrderItemEntity("sku-1", "笔", "黑", Long.MAX_VALUE, 2)), DEADLINE)
        );
        verifyNoInteractions(repo);

        // 3) beginCheckout 幂等门闸防冲突与畸形返回值防御
        when(repo.begin("u-1", "k-conflict", "fp-new")).thenReturn(new CheckoutRequestVO("u-1", "k-conflict", "fp-old", "ord-old"));
        assertAppCode(ResponseCode.REQUEST_CONFLICT, () -> service.beginCheckout("u-1", "k-conflict", "fp-new"));

        when(repo.begin("u-1", "k-null", "fp-1")).thenReturn(null);
        assertAppCode(ResponseCode.REQUEST_CONFLICT, () -> service.beginCheckout("u-1", "k-null", "fp-1"));

        when(repo.begin("u-1", "k-cross-user", "fp-1")).thenReturn(new CheckoutRequestVO("u-2", "k-cross-user", "fp-1", "ord-1"));
        assertAppCode(ResponseCode.REQUEST_CONFLICT, () -> service.beginCheckout("u-1", "k-cross-user", "fp-1"));

        when(repo.begin("u-1", "k-corrupt-oid", "fp-1")).thenReturn(new CheckoutRequestVO("u-1", "k-corrupt-oid", "fp-1", "ord\n1"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.beginCheckout("u-1", "k-corrupt-oid", "fp-1"));

        // 4) 记账守卫：仅 PAID 允许 recordPayment，仅 PAID/REFUNDED 允许 recordRefund
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> service.recordPayment(orderInState(OrderStatusEnumVO.PENDING_PAYMENT, "", "")));
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> service.recordPayment(orderInState(OrderStatusEnumVO.CANCELED, "", "")));
        assertAppCode(ResponseCode.ORDER_STATE_INVALID, () -> service.recordPayment(orderInState(OrderStatusEnumVO.COMPLETED, "WECHAT_PAY", "WX1")));
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> service.recordRefund(orderInState(OrderStatusEnumVO.PENDING_PAYMENT, "", "")));
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> service.recordRefund(orderInState(OrderStatusEnumVO.COMPLETED, "WECHAT_PAY", "WX1")));
        assertAppCode(ResponseCode.REFUND_STATE_INVALID, () -> service.recordRefund(orderInState(OrderStatusEnumVO.CANCELED, "", "")));
        verify(repo, never()).payment(anyString(), anyLong());
        verify(repo, never()).refund(anyString(), anyLong());

        // 空批次 reviewedOrderIds 短路不查库
        assertTrue(service.reviewedOrderIds(List.of()).isEmpty());
        verify(repo, never()).reviewedOrderIds(anyList());
    }

    // ==================== 3. AccessServiceImpl Fail-Closed Identity & RBAC Invariants ====================

    @Test
    void accessServiceFailsClosedOnMalformedIdsDisabledRevokedCrossMerchantAndGovernanceIsolation() {
        IAccessRepository repo = mock(IAccessRepository.class);
        IRoleRepository roleRepo = mock(IRoleRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        AccessServiceImpl access = new AccessServiceImpl(repo, roleRepo, accounts, FIXED_CLOCK);

        // 1) 所有 null / 空白 / 首尾空格 / 全角与 NBSP 空格 / 控制字符 / 超长 (>64) actor 必须在查库前默认拒绝
        List<String> badIds = Arrays.asList(
            null,
            "",
            "   ",
            " u-1",
            "u-1 ",
            " u-1 ",
            "\u3000u-1",
            "u-1\u00A0",
            "u-1\n",
            "u-1\r",
            "u-1\t",
            "u-1\0",
            "u-1\u0085",
            "u".repeat(65)
        );
        for (String badActor : badIds) {
            assertFalse(access.isAdmin(badActor));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.requireAdmin(badActor));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.requireMember(badActor, "m-1", false));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.requireMember(badActor, "m-1", true));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.requirePermission(badActor, "m-1", MerchantPermissions.ORDER_READ));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.permissions(badActor, "m-1"));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.memberships(badActor));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.members(badActor, "m-1"));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.workspacePermissions(badActor, List.of()));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.grantInitialOwner("m-1", badActor, "app-1"));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.invite(badActor, "m-1", "clerk"));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.accept(badActor, "inv-1"));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.invitations(badActor, 1, 20));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.revoke(badActor, "m-1", "u-2"));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.adminAuditLogs(badActor, null, null, null, null, null, null, 20));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.merchantAuditLogs(badActor, "m-1", null, null, null, null, null, 20));
        }

        // 2) 所有畸形 merchantId 与 permission 必须在查库/查账号前默拒
        for (String badMerchant : badIds) {
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requireMember("u-1", badMerchant, false));
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requireMember("u-1", badMerchant, true));
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("u-1", badMerchant, MerchantPermissions.ORDER_READ));
            assertTrue(access.permissions("u-1", badMerchant).isEmpty());
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.merchantAuditLogs("u-1", badMerchant, null, null, null, null, null, 20));
        }
        for (String badPerm : Arrays.asList(
            null,
            "",
            "   ",
            " order.read",
            "order.read ",
            "order.read\n",
            "order.read\0",
            "p".repeat(65),
            "nonexistent.perm"
        )) {
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("u-1", "m-1", badPerm));
        }
        verifyNoInteractions(repo, roleRepo, accounts);

        // 3) 停用账号始终以 A0003 默拒，绝不查询角色/成员仓储
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accounts).requireActive("disabled-u");
        assertAppCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> access.requireAdmin("disabled-u"));
        assertAppCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> access.requireMember("disabled-u", "m-1", false));
        assertAppCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> access.requirePermission("disabled-u", "m-1", MerchantPermissions.ORDER_READ));
        assertAppCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> access.permissions("disabled-u", "m-1"));
        assertAppCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> access.memberships("disabled-u"));
        assertAppCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> access.workspacePermissions("disabled-u", List.of()));
        assertAppCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> access.invitations("disabled-u", 1, 20));
        verifyNoInteractions(repo, roleRepo);

        // 4) 已撤销成员、跨商户伪造、空白/控制字符角色、自撤销与大小写变体 OWNER 撤销全部默拒
        when(repo.member("revoked-u", "m-1", true)).thenReturn(new MembershipVO("m-1", "revoked-u", "OWNER", "REVOKED"));
        when(repo.member("revoked-u", "m-1", false)).thenReturn(new MembershipVO("m-1", "revoked-u", "OWNER", "REVOKED"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requireMember("revoked-u", "m-1", false));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("revoked-u", "m-1", MerchantPermissions.ORDER_READ));
        assertTrue(access.permissions("revoked-u", "m-1").isEmpty());

        when(repo.member("cross-u", "m-target", true)).thenReturn(new MembershipVO("m-other", "cross-u", "OWNER", "ACTIVE"));
        when(repo.member("cross-u", "m-target", false)).thenReturn(new MembershipVO("m-other", "cross-u", "OWNER", "ACTIVE"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requireMember("cross-u", "m-target", false));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("cross-u", "m-target", MerchantPermissions.ORDER_READ));

        when(repo.member("bad-role-u", "m-1", true)).thenReturn(new MembershipVO("m-1", "bad-role-u", " OWNER ", "ACTIVE"));
        when(repo.member("bad-role-u", "m-1", false)).thenReturn(new MembershipVO("m-1", "bad-role-u", "CUSTOM\nROLE", "ACTIVE"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requireMember("bad-role-u", "m-1", false));
        assertTrue(access.permissions("bad-role-u", "m-1").isEmpty());
        verifyNoInteractions(roleRepo);

        when(repo.member("owner-1", "m-1", true)).thenReturn(new MembershipVO("m-1", "owner-1", "OWNER", "ACTIVE"));
        when(repo.member("owner-1", "m-1", false)).thenReturn(new MembershipVO("m-1", "owner-1", "OWNER", "ACTIVE"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.revoke("owner-1", "m-1", "owner-1"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.revoke("owner-1", "m-1", " clerk-1 "));
        when(repo.member("owner-2", "m-1", false)).thenReturn(new MembershipVO("m-1", "owner-2", "owner", "ACTIVE"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.revoke("owner-1", "m-1", "owner-2"));
        verify(repo, never()).revoke(anyString(), anyString());

        // 跨商户越权检查：m-1 的 OWNER 访问 m-2 必须默拒 AUTH_FORBIDDEN
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requireMember("owner-1", "m-2", false));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("owner-1", "m-2", MerchantPermissions.ORDER_READ));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.merchantAuditLogs("owner-1", "m-2", null, null, null, null, null, 20));

        // 自定义角色直接经 permissions/requirePermission 检查时，受污染的治理权限与控制字符权限必须全部剥离
        when(repo.member("custom-u", "m-1", false)).thenReturn(new MembershipVO("m-1", "custom-u", "CUSTOM_R1", "ACTIVE"));
        when(roleRepo.customPermissions("m-1", "CUSTOM_R1")).thenReturn(
            new HashSet<>(
                Arrays.asList(
                    MerchantPermissions.ORDER_READ,
                    MerchantPermissions.TEAM_MANAGE,
                    MerchantPermissions.STORE_MANAGE,
                    MerchantPermissions.ROLE_MANAGE,
                    " order.prepare ",
                    "product.read\n",
                    "unknown.perm",
                    null
                )
            )
        );
        assertEquals(Set.of(MerchantPermissions.ORDER_READ), access.permissions("custom-u", "m-1"));
        assertDoesNotThrow(() -> access.requirePermission("custom-u", "m-1", MerchantPermissions.ORDER_READ));
        for (String governancePerm : List.of(MerchantPermissions.TEAM_MANAGE, MerchantPermissions.STORE_MANAGE, MerchantPermissions.ROLE_MANAGE)) {
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("custom-u", "m-1", governancePerm));
        }

        // 5) workspacePermissions 对陈旧撤销快照一票否决，对重复冲突角色取最小权限交集（绝不升级为 OWNER）
        when(repo.activeCustomPermissions("u-ws")).thenReturn(
            Map.of(
                "m-custom",
                new HashSet<>(
                    Arrays.asList(
                        MerchantPermissions.ORDER_READ,
                        MerchantPermissions.TEAM_MANAGE,
                        MerchantPermissions.STORE_MANAGE,
                        MerchantPermissions.ROLE_MANAGE,
                        " order.prepare ",
                        "product.read\n",
                        null
                    )
                )
            )
        );
        List<MembershipVO> staleAndConflicting = Arrays.asList(
            null,
            new MembershipVO("m-revoked", "u-ws", "OWNER", "ACTIVE"),
            new MembershipVO("m-revoked", "u-ws", "OWNER", "REVOKED"),
            new MembershipVO("m-conflict", "u-ws", "CLERK", "ACTIVE"),
            new MembershipVO("m-conflict", "u-ws", "OWNER", "ACTIVE"),
            new MembershipVO("m-custom", "u-ws", "CUSTOM_R1", "ACTIVE"),
            new MembershipVO("m-foreign", "other-u", "OWNER", "ACTIVE"),
            new MembershipVO(" m-padded ", "u-ws", "OWNER", "ACTIVE")
        );
        Map<String, Set<String>> ws = access.workspacePermissions("u-ws", staleAndConflicting);
        assertFalse(ws.containsKey("m-revoked"), "存在 REVOKED 记录的商户必须被一票否决");
        assertFalse(ws.containsKey("m-foreign"));
        assertFalse(ws.containsKey(" m-padded "));
        assertEquals(MerchantPermissions.CLERK, ws.get("m-conflict"), "重复冲突角色必须收敛到最小权限交集而非升级为 OWNER");
        assertEquals(Set.of(MerchantPermissions.ORDER_READ), ws.get("m-custom"));

        // 6) normalizeGrantablePermissions 严格拒绝空集/重复/空白/控制字符并永久隔离三大治理权限
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AccessServiceImpl.normalizeGrantablePermissions(null));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AccessServiceImpl.normalizeGrantablePermissions(List.of()));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AccessServiceImpl.normalizeGrantablePermissions(List.of("order.read", "order.read")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AccessServiceImpl.normalizeGrantablePermissions(Arrays.asList("order.read", null)));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AccessServiceImpl.normalizeGrantablePermissions(List.of("  ")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AccessServiceImpl.normalizeGrantablePermissions(List.of(" order.read ")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AccessServiceImpl.normalizeGrantablePermissions(List.of("order.read\n")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> AccessServiceImpl.normalizeGrantablePermissions(List.of("order.prepare")));
        for (String governancePerm : List.of(MerchantPermissions.TEAM_MANAGE, MerchantPermissions.STORE_MANAGE, MerchantPermissions.ROLE_MANAGE)) {
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> AccessServiceImpl.normalizeGrantablePermissions(List.of(governancePerm)));
            assertAppCode(ResponseCode.AUTH_FORBIDDEN, () ->
                AccessServiceImpl.normalizeGrantablePermissions(List.of(MerchantPermissions.ORDER_READ, governancePerm))
            );
        }
        Set<String> normalized = AccessServiceImpl.normalizeGrantablePermissions(List.of(MerchantPermissions.ORDER_READ, MerchantPermissions.ORDER_PREPARE));
        assertEquals(Set.of(MerchantPermissions.ORDER_READ, MerchantPermissions.ORDER_PREPARE), normalized);
        assertThrows(UnsupportedOperationException.class, () -> normalized.add(MerchantPermissions.TEAM_MANAGE));

        // 7) 审计筛选控制字符与跨用户邀请隔离
        when(repo.isAdmin("admin-1")).thenReturn(true);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> access.adminAuditLogs("admin-1", "m-1\n", null, null, null, null, null, 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> access.adminAuditLogs("admin-1", null, "\r\n", null, null, null, null, 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> access.adminAuditLogs("admin-1", null, null, "t\0", null, null, null, 20));
        verify(repo, never()).auditLogs(any(), any(), any(), any(), any(), any(), any(), anyInt());

        when(repo.invitations("u-1", 0, 20)).thenReturn(
            Arrays.asList(null, new InvitationVO("inv-1", "m-1", "u-1", "PENDING", DEADLINE), new InvitationVO("inv-2", "m-2", "u-other", "PENDING", DEADLINE))
        );
        List<InvitationVO> ownInvites = access.invitations("u-1", 1, 20);
        assertEquals(1, ownInvites.size());
        assertEquals("inv-1", ownInvites.get(0).id());
    }

    // ==================== 4. CatalogServiceImpl Lock Order, Version Drift, Active SKU & Multi-Image ====================

    @Test
    void catalogServiceEnforcesLockOrderVersionDriftActiveSkuAndMultiImageInvariants() throws NoSuchMethodException {
        // 1) 加锁报价接口必须严格声明 Propagation.MANDATORY
        assertMandatoryTx(CatalogServiceImpl.class, "saleOffersForUpdate", List.class);
        assertMandatoryTx(CatalogServiceImpl.class, "offersForUpdate", List.class);

        ICatalogRepository repo = mock(ICatalogRepository.class);
        ICatalogQueryRepository queries = mock(ICatalogQueryRepository.class);
        IProductImageRepository images = mock(IProductImageRepository.class);
        IProductImageMediaPort media = mock(IProductImageMediaPort.class);
        CatalogServiceImpl service = new CatalogServiceImpl(repo, queries, images, media);

        // 2) 加锁读拒绝空集合、null 集合、null 元素、空白、控制字符、超长 SKU ID，绝不触及仓储
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saleOffersForUpdate(null));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saleOffersForUpdate(List.of()));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.offersForUpdate(null));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.offersForUpdate(List.of()));
        for (String badSku : Arrays.asList(null, "", "  ", "sku\n1", "sku\0", "s".repeat(65))) {
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saleOffersForUpdate(Collections.singletonList(badSku)));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.offersForUpdate(Collections.singletonList(badSku)));
        }
        verifyNoInteractions(repo, queries, images, media);

        // 3) 确定性升序 SKU 去重加锁与升序结果返回（防死锁），兼顾单 SKU、非售加锁读与非锁空集合兼容
        assertTrue(service.offers(List.of()).isEmpty());
        assertTrue(service.saleOffers(List.of()).isEmpty());
        verifyNoInteractions(repo);

        when(repo.offers(List.of("sku-a", "sku-m", "sku-z"), true)).thenReturn(
            List.of(
                offer("sku-z", "PUBLISHED", "ACTIVE", 300L, 1L),
                offer("sku-a", "PUBLISHED", "ACTIVE", 100L, 2L),
                offer("sku-m", "PUBLISHED", "ACTIVE", 200L, 3L)
            )
        );
        List<SkuOfferVO> locked = service.saleOffersForUpdate(List.of("sku-z", "sku-a", "sku-m", "sku-a"));
        @SuppressWarnings("unchecked")
        ArgumentCaptor<List<String>> lockOrderCaptor = ArgumentCaptor.forClass(List.class);
        verify(repo).offers(lockOrderCaptor.capture(), eq(true));
        assertEquals(List.of("sku-a", "sku-m", "sku-z"), lockOrderCaptor.getValue());
        assertEquals(List.of("sku-a", "sku-m", "sku-z"), locked.stream().map(SkuOfferVO::skuId).toList());

        when(repo.offers(List.of("sku-only"), true)).thenReturn(List.of(offer("sku-only", "PUBLISHED", "ACTIVE", 500L, 0L)));
        assertEquals(List.of("sku-only"), service.saleOffersForUpdate(List.of("sku-only")).stream().map(SkuOfferVO::skuId).toList());

        when(repo.offers(List.of("sku-d1", "sku-d2"), true)).thenReturn(
            List.of(offer("sku-d2", "DRAFT", "INACTIVE", 200L, 0L), offer("sku-d1", "UNPUBLISHED", "ACTIVE", 100L, 1L))
        );
        List<SkuOfferVO> nonSaleLocked = service.offersForUpdate(List.of("sku-d2", "sku-d1", "sku-d2"));
        assertEquals(List.of("sku-d1", "sku-d2"), nonSaleLocked.stream().map(SkuOfferVO::skuId).toList());

        // 仓储返回异常（null / 重复行凑数 / 非可售状态 / 越界价格 / 负版本）全部默拒 PRODUCT_UNAVAILABLE
        when(repo.offers(List.of("sku-dup-1", "sku-dup-2"), true)).thenReturn(
            List.of(offer("sku-dup-1", "PUBLISHED", "ACTIVE", 100L, 1L), offer("sku-dup-1", "PUBLISHED", "ACTIVE", 100L, 1L))
        );
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> service.saleOffersForUpdate(List.of("sku-dup-2", "sku-dup-1")));

        when(repo.offers(List.of("sku-bad-price"), true)).thenReturn(List.of(offer("sku-bad-price", "PUBLISHED", "ACTIVE", 0L, 1L)));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> service.saleOffersForUpdate(List.of("sku-bad-price")));

        when(repo.offers(List.of("sku-neg-ver"), true)).thenReturn(List.of(offer("sku-neg-ver", "PUBLISHED", "ACTIVE", 100L, -1L)));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> service.saleOffersForUpdate(List.of("sku-neg-ver")));

        when(repo.offers(List.of("sku-unpub"), true)).thenReturn(List.of(offer("sku-unpub", "UNPUBLISHED", "ACTIVE", 100L, 1L)));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> service.saleOffersForUpdate(List.of("sku-unpub")));

        when(repo.offers(List.of("sku-inactive"), true)).thenReturn(List.of(offer("sku-inactive", "PUBLISHED", "INACTIVE", 100L, 1L)));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> service.saleOffersForUpdate(List.of("sku-inactive")));

        // 4) 乐观锁版本漂移：edit / changePrice / changeSkuStatus 必须返回 STATE_CONFLICT，且 edit 不得提前锁定图片表
        String img1 = "/media/" + UUID.randomUUID() + ".png";
        String img2 = "/media/" + UUID.randomUUID() + ".png";
        String img3 = "/media/" + UUID.randomUUID() + ".png";
        when(repo.categories()).thenReturn(List.of(new CategoryVO("stationery", "文具", true)));

        ProductAggregate v5 = sampleProduct(
            "p-ver",
            "PUBLISHED",
            5L,
            List.of(new ProductSkuEntity("sku-1", "黑色", 1000L, "ACTIVE", 2L), new ProductSkuEntity("sku-2", "蓝色", 1200L, "ACTIVE", 2L)),
            img1
        );
        when(repo.find("p-ver", true)).thenReturn(v5);

        assertAppCode(ResponseCode.STATE_CONFLICT, () -> service.edit("m-1", "p-ver", "新标题", "新描述", "stationery", img2, null, 4L));
        assertAppCode(ResponseCode.STATE_CONFLICT, () -> service.changePrice("m-1", "p-ver", "sku-1", 1500L, 4L));
        assertAppCode(ResponseCode.STATE_CONFLICT, () -> service.changeSkuStatus("m-1", "p-ver", "sku-1", false, 4L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.edit("m-1", "p-ver", "新标题", "新描述", "stationery", img2, null, -1L));
        assertEquals("校园笔记本", v5.getTitle());
        assertEquals(img1, v5.getImageUrl());
        assertEquals(1000L, v5.getSkus().get(0).priceCent());
        verify(repo, never()).save(any());
        verify(images, never()).findAllForUpdate(anyString());
        verify(images, never()).replace(anyString(), anyString(), anyList());
        verify(images, never()).insertInitial(anyString(), anyString(), anyList());

        // 5) 发布不变量：零 ACTIVE SKU 禁止发布；已发布商品禁止停用最后一个 ACTIVE SKU；无效类目禁止发布
        ProductAggregate zeroActive = sampleProduct("p-no-active", "DRAFT", 1L, List.of(new ProductSkuEntity("sku-1", "黑色", 500L, "INACTIVE", 1L)), "");
        when(repo.find("p-no-active", true)).thenReturn(zeroActive);
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> service.publish("m-1", "p-no-active", true));
        assertEquals("DRAFT", zeroActive.getStatus());

        ProductAggregate singleActivePublished = sampleProduct(
            "p-last-sku",
            "PUBLISHED",
            2L,
            List.of(new ProductSkuEntity("sku-only", "黑色", 500L, "ACTIVE", 1L)),
            ""
        );
        when(repo.find("p-last-sku", true)).thenReturn(singleActivePublished);
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> service.changeSkuStatus("m-1", "p-last-sku", "sku-only", false, 2L));
        assertEquals("ACTIVE", singleActivePublished.getSkus().get(0).status());

        ProductAggregate inactiveCategoryProduct = new ProductAggregate(
            "p-bad-cat",
            "m-1",
            "s-1",
            "商品",
            "描述",
            "retired-cat",
            "",
            "DRAFT",
            0L,
            List.of(new ProductSkuEntity("sku-1", "黑色", 500L, "ACTIVE", 0L))
        );
        when(repo.find("p-bad-cat", true)).thenReturn(inactiveCategoryProduct);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.publish("m-1", "p-bad-cat", true));
        verify(repo, never()).save(any());

        // 6) 多图不变量与 null 集合防御：拒绝重复图、防止封面漂移、安全处理仓储 null 返回与相册脏重复行
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            service.create(
                "m-1",
                "s-1",
                new ProductCreateCommandEntity(
                    "笔",
                    "描述",
                    "stationery",
                    "",
                    List.of(new ProductSkuEntity(null, "黑", 100L, "ACTIVE", 0L)),
                    List.of(img1, img1)
                )
            )
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.find("p\n1"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.findForDisplay("p".repeat(65)));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.addFavorite("u\n1", "p-1"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.isFavorited("u-1", "p\0"));

        // 旧客户端提升副图且底层相册存在重复行/null 行时，仍保持无重复且封面严格等于 album.get(0)
        when(images.findAllForUpdate("p-ver")).thenReturn(
            Arrays.asList(
                null,
                new ProductImageVO("i1", "LOCAL", img1.substring("/media/".length()), img1, 0),
                new ProductImageVO("i2", "LOCAL", img2.substring("/media/".length()), img2, 1),
                new ProductImageVO("i3", "LOCAL", img2.substring("/media/".length()), img2, 2),
                new ProductImageVO("i4", "LOCAL", img3.substring("/media/".length()), img3, 3)
            )
        );
        service.edit("m-1", "p-ver", "校园笔记本Pro", "升级纸张", "stationery", img2, null, 5L);
        assertEquals(img2, v5.getImageUrl());
        verify(images).replace("p-ver", "m-1", List.of(img2, img1, img3));

        // 仓储返回 null 集合时均降级为空不可变列表，绝不抛 NPE
        when(queries.search(any(), any(), any(), anyBoolean(), anyInt(), anyInt(), any(), any())).thenReturn(null);
        when(queries.recall(anyList(), anyInt())).thenReturn(null);
        when(queries.publicByIds(anyList())).thenReturn(null);
        when(queries.hotProductIds()).thenReturn(null);
        when(repo.displayCategories()).thenReturn(null);
        when(repo.favoriteProductIds("u-1", 10)).thenReturn(null);
        when(repo.offers(List.of("sku-null"), false)).thenReturn(null);
        assertTrue(service.search(null, "", null, true, 1, 20).isEmpty());
        assertTrue(service.recall(List.of("笔记本"), 10).isEmpty());
        assertTrue(service.recallByIds(List.of("p-1")).isEmpty());
        assertTrue(service.hotProductIds().isEmpty());
        assertTrue(service.categories().isEmpty());
        assertTrue(service.favoriteProductIds("u-1", 10).isEmpty());
        assertTrue(service.availableOffers(List.of("sku-null")).isEmpty());
        assertTrue(service.resolveOffers(List.of("sku-null")).isEmpty());
    }
}
