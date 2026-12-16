package cn.bugstack.ai.api.dto;

import lombok.*;

/** AI 供应商在线连通性探活与首字延迟测速结果响应（错误消息已脱敏）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderProbeResponseDTO {

    private boolean ok;
    private Integer httpStatus;
    private Integer ttftMs;
    private int totalMs;
    private Integer detectedDimensions;
    private String errorCategory;
    private String safeMessage;
}
