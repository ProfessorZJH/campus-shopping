package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.trading.IOrderLifecycleCase;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.trading.service.IOrderExpiryHandler;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.infrastructure.redis.CampusRedisHub;
import cn.bugstack.ai.infrastructure.redis.OrderDelayCoordinator;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.job.OrderExpiryJob;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.lang.reflect.Method;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiConsumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.redisson.api.RBatch;
import org.redisson.api.RBlockingDeque;
import org.redisson.api.RDelayedQueue;
import org.redisson.api.RFuture;
import org.redisson.api.RScoredSortedSet;
import org.redisson.api.RScoredSortedSetAsync;
import org.redisson.api.RTopic;
import org.redisson.api.RedissonClient;
import org.redisson.api.listener.MessageListener;
import org.redisson.client.codec.StringCodec;
import org.redisson.client.protocol.ScoredEntry;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * Wave 3 Track 3A 高强度回归与并发韧性测试：
 * 覆盖 CampusRedisHub 解耦后的无 Redis/Redis 异常降级、热榜并发衰减、Pub/Sub 脱敏与并发扇出隔离、
 * OrderDelayCoordinator 停机句柄隔离及 OrderExpiryJob 毒单指数退避与 >512 有界防活锁驱逐。
 */
class RedisHubAndDelayResilienceTest {

    private static final Instant BASE_TIME = Instant.parse("2026-12-06T08:00:00Z");
    private final ObjectMapper mapper = new ObjectMapper();

