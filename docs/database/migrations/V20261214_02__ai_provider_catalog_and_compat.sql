-- AI 供应商协议兼容扩展字段与持久模型目录表（幂等迁移，支持安全重放）。
-- 为 ai_provider 追加自定义请求头、端点路径覆写、协议兼容选项及模型目录同步时间戳，并新增 ai_provider_model 目录表。

SET @provider_extra_headers_json := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_provider' AND COLUMN_NAME='extra_headers_json'
);
SET @provider_extra_headers_json_ddl := IF(
    @provider_extra_headers_json=0,
    'ALTER TABLE ai_provider ADD COLUMN extra_headers_json VARCHAR(2048) NOT NULL DEFAULT ''{}'' AFTER remark',
    'SELECT 1 AS already_applied'
);
PREPARE provider_extra_headers_json_stmt FROM @provider_extra_headers_json_ddl;
EXECUTE provider_extra_headers_json_stmt;
DEALLOCATE PREPARE provider_extra_headers_json_stmt;

SET @provider_endpoint_paths_json := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_provider' AND COLUMN_NAME='endpoint_paths_json'
);
SET @provider_endpoint_paths_json_ddl := IF(
    @provider_endpoint_paths_json=0,
    'ALTER TABLE ai_provider ADD COLUMN endpoint_paths_json VARCHAR(1024) NOT NULL DEFAULT ''{}'' AFTER extra_headers_json',
    'SELECT 1 AS already_applied'
);
PREPARE provider_endpoint_paths_json_stmt FROM @provider_endpoint_paths_json_ddl;
EXECUTE provider_endpoint_paths_json_stmt;
DEALLOCATE PREPARE provider_endpoint_paths_json_stmt;

SET @provider_compat_options_json := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_provider' AND COLUMN_NAME='compat_options_json'
);
SET @provider_compat_options_json_ddl := IF(
    @provider_compat_options_json=0,
    'ALTER TABLE ai_provider ADD COLUMN compat_options_json VARCHAR(1024) NOT NULL DEFAULT ''{}'' AFTER endpoint_paths_json',
    'SELECT 1 AS already_applied'
);
PREPARE provider_compat_options_json_stmt FROM @provider_compat_options_json_ddl;
EXECUTE provider_compat_options_json_stmt;
DEALLOCATE PREPARE provider_compat_options_json_stmt;

SET @provider_models_synced_at := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_provider' AND COLUMN_NAME='models_synced_at'
);
SET @provider_models_synced_at_ddl := IF(
    @provider_models_synced_at=0,
    'ALTER TABLE ai_provider ADD COLUMN models_synced_at DATETIME(3) NULL AFTER compat_options_json',
    'SELECT 1 AS already_applied'
);
PREPARE provider_models_synced_at_stmt FROM @provider_models_synced_at_ddl;
EXECUTE provider_models_synced_at_stmt;
DEALLOCATE PREPARE provider_models_synced_at_stmt;

CREATE TABLE IF NOT EXISTS ai_provider_model (
 id VARCHAR(36) PRIMARY KEY,
 provider_id VARCHAR(36) NOT NULL,
 model_id VARCHAR(128) NOT NULL,
 display_name VARCHAR(128) NOT NULL DEFAULT '',
 capabilities_json VARCHAR(256) NOT NULL DEFAULT '["CHAT_MAIN"]',
 suggested_dimensions INT NULL,
 context_length INT NULL,
 source VARCHAR(16) NOT NULL DEFAULT 'DISCOVERED',
 manual_override TINYINT(1) NOT NULL DEFAULT 0,
 enabled TINYINT(1) NOT NULL DEFAULT 1,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 UNIQUE KEY uk_ai_provider_model(provider_id,model_id),
 KEY idx_ai_provider_model_provider(provider_id,enabled),
 CONSTRAINT chk_ai_provider_model_source CHECK (source IN ('DISCOVERED','MANUAL')),
 CONSTRAINT chk_ai_provider_model_dims CHECK (suggested_dimensions IS NULL OR suggested_dimensions = 0 OR (suggested_dimensions >= 64 AND suggested_dimensions <= 4096))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
