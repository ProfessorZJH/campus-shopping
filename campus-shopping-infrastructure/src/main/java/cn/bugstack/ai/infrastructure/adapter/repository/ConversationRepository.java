package cn.bugstack.ai.infrastructure.adapter.repository;

import cn.bugstack.ai.domain.shoppingai.adapter.repository.IConversationRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiTurnDiagnosticsVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.infrastructure.dao.IAiDao;
import cn.bugstack.ai.infrastructure.dao.po.ConversationPO;
import cn.bugstack.ai.infrastructure.dao.po.MessageCitationPO;
import cn.bugstack.ai.infrastructure.dao.po.MessagePO;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.Resource;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.IntStream;
import org.springframework.stereotype.Repository;

/** 本地持久化适配器；业务规则由对应领域服务维护。 */
@Repository
public class ConversationRepository implements IConversationRepository {

    private static final ObjectMapper BLOCKS_MAPPER = new ObjectMapper();

    @Resource
    private IAiDao dao;

    public void createConversation(ConversationVO c) {
        dao.conversationInsert(
            ConversationPO.builder()
                .id(c.id())
                .userId(c.userId())
                .title(c.title())
                .createdAt(c.createdAt())
                .lastActiveAt(c.lastActiveAt())
                .summary(c.summary())
                .build()
        );
    }

    public ConversationVO conversation(String id) {
        return conversation(dao.conversation(id));
    }

    public List<ConversationVO> conversations(String user, int offset, int size) {
        return dao.conversations(user, offset, size).stream().map(this::conversation).toList();
    }

    public List<MessageVO> messages(String id, int limit) {
        List<MessagePO> rows = dao.messages(id, limit);
        if (rows.isEmpty()) return List.of();
        Map<String, List<AiCitationVO>> citations = new HashMap<>();
        dao.messageCitations(rows.stream().map(MessagePO::getId).toList()).forEach(p ->
            citations
                .computeIfAbsent(p.getMessageId(), ignored -> new ArrayList<>())
                .add(new AiCitationVO(p.getDocumentId(), p.getChunkId(), p.getTitle(), p.getSnippet(), 0, p.getRootId(), p.getDocumentVersion()))
        );
        return rows
            .stream()
            .map(p ->
                new MessageVO(
                    p.getId(),
                    p.getConversationId(),
                    p.getRole(),
                    p.getContent(),
                    p.getCreatedAt(),
                    p.getAccessFingerprint(),
                    citations.getOrDefault(p.getId(), List.of()),
                    p.isCitationsRecorded(),
                    true,
                    deserializeBlocks(p.getBlocksJson()),
                    deserializeDiagnostics(p.getBlocksJson()),
                    p.getTurnSummaryJson(),
                    p.getThoughtSummaryJson()
                )
            )
            .toList();
    }

    public void append(MessageVO m) {
        dao.messageInsert(
            MessagePO.builder()
                .id(m.id())
                .conversationId(m.conversationId())
                .role(m.role())
                .content(m.content())
                .blocksJson(serializeBlocks(m.blocks(), m.diagnostics()))
                .turnSummaryJson(m.turnSummaryJson())
                .thoughtSummaryJson(m.thoughtSummaryJson())
                .createdAt(m.createdAt())
                .accessFingerprint(m.accessFingerprint())
                .citationsRecorded(m.citationsRecorded())
                .build()
        );
        if (!m.citations().isEmpty()) {
            dao.messageCitationsInsert(
                IntStream.range(0, m.citations().size())
                    .mapToObj(ordinal -> {
                        var c = m.citations().get(ordinal);
                        return MessageCitationPO.builder()
                            .messageId(m.id())
                            .ordinal(ordinal)
                            .documentId(c.documentId())
                            .rootId(c.rootId())
                            .documentVersion(c.documentVersion())
                            .chunkId(c.chunkId())
                            .title(c.title())
                            .snippet(c.snippet())
                            .build();
                    })
                    .toList()
            );
        }
    }

    public boolean updateActivity(String id, String actor, Instant lastActiveAt, String summary) {
        return dao.conversationActivity(id, actor, lastActiveAt, summary) == 1;
    }

    public boolean claimTurn(String id, String actor, String token) {
        return dao.claimTurn(id, actor, token) == 1;
    }

    public boolean finishTurn(ConversationTurnVO turn) {
        return dao.finishTurn(turn.conversationId(), turn.userId(), turn.token()) == 1;
    }

