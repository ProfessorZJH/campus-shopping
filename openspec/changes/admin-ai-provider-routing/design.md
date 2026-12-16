# Design

## Context

详见 `proposal.md - Why`。当前 `campus-shopping` 采用多 Java 实例（Spring Boot 3.4.3 / MyBatis 3.0.4）连接同一 MySQL 8.0 + 双 Redis（`redis-security` 6379 与 `redis-cache` 6380），并经 `AiGatewayService`（`X-Service-Key` 认证）调用单 Python FastAPI `ai-service`。

本仓库存在若干必须严格遵守的工程约束：
1. **DDD 7 模块与 AST 适应度门禁**（`ArchitectureFitnessTest`、`verify-ddd-boundaries.py`、`verify-mybatis-safety.py`）：
   - `trigger/http/*Controller` 必须实现 `campus-shopping-api` 的 `I*Api` 接口，采用局部 `execute(...)` 捕获 `AppException`，禁止全局 `@RestControllerAdvice`。
   - 所有 `/api/v1/admin/**` 方法必须声明 `Principal` 并无条件走 `IAccessService.requireAdmin(actor)`。
   - `domain/*/model/aggregate/*` 中的状态字段必须为 Java `enum`；`domain` 包禁止 import 跨领域、web/sql/net 或基础设施包。
   - 严禁在 Java 或 Python **新文件**中出现手写熔断状态机（同时包含 `HALF_OPEN` 与 `OPEN|CLOSED` 的新文件会被 `noNewHandRolledInfrastructureProtocols` 拒绝），必须直接复用 `ai-service/app/provider_http.py` 现有 `EndpointCircuitBreaker` 与 Java 现有 `GatewayCircuitBreaker`。
   - `IAiProviderDao` 必须注册至 `scripts/verify-ddd-boundaries.py` 的 `OWNERS['IAiProviderDao'] = 'ai_'`；MyBatis XML 禁止新 `SELECT *`、`UPDATE/DELETE` 必须带无条件 `WHERE`。
   - `cn.bugstack.ai.infrastructure.gateway.*` 与调用远端 AI 端口的 Case 方法禁止 `@Transactional`。
2. **安全与双 Redis 红线**：
   - API Key 严禁明文入库、入日志、入审计 `sys_audit`、入异常消息、入 API 返回、入 Redis。
   - `redis.cache()` 仅限白名单类访问，Python 永不接触 `redis-security`。
3. **契约与迁移一致性**：
   - 任何 API/DTO 新增必须同步 `scripts/api_contract_rules.py`、`scripts/api_response_rules.py`、`scripts/api_cn_docs.py`、`generate-api-contract.py`、`generate-ts-api.py`。
   - 不可变迁移完成后必须更新 `campus-shopping-app/src/main/resources/schema.sql`、`docs/database/baselines/manifest.json`，再执行 `python scripts/schema_contract.py` 生成一致产物。

## Goals / Non-Goals

**Goals:**
- 以 Java + MySQL 作为权威控制面，支持平台管理员管理 OpenAI 兼容供应商、单供应商 1:N 多加密 API Key 池、预设模板、在线探活测速与 5 类能力槽位路由策略。
- 以 Python `ai-service` 作为数据面路由执行器，复用既有 `EndpointCircuitBreaker`、`EndpointHttpPool`、`validate_outbound_url`、`ai_egress`，实现 4 种选路策略、精细错误冷却（402 长冷却 / 429 短退避）、流式首包前透明故障转移与 `.env` 平滑回退。
- 提供基于 `X-Service-Key` 与单调 `revision` 的 Java → Python 零重启热同步（含重启自动补推）。
- 在 Vue 3 平台管理端新增 `/admin/ai-providers` 双 Tab 工作台（供应商与多 Key 池 + 能力路由与降级链）。

**Non-Goals:**
- Phase 1 不实现 Anthropic 原生 Messages API、Gemini 非 OpenAI 兼容原生协议或 Bedrock/Vertex 协议翻译（统一走 OpenAI 兼容协议）。
- 不引入交易/订单/权限写能力到 AI 服务，不改动既有导购会话 600 秒租约（`turn_token`）机制。
- 不在 Redis 中缓存任何明文或可逆凭据。

## Decisions

