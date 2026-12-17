package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;

import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.trigger.http.RealtimeSubscriptionRegistry.ClientConnection;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import java.nio.charset.StandardCharsets;
import java.security.Principal;
import java.time.Clock;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.SmartLifecycle;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/** 实时事件 Signal-Only SSE 端点（ADR-04）：仅推送固定 5 字段信号帧，带游标重连直接下发抖动 resync.required。 */
@Slf4j
@RestController
@RequestMapping("/api/v1")
public class RealtimeEventEndpoint implements SmartLifecycle, DisposableBean {

    private static final long EMITTER_TIMEOUT_MS = 300_000L;
    private static final long DEFAULT_HEARTBEAT_MS = 25_000L;
    private static final long DEFAULT_RETRY_MS = 3_000L;
    private static final int RESYNC_JITTER_MS = 500;
    private static final int MAX_TOKEN_LEN = 64;
    private static final MediaType TEXT_PLAIN_UTF8 = new MediaType(MediaType.TEXT_PLAIN, StandardCharsets.UTF_8);
    private static final ObjectMapper FALLBACK_MAPPER = new ObjectMapper();
    private static final AtomicLong INSTANCE_SEQ = new AtomicLong();

    @Autowired(required = false)
    private ICampusRedisPort redisHub;

    @Autowired(required = false)
    private IWorkspaceQueryCase workspaceQuery;

    @Autowired(required = false)
    private ObjectMapper objectMapper;

    @Value("${campus.realtime.heartbeat-interval-ms:25000}")
    private volatile long heartbeatIntervalMs = DEFAULT_HEARTBEAT_MS;

    @Value("${campus.realtime.max-connections-per-user:5}")
    private volatile int maxConnectionsPerUser = RealtimeSubscriptionRegistry.DEFAULT_MAX_PER_USER;

    @Value("${campus.realtime.max-global-connections:1024}")
    private volatile int maxGlobalConnections = RealtimeSubscriptionRegistry.DEFAULT_MAX_GLOBAL;

    @Value("${campus.realtime.membership-recheck-ttl-ms:5000}")
    private volatile long membershipRecheckTtlMs = RealtimeSubscriptionRegistry.DEFAULT_AUTH_TTL_MS;

    @Value("${campus.realtime.retry-ms:3000}")
    private volatile long retryMs = DEFAULT_RETRY_MS;

    @Value("${campus.realtime.send-timeout-ms:2000}")
    private volatile long sendTimeoutMs = 2_000L;

    private final long instanceSeq = INSTANCE_SEQ.incrementAndGet();
    private final String heartbeatThreadName = "campus-realtime-sse-heartbeat-" + instanceSeq;
    private final String fanoutThreadPrefix = "campus-realtime-sse-fanout-" + instanceSeq + "-";
    private final Clock clock;
    private final RealtimeSubscriptionRegistry registry;
    private final Object lifecycleLock = new Object();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean accepting = new AtomicBoolean(false);
    private final AtomicBoolean stopped = new AtomicBoolean(false);
    private final AtomicLong eventSeq = new AtomicLong();
    private final AtomicLong heartbeatCount = new AtomicLong();
    private final AtomicLong failedEvictions = new AtomicLong();
    private final AtomicLong fanoutThreadSeq = new AtomicLong();
    private volatile AutoCloseable hubSubscription;
    private volatile ScheduledExecutorService heartbeatExecutor;
    private volatile ExecutorService fanoutExecutor;

    @Autowired
    public RealtimeEventEndpoint() {
        this(Clock.systemUTC());
    }

    private RealtimeEventEndpoint(Clock clock) {
        this.clock = clock == null ? Clock.systemUTC() : clock;
        this.registry = new RealtimeSubscriptionRegistry(
            this.clock,
            () -> workspaceQuery,
            () -> maxConnectionsPerUser,
            () -> maxGlobalConnections,
            () -> membershipRecheckTtlMs
        );
    }

    public RealtimeEventEndpoint(ICampusRedisPort hub, IWorkspaceQueryCase ws, Clock clock, long heartbeatMs, int perUser, int global, long authTtlMs) {
        this(hub, ws, clock, heartbeatMs, perUser, global, authTtlMs, 2_000L);
    }

