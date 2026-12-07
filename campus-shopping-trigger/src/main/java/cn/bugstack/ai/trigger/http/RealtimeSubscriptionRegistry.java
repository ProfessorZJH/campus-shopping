package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.cases.merchant.model.WorkspaceSnapshot;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import java.time.Clock;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BooleanSupplier;
import java.util.function.IntSupplier;
import java.util.function.LongSupplier;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * 实时 SSE 订阅注册表与多租户权限/重放协作者：
 * 1. 通过独立 admissionLock 原子强制单用户 FIFO 驱逐上限与全局并发连接上限，杜绝并发建流竞态穿透；
 * 2. 维护买家（user:）、商户（merchant:）与平台管理员（admin:/admin）三类租户频道隔离与短期权限复验缓存，撤权或查询异常时失败关闭；
 * 3. 管理分频道有界环形缓冲区、严格校验后的 Last-Event-ID 断线重放游标及优雅停机排水快照。
 */
@Slf4j
final class RealtimeSubscriptionRegistry {

    static final int DEFAULT_MAX_CONNECTIONS_PER_USER = 5;
    static final int DEFAULT_MAX_GLOBAL_CONNECTIONS = 1024;
    static final int DEFAULT_RING_BUFFER_PER_CHANNEL = 64;
    static final int DEFAULT_MAX_BUFFERED_CHANNELS = 1024;
    static final long DEFAULT_RING_BUFFER_TTL_MS = 300_000L;
    static final long DEFAULT_MEMBERSHIP_RECHECK_TTL_MS = 5_000L;
    static final String USER_CHANNEL_PREFIX = "user:";
    static final String MERCHANT_CHANNEL_PREFIX = "merchant:";
    static final String ADMIN_CHANNEL_PREFIX = "admin:";
    static final String ADMIN_ROOT_CHANNEL = "admin";
    static final String REASON_ENDPOINT_STOPPED = "ENDPOINT_STOPPED";
    static final String REASON_GLOBAL_LIMIT = "GLOBAL_CONNECTION_LIMIT";
    static final String REASON_CLIENT_CLOSED = "CLIENT_CLOSED";

