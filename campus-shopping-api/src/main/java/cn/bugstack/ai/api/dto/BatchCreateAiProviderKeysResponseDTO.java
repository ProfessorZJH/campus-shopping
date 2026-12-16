package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** 批量导入 AI 供应商 API Key 结果响应（仅返回脱敏掩码与同步状态，绝不回显明文）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class BatchCreateAiProviderKeysResponseDTO {

    private int createdCount;
    private int skippedCount;
    private List<AiProviderKeyResponseDTO> keys;
    private long revision;
    private String syncStatus;
}
