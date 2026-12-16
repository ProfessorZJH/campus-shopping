package cn.bugstack.ai.api.dto;

import lombok.*;

/** AI 供应商新建或更新结果响应（含最新版本号与热同步结果）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderMutationResponseDTO {

    private AiProviderResponseDTO provider;
    private long revision;
    private String syncStatus;
}