### 1. 控制面与数据面职责划分及加密策略
- **决策**：Java/MySQL 维护配置权威事实源，API Key 在 Java `infrastructure` 层由 `AiSecretCipher`（AES-256-GCM，每条记录独立 12B `SecureRandom` nonce，密文编码 `v1:<iv_b64>:<ct_b64>`）加密存储。主密钥来自 `campus.ai.secret.master-key`（环境变量 `AI_SECRET_MASTER_KEY`）；`dev/test` 环境若未显式配置则使用带明确开发告警的固定派生开发密钥（或由 `AI_SERVICE_KEY` 做 SHA-256 派生），**`prod` 环境由 `ProductionSecurityGuard` 强制校验 `AI_SECRET_MASTER_KEY` 长度 >= 32 字符且非占位符**。
- **替代方案**：由 Python 自己写 SQLite 存 Key。拒绝原因：违背多 Java 实例统一治理与 MySQL 事实库原则，且难以与 `sys_audit`、平台管理员 RBAC 及不可变迁移体系对齐。
- **脱敏掩码算法**：仅保留前缀最多 3 字符与末尾 4 字符（如 `sk-****a1b2`；短于 8 字符统一 `****`），永不回传或审计明文。

### 2. 数据库模型（`V20261214_01__ai_provider_routing.sql`）
新增 4 张 `ai_` 前缀表（均带 `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`）：

1. `ai_provider`
   - `id VARCHAR(36) PRIMARY KEY`
   - `name VARCHAR(80) NOT NULL`
   - `preset_code VARCHAR(32) NOT NULL DEFAULT 'custom'`
   - `protocol VARCHAR(32) NOT NULL DEFAULT 'OPENAI_COMPAT'`
   - `base_url VARCHAR(512) NOT NULL`
   - `egress_proxy_url VARCHAR(512) NULL`
   - `connect_timeout_ms INT NOT NULL DEFAULT 8000`
   - `read_timeout_ms INT NOT NULL DEFAULT 60000`
   - `status VARCHAR(24) NOT NULL DEFAULT 'ENABLED'`（`ENABLED` / `DISABLED`）
   - `remark VARCHAR(255) NOT NULL DEFAULT ''`
   - `created_at DATETIME(3) NOT NULL`, `updated_at DATETIME(3) NOT NULL`
   - 唯一索引：`uk_ai_provider_name (name)`
2. `ai_provider_key`
   - `id VARCHAR(36) PRIMARY KEY`
   - `provider_id VARCHAR(36) NOT NULL`
   - `label VARCHAR(64) NOT NULL DEFAULT '主密钥'`
   - `api_key_ciphertext VARCHAR(1024) NOT NULL`
   - `key_mask VARCHAR(32) NOT NULL`
   - `weight INT NOT NULL DEFAULT 100`
   - `status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE'`（`ACTIVE` / `DISABLED` / `EXHAUSTED`）
   - `last_probe_ok TINYINT(1) NULL`
   - `last_probe_http_status INT NULL`
   - `last_probe_latency_ms INT NULL`
   - `last_probe_error VARCHAR(160) NULL`
   - `last_probe_at DATETIME(3) NULL`
   - `created_at DATETIME(3) NOT NULL`, `updated_at DATETIME(3) NOT NULL`
   - 索引：`idx_ai_provider_key_provider (provider_id, status)`
3. `ai_routing_policy`
   - `capability VARCHAR(32) PRIMARY KEY`（`CHAT_MAIN` / `CHAT_FAST` / `EMBEDDING` / `VISION` / `RERANKER`）
   - `strategy VARCHAR(32) NOT NULL DEFAULT 'PRIORITY_FAILOVER'`
   - `max_attempts INT NOT NULL DEFAULT 3`
   - `first_token_timeout_ms INT NOT NULL DEFAULT 15000`
   - `fallback_to_env TINYINT(1) NOT NULL DEFAULT 1`
   - `cb_failure_threshold INT NOT NULL DEFAULT 3`
   - `cb_cooldown_seconds INT NOT NULL DEFAULT 20`
   - `revision BIGINT NOT NULL DEFAULT 1`
   - `updated_at DATETIME(3) NOT NULL`
