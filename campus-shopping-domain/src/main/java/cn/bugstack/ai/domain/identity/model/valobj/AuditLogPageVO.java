package cn.bugstack.ai.domain.identity.model.valobj;

import java.util.List;

/** 游标分页审计日志视图（按 created_at DESC, id DESC 排序）。 */
public record AuditLogPageVO(List<AuditLogVO> items, int size, boolean hasNext, String nextCursor) {
    public AuditLogPageVO {
        items = items == null ? List.of() : List.copyOf(items);
    }
}
