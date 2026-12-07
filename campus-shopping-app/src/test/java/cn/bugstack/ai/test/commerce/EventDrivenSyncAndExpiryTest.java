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
import cn.bugstack.ai.domain.trading.service.IOrderExpiryHandler;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.infrastructure.redis.OrderDelayCoordinator;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.job.OrderExpiryJob;
import cn.bugstack.ai.trigger.job.ProductVectorSyncJob;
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
import org.redisson.api.RBlockingDeque;
import org.redisson.api.RDelayedQueue;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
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
        var cursor = new AtomicReference<>("");
        when(resources.productSyncCursor()).thenAnswer(call -> cursor.get());
        doAnswer(call -> {
            cursor.set(call.getArgument(0));
            return null;
        })
            .when(resources)
            .saveProductSyncCursor(anyString());
        when(resources.coordinateProductSync(any())).thenAnswer(call -> {
            ((Runnable) call.getArgument(0)).run();
            return true;
        });
        return resources;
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
        var method = ProductVectorSyncJob.class.getMethod("onProductCatalogChanged", ProductCatalogChangedEvent.class);
        var listener = method.getAnnotation(TransactionalEventListener.class);
        assertNotNull(listener);
        assertEquals(TransactionPhase.AFTER_COMMIT, listener.phase());
        assertTrue(listener.fallbackExecution());

        var catalog = mock(ICatalogService.class);
        var ai = mock(IAiEnginePort.class);
        var txManager = new InMemoryTransactionManager();

        try (var context = new AnnotationConfigApplicationContext()) {
            context
                .getEnvironment()
                .getPropertySources()
                .addFirst(new MapPropertySource("test", Map.of("campus.ai.product-sync.enabled", "true")));
            context.register(TransactionalEventListenerFactory.class);
            context.registerBean(ICatalogService.class, () -> catalog);
            context.registerBean(IAiEnginePort.class, () -> ai);
            context.registerBean(IAiResourceRepository.class, EventDrivenSyncAndExpiryTest::mockResources);
            context.registerBean(ProductVectorSyncJob.class, () -> new ProductVectorSyncJob(catalog, ai));
            context.refresh();

            var job = context.getBean(ProductVectorSyncJob.class);
            var txTemplate = new TransactionTemplate(txManager);

            // 1. 回滚事务不得将未提交的商品写入脏队列。
            txTemplate.executeWithoutResult(status -> {
                context.publishEvent(new ProductCatalogChangedEvent("p-rollback", "PRODUCT_CREATED"));
                assertEquals(0, job.pendingDirtyCount());
                status.setRollbackOnly();
            });
            assertEquals(0, job.pendingDirtyCount());

            // 2. 提交事务期间尚未提交前不入队，提交完成后才进入脏队列。
            txTemplate.executeWithoutResult(status -> {
                context.publishEvent(new ProductCatalogChangedEvent("p-commit", "PRODUCT_PUBLISHED"));
                assertEquals(0, job.pendingDirtyCount());
            });
            assertEquals(1, job.pendingDirtyCount());
        }
    }

    @Test
    void incrementalDrainDeduplicatesUpsertsActiveAndDeletesStaleProducts() {
        var catalog = mock(ICatalogService.class);
        var ai = mock(IAiEnginePort.class);
        var job = new ProductVectorSyncJob(catalog, ai);

        job.onProductCatalogChanged(new ProductCatalogChangedEvent("p-live", "PRODUCT_PUBLISHED"));
        job.onProductCatalogChanged(new ProductCatalogChangedEvent("p-live", "SKU_PRICE_CHANGED"));
        job.onProductCatalogChanged(new ProductCatalogChangedEvent("p-stale", "PRODUCT_UNPUBLISHED"));
        job.onProductCatalogChanged(new ProductCatalogChangedEvent("p-live", "PRODUCT_UPDATED"));
        job.onProductCatalogChanged(new ProductCatalogChangedEvent(" ", "IGNORED"));
        job.onProductCatalogChanged(null);

        assertEquals(2, job.pendingDirtyCount());
        when(catalog.recallByIds(List.of("p-live", "p-stale"))).thenReturn(List.of(product("p-live", "PUBLISHED")));

        job.drainDirty();

        verify(ai).indexProducts(
            argThat(items -> items.size() == 1 && "p-live".equals(items.get(0).productId()) && List.of("默认").equals(items.get(0).specs()))
        );
        verify(ai).deleteProducts(List.of("p-stale"));
        assertEquals(0, job.pendingDirtyCount());
        assertEquals(2, job.incrementalSynced());
        assertEquals(0, job.failures());
        assertNotNull(job.lastSuccess());
        assertNull(job.lastFailure());
    }

    @Test
    void incrementalDrainFailureNeverUpdatesLastSuccessAndStopsRetryingAfterThreeRetries() {
        var catalog = mock(ICatalogService.class);
        var ai = mock(IAiEnginePort.class);
        var job = new ProductVectorSyncJob(catalog, ai);

        when(catalog.recallByIds(List.of("p-fail"))).thenReturn(List.of(product("p-fail", "PUBLISHED")));
        doThrow(new IllegalStateException("PRIVATE secret_token=abc")).when(ai).indexProducts(anyList());

        var logger = (Logger) LoggerFactory.getLogger(ProductVectorSyncJob.class);
        var capture = new ListAppender<ILoggingEvent>();
        capture.start();
        logger.addAppender(capture);
        try {
            job.onProductCatalogChanged(new ProductCatalogChangedEvent("p-fail", "PRODUCT_UPDATED"));
            // 首次失败 + 3 次重试：始终不得推进 lastSuccess；第 4 次失败超限后移出热队列并标记全量核对。
            for (int attempt = 1; attempt <= 3; attempt++) {
                job.drainDirty();
                assertNull(job.lastSuccess());
                assertNotNull(job.lastFailure());
                assertEquals(attempt, job.failures());
                assertEquals(0, job.incrementalSynced());
                assertEquals(1, job.pendingDirtyCount());
                assertFalse(job.isFullSweepRequested());
            }

            job.drainDirty();
            assertNull(job.lastSuccess());
            assertEquals(4, job.failures());
            assertEquals(0, job.incrementalSynced());
            assertEquals(0, job.pendingDirtyCount());
            assertTrue(job.isFullSweepRequested());

            for (var event : capture.list) {
                assertNull(event.getThrowableProxy());
                assertFalse(event.getFormattedMessage().contains("PRIVATE"));
                assertFalse(event.getFormattedMessage().contains("secret_token"));
            }
        } finally {
            logger.detachAppender(capture);
            capture.stop();
        }

        // 恢复后增量成功才会更新 lastSuccess 并清空 lastFailure。
        reset(ai);
        when(catalog.recallByIds(List.of("p-ok"))).thenReturn(List.of(product("p-ok", "PUBLISHED")));
        job.onProductCatalogChanged(new ProductCatalogChangedEvent("p-ok", "PRODUCT_PUBLISHED"));
        job.drainDirty();
        assertNotNull(job.lastSuccess());
        assertNull(job.lastFailure());
        assertEquals(1, job.incrementalSynced());
    }

    @Test
    void dirtyQueueOverflowCapsAt2048AndResetsFullSweepCursor() {
        var catalog = mock(ICatalogService.class);
        var ai = mock(IAiEnginePort.class);
        var resources = mockResources();
        resources.saveProductSyncCursor("p000500");

        var job = new ProductVectorSyncJob(catalog, ai);
        ReflectionTestUtils.setField(job, "resources", resources);

        for (int i = 0; i < 2100; i++) {
            job.onProductCatalogChanged(new ProductCatalogChangedEvent(String.format("p%06d", i), "BULK_UPDATE"));
        }

        assertEquals(2048, job.pendingDirtyCount());
        assertTrue(job.isFullSweepRequested());

        when(catalog.scanIdsAfter("", 40)).thenReturn(List.of("p002099"));
        when(catalog.recallByIds(List.of("p002099"))).thenReturn(List.of(product("p002099", "PUBLISHED")));

        job.refresh();

        verify(catalog).scanIdsAfter("", 40);
        verify(ai).indexProducts(argThat(items -> items.size() == 1 && "p002099".equals(items.get(0).productId())));
        assertFalse(job.isFullSweepRequested());
        assertEquals("", resources.productSyncCursor());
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

    @Test
    @SuppressWarnings("unchecked")
    void orderDelayCoordinatorTracksOfferCancelDegradedMetricsSafely() {
        RedissonClient security = mock(RedissonClient.class);
        RedissonClient cache = mock(RedissonClient.class);
        RBlockingDeque<String> deque = mock(RBlockingDeque.class);
        RDelayedQueue<String> delayedQueue = mock(RDelayedQueue.class);
        when(cache.<String>getBlockingDeque("cs:test:delay:order-expire", StringCodec.INSTANCE)).thenReturn(deque);
        when(cache.getDelayedQueue(deque)).thenReturn(delayedQueue);

        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", new RedisClients(security, cache, "cs:test"));
        OrderDelayCoordinator coordinator = new OrderDelayCoordinator(
            beans.getBeanProvider(RedisClients.class),
            beans.getBeanProvider(IOrderExpiryHandler.class),
            beans.getBeanProvider(ICampusRedisPort.class)
        );

        coordinator.offerNow("ord-1", 900);
        coordinator.offerNow(" ", 900);
        coordinator.offerNow(null, 900);
        assertEquals(1, coordinator.offeredCount());
        assertEquals(0, coordinator.offerDegradedCount());

        coordinator.cancelNow("ord-1");
        assertEquals(1, coordinator.cancelledCount());

        doThrow(new IllegalStateException("redis unreachable")).when(delayedQueue).offer(eq("ord-fail"), anyLong(), any());
        assertDoesNotThrow(() -> coordinator.offerNow("ord-fail", 60));
        assertEquals(1, coordinator.offeredCount());
        assertEquals(1, coordinator.offerDegradedCount());

        // 未启用 Redis 时降级回落到 OrderExpiryJob 扫描，不得抛异常且准确累计降级指标。
        DefaultListableBeanFactory emptyBeans = new DefaultListableBeanFactory();
        OrderDelayCoordinator degradedCoordinator = new OrderDelayCoordinator(
            emptyBeans.getBeanProvider(RedisClients.class),
            emptyBeans.getBeanProvider(IOrderExpiryHandler.class),
            emptyBeans.getBeanProvider(ICampusRedisPort.class)
        );
        assertDoesNotThrow(() -> degradedCoordinator.offerNow("ord-no-redis", 60));
        assertEquals(0, degradedCoordinator.offeredCount());
        assertEquals(1, degradedCoordinator.offerDegradedCount());
    }

    @Test
    @SuppressWarnings("unchecked")
    void orderDelayCoordinatorPollLoopHandlesBackoffHandlerFailuresAndCleanShutdown() throws Exception {
        assertEquals(1000L, OrderDelayCoordinator.computePollBackoffMs(1));
        assertEquals(2000L, OrderDelayCoordinator.computePollBackoffMs(2));
        assertEquals(4000L, OrderDelayCoordinator.computePollBackoffMs(3));
        assertEquals(8000L, OrderDelayCoordinator.computePollBackoffMs(4));
        assertEquals(16000L, OrderDelayCoordinator.computePollBackoffMs(5));
        assertEquals(30_000L, OrderDelayCoordinator.computePollBackoffMs(6));
        assertEquals(30_000L, OrderDelayCoordinator.computePollBackoffMs(50));

        RedissonClient security = mock(RedissonClient.class);
        RedissonClient cache = mock(RedissonClient.class);
        RBlockingDeque<String> deque = mock(RBlockingDeque.class);
        RDelayedQueue<String> delayedQueue = mock(RDelayedQueue.class);
        IOrderExpiryHandler handler = mock(IOrderExpiryHandler.class);
        when(cache.<String>getBlockingDeque("cs:test:delay:order-expire", StringCodec.INSTANCE)).thenReturn(deque);
        when(cache.getDelayedQueue(deque)).thenReturn(delayedQueue);

        CountDownLatch recoveredLatch = new CountDownLatch(1);
        CountDownLatch blockedInPoll = new CountDownLatch(1);
        AtomicInteger pollStep = new AtomicInteger(0);
        when(deque.poll(2, TimeUnit.SECONDS)).thenAnswer(call -> {
            int step = pollStep.incrementAndGet();
            if (step == 1) return "ord-ok";
            if (step == 2) return "ord-handler-fail";
            if (step <= 5) throw new IllegalStateException("redis poll timeout");
            if (step == 6) return "ord-recovered";
            blockedInPoll.countDown();
            new CountDownLatch(1).await();
            return null;
        });
        doAnswer(call -> {
            String id = call.getArgument(0);
            if ("ord-handler-fail".equals(id)) {
                throw new IllegalStateException("PRIVATE handler error");
            }
            if ("ord-recovered".equals(id)) {
                recoveredLatch.countDown();
            }
            return null;
        })
            .when(handler)
            .expire(anyString());

        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", new RedisClients(security, cache, "cs:test"));
        beans.registerSingleton("expiryHandler", handler);
        OrderDelayCoordinator coordinator = new OrderDelayCoordinator(
            beans.getBeanProvider(RedisClients.class),
            beans.getBeanProvider(IOrderExpiryHandler.class),
            beans.getBeanProvider(ICampusRedisPort.class)
        );
        ReflectionTestUtils.setField(coordinator, "initialPollBackoffMs", 10L);
        ReflectionTestUtils.setField(coordinator, "maxPollBackoffMs", 30L);

        coordinator.start();
        try {
            assertTrue(coordinator.isRunning());
            assertTrue(recoveredLatch.await(5, TimeUnit.SECONDS), "延时轮询在连续失败退避后应能恢复消费");
            assertTrue(blockedInPoll.await(5, TimeUnit.SECONDS));
            assertEquals(2, coordinator.expiredHandledCount());
            assertEquals(1, coordinator.handlerFailures());
        } finally {
            coordinator.stop();
        }

        assertFalse(coordinator.isRunning());
        verify(delayedQueue).destroy();

        // 停机后若仍有在途事务提交触发 offer/cancel，不得重新创建新的 RDelayedQueue 造成后台传输任务泄漏。
        coordinator.offerNow("ord-after-stop", 60);
        coordinator.cancelNow("ord-after-stop");
        assertEquals(1, coordinator.offerDegradedCount());
        verify(cache, times(1)).getDelayedQueue(deque);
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
