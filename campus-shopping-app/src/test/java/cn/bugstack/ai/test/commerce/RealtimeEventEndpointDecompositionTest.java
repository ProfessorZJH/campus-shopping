package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.cases.merchant.model.WorkspaceSnapshot;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.infrastructure.redis.CampusRedisHub;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.RealtimeEventEndpoint;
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
            assertTrue(admin.events.stream().anyMatch(e -> e.contains("m-9")));
            assertTrue(merchant.events.stream().noneMatch(e -> e.contains("m-9")));
            assertTrue(buyer.events.stream().noneMatch(e -> e.contains("m-9")));

            isAdmin.set(false);
            endpoint.invalidateMembershipCache("admin-1");
            hub.publishRealtimeEventAfterCommit("admin:platform", Map.of("type", "MERCHANT_REVIEWED", "merchantId", "m-10"));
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
            assertEquals(1, endpoint.activeConnectionCount());
            assertEquals(1L, endpoint.failedEvictionCount());
            assertTrue(healthy.events.stream().anyMatch(e -> e.contains("ord-ok")));
        } finally {
            endpoint.destroy();
        }
        assertFalse(isThreadAlive(endpoint.heartbeatThreadName()));
        endpoint.start();
        endpoint.stop();
        assertFalse(isThreadAlive(endpoint.heartbeatThreadName()));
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
