package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import cn.bugstack.ai.api.dto.OrderResponseDTO;
import cn.bugstack.ai.api.dto.TokenResponseDTO;
import cn.bugstack.ai.api.dto.VerifyPickupRequestDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.cases.trading.IOrderLifecycleCase;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.cases.trading.impl.CartCaseImpl;
import cn.bugstack.ai.cases.trading.impl.CheckoutCaseImpl;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupTokenVO;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.SkuQuantityVO;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.trading.adapter.repository.ICartRepository;
import cn.bugstack.ai.domain.trading.adapter.repository.IOrderRepository;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.CheckoutItemEntity;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.CartItemVO;
import cn.bugstack.ai.domain.trading.model.valobj.CheckoutRequestVO;
import cn.bugstack.ai.domain.trading.service.ICartService;
import cn.bugstack.ai.domain.trading.service.IOrderEventService;
import cn.bugstack.ai.domain.trading.service.IOrderExpiryCoordinator;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.domain.trading.service.IOrderService;
import cn.bugstack.ai.domain.trading.service.impl.CartServiceImpl;
import cn.bugstack.ai.domain.trading.service.impl.OrderServiceImpl;
import cn.bugstack.ai.trigger.http.FulfillmentController;
import cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler;
import cn.bugstack.ai.trigger.job.OrderExpiryJob;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import java.security.Principal;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.mockito.InOrder;
import org.redisson.api.RBlockingDeque;
import org.redisson.api.RDelayedQueue;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.test.util.ReflectionTestUtils;

/**
 * Wave 6 Track 6D：交易/履约并发、超时毒单隔离、延时队列韧性、自提入口输入卫生与锁序/溢出防线专项回归套件。
 */
class TradingFulfillmentConcurrencyHardeningTest {

    private static final Instant NOW = Instant.parse("2026-12-07T08:00:00Z");
    private static final Clock FIXED_CLOCK = Clock.fixed(NOW, ZoneOffset.UTC);

