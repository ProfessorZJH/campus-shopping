-- Phase 2.1: 统一 MySQL 持久化异步 Outbox 任务表（知识文档异步建索引、商品向量增量同步等）。
-- 幂等建表支持迁移重放；短事务领取租约 + 零事务远端调用 + attempt_token CAS 提交，不修改任何既有业务表行。

CREATE TABLE IF NOT EXISTS async_outbox_task (
 id VARCHAR(36) PRIMARY KEY,
 task_type VARCHAR(40) NOT NULL,
 dedupe_key VARCHAR(128) NOT NULL,
 aggregate_id VARCHAR(64) NOT NULL,
 payload_json TEXT NOT NULL,
 status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
 attempt_count INT NOT NULL DEFAULT 0,
 max_attempts INT NOT NULL DEFAULT 5,
 attempt_token VARCHAR(64) NULL,
 lease_expires_at DATETIME(3) NULL,
 next_run_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 last_error VARCHAR(500) NOT NULL DEFAULT '',
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 KEY ix_async_outbox_poll(status,next_run_at,id),
 KEY ix_async_outbox_lease(status,lease_expires_at,id),
 KEY ix_async_outbox_dedupe(task_type,dedupe_key,status),
 CONSTRAINT chk_async_outbox_status CHECK (status IN ('PENDING','PROCESSING','SUCCEEDED','DEAD')),
 CONSTRAINT chk_async_outbox_attempts CHECK (attempt_count >= 0 AND max_attempts >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
