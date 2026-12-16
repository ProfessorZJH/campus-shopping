package cn.bugstack.ai.api.dto;

import lombok.*;

/** 删除、健康复位或手动全量热同步结果响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiSyncResultResponseDTO {

    private long revision;
    private String syncStatus;
    private long pythonRevision;
    private String message;
}
