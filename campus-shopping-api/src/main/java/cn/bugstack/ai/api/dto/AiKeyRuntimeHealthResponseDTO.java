package cn.bugstack.ai.api.dto;

import lombok.*;

/** 单条 API Key 在 Python 数据面的实时健康与冷却遥测响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiKeyRuntimeHealthResponseDTO {

    private String state;
    private int cooldownRemainingSec;
    private Integer ewmaTtftMs;
    private String lastErrorCategory;
    private Integer lastHttpStatus;
    private long successCount;
    private long failureCount;
    private long failoverCount;
    private String circuitState;
    private int failuresInWindow;
    private long promptTokens;
    private long completionTokens;
    private long totalTokens;
    private String lastSuccessAt;
    private String lastFailureAt;
}
