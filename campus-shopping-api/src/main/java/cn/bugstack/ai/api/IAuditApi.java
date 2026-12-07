package cn.bugstack.ai.api;

import cn.bugstack.ai.api.dto.AuditLogPageResponseDTO;
import cn.bugstack.ai.api.response.Response;
import java.security.Principal;

/** 只读审计日志对外契约，由 Trigger 的 AuditController 实现。 */
public interface IAuditApi {
    /** 平台管理员游标分页检索全量审计日志（含平台级动作）。 */
    Response<AuditLogPageResponseDTO> adminAuditLogs(
        String merchantId,
        String action,
        String targetId,
        String from,
        String to,
        String cursor,
        int size,
        Principal principal
    );

    /** 商户管理员游标分页检索本商户审计日志（merchantId 仅取自路径）。 */
    Response<AuditLogPageResponseDTO> merchantAuditLogs(
        String merchantId,
        String action,
        String targetId,
        String from,
        String to,
        String cursor,
        int size,
        Principal principal
    );
}