    public RealtimeEventEndpoint(
        ICampusRedisPort hub,
        IWorkspaceQueryCase ws,
        Clock clock,
        long heartbeatMs,
        int perUser,
        int global,
        long authTtlMs,
        long sendTimeoutMs
    ) {
        this(clock);
        this.redisHub = hub;
        this.workspaceQuery = ws;
        this.heartbeatIntervalMs = Math.max(20L, heartbeatMs);
        this.maxConnectionsPerUser = Math.max(1, perUser);
        this.maxGlobalConnections = Math.max(1, global);
        this.membershipRecheckTtlMs = Math.max(0L, authTtlMs);
        this.sendTimeoutMs = Math.max(50L, sendTimeoutMs);
        start();
    }

    @Override
    public void start() {
        synchronized (lifecycleLock) {
            if (running.get()) return;
            stopped.set(false);
            if (redisHub != null && hubSubscription == null) hubSubscription = redisHub.subscribeRealtimeEvents(this::onHubEvent);
            long interval = Math.max(20L, heartbeatIntervalMs);
            ScheduledExecutorService exec = Executors.newSingleThreadScheduledExecutor(r -> {
                Thread t = new Thread(r, heartbeatThreadName);
                t.setDaemon(true);
                return t;
            });
            ThreadPoolExecutor fanout = new ThreadPoolExecutor(
                2,
                4,
                30L,
                TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(256),
                r -> {
                    Thread t = new Thread(r, fanoutThreadPrefix + fanoutThreadSeq.incrementAndGet());
                    t.setDaemon(true);
                    return t;
                },
                new ThreadPoolExecutor.AbortPolicy()
            );
            fanout.allowCoreThreadTimeOut(true);
            exec.scheduleWithFixedDelay(this::sendHeartbeats, interval, interval, TimeUnit.MILLISECONDS);
            heartbeatExecutor = exec;
            fanoutExecutor = fanout;
            running.set(true);
            accepting.set(true);
        }
    }

    @Override
    public void stop() {
        AutoCloseable sub;
        ScheduledExecutorService exec;
        ExecutorService fanout;
        synchronized (lifecycleLock) {
            stopped.set(true);
            accepting.set(false);
            running.set(false);
            sub = hubSubscription;
            hubSubscription = null;
            exec = heartbeatExecutor;
            heartbeatExecutor = null;
            fanout = fanoutExecutor;
            fanoutExecutor = null;
        }
        if (sub != null) {
            try {
                sub.close();
            } catch (Exception ignored) {}
        }
        shutdownExecutor(exec);
        shutdownExecutor(fanout);
        for (ClientConnection conn : registry.drainAll()) completeConnection(conn);
    }