4. `ai_route_target`
   - `id VARCHAR(36) PRIMARY KEY`
   - `capability VARCHAR(32) NOT NULL`
   - `provider_id VARCHAR(36) NOT NULL`
   - `upstream_model VARCHAR(128) NOT NULL`
   - `priority INT NOT NULL DEFAULT 10`
   - `weight INT NOT NULL DEFAULT 100`
   - `dimensions INT NULL`（仅 `EMBEDDING` 可选，0 或 64..4096）
   - `enabled TINYINT(1) NOT NULL DEFAULT 1`
   - `created_at DATETIME(3) NOT NULL`, `updated_at DATETIME(3) NOT NULL`
   - 索引：`idx_ai_route_target_cap (capability, enabled, priority)`、`idx_ai_route_target_provider (provider_id)`

### 3. Java 控制面事务、锁顺序、幂等与权限
- **权限**：`AdminAiProviderController` 实现 `IAdminAiProviderApi`，所有方法均声明 `Principal principal` 并通过 `accessService.requireAdmin(actor)` 强校验；非 GET 接口依赖 Spring Security 既有 CSRF 过滤。
- **事务边界**：
  - 写数据库（供应商/Key/策略/路由目标 + `sys_audit`）在 `AdminAiProviderCaseImpl` 中拆为独立的短事务 helper（仅操作 `ai_*` 与 `sys_audit`，按 `ai_provider -> ai_provider_key -> ai_routing_policy -> ai_route_target` 固定顺序写入防死锁）。
  - 事务提交后再在**无事务上下文**下调用 `IAiProviderSyncPort`（通过 `AiGatewayService` / `AiGatewayHttpTransport` 发送 `X-Service-Key` 认证 HTTP 请求）热推快照至 Python `ai-service`。若热同步暂失败，数据库配置已安全持久化，接口返回 `syncStatus: "DEGRADED"` 并在下一次启动/请求或手动同步时自愈，不回滚已提交配置也不持锁等网络。
- **删除保护**：删除供应商前在短事务内检查是否存在 `enabled = 1` 的 `ai_route_target` 引用该 `provider_id`，若存在则抛出业务异常（拒绝删除）；否则同步清理其停用引用与关联 `ai_provider_key`。
- **幂等性**：`PUT /api/v1/admin/ai/routing/{capability}` 以全量声明式替换该槽位的策略与目标列表，天然幂等；`PUT /v1/internal/providers/snapshot` 通过全局单调 `revision`（取所有 `ai_routing_policy.revision` 与配置版本的最大值，或由持久化时间戳+计数生成单调序列）防乱序覆盖。

### 4. Java ↔ Python 内部同步与探活协议（严格 JSON 契约）
所有内部接口均挂载在 Python `ai-service` 的 `/v1/internal/providers/*` 并复用 `Depends(authorized)`（校验 `X-Service-Key`）：

1. **`PUT /v1/internal/providers/snapshot`**
   - Request JSON：
     ```json
     {
       "revision": 12,
       "providers": [
         {
           "providerId": "uuid",
           "name": "DeepSeek 主力",
           "protocol": "OPENAI_COMPAT",
           "baseUrl": "https://api.deepseek.com/v1",
           "egressProxyUrl": "",
           "connectTimeoutMs": 8000,
           "readTimeoutMs": 60000,
           "enabled": true,
           "keys": [
             {
               "keyId": "uuid",
               "label": "主号",
               "apiKey": "decrypted-only-in-authenticated-internal-hop",
               "keyMask": "sk-****a1b2",
               "weight": 100,
               "status": "ACTIVE"
             }
           ]
         }
       ],
       "policies": [
         {
           "capability": "CHAT_MAIN",
           "strategy": "PRIORITY_FAILOVER",
           "maxAttempts": 3,
           "firstTokenTimeoutMs": 15000,
           "fallbackToEnv": true,
           "cbFailureThreshold": 3,
           "cbCooldownSeconds": 20,
           "targets": [
             {
               "targetId": "uuid",
               "providerId": "uuid",
               "upstreamModel": "deepseek-chat",
               "priority": 10,
               "weight": 100,
               "dimensions": null,
               "enabled": true
             }
           ]
         }
       ]
     }
     ```
   - 行为：校验所有 `baseUrl` / `egressProxyUrl` 通过 `validate_service_url` 与 `validate_outbound_url`；若 `revision < current_revision` 直接返回 `{"applied": false, "currentRevision": ...}`；否则在 `RLock` 下原子替换内存路由快照，返回 `{"applied": true, "currentRevision": 12, "providerCount": ..., "activeCapabilities": [...]}`（绝不回显明文 Key）。
