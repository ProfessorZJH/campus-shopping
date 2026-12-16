package cn.bugstack.ai.api.dto;

import lombok.*;

/** 为指定 AI 供应商追加 API Key 请求体（apiKey 仅写入加密存储，永不回显）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class CreateAiProviderKeyRequestDTO {

    private String label;
    private String apiKey;
    private Integer weight;
    private String status;
}
