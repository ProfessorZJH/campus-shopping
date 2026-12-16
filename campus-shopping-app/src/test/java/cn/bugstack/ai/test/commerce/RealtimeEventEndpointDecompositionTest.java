package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.cases.merchant.model.WorkspaceSnapshot;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.infrastructure.redis.CampusRedisHub;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.RealtimeEventEndpoint;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.lang.reflect.Modifier;
import java.security.Principal;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.context.SmartLifecycle;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * ADR-04 瘦身实时 SSE 子系统专项测试：
 * 验证 2 类收敛结构、并发连接上限、CRLF/C1 帧注入阻断、多租户（买家/商户/管理员）隔离、故障连接驱逐与 SmartLifecycle/DisposableBean 零泄漏停机。
 */
class RealtimeEventEndpointDecompositionTest {

    private static final Instant BASE_TIME = Instant.parse("2026-12-06T12:00:00Z");
    private final ObjectMapper mapper = new ObjectMapper();

    @Test
    void convergedRealtimeSubystemKeepsPackagePrivateRegistryAndImplementsLifecycleContracts() throws Exception {
        Class<?> registryClass = Class.forName("cn.bugstack.ai.trigger.http.RealtimeSubscriptionRegistry");
        assertFalse(Modifier.isPublic(registryClass.getModifiers()), "RealtimeSubscriptionRegistry 应保持包私有");
        assertTrue(SmartLifecycle.class.isAssignableFrom(RealtimeEventEndpoint.class));
        assertTrue(DisposableBean.class.isAssignableFrom(RealtimeEventEndpoint.class));
        assertThrows(ClassNotFoundException.class, () -> Class.forName("cn.bugstack.ai.trigger.http.RealtimeEventFrameWriter"));
    }