    @AfterEach
    void cleanupTransactionSync() {
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.clearSynchronization();
        }
    }

    @Test
    void campusRedisHubDegradedModeWithNoRedisAndThrowingRedisCoversAllPillarsAndDiagnostics() {
        // 1) 无 Redis 降级模式：所有安全、榜单、足迹、游标与时间过期语义均可正常工作。
        MutableClock localClock = new MutableClock(BASE_TIME);
        DefaultListableBeanFactory emptyBeans = new DefaultListableBeanFactory();
        CampusRedisHub localHub = new CampusRedisHub(emptyBeans.getBeanProvider(RedisClients.class), mapper, null, localClock);
        try {
            assertEquals("A-101", localHub.nextPickupQueueCode("store-1"));
            assertEquals("A-102", localHub.nextPickupQueueCode("store-1"));
            assertEquals("A-101", localHub.nextPickupQueueCode(" "));

            localHub.storePickupPin("m-1", "123456", "ord-1", "tok-1", 30);
            assertEquals("ord-1|tok-1", localHub.peekOrConsumePickupPin("m-1", "123456", false));
            localClock.advance(Duration.ofSeconds(31));
            assertNull(localHub.peekOrConsumePickupPin("m-1", "123456", true), "过期核销码必须自动失效");

            for (int i = 0; i < 5; i++) {
                localHub.recordPinFailure("m-1", "clerk-1");
            }
            AppException locked = assertThrows(AppException.class, () -> localHub.checkPinBruteForce("m-1", "clerk-1"));
            assertEquals(ResponseCode.AUTH_RATE_LIMITED.getCode(), locked.getCode());
            localClock.advance(Duration.ofSeconds(181));
            assertDoesNotThrow(() -> localHub.checkPinBruteForce("m-1", "clerk-1"), "180s 锁定期满应自动解除");

            assertEquals(0L, localHub.recordRateViolationAndMaybeBan("10.1.2.3"));
            assertEquals(0L, localHub.recordRateViolationAndMaybeBan("10.1.2.3"));
            assertEquals(300L, localHub.recordRateViolationAndMaybeBan("10.1.2.3"));
            assertTrue(localHub.isIpBanned("10.1.2.3"));
            localClock.advance(Duration.ofSeconds(301));
            assertFalse(localHub.isIpBanned("10.1.2.3"), "300s 封禁期满应自动解封");

            Map<String, String> nullableCategories = new HashMap<>();
            nullableCategories.put("p-1", null);
            nullableCategories.put(null, "drink");
            Map<String, Integer> nullableQuantities = new HashMap<>();
            nullableQuantities.put("p-1", null);
            nullableQuantities.put("p-2", 3);
            localHub.recordOrderPaid(List.of("p-1", "p-2", " "), nullableCategories, nullableQuantities);
            localHub.recordSearchKeyword("热拿铁");
            localHub.recordFootprint("u-1", "p-1");
            localHub.recordFootprint("u-1", "p-2");

            assertEquals(List.of("p-2", "p-1"), localHub.topSellingProductIds(5));
            assertEquals(List.of("热拿铁"), localHub.topHotKeywords(5));
            assertEquals(List.of("p-1"), localHub.coPurchasedProductIds("p-2", 5));
            assertEquals(List.of("p-2", "p-1"), localHub.recentFootprintProductIds("u-1", 5));
            assertEquals(0L, localHub.degradedRedisFallbacks(), "无 Redis 配置模式不应误报 Redis 故障降级");
            assertTrue(localHub.hotRankingFallbackHits() >= 2L, "本地热榜读应准确计入 hotRankingFallbackHits");

            localHub.saveExpiryCursor("ord-cursor-1");
            assertEquals("ord-cursor-1", localHub.loadExpiryCursor());
        } finally {
            localHub.shutdown();
        }

        // 2) 已配置 Redis 但全部操作抛出 RuntimeException：自动降级至本地且准确累计降级计数与补偿重试，绝不双计安全指标。
        MutableClock outageClock = new MutableClock(BASE_TIME);
        RedissonClient brokenSecurity = mock(RedissonClient.class, inv -> {
            throw new IllegalStateException("redis-security-outage");
        });
        RedissonClient brokenCache = mock(RedissonClient.class, inv -> {
            throw new IllegalStateException("redis-cache-outage");
        });
        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", new RedisClients(brokenSecurity, brokenCache, "cs:test:outage"));

        CampusRedisHub outageHub = new CampusRedisHub(beans.getBeanProvider(RedisClients.class), mapper, null, outageClock);
        outageHub.configureRetry(16, 3, 5_000L);
        List<Map<String, Object>> localEvents = new CopyOnWriteArrayList<>();
        try (AutoCloseable ignored = outageHub.subscribeRealtimeEvents((ch, payload) -> localEvents.add(payload))) {
            assertEquals("A-101", outageHub.nextPickupQueueCode("s-1"));
            outageHub.storePickupPin("m-1", "654321", "ord-2", "raw-tok", 60);
            assertEquals("ord-2|raw-tok", outageHub.peekOrConsumePickupPin("m-1", "654321", true));
            for (int i = 0; i < 5; i++) {
                outageHub.recordPinFailure("m-1", "clerk-2");
            }
            assertThrows(AppException.class, () -> outageHub.checkPinBruteForce("m-1", "clerk-2"));

            outageHub.recordCrawlerBlocked("10.9.9.1");
            outageHub.recordOrderBrushBlocked();
            assertEquals(0L, outageHub.recordRateViolationAndMaybeBan("10.9.9.2"));
            assertEquals(0L, outageHub.recordRateViolationAndMaybeBan("10.9.9.2"));
            assertEquals(300L, outageHub.recordRateViolationAndMaybeBan("10.9.9.2"));
            assertTrue(outageHub.isIpBanned("10.9.9.2"));

            Map<String, String> nullCat = new HashMap<>();
            nullCat.put("p-a", null);
            Map<String, Integer> nullQty = new HashMap<>();
            nullQty.put("p-a", null);
            outageHub.recordOrderPaid(List.of("p-a", "p-b"), nullCat, nullQty);
            outageHub.recordSearchKeyword("乌龙茶");
            outageHub.recordFootprint("u-outage", "p-a");
            assertEquals(List.of("p-a", "p-b"), outageHub.topSellingProductIds(5));
            assertEquals(List.of("乌龙茶"), outageHub.topHotKeywords(5));
            assertEquals(List.of("p-b"), outageHub.coPurchasedProductIds("p-a", 5));
            assertEquals(List.of("p-a"), outageHub.recentFootprintProductIds("u-outage", 5));

            outageHub.saveExpiryCursor("ord-outage-9");
            assertEquals("ord-outage-9", outageHub.loadExpiryCursor());

            Map<String, Object> eventPayload = new LinkedHashMap<>();
            eventPayload.put("type", "ORDER_PAID");
            eventPayload.put("orderId", "ord-outage-1");
            eventPayload.put("paymentChannel", null);
            outageHub.publishRealtimeEventAfterCommit("user:u-outage", eventPayload);

            assertEquals(1, localEvents.size(), "Redis 广播异常时必须立即本地扇出");
            assertEquals("ord-outage-1", localEvents.get(0).get("orderId"));
            assertTrue(localEvents.get(0).containsKey("paymentChannel"));
            assertNull(localEvents.get(0).get("paymentChannel"));
            assertEquals(1, outageHub.pendingAsyncRetries(), "仅 realtime_publish 应入队补偿重试，非幂等 sales_rank ZINCRBY 绝不重试");
            assertEquals(1L, outageHub.asyncRetryQueued());

            var telemetry = outageHub.telemetry();
            assertTrue(telemetry.redisEnabled());
            assertFalse(telemetry.securityConnected());
            assertFalse(telemetry.cacheConnected());
            assertEquals(1L, telemetry.crawlerBlockedCount(), "Redis 故障降级不得重复累加防爬计数");
            assertEquals(1L, telemetry.orderBrushBlockedCount(), "Redis 故障降级不得重复累加防刷计数");
            assertEquals(3L, telemetry.rateLimitedCount(), "Redis 故障降级不得重复累加限流计数");
            assertEquals(1L, telemetry.pinLockoutCount(), "Redis 故障降级不得重复累加核销锁定计数");
            assertTrue(outageHub.degradedRedisFallbacks() >= 15L, "所有 Redis 异常降级路径均应累计诊断计数");
            assertTrue(outageHub.hotRankingFallbackHits() >= 4L);
        } catch (Exception e) {
            fail(e);
        } finally {
            outageHub.shutdown();
        }

        assertEquals(0, outageHub.pendingAsyncRetries(), "@PreDestroy 后待重试队列必须清零");
        assertEquals(1L, outageHub.asyncRetryDropped(), "@PreDestroy 取消的待重试任务必须计入丢弃统计");
        assertFalse(isThreadAlive(outageHub.retryThreadName()), "@PreDestroy 后不得残留本实例的 campus-redis-retry 守护线程");
    }

    @Test
    @SuppressWarnings("unchecked")
    void campusRedisHubRealtimePayloadSanitizationMalformedTopicDropAndPostShutdownIsolation() throws Exception {
        RedissonClient security = mock(RedissonClient.class);
        RedissonClient cache = mock(RedissonClient.class);
        RTopic topic = mock(RTopic.class);
        when(cache.getTopic("cs:test:rt:topic:rt", StringCodec.INSTANCE)).thenReturn(topic);
        ArgumentCaptor<MessageListener<String>> listenerCaptor = ArgumentCaptor.forClass(MessageListener.class);
        when(topic.addListener(eq(String.class), listenerCaptor.capture())).thenReturn(42);
        when(topic.publish(anyString())).thenAnswer(inv -> {
            // 模拟 Redis Pub/Sub 将序列化后的消息投递回已注册监听器。
            listenerCaptor.getValue().onMessage("cs:test:rt:topic:rt", inv.getArgument(0));
            return 1L;
        });

        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", new RedisClients(security, cache, "cs:test:rt"));
        CampusRedisHub hub = new CampusRedisHub(beans.getBeanProvider(RedisClients.class), mapper, null, new MutableClock(BASE_TIME));

        List<Map<String, Object>> received = new CopyOnWriteArrayList<>();
        try {
            AutoCloseable sub = hub.subscribeRealtimeEvents((ch, payload) -> received.add(payload));

            // 1) 非法入参应安全丢弃并计数。
            hub.publishRealtimeEventAfterCommit(null, Map.of("type", "X"));
            hub.publishRealtimeEventAfterCommit("   ", Map.of("type", "X"));
            hub.publishRealtimeEventAfterCommit("user:u1", null);
            assertEquals(3L, hub.realtimeDroppedPayloads());

            // 2) 出站负载包含敏感键、null 键与合法 null 业务值：零 NPE，脱敏后不含敏感键，并保留合法业务字段。
            Map<String, Object> dirty = new LinkedHashMap<>();
            dirty.put("type", "ORDER_READY");
            dirty.put("pickupCode", "A-108");
            dirty.put("paymentChannel", null);
            dirty.put("rawToken", "SECRET_RAW");
            dirty.put("pinCode", "987654");
            dirty.put(null, "ignored-null-key");
            Map<String, Object> nested = new LinkedHashMap<>();
            nested.put("name", "冰美式");
            nested.put("secretKey", "NESTED_SECRET");
            dirty.put("items", List.of(nested));

            hub.publishRealtimeEventAfterCommit("user:u1", dirty);
            assertEquals(1, received.size());
            Map<String, Object> clean = received.get(0);
            assertEquals("ORDER_READY", clean.get("type"));
            assertEquals("A-108", clean.get("pickupCode"));
            assertTrue(clean.containsKey("paymentChannel"));
            assertNull(clean.get("paymentChannel"));
            assertFalse(clean.containsKey("rawToken"));
            assertFalse(clean.containsKey("pinCode"));
            @SuppressWarnings("unchecked")
            List<Map<String, Object>> items = (List<Map<String, Object>>) clean.get("items");
            assertEquals("冰美式", items.get(0).get("name"));
            assertFalse(items.get(0).containsKey("secretKey"));
            assertTrue(hub.realtimeSanitizedPayloads() >= 1L);

            // 3) 入站畸形 Redis Topic 消息应丢弃并累计；入站含敏感键的消息应二次脱敏。
            MessageListener<String> topicListener = listenerCaptor.getValue();
            topicListener.onMessage("cs:test:rt:topic:rt", "");
            topicListener.onMessage("cs:test:rt:topic:rt", "{not-json");
            topicListener.onMessage("cs:test:rt:topic:rt", "{\"channelKey\":\" \",\"payload\":{}}");
            topicListener.onMessage("cs:test:rt:topic:rt", "{\"channelKey\":\"user:u1\",\"payload\":\"not-a-map\"}");
            assertEquals(7L, hub.realtimeDroppedPayloads());

            long sanitizedBeforeInbound = hub.realtimeSanitizedPayloads();
            topicListener.onMessage(
                "cs:test:rt:topic:rt",
                "{\"channelKey\":\"user:u1\",\"payload\":{\"type\":\"PING\",\"password\":\"p@ss\",\"pin_code\":\"111222\"}}"
            );
            assertEquals(2, received.size());
            assertEquals("PING", received.get(1).get("type"));
            assertFalse(received.get(1).containsKey("password"));
            assertFalse(received.get(1).containsKey("pin_code"));
            assertEquals(sanitizedBeforeInbound + 1L, hub.realtimeSanitizedPayloads());

            // 4) 有界本地重试队列过载保护：maxQueueSize=2 时并发溢出的失败广播应被快速丢弃。
            hub.configureRetry(2, 2, 5_000L);
            when(topic.publish(anyString())).thenThrow(new RuntimeException("broker-down"));
            for (int i = 0; i < 6; i++) {
                hub.publishRealtimeEventAfterCommit("user:u1", Map.of("seq", i));
            }
            assertEquals(2, hub.pendingAsyncRetries(), "排队重试数不得突破 maxQueueSize=2");
            assertEquals(4L, hub.asyncRetryDropped(), "超出有界容量的 4 条补偿任务必须立即丢弃");

            sub.close();
        } finally {
            hub.shutdown();
        }

        // 5) 停机后隔离：不得再注册 RTopic 监听器、不得重启重试线程池、晚到广播直接丢弃。
        verify(topic, times(1)).removeListener(42);
        long droppedBeforeAfterStop = hub.realtimeDroppedPayloads();
        hub.publishRealtimeEventAfterCommit("user:u1", Map.of("type", "LATE"));
        assertEquals(droppedBeforeAfterStop + 1L, hub.realtimeDroppedPayloads());
        assertEquals(0, hub.pendingAsyncRetries());

        AutoCloseable lateSub = hub.subscribeRealtimeEvents((ch, payload) -> fail("停机后订阅不应生效"));
        lateSub.close();
        verify(topic, times(1)).addListener(eq(String.class), any(MessageListener.class));
        assertEquals(0, hub.telemetry().activeRealtimeSubscribers());
        assertFalse(isThreadAlive(hub.retryThreadName()));
    }

    @Test
    @SuppressWarnings("unchecked")
    void campusRedisHubConcurrentHotRankingWritesReadsAndUtcDayBucketDecayStability() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-01T00:30:00Z"));
        DefaultListableBeanFactory emptyBeans = new DefaultListableBeanFactory();
        CampusRedisHub hub = new CampusRedisHub(emptyBeans.getBeanProvider(RedisClients.class), mapper, null, clock);
        hub.configureRanking(7, 3.0d);

        int writerThreads = 8;
        int readerThreads = 4;
        ExecutorService pool = Executors.newFixedThreadPool(writerThreads + readerThreads);
        CountDownLatch startGate = new CountDownLatch(1);
        AtomicBoolean stopReaders = new AtomicBoolean(false);
        AtomicReference<Throwable> failure = new AtomicReference<>();

        try {
            // Day 0 写入老热品与老热词（大量历史分，随后推进 6 天权重衰减至 2^(-6/3) = 0.25）。
            hub.recordOrderPaid(List.of("p-legacy"), Map.of("p-legacy", "drink"), Map.of("p-legacy", 100));
            for (int i = 0; i < 40; i++) {
                hub.recordSearchKeyword("旧爆款词");
            }
            // 跨 18 天推进写入高基数历史桶，验证老桶裁剪与多日 UTC 边界稳定。
            for (int day = 1; day <= 12; day++) {
                clock.advance(Duration.ofDays(1));
                hub.recordOrderPaid(List.of("p-stale-" + day), Map.of(), Map.of("p-stale-" + day, 2));
                hub.recordSearchKeyword("历史词" + day);
            }
            // 再回到今日基准：在当前 UTC 日并发高压写入 + 并发读取。
            clock.advance(Duration.ofDays(6));

            List<Future<?>> readers = new ArrayList<>();
            for (int r = 0; r < readerThreads; r++) {
                readers.add(
                    pool.submit(() -> {
                        try {
                            assertTrue(startGate.await(5, TimeUnit.SECONDS));
                            while (!stopReaders.get()) {
                                List<String> topSales = hub.topDecayedSellingProductIds(10, 7);
                                List<String> topWords = hub.topDecayedHotKeywords(10, 7);
                                hub.coPurchasedProductIds("p-hot-0", 10);
                                hub.recentFootprintProductIds("u-0", 10);
                                assertTrue(topSales.size() <= 10);
                                assertTrue(topWords.size() <= 10);
                            }
                        } catch (Throwable err) {
                            failure.compareAndSet(null, err);
                        }
                    })
                );
            }

            List<Future<?>> writers = new ArrayList<>();
            for (int w = 0; w < writerThreads; w++) {
                final int workerId = w;
                writers.add(
                    pool.submit(() -> {
                        try {
                            assertTrue(startGate.await(5, TimeUnit.SECONDS));
                            for (int i = 0; i < 60; i++) {
                                String hotProduct = "p-hot-" + (i % 5);
                                String peerProduct = "p-peer-" + (workerId % 4);
                                hub.recordOrderPaid(List.of(hotProduct, peerProduct), Map.of(hotProduct, "drink"), Map.of(hotProduct, 2, peerProduct, 1));
                                hub.recordSearchKeyword("并发热词-" + (i % 6));
                                hub.recordFootprint("u-" + workerId, hotProduct);
                            }
                            // 额外写入高基数长尾词，验证有界结构稳定不抛异常。
                            for (int j = 0; j < 350; j++) {
                                hub.recordSearchKeyword("长尾词-" + workerId + "-" + j);
                            }
                        } catch (Throwable err) {
                            failure.compareAndSet(null, err);
                        }
                    })
                );
            }

            startGate.countDown();
            for (Future<?> w : writers) {
                w.get(15, TimeUnit.SECONDS);
            }
            stopReaders.set(true);
            for (Future<?> r : readers) {
                r.get(15, TimeUnit.SECONDS);
            }
            assertNull(failure.get(), () -> "并发热榜读写出现异常: " + failure.get());

            // 验证今日高频热品与热词压过 18 天前已过窗口的旧条目，且有界足迹与共购可读。
            List<String> finalTopSales = hub.topDecayedSellingProductIds(5, 7);
            assertEquals(5, finalTopSales.size());
            assertTrue(finalTopSales.stream().allMatch(id -> id.startsWith("p-hot-")));
            assertFalse(finalTopSales.contains("p-legacy"), "超出 7 天衰减窗口的老热品不应排在当日爆款前");

            List<String> finalTopWords = hub.topDecayedHotKeywords(6, 7);
            assertEquals(6, finalTopWords.size());
            assertTrue(finalTopWords.stream().allMatch(word -> word.startsWith("并发热词-")));
            assertFalse(hub.coPurchasedProductIds("p-hot-0", 5).isEmpty());
            assertFalse(hub.recentFootprintProductIds("u-0", 5).isEmpty());
        } finally {
            stopReaders.set(true);
            pool.shutdownNow();
            hub.shutdown();
        }

        // 同时验证 Redis 模式下日分桶为空回落累计榜时准确递增 hotRankingFallbackHits，且对 null 集合防御无 NPE。
        RedissonClient sec = mock(RedissonClient.class);
        RedissonClient cache = mock(RedissonClient.class);
        RBatch batch = mock(RBatch.class);
        RScoredSortedSetAsync<String> asyncSet = mock(RScoredSortedSetAsync.class);
        RFuture<Collection<ScoredEntry<String>>> emptyFuture = mock(RFuture.class);
        when(emptyFuture.toCompletableFuture()).thenReturn(CompletableFuture.completedFuture(List.of()));
        when(cache.createBatch()).thenReturn(batch);
        doReturn(asyncSet).when(batch).getScoredSortedSet(anyString(), eq(StringCodec.INSTANCE));
        when(asyncSet.entryRangeReversedAsync(anyInt(), anyInt())).thenReturn(emptyFuture);

        RScoredSortedSet<String> legacyWords = mock(RScoredSortedSet.class);
        doReturn(legacyWords).when(cache).getScoredSortedSet("cs:test:fb:rank:hotwords", StringCodec.INSTANCE);
        when(legacyWords.valueRangeReversed(0, 4)).thenReturn(null);

        DefaultListableBeanFactory redisBeans = new DefaultListableBeanFactory();
        redisBeans.registerSingleton("redisClients", new RedisClients(sec, cache, "cs:test:fb"));
        CampusRedisHub fallbackHub = new CampusRedisHub(redisBeans.getBeanProvider(RedisClients.class), mapper, null, clock);
        try {
            assertEquals(List.of(), fallbackHub.topDecayedHotKeywords(5, 7), "Redis 返回 null 集合时应安全返回空列表");
            assertEquals(1L, fallbackHub.hotRankingFallbackHits(), "日分桶为空回落累计榜应累计 hotRankingFallbackHits");
        } finally {
            fallbackHub.shutdown();
        }
    }

    @Test
    void campusRedisHubRealtimeFanOutConcurrentSubscribeUnsubscribeWithThrowingSubscriber() throws Exception {
        DefaultListableBeanFactory emptyBeans = new DefaultListableBeanFactory();
        CampusRedisHub hub = new CampusRedisHub(emptyBeans.getBeanProvider(RedisClients.class), mapper);

        AtomicInteger healthyOneCount = new AtomicInteger();
        AtomicInteger healthyTwoCount = new AtomicInteger();
        Set<Integer> healthyOneSeqs = Collections.synchronizedSet(new HashSet<>());
        Set<Integer> healthyTwoSeqs = Collections.synchronizedSet(new HashSet<>());

        BiConsumer<String, Map<String, Object>> healthyOne = (ch, payload) -> {
            healthyOneCount.incrementAndGet();
            healthyOneSeqs.add((Integer) payload.get("seq"));
        };
        BiConsumer<String, Map<String, Object>> healthyTwo = (ch, payload) -> {
            healthyTwoCount.incrementAndGet();
            healthyTwoSeqs.add((Integer) payload.get("seq"));
        };
        BiConsumer<String, Map<String, Object>> throwingOne = (ch, payload) -> {
            throw new IllegalStateException("broken-subscriber-1");
        };
        BiConsumer<String, Map<String, Object>> throwingTwo = (ch, payload) -> {
            throw new IllegalArgumentException("broken-subscriber-2");
        };

        AutoCloseable subHealthy1 = hub.subscribeRealtimeEvents(healthyOne);
        AutoCloseable subHealthy2 = hub.subscribeRealtimeEvents(healthyTwo);
        AutoCloseable subThrow1 = hub.subscribeRealtimeEvents(throwingOne);
        AutoCloseable subThrow2 = hub.subscribeRealtimeEvents(throwingTwo);

        // 验证重复注册同一回调实例时，对第一个句柄重复 close() 不会误删第二个句柄。
        AtomicInteger sharedHits = new AtomicInteger();
        BiConsumer<String, Map<String, Object>> sharedListener = (ch, payload) -> sharedHits.incrementAndGet();
        AutoCloseable dup1 = hub.subscribeRealtimeEvents(sharedListener);
        AutoCloseable dup2 = hub.subscribeRealtimeEvents(sharedListener);
        dup1.close();
        dup1.close();
        hub.publishRealtimeEventAfterCommit("user:dup-check", Map.of("seq", -1));
        assertEquals(1, sharedHits.get(), "重复关闭同一退订句柄不得误删另一有效订阅");
        dup2.close();
        healthyOneCount.set(0);
        healthyTwoCount.set(0);
        healthyOneSeqs.clear();
        healthyTwoSeqs.clear();

        int churnThreads = 8;
        int publisherThreads = 4;
        int eventsPerPublisher = 100;
        int totalEvents = publisherThreads * eventsPerPublisher;

        ExecutorService pool = Executors.newFixedThreadPool(churnThreads + publisherThreads);
        CountDownLatch startGate = new CountDownLatch(1);
        AtomicBoolean publishingDone = new AtomicBoolean(false);
        AtomicReference<Throwable> errorRef = new AtomicReference<>();

        try {
            List<Future<?>> churnFutures = new ArrayList<>();
            for (int c = 0; c < churnThreads; c++) {
                churnFutures.add(
                    pool.submit(() -> {
                        try {
                            assertTrue(startGate.await(5, TimeUnit.SECONDS));
                            while (!publishingDone.get()) {
                                try (AutoCloseable ephemeral = hub.subscribeRealtimeEvents((ch, payload) -> {})) {
                                    Thread.yield();
                                }
                            }
                        } catch (Throwable err) {
                            errorRef.compareAndSet(null, err);
                        }
                    })
                );
            }

            List<Future<?>> pubFutures = new ArrayList<>();
            for (int p = 0; p < publisherThreads; p++) {
                final int base = p * eventsPerPublisher;
                pubFutures.add(
                    pool.submit(() -> {
                        try {
                            assertTrue(startGate.await(5, TimeUnit.SECONDS));
                            for (int i = 0; i < eventsPerPublisher; i++) {
                                Map<String, Object> payload = new LinkedHashMap<>();
                                payload.put("type", "ORDER_PAID");
                                payload.put("seq", base + i);
                                payload.put("nullableField", null);
                                hub.publishRealtimeEventAfterCommit("merchant:m-fanout", payload);
                            }
                        } catch (Throwable err) {
                            errorRef.compareAndSet(null, err);
                        }
                    })
                );
            }

            startGate.countDown();
            for (Future<?> f : pubFutures) {
                f.get(15, TimeUnit.SECONDS);
            }
            publishingDone.set(true);
            for (Future<?> f : churnFutures) {
                f.get(15, TimeUnit.SECONDS);
            }
            assertNull(errorRef.get(), () -> "并发订阅/退订/扇出出现未捕获异常: " + errorRef.get());

            assertEquals(totalEvents, healthyOneCount.get(), "故障订阅方绝不能阻断健康订阅方 1 接收全部事件");
            assertEquals(totalEvents, healthyTwoCount.get(), "故障订阅方绝不能阻断健康订阅方 2 接收全部事件");
            assertEquals(totalEvents, healthyOneSeqs.size());
            assertEquals(totalEvents, healthyTwoSeqs.size());
            assertTrue(hub.realtimeListenerFailures() >= totalEvents * 2L, "每次订阅方异常都应准确计入 realtimeListenerFailures");
        } finally {
            publishingDone.set(true);
            pool.shutdownNow();
            subHealthy1.close();
            subHealthy2.close();
            subThrow1.close();
            subThrow2.close();
        }

        assertEquals(0, hub.telemetry().activeRealtimeSubscribers(), "全部退订后活跃订阅数应归零");
        hub.shutdown();
    }

    @Test
    @SuppressWarnings("unchecked")
    void orderDelayCoordinatorShutdownIsolationGuardsBoundsAndTelemetry() throws Exception {
        // 1) 延时上下界与退避上界验证。
        assertEquals(1L, OrderDelayCoordinator.boundDelaySeconds(-10L));
        assertEquals(1L, OrderDelayCoordinator.boundDelaySeconds(0L));
        assertEquals(900L, OrderDelayCoordinator.boundDelaySeconds(900L));
        assertEquals(30L * 24L * 3600L, OrderDelayCoordinator.boundDelaySeconds(Long.MAX_VALUE));
        assertEquals(1000L, OrderDelayCoordinator.computePollBackoffMs(0));
        assertEquals(30_000L, OrderDelayCoordinator.computePollBackoffMs(Integer.MAX_VALUE));

        RedissonClient security = mock(RedissonClient.class);
        RedissonClient cache = mock(RedissonClient.class);
        RBlockingDeque<String> deque = mock(RBlockingDeque.class);
        RDelayedQueue<String> delayedQueue = mock(RDelayedQueue.class);
        IOrderExpiryHandler handler = mock(IOrderExpiryHandler.class);
        when(cache.<String>getBlockingDeque("cs:test:delay:delay:order-expire", StringCodec.INSTANCE)).thenReturn(deque);
        when(cache.getDelayedQueue(deque)).thenReturn(delayedQueue);
        when(delayedQueue.size()).thenReturn(3);

        CountDownLatch allPolled = new CountDownLatch(1);
        CountDownLatch blockedInPoll = new CountDownLatch(1);
        AtomicInteger step = new AtomicInteger();
        when(deque.poll(2, TimeUnit.SECONDS)).thenAnswer(inv -> {
            int s = step.incrementAndGet();
            if (s == 1) return "   ";
            if (s == 2) return "ord-ok-1";
            if (s == 3) return "ord-dead-letter";
            if (s == 4) throw new IllegalStateException("redis-blip-1");
            if (s == 5) return "ord-ok-2";
            blockedInPoll.countDown();
            new CountDownLatch(1).await();
            return null;
        });
        doAnswer(inv -> {
            String orderId = inv.getArgument(0);
            if ("ord-dead-letter".equals(orderId)) {
                throw new IllegalStateException("PRIVATE handler failure");
            }
            if ("ord-ok-2".equals(orderId)) {
                allPolled.countDown();
            }
            return null;
        })
            .when(handler)
            .expire(anyString());

        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", new RedisClients(security, cache, "cs:test:delay"));
        beans.registerSingleton("expiryHandler", handler);

        OrderDelayCoordinator coordinator = new OrderDelayCoordinator(
            beans.getBeanProvider(RedisClients.class),
            beans.getBeanProvider(IOrderExpiryHandler.class),
            beans.getBeanProvider(ICampusRedisPort.class)
        );
        ReflectionTestUtils.setField(coordinator, "initialPollBackoffMs", 5L);
        ReflectionTestUtils.setField(coordinator, "maxPollBackoffMs", 20L);

        // 2) 空/空白 orderId 在各入口均被拦截并计入 skippedCount，不触发 Redis 调用。
        coordinator.scheduleOrderExpiryAfterCommit(null, 60);
        coordinator.scheduleOrderExpiryAfterCommit("  ", 60);
        coordinator.offerNow("", 60);
        coordinator.cancelOrderExpiryAfterCommit(null);
        coordinator.cancelNow(" ");
        assertEquals(5L, coordinator.skippedCount());
        verifyNoInteractions(delayedQueue, deque);

        // 3) 正常入队、消费、死信交接、Redis 故障计数与诊断快照。
        coordinator.start();
        try {
            assertTrue(coordinator.isRunning());
            coordinator.offerNow(" ord-enqueued ", Long.MAX_VALUE);
            verify(delayedQueue).offer("ord-enqueued", 30L * 24L * 3600L, TimeUnit.SECONDS);

            assertTrue(allPolled.await(5, TimeUnit.SECONDS), "延时轮询应消费完健康单与故障恢复单");
            assertTrue(blockedInPoll.await(5, TimeUnit.SECONDS));

            OrderDelayCoordinator.DelayTelemetrySnapshot snap = coordinator.telemetrySnapshot();
            assertEquals(1L, snap.enqueued());
            assertEquals(2L, snap.consumed());
            assertEquals(1L, snap.redisFailures());
            assertEquals(1L, snap.handlerFailures());
            assertEquals(1L, snap.deadLettered());
            assertEquals(6L, snap.skipped(), "5 次空入参 + 1 次空白队列消息均应计入 skipped");
            assertEquals(3L, snap.queueSize());
            assertTrue(snap.running());

            // 在事务提交前注册 afterCommit 回调，但在回调触发之前执行 @PreDestroy stop()。
            TransactionSynchronizationManager.initSynchronization();
            coordinator.scheduleOrderExpiryAfterCommit("ord-late-offer", 120);
            coordinator.cancelOrderExpiryAfterCommit("ord-late-cancel");
            List<TransactionSynchronization> pendingSyncs = new ArrayList<>(TransactionSynchronizationManager.getSynchronizations());
            TransactionSynchronizationManager.clearSynchronization();

            coordinator.stop();
            assertFalse(coordinator.isRunning());
            assertFalse(isThreadAlive(coordinator.workerThreadName()), "停机后本实例 order-delay-expiry 线程必须退出");
            verify(delayedQueue, times(1)).destroy();

            // 4) 停机后触发晚到 afterCommit 回调、直接 offer/cancel/queueSize/start，绝不得重建 RDelayedQueue 或泄漏线程。
            for (TransactionSynchronization sync : pendingSyncs) {
                sync.afterCommit();
            }
            coordinator.offerNow("ord-late-direct", 30);
            coordinator.cancelNow("ord-late-direct");
            coordinator.start();

            assertFalse(coordinator.isRunning(), "停机后不得重启 worker 线程");
            assertFalse(isThreadAlive(coordinator.workerThreadName()));
            assertEquals(0L, coordinator.queueSize());
            assertEquals(2L, coordinator.offerDegradedCount(), "停机后的 2 次投递应降级计数而非重建队列");
            verify(cache, times(1)).getDelayedQueue(deque);
        } finally {
            coordinator.stop();
        }

        // 5) 高并发下 offerNow 与 stop() 竞态：绝不遗留未销毁的 RDelayedQueue。
        RedissonClient raceCache = mock(RedissonClient.class);
        RBlockingDeque<String> raceDeque = mock(RBlockingDeque.class);
        AtomicInteger createdQueues = new AtomicInteger();
        AtomicInteger destroyedQueues = new AtomicInteger();
        when(raceCache.<String>getBlockingDeque("cs:test:race:delay:order-expire", StringCodec.INSTANCE)).thenReturn(raceDeque);
        when(raceCache.getDelayedQueue(raceDeque)).thenAnswer(inv -> {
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
        DefaultListableBeanFactory raceBeans = new DefaultListableBeanFactory();
        raceBeans.registerSingleton("redisClients", new RedisClients(security, raceCache, "cs:test:race"));
        OrderDelayCoordinator raceCoordinator = new OrderDelayCoordinator(
            raceBeans.getBeanProvider(RedisClients.class),
            raceBeans.getBeanProvider(IOrderExpiryHandler.class),
            raceBeans.getBeanProvider(ICampusRedisPort.class)
        );
        ExecutorService racePool = Executors.newFixedThreadPool(6);
        try {
            CountDownLatch gate = new CountDownLatch(1);
            List<Future<?>> tasks = new ArrayList<>();
            for (int i = 0; i < 4; i++) {
                final int idx = i;
                tasks.add(
                    racePool.submit(() -> {
                        try {
                            gate.await(5, TimeUnit.SECONDS);
                            for (int j = 0; j < 20; j++) {
                                raceCoordinator.offerNow("ord-race-" + idx + "-" + j, 30);
                            }
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                        }
                    })
                );
            }
            tasks.add(
                racePool.submit(() -> {
                    try {
                        gate.await(5, TimeUnit.SECONDS);
                        raceCoordinator.stop();
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                    }
                })
            );
            gate.countDown();
            for (Future<?> task : tasks) {
                task.get(10, TimeUnit.SECONDS);
            }
            raceCoordinator.stop();
            assertEquals(createdQueues.get(), destroyedQueues.get(), "并发停机竞态下每个已创建的 RDelayedQueue 都必须被销毁，零句柄泄漏");
        } finally {
            racePool.shutdownNow();
        }
    }

    @Test
    void orderExpiryJobPoisonBackoffEldestEvictionNoLivelockRecoveryAndNoBatchTransaction() {
        // 1) 静态反射门禁：OrderExpiryJob 不得在类或方法上持有 @Transactional，确保每笔订单在独立短事务中关单。
        assertNull(OrderExpiryJob.class.getAnnotation(Transactional.class), "OrderExpiryJob 不得开启类级批处理事务");
        for (Method method : OrderExpiryJob.class.getDeclaredMethods()) {
            assertNull(method.getAnnotation(Transactional.class), "OrderExpiryJob#" + method.getName() + " 不得跨批次持有数据库事务");
        }

        var trading = mock(IOrderQueryService.class);
        var lifecycle = mock(IOrderLifecycleCase.class);
        var flakyRedis = mock(ICampusRedisPort.class);
        when(flakyRedis.loadExpiryCursor()).thenThrow(new IllegalStateException("redis-cursor-read-down"));
        doThrow(new IllegalStateException("redis-cursor-write-down")).when(flakyRedis).saveExpiryCursor(anyString());

        MutableClock clock = new MutableClock(Instant.parse("2026-12-06T12:00:00Z"));
        var job = new OrderExpiryJob();
        ReflectionTestUtils.setField(job, "trading", trading);
        ReflectionTestUtils.setField(job, "lifecycle", lifecycle);
        ReflectionTestUtils.setField(job, "redisHub", flakyRedis);
        ReflectionTestUtils.setField(job, "clock", clock);

        // 2) 512 笔毒单（b0000..b0511）+ 2 笔健康单（z-ok-1、z-ok-2），验证单笔失败不阻塞健康单且 Redis 游标故障不中断扫描。
        Set<String> closed = new HashSet<>();
        List<String> overdue = new ArrayList<>();
        for (int i = 0; i < 512; i++) {
            overdue.add(String.format("b%04d", i));
        }
        overdue.add("z-ok-1");
        overdue.add("z-ok-2");
        Collections.sort(overdue);

        Set<String> poisonSet = new HashSet<>();
        for (int i = 0; i < 512; i++) {
            poisonSet.add(String.format("b%04d", i));
        }

        when(trading.expiredAfter(anyString(), eq(100))).thenAnswer(inv -> {
            String after = inv.getArgument(0);
            return overdue
                .stream()
                .filter(id -> id.compareTo(after) > 0 && !closed.contains(id))
                .limit(100)
                .toList();
        });
        doAnswer(inv -> {
            String id = inv.getArgument(0);
            if (poisonSet.contains(id)) {
                throw new IllegalStateException("PRIVATE order corruption");
            }
            closed.add(id);
            return null;
        })
            .when(lifecycle)
            .expire(anyString());

        // Round 1 (t=0s): 512 笔毒单首次失败（宽容），2 笔健康单在同一批次中不受毒单与 Redis 游标异常影响正常关单。
        job.closeExpired();
        assertEquals(512L, job.failures());
        assertEquals(2L, job.expiredCount());
        assertEquals(512, job.backoffTrackedCount());
        assertTrue(closed.contains("z-ok-1") && closed.contains("z-ok-2"));

        // Round 2 (t=15s): 512 笔毒单第 2 次连续失败 -> 全部进入 30s 冷却（nextRetryAt = t+45s）。
        clock.advance(Duration.ofSeconds(15));
        job.closeExpired();
        assertEquals(1024L, job.failures());
        assertEquals(512, job.backoffTrackedCount());

        // Round 3 (t=45s): 冷却恰好到期；此时字典序更靠前的新毒单 "a0000" 出现！
        // 验证不会链式驱逐上一轮活跃的 512 笔毒单（杜绝全表清空/链式抖动活锁），512 笔 b 单全部顺利升级至 60s 冷却。
        clock.advance(Duration.ofSeconds(30));
        overdue.add("a0000");
        poisonSet.add("a0000");
        Collections.sort(overdue);
        job.closeExpired();
        assertEquals(512, job.backoffTrackedCount(), "退避表容量必须严格封顶 512");
        assertEquals(0L, job.evictedBackoffCount(), "不应驱逐上一轮活跃待重审毒单，杜绝链式抖动活锁");
        assertEquals(1537L, job.failures(), "a0000 + 512 笔 b 单各尝试 1 次");

        // Round 4 (t=75s, +30s): 512 笔 b 单全部处于 60s 冷却期（至 t=105s）被完整跳过，仅 a0000 尝试 1 次。
        clock.advance(Duration.ofSeconds(30));
        long skippedBefore = job.skippedBackoffCount();
        long failuresBefore = job.failures();
        job.closeExpired();
        assertEquals(512L, job.skippedBackoffCount() - skippedBefore, "512 笔活跃毒单保留指数退避历史进入 60s 冷却，零活锁");
        assertEquals(1L, job.failures() - failuresBefore, "本轮仅 a0000 重试");
        assertEquals(512, job.backoffTrackedCount());

        // Round 5 (t=105s): b0000 恢复成功关单释放槽位 -> 下一轮 a0000 顺畅进入退避表并享受指数冷却。
        clock.advance(Duration.ofSeconds(30));
        poisonSet.remove("b0000");
        job.closeExpired();
        assertTrue(closed.contains("b0000"));
        assertEquals(3L, job.expiredCount());
        assertEquals(511, job.backoffTrackedCount(), "b0000 成功后其退避项立即清除，剩余 511 条活跃毒单");

        // 下一轮 a0000 填入空位，连续失败 2 次后进入 30s 冷却。
        clock.advance(Duration.ofSeconds(15));
        job.closeExpired();
        assertEquals(512, job.backoffTrackedCount(), "释放槽位后新毒单 a0000 顺利进入退避表");

        // 模拟长时间停顿超过陈旧宽限窗口（> 300s）后出现大量新毒单：陈旧项被优先驱逐并计入 evictedBackoffCount。
        clock.advance(Duration.ofSeconds(600));
        overdue.clear();
        poisonSet.clear();
        overdue.add("c0001");
        poisonSet.add("c0001");
        job.closeExpired();
        assertTrue(job.evictedBackoffCount() >= 512L, "陈旧过期退避项必须被自动清理回收");
        assertEquals(1, job.backoffTrackedCount(), "陈旧项回收后仅保留当轮新毒单 c0001");

        // 3) 恢复与消失清理：c0001 修复成功关单 -> 退避表自动清零不留孤儿。
        poisonSet.remove("c0001");
        job.closeExpired();
        assertEquals(4L, job.expiredCount(), "恢复毒单应成功关单");
        assertEquals(0, job.backoffTrackedCount(), "成功关闭与外部消失的毒单必须在完整扫描后全部回收，零孤儿残留");
    }

    @Test
    @SuppressWarnings("unchecked")
    void campusRedisHubRealtimeSelfHealsTopicAfterOutageSanitizesArraysAndHandlesThrowingProvider() throws Exception {
        // 1) 订阅时 Redis 暂不可用，随后 Redis 恢复且存在远端订阅方（receivers=1）：不得丢失本地投递，且自动补挂 RTopic 监听。
        RedissonClient security = mock(RedissonClient.class);
        RedissonClient cache = mock(RedissonClient.class);
        RTopic topic = mock(RTopic.class);
        when(cache.getTopic("cs:test:heal:topic:rt", StringCodec.INSTANCE)).thenReturn(topic);
        AtomicInteger addAttempts = new AtomicInteger();
        AtomicReference<MessageListener<String>> activeListener = new AtomicReference<>();
        when(topic.addListener(eq(String.class), any(MessageListener.class))).thenAnswer(inv -> {
            if (addAttempts.incrementAndGet() == 1) {
                throw new IllegalStateException("redis-down-at-subscribe");
            }
            activeListener.set(inv.getArgument(1));
            return 77;
        });
        when(topic.publish(anyString())).thenAnswer(inv -> {
            MessageListener<String> listener = activeListener.get();
            if (listener != null) {
                listener.onMessage("cs:test:heal:topic:rt", inv.getArgument(0));
            }
            return 1L;
        });

        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", new RedisClients(security, cache, "cs:test:heal"));
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = new CampusRedisHub(beans.getBeanProvider(RedisClients.class), mapper, null, clock);

        List<Map<String, Object>> received = new CopyOnWriteArrayList<>();
        try (AutoCloseable ignored = hub.subscribeRealtimeEvents((ch, payload) -> received.add(payload))) {
            assertNull(activeListener.get(), "首次订阅失败时尚未挂接 RTopic");

            Map<String, Object> nestedItem = new LinkedHashMap<>();
            nestedItem.put("name", "抹茶拿铁");
            nestedItem.put("secretKey", "ARR_SECRET");
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("type", "ORDER_PAID");
            payload.put("seq", 1);
            payload.put("extras", new Object[] { nestedItem });

            hub.publishRealtimeEventAfterCommit("user:u-heal", payload);
            assertEquals(1, received.size(), "远端存在订阅方但本实例尚未挂接 RTopic 时不得漏投本地订阅方");
            assertNotNull(activeListener.get(), "发布恢复成功后应自动自愈补挂 RTopic 监听");
            List<Map<String, Object>> extras = (List<Map<String, Object>>) received.get(0).get("extras");
            assertEquals("抹茶拿铁", extras.get(0).get("name"));
            assertFalse(extras.get(0).containsKey("secretKey"), "数组内嵌套 Map 的敏感键也必须脱敏");

            // 后续发布通过已自愈的 RTopic 精准投递 1 次，无重复。
            hub.publishRealtimeEventAfterCommit("user:u-heal", Map.of("type", "ORDER_READY", "seq", 2));
            assertEquals(2, received.size());
            assertEquals(2, received.get(1).get("seq"));
        } finally {
            hub.shutdown();
        }
        verify(topic, times(1)).removeListener(77);

        // 2) ObjectProvider.getIfAvailable 抛出异常与超大 TTL（Long.MAX_VALUE）均安全降级且不溢出。
        ObjectProvider<RedisClients> throwingProvider = mock(ObjectProvider.class);
        when(throwingProvider.getIfAvailable()).thenThrow(new IllegalStateException("context-closing"));
        CampusRedisHub providerFailHub = new CampusRedisHub(throwingProvider, mapper, null, clock);
        try {
            providerFailHub.storePickupPin("m-ttl", "888888", "ord-max-ttl", "tok-max", Long.MAX_VALUE);
            assertEquals("ord-max-ttl|tok-max", providerFailHub.peekOrConsumePickupPin("m-ttl", "888888", false), "超大 TTL 不得溢出为立即过期");
            assertEquals("ord-max-ttl|tok-max", providerFailHub.peekOrConsumePickupPin("m-ttl", "888888", true));

            TransactionSynchronizationManager.initSynchronization();
            providerFailHub.publishRealtimeEventAfterCommit("user:u-prov", Map.of("type", "PING"));
            for (TransactionSynchronization sync : new ArrayList<>(TransactionSynchronizationManager.getSynchronizations())) {
                assertDoesNotThrow(sync::afterCommit);
            }
            assertTrue(providerFailHub.degradedRedisFallbacks() >= 1L);
        } finally {
            providerFailHub.shutdown();
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void orderDelayCoordinatorHandlesStartStopRaceAndThrowingClientsProvider() throws Exception {
        // 1) ObjectProvider 抛异常时 offerNow / cancelNow 必须降级计数且绝不向外抛异常。
        ObjectProvider<RedisClients> throwingProvider = mock(ObjectProvider.class);
        when(throwingProvider.getIfAvailable()).thenThrow(new IllegalStateException("spring-context-closing"));
        DefaultListableBeanFactory emptyBeans = new DefaultListableBeanFactory();
        OrderDelayCoordinator degraded = new OrderDelayCoordinator(
            throwingProvider,
            emptyBeans.getBeanProvider(IOrderExpiryHandler.class),
            emptyBeans.getBeanProvider(ICampusRedisPort.class)
        );
        assertDoesNotThrow(() -> degraded.offerNow("ord-prov-1", 60));
        assertDoesNotThrow(() -> degraded.cancelNow("ord-prov-1"));
        assertEquals(1L, degraded.offerDegradedCount());
        assertEquals(2L, degraded.redisFailures());

        // 2) start() 与 stop() 并发竞态下绝不泄漏存活 worker 线程或未销毁的 RDelayedQueue。
        RedissonClient security = mock(RedissonClient.class);
        RedissonClient cache = mock(RedissonClient.class);
        RBlockingDeque<String> deque = mock(RBlockingDeque.class);
        AtomicInteger created = new AtomicInteger();
        AtomicInteger destroyed = new AtomicInteger();
        when(cache.<String>getBlockingDeque("cs:test:startstop:delay:order-expire", StringCodec.INSTANCE)).thenReturn(deque);
        when(deque.poll(2, TimeUnit.SECONDS)).thenAnswer(inv -> {
            Thread.sleep(50);
            return null;
        });
        when(cache.getDelayedQueue(deque)).thenAnswer(inv -> {
            created.incrementAndGet();
            RDelayedQueue<String> q = mock(RDelayedQueue.class);
            doAnswer(d -> {
                destroyed.incrementAndGet();
                return null;
            })
                .when(q)
                .destroy();
            return q;
        });

        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            for (int round = 0; round < 10; round++) {
                DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
                beans.registerSingleton("redisClients", new RedisClients(security, cache, "cs:test:startstop"));
                OrderDelayCoordinator coord = new OrderDelayCoordinator(
                    beans.getBeanProvider(RedisClients.class),
                    beans.getBeanProvider(IOrderExpiryHandler.class),
                    beans.getBeanProvider(ICampusRedisPort.class)
                );
                CountDownLatch gate = new CountDownLatch(1);
                Future<?> fStart = pool.submit(() -> {
                    try {
                        gate.await(5, TimeUnit.SECONDS);
                        coord.start();
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                    }
                });
                Future<?> fStop = pool.submit(() -> {
                    try {
                        gate.await(5, TimeUnit.SECONDS);
                        coord.stop();
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                    }
                });
                gate.countDown();
                fStart.get(5, TimeUnit.SECONDS);
                fStop.get(5, TimeUnit.SECONDS);
                coord.stop();
                assertFalse(coord.isRunning());
                assertFalse(isThreadAlive(coord.workerThreadName()), "并发 start/stop 后绝不得遗留存活 worker 线程");
            }
            assertEquals(created.get(), destroyed.get(), "每个已创建的 RDelayedQueue 都必须完整销毁");
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    void orderExpiryJobReclaimsExternallyDisappearedPoisonOrderInNextFullSweep() {
        var trading = mock(IOrderQueryService.class);
        var lifecycle = mock(IOrderLifecycleCase.class);
        MutableClock clock = new MutableClock(Instant.parse("2026-12-06T15:00:00Z"));
        var job = new OrderExpiryJob();
        ReflectionTestUtils.setField(job, "trading", trading);
        ReflectionTestUtils.setField(job, "lifecycle", lifecycle);
        ReflectionTestUtils.setField(job, "clock", clock);

        List<String> overdue = new ArrayList<>();
        for (int i = 0; i < 512; i++) {
            overdue.add(String.format("p%04d", i));
        }
        when(trading.expiredAfter(anyString(), eq(100))).thenAnswer(inv -> {
            String after = inv.getArgument(0);
            return overdue
                .stream()
                .filter(id -> id.compareTo(after) > 0)
                .limit(100)
                .toList();
        });
        doThrow(new IllegalStateException("persistent-poison")).when(lifecycle).expire(anyString());

        // 满载 512 笔毒单。
        job.closeExpired();
        assertEquals(512, job.backoffTrackedCount());

        // p0001 在外部被支付/取消而从数据库逾期列表中消失，且新毒单 p9999 出现：无需等待 300s 宽限期，本轮完整扫描结束后即回收孤儿槽位。
        overdue.remove("p0001");
        overdue.add("p9999");
        Collections.sort(overdue);
        clock.advance(Duration.ofSeconds(15));
        job.closeExpired();
        assertEquals(1L, job.evictedBackoffCount(), "外部消失的毒单应在当轮完整扫描结束时立即回收");
        assertEquals(511, job.backoffTrackedCount());

        // 下一轮 p9999 立即占用空出的槽位。
        clock.advance(Duration.ofSeconds(15));
        job.closeExpired();
        assertEquals(512, job.backoffTrackedCount(), "回收孤儿槽位后第 513 笔毒单应顺利进入退避表");
    }

    private static boolean isThreadAlive(String threadName) {
        for (Thread thread : Thread.getAllStackTraces().keySet()) {
            if (thread.isAlive() && threadName.equals(thread.getName())) {
                return true;
            }
        }
        return false;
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
