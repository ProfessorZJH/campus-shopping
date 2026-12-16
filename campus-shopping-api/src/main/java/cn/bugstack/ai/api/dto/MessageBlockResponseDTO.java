package cn.bugstack.ai.api.dto;

import java.util.Map;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/**
 * 单条 AI 回复中的有序内容块（Markdown 文本块或经服务端水合的受控 UI 组件块）。
 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class MessageBlockResponseDTO {

    private String id;
    private String kind;
    private String text;
    private String component;
    private String status;
    private Map<String, Object> props;
}
