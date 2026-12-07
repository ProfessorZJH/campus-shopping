package cn.bugstack.ai.cases.catalog.model;

/** 商品目录变更事件；由商品写用例在事务内发布，供监听器在提交后触发增量向量索引同步。 */
public record ProductCatalogChangedEvent(String productId, String reason) {}
