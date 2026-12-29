package cn.bugstack.ai.infrastructure.gateway;

import cn.bugstack.ai.infrastructure.gateway.dto.AiGatewayDTO;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongConsumer;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Python AI 流式 SSE 协议有界解析器：
 * 负责增量 UTF-8 跨分片解码、WHATWG CRLF/LF/CR 行尾规整、单行/单事件/总字节/事件名/坏帧洪泛硬上限、
 * 非终态坏帧隔离以及背压感知的 StreamChunkQueue 总超时约束。
 */
final class AiSseStreamParser {

    static final int DEFAULT_MAX_SSE_LINE_CHARS = 65_536;
    static final int DEFAULT_MAX_SSE_EVENT_CHARS = 262_144;
    static final long DEFAULT_MAX_SSE_TOTAL_BYTES = 4_194_304L;
    static final int MAX_SSE_EVENT_NAME_CHARS = 64;
    static final int MAX_MALFORMED_SSE_FRAMES = 16;

    private static final int MIN_SSE_LINE_CHARS = 1024;
    private static final int CHAR_DECODE_BUFFER_SIZE = 1024;
    private static final int MAX_PREVIEW_RECOMMENDATIONS = 12;
    private static final int MAX_SKU_ID_CHARS = 64;
    private static final int MAX_REASON_OR_NOTE_CHARS = 300;
    private static final byte[] EMPTY_BYTES = new byte[0];

    private final Logger log;

    AiSseStreamParser(Logger log) {
        this.log = log == null ? LoggerFactory.getLogger(AiSseStreamParser.class) : log;
    }

    /** 单次流式会话的内存与吞吐上限快照；按行 <= 事件 <= 总字节单调收紧。 */
    record Limits(int maxLineChars, int maxEventChars, long maxTotalBytes) {
        Limits {
            maxLineChars = Math.max(MIN_SSE_LINE_CHARS, maxLineChars);
            maxEventChars = Math.max(maxLineChars, maxEventChars);
            maxTotalBytes = Math.max(maxEventChars, maxTotalBytes);
        }
    }

    /**
     * 在总超时截止时间前增量消费 SSE 字节流并返回最终 completed 答案；
     * 任一安全上限越界或下游发送 failed 事件均快速以 AI_UNAVAILABLE 中止。
     */
    AiGatewayDTO.Answer readSseAnswer(
        StreamChunkQueue stream,
        long deadlineNanos,
        ObjectMapper mapper,
        Limits limits,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener
    ) throws IOException, InterruptedException {
        return readSseAnswer(stream, deadlineNanos, mapper, limits, progress, deltaListener, proposalPreviewListener, null);
    }

    AiGatewayDTO.Answer readSseAnswer(
        StreamChunkQueue stream,
        long deadlineNanos,
        ObjectMapper mapper,
        Limits limits,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener,
        Consumer<AiGatewayDTO.StreamReset> resetListener
    ) throws IOException, InterruptedException {
        return readSseAnswer(stream, deadlineNanos, mapper, limits, progress, deltaListener, proposalPreviewListener, resetListener, null);
    }

    AiGatewayDTO.Answer readSseAnswer(
        StreamChunkQueue stream,
        long deadlineNanos,
        ObjectMapper mapper,
        Limits limits,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener,
        Consumer<AiGatewayDTO.StreamReset> resetListener,
        Consumer<AiGatewayDTO.StreamBlockEvent> blockEventListener
    ) throws IOException, InterruptedException {
        return readSseAnswer(stream, deadlineNanos, mapper, limits, progress, deltaListener, proposalPreviewListener, resetListener, blockEventListener, null);
    }

    AiGatewayDTO.Answer readSseAnswer(
        StreamChunkQueue stream,
        long deadlineNanos,
        ObjectMapper mapper,
        Limits limits,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener,
        Consumer<AiGatewayDTO.StreamReset> resetListener,
        Consumer<AiGatewayDTO.StreamBlockEvent> blockEventListener,
        Consumer<AiGatewayDTO.StreamStage> stageListener
    ) throws IOException, InterruptedException {
        return readSseAnswer(
            stream,
            deadlineNanos,
            mapper,
            limits,
            progress,
            deltaListener,
            proposalPreviewListener,
            resetListener,
            blockEventListener,
            stageListener,
            null
        );
    }

