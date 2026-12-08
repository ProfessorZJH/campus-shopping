package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.cases.merchant.model.WorkspaceSnapshot;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import java.time.Clock;
import java.util.*;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.*;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/** 实时 SSE 连接与多租户 RBAC 权限注册表（ADR-04）：仅维护有界连接索引与 CR-03 商户业务级权限白名单复验，无 JVM 重放缓冲。 */
@Slf4j
final class RealtimeSubscriptionRegistry {

    static final int DEFAULT_MAX_PER_USER = 5;
    static final int DEFAULT_MAX_GLOBAL = 1024;
    static final long DEFAULT_AUTH_TTL_MS = 5_000L;
    private static final String USER_PREFIX = "user:";
    private static final String MERCHANT_PREFIX = "merchant:";
    private static final String ADMIN_PREFIX = "admin:";
    private static final String ADMIN_ROOT = "admin";
    private static final int MAX_AUTH_CACHE = 4096;

    private static final Set<String> ORDER_PERMS = Set.of(MerchantPermissions.ORDER_READ, MerchantPermissions.ORDER_PREPARE, MerchantPermissions.PICKUP_VERIFY);
    private static final Set<String> AFTERSALE_PERMS = Set.of(MerchantPermissions.AFTERSALE_READ, MerchantPermissions.AFTERSALE_REVIEW);
    private static final Set<String> KNOWLEDGE_PERMS = Set.of(MerchantPermissions.KNOWLEDGE_READ, MerchantPermissions.KNOWLEDGE_MANAGE);
    private static final Set<String> PRODUCT_PERMS = Set.of(MerchantPermissions.PRODUCT_READ, MerchantPermissions.PRODUCT_WRITE);
    private static final Set<String> STOCK_PERMS = Set.of(MerchantPermissions.STOCK_READ, MerchantPermissions.STOCK_REPLENISH);
    private static final Set<String> DASHBOARD_PERMS = Set.of(MerchantPermissions.DASHBOARD_READ);
    private static final Set<String> CONTROL_EVENTS = Set.of("permission.changed", "resync.required");
    private static final Map<String, Set<String>> MERCHANT_EVENT_PERMISSIONS = buildMerchantEventPermissions();

