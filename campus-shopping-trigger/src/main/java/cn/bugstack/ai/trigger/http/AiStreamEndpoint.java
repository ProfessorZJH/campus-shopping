package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;
import static cn.bugstack.ai.trigger.http.RequestInputs.required;

import cn.bugstack.ai.api.dto.ChatRequestDTO;
import cn.bugstack.ai.api.dto.ChatResponseDTO;
import cn.bugstack.ai.api.dto.CitationResponseDTO;
import cn.bugstack.ai.api.dto.ProposalItemResponseDTO;
import cn.bugstack.ai.api.dto.ProposalResponseDTO;
import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.cases.shoppingai.IShoppingAiCase;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import lombok.extern.slf4j.Slf4j;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.SmartLifecycle;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/** 独立 SSE 入口；Spring SmartLifecycle 托管有界执行池并支持优雅排水停机与可选提案预览透传。 */
@RestController
@RequestMapping("/api/v1/ai")
@Slf4j
public class AiStreamEndpoint implements SmartLifecycle {

    private static final int DEFAULT_CORE_POOL_SIZE = 4;
    private static final int DEFAULT_MAX_POOL_SIZE = 32;
    private static final int DEFAULT_DRAIN_SECONDS = 15;

    @Resource
    private IShoppingAiCase shopping;

    @Value("${campus.ai.stream.core-pool-size:4}")
    private int corePoolSize = DEFAULT_CORE_POOL_SIZE;

    @Value("${campus.ai.stream.max-pool-size:32}")
    private int maxPoolSize = DEFAULT_MAX_POOL_SIZE;

    @Value("${campus.ai.stream.drain-seconds:15}")
    private int drainSeconds = DEFAULT_DRAIN_SECONDS;

    private final Object lifecycleLock = new Object();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean accepting = new AtomicBoolean(false);
    private final AtomicBoolean stopped = new AtomicBoolean(false);
    private final AtomicInteger threadSequence = new AtomicInteger(1);
    private final Set<ActiveStream> activeStreams = ConcurrentHashMap.newKeySet();
    private volatile ThreadPoolExecutor executor;

    @Autowired
    public AiStreamEndpoint() {}

    /** 测试与显式装配构造器：立即启动有界 SSE 执行池。 */
    public AiStreamEndpoint(IShoppingAiCase shopping, int corePoolSize, int maxPoolSize, int drainSeconds) {
        this.shopping = shopping;
        this.corePoolSize = Math.max(1, corePoolSize);
        this.maxPoolSize = Math.max(this.corePoolSize, maxPoolSize);
        this.drainSeconds = Math.max(1, drainSeconds);
        start();
    }

    @Override
    public void start() {
        synchronized (lifecycleLock) {
            if (running.get()) return;
            int core = Math.max(1, corePoolSize);
            int max = Math.max(core, maxPoolSize);
            this.executor = new ThreadPoolExecutor(
                core,
                max,
                30L,
                TimeUnit.SECONDS,
                new SynchronousQueue<>(),
                runnable -> {
                    Thread thread = new Thread(runnable, "ai-stream-" + threadSequence.getAndIncrement());
                    thread.setDaemon(true);
                    return thread;
                },
                new ThreadPoolExecutor.AbortPolicy()
            );
            stopped.set(false);
            accepting.set(true);
            running.set(true);
        }
    }

