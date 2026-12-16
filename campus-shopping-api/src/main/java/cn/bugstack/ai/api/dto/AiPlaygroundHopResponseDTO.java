package cn.bugstack.ai.api.dto;

import lombok.*;

/** 路由演练单跳执行与故障转移追踪明细响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiPlaygroundHopResponseDTO {

    private int attempt;
    private String tierCode;
    private String providerId;
    private String providerName;
    private String keyMask;
    private String model;
    private boolean ok;
    private Integer httpStatus;
    private String errorCategory;
    private String safeMessage;
    private Integer ttftMs;
    private int totalMs;
    private boolean simulated;
}
