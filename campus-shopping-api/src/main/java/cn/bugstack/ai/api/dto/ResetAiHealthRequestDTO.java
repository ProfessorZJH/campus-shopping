package cn.bugstack.ai.api.dto;

import lombok.*;

/** 复位 AI 路由节点冷却与熔断状态请求体（字段留空表示复位该能力槽位全部节点）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class ResetAiHealthRequestDTO {

    private String providerId;
    private String keyId;
}
