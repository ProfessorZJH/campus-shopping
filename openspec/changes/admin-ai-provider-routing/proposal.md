# Proposal

## Why

当前校园智能导购平台的远程 AI 能力（主对话 LLM、快速意图解析、向量 Embedding、多模态识图 Vision、精排 Reranker）全部依赖启动时读取的静态 `.env` 单供应商环境变量。当主力供应商出现余额耗尽（如 `HTTP 402`）、瞬时限流（`HTTP 429`）或上游波动时，系统只能直接降级为本地静态模板，且管理员无法在后台动态新增备用供应商、轮换 API Key、编排路由与降级策略或实时测速排障。

引入平台级多 AI 供应商管理与按能力路由降级能力，使平台管理员无需修改环境变量或重启服务即可完成多供应商与多 Key 池托管、策略编排与自动故障转移，显著提升生成式 UI 导购与检索链路的可用性。

## What Changes

- **新增平台管理员 AI 供应商与多 Key 池控制面（Java + MySQL + Vue 3）**：
  - 支持新增、编辑、启停与删除 OpenAI 兼容协议供应商（内置 DeepSeek、通义千问、硅基流动、OpenRouter、Gemini OpenAI 兼容、OpenAI 等预设模板）。
  - 支持**单供应商 1:N 多 API Key 池**管理（新增、轮换/替换、权重调整、启停、手工复位 `EXHAUSTED` 状态）；密钥采用 **AES-256-GCM** 加密落库，遵循 Write-Only 原则永不向接口、日志或审计回显明文（仅展示 `keyMask`）。
  - 支持管理台在线连通性探活测速（返回可达性、HTTP 状态码、TTFT / 总耗时与脱敏错误摘要）。
- **新增按能力槽位路由与故障自动降级机制（Java 控制面 + Python `ai-service` 数据面）**：
  - 按 `CHAT_MAIN`、`CHAT_FAST`、`EMBEDDING`、`VISION`、`RERANKER` 五类逻辑能力槽位解耦路由策略与目标模型映射。
  - 支持 4 种路由策略：`PRIORITY_FAILOVER`（优先级故障转移）、`WEIGHTED_ROUND_ROBIN`（加权轮询）、`LOWEST_LATENCY`（低首字延迟 EWMA）、`DRAIN_QUOTA`（主池耗尽顺延）。
  - 支持精细化错误分类与流式安全切换边界：流式对话在**首个内容增量发出前**遇到 `401/402/403/429/5xx` 或连接/首字超时时自动无缝切换下一个健康 Key/供应商；`402/401` 触发长冷却或 `EXHAUSTED` 标记，`429` 仅触发短退避冷却而不永久禁用，**首包已发出后禁止中途切换供应商**。
  - 变更后通过受 `X-Service-Key` 鉴权的内部快照同步接口（带单调递增 `revision`）零重启热更新至 Python `ai-service`；数据库未启用任何路线时自动平滑回退 `.env` 基线配置，保持现有功能与测试零破坏。
- **关键不变量与验收边界**：
  - 价格、库存、订单与权限裁决仍由 Java/MySQL 强一致控制，AI 供应商路由不引入任何交易写权限。
  - 全部 `/api/v1/admin/ai/**` 接口强制要求平台管理员鉴权（`Principal` + `IAccessService.requireAdmin`）、CSRF 校验与 `sys_audit` 脱敏审计；Java 事务与 AI 远程调用严格分离（无长事务/行锁）。
  - 所有动态配置的外部 Base URL / Proxy 强制通过既有 SSRF 与 HTTPS 校验（禁止内网/云元数据地址及凭证内联），且不破坏双 Redis 隔离与零明文凭据规范。

## Capabilities

### New Capabilities

- `ai-provider-management`: 平台管理员对 OpenAI 兼容 AI 供应商、单供应商多加密 API Key 池、预设模板、在线探活测速及脱敏审计的完整生命周期管理。
- `ai-capability-routing`: 按五类 AI 能力槽位编排路由与自动降级策略、精细化错误冷却分类、流式首包前故障转移、Java 至 Python 带版本号零重启热同步以及 `.env` 基线回退。

### Modified Capabilities

## Impact

- **数据库与迁移**：新增不可变迁移 `docs/database/migrations/V20261214_01__ai_provider_routing.sql`（`ai_provider`、`ai_provider_key`、`ai_routing_policy`、`ai_route_target` 四张 `ai_` 前缀表），并同步 `schema.sql`、`00_r1_schema.sql`、`database-manifest.json`、`docs/database/baselines/manifest.json`。
- **Java 后端（7 模块）**：新增 `campus-shopping-api` 契约与 DTO、`campus-shopping-domain/aiprovider` 领域模型与端口、`campus-shopping-case/aiprovider` 用例编排、`campus-shopping-infrastructure` AES-GCM 加密器 / `IAiProviderDao` / MyBatis XML / Python 热同步与探活适配、`campus-shopping-trigger` `AdminAiProviderController`、`campus-shopping-app` 启动配置与安全守卫；同步 `scripts/verify-ddd-boundaries.py`、`scripts/api_contract_rules.py`、`scripts/api_response_rules.py`、`scripts/api_cn_docs.py` 及生成 API 契约文档。
- **Python `ai-service`**：新增 `ProviderRouter` 动态路由与快照管理（复用既有 `EndpointCircuitBreaker`、`EndpointHttpPool`、`validate_outbound_url`、`ai_egress`），新增受 `X-Service-Key` 保护的 `/v1/internal/providers/snapshot`、`/v1/internal/providers/probe`、`/v1/internal/providers/health`、`/v1/internal/providers/reset-health` 内部接口，并统一接入 `Chat` / `Fast Intent` / `Embedding` / `Vision` / `Reranker` 调用链路。
- **Vue 3 管理端**：新增 `/admin/ai-providers` 页面（归入 `BackofficeShell` 系统设置导航），实现供应商与多 Key 池管理、预设快填、在线测速、能力路由与降级链编排、实时健康态展示；同步 `frontend/src/api/generated.ts` 及静态构建产物。
