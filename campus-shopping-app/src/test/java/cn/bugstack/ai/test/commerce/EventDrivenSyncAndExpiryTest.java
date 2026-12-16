package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import cn.bugstack.ai.cases.catalog.impl.CatalogCaseImpl;
import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.cases.trading.IOrderLifecycleCase;
import cn.bugstack.ai.domain.catalog.adapter.repository.IProductImageRepository;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductCreateCommandEntity;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductVectorStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.trigger.job.OrderExpiryJob;
import cn.bugstack.ai.trigger.job.VectorSyncCompensator;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.core.env.MapPropertySource;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.transaction.event.TransactionalEventListenerFactory;
import org.springframework.transaction.support.AbstractPlatformTransactionManager;
import org.springframework.transaction.support.DefaultTransactionStatus;
import org.springframework.transaction.support.TransactionTemplate;

/** 验证事件驱动增量商品向量同步、订单超时毒单指数退避与延时队列容错指标。 */
class EventDrivenSyncAndExpiryTest {

    private static ProductAggregate product(String id, String status) {
        return new ProductAggregate(
            id,
            "m-1",
            "s-1",
            "测试商品-" + id,
            "商品描述",
            "daily",
            "",
            status,
            0,
            List.of(new ProductSkuEntity("sku-active-" + id, "默认", 100, "ACTIVE", 0), new ProductSkuEntity("sku-off-" + id, "停售", 120, "INACTIVE", 0))
        );
    }

    private static IAiResourceRepository mockResources() {
        var resources = mock(IAiResourceRepository.class);
        when(resources.coordinateVectorSync(any())).thenAnswer(call -> {
            ((Runnable) call.getArgument(0)).run();
            return true;
        });
        when(resources.coordinateProductSync(any())).thenAnswer(call -> {
            ((Runnable) call.getArgument(0)).run();
            return true;
        });
        return resources;
    }

    private static byte[] unitVec4() {
        ByteBuffer buf = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
        buf.putFloat(1.0f).putFloat(0.0f).putFloat(0.0f).putFloat(0.0f);
        return buf.array();
    }

    private static ProductVectorStateVO pendingRow(String id, boolean active) {
        String text = "商品 测试商品-" + id;
        return new ProductVectorStateVO(
            id,
            "m-1",
            "daily",
            active,
            1L,
            0L,
            0L,
            VectorSyncModels.sha256Hex(text),
            "",
            text,
            "{\"minPriceCent\":100,\"attributes\":{}}",
            "",
            0,
            null,
            0.0d,
            active ? ProductVectorStateVO.STATUS_PENDING : ProductVectorStateVO.STATUS_PENDING_DELETE,
            "lease-1",
            null,
            0,
            null,
            "",
            null
        );
    }

    @Test
    void catalogCasePublishesEventsForAllMutationsAndNeverRollsBackOnEventFailure() {
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var merchants = mock(IMerchantService.class);
        var access = mock(IAccessService.class);
        var images = mock(IProductImageRepository.class);
        var publishedEvents = new ArrayList<ProductCatalogChangedEvent>();
        ApplicationEventPublisher publisher = event -> {
            if (event instanceof ProductCatalogChangedEvent changed) {
                publishedEvents.add(changed);
            }
        };

        var owner = new MerchantVO("m-1", null, "校园商店", "daily", "ACTIVE", "s-1", "一食堂店", "一食堂", "", "", "");
        var aggregate = product("p-100", "PUBLISHED");
        when(merchants.requireActiveForNewTrade("m-1")).thenReturn(owner);
        when(catalog.create(eq("m-1"), eq("s-1"), any())).thenReturn(aggregate);
        when(catalog.addSku("m-1", "p-100", "大份", 200)).thenReturn(aggregate);
        when(inventory.stocksForProductWrite(anyList())).thenReturn(
            List.of(new StockVO("m-1", "s-1", "sku-active-p-100", 10, 0, 0), new StockVO("m-1", "s-1", "sku-off-p-100", 0, 0, 0))
        );
        when(images.findAll("p-100")).thenReturn(List.of());
        when(images.findAllForUpdate("p-100")).thenReturn(List.of());

        var useCase = new CatalogCaseImpl(catalog, inventory, merchants, access, images, publisher);
        var createCmd = new ProductCreateCommandEntity("测试商品", "描述", "daily", "", List.of(new ProductSkuEntity("", "默认", 100, "ACTIVE", 0)));

        useCase.createProduct("u-1", "m-1", createCmd);
        useCase.addSkuToProduct("u-1", "m-1", "p-100", "大份", 200);
        useCase.changeSkuStatus("u-1", "m-1", "p-100", "sku-1", true, 1L);
        useCase.changeSkuPrice("u-1", "m-1", "p-100", "sku-1", 300L, 1L);
        useCase.editProduct("u-1", "m-1", "p-100", "新标题", "新描述", "daily", "", List.of(), 1L);
        useCase.setProductPublished("u-1", "m-1", "p-100", true);
        useCase.setProductPublished("u-1", "m-1", "p-100", false);
        useCase.forceUnpublishProduct("admin-1", "p-100");

        assertEquals(
            List.of(
                new ProductCatalogChangedEvent("p-100", "PRODUCT_CREATED"),
                new ProductCatalogChangedEvent("p-100", "SKU_CREATED"),
                new ProductCatalogChangedEvent("p-100", "SKU_STATUS_CHANGED"),
                new ProductCatalogChangedEvent("p-100", "SKU_PRICE_CHANGED"),
                new ProductCatalogChangedEvent("p-100", "PRODUCT_UPDATED"),
                new ProductCatalogChangedEvent("p-100", "PRODUCT_PUBLISHED"),
                new ProductCatalogChangedEvent("p-100", "PRODUCT_UNPUBLISHED"),
                new ProductCatalogChangedEvent("p-100", "PRODUCT_FORCE_UNPUBLISHED")
            ),
            publishedEvents
        );

        // 事件发布器异常不得向上抛出而导致商品主写事务回滚。
        ApplicationEventPublisher failingPublisher = event -> {
            throw new IllegalStateException("PRIVATE listener failure");
        };
        var resilientUseCase = new CatalogCaseImpl(catalog, inventory, merchants, access, images, failingPublisher);
        assertDoesNotThrow(() -> resilientUseCase.setProductPublished("u-1", "m-1", "p-100", true));
    }