    @Override
    public void stop() {
        ThreadPoolExecutor pool;
        synchronized (lifecycleLock) {
            accepting.set(false);
            stopped.set(true);
            pool = this.executor;
            this.executor = null;
            if (pool != null) {
                pool.shutdown();
            } else if (!running.get()) {
                return;
            }
        }
        try {
            if (pool != null) {
                int timeoutSeconds = Math.max(1, drainSeconds);
                boolean drained = false;
                try {
                    drained = pool.awaitTermination(timeoutSeconds, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
                if (!drained) {
                    completeRemainingEmitters();
                    pool.shutdownNow();
                    try {
                        pool.awaitTermination(2L, TimeUnit.SECONDS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                }
            }
        } finally {
            completeRemainingEmitters();
            running.set(false);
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

    /** 较早停止 SSE 接收端，确保在数据库连接池/Redis 关闭前先完成在途流排水。 */
    @Override
    public int getPhase() {
        return Integer.MAX_VALUE - 1000;
    }

    public boolean isAccepting() {
        return accepting.get();
    }

    public int activeStreamCount() {
        return activeStreams.size();
    }

    @PostMapping(value = "/chat/stream", produces = { MediaType.TEXT_EVENT_STREAM_VALUE, MediaType.APPLICATION_JSON_VALUE })
    public Object stream(@RequestBody ChatRequestDTO request, Principal principal) {
        final String actor;
        try {
            required(request);
            actor = actor(principal);
            String question = Checks.text(request.getQuestion(), "问题", 2000);
            request.setQuestion(question);
            request.setConversationId(Checks.optional(request.getConversationId(), 128));
        } catch (AppException failure) {
            ControllerFailures.record(log, failure);
            return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(ApiResponses.rejected(failure));
        }
        SseEmitter emitter = createEmitter(120_000L);
        AtomicBoolean clientGone = new AtomicBoolean(false);
        ActiveStream active = new ActiveStream(emitter, clientGone);
        emitter.onCompletion(() -> {
            clientGone.set(true);
            activeStreams.remove(active);
        });
        emitter.onTimeout(() -> {
            if (clientGone.compareAndSet(false, true)) {
                activeStreams.remove(active);
                completeQuietly(emitter);
            }
        });
        emitter.onError(error -> {
            clientGone.set(true);
            activeStreams.remove(active);
            log.debug("ai_stream_client_error diagnostic={}", FailureDiagnostics.describe(error));
        });

        Map<String, String> parentMdc = MDC.getCopyOfContextMap();
        boolean submitted = false;
        synchronized (lifecycleLock) {
            ThreadPoolExecutor pool = ensureRunningPoolLocked();
            if (accepting.get() && pool != null) {
                activeStreams.add(active);
                try {
                    // SynchronousQueue + AbortPolicy 非阻塞入池，持锁保证与 stop() 的 pool.shutdown() 原子互斥。
                    pool.execute(() -> runWithMdc(active, actor, request, parentMdc));
                    submitted = true;
                } catch (RuntimeException rejected) {
                    activeStreams.remove(active);
                }
            }
        }
        if (!submitted) {
            rejectBusy(emitter, clientGone, request);
        }
        return emitter;
    }

    /** 便于测试替换受控 SseEmitter 替身以断言完整事件序列和停机终态。 */
    protected SseEmitter createEmitter(long timeoutMs) {
        return new SseEmitter(timeoutMs);
    }

    private ThreadPoolExecutor ensureRunningPoolLocked() {
        ThreadPoolExecutor pool = this.executor;
        if (pool != null) return pool;
        if (stopped.get()) return null;
        start();
        return this.executor;
    }

    private void rejectBusy(SseEmitter emitter, AtomicBoolean clientGone, ChatRequestDTO request) {
        send(emitter, clientGone, "failed", envelope(request.getConversationId(), "FULL_RESPONSE", null, "AI_STREAM_BUSY"));
        if (clientGone.compareAndSet(false, true)) {
            completeQuietly(emitter);
        }
    }

    private void completeRemainingEmitters() {
        for (ActiveStream active : List.copyOf(activeStreams)) {
            activeStreams.remove(active);
            if (active.clientGone().compareAndSet(false, true)) {
                completeQuietly(active.emitter());
            }
        }
    }

    private void completeQuietly(SseEmitter emitter) {
        try {
            emitter.complete();
        } catch (RuntimeException ignored) {}
    }

    private void runWithMdc(ActiveStream active, String actor, ChatRequestDTO request, Map<String, String> parentMdc) {
        Map<String, String> previousMdc = MDC.getCopyOfContextMap();
        try {
            if (parentMdc == null || parentMdc.isEmpty()) MDC.clear();
            else MDC.setContextMap(parentMdc);
            run(active, actor, request);
        } finally {
            if (previousMdc == null || previousMdc.isEmpty()) MDC.clear();
            else MDC.setContextMap(previousMdc);
        }
    }

    private void run(ActiveStream active, String actor, ChatRequestDTO request) {
        SseEmitter emitter = active.emitter();
        AtomicBoolean clientGone = active.clientGone();
        AtomicReference<String> activeConversationId = new AtomicReference<>(request.getConversationId());
        try {
            ChatResult result = shopping.chatStream(
                actor,
                request.getConversationId(),
                request.getQuestion(),
                conversationId -> {
                    activeConversationId.set(conversationId);
                    send(emitter, clientGone, "started", envelope(conversationId, "FULL_RESPONSE", null, null));
                },
                stage -> send(emitter, clientGone, "stage", envelope(activeConversationId.get(), "FULL_RESPONSE", Map.of("stage", stage), null)),
                delta -> send(emitter, clientGone, "delta", envelope(activeConversationId.get(), "STREAMING", Map.of("text", delta), null)),
                previewItems -> {
                    if (previewItems != null && !previewItems.isEmpty()) {
                        send(
                            emitter,
                            clientGone,
                            "proposal_preview",
                            envelope(activeConversationId.get(), "STREAMING", Map.of("items", proposalItems(previewItems), "preview", true), null)
                        );
                    }
                },
                bytes -> send(emitter, clientGone, "progress", envelope(activeConversationId.get(), "FULL_RESPONSE", Map.of("bytes", bytes), null))
            );
            send(emitter, clientGone, "completed", envelope(result.conversationId(), "FULL_RESPONSE", response(result), null));
        } catch (AiTurnCancelledException cancelled) {
            send(emitter, clientGone, "cancelled", envelope(activeConversationId.get(), "FULL_RESPONSE", null, "CANCELLED"));
        } catch (AppException failure) {
            ControllerFailures.record(log, failure);
            send(emitter, clientGone, "failed", envelope(activeConversationId.get(), "FULL_RESPONSE", null, failure.getCode()));
        } catch (RuntimeException failure) {
            ControllerFailures.unexpected(log, failure);
            send(emitter, clientGone, "failed", envelope(activeConversationId.get(), "FULL_RESPONSE", null, "UN_ERROR"));
        } finally {
            activeStreams.remove(active);
            if (clientGone.compareAndSet(false, true)) {
                completeQuietly(emitter);
            }
        }
    }

    private void send(SseEmitter emitter, AtomicBoolean clientGone, String event, Object data) {
        if (clientGone.get()) return;
        try {
            emitter.send(SseEmitter.event().name(event).data(data));
        } catch (Exception error) {
            if (clientGone.compareAndSet(false, true)) {
                log.debug("ai_stream_send_failed event={} diagnostic={}", event, FailureDiagnostics.describe(error));
                completeQuietly(emitter);
            }
        }
    }

    private LinkedHashMap<String, Object> envelope(String conversationId, String mode, Object data, String errorCode) {
        LinkedHashMap<String, Object> payload = new LinkedHashMap<>();
        payload.put("conversationId", conversationId);
        payload.put("mode", mode);
        payload.put("data", data);
        payload.put("errorCode", errorCode);
        return payload;
    }

    private ChatResponseDTO response(ChatResult result) {
        var answer = result.answer();
        return ChatResponseDTO.builder()
            .conversationId(result.conversationId())
            .answer(answer.answer())
            .mode(answer.mode())
            .retrievalMode(answer.retrievalMode())
            .warning(answer.warning())
            .citations(
                answer
                    .citations()
                    .stream()
                    .map(c -> CitationResponseDTO.builder().documentId(c.documentId()).title(c.title()).snippet(c.snippet()).build())
                    .toList()
            )
            .proposal(proposal(result.proposal()))
            .latencyMs(answer.latencyMs())
            .build();
    }

    private ProposalResponseDTO proposal(ProposalVO proposal) {
        if (proposal == null) return null;
        return ProposalResponseDTO.builder()
            .id(proposal.id())
            .status(proposal.status())
            .expiresAt(proposal.expiresAt())
            .items(proposalItems(proposal.items()))
            .build();
    }

    private List<ProposalItemResponseDTO> proposalItems(List<ProposalItemVO> items) {
        return items
            .stream()
            .map(item ->
                ProposalItemResponseDTO.builder()
                    .skuId(item.skuId())
                    .productId(item.productId())
                    .merchantId(item.merchantId())
                    .title(item.title())
                    .specKey(item.specKey())
                    .imageUrl(item.imageUrl())
                    .priceCent(item.priceCent())
                    .quoteVersion(item.quoteVersion())
                    .quantity(item.quantity())
                    .detailAvailable(true)
                    .reason(item.reason() == null ? "" : item.reason())
                    .build()
            )
            .toList();
    }

    private record ActiveStream(SseEmitter emitter, AtomicBoolean clientGone) {}
}
