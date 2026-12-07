package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.cases.merchant.model.WorkspaceSnapshot;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.infrastructure.redis.CampusRedisHub;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.RealtimeEventEndpoint;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.lang.reflect.Field;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;
import java.security.Principal;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.context.SmartLifecycle;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * Wave 5 Track 5A：RealtimeEventEndpoint 拆分与 SSE 扇出加固单测与并发验证套件：
 * 1. 验证两个包级私有协作者边界及 SmartLifecycle/DisposableBean 契约；
 * 2. 验证并发建流风暴下的全局连接上限与单用户 FIFO 上限严格原子无穿透，且不跨租户驱逐；
 * 3. 验证 Last-Event-ID 与 event/id/payload 的 CR/LF/NUL 控制字符拦截、超长拒绝与严格合法 JSON 输出；
 * 4. 验证慢客户端与抛错客户端并发隔离扇出与自动驱逐，绝不阻塞健康订阅方（含心跳隔离）；
 * 5. 验证买家/商户/管理员三类租户频道严格隔离、撤权实时生效与查询异常失败关闭；
 * 6. 验证超大负载与不可序列化对象的有界 JSON 降级截断；
 * 7. 验证按实例命名心跳线程、扇出线程池与 SmartLifecycle/DisposableBean 零泄漏优雅停机。
 */
class RealtimeEventEndpointDecompositionTest {

    private static final Instant BASE_TIME = Instant.parse("2026-12-06T09:00:00Z");
    private final ObjectMapper mapper = new ObjectMapper();

    @Test
    void decomposedCollaboratorsArePackagePrivateAndEndpointImplementsLifecycleContracts() throws Exception {
        Class<?> registryClass = Class.forName("cn.bugstack.ai.trigger.http.RealtimeSubscriptionRegistry");
        Class<?> writerClass = Class.forName("cn.bugstack.ai.trigger.http.RealtimeEventFrameWriter");
        assertFalse(Modifier.isPublic(registryClass.getModifiers()), "RealtimeSubscriptionRegistry 应保持包级私有协作者边界");
        assertFalse(Modifier.isPublic(writerClass.getModifiers()), "RealtimeEventFrameWriter 应保持包级私有协作者边界");
        assertTrue(SmartLifecycle.class.isAssignableFrom(RealtimeEventEndpoint.class));
        assertTrue(DisposableBean.class.isAssignableFrom(RealtimeEventEndpoint.class));
    }

    @Test
    void concurrentConnectStormAtomicallyEnforcesGlobalAndPerUserCapsWithoutCrossTenantEviction() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        int maxPerUser = 2;
        int maxGlobal = 8;
        RealtimeEventEndpoint endpoint = newRecordingEndpoint(hub, null, clock, 60_000L, maxPerUser, maxGlobal, 64, 1024, 300_000L, 5_000L, 65_536, 1_000L);
        ExecutorService pool = Executors.newFixedThreadPool(16);
        try {
            int callers = 32;
            CyclicBarrier barrier = new CyclicBarrier(16);
            AtomicInteger peakObserved = new AtomicInteger(0);
            List<Future<RecordingSseEmitter>> futures = new ArrayList<>();
            for (int i = 0; i < callers; i++) {
                final int idx = i;
                futures.add(
                    pool.submit(() -> {
                        if (idx < 16) {
                            barrier.await(5, TimeUnit.SECONDS);
                        }
                        RecordingSseEmitter emitter = (RecordingSseEmitter) endpoint.stream(principal("storm-user-" + idx));
                        peakObserved.accumulateAndGet(endpoint.activeConnectionCount(), Math::max);
                        return emitter;
                    })
                );
            }
            List<RecordingSseEmitter> results = new ArrayList<>();
            for (Future<RecordingSseEmitter> future : futures) {
                results.add(future.get(5, TimeUnit.SECONDS));
            }
            assertTrue(peakObserved.get() <= maxGlobal, "并发建流峰值绝不能穿透全局上限: peak=" + peakObserved.get());
            assertEquals(maxGlobal, endpoint.activeConnectionCount(), "最终活跃连接数应严格等于全局上限");
            assertEquals(callers - maxGlobal, endpoint.rejectedConnectionCount(), "超额建流应全部被原子拒绝");

            long admitted = results
                .stream()
                .filter(e -> !e.completed.get())
                .count();
            long rejected = results
                .stream()
                .filter(e -> e.completed.get())
                .count();
            assertEquals(maxGlobal, admitted);
            assertEquals(callers - maxGlobal, rejected);
            assertTrue(
                results
                    .stream()
                    .filter(e -> e.completed.get())
                    .allMatch(e -> e.events.stream().anyMatch(frame -> frame.contains("event:rejected") && frame.contains("GLOBAL_CONNECTION_LIMIT"))),
                "全局上限拒绝的连接应收到规范 rejected 状态帧"
            );
        } finally {
            endpoint.stop();
        }

