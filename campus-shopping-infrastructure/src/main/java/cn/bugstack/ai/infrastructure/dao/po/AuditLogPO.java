package cn.bugstack.ai.infrastructure.dao.po;

import java.time.Instant;
import lombok.*;

/** 仅映射只追加审计日志表 sys_audit。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AuditLogPO {

    private String id;
    private String actorUserId;
    private String action;
    private String targetId;
    private String merchantId;
    private String detail;
    private Instant createdAt;
}