    @Test
    void transactionalEventListenerEnqueuesOnlyAfterCommitAndIgnoresRollback() throws Exception {
        var method = VectorSyncCompensator.class.getMethod("onProductCatalogChanged", ProductCatalogChangedEvent.class);
        var listener = method.getAnnotation(TransactionalEventListener.class);
        assertNotNull(listener);
        assertEquals(TransactionPhase.AFTER_COMMIT, listener.phase());
        assertTrue(listener.fallbackExecution());

        var vectorSync = mock(IVectorSyncRepository.class);
        var ai = mock(IAiEnginePort.class);
        var txManager = new InMemoryTransactionManager();

        try (var context = new AnnotationConfigApplicationContext()) {
            context
                .getEnvironment()
                .getPropertySources()
                .addFirst(new MapPropertySource("test", Map.of("campus.ai.vector.sync-enabled", "true", "campus.jobs.enabled", "false")));
            context.register(TransactionalEventListenerFactory.class);
            context.registerBean(IVectorSyncRepository.class, () -> vectorSync);
            context.registerBean(IAiEnginePort.class, () -> ai);
            context.registerBean(IAiResourceRepository.class, EventDrivenSyncAndExpiryTest::mockResources);
            context.registerBean(VectorSyncCompensator.class, () -> new VectorSyncCompensator(vectorSync, ai));
            context.refresh();

            var comp = context.getBean(VectorSyncCompensator.class);
            var txTemplate = new TransactionTemplate(txManager);

            // 1. 回滚事务绝不触发提交后补偿唤醒或即时驱逐。
            txTemplate.executeWithoutResult(status -> {
                context.publishEvent(new ProductCatalogChangedEvent("p-rollback", "PRODUCT_CREATED"));
                context.publishEvent(new VectorSyncModels.ProductVectorInvalidationEvent(List.of(new VectorSyncModels.ProductDeleteItem("p-rollback", 1L))));
                assertEquals(0L, comp.afterCommitTriggers());
                status.setRollbackOnly();
            });
            assertEquals(0L, comp.afterCommitTriggers());
            verify(ai, never()).invalidateProductVectors(anyList());

            // 2. 提交事务期间尚未提交前不触发，提交完成后才触发唤醒与即时驱逐。
            txTemplate.executeWithoutResult(status -> {
                context.publishEvent(new ProductCatalogChangedEvent("p-commit", "PRODUCT_PUBLISHED"));
                context.publishEvent(new VectorSyncModels.ProductVectorInvalidationEvent(List.of(new VectorSyncModels.ProductDeleteItem("p-unpub", 2L))));
                assertEquals(0L, comp.afterCommitTriggers());
            });
            assertEquals(1L, comp.afterCommitTriggers());
            assertTrue(comp.hasPendingWakeup());
            verify(ai).invalidateProductVectors(argThat(items -> items.size() == 1 && "p-unpub".equals(items.get(0).productId())));
        }
    }

