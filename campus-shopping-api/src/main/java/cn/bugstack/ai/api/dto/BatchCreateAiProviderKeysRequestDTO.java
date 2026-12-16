package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** 批量导入 AI 供应商 API Key 请求体（单次 1 至 50 条，自动批内明文去重并加密落库）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class BatchCreateAiProviderKeysRequestDTO {

    private List<CreateAiProviderKeyRequestDTO> items;
}
