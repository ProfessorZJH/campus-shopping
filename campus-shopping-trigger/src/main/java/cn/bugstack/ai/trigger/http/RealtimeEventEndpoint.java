package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;

import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.trigger.http.RealtimeSubscriptionRegistry.ClientConnection;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import java.security.Principal;
import java.time.Clock;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.DisposableBean;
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
 * 实时订单/备货与平台事件 SSE 入口协调器（基于 Redis RTopic 跨实例广播，无 Redis 时单实例本地分发）：
 * 仅负责 HTTP 订阅入口与 Spring SmartLifecycle / DisposableBean 生命周期编排；
 * 活跃订阅限流、租户与商户业务级 RBAC 权限复验及重放缓冲委托给 {@link RealtimeSubscriptionRegistry}，
 * SSE 线格式安全编码、核销字段脱敏、有界序列化与慢客户端隔离扇出委托给 {@link RealtimeEventFrameWriter}。
 */
@Slf4j
@RestController
@RequestMapping("/api/v1")
public class RealtimeEventEndpoint implements SmartLifecycle, DisposableBean {

    private static final long DEFAULT_EMITTER_TIMEOUT_MS = 300_000L;
    private static final long DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000L;
    private static final AtomicLong INSTANCE_SEQ = new AtomicLong();

    @Autowired(required = false)
    private ICampusRedisPort redisHub;

    @Autowired(required = false)
    private IWorkspaceQueryCase workspaceQuery;

    @Autowired(required = false)
    private ObjectMapper objectMapper;

    @Value("${campus.realtime.heartbeat-interval-ms:25000}")
    private volatile long heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS;

    @Value("${campus.realtime.max-connections-per-user:5}")
    private volatile int maxConnectionsPerUser = RealtimeSubscriptionRegistry.DEFAULT_MAX_CONNECTIONS_PER_USER;

    @Value("${campus.realtime.max-global-connections:1024}")
    private volatile int maxGlobalConnections = RealtimeSubscriptionRegistry.DEFAULT_MAX_GLOBAL_CONNECTIONS;

    @Value("${campus.realtime.ring-buffer-per-channel:64}")
    private volatile int ringBufferPerChannel = RealtimeSubscriptionRegistry.DEFAULT_RING_BUFFER_PER_CHANNEL;

    @Value("${campus.realtime.max-buffered-channels:1024}")
    private volatile int maxBufferedChannels = RealtimeSubscriptionRegistry.DEFAULT_MAX_BUFFERED_CHANNELS;

    @Value("${campus.realtime.ring-buffer-ttl-ms:300000}")
    private volatile long ringBufferTtlMs = RealtimeSubscriptionRegistry.DEFAULT_RING_BUFFER_TTL_MS;

    @Value("${campus.realtime.membership-recheck-ttl-ms:5000}")
    private volatile long membershipRecheckTtlMs = RealtimeSubscriptionRegistry.DEFAULT_MEMBERSHIP_RECHECK_TTL_MS;

    @Value("${campus.realtime.max-payload-bytes:65536}")
    private volatile int maxPayloadBytes = RealtimeEventFrameWriter.DEFAULT_MAX_PAYLOAD_BYTES;

    @Value("${campus.realtime.send-timeout-ms:2000}")
    private volatile long sendTimeoutMs = RealtimeEventFrameWriter.DEFAULT_SEND_TIMEOUT_MS;

    @Value("${campus.realtime.retry-ms:3000}")
    private volatile long retryMs = RealtimeEventFrameWriter.DEFAULT_RETRY_MS;

    private final long instanceSeq = INSTANCE_SEQ.incrementAndGet();
    private final Clock clock;
    private final RealtimeSubscriptionRegistry registry;
    private final RealtimeEventFrameWriter frameWriter;

