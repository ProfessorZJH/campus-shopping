package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** 保存 AI 供应商模型目录请求体。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class SaveAiProviderModelsRequestDTO {

    private List<AiProviderModelUpsertRequestDTO> models;
}