    /**
     * 在总超时截止时间前增量消费 SSE v2 字节流并返回最终 completed 答案；
     * 同时支持解析块级 GenUI 事件、事实阶段遥测 event: stage、标准 event: reset 与即时取消信号传播。
     */
    AiGatewayDTO.Answer readSseAnswer(
        StreamChunkQueue stream,
        long deadlineNanos,
        ObjectMapper mapper,
        Limits limits,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener,
        Consumer<AiGatewayDTO.StreamReset> resetListener,
        Consumer<AiGatewayDTO.StreamBlockEvent> blockEventListener,
        Consumer<AiGatewayDTO.StreamStage> stageListener,
        BooleanSupplier cancelled
    ) throws IOException, InterruptedException {
        CharsetDecoder decoder = StandardCharsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPLACE)
            .onUnmappableCharacter(CodingErrorAction.REPLACE);
        StringBuilder currentLine = new StringBuilder(256);
        SseParseState state = new SseParseState();
        byte[] carry = EMPTY_BYTES;
        CharBuffer chars = CharBuffer.allocate(CHAR_DECODE_BUFFER_SIZE);
        long totalBytes = 0L;
        while (true) {
            if (cancelled != null && cancelled.getAsBoolean()) {
                stream.close();
                throw new CancellationException("AI stream cancelled");
            }
            byte[] chunk = stream.poll(deadlineNanos, cancelled);
            boolean eof = chunk == null;
            if (!eof) {
                totalBytes += chunk.length;
                if (totalBytes > limits.maxTotalBytes()) {
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
            }
            ByteBuffer input;
            if (eof) {
                input = ByteBuffer.wrap(carry);
                carry = EMPTY_BYTES;
            } else if (carry.length == 0) {
                input = ByteBuffer.wrap(chunk);
            } else {
                byte[] combined = new byte[carry.length + chunk.length];
                System.arraycopy(carry, 0, combined, 0, carry.length);
                System.arraycopy(chunk, 0, combined, carry.length, chunk.length);
                input = ByteBuffer.wrap(combined);
                carry = EMPTY_BYTES;
            }
            while (true) {
                var result = decoder.decode(input, chars, eof);
                chars.flip();
                AiGatewayDTO.Answer answer = drainDecodedChars(
                    mapper,
                    chars,
                    currentLine,
                    state,
                    limits,
                    progress,
                    deltaListener,
                    proposalPreviewListener,
                    resetListener,
                    blockEventListener,
                    stageListener
                );
                if (answer != null) return answer;
                chars.clear();
                if (result.isUnderflow()) break;
            }
            if (!eof && input.hasRemaining()) {
                carry = new byte[input.remaining()];
                input.get(carry);
            }
            if (eof) {
                while (true) {
                    var flushResult = decoder.flush(chars);
                    chars.flip();
                    AiGatewayDTO.Answer answer = drainDecodedChars(
                        mapper,
                        chars,
                        currentLine,
                        state,
                        limits,
                        progress,
                        deltaListener,
                        proposalPreviewListener,
                        resetListener,
                        blockEventListener,
                        stageListener
                    );
                    if (answer != null) return answer;
                    chars.clear();
                    if (flushResult.isUnderflow()) break;
                }
                if (!currentLine.isEmpty()) {
                    String trailing = currentLine.toString();
                    currentLine.setLength(0);
                    AiGatewayDTO.Answer last = processSseLine(
                        mapper,
                        trailing,
                        state,
                        limits.maxEventChars(),
                        progress,
                        deltaListener,
                        proposalPreviewListener,
                        resetListener,
                        blockEventListener,
                        stageListener
                    );
                    if (last != null) return last;
                }
                return consumeStreamEvent(mapper, state, progress, deltaListener, proposalPreviewListener, resetListener, blockEventListener, stageListener);
            }
        }
    }

