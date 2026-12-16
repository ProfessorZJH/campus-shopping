package cn.bugstack.ai.api.dto;

import lombok.*;

/** 更新或轮换指定 API Key 请求体（apiKey 为空时保持既有密文不变；非空时轮换并复位 EXHAUSTED）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class UpdateAiProviderKeyRequestDTO {

    private String label;
    private String apiKey;
    private Integer weight;
    private String status;
}
