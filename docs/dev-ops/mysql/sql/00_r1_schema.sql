CREATE DATABASE IF NOT EXISTS campus_shopping CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
USE campus_shopping;
-- BEGIN GENERATED SCHEMA PREFLIGHT
SET @campus_new_schema := (SELECT COUNT(*)=0 FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='iam_user');
-- END GENERATED SCHEMA PREFLIGHT
-- R1 完整表结构。不得通过删除数据库覆盖用户旧数据。
CREATE TABLE IF NOT EXISTS iam_user (
 id VARCHAR(36) PRIMARY KEY, username VARCHAR(64) NOT NULL, password_hash VARCHAR(255) NOT NULL, display_name VARCHAR(50) NOT NULL,
 status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE', version BIGINT NOT NULL DEFAULT 0,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3), UNIQUE KEY uk_iam_user_username(username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS iam_platform_role (
 user_id VARCHAR(36) NOT NULL, role VARCHAR(32) NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY(user_id,role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS iam_merchant_membership (
 merchant_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, role VARCHAR(16) NOT NULL, status VARCHAR(16) NOT NULL,
 source_application_id VARCHAR(64), version BIGINT NOT NULL DEFAULT 0, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY(merchant_id,user_id), KEY ix_member_user(user_id,status), KEY ix_member_role(merchant_id,role,status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS iam_invitation (
 id VARCHAR(36) PRIMARY KEY, merchant_id VARCHAR(36) NOT NULL, target_user_id VARCHAR(36) NOT NULL, invited_by VARCHAR(36) NOT NULL,
 status VARCHAR(16) NOT NULL, expires_at DATETIME(3) NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), KEY ix_inv_target(target_user_id,status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS sys_audit (
 id VARCHAR(36) PRIMARY KEY, actor_user_id VARCHAR(36) NOT NULL, action VARCHAR(80) NOT NULL, target_id VARCHAR(64) NOT NULL, merchant_id VARCHAR(36),
 detail VARCHAR(1000) NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), KEY ix_audit_merchant(merchant_id,created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS mer_application (
 application_id VARCHAR(64) PRIMARY KEY, applicant_user_id VARCHAR(64) NOT NULL, request_key VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, merchant_name VARCHAR(100) NOT NULL,
 category VARCHAR(50), contact_name VARCHAR(50), contact_phone VARCHAR(30), store_name VARCHAR(100), campus_location VARCHAR(200),
 status VARCHAR(20) NOT NULL DEFAULT 'SUBMITTED', reviewer_user_id VARCHAR(64), rejection_reason VARCHAR(500), opened_merchant_id VARCHAR(36),
 version INT NOT NULL DEFAULT 0, create_time DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), update_time DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
 UNIQUE KEY uk_app_request(applicant_user_id,request_key), KEY ix_app_status(status,create_time), KEY ix_app_applicant(applicant_user_id,create_time DESC,application_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS mer_merchant (
 id VARCHAR(36) PRIMARY KEY, source_application_id VARCHAR(64) NOT NULL, name VARCHAR(100) NOT NULL, category VARCHAR(50) NOT NULL,
 status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE', version BIGINT NOT NULL DEFAULT 0, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), UNIQUE KEY uk_merchant_application(source_application_id), KEY ix_merchant_status_created(status,created_at DESC,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS mer_store (
 id VARCHAR(36) PRIMARY KEY, merchant_id VARCHAR(36) NOT NULL, name VARCHAR(100) NOT NULL, location VARCHAR(200) NOT NULL,
 description VARCHAR(2000) NOT NULL DEFAULT '', business_hours VARCHAR(200) NOT NULL DEFAULT '', image_url VARCHAR(255) NOT NULL DEFAULT '',
 UNIQUE KEY uk_store_merchant(merchant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS cat_category (
 code VARCHAR(32) PRIMARY KEY, name VARCHAR(50) NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS cat_product (
 id VARCHAR(36) PRIMARY KEY, merchant_id VARCHAR(36) NOT NULL, store_id VARCHAR(36) NOT NULL, title VARCHAR(100) NOT NULL,
 description TEXT NOT NULL, image_url VARCHAR(255) NOT NULL, category_code VARCHAR(32) NOT NULL, status VARCHAR(20) NOT NULL, version BIGINT NOT NULL DEFAULT 0,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), attributes_json JSON NULL COMMENT '商品级结构化属性(flavor/sugarLevel/caffeine/dietaryTags/scenarios/traits/tags/brand)', KEY ix_product_merchant(merchant_id,status), KEY ix_product_merchant_newest(merchant_id,status,created_at DESC,id), KEY ix_product_public_newest(status,created_at DESC,id,merchant_id), KEY ix_product_category(category_code,status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS cat_product_image (
 image_id VARCHAR(36) PRIMARY KEY, product_id VARCHAR(36) NOT NULL, provider VARCHAR(32) NOT NULL,
 object_key VARCHAR(512) NOT NULL, url VARCHAR(255) NOT NULL, sort_order TINYINT UNSIGNED NOT NULL,
 UNIQUE KEY uk_product_image_order(product_id,sort_order), UNIQUE KEY uk_product_image_object(product_id,object_key),
 KEY ix_product_image_product(product_id,sort_order), CONSTRAINT ck_product_image_order CHECK (sort_order BETWEEN 0 AND 7)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS cat_product_image_upload (
 object_key VARCHAR(512) NOT NULL, merchant_id VARCHAR(36) NOT NULL, usage_type VARCHAR(16) NOT NULL DEFAULT 'PRODUCT', product_id VARCHAR(36),
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY (object_key,merchant_id),
 KEY ix_product_image_upload_merchant(merchant_id,product_id), KEY ix_product_image_upload_product(product_id),
 CONSTRAINT ck_product_image_upload_usage CHECK (usage_type IN ('PRODUCT','STORE'))
 ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS cat_sku (
 id VARCHAR(36) PRIMARY KEY, product_id VARCHAR(36) NOT NULL, merchant_id VARCHAR(36) NOT NULL, store_id VARCHAR(36) NOT NULL,
 spec_key VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, price_cent BIGINT NOT NULL, status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE', version BIGINT NOT NULL DEFAULT 0,
 spec_attributes_json JSON NULL COMMENT 'SKU级结构化数值与规格属性(netVolumeMl/netWeightG/packCount等)',
 UNIQUE KEY uk_sku_spec(product_id,spec_key), CONSTRAINT ck_sku_price CHECK (price_cent > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS cat_product_favorite (
 user_id VARCHAR(36) NOT NULL,
 product_id VARCHAR(36) NOT NULL,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 PRIMARY KEY(user_id,product_id),
 KEY ix_favorite_user(user_id,created_at DESC,product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS inv_stock_balance (
 merchant_id VARCHAR(36) NOT NULL, store_id VARCHAR(36) NOT NULL, sku_id VARCHAR(36) NOT NULL, on_hand BIGINT NOT NULL DEFAULT 0,
 reserved BIGINT NOT NULL DEFAULT 0, version BIGINT NOT NULL DEFAULT 0, PRIMARY KEY(store_id,sku_id), UNIQUE KEY uk_stock_sku(sku_id), KEY ix_stock_merchant(merchant_id), KEY ix_stock_sku(sku_id), KEY ix_stock_merchant_sku(merchant_id,sku_id),
 CONSTRAINT ck_stock_balance CHECK (on_hand >= reserved AND reserved >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS inv_reservation (
 order_id VARCHAR(36) NOT NULL, store_id VARCHAR(36) NOT NULL, sku_id VARCHAR(36) NOT NULL, quantity INT NOT NULL,
 status VARCHAR(16) NOT NULL, PRIMARY KEY(order_id,sku_id), CONSTRAINT ck_reservation_qty CHECK (quantity>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS inv_stock_movement (
 id VARCHAR(36) PRIMARY KEY, merchant_id VARCHAR(36) NOT NULL, store_id VARCHAR(36) NOT NULL, sku_id VARCHAR(36) NOT NULL,
 type VARCHAR(16) NOT NULL, quantity INT NOT NULL, biz_key VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 UNIQUE KEY uk_stock_movement(store_id,sku_id,type,biz_key), KEY ix_movement_merchant(merchant_id,created_at DESC,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS trd_cart_item (
 user_id VARCHAR(36) NOT NULL, merchant_id VARCHAR(36) NOT NULL, sku_id VARCHAR(36) NOT NULL, quantity INT NOT NULL,
 version BIGINT NOT NULL DEFAULT 0, PRIMARY KEY(user_id,sku_id), CONSTRAINT ck_cart_quantity CHECK(quantity BETWEEN 1 AND 99)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS trd_checkout_request (
 user_id VARCHAR(36) NOT NULL, request_key VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, fingerprint CHAR(64) NOT NULL, order_id VARCHAR(36), PRIMARY KEY(user_id,request_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS trd_order (
 id VARCHAR(36) PRIMARY KEY, buyer_id VARCHAR(36) NOT NULL, merchant_id VARCHAR(36) NOT NULL, store_id VARCHAR(36) NOT NULL,
 pickup_store_name VARCHAR(100) NOT NULL DEFAULT '', pickup_location VARCHAR(200) NOT NULL DEFAULT '',
 total_cent BIGINT NOT NULL, status VARCHAR(24) NOT NULL, deadline DATETIME(3) NOT NULL, version BIGINT NOT NULL DEFAULT 0,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 buyer_remark VARCHAR(200) NOT NULL DEFAULT '', pickup_slot VARCHAR(64) NOT NULL DEFAULT 'IMMEDIATE',
 payment_channel VARCHAR(24) NOT NULL DEFAULT '', payment_trade_no VARCHAR(64) NOT NULL DEFAULT '',
 KEY ix_order_buyer(buyer_id,created_at), KEY ix_order_buyer_page(buyer_id,status,created_at DESC,id), KEY ix_order_merchant(merchant_id,status), KEY ix_order_merchant_page(merchant_id,status,created_at DESC,id), KEY ix_order_merchant_created(merchant_id,created_at DESC,id), KEY ix_order_expiry(status,deadline), KEY ix_order_created(created_at,id), CONSTRAINT ck_order_total CHECK(total_cent>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS trd_order_event (
 id VARCHAR(36) PRIMARY KEY,
 event_seq BIGINT NOT NULL AUTO_INCREMENT,
 order_id VARCHAR(36) NOT NULL,
 after_sale_id VARCHAR(36) NULL,
 event_type VARCHAR(32) NOT NULL,
 event_time DATETIME(3) NOT NULL,
 actor_id VARCHAR(36) NULL,
 actor_role VARCHAR(24) NULL,
 reason VARCHAR(500) NOT NULL DEFAULT '',
 dedupe_key VARCHAR(80) NOT NULL,
 UNIQUE KEY uk_order_event_dedupe(order_id,dedupe_key),
 UNIQUE KEY uk_order_event_seq(event_seq),
 KEY ix_order_event_time(order_id,event_time,event_seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS trd_order_item (
 order_id VARCHAR(36) NOT NULL, sku_id VARCHAR(36) NOT NULL, title VARCHAR(100) NOT NULL, spec_key VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
 image_url VARCHAR(255) NOT NULL DEFAULT '', unit_price_cent BIGINT NOT NULL, quantity INT NOT NULL, PRIMARY KEY(order_id,sku_id),
 CONSTRAINT ck_order_item_values CHECK(unit_price_cent > 0 AND quantity BETWEEN 1 AND 99)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS trd_payment (
 order_id VARCHAR(36) PRIMARY KEY, amount_cent BIGINT NOT NULL, status VARCHAR(16) NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), CONSTRAINT ck_payment_amount CHECK(amount_cent > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS trd_after_sale (
 id VARCHAR(36) PRIMARY KEY, order_id VARCHAR(36) NOT NULL, buyer_id VARCHAR(36) NOT NULL, merchant_id VARCHAR(36) NOT NULL,
 status VARCHAR(16) NOT NULL, reason VARCHAR(500) NOT NULL, decision_reason VARCHAR(500) NOT NULL DEFAULT '', created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 evidence_image_url VARCHAR(255) NOT NULL DEFAULT '',
 UNIQUE KEY uk_after_order(order_id), KEY ix_after_sale_merchant_page(merchant_id,status,created_at DESC,id), KEY ix_after_sale_status_created(status,created_at DESC,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS trd_refund (
 order_id VARCHAR(36) PRIMARY KEY, amount_cent BIGINT NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), CONSTRAINT ck_refund_amount CHECK(amount_cent > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS trd_order_review (
 id VARCHAR(36) PRIMARY KEY,
 order_id VARCHAR(36) NOT NULL,
 product_id VARCHAR(36) NOT NULL,
 merchant_id VARCHAR(36) NOT NULL,
 buyer_id VARCHAR(36) NOT NULL,
 buyer_name VARCHAR(50) NOT NULL,
 rating TINYINT NOT NULL,
 tags VARCHAR(200) NOT NULL DEFAULT '',
 content VARCHAR(500) NOT NULL,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 UNIQUE KEY uk_review_order_product(order_id,product_id),
 KEY ix_review_product(product_id,created_at DESC,id),
 CONSTRAINT ck_review_rating CHECK (rating BETWEEN 1 AND 5)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ful_pickup_task (
 id VARCHAR(36) PRIMARY KEY, order_id VARCHAR(36) NOT NULL, merchant_id VARCHAR(36) NOT NULL, store_id VARCHAR(36) NOT NULL,
 buyer_id VARCHAR(36) NOT NULL, status VARCHAR(16) NOT NULL, credential_hash CHAR(64), expires_at DATETIME(3),
 pickup_code VARCHAR(16) NOT NULL DEFAULT '', pin_hash CHAR(64) NULL, active_pin_hash CHAR(64) NULL,
 UNIQUE KEY uk_pickup_order(order_id), UNIQUE KEY uk_pickup_merchant_active_pin(merchant_id,active_pin_hash), KEY ix_pickup_merchant(merchant_id,status), KEY ix_pickup_merchant_pin(merchant_id,status,pin_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ful_pickup_verification (
 id VARCHAR(36) PRIMARY KEY, pickup_id VARCHAR(36) NOT NULL, operator_user_id VARCHAR(36) NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), UNIQUE KEY uk_pickup_verified(pickup_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_knowledge_base (
 id VARCHAR(36) PRIMARY KEY, name VARCHAR(100) NOT NULL, merchant_id VARCHAR(36), visibility VARCHAR(32) NOT NULL, created_by VARCHAR(36) NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), KEY ix_knowledge_base_created(created_at DESC,id), KEY ix_knowledge_base_merchant(merchant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_knowledge_quota (id VARCHAR(16) PRIMARY KEY, used_count INT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT IGNORE INTO ai_knowledge_quota(id,used_count) SELECT 'global',COUNT(*) FROM ai_knowledge_base;

CREATE TABLE IF NOT EXISTS ai_document_root (
 id VARCHAR(36) PRIMARY KEY, base_id VARCHAR(36) NOT NULL, active_document_id VARCHAR(36), version_counter INT NOT NULL DEFAULT 0, KEY ix_document_root_active(active_document_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_knowledge_usage (
 owner_id VARCHAR(36) PRIMARY KEY, document_count INT NOT NULL DEFAULT 0, content_bytes BIGINT NOT NULL DEFAULT 0,
 index_window DATETIME(3) NULL, index_count INT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_document (
 id VARCHAR(36) PRIMARY KEY, root_id VARCHAR(36) NOT NULL, base_id VARCHAR(36) NOT NULL, version INT NOT NULL, title VARCHAR(120) NOT NULL,
 status VARCHAR(20) NOT NULL, index_status VARCHAR(20) NOT NULL, index_attempt VARCHAR(36) NULL, index_expires_at DATETIME(3) NULL, index_version INT NULL, content LONGTEXT NOT NULL,
 content_hash CHAR(64) NOT NULL DEFAULT '', embedding_model VARCHAR(128) NOT NULL DEFAULT '', embedding_dim INT NOT NULL DEFAULT 0,
 milvus_sync_status VARCHAR(24) NOT NULL DEFAULT 'NOT_REQUIRED', retry_count INT NOT NULL DEFAULT 0, next_retry_at DATETIME(3) NULL,
 last_error_code VARCHAR(64) NOT NULL DEFAULT '', last_synced_at DATETIME(3) NULL, updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 error VARCHAR(500) NOT NULL DEFAULT '',
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), UNIQUE KEY uk_doc_version(root_id,version), KEY ix_document_base(base_id,created_at DESC,id), KEY ix_document_base_index_lease(base_id,index_expires_at,id),
 KEY ix_document_comp(index_status,next_retry_at,id), KEY ix_document_milvus_comp(milvus_sync_status,next_retry_at,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_conversation (
 processing_owner VARCHAR(64) NULL, processing_until DATETIME(3) NULL, id VARCHAR(36) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, title VARCHAR(100) NOT NULL, summary VARCHAR(200) NOT NULL DEFAULT '', rolling_summary_json JSON NULL, turn_token VARCHAR(36) NULL, turn_expires_at DATETIME(3) NULL, turn_status VARCHAR(24) NOT NULL DEFAULT 'IDLE', turn_cancel_requested_at DATETIME(3) NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), last_active_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), KEY ix_conversation_owner(user_id,created_at), KEY ix_conversation_activity(user_id,last_active_at DESC,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_message (
 seq_no BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
 id VARCHAR(36) PRIMARY KEY, conversation_id VARCHAR(36) NOT NULL, role VARCHAR(16) NOT NULL, content TEXT NOT NULL, blocks_json JSON NULL, turn_summary_json JSON NULL, thought_summary_json JSON NULL, access_fingerprint CHAR(64), citation_recorded TINYINT(1) NOT NULL DEFAULT 0,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), KEY ix_message_conversation(conversation_id,created_at), KEY ix_message_sequence(conversation_id,seq_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_user_preference_memory (
 user_id VARCHAR(36) PRIMARY KEY,
 preferences_json JSON NOT NULL,
 version INT NOT NULL DEFAULT 1,
 updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_message_citation (
 message_id VARCHAR(36) NOT NULL, ordinal INT NOT NULL, document_id VARCHAR(36) NOT NULL, root_id VARCHAR(36) NOT NULL, document_version INT NOT NULL,
 chunk_id VARCHAR(100) NOT NULL, title VARCHAR(120) NOT NULL, snippet VARCHAR(500) NOT NULL DEFAULT '', PRIMARY KEY(message_id,ordinal), KEY ix_message_citation_document(document_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_proposal (
 id VARCHAR(36) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, conversation_id VARCHAR(36) NOT NULL, status VARCHAR(16) NOT NULL,
 items_json TEXT NOT NULL, selection_hash CHAR(64), expires_at DATETIME(3) NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), KEY ix_proposal_conversation(user_id,conversation_id,created_at DESC,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS sys_schema_version (
 version INT PRIMARY KEY, installed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE IF NOT EXISTS trd_cart_owner (user_id VARCHAR(36) PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- RBAC 商户自定义角色，只能由 Owner 创建；内置 OWNER/CLERK 由领域白名单计算。
CREATE TABLE IF NOT EXISTS iam_merchant_role (
 merchant_id VARCHAR(36) NOT NULL, role_code VARCHAR(16) NOT NULL, name VARCHAR(40) NOT NULL,
 version BIGINT NOT NULL DEFAULT 0, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 PRIMARY KEY(merchant_id,role_code), UNIQUE KEY uk_merchant_role_name(merchant_id,name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS iam_merchant_role_permission (
 merchant_id VARCHAR(36) NOT NULL, role_code VARCHAR(16) NOT NULL, permission VARCHAR(64) NOT NULL,
 PRIMARY KEY(merchant_id,role_code,permission),
 CONSTRAINT fk_role_permission FOREIGN KEY (merchant_id,role_code) REFERENCES iam_merchant_role(merchant_id,role_code) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Wave 2 (ADR-026): 权威向量索引运行态元数据、商品向量表与知识库切片向量表（替代 async_outbox_task、ai_sync_checkpoint 与 Python SQLite）。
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

-- BEGIN GENERATED SCHEMA HISTORY
CREATE TABLE IF NOT EXISTS sys_schema_migration (
 version VARCHAR(32) PRIMARY KEY, checksum CHAR(64) NOT NULL,
 installed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
CREATE TABLE IF NOT EXISTS sys_schema_migration_drift (
 id BIGINT NOT NULL AUTO_INCREMENT,
 database_name VARCHAR(64) NOT NULL,
 event_type VARCHAR(32) NOT NULL,
 release_name VARCHAR(128) NULL,
 target_fingerprint CHAR(64) NULL,
 actual_fingerprint CHAR(64) NULL,
 operator_name VARCHAR(128) NULL,
 reason VARCHAR(1000) NULL,
 detail TEXT NOT NULL,
 detected_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 PRIMARY KEY (id),
 KEY ix_schema_drift_database(database_name,detected_at),
 KEY ix_schema_drift_type(event_type,detected_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261028_01','7fe7d76b5e4f579b07167a3216af93dbc006216f7ab9a56ff95c3a807e2e95a7' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261028_02','271f49d26dd7a5538f32851d6cbe5ccb2a9592be6722da2190b0a329940a39cd' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261029_01','efdc1a9b032afcea14d4e0ee0198011beb2d9088850da21b5a5ead10881040ef' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261030_01','436372074fa9cd2fe0cb9c2c00ce29bb3196a93aa8d477042ac3c8437f200e32' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261031_01','8302633d94615ff84f1a4803e94131b26cb0be3bfccb2d93882446faebd2fc07' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261031_02','07a96a063f6ffd06d3b115175258fb59dd2f2ba3ce72e49cbea2a87a3371b8ca' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261031_03','90dba4d1952d3a1b4fafb34aa23f67f0fa0b6adf629e0365ddf66e528555143d' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261102_01','c76f2b0577963d2687e8fb9fcc85f7a51796f0b0fe26bbffccf2d20613f7e02d' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261104_01','1f233c56f597b1cb094ae68da55a07fd49322fee939fe9e5a5d89b10e107f165' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261105_01','f3dc21f54f23e3f142cf2ec5d82a8c2a7fec36abe219a16936a3cea985b290cb' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261105_02','4c4802ee8e2e31262def368c0536b2f227923d1bb219d4280babe64878e86c48' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261106_01','fcc1851f8933857c4531d126ba46d4a49754310693c006589f3b9363f033e977' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261106_02','338723eaf6a7f12ce1ecd11aca2cba58d7c0c01d2050d8f75999502694076c5a' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261106_03','044d59cfa7be4c91311469a4122b6c9e5e74d6ee41df6d55645381659ecc680e' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261107_01','d7f090055c373713c8725305cb547467d4f15d05de994d7caf19ed1e227411cd' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261107_02','ac00dcc87a5e17bb8fdbd3f5624094dec54e1c9e1bfc23f702868987fbe8e0e1' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261107_03','464e87113c9805681fde52a3b7525b06aac9cafc8ee2650010e2b8da32227937' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261107_04','49329ea5ef7e101eeb25cc300aaf8b9cf67aa20e9dd014c4df8521bf7dbc6ebe' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261107_05','2b786f17d419706dc3c28e4235bb95c78f26616a2b17e37d634d2a2e2b6c2813' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261125_01','1daa37ca27629dd1ed662abb1c6f3026fd0c9df90920eb02f4b6e1866d02659a' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261126_01','5b9a3af2901ecb17d10679546b9086084fc16cca67fa7ce831f415b484b1839b' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261207_01','3a1b08327f70e91c34ba210bb2aa091625cd6d96faaf7d132bdecc608562995b' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261208_01','c00889abc6e4aaa5e21a9d68c75995a62a66335f4e1cb5e5bf78e58c8eb1d6bb' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261211_01','3635c1945e4d7b75ee89746e52e2952e9e8e3a13a9ade12905532354676a5f65' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261216_01','7d531e15116e136ddb77820e9a453231e76b36d51771ab501279ba9c343bdaaa' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261216_02','82e3bc074b5acc1343ac0c7c4619e280fee37e7042802117cd294db0727fe003' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261217_01','018787bbead4da740b1e3fd9c8648d7c4c6e4debf7734c7b925a0f521d877eae' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
INSERT INTO sys_schema_migration(version,checksum) SELECT 'V20261224_01','35d93b3d2ed85c15c9f0fe0973d23da5a68d1985332b2ca26ff422ba5b0c4d8d' WHERE @campus_new_schema=1 ON DUPLICATE KEY UPDATE version=version;
