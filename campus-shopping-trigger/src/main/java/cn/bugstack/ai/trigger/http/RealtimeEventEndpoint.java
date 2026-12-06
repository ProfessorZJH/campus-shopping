package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;

import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.cases.merchant.model.WorkspaceSnapshot;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import java.security.Principal;
import java.time.Clock;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.SmartLifecycle;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * 实时订单/备货状态推送 SSE 入口（基于 Redis RTopic 跨实例广播，无 Redis 时单实例本地分发）：
 * 支持 Spring SmartLifecycle 优雅停机、周期保活心跳、单用户并发连接数上限驱逐、
 * 分频道有界环形缓冲区与 Last-Event-ID 断线重放，以及商户成员实时撤权复验。
 */
@Slf4j
@RestController
@RequestMapping("/api/v1")
public class RealtimeEventEndpoint implements SmartLifecycle {

    private static final long DEFAULT_EMITTER_TIMEOUT_MS = 300_000L;
    private static final long DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000L;
    private static final int DEFAULT_MAX_CONNECTIONS_PER_USER = 5;
    private static final int DEFAULT_RING_BUFFER_PER_CHANNEL = 64;
    private static final int DEFAULT_MAX_BUFFERED_CHANNELS = 1024;
    private static final long DEFAULT_RING_BUFFER_TTL_MS = 300_000L;
    private static final long DEFAULT_MEMBERSHIP_RECHECK_TTL_MS = 5_000L;
    private static final int MAX_MEMBERSHIP_CACHE_ENTRIES = 4096;
    private static final String USER_CHANNEL_PREFIX = "user:";
    private static final String MERCHANT_CHANNEL_PREFIX = "merchant:";

    @Autowired(required = false)
    private ICampusRedisPort redisHub;

    @Autowired(required = false)
    private IWorkspaceQueryCase workspaceQuery;

    @Value("${campus.realtime.heartbeat-interval-ms:25000}")
    private volatile long heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS;

    @Value("${campus.realtime.max-connections-per-user:5}")
    private volatile int maxConnectionsPerUser = DEFAULT_MAX_CONNECTIONS_PER_USER;

    @Value("${campus.realtime.ring-buffer-per-channel:64}")
    private volatile int ringBufferPerChannel = DEFAULT_RING_BUFFER_PER_CHANNEL;

    @Value("${campus.realtime.max-buffered-channels:1024}")
    private volatile int maxBufferedChannels = DEFAULT_MAX_BUFFERED_CHANNELS;

    @Value("${campus.realtime.ring-buffer-ttl-ms:300000}")
    private volatile long ringBufferTtlMs = DEFAULT_RING_BUFFER_TTL_MS;

    @Value("${campus.realtime.membership-recheck-ttl-ms:5000}")
    private volatile long membershipRecheckTtlMs = DEFAULT_MEMBERSHIP_RECHECK_TTL_MS;

    private static final AtomicLong INSTANCE_SEQ = new AtomicLong();

    private final Clock clock;
    private final String heartbeatThreadName = "realtime-sse-heartbeat-" + INSTANCE_SEQ.incrementAndGet();
    private final Object lifecycleLock = new Object();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean accepting = new AtomicBoolean(false);
    private final AtomicBoolean stopped = new AtomicBoolean(false);
    private volatile ScheduledExecutorService heartbeatScheduler;
    private volatile AutoCloseable hubSubscription;

    private final Set<ClientConnection> activeConnections = ConcurrentHashMap.newKeySet();
    private final ConcurrentHashMap<String, Deque<ClientConnection>> userConnections = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, CopyOnWriteArraySet<ClientConnection>> channelSubscribers = new ConcurrentHashMap<>();