2. **`POST /v1/internal/providers/probe`**
   - Request JSON：`{"capability": "CHAT_MAIN|EMBEDDING|VISION|RERANKER", "protocol": "OPENAI_COMPAT", "baseUrl": "...", "egressProxyUrl": "", "apiKey": "...", "model": "...", "timeoutMs": 10000}`
   - 行为：校验 SSRF 与 URL 合法性；按能力发送最小有界请求（`CHAT_*`/`VISION` 发 `max_tokens=1` 流式测 TTFT，`EMBEDDING` 发 `["ping"]`，`RERANKER` 发 1 条最小文档）；绝不污染生产 `EndpointCircuitBreaker`；返回 `{"ok": true, "httpStatus": 200, "ttftMs": 320, "totalMs": 410, "errorCategory": "", "safeMessage": "连接正常"}`（失败时仅返脱敏分类与安全提示）。
3. **`GET /v1/internal/providers/health`**
   - 返回当前 `revision` 及每个 `(capability, providerId, keyId)` 的实时状态：`state`（`HEALTHY` / `COOLDOWN` / `EXHAUSTED` / `CIRCUIT_OPEN`）、`cooldownRemainingSec`、`ewmaTtftMs`、`lastErrorCategory`、`lastHttpStatus`、`successCount`、`failureCount`、`failoverCount`。
4. **`POST /v1/internal/providers/reset-health`**
   - Request JSON：`{"capability": "CHAT_MAIN", "providerId": "", "keyId": ""}`（空字符串表示该槽位或全局复位）。立即清除对应 Key 冷却、`EXHAUSTED` 标记与复用自 `EndpointCircuitBreaker` 的故障计数。

### 5. Python `ai-service` 动态路由实现（零新熔断状态机！）
- 在 `ai-service/app/provider_router.py`（新模块，**严禁定义 `CLOSED`/`OPEN`/`HALF_OPEN` 状态机枚举**，全部熔断直接组合实例化 `provider_http.EndpointCircuitBreaker`！）实现 `ProviderRouter`：
  - 持有受 `threading.RLock` 保护的不可变路由快照 + 按 `key_id` 索引的 `EndpointCircuitBreaker`、冷却时间戳 `cooldown_until_monotonic`、连续限流次数、EWMA TTFT 统计与共享连接池。
  - **选路算法**：
    - `PRIORITY_FAILOVER`：按 `priority` 升序分桶，桶内过滤健康目标并按 `weight` 选出顺序候选链；单目标内按 Key 权重与健康态展开候选序列 `(target, key)`。
    - `WEIGHTED_ROUND_ROBIN`：平滑加权轮询挑选首跳，其余健康目标按权重排序作为同请求备用链。
    - `LOWEST_LATENCY`：按 `ewma_ttft_ms` 升序排列（冷启动无样本目标赋予默认探索权重防饿死）。
    - `DRAIN_QUOTA`：严格按 `(priority, target_order, key_order)` 锁定首个健康 Key 持续消耗，触发 `402/429` 冷却后自动下探下一 Key/目标。
  - **错误分类器（`classify_provider_error`）**：
    - `AUTH_OR_BILLING`（`401/402/403` 或厂商账单关键词如 `insufficient_quota` / `balance`）：立即故障转移；该 Key 置长冷却 `1800s`（30 分钟）并标 `EXHAUSTED`（管理员换 Key 或手工复位立即恢复）。
    - `RATE_LIMIT`（`429` 或限流关键词）：立即故障转移；优先解析 `Retry-After`（上限 `300s`），否则指数短退避 `15s -> 30s -> 60s -> 120s`；绝不标永久禁用。
    - `TRANSIENT`（`408/500/502/503/504`、超时、网络错误、非 JSON HTML 响应）：立即故障转移并上报对应 `EndpointCircuitBreaker.record_failure()`。
    - `CLIENT_ERROR`（纯 `400/422` 非限流非账单）：不故障转移、不计入熔断。
  - **流式首包前切换边界**：`stream_complete` 循环尝试候选 `(target, key)`（最多 `max_attempts` 次且受全局 `deadline` 约束）；对每个候选打开上游 SSE 并读取直到**首个非空内容分片**；只要尚未 `yield` 任何内容分片即发生可切换错误，关闭当前流并立即切下一候选；一旦已 `yield` 首个分片，若后续中断则直接向上抛出（由既有流式安全协议收口），绝不中途切供应商。
  - **全能力统一接入**：`provider.py`（`complete` / `stream_complete` / `embed`）、`engine.py`（`_fast_aux_complete` 走 `CHAT_FAST` 回退 `CHAT_MAIN`）、`intent_llm.py`（走 `CHAT_FAST`）、`image_search.py`（走 `VISION`）、`reranker.py`（走 `RERANKER`，同时补齐 SSRF `validate_outbound_url` 防护与脱敏报错）均统一向 `ProviderRouter` 查询路由，并在无 DB 启用路线且 `fallback_to_env=True` 时自动构造来自 `.env` `Settings` 的虚拟基线目标。

