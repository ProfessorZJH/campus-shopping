package cn.bugstack.ai.cases.identity;

import cn.bugstack.ai.domain.identity.model.valobj.AuditLogPageVO;

/** 只读审计日志查询用例；负责平台与商户隔离入口编排，不提供写入或删除能力。 */
public interface IAuditQueryCase {
    AuditLogPageVO adminAuditLogs(
        String actor,
        String merchantId,
        String action,
        String targetId,
        String from,
        String to,
        String cursor,
        int size
    );

    AuditLogPageVO merchantAuditLogs(
        String actor,
        String merchantId,
        String action,
        String targetId,
        String from,
        String to,
        String cursor,
        int size
    );
}
