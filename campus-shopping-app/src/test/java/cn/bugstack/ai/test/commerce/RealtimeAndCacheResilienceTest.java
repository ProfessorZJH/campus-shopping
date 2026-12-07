package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.cases.merchant.model.WorkspaceSnapshot;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.infrastructure.redis.CampusRedisHub;
import cn.bugstack.ai.infrastructure.redis.DisplayCache;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.RealtimeEventEndpoint;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.security.Principal;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.redisson.api.RBucket;
import org.redisson.api.RLock;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * 实时 SSE 推送（重放、心跳、单用户连接上限、商户撤权复验与优雅停机）
 * 及 DisplayCache（L1 微 TTL + L2 Redis + 进程内单飞与 JSON 隔离）韧性测试。
 */
class RealtimeAndCacheResilienceTest {

    private static final Instant BASE_TIME = Instant.parse("2026-12-06T08:00:00Z");
    private final ObjectMapper mapper = new ObjectMapper();

    @Test
    void realtimeEndpointReplaysMissedEventsWithStrictChannelIsolationAndSanitizesSecrets() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        IWorkspaceQueryCase workspace = userId ->
            switch (userId) {
                case "alice" -> workspaceWith(new MembershipVO("m-1", "alice", "STAFF", "ACTIVE"));
                case "bob" -> workspaceWith(new MembershipVO("m-2", "bob", "OWNER", "ACTIVE"));
                default -> workspaceWith();
            };

