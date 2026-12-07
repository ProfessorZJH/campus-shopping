package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.trigger.http.RealtimeSubscriptionRegistry.BufferedEvent;
import cn.bugstack.ai.trigger.http.RealtimeSubscriptionRegistry.ChannelKind;
import cn.bugstack.ai.trigger.http.RealtimeSubscriptionRegistry.ChannelScope;
import cn.bugstack.ai.trigger.http.RealtimeSubscriptionRegistry.ClientConnection;
import cn.bugstack.ai.trigger.http.RealtimeSubscriptionRegistry.RegistrationOutcome;
import cn.bugstack.ai.trigger.http.RealtimeSubscriptionRegistry.ReplaySnapshot;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.IntSupplier;
import java.util.function.LongSupplier;
import java.util.function.Predicate;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.MediaType;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * SSE 帧编码与隔离扇出协作者：
 * 1. 严格执行 WHATWG SSE 帧格式（id:/event:/data:/retry: 与 :keep-alive 心跳注释），彻底剥离 CR/LF/NUL 等控制字符防止响应拆分与伪造帧；
 * 2. 递归剔除敏感凭据键并将 JSON 负载约束在可配置字节上限内，超限或序列化异常时降级为合法有界 JSON 摘要；
 * 3. 通过独立有界守护扇出池并发向订阅方投递并实施单次发送超时熔断，确保慢客户端或故障连接绝不阻塞或中断健康订阅方。
 */
@Slf4j
final class RealtimeEventFrameWriter {

    static final int DEFAULT_MAX_PAYLOAD_BYTES = 65_536;
    static final int MIN_MAX_PAYLOAD_BYTES = 256;
    static final long DEFAULT_SEND_TIMEOUT_MS = 2_000L;
    static final long MIN_SEND_TIMEOUT_MS = 25L;
    static final long DEFAULT_RETRY_MS = 3_000L;

    private static final MediaType TEXT_PLAIN_UTF8 = new MediaType(MediaType.TEXT_PLAIN, StandardCharsets.UTF_8);
    private static final ObjectMapper FALLBACK_MAPPER = new ObjectMapper();
    private static final int MAX_EVENT_NAME_LENGTH = 64;
    private static final int MAX_EVENT_ID_LENGTH = 128;
    private static final int MAX_HEADER_VALUE_LENGTH = 256;
    private static final int MAX_SANITIZE_DEPTH = 8;
    private static final int MAX_FANOUT_THREADS = Math.min(16, Math.max(4, Runtime.getRuntime().availableProcessors() * 2));
    private static final int MAX_FANOUT_QUEUE = 1024;
    private static final List<String> SUMMARY_SAFE_KEYS = List.of("orderId", "merchantId", "occurredAt");

    private final Supplier<ObjectMapper> objectMapperSupplier;
    private final IntSupplier maxPayloadBytesSupplier;
    private final LongSupplier sendTimeoutMsSupplier;
    private final LongSupplier retryMsSupplier;
    private final String heartbeatThreadName;
    private final String fanoutThreadPrefix;

    private final AtomicLong fanoutThreadSeq = new AtomicLong();
    private final Set<Thread> createdThreads = ConcurrentHashMap.newKeySet();
    private final Object executorLock = new Object();
    private volatile ScheduledExecutorService heartbeatScheduler;
    private volatile ThreadPoolExecutor fanoutExecutor;

    private final AtomicLong heartbeatCount = new AtomicLong();
    private final AtomicLong slowOrFailedEvictionCount = new AtomicLong();
    private final AtomicLong truncatedPayloadCount = new AtomicLong();

    RealtimeEventFrameWriter(
        long instanceSeq,
        Supplier<ObjectMapper> objectMapperSupplier,
        IntSupplier maxPayloadBytesSupplier,
        LongSupplier sendTimeoutMsSupplier,
        LongSupplier retryMsSupplier
    ) {
        this.heartbeatThreadName = "realtime-sse-heartbeat-" + instanceSeq;
        this.fanoutThreadPrefix = "realtime-sse-fanout-" + instanceSeq + "-";
        this.objectMapperSupplier = objectMapperSupplier;
        this.maxPayloadBytesSupplier = maxPayloadBytesSupplier;
        this.sendTimeoutMsSupplier = sendTimeoutMsSupplier;
        this.retryMsSupplier = retryMsSupplier;
    }

    String heartbeatThreadName() {
        return heartbeatThreadName;
    }

