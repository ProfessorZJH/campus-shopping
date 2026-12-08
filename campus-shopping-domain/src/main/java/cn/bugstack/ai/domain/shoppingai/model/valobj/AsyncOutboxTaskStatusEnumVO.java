package cn.bugstack.ai.domain.shoppingai.model.valobj;

import cn.bugstack.ai.types.common.EnumValues;

/** 统一持久化异步 Outbox 任务状态机：PENDING -> PROCESSING -> SUCCEEDED / PENDING(退避) / DEAD。 */
public enum AsyncOutboxTaskStatusEnumVO {
    PENDING("待执行"),
    PROCESSING("执行中"),
    SUCCEEDED("已完成"),
    DEAD("死信终态");

    private final String info;

    AsyncOutboxTaskStatusEnumVO(String info) {
        this.info = info;
    }

    public String getCode() {
        return name();
    }

    public String getInfo() {
        return info;
    }

    public static AsyncOutboxTaskStatusEnumVO fromCode(String code) {
        return EnumValues.stored(AsyncOutboxTaskStatusEnumVO.class, code);
    }
}
