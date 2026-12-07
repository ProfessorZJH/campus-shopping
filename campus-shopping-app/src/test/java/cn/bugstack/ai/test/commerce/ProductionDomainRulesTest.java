package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.fulfillment.model.aggregate.PickupAggregate;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.domain.inventory.model.aggregate.StockBalanceAggregate;
import cn.bugstack.ai.domain.shoppingai.model.aggregate.ProposalAggregate;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Instant;
import java.util.List;
import java.util.Random;
import org.junit.jupiter.api.Test;

/** 生产领域聚合不变量与确定性随机序列测试（从原独立 scripts/verification/DomainRulesCheck.java 迁移至标准 JUnit 5）。 */
class ProductionDomainRulesTest {

    private static final Instant NOW = Instant.parse("2026-10-28T04:00:00Z");

    private static void assertAppError(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode());
    }

    private static ProductAggregate product() {
        return new ProductAggregate(
            "p1",
            "m1",
            "s1",
            "考试中性笔",
            "黑色笔芯",
            "stationery",
            "",
            "DRAFT",
            0,
            List.of(new ProductSkuEntity("sku1", "黑色一盒", 1200, "ACTIVE", 0))
        );
    }

    private static OrderAggregate order() {
        return new OrderAggregate(
            "o1",
            "u1",
            "m1",
            "s1",
            List.of(new OrderItemEntity("sku1", "考试中性笔", "黑色一盒", 1200, 2)),
            "PENDING_PAYMENT",
            NOW.plusSeconds(900),
            NOW
        );
    }

    private static PickupAggregate pickup() {
        return new PickupAggregate(new PickupVO("f1", "o1", "m1", "s1", "u1", "WAIT_PREP", null, null));
    }

    @Test
    void productAggregateEnforcesOwnershipPricingAndImmutability() {
        ProductAggregate p = product();
        p.publish();
        assertEquals("PUBLISHED", p.getStatus());
        assertAppError(ResponseCode.AUTH_FORBIDDEN, () -> p.requireOwner("m2"));
        assertAppError(ResponseCode.SKU_DUPLICATE, () -> p.addSku(new ProductSkuEntity("sku2", "黑色一盒", 1200, "ACTIVE", 0)));
        assertAppError(ResponseCode.ILLEGAL_PARAMETER, () -> p.changePrice("sku1", 0, 0));
        assertAppError(ResponseCode.STATE_CONFLICT, () -> p.changePrice("sku1", 1400, 9));
        p.changePrice("sku1", 1400, 0);
        assertEquals(1400, p.getSkus().get(0).priceCent());
        assertEquals(1, p.getSkus().get(0).version());
        assertAppError(ResponseCode.ILLEGAL_PARAMETER, () -> p.changeInfo("新标题", "", "stationery", "https://example.com/a.png", 0));
        p.unpublish();
        assertEquals("UNPUBLISHED", p.getStatus());
        assertThrows(UnsupportedOperationException.class, () -> p.getSkus().clear());
    }

    @Test
    void stockBalancePreservesInvariantsAcrossOperationsAnd5000RandomSteps() {
        StockBalanceAggregate stock = new StockBalanceAggregate(5, 0);
        stock.reserve(3);
        assertEquals(5, stock.getOnHand());
        assertEquals(3, stock.getReserved());
        assertEquals(2, stock.available());
        assertAppError(ResponseCode.STOCK_NOT_ENOUGH, () -> stock.reserve(3));
        assertEquals(3, stock.getReserved());
        assertEquals(5, stock.getOnHand());
        stock.release(1);
        assertEquals(3, stock.available());
        assertEquals(2, stock.getReserved());
        stock.consume(2);
        assertEquals(3, stock.getOnHand());
        assertEquals(0, stock.getReserved());
        assertAppError(ResponseCode.STOCK_STATE_INVALID, () -> stock.release(1));
        assertAppError(ResponseCode.STOCK_STATE_INVALID, () -> stock.consume(1));
        assertAppError(ResponseCode.ILLEGAL_PARAMETER, () -> stock.replenish(0));
        assertAppError(ResponseCode.STOCK_STATE_INVALID, () -> new StockBalanceAggregate(0, 1));

        Random random = new Random(27);
        StockBalanceAggregate model = new StockBalanceAggregate(30, 0);
        long expectedHand = 30;
        long expectedReserved = 0;
        for (int i = 0; i < 5000; i++) {
            int q = 1 + random.nextInt(5);
            switch (random.nextInt(4)) {
                case 0 -> {
                    model.replenish(q);
                    expectedHand += q;
                }
                case 1 -> {
                    if (expectedHand - expectedReserved >= q) {
                        model.reserve(q);
                        expectedReserved += q;
                    }
                }
                case 2 -> {
                    if (expectedReserved >= q) {
                        model.release(q);
                        expectedReserved -= q;
                    }
                }
                case 3 -> {
                    if (expectedReserved >= q) {
                        model.consume(q);
                        expectedReserved -= q;
                        expectedHand -= q;
                    }
                }
                default -> fail("unexpected branch");
            }
            assertEquals(expectedHand, model.getOnHand(), "库存随机序列第" + i + "步实物库存不一致");
            assertEquals(expectedReserved, model.getReserved(), "库存随机序列第" + i + "步预占库存不一致");
            assertTrue(model.available() >= 0, "库存随机序列第" + i + "步可用库存为负");
        }
    }

    @Test
    void orderAggregateEnforcesLifecycleBoundariesAndItemLimits() {
        OrderAggregate o = order();
        assertEquals(2400, o.getTotalCent());
        assertAppError(ResponseCode.AUTH_FORBIDDEN, () -> o.requireBuyer("u2"));
        assertTrue(o.pay(NOW));
        assertFalse(o.pay(NOW.plusSeconds(60)));
        assertAppError(ResponseCode.ORDER_STATE_INVALID, o::cancel);
        assertFalse(o.expire(NOW.plusSeconds(901)));
        o.complete();
        assertEquals("COMPLETED", o.getStatus());
        assertAppError(ResponseCode.ORDER_STATE_INVALID, o::refund);

        OrderAggregate expired = order();
        assertAppError(ResponseCode.ORDER_EXPIRED, () -> expired.pay(NOW.plusSeconds(900)));
        assertTrue(expired.expire(NOW.plusSeconds(900)));
        assertFalse(expired.expire(NOW.plusSeconds(901)));
        assertAppError(ResponseCode.ORDER_STATE_INVALID, () -> expired.pay(NOW));

        OrderAggregate cancelled = order();
        assertTrue(cancelled.cancel());
        assertFalse(cancelled.cancel());

        OrderAggregate refunded = order();
        refunded.pay(NOW);
        refunded.refund();
        assertEquals("REFUNDED", refunded.getStatus());
        assertAppError(ResponseCode.ORDER_STATE_INVALID, refunded::complete);

        assertAppError(ResponseCode.ILLEGAL_PARAMETER, () ->
            new OrderAggregate(
                "o",
                "u",
                "m",
                "s",
                List.of(new OrderItemEntity("sku", "a", "s", 1, 1), new OrderItemEntity("sku", "a", "s", 1, 1)),
                "PENDING_PAYMENT",
                NOW,
                NOW
            )
        );
        assertAppError(ResponseCode.ILLEGAL_PARAMETER, () ->
            new OrderAggregate("o", "u", "m", "s", List.of(new OrderItemEntity("sku", "a", "s", 1, 100)), "PENDING_PAYMENT", NOW, NOW)
        );
    }

    @Test
    void pickupAggregateHashesCredentialsAndEnforcesExpiryAndReissue() {
        PickupAggregate f = pickup();
        assertAppError(ResponseCode.PICKUP_NOT_READY, () -> f.issue("long-token", NOW.plusSeconds(60)));
        f.prepare();
        f.ready();
        f.issue("long-random-test-token", NOW.plusSeconds(60));
        assertNotEquals("long-random-test-token", f.view().credentialHash());
        assertEquals(64, f.view().credentialHash().length());
        assertAppError(ResponseCode.PICKUP_INVALID, () -> f.verify("another", NOW));
        assertTrue(f.verify("long-random-test-token", NOW));
        assertFalse(f.verify("long-random-test-token", NOW.plusSeconds(120)));
        assertAppError(ResponseCode.PICKUP_STATE_INVALID, f::cancel);

        PickupAggregate changed = pickup();
        changed.ready();
        changed.issue("old-token", NOW.plusSeconds(60));
        changed.issue("new-token", NOW.plusSeconds(60));
        assertAppError(ResponseCode.PICKUP_INVALID, () -> changed.verify("old-token", NOW));
        assertAppError(ResponseCode.PICKUP_INVALID, () -> changed.verify("new-token", NOW.plusSeconds(60)));

        PickupAggregate cancel = pickup();
        cancel.ready();
        cancel.issue("token", NOW.plusSeconds(60));
        cancel.cancel();
        assertAppError(ResponseCode.PICKUP_NOT_READY, () -> cancel.verify("token", NOW));
    }

    @Test
    void proposalAggregateFingerprintsAndAppExceptionPreserveContracts() {
        List<ProposalItemVO> quotes = List.of(
            new ProposalItemVO("sku1", "m1", "笔", "黑色", 100, 1, 1, ""),
            new ProposalItemVO("sku2", "m1", "笔", "蓝色", 100, 1, 1, "")
        );
        ProposalVO pending = new ProposalVO("proposal", "u1", "chat", "PENDING", quotes, null, NOW.plusSeconds(600));
        ProposalAggregate a = new ProposalAggregate(pending);
        assertAppError(ResponseCode.AUTH_FORBIDDEN, () -> a.confirm("u2", List.of("sku1"), NOW));
        assertTrue(a.confirm("u1", List.of("sku1"), NOW));
        assertFalse(a.confirm("u1", List.of("sku1"), NOW.plusSeconds(900)));
        assertAppError(ResponseCode.REQUEST_CONFLICT, () -> a.confirm("u1", List.of("sku2"), NOW));
        assertAppError(ResponseCode.STATE_CONFLICT, () -> a.reject("u1"));

        ProposalAggregate b = new ProposalAggregate(new ProposalVO("expired", "u1", "chat", "PENDING", quotes, null, NOW));
        assertAppError(ResponseCode.PROPOSAL_EXPIRED, () -> b.confirm("u1", List.of("sku1"), NOW));

        ProposalAggregate c = new ProposalAggregate(pending);
        c.reject("u1");
        assertAppError(ResponseCode.STATE_CONFLICT, () -> c.confirm("u1", List.of("sku1"), NOW));

        assertNotEquals(Fingerprints.of("a", "bc"), Fingerprints.of("ab", "c"));
        assertEquals(Fingerprints.of("m", "sku", 2, 100), Fingerprints.of("m", "sku", 2, 100));

        Throwable cause = new IllegalStateException("private-system-error");
        AppException ex = new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "公开提示", cause);
        assertEquals("公开提示", ex.getMessage());
        assertSame(cause, ex.getCause());
    }
}
