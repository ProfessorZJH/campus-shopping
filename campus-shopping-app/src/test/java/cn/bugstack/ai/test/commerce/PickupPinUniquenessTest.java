package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.cases.trading.impl.OrderLifecycleCaseImpl;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.fulfillment.adapter.repository.IFulfillmentRepository;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupStatusEnumVO;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupTokenVO;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.domain.fulfillment.service.impl.FulfillmentServiceImpl;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.service.IAfterSaleService;
import cn.bugstack.ai.domain.trading.service.IOrderEventService;
import cn.bugstack.ai.domain.trading.service.IOrderService;
import cn.bugstack.ai.infrastructure.adapter.repository.FulfillmentRepository;
import cn.bugstack.ai.infrastructure.dao.IFulfillmentDao;
import cn.bugstack.ai.infrastructure.dao.po.PickupPO;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * CR-06 自提 6 位核销码有效期内唯一性保障测试套件：
 * 1. 强制复现 6 位短码碰撞（含预检命中与并发唯一索引 DuplicateKeyException），验证重试分配不冲突短码；
 * 2. 8 次重抽全部碰撞时抛出 STATE_CONFLICT 失败关闭，绝不静默覆盖既有订单；
 * 3. 核销（COMPLETED）与取消（CANCELED）强制将 activePinHash 置 NULL，允许后续订单安全复用且零跨买家错核销；
 * 4. 过期凭证不可查不可核销，多行异常返回时仓储层抛出 STATE_CONFLICT；
 * 5. quickVerifyPickup 废除提交前提前消费 Redis PIN，改由 DB 唯一索引定位并在 afterCommit 清理缓存；
 * 6. H2 MySQL 模式真实执行 UNIQUE KEY uk_pickup_merchant_active_pin 约束验证 NULL 释放与非空防冲突。
 */
class PickupPinUniquenessTest {

    private static final Instant BASE_NOW = Instant.parse("2026-12-07T09:00:00Z");

    @Test
    void collisionRetriesAndAssignsDistinctPinAcrossPrecheckAndConcurrentDuplicateKey() {
        MutableClock clock = new MutableClock(BASE_NOW);
        UniquePinInMemoryRepository repo = new UniquePinInMemoryRepository();
        Deque<Integer> pins = new ArrayDeque<>(List.of(123456, 123456, 123456, 654321));
        FulfillmentServiceImpl service = new FulfillmentServiceImpl(repo, clock, pins::removeFirst);

        service.create("ord-1", "m-1", "s-1", "buyer-1", "A-001");
        service.markReady("ord-1");
        PickupTokenVO first = service.issue("ord-1");
        assertEquals("123456", first.pinCode());
        assertEquals(Fingerprints.sha256("123456"), repo.pickup("ord-1", false).activePinHash());

        // 订单 2 前两次抽取均与订单 1 碰撞（123456），重试后分配不冲突的新短码 654321，且绝不覆盖订单 1。
        service.create("ord-2", "m-1", "s-1", "buyer-2", "A-002");
        service.markReady("ord-2");
        PickupTokenVO second = service.issue("ord-2");
        assertEquals("654321", second.pinCode());
        assertNotEquals(first.pinCode(), second.pinCode());
        assertEquals("ord-1", service.findReadyByMerchantAndPin("m-1", "123456").orderId());
        assertEquals("ord-2", service.findReadyByMerchantAndPin("m-1", "654321").orderId());

        // 模拟高并发窗口：existsActivePin 瞬时漏过但底层唯一索引在 save 时抛出 DuplicateKeyException，同样触发自动重抽成功。
        repo.bypassPrecheck.set(true);
        Deque<Integer> racePins = new ArrayDeque<>(List.of(123456, 654321, 789012));
        FulfillmentServiceImpl raceService = new FulfillmentServiceImpl(repo, clock, racePins::removeFirst);
        raceService.create("ord-3", "m-1", "s-1", "buyer-3", "A-003");
        raceService.markReady("ord-3");
        PickupTokenVO third = raceService.issue("ord-3");
        assertEquals("789012", third.pinCode());
        assertEquals("ord-3", raceService.findReadyByMerchantAndPin("m-1", "789012").orderId());
    }

