package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** AI 供应商模型目录单条新增或覆写请求项。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderModelUpsertRequestDTO {

    private String modelId;
    private String displayName;
    private List<String> capabilities;
    private Integer suggestedDimensions;
    private Integer contextLength;
    private String source;
    private Boolean manualOverride;
    private Boolean enabled;
}
