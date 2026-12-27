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
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.security.Principal;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import org.junit.jupiter.api.Test;
import org.redisson.api.RBucket;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * ADR-03 & ADR-04 专项韧性测试：
 * 1. RealtimeEventEndpoint（Signal-Only 5 字段投影、带游标重连下发 resync.required、商户撤权即时阻断、单用户 FIFO 驱逐、心跳清理与 SmartLifecycle 零泄漏停机）；
 * 2. DisplayCache（纯 Redisson L2 命中/回源、空值哨兵防穿透、损坏 JSON 条件 CAS 自愈、事务提交后驱逐、故障 fail-open）。
 */
class RealtimeAndCacheResilienceTest {

    private static final Instant BASE_TIME = Instant.parse("2026-12-06T08:00:00Z");
    private final ObjectMapper mapper = new ObjectMapper();

    @Test
    void realtimeEndpointEmitsFiveFieldSignalOnlyFramesAndResyncRequiredOnCursorReconnect() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        IWorkspaceQueryCase workspace = userId ->
            "merchant-1".equals(userId)
                ? workspaceWith(new MembershipVO("m-1", "merchant-1", "OWNER", "ACTIVE"))
                : new WorkspaceSnapshot(false, List.of(), Map.of(), List.of());
        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, workspace, clock, 60_000L, 5, 64, 5_000L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                return new RecordingSseEmitter(timeoutMs);
            }
        };
        try {
            RecordingSseEmitter buyer = (RecordingSseEmitter) endpoint.stream(principal("buyer-1"));
            RecordingSseEmitter merchant = (RecordingSseEmitter) endpoint.stream(principal("merchant-1"));
            RecordingSseEmitter other = (RecordingSseEmitter) endpoint.stream(principal("buyer-2"));

            hub.publishRealtimeEventAfterCommit(
                "user:buyer-1",
                Map.of("type", "ORDER_READY", "orderId", "ord-1", "pickupCode", "A-101", "rawToken", "SECRET_TOK", "occurredAt", BASE_TIME.toString())
            );
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID", "orderId", "ord-2", "merchantId", "m-1", "pinCode", "654321"));

            awaitCondition(() -> buyer.events.stream().anyMatch(e -> e.contains("ord-1")));
            awaitCondition(() -> merchant.events.stream().anyMatch(e -> e.contains("ord-2")));

            String buyerFrame = buyer.events
                .stream()
                .filter(e -> e.contains("ord-1"))
                .findFirst()
                .orElseThrow();
            JsonNode buyerJson = parseJson(buyerFrame);
            assertEquals(5, buyerJson.size());
            assertEquals("ORDER_READY", buyerJson.get("eventType").asText());
            assertEquals("ORDER", buyerJson.get("entityType").asText());
            assertEquals("ord-1", buyerJson.get("entityId").asText());
            assertFalse(buyerFrame.contains("SECRET_TOK"));
            assertFalse(buyerFrame.contains("A-101"));

            assertTrue(merchant.events.stream().anyMatch(e -> e.contains("ord-2") && !e.contains("654321")));
            assertTrue(other.events.stream().noneMatch(e -> e.contains("ord-1") || e.contains("ord-2")));

            // 带 Last-Event-ID 重连仅下发带抖动的 resync.required，不重放旧业务事件。
            RecordingSseEmitter reconnected = (RecordingSseEmitter) endpoint.stream(principal("buyer-1"), "12345-1", null);
            assertTrue(reconnected.events.stream().anyMatch(e -> e.contains("event:resync.required") && e.contains("retry:")));
            assertTrue(reconnected.events.stream().noneMatch(e -> e.contains("ord-1")));
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void realtimeEndpointStopsDeliveringMerchantEventsAfterRevocationAndEvictsPerUserOverflow() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        AtomicBoolean activeMember = new AtomicBoolean(true);
        IWorkspaceQueryCase workspace = userId ->
            "staff-1".equals(userId) && activeMember.get()
                ? workspaceWith(new MembershipVO("m-1", "staff-1", "OWNER", "ACTIVE"))
                : new WorkspaceSnapshot(false, List.of(), Map.of(), List.of());

        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, workspace, clock, 60_000L, 2, 64, 5_000L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                return new RecordingSseEmitter(timeoutMs);
            }
        };
        try {
            RecordingSseEmitter s1 = (RecordingSseEmitter) endpoint.stream(principal("staff-1"));
            RecordingSseEmitter s2 = (RecordingSseEmitter) endpoint.stream(principal("staff-1"));
            RecordingSseEmitter s3 = (RecordingSseEmitter) endpoint.stream(principal("staff-1"));
            assertTrue(s1.completed.get(), "超出单用户上限 2 时最早连接应被 FIFO 驱逐");
            assertEquals(1L, endpoint.evictedConnectionCount());
            assertEquals(2, endpoint.activeConnectionCount());

            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID", "orderId", "ord-before"));
            awaitCondition(() -> s2.events.stream().anyMatch(e -> e.contains("ord-before")));
            awaitCondition(() -> s3.events.stream().anyMatch(e -> e.contains("ord-before")));

            activeMember.set(false);
            endpoint.invalidateMembershipCache("staff-1");
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID", "orderId", "ord-after"));
            hub.publishRealtimeEventAfterCommit("user:staff-1", Map.of("type", "ORDER_READY", "orderId", "ord-barrier"));
            awaitCondition(() -> s2.events.stream().anyMatch(e -> e.contains("ord-barrier")));
            assertTrue(s2.events.stream().noneMatch(e -> e.contains("ord-after")));
            assertTrue(s3.events.stream().noneMatch(e -> e.contains("ord-after")));
        } finally {
            endpoint.stop();
        }
    }

    private static void awaitCondition(java.util.function.BooleanSupplier cond) {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        while (!cond.getAsBoolean() && System.nanoTime() < deadline) {
            try {
                Thread.sleep(5);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        assertTrue(cond.getAsBoolean(), "等待异步 SSE 事件投递超时");
    }

    @Test
    void realtimeEndpointSendsHeartbeatsEvictsBrokenEmittersAndShutsDownCleanly() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        CountDownLatch heartbeatReceived = new CountDownLatch(1);
        AtomicBoolean failNextEmitter = new AtomicBoolean(true);
        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(
            hub,
            u -> new WorkspaceSnapshot(false, List.of(), Map.of(), List.of()),
            clock,
            40L,
            5,
            64,
            5_000L
        ) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                if (failNextEmitter.compareAndSet(true, false)) {
                    return new RecordingSseEmitter(timeoutMs) {
                        private boolean first = true;

                        @Override
                        public void send(SseEventBuilder builder) throws IOException {
                            if (first) {
                                first = false;
                                super.send(builder);
                            } else {
                                throw new IOException("broken-pipe");
                            }
                        }
                    };
                }
                return new RecordingSseEmitter(timeoutMs) {
                    @Override
                    public void send(SseEventBuilder builder) throws IOException {
                        super.send(builder);
                        if (events.get(events.size() - 1).contains("keep-alive")) heartbeatReceived.countDown();
                    }
                };
            }
        };
        try {
            endpoint.stream(principal("broken-user"));
            endpoint.stream(principal("healthy-user"));
            assertTrue(heartbeatReceived.await(3, TimeUnit.SECONDS), "健康订阅者应按周期收到心跳");
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
            while ((endpoint.activeConnectionCount() != 1 || endpoint.failedEvictionCount() < 1L) && System.nanoTime() < deadline) {
                Thread.sleep(15);
            }
            assertEquals(1, endpoint.activeConnectionCount());
            assertTrue(endpoint.failedEvictionCount() >= 1L);
        } finally {
            endpoint.stop();
        }
        assertFalse(endpoint.isRunning());
        assertEquals(0, endpoint.activeConnectionCount());
        assertFalse(isThreadAlive(endpoint.heartbeatThreadName()), "停机后心跳线程必须退出");
        AppException afterStop = assertThrows(AppException.class, () -> endpoint.stream(principal("after-stop")));
        assertEquals(ResponseCode.SERVICE_UNAVAILABLE, afterStop.getResponseCode());
        assertEquals(503, afterStop.getHttpStatus());
    }

    @Test
    @SuppressWarnings("unchecked")
    void displayCachePureL2HandlesHitMissNullSentinelCorruptHealAndEvictAfterCommit() {
        Map<String, String> fakeRedis = new ConcurrentHashMap<>();
        RedissonClient cacheClient = mock(RedissonClient.class);
        when(cacheClient.<String>getBucket(anyString(), eq(StringCodec.INSTANCE))).thenAnswer(inv -> {
            String fullKey = inv.getArgument(0);
            RBucket<String> b = mock(RBucket.class);
            when(b.get()).thenAnswer(g -> fakeRedis.get(fullKey));
            when(b.delete()).thenAnswer(d -> fakeRedis.remove(fullKey) != null);
            when(b.compareAndSet(any(), any())).thenAnswer(c -> {
                String exp = c.getArgument(0),
                    nxt = c.getArgument(1);
                return nxt == null ? fakeRedis.remove(fullKey, exp) : fakeRedis.replace(fullKey, exp, nxt);
            });
            when(b.setIfAbsent(anyString(), any(Duration.class))).thenAnswer(s -> fakeRedis.putIfAbsent(fullKey, s.getArgument(0)) == null);
            return b;
        });

        RedisClients clients = new RedisClients(cacheClient, "cs:test:l2");
        DisplayCache cache = new DisplayCache(providerOf(clients), mapper, Clock.fixed(BASE_TIME, ZoneOffset.UTC));
        TypeReference<String> strType = new TypeReference<>() {};

        // 1. 首次未命中写 L2，二次直接命中 L2。
        AtomicInteger loads = new AtomicInteger();
        assertEquals(
            "v1",
            cache.read("prod:1", 60, strType, () -> {
                loads.incrementAndGet();
                return "v1";
            })
        );
        assertEquals("v1", cache.read("prod:1", 60, strType, () -> fail("应命中 L2")));
        assertEquals(1, loads.get());
        assertEquals(1L, cache.l2Hits());

        // 2. evictAfterCommit 仅在事务提交后删除 L2，事务回滚不删除。
        TransactionSynchronizationManager.initSynchronization();
        try {
            cache.evictAfterCommit("prod:1");
            assertTrue(fakeRedis.containsKey("cs:test:l2:display:v1:prod:1"), "提交前不得提前删除 L2");
            for (TransactionSynchronization sync : TransactionSynchronizationManager.getSynchronizations()) {
                sync.afterCommit();
            }
            assertFalse(fakeRedis.containsKey("cs:test:l2:display:v1:prod:1"), "提交后必须删除 L2");
        } finally {
            TransactionSynchronizationManager.clearSynchronization();
        }

        // 3. 空值哨兵防穿透 + 损坏 JSON 条件自愈。
        assertNull(
            cache.readWithNullSentinel("missing:1", 60, strType, () -> {
                loads.incrementAndGet();
                return null;
            })
        );
        assertNull(cache.readWithNullSentinel("missing:1", 60, strType, () -> fail("空值哨兵应拦截回源")));
        assertEquals(2, loads.get());

        fakeRedis.put("cs:test:l2:display:v1:corrupt:1", "{not-json");
        assertEquals("healed", cache.read("corrupt:1", 60, strType, () -> "healed"));
        assertEquals("\"healed\"", fakeRedis.get("cs:test:l2:display:v1:corrupt:1"));
        assertTrue(cache.failures() >= 1L);
    }

    private JsonNode parseJson(String frame) throws Exception {
        for (String line : frame.split("\n")) {
            if (line.startsWith("data:")) return mapper.readTree(line.substring(5));
        }
        fail("缺少 data 行: " + frame);
        return null;
    }

    private static boolean isThreadAlive(String name) {
        return Thread.getAllStackTraces()
            .keySet()
            .stream()
            .anyMatch(t -> name.equals(t.getName()) && t.isAlive());
    }

    private CampusRedisHub newLocalHub() {
        return new CampusRedisHub(new DefaultListableBeanFactory().getBeanProvider(RedisClients.class), mapper);
    }

    private static ObjectProvider<RedisClients> providerOf(RedisClients clients) {
        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", clients);
        return beans.getBeanProvider(RedisClients.class);
    }

    private static Principal principal(String id) {
        return () -> id;
    }

    private static WorkspaceSnapshot workspaceWith(MembershipVO m) {
        return new WorkspaceSnapshot(false, List.of(m), Map.of(m.merchantId(), MerchantPermissions.OWNER), List.of());
    }

    private static final class MutableClock extends Clock {

        private final AtomicReference<Instant> current;

        MutableClock(Instant initial) {
            this.current = new AtomicReference<>(initial);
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
            StringBuilder sb = new StringBuilder();
            for (var part : builder.build()) sb.append(part.getData());
            events.add(sb.toString());
        }

        @Override
        public void complete() {
            completed.set(true);
        }
    }
}
