-- 流式穿插生成式 UI（Streamed Interleaved GenUI）结构化块持久化；
-- 仅在 ai_message 追加可空 JSON 列 blocks_json，旧历史行保持 NULL 并按纯文本兼容还原，支持幂等重放。
SET @message_blocks_json := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_message' AND COLUMN_NAME='blocks_json'
);
SET @message_blocks_json_ddl := IF(
    @message_blocks_json=0,
    'ALTER TABLE ai_message ADD COLUMN blocks_json JSON NULL AFTER content',
    'SELECT 1 AS already_applied'
);
PREPARE message_blocks_json_stmt FROM @message_blocks_json_ddl;
EXECUTE message_blocks_json_stmt;
DEALLOCATE PREPARE message_blocks_json_stmt;