        List<RecordingSseEmitter> emitters = new CopyOnWriteArrayList<>();
        RealtimeEventEndpoint endpoint = newEndpoint(hub, workspace, clock, 60_000L, 5, 64, 1024, 300_000L, 5_000L, emitters);
        try {
            // 在客户端断线期间各频道分别发布事件，含敏感字段以验证绝不缓存/重放凭据。
            hub.publishRealtimeEventAfterCommit(
                "user:alice",
                Map.of("type", "ORDER_PAID", "orderId", "ord-a1", "pickupCode", "A-101", "rawToken", "TOP_SECRET")
            );
            hub.publishRealtimeEventAfterCommit("user:bob", Map.of("type", "ORDER_PAID", "orderId", "ord-b1", "secret", "BOB_SECRET"));
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_READY", "orderId", "ord-m1", "pinCode", "654321"));
            hub.publishRealtimeEventAfterCommit("merchant:m-2", Map.of("type", "ORDER_PAID", "orderId", "ord-m2"));
            hub.publishRealtimeEventAfterCommit("user:alice", Map.of("type", "ORDER_PICKED_UP", "orderId", "ord-a2"));

            // Alice 从游标 0 重连（通过标准 HTTP Last-Event-ID 头），仅应重放 user:alice 与 merchant:m-1 的 3 条事件。
            RecordingSseEmitter aliceInitial = (RecordingSseEmitter) endpoint.stream(principal("alice"), "0", null);
            assertEquals(3L, endpoint.replayedEventCount());
            assertTrue(aliceInitial.events.get(0).contains("event:connected"));
            List<String> replayed = aliceInitial.events.subList(1, aliceInitial.events.size());
            assertEquals(3, replayed.size());
            assertTrue(replayed.get(0).contains("id:1") && replayed.get(0).contains("ord-a1") && replayed.get(0).contains("A-101"));
            assertFalse(replayed.get(0).contains("TOP_SECRET"), "敏感令牌绝不能进入环形缓冲或被重放");
            assertTrue(replayed.get(1).contains("id:3") && replayed.get(1).contains("ord-m1"));
            assertFalse(replayed.get(1).contains("654321"), "核销 PIN 绝不能被缓存或重放");
            assertTrue(replayed.get(2).contains("id:5") && replayed.get(2).contains("ord-a2"));
            assertTrue(aliceInitial.events.stream().noneMatch(e -> e.contains("ord-b1") || e.contains("ord-m2")), "Alice 绝不能重放 Bob 或跨商户事件");

            // 验证 query 参数 lastEventId 回退以及 Last-Event-ID 头优先级高于 query 参数。
            RecordingSseEmitter viaParam = (RecordingSseEmitter) endpoint.stream(principal("alice"), null, "3");
            assertEquals(2, viaParam.events.size());
            assertTrue(viaParam.events.get(1).contains("id:5") && viaParam.events.get(1).contains("ord-a2"));

            RecordingSseEmitter headerWins = (RecordingSseEmitter) endpoint.stream(principal("alice"), "5", "0");
            assertEquals(1, headerWins.events.size(), "Header=5 应覆盖 Query=0，无新增事件可重放");

            // 非法游标不得抛出异常，应平滑建立普通实时流。
            RecordingSseEmitter malformed = (RecordingSseEmitter) endpoint.stream(principal("alice"), "not-a-number", "-9");
            assertEquals(1, malformed.events.size());
            assertTrue(malformed.events.get(0).contains("event:connected"));

            // 超过 5 分钟 TTL 后旧缓冲过期不再重放。
            clock.advance(Duration.ofMinutes(6));
            RecordingSseEmitter afterTtl = (RecordingSseEmitter) endpoint.stream(principal("alice"), "0", null);
            assertEquals(1, afterTtl.events.size(), "超过 5 分钟 TTL 的历史事件应被清理");
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void realtimeEndpointEnforcesRingBufferPerChannelCapAndLruChannelBound() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        List<RecordingSseEmitter> emitters = new CopyOnWriteArrayList<>();
        RealtimeEventEndpoint endpoint = newEndpoint(hub, null, clock, 60_000L, 5, 4, 3, 300_000L, 5_000L, emitters);
        try {
            // 向单频道写入 6 条事件，有界环形缓冲最多保留最新 4 条。
            for (int i = 1; i <= 6; i++) {
                hub.publishRealtimeEventAfterCommit("user:u1", Map.of("type", "ORDER_PAID", "seq", i));
            }
            RecordingSseEmitter emitter = (RecordingSseEmitter) endpoint.stream(principal("u1"), "0", null);
            assertEquals(5, emitter.events.size());
            assertTrue(emitter.events.get(1).contains("seq=3") || emitter.events.get(1).contains("\"seq\":3"));
            assertTrue(emitter.events.get(4).contains("seq=6") || emitter.events.get(4).contains("\"seq\":6"));

            // 向额外 3 个频道写入事件，验证 LRU 频道总数严格受限于 maxBufferedChannels=3。
            hub.publishRealtimeEventAfterCommit("user:u2", Map.of("type", "ORDER_PAID", "seq", 1));
            hub.publishRealtimeEventAfterCommit("user:u3", Map.of("type", "ORDER_PAID", "seq", 1));
            hub.publishRealtimeEventAfterCommit("user:u4", Map.of("type", "ORDER_PAID", "seq", 1));
            assertEquals(3, endpoint.bufferedChannelCount());
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void realtimeEndpointImmediatelyStopsDeliveringMerchantEventsAfterRevocation() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        AtomicReference<String> clerkStatus = new AtomicReference<>("ACTIVE");
        AtomicInteger workspaceCalls = new AtomicInteger();
        AtomicBoolean failWorkspace = new AtomicBoolean(false);
        IWorkspaceQueryCase workspace = userId -> {
            workspaceCalls.incrementAndGet();
            if (failWorkspace.get()) {
                throw new IllegalStateException("workspace db timeout");
            }
            if (!"clerk-1".equals(userId)) return workspaceWith();
            return workspaceWith(new MembershipVO("m-1", "clerk-1", "STAFF", clerkStatus.get()));
        };

        List<RecordingSseEmitter> emitters = new CopyOnWriteArrayList<>();
        RealtimeEventEndpoint endpoint = newEndpoint(hub, workspace, clock, 60_000L, 5, 64, 1024, 300_000L, 5_000L, emitters);
        try {
            RecordingSseEmitter clerkEmitter = (RecordingSseEmitter) endpoint.stream(principal("clerk-1"));
            assertEquals(1, workspaceCalls.get());

            // 成员有效时正常推送；5s 缓存窗口内连续事件复用短期成员缓存，避免每次推送回查数据库。
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID", "orderId", "ord-1"));
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID", "orderId", "ord-2"));
            assertEquals(1, workspaceCalls.get(), "短期成员缓存 TTL 内应避免重复查库");
            assertTrue(clerkEmitter.events.stream().anyMatch(e -> e.contains("ord-1")));
            assertTrue(clerkEmitter.events.stream().anyMatch(e -> e.contains("ord-2")));

            // 模拟成员查询瞬间异常（TTL 过期后）：必须失败关闭，绝不投递商户事件。
            clock.advance(Duration.ofSeconds(6));
            failWorkspace.set(true);
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID", "orderId", "ord-during-db-blip"));
            assertTrue(clerkEmitter.events.stream().noneMatch(e -> e.contains("ord-during-db-blip")));
            failWorkspace.set(false);

            // 撤销店员商户成员权限并越过短期复验 TTL：商户事件必须立刻停止投递并摘除订阅。
            clerkStatus.set("REVOKED");
            clock.advance(Duration.ofSeconds(6));
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID", "orderId", "ord-after-revoke"));
            assertTrue(clerkEmitter.events.stream().noneMatch(e -> e.contains("ord-after-revoke")), "已撤权店员不得再收到商户频道事件");

            // 店员个人频道仍可正常接收，但重连带 Last-Event-ID 也不得重放已撤权商户的历史事件。
            hub.publishRealtimeEventAfterCommit("user:clerk-1", Map.of("type", "ORDER_READY", "orderId", "personal-1"));
            assertTrue(clerkEmitter.events.stream().anyMatch(e -> e.contains("personal-1")));

            RecordingSseEmitter reconnected = (RecordingSseEmitter) endpoint.stream(principal("clerk-1"), "0", null);
            assertTrue(reconnected.events.stream().noneMatch(e -> e.contains("ord-1") || e.contains("ord-after-revoke")));
            assertTrue(reconnected.events.stream().anyMatch(e -> e.contains("personal-1")));
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void realtimeEndpointEvictsOldestConnectionsWhenPerUserCapExceeded() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        List<RecordingSseEmitter> emitters = new CopyOnWriteArrayList<>();
        RealtimeEventEndpoint endpoint = newEndpoint(hub, null, clock, 60_000L, 3, 64, 1024, 300_000L, 5_000L, emitters);
        try {
            RecordingSseEmitter u1Conn1 = (RecordingSseEmitter) endpoint.stream(principal("user-1"));
            RecordingSseEmitter u1Conn2 = (RecordingSseEmitter) endpoint.stream(principal("user-1"));
            RecordingSseEmitter u1Conn3 = (RecordingSseEmitter) endpoint.stream(principal("user-1"));
            RecordingSseEmitter u2Conn1 = (RecordingSseEmitter) endpoint.stream(principal("user-2"));
            assertEquals(4, endpoint.activeConnectionCount());
            assertEquals(0L, endpoint.evictedConnectionCount());

            // 同一用户第 4、5 条连接应按 FIFO 干净驱逐最老的第 1、2 条连接，不影响其他用户。
            RecordingSseEmitter u1Conn4 = (RecordingSseEmitter) endpoint.stream(principal("user-1"));
            RecordingSseEmitter u1Conn5 = (RecordingSseEmitter) endpoint.stream(principal("user-1"));
            assertEquals(2L, endpoint.evictedConnectionCount());
            assertEquals(4, endpoint.activeConnectionCount());
            assertTrue(u1Conn1.completed.get(), "最老连接 1 应被干净完成并驱逐");
            assertTrue(u1Conn2.completed.get(), "最老连接 2 应被干净完成并驱逐");
            assertFalse(u1Conn3.completed.get());
            assertFalse(u1Conn4.completed.get());
            assertFalse(u1Conn5.completed.get());
            assertFalse(u2Conn1.completed.get(), "user-2 的连接不得受 user-1 上限影响");

            // 向 user-1 发布实时事件：仅存活的 3/4/5 收到，已被驱逐的 1/2 不再接收。
            hub.publishRealtimeEventAfterCommit("user:user-1", Map.of("type", "ORDER_READY", "orderId", "ord-live"));
            assertTrue(u1Conn1.events.stream().noneMatch(e -> e.contains("ord-live")));
            assertTrue(u1Conn2.events.stream().noneMatch(e -> e.contains("ord-live")));
            assertTrue(u1Conn3.events.stream().anyMatch(e -> e.contains("ord-live")));
            assertTrue(u1Conn4.events.stream().anyMatch(e -> e.contains("ord-live")));
            assertTrue(u1Conn5.events.stream().anyMatch(e -> e.contains("ord-live")));
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void realtimeEndpointSendsHeartbeatsCleansDeadEmittersAndShutsDownCleanlyViaSmartLifecycle() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        CountDownLatch heartbeatLatch = new CountDownLatch(1);
        CountDownLatch deadCleanedLatch = new CountDownLatch(1);
        AtomicInteger createdIndex = new AtomicInteger();

        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, null, clock, 35L, 5, 64, 1024, 300_000L, 5_000L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                int idx = createdIndex.incrementAndGet();
                if (idx == 2) {
                    // 第 2 条连接在握手后首次心跳时抛出 IO 异常，验证心跳自动摘除死连接。
                    return new RecordingSseEmitter(timeoutMs) {
                        @Override
                        public void send(SseEventBuilder builder) throws IOException {
                            String rendered = render(builder);
                            if (rendered.contains("keep-alive")) {
                                throw new IOException("broken pipe");
                            }
                            events.add(rendered);
                        }

                        @Override
                        public void complete() {
                            super.complete();
                            deadCleanedLatch.countDown();
                        }
                    };
                }
                return new RecordingSseEmitter(timeoutMs) {
                    @Override
                    public void send(SseEventBuilder builder) throws IOException {
                        String rendered = render(builder);
                        events.add(rendered);
                        if (rendered.contains("keep-alive")) {
                            heartbeatLatch.countDown();
                        }
                    }
                };
            }
        };

        assertTrue(endpoint.isRunning());
        assertTrue(endpoint.isAccepting());
        assertTrue(endpoint.isAutoStartup());
        assertEquals(Integer.MAX_VALUE - 1000, endpoint.getPhase());
        assertEquals(1, hub.telemetry().activeRealtimeSubscribers(), "应仅注册 1 条共享 Hub 订阅");

        RecordingSseEmitter healthy = (RecordingSseEmitter) endpoint.stream(principal("alive-user"));
        RecordingSseEmitter broken = (RecordingSseEmitter) endpoint.stream(principal("dead-user"));
        assertEquals(2, endpoint.activeConnectionCount());

        assertTrue(heartbeatLatch.await(3, TimeUnit.SECONDS), "应定时发出保活心跳注释");
        assertTrue(deadCleanedLatch.await(3, TimeUnit.SECONDS), "心跳遇 IO 异常应自动回收死连接");
        assertTrue(endpoint.heartbeatCount() >= 1L);
        assertTrue(healthy.events.stream().anyMatch(e -> e.contains(":keep-alive")));
        assertTrue(broken.completed.get());

        long waitDeadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
        while (endpoint.activeConnectionCount() != 1 && System.nanoTime() < waitDeadline) {
            Thread.sleep(10);
        }
        assertEquals(1, endpoint.activeConnectionCount());

        // 通过 SmartLifecycle stop(Runnable) 优雅停机：完成活跃流、关闭共享订阅、停止心跳线程并拒绝新流。
        AtomicBoolean stopCallbackRan = new AtomicBoolean(false);
        endpoint.stop(() -> stopCallbackRan.set(true));
        assertTrue(stopCallbackRan.get());
        assertFalse(endpoint.isRunning());
        assertFalse(endpoint.isAccepting());
        assertEquals(0, endpoint.activeConnectionCount());
        assertTrue(healthy.completed.get(), "停机时应干净完成所有活跃 SseEmitter");
        assertEquals(0, hub.telemetry().activeRealtimeSubscribers(), "停机时应关闭 Hub 共享订阅");

        RecordingSseEmitter afterStop = (RecordingSseEmitter) endpoint.stream(principal("late-user"));
        assertTrue(afterStop.completed.get(), "停机后新连接应立即结束而非复活心跳池");
        assertFalse(endpoint.isRunning());
        assertEquals(0, endpoint.activeConnectionCount());
        boolean hasOwnHeartbeatThread = Thread.getAllStackTraces()
            .keySet()
            .stream()
            .anyMatch(t -> endpoint.heartbeatThreadName().equals(t.getName()) && t.isAlive());
        assertFalse(hasOwnHeartbeatThread, "优雅停机后不应残留本实例的 realtime-sse-heartbeat 线程");

        AppException unauth = assertThrows(AppException.class, () -> endpoint.stream(null));
        assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), unauth.getCode());
    }

    @Test
    @SuppressWarnings("unchecked")
    void displayCacheL1HitAvoidsRedisRttAndRespectsMicroTtlAndLruBound() {
        MutableClock clock = new MutableClock(BASE_TIME);
        Map<String, String> fakeRedis = new ConcurrentHashMap<>();
        RBucket<String> bucket = mock(RBucket.class);
        when(bucket.get()).thenAnswer(inv -> fakeRedis.get("k1"));
        when(bucket.setIfAbsent(anyString(), any(Duration.class))).thenAnswer(inv -> fakeRedis.putIfAbsent("k1", inv.getArgument(0)) == null);

        RedissonClient cacheClient = mock(RedissonClient.class);
        when(cacheClient.<String>getBucket(anyString(), eq(StringCodec.INSTANCE))).thenReturn(bucket);
        RedisClients clients = new RedisClients(mock(RedissonClient.class), cacheClient, "cs:test:l1");
        DisplayCache cache = new DisplayCache(providerOf(clients), mapper, clock, 5_000L, 3);

        TypeReference<String> stringType = new TypeReference<>() {};
        AtomicInteger dbCalls = new AtomicInteger();

        // 首次冷读：L1 miss -> L2 miss -> DB 回源一次，写入 L2 与 L1。
        assertEquals(
            "milk-tea",
            cache.read("k1", 60, stringType, () -> {
                dbCalls.incrementAndGet();
                return "milk-tea";
            })
        );
        assertEquals(1, dbCalls.get());
        assertEquals(1L, cache.misses());
        assertEquals(0L, cache.l1Hits());
        assertEquals(0L, cache.l2Hits());
        verify(bucket, times(1)).get();

        // 5s 微 TTL 内连续 5 次命中 L1：零 Redis RTT，零 DB 回源。
        for (int i = 0; i < 5; i++) {
            assertEquals("milk-tea", cache.read("k1", 60, stringType, () -> fail("应命中 L1 而非回源")));
        }
        assertEquals(5L, cache.l1Hits());
        verify(bucket, times(1)).get();

        // 越过 5s 微 TTL：L1 过期，回查 L2 Redis 命中并重新回填 L1。
        clock.advance(Duration.ofSeconds(6));
        assertEquals("milk-tea", cache.read("k1", 60, stringType, () -> fail("应命中 L2 而非回源")));
        assertEquals(1L, cache.l2Hits());
        verify(bucket, times(2)).get();

        // L2 回填 L1 后再次读取又恢复零 Redis RTT。
        assertEquals("milk-tea", cache.read("k1", 60, stringType, () -> fail("应再次命中 L1")));
        assertEquals(6L, cache.l1Hits());
        verify(bucket, times(2)).get();

        // 验证 L1 严格 LRU 容量上限（maxEntries=3）。
        DisplayCache lruCache = new DisplayCache(emptyProvider(), mapper, clock, 5_000L, 3);
        lruCache.read("a", 60, stringType, () -> "va");
        lruCache.read("b", 60, stringType, () -> "vb");
        lruCache.read("c", 60, stringType, () -> "vc");
        // 访问 "a" 刷新其 LRU 热度，使 "b" 成为最久未使用项。
        assertEquals("va", lruCache.read("a", 60, stringType, () -> fail("a 应在 L1")));
        lruCache.read("d", 60, stringType, () -> "vd");
        assertEquals(3, lruCache.l1Size());
        assertEquals("va", lruCache.read("a", 60, stringType, () -> fail("热键 a 不应被驱逐")));
        assertEquals("vb-reloaded", lruCache.read("b", 60, stringType, () -> "vb-reloaded"));
    }

    @Test
    @SuppressWarnings("unchecked")
    void displayCacheEvictAfterCommitClearsL1AndL2OnlyOnCommitNotOnRollback() {
        MutableClock clock = new MutableClock(BASE_TIME);
        Map<String, String> fakeRedis = new ConcurrentHashMap<>();
        RedissonClient cacheClient = mock(RedissonClient.class);
        when(cacheClient.<String>getBucket(anyString(), eq(StringCodec.INSTANCE))).thenAnswer(inv -> {
            String fullKey = inv.getArgument(0);
            RBucket<String> bucket = mock(RBucket.class);
            when(bucket.get()).thenAnswer(g -> fakeRedis.get(fullKey));
            when(bucket.setIfAbsent(anyString(), any(Duration.class))).thenAnswer(s -> fakeRedis.putIfAbsent(fullKey, s.getArgument(0)) == null);
            when(bucket.delete()).thenAnswer(d -> fakeRedis.remove(fullKey) != null);
            return bucket;
        });
        RLock lock = mock(RLock.class);
        when(cacheClient.getLock(anyString())).thenReturn(lock);

        RedisClients clients = new RedisClients(mock(RedissonClient.class), cacheClient, "cs:test:tx");
        DisplayCache cache = new DisplayCache(providerOf(clients), mapper, clock, 5_000L, 64);
        TypeReference<String> stringType = new TypeReference<>() {};

        assertEquals("v1", cache.read("prod:1", 60, stringType, () -> "v1"));
        assertTrue(fakeRedis.containsKey("cs:test:tx:display:v1:prod:1"));

        // 事务回滚路径：注册了 evictAfterCommit 但未触发 afterCommit，L1 与 L2 均不得被提前驱逐。
        TransactionSynchronizationManager.initSynchronization();
        try {
            cache.evictAfterCommit("prod:1");
            assertEquals("v1", cache.read("prod:1", 60, stringType, () -> "v2"));
        } finally {
            TransactionSynchronizationManager.clearSynchronization();
        }
        assertEquals("v1", cache.read("prod:1", 60, stringType, () -> "v2"));
        assertTrue(fakeRedis.containsKey("cs:test:tx:display:v1:prod:1"));

        // 事务提交路径：afterCommit 触发后立即驱逐 L1 与 L2。
        TransactionSynchronizationManager.initSynchronization();
        try {
            cache.evictAfterCommit("prod:1");
            for (TransactionSynchronization sync : TransactionSynchronizationManager.getSynchronizations()) {
                sync.afterCommit();
            }
        } finally {
            TransactionSynchronizationManager.clearSynchronization();
        }
        assertFalse(fakeRedis.containsKey("cs:test:tx:display:v1:prod:1"), "提交后必须删除 L2 键");
        assertEquals("v2", cache.read("prod:1", 60, stringType, () -> "v2"));

        // 空值哨兵同样在提交后立即从 L1 与 L2 清理，避免新建商品被旧空哨兵屏蔽。
        assertNull(cache.readWithNullSentinel("prod:new", 60, stringType, () -> null));
        assertNull(cache.readWithNullSentinel("prod:new", 60, stringType, () -> "created"));
        cache.evictAfterCommit("prod:new");
        assertEquals("created", cache.readWithNullSentinel("prod:new", 60, stringType, () -> "created"));

        // 验证显式 invalidateLocal 与 clearLocal 辅助方法。
        cache.invalidateLocal("prod:new");
        assertEquals("created", cache.read("prod:new", 60, stringType, () -> "should-hit-l2"));
        cache.clearLocal();
        assertEquals(0, cache.l1Size());
    }

    @Test
    @SuppressWarnings("unchecked")
    void displayCacheLocalSingleFlightCoalesces16ConcurrentCallersEvenWhenRedisDegraded() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        RBucket<String> failingBucket = mock(RBucket.class);
        when(failingBucket.get()).thenThrow(new RuntimeException("redis connection refused"));
        RedissonClient cacheClient = mock(RedissonClient.class);
        when(cacheClient.<String>getBucket(anyString(), eq(StringCodec.INSTANCE))).thenReturn(failingBucket);
        RedisClients clients = new RedisClients(mock(RedissonClient.class), cacheClient, "cs:test:sf");
        DisplayCache cache = new DisplayCache(providerOf(clients), mapper, clock, 5_000L, 64);

        int threads = 16;
        CountDownLatch startGate = new CountDownLatch(1);
        CountDownLatch loaderEntered = new CountDownLatch(1);
        CountDownLatch releaseLoader = new CountDownLatch(1);
        AtomicInteger dbCalls = new AtomicInteger();
        TypeReference<Map<String, Object>> mapType = new TypeReference<>() {};

        ExecutorService pool = Executors.newFixedThreadPool(threads);
        try {
            List<Future<Map<String, Object>>> futures = new ArrayList<>();
            for (int i = 0; i < threads; i++) {
                futures.add(
                    pool.submit(() -> {
                        assertTrue(startGate.await(5, TimeUnit.SECONDS));
                        return cache.read("hot-product", 60, mapType, () -> {
                            dbCalls.incrementAndGet();
                            loaderEntered.countDown();
                            try {
                                assertTrue(releaseLoader.await(5, TimeUnit.SECONDS));
                            } catch (InterruptedException interrupted) {
                                Thread.currentThread().interrupt();
                            }
                            Map<String, Object> row = new LinkedHashMap<>();
                            row.put("title", "冰美式");
                            row.put("tags", new ArrayList<>(List.of("低卡", "提神")));
                            return row;
                        });
                    })
                );
            }
            startGate.countDown();
            assertTrue(loaderEntered.await(5, TimeUnit.SECONDS), "单飞领队应进入回源");
            // 等待其余 15 个并发调用全部进入单飞等待队列，避免线程调度抖动。
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (cache.coalescedWaiters() < threads - 1 && System.nanoTime() < deadline) {
                Thread.sleep(5);
            }
            releaseLoader.countDown();

            Set<Map<String, Object>> identities = Collections.newSetFromMap(new IdentityHashMap<>());
            for (Future<Map<String, Object>> future : futures) {
                Map<String, Object> result = future.get(5, TimeUnit.SECONDS);
                assertEquals("冰美式", result.get("title"));
                identities.add(result);
            }
            assertEquals(1, dbCalls.get(), "16 路并发冷缓存请求必须合流为 1 次数据库回源");
            assertEquals(1L, cache.misses());
            assertEquals(threads - 1, cache.coalescedWaiters());
            assertTrue(cache.failures() >= 1L, "Redis 故障降级计数应有记录");
            assertEquals(threads, identities.size(), "每个合流调用方都应拿到独立反序列化副本而非共享引用");
        } finally {
            releaseLoader.countDown();
            pool.shutdownNow();
        }
    }

    @Test
    void displayCacheNullSentinelPreventsPenetrationAndDefensiveJsonIsolationPreventsMutationPoisoning() {
        MutableClock clock = new MutableClock(BASE_TIME);
        DisplayCache cache = new DisplayCache(emptyProvider(), mapper, clock, 5_000L, 64);

        // 空值哨兵防穿透：缺失键仅查库 1 次，后续重复查询命中 L1 空哨兵。
        AtomicInteger missingLoads = new AtomicInteger();
        TypeReference<String> stringType = new TypeReference<>() {};
        for (int i = 0; i < 6; i++) {
            assertNull(
                cache.readWithNullSentinel("missing-sku-404", 60, stringType, () -> {
                    missingLoads.incrementAndGet();
                    return null;
                })
            );
        }
        assertEquals(1, missingLoads.get());
        assertEquals(5L, cache.l1Hits());

        // 防御性 JSON 快照隔离：调用方任意篡改返回的可变集合或 Map，绝不能污染 L1 缓存与源对象。
        TypeReference<Map<String, List<String>>> nestedType = new TypeReference<>() {};
        List<String> sharedSourceTags = new ArrayList<>(List.of("新品", "热销"));
        Map<String, List<String>> first = cache.read("mutable-display", 60, nestedType, () -> {
            Map<String, List<String>> m = new LinkedHashMap<>();
            m.put("tags", sharedSourceTags);
            return m;
        });
        first.get("tags").add("POISONED_BY_CALLER_1");
        first.put("injected", List.of("evil"));
        assertEquals(List.of("新品", "热销"), sharedSourceTags, "首次返回也应与源集合隔离");

        Map<String, List<String>> second = cache.read("mutable-display", 60, nestedType, () -> fail("应命中 L1"));
        assertEquals(List.of("新品", "热销"), second.get("tags"));
        assertFalse(second.containsKey("injected"));

        second.get("tags").clear();
        Map<String, List<String>> third = cache.read("mutable-display", 60, nestedType, () -> fail("应命中 L1"));
        assertEquals(List.of("新品", "热销"), third.get("tags"));
    }

    @Test
    void displayCacheConcurrentEvictionDuringInFlightPreventsStaleFillAndErrorsRecoverCleanly() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        DisplayCache cache = new DisplayCache(emptyProvider(), mapper, clock, 5_000L, 64);
        TypeReference<String> stringType = new TypeReference<>() {};

        // 场景 1：在途单飞回源期间发生事务提交驱逐，旧回源结果不得写回 L1 造成脏读。
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            Future<String> staleRead = executor.submit(() ->
                cache.read("race-key", 60, stringType, () -> {
                    entered.countDown();
                    try {
                        assertTrue(release.await(5, TimeUnit.SECONDS));
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    return "stale-v1";
                })
            );
            assertTrue(entered.await(5, TimeUnit.SECONDS));
            cache.evictAfterCommit("race-key");
            release.countDown();
            assertEquals("stale-v1", staleRead.get(5, TimeUnit.SECONDS));
            assertEquals("fresh-v2", cache.read("race-key", 60, stringType, () -> "fresh-v2"), "在途驱逐后旧值不得污染 L1");
        } finally {
            release.countDown();
            executor.shutdownNow();
        }

        // 场景 2：单飞领队抛出业务/数据库异常时必须先摘除在途句柄再唤醒等待方，保证等待方立刻重试也不会命中已失败 Future。
        CountDownLatch failEntered = new CountDownLatch(1);
        CountDownLatch failRelease = new CountDownLatch(1);
        AtomicInteger attempts = new AtomicInteger();
        ExecutorService retryPool = Executors.newFixedThreadPool(2);
        try {
            Future<String> leader = retryPool.submit(() ->
                cache.read("flaky-key", 60, stringType, () -> {
                    attempts.incrementAndGet();
                    failEntered.countDown();
                    try {
                        assertTrue(failRelease.await(5, TimeUnit.SECONDS));
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                    throw new IllegalStateException("db temporary error");
                })
            );
            assertTrue(failEntered.await(5, TimeUnit.SECONDS));
            Future<String> waiterWithImmediateRetry = retryPool.submit(() -> {
                try {
                    return cache.read("flaky-key", 60, stringType, () -> "should-join-leader");
                } catch (IllegalStateException expected) {
                    // 等待方被异常唤醒后立即重试，此时旧失败句柄必须已从 inFlight 移除。
                    return cache.read("flaky-key", 60, stringType, () -> "recovered-immediately");
                }
            });
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (cache.coalescedWaiters() < 1 && System.nanoTime() < deadline) {
                Thread.sleep(5);
            }
            failRelease.countDown();
            ExecutionException leaderEx = assertThrows(ExecutionException.class, () -> leader.get(5, TimeUnit.SECONDS));
            assertInstanceOf(IllegalStateException.class, leaderEx.getCause());
            assertEquals("recovered-immediately", waiterWithImmediateRetry.get(5, TimeUnit.SECONDS));
            assertEquals(1, attempts.get());
        } finally {
            failRelease.countDown();
            retryPool.shutdownNow();
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void displayCachePreventsStaleL1FillWhenEvictRacesWithL2ReadAndHealsCorruptL2UnderLock() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CountDownLatch l2ReadStarted = new CountDownLatch(1);
        CountDownLatch l2ReadRelease = new CountDownLatch(1);
        AtomicBoolean blockFirstL2Read = new AtomicBoolean(true);
        Map<String, String> fakeRedis = new ConcurrentHashMap<>();
        fakeRedis.put("cs:test:race:display:v1:k-l2", "\"stale-v1\"");

        RedissonClient cacheClient = mock(RedissonClient.class);
        when(cacheClient.<String>getBucket(anyString(), eq(StringCodec.INSTANCE))).thenAnswer(inv -> {
            String fullKey = inv.getArgument(0);
            RBucket<String> bucket = mock(RBucket.class);
            when(bucket.get()).thenAnswer(g -> {
                if (fullKey.endsWith(":k-l2") && blockFirstL2Read.compareAndSet(true, false)) {
                    l2ReadStarted.countDown();
                    assertTrue(l2ReadRelease.await(5, TimeUnit.SECONDS));
                    return "\"stale-v1\"";
                }
                return fakeRedis.get(fullKey);
            });
            when(bucket.setIfAbsent(anyString(), any(Duration.class))).thenAnswer(s -> fakeRedis.putIfAbsent(fullKey, s.getArgument(0)) == null);
            when(bucket.delete()).thenAnswer(d -> fakeRedis.remove(fullKey) != null);
            when(bucket.compareAndSet(any(), any())).thenAnswer(c -> {
                String expected = c.getArgument(0);
                String next = c.getArgument(1);
                if (next == null) return fakeRedis.remove(fullKey, expected);
                return fakeRedis.replace(fullKey, expected, next);
            });
            return bucket;
        });
        RLock lock = mock(RLock.class);
        when(lock.tryLock(anyLong(), anyLong(), any(TimeUnit.class))).thenReturn(true);
        when(lock.isHeldByCurrentThread()).thenReturn(true);
        when(cacheClient.getLock(anyString())).thenReturn(lock);

        RedisClients clients = new RedisClients(mock(RedissonClient.class), cacheClient, "cs:test:race");
        DisplayCache cache = new DisplayCache(providerOf(clients), mapper, clock, 5_000L, 64);
        TypeReference<String> stringType = new TypeReference<>() {};

        // 场景 1：L2 读取期间并发触发 evictAfterCommit，旧 L2 返回值绝不能回填进 L1。
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            Future<String> l2Reader = executor.submit(() -> cache.read("k-l2", 60, stringType, () -> "unexpected"));
            assertTrue(l2ReadStarted.await(5, TimeUnit.SECONDS));
            cache.evictAfterCommit("k-l2");
            l2ReadRelease.countDown();
            assertEquals("stale-v1", l2Reader.get(5, TimeUnit.SECONDS));
            assertEquals("fresh-v2", cache.read("k-l2", 60, stringType, () -> "fresh-v2"), "L2 读期间已驱逐，旧值不得写入 L1");
        } finally {
            l2ReadRelease.countDown();
            executor.shutdownNow();
        }

        // 场景 2：readWithNullSentinel 抢锁后二次读取到损坏 JSON，必须 CAS 清理并成功回写健康值。
        String corruptKey = "cs:test:race:display:v1:k-corrupt";
        fakeRedis.put(corruptKey, "{broken-json");
        assertEquals("healed", cache.readWithNullSentinel("k-corrupt", 60, stringType, () -> "healed"));
        assertEquals("\"healed\"", fakeRedis.get(corruptKey));
    }

    @Test
    void realtimeEndpointConcurrentEvictionAndStartFailureRemainLeakFreeAndDeliverToSurvivor() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        List<RecordingSseEmitter> emitters = new CopyOnWriteArrayList<>();
        RealtimeEventEndpoint endpoint = newEndpoint(hub, null, clock, 60_000L, 1, 64, 1024, 300_000L, 5_000L, emitters);
        ExecutorService pool = Executors.newFixedThreadPool(8);
        try {
            CountDownLatch startGate = new CountDownLatch(1);
            List<Future<RecordingSseEmitter>> futures = new ArrayList<>();
            for (int i = 0; i < 24; i++) {
                futures.add(
                    pool.submit(() -> {
                        assertTrue(startGate.await(5, TimeUnit.SECONDS));
                        return (RecordingSseEmitter) endpoint.stream(principal("race-user"));
                    })
                );
            }
            startGate.countDown();
            List<RecordingSseEmitter> created = new ArrayList<>();
            for (Future<RecordingSseEmitter> f : futures) {
                created.add(f.get(5, TimeUnit.SECONDS));
            }
            assertEquals(1, endpoint.activeConnectionCount(), "高并发单用户上限驱逐后应严格仅存 1 条活跃连接");
            List<RecordingSseEmitter> survivors = created
                .stream()
                .filter(e -> !e.completed.get())
                .toList();
            assertEquals(1, survivors.size());

            // 存活连接必须稳定收到后续实时推送（不能因并发 computeIfAbsent/computeIfPresent 丢失频道订阅）。
            hub.publishRealtimeEventAfterCommit(
                "user:race-user",
                Map.of("type", "ORDER_READY", "orderId", "ord-survivor", "items", List.of(Map.of("name", "拿铁", "secretToken", "HIDDEN")))
            );
            assertTrue(
                survivors
                    .get(0)
                    .events.stream()
                    .anyMatch(e -> e.contains("ord-survivor") && e.contains("拿铁"))
            );
            assertTrue(
                survivors
                    .get(0)
                    .events.stream()
                    .noneMatch(e -> e.contains("HIDDEN")),
                "嵌套列表中的敏感字段也必须过滤"
            );
        } finally {
            endpoint.stop();
            pool.shutdownNow();
        }

        // 验证 start() 订阅失败时不泄漏心跳调度线程（按线程 ID 快照隔离同 JVM 缓存的 Spring 上下文实例）。
        Set<Long> beforeHeartbeatThreads = aliveHeartbeatThreadIds();
        cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort failingHub = mock(cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort.class);
        when(failingHub.subscribeRealtimeEvents(any())).thenThrow(new IllegalStateException("redis down"));
        assertThrows(IllegalStateException.class, () -> new RealtimeEventEndpoint(failingHub, null, clock, 50L, 5, 64, 1024, 300_000L, 5_000L));
        Set<Long> leakedHeartbeatThreads = aliveHeartbeatThreadIds();
        leakedHeartbeatThreads.removeAll(beforeHeartbeatThreads);
        assertTrue(leakedHeartbeatThreads.isEmpty(), "start() 失败时绝不能泄漏新的 realtime-sse-heartbeat 线程");
    }

    private Set<Long> aliveHeartbeatThreadIds() {
        Set<Long> ids = new java.util.HashSet<>();
        for (Thread thread : Thread.getAllStackTraces().keySet()) {
            if (thread.isAlive() && thread.getName().startsWith("realtime-sse-heartbeat-")) {
                ids.add(thread.getId());
            }
        }
        return ids;
    }

    private CampusRedisHub newLocalHub() {
        return new CampusRedisHub(emptyProvider(), mapper);
    }

    private ObjectProvider<RedisClients> emptyProvider() {
        return new DefaultListableBeanFactory().getBeanProvider(RedisClients.class);
    }

    private ObjectProvider<RedisClients> providerOf(RedisClients clients) {
        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", clients);
        return beans.getBeanProvider(RedisClients.class);
    }

    private static Principal principal(String userId) {
        return () -> userId;
    }

    private static WorkspaceSnapshot workspaceWith(MembershipVO... memberships) {
        Map<String, Set<String>> perms = new HashMap<>();
        for (MembershipVO membership : memberships) {
            if (membership != null && "ACTIVE".equals(membership.status())) {
                perms.put(membership.merchantId(), "OWNER".equals(membership.role()) ? MerchantPermissions.OWNER : MerchantPermissions.CLERK);
            }
        }
        return new WorkspaceSnapshot(false, List.of(memberships), Map.copyOf(perms), List.of());
    }

    private RealtimeEventEndpoint newEndpoint(
        CampusRedisHub hub,
        IWorkspaceQueryCase workspace,
        Clock clock,
        long heartbeatIntervalMs,
        int maxConnectionsPerUser,
        int ringBufferPerChannel,
        int maxBufferedChannels,
        long ringBufferTtlMs,
        long membershipRecheckTtlMs,
        List<RecordingSseEmitter> sink
    ) {
        return new RealtimeEventEndpoint(
            hub,
            workspace,
            clock,
            heartbeatIntervalMs,
            maxConnectionsPerUser,
            ringBufferPerChannel,
            maxBufferedChannels,
            ringBufferTtlMs,
            membershipRecheckTtlMs
        ) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                RecordingSseEmitter emitter = new RecordingSseEmitter(timeoutMs);
                sink.add(emitter);
                return emitter;
            }
        };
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

    private static class RecordingSseEmitter extends SseEmitter {

        final List<String> events = new CopyOnWriteArrayList<>();
        final AtomicBoolean completed = new AtomicBoolean(false);

        RecordingSseEmitter(long timeout) {
            super(timeout);
        }

        @Override
        public void send(SseEventBuilder builder) throws IOException {
            events.add(render(builder));
        }

        @Override
        public void complete() {
            completed.set(true);
            super.complete();
        }

        protected static String render(SseEventBuilder builder) {
            StringBuilder sb = new StringBuilder();
            for (var part : builder.build()) {
                sb.append(part.getData());
            }
            return sb.toString();
        }
    }
}
