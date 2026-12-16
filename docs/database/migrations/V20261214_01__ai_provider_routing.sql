-- 平台级多 AI 供应商、多加密 API Key 池与按能力槽位路由降级表（幂等建表，支持安全重放）。
-- 明文 API Key 永不落库，仅在 ai_provider_key.api_key_ciphertext 存储 AES-256-GCM 密文与脱敏掩码。

CREATE TABLE IF NOT EXISTS ai_provider (
 id VARCHAR(36) PRIMARY KEY,
 name VARCHAR(80) NOT NULL,
 preset_code VARCHAR(32) NOT NULL DEFAULT 'custom',
 protocol VARCHAR(32) NOT NULL DEFAULT 'OPENAI_COMPAT',
 base_url VARCHAR(512) NOT NULL,
 egress_proxy_url VARCHAR(512) NULL,
 connect_timeout_ms INT NOT NULL DEFAULT 8000,
 read_timeout_ms INT NOT NULL DEFAULT 60000,
 status VARCHAR(24) NOT NULL DEFAULT 'ENABLED',
 remark VARCHAR(255) NOT NULL DEFAULT '',
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 UNIQUE KEY uk_ai_provider_name(name),
 CONSTRAINT chk_ai_provider_status CHECK (status IN ('ENABLED','DISABLED')),
 CONSTRAINT chk_ai_provider_protocol CHECK (protocol IN ('OPENAI_COMPAT')),
 CONSTRAINT chk_ai_provider_timeouts CHECK (connect_timeout_ms >= 500 AND connect_timeout_ms <= 60000 AND read_timeout_ms >= 1000 AND read_timeout_ms <= 300000)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_provider_key (
 id VARCHAR(36) PRIMARY KEY,
 provider_id VARCHAR(36) NOT NULL,
 label VARCHAR(64) NOT NULL DEFAULT '主密钥',
 api_key_ciphertext VARCHAR(1024) NOT NULL,
 key_mask VARCHAR(32) NOT NULL,
 weight INT NOT NULL DEFAULT 100,
 status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
 last_probe_ok TINYINT(1) NULL,
 last_probe_http_status INT NULL,
 last_probe_latency_ms INT NULL,
 last_probe_error VARCHAR(160) NULL,
 last_probe_at DATETIME(3) NULL,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 KEY idx_ai_provider_key_provider(provider_id,status),
 CONSTRAINT chk_ai_provider_key_status CHECK (status IN ('ACTIVE','DISABLED','EXHAUSTED')),
 CONSTRAINT chk_ai_provider_key_weight CHECK (weight >= 1 AND weight <= 1000)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_routing_policy (
 capability VARCHAR(32) PRIMARY KEY,
 strategy VARCHAR(32) NOT NULL DEFAULT 'PRIORITY_FAILOVER',
 max_attempts INT NOT NULL DEFAULT 3,
 first_token_timeout_ms INT NOT NULL DEFAULT 15000,
 fallback_to_env TINYINT(1) NOT NULL DEFAULT 1,
 cb_failure_threshold INT NOT NULL DEFAULT 3,
 cb_cooldown_seconds INT NOT NULL DEFAULT 20,
 revision BIGINT NOT NULL DEFAULT 1,
 updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 CONSTRAINT chk_ai_routing_capability CHECK (capability IN ('CHAT_MAIN','CHAT_FAST','EMBEDDING','VISION','RERANKER')),
 CONSTRAINT chk_ai_routing_strategy CHECK (strategy IN ('PRIORITY_FAILOVER','WEIGHTED_ROUND_ROBIN','LOWEST_LATENCY','DRAIN_QUOTA')),
 CONSTRAINT chk_ai_routing_params CHECK (max_attempts >= 1 AND max_attempts <= 10 AND first_token_timeout_ms >= 1000 AND first_token_timeout_ms <= 120000 AND cb_failure_threshold >= 1 AND cb_failure_threshold <= 20 AND cb_cooldown_seconds >= 5 AND cb_cooldown_seconds <= 3600 AND revision >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_route_target (
 id VARCHAR(36) PRIMARY KEY,
 capability VARCHAR(32) NOT NULL,
 provider_id VARCHAR(36) NOT NULL,
 upstream_model VARCHAR(128) NOT NULL,
 priority INT NOT NULL DEFAULT 10,
 weight INT NOT NULL DEFAULT 100,
 dimensions INT NULL,
 enabled TINYINT(1) NOT NULL DEFAULT 1,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 KEY idx_ai_route_target_cap(capability,enabled,priority),
 KEY idx_ai_route_target_provider(provider_id),
 CONSTRAINT chk_ai_route_target_capability CHECK (capability IN ('CHAT_MAIN','CHAT_FAST','EMBEDDING','VISION','RERANKER')),
 CONSTRAINT chk_ai_route_target_params CHECK (priority >= 1 AND priority <= 1000 AND weight >= 1 AND weight <= 1000 AND (dimensions IS NULL OR dimensions = 0 OR (dimensions >= 64 AND dimensions <= 4096)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