    /** 启动有界按需守护扇出池与按实例命名的保活心跳调度器；任一启动失败时回滚清理，杜绝线程泄漏。 */
    void start(long heartbeatIntervalMs, Runnable heartbeatTask) {
        synchronized (executorLock) {
            ThreadPoolExecutor currentPool = this.fanoutExecutor;
            if (currentPool == null || currentPool.isShutdown()) {
                ThreadPoolExecutor createdPool = new ThreadPoolExecutor(
                    MAX_FANOUT_THREADS,
                    MAX_FANOUT_THREADS,
                    30L,
                    TimeUnit.SECONDS,
                    new LinkedBlockingQueue<>(MAX_FANOUT_QUEUE),
                    runnable -> newTrackedDaemonThread(runnable, fanoutThreadPrefix + fanoutThreadSeq.incrementAndGet()),
                    new ThreadPoolExecutor.AbortPolicy()
                );
                createdPool.allowCoreThreadTimeOut(true);
                this.fanoutExecutor = createdPool;
            }
            ScheduledExecutorService scheduler = this.heartbeatScheduler;
            if (scheduler == null || scheduler.isShutdown()) {
                long interval = Math.max(20L, heartbeatIntervalMs);
                ScheduledExecutorService createdScheduler = Executors.newSingleThreadScheduledExecutor(runnable ->
                    newTrackedDaemonThread(runnable, heartbeatThreadName)
                );
                try {
                    createdScheduler.scheduleWithFixedDelay(heartbeatTask, interval, interval, TimeUnit.MILLISECONDS);
                } catch (RuntimeException error) {
                    ThreadPoolExecutor poolToStop = this.fanoutExecutor;
                    this.fanoutExecutor = null;
                    terminateAndJoin(createdScheduler, poolToStop);
                    throw error;
                }
                this.heartbeatScheduler = createdScheduler;
            }
        }
    }

    /** 优雅停机时并发中止并等待保活心跳调度线程与全部扇出工作线程完全退出（含 JVM Thread.exit 汇合），保证零线程泄漏。 */
    void shutdown() {
        ScheduledExecutorService scheduler;
        ThreadPoolExecutor pool;
        synchronized (executorLock) {
            scheduler = this.heartbeatScheduler;
            this.heartbeatScheduler = null;
            pool = this.fanoutExecutor;
            this.fanoutExecutor = null;
        }
        terminateAndJoin(scheduler, pool);
    }

    private Thread newTrackedDaemonThread(Runnable runnable, String threadName) {
        createdThreads.removeIf(t -> !t.isAlive());
        Thread thread = new Thread(runnable, threadName);
        thread.setDaemon(true);
        createdThreads.add(thread);
        return thread;
    }

