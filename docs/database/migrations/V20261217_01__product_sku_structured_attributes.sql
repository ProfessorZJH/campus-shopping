-- Wave 3 (ADR-025): 商品与 SKU 受控结构化属性标签（支持 AI 神经符号过滤、向量元数据投影与首页冷启动推荐）。
-- 仅追加可空 JSON 列 attributes_json / spec_attributes_json，不修改任何历史业务数据，支持幂等重放。

SET @w3_prod_attr := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='cat_product' AND COLUMN_NAME='attributes_json'
);
SET @w3_prod_ddl := IF(
    @w3_prod_attr=0,
    'ALTER TABLE cat_product ADD COLUMN attributes_json JSON NULL COMMENT ''商品级结构化属性(flavor/sugarLevel/caffeine/dietaryTags/scenarios/traits/tags/brand)'' AFTER created_at',
    'SELECT 1 AS already_applied'
);
PREPARE w3_prod_stmt FROM @w3_prod_ddl;
EXECUTE w3_prod_stmt;
DEALLOCATE PREPARE w3_prod_stmt;

SET @w3_sku_attr := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='cat_sku' AND COLUMN_NAME='spec_attributes_json'
);
SET @w3_sku_ddl := IF(
    @w3_sku_attr=0,
    'ALTER TABLE cat_sku ADD COLUMN spec_attributes_json JSON NULL COMMENT ''SKU级结构化数值与规格属性(netVolumeMl/netWeightG/packCount等)'' AFTER version',
    'SELECT 1 AS already_applied'
);
PREPARE w3_sku_stmt FROM @w3_sku_ddl;
EXECUTE w3_sku_stmt;
DEALLOCATE PREPARE w3_sku_stmt;
