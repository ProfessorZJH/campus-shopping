package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 流式穿插生成式 UI 的块级 SSE 领域事件载荷（block_start / block_delta / ui_block / block_end）。
 */
public record AiStreamBlockEventVO(
    String eventType,
    String blockId,
    int index,
    String kind,
    String component,
    String status,
    String text,
    Map<String, Object> props,
    boolean commitReady
) {
    public static final String EVENT_BLOCK_START = "block_start";
    public static final String EVENT_BLOCK_DELTA = "block_delta";
    public static final String EVENT_UI_BLOCK = "ui_block";
    public static final String EVENT_BLOCK_END = "block_end";

    public AiStreamBlockEventVO {
        eventType = eventType == null || eventType.isBlank() ? EVENT_BLOCK_DELTA : eventType.trim();
        blockId = blockId == null || blockId.isBlank() ? "blk-0" : blockId.trim();
        index = Math.max(0, index);
        kind = MessageBlockVO.KIND_UI.equals(kind) ? MessageBlockVO.KIND_UI : MessageBlockVO.KIND_MARKDOWN;
        component = component == null || component.isBlank() ? null : component.trim();
        status = status == null || status.isBlank() ? MessageBlockVO.STATUS_STREAMING : status.trim();
        text = text == null ? "" : text;
        if (props == null || props.isEmpty()) {
            props = Map.of();
        } else {
            props = Collections.unmodifiableMap(new LinkedHashMap<>(props));
        }
    }

    public static AiStreamBlockEventVO blockStart(String blockId, int index, String kind, String component, String status, Map<String, Object> props) {
        return new AiStreamBlockEventVO(EVENT_BLOCK_START, blockId, index, kind, component, status, "", props, false);
    }

    public static AiStreamBlockEventVO blockDelta(String blockId, int index, String text) {
        return new AiStreamBlockEventVO(
            EVENT_BLOCK_DELTA,
            blockId,
            index,
            MessageBlockVO.KIND_MARKDOWN,
            null,
            MessageBlockVO.STATUS_STREAMING,
            text,
            Map.of(),
            false
        );
    }

    public static AiStreamBlockEventVO uiBlock(String blockId, int index, String component, Map<String, Object> props, boolean commitReady) {
        return new AiStreamBlockEventVO(
            EVENT_UI_BLOCK,
            blockId,
            index,
            MessageBlockVO.KIND_UI,
            component,
            MessageBlockVO.STATUS_HYDRATED,
            "",
            props,
            commitReady
        );
    }

    public static AiStreamBlockEventVO blockEnd(String blockId, int index, String kind, String component, String status) {
        return new AiStreamBlockEventVO(EVENT_BLOCK_END, blockId, index, kind, component, status, "", Map.of(), false);
    }
}
