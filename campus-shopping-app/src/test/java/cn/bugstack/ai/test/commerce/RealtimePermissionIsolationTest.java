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
import java.security.Principal;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * CR-03 商户 SSE 业务级 RBAC 权限隔离与核销敏感字段脱敏测试套件：
 * 1. 仅有 product.read 的受限商户成员绝不能收到订单、自提、售后、知识、库存或未知业务事件（含实时推送与 Last-Event-ID 重放）；
 * 2. 拥有 order.read 的成员正常接收订单与自提事件，且载荷彻底剥离 pickupCode/pinCode/token/qrPayload 等核销敏感字段；
 * 3. 未提供 merchantPermissions 的活跃成员及未知商户业务事件严格 fail-closed 拒绝，控制事件按规则投递；
 * 4. 权限降级后经缓存失效或 TTL 过期立即阻断后续高权限事件。
 */
class RealtimePermissionIsolationTest {

    private static final Instant BASE_TIME = Instant.parse("2026-12-07T08:00:00Z");
    private final ObjectMapper mapper = new ObjectMapper();

    @Test
    void productOnlyMerchantMemberReceivesZeroOrderPickupOrAftersaleEventsWhileOrderReaderGetsSanitizedPayload() throws Exception {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        IWorkspaceQueryCase workspace = userId ->
            switch (userId) {
                case "product-clerk" -> snapshot(
                    new MembershipVO("m-1", "product-clerk", "CUSTOM", "ACTIVE"),
                    Map.of("m-1", Set.of(MerchantPermissions.PRODUCT_READ))
                );
                case "order-clerk" -> snapshot(
                    new MembershipVO("m-1", "order-clerk", "CUSTOM", "ACTIVE"),
                    Map.of("m-1", Set.of(MerchantPermissions.ORDER_READ))
                );
                case "aftersale-clerk" -> snapshot(
                    new MembershipVO("m-1", "aftersale-clerk", "CUSTOM", "ACTIVE"),
                    Map.of("m-1", Set.of(MerchantPermissions.AFTERSALE_READ))
                );
                case "owner-full" -> snapshot(new MembershipVO("m-1", "owner-full", "OWNER", "ACTIVE"), Map.of("m-1", MerchantPermissions.OWNER));
                default -> new WorkspaceSnapshot(false, List.of(), Map.of(), List.of());
            };

        RealtimeEventEndpoint endpoint = newRecordingEndpoint(hub, workspace, clock);
        try {
            RecordingSseEmitter productClerk = (RecordingSseEmitter) endpoint.stream(principal("product-clerk"));
            RecordingSseEmitter orderClerk = (RecordingSseEmitter) endpoint.stream(principal("order-clerk"));
            RecordingSseEmitter aftersaleClerk = (RecordingSseEmitter) endpoint.stream(principal("aftersale-clerk"));
            RecordingSseEmitter ownerFull = (RecordingSseEmitter) endpoint.stream(principal("owner-full"));

            Map<String, Object> orderPaid = new LinkedHashMap<>();
            orderPaid.put("type", "ORDER_PAID");
            orderPaid.put("orderId", "ord-sec-100");
            orderPaid.put("merchantId", "m-1");
            orderPaid.put("pickupCode", "A-108");
            orderPaid.put("pickup_code", "A-108-SNAKE");
            orderPaid.put("pinCode", "849201");
            orderPaid.put("token", "RAW_PICKUP_TOKEN");
            orderPaid.put("qrPayload", "CS1|ord-sec-100|RAW_PICKUP_TOKEN");
            orderPaid.put("nested", Map.of("pickupCode", "NESTED-A1", "qr_payload", "CS1|nested|tok", "pin", "112233"));
            orderPaid.put("occurredAt", BASE_TIME.toString());

            hub.publishRealtimeEventAfterCommit("merchant:m-1", orderPaid);
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_STATUS_CHANGED", "orderId", "ord-sec-101", "merchantId", "m-1"));
            hub.publishRealtimeEventAfterCommit(
                "merchant:m-1",
                Map.of("type", "PICKUP_READY", "orderId", "ord-sec-102", "merchantId", "m-1", "pickupCode", "B-202", "pinCode", "654321")
            );
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "AFTERSALE_UPDATED", "afterSaleId", "as-100", "merchantId", "m-1"));
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "PRODUCT_UPDATED", "productId", "prod-100", "merchantId", "m-1"));
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "UNKNOWN_SENSITIVE_EVENT", "secretRef", "should-never-deliver"));
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "permission.changed", "merchantId", "m-1"));

            // 等待异步扇出完成至末尾控制事件送达，再做强断言（杜绝异步时序误报）。
            awaitCondition(() -> productClerk.events.stream().anyMatch(e -> e.contains("event:permission.changed")));
            awaitCondition(() -> orderClerk.events.stream().anyMatch(e -> e.contains("event:permission.changed")));
            awaitCondition(() -> aftersaleClerk.events.stream().anyMatch(e -> e.contains("event:permission.changed")));
            awaitCondition(() -> ownerFull.events.stream().anyMatch(e -> e.contains("event:permission.changed")));

            // 1. 仅有 product.read 的受限成员：0 收到订单/自提/售后/未知事件，但正常收到商品变更与权限控制事件
            assertTrue(
                productClerk.events
                    .stream()
                    .noneMatch(
                        e ->
                            e.contains("ord-sec-100") ||
                            e.contains("ord-sec-101") ||
                            e.contains("ord-sec-102") ||
                            e.contains("as-100") ||
                            e.contains("should-never-deliver")
                    ),
                "仅有 product.read 的受限成员绝不能收到订单/自提/售后或未知业务事件"
            );
            assertTrue(productClerk.events.stream().anyMatch(e -> e.contains("prod-100")), "product.read 成员应正常收到商品事件");
            assertTrue(productClerk.events.stream().anyMatch(e -> e.contains("event:permission.changed")), "活跃成员应能收到权限变更控制事件");

            // 2. 拥有 order.read 的成员：收到订单与自提事件，不收售后/商品/未知事件，且彻底剥离核销敏感字段
            assertTrue(orderClerk.events.stream().anyMatch(e -> e.contains("ord-sec-100")));
            assertTrue(orderClerk.events.stream().anyMatch(e -> e.contains("ord-sec-101")));
            assertTrue(orderClerk.events.stream().anyMatch(e -> e.contains("ord-sec-102")));
            assertTrue(
                orderClerk.events.stream().noneMatch(e -> e.contains("as-100") || e.contains("prod-100") || e.contains("should-never-deliver")),
                "仅有 order.read 的成员绝不能收到售后、商品或未知事件"
            );
            String orderPaidFrame = orderClerk.events
                .stream()
                .filter(e -> e.contains("ord-sec-100"))
                .findFirst()
                .orElseThrow();
            assertFalse(orderPaidFrame.contains("pickupCode"), "商户 SSE 帧不得包含 pickupCode 字段名");
            assertFalse(orderPaidFrame.contains("pickup_code"), "商户 SSE 帧不得包含 pickup_code 字段名");
            assertFalse(orderPaidFrame.contains("A-108"), "商户 SSE 帧不得泄露取餐码值");
            assertFalse(orderPaidFrame.contains("NESTED-A1"), "商户 SSE 帧嵌套节点不得泄露取餐码值");
            assertFalse(orderPaidFrame.contains("849201"), "商户 SSE 帧不得泄露 pinCode");
            assertFalse(orderPaidFrame.contains("112233"), "商户 SSE 帧不得泄露嵌套 pin");
            assertFalse(orderPaidFrame.contains("RAW_PICKUP_TOKEN"), "商户 SSE 帧不得泄露 token/qrPayload");
            assertFalse(orderPaidFrame.contains("qrPayload"), "商户 SSE 帧不得包含 qrPayload 字段");
            JsonNode orderPaidJson = parseEventDataJson(orderPaidFrame);
            assertEquals(5, orderPaidJson.size(), "Signal-Only SSE 帧必须严格锁定 5 个白名单字段");
            assertEquals("ORDER_PAID", orderPaidJson.get("eventType").asText());
            assertEquals("ORDER", orderPaidJson.get("entityType").asText());
            assertEquals("ord-sec-100", orderPaidJson.get("entityId").asText());
            assertNotNull(orderPaidJson.get("eventId"));
            assertNotNull(orderPaidJson.get("occurredAt"));
            assertNull(orderPaidJson.get("pickupCode"));
            assertNull(orderPaidJson.get("pinCode"));
            assertNull(orderPaidJson.get("token"));
            assertNull(orderPaidJson.get("qrPayload"));

            String pickupReadyFrame = orderClerk.events
                .stream()
                .filter(e -> e.contains("ord-sec-102"))
                .findFirst()
                .orElseThrow();
            assertFalse(pickupReadyFrame.contains("B-202") || pickupReadyFrame.contains("654321"));

            // 3. 仅有 aftersale.read 的成员只收到售后与控制事件
            assertTrue(aftersaleClerk.events.stream().anyMatch(e -> e.contains("as-100")));
            assertTrue(
                aftersaleClerk.events
                    .stream()
                    .noneMatch(e -> e.contains("ord-sec-100") || e.contains("ord-sec-102") || e.contains("prod-100") || e.contains("should-never-deliver"))
            );

            // 4. 即使 OWNER 拥有全量权限，未登记的未知商户业务事件仍必须 fail-closed 拒绝
            assertTrue(ownerFull.events.stream().noneMatch(e -> e.contains("should-never-deliver")), "未知商户业务事件即使对 OWNER 也必须 fail-closed 拒绝");
            assertTrue(ownerFull.events.stream().anyMatch(e -> e.contains("ord-sec-100") && !e.contains("A-108")));

            // 5. ADR-04：携带 Last-Event-ID 断线重连不再从 JVM 内存重放任何业务事件，而是立即下发抖动 resync.required 通知前端重查 MySQL
            RecordingSseEmitter productReplay = (RecordingSseEmitter) endpoint.stream(principal("product-clerk"), "0", null);
            assertTrue(productReplay.events.stream().anyMatch(e -> e.contains("event:resync.required")), "带游标重连必须下发 resync.required");
            assertTrue(
                productReplay.events
                    .stream()
                    .noneMatch(
                        e ->
                            e.contains("ord-sec-100") ||
                            e.contains("ord-sec-101") ||
                            e.contains("ord-sec-102") ||
                            e.contains("as-100") ||
                            e.contains("prod-100") ||
                            e.contains("should-never-deliver")
                    ),
                "无服务端重放缓冲时带游标重连绝不重放任何历史业务帧"
            );

            RecordingSseEmitter orderReplay = (RecordingSseEmitter) endpoint.stream(principal("order-clerk"), "0", null);
            assertTrue(orderReplay.events.stream().anyMatch(e -> e.contains("event:resync.required")));
            assertTrue(orderReplay.events.stream().noneMatch(e -> e.contains("A-108") || e.contains("849201") || e.contains("RAW_PICKUP_TOKEN")));
        } finally {
            endpoint.stop();
        }
    }

    @Test
    void emptyMerchantPermissionsFailClosedAndPermissionDowngradeTakesEffectImmediatelyOnCacheInvalidation() {
        MutableClock clock = new MutableClock(BASE_TIME);
        CampusRedisHub hub = newLocalHub();
        AtomicReference<Set<String>> clerkPerms = new AtomicReference<>(Set.of(MerchantPermissions.ORDER_READ, MerchantPermissions.PRODUCT_READ));
        IWorkspaceQueryCase workspace = userId ->
            switch (userId) {
                case "no-perm-member" -> snapshot(new MembershipVO("m-1", "no-perm-member", "CUSTOM", "ACTIVE"), Map.of());
                case "dynamic-clerk" -> snapshot(new MembershipVO("m-1", "dynamic-clerk", "CUSTOM", "ACTIVE"), Map.of("m-1", clerkPerms.get()));
                default -> new WorkspaceSnapshot(false, List.of(), Map.of(), List.of());
            };

        RealtimeEventEndpoint endpoint = newRecordingEndpoint(hub, workspace, clock);
        try {
            RecordingSseEmitter noPerm = (RecordingSseEmitter) endpoint.stream(principal("no-perm-member"));
            RecordingSseEmitter dynamicClerk = (RecordingSseEmitter) endpoint.stream(principal("dynamic-clerk"));

            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID", "orderId", "ord-before-downgrade", "merchantId", "m-1"));
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "resync.required", "merchantId", "m-1"));

            awaitCondition(() -> noPerm.events.stream().anyMatch(e -> e.contains("event:resync.required")));
            awaitCondition(() -> dynamicClerk.events.stream().anyMatch(e -> e.contains("event:resync.required")));

            // 未声明任何商户权限的成员必须 fail-closed 拒绝所有业务事件，但仍可收到 resync.required 控制事件
            assertTrue(noPerm.events.stream().noneMatch(e -> e.contains("ord-before-downgrade")));
            assertTrue(noPerm.events.stream().anyMatch(e -> e.contains("event:resync.required")));
            assertTrue(dynamicClerk.events.stream().anyMatch(e -> e.contains("ord-before-downgrade")));

            // 将 dynamic-clerk 降权为仅保留 product.read 并主动失效权限缓存：后续订单事件立即阻断，商品事件仍畅通
            clerkPerms.set(Set.of(MerchantPermissions.PRODUCT_READ));
            endpoint.invalidateMembershipCache("dynamic-clerk");

            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "ORDER_PAID", "orderId", "ord-after-downgrade", "merchantId", "m-1"));
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "PRODUCT_UPDATED", "productId", "prod-after-downgrade", "merchantId", "m-1"));

            awaitCondition(() -> dynamicClerk.events.stream().anyMatch(e -> e.contains("prod-after-downgrade")));
            assertTrue(dynamicClerk.events.stream().noneMatch(e -> e.contains("ord-after-downgrade")), "降权失效缓存后绝不能再收到订单事件");
            assertTrue(dynamicClerk.events.stream().anyMatch(e -> e.contains("prod-after-downgrade")), "降权后仍拥有的商品读权限事件应继续正常推送");

            // 未显式失效但越过 TTL 后同样立即感知权限收回
            clerkPerms.set(Set.of());
            clock.advance(Duration.ofSeconds(6));
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "PRODUCT_UPDATED", "productId", "prod-after-ttl-revoke", "merchantId", "m-1"));
            hub.publishRealtimeEventAfterCommit("merchant:m-1", Map.of("type", "permission.changed", "merchantId", "m-1"));
            awaitCondition(() -> dynamicClerk.events.stream().anyMatch(e -> e.contains("event:permission.changed")));
            assertTrue(dynamicClerk.events.stream().noneMatch(e -> e.contains("prod-after-ttl-revoke")));
        } finally {
            endpoint.stop();
        }
    }

    private static void awaitCondition(java.util.function.BooleanSupplier cond) {
        long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(3);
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

    private static WorkspaceSnapshot snapshot(MembershipVO membership, Map<String, Set<String>> permissions) {
        return new WorkspaceSnapshot(false, List.of(membership), permissions, List.of());
    }

    private RealtimeEventEndpoint newRecordingEndpoint(CampusRedisHub hub, IWorkspaceQueryCase workspace, Clock clock) {
        return new RealtimeEventEndpoint(hub, workspace, clock, 60_000L, 5, 64, 5_000L) {
            @Override
            protected SseEmitter createEmitter(long timeoutMs) {
                return new RecordingSseEmitter(timeoutMs);
            }
        };
    }

    private CampusRedisHub newLocalHub() {
        ObjectProvider<RedisClients> empty = new DefaultListableBeanFactory().getBeanProvider(RedisClients.class);
        return new CampusRedisHub(empty, mapper);
    }

    private static Principal principal(String userId) {
        return () -> userId;
    }

    private JsonNode parseEventDataJson(String renderedFrame) throws Exception {
        for (String line : renderedFrame.split("\n")) {
            if (line.startsWith("data:")) {
                return mapper.readTree(line.substring(5));
            }
        }
        fail("SSE 帧缺少 data: 行: " + renderedFrame);
        return null;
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

    private static final class RecordingSseEmitter extends SseEmitter {

        final List<String> events = new CopyOnWriteArrayList<>();

        RecordingSseEmitter(long timeout) {
            super(timeout);
        }

        @Override
        public void send(SseEventBuilder builder) throws IOException {
            StringBuilder sb = new StringBuilder();
            for (var part : builder.build()) {
                sb.append(part.getData());
            }
            events.add(sb.toString());
        }
    }
}