    /** 增量切分 CRLF / LF / CR（兼容跨分片拆开的 \r 与 \n），并在字符落入缓冲前执行单行硬上限拦截。 */
    private AiGatewayDTO.Answer drainDecodedChars(
        ObjectMapper mapper,
        CharBuffer chars,
        StringBuilder currentLine,
        SseParseState state,
        Limits limits,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener,
        Consumer<AiGatewayDTO.StreamReset> resetListener,
        Consumer<AiGatewayDTO.StreamBlockEvent> blockEventListener,
        Consumer<AiGatewayDTO.StreamStage> stageListener
    ) throws IOException {
        while (chars.hasRemaining()) {
            char ch = chars.get();
            if (!state.streamStarted) {
                state.streamStarted = true;
                if (ch == '\uFEFF') continue;
            }
            if (state.pendingCr) {
                state.pendingCr = false;
                if (ch == '\n') continue;
            }
            if (ch == '\r' || ch == '\n') {
                state.pendingCr = ch == '\r';
                String line = currentLine.toString();
                currentLine.setLength(0);
                AiGatewayDTO.Answer answer = processSseLine(
                    mapper,
                    line,
                    state,
                    limits.maxEventChars(),
                    progress,
                    deltaListener,
                    proposalPreviewListener,
                    resetListener,
                    blockEventListener,
                    stageListener
                );
                if (answer != null) return answer;
            } else {
                if (currentLine.length() >= limits.maxLineChars()) {
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
                currentLine.append(ch);
            }
        }
        return null;
    }

    private AiGatewayDTO.Answer processSseLine(
        ObjectMapper mapper,
        String line,
        SseParseState state,
        int eventLimit,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener,
        Consumer<AiGatewayDTO.StreamReset> resetListener,
        Consumer<AiGatewayDTO.StreamBlockEvent> blockEventListener,
        Consumer<AiGatewayDTO.StreamStage> stageListener
    ) throws IOException {
        if (line.isEmpty()) {
            AiGatewayDTO.Answer answer = consumeStreamEvent(
                mapper,
                state,
                progress,
                deltaListener,
                proposalPreviewListener,
                resetListener,
                blockEventListener,
                stageListener
            );
            state.resetEvent();
            return answer;
        }
        // SSE 注释行（例如 :keep-alive）按规范直接忽略，不打断当前事件字段聚合。
        if (line.charAt(0) == ':') {
            return null;
        }
        int colon = line.indexOf(':');
        String field = colon >= 0 ? line.substring(0, colon) : line;
        String rawValue = colon >= 0 ? line.substring(colon + 1) : "";
        String value = !rawValue.isEmpty() && rawValue.charAt(0) == ' ' ? rawValue.substring(1) : rawValue;
        switch (field) {
            case "event" -> {
                String name = value.trim();
                if (name.length() > MAX_SSE_EVENT_NAME_CHARS) throw new AppException(ResponseCode.AI_UNAVAILABLE);
                state.event = name;
            }
            case "data" -> {
                long projected = (long) state.data.length() + (state.hasData ? 1L : 0L) + value.length();
                if (projected > eventLimit) throw new AppException(ResponseCode.AI_UNAVAILABLE);
                if (state.hasData) state.data.append('\n');
                state.data.append(value);
                state.hasData = true;
            }
            case "id", "retry" -> {
                // 单次流式桥接不执行自动重连，按 WHATWG SSE 规范吸收控制字段，不重置当前事件且不计入坏帧。
            }
            default -> {
                // 忽略规范允许的未知 SSE 扩展字段。
            }
        }
        return null;
    }

    private AiGatewayDTO.Answer consumeStreamEvent(
        ObjectMapper mapper,
        SseParseState state,
        LongConsumer progress,
        Consumer<String> deltaListener,
        Consumer<AiGatewayDTO.ProposalPreview> proposalPreviewListener,
        Consumer<AiGatewayDTO.StreamReset> resetListener,
        Consumer<AiGatewayDTO.StreamBlockEvent> blockEventListener,
        Consumer<AiGatewayDTO.StreamStage> stageListener
    ) throws IOException {
        String event = state.event;
        if (event == null || event.isBlank()) return null;
        // 下游失败事件直接中止，绝不解析或记录原始错误正文。
        if ("failed".equals(event)) throw new AppException(ResponseCode.AI_UNAVAILABLE);
        if ("started".equals(event)) return null;
        if (!state.hasData) {
            if ("completed".equals(event)) throw new AppException(ResponseCode.AI_UNAVAILABLE);
            return null;
        }
        String data = state.data.toString();
        if (data.isBlank()) {
            if ("completed".equals(event)) throw new AppException(ResponseCode.AI_UNAVAILABLE);
            return null;
        }
        return switch (event) {
            case "stage" -> {
                JsonNode stageNode = parseNonTerminalObjectFrame(mapper, state, "stage", data);
                if (stageNode != null && stageListener != null) {
                    String stageName = stageNode.path("stage").asText("").trim();
                    if (!stageName.isEmpty() && stageName.length() <= 32) {
                        String detail = stageNode.has("detail") && stageNode.get("detail").isTextual() ? stageNode.get("detail").asText() : null;
                        Integer candidateCount =
                            stageNode.has("candidateCount") && stageNode.get("candidateCount").isIntegralNumber()
                                ? stageNode.get("candidateCount").asInt()
                                : null;
                        Integer merchantCount =
                            stageNode.has("merchantCount") && stageNode.get("merchantCount").isIntegralNumber() ? stageNode.get("merchantCount").asInt() : null;
                        stageListener.accept(new AiGatewayDTO.StreamStage(stageName, detail, candidateCount, merchantCount));
                    }
                }
                yield null;
            }
            case "proposal_preview" -> {
                JsonNode previewNode = parseNonTerminalObjectFrame(mapper, state, "proposal_preview", data);
                if (previewNode != null && proposalPreviewListener != null) {
                    AiGatewayDTO.ProposalPreview preview = parseProposalPreview(previewNode);
                    if (preview != null && (!preview.recommendations().isEmpty() || !preview.note().isEmpty() || preview.budgetMaxCent() != null)) {
                        proposalPreviewListener.accept(preview);
                    }
                }
                yield null;
            }
            case "block_start", "block_delta", "ui_block", "block_end" -> {
                JsonNode blockNode = parseNonTerminalObjectFrame(mapper, state, event, data);
                if (blockNode != null && blockEventListener != null) {
                    AiGatewayDTO.StreamBlockEvent blockEvent = parseStreamBlockEvent(mapper, event, blockNode);
                    if (blockEvent != null) {
                        blockEventListener.accept(blockEvent);
                    }
                }
                yield null;
            }
            case "reset" -> {
                JsonNode resetNode = parseNonTerminalObjectFrame(mapper, state, "reset", data);
                if (resetNode != null && resetListener != null) {
                    String replacementText = resetNode.has("replacementText")
                        ? resetNode.path("replacementText").asText("")
                        : resetNode.path("text").asText("");
                    String reason = sanitizeResetReason(resetNode.path("reason").asText("STREAM_RECONCILED"));
                    boolean clearPreview = !resetNode.has("clearPreview") || resetNode.path("clearPreview").asBoolean(true);
                    int revision = Math.max(1, resetNode.path("revision").asInt(1));
                    List<AiGatewayDTO.MessageBlock> replacementBlocks = parseMessageBlocks(mapper, resetNode.path("replacementBlocks"));
                    resetListener.accept(new AiGatewayDTO.StreamReset(reason, clearPreview, replacementText, revision, replacementBlocks));
                }
                yield null;
            }
            case "delta" -> {
                JsonNode node = parseNonTerminalObjectFrame(mapper, state, "delta", data);
                if (node != null) {
                    String text = node.path("text").asText("");
                    boolean legacyReset = node.path("reset").asBoolean(false);
                    if (legacyReset && resetListener != null) {
                        String reason = sanitizeResetReason(node.path("reason").asText("LEGACY_DELTA_RESET"));
                        boolean clearPreview = !node.has("clearPreview") || node.path("clearPreview").asBoolean(true);
                        int revision = Math.max(1, node.path("revision").asInt(1));
                        resetListener.accept(new AiGatewayDTO.StreamReset(reason, clearPreview, text, revision));
                    } else if (!text.isEmpty() && deltaListener != null) {
                        deltaListener.accept(text);
                    }
                }
                yield null;
            }
            case "progress" -> {
                JsonNode node = parseNonTerminalObjectFrame(mapper, state, "progress", data);
                if (node != null) {
                    long bytes = node.path("bytes").asLong(-1);
                    if (bytes < 0) {
                        recordMalformedFrame(state, "progress", null);
                    } else if (progress != null) {
                        progress.accept(bytes);
                    }
                }
                yield null;
            }
            case "completed" -> {
                try {
                    JsonNode node = mapper.readTree(data);
                    if (node == null || !node.isObject()) throw new AppException(ResponseCode.AI_UNAVAILABLE);
                    AiGatewayDTO.Answer answer = mapper.treeToValue(node, AiGatewayDTO.Answer.class);
                    if (answer == null || answer.answer() == null || answer.answer().isBlank()) {
                        throw new AppException(ResponseCode.AI_UNAVAILABLE);
                    }
                    yield answer;
                } catch (JsonProcessingException error) {
                    // 仅记录异常类型与调用栈位置，严禁输出下游载荷或提示词正文。
                    log.debug("ai_stream_completed_malformed diagnostic={}", FailureDiagnostics.describe(error));
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
            }
            default -> null;
        };
    }

    /** 隔离非终态坏 JSON 帧，防止单帧格式损坏拖垮流式会话；同时对累计坏帧数设硬上限防止垃圾流空转。 */
    private JsonNode parseNonTerminalObjectFrame(ObjectMapper mapper, SseParseState state, String event, String data) {
        try {
            JsonNode node = mapper.readTree(data);
            if (node != null && node.isObject()) return node;
            recordMalformedFrame(state, event, null);
            return null;
        } catch (JsonProcessingException error) {
            recordMalformedFrame(state, event, error);
            return null;
        }
    }

    private void recordMalformedFrame(SseParseState state, String event, Throwable error) {
        state.malformedFrames++;
        if (error != null) {
            log.debug("ai_stream_frame_ignored event={} count={} diagnostic={}", event, state.malformedFrames, FailureDiagnostics.describe(error));
        } else {
            log.debug("ai_stream_frame_ignored event={} count={}", event, state.malformedFrames);
        }
        if (state.malformedFrames > MAX_MALFORMED_SSE_FRAMES) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
    }

    /** 兼容多种 Python 预览字段形状（recommendations/items/skuIds），长度与条目数量严格有界。 */
    private AiGatewayDTO.ProposalPreview parseProposalPreview(JsonNode node) {
        if (node == null || !node.isObject()) return null;
        List<AiGatewayDTO.Recommendation> recommendations = new ArrayList<>();
        JsonNode array = node.has("recommendations") ? node.get("recommendations") : node.has("items") ? node.get("items") : null;
        if (array != null && array.isArray()) {
            for (JsonNode item : array) {
                if (recommendations.size() >= MAX_PREVIEW_RECOMMENDATIONS) break;
                if (item == null || !item.isObject()) continue;
                String skuId = item.path("skuId").asText("").trim();
                if (skuId.isEmpty() || skuId.length() > MAX_SKU_ID_CHARS) continue;
                int quantity = Math.max(1, Math.min(item.path("quantity").asInt(1), 99));
                String reason = item.path("reason").asText("").trim();
                if (reason.length() > MAX_REASON_OR_NOTE_CHARS) reason = reason.substring(0, MAX_REASON_OR_NOTE_CHARS);
                recommendations.add(new AiGatewayDTO.Recommendation(skuId, quantity, reason));
            }
        } else if (node.has("skuIds") && node.get("skuIds").isArray()) {
            for (JsonNode idNode : node.get("skuIds")) {
                if (recommendations.size() >= MAX_PREVIEW_RECOMMENDATIONS) break;
                String skuId = idNode == null ? "" : idNode.asText("").trim();
                if (!skuId.isEmpty() && skuId.length() <= MAX_SKU_ID_CHARS) {
                    recommendations.add(new AiGatewayDTO.Recommendation(skuId, 1, ""));
                }
            }
        } else if (node.has("skuId")) {
            String skuId = node.path("skuId").asText("").trim();
            if (!skuId.isEmpty() && skuId.length() <= MAX_SKU_ID_CHARS) {
                int quantity = Math.max(1, Math.min(node.path("quantity").asInt(1), 99));
                String reason = node.path("reason").asText("").trim();
                if (reason.length() > MAX_REASON_OR_NOTE_CHARS) reason = reason.substring(0, MAX_REASON_OR_NOTE_CHARS);
                recommendations.add(new AiGatewayDTO.Recommendation(skuId, quantity, reason));
            }
        }
        String note = node.has("note") ? node.path("note").asText("").trim() : node.path("summary").asText("").trim();
        if (note.length() > MAX_REASON_OR_NOTE_CHARS) note = note.substring(0, MAX_REASON_OR_NOTE_CHARS);
        Long budgetMaxCent = null;
        JsonNode budgetNode = node.get("budgetMaxCent");
        if (budgetNode != null && budgetNode.isNumber()) {
            long parsedBudget = budgetNode.asLong(-1L);
            if (parsedBudget > 0L && parsedBudget <= 1_000_000_000L) {
                budgetMaxCent = parsedBudget;
            }
        }
        return new AiGatewayDTO.ProposalPreview(recommendations, note, budgetMaxCent);
    }

    /** 解析 Python 下发的块级 GenUI SSE 事件帧；字段长度与载荷结构严格有界。 */
    @SuppressWarnings("unchecked")
    private AiGatewayDTO.StreamBlockEvent parseStreamBlockEvent(ObjectMapper mapper, String eventType, JsonNode node) {
        if (node == null || !node.isObject()) return null;
        String blockId = node.path("blockId").asText("").trim();
        if (blockId.isEmpty() || blockId.length() > MAX_SKU_ID_CHARS) return null;
        int index = Math.max(0, node.path("index").asInt(0));
        String kind = "ui".equals(node.path("kind").asText("")) ? "ui" : "markdown";
        String component = node.has("component") && !node.get("component").isNull() ? node.path("component").asText("").trim() : null;
        if (component != null && component.length() > MAX_SSE_EVENT_NAME_CHARS) component = null;
        String status = node.path("status").asText("streaming").trim();
        if (status.length() > 32) status = "streaming";
        String text = node.has("text") ? node.path("text").asText("") : "";
        java.util.Map<String, Object> props = java.util.Map.of();
        JsonNode propsNode = node.get("props");
        if (propsNode != null && propsNode.isObject()) {
            props = mapper.convertValue(propsNode, java.util.Map.class);
        }
        return new AiGatewayDTO.StreamBlockEvent(eventType, blockId, index, kind, component, status, text, props);
    }

    @SuppressWarnings("unchecked")
    private List<AiGatewayDTO.MessageBlock> parseMessageBlocks(ObjectMapper mapper, JsonNode arrayNode) {
        if (arrayNode == null || !arrayNode.isArray()) return List.of();
        List<AiGatewayDTO.MessageBlock> blocks = new ArrayList<>();
        for (JsonNode item : arrayNode) {
            if (blocks.size() >= 16) break;
            if (item == null || !item.isObject()) continue;
            String id = item
                .path("id")
                .asText("blk-" + blocks.size())
                .trim();
            if (id.length() > MAX_SKU_ID_CHARS) id = "blk-" + blocks.size();
            String kind = "ui".equals(item.path("kind").asText("")) ? "ui" : "markdown";
            String text = item.has("text") ? item.path("text").asText("") : "";
            String component = item.has("component") && !item.get("component").isNull() ? item.path("component").asText("").trim() : null;
            String status = item
                .path("status")
                .asText("ui".equals(kind) ? "hydrated" : "done")
                .trim();
            java.util.Map<String, Object> props = java.util.Map.of();
            JsonNode propsNode = item.get("props");
            if (propsNode != null && propsNode.isObject()) {
                props = mapper.convertValue(propsNode, java.util.Map.class);
            }
            blocks.add(new AiGatewayDTO.MessageBlock(id, kind, text, component, status, props));
        }
        return List.copyOf(blocks);
    }

    /** 仅保留受控 ASCII 原因码，避免下游异常文案或控制字符注入到上层事件或日志。 */
    private static String sanitizeResetReason(String rawReason) {
        if (rawReason == null || rawReason.isBlank()) return "STREAM_RECONCILED";
        String trimmed = rawReason.trim();
        if (trimmed.length() > MAX_SSE_EVENT_NAME_CHARS) trimmed = trimmed.substring(0, MAX_SSE_EVENT_NAME_CHARS);
        for (int i = 0; i < trimmed.length(); i++) {
            char ch = trimmed.charAt(i);
            boolean safe = (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-' || ch == '.';
            if (!safe) return "STREAM_RECONCILED";
        }
        return trimmed;
    }

    /**
     * 消费 Python Agent v5 SSE v3 字节流（6 种正交事件：thought_delta / tool_call / tool_result / artifact_locked / answer_delta / done / failed），
     * 保持有界 UTF-8 解码、总字节硬上限与实时取消传播。
     */
    @SuppressWarnings("unchecked")
    java.util.Map<String, Object> readAgentSse(
        StreamChunkQueue stream,
        long deadlineNanos,
        ObjectMapper mapper,
        Limits limits,
        java.util.function.BiConsumer<String, java.util.Map<String, Object>> eventConsumer,
        BooleanSupplier cancelled
    ) throws IOException, InterruptedException {
        CharsetDecoder decoder = StandardCharsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPLACE)
            .onUnmappableCharacter(CodingErrorAction.REPLACE);
        StringBuilder currentLine = new StringBuilder(256);
        SseParseState state = new SseParseState();
        byte[] carry = EMPTY_BYTES;
        CharBuffer chars = CharBuffer.allocate(CHAR_DECODE_BUFFER_SIZE);
        long totalBytes = 0L;
        while (true) {
            if (cancelled != null && cancelled.getAsBoolean()) {
                stream.close();
                throw new CancellationException("AI agent stream cancelled");
            }
            byte[] chunk = stream.poll(deadlineNanos, cancelled);
            boolean eof = chunk == null;
            if (!eof) {
                totalBytes += chunk.length;
                if (totalBytes > limits.maxTotalBytes()) {
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
            }
            ByteBuffer input;
            if (eof) {
                input = ByteBuffer.wrap(carry);
                carry = EMPTY_BYTES;
            } else if (carry.length == 0) {
                input = ByteBuffer.wrap(chunk);
            } else {
                byte[] combined = new byte[carry.length + chunk.length];
                System.arraycopy(carry, 0, combined, 0, carry.length);
                System.arraycopy(chunk, 0, combined, carry.length, chunk.length);
                input = ByteBuffer.wrap(combined);
                carry = EMPTY_BYTES;
            }
            while (true) {
                var result = decoder.decode(input, chars, eof);
                chars.flip();
                var done = drainAgentChars(mapper, chars, currentLine, state, limits, eventConsumer);
                if (done != null) return done;
                chars.clear();
                if (result.isUnderflow()) break;
            }
            if (!eof && input.hasRemaining()) {
                carry = new byte[input.remaining()];
                input.get(carry);
            }
            if (eof) {
                while (true) {
                    var flushResult = decoder.flush(chars);
                    chars.flip();
                    var done = drainAgentChars(mapper, chars, currentLine, state, limits, eventConsumer);
                    if (done != null) return done;
                    chars.clear();
                    if (flushResult.isUnderflow()) break;
                }
                if (!currentLine.isEmpty()) {
                    String trailing = currentLine.toString();
                    currentLine.setLength(0);
                    var done = processAgentSseLine(mapper, trailing, state, limits.maxEventChars(), eventConsumer);
                    if (done != null) return done;
                }
                var finalDone = consumeAgentEvent(mapper, state, eventConsumer);
                if (finalDone != null) return finalDone;
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
        }
    }

    private java.util.Map<String, Object> drainAgentChars(
        ObjectMapper mapper,
        CharBuffer chars,
        StringBuilder currentLine,
        SseParseState state,
        Limits limits,
        java.util.function.BiConsumer<String, java.util.Map<String, Object>> eventConsumer
    ) throws IOException {
        while (chars.hasRemaining()) {
            char ch = chars.get();
            if (!state.streamStarted) {
                state.streamStarted = true;
                if (ch == '\uFEFF') continue;
            }
            if (state.pendingCr) {
                state.pendingCr = false;
                if (ch == '\n') continue;
            }
            if (ch == '\r' || ch == '\n') {
                state.pendingCr = ch == '\r';
                String line = currentLine.toString();
                currentLine.setLength(0);
                var done = processAgentSseLine(mapper, line, state, limits.maxEventChars(), eventConsumer);
                if (done != null) return done;
            } else {
                if (currentLine.length() >= limits.maxLineChars()) {
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
                currentLine.append(ch);
            }
        }
        return null;
    }

    private java.util.Map<String, Object> processAgentSseLine(
        ObjectMapper mapper,
        String line,
        SseParseState state,
        int eventLimit,
        java.util.function.BiConsumer<String, java.util.Map<String, Object>> eventConsumer
    ) throws IOException {
        if (line.isEmpty()) {
            var done = consumeAgentEvent(mapper, state, eventConsumer);
            state.resetEvent();
            return done;
        }
        if (line.charAt(0) == ':') return null;
        int colon = line.indexOf(':');
        String field = colon >= 0 ? line.substring(0, colon) : line;
        String rawValue = colon >= 0 ? line.substring(colon + 1) : "";
        String value = !rawValue.isEmpty() && rawValue.charAt(0) == ' ' ? rawValue.substring(1) : rawValue;
        switch (field) {
            case "event" -> {
                String name = value.trim();
                if (name.length() > MAX_SSE_EVENT_NAME_CHARS) throw new AppException(ResponseCode.AI_UNAVAILABLE);
                state.event = name;
            }
            case "data" -> {
                long projected = (long) state.data.length() + (state.hasData ? 1L : 0L) + value.length();
                if (projected > eventLimit) throw new AppException(ResponseCode.AI_UNAVAILABLE);
                if (state.hasData) state.data.append('\n');
                state.data.append(value);
                state.hasData = true;
            }
            default -> {
            }
        }
        return null;
    }

    @SuppressWarnings("unchecked")
    private java.util.Map<String, Object> consumeAgentEvent(
        ObjectMapper mapper,
        SseParseState state,
        java.util.function.BiConsumer<String, java.util.Map<String, Object>> eventConsumer
    ) {
        String eventName = state.event == null || state.event.isBlank() ? "message" : state.event.trim();
        if ("failed".equals(eventName) || "error".equals(eventName)) {
            if (state.hasData) {
                String raw = state.data.toString();
                if (!raw.isBlank()) {
                    try {
                        JsonNode node = mapper.readTree(raw);
                        if (node != null && node.isObject()) {
                            String code = node.path("errorCode").asText("");
                            if ("CANCELLED".equalsIgnoreCase(code)) {
                                throw new CancellationException("AI agent turn cancelled");
                            }
                        }
                    } catch (JsonProcessingException ignored) {
                        // 下游失败帧载荷非 JSON 时直接按不可用中止，绝不记录或透出原始错误正文。
                    }
                }
            }
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        if (!state.hasData) {
            if ("done".equals(eventName)) {
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            return null;
        }
        String raw = state.data.toString();
        if (raw.isBlank()) {
            if ("done".equals(eventName)) {
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            return null;
        }
        try {
            JsonNode node = mapper.readTree(raw);
            if (node == null || !node.isObject()) {
                if ("done".equals(eventName)) {
                    throw new AppException(ResponseCode.AI_UNAVAILABLE);
                }
                recordMalformedFrame(state, eventName, null);
                return null;
            }
            java.util.Map<String, Object> payload = mapper.convertValue(node, java.util.Map.class);
            if ("done".equals(eventName)) {
                return payload;
            }
            if (eventConsumer != null) {
                eventConsumer.accept(eventName, payload);
            }
            return null;
        } catch (JsonProcessingException ex) {
            if ("done".equals(eventName)) {
                log.debug("ai_agent_stream_done_malformed diagnostic={}", FailureDiagnostics.describe(ex));
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            recordMalformedFrame(state, eventName, ex);
            return null;
        }
    }

    private static final class SseParseState {

        private String event;
        private final StringBuilder data = new StringBuilder(256);
        private boolean hasData;
        private int malformedFrames;
        private boolean pendingCr;
        private boolean streamStarted;

        private void resetEvent() {
            event = null;
            data.setLength(0);
            hasData = false;
        }
    }

    /**
     * 有界背压分片队列：前置校验总超时截止时间（避免高频持续块绕过超时预算），
     * 并在非 2xx 状态下有界丢弃错误正文，防止下游超大错误体耗尽内存。
     */
    static final class StreamChunkQueue implements HttpResponse.BodySubscriber<StreamChunkQueue>, AutoCloseable {

        private static final Object EOF = new Object();
        private static final int WINDOW = 64;
        private static final long CANCEL_POLL_SLICE_NANOS = TimeUnit.MILLISECONDS.toNanos(50);

        private final boolean discardOnly;
        private final int maxErrorDrainBytes;
        private final Object subLock = new Object();
        private final CompletableFuture<StreamChunkQueue> ready = new CompletableFuture<>();
        private final LinkedBlockingQueue<Object> queue = new LinkedBlockingQueue<>(WINDOW + 2);
        private Flow.Subscription subscription;
        private int discardedBytes;
        private volatile boolean closed;
        private volatile boolean eofReceived;
        private volatile Throwable terminalError;

        StreamChunkQueue(boolean discardOnly) {
            this(discardOnly, AiGatewayHttpTransport.MAX_ERROR_DRAIN_BYTES);
        }

        StreamChunkQueue(boolean discardOnly, int maxErrorDrainBytes) {
            this.discardOnly = discardOnly;
            this.maxErrorDrainBytes = Math.max(1, maxErrorDrainBytes);
        }

        @Override
        public CompletionStage<StreamChunkQueue> getBody() {
            return ready;
        }

        @Override
        public void onSubscribe(Flow.Subscription subscription) {
            boolean shouldCancel;
            synchronized (subLock) {
                this.subscription = subscription;
                shouldCancel = closed;
            }
            ready.complete(this);
            if (shouldCancel) {
                subscription.cancel();
            } else {
                subscription.request(WINDOW);
            }
        }

        @Override
        public void onNext(List<ByteBuffer> item) {
            if (closed) return;
            if (discardOnly) {
                for (ByteBuffer part : item) {
                    int remaining = part.remaining();
                    part.position(part.limit());
                    if (remaining > maxErrorDrainBytes - discardedBytes) {
                        close();
                        return;
                    }
                    discardedBytes += remaining;
                }
                requestOne();
                return;
            }
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            for (ByteBuffer part : item) {
                if (part.hasRemaining()) {
                    byte[] bytes = new byte[part.remaining()];
                    part.get(bytes);
                    buffer.writeBytes(bytes);
                }
            }
            byte[] payload = buffer.toByteArray();
            if (payload.length == 0) {
                requestOne();
                return;
            }
            if (!queue.offer(payload)) {
                IOException overflow = new IOException("AI stream queue overflow");
                terminalError = overflow;
                close();
                queue.offer(overflow);
            }
        }

        @Override
        public void onError(Throwable throwable) {
            if (discardOnly) {
                eofReceived = true;
                return;
            }
            Throwable error = throwable == null ? new IOException("AI stream error") : throwable;
            terminalError = error;
            if (!queue.offer(error)) {
                queue.poll();
                queue.offer(error);
            }
        }

        @Override
        public void onComplete() {
            eofReceived = true;
            if (!discardOnly) {
                queue.offer(EOF);
            }
        }

        byte[] poll(long deadlineNanos) throws IOException, InterruptedException {
            return poll(deadlineNanos, null);
        }

        byte[] poll(long deadlineNanos, BooleanSupplier cancelled) throws IOException, InterruptedException {
            if (cancelled != null && cancelled.getAsBoolean()) {
                close();
                throw new CancellationException("AI stream cancelled");
            }
            // 优先在取队列前执行总截止时间校验，确保高频持续分片无法拖延总超时预算。
            if (deadlineNanos - System.nanoTime() <= 0) throw new IOException("AI stream timeout");
            Object immediate = queue.poll();
            if (immediate != null) return unwrapItem(immediate);
            Throwable error = terminalError;
            if (error != null) throw toIoException(error);
            if (eofReceived) {
                Object trailing = queue.poll();
                return trailing == null ? null : unwrapItem(trailing);
            }
            while (true) {
                if (cancelled != null && cancelled.getAsBoolean()) {
                    close();
                    throw new CancellationException("AI stream cancelled");
                }
                long remaining = deadlineNanos - System.nanoTime();
                if (remaining <= 0) throw new IOException("AI stream timeout");
                long waitNanos = cancelled == null ? remaining : Math.min(remaining, CANCEL_POLL_SLICE_NANOS);
                Object item = queue.poll(waitNanos, TimeUnit.NANOSECONDS);
                if (item != null) {
                    return unwrapItem(item);
                }
                Throwable lateError = terminalError;
                if (lateError != null) throw toIoException(lateError);
                if (eofReceived) {
                    Object trailing = queue.poll();
                    return trailing == null ? null : unwrapItem(trailing);
                }
                if (cancelled == null || deadlineNanos - System.nanoTime() <= 0) {
                    throw new IOException("AI stream timeout");
                }
            }
        }

        private byte[] unwrapItem(Object item) throws IOException {
            if (item == EOF) return null;
            if (item instanceof Throwable error) throw toIoException(error);
            requestOne();
            return (byte[]) item;
        }

        private IOException toIoException(Throwable error) {
            return error instanceof IOException io ? io : new IOException("AI stream failed", error);
        }

        private void requestOne() {
            Flow.Subscription sub;
            synchronized (subLock) {
                sub = closed ? null : subscription;
            }
            if (sub != null) sub.request(1);
        }

        @Override
        public void close() {
            Flow.Subscription sub = null;
            synchronized (subLock) {
                if (!closed) {
                    closed = true;
                    sub = subscription;
                }
            }
            if (sub != null) sub.cancel();
            queue.clear();
        }
    }
}