    private final AtomicLong eventIdGenerator = new AtomicLong(0L);
    private final Object bufferLock = new Object();
    private final Map<String, ArrayDeque<BufferedEvent>> channelBuffers = new LinkedHashMap<>(64, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, ArrayDeque<BufferedEvent>> eldest) {
            return size() > Math.max(1, maxBufferedChannels);
        }
    };

    private final Object membershipCacheLock = new Object();
    private final Map<String, MembershipCacheEntry> membershipCache = new LinkedHashMap<>(64, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, MembershipCacheEntry> eldest) {
            return size() > MAX_MEMBERSHIP_CACHE_ENTRIES;
        }
    };

    private final AtomicLong replayedEventCount = new AtomicLong();
    private final AtomicLong evictedConnectionCount = new AtomicLong();
    private final AtomicLong heartbeatCount = new AtomicLong();

    @Autowired
    public RealtimeEventEndpoint() {
        this.clock = Clock.systemUTC();
    }

    /** 便于测试注入受控依赖、时钟与限流/重放/心跳参数的装配构造器。 */
    public RealtimeEventEndpoint(
        ICampusRedisPort redisHub,
        IWorkspaceQueryCase workspaceQuery,
        Clock clock,
        long heartbeatIntervalMs,
        int maxConnectionsPerUser,
        int ringBufferPerChannel,
        int maxBufferedChannels,
        long ringBufferTtlMs,
        long membershipRecheckTtlMs
    ) {
        this.redisHub = redisHub;
        this.workspaceQuery = workspaceQuery;
        this.clock = clock == null ? Clock.systemUTC() : clock;
        this.heartbeatIntervalMs = Math.max(20L, heartbeatIntervalMs);
        this.maxConnectionsPerUser = Math.max(1, maxConnectionsPerUser);
        this.ringBufferPerChannel = Math.max(1, ringBufferPerChannel);
        this.maxBufferedChannels = Math.max(1, maxBufferedChannels);
        this.ringBufferTtlMs = Math.max(1_000L, ringBufferTtlMs);
        this.membershipRecheckTtlMs = Math.max(0L, membershipRecheckTtlMs);
        start();
    }

    @Override
    public void start() {
        synchronized (lifecycleLock) {
            if (running.get()) {
                ensureHubSubscribedLocked();
                return;
            }
            stopped.set(false);
            ensureHubSubscribedLocked();
            long interval = Math.max(20L, heartbeatIntervalMs);
            ScheduledExecutorService scheduler = this.heartbeatScheduler;
            if (scheduler == null || scheduler.isShutdown()) {
                scheduler = Executors.newSingleThreadScheduledExecutor(runnable -> {
                    Thread thread = new Thread(runnable, heartbeatThreadName);
                    thread.setDaemon(true);
                    return thread;
                });
                try {
                    scheduler.scheduleWithFixedDelay(this::sendHeartbeats, interval, interval, TimeUnit.MILLISECONDS);
                } catch (RuntimeException error) {
                    scheduler.shutdownNow();
                    throw error;
                }
                this.heartbeatScheduler = scheduler;
            }
            accepting.set(true);
            running.set(true);
        }
    }

    @Override
    public void stop() {
        synchronized (lifecycleLock) {
            accepting.set(false);
            stopped.set(true);
            ScheduledExecutorService scheduler = this.heartbeatScheduler;
            this.heartbeatScheduler = null;
            AutoCloseable subscription = this.hubSubscription;
            this.hubSubscription = null;
            if (!running.get() && scheduler == null && subscription == null && activeConnections.isEmpty()) {
                return;
            }
            try {
                if (subscription != null) {
                    try {
                        subscription.close();
                    } catch (Exception ignored) {}
                }
                if (scheduler != null) {
                    scheduler.shutdownNow();
                    try {
                        scheduler.awaitTermination(2L, TimeUnit.SECONDS);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                }
                for (ClientConnection conn : List.copyOf(activeConnections)) {
                    closeConnection(conn, true);
                }
                activeConnections.clear();
                userConnections.clear();
                channelSubscribers.clear();
            } finally {
                running.set(false);
            }
        }
    }

    @Override
    public void stop(Runnable callback) {
        stop();
        if (callback != null) callback.run();
    }

    @Override
    public boolean isRunning() {
        return running.get();
    }

    @Override
    public boolean isAutoStartup() {
        return true;
    }

    /** 优先于数据库与 Redis 销毁关闭 SSE 入口，确保连接与定时线程零泄漏。 */
    @Override
    public int getPhase() {
        return Integer.MAX_VALUE - 1000;
    }

    public boolean isAccepting() {
        return accepting.get();
    }

    public int activeConnectionCount() {
        return activeConnections.size();
    }

    public long replayedEventCount() {
        return replayedEventCount.get();
    }

    public long evictedConnectionCount() {
        return evictedConnectionCount.get();
    }

    public long heartbeatCount() {
        return heartbeatCount.get();
    }

    public String heartbeatThreadName() {
        return heartbeatThreadName;
    }

    public int bufferedChannelCount() {
        synchronized (bufferLock) {
            return channelBuffers.size();
        }
    }

    /** 兼容既有单参数调用方（不携带 Last-Event-ID 断线重放游标）。 */
    public SseEmitter stream(Principal principal) {
        return stream(principal, null, null);
    }

    @GetMapping(value = "/events/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter stream(
        Principal principal,
        @RequestHeader(value = "Last-Event-ID", required = false) String lastEventIdHeader,
        @RequestParam(value = "lastEventId", required = false) String lastEventIdParam
    ) {
        String userId = actor(principal);
        if (!ensureAccepting()) {
            SseEmitter rejected = createEmitter(0L);
            completeQuietly(rejected);
            return rejected;
        }
        Long sinceEventId = parseLastEventId(lastEventIdHeader, lastEventIdParam);
        // 每次建流强制现查有效商户成员权限，确保已撤权成员无法订阅或重放历史商户事件。
        Set<String> activeMerchants = refreshActiveMerchants(userId);
        Set<String> channels = ConcurrentHashMap.newKeySet();
        channels.add(USER_CHANNEL_PREFIX + userId);
        for (String merchantId : activeMerchants) {
            channels.add(MERCHANT_CHANNEL_PREFIX + merchantId);
        }

        SseEmitter emitter = createEmitter(DEFAULT_EMITTER_TIMEOUT_MS);
        ClientConnection conn = new ClientConnection(userId, emitter, channels);
        emitter.onCompletion(() -> closeConnection(conn, false));
        emitter.onTimeout(() -> closeConnection(conn, true));
        emitter.onError(error -> {
            log.debug("realtime_sse_client_error diagnostic={}", FailureDiagnostics.describe(error));
            closeConnection(conn, false);
        });

        List<ClientConnection> evicted = Collections.emptyList();
        synchronized (conn.sendLock) {
            // 在持有当前新连接 sendLock 期间完成注册、connected 握手与重放，保证不漏事件且不重复投递。
            if (!accepting.get()) {
                completeQuietly(emitter);
                return emitter;
            }
            evicted = registerConnection(conn);
            if (!accepting.get() || conn.closed.get()) {
                closeConnection(conn, true);
            } else if (!sendConnectedLocked(conn)) {
                closeConnection(conn, true);
            } else if (sinceEventId != null) {
                ReplaySnapshot snapshot = collectReplayEvents(channels, sinceEventId);
                conn.replayHighWaterMark = snapshot.maxEventId();
                for (BufferedEvent event : snapshot.events()) {
                    if (conn.closed.get()) break;
                    if (!conn.channels.contains(event.channelKey())) continue;
                    if (!sendBufferedEventLocked(conn, event)) {
                        closeConnection(conn, true);
                        break;
                    }
                    replayedEventCount.incrementAndGet();
                }
            }
        }
        for (ClientConnection old : evicted) {
            if (closeConnection(old, true)) {
                evictedConnectionCount.incrementAndGet();
            }
        }
        return emitter;
    }

    /** 便于测试替换受控 SseEmitter 替身以断言帧内容、心跳与停机终态。 */
    protected SseEmitter createEmitter(long timeoutMs) {
        return new SseEmitter(timeoutMs);
    }

    /** 显式失效指定用户的商户成员短期缓存。 */
    public void invalidateMembershipCache(String userId) {
        if (userId == null) return;
        synchronized (membershipCacheLock) {
            membershipCache.remove(userId);
        }
    }

    private boolean ensureAccepting() {
        if (stopped.get()) return false;
        if (!running.get() || (redisHub != null && hubSubscription == null)) {
            synchronized (lifecycleLock) {
                if (stopped.get()) return false;
                if (!running.get()) {
                    start();
                } else {
                    ensureHubSubscribedLocked();
                }
            }
        }
        return accepting.get();
    }

    private void ensureHubSubscribedLocked() {
        if (hubSubscription == null && redisHub != null) {
            hubSubscription = redisHub.subscribeRealtimeEvents(this::onHubEvent);
        }
    }

    private void onHubEvent(String channelKey, Map<String, Object> rawPayload) {
        if (channelKey == null || channelKey.isBlank() || rawPayload == null) return;
        Map<String, Object> safePayload = sanitizePayload(rawPayload);
        String eventName = String.valueOf(safePayload.getOrDefault("type", "event"));
        BufferedEvent event = recordAndBufferEvent(channelKey, eventName, safePayload);

        CopyOnWriteArraySet<ClientConnection> subscribers = channelSubscribers.get(channelKey);
        if (subscribers == null || subscribers.isEmpty()) return;

        boolean isMerchantChannel = channelKey.startsWith(MERCHANT_CHANNEL_PREFIX);
        String merchantId = isMerchantChannel ? channelKey.substring(MERCHANT_CHANNEL_PREFIX.length()) : null;

        for (ClientConnection conn : subscribers) {
            if (conn.closed.get()) continue;
            if (isMerchantChannel) {
                MembershipCheckResult check = verifyActiveMerchantMembership(conn, merchantId);
                if (check == MembershipCheckResult.REVOKED) {
                    revokeMerchantChannel(conn, channelKey);
                    continue;
                }
                if (check == MembershipCheckResult.ERROR) {
                    continue;
                }
            }
            boolean failed = false;
            synchronized (conn.sendLock) {
                if (conn.closed.get() || !conn.channels.contains(channelKey)) continue;
                if (event.id() <= conn.replayHighWaterMark) continue;
                failed = !sendBufferedEventLocked(conn, event);
            }
            if (failed) {
                closeConnection(conn, true);
            }
        }
    }

    private void sendHeartbeats() {
        if (!accepting.get()) return;
        for (ClientConnection conn : List.copyOf(activeConnections)) {
            if (!accepting.get() || Thread.currentThread().isInterrupted()) break;
            if (conn.closed.get()) continue;
            try {
                // 周期心跳顺带清理已过期且被撤权的商户频道订阅。
                pruneRevokedMerchantChannels(conn);
                boolean failed;
                synchronized (conn.sendLock) {
                    if (conn.closed.get()) continue;
                    try {
                        conn.emitter.send(SseEmitter.event().comment("keep-alive"));
                        heartbeatCount.incrementAndGet();
                        failed = false;
                    } catch (Exception error) {
                        log.debug("realtime_sse_heartbeat_failed diagnostic={}", FailureDiagnostics.describe(error));
                        failed = true;
                    }
                }
                if (failed) {
                    closeConnection(conn, true);
                }
            } catch (RuntimeException unexpected) {
                // 捕获单连接意外异常，防止 ScheduledExecutorService 静默终止后续全部心跳调度。
                log.warn("realtime_sse_heartbeat_loop_error diagnostic={}", FailureDiagnostics.describe(unexpected));
            }
        }
    }

    private void pruneRevokedMerchantChannels(ClientConnection conn) {
        if (workspaceQuery == null) return;
        List<String> merchantChannels = null;
        for (String channel : conn.channels) {
            if (channel.startsWith(MERCHANT_CHANNEL_PREFIX)) {
                if (merchantChannels == null) merchantChannels = new ArrayList<>();
                merchantChannels.add(channel);
            }
        }
        if (merchantChannels == null) return;
        for (String channel : merchantChannels) {
            String merchantId = channel.substring(MERCHANT_CHANNEL_PREFIX.length());
            if (verifyActiveMerchantMembership(conn, merchantId) == MembershipCheckResult.REVOKED) {
                revokeMerchantChannel(conn, channel);
            }
        }
    }

    private MembershipCheckResult verifyActiveMerchantMembership(ClientConnection conn, String merchantId) {
        if (workspaceQuery == null || merchantId == null || merchantId.isBlank()) {
            return MembershipCheckResult.REVOKED;
        }
        long now = clock.millis();
        long ttl = Math.max(0L, membershipRecheckTtlMs);
        if (ttl > 0L) {
            MembershipCacheEntry cached;
            synchronized (membershipCacheLock) {
                cached = membershipCache.get(conn.userId);
            }
            if (cached != null) {
                long elapsed = now - cached.checkedAtMillis();
                if (elapsed >= 0L && elapsed < ttl) {
                    return cached.activeMerchantIds().contains(merchantId) ? MembershipCheckResult.ACTIVE : MembershipCheckResult.REVOKED;
                }
            }
        }
        Set<String> fresh = queryActiveMerchants(conn.userId);
        if (fresh == null) {
            return MembershipCheckResult.ERROR;
        }
        return fresh.contains(merchantId) ? MembershipCheckResult.ACTIVE : MembershipCheckResult.REVOKED;
    }

    private Set<String> refreshActiveMerchants(String userId) {
        Set<String> active = queryActiveMerchants(userId);
        return active == null ? Set.of() : active;
    }

    /** 返回当前有效商户集合；查询异常时返回 null 以便调用方失败关闭但不破坏缓存状态。 */
    private Set<String> queryActiveMerchants(String userId) {
        Set<String> active = new HashSet<>();
        if (workspaceQuery != null) {
            try {
                WorkspaceSnapshot ws = workspaceQuery.workspace(userId);
                if (ws != null && ws.memberships() != null) {
                    ws.memberships()
                        .stream()
                        .filter(m -> m != null && "ACTIVE".equals(m.status()) && m.merchantId() != null && !m.merchantId().isBlank())
                        .forEach(m -> active.add(m.merchantId()));
                }
            } catch (RuntimeException error) {
                // 成员状态查询故障时失败关闭，不向未确认有效成员推送商户频道事件。
                log.debug("realtime_sse_membership_check_failed diagnostic={}", FailureDiagnostics.describe(error));
                return null;
            }
        }
        Set<String> snapshot = Set.copyOf(active);
        synchronized (membershipCacheLock) {
            membershipCache.put(userId, new MembershipCacheEntry(snapshot, clock.millis()));
        }
        return snapshot;
    }

    private void revokeMerchantChannel(ClientConnection conn, String channelKey) {
        conn.channels.remove(channelKey);
        channelSubscribers.computeIfPresent(channelKey, (k, set) -> {
            set.remove(conn);
            return set.isEmpty() ? null : set;
        });
    }

    private List<ClientConnection> registerConnection(ClientConnection conn) {
        int cap = Math.max(1, maxConnectionsPerUser);
        List<ClientConnection> evicted = new ArrayList<>();
        // 先在桶锁内原子登记频道订阅，再纳入活跃表与单用户队列，杜绝并发关闭/驱逐导致的漏订或僵尸订阅残留。
        for (String channel : conn.channels) {
            channelSubscribers.compute(channel, (k, set) -> {
                if (conn.closed.get()) return set;
                CopyOnWriteArraySet<ClientConnection> target = set == null ? new CopyOnWriteArraySet<>() : set;
                target.add(conn);
                return target;
            });
        }
        if (conn.closed.get()) {
            removeFromRegistries(conn);
            return evicted;
        }
        activeConnections.add(conn);
        userConnections.compute(conn.userId, (uid, deque) -> {
            if (conn.closed.get()) return deque;
            Deque<ClientConnection> target = deque == null ? new ArrayDeque<>() : deque;
            while (target.size() >= cap) {
                ClientConnection oldest = target.pollFirst();
                if (oldest != null) {
                    evicted.add(oldest);
                }
            }
            target.addLast(conn);
            return target;
        });
        if (conn.closed.get()) {
            removeFromRegistries(conn);
        }
        return evicted;
    }

    private boolean closeConnection(ClientConnection conn, boolean completeEmitter) {
        if (!conn.closed.compareAndSet(false, true)) return false;
        removeFromRegistries(conn);
        if (completeEmitter) {
            synchronized (conn.sendLock) {
                completeQuietly(conn.emitter);
            }
        }
        return true;
    }

    private void removeFromRegistries(ClientConnection conn) {
        activeConnections.remove(conn);
        userConnections.computeIfPresent(conn.userId, (uid, deque) -> {
            deque.remove(conn);
            return deque.isEmpty() ? null : deque;
        });
        for (String channel : List.copyOf(conn.channels)) {
            channelSubscribers.computeIfPresent(channel, (k, set) -> {
                set.remove(conn);
                return set.isEmpty() ? null : set;
            });
        }
    }

    private boolean sendConnectedLocked(ClientConnection conn) {
        try {
            conn.emitter.send(
                SseEmitter.event()
                    .name("connected")
                    .data(Map.of("userId", conn.userId, "connectedAt", clock.instant().toString()))
            );
            return true;
        } catch (Exception error) {
            log.debug("realtime_sse_connected_send_failed diagnostic={}", FailureDiagnostics.describe(error));
            return false;
        }
    }

    private boolean sendBufferedEventLocked(ClientConnection conn, BufferedEvent event) {
        try {
            conn.emitter.send(SseEmitter.event().id(String.valueOf(event.id())).name(event.eventName()).data(event.payload()));
            return true;
        } catch (Exception error) {
            log.debug("realtime_sse_event_send_failed diagnostic={}", FailureDiagnostics.describe(error));
            return false;
        }
    }

    private BufferedEvent recordAndBufferEvent(String channelKey, String eventName, Map<String, Object> safePayload) {
        int perChannelCap = Math.max(1, ringBufferPerChannel);
        int channelCap = Math.max(1, maxBufferedChannels);
        long ttlMs = Math.max(1_000L, ringBufferTtlMs);
        synchronized (bufferLock) {
            // 在 bufferLock 内原子分配单调 eventId 并入队，保证重放高水位与实时推送严格可线性化。
            long eventId = eventIdGenerator.incrementAndGet();
            long now = clock.millis();
            BufferedEvent event = new BufferedEvent(eventId, channelKey, eventName, safePayload, now);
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

    private ReplaySnapshot collectReplayEvents(Set<String> authorizedChannels, long sinceEventId) {
        long now = clock.millis();
        long ttlMs = Math.max(1_000L, ringBufferTtlMs);
        List<BufferedEvent> replay = new ArrayList<>();
        long maxEventId;
        synchronized (bufferLock) {
            maxEventId = eventIdGenerator.get();
            for (String channel : authorizedChannels) {
                ArrayDeque<BufferedEvent> deque = channelBuffers.get(channel);
                if (deque == null) continue;
                pruneExpiredLocked(deque, now, ttlMs);
                if (deque.isEmpty()) {
                    channelBuffers.remove(channel);
                    continue;
                }
                for (BufferedEvent event : deque) {
                    if (event.id() > sinceEventId) {
                        replay.add(event);
                    }
                }
            }
        }
        replay.sort(Comparator.comparingLong(BufferedEvent::id));
        return new ReplaySnapshot(maxEventId, replay);
    }

    private static void pruneExpiredLocked(ArrayDeque<BufferedEvent> deque, long nowMs, long ttlMs) {
        while (!deque.isEmpty() && nowMs - deque.peekFirst().timestampMs() >= ttlMs) {
            deque.pollFirst();
        }
    }

    /** 过滤敏感凭据键并构造允许空值的不可变快照，禁止缓存或重放令牌/密钥。 */
    private static Map<String, Object> sanitizePayload(Map<String, Object> source) {
        return sanitizeMap(source, 0);
    }

    private static Map<String, Object> sanitizeMap(Map<?, ?> source, int depth) {
        if (source == null || source.isEmpty() || depth > 4) return Map.of();
        Map<String, Object> copy = new LinkedHashMap<>(source.size());
        source.forEach((rawKey, value) -> {
            if (rawKey == null) return;
            String key = rawKey.toString();
            if (isSensitiveKey(key)) return;
            copy.put(key, sanitizeValue(value, depth + 1));
        });
        return Collections.unmodifiableMap(copy);
    }

    private static Object sanitizeValue(Object value, int depth) {
        if (value == null || depth > 4) return value;
        if (value instanceof Map<?, ?> nested) {
            return sanitizeMap(nested, depth);
        }
        if (value instanceof List<?> list) {
            List<Object> copied = new ArrayList<>(list.size());
            for (Object item : list) {
                copied.add(sanitizeValue(item, depth + 1));
            }
            return Collections.unmodifiableList(copied);
        }
        return value;
    }

    private static boolean isSensitiveKey(String key) {
        String lower = key.toLowerCase(Locale.ROOT);
        return (
            lower.contains("secret") ||
            lower.contains("password") ||
            lower.contains("token") ||
            lower.contains("credential") ||
            lower.contains("authorization") ||
            lower.contains("cookie") ||
            lower.equals("pincode") ||
            lower.equals("pin_code")
        );
    }

    private static Long parseLastEventId(String header, String param) {
        String raw = header != null && !header.isBlank() ? header : param;
        if (raw == null || raw.isBlank()) return null;
        try {
            long parsed = Long.parseLong(raw.trim());
            return parsed >= 0L ? parsed : null;
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    private static void completeQuietly(SseEmitter emitter) {
        try {
            emitter.complete();
        } catch (RuntimeException ignored) {}
    }

    private enum MembershipCheckResult {
        ACTIVE,
        REVOKED,
        ERROR,
    }

    private record BufferedEvent(long id, String channelKey, String eventName, Map<String, Object> payload, long timestampMs) {}

    private record ReplaySnapshot(long maxEventId, List<BufferedEvent> events) {}

    private record MembershipCacheEntry(Set<String> activeMerchantIds, long checkedAtMillis) {}

    private static final class ClientConnection {

        final String userId;
        final SseEmitter emitter;
        final Set<String> channels;
        final Object sendLock = new Object();
        final AtomicBoolean closed = new AtomicBoolean(false);
        long replayHighWaterMark = 0L;

        ClientConnection(String userId, SseEmitter emitter, Set<String> channels) {
            this.userId = userId;
            this.emitter = emitter;
            this.channels = channels;
        }
    }
}