    @Test
    void concurrentConnectStormEnforcesGlobalAndPerUserCapsWithoutCrossTenantEviction() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, u -> emptySnapshot(), clock, 60_000L, 2, 5, 5_000L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                return new RecordingSseEmitter(timeoutMs);
            }
        };
        ExecutorService pool = Executors.newFixedThreadPool(8);
        try {
            CountDownLatch gate = new CountDownLatch(1);
            List<Future<?>> tasks = new ArrayList<>();
            for (int i = 0; i < 16; i++) {
                final String uid = "user-" + (i % 4);
                tasks.add(
                    pool.submit(() -> {
                        try {
                            gate.await(5, TimeUnit.SECONDS);
                            endpoint.stream(principal(uid));
                        } catch (AppException ex) {
                            assertEquals(ResponseCode.AUTH_RATE_LIMITED, ex.getResponseCode());
                            assertEquals(429, ex.getHttpStatus());
                        } catch (InterruptedException ignored) {
                            Thread.currentThread().interrupt();
                        }
                    })
                );
            }
            gate.countDown();
            for (Future<?> f : tasks) f.get(10, TimeUnit.SECONDS);
            assertTrue(endpoint.activeConnectionCount() <= 5, "活跃连接总数绝不能超过全局上限 5");
            assertTrue(endpoint.rejectedConnectionCount() + endpoint.evictedConnectionCount() >= 11L);
        } finally {
            pool.shutdownNow();
            endpoint.stop();
        }
        assertEquals(0, endpoint.activeConnectionCount());
    }

    @Test
    void controlCharsAndLineSeparatorsAreStrippedToPreventSseFrameSmuggling() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, u -> emptySnapshot(), clock, 60_000L, 5, 64, 5_000L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                return new RecordingSseEmitter(timeoutMs);
            }
        };
        try {
            RecordingSseEmitter sub = (RecordingSseEmitter) endpoint.stream(principal("u-safe"));
            hub.publishRealtimeEventAfterCommit(
                "user:u-safe",
                Map.of("type", "ORDER_PAID\r\nevent:evil\ndata:forged", "orderId", "ord-1\u0085\u2028INJECT", "secret", "TOP_SECRET")
            );
            awaitCondition(() -> sub.events.stream().anyMatch(e -> e.contains("ORDER_PAID")));
            String frame = sub.events
                .stream()
                .filter(e -> e.contains("ORDER_PAID"))
                .findFirst()
                .orElseThrow();
            assertFalse(frame.contains("event:evil"));
            assertFalse(frame.contains("forged"));
            assertFalse(frame.contains("INJECT"));
            assertFalse(frame.contains("TOP_SECRET"));
            JsonNode json = parseJson(frame);
            assertEquals("ORDER_PAID", json.get("eventType").asText());
            assertEquals("ord-1", json.get("entityId").asText());
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void multiTenantChannelsIsolateBuyerMerchantAndAdminAndEnforceAdminRevocation() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        AtomicBoolean isAdmin = new AtomicBoolean(true);
        IWorkspaceQueryCase ws = userId ->
            switch (userId) {
                case "admin-1" -> new WorkspaceSnapshot(isAdmin.get(), List.of(), Map.of(), List.of());
                case "merchant-1" -> new WorkspaceSnapshot(
                    false,
                    List.of(new MembershipVO("m-1", "merchant-1", "OWNER", "ACTIVE")),
                    Map.of("m-1", MerchantPermissions.OWNER),
                    List.of()
                );
                default -> emptySnapshot();
            };
        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, ws, clock, 60_000L, 5, 64, 5_000L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                return new RecordingSseEmitter(timeoutMs);
            }
        };
        try {
            RecordingSseEmitter admin = (RecordingSseEmitter) endpoint.stream(principal("admin-1"));
            RecordingSseEmitter merchant = (RecordingSseEmitter) endpoint.stream(principal("merchant-1"));
            RecordingSseEmitter buyer = (RecordingSseEmitter) endpoint.stream(principal("buyer-1"));

            hub.publishRealtimeEventAfterCommit("admin:platform", Map.of("type", "MERCHANT_REVIEWED", "merchantId", "m-9"));
            awaitCondition(() -> admin.events.stream().anyMatch(e -> e.contains("m-9")));
            assertTrue(merchant.events.stream().noneMatch(e -> e.contains("m-9")));
            assertTrue(buyer.events.stream().noneMatch(e -> e.contains("m-9")));

            isAdmin.set(false);
            endpoint.invalidateMembershipCache("admin-1");
            hub.publishRealtimeEventAfterCommit("admin:platform", Map.of("type", "MERCHANT_REVIEWED", "merchantId", "m-10"));
            hub.publishRealtimeEventAfterCommit("user:admin-1", Map.of("type", "ORDER_READY", "orderId", "ord-barrier"));
            awaitCondition(() -> admin.events.stream().anyMatch(e -> e.contains("ord-barrier")));
            assertTrue(admin.events.stream().noneMatch(e -> e.contains("m-10")));
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void throwingSubscriberIsEvictedWithoutAffectingHealthySubscribersAndRepeatedCyclesLeakZeroThreads() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        AtomicBoolean throwOnce = new AtomicBoolean(true);
        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, u -> emptySnapshot(), clock, 60_000L, 5, 64, 5_000L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                if (throwOnce.compareAndSet(true, false)) {
                    return new RecordingSseEmitter(timeoutMs) {
                        private boolean first = true;

                        @Override
                        public void send(SseEventBuilder builder) throws IOException {
                            if (first) {
                                first = false;
                                super.send(builder);
                            } else throw new IOException("client-reset");
                        }
                    };
                }
                return new RecordingSseEmitter(timeoutMs);
            }
        };
        try {
            endpoint.stream(principal("u-shared"));
            RecordingSseEmitter healthy = (RecordingSseEmitter) endpoint.stream(principal("u-shared"));
            hub.publishRealtimeEventAfterCommit("user:u-shared", Map.of("type", "ORDER_PAID", "orderId", "ord-ok"));
            awaitCondition(() -> healthy.events.stream().anyMatch(e -> e.contains("ord-ok")));
            awaitCondition(() -> endpoint.activeConnectionCount() == 1 && endpoint.failedEvictionCount() == 1L);
            assertEquals(1, endpoint.activeConnectionCount());
            assertEquals(1L, endpoint.failedEvictionCount());
        } finally {
            endpoint.destroy();
        }
        assertFalse(isThreadAlive(endpoint.heartbeatThreadName()));
        endpoint.start();
        endpoint.stop();
        assertFalse(isThreadAlive(endpoint.heartbeatThreadName()));
    }

    @Test
    void maxConnectionsPerUserOneEvictsPreviousConnectionAcrossRepeatedReconnects() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, u -> emptySnapshot(), clock, 60_000L, 1, 64, 5_000L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                return new RecordingSseEmitter(timeoutMs);
            }
        };
        try {
            List<RecordingSseEmitter> emitters = new ArrayList<>();
            for (int i = 0; i < 5; i++) {
                emitters.add((RecordingSseEmitter) endpoint.stream(principal("solo-user")));
                assertEquals(1, endpoint.activeConnectionCount(), "maxConnectionsPerUser=1 重复重连后活跃数必须恒为 1");
                assertEquals(i, endpoint.evictedConnectionCount(), "每次重连必须准确驱逐前一条连接");
            }
            for (int i = 0; i < 4; i++) {
                assertTrue(emitters.get(i).completed.get(), "前 4 条旧连接均应已被驱逐关闭");
            }
            assertFalse(emitters.get(4).completed.get());
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void slowBlockedSubscriberDoesNotStallPublishOrHealthySubscriberAndIsEvictedOnTimeout() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        CountDownLatch slowRelease = new CountDownLatch(1);
        AtomicBoolean slowFirst = new AtomicBoolean(true);
        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, u -> emptySnapshot(), clock, 60_000L, 5, 64, 5_000L, 120L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                if (slowFirst.compareAndSet(true, false)) {
                    return new RecordingSseEmitter(timeoutMs) {
                        private boolean handshakeDone = false;

                        @Override
                        public void send(SseEventBuilder builder) throws IOException {
                            if (!handshakeDone) {
                                handshakeDone = true;
                                super.send(builder);
                                return;
                            }
                            try {
                                slowRelease.await(5, TimeUnit.SECONDS);
                            } catch (InterruptedException e) {
                                Thread.currentThread().interrupt();
                                throw new IOException("interrupted-slow-client", e);
                            }
                        }
                    };
                }
                return new RecordingSseEmitter(timeoutMs);
            }
        };
        try {
            RecordingSseEmitter slow = (RecordingSseEmitter) endpoint.stream(principal("u-mixed"));
            RecordingSseEmitter healthy = (RecordingSseEmitter) endpoint.stream(principal("u-mixed"));

            long startNs = System.nanoTime();
            hub.publishRealtimeEventAfterCommit("user:u-mixed", Map.of("type", "ORDER_READY", "orderId", "ord-fast"));
            long publishElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs);
            assertTrue(publishElapsedMs < 200L, "慢 SSE 订阅者绝不得阻塞业务发布线程，实际耗时ms=" + publishElapsedMs);

            awaitCondition(() -> healthy.events.stream().anyMatch(e -> e.contains("ord-fast")));
            awaitCondition(() -> slow.completed.get() && endpoint.activeConnectionCount() == 1 && endpoint.failedEvictionCount() >= 1L);
            assertEquals(1, endpoint.activeConnectionCount());
        } finally {
            slowRelease.countDown();
            endpoint.stop();
        }
    }

    @Test
    void perConnectionBurstPreservesStrictFifoOrderWhileSlowSubscriberBlocks() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        CountDownLatch slowRelease = new CountDownLatch(1);
        AtomicBoolean slowFirst = new AtomicBoolean(true);
        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, u -> emptySnapshot(), clock, 60_000L, 5, 64, 5_000L, 200L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                if (slowFirst.compareAndSet(true, false)) {
                    return new RecordingSseEmitter(timeoutMs) {
                        private boolean handshakeDone = false;

                        @Override
                        public void send(SseEventBuilder builder) throws IOException {
                            if (!handshakeDone) {
                                handshakeDone = true;
                                super.send(builder);
                                return;
                            }
                            try {
                                slowRelease.await(5, TimeUnit.SECONDS);
                            } catch (InterruptedException e) {
                                Thread.currentThread().interrupt();
                                throw new IOException("interrupted-slow", e);
                            }
                        }
                    };
                }
                return new RecordingSseEmitter(timeoutMs);
            }
        };
        try {
            endpoint.stream(principal("u-fifo"));
            RecordingSseEmitter healthy = (RecordingSseEmitter) endpoint.stream(principal("u-fifo"));
            for (int i = 1; i <= 25; i++) {
                hub.publishRealtimeEventAfterCommit("user:u-fifo", Map.of("type", "ORDER_STATUS_CHANGED", "orderId", String.format("ord-%02d", i)));
            }
            awaitCondition(() -> healthy.events.stream().anyMatch(e -> e.contains("ord-25")));
            List<String> receivedOrder = healthy.events
                .stream()
                .filter(e -> e.contains("ORDER_STATUS_CHANGED"))
                .map(e -> {
                    int idx = e.indexOf("ord-");
                    return e.substring(idx, idx + 6);
                })
                .toList();
            List<String> expectedOrder = new ArrayList<>();
            for (int i = 1; i <= 25; i++) expectedOrder.add(String.format("ord-%02d", i));
            assertEquals(expectedOrder, receivedOrder, "单连接突发送达必须严格保持 FIFO 顺序且不受慢连接干扰");
        } finally {
            slowRelease.countDown();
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

    private JsonNode parseJson(String frame) throws Exception {
        for (String line : frame.split("\n")) if (line.startsWith("data:")) return mapper.readTree(line.substring(5));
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

    private static Principal principal(String id) {
        return () -> id;
    }

    private static WorkspaceSnapshot emptySnapshot() {
        return new WorkspaceSnapshot(false, List.of(), Map.of(), List.of());
    }

    private static final class MutableClock extends Clock {

        private final Instant current;

        MutableClock(Instant initial) {
            this.current = initial;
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
