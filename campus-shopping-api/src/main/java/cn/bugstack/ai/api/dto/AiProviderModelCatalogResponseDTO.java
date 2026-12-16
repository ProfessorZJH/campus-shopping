package cn.bugstack.ai.api.dto;

import java.time.Instant;
import java.util.List;
import lombok.*;

/** AI 供应商持久模型目录保存结果响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderModelCatalogResponseDTO {

    private String providerId;
    private Instant modelsSyncedAt;
    private int enabledModelCount;
    private int totalModelCount;
    private List<AiProviderModelResponseDTO> models;
}
