package cn.bugstack.ai.api.dto;

import java.time.Instant;
import lombok.*;

/** 单条只读审计日志响应（detail 已按合规规则脱敏并截断）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AuditLogResponseDTO {

    private String id;
    private String actorUserId;
    private String action;
    private String targetId;
    private String merchantId;
    private String detail;
    private Instant createdAt;
}
