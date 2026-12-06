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
import cn.bugstack.ai.domain.trading.adapter.repository.IOrderRepository;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.CheckoutItemEntity;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.CartItemVO;
import cn.bugstack.ai.domain.trading.model.valobj.CheckoutRequestVO;
import cn.bugstack.ai.domain.trading.service.ICartService;
import cn.bugstack.ai.domain.trading.service.IOrderDelayScheduler;
import cn.bugstack.ai.domain.trading.service.IOrderEventService;
import cn.bugstack.ai.domain.trading.service.IOrderExpiryCoordinator;
import cn.bugstack.ai.domain.trading.service.IOrderExpiryHandler;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.domain.trading.service.IOrderService;
import cn.bugstack.ai.domain.trading.service.impl.OrderServiceImpl;
import cn.bugstack.ai.infrastructure.redis.OrderDelayCoordinator;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.FulfillmentController;
import cn.bugstack.ai.trigger.job.OrderExpiryJob;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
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
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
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
        return new SkuOfferVO(skuId, "prod-" + skuId, merchantId, storeId, "商品-" + skuId, "默认规格", priceCent, version, productStatus, skuStatus, "", "", "daily");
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

    // ==================== 2. OrderDelayCoordinator 损坏载荷韧性与并发竞态 ====================

    @Test
    @Timeout(10)
    @SuppressWarnings("unchecked")
    void orderDelayCoordinatorIsolatesCorruptPayloadsAndContinuesHealthyPolling() throws Exception {
        RedissonClient security = mock(RedissonClient.class);
        RedissonClient cache = mock(RedissonClient.class);
        RBlockingDeque<String> deque = mock(RBlockingDeque.class);
        RDelayedQueue<String> delayedQueue = mock(RDelayedQueue.class);
        IOrderExpiryHandler handler = mock(IOrderExpiryHandler.class);
        when(cache.<String>getBlockingDeque("cs:w6:corrupt:delay:order-expire", StringCodec.INSTANCE)).thenReturn(deque);
        when(cache.getDelayedQueue(deque)).thenReturn(delayedQueue);

        CountDownLatch allHealthyConsumed = new CountDownLatch(1);
        CountDownLatch enteredWait = new CountDownLatch(1);
        AtomicInteger step = new AtomicInteger();
        String oversized = "x".repeat(65);
        when(deque.poll(2, TimeUnit.SECONDS)).thenAnswer(inv -> {
            int s = step.incrementAndGet();
            return switch (s) {
                case 1 -> "ord-bad\r\nLOG_INJECTION_PAYLOAD";
                case 2 -> "ord-null\u0000corrupt";
                case 3 -> "ord with spaces";
                case 4 -> oversized;
                case 5 -> "ord-healthy-1";
                case 6 -> throw new IllegalStateException("PRIVATE corrupt redis frame secret_key=XYZ");
                case 7 -> "ord-healthy-2";
                default -> {
                    enteredWait.countDown();
                    new CountDownLatch(1).await();
                    yield null;
                }
            };
        });

        List<String> handled = new CopyOnWriteArrayList<>();
        doAnswer(inv -> {
            String orderId = inv.getArgument(0);
            handled.add(orderId);
            if ("ord-healthy-2".equals(orderId)) {
                allHealthyConsumed.countDown();
            }
            return null;
        })
            .when(handler)
            .expire(anyString());

        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", new RedisClients(security, cache, "cs:w6:corrupt"));
        beans.registerSingleton("expiryHandler", handler);
        OrderDelayCoordinator coordinator = new OrderDelayCoordinator(
            beans.getBeanProvider(RedisClients.class),
            beans.getBeanProvider(IOrderExpiryHandler.class),
            beans.getBeanProvider(ICampusRedisPort.class)
        );
        ReflectionTestUtils.setField(coordinator, "initialPollBackoffMs", 5L);
        ReflectionTestUtils.setField(coordinator, "maxPollBackoffMs", 15L);

        // 入队与取消入口也必须拦截控制字符、内部空白与超长损坏载荷，零 Redis 污染。
        coordinator.offerNow("ord\nbad", 60);
        coordinator.offerNow("ord\u0000bad", 60);
        coordinator.offerNow("ord bad", 60);
        coordinator.offerNow(oversized, 60);
        coordinator.cancelNow("ord\r\nbad");
        assertEquals(5L, coordinator.skippedCount());
        verifyNoInteractions(delayedQueue, deque);

        Logger logger = (Logger) LoggerFactory.getLogger(OrderDelayCoordinator.class);
        ListAppender<ILoggingEvent> capture = new ListAppender<>();
        capture.start();
        logger.addAppender(capture);
        try {
            coordinator.start();
            assertTrue(allHealthyConsumed.await(5, TimeUnit.SECONDS), "损坏载荷与瞬时故障后必须继续消费健康订单");
            assertTrue(enteredWait.await(5, TimeUnit.SECONDS));
            assertEquals(List.of("ord-healthy-1", "ord-healthy-2"), handled);
            assertEquals(2L, coordinator.expiredHandledCount());
            assertEquals(1L, coordinator.redisFailures());
            assertEquals(9L, coordinator.skippedCount(), "5 次非法入参 + 4 条队列损坏消息均应跳过并计数");

            for (ILoggingEvent event : capture.list) {
                String msg = event.getFormattedMessage();
                assertFalse(msg.contains("LOG_INJECTION_PAYLOAD"), "损坏载荷原文不得进入日志");
                assertFalse(msg.contains("secret_key=XYZ"), "下游异常原文不得进入日志");
                assertFalse(msg.contains("PRIVATE"));
            }
        } finally {
            coordinator.stop();
            logger.detachAppender(capture);
            capture.stop();
        }

        assertFalse(coordinator.isRunning());
        assertFalse(isThreadAlive(coordinator.workerThreadName()));
        verify(delayedQueue, times(1)).destroy();
    }

    @Test
    @Timeout(15)
    @SuppressWarnings("unchecked")
    void orderDelayCoordinatorEnqueuePollShutdownRaceLeaksZeroThreadsAndPreservesInterrupt() throws Exception {
        RedissonClient security = mock(RedissonClient.class);
        RedissonClient cache = mock(RedissonClient.class);
        RBlockingDeque<String> deque = mock(RBlockingDeque.class);
        AtomicInteger createdQueues = new AtomicInteger();
        AtomicInteger destroyedQueues = new AtomicInteger();
        when(cache.<String>getBlockingDeque("cs:w6:race:delay:order-expire", StringCodec.INSTANCE)).thenReturn(deque);
        when(deque.poll(2, TimeUnit.SECONDS)).thenAnswer(inv -> {
            Thread.sleep(20);
            return "ord-polled-1";
        });
        when(cache.getDelayedQueue(deque)).thenAnswer(inv -> {
            createdQueues.incrementAndGet();
            RDelayedQueue<String> q = mock(RDelayedQueue.class);
            doAnswer(d -> {
                destroyedQueues.incrementAndGet();
                return null;
            })
                .when(q)
                .destroy();
            return q;
        });

        IOrderExpiryHandler handler = mock(IOrderExpiryHandler.class);
        ExecutorService pool = Executors.newFixedThreadPool(4);
        try {
            for (int round = 0; round < 8; round++) {
                DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
                beans.registerSingleton("redisClients", new RedisClients(security, cache, "cs:w6:race"));
                beans.registerSingleton("expiryHandler", handler);
                OrderDelayCoordinator coordinator = new OrderDelayCoordinator(
                    beans.getBeanProvider(RedisClients.class),
                    beans.getBeanProvider(IOrderExpiryHandler.class),
                    beans.getBeanProvider(ICampusRedisPort.class)
                );

                CountDownLatch gate = new CountDownLatch(1);
                Future<?> fStart = pool.submit(() -> {
                    awaitLatch(gate);
                    coordinator.start();
                });
                Future<?> fOffer = pool.submit(() -> {
                    awaitLatch(gate);
                    for (int i = 0; i < 15; i++) {
                        coordinator.offerNow("ord-r-" + i, 60);
                    }
                });
                Future<?> fCancel = pool.submit(() -> {
                    awaitLatch(gate);
                    for (int i = 0; i < 15; i++) {
                        coordinator.cancelNow("ord-r-" + i);
                    }
                });
                Future<?> fStop = pool.submit(() -> {
                    awaitLatch(gate);
                    coordinator.stop();
                });
                gate.countDown();
                fStart.get(5, TimeUnit.SECONDS);
                fOffer.get(5, TimeUnit.SECONDS);
                fCancel.get(5, TimeUnit.SECONDS);
                fStop.get(5, TimeUnit.SECONDS);
                coordinator.stop();

                assertFalse(coordinator.isRunning());
                assertFalse(isThreadAlive(coordinator.workerThreadName()), "并发停机后不得遗留后台线程");
            }
            assertEquals(createdQueues.get(), destroyedQueues.get(), "每个创建的 RDelayedQueue 必须被销毁，零泄漏");
        } finally {
            pool.shutdownNow();
        }

        // 调用 stop() 时若当前线程在 join 中被中断，必须保留当前线程的中断标志位。
        RBlockingDeque<String> slowDeque = mock(RBlockingDeque.class);
        CountDownLatch workerBlocked = new CountDownLatch(1);
        CountDownLatch releaseWorker = new CountDownLatch(1);
        when(cache.<String>getBlockingDeque("cs:w6:int:delay:order-expire", StringCodec.INSTANCE)).thenReturn(slowDeque);
        when(slowDeque.poll(2, TimeUnit.SECONDS)).thenAnswer(inv -> {
            workerBlocked.countDown();
            while (releaseWorker.getCount() > 0) {
                try {
                    releaseWorker.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException ignored) {
                    // 故意延迟退出，强制触发 stop() 中 t.join(...) 捕获 InterruptedException。
                }
            }
            return null;
        });
        DefaultListableBeanFactory intBeans = new DefaultListableBeanFactory();
        intBeans.registerSingleton("redisClients", new RedisClients(security, cache, "cs:w6:int"));
        OrderDelayCoordinator intCoordinator = new OrderDelayCoordinator(
            intBeans.getBeanProvider(RedisClients.class),
            intBeans.getBeanProvider(IOrderExpiryHandler.class),
            intBeans.getBeanProvider(ICampusRedisPort.class)
        );
        intCoordinator.start();
        assertTrue(workerBlocked.await(5, TimeUnit.SECONDS));
        Thread.currentThread().interrupt();
        try {
            intCoordinator.stop();
            assertTrue(Thread.currentThread().isInterrupted(), "stop() join 被中断时必须恢复当前线程的中断标志");
        } finally {
            Thread.interrupted();
            releaseWorker.countDown();
            intCoordinator.stop();
        }
        assertFalse(isThreadAlive(intCoordinator.workerThreadName()));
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
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), controller.prepare("bad\nm", "bad\no", p).getCode());
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), controller.ready("bad\nm", "bad\no", p).getCode());
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), controller.token("bad\no", p).getCode());
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), controller.verify("bad\nm", "bad\no", null, p).getCode());
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), controller.verify("bad\nm", "bad\no", badBody, p).getCode());
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), controller.quickVerify("bad\nm", null, p).getCode());
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), controller.quickVerify("bad\nm", badBody, p).getCode());
        }
        verifyNoInteractions(lifecycle);
    }

    @Test
    void fulfillmentControllerRejectsMalformedInputsWithZeroSecretEchoAndPreservesValidContract() {
        IOrderLifecycleCase lifecycle = mock(IOrderLifecycleCase.class);
        FulfillmentController controller = new FulfillmentController();
        ReflectionTestUtils.setField(controller, "lifecycle", lifecycle);

        Logger logger = (Logger) LoggerFactory.getLogger(FulfillmentController.class);
        ListAppender<ILoggingEvent> capture = new ListAppender<>();
        capture.start();
        logger.addAppender(capture);
        try {
            Principal clerk = principal(" clerk-1 ");
            List<Response<?>> rejected = new ArrayList<>();

            // 1) orderId / merchantId 控制字符、空白与超长拒绝
            rejected.add(controller.prepare("m\r\n1", "ord-1", clerk));
            rejected.add(controller.ready("m-1", "ord\u00001", clerk));
            rejected.add(controller.token("ord 1", clerk));
            rejected.add(controller.token("o".repeat(65), clerk));
            rejected.add(controller.verify("m".repeat(65), "ord-1", new VerifyPickupRequestDTO("654321"), clerk));
            rejected.add(controller.verify("m-1", "ord-1", null, clerk));
            rejected.add(controller.quickVerify("m-1", null, clerk));

            // 2) 6 位自提码与 QR 载荷控制字符、超长及格式非法拒绝
            List<String> invalidQuickTokens = List.of(
                "",
                "   ",
                "123456\n",
                "123456\u0000",
                "12345",
                "1234567",
                "SECRET_RAW_TOKEN_999",
                "CS1|ord-1|SECRET_QR_TOK|extra",
                "CS1||SECRET_QR_TOK",
                "CS1|ord-1|",
                "CS1|" + "o".repeat(65) + "|tok",
                "CS1|ord-1|" + "S".repeat(129),
                "CS1|ord-1|SECRET_QR\r\nINJECT"
            );
            for (String bad : invalidQuickTokens) {
                rejected.add(controller.quickVerify("m-1", new VerifyPickupRequestDTO(bad), clerk));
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
                rejected.add(controller.verify("m-1", "ord-1", new VerifyPickupRequestDTO(bad), clerk));
            }

            for (Response<?> res : rejected) {
                assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), res.getCode());
                assertEquals(ResponseCode.ILLEGAL_PARAMETER.getInfo(), res.getInfo());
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
            Response<OrderResponseDTO> v2 = controller.verify("m-1", "ord-1", new VerifyPickupRequestDTO("CS1|ord-1|tok_valid_43chars"), clerk);
            Response<OrderResponseDTO> q1 = controller.quickVerify(" m-1 ", new VerifyPickupRequestDTO("882910"), clerk);
            Response<OrderResponseDTO> q2 = controller.quickVerify("m-1", new VerifyPickupRequestDTO("CS1|ord-1|tok_valid_43chars"), clerk);
            assertEquals(ResponseCode.SUCCESS.getCode(), v1.getCode());
            assertEquals(ResponseCode.SUCCESS.getCode(), v2.getCode());
            assertEquals(ResponseCode.SUCCESS.getCode(), q1.getCode());
            assertEquals(ResponseCode.SUCCESS.getCode(), q2.getCode());

            // 4) 下游抛出包含敏感自提码/令牌的未预期异常时，响应 info 与日志均零回显敏感明文
            when(lifecycle.verifyPickup("clerk-1", "m-1", "ord-err", "tok_valid_43chars")).thenThrow(
                new IllegalStateException("DB error pin=882910 qr=CS1|ord-err|SECRET_UNEXPECTED_QR")
            );
            Response<OrderResponseDTO> unexpected = controller.verify("m-1", "ord-err", new VerifyPickupRequestDTO("tok_valid_43chars"), clerk);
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
                "tok_valid_43chars",
                "INJECT"
            );
            for (Response<?> res : rejected) {
                for (String secret : forbiddenSecrets) {
                    assertFalse(res.getInfo().contains(secret), "错误响应 info 不得回显凭证敏感内容: " + secret);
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
        IOrderDelayScheduler delayScheduler = mock(IOrderDelayScheduler.class);

        CheckoutCaseImpl checkout = new CheckoutCaseImpl(accounts, merchants, catalog, inventory, trading, events, cart, query, FIXED_CLOCK);
        ReflectionTestUtils.setField(checkout, "delayScheduler", delayScheduler);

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
            List.of(
                new CheckoutItemEntity("sku-z", 3, 300L, 3L),
                new CheckoutItemEntity("sku-a", 1, 100L, 1L),
                new CheckoutItemEntity("sku-m", 2, 200L, 2L)
            ),
            "idem-order-1"
        );
        assertEquals(1400L, result.totalCent());
        assertEquals(expectedSortedSkus, result.items().stream().map(OrderItemEntity::skuId).toList());

        InOrder inOrder = inOrder(accounts, trading, cart, merchants, catalog, inventory, events, delayScheduler, query);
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
        inOrder.verify(cart).consumeCart(eq("buyer-1"), anyList());
        inOrder.verify(trading).finishCheckout("buyer-1", "idem-order-1", createdOrder.get().getId());
        inOrder.verify(events).record(createdOrder.get().getId(), null, "ORDER_CREATED", "buyer-1", "BUYER", "");
        inOrder.verify(delayScheduler).scheduleOrderExpiryAfterCommit(createdOrder.get().getId(), 900L);
        inOrder.verify(query).view(createdOrder.get());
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
            checkout.checkout("buyer-1", "merchant-1", List.of(new CheckoutItemEntity("sku-a", 2, (Long.MAX_VALUE / 2) + 1, 0L)), "k-mul-ovf")
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            checkout.checkout(
                "buyer-1",
                "merchant-1",
                List.of(
                    new CheckoutItemEntity("sku-a", 1, (Long.MAX_VALUE / 2) + 10, 0L),
                    new CheckoutItemEntity("sku-b", 1, (Long.MAX_VALUE / 2) + 10, 0L)
                ),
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
        when(catalog.saleOffersForUpdate(List.of("sku-off"))).thenReturn(
            List.of(offer("sku-off", "merchant-1", "store-1", 500L, 0L, "PUBLISHED", "INACTIVE"))
        );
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
        verify(trading, never()).create(anyString(), anyString(), anyString(), anyString(), anyString(), anyString(), anyString(), anyString(), anyList(), any());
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

        // 2) add 累加超 99 或 int 溢出：在调用 addCart 前直接拦截（CART_QUANTITY_LIMIT），零局部写入。
        when(trading.cartItemForUpdate("u-1", "sku-cap")).thenReturn(new CartItemVO("u-1", "m-1", "sku-cap", 95));
        assertAppCode(ResponseCode.CART_QUANTITY_LIMIT, () -> cartCase.add("u-1", "sku-cap", 5));
        when(trading.cartItemForUpdate("u-1", "sku-ovf")).thenReturn(new CartItemVO("u-1", "m-1", "sku-ovf", Integer.MAX_VALUE));
        assertAppCode(ResponseCode.CART_QUANTITY_LIMIT, () -> cartCase.add("u-1", "sku-ovf", 1));
        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());
        verifyNoInteractions(catalog, merchants, inventory);

        // 3) 商品下架（UNPUBLISHED）与规格停售（INACTIVE）均拒绝（PRODUCT_UNAVAILABLE），不留局部状态。
        when(trading.cartItemForUpdate("u-1", "sku-unpub")).thenReturn(null);
        when(catalog.saleOffers(List.of("sku-unpub"))).thenReturn(
            List.of(offer("sku-unpub", "m-1", "s-1", 500L, 0L, "UNPUBLISHED", "ACTIVE"))
        );
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> cartCase.set("u-1", "sku-unpub", 1));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> cartCase.add("u-1", "sku-unpub", 1));

        when(trading.cartItemForUpdate("u-1", "sku-inactive")).thenReturn(null);
        when(catalog.saleOffers(List.of("sku-inactive"))).thenReturn(
            List.of(offer("sku-inactive", "m-1", "s-1", 500L, 0L, "PUBLISHED", "ACTIVE"))
        );
        when(catalog.saleOffersForUpdate(List.of("sku-inactive"))).thenReturn(
            List.of(offer("sku-inactive", "m-1", "s-1", 500L, 0L, "PUBLISHED", "INACTIVE"))
        );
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
    }
}
