package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** 审计日志游标分页响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AuditLogPageResponseDTO {

    private List<AuditLogResponseDTO> items;
    private Integer size;
    private Boolean hasNext;
    private String nextCursor;
}
