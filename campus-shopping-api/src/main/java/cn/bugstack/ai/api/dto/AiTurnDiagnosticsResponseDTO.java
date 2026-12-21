package cn.bugstack.ai.api.dto;

import lombok.*;

/** 导购单轮模型来源、GenUI 解析与降级诊断元数据（脱敏，不含凭据或提示词）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiTurnDiagnosticsResponseDTO {

    private String answerSource;
    private String fallbackReason;
    private String genUiParseStatus;
    private Integer droppedBlockCount;
    private String providerHost;
    private String model;
    private Integer promptTokens;
    private Integer completionTokens;
    private Integer totalTokens;
    private Integer upstreamHttpStatus;
    private Integer llmCalls;
    private String mode;
    private String warning;
    private Boolean vectorDegraded;
    private String vectorDegradeReason;
}
