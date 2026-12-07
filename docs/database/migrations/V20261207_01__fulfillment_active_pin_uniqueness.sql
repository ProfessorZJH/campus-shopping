-- 自提 6 位核销码有效期内唯一性保障：新增可空 active_pin_hash 列，仅在 READY 有效态占位，终态置 NULL 释放复用。
-- 条件 DDL 与幂等回填支持迁移重放和中断后重跑；不修改历史业务订单金额或状态。

SET @ful_active_pin_col := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ful_pickup_task' AND COLUMN_NAME='active_pin_hash'
);
SET @ful_active_pin_col_ddl := IF(
    @ful_active_pin_col=0,
    'ALTER TABLE ful_pickup_task ADD COLUMN active_pin_hash CHAR(64) NULL',
    'SELECT 1 AS already_applied'
);
PREPARE ful_active_pin_col_stmt FROM @ful_active_pin_col_ddl;
EXECUTE ful_active_pin_col_stmt;
DEALLOCATE PREPARE ful_active_pin_col_stmt;

-- 非 READY 或无 pin_hash 的历史记录一律置空 active_pin_hash，确保不占用唯一索引槽位。
UPDATE ful_pickup_task
SET active_pin_hash = NULL
WHERE (status <> 'READY' OR pin_hash IS NULL)
  AND active_pin_hash IS NOT NULL;

-- 若历史存量 READY 记录存在同商户同 6 位码碰撞，先置空较旧冲突行的 active_pin_hash，保护唯一索引构建不失败。
UPDATE ful_pickup_task t
JOIN (
    SELECT id,
           ROW_NUMBER() OVER (
               PARTITION BY merchant_id, pin_hash
               ORDER BY COALESCE(expires_at, '1970-01-01 00:00:00.000') DESC, id DESC
           ) AS rn
    FROM ful_pickup_task
    WHERE status = 'READY' AND pin_hash IS NOT NULL
) ranked ON ranked.id = t.id
SET t.active_pin_hash = NULL
WHERE ranked.rn > 1
  AND t.active_pin_hash IS NOT NULL;

-- 安全回填每组 (merchant_id, pin_hash) 最新一条有效 READY 记录的 active_pin_hash。
UPDATE ful_pickup_task t
JOIN (
    SELECT id,
           ROW_NUMBER() OVER (
               PARTITION BY merchant_id, pin_hash
               ORDER BY COALESCE(expires_at, '1970-01-01 00:00:00.000') DESC, id DESC
           ) AS rn
    FROM ful_pickup_task
    WHERE status = 'READY' AND pin_hash IS NOT NULL
) ranked ON ranked.id = t.id
SET t.active_pin_hash = t.pin_hash
WHERE ranked.rn = 1
  AND t.active_pin_hash IS NULL;

SET @ful_active_pin_uk := (
    SELECT COUNT(*) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ful_pickup_task' AND INDEX_NAME='uk_pickup_merchant_active_pin'
);
SET @ful_active_pin_uk_ddl := IF(
    @ful_active_pin_uk=0,
    'ALTER TABLE ful_pickup_task ADD UNIQUE KEY uk_pickup_merchant_active_pin(merchant_id,active_pin_hash)',
    'SELECT 1 AS already_applied'
);
PREPARE ful_active_pin_uk_stmt FROM @ful_active_pin_uk_ddl;
EXECUTE ful_active_pin_uk_stmt;
DEALLOCATE PREPARE ful_active_pin_uk_stmt;