    private void terminateAndJoin(ScheduledExecutorService scheduler, ThreadPoolExecutor pool) {
        if (scheduler != null) {
            scheduler.shutdownNow();
        }
        if (pool != null) {
            pool.shutdownNow();
        }
        long deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(2L);
        awaitExecutorTermination(scheduler, deadlineNanos);
        awaitExecutorTermination(pool, deadlineNanos);
        List<Thread> snapshot = new ArrayList<>(createdThreads);
        createdThreads.clear();
        Thread current = Thread.currentThread();
        for (Thread thread : snapshot) {
            if (thread == null || thread == current || !thread.isAlive()) continue;
            long remainingMs = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime());
            if (remainingMs <= 0L) break;
            try {
                thread.join(Math.max(1L, remainingMs));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            }
        }
    }

    private static void awaitExecutorTermination(ExecutorService executor, long deadlineNanos) {
        if (executor == null) return;
        long remainingNanos = deadlineNanos - System.nanoTime();
        if (remainingNanos <= 0L) return;
        try {
            executor.awaitTermination(remainingNanos, TimeUnit.NANOSECONDS);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    long heartbeatCount() {
        return heartbeatCount.get();
    }

    long slowOrFailedEvictionCount() {
        return slowOrFailedEvictionCount.get();
    }

    long truncatedPayloadCount() {
        return truncatedPayloadCount.get();
    }

    /** 过滤敏感凭据键并构造允许空值的不可变快照，禁止缓存或重放令牌/密钥，且对循环引用图免疫。 */
    static Map<String, Object> sanitizePayload(Map<String, Object> source) {
        return sanitizePayload(source, false);
    }

    /** 商户广播频道在常规凭据脱敏基础上，额外剥离取餐/核销敏感字段（如 pickupCode），仅保留轻量通知字段。 */
    static Map<String, Object> sanitizePayload(Map<String, Object> source, boolean stripMerchantFulfillmentFields) {
        return sanitizeMap(source, 0, new IdentityHashMap<>(), stripMerchantFulfillmentFields);
    }

    /** 剥离 CR/LF/NUL/C1 及 Unicode 行分隔符等全部控制字符并限制长度，用于 SSE id 与头字段清洗。 */
    static String stripControlChars(String raw, int maxLength) {
        if (raw == null || raw.isEmpty() || maxLength <= 0) {
            return "";
        }
        StringBuilder cleaned = new StringBuilder(Math.min(raw.length(), maxLength));
        for (int i = 0; i < raw.length() && cleaned.length() < maxLength; i++) {
            char ch = raw.charAt(i);
            if (isControlOrLineSeparator(ch)) {
                continue;
            }
            cleaned.append(ch);
        }
        return cleaned.toString().trim();
    }

    static String sanitizeHeaderValue(String raw) {
        return stripControlChars(raw, MAX_HEADER_VALUE_LENGTH);
    }

    static String sanitizeEventId(String raw) {
        return stripControlChars(raw, MAX_EVENT_ID_LENGTH);
    }

    /**
     * 清洗 SSE event 名称：在首个 CR/LF/NUL/C1 或 Unicode 行分隔符处截断以彻底阻断伪造后续帧，
     * 并仅保留安全标识字符 [A-Za-z0-9._-]，空结果回退为 "event"。
     */
    static String sanitizeEventName(String raw) {
        if (raw == null || raw.isBlank()) {
            return "event";
        }
        StringBuilder cleaned = new StringBuilder(Math.min(raw.length(), MAX_EVENT_NAME_LENGTH));
        for (int i = 0; i < raw.length() && cleaned.length() < MAX_EVENT_NAME_LENGTH; i++) {
            char ch = raw.charAt(i);
            if (isControlOrLineSeparator(ch)) {
                break;
            }
            if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-' || ch == '.') {
                cleaned.append(ch);
            }
        }
        return cleaned.isEmpty() ? "event" : cleaned.toString();
    }

    /** 构造严格符合 WHATWG SSE 线格式的文本帧（支持 id:/event:/data:/retry: 与多行 data 拆分）。 */
    static String formatWireFrame(String id, String eventName, String data, Long retryMs) {
        StringBuilder sb = new StringBuilder(128);
        if (retryMs != null && retryMs > 0L) {
            sb.append("retry:").append(retryMs).append('\n');
        }
        if (id != null) {
            String safeId = sanitizeEventId(id);
            if (!safeId.isEmpty()) {
                sb.append("id:").append(safeId).append('\n');
            }
        }
        if (eventName != null) {
            sb.append("event:").append(sanitizeEventName(eventName)).append('\n');
        }
        if (data != null) {
            String normalized = data.replace("\r\n", "\n").replace('\r', '\n');
            int lineStart = 0;
            while (lineStart <= normalized.length()) {
                int nl = normalized.indexOf('\n', lineStart);
                String line = nl < 0 ? normalized.substring(lineStart) : normalized.substring(lineStart, nl);
                sb.append("data:")
                    .append(stripControlChars(line, Math.max(line.length(), 1)))
                    .append('\n');
                if (nl < 0) break;
                lineStart = nl + 1;
            }
        }
        sb.append('\n');
        return sb.toString();
    }

    static String formatHeartbeatFrame() {
        return ":keep-alive\n\n";
    }

    /** 将脱敏负载安全序列化为单行有界 UTF-8 JSON；超限时降级为合法有界摘要 JSON。 */
    String serializeBoundedPayload(String safeEventName, Map<String, Object> safePayload) {
        int maxBytes = Math.max(MIN_MAX_PAYLOAD_BYTES, maxPayloadBytesSupplier.getAsInt());
        String eventToken = sanitizeEventName(safeEventName);
        ObjectMapper mapper = mapper();
        try {
            String json = stripRawLineBreaks(mapper.writeValueAsString(safePayload == null ? Map.of() : safePayload));
            byte[] utf8 = json.getBytes(StandardCharsets.UTF_8);
            if (utf8.length <= maxBytes) {
                return json;
            }
            truncatedPayloadCount.incrementAndGet();
            return buildBoundedTruncatedJson(mapper, eventToken, safePayload, utf8.length, maxBytes);
        } catch (JsonProcessingException | RuntimeException error) {
            log.debug("realtime_sse_json_serialize_fallback diagnostic={}", FailureDiagnostics.describe(error));
            return minimalFallbackJson(eventToken, "serializationFallback", maxBytes);
        }
    }

    boolean sendConnectedLocked(ClientConnection conn, Instant connectedAt) {
        try {
            Map<String, Object> handshake = new LinkedHashMap<>(2);
            handshake.put("userId", sanitizeHeaderValue(conn.userId));
            handshake.put("connectedAt", connectedAt.toString());
            String json = serializeBoundedPayload("connected", handshake);
            long retryMs = Math.max(500L, retryMsSupplier.getAsLong());
            conn.emitter.send(SseEmitter.event().reconnectTime(retryMs).name("connected").data(json, TEXT_PLAIN_UTF8));
            return true;
        } catch (Exception error) {
            log.debug("realtime_sse_connected_send_failed diagnostic={}", FailureDiagnostics.describe(error));
            return false;
        }
    }

    boolean sendBufferedEventLocked(ClientConnection conn, BufferedEvent event) {
        try {
            conn.emitter.send(buildBufferedEvent(event));
            return true;
        } catch (Exception error) {
            log.debug("realtime_sse_event_send_failed diagnostic={}", FailureDiagnostics.describe(error));
            return false;
        }
    }

    /** 向已停机端点拒绝的新连接写入规范停机状态帧并完成。 */
    void sendShutdownStatus(SseEmitter emitter) {
        sendStatusAndComplete(emitter, "shutdown", Map.of("status", "SHUTDOWN", "reason", RealtimeSubscriptionRegistry.REASON_ENDPOINT_STOPPED));
    }

    /**
     * 在新连接 sendLock 保护下完成原子登记、握手与 Last-Event-ID 重放，
     * 释放锁后再异步安全收尾被 FIFO 驱逐的旧连接，保证不漏事件、不重复投递且无嵌套锁死锁。
     */
    void openSession(
        ClientConnection conn,
        Long sinceEventId,
        Instant connectedAt,
        RealtimeSubscriptionRegistry registry,
        BooleanSupplier accepting,
        Consumer<ClientConnection> onClose
    ) {
        List<ClientConnection> evicted = List.of();
        conn.sendLock.lock();
        try {
            RegistrationOutcome outcome = registry.register(conn, accepting);
            if (!outcome.admitted()) {
                String reason = outcome.rejectionReason();
                if (RealtimeSubscriptionRegistry.REASON_CLIENT_CLOSED.equals(reason)) {
                    completeOnce(conn);
                    return;
                }
                boolean shutdown = RealtimeSubscriptionRegistry.REASON_ENDPOINT_STOPPED.equals(reason);
                sendStatusAndCompleteLocked(conn, shutdown ? "shutdown" : "rejected", Map.of("status", shutdown ? "SHUTDOWN" : "REJECTED", "reason", reason));
                return;
            }
            evicted = outcome.evicted();
            if (!accepting.getAsBoolean() || conn.closed.get()) {
                onClose.accept(conn);
            } else if (!sendConnectedLocked(conn, connectedAt)) {
                onClose.accept(conn);
            } else if (sinceEventId != null) {
                ReplaySnapshot snapshot = registry.collectReplayEvents(conn, sinceEventId);
                conn.replayHighWaterMark = snapshot.maxEventId();
                for (BufferedEvent event : snapshot.events()) {
                    if (conn.closed.get()) break;
                    if (!conn.isSubscribedTo(event.channelKey())) continue;
                    if (!sendBufferedEventLocked(conn, event)) {
                        onClose.accept(conn);
                        break;
                    }
                    registry.incrementReplayedEventCount();
                }
            }
        } finally {
            unlockAndCompleteIfClosed(conn);
        }
        completeAll(evicted, 100L);
    }

    /** 过滤、脱敏、有界序列化并入环缓冲单条总线事件，再按频道租户与商户业务级 RBAC 权限并发隔离扇出。 */
    void dispatchHubEvent(String channelKey, Map<String, Object> rawPayload, RealtimeSubscriptionRegistry registry, Predicate<ClientConnection> onEvict) {
        if (channelKey == null || channelKey.isBlank() || rawPayload == null) return;
        ChannelScope scope = RealtimeSubscriptionRegistry.classifyChannel(channelKey);
        if (scope.kind() == ChannelKind.UNKNOWN) return;
        boolean merchantChannel = scope.kind() == ChannelKind.MERCHANT;
        Map<String, Object> safePayload = sanitizePayload(rawPayload, merchantChannel);
        Object rawType = safePayload.get("type");
        String eventName = sanitizeEventName(rawType == null ? "event" : String.valueOf(rawType));
        if (rawType != null && !eventName.equals(rawType)) {
            Map<String, Object> normalized = new LinkedHashMap<>(safePayload);
            normalized.put("type", eventName);
            safePayload = Collections.unmodifiableMap(normalized);
        }
        String serializedPayload = serializeBoundedPayload(eventName, safePayload);
        BufferedEvent event = registry.recordAndBufferEvent(channelKey, eventName, serializedPayload);
        List<ClientConnection> targets = registry.resolveAuthorizedSubscribers(channelKey, eventName);
        if (!targets.isEmpty()) {
            fanOut(targets, event, registry, onEvict);
        }
    }

    void completeAll(List<ClientConnection> connections, long lockWaitMs) {
        if (connections == null || connections.isEmpty()) return;
        for (ClientConnection conn : connections) {
            completeConnection(conn, lockWaitMs);
        }
    }

    /** 向被拒绝或停机的新连接写入规范状态帧并干净完成，绝不抛错泄漏内部细节。 */
    void sendStatusAndComplete(SseEmitter emitter, String eventName, Map<String, Object> statusPayload) {
        if (emitter == null) return;
        try {
            String safeEvent = sanitizeEventName(eventName);
            String json = serializeBoundedPayload(safeEvent, statusPayload);
            emitter.send(SseEmitter.event().name(safeEvent).data(json, TEXT_PLAIN_UTF8));
        } catch (Exception ignored) {
            // 停机或拒绝快速收尾阶段忽略对端提前断开异常。
        }
        completeQuietly(emitter);
    }

    void sendStatusAndCompleteLocked(ClientConnection conn, String eventName, Map<String, Object> statusPayload) {
        if (conn == null) return;
        try {
            String safeEvent = sanitizeEventName(eventName);
            String json = serializeBoundedPayload(safeEvent, statusPayload);
            conn.emitter.send(SseEmitter.event().name(safeEvent).data(json, TEXT_PLAIN_UTF8));
        } catch (Exception ignored) {
            // 停机或超限拒绝阶段忽略客户端提前关闭异常。
        }
        completeOnce(conn);
    }

    /**
     * 并发隔离扇出单条事件：每名订阅者在独立有界任务中写入并共享统一超时截止线，
     * 慢客户端、抛错客户端或队列满载被拒连接会被安全驱逐，绝不阻塞或中断同频道其他健康订阅者。
     */
    void fanOut(List<ClientConnection> targets, BufferedEvent event, RealtimeSubscriptionRegistry registry, Predicate<ClientConnection> onEvict) {
        if (targets == null || targets.isEmpty()) return;
        ThreadPoolExecutor pool = this.fanoutExecutor;
        if (pool == null || pool.isShutdown()) return;

        long timeoutMs = Math.max(MIN_SEND_TIMEOUT_MS, sendTimeoutMsSupplier.getAsLong());
        long deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
        List<DeliveryAttempt> attempts = new ArrayList<>(targets.size());
        List<ClientConnection> rejectedToComplete = null;

        for (ClientConnection conn : targets) {
            if (conn.closed.get()) continue;
            try {
                Future<Boolean> future = pool.submit(() -> deliverEventWithDeadline(conn, event, deadlineNanos));
                attempts.add(new DeliveryAttempt(conn, future));
            } catch (RejectedExecutionException rejected) {
                if (pool.isShutdown()) {
                    return;
                }
                log.debug("realtime_sse_fanout_rejected userId={}", sanitizeHeaderValue(conn.userId));
                if (registry.unregister(conn)) {
                    slowOrFailedEvictionCount.incrementAndGet();
                    if (rejectedToComplete == null) rejectedToComplete = new ArrayList<>();
                    rejectedToComplete.add(conn);
                }
            }
        }
        awaitAndEvictSlowOrFailed(attempts, deadlineNanos, timeoutMs, onEvict);
        if (rejectedToComplete != null) {
            completeAll(rejectedToComplete, 50L);
        }
    }

    /** 执行单轮心跳周期：先清理已撤权频道订阅，再向活跃连接并发发送保活注释并回收超时/断链连接。 */
    void runHeartbeatCycle(RealtimeSubscriptionRegistry registry, BooleanSupplier accepting, Predicate<ClientConnection> onEvict) {
        if (!accepting.getAsBoolean()) return;
        List<ClientConnection> active = registry.snapshotActiveConnections();
        registry.pruneRevokedChannels(active, accepting);
        try {
            sendHeartbeats(active, registry, accepting, onEvict);
        } catch (RuntimeException unexpected) {
            log.warn("realtime_sse_heartbeat_loop_error diagnostic={}", FailureDiagnostics.describe(unexpected));
        }
    }

    /** 并发发送保活心跳注释并自动驱逐超时或已断链的死连接，防止单个慢连接拖垮心跳周期。 */
    void sendHeartbeats(List<ClientConnection> targets, RealtimeSubscriptionRegistry registry, BooleanSupplier accepting, Predicate<ClientConnection> onEvict) {
        if (targets == null || targets.isEmpty() || !accepting.getAsBoolean()) return;
        ThreadPoolExecutor pool = this.fanoutExecutor;
        if (pool == null || pool.isShutdown()) return;

        long timeoutMs = Math.max(MIN_SEND_TIMEOUT_MS, sendTimeoutMsSupplier.getAsLong());
        long deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
        List<DeliveryAttempt> attempts = new ArrayList<>(targets.size());
        List<ClientConnection> rejectedToComplete = null;

        for (ClientConnection conn : targets) {
            if (!accepting.getAsBoolean() || Thread.currentThread().isInterrupted()) break;
            if (conn.closed.get()) continue;
            try {
                Future<Boolean> future = pool.submit(() -> deliverHeartbeatWithDeadline(conn, accepting, deadlineNanos));
                attempts.add(new DeliveryAttempt(conn, future));
            } catch (RejectedExecutionException rejected) {
                if (pool.isShutdown()) {
                    return;
                }
                if (registry.unregister(conn)) {
                    slowOrFailedEvictionCount.incrementAndGet();
                    if (rejectedToComplete == null) rejectedToComplete = new ArrayList<>();
                    rejectedToComplete.add(conn);
                }
            }
        }
        awaitAndEvictSlowOrFailed(attempts, deadlineNanos, timeoutMs, onEvict);
        if (rejectedToComplete != null) {
            completeAll(rejectedToComplete, 50L);
        }
    }

    /** 有界等待获取 sendLock 后完成底层 SseEmitter，避免被卡死的慢连接无限期阻塞关闭路径。 */
    void completeConnection(ClientConnection conn, long lockWaitMs) {
        if (conn == null || conn.completed.get()) return;
        boolean acquired = false;
        try {
            acquired = conn.sendLock.tryLock(Math.max(1L, lockWaitMs), TimeUnit.MILLISECONDS);
            if (acquired) {
                completeOnce(conn);
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } finally {
            if (acquired) {
                conn.sendLock.unlock();
            }
        }
    }

    void completeOnce(ClientConnection conn) {
        if (conn != null && conn.completed.compareAndSet(false, true)) {
            completeQuietly(conn.emitter);
        }
    }

    static void completeQuietly(SseEmitter emitter) {
        if (emitter == null) return;
        try {
            emitter.complete();
        } catch (RuntimeException ignored) {}
    }

    private boolean deliverEventWithDeadline(ClientConnection conn, BufferedEvent event, long deadlineNanos) {
        boolean acquired = false;
        try {
            long remainingNanos = deadlineNanos - System.nanoTime();
            if (remainingNanos <= 0L) {
                return false;
            }
            acquired = conn.sendLock.tryLock(remainingNanos, TimeUnit.NANOSECONDS);
            if (!acquired) {
                return false;
            }
            if (conn.closed.get() || event.id() <= conn.replayHighWaterMark) {
                return true;
            }
            conn.emitter.send(buildBufferedEvent(event));
            return true;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        } catch (Exception error) {
            log.debug("realtime_sse_event_send_failed diagnostic={}", FailureDiagnostics.describe(error));
            return false;
        } finally {
            if (acquired) {
                unlockAndCompleteIfClosed(conn);
            }
        }
    }

    private boolean deliverHeartbeatWithDeadline(ClientConnection conn, BooleanSupplier accepting, long deadlineNanos) {
        boolean acquired = false;
        try {
            long remainingNanos = deadlineNanos - System.nanoTime();
            if (remainingNanos <= 0L) {
                return false;
            }
            acquired = conn.sendLock.tryLock(remainingNanos, TimeUnit.NANOSECONDS);
            if (!acquired) {
                return false;
            }
            if (conn.closed.get() || !accepting.getAsBoolean()) {
                return true;
            }
            conn.emitter.send(SseEmitter.event().comment("keep-alive"));
            heartbeatCount.incrementAndGet();
            return true;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        } catch (Exception error) {
            log.debug("realtime_sse_heartbeat_failed diagnostic={}", FailureDiagnostics.describe(error));
            return false;
        } finally {
            if (acquired) {
                unlockAndCompleteIfClosed(conn);
            }
        }
    }

    /** 释放 sendLock 前后做双检收尾，消除并发驱逐在解锁窗口内漏调 emitter.complete() 的竞态。 */
    private void unlockAndCompleteIfClosed(ClientConnection conn) {
        try {
            if (conn.closed.get()) {
                completeOnce(conn);
            }
        } finally {
            conn.sendLock.unlock();
        }
        if (conn.closed.get() && !conn.completed.get() && conn.sendLock.tryLock()) {
            try {
                completeOnce(conn);
            } finally {
                conn.sendLock.unlock();
            }
        }
    }

    private void awaitAndEvictSlowOrFailed(List<DeliveryAttempt> attempts, long deadlineNanos, long timeoutMs, Predicate<ClientConnection> onEvict) {
        for (int i = 0; i < attempts.size(); i++) {
            DeliveryAttempt attempt = attempts.get(i);
            long remainingNanos = Math.max(0L, deadlineNanos - System.nanoTime());
            try {
                boolean delivered = attempt.future().isDone()
                    ? Boolean.TRUE.equals(attempt.future().get())
                    : Boolean.TRUE.equals(attempt.future().get(remainingNanos, TimeUnit.NANOSECONDS));
                if (!delivered && onEvict.test(attempt.conn())) {
                    slowOrFailedEvictionCount.incrementAndGet();
                }
            } catch (TimeoutException timeout) {
                attempt.future().cancel(true);
                log.debug("realtime_sse_slow_client_evicted userId={} timeoutMs={}", sanitizeHeaderValue(attempt.conn().userId), timeoutMs);
                if (onEvict.test(attempt.conn())) {
                    slowOrFailedEvictionCount.incrementAndGet();
                }
            } catch (InterruptedException interrupted) {
                for (int j = i; j < attempts.size(); j++) {
                    attempts.get(j).future().cancel(true);
                }
                Thread.currentThread().interrupt();
                return;
            } catch (CancellationException | ExecutionException error) {
                attempt.future().cancel(true);
                log.debug("realtime_sse_fanout_worker_failed diagnostic={}", FailureDiagnostics.describe(error));
                if (onEvict.test(attempt.conn())) {
                    slowOrFailedEvictionCount.incrementAndGet();
                }
            }
        }
    }

    private SseEmitter.SseEventBuilder buildBufferedEvent(BufferedEvent event) {
        String safeId = sanitizeEventId(String.valueOf(event.id()));
        String safeEvent = sanitizeEventName(event.eventName());
        String safeData = stripRawLineBreaks(event.serializedPayload());
        return SseEmitter.event().id(safeId).name(safeEvent).data(safeData, TEXT_PLAIN_UTF8);
    }

    private String buildBoundedTruncatedJson(ObjectMapper mapper, String safeEventName, Map<String, Object> safePayload, int originalBytes, int maxBytes) {
        Map<String, Object> summary = new LinkedHashMap<>();
        summary.put("type", safeEventName);
        if (safePayload != null) {
            for (String key : SUMMARY_SAFE_KEYS) {
                Object val = safePayload.get(key);
                if (val != null) {
                    summary.put(key, stripControlChars(String.valueOf(val), 64));
                }
            }
        }
        summary.put("truncated", true);
        summary.put("originalBytes", originalBytes);
        summary.put("maxBytes", maxBytes);
        try {
            String summaryJson = stripRawLineBreaks(mapper.writeValueAsString(summary));
            if (summaryJson.getBytes(StandardCharsets.UTF_8).length <= maxBytes) {
                return summaryJson;
            }
        } catch (JsonProcessingException ignored) {}
        return minimalFallbackJson(safeEventName, "truncated", maxBytes);
    }

    private static String minimalFallbackJson(String safeEventName, String flagKey, int maxBytes) {
        String candidate = "{\"type\":\"" + safeEventName + "\",\"" + flagKey + "\":true}";
        if (candidate.getBytes(StandardCharsets.UTF_8).length <= maxBytes) {
            return candidate;
        }
        return "{\"" + flagKey + "\":true}";
    }

    private ObjectMapper mapper() {
        ObjectMapper configured = objectMapperSupplier == null ? null : objectMapperSupplier.get();
        return configured != null ? configured : FALLBACK_MAPPER;
    }

    private static boolean isControlOrLineSeparator(char ch) {
        return ch < 0x20 || ch == 0x7F || Character.isISOControl(ch) || ch == '\u2028' || ch == '\u2029';
    }

    private static String stripRawLineBreaks(String text) {
        if (text == null || text.isEmpty()) return "{}";
        boolean hasControl = false;
        for (int i = 0; i < text.length(); i++) {
            if (isControlOrLineSeparator(text.charAt(i))) {
                hasControl = true;
                break;
            }
        }
        if (!hasControl) return text;
        StringBuilder sb = new StringBuilder(text.length());
        for (int i = 0; i < text.length(); i++) {
            char ch = text.charAt(i);
            if (!isControlOrLineSeparator(ch)) {
                sb.append(ch);
            }
        }
        return sb.toString();
    }

    private static Map<String, Object> sanitizeMap(
        Map<?, ?> source,
        int depth,
        IdentityHashMap<Object, Boolean> activePath,
        boolean stripMerchantFulfillmentFields
    ) {
        if (source == null || source.isEmpty() || depth > MAX_SANITIZE_DEPTH) {
            return Map.of();
        }
        if (activePath.put(source, Boolean.TRUE) != null) {
            return Map.of();
        }
        try {
            Map<String, Object> copy = new LinkedHashMap<>(source.size());
            source.forEach((rawKey, value) -> {
                if (rawKey == null) return;
                String key = stripControlChars(rawKey.toString(), 128);
                if (key.isEmpty() || isSensitiveKey(key, stripMerchantFulfillmentFields)) return;
                copy.put(key, sanitizeValue(value, depth + 1, activePath, stripMerchantFulfillmentFields));
            });
            return Collections.unmodifiableMap(copy);
        } finally {
            activePath.remove(source);
        }
    }

    private static Object sanitizeValue(Object value, int depth, IdentityHashMap<Object, Boolean> activePath, boolean stripMerchantFulfillmentFields) {
        if (value == null || depth > MAX_SANITIZE_DEPTH) {
            return depth > MAX_SANITIZE_DEPTH ? null : value;
        }
        if (value instanceof Map<?, ?> nested) {
            return sanitizeMap(nested, depth, activePath, stripMerchantFulfillmentFields);
        }
        if (value instanceof Collection<?> collection) {
            if (activePath.put(collection, Boolean.TRUE) != null) {
                return List.of();
            }
            try {
                List<Object> copied = new ArrayList<>(collection.size());
                for (Object item : collection) {
                    copied.add(sanitizeValue(item, depth + 1, activePath, stripMerchantFulfillmentFields));
                }
                return Collections.unmodifiableList(copied);
            } finally {
                activePath.remove(collection);
            }
        }
        if (value instanceof Object[] array) {
            if (activePath.put(array, Boolean.TRUE) != null) {
                return List.of();
            }
            try {
                List<Object> copied = new ArrayList<>(array.length);
                for (Object item : array) {
                    copied.add(sanitizeValue(item, depth + 1, activePath, stripMerchantFulfillmentFields));
                }
                return Collections.unmodifiableList(copied);
            } finally {
                activePath.remove(array);
            }
        }
        return value;
    }

    private static boolean isSensitiveKey(String key, boolean stripMerchantFulfillmentFields) {
        String lower = key.toLowerCase(Locale.ROOT);
        String normalized = lower.replace("_", "").replace("-", "");
        if (stripMerchantFulfillmentFields && normalized.contains("pickupcode")) {
            return true;
        }
        return (
            normalized.contains("secret") ||
            normalized.contains("password") ||
            normalized.contains("passwd") ||
            normalized.contains("passphrase") ||
            normalized.contains("token") ||
            normalized.contains("credential") ||
            normalized.contains("authorization") ||
            normalized.contains("cookie") ||
            normalized.contains("apikey") ||
            normalized.contains("servicekey") ||
            normalized.contains("privatekey") ||
            normalized.contains("accesskey") ||
            normalized.contains("signingkey") ||
            normalized.contains("sessionkey") ||
            normalized.contains("bearer") ||
            normalized.equals("jwt") ||
            normalized.startsWith("jwt") ||
            normalized.endsWith("jwt") ||
            normalized.equals("pin") ||
            normalized.contains("pincode") ||
            normalized.contains("pinhash") ||
            normalized.contains("qrpayload") ||
            lower.endsWith("_pin") ||
            lower.endsWith("-pin") ||
            key.endsWith("Pin")
        );
    }

    private record DeliveryAttempt(ClientConnection conn, Future<Boolean> future) {}
}