    @Test
    void exhaustingEightCollisionsFailsClosedWithStateConflictWithoutOverwritingExistingOrder() {
        MutableClock clock = new MutableClock(BASE_NOW);
        UniquePinInMemoryRepository repo = new UniquePinInMemoryRepository();
        AtomicInteger drawCount = new AtomicInteger();
        FulfillmentServiceImpl service = new FulfillmentServiceImpl(repo, clock, () -> {
            drawCount.incrementAndGet();
            return 555666;
        });

        service.create("ord-a", "m-1", "s-1", "buyer-a", "A-010");
        service.markReady("ord-a");
        PickupTokenVO issuedA = service.issue("ord-a");
        assertEquals("555666", issuedA.pinCode());

        // 订单 B 连续 8 次均抽到 555666，必须抛出 STATE_CONFLICT 失败关闭且保持订单 A 不受任何影响。
        drawCount.set(0);
        service.create("ord-b", "m-1", "s-1", "buyer-b", "A-011");
        service.markReady("ord-b");
        AppException conflict = assertThrows(AppException.class, () -> service.issue("ord-b"));
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), conflict.getCode());
        assertEquals(8, drawCount.get(), "短码碰撞重试上限应严格为 8 次");
        assertEquals("ord-a", service.findReadyByMerchantAndPin("m-1", "555666").orderId());
        assertNull(repo.pickup("ord-b", false).activePinHash(), "失败关闭后冲突订单不得占用活跃短码槽位");

        // 同时验证并发唯一索引冲突连续 8 次同样抛出 STATE_CONFLICT。
        repo.bypassPrecheck.set(true);
        drawCount.set(0);
        AppException dbConflict = assertThrows(AppException.class, () -> service.issue("ord-b"));
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), dbConflict.getCode());
        assertEquals(8, drawCount.get());
    }

    @Test
    void verifyAndCancelClearActivePinHashAllowSafeReuseAndBlockExpiredOrCrossMerchantMisverification() {
        MutableClock clock = new MutableClock(BASE_NOW);
        UniquePinInMemoryRepository repo = new UniquePinInMemoryRepository();
        FulfillmentServiceImpl service = new FulfillmentServiceImpl(repo, clock, () -> 888999);

        // 1. 订单 1 签发 888999，核销完成后 activePinHash 强制置 NULL，订单 2 可安全复用同一短码。
        service.create("ord-1", "m-1", "s-1", "buyer-1", "A-101");
        service.markReady("ord-1");
        PickupTokenVO tok1 = service.issue("ord-1");
        assertEquals("888999", tok1.pinCode());
        assertNotNull(repo.pickup("ord-1", false).activePinHash());

        assertTrue(service.verify("ord-1", "888999", "clerk-1"));
        PickupVO completed = repo.pickup("ord-1", false);
        assertEquals(PickupStatusEnumVO.COMPLETED.getCode(), completed.status());
        assertNull(completed.activePinHash(), "核销进入终态后必须置空 activePinHash 释放复用");
        assertNotNull(completed.pinHash(), "历史 pinHash 摘要应保留用于审计与幂等校验");
        assertNull(service.findReadyByMerchantAndPin("m-1", "888999"));

        service.create("ord-2", "m-1", "s-1", "buyer-2", "A-102");
        service.markReady("ord-2");
        PickupTokenVO tok2 = service.issue("ord-2");
        assertEquals("888999", tok2.pinCode());
        assertEquals("ord-2", service.findReadyByMerchantAndPin("m-1", "888999").orderId());

        // 2. 订单 2 取消后 activePinHash 置 NULL，订单 3 可再次安全复用同一短码且不会错核销到买家 1/2。
        service.cancel("ord-2");
        PickupVO canceled = repo.pickup("ord-2", false);
        assertEquals(PickupStatusEnumVO.CANCELED.getCode(), canceled.status());
        assertNull(canceled.activePinHash(), "取消进入终态后必须置空 activePinHash 释放复用");

        service.create("ord-3", "m-1", "s-1", "buyer-3", "A-103");
        service.markReady("ord-3");
        PickupTokenVO tok3 = service.issue("ord-3");
        assertEquals("888999", tok3.pinCode());
        PickupVO matched3 = service.findReadyByMerchantAndPin("m-1", "888999");
        assertNotNull(matched3);
        assertEquals("ord-3", matched3.orderId());
        assertEquals("buyer-3", matched3.buyerId());

        // 3. 不同商户独立命名空间：m-2 可同时使用 888999 且互不串单。
        service.create("ord-m2", "m-2", "s-2", "buyer-m2", "B-001");
        service.markReady("ord-m2");
        service.issue("ord-m2");
        assertEquals("ord-3", service.findReadyByMerchantAndPin("m-1", "888999").orderId());
        assertEquals("ord-m2", service.findReadyByMerchantAndPin("m-2", "888999").orderId());

        // 4. 超过有效期后，findReadyByMerchantAndPin 返回 null 且核销被拒绝（PICKUP_INVALID）。
        clock.advance(Duration.ofSeconds(1201));
        assertNull(service.findReadyByMerchantAndPin("m-1", "888999"), "过期核销码绝不能被定位");
        AppException expired = assertThrows(AppException.class, () -> service.verify("ord-3", "888999", "clerk-1"));
        assertEquals(ResponseCode.PICKUP_INVALID.getCode(), expired.getCode());
    }

    @Test
    void repositoryFailsClosedWithStateConflictWhenDaoReturnsMoreThanOneActiveRow() {
        IFulfillmentDao dao = mock(IFulfillmentDao.class);
        FulfillmentRepository repository = new FulfillmentRepository();
        ReflectionTestUtils.setField(repository, "dao", dao);

        String hash = Fingerprints.sha256("123456");
        PickupPO row1 = PickupPO.builder()
            .id("pk-1")
            .orderId("ord-1")
            .merchantId("m-1")
            .storeId("s-1")
            .buyerId("buyer-1")
            .status("READY")
            .pinHash(hash)
            .activePinHash(hash)
            .expiresAt(BASE_NOW.plusSeconds(600))
            .build();
        PickupPO row2 = PickupPO.builder()
            .id("pk-2")
            .orderId("ord-2")
            .merchantId("m-1")
            .storeId("s-1")
            .buyerId("buyer-2")
            .status("READY")
            .pinHash(hash)
            .activePinHash(hash)
            .expiresAt(BASE_NOW.plusSeconds(600))
            .build();

        when(dao.findReadyByMerchantAndPinHash("m-1", hash, BASE_NOW)).thenReturn(List.of(row1, row2));
        AppException err = assertThrows(AppException.class, () -> repository.findReadyByMerchantAndPinHash("m-1", hash, BASE_NOW));
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), err.getCode());
    }

    @Test
    void quickVerifyUsesDbAuthoritativeLookupAndEvictsRedisPinOnlyAfterTransactionCommit() {
        MutableClock clock = new MutableClock(BASE_NOW);
        UniquePinInMemoryRepository repo = new UniquePinInMemoryRepository();
        FulfillmentServiceImpl fulfillment = new FulfillmentServiceImpl(repo, clock, () -> 246810);

        fulfillment.create("ord-qv-1", "m-1", "s-1", "buyer-1", "A-201");
        fulfillment.markReady("ord-qv-1");
        PickupTokenVO issued = fulfillment.issue("ord-qv-1");

        IOrderService trading = mock(IOrderService.class);
        IAfterSaleService afterSales = mock(IAfterSaleService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IAccessService access = mock(IAccessService.class);
        IOrderEventService events = mock(IOrderEventService.class);
        IOrderQueryCase query = mock(IOrderQueryCase.class);
        ICampusRedisPort redisHub = mock(ICampusRedisPort.class);

        OrderAggregate paidOrder = new OrderAggregate(
            "ord-qv-1",
            "buyer-1",
            "m-1",
            "s-1",
            List.of(new OrderItemEntity("sku-1", "拿铁", "热", 1500L, 1)),
            "PAID",
            BASE_NOW.plusSeconds(1800),
            BASE_NOW
        );
        when(trading.orderForUpdate("ord-qv-1")).thenReturn(paidOrder);
        OrderReadModel view = mock(OrderReadModel.class);
        when(query.view(any(OrderAggregate.class))).thenReturn(view);

        OrderLifecycleCaseImpl lifecycle = new OrderLifecycleCaseImpl(
            trading,
            events,
            afterSales,
            fulfillment,
            inventory,
            access,
            mock(IUserAccountService.class),
            mock(IMerchantService.class),
            query,
            clock
        );
        ReflectionTestUtils.setField(lifecycle, "redisHub", redisHub);

        // 1. 核销中途因存在待审核退款失败时：绝不提前消费 Redis PIN，且仍保留防爆破检查。
        doThrow(new AppException(ResponseCode.STATE_CONFLICT)).when(afterSales).requirePickupAllowed("ord-qv-1");
        TransactionSynchronizationManager.initSynchronization();
        try {
            AppException blocked = assertThrows(AppException.class, () -> lifecycle.quickVerifyPickup("clerk-1", "m-1", issued.pinCode()));
            assertEquals(ResponseCode.STATE_CONFLICT.getCode(), blocked.getCode());
            verify(redisHub).checkPinBruteForce("m-1", "clerk-1");
            verify(redisHub, never()).peekOrConsumePickupPin(anyString(), anyString(), anyBoolean());
        } finally {
            TransactionSynchronizationManager.clearSynchronization();
        }

        // 2. 核销正常执行时：提交前绝不消费 Redis PIN；触发 afterCommit 后才精确清理一次 Redis PIN 缓存。
        reset(afterSales, redisHub);
        TransactionSynchronizationManager.initSynchronization();
        try {
            OrderReadModel result = lifecycle.quickVerifyPickup("clerk-1", "m-1", issued.pinCode());
            assertSame(view, result);
            verify(redisHub).checkPinBruteForce("m-1", "clerk-1");
            verify(redisHub, never()).peekOrConsumePickupPin(anyString(), anyString(), anyBoolean());

            List<TransactionSynchronization> syncs = TransactionSynchronizationManager.getSynchronizations();
            assertFalse(syncs.isEmpty(), "核销成功后应注册 afterCommit 同步回调清理 Redis PIN 缓存");
            for (TransactionSynchronization sync : syncs) {
                sync.afterCommit();
            }
            verify(redisHub, times(1)).peekOrConsumePickupPin("m-1", issued.pinCode(), true);
        } finally {
            TransactionSynchronizationManager.clearSynchronization();
        }
    }

    @Test
    void h2MysqlModeUniqueIndexEnforcesSingleActivePinPerMerchantAndAllowsMultipleNulls() throws Exception {
        DriverManagerDataSource ds = new DriverManagerDataSource("jdbc:h2:mem:pickup_pin_" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1", "sa", "");
        String hashA = Fingerprints.sha256("111222");
        try (Connection conn = ds.getConnection(); Statement stmt = conn.createStatement()) {
            stmt.execute(
                "CREATE TABLE ful_pickup_task (" +
                    "id VARCHAR(36) PRIMARY KEY, order_id VARCHAR(36) NOT NULL, merchant_id VARCHAR(36) NOT NULL, " +
                    "store_id VARCHAR(36) NOT NULL, buyer_id VARCHAR(36) NOT NULL, status VARCHAR(16) NOT NULL, " +
                    "credential_hash CHAR(64), expires_at DATETIME(3), pickup_code VARCHAR(16) NOT NULL DEFAULT '', " +
                    "pin_hash CHAR(64) NULL, active_pin_hash CHAR(64) NULL, " +
                    "CONSTRAINT uk_pickup_order UNIQUE (order_id), " +
                    "CONSTRAINT uk_pickup_merchant_active_pin UNIQUE (merchant_id, active_pin_hash))"
            );

            try (
                PreparedStatement ins = conn.prepareStatement(
                    "INSERT INTO ful_pickup_task(id,order_id,merchant_id,store_id,buyer_id,status,pin_hash,active_pin_hash) VALUES(?,?,?,?,?,?,?,?)"
                )
            ) {
                // 同商户首单 READY 占用 active_pin_hash
                insertRow(ins, "pk-1", "ord-1", "m-1", "s-1", "buyer-1", "READY", hashA, hashA);
                // 同商户另一单尝试占用相同 active_pin_hash 必须触发唯一索引违约
                assertThrows(SQLException.class, () -> insertRow(ins, "pk-2", "ord-2", "m-1", "s-1", "buyer-2", "READY", hashA, hashA));
                // 不同商户占用相同 active_pin_hash 允许通过
                assertDoesNotThrow(() -> insertRow(ins, "pk-3", "ord-3", "m-2", "s-2", "buyer-3", "READY", hashA, hashA));
                // 同商户多条终态（COMPLETED / CANCELED）行 active_pin_hash=NULL 互不冲突
                assertDoesNotThrow(() -> insertRow(ins, "pk-4", "ord-4", "m-1", "s-1", "buyer-4", "COMPLETED", hashA, null));
                assertDoesNotThrow(() -> insertRow(ins, "pk-5", "ord-5", "m-1", "s-1", "buyer-5", "CANCELED", hashA, null));
            }
        }
    }

    private static void insertRow(
        PreparedStatement ins,
        String id,
        String orderId,
        String merchantId,
        String storeId,
        String buyerId,
        String status,
        String pinHash,
        String activePinHash
    ) throws SQLException {
        ins.setString(1, id);
        ins.setString(2, orderId);
        ins.setString(3, merchantId);
        ins.setString(4, storeId);
        ins.setString(5, buyerId);
        ins.setString(6, status);
        ins.setString(7, pinHash);
        ins.setString(8, activePinHash);
        ins.executeUpdate();
    }

    private static final class UniquePinInMemoryRepository implements IFulfillmentRepository {

        private final Map<String, PickupVO> byOrder = new LinkedHashMap<>();
        final AtomicBoolean bypassPrecheck = new AtomicBoolean(false);

        @Override
        public PickupVO pickup(String order, boolean lock) {
            return byOrder.get(order);
        }

        @Override
        public List<PickupVO> pickupsByOrders(List<String> orders) {
            return orders
                .stream()
                .map(byOrder::get)
                .filter(v -> v != null)
                .toList();
        }

        @Override
        public void insert(PickupVO task) {
            assertUniqueActivePin(task);
            byOrder.put(task.orderId(), task);
        }

        @Override
        public void save(PickupVO task) {
            if (!byOrder.containsKey(task.orderId())) {
                throw new AppException(ResponseCode.NOT_FOUND);
            }
            assertUniqueActivePin(task);
            byOrder.put(task.orderId(), task);
        }

        @Override
        public void verify(String pickup, String actor) {}

        @Override
        public List<PickupVO> list(String merchant, String status, int offset, int size) {
            return List.of();
        }

        @Override
        public PickupVO findReadyByMerchantAndPinHash(String merchantId, String pinHash, Instant now) {
            List<PickupVO> matches = byOrder
                .values()
                .stream()
                .filter(
                    p ->
                        merchantId.equals(p.merchantId()) &&
                        pinHash.equals(p.activePinHash()) &&
                        PickupStatusEnumVO.READY.getCode().equals(p.status()) &&
                        (p.expiresAt() == null || now.isBefore(p.expiresAt()))
                )
                .toList();
            if (matches.isEmpty()) return null;
            if (matches.size() > 1) throw new AppException(ResponseCode.STATE_CONFLICT);
            return matches.get(0);
        }

        @Override
        public boolean existsActivePin(String merchantId, String activePinHash, String excludeOrderId) {
            if (bypassPrecheck.get()) {
                return false;
            }
            return byOrder
                .values()
                .stream()
                .anyMatch(p -> merchantId.equals(p.merchantId()) && activePinHash.equals(p.activePinHash()) && !p.orderId().equals(excludeOrderId));
        }

        private void assertUniqueActivePin(PickupVO candidate) {
            if (candidate.activePinHash() == null) return;
            boolean duplicated = byOrder
                .values()
                .stream()
                .anyMatch(
                    existing ->
                        existing.merchantId().equals(candidate.merchantId()) &&
                        candidate.activePinHash().equals(existing.activePinHash()) &&
                        !existing.orderId().equals(candidate.orderId())
                );
            if (duplicated) {
                throw new DuplicateKeyException("Duplicate entry for uk_pickup_merchant_active_pin");
            }
        }
    }

    private static final class MutableClock extends Clock {

        private final AtomicReference<Instant> current;

        private MutableClock(Instant initial) {
            this.current = new AtomicReference<>(initial);
        }

        void advance(Duration delta) {
            current.updateAndGet(now -> now.plus(delta));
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
}
