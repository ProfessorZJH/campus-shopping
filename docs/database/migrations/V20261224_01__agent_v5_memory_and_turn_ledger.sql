-- Campus Buyer Agent v5: 会话轮次折叠账本、脱敏思考摘要、滑动窗口会话摘要与跨会话受控结构化偏好记忆表。
-- 仅追加可空 JSON 列与新建 ai_user_preference_memory 表，完全向后兼容旧历史行，支持幂等重放。

SET @v5_msg_turn_summary := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_message' AND COLUMN_NAME='turn_summary_json'
);
SET @v5_msg_turn_summary_ddl := IF(
    @v5_msg_turn_summary=0,
    'ALTER TABLE ai_message ADD COLUMN turn_summary_json JSON NULL COMMENT ''Agent v5 折叠核验轮次账本'' AFTER blocks_json',
    'SELECT 1 AS already_applied'
);
PREPARE v5_msg_turn_summary_stmt FROM @v5_msg_turn_summary_ddl;
EXECUTE v5_msg_turn_summary_stmt;
DEALLOCATE PREPARE v5_msg_turn_summary_stmt;

SET @v5_msg_thought_summary := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_message' AND COLUMN_NAME='thought_summary_json'
);
SET @v5_msg_thought_summary_ddl := IF(
    @v5_msg_thought_summary=0,
    'ALTER TABLE ai_message ADD COLUMN thought_summary_json JSON NULL COMMENT ''Agent v5 脱敏思考折叠摘要与工具轨迹'' AFTER turn_summary_json',
    'SELECT 1 AS already_applied'
);
PREPARE v5_msg_thought_summary_stmt FROM @v5_msg_thought_summary_ddl;
EXECUTE v5_msg_thought_summary_stmt;
DEALLOCATE PREPARE v5_msg_thought_summary_stmt;

SET @v5_conv_rolling_summary := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_conversation' AND COLUMN_NAME='rolling_summary_json'
);
SET @v5_conv_rolling_summary_ddl := IF(
    @v5_conv_rolling_summary=0,
    'ALTER TABLE ai_conversation ADD COLUMN rolling_summary_json JSON NULL COMMENT ''Agent v5 超长会话滑动窗口结构化摘要'' AFTER summary',
    'SELECT 1 AS already_applied'
);
PREPARE v5_conv_rolling_summary_stmt FROM @v5_conv_rolling_summary_ddl;
EXECUTE v5_conv_rolling_summary_stmt;
DEALLOCATE PREPARE v5_conv_rolling_summary_stmt;

CREATE TABLE IF NOT EXISTS ai_user_preference_memory (
 user_id VARCHAR(36) PRIMARY KEY,
 preferences_json JSON NOT NULL,
 version INT NOT NULL DEFAULT 1,
 updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
