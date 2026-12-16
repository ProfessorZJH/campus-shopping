package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 单条导购回复中的有序内容块（Markdown 文本块或服务端水合后的受控 UI 组件块）。
 * 所有交易事实（价格、库存、门店、订单状态、提案状态）必须由 Java/MySQL 权威水合，绝不信任模型原始输出。
 */
public record MessageBlockVO(String id, String kind, String text, String component, String status, Map<String, Object> props) {
    public static final String KIND_MARKDOWN = "markdown";
    public static final String KIND_UI = "ui";

    public static final String STATUS_STREAMING = "streaming";
    public static final String STATUS_SKELETON = "skeleton";
    public static final String STATUS_HYDRATED = "hydrated";
    public static final String STATUS_DONE = "done";
    public static final String STATUS_DROPPED = "dropped";

    public MessageBlockVO {
        id = id == null || id.isBlank() ? "blk-0" : id.trim();
        kind = KIND_UI.equals(kind) ? KIND_UI : KIND_MARKDOWN;
        text = text == null ? "" : text;
        component = component == null || component.isBlank() ? null : component.trim();
        status = status == null || status.isBlank() ? (KIND_UI.equals(kind) ? STATUS_HYDRATED : STATUS_DONE) : status.trim();
        if (props == null || props.isEmpty()) {
            props = Map.of();
        } else {
            props = Collections.unmodifiableMap(new LinkedHashMap<>(props));
        }
    }

    public static MessageBlockVO markdown(String id, String text) {
        return new MessageBlockVO(id, KIND_MARKDOWN, text == null ? "" : text, null, STATUS_DONE, Map.of());
    }

    public static MessageBlockVO ui(String id, String component, Map<String, Object> props) {
        return new MessageBlockVO(id, KIND_UI, "", component, STATUS_HYDRATED, props == null ? Map.of() : props);
    }

    public boolean isMarkdown() {
        return KIND_MARKDOWN.equals(kind);
    }

    public boolean isUi() {
        return KIND_UI.equals(kind);
    }
}
