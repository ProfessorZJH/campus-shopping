package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.Map;

/** Agent v5 SSE v3 统一流式事件值对象（6 种正交事件：thought_delta / tool_call / tool_result / artifact_locked / answer_delta / done）。 */
public record AiAgentStreamEventVO(String type, Map<String, Object> payload) {
    public static final String EVENT_THOUGHT_DELTA = "thought_delta";
    public static final String EVENT_TOOL_CALL = "tool_call";
    public static final String EVENT_TOOL_RESULT = "tool_result";
    public static final String EVENT_ARTIFACT_LOCKED = "artifact_locked";
    public static final String EVENT_ANSWER_DELTA = "answer_delta";
    public static final String EVENT_DONE = "done";

    public AiAgentStreamEventVO {
        type = type == null ? "" : type.trim();
        payload = payload == null ? Map.of() : Map.copyOf(payload);
    }
}
