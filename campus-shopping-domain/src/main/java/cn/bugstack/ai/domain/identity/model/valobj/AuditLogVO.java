package cn.bugstack.ai.domain.identity.model.valobj;

import java.time.Instant;

/** 只读审计日志值对象；detail 在对外展示前由领域服务脱敏截断。 */
public record AuditLogVO(
    String id,
    String actorUserId,
    String action,
    String targetId,
    String merchantId,
    String detail,
    Instant createdAt
) {}