    private final Clock clock;
    private final Supplier<IWorkspaceQueryCase> wsSupplier;
    private final IntSupplier maxPerUser;
    private final IntSupplier maxGlobal;
    private final LongSupplier authTtlMs;
    private final Object admissionLock = new Object();
    private final Set<ClientConnection> active = ConcurrentHashMap.newKeySet();
    private final Map<String, Deque<ClientConnection>> byUser = new HashMap<>();
    private final Map<String, Set<ClientConnection>> byChannel = new HashMap<>();
    private final Set<ClientConnection> admins = new LinkedHashSet<>();
    private final Object authLock = new Object();
    private final Map<String, AuthEntry> authCache = new LinkedHashMap<>(64, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, AuthEntry> eldest) {
            return size() > MAX_AUTH_CACHE;
        }
    };
    private final AtomicLong evicted = new AtomicLong();
    private final AtomicLong rejected = new AtomicLong();

    RealtimeSubscriptionRegistry(Clock clock, Supplier<IWorkspaceQueryCase> ws, IntSupplier perUser, IntSupplier global, LongSupplier ttlMs) {
        this.clock = clock == null ? Clock.systemUTC() : clock;
        this.wsSupplier = ws;
        this.maxPerUser = perUser;
        this.maxGlobal = global;
        this.authTtlMs = ttlMs;
    }

    int activeConnectionCount() {
        return active.size();
    }

    long evictedConnectionCount() {
        return evicted.get();
    }

    long rejectedConnectionCount() {
        return rejected.get();
    }

    void recordRejection() {
        rejected.incrementAndGet();
    }

    void invalidateMembershipCache(String userId) {
        synchronized (authLock) {
            if (userId == null || userId.isBlank()) authCache.clear();
            else authCache.remove(userId);
        }
    }

    ClientConnection createConnection(String userId, SseEmitter emitter) {
        return new ClientConnection(userId, emitter);
    }

    RegistrationOutcome register(ClientConnection conn, BooleanSupplier accepting) {
        UserAuthorization auth = queryAuthorization(conn.userId);
        if (auth == null) auth = new UserAuthorization(false, Set.of(), Map.of());
        conn.channels.add(USER_PREFIX + conn.userId);
        for (String mid : auth.activeMerchantIds()) conn.channels.add(MERCHANT_PREFIX + mid);
        conn.adminAuthorized.set(auth.platformAdmin());
        List<ClientConnection> dropped = new ArrayList<>();
        synchronized (admissionLock) {
            if (!accepting.getAsBoolean() || conn.closed.get()) {
                rejected.incrementAndGet();
                return new RegistrationOutcome(false, List.of());
            }
            Deque<ClientConnection> dq = byUser.computeIfAbsent(conn.userId, k -> new ArrayDeque<>());
            int userCap = Math.max(1, maxPerUser.getAsInt());
            while (dq.size() >= userCap) {
                ClientConnection oldest = dq.pollFirst();
                if (oldest != null && removeLocked(oldest)) dropped.add(oldest);
            }
            if (active.size() >= Math.max(1, maxGlobal.getAsInt())) {
                if (dq.isEmpty()) byUser.remove(conn.userId);
                rejected.incrementAndGet();
                return new RegistrationOutcome(false, dropped);
            }
            active.add(conn);
            // removeLocked 在 maxPerUser=1 驱逐唯一旧连接后会移除空队列，此处必须重新挂回 byUser 索引。
            byUser.computeIfAbsent(conn.userId, k -> new ArrayDeque<>()).addLast(conn);
            for (String ch : conn.channels) byChannel.computeIfAbsent(ch, k -> new LinkedHashSet<>()).add(conn);
            if (conn.adminAuthorized.get()) admins.add(conn);
        }
        if (!dropped.isEmpty()) evicted.addAndGet(dropped.size());
        return new RegistrationOutcome(true, dropped);
    }

    boolean unregister(ClientConnection conn) {
        if (conn == null) return false;
        synchronized (admissionLock) {
            return removeLocked(conn);
        }
    }

    List<ClientConnection> drainAll() {
        synchronized (admissionLock) {
            List<ClientConnection> all = new ArrayList<>(active);
            for (ClientConnection c : all) {
                c.closed.set(true);
                c.outboundQueue.clear();
            }
            active.clear();
            byUser.clear();
            byChannel.clear();
            admins.clear();
            return all;
        }
    }

    List<ClientConnection> snapshotActiveConnections() {
        synchronized (admissionLock) {
            return new ArrayList<>(active);
        }
    }

    List<ClientConnection> resolveAuthorizedSubscribers(String channelKey, String eventType) {
        if (channelKey == null || channelKey.isBlank() || hasControlChar(channelKey)) return List.of();
        boolean isUser = channelKey.startsWith(USER_PREFIX) && channelKey.length() > USER_PREFIX.length();
        boolean isMerchant = channelKey.startsWith(MERCHANT_PREFIX) && channelKey.length() > MERCHANT_PREFIX.length();
        boolean isAdmin = ADMIN_ROOT.equals(channelKey) || (channelKey.startsWith(ADMIN_PREFIX) && channelKey.length() > ADMIN_PREFIX.length());
        if (!isUser && !isMerchant && !isAdmin) return List.of();
        List<ClientConnection> candidates;
        synchronized (admissionLock) {
            Set<ClientConnection> set = isAdmin ? admins : byChannel.get(channelKey);
            if (set == null || set.isEmpty()) return List.of();
            candidates = new ArrayList<>(set);
        }
        List<ClientConnection> out = new ArrayList<>(candidates.size());
        for (ClientConnection conn : candidates) {
            if (conn.closed.get()) continue;
            if (isUser) {
                if (channelKey.substring(USER_PREFIX.length()).equals(conn.userId) && conn.channels.contains(channelKey)) out.add(conn);
            } else if (isMerchant) {
                String mid = channelKey.substring(MERCHANT_PREFIX.length());
                UserAuthorization auth = getOrQueryAuthorization(conn.userId);
                if (auth == null) continue;
                if (!auth.activeMerchantIds().contains(mid)) revokeMerchantChannel(conn, channelKey);
                else if (isMerchantEventAuthorized(auth, mid, eventType) && conn.channels.contains(channelKey)) out.add(conn);
            } else {
                UserAuthorization auth = getOrQueryAuthorization(conn.userId);
                if (auth == null) continue;
                if (auth.platformAdmin() && conn.adminAuthorized.get()) out.add(conn);
                else if (!auth.platformAdmin()) revokeAdminAccess(conn);
            }
        }
        return out;
    }

    void pruneRevokedChannels(List<ClientConnection> connections, BooleanSupplier accepting) {
        if (connections == null || connections.isEmpty() || wsSupplier.get() == null) return;
        for (ClientConnection conn : connections) {
            if (!accepting.getAsBoolean() || Thread.currentThread().isInterrupted() || conn.closed.get()) continue;
            try {
                UserAuthorization auth = getOrQueryAuthorization(conn.userId);
                if (auth == null) continue;
                for (String ch : List.copyOf(conn.channels)) {
                    if (ch.startsWith(MERCHANT_PREFIX) && !auth.activeMerchantIds().contains(ch.substring(MERCHANT_PREFIX.length()))) {
                        revokeMerchantChannel(conn, ch);
                    }
                }
                if (conn.adminAuthorized.get() && !auth.platformAdmin()) revokeAdminAccess(conn);
            } catch (RuntimeException error) {
                log.debug("realtime_sse_prune_failed diagnostic={}", FailureDiagnostics.describe(error));
            }
        }
    }

    static boolean isMerchantEventAuthorized(UserAuthorization auth, String merchantId, String eventType) {
        if (auth == null || merchantId == null || merchantId.isBlank() || eventType == null || eventType.isBlank()) return false;
        if (!auth.activeMerchantIds().contains(merchantId)) return false;
        String norm = eventType.strip();
        if (CONTROL_EVENTS.contains(norm.toLowerCase(Locale.ROOT))) return true;
        Set<String> required = MERCHANT_EVENT_PERMISSIONS.get(norm.toUpperCase(Locale.ROOT));
        if (required == null || required.isEmpty()) return false;
        Set<String> granted = auth.merchantPermissions().get(merchantId);
        return granted != null && required.stream().anyMatch(granted::contains);
    }

    private UserAuthorization getOrQueryAuthorization(String userId) {
        long ttl = Math.max(0L, authTtlMs.getAsLong());
        long now = clock.millis();
        if (ttl > 0L) {
            AuthEntry cached;
            synchronized (authLock) {
                cached = authCache.get(userId);
            }
            if (cached != null && now - cached.atMs() >= 0L && now - cached.atMs() < ttl) return cached.auth();
        }
        return queryAuthorization(userId);
    }

    private UserAuthorization queryAuthorization(String userId) {
        IWorkspaceQueryCase wsQuery = wsSupplier.get();
        boolean admin = false;
        Set<String> merchants = new HashSet<>();
        Map<String, Set<String>> permsByMerchant = new HashMap<>();
        if (wsQuery != null) {
            try {
                WorkspaceSnapshot ws = wsQuery.workspace(userId);
                if (ws != null) {
                    admin = ws.platformAdmin();
                    if (ws.memberships() != null) {
                        ws.memberships()
                            .stream()
                            .filter(
                                m ->
                                    m != null &&
                                    "ACTIVE".equals(m.status()) &&
                                    m.merchantId() != null &&
                                    !m.merchantId().isBlank() &&
                                    !hasControlChar(m.merchantId())
                            )
                            .forEach(m -> merchants.add(m.merchantId()));
                    }
                    if (ws.merchantPermissions() != null) {
                        for (String mid : merchants) {
                            Set<String> raw = ws.merchantPermissions().get(mid);
                            if (raw == null || raw.isEmpty()) continue;
                            Set<String> clean = new HashSet<>();
                            for (String p : raw) if (p != null && !p.isBlank() && !hasControlChar(p)) clean.add(p.strip());
                            if (!clean.isEmpty()) permsByMerchant.put(mid, Set.copyOf(clean));
                        }
                    }
                }
            } catch (RuntimeException error) {
                log.debug("realtime_sse_auth_query_failed diagnostic={}", FailureDiagnostics.describe(error));
                return null;
            }
        }
        UserAuthorization snap = new UserAuthorization(admin, Set.copyOf(merchants), Map.copyOf(permsByMerchant));
        synchronized (authLock) {
            authCache.put(userId, new AuthEntry(snap, clock.millis()));
        }
        return snap;
    }

    private void revokeMerchantChannel(ClientConnection conn, String ch) {
        synchronized (admissionLock) {
            conn.channels.remove(ch);
            Set<ClientConnection> subs = byChannel.get(ch);
            if (subs != null) {
                subs.remove(conn);
                if (subs.isEmpty()) byChannel.remove(ch);
            }
        }
    }

    private void revokeAdminAccess(ClientConnection conn) {
        synchronized (admissionLock) {
            conn.adminAuthorized.set(false);
            admins.remove(conn);
        }
    }

    private boolean removeLocked(ClientConnection conn) {
        boolean first = conn.closed.compareAndSet(false, true);
        conn.outboundQueue.clear();
        boolean removed = active.remove(conn);
        Deque<ClientConnection> dq = byUser.get(conn.userId);
        if (dq != null) {
            dq.remove(conn);
            if (dq.isEmpty()) byUser.remove(conn.userId);
        }
        for (String ch : conn.channels) {
            Set<ClientConnection> subs = byChannel.get(ch);
            if (subs != null) {
                subs.remove(conn);
                if (subs.isEmpty()) byChannel.remove(ch);
            }
        }
        admins.remove(conn);
        return first || removed;
    }

    private static Map<String, Set<String>> buildMerchantEventPermissions() {
        Map<String, Set<String>> m = new HashMap<>();
        for (String e : List.of(
            "ORDER_PAID",
            "ORDER_PREPARING",
            "ORDER_READY",
            "ORDER_PICKED_UP",
            "ORDER_STATUS_CHANGED",
            "ORDER_CREATED",
            "ORDER_UPDATED",
            "ORDER_CANCELED",
            "ORDER_EXPIRED",
            "ORDER_COMPLETED",
            "PICKUP_READY",
            "PICKUP_PREPARING",
            "PICKUP_VERIFIED",
            "PICKUP_COMPLETED",
            "PICKUP_UPDATED",
            "PICKUP_CANCELED"
        ))
            m.put(e, ORDER_PERMS);
        for (String e : List.of(
            "AFTERSALE_UPDATED",
            "AFTERSALE_CREATED",
            "AFTERSALE_REQUESTED",
            "AFTERSALE_APPROVED",
            "AFTERSALE_REJECTED",
            "AFTERSALE_APPEALED",
            "REFUND_REQUESTED",
            "REFUND_UPDATED"
        ))
            m.put(e, AFTERSALE_PERMS);
        for (String e : List.of("KNOWLEDGE_UPDATED", "KNOWLEDGE_INDEXED", "KNOWLEDGE_PUBLISHED")) m.put(e, KNOWLEDGE_PERMS);
        for (String e : List.of("PRODUCT_UPDATED", "PRODUCT_CREATED", "PRODUCT_PUBLISHED", "PRODUCT_UNPUBLISHED")) m.put(e, PRODUCT_PERMS);
        for (String e : List.of("STOCK_UPDATED", "STOCK_LOW", "STOCK_REPLENISHED")) m.put(e, STOCK_PERMS);
        for (String e : List.of("DASHBOARD_UPDATED", "METRICS_UPDATED")) m.put(e, DASHBOARD_PERMS);
        return Map.copyOf(m);
    }

    static boolean hasControlChar(String s) {
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            if (ch < 0x20 || (ch >= 0x7f && ch <= 0x9f) || ch == '\u2028' || ch == '\u2029') return true;
        }
        return false;
    }

    record UserAuthorization(boolean platformAdmin, Set<String> activeMerchantIds, Map<String, Set<String>> merchantPermissions) {}

    private record AuthEntry(UserAuthorization auth, long atMs) {}

    record RegistrationOutcome(boolean accepted, List<ClientConnection> evicted) {}

    static final class ClientConnection {

        static final int MAX_OUTBOUND_QUEUE = 64;

        final String userId;
        final SseEmitter emitter;
        final Set<String> channels = ConcurrentHashMap.newKeySet();
        final AtomicBoolean adminAuthorized = new AtomicBoolean(false);
        final AtomicBoolean closed = new AtomicBoolean(false);
        final AtomicBoolean emitterCompleted = new AtomicBoolean(false);
        final AtomicBoolean draining = new AtomicBoolean(false);
        final ArrayBlockingQueue<RealtimeEventEndpoint.CheckedSend> outboundQueue = new ArrayBlockingQueue<>(MAX_OUTBOUND_QUEUE);
        final ReentrantLock sendLock = new ReentrantLock();

        ClientConnection(String userId, SseEmitter emitter) {
            this.userId = userId;
            this.emitter = emitter;
        }
    }
}