    private static void assertAppCode(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode());
    }

    private static Principal principal(String name) {
        return () -> name;
    }

    private static MerchantVO activeMerchant(String merchantId, String storeId) {
        return new MerchantVO(merchantId, "owner-1", "校园测试店", "daily", "ACTIVE", storeId, "一食堂自提点", "一食堂一楼", "", "", "");
    }

    private static SkuOfferVO offer(String skuId, String merchantId, String storeId, long priceCent, long version, String productStatus, String skuStatus) {
        return new SkuOfferVO(
            skuId,
            "prod-" + skuId,
            merchantId,
            storeId,
            "商品-" + skuId,
            "默认规格",
            priceCent,
            version,
            productStatus,
            skuStatus,
            "",
            "",
            "daily"
        );
    }

    private static OrderReadModel sampleReadModel(String orderId, String merchantId) {
        OrderAggregate aggregate = new OrderAggregate(
            orderId,
            "buyer-1",
            merchantId,
            "store-1",
            "一食堂自提点",
            "一食堂一楼",
            List.of(new OrderItemEntity("sku-a", "中性笔", "黑色", 500L, 1)),
            "COMPLETED",
            NOW.plusSeconds(900),
            NOW
        );
        return new OrderReadModel(aggregate, "校园测试店", null, null);
    }

    private static boolean isThreadAlive(String threadName) {
        for (Thread thread : Thread.getAllStackTraces().keySet()) {
            if (thread.isAlive() && threadName.equals(thread.getName())) {
                return true;
            }
        }
        return false;
    }

    // ==================== 1. OrderExpiryJob 毒单隔离、重入锁与停机 ====================

    @Test
    void orderExpiryJobIsolatesPoisonPillAndRedactsDiagnostics() {
        IOrderQueryService trading = mock(IOrderQueryService.class);
        IOrderLifecycleCase lifecycle = mock(IOrderLifecycleCase.class);
        OrderExpiryJob job = new OrderExpiryJob();
        ReflectionTestUtils.setField(job, "trading", trading);
        ReflectionTestUtils.setField(job, "lifecycle", lifecycle);
        ReflectionTestUtils.setField(job, "clock", FIXED_CLOCK);

        List<String> overdue = IntStream.rangeClosed(1, 10)
            .mapToObj(i -> String.format("ord-%02d", i))
            .toList();
        when(trading.expiredAfter("", 100)).thenReturn(overdue);

        List<String> expired = new ArrayList<>();
        doAnswer(inv -> {
            String id = inv.getArgument(0);
            if ("ord-02".equals(id)) {
                throw new IllegalStateException("PRIVATE db_secret=poison_999 order corruption");
            }
            expired.add(id);
            return null;
        })
            .when(lifecycle)
            .expire(anyString());

        Logger logger = (Logger) LoggerFactory.getLogger(OrderExpiryJob.class);
        ListAppender<ILoggingEvent> capture = new ListAppender<>();
        capture.start();
        logger.addAppender(capture);
        try {
            job.closeExpired();

            assertEquals(9, expired.size(), "第 2 笔毒单异常不得阻断第 1 笔与第 3..10 笔健康订单关单");
            assertTrue(expired.contains("ord-01"));
            assertFalse(expired.contains("ord-02"));
            assertTrue(expired.contains("ord-03"));
            assertTrue(expired.contains("ord-10"));
            assertEquals(1L, job.failures());
            assertEquals(9L, job.expiredCount());

            List<ILoggingEvent> warns = capture.list
                .stream()
                .filter(e -> e.getLevel().isGreaterOrEqual(Level.WARN))
                .toList();
            assertEquals(1, warns.size());
            String msg = warns.get(0).getFormattedMessage();
            assertNull(warns.get(0).getThrowableProxy(), "故障日志不得输出原始堆栈对象");
            assertTrue(msg.contains("IllegalStateException"), "诊断日志应保留脱敏后的异常类型");
            assertFalse(msg.contains("PRIVATE"));
            assertFalse(msg.contains("poison_999"));
            assertFalse(msg.contains("db_secret"));
        } finally {
            logger.detachAppender(capture);
            capture.stop();
        }
    }

    @Test
    @Timeout(10)
    void orderExpiryJobSkipsOverlappingRunsAndAlwaysReleasesLockEvenOnError() throws Exception {
        IOrderQueryService trading = mock(IOrderQueryService.class);
        IOrderLifecycleCase lifecycle = mock(IOrderLifecycleCase.class);
        OrderExpiryJob job = new OrderExpiryJob();
        ReflectionTestUtils.setField(job, "trading", trading);
        ReflectionTestUtils.setField(job, "lifecycle", lifecycle);
        ReflectionTestUtils.setField(job, "clock", FIXED_CLOCK);

        CountDownLatch insideExpire = new CountDownLatch(1);
        CountDownLatch releaseExpire = new CountDownLatch(1);
        AtomicInteger expireCalls = new AtomicInteger();
        when(trading.expiredAfter("", 100)).thenReturn(List.of("ord-lock-1"));
        doAnswer(inv -> {
            if (expireCalls.incrementAndGet() == 1) {
                insideExpire.countDown();
                assertTrue(releaseExpire.await(5, TimeUnit.SECONDS));
            }
            return null;
        })
            .when(lifecycle)
            .expire("ord-lock-1");

        ExecutorService pool = Executors.newSingleThreadExecutor();
        try {
            Future<?> firstRun = pool.submit(job::closeExpired);
            assertTrue(insideExpire.await(5, TimeUnit.SECONDS));
            assertTrue(job.isRunning());

            // 并发重叠触发应立即非阻塞跳过并计入 overlapSkippedCount，绝不排队阻塞。
            job.closeExpired();
            job.closeExpired();
            assertEquals(2L, job.overlapSkippedCount());
            assertEquals(1, expireCalls.get());

            releaseExpire.countDown();
            firstRun.get(5, TimeUnit.SECONDS);
            assertFalse(job.isRunning());
        } finally {
            pool.shutdownNow();
        }

        // 即使协调器抛出致命 Error，finally 仍必须释放 AtomicBoolean 重入锁，避免后续扫单永久卡死。
        IOrderExpiryCoordinator failingCoordinator = mock(IOrderExpiryCoordinator.class);
        when(failingCoordinator.coordinateExpiryScan(any())).thenThrow(new AssertionError("simulated fatal error"));
        ReflectionTestUtils.setField(job, "coordinator", failingCoordinator);
        assertThrows(AssertionError.class, job::closeExpired);
        assertFalse(job.isRunning(), "Error 发生后重入锁必须在 finally 中无条件释放");

        ReflectionTestUtils.setField(job, "coordinator", null);
        job.closeExpired();
        assertEquals(2, expireCalls.get(), "释放锁后的下一轮扫单应恢复正常执行");
    }

    @Test
    void orderExpiryJobBoundsMaxOrdersPerTickStopsCleanlyOnPreDestroyAndPreservesInterrupt() throws Exception {
        assertTrue(OrderExpiryJob.class.getMethod("stop").isAnnotationPresent(PreDestroy.class), "stop() 必须声明 @PreDestroy");

        // 1) 单轮严格受 maxOrdersPerTick 上界约束，且保留游标供下一轮续扫。
        IOrderQueryService trading = mock(IOrderQueryService.class);
        IOrderLifecycleCase lifecycle = mock(IOrderLifecycleCase.class);
        OrderExpiryJob boundedJob = new OrderExpiryJob();
        ReflectionTestUtils.setField(boundedJob, "trading", trading);
        ReflectionTestUtils.setField(boundedJob, "lifecycle", lifecycle);
        ReflectionTestUtils.setField(boundedJob, "clock", FIXED_CLOCK);
        ReflectionTestUtils.setField(boundedJob, "maxOrdersPerTick", 5);

        List<String> hundredOrders = IntStream.range(0, 100)
            .mapToObj(i -> String.format("o%03d", i))
            .toList();
        when(trading.expiredAfter(anyString(), eq(100))).thenAnswer(inv -> {
            String after = inv.getArgument(0);
            return hundredOrders
                .stream()
                .filter(id -> id.compareTo(after) > 0)
                .limit(100)
                .toList();
        });
        List<String> processed = new ArrayList<>();
        doAnswer(inv -> {
            processed.add(inv.getArgument(0));
            return null;
        })
            .when(lifecycle)
            .expire(anyString());

        boundedJob.closeExpired();
        assertEquals(List.of("o000", "o001", "o002", "o003", "o004"), processed, "第 1 轮必须严格封顶 5 笔");
        boundedJob.closeExpired();
        assertEquals(10, processed.size(), "第 2 轮必须从保留游标继续处理下 5 笔");
        assertEquals("o005", processed.get(5));
        assertEquals("o009", processed.get(9));

        // 2) @PreDestroy stop() 中断当轮剩余批次并阻止后续扫单。
        IOrderQueryService stopTrading = mock(IOrderQueryService.class);
        IOrderLifecycleCase stopLifecycle = mock(IOrderLifecycleCase.class);
        OrderExpiryJob stoppableJob = new OrderExpiryJob();
        ReflectionTestUtils.setField(stoppableJob, "trading", stopTrading);
        ReflectionTestUtils.setField(stoppableJob, "lifecycle", stopLifecycle);
        ReflectionTestUtils.setField(stoppableJob, "clock", FIXED_CLOCK);
        when(stopTrading.expiredAfter("", 100)).thenReturn(List.of("s-1", "s-2", "s-3"));
        doAnswer(inv -> {
            stoppableJob.stop();
            return null;
        })
            .when(stopLifecycle)
            .expire("s-1");

        stoppableJob.closeExpired();
        assertTrue(stoppableJob.isStopped());
        assertFalse(stoppableJob.isRunning());
        verify(stopLifecycle, times(1)).expire("s-1");
        verify(stopLifecycle, never()).expire("s-2");
        verify(stopLifecycle, never()).expire("s-3");

        clearInvocations(stopTrading, stopLifecycle);
        stoppableJob.closeExpired();
        verifyNoInteractions(stopTrading, stopLifecycle);

        // 3) 线程已被中断时直接退出且保留中断标志位，不吞中断。
        IOrderQueryService intTrading = mock(IOrderQueryService.class);
        OrderExpiryJob interruptedJob = new OrderExpiryJob();
        ReflectionTestUtils.setField(interruptedJob, "trading", intTrading);
        ReflectionTestUtils.setField(interruptedJob, "lifecycle", mock(IOrderLifecycleCase.class));
        Thread.currentThread().interrupt();
        try {
            interruptedJob.closeExpired();
            assertTrue(Thread.currentThread().isInterrupted(), "closeExpired 不得吞掉调用线程的中断标志");
            verifyNoInteractions(intTrading);
        } finally {
            Thread.interrupted();
        }
    }

    @Test
    @Timeout(15)
    void orderExpiryJobMultiBatchPoisonPillAdvancesCursorBreaksStalledCursorAndWaitsCleanlyOnCrossThreadStop() throws Exception {
        // 1) 跨批次（150 笔）毒单停留在 PENDING_PAYMENT：第 2 笔与第 100 笔（批边界）均失败，游标必须严格推进且零死循环。
        IOrderQueryService multiTrading = mock(IOrderQueryService.class);
        IOrderLifecycleCase multiLifecycle = mock(IOrderLifecycleCase.class);
        OrderExpiryJob multiJob = new OrderExpiryJob();
        ReflectionTestUtils.setField(multiJob, "trading", multiTrading);
        ReflectionTestUtils.setField(multiJob, "lifecycle", multiLifecycle);
        ReflectionTestUtils.setField(multiJob, "clock", FIXED_CLOCK);

        List<String> allOverdue = IntStream.rangeClosed(1, 150)
            .mapToObj(i -> String.format("p%03d", i))
            .toList();
        List<String> closedIds = new ArrayList<>();
        List<String> queriedCursors = new ArrayList<>();
        when(multiTrading.expiredAfter(anyString(), eq(100))).thenAnswer(inv -> {
            String after = inv.getArgument(0);
            queriedCursors.add(after);
            return allOverdue
                .stream()
                .filter(id -> id.compareTo(after) > 0 && !closedIds.contains(id))
                .limit(100)
                .toList();
        });
        doAnswer(inv -> {
            String id = inv.getArgument(0);
            if ("p002".equals(id) || "p100".equals(id)) {
                throw new IllegalStateException("PRIVATE persistent poison stays PENDING_PAYMENT");
            }
            closedIds.add(id);
            return null;
        })
            .when(multiLifecycle)
            .expire(anyString());

        multiJob.closeExpired();
        assertEquals(List.of("", "p100"), queriedCursors, "游标必须跨过失败毒单推进至下一批，绝不在同批死循环");
        assertEquals(148, closedIds.size());
        assertFalse(closedIds.contains("p002"));
        assertFalse(closedIds.contains("p100"));
        assertTrue(closedIds.contains("p001"));
        assertTrue(closedIds.contains("p003"));
        assertTrue(closedIds.contains("p101"));
        assertTrue(closedIds.contains("p150"));
        assertEquals(2L, multiJob.failures());
        assertEquals(148L, multiJob.expiredCount());

        // 2) 防御性守卫：若底层查询异常地忽略游标反复返回同一满批毒单，单轮必须及时熔断退出而非空转 20 批。
        IOrderQueryService stalledTrading = mock(IOrderQueryService.class);
        IOrderLifecycleCase stalledLifecycle = mock(IOrderLifecycleCase.class);
        OrderExpiryJob stalledJob = new OrderExpiryJob();
        ReflectionTestUtils.setField(stalledJob, "trading", stalledTrading);
        ReflectionTestUtils.setField(stalledJob, "lifecycle", stalledLifecycle);
        ReflectionTestUtils.setField(stalledJob, "clock", FIXED_CLOCK);
        List<String> sameHundred = IntStream.range(0, 100)
            .mapToObj(i -> String.format("s%03d", i))
            .toList();
        AtomicInteger stalledQueries = new AtomicInteger();
        when(stalledTrading.expiredAfter(anyString(), eq(100))).thenAnswer(inv -> {
            stalledQueries.incrementAndGet();
            return sameHundred;
        });
        doThrow(new IllegalStateException("poison")).when(stalledLifecycle).expire(anyString());
        stalledJob.closeExpired();
        assertEquals(2, stalledQueries.get(), "游标未推进时必须在次批末尾中止，不得空转至 20 批");

        // 3) 恰好处理满 tickLimit 且该页不足 BATCH_SIZE（已到表尾）：当轮应直接重置游标并回收已解决的毒单退避项。
        IOrderQueryService exactTrading = mock(IOrderQueryService.class);
        IOrderLifecycleCase exactLifecycle = mock(IOrderLifecycleCase.class);
        OrderExpiryJob exactJob = new OrderExpiryJob();
        ReflectionTestUtils.setField(exactJob, "trading", exactTrading);
        ReflectionTestUtils.setField(exactJob, "lifecycle", exactLifecycle);
        ReflectionTestUtils.setField(exactJob, "clock", FIXED_CLOCK);
        ReflectionTestUtils.setField(exactJob, "maxOrdersPerTick", 5);

        List<String> round1Ids = List.of("e-0", "e-1", "e-2", "e-3", "e-4");
        List<String> round2Ids = List.of("h-0", "h-1", "h-2", "h-3", "h-4");
        AtomicInteger exactRound = new AtomicInteger();
        when(exactTrading.expiredAfter(anyString(), eq(100))).thenAnswer(inv -> {
            String after = inv.getArgument(0);
            List<String> source = exactRound.get() == 0 ? round1Ids : round2Ids;
            return source
                .stream()
                .filter(id -> id.compareTo(after) > 0)
                .limit(100)
                .toList();
        });
        doAnswer(inv -> {
            if ("e-0".equals(inv.getArgument(0))) {
                throw new IllegalStateException("transient poison");
            }
            return null;
        })
            .when(exactLifecycle)
            .expire(anyString());

        exactJob.closeExpired();
        assertEquals(1, exactJob.backoffTrackedCount());
        exactRound.set(1);
        exactJob.closeExpired();
        assertEquals(0, exactJob.backoffTrackedCount(), "表尾恰好命中 tickLimit 时必须当轮重置游标并回收消失的毒单退避项");
        assertEquals(1L, exactJob.evictedBackoffCount());

        // 4) 跨线程 @PreDestroy stop()：等待在途单笔关单完成并释放 running 锁，同时阻止剩余订单及后续调度。
        IOrderQueryService crossTrading = mock(IOrderQueryService.class);
        IOrderLifecycleCase crossLifecycle = mock(IOrderLifecycleCase.class);
        OrderExpiryJob crossJob = new OrderExpiryJob();
        ReflectionTestUtils.setField(crossJob, "trading", crossTrading);
        ReflectionTestUtils.setField(crossJob, "lifecycle", crossLifecycle);
        ReflectionTestUtils.setField(crossJob, "clock", FIXED_CLOCK);

        CountDownLatch insideActiveExpire = new CountDownLatch(1);
        CountDownLatch releaseActiveExpire = new CountDownLatch(1);
        AtomicBoolean activeExpireFinished = new AtomicBoolean(false);
        when(crossTrading.expiredAfter("", 100)).thenReturn(List.of("active-1", "active-2"));
        doAnswer(inv -> {
            insideActiveExpire.countDown();
            assertTrue(releaseActiveExpire.await(5, TimeUnit.SECONDS));
            activeExpireFinished.set(true);
            return null;
        })
            .when(crossLifecycle)
            .expire("active-1");

        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            Future<?> scanFuture = pool.submit(crossJob::closeExpired);
            assertTrue(insideActiveExpire.await(5, TimeUnit.SECONDS));
            assertTrue(crossJob.isRunning());

            Future<?> stopFuture = pool.submit(crossJob::stop);
            // 先让 stop() 进入等待，随后放行在途单笔事务，确认 stop() 在扫单完全退出后才返回。
            Thread.sleep(40);
            assertFalse(stopFuture.isDone(), "在途扫描尚未结束时，跨线程 stop() 应有界等待而非立即返回");
            releaseActiveExpire.countDown();
            stopFuture.get(5, TimeUnit.SECONDS);
            assertTrue(activeExpireFinished.get());
            assertFalse(crossJob.isRunning(), "stop() 返回时在途扫描必须已彻底退出并释放锁");
            scanFuture.get(5, TimeUnit.SECONDS);
            verify(crossLifecycle, times(1)).expire("active-1");
            verify(crossLifecycle, never()).expire("active-2");

            // 停机后再次触发 closeExpired 不得执行任何查询或关单。
            clearInvocations(crossTrading, crossLifecycle);
            crossJob.closeExpired();
            verifyNoInteractions(crossTrading, crossLifecycle);
        } finally {
            pool.shutdownNow();
        }

        // 5) 跨线程 stop() 等待期间若调用线程被中断，必须恢复中断标志且不吞中断。
        IOrderQueryService intStopTrading = mock(IOrderQueryService.class);
        IOrderLifecycleCase intStopLifecycle = mock(IOrderLifecycleCase.class);
        OrderExpiryJob intStopJob = new OrderExpiryJob();
        ReflectionTestUtils.setField(intStopJob, "trading", intStopTrading);
        ReflectionTestUtils.setField(intStopJob, "lifecycle", intStopLifecycle);
        CountDownLatch enteredIntScan = new CountDownLatch(1);
        CountDownLatch releaseIntScan = new CountDownLatch(1);
        when(intStopTrading.expiredAfter("", 100)).thenReturn(List.of("int-1"));
        doAnswer(inv -> {
            enteredIntScan.countDown();
            assertTrue(releaseIntScan.await(5, TimeUnit.SECONDS));
            return null;
        })
            .when(intStopLifecycle)
            .expire("int-1");
        ExecutorService single = Executors.newSingleThreadExecutor();
        try {
            Future<?> scanFuture = single.submit(intStopJob::closeExpired);
            assertTrue(enteredIntScan.await(5, TimeUnit.SECONDS));
            Thread.currentThread().interrupt();
            try {
                intStopJob.stop();
                assertTrue(Thread.currentThread().isInterrupted(), "stop() 等待被中断时必须保留调用线程中断标志");
            } finally {
                Thread.interrupted();
                releaseIntScan.countDown();
            }
            scanFuture.get(5, TimeUnit.SECONDS);
            assertFalse(intStopJob.isRunning());
        } finally {
            single.shutdownNow();
        }
    }

    private static void awaitLatch(CountDownLatch latch) {
        try {
            latch.await(5, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    // ==================== 3. FulfillmentController 先鉴权、输入卫生与零密钥回显 ====================

    @Test
    void fulfillmentControllerEnforcesAuthBeforeBodyValidationOnAllEndpoints() {
        IOrderLifecycleCase lifecycle = mock(IOrderLifecycleCase.class);
        FulfillmentController controller = new FulfillmentController();
        ReflectionTestUtils.setField(controller, "lifecycle", lifecycle);

        List<Principal> badPrincipals = new ArrayList<>();
        badPrincipals.add(null);
        badPrincipals.add(() -> null);
        badPrincipals.add(principal("   "));
        badPrincipals.add(principal("clerk\r\n1"));
        badPrincipals.add(principal("u".repeat(65)));

        VerifyPickupRequestDTO badBody = new VerifyPickupRequestDTO("123456\nINVALID");
        for (Principal p : badPrincipals) {
            assertEquals(
                ResponseCode.AUTH_UNAUTHENTICATED,
                assertThrows(AppException.class, () -> controller.prepare("bad\nm", "bad\no", p)).getResponseCode()
            );
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED, assertThrows(AppException.class, () -> controller.ready("bad\nm", "bad\no", p)).getResponseCode());
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED, assertThrows(AppException.class, () -> controller.token("bad\no", p)).getResponseCode());
            assertEquals(
                ResponseCode.AUTH_UNAUTHENTICATED,
                assertThrows(AppException.class, () -> controller.verify("bad\nm", "bad\no", null, p)).getResponseCode()
            );
            assertEquals(
                ResponseCode.AUTH_UNAUTHENTICATED,
                assertThrows(AppException.class, () -> controller.verify("bad\nm", "bad\no", badBody, p)).getResponseCode()
            );
            assertEquals(
                ResponseCode.AUTH_UNAUTHENTICATED,
                assertThrows(AppException.class, () -> controller.quickVerify("bad\nm", null, p)).getResponseCode()
            );
            assertEquals(
                ResponseCode.AUTH_UNAUTHENTICATED,
                assertThrows(AppException.class, () -> controller.quickVerify("bad\nm", badBody, p)).getResponseCode()
            );
        }
        verifyNoInteractions(lifecycle);
    }

    @Test
    void fulfillmentControllerRejectsMalformedInputsWithZeroSecretEchoAndPreservesValidContract() throws Exception {
        IOrderLifecycleCase lifecycle = mock(IOrderLifecycleCase.class);
        FulfillmentController controller = new FulfillmentController();
        ReflectionTestUtils.setField(controller, "lifecycle", lifecycle);
        GlobalApiExceptionHandler exceptionHandler = new GlobalApiExceptionHandler(new ObjectMapper());

        Logger logger = (Logger) LoggerFactory.getLogger(FulfillmentController.class);
        ListAppender<ILoggingEvent> capture = new ListAppender<>();
        capture.start();
        logger.addAppender(capture);
        try {
            Principal clerk = principal(" clerk-1 ");
            List<AppException> rejected = new ArrayList<>();

            // 1) orderId / merchantId 控制字符、空白与超长拒绝
            rejected.add(assertThrows(AppException.class, () -> controller.prepare("m\r\n1", "ord-1", clerk)));
            rejected.add(assertThrows(AppException.class, () -> controller.ready("m-1", "ord\u00001", clerk)));
            rejected.add(assertThrows(AppException.class, () -> controller.token("ord 1", clerk)));
            rejected.add(assertThrows(AppException.class, () -> controller.token("o".repeat(65), clerk)));
            rejected.add(assertThrows(AppException.class, () -> controller.verify("m".repeat(65), "ord-1", new VerifyPickupRequestDTO("654321"), clerk)));
            rejected.add(assertThrows(AppException.class, () -> controller.verify("m-1", "ord-1", null, clerk)));
            rejected.add(assertThrows(AppException.class, () -> controller.quickVerify("m-1", null, clerk)));

            // 2) 6 位自提码与 QR 载荷控制字符、超长及格式非法拒绝
            List<String> invalidQuickTokens = List.of(
                "",
                "   ",
                "123456\n",
                "123456\u0000",
                "123456\u2028",
                "12345",
                "1234567",
                "SECRET_RAW_TOKEN_999",
                "CS1|ord-1|SECRET_QR_TOK|extra",
                "CS1||SECRET_QR_TOK",
                "CS1|ord-1|",
                "CS1|" + "o".repeat(65) + "|tok",
                "CS1|ord-1|" + "S".repeat(129),
                "CS1|ord-1|SECRET_QR\r\nINJECT",
                "CS1|ord-1|SECRET_U2029\u2029"
            );
            for (String bad : invalidQuickTokens) {
                rejected.add(assertThrows(AppException.class, () -> controller.quickVerify("m-1", new VerifyPickupRequestDTO(bad), clerk)));
            }

            List<String> invalidDirectTokens = List.of(
                "",
                "   ",
                "SECRET_TOK\u00001",
                "SECRET_TOK\n1",
                "SECRET_OVERSIZED_" + "x".repeat(120),
                "bad|pipe|SECRET_PIPE_999",
                "CS1|ord-1|SECRET_QR_TOK|extra",
                "CS1|ord-1|" + "S".repeat(129)
            );
            for (String bad : invalidDirectTokens) {
                rejected.add(assertThrows(AppException.class, () -> controller.verify("m-1", "ord-1", new VerifyPickupRequestDTO(bad), clerk)));
            }

            for (AppException ex : rejected) {
                assertEquals(ResponseCode.ILLEGAL_PARAMETER, ex.getResponseCode());
                assertEquals(ResponseCode.ILLEGAL_PARAMETER.getInfo(), ex.getInfo());
            }
            verifyNoInteractions(lifecycle);

            // 3) 合法请求正常透传去空白后的规范参数，并保持原 HTTP 响应契约
            OrderReadModel model = sampleReadModel("ord-1", "m-1");
            when(lifecycle.issuePickupToken("clerk-1", "ord-1")).thenReturn(
                new PickupTokenVO("tok_valid_43chars", NOW.plusSeconds(1200), "A-101", "882910", "CS1|ord-1|tok_valid_43chars")
            );
            when(lifecycle.verifyPickup("clerk-1", "m-1", "ord-1", "882910")).thenReturn(model);
            when(lifecycle.verifyPickup("clerk-1", "m-1", "ord-1", "CS1|ord-1|tok_valid_43chars")).thenReturn(model);
            when(lifecycle.quickVerifyPickup("clerk-1", "m-1", "882910")).thenReturn(model);
            when(lifecycle.quickVerifyPickup("clerk-1", "m-1", "CS1|ord-1|tok_valid_43chars")).thenReturn(model);

            Response<TokenResponseDTO> tokRes = controller.token(" ord-1 ", clerk);
            assertEquals(ResponseCode.SUCCESS.getCode(), tokRes.getCode());
            assertEquals("882910", tokRes.getData().getPinCode());

            Response<OrderResponseDTO> v1 = controller.verify(" m-1 ", " ord-1 ", new VerifyPickupRequestDTO(" 882910 "), clerk);
            Response<OrderResponseDTO> v2 = controller.verify("m-1", "ord-1", new VerifyPickupRequestDTO(" CS1|ord-1|tok_valid_43chars "), clerk);
            Response<OrderResponseDTO> q1 = controller.quickVerify(" m-1 ", new VerifyPickupRequestDTO(" 882910 "), clerk);
            Response<OrderResponseDTO> q2 = controller.quickVerify("m-1", new VerifyPickupRequestDTO(" CS1|ord-1|tok_valid_43chars "), clerk);
            assertEquals(ResponseCode.SUCCESS.getCode(), v1.getCode());
            assertEquals(ResponseCode.SUCCESS.getCode(), v2.getCode());
            assertEquals(ResponseCode.SUCCESS.getCode(), q1.getCode());
            assertEquals(ResponseCode.SUCCESS.getCode(), q2.getCode());

            // 合法语法但凭证错误时，仍须透传至领域用例抛出标准 422 F0001（PICKUP_INVALID），保持防爆破计数链路畅通。
            when(lifecycle.quickVerifyPickup("clerk-1", "m-1", "999999")).thenThrow(new AppException(ResponseCode.PICKUP_INVALID));
            when(lifecycle.quickVerifyPickup("clerk-1", "m-1", "CS1|ord-1|wrong_tok")).thenThrow(new AppException(ResponseCode.PICKUP_INVALID));
            AppException badPin = assertThrows(AppException.class, () -> controller.quickVerify("m-1", new VerifyPickupRequestDTO(" 999999 "), clerk));
            AppException badQr = assertThrows(AppException.class, () ->
                controller.quickVerify("m-1", new VerifyPickupRequestDTO("CS1|ord-1|wrong_tok"), clerk)
            );
            assertEquals(ResponseCode.PICKUP_INVALID, badPin.getResponseCode());
            assertEquals(ResponseCode.PICKUP_INVALID, badQr.getResponseCode());

            // 4) 下游抛出包含敏感自提码/令牌的未预期异常时，响应 info 与日志均零回显敏感明文
            when(lifecycle.verifyPickup("clerk-1", "m-1", "ord-err", "tok_valid_43chars")).thenThrow(
                new IllegalStateException("DB error pin=882910 qr=CS1|ord-err|SECRET_UNEXPECTED_QR")
            );
            IllegalStateException unexpectedEx = assertThrows(IllegalStateException.class, () ->
                controller.verify("m-1", "ord-err", new VerifyPickupRequestDTO("tok_valid_43chars"), clerk)
            );
            org.springframework.mock.web.MockHttpServletRequest mockReq = new org.springframework.mock.web.MockHttpServletRequest(
                "POST",
                "/api/v1/merchants/m-1/orders/ord-err/pickup/verify"
            );
            org.springframework.mock.web.MockHttpServletResponse mockRes = new org.springframework.mock.web.MockHttpServletResponse();
            Response<?> unexpected = exceptionHandler.handleUnexpected(unexpectedEx, mockReq, mockRes).getBody();
            assertEquals(ResponseCode.UN_ERROR.getCode(), unexpected.getCode());
            assertEquals(ResponseCode.UN_ERROR.getInfo(), unexpected.getInfo());

            List<String> forbiddenSecrets = List.of(
                "123456",
                "654321",
                "882910",
                "SECRET_RAW_TOKEN_999",
                "SECRET_QR_TOK",
                "SECRET_TOK",
                "SECRET_OVERSIZED_",
                "SECRET_PIPE_999",
                "SECRET_UNEXPECTED_QR",
                "SECRET_U2029",
                "tok_valid_43chars",
                "INJECT"
            );
            for (AppException ex : rejected) {
                for (String secret : forbiddenSecrets) {
                    assertFalse(ex.getInfo().contains(secret), "错误响应 info 不得回显凭证敏感内容: " + secret);
                }
            }
            for (String secret : forbiddenSecrets) {
                assertFalse(unexpected.getInfo().contains(secret));
            }
            for (ILoggingEvent event : capture.list) {
                String logMsg = event.getFormattedMessage();
                for (String secret : forbiddenSecrets) {
                    assertFalse(logMsg.contains(secret), "Controller 日志不得回显 PIN/QR/令牌敏感内容: " + secret);
                }
            }
        } finally {
            logger.detachAppender(capture);
            capture.stop();
        }
    }

    // ==================== 4. CheckoutCaseImpl 锁顺序、溢出、重复 SKU 与幂等冲突 ====================

    @Test
    void checkoutCaseEnforcesStrictAscendingLockOrderViaMockitoInOrder() {
        IUserAccountService accounts = mock(IUserAccountService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        ICatalogService catalog = mock(ICatalogService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IOrderService trading = mock(IOrderService.class);
        IOrderEventService events = mock(IOrderEventService.class);
        ICartService cart = mock(ICartService.class);
        IOrderQueryCase query = mock(IOrderQueryCase.class);

        CheckoutCaseImpl checkout = new CheckoutCaseImpl(accounts, merchants, catalog, inventory, trading, events, cart, query, FIXED_CLOCK);

        when(trading.beginCheckout(eq("buyer-1"), eq("idem-order-1"), anyString())).thenReturn(null);
        when(merchants.requireActiveForNewTrade("merchant-1")).thenReturn(activeMerchant("merchant-1", "store-1"));
        List<String> expectedSortedSkus = List.of("sku-a", "sku-m", "sku-z");
        when(catalog.saleOffersForUpdate(expectedSortedSkus)).thenReturn(
            List.of(
                offer("sku-z", "merchant-1", "store-1", 300L, 3L, "PUBLISHED", "ACTIVE"),
                offer("sku-a", "merchant-1", "store-1", 100L, 1L, "PUBLISHED", "ACTIVE"),
                offer("sku-m", "merchant-1", "store-1", 200L, 2L, "PUBLISHED", "ACTIVE")
            )
        );
        AtomicReference<OrderAggregate> createdOrder = new AtomicReference<>();
        when(
            trading.create(
                anyString(),
                eq("buyer-1"),
                eq("merchant-1"),
                eq("store-1"),
                anyString(),
                anyString(),
                anyString(),
                anyString(),
                anyList(),
                any(Instant.class)
            )
        ).thenAnswer(inv -> {
            OrderAggregate o = new OrderAggregate(
                inv.getArgument(0),
                inv.getArgument(1),
                inv.getArgument(2),
                inv.getArgument(3),
                inv.getArgument(4),
                inv.getArgument(5),
                inv.getArgument(6),
                inv.getArgument(7),
                "",
                "",
                inv.getArgument(8),
                "PENDING_PAYMENT",
                inv.getArgument(9),
                NOW
            );
            createdOrder.set(o);
            return o;
        });
        when(query.view(any(OrderAggregate.class))).thenAnswer(inv -> new OrderReadModel(inv.getArgument(0), "校园测试店", null, null));

        // 故意以乱序 [sku-z, sku-a, sku-m] 提交多 SKU 结算，验证严格升序加锁避免 AB-BA 死锁。
        OrderReadModel result = checkout.checkout(
            "buyer-1",
            "merchant-1",
            List.of(new CheckoutItemEntity("sku-z", 3, 300L, 3L), new CheckoutItemEntity("sku-a", 1, 100L, 1L), new CheckoutItemEntity("sku-m", 2, 200L, 2L)),
            "idem-order-1"
        );
        assertEquals(1400L, result.totalCent());
        assertEquals(expectedSortedSkus, result.items().stream().map(OrderItemEntity::skuId).toList());

        InOrder inOrder = inOrder(accounts, trading, cart, merchants, catalog, inventory, events, query);
        inOrder.verify(accounts).requireActive("buyer-1");
        inOrder.verify(trading).beginCheckout(eq("buyer-1"), eq("idem-order-1"), anyString());
        inOrder.verify(cart).lockCart("buyer-1");
        inOrder.verify(merchants).requireActiveForNewTrade("merchant-1");
        inOrder.verify(catalog).saleOffersForUpdate(expectedSortedSkus);
        inOrder
            .verify(inventory)
            .reserve(
                eq(createdOrder.get().getId()),
                eq("merchant-1"),
                eq("store-1"),
                eq(List.of(new SkuQuantityVO("sku-a", 1), new SkuQuantityVO("sku-m", 2), new SkuQuantityVO("sku-z", 3)))
            );
        inOrder
            .verify(trading)
            .create(
                eq(createdOrder.get().getId()),
                eq("buyer-1"),
                eq("merchant-1"),
                eq("store-1"),
                anyString(),
                anyString(),
                eq(""),
                eq("IMMEDIATE"),
                argThat(list -> list.stream().map(OrderItemEntity::skuId).toList().equals(expectedSortedSkus)),
                any(Instant.class)
            );
        inOrder.verify(cart).consumeCart(eq("buyer-1"), argThat(list -> list.stream().map(OrderItemEntity::skuId).toList().equals(expectedSortedSkus)));
        inOrder.verify(trading).finishCheckout("buyer-1", "idem-order-1", createdOrder.get().getId());
        inOrder.verify(events).record(createdOrder.get().getId(), null, "ORDER_CREATED", "buyer-1", "BUYER", "");
        inOrder.verify(query).view(createdOrder.get());

        // 验证超过 Integer.MAX_VALUE（21.47 亿分）但在领域单价上限（1 亿分）内的合法大额订单按 64 位 long 精确计算，不发生 32 位截断。
        when(trading.beginCheckout(eq("buyer-1"), eq("idem-high-value"), anyString())).thenReturn(null);
        when(catalog.saleOffersForUpdate(List.of("sku-hi"))).thenReturn(
            List.of(offer("sku-hi", "merchant-1", "store-1", 50_000_000L, 1L, "PUBLISHED", "ACTIVE"))
        );
        OrderReadModel highValue = checkout.checkout(
            "buyer-1",
            "merchant-1",
            List.of(new CheckoutItemEntity("sku-hi", 50, 50_000_000L, 1L)),
            "idem-high-value"
        );
        assertEquals(2_500_000_000L, highValue.totalCent());
    }

    @Test
    void checkoutCaseRejectsOverflowDuplicatesBoundsControlCharsAndInactiveOffers() {
        IUserAccountService accounts = mock(IUserAccountService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        ICatalogService catalog = mock(ICatalogService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IOrderService trading = mock(IOrderService.class);
        IOrderEventService events = mock(IOrderEventService.class);
        ICartService cart = mock(ICartService.class);
        IOrderQueryCase query = mock(IOrderQueryCase.class);

        CheckoutCaseImpl checkout = new CheckoutCaseImpl(accounts, merchants, catalog, inventory, trading, events, cart, query, FIXED_CLOCK);

        // 1) 行小计乘法溢出（Math.multiplyExact）与订单总额加法溢出（Math.addExact）
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            checkout.checkout("buyer-1", "merchant-1", List.of(new CheckoutItemEntity("sku-a", 2, Long.MAX_VALUE / 2 + 1, 0L)), "k-mul-ovf")
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            checkout.checkout(
                "buyer-1",
                "merchant-1",
                List.of(new CheckoutItemEntity("sku-a", 1, Long.MAX_VALUE / 2 + 10, 0L), new CheckoutItemEntity("sku-b", 1, Long.MAX_VALUE / 2 + 10, 0L)),
                "k-add-ovf"
            )
        );

        // 2) 重复 SKU（含空白伪装）
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            checkout.checkout(
                "buyer-1",
                "merchant-1",
                List.of(new CheckoutItemEntity("sku-a", 1, 500L, 0L), new CheckoutItemEntity("sku-a", 2, 500L, 0L)),
                "k-dup-1"
            )
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            checkout.checkout(
                "buyer-1",
                "merchant-1",
                List.of(new CheckoutItemEntity("sku-a", 1, 500L, 0L), new CheckoutItemEntity(" sku-a ", 1, 500L, 0L)),
                "k-dup-2"
            )
        );

        // 3) 单 SKU 数量 1..99 边界与最大 20 个 SKU 上界
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            checkout.checkout("buyer-1", "merchant-1", List.of(new CheckoutItemEntity("sku-a", 0, 500L, 0L)), "k-q0")
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            checkout.checkout("buyer-1", "merchant-1", List.of(new CheckoutItemEntity("sku-a", -3, 500L, 0L)), "k-qneg")
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            checkout.checkout("buyer-1", "merchant-1", List.of(new CheckoutItemEntity("sku-a", 100, 500L, 0L)), "k-q100")
        );
        List<CheckoutItemEntity> twentyOneSkus = IntStream.rangeClosed(1, 21)
            .mapToObj(i -> new CheckoutItemEntity("sku-" + i, 1, 100L, 0L))
            .toList();
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> checkout.checkout("buyer-1", "merchant-1", twentyOneSkus, "k-21"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> checkout.checkout("buyer-1", "merchant-1", List.of(), "k-empty"));

        // 4) idempotencyKey / merchantId / skuId 控制字符拒绝
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            checkout.checkout("buyer-1", "merchant-1", List.of(new CheckoutItemEntity("sku-a", 1, 500L, 0L)), "k\r\nbad")
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            checkout.checkout("buyer-1", "merchant\u00001", List.of(new CheckoutItemEntity("sku-a", 1, 500L, 0L)), "k-bad-m")
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            checkout.checkout("buyer-1", "merchant-1", List.of(new CheckoutItemEntity("sku\ta", 1, 500L, 0L)), "k-bad-sku")
        );

        // 以上前置校验拒绝不得触及任何下游加锁或写接口。
        verifyNoInteractions(trading, cart, merchants, catalog, inventory, events);

        // 5) 下架商品或停售 SKU 在复验阶段必须被拒绝且不触发库存预占。
        when(trading.beginCheckout(eq("buyer-1"), anyString(), anyString())).thenReturn(null);
        when(merchants.requireActiveForNewTrade("merchant-1")).thenReturn(activeMerchant("merchant-1", "store-1"));
        when(catalog.saleOffersForUpdate(List.of("sku-off"))).thenReturn(List.of(offer("sku-off", "merchant-1", "store-1", 500L, 0L, "PUBLISHED", "INACTIVE")));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () ->
            checkout.checkout("buyer-1", "merchant-1", List.of(new CheckoutItemEntity("sku-off", 1, 500L, 0L)), "k-inactive")
        );
        when(catalog.saleOffersForUpdate(List.of("sku-unpub"))).thenReturn(
            List.of(offer("sku-unpub", "merchant-1", "store-1", 500L, 0L, "UNPUBLISHED", "ACTIVE"))
        );
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () ->
            checkout.checkout("buyer-1", "merchant-1", List.of(new CheckoutItemEntity("sku-unpub", 1, 500L, 0L)), "k-unpub")
        );
        verifyNoInteractions(inventory);
        verify(trading, never()).create(
            anyString(),
            anyString(),
            anyString(),
            anyString(),
            anyString(),
            anyString(),
            anyString(),
            anyString(),
            anyList(),
            any()
        );
    }

    @Test
    void checkoutCaseIdempotencyReplayAvoidsDoubleReserveAndPayloadMismatchFailsClosed() {
        IUserAccountService accounts = mock(IUserAccountService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        ICatalogService catalog = mock(ICatalogService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IOrderEventService events = mock(IOrderEventService.class);
        ICartService cart = mock(ICartService.class);
        IOrderQueryCase query = mock(IOrderQueryCase.class);

        // 使用真实 OrderServiceImpl 搭配内存仓储，精准验证指纹比对、幂等重放与 G0003 冲突拒止。
        Map<String, CheckoutRequestVO> requestTable = new HashMap<>();
        Map<String, OrderAggregate> orders = new HashMap<>();
        IOrderRepository orderRepo = mock(IOrderRepository.class);
        when(orderRepo.begin(anyString(), anyString(), anyString())).thenAnswer(inv -> {
            String key = inv.getArgument(0) + "|" + inv.getArgument(1);
            String fp = inv.getArgument(2);
            return requestTable.computeIfAbsent(key, k -> new CheckoutRequestVO(inv.getArgument(0), inv.getArgument(1), fp, null));
        });
        doAnswer(inv -> {
            String key = inv.getArgument(0) + "|" + inv.getArgument(1);
            CheckoutRequestVO old = requestTable.get(key);
            requestTable.put(key, new CheckoutRequestVO(old.userId(), old.requestKey(), old.fingerprint(), inv.getArgument(2)));
            return null;
        })
            .when(orderRepo)
            .finishRequest(anyString(), anyString(), anyString());
        doAnswer(inv -> {
            OrderAggregate agg = inv.getArgument(0);
            orders.put(agg.getId(), agg);
            return null;
        })
            .when(orderRepo)
            .insert(any(OrderAggregate.class));
        when(orderRepo.order(anyString(), anyBoolean())).thenAnswer(inv -> orders.get(inv.getArgument(0)));

        OrderServiceImpl realTrading = new OrderServiceImpl(orderRepo, FIXED_CLOCK);
        CheckoutCaseImpl checkout = new CheckoutCaseImpl(accounts, merchants, catalog, inventory, realTrading, events, cart, query, FIXED_CLOCK);

        when(merchants.requireActiveForNewTrade("merchant-1")).thenReturn(activeMerchant("merchant-1", "store-1"));
        when(catalog.saleOffersForUpdate(List.of("sku-a", "sku-b"))).thenReturn(
            List.of(
                offer("sku-a", "merchant-1", "store-1", 500L, 1L, "PUBLISHED", "ACTIVE"),
                offer("sku-b", "merchant-1", "store-1", 800L, 2L, "PUBLISHED", "ACTIVE")
            )
        );
        when(query.view(any(OrderAggregate.class))).thenAnswer(inv -> new OrderReadModel(inv.getArgument(0), "校园测试店", null, null));

        // 1) 首次下单：创建订单并预占库存 1 次。
        OrderReadModel first = checkout.checkout(
            "buyer-1",
            "merchant-1",
            List.of(new CheckoutItemEntity("sku-b", 1, 800L, 2L), new CheckoutItemEntity("sku-a", 2, 500L, 1L)),
            "idem-key-42"
        );
        assertEquals(1800L, first.totalCent());

        // 2) 相同幂等键 + 相同逻辑载荷（SKU 顺序调换且带外围空白）：幂等重放原订单，绝不二次预占库存。
        OrderReadModel replay = checkout.checkout(
            "buyer-1",
            " merchant-1 ",
            List.of(new CheckoutItemEntity(" sku-a ", 2, 500L, 1L), new CheckoutItemEntity("sku-b", 1, 800L, 2L)),
            " idem-key-42 "
        );
        assertEquals(first.orderId(), replay.orderId());
        verify(inventory, times(1)).reserve(anyString(), eq("merchant-1"), eq("store-1"), anyList());
        verify(cart, times(1)).lockCart("buyer-1");

        // 3) 相同幂等键 + 不同载荷（改数量/改价格/改备注）：fail-closed 拒绝 REQUEST_CONFLICT（G0003）。
        assertAppCode(ResponseCode.REQUEST_CONFLICT, () ->
            checkout.checkout(
                "buyer-1",
                "merchant-1",
                List.of(new CheckoutItemEntity("sku-a", 3, 500L, 1L), new CheckoutItemEntity("sku-b", 1, 800L, 2L)),
                "idem-key-42"
            )
        );
        assertAppCode(ResponseCode.REQUEST_CONFLICT, () ->
            checkout.checkout(
                "buyer-1",
                "merchant-1",
                List.of(new CheckoutItemEntity("sku-a", 2, 500L, 1L), new CheckoutItemEntity("sku-b", 1, 800L, 2L)),
                "idem-key-42",
                "换备注冲突",
                "IMMEDIATE"
            )
        );
        verify(inventory, times(1)).reserve(anyString(), eq("merchant-1"), eq("store-1"), anyList());
        assertEquals(1, orders.size());
    }

    // ==================== 5. CartCaseImpl 下架/停售与溢出无局部状态污染 ====================

    @Test
    void cartCaseRejectsInactiveUnpublishedAndOverflowQuantitiesWithoutPartialState() {
        ICartService trading = mock(ICartService.class);
        ICatalogService catalog = mock(ICatalogService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        CartCaseImpl cartCase = new CartCaseImpl(trading, catalog, merchants, accounts, inventory);

        // 1) 负数、0、超界数量与控制字符直接拒绝，不加锁、不写库。
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> cartCase.set("u-1", "sku-1", 0));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> cartCase.set("u-1", "sku-1", -1));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> cartCase.set("u-1", "sku-1", 100));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> cartCase.add("u-1", "sku-1", Integer.MIN_VALUE));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> cartCase.add("u-1", "sku-1", Integer.MAX_VALUE));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> cartCase.add("u-1", "sku\n1", 1));
        verifyNoInteractions(trading, catalog, merchants, inventory);

        // 2) add 累加超 99 或 int 溢出：在商品/商户可售后、调用 addCart 前直接拦截（CART_QUANTITY_LIMIT），零局部写入；若商品已下架仍优先返回 C0001。
        SkuOfferVO capOffer = offer("sku-cap", "m-1", "s-1", 500L, 0L, "PUBLISHED", "ACTIVE");
        when(catalog.saleOffers(List.of("sku-cap"))).thenReturn(List.of(capOffer));
        when(catalog.saleOffersForUpdate(List.of("sku-cap"))).thenReturn(List.of(capOffer));
        when(trading.cartItemForUpdate("u-1", "sku-cap")).thenReturn(new CartItemVO("u-1", "m-1", "sku-cap", 95));
        assertAppCode(ResponseCode.CART_QUANTITY_LIMIT, () -> cartCase.add("u-1", "sku-cap", 5));

        SkuOfferVO ovfOffer = offer("sku-ovf", "m-1", "s-1", 500L, 0L, "PUBLISHED", "ACTIVE");
        when(catalog.saleOffers(List.of("sku-ovf"))).thenReturn(List.of(ovfOffer));
        when(catalog.saleOffersForUpdate(List.of("sku-ovf"))).thenReturn(List.of(ovfOffer));
        when(trading.cartItemForUpdate("u-1", "sku-ovf")).thenReturn(new CartItemVO("u-1", "m-1", "sku-ovf", Integer.MAX_VALUE));
        assertAppCode(ResponseCode.CART_QUANTITY_LIMIT, () -> cartCase.add("u-1", "sku-ovf", 1));
        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());
        verifyNoInteractions(inventory);

        // 3) 商品下架（UNPUBLISHED，含购物车已达 99 件边界）与规格停售（INACTIVE）均优先拒绝（PRODUCT_UNAVAILABLE），不留局部状态。
        when(trading.cartItemForUpdate("u-1", "sku-unpub")).thenReturn(null);
        when(catalog.saleOffers(List.of("sku-unpub"))).thenReturn(List.of(offer("sku-unpub", "m-1", "s-1", 500L, 0L, "UNPUBLISHED", "ACTIVE")));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> cartCase.set("u-1", "sku-unpub", 1));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> cartCase.add("u-1", "sku-unpub", 1));
        when(trading.cartItemForUpdate("u-1", "sku-unpub")).thenReturn(new CartItemVO("u-1", "m-1", "sku-unpub", 99));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> cartCase.add("u-1", "sku-unpub", 1));

        when(trading.cartItemForUpdate("u-1", "sku-inactive")).thenReturn(null);
        when(catalog.saleOffers(List.of("sku-inactive"))).thenReturn(List.of(offer("sku-inactive", "m-1", "s-1", 500L, 0L, "PUBLISHED", "ACTIVE")));
        when(catalog.saleOffersForUpdate(List.of("sku-inactive"))).thenReturn(List.of(offer("sku-inactive", "m-1", "s-1", 500L, 0L, "PUBLISHED", "INACTIVE")));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> cartCase.add("u-1", "sku-inactive", 1));
        verify(trading, never()).setCart(anyString(), anyString(), anyString(), anyInt());
        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());

        // 4) add 累计后超库存：在写入 addCart 之前拒绝（STOCK_NOT_ENOUGH），绝不先写再失败。
        when(trading.cartItemForUpdate("u-1", "sku-stock")).thenReturn(new CartItemVO("u-1", "m-1", "sku-stock", 5));
        SkuOfferVO salable = offer("sku-stock", "m-1", "s-1", 500L, 0L, "PUBLISHED", "ACTIVE");
        when(catalog.saleOffers(List.of("sku-stock"))).thenReturn(List.of(salable));
        when(catalog.saleOffersForUpdate(List.of("sku-stock"))).thenReturn(List.of(salable));
        when(inventory.stocksForConfirmation(List.of("sku-stock"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-stock", 8, 1, 0)));
        assertAppCode(ResponseCode.STOCK_NOT_ENOUGH, () -> cartCase.add("u-1", "sku-stock", 3));
        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());

        // 5) 损坏的负库存状态（onHand < reserved）拒绝 STOCK_STATE_INVALID。
        when(inventory.stocksForConfirmation(List.of("sku-stock"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-stock", 2, 5, 0)));
        assertAppCode(ResponseCode.STOCK_STATE_INVALID, () -> cartCase.add("u-1", "sku-stock", 1));
        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());

        // 6) 正常加购严格遵守锁顺序：账号 -> 购物车锁 -> 现有条目 -> 报价提示 -> 商户资格 -> 报价行锁 -> 库存复核 -> 写购物车。
        clearInvocations(accounts, trading, catalog, merchants, inventory);
        when(inventory.stocksForConfirmation(List.of("sku-stock"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-stock", 20, 2, 0)));
        when(trading.addCart("u-1", "m-1", "sku-stock", 3)).thenReturn(8);
        cartCase.add("u-1", "sku-stock", 3);

        InOrder inOrder = inOrder(accounts, trading, catalog, merchants, inventory);
        inOrder.verify(accounts).requireActive("u-1");
        inOrder.verify(trading).lockCart("u-1");
        inOrder.verify(trading).cartItemForUpdate("u-1", "sku-stock");
        inOrder.verify(catalog).saleOffers(List.of("sku-stock"));
        inOrder.verify(merchants).requireActiveForNewTrade("m-1");
        inOrder.verify(catalog).saleOffersForUpdate(List.of("sku-stock"));
        inOrder.verify(inventory).stocksForConfirmation(List.of("sku-stock"));
        inOrder.verify(trading).addCart("u-1", "m-1", "sku-stock", 3);

        // 7) 减少购物车原数量仍允许（兼容下架/缺货后调减）。
        when(trading.cartItemForUpdate("u-1", "sku-unpub")).thenReturn(new CartItemVO("u-1", "m-1", "sku-unpub", 5));
        cartCase.set("u-1", "sku-unpub", 2);
        verify(trading).setCart("u-1", "m-1", "sku-unpub", 2);

        // 8) 商户停业（SUSPENDED）时拒绝 add 与 set 增购，仍允许 set 减购；跨商户库存不匹配拒绝 STOCK_STATE_INVALID。
        clearInvocations(trading, catalog, merchants, inventory);
        SkuOfferVO suspendedOffer = offer("sku-susp", "m-susp", "s-susp", 500L, 0L, "PUBLISHED", "ACTIVE");
        when(trading.cartItemForUpdate("u-1", "sku-susp")).thenReturn(new CartItemVO("u-1", "m-susp", "sku-susp", 3));
        when(catalog.saleOffers(List.of("sku-susp"))).thenReturn(List.of(suspendedOffer));
        doThrow(new AppException(ResponseCode.MERCHANT_SUSPENDED)).when(merchants).requireActiveForNewTrade("m-susp");
        assertAppCode(ResponseCode.MERCHANT_SUSPENDED, () -> cartCase.add("u-1", "sku-susp", 1));
        assertAppCode(ResponseCode.MERCHANT_SUSPENDED, () -> cartCase.set("u-1", "sku-susp", 5));
        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());
        verify(trading, never()).setCart(anyString(), anyString(), anyString(), anyInt());
        cartCase.set("u-1", "sku-susp", 2);
        verify(trading).setCart("u-1", "m-susp", "sku-susp", 2);

        when(trading.cartItemForUpdate("u-1", "sku-mismatch")).thenReturn(null);
        SkuOfferVO mismatchOffer = offer("sku-mismatch", "m-1", "s-1", 500L, 0L, "PUBLISHED", "ACTIVE");
        when(catalog.saleOffers(List.of("sku-mismatch"))).thenReturn(List.of(mismatchOffer));
        when(catalog.saleOffersForUpdate(List.of("sku-mismatch"))).thenReturn(List.of(mismatchOffer));
        when(inventory.stocksForConfirmation(List.of("sku-mismatch"))).thenReturn(List.of(new StockVO("m-other", "s-other", "sku-mismatch", 10, 0, 0)));
        assertAppCode(ResponseCode.STOCK_STATE_INVALID, () -> cartCase.add("u-1", "sku-mismatch", 1));
        assertAppCode(ResponseCode.STOCK_STATE_INVALID, () -> cartCase.set("u-1", "sku-mismatch", 1));
    }

    @Test
    @Timeout(15)
    void cartCaseConcurrentAddAndSetSerializeUnderCartLockWithZeroLostUpdates() throws Exception {
        // 使用真实 CartServiceImpl + 按用户串行化的内存锁仓储，验证并发 add/set 严格受库存与 99 件上界约束且无增量丢失。
        Map<String, ReentrantLock> userLocks = new ConcurrentHashMap<>();
        Map<String, Map<String, CartItemVO>> cartStore = new ConcurrentHashMap<>();
        ICartRepository inMemRepo = new ICartRepository() {
            @Override
            public void lockCart(String user) {
                userLocks.computeIfAbsent(user, k -> new ReentrantLock()).lock();
            }

            @Override
            public List<CartItemVO> cart(String user) {
                return List.copyOf(cartStore.getOrDefault(user, Map.of()).values());
            }

            @Override
            public int cartSizeForUpdate(String user) {
                return cartStore.getOrDefault(user, Map.of()).size();
            }

            @Override
            public CartItemVO cartItem(String user, String sku) {
                return cartStore.getOrDefault(user, Map.of()).get(sku);
            }

            @Override
            public void setCart(String user, String merchant, String sku, int quantity) {
                cartStore.computeIfAbsent(user, k -> new ConcurrentHashMap<>()).put(sku, new CartItemVO(user, merchant, sku, quantity));
            }

            @Override
            public void deleteCart(String user, String sku) {
                Map<String, CartItemVO> items = cartStore.get(user);
                if (items != null) items.remove(sku);
            }
        };

        CartServiceImpl realCartService = new CartServiceImpl(inMemRepo);
        ICatalogService catalog = mock(ICatalogService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        CartCaseImpl cartCase = new CartCaseImpl(realCartService, catalog, merchants, accounts, inventory);

        SkuOfferVO raceOffer = offer("sku-race", "m-1", "s-1", 500L, 0L, "PUBLISHED", "ACTIVE");
        when(catalog.saleOffers(List.of("sku-race"))).thenReturn(List.of(raceOffer));
        when(catalog.saleOffersForUpdate(List.of("sku-race"))).thenReturn(List.of(raceOffer));
        when(merchants.requireActiveForNewTrade("m-1")).thenReturn(activeMerchant("m-1", "s-1"));
        when(inventory.stocksForConfirmation(List.of("sku-race"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-race", 15, 0, 0)));

        int threads = 12;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch gate = new CountDownLatch(1);
        AtomicInteger succeeded = new AtomicInteger();
        AtomicInteger stockRejected = new AtomicInteger();
        try {
            List<Future<?>> futures = new ArrayList<>();
            for (int i = 0; i < threads; i++) {
                futures.add(
                    pool.submit(() -> {
                        awaitLatch(gate);
                        try {
                            cartCase.add("u-race", "sku-race", 2);
                            succeeded.incrementAndGet();
                        } catch (AppException e) {
                            assertEquals(ResponseCode.STOCK_NOT_ENOUGH.getCode(), e.getCode());
                            stockRejected.incrementAndGet();
                        } finally {
                            ReentrantLock lock = userLocks.get("u-race");
                            while (lock != null && lock.isHeldByCurrentThread()) {
                                lock.unlock();
                            }
                        }
                    })
                );
            }
            gate.countDown();
            for (Future<?> f : futures) {
                f.get(5, TimeUnit.SECONDS);
            }
        } finally {
            pool.shutdownNow();
        }

        // 12 线程各加购 2 件、实时可售库存 15 件：恰好 7 次成功（累计 14 件），5 次因库存不足拒绝，零更新丢失。
        assertEquals(7, succeeded.get());
        assertEquals(5, stockRejected.get());
        assertEquals(14, cartStore.get("u-race").get("sku-race").quantity());
    }
}