### 6. 管理端 HTTP 契约与前端 `/admin/ai-providers`
- **Java API 路由**（均在 `IAdminAiProviderApi` / `AdminAiProviderController`，基路径 `/api/v1/admin/ai`）：
  - `GET /providers/presets`
  - `GET /providers`
  - `POST /providers`
  - `PUT /providers/{providerId}`
  - `DELETE /providers/{providerId}`
  - `POST /providers/{providerId}/keys`
  - `PUT /providers/{providerId}/keys/{keyId}`
  - `DELETE /providers/{providerId}/keys/{keyId}`
  - `POST /providers/probe`
  - `GET /routing`
  - `PUT /routing/{capability}`
  - `POST /routing/{capability}/reset-health`
  - `POST /routing/sync`（管理员手动触发立即重推同步）
- **Vue 3 页面**：新增 `frontend/src/pages/AiProviders.vue`（及子组件 `AiProviderModal.vue` / `AiRoutingEditor.vue`），挂入 `backoffice-metadata.js` 的 `adminNav`（系统设置分组 `/admin/ai-providers`）与 `App.vue` 异步路由，完全遵循现有 `.ops-card` / `.ops-table` / `.status-tag` / `v-modal` 视觉体系，零第三方 UI 依赖，零 `v-html`。

## Risks / Trade-offs

- **[Risk] 多 Java 实例并发保存路由时向 Python 推送乱序** → 通过数据库递增 `revision` 并在 Python 端拒绝 `revision < current_revision` 的旧快照，防止旧配置覆盖新配置。
- **[Risk] Python `ai-service` 单独重启后内存路由快照丢失** → Java 在启动事件（`ApplicationReadyEvent`）主动推送一次；且 `AiGatewayService` 在常规请求或健康检查发现 Python 返回 `revision == 0` / 不匹配时自动触发异步补推；同时支持管理员在页面点击“重新同步”。
- **[Risk] 动态切换 `EMBEDDING` 模型导致与既有 Milvus 向量维度不一致** → 在 `PUT /routing/EMBEDDING` 时校验 `dimensions` 范围并提示维度一致性风险；Python 侧继续保留现有 `milvus_verified_dims` 防护并在维度冲突时安全降级本地词面检索而不损坏集合。
- **[Risk] 开发环境未配置 `AI_SECRET_MASTER_KEY` 导致启动失败** → `dev/test` 环境允许从 `AI_SERVICE_KEY` 确定性派生本地加解密密钥并输出单次启动 WARN；`prod` 环境由 `ProductionSecurityGuard` 强制拒绝缺省密钥。
- **[Risk] 架构门禁误触（新文件含 `HALF_OPEN`、`SELECT *`、漏 `requireAdmin`、漏注册 DAO/DTO）** → 设计与任务清单已逐条前置声明：`provider_router.py` 复用 `EndpointCircuitBreaker`、全部显式列名、每个 Controller 方法均带 `Principal` + `requireAdmin`、收尾阶段运行全套 `verify-*` 与 `ArchitectureFitnessTest`。

## Migration Plan

1. 新增不可变迁移 `docs/database/migrations/V20261214_01__ai_provider_routing.sql`，同步更新 `schema.sql`、`docs/database/baselines/manifest.json` 并运行 `python scripts/schema_contract.py` 重建 `database-manifest.json` 与 `00_r1_schema.sql`。
2. 隔离验证：针对本地隔离体验库或临时库通过 `scripts/migrate-database.py` 执行真实迁移与重放验证，**绝不触碰既有业务库 `campus_shopping`**。
3. 回退边界：若需回退，只需在管理端将全部能力槽位的路线停用并开启 `fallbackToEnv=true`（或回滚代码版本），即可立即退回纯 `.env` 静态配置，原有业务表与数据零影响。
