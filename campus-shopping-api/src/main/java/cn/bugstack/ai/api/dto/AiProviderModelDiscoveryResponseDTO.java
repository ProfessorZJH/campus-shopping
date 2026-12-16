package cn.bugstack.ai.api.dto;

import java.time.Instant;
import java.util.List;
import lombok.*;

/** 上游模型目录在线拉取与分类结果响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderModelDiscoveryResponseDTO {

    private boolean ok;
    private Integer httpStatus;
    private int totalMs;
    private String errorCategory;
    private String safeMessage;
    private boolean persisted;
    private Instant modelsSyncedAt;
    private List<AiProviderModelResponseDTO> models;
}