    private final Object lifecycleLock = new Object();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean accepting = new AtomicBoolean(false);
    private final AtomicBoolean stopped = new AtomicBoolean(false);
    private volatile AutoCloseable hubSubscription;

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
            () -> ringBufferPerChannel,
            () -> maxBufferedChannels,
            () -> ringBufferTtlMs,
            () -> membershipRecheckTtlMs
        );
        this.frameWriter = new RealtimeEventFrameWriter(instanceSeq, () -> objectMapper, () -> maxPayloadBytes, () -> sendTimeoutMs, () -> retryMs);
    }

    /** 便于测试注入受控依赖、时钟与限流/重放/心跳参数的兼容构造器。 */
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
        this(
            redisHub,
            workspaceQuery,
            clock,
            heartbeatIntervalMs,
            maxConnectionsPerUser,
            RealtimeSubscriptionRegistry.DEFAULT_MAX_GLOBAL_CONNECTIONS,
            ringBufferPerChannel,
            maxBufferedChannels,
            ringBufferTtlMs,
            membershipRecheckTtlMs,
            RealtimeEventFrameWriter.DEFAULT_MAX_PAYLOAD_BYTES,
            RealtimeEventFrameWriter.DEFAULT_SEND_TIMEOUT_MS
        );
    }

    /** 扩展测试与显式装配构造器：支持受控配置全局连接上限、负载字节上限与慢连接隔离超时。 */
    public RealtimeEventEndpoint(
        ICampusRedisPort redisHub,
        IWorkspaceQueryCase workspaceQuery,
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
        this(clock);
        this.redisHub = redisHub;
        this.workspaceQuery = workspaceQuery;
        this.heartbeatIntervalMs = Math.max(20L, heartbeatIntervalMs);
        this.maxConnectionsPerUser = Math.max(1, maxConnectionsPerUser);
        this.maxGlobalConnections = Math.max(1, maxGlobalConnections);
        this.ringBufferPerChannel = Math.max(1, ringBufferPerChannel);
        this.maxBufferedChannels = Math.max(1, maxBufferedChannels);
        this.ringBufferTtlMs = Math.max(1_000L, ringBufferTtlMs);
        this.membershipRecheckTtlMs = Math.max(0L, membershipRecheckTtlMs);
        this.maxPayloadBytes = Math.max(RealtimeEventFrameWriter.MIN_MAX_PAYLOAD_BYTES, maxPayloadBytes);
        this.sendTimeoutMs = Math.max(RealtimeEventFrameWriter.MIN_SEND_TIMEOUT_MS, sendTimeoutMs);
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
            try {
                frameWriter.start(heartbeatIntervalMs, this::sendHeartbeats);
            } catch (RuntimeException error) {
                AutoCloseable subscription = this.hubSubscription;
                this.hubSubscription = null;
                if (subscription != null) {
                    try {
                        subscription.close();
                    } catch (Exception ignored) {}
                }
                throw error;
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
            AutoCloseable subscription = this.hubSubscription;
            this.hubSubscription = null;
            if (!running.get() && subscription == null && registry.activeConnectionCount() == 0) {
                frameWriter.shutdown();
                return;
            }
            try {
                if (subscription != null) {
                    try {
                        subscription.close();
                    } catch (Exception ignored) {}
                }
                var drained = registry.drainAll();
                frameWriter.shutdown();
                frameWriter.completeAll(drained, 50L);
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

    @PreDestroy
    @Override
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

    /** 优先于数据库与 Redis 销毁关闭 SSE 入口，确保连接与定时/扇出线程零泄漏。 */
    @Override
    public int getPhase() {
        return Integer.MAX_VALUE - 1000;
    }

    public boolean isAccepting() {
        return accepting.get();
    }

    public int activeConnectionCount() {
        return registry.activeConnectionCount();
    }

    public long replayedEventCount() {
        return registry.replayedEventCount();
    }

    public long evictedConnectionCount() {
        return registry.evictedConnectionCount();
    }

    public long rejectedConnectionCount() {
        return registry.rejectedConnectionCount();
    }

    public long slowOrFailedEvictionCount() {
        return frameWriter.slowOrFailedEvictionCount();
    }

    public long truncatedPayloadCount() {
        return frameWriter.truncatedPayloadCount();
    }

    public long heartbeatCount() {
        return frameWriter.heartbeatCount();
    }

    public String heartbeatThreadName() {
        return frameWriter.heartbeatThreadName();
    }

    public int bufferedChannelCount() {
        return registry.bufferedChannelCount();
    }

    /** 显式失效指定用户的商户与管理员短期权限缓存。 */
    public void invalidateMembershipCache(String userId) {
        registry.invalidateMembershipCache(userId);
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
            registry.recordRejection();
            SseEmitter rejected = createEmitter(0L);
            frameWriter.sendShutdownStatus(rejected);
            return rejected;
        }
        Long sinceEventId = RealtimeSubscriptionRegistry.parseLastEventId(lastEventIdHeader, lastEventIdParam);
        SseEmitter emitter = createEmitter(DEFAULT_EMITTER_TIMEOUT_MS);
        ClientConnection conn = registry.createConnection(userId, emitter);
        emitter.onCompletion(() -> closeConnection(conn, false));
        emitter.onTimeout(() -> closeConnection(conn, true));
        emitter.onError(error -> {
            log.debug("realtime_sse_client_error diagnostic={}", FailureDiagnostics.describe(error));
            closeConnection(conn, false);
        });
        frameWriter.openSession(conn, sinceEventId, clock.instant(), registry, accepting::get, c -> closeConnection(c, true));
        return emitter;
    }

    /** 便于测试替换受控 SseEmitter 替身以断言帧内容、心跳与停机终态。 */
    protected SseEmitter createEmitter(long timeoutMs) {
        return new SseEmitter(timeoutMs);
    }

    private boolean ensureAccepting() {
        if (stopped.get()) return false;
        if (!running.get() || (redisHub != null && hubSubscription == null)) {
            synchronized (lifecycleLock) {
                if (stopped.get()) return false;
                if (!running.get()) start();
                else ensureHubSubscribedLocked();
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
        if (accepting.get()) {
            frameWriter.dispatchHubEvent(channelKey, rawPayload, registry, conn -> closeConnection(conn, true));
        }
    }

    private void sendHeartbeats() {
        frameWriter.runHeartbeatCycle(registry, accepting::get, conn -> closeConnection(conn, true));
    }

    private boolean closeConnection(ClientConnection conn, boolean completeEmitter) {
        if (registry.unregister(conn)) {
            if (completeEmitter) {
                frameWriter.completeConnection(conn, 50L);
            }
            return true;
        }
        return false;
    }
}
