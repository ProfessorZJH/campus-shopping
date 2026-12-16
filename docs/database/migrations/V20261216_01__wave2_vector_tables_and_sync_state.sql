-- Wave 2 (ADR-026): 权威向量投影与轻量版本补偿状态表（替代 async_outbox_task、ai_sync_checkpoint 与 Python SQLite）。
-- 全部建表、加列与加索引语句均支持幂等重放，不修改任何既有业务行数据。

CREATE TABLE IF NOT EXISTS ai_vector_index_meta (
    index_scope VARCHAR(32) PRIMARY KEY,
    active_model VARCHAR(128) NOT NULL DEFAULT '',
    active_dim INT NOT NULL DEFAULT 0,
    milvus_collection VARCHAR(64) NOT NULL DEFAULT '',
    rebuild_status VARCHAR(24) NOT NULL DEFAULT 'IDLE',
    rebuild_generation BIGINT NOT NULL DEFAULT 1,
    rebuild_started_at DATETIME(3) NULL,
    rebuild_completed_at DATETIME(3) NULL,
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT chk_vec_meta_scope CHECK (index_scope IN ('PRODUCT', 'KNOWLEDGE')),
    CONSTRAINT chk_vec_meta_rebuild CHECK (rebuild_status IN ('IDLE', 'REBUILDING', 'FAILED')),
    CONSTRAINT chk_vec_meta_dim CHECK (active_dim >= 0 AND active_dim <= 8192)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

INSERT IGNORE INTO ai_vector_index_meta(index_scope, active_model, active_dim, milvus_collection, rebuild_status, rebuild_generation)
VALUES
    ('PRODUCT', '', 0, '', 'IDLE', 1),
    ('KNOWLEDGE', '', 0, '', 'IDLE', 1);

CREATE TABLE IF NOT EXISTS ai_product_vector (
    product_id VARCHAR(36) PRIMARY KEY,
    merchant_id VARCHAR(36) NOT NULL,
    category_code VARCHAR(32) NOT NULL DEFAULT '',
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    source_version BIGINT NOT NULL DEFAULT 1,
    synced_version BIGINT NOT NULL DEFAULT 0,
    milvus_synced_version BIGINT NOT NULL DEFAULT 0,
    content_hash CHAR(64) NOT NULL DEFAULT '',
    vector_content_hash CHAR(64) NOT NULL DEFAULT '',
    index_text VARCHAR(2000) NOT NULL DEFAULT '',
    filter_meta_json JSON NULL,
    embedding_model VARCHAR(128) NOT NULL DEFAULT '',
    embedding_dim INT NOT NULL DEFAULT 0,
    vector_blob MEDIUMBLOB NULL,
    vector_norm DOUBLE NOT NULL DEFAULT 0,
    sync_status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
    lease_token VARCHAR(36) NULL,
    lease_expires_at DATETIME(3) NULL,
    retry_count INT NOT NULL DEFAULT 0,
    next_retry_at DATETIME(3) NULL,
    last_error_code VARCHAR(64) NOT NULL DEFAULT '',
    last_synced_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    KEY ix_prod_vec_comp (sync_status, next_retry_at, product_id),
    KEY ix_prod_vec_lease (sync_status, lease_expires_at, product_id),
    KEY ix_prod_vec_active_model (is_active, embedding_model, embedding_dim, product_id),
    KEY ix_prod_vec_delta (updated_at, product_id),
    KEY ix_prod_vec_merchant (merchant_id, is_active),
    CONSTRAINT chk_prod_vec_status CHECK (sync_status IN ('PENDING', 'EMBEDDED', 'SYNCED', 'FAILED', 'PENDING_DELETE', 'DELETED')),
    CONSTRAINT chk_prod_vec_ver CHECK (source_version >= 1 AND synced_version >= 0 AND milvus_synced_version >= 0),
    CONSTRAINT chk_prod_vec_retry CHECK (retry_count >= 0),
    CONSTRAINT chk_prod_vec_dim CHECK (embedding_dim >= 0 AND embedding_dim <= 8192)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_knowledge_chunk (
    chunk_id VARCHAR(64) PRIMARY KEY,
    document_id VARCHAR(36) NOT NULL,
    root_id VARCHAR(36) NOT NULL,
    base_id VARCHAR(36) NOT NULL,
    merchant_id VARCHAR(36) NULL,
    visibility VARCHAR(32) NOT NULL,
    document_version INT NOT NULL,
    source_version BIGINT NOT NULL DEFAULT 1,
    ordinal INT NOT NULL,
    title VARCHAR(120) NOT NULL,
    body TEXT NOT NULL,
    content_hash CHAR(64) NOT NULL,
    external_allowed TINYINT(1) NOT NULL DEFAULT 0,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    embedding_model VARCHAR(128) NOT NULL DEFAULT '',
    embedding_dim INT NOT NULL DEFAULT 0,
    vector_blob MEDIUMBLOB NOT NULL,
    vector_norm DOUBLE NOT NULL DEFAULT 0,
    sync_status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
    retry_count INT NOT NULL DEFAULT 0,
    next_retry_at DATETIME(3) NULL,
    last_error_code VARCHAR(64) NOT NULL DEFAULT '',
    last_synced_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_kb_chunk_doc_ord (document_id, ordinal),
    KEY ix_kb_chunk_doc_active (document_id, is_active, ordinal),
    KEY ix_kb_chunk_base_vis (base_id, visibility, is_active),
    KEY ix_kb_chunk_model_dim (external_allowed, is_active, embedding_model, embedding_dim),
    KEY ix_kb_chunk_comp (sync_status, next_retry_at, chunk_id),
    KEY ix_kb_chunk_delta (updated_at, chunk_id),
    CONSTRAINT chk_kb_chunk_status CHECK (sync_status IN ('PENDING', 'EMBEDDED', 'SYNCED', 'FAILED', 'DELETED')),
    CONSTRAINT chk_kb_chunk_ord CHECK (ordinal >= 0),
    CONSTRAINT chk_kb_chunk_dim CHECK (embedding_dim >= 1 AND embedding_dim <= 8192)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

SET @w2_col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_document' AND COLUMN_NAME='content_hash');
SET @w2_ddl := IF(@w2_col=0, 'ALTER TABLE ai_document ADD COLUMN content_hash CHAR(64) NOT NULL DEFAULT '''' AFTER content', 'SELECT 1 AS already_applied');
PREPARE w2_stmt FROM @w2_ddl;
EXECUTE w2_stmt;
DEALLOCATE PREPARE w2_stmt;

SET @w2_col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_document' AND COLUMN_NAME='embedding_model');
SET @w2_ddl := IF(@w2_col=0, 'ALTER TABLE ai_document ADD COLUMN embedding_model VARCHAR(128) NOT NULL DEFAULT '''' AFTER content_hash', 'SELECT 1 AS already_applied');
PREPARE w2_stmt FROM @w2_ddl;
EXECUTE w2_stmt;
DEALLOCATE PREPARE w2_stmt;

SET @w2_col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_document' AND COLUMN_NAME='embedding_dim');
SET @w2_ddl := IF(@w2_col=0, 'ALTER TABLE ai_document ADD COLUMN embedding_dim INT NOT NULL DEFAULT 0 AFTER embedding_model', 'SELECT 1 AS already_applied');
PREPARE w2_stmt FROM @w2_ddl;
EXECUTE w2_stmt;
DEALLOCATE PREPARE w2_stmt;

SET @w2_col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_document' AND COLUMN_NAME='milvus_sync_status');
SET @w2_ddl := IF(@w2_col=0, 'ALTER TABLE ai_document ADD COLUMN milvus_sync_status VARCHAR(24) NOT NULL DEFAULT ''NOT_REQUIRED'' AFTER embedding_dim', 'SELECT 1 AS already_applied');
PREPARE w2_stmt FROM @w2_ddl;
EXECUTE w2_stmt;
DEALLOCATE PREPARE w2_stmt;

SET @w2_col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_document' AND COLUMN_NAME='retry_count');
SET @w2_ddl := IF(@w2_col=0, 'ALTER TABLE ai_document ADD COLUMN retry_count INT NOT NULL DEFAULT 0 AFTER milvus_sync_status', 'SELECT 1 AS already_applied');
PREPARE w2_stmt FROM @w2_ddl;
EXECUTE w2_stmt;
DEALLOCATE PREPARE w2_stmt;

SET @w2_col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_document' AND COLUMN_NAME='next_retry_at');
SET @w2_ddl := IF(@w2_col=0, 'ALTER TABLE ai_document ADD COLUMN next_retry_at DATETIME(3) NULL AFTER retry_count', 'SELECT 1 AS already_applied');
PREPARE w2_stmt FROM @w2_ddl;
EXECUTE w2_stmt;
DEALLOCATE PREPARE w2_stmt;

SET @w2_col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_document' AND COLUMN_NAME='last_error_code');
SET @w2_ddl := IF(@w2_col=0, 'ALTER TABLE ai_document ADD COLUMN last_error_code VARCHAR(64) NOT NULL DEFAULT '''' AFTER next_retry_at', 'SELECT 1 AS already_applied');
PREPARE w2_stmt FROM @w2_ddl;
EXECUTE w2_stmt;
DEALLOCATE PREPARE w2_stmt;

SET @w2_col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_document' AND COLUMN_NAME='last_synced_at');
SET @w2_ddl := IF(@w2_col=0, 'ALTER TABLE ai_document ADD COLUMN last_synced_at DATETIME(3) NULL AFTER last_error_code', 'SELECT 1 AS already_applied');
PREPARE w2_stmt FROM @w2_ddl;
EXECUTE w2_stmt;
DEALLOCATE PREPARE w2_stmt;

SET @w2_col := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_document' AND COLUMN_NAME='updated_at');
SET @w2_ddl := IF(@w2_col=0, 'ALTER TABLE ai_document ADD COLUMN updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) AFTER last_synced_at', 'SELECT 1 AS already_applied');
PREPARE w2_stmt FROM @w2_ddl;
EXECUTE w2_stmt;
DEALLOCATE PREPARE w2_stmt;

SET @w2_idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_document' AND INDEX_NAME='ix_document_comp');
SET @w2_ddl := IF(@w2_idx=0, 'ALTER TABLE ai_document ADD KEY ix_document_comp (index_status, next_retry_at, id)', 'SELECT 1 AS already_applied');
PREPARE w2_stmt FROM @w2_ddl;
EXECUTE w2_stmt;
DEALLOCATE PREPARE w2_stmt;

SET @w2_idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_document' AND INDEX_NAME='ix_document_milvus_comp');
SET @w2_ddl := IF(@w2_idx=0, 'ALTER TABLE ai_document ADD KEY ix_document_milvus_comp (milvus_sync_status, next_retry_at, id)', 'SELECT 1 AS already_applied');
PREPARE w2_stmt FROM @w2_ddl;
EXECUTE w2_stmt;
DEALLOCATE PREPARE w2_stmt;