    public void releaseTurn(ConversationTurnVO turn) {
        dao.releaseTurn(turn.conversationId(), turn.userId(), turn.token());
    }

    public ConversationTurnStatusVO turnStatus(String id, String actor) {
        var status = dao.turnStatus(id, actor);
        return status == null ? null : new ConversationTurnStatusVO(status.getConversationId(), status.getStatus(), status.getCancelRequestedAt());
    }

    @Override
    public boolean isTurnTokenActive(String id, String actor, String token) {
        if (id == null || id.isBlank() || actor == null || actor.isBlank() || token == null || token.isBlank()) {
            return false;
        }
        return dao.countActiveTurnToken(id, actor, token) == 1;
    }

    public boolean requestTurnCancel(String id, String actor) {
        return dao.requestTurnCancel(id, actor) == 1;
    }

    @Override
    public boolean renameConversation(String id, String actor, String title) {
        return dao.conversationRename(id, actor, title) == 1;
    }

    private ConversationVO conversation(ConversationPO p) {
        return p == null
            ? null
            : new ConversationVO(p.getId(), p.getUserId(), p.getTitle(), p.getCreatedAt(), p.getLastActiveAt(), p.getSummary(), p.getRollingSummaryJson());
    }

    private static String serializeBlocks(List<MessageBlockVO> blocks, AiTurnDiagnosticsVO diagnostics) {
        boolean hasBlocks = blocks != null && !blocks.isEmpty();
        if (!hasBlocks && diagnostics == null) return null;
        try {
            List<Map<String, Object>> serialized = new ArrayList<>(hasBlocks ? blocks.size() : 0);
            if (hasBlocks) {
                for (MessageBlockVO block : blocks) {
                    if (block == null) continue;
                    Map<String, Object> item = new LinkedHashMap<>();
                    item.put("id", block.id());
                    item.put("kind", block.kind());
                    item.put("status", block.status());
                    if (block.isMarkdown()) {
                        item.put("text", block.text());
                    } else {
                        item.put("component", block.component());
                        item.put("props", block.props());
                    }
                    serialized.add(item);
                }
            }
            if (serialized.isEmpty() && diagnostics == null) return null;
            Map<String, Object> envelope = new LinkedHashMap<>();
            envelope.put("v", 1);
            envelope.put("blocks", serialized);
            if (diagnostics != null) {
                Map<String, Object> meta = new LinkedHashMap<>();
                meta.put("answerSource", diagnostics.answerSource());
                if (diagnostics.fallbackReason() != null) meta.put("fallbackReason", diagnostics.fallbackReason());
                meta.put("genUiParseStatus", diagnostics.genUiParseStatus());
                meta.put("droppedBlockCount", diagnostics.droppedBlockCount());
                if (diagnostics.providerHost() != null) meta.put("providerHost", diagnostics.providerHost());
                if (diagnostics.model() != null) meta.put("model", diagnostics.model());
                if (diagnostics.promptTokens() != null) meta.put("promptTokens", diagnostics.promptTokens());
                if (diagnostics.completionTokens() != null) meta.put("completionTokens", diagnostics.completionTokens());
                if (diagnostics.reasoningTokens() != null) meta.put("reasoningTokens", diagnostics.reasoningTokens());
                if (diagnostics.totalTokens() != null) meta.put("totalTokens", diagnostics.totalTokens());
                if (diagnostics.upstreamHttpStatus() != null) meta.put("upstreamHttpStatus", diagnostics.upstreamHttpStatus());
                meta.put("llmCalls", diagnostics.llmCalls());
                if (diagnostics.primaryLlmCalls() != null) meta.put("primaryLlmCalls", diagnostics.primaryLlmCalls());
                if (diagnostics.auxLlmCalls() != null) meta.put("auxLlmCalls", diagnostics.auxLlmCalls());
                if (diagnostics.upstreamHttpRequests() != null) meta.put("upstreamHttpRequests", diagnostics.upstreamHttpRequests());
                if (diagnostics.retryCount() != null) meta.put("retryCount", diagnostics.retryCount());
                if (diagnostics.succeededCalls() != null) meta.put("succeededCalls", diagnostics.succeededCalls());
                if (diagnostics.failedCalls() != null) meta.put("failedCalls", diagnostics.failedCalls());
                if (diagnostics.usageMissingCalls() != null) meta.put("usageMissingCalls", diagnostics.usageMissingCalls());
                if (diagnostics.usageStatus() != null) meta.put("usageStatus", diagnostics.usageStatus());
                if (diagnostics.usageSource() != null) meta.put("usageSource", diagnostics.usageSource());
                if (diagnostics.mode() != null) meta.put("mode", diagnostics.mode());
                if (diagnostics.warning() != null) meta.put("warning", diagnostics.warning());
                if (diagnostics.vectorDegraded() != null) meta.put("vectorDegraded", diagnostics.vectorDegraded());
                if (diagnostics.vectorDegradeReason() != null) meta.put("vectorDegradeReason", diagnostics.vectorDegradeReason());
                envelope.put("meta", meta);
            }
            return BLOCKS_MAPPER.writeValueAsString(envelope);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static AiTurnDiagnosticsVO deserializeDiagnostics(String rawJson) {
        if (rawJson == null || rawJson.isBlank()) return null;
        try {
            JsonNode root = BLOCKS_MAPPER.readTree(rawJson);
            if (root == null || !root.isObject()) return null;
            JsonNode meta = root.get("meta");
            if (meta == null || !meta.isObject()) return null;
            return new AiTurnDiagnosticsVO(
                meta.path("answerSource").asText("LLM_UNCONFIGURED"),
                nullableText(meta, "fallbackReason"),
                meta.path("genUiParseStatus").asText("NOT_APPLICABLE"),
                meta.path("droppedBlockCount").asInt(0),
                nullableText(meta, "providerHost"),
                nullableText(meta, "model"),
                nullableInt(meta, "promptTokens"),
                nullableInt(meta, "completionTokens"),
                nullableInt(meta, "totalTokens"),
                nullableInt(meta, "upstreamHttpStatus"),
                meta.path("llmCalls").asInt(0),
                nullableText(meta, "mode"),
                nullableText(meta, "warning"),
                meta.has("vectorDegraded") && meta.get("vectorDegraded").isBoolean() ? meta.get("vectorDegraded").asBoolean() : null,
                nullableText(meta, "vectorDegradeReason"),
                nullableInt(meta, "primaryLlmCalls"),
                nullableInt(meta, "auxLlmCalls"),
                nullableInt(meta, "upstreamHttpRequests"),
                nullableInt(meta, "retryCount"),
                nullableInt(meta, "succeededCalls"),
                nullableInt(meta, "failedCalls"),
                nullableInt(meta, "reasoningTokens"),
                nullableInt(meta, "usageMissingCalls"),
                nullableText(meta, "usageStatus"),
                nullableText(meta, "usageSource")
            );
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String nullableText(JsonNode node, String field) {
        JsonNode val = node.get(field);
        if (val == null || val.isNull()) return null;
        String text = val.asText("");
        return text.isBlank() ? null : text;
    }

    private static Integer nullableInt(JsonNode node, String field) {
        JsonNode val = node.get(field);
        return val != null && val.isIntegralNumber() ? val.asInt() : null;
    }

    @SuppressWarnings("unchecked")
    private static List<MessageBlockVO> deserializeBlocks(String rawJson) {
        if (rawJson == null || rawJson.isBlank()) return List.of();
        try {
            JsonNode root = BLOCKS_MAPPER.readTree(rawJson);
            JsonNode array = root != null && root.isObject() ? root.get("blocks") : root;
            if (array == null || !array.isArray()) return List.of();
            List<MessageBlockVO> blocks = new ArrayList<>();
            for (JsonNode item : array) {
                if (blocks.size() >= 16) break;
                if (item == null || !item.isObject()) continue;
                String id = item.path("id").asText("blk-" + blocks.size());
                String kind = "ui".equals(item.path("kind").asText("")) ? MessageBlockVO.KIND_UI : MessageBlockVO.KIND_MARKDOWN;
                String text = item.has("text") ? item.path("text").asText("") : "";
                String component = item.has("component") && !item.get("component").isNull() ? item.path("component").asText(null) : null;
                String status = item.path("status").asText(MessageBlockVO.KIND_UI.equals(kind) ? MessageBlockVO.STATUS_HYDRATED : MessageBlockVO.STATUS_DONE);
                Map<String, Object> props = Map.of();
                JsonNode propsNode = item.get("props");
                if (propsNode != null && propsNode.isObject()) {
                    props = BLOCKS_MAPPER.convertValue(propsNode, Map.class);
                }
                blocks.add(new MessageBlockVO(id, kind, text, component, status, props));
            }
            return List.copyOf(blocks);
        } catch (Exception ignored) {
            return List.of();
        }
    }
}
