package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;
import static cn.bugstack.ai.trigger.http.RequestInputs.required;

import cn.bugstack.ai.api.dto.AiTurnDiagnosticsResponseDTO;
import cn.bugstack.ai.api.dto.ChatRequestDTO;
import cn.bugstack.ai.api.dto.ChatResponseDTO;
import cn.bugstack.ai.api.dto.CitationResponseDTO;
import cn.bugstack.ai.api.dto.MessageBlockResponseDTO;
import cn.bugstack.ai.api.dto.ProposalItemResponseDTO;
import cn.bugstack.ai.api.dto.ProposalResponseDTO;
import cn.bugstack.ai.api.dto.UiStateDTO;
import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.cases.shoppingai.IShoppingAiCase;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamBlockEventVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamStageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.Arrays;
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
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongConsumer;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import lombok.extern.slf4j.Slf4j;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.SmartLifecycle;
import org.springframework.http.MediaType;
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
    private static final int DEFAULT_MAX_STREAMS_PER_USER = 4;
    private static final int STATE_NEW = 0;
    private static final int STATE_ACTIVE = 1;
    private static final int STATE_CLOSED = 2;
    private static final Pattern SAFE_CONVERSATION_ID = Pattern.compile("^[A-Za-z0-9_-]{1,128}$");
    private static final Set<String> SAFE_ERROR_CODES = buildSafeErrorCodes();
    private static final Map<String, String> SAFE_ERROR_MESSAGES = buildSafeErrorMessages();

    @Resource
    private IShoppingAiCase shopping;

    @Value("${campus.ai.stream.core-pool-size:4}")
    private int corePoolSize = DEFAULT_CORE_POOL_SIZE;

    @Value("${campus.ai.stream.max-pool-size:32}")
    private int maxPoolSize = DEFAULT_MAX_POOL_SIZE;

    @Value("${campus.ai.stream.drain-seconds:15}")
    private int drainSeconds = DEFAULT_DRAIN_SECONDS;

    @Value("${campus.ai.stream.max-streams-per-user:4}")
    private int maxStreamsPerUser = DEFAULT_MAX_STREAMS_PER_USER;

    private final Object lifecycleLock = new Object();
    private final Object drainLock = new Object();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean accepting = new AtomicBoolean(false);
    private final AtomicBoolean stopped = new AtomicBoolean(false);
    private final AtomicInteger threadSequence = new AtomicInteger(1);
    private final Set<ActiveStream> activeStreams = ConcurrentHashMap.newKeySet();
    private final ConcurrentHashMap<String, Set<ActiveStream>> userActiveStreams = new ConcurrentHashMap<>();
    private volatile ThreadPoolExecutor executor;

    @Autowired
    public AiStreamEndpoint() {}

    /** 测试与显式装配构造器：立即启动有界 SSE 执行池。 */
    public AiStreamEndpoint(IShoppingAiCase shopping, int corePoolSize, int maxPoolSize, int drainSeconds) {
        this(shopping, corePoolSize, maxPoolSize, drainSeconds, DEFAULT_MAX_STREAMS_PER_USER);
    }

    /** 测试与显式装配构造器：支持配置单用户并发 AI 流上限并立即启动有界执行池。 */
    public AiStreamEndpoint(IShoppingAiCase shopping, int corePoolSize, int maxPoolSize, int drainSeconds, int maxStreamsPerUser) {
        this.shopping = shopping;
        this.corePoolSize = Math.max(1, corePoolSize);
        this.maxPoolSize = Math.max(this.corePoolSize, maxPoolSize);
        this.drainSeconds = Math.max(1, drainSeconds);
        this.maxStreamsPerUser = Math.max(1, maxStreamsPerUser);
        start();
    }

    private static Set<String> buildSafeErrorCodes() {
        return Arrays.stream(ResponseCode.values()).map(ResponseCode::getCode).collect(Collectors.toUnmodifiableSet());
    }

    /** 受控静态买家友好文案映射：仅按白名单错误码查表，绝不透传底层异常消息。 */
    private static Map<String, String> buildSafeErrorMessages() {
        Map<String, String> messages = new LinkedHashMap<>();
        for (ResponseCode code : ResponseCode.values()) {
            messages.put(code.getCode(), code.getInfo());
        }
        messages.put(ResponseCode.STATE_CONFLICT.getCode(), "当前会话正在生成回复，请等待本轮完成或停止后再提问");
        messages.put(ResponseCode.REQUEST_CONFLICT.getCode(), "该推荐方案已确认加入购物车，不能更改所选商品");
        return Map.copyOf(messages);
    }

    @Override
    public void start() {
        // 统一锁顺序 drainLock -> lifecycleLock，避免 start() 与并发 stop() 排水收尾交错。
        synchronized (drainLock) {
            synchronized (lifecycleLock) {
                startLocked();
            }
        }
    }

    private void startLocked() {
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
            } else if (!running.get() && activeStreams.isEmpty()) {
                return;
            }
        }
        // 使用独立 drainLock 串行化排水收尾，防止并发 stop() 抢先强制关闭仍在优雅排水的活跃流。
        synchronized (drainLock) {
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
                synchronized (lifecycleLock) {
                    if (this.executor == null && stopped.get()) {
                        completeRemainingEmitters();
                        running.set(false);
                    }
                }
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

    public int activeStreamCount(String userId) {
        if (userId == null) return 0;
        Set<ActiveStream> userSet = userActiveStreams.get(userId);
        return userSet == null ? 0 : userSet.size();
    }

    public int trackedUserCount() {
        return userActiveStreams.size();
    }

    @PostMapping(value = "/chat/stream", produces = { MediaType.TEXT_EVENT_STREAM_VALUE, MediaType.APPLICATION_JSON_VALUE })
    public Object stream(@RequestBody ChatRequestDTO request, Principal principal) {
        required(request);
        String actor = actor(principal);
        String question = Checks.text(request.getQuestion(), "问题", 2000);
        request.setQuestion(question);
        String convId = Checks.optional(request.getConversationId(), 64);
        if (convId != null && convId.chars().anyMatch(c -> c < 32 || c == 127)) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
        request.setConversationId(convId);

        SseEmitter emitter = createEmitter(120_000L);
        ActiveStream active = new ActiveStream(actor, emitter, convId);
        emitter.onCompletion(() -> {
            active.clientGone.set(true);
            unregister(active);
        });
        emitter.onTimeout(() -> {
            try {
                sendError(active, "error", active.conversationId.get(), ResponseCode.AI_UNAVAILABLE.getCode());
            } catch (RuntimeException ignored) {
                // 连接已关闭时静默收尾
            } finally {
                unregister(active);
                completeOnce(active);
            }
        });
        emitter.onError(error -> {
            active.clientGone.set(true);
            unregister(active);
            log.debug("ai_stream_client_error diagnostic={}", FailureDiagnostics.describe(error));
        });

        Map<String, String> parentMdc = MDC.getCopyOfContextMap();
        synchronized (lifecycleLock) {
            ThreadPoolExecutor pool = ensureRunningPoolLocked();
            if (!accepting.get() || pool == null) {
                throw new AppException(ResponseCode.SERVICE_UNAVAILABLE);
            }
            if (active.clientGone.get() || !tryRegister(active)) {
                throw AppException.rateLimited(ResponseCode.AI_STREAM_BUSY, 3L);
            }
            try {
                // SynchronousQueue + AbortPolicy 非阻塞入池，持锁保证与 stop() 的 pool.shutdown() 原子互斥。
                pool.execute(() -> runWithMdc(active, actor, request, parentMdc));
            } catch (RuntimeException rejected) {
                unregister(active);
                throw AppException.rateLimited(ResponseCode.AI_STREAM_BUSY, 3L, rejected);
            } catch (Error fatal) {
                unregister(active);
                throw fatal;
            }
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
        startLocked();
        return this.executor;
    }

    /** 原子登记用户活跃 AI 流；超过单用户并发上限或已关闭时拒绝登记且不留空桶。 */
    private boolean tryRegister(ActiveStream active) {
        int cap = Math.max(1, maxStreamsPerUser);
        AtomicBoolean admitted = new AtomicBoolean(false);
        userActiveStreams.compute(active.userId, (uid, existing) -> {
            if (active.registrationState.get() != STATE_NEW) {
                return existing;
            }
            if (existing != null && existing.size() >= cap) {
                return existing;
            }
            if (!active.registrationState.compareAndSet(STATE_NEW, STATE_ACTIVE)) {
                return existing;
            }
            Set<ActiveStream> target = existing != null ? existing : ConcurrentHashMap.newKeySet();
            target.add(active);
            activeStreams.add(active);
            admitted.set(true);
            return target;
        });
        return admitted.get();
    }

    /** 幂等原子注销活跃流；在 onCompletion / onTimeout / onError / finally / stop 任一路径均可安全重复调用。 */
    private void unregister(ActiveStream active) {
        if (active == null) return;
        if (active.registrationState.getAndSet(STATE_CLOSED) != STATE_ACTIVE) {
            return;
        }
        userActiveStreams.computeIfPresent(active.userId, (uid, set) -> {
            set.remove(active);
            activeStreams.remove(active);
            return set.isEmpty() ? null : set;
        });
        activeStreams.remove(active);
    }

    private void completeRemainingEmitters() {
        for (ActiveStream active : List.copyOf(activeStreams)) {
            unregister(active);
            completeOnce(active);
        }
        userActiveStreams.clear();
    }

    private void completeOnce(ActiveStream active) {
        synchronized (active.sendLock) {
            if (active.clientGone.compareAndSet(false, true)) {
                completeQuietly(active.emitter);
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
        AtomicReference<String> activeConversationId = new AtomicReference<>(request.getConversationId());
        try {
            Consumer<String> readyCb = conversationId -> {
                activeConversationId.set(conversationId);
                active.conversationId.set(conversationId);
                sendEvent(active, "started", conversationId, "FULL_RESPONSE", null, null, false);
            };
            Consumer<String> stageCb = stage -> sendStageEvent(active, activeConversationId.get(), AiStreamStageVO.of(stage));
            Consumer<AiStreamStageVO> stageEventCb = stageEvent -> sendStageEvent(active, activeConversationId.get(), stageEvent);
            Consumer<String> deltaCb = delta -> sendEvent(active, "delta", activeConversationId.get(), "STREAMING", Map.of("text", delta), null, false);
            Consumer<List<ProposalItemVO>> previewCb = previewItems -> {
                if (previewItems != null && !previewItems.isEmpty()) {
                    LinkedHashMap<String, Object> previewData = new LinkedHashMap<>();
                    previewData.put("items", proposalItems(previewItems));
                    previewData.put("preview", true);
                    previewData.put("verificationStage", "SNAPSHOT");
                    previewData.put("commitReady", false);
                    sendEvent(active, "proposal_preview", activeConversationId.get(), "STREAMING", previewData, null, false);
                }
            };
            Consumer<AiStreamResetVO> resetCb = reset -> {
                if (reset != null) {
                    LinkedHashMap<String, Object> resetData = new LinkedHashMap<>();
                    resetData.put("reason", reset.reason());
                    resetData.put("clearPreview", reset.clearPreview());
                    resetData.put("replacementText", reset.replacementText());
                    if (reset.replacementBlocks() != null && !reset.replacementBlocks().isEmpty()) {
                        resetData.put("replacementBlocks", messageBlocks(reset.replacementBlocks()));
                    }
                    sendEvent(active, "reset", activeConversationId.get(), "STREAMING", resetData, null, true);
                }
            };
            Consumer<AiStreamBlockEventVO> blockEventCb = blockEvent -> {
                if (blockEvent == null) return;
                LinkedHashMap<String, Object> blockData = new LinkedHashMap<>();
                blockData.put("blockId", blockEvent.blockId());
                blockData.put("index", blockEvent.index());
                blockData.put("kind", blockEvent.kind());
                blockData.put("status", blockEvent.status());
                if (blockEvent.component() != null) {
                    blockData.put("component", blockEvent.component());
                }
                if (AiStreamBlockEventVO.EVENT_BLOCK_DELTA.equals(blockEvent.eventType())) {
                    blockData.put("text", blockEvent.text());
                } else if (AiStreamBlockEventVO.EVENT_UI_BLOCK.equals(blockEvent.eventType())) {
                    blockData.put("props", blockEvent.props());
                    blockData.put("commitReady", blockEvent.commitReady());
                } else if (!blockEvent.props().isEmpty()) {
                    blockData.put("props", blockEvent.props());
                }
                sendEvent(active, blockEvent.eventType(), activeConversationId.get(), "STREAMING", blockData, null, false);
            };
            LongConsumer progressCb = bytes -> sendEvent(active, "progress", activeConversationId.get(), "FULL_RESPONSE", Map.of("bytes", bytes), null, false);
            AiUiStateVO uiState = toUiState(request.getUiState());
            BooleanSupplier clientCancelled = active.clientGone::get;
            if (shopping.supportsAgentV5()) {
                Consumer<cn.bugstack.ai.domain.shoppingai.model.valobj.AiAgentStreamEventVO> agentEventCb = ev -> {
                    if (ev == null || ev.type().isEmpty()) return;
                    sendEvent(active, ev.type(), activeConversationId.get(), "AGENT_V5", ev.payload(), null, false);
                };
                ChatResult result = shopping.chatAgentStream(
                    actor,
                    request.getConversationId(),
                    request.getQuestion(),
                    uiState,
                    readyCb,
                    agentEventCb,
                    clientCancelled
                );
                sendEvent(active, "done", result.conversationId(), "AGENT_V5", response(result), null, false);
                return;
            }
            ChatResult result = shopping.supportsStreamCancellation()
                ? shopping.chatStream(
                      actor,
                      request.getConversationId(),
                      request.getQuestion(),
                      uiState,
                      readyCb,
                      stageEventCb,
                      deltaCb,
                      previewCb,
                      resetCb,
                      blockEventCb,
                      progressCb,
                      clientCancelled
                  )
                : shopping.supportsStreamStageTelemetry()
                  ? shopping.chatStream(
                        actor,
                        request.getConversationId(),
                        request.getQuestion(),
                        uiState,
                        readyCb,
                        stageEventCb,
                        deltaCb,
                        previewCb,
                        resetCb,
                        blockEventCb,
                        progressCb
                    )
                  : shopping.supportsStreamBlocks()
                    ? shopping.chatStream(
                          actor,
                          request.getConversationId(),
                          request.getQuestion(),
                          readyCb,
                          stageCb,
                          deltaCb,
                          previewCb,
                          resetCb,
                          blockEventCb,
                          progressCb
                      )
                    : shopping.supportsStreamReset()
                      ? shopping.chatStream(
                            actor,
                            request.getConversationId(),
                            request.getQuestion(),
                            readyCb,
                            stageCb,
                            deltaCb,
                            previewCb,
                            resetCb,
                            progressCb
                        )
                      : shopping.chatStream(actor, request.getConversationId(), request.getQuestion(), readyCb, stageCb, deltaCb, previewCb, progressCb);
            sendEvent(active, "completed", result.conversationId(), "FULL_RESPONSE", response(result), null, false);
        } catch (AiTurnCancelledException cancelled) {
            sendError(active, "cancelled", activeConversationId.get(), ResponseCode.AI_TURN_CANCELLED.getCode());
        } catch (AppException failure) {
            ControllerFailures.record(log, failure);
            sendError(active, "error", activeConversationId.get(), failure.getCode());
        } catch (RuntimeException failure) {
            ControllerFailures.unexpected(log, failure);
            sendError(active, "error", activeConversationId.get(), ResponseCode.UN_ERROR.getCode());
        } catch (Error failure) {
            log.error("ai_stream_fatal_error diagnostic={}", FailureDiagnostics.describe(failure));
            sendError(active, "error", activeConversationId.get(), ResponseCode.UN_ERROR.getCode());
            throw failure;
        } finally {
            unregister(active);
            completeOnce(active);
        }
    }

    /** 在连接级发送锁内分配单调 seq 与 revision 并发送 SSE v2 信封；reset 事件严格将 revision + 1。 */
    private void sendEvent(ActiveStream active, String event, String conversationId, String mode, Object data, String errorCode, boolean bumpRevision) {
        synchronized (active.sendLock) {
            if (active.clientGone.get()) return;
            int rev = bumpRevision ? active.revision.incrementAndGet() : active.revision.get();
            long seq = active.seq.incrementAndGet();
            LinkedHashMap<String, Object> payload = envelope(conversationId, mode, data, errorCode, seq, rev);
            try {
                active.emitter.send(SseEmitter.event().name(event).data(payload));
            } catch (Exception error) {
                if (active.clientGone.compareAndSet(false, true)) {
                    log.debug("ai_stream_send_failed event={} diagnostic={}", event, FailureDiagnostics.describe(error));
                    unregister(active);
                    completeQuietly(active.emitter);
                }
            }
        }
    }

    /** 发送白名单化的事实阶段遥测事件，省略 null 可选字段，绝不透出原始提问、SQL、URL 或内部文档标题。 */
    private void sendStageEvent(ActiveStream active, String conversationId, AiStreamStageVO rawStage) {
        if (rawStage == null) return;
        AiStreamStageVO safe = AiStreamStageVO.of(rawStage.stage(), rawStage.detail(), rawStage.candidateCount(), rawStage.merchantCount());
        if (safe == null) return;
        LinkedHashMap<String, Object> stageData = new LinkedHashMap<>();
        stageData.put("stage", safe.stage());
        if (safe.detail() != null) {
            stageData.put("detail", safe.detail());
        }
        if (safe.candidateCount() != null) {
            stageData.put("candidateCount", safe.candidateCount());
        }
        if (safe.merchantCount() != null) {
            stageData.put("merchantCount", safe.merchantCount());
        }
        sendEvent(active, "stage", conversationId, "FULL_RESPONSE", stageData, null, false);
    }

    private static AiUiStateVO toUiState(UiStateDTO raw) {
        if (raw == null) return null;
        return AiUiStateVO.of(raw.getSelectedSkuIds(), raw.getItemQuantities(), raw.getActiveCanvasTab(), raw.getCanvasVariables());
    }

    /** 构造受控错误/取消 SSE v2 信封：仅白名单错误码与安全会话 ID，绝不透出异常消息、堆栈、SQL、URL 或凭据。 */
    private void sendError(ActiveStream active, String event, String conversationId, String rawErrorCode) {
        sendEvent(active, event, sanitizeConversationId(conversationId), "FULL_RESPONSE", null, sanitizeErrorCode(rawErrorCode), false);
    }

    private static String sanitizeErrorCode(String rawCode) {
        return rawCode != null && SAFE_ERROR_CODES.contains(rawCode) ? rawCode : ResponseCode.UN_ERROR.getCode();
    }

    private static String sanitizeConversationId(String rawConversationId) {
        if (rawConversationId == null || rawConversationId.isEmpty()) return null;
        return SAFE_CONVERSATION_ID.matcher(rawConversationId).matches() ? rawConversationId : null;
    }

    private LinkedHashMap<String, Object> envelope(String conversationId, String mode, Object data, String errorCode, long seq, int revision) {
        LinkedHashMap<String, Object> payload = new LinkedHashMap<>();
        payload.put("schemaVersion", 2);
        payload.put("seq", seq);
        payload.put("revision", revision);
        payload.put("conversationId", conversationId);
        payload.put("mode", mode);
        payload.put("data", data);
        payload.put("errorCode", errorCode);
        if (errorCode != null) {
            String safeInfo = SAFE_ERROR_MESSAGES.getOrDefault(errorCode, ResponseCode.UN_ERROR.getInfo());
            payload.put("code", errorCode);
            payload.put("info", safeInfo);
            payload.put("errorMessage", safeInfo);
            payload.put("traceId", TraceIds.current());
        }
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
            .budgetMaxCent(answer.budgetMaxCent())
            .blocks(messageBlocks(answer.blocks()))
            .diagnostics(diagnosticsDto(answer.diagnostics()))
            .build();
    }

    private static AiTurnDiagnosticsResponseDTO diagnosticsDto(cn.bugstack.ai.domain.shoppingai.model.valobj.AiTurnDiagnosticsVO d) {
        if (d == null) return null;
        return AiTurnDiagnosticsResponseDTO.builder()
            .answerSource(d.answerSource())
            .fallbackReason(d.fallbackReason())
            .genUiParseStatus(d.genUiParseStatus())
            .droppedBlockCount(d.droppedBlockCount())
            .providerHost(d.providerHost())
            .model(d.model())
            .promptTokens(d.promptTokens())
            .completionTokens(d.completionTokens())
            .reasoningTokens(d.reasoningTokens())
            .totalTokens(d.totalTokens())
            .upstreamHttpStatus(d.upstreamHttpStatus())
            .llmCalls(d.llmCalls())
            .primaryLlmCalls(d.primaryLlmCalls())
            .auxLlmCalls(d.auxLlmCalls())
            .upstreamHttpRequests(d.upstreamHttpRequests())
            .retryCount(d.retryCount())
            .succeededCalls(d.succeededCalls())
            .failedCalls(d.failedCalls())
            .usageMissingCalls(d.usageMissingCalls())
            .usageStatus(d.usageStatus())
            .usageSource(d.usageSource())
            .mode(d.mode())
            .warning(d.warning())
            .vectorDegraded(d.vectorDegraded())
            .vectorDegradeReason(d.vectorDegradeReason())
            .build();
    }

    private List<MessageBlockResponseDTO> messageBlocks(List<MessageBlockVO> blocks) {
        if (blocks == null || blocks.isEmpty()) return List.of();
        return blocks
            .stream()
            .filter(b -> b != null)
            .map(b ->
                MessageBlockResponseDTO.builder()
                    .id(b.id())
                    .kind(b.kind())
                    .text(b.isMarkdown() ? b.text() : null)
                    .component(b.isUi() ? b.component() : null)
                    .status(b.status())
                    .props(b.isUi() ? b.props() : null)
                    .build()
            )
            .toList();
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
                    .available(item.available())
                    .build()
            )
            .toList();
    }

    private static final class ActiveStream {

        private final String userId;
        private final SseEmitter emitter;
        private final AtomicReference<String> conversationId;
        private final AtomicBoolean clientGone = new AtomicBoolean(false);
        private final AtomicInteger registrationState = new AtomicInteger(STATE_NEW);
        private final AtomicLong seq = new AtomicLong(0L);
        private final AtomicInteger revision = new AtomicInteger(1);
        private final Object sendLock = new Object();

        private ActiveStream(String userId, SseEmitter emitter, String initialConversationId) {
            this.userId = userId;
            this.emitter = emitter;
            this.conversationId = new AtomicReference<>(initialConversationId);
        }
    }
}