    @Test
    void compensatorSyncsActiveProductsAndInvalidatesPendingDeleteProducts() {
        var vectorSync = mock(IVectorSyncRepository.class);
        var ai = mock(IAiEnginePort.class);
        var comp = new VectorSyncCompensator(vectorSync, ai);
        comp.setJitterEnabled(false);

        comp.onProductCatalogChanged(new ProductCatalogChangedEvent("p-live", "PRODUCT_PUBLISHED"));
        comp.onProductCatalogChanged(new ProductCatalogChangedEvent(" ", "IGNORED"));
        comp.onProductCatalogChanged(null);
        assertEquals(1L, comp.afterCommitTriggers());

        ProductVectorStateVO live = pendingRow("p-live", true);
        ProductVectorStateVO stale = pendingRow("p-stale", false);
        byte[] vec = unitVec4();

        when(vectorSync.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(List.of(live, stale))
            .thenReturn(List.of());
        when(ai.embedVectors(eq("passage"), anyList())).thenReturn(
            new VectorSyncModels.EmbedBatchResult(
                "emb@4d",
                4,
                List.of(new VectorSyncModels.EmbeddedVector("p-live", 1L, live.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
            )
        );
        when(
            vectorSync.completeProductVectorCas(
                anyString(),
                anyLong(),
                anyString(),
                anyString(),
                anyString(),
                anyInt(),
                any(),
                anyDouble(),
                anyBoolean(),
                anyString()
            )
        ).thenReturn(true);
        when(vectorSync.completeProductDeleteCas(eq("p-stale"), eq(1L), anyString(), eq(false))).thenReturn(true);

        assertTrue(comp.compensateOnce());
        verify(ai).embedVectors(eq("passage"), argThat(items -> items.size() == 1 && "p-live".equals(items.get(0).id())));
        verify(ai).invalidateProductVectors(argThat(items -> items.size() == 1 && "p-stale".equals(items.get(0).productId())));
        assertEquals(1L, comp.syncedProducts());
        assertEquals(1L, comp.deletedProducts());
        assertEquals(0L, comp.failures());
        assertNotNull(comp.lastSuccess());
        assertNull(comp.lastFailure());
    }

    @Test
    void compensatorFailureNeverUpdatesLastSuccessNeverLeaksSecretsAndUsesExponentialBackoff() {
        var vectorSync = mock(IVectorSyncRepository.class);
        var ai = mock(IAiEnginePort.class);
        var comp = new VectorSyncCompensator(vectorSync, ai);
        comp.setJitterEnabled(false);

        ProductVectorStateVO failRow = pendingRow("p-fail", true);
        when(vectorSync.claimDueProductVectors(anyInt(), anyString(), anyInt())).thenReturn(List.of(failRow));
        when(ai.embedVectors(eq("passage"), anyList())).thenThrow(new IllegalStateException("PRIVATE secret_token=abc"));

        var logger = (Logger) LoggerFactory.getLogger(VectorSyncCompensator.class);
        var capture = new ListAppender<ILoggingEvent>();
        capture.start();
        logger.addAppender(capture);
        try {
            for (int attempt = 1; attempt <= 3; attempt++) {
                assertFalse(comp.compensateOnce());
                assertNull(comp.lastSuccess());
                assertNotNull(comp.lastFailure());
                assertEquals(attempt, comp.failures());
                assertEquals(0L, comp.syncedProducts());
            }
            assertEquals(5, comp.computeBackoffSeconds(0));
            assertEquals(10, comp.computeBackoffSeconds(1));
            assertEquals(20, comp.computeBackoffSeconds(2));
            assertEquals(300, comp.computeBackoffSeconds(10));

            for (var event : capture.list) {
                assertNull(event.getThrowableProxy());
                assertFalse(event.getFormattedMessage().contains("PRIVATE"));
                assertFalse(event.getFormattedMessage().contains("secret_token"));
            }
        } finally {
            logger.detachAppender(capture);
            capture.stop();
        }

        // 恢复后补偿成功才更新 lastSuccess 并清空 lastFailure。
        reset(ai, vectorSync);
        ProductVectorStateVO okRow = pendingRow("p-ok", true);
        byte[] vec = unitVec4();
        when(vectorSync.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(List.of(okRow))
            .thenReturn(List.of());
        when(ai.embedVectors(eq("passage"), anyList())).thenReturn(
            new VectorSyncModels.EmbedBatchResult(
                "emb@4d",
                4,
                List.of(new VectorSyncModels.EmbeddedVector("p-ok", 1L, okRow.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
            )
        );
        when(
            vectorSync.completeProductVectorCas(
                anyString(),
                anyLong(),
                anyString(),
                anyString(),
                anyString(),
                anyInt(),
                any(),
                anyDouble(),
                anyBoolean(),
                anyString()
            )
        ).thenReturn(true);

        assertTrue(comp.compensateOnce());
        assertNotNull(comp.lastSuccess());
        assertNull(comp.lastFailure());
        assertEquals(1L, comp.syncedProducts());
    }

    @Test
    void orderExpiryJobPoisonBackoffProtectsHealthyOrdersAndHonorsExponentialCooldown() {
        var trading = mock(IOrderQueryService.class);
        var lifecycle = mock(IOrderLifecycleCase.class);
        var clock = new MutableClock(Instant.parse("2026-12-06T10:00:00Z"));
        var job = new OrderExpiryJob();
        ReflectionTestUtils.setField(job, "trading", trading);
        ReflectionTestUtils.setField(job, "lifecycle", lifecycle);
        ReflectionTestUtils.setField(job, "clock", clock);

        Set<String> closed = new HashSet<>();
        List<String> allOverdue = new ArrayList<>();
        allOverdue.add("o000-poison");
        allOverdue.add("o001-healthy");
        AtomicInteger healthySeq = new AtomicInteger(1);

        when(trading.expiredAfter(anyString(), eq(100))).thenAnswer(call -> {
            String after = call.getArgument(0);
            return allOverdue
                .stream()
                .filter(id -> id.compareTo(after) > 0 && !closed.contains(id))
                .limit(100)
                .toList();
        });
        AtomicReference<Boolean> poisonShouldFail = new AtomicReference<>(true);
        doAnswer(call -> {
            String id = call.getArgument(0);
            if ("o000-poison".equals(id) && poisonShouldFail.get()) {
                throw new IllegalStateException("PRIVATE corrupted order payload");
            }
            closed.add(id);
            return null;
        })
            .when(lifecycle)
            .expire(anyString());

        var logger = (Logger) LoggerFactory.getLogger(OrderExpiryJob.class);
        var capture = new ListAppender<ILoggingEvent>();
        capture.start();
        logger.addAppender(capture);
        try {
            // t=0s: 毒单第 1 次失败（单次偶发宽容，不立即长冷却），健康单 o001 正常关单。
            job.closeExpired();
            assertEquals(1, job.failures());
            assertEquals(1, job.expiredCount());
            assertEquals(0, job.skippedBackoffCount());
            assertTrue(job.lastScanDurationMs() >= 0);

            // t=15s: 毒单第 2 次连续失败 -> 进入 30s 冷却（至 t=45s）；新健康单 o002 不受阻塞。
            clock.advanceSeconds(15);
            allOverdue.add(String.format("o%03d-healthy", healthySeq.incrementAndGet()));
            job.closeExpired();
            assertEquals(2, job.failures());
            assertEquals(2, job.expiredCount());
            assertEquals(0, job.skippedBackoffCount());

            // t=30s: 仍在 30s 冷却期内 -> 毒单被跳过不产生 WARN 刷屏，新健康单 o003 正常关单。
            clock.advanceSeconds(15);
            allOverdue.add(String.format("o%03d-healthy", healthySeq.incrementAndGet()));
            job.closeExpired();
            assertEquals(2, job.failures());
            assertEquals(3, job.expiredCount());
            assertEquals(1, job.skippedBackoffCount());

            // t=44s: 仍未到期 -> 继续跳过。
            clock.advanceSeconds(14);
            job.closeExpired();
            assertEquals(2, job.failures());
            assertEquals(2, job.skippedBackoffCount());

            // t=45s: 30s 冷却结束 -> 重试失败 #3 -> 60s 冷却（至 t=105s）。
            clock.advanceSeconds(1);
            job.closeExpired();
            assertEquals(3, job.failures());

            // t=104s: 仍在 60s 冷却期内 -> 跳过。
            clock.advanceSeconds(59);
            job.closeExpired();
            assertEquals(3, job.failures());
            assertEquals(3, job.skippedBackoffCount());

            // t=105s: 60s 冷却结束 -> 重试失败 #4 -> 120s 冷却（至 t=225s）。
            clock.advanceSeconds(1);
            job.closeExpired();
            assertEquals(4, job.failures());

            // t=225s: 120s 冷却结束 -> 重试失败 #5 -> 240s 冷却（至 t=465s）。
            clock.advanceSeconds(120);
            job.closeExpired();
            assertEquals(5, job.failures());

            // t=465s: 240s 冷却结束 -> 重试失败 #6 -> 封顶 300s 冷却（至 t=765s）。
            clock.advanceSeconds(240);
            job.closeExpired();
            assertEquals(6, job.failures());

            // t=764s: 仍在 300s 上限冷却期内 -> 跳过。
            clock.advanceSeconds(299);
            job.closeExpired();
            assertEquals(6, job.failures());
            assertEquals(4, job.skippedBackoffCount());

            // t=765s: 毒单修复 -> 重试成功关单，退避状态自动清除。
            clock.advanceSeconds(1);
            poisonShouldFail.set(false);
            job.closeExpired();
            assertTrue(closed.contains("o000-poison"));
            assertEquals(4, job.expiredCount());
            assertEquals(0, job.backoffTrackedCount());

            long warnCount = capture.list
                .stream()
                .filter(e -> e.getLevel().isGreaterOrEqual(Level.WARN))
                .count();
            assertEquals(6, warnCount);
            for (var event : capture.list) {
                assertNull(event.getThrowableProxy());
                assertFalse(event.getFormattedMessage().contains("PRIVATE"));
            }
        } finally {
            logger.detachAppender(capture);
            capture.stop();
        }
    }

    @Test
    void orderExpiryJobCapsBackoffMemoryAt512EntriesWithoutThrashingAndPrunesResolvedOrders() {
        var trading = mock(IOrderQueryService.class);
        var lifecycle = mock(IOrderLifecycleCase.class);
        var clock = new MutableClock(Instant.parse("2026-12-06T12:00:00Z"));
        var job = new OrderExpiryJob();
        ReflectionTestUtils.setField(job, "trading", trading);
        ReflectionTestUtils.setField(job, "lifecycle", lifecycle);
        ReflectionTestUtils.setField(job, "clock", clock);

        List<String> failingOrders = new ArrayList<>(
            java.util.stream.IntStream.range(0, 600)
                .mapToObj(i -> String.format("p%05d", i))
                .toList()
        );
        when(trading.expiredAfter(anyString(), eq(100))).thenAnswer(call -> {
            String after = call.getArgument(0);
            return failingOrders
                .stream()
                .filter(id -> id.compareTo(after) > 0)
                .limit(100)
                .toList();
        });
        doThrow(new IllegalStateException("controlled poison")).when(lifecycle).expire(anyString());

        // 第 1 轮：600 笔毒单同时失败，表容量严格封顶 512 且不误清当轮记录。
        job.closeExpired();
        assertEquals(600, job.failures());
        assertEquals(512, job.backoffTrackedCount());

        // 第 2 轮（+15s）：已追踪的 512 笔毒单全部推进到连续失败 2 次并进入 30s 退避。
        clock.advanceSeconds(15);
        job.closeExpired();
        assertEquals(1200, job.failures());
        assertEquals(512, job.backoffTrackedCount());

        // 第 3 轮（+15s，仍在 30s 冷却期内）：512 笔毒单全部跳过，仅剩余 88 笔触发尝试，杜绝缓存抖动活锁。
        clock.advanceSeconds(15);
        job.closeExpired();
        assertEquals(512, job.skippedBackoffCount());
        assertEquals(1288, job.failures());
        assertEquals(512, job.backoffTrackedCount());

        // 所有毒单经外部支付/取消消失后，下一次完整扫描结束立即回收退避表，不留幽灵项。
        failingOrders.clear();
        clock.advanceSeconds(15);
        job.closeExpired();
        assertEquals(0, job.backoffTrackedCount());
    }

    /** 最小内存事务管理器，仅用于验证 Spring @TransactionalEventListener(AFTER_COMMIT) 提交/回滚语义。 */
    private static final class InMemoryTransactionManager extends AbstractPlatformTransactionManager {

        @Override
        protected Object doGetTransaction() {
            return new Object();
        }

        @Override
        protected void doBegin(Object transaction, TransactionDefinition definition) {}

        @Override
        protected void doCommit(DefaultTransactionStatus status) {}

        @Override
        protected void doRollback(DefaultTransactionStatus status) {}
    }

    /** 可控测试时钟，避免退避时间测试依赖真实线程休眠。 */
    private static final class MutableClock extends Clock {

        private Instant current;

        private MutableClock(Instant initial) {
            this.current = initial;
        }

        void advanceSeconds(long seconds) {
            this.current = this.current.plusSeconds(seconds);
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
            return current;
        }
    }
}