    private static final int MAX_AUTH_CACHE_ENTRIES = 4096;
    private static final int MAX_LAST_EVENT_ID_LENGTH = 64;
    private static final Set<String> ORDER_FULFILLMENT_PERMISSIONS = Set.of(
        MerchantPermissions.ORDER_READ,
        MerchantPermissions.ORDER_PREPARE,
        MerchantPermissions.PICKUP_VERIFY
    );
    private static final Set<String> AFTERSALE_EVENT_PERMISSIONS = Set.of(MerchantPermissions.AFTERSALE_READ, MerchantPermissions.AFTERSALE_REVIEW);
    private static final Set<String> KNOWLEDGE_EVENT_PERMISSIONS = Set.of(MerchantPermissions.KNOWLEDGE_READ, MerchantPermissions.KNOWLEDGE_MANAGE);
    private static final Set<String> PRODUCT_EVENT_PERMISSIONS = Set.of(MerchantPermissions.PRODUCT_READ, MerchantPermissions.PRODUCT_WRITE);
    private static final Set<String> STOCK_EVENT_PERMISSIONS = Set.of(MerchantPermissions.STOCK_READ, MerchantPermissions.STOCK_REPLENISH);
    private static final Set<String> DASHBOARD_EVENT_PERMISSIONS = Set.of(MerchantPermissions.DASHBOARD_READ);
    private static final Set<String> MERCHANT_CONTROL_EVENTS = Set.of("permission.changed", "resync.required");
    /** 商户实时业务事件到最小 RBAC 权限集合的白名单映射（命中任一权限即可投递；未登记事件一律 fail-closed 拒绝）。 */
    private static final Map<String, Set<String>> MERCHANT_EVENT_PERMISSIONS = Map.ofEntries(
        Map.entry("ORDER_PAID", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("ORDER_PREPARING", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("ORDER_READY", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("ORDER_PICKED_UP", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("ORDER_STATUS_CHANGED", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("ORDER_CREATED", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("ORDER_UPDATED", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("ORDER_CANCELED", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("ORDER_EXPIRED", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("ORDER_COMPLETED", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("PICKUP_READY", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("PICKUP_PREPARING", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("PICKUP_VERIFIED", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("PICKUP_COMPLETED", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("PICKUP_UPDATED", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("PICKUP_CANCELED", ORDER_FULFILLMENT_PERMISSIONS),
        Map.entry("AFTERSALE_UPDATED", AFTERSALE_EVENT_PERMISSIONS),
        Map.entry("AFTERSALE_CREATED", AFTERSALE_EVENT_PERMISSIONS),
        Map.entry("AFTERSALE_REQUESTED", AFTERSALE_EVENT_PERMISSIONS),
        Map.entry("AFTERSALE_APPROVED", AFTERSALE_EVENT_PERMISSIONS),
        Map.entry("AFTERSALE_REJECTED", AFTERSALE_EVENT_PERMISSIONS),
        Map.entry("AFTERSALE_APPEALED", AFTERSALE_EVENT_PERMISSIONS),
        Map.entry("REFUND_REQUESTED", AFTERSALE_EVENT_PERMISSIONS),
        Map.entry("REFUND_UPDATED", AFTERSALE_EVENT_PERMISSIONS),
        Map.entry("KNOWLEDGE_UPDATED", KNOWLEDGE_EVENT_PERMISSIONS),
        Map.entry("KNOWLEDGE_INDEXED", KNOWLEDGE_EVENT_PERMISSIONS),
        Map.entry("KNOWLEDGE_PUBLISHED", KNOWLEDGE_EVENT_PERMISSIONS),
        Map.entry("PRODUCT_UPDATED", PRODUCT_EVENT_PERMISSIONS),
        Map.entry("PRODUCT_CREATED", PRODUCT_EVENT_PERMISSIONS),
        Map.entry("PRODUCT_PUBLISHED", PRODUCT_EVENT_PERMISSIONS),
        Map.entry("PRODUCT_UNPUBLISHED", PRODUCT_EVENT_PERMISSIONS),
        Map.entry("STOCK_UPDATED", STOCK_EVENT_PERMISSIONS),
        Map.entry("STOCK_LOW", STOCK_EVENT_PERMISSIONS),
        Map.entry("STOCK_REPLENISHED", STOCK_EVENT_PERMISSIONS),
        Map.entry("DASHBOARD_UPDATED", DASHBOARD_EVENT_PERMISSIONS),
        Map.entry("METRICS_UPDATED", DASHBOARD_EVENT_PERMISSIONS)
    );

    private final Clock clock;
    private final Supplier<IWorkspaceQueryCase> workspaceQuerySupplier;
    private final IntSupplier maxConnectionsPerUserSupplier;
    private final IntSupplier maxGlobalConnectionsSupplier;
    private final IntSupplier ringBufferPerChannelSupplier;
    private final IntSupplier maxBufferedChannelsSupplier;
    private final LongSupplier ringBufferTtlMsSupplier;
    private final LongSupplier membershipRecheckTtlMsSupplier;

    /** 纯内存原子登记锁（叶锁）：绝不在持锁期间执行任何 SSE I/O 或数据库查询，确保严格无死锁与零上限竞态。 */
    private final Object admissionLock = new Object();
    private final Set<ClientConnection> activeConnections = ConcurrentHashMap.newKeySet();
    private final Map<String, Deque<ClientConnection>> userConnections = new HashMap<>();
    private final Map<String, Set<ClientConnection>> channelSubscribers = new HashMap<>();
    private final Set<ClientConnection> adminSubscribers = new LinkedHashSet<>();

    private final AtomicLong eventIdGenerator = new AtomicLong(0L);
    private final Object bufferLock = new Object();
    private final Map<String, ArrayDeque<BufferedEvent>> channelBuffers = new LinkedHashMap<>(64, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, ArrayDeque<BufferedEvent>> eldest) {
            return size() > Math.max(1, maxBufferedChannelsSupplier.getAsInt());
        }
    };

    private final Object authCacheLock = new Object();
    private final Map<String, AuthorizationCacheEntry> authCache = new LinkedHashMap<>(64, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, AuthorizationCacheEntry> eldest) {
            return size() > MAX_AUTH_CACHE_ENTRIES;
        }
    };

    private final AtomicLong replayedEventCount = new AtomicLong();
    private final AtomicLong evictedConnectionCount = new AtomicLong();
    private final AtomicLong rejectedConnectionCount = new AtomicLong();

    RealtimeSubscriptionRegistry(
        Clock clock,
        Supplier<IWorkspaceQueryCase> workspaceQuerySupplier,
        IntSupplier maxConnectionsPerUserSupplier,
        IntSupplier maxGlobalConnectionsSupplier,
        IntSupplier ringBufferPerChannelSupplier,
        IntSupplier maxBufferedChannelsSupplier,
        LongSupplier ringBufferTtlMsSupplier,
        LongSupplier membershipRecheckTtlMsSupplier
    ) {
        this.clock = clock == null ? Clock.systemUTC() : clock;
        this.workspaceQuerySupplier = workspaceQuerySupplier;
        this.maxConnectionsPerUserSupplier = maxConnectionsPerUserSupplier;
        this.maxGlobalConnectionsSupplier = maxGlobalConnectionsSupplier;
        this.ringBufferPerChannelSupplier = ringBufferPerChannelSupplier;
        this.maxBufferedChannelsSupplier = maxBufferedChannelsSupplier;
        this.ringBufferTtlMsSupplier = ringBufferTtlMsSupplier;
        this.membershipRecheckTtlMsSupplier = membershipRecheckTtlMsSupplier;
    }

    int activeConnectionCount() {
        return activeConnections.size();
    }

    int activeConnectionCount(String userId) {
        if (userId == null) return 0;
        synchronized (admissionLock) {
            Deque<ClientConnection> deque = userConnections.get(userId);
            return deque == null ? 0 : deque.size();
        }
    }

    long replayedEventCount() {
        return replayedEventCount.get();
    }

    void incrementReplayedEventCount() {
        replayedEventCount.incrementAndGet();
    }

    long evictedConnectionCount() {
        return evictedConnectionCount.get();
    }

    long rejectedConnectionCount() {
        return rejectedConnectionCount.get();
    }

    void recordRejection() {
        rejectedConnectionCount.incrementAndGet();
    }

    int bufferedChannelCount() {
        synchronized (bufferLock) {
            return channelBuffers.size();
        }
    }

    /** 显式失效指定用户的商户与管理员短期权限缓存。 */
    void invalidateMembershipCache(String userId) {
        if (userId == null) return;
        synchronized (authCacheLock) {
            authCache.remove(userId);
        }
    }

    /** 每次建流强制现查有效商户成员与管理员身份，确保已撤权账号无法订阅或重放历史租户事件。 */
    ClientConnection createConnection(String userId, SseEmitter emitter) {
        UserAuthorization auth = refreshAuthorization(userId);
        Set<String> channels = ConcurrentHashMap.newKeySet();
        channels.add(USER_CHANNEL_PREFIX + userId);
        for (String merchantId : auth.activeMerchantIds()) {
            channels.add(MERCHANT_CHANNEL_PREFIX + merchantId);
        }
        return new ClientConnection(userId, emitter, channels, auth.platformAdmin());
    }

    /**
     * 在 admissionLock 内原子执行停机态复核、单用户 FIFO 驱逐及全局连接上限准入：
     * 任一时刻活跃连接数严格不超过全局上限与单用户上限，且拒绝新连接时不会跨租户驱逐其他用户。
     */
    RegistrationOutcome register(ClientConnection conn, BooleanSupplier stillAccepting) {
        synchronized (admissionLock) {
            if (!stillAccepting.getAsBoolean()) {
                conn.closed.set(true);
                rejectedConnectionCount.incrementAndGet();
                return new RegistrationOutcome(false, REASON_ENDPOINT_STOPPED, List.of());
            }
            if (conn.closed.get()) {
                return new RegistrationOutcome(false, REASON_CLIENT_CLOSED, List.of());
            }
            int perUserCap = Math.max(1, maxConnectionsPerUserSupplier.getAsInt());
            int globalCap = Math.max(1, maxGlobalConnectionsSupplier.getAsInt());

            Deque<ClientConnection> userDeque = userConnections.get(conn.userId);
            int existingForUser = userDeque == null ? 0 : userDeque.size();
            int toEvictForUser = Math.max(0, existingForUser - (perUserCap - 1));
            int projectedGlobal = activeConnections.size() - toEvictForUser + 1;
            if (projectedGlobal > globalCap) {
                conn.closed.set(true);
                rejectedConnectionCount.incrementAndGet();
                return new RegistrationOutcome(false, REASON_GLOBAL_LIMIT, List.of());
            }

            List<ClientConnection> evicted = new ArrayList<>(toEvictForUser);
            if (userDeque != null) {
                while (userDeque.size() >= perUserCap) {
                    ClientConnection oldest = userDeque.pollFirst();
                    if (oldest == null) break;
                    if (oldest.closed.compareAndSet(false, true)) {
                        removeConnectionIndexesLocked(oldest, false);
                        evicted.add(oldest);
                        evictedConnectionCount.incrementAndGet();
                    }
                }
            } else {
                userDeque = new ArrayDeque<>();
                userConnections.put(conn.userId, userDeque);
            }

            userDeque.addLast(conn);
            activeConnections.add(conn);
            for (String channel : conn.channels) {
                channelSubscribers.computeIfAbsent(channel, k -> new LinkedHashSet<>()).add(conn);
            }
            if (conn.adminAuthorized.get()) {
                adminSubscribers.add(conn);
            }
            return new RegistrationOutcome(true, null, evicted);
        }
    }

    /** 原子标记连接关闭并从全部活跃表与频道索引中摘除；重复调用幂等返回 false。 */
    boolean unregister(ClientConnection conn) {
        if (conn == null) return false;
        synchronized (admissionLock) {
            if (!conn.closed.compareAndSet(false, true)) {
                return false;
            }
            removeConnectionIndexesLocked(conn, true);
            return true;
        }
    }

    /** 优雅停机排水：原子清空全部活跃登记并标记所有连接关闭，返回待完成关闭的连接快照。 */
    List<ClientConnection> drainAll() {
        synchronized (admissionLock) {
            List<ClientConnection> snapshot = new ArrayList<>(activeConnections);
            for (ClientConnection conn : snapshot) {
                conn.closed.set(true);
            }
            activeConnections.clear();
            userConnections.clear();
            channelSubscribers.clear();
            adminSubscribers.clear();
            return snapshot;
        }
    }

    List<ClientConnection> snapshotActiveConnections() {
        synchronized (admissionLock) {
            return List.copyOf(activeConnections);
        }
    }

    /**
     * 按频道租户类型与事件类型解析已授权的目标订阅者列表：
     * 买家频道严格比对 userId，商户频道复验 ACTIVE 成员资格与业务级 RBAC 权限，管理员频道复验 platformAdmin 权限。
     */
    List<ClientConnection> resolveAuthorizedSubscribers(String channelKey) {
        return resolveAuthorizedSubscribers(channelKey, null);
    }

    List<ClientConnection> resolveAuthorizedSubscribers(String channelKey, String eventType) {
        ChannelScope scope = classifyChannel(channelKey);
        if (scope.kind() == ChannelKind.UNKNOWN) {
            return List.of();
        }
        List<ClientConnection> candidates;
        synchronized (admissionLock) {
            Set<ClientConnection> set = scope.kind() == ChannelKind.ADMIN ? adminSubscribers : channelSubscribers.get(channelKey);
            if (set == null || set.isEmpty()) {
                return List.of();
            }
            candidates = new ArrayList<>(set);
        }
        List<ClientConnection> authorized = new ArrayList<>(candidates.size());
        for (ClientConnection conn : candidates) {
            if (conn.closed.get()) continue;
            switch (scope.kind()) {
                case USER -> {
                    if (scope.tenantId().equals(conn.userId) && conn.channels.contains(channelKey)) {
                        authorized.add(conn);
                    }
                }
                case MERCHANT -> {
                    AccessCheckResult check = verifyMerchantEventAccess(conn, scope.tenantId(), eventType);
                    if (check == AccessCheckResult.ACTIVE) {
                        if (conn.channels.contains(channelKey)) {
                            authorized.add(conn);
                        }
                    } else if (check == AccessCheckResult.REVOKED) {
                        revokeMerchantChannel(conn, channelKey);
                    }
                }
                case ADMIN -> {
                    AccessCheckResult check = verifyAdminAccess(conn);
                    if (check == AccessCheckResult.ACTIVE && conn.adminAuthorized.get()) {
                        authorized.add(conn);
                    } else if (check == AccessCheckResult.REVOKED) {
                        revokeAdminAccess(conn);
                    }
                }
                case UNKNOWN -> {
                }
            }
        }
        return authorized;
    }

    /** 批量清理所有活跃连接中已过期的撤权商户与管理员订阅，单连接异常隔离不影响其余连接。 */
    void pruneRevokedChannels(List<ClientConnection> connections, BooleanSupplier accepting) {
        if (connections == null || connections.isEmpty() || workspaceQuerySupplier.get() == null) {
            return;
        }
        for (ClientConnection conn : connections) {
            if (!accepting.getAsBoolean() || Thread.currentThread().isInterrupted()) return;
            try {
                pruneRevokedChannels(conn);
            } catch (RuntimeException unexpected) {
                log.warn("realtime_sse_heartbeat_prune_error diagnostic={}", FailureDiagnostics.describe(unexpected));
            }
        }
    }

    /** 周期心跳顺带清理已过期的撤权商户频道与撤权管理员频道订阅。 */
    void pruneRevokedChannels(ClientConnection conn) {
        if (conn == null || conn.closed.get() || workspaceQuerySupplier.get() == null) {
            return;
        }
        List<String> merchantChannels = null;
        for (String channel : conn.channels) {
            if (channel.startsWith(MERCHANT_CHANNEL_PREFIX)) {
                if (merchantChannels == null) merchantChannels = new ArrayList<>();
                merchantChannels.add(channel);
            }
        }
        if (merchantChannels != null) {
            for (String channel : merchantChannels) {
                String merchantId = channel.substring(MERCHANT_CHANNEL_PREFIX.length());
                if (verifyMerchantAccess(conn, merchantId) == AccessCheckResult.REVOKED) {
                    revokeMerchantChannel(conn, channel);
                }
            }
        }
        if (conn.adminAuthorized.get() && verifyAdminAccess(conn) == AccessCheckResult.REVOKED) {
            revokeAdminAccess(conn);
        }
    }

    /** 在 bufferLock 内原子分配单调 eventId 并写入分频道有界环形缓冲，保证重放高水位与实时推送严格可线性化。 */
    BufferedEvent recordAndBufferEvent(String channelKey, String eventName, String serializedPayload) {
        int perChannelCap = Math.max(1, ringBufferPerChannelSupplier.getAsInt());
        int channelCap = Math.max(1, maxBufferedChannelsSupplier.getAsInt());
        long ttlMs = Math.max(1_000L, ringBufferTtlMsSupplier.getAsLong());
        synchronized (bufferLock) {
            long eventId = eventIdGenerator.incrementAndGet();
            long now = clock.millis();
            BufferedEvent event = new BufferedEvent(eventId, channelKey, eventName, serializedPayload, now);
            ArrayDeque<BufferedEvent> deque = channelBuffers.computeIfAbsent(channelKey, k -> new ArrayDeque<>(Math.min(perChannelCap, 64)));
            pruneExpiredLocked(deque, now, ttlMs);
            deque.addLast(event);
            while (deque.size() > perChannelCap) {
                deque.pollFirst();
            }
            while (channelBuffers.size() > channelCap) {
                var iterator = channelBuffers.entrySet().iterator();
                if (!iterator.hasNext()) break;
                iterator.next();
                iterator.remove();
            }
            return event;
        }
    }

    /** 仅收集当前连接已授权租户频道与事件权限（买家自身、有效商户 RBAC 权限及已验证管理员）在游标之后且未过期的缓冲事件。 */
    ReplaySnapshot collectReplayEvents(ClientConnection conn, long sinceEventId) {
        long now = clock.millis();
        long ttlMs = Math.max(1_000L, ringBufferTtlMsSupplier.getAsLong());
        boolean hasMerchantChannel = conn.channels.stream().anyMatch(ch -> ch.startsWith(MERCHANT_CHANNEL_PREFIX));
        UserAuthorization merchantAuth = hasMerchantChannel ? getOrQueryAuthorization(conn.userId) : null;
        List<BufferedEvent> replay = new ArrayList<>();
        long maxEventId;
        synchronized (bufferLock) {
            maxEventId = eventIdGenerator.get();
            List<String> targetChannels = new ArrayList<>(conn.channels);
            if (conn.adminAuthorized.get()) {
                for (String bufferedKey : channelBuffers.keySet()) {
                    if (classifyChannel(bufferedKey).kind() == ChannelKind.ADMIN) {
                        targetChannels.add(bufferedKey);
                    }
                }
            }
            for (String channel : targetChannels) {
                if (!conn.isSubscribedTo(channel)) continue;
                ChannelScope scope = classifyChannel(channel);
                ArrayDeque<BufferedEvent> deque = channelBuffers.get(channel);
                if (deque == null) continue;
                pruneExpiredLocked(deque, now, ttlMs);
                if (deque.isEmpty()) {
                    channelBuffers.remove(channel);
                    continue;
                }
                for (BufferedEvent event : deque) {
                    if (event.id() <= sinceEventId) continue;
                    if (scope.kind() == ChannelKind.MERCHANT && !isMerchantEventAuthorized(merchantAuth, scope.tenantId(), event.eventName())) {
                        continue;
                    }
                    replay.add(event);
                }
            }
        }
        replay.sort(Comparator.comparingLong(BufferedEvent::id));
        return new ReplaySnapshot(maxEventId, replay);
    }

    /**
     * 解析并严格校验 Last-Event-ID 头与 query 回退游标：
     * 显式拒绝包含 CR/LF/NUL 等控制字符或超长字符串，防止响应拆分与大字符串解析攻击。
     */
    static Long parseLastEventId(String header, String param) {
        if (header != null && !header.isEmpty()) {
            if (containsControlChar(header) || header.length() > MAX_LAST_EVENT_ID_LENGTH) {
                return null;
            }
            if (!header.isBlank()) {
                return parseStrictNonNegativeLong(header);
            }
        }
        if (param == null || param.isEmpty()) {
            return null;
        }
        if (containsControlChar(param) || param.length() > MAX_LAST_EVENT_ID_LENGTH || param.isBlank()) {
            return null;
        }
        return parseStrictNonNegativeLong(param);
    }

    static ChannelScope classifyChannel(String channelKey) {
        if (channelKey == null || channelKey.isBlank() || containsControlChar(channelKey)) {
            return new ChannelScope(ChannelKind.UNKNOWN, "");
        }
        if (channelKey.startsWith(USER_CHANNEL_PREFIX)) {
            String userId = channelKey.substring(USER_CHANNEL_PREFIX.length());
            return userId.isBlank() ? new ChannelScope(ChannelKind.UNKNOWN, "") : new ChannelScope(ChannelKind.USER, userId);
        }
        if (channelKey.startsWith(MERCHANT_CHANNEL_PREFIX)) {
            String merchantId = channelKey.substring(MERCHANT_CHANNEL_PREFIX.length());
            return merchantId.isBlank() ? new ChannelScope(ChannelKind.UNKNOWN, "") : new ChannelScope(ChannelKind.MERCHANT, merchantId);
        }
        if (ADMIN_ROOT_CHANNEL.equals(channelKey)) {
            return new ChannelScope(ChannelKind.ADMIN, ADMIN_ROOT_CHANNEL);
        }
        if (channelKey.startsWith(ADMIN_CHANNEL_PREFIX)) {
            String topic = channelKey.substring(ADMIN_CHANNEL_PREFIX.length());
            return topic.isBlank() ? new ChannelScope(ChannelKind.UNKNOWN, "") : new ChannelScope(ChannelKind.ADMIN, topic);
        }
        return new ChannelScope(ChannelKind.UNKNOWN, "");
    }

    static boolean containsControlChar(String text) {
        if (text == null) return false;
        for (int i = 0; i < text.length(); i++) {
            char ch = text.charAt(i);
            if (ch < 0x20 || ch == 0x7F || Character.isISOControl(ch) || ch == '\u2028' || ch == '\u2029') {
                return true;
            }
        }
        return false;
    }

    private static Long parseStrictNonNegativeLong(String raw) {
        int start = 0;
        int end = raw.length();
        while (start < end && raw.charAt(start) == ' ') start++;
        while (end > start && raw.charAt(end - 1) == ' ') end--;
        if (start >= end) return null;
        for (int i = start; i < end; i++) {
            char ch = raw.charAt(i);
            if (ch < '0' || ch > '9') {
                return null;
            }
        }
        try {
            long parsed = Long.parseLong(raw, start, end, 10);
            return parsed >= 0L ? parsed : null;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    static boolean isMerchantEventAuthorized(UserAuthorization auth, String merchantId, String eventType) {
        if (auth == null || merchantId == null || merchantId.isBlank() || eventType == null || eventType.isBlank()) {
            return false;
        }
        if (!auth.activeMerchantIds().contains(merchantId)) {
            return false;
        }
        String normalizedEvent = eventType.strip();
        if (MERCHANT_CONTROL_EVENTS.contains(normalizedEvent.toLowerCase(Locale.ROOT))) {
            return true;
        }
        Set<String> required = MERCHANT_EVENT_PERMISSIONS.get(normalizedEvent.toUpperCase(Locale.ROOT));
        if (required == null || required.isEmpty()) {
            // 未知商户业务事件一律 fail-closed 拒绝投递，防止新增敏感事件绕过 RBAC 广播给全员。
            return false;
        }
        Set<String> granted = auth.merchantPermissions().get(merchantId);
        if (granted == null || granted.isEmpty()) {
            return false;
        }
        for (String permission : required) {
            if (granted.contains(permission)) {
                return true;
            }
        }
        return false;
    }

    private AccessCheckResult verifyMerchantAccess(ClientConnection conn, String merchantId) {
        if (workspaceQuerySupplier.get() == null || merchantId == null || merchantId.isBlank()) {
            return AccessCheckResult.REVOKED;
        }
        UserAuthorization auth = getOrQueryAuthorization(conn.userId);
        if (auth == null) {
            return AccessCheckResult.ERROR;
        }
        return auth.activeMerchantIds().contains(merchantId) ? AccessCheckResult.ACTIVE : AccessCheckResult.REVOKED;
    }

    private AccessCheckResult verifyMerchantEventAccess(ClientConnection conn, String merchantId, String eventType) {
        if (workspaceQuerySupplier.get() == null || merchantId == null || merchantId.isBlank()) {
            return AccessCheckResult.REVOKED;
        }
        UserAuthorization auth = getOrQueryAuthorization(conn.userId);
        if (auth == null) {
            return AccessCheckResult.ERROR;
        }
        if (!auth.activeMerchantIds().contains(merchantId)) {
            return AccessCheckResult.REVOKED;
        }
        return isMerchantEventAuthorized(auth, merchantId, eventType) ? AccessCheckResult.ACTIVE : AccessCheckResult.DENIED;
    }

    private AccessCheckResult verifyAdminAccess(ClientConnection conn) {
        if (workspaceQuerySupplier.get() == null) {
            return AccessCheckResult.REVOKED;
        }
        UserAuthorization auth = getOrQueryAuthorization(conn.userId);
        if (auth == null) {
            return AccessCheckResult.ERROR;
        }
        return auth.platformAdmin() ? AccessCheckResult.ACTIVE : AccessCheckResult.REVOKED;
    }

    private UserAuthorization getOrQueryAuthorization(String userId) {
        long now = clock.millis();
        long ttl = Math.max(0L, membershipRecheckTtlMsSupplier.getAsLong());
        if (ttl > 0L) {
            AuthorizationCacheEntry cached;
            synchronized (authCacheLock) {
                cached = authCache.get(userId);
            }
            if (cached != null) {
                long elapsed = now - cached.checkedAtMillis();
                if (elapsed >= 0L && elapsed < ttl) {
                    return new UserAuthorization(cached.platformAdmin(), cached.activeMerchantIds(), cached.merchantPermissions());
                }
            }
        }
        return queryAuthorization(userId);
    }

    private UserAuthorization refreshAuthorization(String userId) {
        UserAuthorization auth = queryAuthorization(userId);
        return auth == null ? new UserAuthorization(false, Set.of(), Map.of()) : auth;
    }

    /** 返回当前有效管理员标记、有效商户集合及商户级 RBAC 权限；查询异常时返回 null 以便调用方失败关闭但不破坏缓存。 */
    private UserAuthorization queryAuthorization(String userId) {
        IWorkspaceQueryCase workspaceQuery = workspaceQuerySupplier.get();
        boolean platformAdmin = false;
        Set<String> activeMerchants = new HashSet<>();
        Map<String, Set<String>> merchantPermissions = new HashMap<>();
        if (workspaceQuery != null) {
            try {
                WorkspaceSnapshot ws = workspaceQuery.workspace(userId);
                if (ws != null) {
                    platformAdmin = ws.platformAdmin();
                    if (ws.memberships() != null) {
                        ws.memberships()
                            .stream()
                            .filter(
                                m ->
                                    m != null &&
                                    "ACTIVE".equals(m.status()) &&
                                    m.merchantId() != null &&
                                    !m.merchantId().isBlank() &&
                                    !containsControlChar(m.merchantId())
                            )
                            .forEach(m -> activeMerchants.add(m.merchantId()));
                    }
                    if (ws.merchantPermissions() != null && !activeMerchants.isEmpty()) {
                        for (String merchantId : activeMerchants) {
                            Set<String> rawPerms = ws.merchantPermissions().get(merchantId);
                            if (rawPerms == null || rawPerms.isEmpty()) continue;
                            Set<String> cleanPerms = new HashSet<>();
                            for (String perm : rawPerms) {
                                if (perm == null || perm.isBlank() || containsControlChar(perm)) continue;
                                cleanPerms.add(perm.strip());
                            }
                            if (!cleanPerms.isEmpty()) {
                                merchantPermissions.put(merchantId, Set.copyOf(cleanPerms));
                            }
                        }
                    }
                }
            } catch (RuntimeException error) {
                log.debug("realtime_sse_membership_check_failed diagnostic={}", FailureDiagnostics.describe(error));
                return null;
            }
        }
        Set<String> merchantSnapshot = Set.copyOf(activeMerchants);
        Map<String, Set<String>> permissionSnapshot = Map.copyOf(merchantPermissions);
        synchronized (authCacheLock) {
            authCache.put(userId, new AuthorizationCacheEntry(platformAdmin, merchantSnapshot, permissionSnapshot, clock.millis()));
        }
        return new UserAuthorization(platformAdmin, merchantSnapshot, permissionSnapshot);
    }

    private void revokeMerchantChannel(ClientConnection conn, String channelKey) {
        synchronized (admissionLock) {
            conn.channels.remove(channelKey);
            Set<ClientConnection> set = channelSubscribers.get(channelKey);
            if (set != null) {
                set.remove(conn);
                if (set.isEmpty()) {
                    channelSubscribers.remove(channelKey);
                }
            }
        }
    }

    private void revokeAdminAccess(ClientConnection conn) {
        synchronized (admissionLock) {
            conn.adminAuthorized.set(false);
            adminSubscribers.remove(conn);
        }
    }

    private void removeConnectionIndexesLocked(ClientConnection conn, boolean removeFromUserDeque) {
        activeConnections.remove(conn);
        if (removeFromUserDeque) {
            Deque<ClientConnection> deque = userConnections.get(conn.userId);
            if (deque != null) {
                deque.remove(conn);
                if (deque.isEmpty()) {
                    userConnections.remove(conn.userId);
                }
            }
        }
        for (String channel : List.copyOf(conn.channels)) {
            Set<ClientConnection> set = channelSubscribers.get(channel);
            if (set != null) {
                set.remove(conn);
                if (set.isEmpty()) {
                    channelSubscribers.remove(channel);
                }
            }
        }
        adminSubscribers.remove(conn);
    }

    private static void pruneExpiredLocked(ArrayDeque<BufferedEvent> deque, long nowMs, long ttlMs) {
        while (!deque.isEmpty() && nowMs - deque.peekFirst().timestampMs() >= ttlMs) {
            deque.pollFirst();
        }
    }

    enum ChannelKind {
        USER,
        MERCHANT,
        ADMIN,
        UNKNOWN,
    }

    private enum AccessCheckResult {
        ACTIVE,
        DENIED,
        REVOKED,
        ERROR,
    }

    record ChannelScope(ChannelKind kind, String tenantId) {}

    record UserAuthorization(boolean platformAdmin, Set<String> activeMerchantIds, Map<String, Set<String>> merchantPermissions) {
        UserAuthorization(boolean platformAdmin, Set<String> activeMerchantIds) {
            this(platformAdmin, activeMerchantIds, Map.of());
        }
    }

    record BufferedEvent(long id, String channelKey, String eventName, String serializedPayload, long timestampMs) {}

    record ReplaySnapshot(long maxEventId, List<BufferedEvent> events) {}

    record RegistrationOutcome(boolean admitted, String rejectionReason, List<ClientConnection> evicted) {}

    private record AuthorizationCacheEntry(
        boolean platformAdmin,
        Set<String> activeMerchantIds,
        Map<String, Set<String>> merchantPermissions,
        long checkedAtMillis
    ) {}

    static final class ClientConnection {

        final String userId;
        final SseEmitter emitter;
        final Set<String> channels;
        final AtomicBoolean adminAuthorized;
        final ReentrantLock sendLock = new ReentrantLock();
        final AtomicBoolean closed = new AtomicBoolean(false);
        final AtomicBoolean completed = new AtomicBoolean(false);
        volatile long replayHighWaterMark = 0L;

        ClientConnection(String userId, SseEmitter emitter, Set<String> channels, boolean adminAuthorized) {
            this.userId = userId;
            this.emitter = emitter;
            this.channels = channels;
            this.adminAuthorized = new AtomicBoolean(adminAuthorized);
        }

        boolean isSubscribedTo(String channelKey) {
            ChannelScope scope = classifyChannel(channelKey);
            return switch (scope.kind()) {
                case USER -> userId.equals(scope.tenantId()) && channels.contains(channelKey);
                case MERCHANT -> channels.contains(channelKey);
                case ADMIN -> adminAuthorized.get();
                case UNKNOWN -> false;
            };
        }
    }
}
