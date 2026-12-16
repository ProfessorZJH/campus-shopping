package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** AI 供应商列表及与 Python 数据面快照同步状态总览响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderListResponseDTO {

    private long revision;
    private String syncStatus;
    private long pythonRevision;
    private List<AiProviderResponseDTO> items;
}