    private static void shutdownExecutor(ExecutorService executor) {
        if (executor == null) return;
        executor.shutdownNow();
        try {
            executor.awaitTermination(2, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    @Override
    public void stop(Runnable callback) {
        stop();
        if (callback != null) callback.run();
    }

    @Override
    @PreDestroy
    public void destroy() {
        stop();
    }

    @Override
    public boolean isRunning() {
        return running.get();
    }

    @Override
    public boolean isAutoStartup() {
        return true;
    }

    @Override
    public int getPhase() {
        return Integer.MAX_VALUE - 100;
    }

    public boolean isAccepting() {
        return accepting.get();
    }

    public int activeConnectionCount() {
        return registry.activeConnectionCount();
    }

    public long evictedConnectionCount() {
        return registry.evictedConnectionCount();
    }

    public long rejectedConnectionCount() {
        return registry.rejectedConnectionCount();
    }

    public long failedEvictionCount() {
        return failedEvictions.get();
    }

    public long heartbeatCount() {
        return heartbeatCount.get();
    }

    public String heartbeatThreadName() {
        return heartbeatThreadName;
    }

    public void invalidateMembershipCache(String userId) {
        registry.invalidateMembershipCache(userId);
    }

    public SseEmitter stream(Principal principal) {
        return stream(principal, null, null);
    }

    @GetMapping(value = "/events/stream", produces = { MediaType.TEXT_EVENT_STREAM_VALUE, MediaType.APPLICATION_JSON_VALUE })
    public SseEmitter stream(
        Principal principal,
        @RequestHeader(value = "Last-Event-ID", required = false) String lastEventIdHeader,
        @RequestParam(value = "lastEventId", required = false) String lastEventIdParam
    ) {
        String userId = actor(principal);
        if (!ensureAccepting()) {
            registry.recordRejection();
            throw AppException.rateLimited(ResponseCode.SERVICE_UNAVAILABLE, 5L);
        }
        boolean hasResumeCursor = (lastEventIdHeader != null && !lastEventIdHeader.isBlank()) || (lastEventIdParam != null && !lastEventIdParam.isBlank());
        SseEmitter emitter = createEmitter(EMITTER_TIMEOUT_MS);
        ClientConnection conn = registry.createConnection(userId, emitter);
        emitter.onCompletion(() -> closeConnection(conn, false));
        emitter.onTimeout(() -> closeConnection(conn, true));
        emitter.onError(err -> closeConnection(conn, false));

        var outcome = registry.register(conn, accepting::get);
        for (ClientConnection evicted : outcome.evicted()) completeConnection(evicted);
        if (!outcome.accepted()) {
            throw AppException.rateLimited(ResponseCode.AUTH_RATE_LIMITED, 5L);
        }
        boolean failed = false;
        conn.sendLock.lock();
        try {
            if (!conn.closed.get()) {
                long baseRetry = Math.max(500L, retryMs);
                sendSignalLocked(conn, "connected", "USER", userId, baseRetry, clock.instant());
                if (hasResumeCursor) {
                    long jittered = baseRetry + ThreadLocalRandom.current().nextInt(RESYNC_JITTER_MS + 1);
                    sendSignalLocked(conn, "resync.required", "SESSION", userId, jittered, clock.instant());
                }
            }
        } catch (Exception error) {
            failed = true;
        } finally {
            conn.sendLock.unlock();
        }
        if (failed) {
            failedEvictions.incrementAndGet();
            closeConnection(conn, true);
        }
        return emitter;
    }

    protected SseEmitter createEmitter(long timeoutMs) {
        return new SseEmitter(timeoutMs);
    }

    private boolean ensureAccepting() {
        if (stopped.get()) return false;
        if (!running.get() || (redisHub != null && hubSubscription == null)) {
            synchronized (lifecycleLock) {
                if (stopped.get()) return false;
                if (!running.get()) start();
                else if (redisHub != null && hubSubscription == null) hubSubscription = redisHub.subscribeRealtimeEvents(this::onHubEvent);
            }
        }
        return accepting.get();
    }

    private void onHubEvent(String channelKey, Map<String, Object> rawPayload) {
        if (!accepting.get() || rawPayload == null) return;
        String eventType = sanitizeToken(rawPayload.get("type"), "event");
        List<ClientConnection> targets = registry.resolveAuthorizedSubscribers(channelKey, eventType);
        if (targets.isEmpty()) return;
        String[] entity = extractEntity(rawPayload);
        Instant at = parseOccurredAt(rawPayload.get("occurredAt"));
        String eventId = nextEventId();
        String json = serializeSignalJson(eventId, eventType, entity[0], entity[1], at);
        deliverAsyncBounded(targets, conn -> conn.emitter.send(SseEmitter.event().id(eventId).name(eventType).data(json, TEXT_PLAIN_UTF8)));
    }

    private void sendHeartbeats() {
        if (!accepting.get()) return;
        List<ClientConnection> snapshot = registry.snapshotActiveConnections();
        registry.pruneRevokedChannels(snapshot, accepting::get);
        deliverAsyncBounded(snapshot, conn -> {
            conn.emitter.send(SseEmitter.event().comment("keep-alive"));
            heartbeatCount.incrementAndGet();
        });
    }

    /** 每连接有界 FIFO 邮箱 + 独立有界线程池单飞排空 + 超时看门狗驱逐，保证单连接严格保序且慢客户端绝不拖垮线程池。 */
    private void deliverAsyncBounded(List<ClientConnection> targets, CheckedSend sendAction) {
        if (fanoutExecutor == null || fanoutExecutor.isShutdown()) return;
        for (ClientConnection conn : targets) {
            if (!accepting.get() || conn.closed.get()) continue;
            if (!conn.outboundQueue.offer(sendAction)) {
                conn.outboundQueue.clear();
                if (closeConnection(conn, true)) failedEvictions.incrementAndGet();
                continue;
            }
            scheduleDrain(conn);
        }
    }

    private void scheduleDrain(ClientConnection conn) {
        ExecutorService fanout = fanoutExecutor;
        ScheduledExecutorService watchdog = heartbeatExecutor;
        if (fanout == null || fanout.isShutdown() || !accepting.get() || conn.closed.get()) {
            conn.outboundQueue.clear();
            return;
        }
        if (!conn.draining.compareAndSet(false, true)) return;
        CheckedSend action = conn.outboundQueue.poll();
        if (action == null) {
            conn.draining.set(false);
            if (!conn.outboundQueue.isEmpty() && accepting.get() && !conn.closed.get()) scheduleDrain(conn);
            return;
        }
        long timeoutMs = Math.max(50L, sendTimeoutMs);
        AtomicBoolean sendDone = new AtomicBoolean(false);
        AtomicReference<ScheduledFuture<?>> wdRef = new AtomicReference<>();
        try {
            Future<?> task = fanout.submit(() -> {
                boolean locked = false;
                boolean failed = false;
                try {
                    locked = conn.sendLock.tryLock(timeoutMs, TimeUnit.MILLISECONDS);
                    if (!locked) {
                        failed = true;
                    } else if (!conn.closed.get() && accepting.get()) {
                        action.send(conn);
                    }
                } catch (Exception error) {
                    failed = true;
                    log.debug("realtime_sse_send_failed diagnostic={}", FailureDiagnostics.describe(error));
                } finally {
                    sendDone.set(true);
                    ScheduledFuture<?> wd = wdRef.getAndSet(null);
                    if (wd != null) wd.cancel(false);
                    if (locked) conn.sendLock.unlock();
                }
                if (failed || conn.closed.get() || !accepting.get()) {
                    conn.outboundQueue.clear();
                    conn.draining.set(false);
                    if (failed && closeConnection(conn, true)) failedEvictions.incrementAndGet();
                } else {
                    conn.draining.set(false);
                    if (!conn.outboundQueue.isEmpty() && accepting.get() && !conn.closed.get()) scheduleDrain(conn);
                }
            });
            if (watchdog != null && !watchdog.isShutdown()) {
                try {
                    ScheduledFuture<?> wd = watchdog.schedule(
                        () -> {
                            if (!sendDone.get() && !task.isDone()) {
                                task.cancel(true);
                                conn.outboundQueue.clear();
                                if (closeConnection(conn, true)) failedEvictions.incrementAndGet();
                            }
                        },
                        timeoutMs,
                        TimeUnit.MILLISECONDS
                    );
                    wdRef.set(wd);
                    if (sendDone.get() && wdRef.compareAndSet(wd, null)) wd.cancel(false);
                } catch (RejectedExecutionException ignored) {}
            }
        } catch (RejectedExecutionException saturated) {
            conn.outboundQueue.clear();
            conn.draining.set(false);
            if (closeConnection(conn, true)) failedEvictions.incrementAndGet();
        }
    }

    @FunctionalInterface
    interface CheckedSend {
        void send(ClientConnection conn) throws Exception;
    }

    private void sendSignalLocked(ClientConnection conn, String eventType, String entityType, String entityId, long retryDelayMs, Instant at) throws Exception {
        String eventId = nextEventId();
        String json = serializeSignalJson(eventId, eventType, entityType, entityId, at);
        conn.emitter.send(SseEmitter.event().reconnectTime(retryDelayMs).id(eventId).name(eventType).data(json, TEXT_PLAIN_UTF8));
    }

    void sendErrorAndComplete(ClientConnection conn, ResponseCode code) {
        if (conn == null || conn.closed.get()) return;
        ResponseCode effective = code == null ? ResponseCode.UN_ERROR : code;
        boolean locked = false;
        try {
            locked = conn.sendLock.tryLock(50, TimeUnit.MILLISECONDS);
            if (locked && !conn.closed.get()) {
                Map<String, Object> err = new LinkedHashMap<>(3);
                err.put("code", effective.getCode());
                err.put("info", effective.getInfo());
                err.put("traceId", TraceIds.current());
                String json = (objectMapper != null ? objectMapper : FALLBACK_MAPPER).writeValueAsString(err);
                conn.emitter.send(SseEmitter.event().name("error").data(json, TEXT_PLAIN_UTF8));
            }
        } catch (Exception ignored) {
        } finally {
            if (locked) conn.sendLock.unlock();
            closeConnection(conn, true);
        }
    }

    private boolean closeConnection(ClientConnection conn, boolean completeEmitter) {
        if (registry.unregister(conn)) {
            if (completeEmitter) completeConnection(conn);
            return true;
        }
        return false;
    }

    private void completeConnection(ClientConnection conn) {
        if (!conn.emitterCompleted.compareAndSet(false, true)) return;
        boolean locked = false;
        try {
            locked = conn.sendLock.tryLock(50, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        try {
            conn.emitter.complete();
        } catch (Exception ignored) {
        } finally {
            if (locked) conn.sendLock.unlock();
        }
    }

    private String nextEventId() {
        return clock.millis() + "-" + eventSeq.incrementAndGet();
    }

    private Instant parseOccurredAt(Object raw) {
        if (raw instanceof String s && !s.isBlank()) {
            try {
                return Instant.parse(s.strip());
            } catch (RuntimeException ignored) {}
        }
        return clock.instant();
    }

    private String serializeSignalJson(String eventId, String eventType, String entityType, String entityId, Instant at) {
        Map<String, String> frame = new LinkedHashMap<>(5);
        frame.put("eventId", sanitizeToken(eventId, "0"));
        frame.put("eventType", sanitizeToken(eventType, "event"));
        frame.put("entityType", sanitizeToken(entityType, "SIGNAL"));
        frame.put("entityId", sanitizeId(entityId));
        frame.put("occurredAt", (at == null ? clock.instant() : at).toString());
        try {
            return (objectMapper != null ? objectMapper : FALLBACK_MAPPER).writeValueAsString(frame);
        } catch (Exception error) {
            return (
                "{\"eventId\":\"" +
                frame.get("eventId") +
                "\",\"eventType\":\"" +
                frame.get("eventType") +
                "\",\"entityType\":\"SIGNAL\",\"entityId\":\"\",\"occurredAt\":\"" +
                frame.get("occurredAt") +
                "\"}"
            );
        }
    }

    private static String[] extractEntity(Map<String, Object> raw) {
        if (raw.get("orderId") instanceof String s && !s.isBlank()) return new String[] { "ORDER", sanitizeId(s) };
        if (raw.get("afterSaleId") instanceof String s && !s.isBlank()) return new String[] { "AFTERSALE", sanitizeId(s) };
        if (raw.get("productId") instanceof String s && !s.isBlank()) return new String[] { "PRODUCT", sanitizeId(s) };
        if (raw.get("documentId") instanceof String s && !s.isBlank()) return new String[] { "KNOWLEDGE", sanitizeId(s) };
        if (raw.get("entityType") instanceof String t && !t.isBlank() && raw.get("entityId") instanceof String i && !i.isBlank()) {
            return new String[] { sanitizeToken(t, "SIGNAL"), sanitizeId(i) };
        }
        if (raw.get("merchantId") instanceof String s && !s.isBlank()) return new String[] { "MERCHANT", sanitizeId(s) };
        return new String[] { "SIGNAL", "" };
    }

    static String sanitizeToken(Object raw, String fallback) {
        if (raw == null) return fallback;
        String text = String.valueOf(raw);
        StringBuilder sb = new StringBuilder(Math.min(text.length(), MAX_TOKEN_LEN));
        for (int i = 0; i < text.length() && sb.length() < MAX_TOKEN_LEN; i++) {
            char ch = text.charAt(i);
            if (ch < 0x20 || (ch >= 0x7f && ch <= 0x9f) || ch == '\u2028' || ch == '\u2029') break;
            if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-' || ch == '.') sb.append(ch);
        }
        return sb.isEmpty() ? fallback : sb.toString();
    }

    private static String sanitizeId(Object raw) {
        if (raw == null) return "";
        String text = String.valueOf(raw).strip();
        StringBuilder sb = new StringBuilder(Math.min(text.length(), MAX_TOKEN_LEN));
        for (int i = 0; i < text.length() && sb.length() < MAX_TOKEN_LEN; i++) {
            char ch = text.charAt(i);
            if (ch < 0x20 || (ch >= 0x7f && ch <= 0x9f) || ch == '\u2028' || ch == '\u2029') break;
            sb.append(ch);
        }
        return sb.toString();
    }
}
