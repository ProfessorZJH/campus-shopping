package cn.bugstack.ai.domain.shoppingai.model.valobj;

import cn.bugstack.ai.types.common.EnumValues;

/** 统一持久化异步 Outbox 任务类型字典。 */
public enum AsyncOutboxTaskTypeEnumVO {
    KNOWLEDGE_INDEX("知识文档索引"),
    PRODUCT_VECTOR_SYNC("商品向量增量同步");

    private final String info;

    AsyncOutboxTaskTypeEnumVO(String info) {
        this.info = info;
    }

    public String getCode() {
        return name();
    }

    public String getInfo() {
        return info;
    }

    public static AsyncOutboxTaskTypeEnumVO fromCode(String code) {
        return EnumValues.stored(AsyncOutboxTaskTypeEnumVO.class, code);
    }
}
