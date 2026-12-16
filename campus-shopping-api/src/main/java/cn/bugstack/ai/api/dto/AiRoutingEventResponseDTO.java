package cn.bugstack.ai.api.dto;

import lombok.*;

/** AI 路由近期执行与故障转移脱敏事件记录响应（仅元数据，不含提示词与密钥）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiRoutingEventResponseDTO {

    private String eventId;
    private String timestamp;
    private String capability;
    private String strategy;
    private String outcome;
    private boolean failoverOccurred;
    private int totalMs;
    private Integer ttftMs;
    private int promptTokens;
    private int completionTokens;
    private String winningProviderName;
    private String winningKeyMask;
    private String winningModel;
    private String errorCategory;
    private int attemptsCount;
    private String hopsSummary;
}
