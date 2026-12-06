package cn.bugstack.ai.cases.identity.impl;

import cn.bugstack.ai.cases.identity.IAuditQueryCase;
import cn.bugstack.ai.domain.identity.model.valobj.AuditLogPageVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeParseException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 审计日志只读查询用例：解析时间边界后委派领域服务执行实时复权、脱敏与游标翻页。 */
@Service
@Transactional(readOnly = true)
public class AuditQueryCaseImpl implements IAuditQueryCase {

    private final IAccessService access;

    public AuditQueryCaseImpl(IAccessService access) {
        this.access = access;
    }

    @Override
    public AuditLogPageVO adminAuditLogs(
        String actor,
        String merchantId,
        String action,
        String targetId,
        String from,
        String to,
        String cursor,
        int size
    ) {
        return access.adminAuditLogs(actor, merchantId, action, targetId, parseBound(from, false), parseBound(to, true), cursor, size);
    }

    @Override
    public AuditLogPageVO merchantAuditLogs(
        String actor,
        String merchantId,
        String action,
        String targetId,
        String from,
        String to,
        String cursor,
        int size
    ) {
        return access.merchantAuditLogs(actor, merchantId, action, targetId, parseBound(from, false), parseBound(to, true), cursor, size);
    }

    private static Instant parseBound(String raw, boolean endOfDay) {
        if (raw == null || raw.isBlank()) return null;
        String value = raw.strip();
        if (value.length() > 64) throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        try {
            return Instant.parse(value);
        } catch (DateTimeParseException ignored) {}
        try {
            return OffsetDateTime.parse(value).toInstant();
        } catch (DateTimeParseException ignored) {}
        try {
            LocalDate date = LocalDate.parse(value);
            return endOfDay ? date.plusDays(1).atStartOfDay().toInstant(ZoneOffset.UTC).minusMillis(1) : date.atStartOfDay().toInstant(ZoneOffset.UTC);
        } catch (DateTimeParseException ignored) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
    }
}