        // 验证租户内 FIFO 驱逐与全局上限协同：满载时新租户被拒且不踢出他租户，老租户达自身上限时仅替换自身最旧连接。
        RealtimeEventEndpoint scoped = newRecordingEndpoint(hub, null, clock, 60_000L, 2, 4, 64, 1024, 300_000L, 5_000L, 65_536, 1_000L);
        try {
            RecordingSseEmitter u1a = (RecordingSseEmitter) scoped.stream(principal("tenant-1"));
            RecordingSseEmitter u1b = (RecordingSseEmitter) scoped.stream(principal("tenant-1"));
            RecordingSseEmitter u2a = (RecordingSseEmitter) scoped.stream(principal("tenant-2"));
            RecordingSseEmitter u2b = (RecordingSseEmitter) scoped.stream(principal("tenant-2"));
            assertEquals(4, scoped.activeConnectionCount());

            // 全局 4/4 已满，tenant-3 建流必须被拒绝，tenant-1 与 tenant-2 均不受影响。
            RecordingSseEmitter u3Rejected = (RecordingSseEmitter) scoped.stream(principal("tenant-3"));
            assertTrue(u3Rejected.completed.get());
            assertTrue(u3Rejected.events.stream().anyMatch(e -> e.contains("GLOBAL_CONNECTION_LIMIT")));
            assertEquals(4, scoped.activeConnectionCount());
            assertFalse(u1a.completed.get());
            assertFalse(u2a.completed.get());

            // tenant-1 在全局满载下并发打开 16 条新连接：仅 FIFO 替换 tenant-1 自身旧连接，tenant-2 两条连接始终存活。
            CountDownLatch gate = new CountDownLatch(1);
            List<Future<RecordingSseEmitter>> storm = new ArrayList<>();
            for (int i = 0; i < 16; i++) {
                storm.add(
                    pool.submit(() -> {
                        assertTrue(gate.await(5, TimeUnit.SECONDS));
                        return (RecordingSseEmitter) scoped.stream(principal("tenant-1"));
                    })
                );
            }
            gate.countDown();
            List<RecordingSseEmitter> u1StormEmitters = new ArrayList<>();
            for (Future<RecordingSseEmitter> f : storm) {
                u1StormEmitters.add(f.get(5, TimeUnit.SECONDS));
            }
            assertEquals(4, scoped.activeConnectionCount());
            assertFalse(u2a.completed.get(), "tenant-1 并发建流风暴绝不能驱逐 tenant-2 的活跃连接");
            assertFalse(u2b.completed.get(), "tenant-1 并发建流风暴绝不能驱逐 tenant-2 的活跃连接");
            assertTrue(u1a.completed.get());
            assertTrue(u1b.completed.get());
            long u1Alive = u1StormEmitters
                .stream()
                .filter(e -> !e.completed.get())
                .count();
            assertEquals(2L, u1Alive, "tenant-1 并发建流后应严格保留 2 条活跃连接");

            hub.publishRealtimeEventAfterCommit("user:tenant-1", Map.of("type", "ORDER_READY", "orderId", "ord-after-storm"));
            long u1Delivered = u1StormEmitters
                .stream()
                .filter(e -> !e.completed.get() && e.events.stream().anyMatch(frame -> frame.contains("ord-after-storm")))
                .count();
            assertEquals(2L, u1Delivered, "tenant-1 全部 2 条存活连接都必须稳定收到后续事件");
        } finally {
            scoped.stop();
            pool.shutdownNow();
        }
    }

    @Test
    void lastEventIdAndEventFieldSanitizationBlocksCrlfControlCharsAndOversizedInputs() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        RealtimeEventEndpoint endpoint = newRecordingEndpoint(hub, null, clock, 60_000L, 10, 64, 64, 1024, 300_000L, 5_000L, 65_536, 1_000L);
        try {
            RecordingSseEmitter live = (RecordingSseEmitter) endpoint.stream(principal("alice"));
            assertEquals(1, live.events.size());
            String handshake = live.events.get(0);
            assertTrue(handshake.contains("retry:3000"), "握手帧应声明规范 retry: 重连间隔");
            assertTrue(handshake.contains("event:connected"));
            JsonNode handshakeJson = parseEventDataJson(handshake);
            assertEquals("alice", handshakeJson.get("userId").asText());

            // 1. 尝试通过事件类型与负载字段注入 CR/LF/NUL 伪造 SSE 帧。
            Map<String, Object> injected = new LinkedHashMap<>();
            injected.put("type", "ORDER_PAID\r\nevent:HACKED\r\ndata:{\"admin\":true}");
            injected.put("orderId", "ord-crlf-1");
            injected.put("note", "line1\r\nline2\0end");
            injected.put("bad\r\nkey", "safe-val");
            hub.publishRealtimeEventAfterCommit("user:alice", injected);

            // 2. 纯控制字符事件名与超长事件名均应被安全收口。
            hub.publishRealtimeEventAfterCommit("user:alice", Map.of("type", "\r\n\0\u0007", "orderId", "ord-ctrl-only"));
            hub.publishRealtimeEventAfterCommit("user:alice", Map.of("type", "E".repeat(150), "orderId", "ord-long-type"));

            assertEquals(4, live.events.size());
            for (String frame : live.events) {
                assertFalse(frame.contains("\r"), "SSE 帧绝不能包含原始 CR: " + frame);
                assertFalse(frame.contains("\0"), "SSE 帧绝不能包含 NUL 字节: " + frame);
                assertFalse(frame.contains("event:HACKED"), "注入的伪造 event:HACKED 帧必须被彻底阻断");
            }
            assertTrue(live.events.get(1).contains("event:ORDER_PAID\n"), "首个 CR/LF 前的合法事件名应完整保留");
            assertEquals(
                1L,
                live.events
                    .get(1)
                    .lines()
                    .filter(l -> l.startsWith("event:"))
                    .count(),
                "单条 SSE 帧只能包含一行 event:"
            );
            assertEquals(
                1L,
                live.events
                    .get(1)
                    .lines()
                    .filter(l -> l.startsWith("id:"))
                    .count(),
                "单条 SSE 帧只能包含一行 id:"
            );
            assertEquals(
                1L,
                live.events
                    .get(1)
                    .lines()
                    .filter(l -> l.startsWith("data:"))
                    .count(),
                "单条 SSE 帧只能包含一行 data:"
            );
            JsonNode injectedData = parseEventDataJson(live.events.get(1));
            assertEquals("ORDER_PAID", injectedData.get("type").asText(), "JSON 负载中的 type 字段也应与清洗后的 event 名保持一致");
            assertEquals("ord-crlf-1", injectedData.get("orderId").asText());
            assertEquals("line1\r\nline2\0end", injectedData.get("note").asText(), "JSON 转义后应用层可完整还原正文且不破坏 SSE 单行边界");

            assertTrue(live.events.get(2).contains("event:event\n"), "纯控制字符事件名应安全回退为 event");
            String longFrame = live.events.get(3);
            assertTrue(longFrame.contains("event:" + "E".repeat(64) + "\n"), "超长事件名应截断至 64 字符上限");

            // 3. 校验 Last-Event-ID 头与 query 参数对控制字符（\r/\n/\0/0x07）及超长字符串的严格拒收。
            List<String[]> maliciousCursors = List.of(
                new String[] { "0\r\nX-Injected: 1", "0" },
                new String[] { "0\n", null },
                new String[] { "0\0", "0" },
                new String[] { "\u00070", "0" },
                new String[] { "0".repeat(2048), "0" },
                new String[] { null, "0\r\n" },
                new String[] { null, "0\0" },
                new String[] { null, "9".repeat(128) },
                new String[] { "+1", null }
            );
            for (String[] pair : maliciousCursors) {
                RecordingSseEmitter attempt = (RecordingSseEmitter) endpoint.stream(principal("alice"), pair[0], pair[1]);
                assertEquals(1, attempt.events.size(), "非法/恶意 Last-Event-ID 不得触发历史重放: header=" + pair[0] + ", param=" + pair[1]);
            }

            // 4. 合法游标仍正常重放全部 3 条安全清洗后的事件。
            RecordingSseEmitter validReplay = (RecordingSseEmitter) endpoint.stream(principal("alice"), "0", null);
            assertEquals(4, validReplay.events.size());
            assertEquals(3L, endpoint.replayedEventCount());
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void slowAndThrowingSubscribersAreIsolatedAndEvictedWithoutStallingHealthySubscribers() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        IWorkspaceQueryCase workspace = userId -> workspaceWith(false, new MembershipVO("m-1", userId, "STAFF", "ACTIVE"));

        CountDownLatch slowEntered = new CountDownLatch(1);
        CountDownLatch releaseSlow = new CountDownLatch(1);
        CountDownLatch healthyReceivedFirst = new CountDownLatch(1);
        AtomicInteger createdIndex = new AtomicInteger();

        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, workspace, clock, 60_000L, 5, 64, 64, 1024, 300_000L, 5_000L, 65_536, 150L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                int idx = createdIndex.incrementAndGet();
                if (idx == 1) {
                    // 第 1 位订阅者模拟严重阻塞的慢客户端：收到业务事件时无限阻塞直到被超时中断。
                    return new RecordingSseEmitter(timeoutMs) {
                        @Override
                        public void send(SseEventBuilder builder) throws IOException {
                            String rendered = render(builder);
                            if (rendered.contains("event:connected")) {
                                events.add(rendered);
                                return;
                            }
                            slowEntered.countDown();
                            try {
                                releaseSlow.await(10, TimeUnit.SECONDS);
                            } catch (InterruptedException interrupted) {
                                Thread.currentThread().interrupt();
                                throw new IOException("slow subscriber interrupted", interrupted);
                            }
                        }
                    };
                }
                if (idx == 2) {
                    // 第 2 位订阅者模拟断开连接抛出 IOException。
                    return new RecordingSseEmitter(timeoutMs) {
                        @Override
                        public void send(SseEventBuilder builder) throws IOException {
                            String rendered = render(builder);
                            if (rendered.contains("event:connected")) {
                                events.add(rendered);
                                return;
                            }
                            throw new IOException("connection reset by peer");
                        }
                    };
                }
                if (idx == 3) {
                    // 第 3 位订阅者模拟底层容器抛出运行时异常。
                    return new RecordingSseEmitter(timeoutMs) {
                        @Override
                        public void send(SseEventBuilder builder) throws IOException {
                            String rendered = render(builder);
                            if (rendered.contains("event:connected")) {
                                events.add(rendered);
                                return;
                            }
                            throw new IllegalStateException("async response already committed");
                        }
                    };
                }
                // 第 4 位订阅者为健康客户端，必须不受前 3 位慢/坏客户端影响即时收到推送。
                return new RecordingSseEmitter(timeoutMs) {
                    @Override
                    public void send(SseEventBuilder builder) throws IOException {
                        String rendered = render(builder);
                        events.add(rendered);
                        if (rendered.contains("ord-isolate-1")) {
                            healthyReceivedFirst.countDown();
                        }
                    }
                };
            }
        };

        ExecutorService publisherPool = Executors.newSingleThreadExecutor();
        try {
            RecordingSseEmitter slow = (RecordingSseEmitter) endpoint.stream(principal("staff-slow"));
            RecordingSseEmitter ioFail = (RecordingSseEmitter) endpoint.stream(principal("staff-io-fail"));
            RecordingSseEmitter runtimeFail = (RecordingSseEmitter) endpoint.stream(principal("staff-rt-fail"));
            RecordingSseEmitter healthy = (RecordingSseEmitter) endpoint.stream(principal("staff-healthy"));
            assertEquals(4, endpoint.activeConnectionCount());

            long startNanos = System.nanoTime();
            Future<?> publishTask = publisherPool.submit(() ->
                hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID", "orderId", "ord-isolate-1"))
            );

            assertTrue(slowEntered.await(2, TimeUnit.SECONDS), "慢订阅者应已进入发送阻塞");
            assertTrue(healthyReceivedFirst.await(800, TimeUnit.MILLISECONDS), "健康订阅者必须在慢客户端超时前即时收到推送");
            publishTask.get(3, TimeUnit.SECONDS);
            long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos);
            assertTrue(elapsedMs < 2_500L, "扇出应在单次发送超时预算内完成而非被慢客户端拖死 10s: elapsedMs=" + elapsedMs);

            assertEquals(1, endpoint.activeConnectionCount(), "慢客户端与两个抛错客户端应被全部自动驱逐");
            assertTrue(endpoint.slowOrFailedEvictionCount() >= 3L);
            assertTrue(slow.completed.get(), "超时的慢客户端应被干净完成关闭");
            assertTrue(ioFail.completed.get(), "IOException 客户端应被干净完成关闭");
            assertTrue(runtimeFail.completed.get(), "RuntimeException 客户端应被干净完成关闭");
            assertFalse(healthy.completed.get(), "健康订阅者绝不能被连带关闭");

            // 二次发布应立即仅送达健康客户端且零额外等待。
            long secondStart = System.nanoTime();
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_READY", "orderId", "ord-isolate-2"));
            long secondMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - secondStart);
            assertTrue(secondMs < 500L, "已驱逐慢客户端后后续发布应恢复极速: secondMs=" + secondMs);
            assertTrue(healthy.events.stream().anyMatch(e -> e.contains("ord-isolate-2")));
        } finally {
            releaseSlow.countDown();
            publisherPool.shutdownNow();
            endpoint.stop();
        }
    }

    @Test
    void slowHeartbeatSubscriberIsEvictedWithoutStallingHealthyHeartbeats() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        CountDownLatch slowHeartbeatEntered = new CountDownLatch(1);
        CountDownLatch releaseSlowHeartbeat = new CountDownLatch(1);
        CountDownLatch healthyHeartbeatReceived = new CountDownLatch(1);
        AtomicInteger createdIndex = new AtomicInteger();

        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, null, clock, 40L, 5, 64, 64, 1024, 300_000L, 5_000L, 65_536, 120L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                int idx = createdIndex.incrementAndGet();
                if (idx == 1) {
                    return new RecordingSseEmitter(timeoutMs) {
                        @Override
                        public void send(SseEventBuilder builder) throws IOException {
                            String rendered = render(builder);
                            if (rendered.contains("keep-alive")) {
                                slowHeartbeatEntered.countDown();
                                try {
                                    releaseSlowHeartbeat.await(10, TimeUnit.SECONDS);
                                } catch (InterruptedException interrupted) {
                                    Thread.currentThread().interrupt();
                                    throw new IOException("slow heartbeat interrupted", interrupted);
                                }
                                return;
                            }
                            events.add(rendered);
                        }
                    };
                }
                return new RecordingSseEmitter(timeoutMs) {
                    @Override
                    public void send(SseEventBuilder builder) throws IOException {
                        String rendered = render(builder);
                        events.add(rendered);
                        if (rendered.contains("keep-alive")) {
                            healthyHeartbeatReceived.countDown();
                        }
                    }
                };
            }
        };

        try {
            RecordingSseEmitter slowHb = (RecordingSseEmitter) endpoint.stream(principal("hb-slow"));
            RecordingSseEmitter healthyHb = (RecordingSseEmitter) endpoint.stream(principal("hb-healthy"));
            assertEquals(2, endpoint.activeConnectionCount());

            assertTrue(slowHeartbeatEntered.await(2, TimeUnit.SECONDS), "慢心跳客户端应进入心跳阻塞");
            assertTrue(healthyHeartbeatReceived.await(2, TimeUnit.SECONDS), "健康客户端必须在慢心跳客户端阻塞期间正常收到 :keep-alive");

            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
            while ((endpoint.activeConnectionCount() != 1 || !slowHb.completed.get()) && System.nanoTime() < deadline) {
                Thread.sleep(15);
            }
            assertEquals(1, endpoint.activeConnectionCount(), "超时慢心跳客户端应被自动驱逐");
            assertTrue(slowHb.completed.get(), "被驱逐的慢心跳客户端应干净完成");
            assertFalse(healthyHb.completed.get(), "健康心跳客户端应保持存活");
            assertTrue(endpoint.slowOrFailedEvictionCount() >= 1L);
        } finally {
            releaseSlowHeartbeat.countDown();
            endpoint.stop();
        }
    }

    @Test
    void multiTenantChannelIsolationSeparatesBuyerMerchantAndAdminAndEnforcesRevocation() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        AtomicBoolean adminActive = new AtomicBoolean(true);
        AtomicBoolean failWorkspace = new AtomicBoolean(false);
        IWorkspaceQueryCase workspace = userId -> {
            if (failWorkspace.get()) {
                throw new IllegalStateException("db unavailable");
            }
            return switch (userId) {
                case "buyer-1", "buyer-2" -> workspaceWith(false);
                case "staff-m1" -> workspaceWith(false, new MembershipVO("m-1", "staff-m1", "STAFF", "ACTIVE"));
                case "admin-1" -> workspaceWith(adminActive.get());
                default -> workspaceWith(false);
            };
        };

        RealtimeEventEndpoint endpoint = newRecordingEndpoint(hub, workspace, clock, 60_000L, 5, 64, 64, 1024, 300_000L, 5_000L, 65_536, 1_000L);
        try {
            RecordingSseEmitter buyer1 = (RecordingSseEmitter) endpoint.stream(principal("buyer-1"));
            RecordingSseEmitter buyer2 = (RecordingSseEmitter) endpoint.stream(principal("buyer-2"));
            RecordingSseEmitter staffM1 = (RecordingSseEmitter) endpoint.stream(principal("staff-m1"));
            RecordingSseEmitter admin1 = (RecordingSseEmitter) endpoint.stream(principal("admin-1"));

            hub.publishRealtimeEventAfterCommit("user:buyer-1", Map.of("type", "ORDER_READY", "orderId", "buyer1-only"));
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID", "orderId", "merchant1-only"));
            hub.publishRealtimeEventAfterCommit("admin:alerts", Map.of("type", "RISK_ALERT", "alertId", "admin-only-1"));
            hub.publishRealtimeEventAfterCommit("admin", Map.of("type", "SYSTEM_NOTICE", "alertId", "admin-root-1"));
            // 未知前缀与含控制字符的畸形频道必须全部丢弃，不得缓冲或泄露给任何租户。
            hub.publishRealtimeEventAfterCommit("public:broadcast", Map.of("type", "LEAK", "orderId", "should-drop"));
            hub.publishRealtimeEventAfterCommit("admin:\r\nevil", Map.of("type", "LEAK", "orderId", "should-drop-2"));

            assertTrue(buyer1.events.stream().anyMatch(e -> e.contains("buyer1-only")));
            assertTrue(
                buyer1.events
                    .stream()
                    .noneMatch(e -> e.contains("merchant1-only") || e.contains("admin-only-1") || e.contains("admin-root-1") || e.contains("should-drop"))
            );

            assertTrue(
                buyer2.events
                    .stream()
                    .noneMatch(e -> e.contains("buyer1-only") || e.contains("merchant1-only") || e.contains("admin-only-1") || e.contains("should-drop"))
            );

            assertTrue(staffM1.events.stream().anyMatch(e -> e.contains("merchant1-only")));
            assertTrue(
                staffM1.events
                    .stream()
                    .noneMatch(e -> e.contains("buyer1-only") || e.contains("admin-only-1") || e.contains("admin-root-1") || e.contains("should-drop"))
            );

            assertTrue(admin1.events.stream().anyMatch(e -> e.contains("admin-only-1")));
            assertTrue(admin1.events.stream().anyMatch(e -> e.contains("admin-root-1")));
            assertTrue(admin1.events.stream().noneMatch(e -> e.contains("buyer1-only") || e.contains("merchant1-only") || e.contains("should-drop")));

            // 有效管理员断线重连应仅重放 admin 频道历史，不得重放买家或商户事件。
            RecordingSseEmitter adminReplay = (RecordingSseEmitter) endpoint.stream(principal("admin-1"), "0", null);
            assertTrue(adminReplay.events.stream().anyMatch(e -> e.contains("admin-only-1")));
            assertTrue(adminReplay.events.stream().anyMatch(e -> e.contains("admin-root-1")));
            assertTrue(adminReplay.events.stream().noneMatch(e -> e.contains("buyer1-only") || e.contains("merchant1-only")));

            // 权限查询异常时必须失败关闭，不推送管理员事件。
            clock.advance(Duration.ofSeconds(6));
            failWorkspace.set(true);
            hub.publishRealtimeEventAfterCommit("admin:alerts", Map.of("type", "RISK_ALERT", "alertId", "admin-during-error"));
            assertTrue(admin1.events.stream().noneMatch(e -> e.contains("admin-during-error")));
            failWorkspace.set(false);

            // 撤销管理员权限后显式失效缓存：实时推送立即阻断，且重连也不得重放历史管理员事件。
            adminActive.set(false);
            endpoint.invalidateMembershipCache("admin-1");
            hub.publishRealtimeEventAfterCommit("admin:alerts", Map.of("type", "RISK_ALERT", "alertId", "admin-after-revoke"));
            assertTrue(admin1.events.stream().noneMatch(e -> e.contains("admin-after-revoke")));

            RecordingSseEmitter revokedAdminReconnect = (RecordingSseEmitter) endpoint.stream(principal("admin-1"), "0", null);
            assertTrue(
                revokedAdminReconnect.events.stream().noneMatch(e -> e.contains("admin-only-1") || e.contains("admin-after-revoke")),
                "被撤销管理员权限的用户重连时绝不能重放历史管理员事件"
            );
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void boundedPayloadSerializationTruncatesOversizedEventsAndHandlesUnserializableValues() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        int maxPayloadBytes = 512;
        RealtimeEventEndpoint endpoint = newRecordingEndpoint(hub, null, clock, 60_000L, 5, 64, 64, 1024, 300_000L, 5_000L, maxPayloadBytes, 1_000L);
        try {
            RecordingSseEmitter buyer = (RecordingSseEmitter) endpoint.stream(principal("u-bound"));

            Map<String, Object> oversized = new LinkedHashMap<>();
            oversized.put("type", "ORDER_PAID");
            oversized.put("orderId", "ord-big-1");
            oversized.put("merchantId", "m-9");
            oversized.put("rawToken", "SECRET_MUST_NEVER_LEAK");
            oversized.put("blob", "X".repeat(4096));
            hub.publishRealtimeEventAfterCommit("user:u-bound", oversized);

            assertEquals(2, buyer.events.size());
            String truncatedFrame = buyer.events.get(1);
            assertFalse(truncatedFrame.contains("SECRET_MUST_NEVER_LEAK"));
            String rawData = extractDataPayload(truncatedFrame);
            assertTrue(rawData.getBytes(StandardCharsets.UTF_8).length <= maxPayloadBytes, "截断后的 JSON 负载字节数必须严格 <= maxPayloadBytes");
            JsonNode truncatedJson = mapper.readTree(rawData);
            assertTrue(truncatedJson.get("truncated").asBoolean());
            assertEquals("ORDER_PAID", truncatedJson.get("type").asText());
            assertEquals("ord-big-1", truncatedJson.get("orderId").asText());
            assertTrue(truncatedJson.get("originalBytes").asInt() > maxPayloadBytes);
            assertEquals(1L, endpoint.truncatedPayloadCount());

            // 不可序列化对象（无 Jackson 属性的裸 Object）不得中断扇出，应降级为合法最小 JSON。
            Map<String, Object> unserializable = new HashMap<>();
            unserializable.put("type", "ORDER_UPDATED");
            unserializable.put("broken", new Object());
            hub.publishRealtimeEventAfterCommit("user:u-bound", unserializable);

            assertEquals(3, buyer.events.size());
            JsonNode fallbackJson = parseEventDataJson(buyer.events.get(2));
            assertEquals("ORDER_UPDATED", fallbackJson.get("type").asText());
            assertTrue(fallbackJson.get("serializationFallback").asBoolean());
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void smartLifecycleAndDisposableBeanStopCleanlyWithZeroLeakedThreadsAndShutdownStatus() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        CountDownLatch ep1Heartbeat = new CountDownLatch(1);
        CountDownLatch ep2Heartbeat = new CountDownLatch(1);

        RealtimeEventEndpoint ep1 = newHeartbeatLatchEndpoint(hub, clock, 30L, ep1Heartbeat);
        RealtimeEventEndpoint ep2 = newHeartbeatLatchEndpoint(hub, clock, 30L, ep2Heartbeat);
        assertNotEquals(ep1.heartbeatThreadName(), ep2.heartbeatThreadName(), "不同实例必须使用按实例编号区分的心跳线程名");
        assertTrue(ep1.heartbeatThreadName().startsWith("realtime-sse-heartbeat-"));

        String ep1Seq = ep1.heartbeatThreadName().substring("realtime-sse-heartbeat-".length());
        String ep2Seq = ep2.heartbeatThreadName().substring("realtime-sse-heartbeat-".length());
        try {
            RecordingSseEmitter c1 = (RecordingSseEmitter) ep1.stream(principal("u-ep1"));
            RecordingSseEmitter c2 = (RecordingSseEmitter) ep2.stream(principal("u-ep2"));

            // 触发真实事件扇出与心跳，确保心跳线程与扇出工作线程均已真实拉起。
            hub.publishRealtimeEventAfterCommit("user:u-ep1", Map.of("type", "ORDER_PAID", "orderId", "ep1-ord"));
            hub.publishRealtimeEventAfterCommit("user:u-ep2", Map.of("type", "ORDER_PAID", "orderId", "ep2-ord"));
            assertTrue(ep1Heartbeat.await(3, TimeUnit.SECONDS));
            assertTrue(ep2Heartbeat.await(3, TimeUnit.SECONDS));
            assertTrue(c1.events.stream().anyMatch(e -> e.contains("ep1-ord")));
            assertTrue(c2.events.stream().anyMatch(e -> e.contains("ep2-ord")));

            // 1. SmartLifecycle.stop(Runnable) 停机验证：连接完成、零线程残留、新连接返回规范 shutdown 状态帧。
            AtomicBoolean callbackRan = new AtomicBoolean(false);
            ep1.stop(() -> callbackRan.set(true));
            assertTrue(callbackRan.get());
            assertFalse(ep1.isRunning());
            assertFalse(ep1.isAccepting());
            assertEquals(0, ep1.activeConnectionCount());
            assertTrue(c1.completed.get());
            assertTrue(
                aliveThreadsWithPrefixes(ep1.heartbeatThreadName(), "realtime-sse-fanout-" + ep1Seq + "-").isEmpty(),
                "ep1 停机后不得残留心跳或扇出线程"
            );

            RecordingSseEmitter lateConn = (RecordingSseEmitter) ep1.stream(principal("late-after-stop"));
            assertTrue(lateConn.completed.get());
            assertTrue(lateConn.events.stream().anyMatch(e -> e.contains("event:shutdown") && e.contains("ENDPOINT_STOPPED")));
            assertEquals(0, ep1.activeConnectionCount());
            assertTrue(ep1.rejectedConnectionCount() >= 1L);
            assertTrue(aliveThreadsWithPrefixes(ep1.heartbeatThreadName(), "realtime-sse-fanout-" + ep1Seq + "-").isEmpty());

            // 2. DisposableBean.destroy()（@PreDestroy）停机验证，且重复 destroy 幂等无副作用。
            ep2.destroy();
            ep2.destroy();
            assertFalse(ep2.isRunning());
            assertFalse(ep2.isAccepting());
            assertEquals(0, ep2.activeConnectionCount());
            assertTrue(c2.completed.get());
            assertEquals(0, hub.telemetry().activeRealtimeSubscribers(), "两实例全部销毁后 Hub 共享订阅数应清零");
            assertTrue(
                aliveThreadsWithPrefixes(ep2.heartbeatThreadName(), "realtime-sse-fanout-" + ep2Seq + "-").isEmpty(),
                "ep2 销毁后不得残留心跳或扇出线程"
            );
        } finally {
            ep1.stop();
            ep2.stop();
        }

        // 3. start() 订阅 Hub 失败时绝不能泄漏心跳线程或扇出工作线程。
        Set<Long> beforeThreads = aliveRealtimeThreadIds();
        ICampusRedisPort failingHub = mock(ICampusRedisPort.class);
        when(failingHub.subscribeRealtimeEvents(any())).thenThrow(new IllegalStateException("redis unreachable"));
        assertThrows(IllegalStateException.class, () ->
            new RealtimeEventEndpoint(failingHub, null, clock, 40L, 5, 64, 64, 1024, 300_000L, 5_000L, 65_536, 500L)
        );
        Set<Long> leaked = aliveRealtimeThreadIds();
        leaked.removeAll(beforeThreads);
        assertTrue(leaked.isEmpty(), "start() 失败时绝不能泄漏任何 realtime-sse-* 线程");
    }

    @Test
    void lateAndReentrantEmitterCallbacksAreIdempotentWithoutDeadlockOrRemovingReplacement() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        RealtimeEventEndpoint endpoint = newRecordingEndpoint(hub, null, clock, 60_000L, 1, 16, 64, 1024, 300_000L, 5_000L, 65_536, 1_000L);
        try {
            RecordingSseEmitter first = (RecordingSseEmitter) endpoint.stream(principal("same-user"));
            assertEquals(1, endpoint.activeConnectionCount());

            // 同一用户新连接 FIFO 驱逐 first；complete() 内部同步触发 onCompletion 不得死锁。
            RecordingSseEmitter second = (RecordingSseEmitter) endpoint.stream(principal("same-user"));
            assertTrue(first.completed.get(), "被 FIFO 驱逐的旧连接必须已完成");
            assertFalse(second.completed.get(), "新连接必须保持存活");
            assertEquals(1, endpoint.activeConnectionCount());

            // 模拟被驱逐旧连接迟到/重复触发 onCompletion、onTimeout 与 onError 回调：绝不能误删新连接或使计数跌破 0。
            first.fireCompletion();
            first.fireTimeout();
            first.fireError(new IOException("late broken pipe"));
            first.fireCompletion();
            assertEquals(1, endpoint.activeConnectionCount(), "旧连接迟到回调绝不能影响新连接计数");
            assertFalse(second.completed.get(), "旧连接迟到回调绝不能误关闭新连接");

            hub.publishRealtimeEventAfterCommit("user:same-user", Map.of("type", "ORDER_READY", "orderId", "ord-after-late-cb"));
            assertTrue(second.events.stream().anyMatch(e -> e.contains("ord-after-late-cb")), "新连接必须继续稳定接收后续推送");

            // 正常关闭新连接并重复触发回调：计数严格归零且绝不为负。
            second.fireCompletion();
            second.fireTimeout();
            second.fireError(new IOException("duplicate error"));
            assertEquals(0, endpoint.activeConnectionCount(), "重复关闭回调后活跃连接数应严格为 0 且不为负");
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void fanoutQueueSaturationHandlesRejectedExecutionWithoutAbortingHealthySubscribers() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        IWorkspaceQueryCase workspace = userId -> workspaceWith(false, new MembershipVO("m-sat", userId, "STAFF", "ACTIVE"));
        CountDownLatch blockerEntered = new CountDownLatch(1);
        CountDownLatch releaseBlocker = new CountDownLatch(1);
        AtomicInteger createdIndex = new AtomicInteger();

        RealtimeEventEndpoint endpoint = new RealtimeEventEndpoint(hub, workspace, clock, 60_000L, 5, 64, 64, 1024, 300_000L, 5_000L, 65_536, 150L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                int idx = createdIndex.incrementAndGet();
                if (idx == 1) {
                    return new RecordingSseEmitter(timeoutMs) {
                        @Override
                        public void send(SseEventBuilder builder) throws IOException {
                            String rendered = render(builder);
                            if (rendered.contains("event:connected")) {
                                events.add(rendered);
                                return;
                            }
                            blockerEntered.countDown();
                            try {
                                releaseBlocker.await(10, TimeUnit.SECONDS);
                            } catch (InterruptedException interrupted) {
                                Thread.currentThread().interrupt();
                                throw new IOException("blocker interrupted", interrupted);
                            }
                        }
                    };
                }
                return new RecordingSseEmitter(timeoutMs);
            }
        };

        // 注入仅 1 线程 + 1 队列槽位的饱和扇出池，精确复现队列打满时的 RejectedExecutionException 路径。
        Field writerField = RealtimeEventEndpoint.class.getDeclaredField("frameWriter");
        writerField.setAccessible(true);
        Object writer = writerField.get(endpoint);
        Field poolField = writer.getClass().getDeclaredField("fanoutExecutor");
        poolField.setAccessible(true);
        ThreadPoolExecutor originalPool = (ThreadPoolExecutor) poolField.get(writer);
        ThreadPoolExecutor tinyPool = new ThreadPoolExecutor(
            1,
            1,
            1L,
            TimeUnit.SECONDS,
            new LinkedBlockingQueue<>(1),
            r -> {
                Thread t = new Thread(r, "realtime-sse-fanout-tiny-1");
                t.setDaemon(true);
                return t;
            },
            new ThreadPoolExecutor.AbortPolicy()
        );
        poolField.set(writer, tinyPool);
        originalPool.shutdownNow();

        try {
            RecordingSseEmitter blocker = (RecordingSseEmitter) endpoint.stream(principal("sat-blocker"));
            RecordingSseEmitter queuedHealthy = (RecordingSseEmitter) endpoint.stream(principal("sat-queued"));
            RecordingSseEmitter overflow1 = (RecordingSseEmitter) endpoint.stream(principal("sat-overflow-1"));
            RecordingSseEmitter overflow2 = (RecordingSseEmitter) endpoint.stream(principal("sat-overflow-2"));
            assertEquals(4, endpoint.activeConnectionCount());

            // 触发发布：blocker 占用唯一工作线程，queuedHealthy 入队，overflow1/2 触发 RejectedExecutionException 并被干净驱逐。
            hub.publishRealtimeEventAfterCommit("merchant:m-sat", Map.of("type", "ORDER_PAID", "orderId", "ord-sat-1"));
            assertTrue(blockerEntered.await(2, TimeUnit.SECONDS));
            assertTrue(blocker.completed.get(), "阻塞工作线程的慢连接应超时驱逐");
            assertTrue(overflow1.completed.get(), "扇出队列满载被拒的连接 1 应被干净驱逐并完成");
            assertTrue(overflow2.completed.get(), "扇出队列满载被拒的连接 2 应被干净驱逐并完成");
            // 排队的健康订阅者在慢连接被超时中断后或未受异常中断，验证端点未崩溃且计数严格准确（不重复计数）。
            long aliveAfter = List.of(blocker, queuedHealthy, overflow1, overflow2)
                .stream()
                .filter(e -> !e.completed.get())
                .count();
            assertEquals((int) aliveAfter, endpoint.activeConnectionCount(), "活跃连接数应与实际存活连接严格一致");
            assertEquals(4L - aliveAfter, endpoint.slowOrFailedEvictionCount(), "驱逐计数应与实际被驱逐连接数严格一致（无重复计数）");

            // 队列恢复后，新健康连接应可正常接收事件。
            RecordingSseEmitter freshHealthy = (RecordingSseEmitter) endpoint.stream(principal("sat-fresh"));
            hub.publishRealtimeEventAfterCommit("merchant:m-sat", Map.of("type", "ORDER_READY", "orderId", "ord-sat-after"));
            assertTrue(freshHealthy.events.stream().anyMatch(e -> e.contains("ord-sat-after")), "队列饱和恢复后健康订阅者应正常接收推送");
        } finally {
            releaseBlocker.countDown();
            endpoint.stop();
            tinyPool.shutdownNow();
            tinyPool.awaitTermination(2, TimeUnit.SECONDS);
        }
    }

    @Test
    void c1ControlCharsSensitiveNestedKeysAndCyclicObjectGraphsAreSafelyHandled() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        RealtimeEventEndpoint endpoint = newRecordingEndpoint(hub, null, clock, 60_000L, 10, 64, 64, 1024, 300_000L, 5_000L, 65_536, 1_000L);
        try {
            RecordingSseEmitter live = (RecordingSseEmitter) endpoint.stream(principal("sec-user"));

            // 1. 验证 C1 控制字符（\u0085 NEL / \u009B CSI）、DEL(\u007F) 与 Unicode 行分隔符（\u2028/\u2029）在事件名、键名与值中彻底净化。
            Map<String, Object> c1Payload = new LinkedHashMap<>();
            c1Payload.put("type", "ORDER_PAID\u0085event:FAKE\u2028data:bad");
            c1Payload.put("orderId", "ord-c1");
            c1Payload.put("bad\u0085\u009bkey", "v\u0085\u009b\u007f\u2028\u2029ok");
            hub.publishRealtimeEventAfterCommit("user:sec-user", c1Payload);

            assertEquals(2, live.events.size());
            String c1Frame = live.events.get(1);
            assertTrue(c1Frame.contains("event:ORDER_PAID\n"), "event 名应在首个 C1 控制字符处截断");
            assertFalse(c1Frame.contains("FAKE"), "C1 控制字符后的伪造帧片段不得残留");
            for (int i = 0; i < c1Frame.length(); i++) {
                char ch = c1Frame.charAt(i);
                if (ch == '\n') continue;
                assertFalse(ch < 0x20 || ch == 0x7F || Character.isISOControl(ch) || ch == '\u2028' || ch == '\u2029', "SSE 线帧不得包含控制字符: " + (int) ch);
            }
            JsonNode c1Json = parseEventDataJson(c1Frame);
            assertEquals("vok", c1Json.get("badkey").asText());

            // 2. 验证含 C1 / Unicode 行分隔符的 Last-Event-ID 被严格拒收。
            RecordingSseEmitter badC1Cursor = (RecordingSseEmitter) endpoint.stream(principal("sec-user"), "0\u0085", "0");
            assertEquals(1, badC1Cursor.events.size());
            RecordingSseEmitter badLsCursor = (RecordingSseEmitter) endpoint.stream(principal("sec-user"), null, "0\u2028");
            assertEquals(1, badLsCursor.events.size());

            // 3. 验证深层嵌套 Map/Collection/Object[] 中的全量敏感凭据键剔除，同时保留公开取餐号 pickupCode。
            Map<String, Object> deepSecrets = new LinkedHashMap<>();
            deepSecrets.put("password", "SEC_PWD");
            deepSecrets.put("accessToken", "SEC_TOK");
            deepSecrets.put("clientSecret", "SEC_SECRET");
            deepSecrets.put("pin", "SEC_PIN_1");
            deepSecrets.put("pinCode", "SEC_PIN_2");
            deepSecrets.put("pin_code", "SEC_PIN_3");
            deepSecrets.put("pickupPin", "SEC_PIN_4");
            deepSecrets.put("credential", "SEC_CRED");
            deepSecrets.put("authorization", "Bearer SEC_AUTH");
            deepSecrets.put("apiKey", "SEC_APIKEY_1");
            deepSecrets.put("api_key", "SEC_APIKEY_2");
            deepSecrets.put("serviceKey", "SEC_SVCKEY_1");
            deepSecrets.put("service-key", "SEC_SVCKEY_2");
            deepSecrets.put("privateKey", "SEC_PRIVKEY");
            deepSecrets.put("accessKey", "SEC_ACCKEY");
            deepSecrets.put("jwt", "SEC_JWT");
            deepSecrets.put("cookie", "SEC_COOKIE");
            deepSecrets.put("safeLabel", "visible-leaf");

            Map<String, Object> nestedPayload = new LinkedHashMap<>();
            nestedPayload.put("type", "ORDER_READY");
            nestedPayload.put("orderId", "ord-sec-1");
            nestedPayload.put("pickupCode", "A-208");
            nestedPayload.put("nestedMap", deepSecrets);
            nestedPayload.put("nestedList", List.of(Map.of("serviceKey", "SEC_LIST_SVC", "name", "item-1")));
            nestedPayload.put("nestedArray", new Object[] { Map.of("apiKey", "SEC_ARR_API", "pin", "SEC_ARR_PIN", "qty", 2) });
            hub.publishRealtimeEventAfterCommit("user:sec-user", nestedPayload);

            assertEquals(3, live.events.size());
            String secFrame = live.events.get(2);
            assertTrue(secFrame.contains("ord-sec-1") && secFrame.contains("A-208") && secFrame.contains("visible-leaf") && secFrame.contains("item-1"));
            assertFalse(secFrame.contains("SEC_"), "任何层级（Map/List/Array）中的敏感凭据值绝不能泄漏到 SSE 帧: " + secFrame);

            // 4. 验证循环引用 Map/List/Object[] 不会触发无限递归或栈溢出，同时共享无环 DAG 节点正常保留。
            Map<String, Object> sharedDag = Map.of("tag", "shared-ok", "apiKey", "SEC_DAG_KEY");
            Map<String, Object> cyclicMap = new LinkedHashMap<>();
            cyclicMap.put("type", "ORDER_UPDATED");
            cyclicMap.put("orderId", "ord-cyclic");
            cyclicMap.put("dagA", sharedDag);
            cyclicMap.put("dagB", sharedDag);
            cyclicMap.put("self", cyclicMap);
            List<Object> cyclicList = new ArrayList<>();
            cyclicList.add("elem-ok");
            cyclicList.add(cyclicList);
            cyclicMap.put("listCycle", cyclicList);
            Object[] cyclicArray = new Object[2];
            cyclicArray[0] = "arr-ok";
            cyclicArray[1] = cyclicArray;
            cyclicMap.put("arrCycle", cyclicArray);

            hub.publishRealtimeEventAfterCommit("user:sec-user", cyclicMap);
            assertEquals(4, live.events.size());
            String cyclicFrame = live.events.get(3);
            assertFalse(cyclicFrame.contains("SEC_DAG_KEY"));
            JsonNode cyclicJson = parseEventDataJson(cyclicFrame);
            assertEquals("ord-cyclic", cyclicJson.get("orderId").asText());
            assertEquals("shared-ok", cyclicJson.get("dagA").get("tag").asText());
            assertEquals("shared-ok", cyclicJson.get("dagB").get("tag").asText());
            assertEquals("elem-ok", cyclicJson.get("listCycle").get(0).asText());
            assertEquals("arr-ok", cyclicJson.get("arrCycle").get(0).asText());
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void repeatedStartFanoutStopCyclesLeaveZeroAliveThreads() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        for (int round = 0; round < 5; round++) {
            String orderId = "ord-c-" + round;
            CountDownLatch hbLatch = new CountDownLatch(1);
            RealtimeEventEndpoint ep = newHeartbeatLatchEndpoint(hub, clock, 20L, hbLatch);
            String seq = ep.heartbeatThreadName().substring("realtime-sse-heartbeat-".length());
            try {
                RecordingSseEmitter emitter = (RecordingSseEmitter) ep.stream(principal("cycle-user-" + round));
                hub.publishRealtimeEventAfterCommit("user:cycle-user-" + round, Map.of("type", "ORDER_PAID", "orderId", orderId));
                assertTrue(hbLatch.await(3, TimeUnit.SECONDS));
                assertTrue(emitter.events.stream().anyMatch(e -> e.contains(orderId)));
            } finally {
                ep.destroy();
            }
            assertTrue(
                aliveThreadsWithPrefixes(ep.heartbeatThreadName(), "realtime-sse-fanout-" + seq + "-").isEmpty(),
                "第 " + round + " 轮 destroy() 返回瞬间必须零残留 heartbeat/fanout 线程"
            );
        }
        assertEquals(0, hub.telemetry().activeRealtimeSubscribers());
    }

    private RealtimeEventEndpoint newRecordingEndpoint(
        CampusRedisHub hub,
        IWorkspaceQueryCase workspace,
        Clock clock,
        long heartbeatIntervalMs,
        int maxConnectionsPerUser,
        int maxGlobalConnections,
        int ringBufferPerChannel,
        int maxBufferedChannels,
        long ringBufferTtlMs,
        long membershipRecheckTtlMs,
        int maxPayloadBytes,
        long sendTimeoutMs
    ) {
        return new RealtimeEventEndpoint(
            hub,
            workspace,
            clock,
            heartbeatIntervalMs,
            maxConnectionsPerUser,
            maxGlobalConnections,
            ringBufferPerChannel,
            maxBufferedChannels,
            ringBufferTtlMs,
            membershipRecheckTtlMs,
            maxPayloadBytes,
            sendTimeoutMs
        ) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                return new RecordingSseEmitter(timeoutMs);
            }
        };
    }

    private RealtimeEventEndpoint newHeartbeatLatchEndpoint(CampusRedisHub hub, Clock clock, long intervalMs, CountDownLatch latch) {
        return new RealtimeEventEndpoint(hub, null, clock, intervalMs, 5, 64, 64, 1024, 300_000L, 5_000L, 65_536, 1_000L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                return new RecordingSseEmitter(timeoutMs) {
                    @Override
                    public void send(SseEventBuilder builder) throws IOException {
                        String rendered = render(builder);
                        events.add(rendered);
                        if (rendered.contains("keep-alive")) {
                            latch.countDown();
                        }
                    }
                };
            }
        };
    }

    private JsonNode parseEventDataJson(String renderedFrame) throws Exception {
        String data = extractDataPayload(renderedFrame);
        assertNotNull(data, "SSE 帧应包含 data: 行: " + renderedFrame);
        return mapper.readTree(data);
    }

    private static String extractDataPayload(String renderedFrame) {
        for (String line : renderedFrame.split("\n")) {
            if (line.startsWith("data:")) {
                return line.substring(5);
            }
        }
        return null;
    }

    private static List<String> aliveThreadsWithPrefixes(String exactName, String prefix) {
        List<String> matched = new ArrayList<>();
        for (Thread thread : Thread.getAllStackTraces().keySet()) {
            if (!thread.isAlive()) continue;
            String name = thread.getName();
            if (exactName.equals(name) || name.startsWith(prefix)) {
                matched.add(name);
            }
        }
        return matched;
    }

    private static Set<Long> aliveRealtimeThreadIds() {
        Set<Long> ids = new HashSet<>();
        for (Thread thread : Thread.getAllStackTraces().keySet()) {
            if (thread.isAlive() && (thread.getName().startsWith("realtime-sse-heartbeat-") || thread.getName().startsWith("realtime-sse-fanout-"))) {
                ids.add(thread.getId());
            }
        }
        return ids;
    }

    private CampusRedisHub newLocalHub() {
        ObjectProvider<RedisClients> empty = new DefaultListableBeanFactory().getBeanProvider(RedisClients.class);
        return new CampusRedisHub(empty, mapper);
    }

    private static Principal principal(String userId) {
        return () -> userId;
    }

    private static WorkspaceSnapshot workspaceWith(boolean platformAdmin, MembershipVO... memberships) {
        Map<String, Set<String>> perms = new HashMap<>();
        for (MembershipVO membership : memberships) {
            if (membership != null && "ACTIVE".equals(membership.status())) {
                perms.put(membership.merchantId(), "OWNER".equals(membership.role()) ? MerchantPermissions.OWNER : MerchantPermissions.CLERK);
            }
        }
        return new WorkspaceSnapshot(platformAdmin, List.of(memberships), Map.copyOf(perms), List.of());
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
        private final List<Runnable> completionCallbacks = new CopyOnWriteArrayList<>();
        private final List<Runnable> timeoutCallbacks = new CopyOnWriteArrayList<>();
        private final List<Consumer<Throwable>> errorCallbacks = new CopyOnWriteArrayList<>();

        RecordingSseEmitter(long timeout) {
            super(timeout);
        }

        @Override
        public void onCompletion(Runnable callback) {
            completionCallbacks.add(callback);
            super.onCompletion(callback);
        }

        @Override
        public void onTimeout(Runnable callback) {
            timeoutCallbacks.add(callback);
            super.onTimeout(callback);
        }

        @Override
        public void onError(Consumer<Throwable> callback) {
            errorCallbacks.add(callback);
            super.onError(callback);
        }

        @Override
        public void send(SseEventBuilder builder) throws IOException {
            events.add(render(builder));
        }

        @Override
        public void complete() {
            boolean first = completed.compareAndSet(false, true);
            super.complete();
            if (first) {
                fireCompletion();
            }
        }

        void fireCompletion() {
            for (Runnable cb : completionCallbacks) {
                cb.run();
            }
        }

        void fireTimeout() {
            for (Runnable cb : timeoutCallbacks) {
                cb.run();
            }
        }

        void fireError(Throwable error) {
            for (Consumer<Throwable> cb : errorCallbacks) {
                cb.accept(error);
            }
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
