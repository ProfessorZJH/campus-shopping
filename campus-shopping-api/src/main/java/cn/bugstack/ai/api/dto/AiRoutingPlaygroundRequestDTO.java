package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** 能力槽位实时路由演练请求体（支持五类能力实测与安全模拟首跳故障转移，绝不落库提示词）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiRoutingPlaygroundRequestDTO {

    private String prompt;
    private String secondText;
    private List<String> documents;
    private String imageBase64;
    private Boolean simulatePrimaryFailure;
    private Integer maxTokens;
    private Integer timeoutMs;
}
