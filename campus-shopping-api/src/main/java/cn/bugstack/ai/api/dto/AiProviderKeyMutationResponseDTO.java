package cn.bugstack.ai.api.dto;

import lombok.*;

/** AI 供应商 API Key 新建或更新/轮换结果响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderKeyMutationResponseDTO {

    private AiProviderKeyResponseDTO key;
    private long revision;
    private String syncStatus;
}
