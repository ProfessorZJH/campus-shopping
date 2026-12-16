package cn.bugstack.ai.api.dto;

import java.time.Instant;
import java.util.List;
import lombok.*;

/** AI 供应商模型目录单条模型信息响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderModelResponseDTO {

    private String modelId;
    private String displayName;
    private List<String> capabilities;
    private Integer suggestedDimensions;
    private Integer contextLength;
    private String source;
    private boolean manualOverride;
    private boolean enabled;
    private Instant updatedAt;
}
