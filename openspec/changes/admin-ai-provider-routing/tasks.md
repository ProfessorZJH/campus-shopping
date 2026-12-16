# Tasks

## 1. Python AI 服务动态路由、多 Key 池与热同步数据面（`ai-service/`）

- [x] 1.1 新增 `ai-service/app/provider_router.py` 实现 `ProviderRouter`（支持 `CHAT_MAIN` / `CHAT_FAST` / `EMBEDDING` / `VISION` / `RERANKER`、`PRIORITY_FAILOVER` / `WEIGHTED_ROUND_ROBIN` / `LOWEST_LATENCY` / `DRAIN_QUOTA`、单供应商多 Key 池调度、402/401 长冷却与 429 短退避错误分类、单调 `revision` 原子热更新、复用 `provider_http.EndpointCircuitBreaker` 不新增熔断状态机枚举，以及 `.env` 基线回退），并补齐单元测试验证 4 种策略与错误分类全部通过 `pytest`
- [x] 1.2 将 `provider.py`（`complete` / `stream_complete` / `embed`，实现流式首包前无缝故障转移与首包后切换禁令）、`engine.py`（`_fast_aux_complete` 走 `CHAT_FAST` 回退 `CHAT_MAIN`）、`intent_llm.py`、`image_search.py`（`VISION`）与 `reranker.py`（`RERANKER`，补齐 `validate_outbound_url` SSRF 防护与脱敏报错）统一接入 `ProviderRouter`，并通过对应回归测试
- [x] 1.3 在 `ai-service/app/main.py` 新增受 `Depends(authorized)` 保护的内部端点 `PUT /v1/internal/providers/snapshot`、`POST /v1/internal/providers/probe`、`GET /v1/internal/providers/health`、`POST /v1/internal/providers/reset-health`，并在 `ai-service/tests/test_provider_router.py` 验证版本防乱序、首包前 402 自动切备、首包后禁止切换、探活 SSRF 拦截与脱敏响应，执行 `ai-service` 全量 `pytest -q` 零失败

## 2. 数据库不可变迁移与 Java 后端控制面（7 模块 DDD）

- [x] 2.1 新增不可变迁移 `docs/database/migrations/V20261214_01__ai_provider_routing.sql`（`ai_provider`、`ai_provider_key`、`ai_routing_policy`、`ai_route_target`），更新 `campus-shopping-app/src/main/resources/schema.sql`、`docs/database/baselines/manifest.json` 并运行 `python scripts/schema_contract.py` 与 `--check` 验证通过
- [x] 2.2 在 `campus-shopping-types` 与 `campus-shopping-api` 定义 `IAdminAiProviderApi` 及完整请求/响应 DTO（仅含脱敏掩码 `keyMask`，零明文回显），并同步 `scripts/api_contract_rules.py`、`scripts/api_response_rules.py`、`scripts/api_cn_docs.py`
- [x] 2.3 在 `campus-shopping-domain/aiprovider` 实现强类型领域枚举（`AiProviderStatus`、`AiKeyStatus`、`AiCapability`、`AiRoutingStrategy`、`AiProtocol`）、领域模型、URL/SSRF 与维度校验规则、预设模板目录及仓储/同步端口，保证满足全部 DDD 边界约束
- [x] 2.4 在 `campus-shopping-infrastructure` 实现 `AiSecretCipher`（AES-256-GCM + `ProductionSecurityGuard` 生产主密钥强校验）、`IAiProviderDao` 及显式列名 MyBatis XML（注册至 `scripts/verify-ddd-boundaries.py` 的 `OWNERS`）、`AiProviderRepository` 以及基于 `AiGatewayHttpTransport`（`X-Service-Key`、无 `@Transactional`）的 Python 快照热推/探活/健康查询/复位适配
- [x] 2.5 在 `campus-shopping-case/aiprovider` 与 `campus-shopping-trigger/http/AdminAiProviderController` 实现短事务落库 + `sys_audit` 脱敏审计 + 事务外热同步 + 启动自动补推 + 强制 `Principal` & `IAccessService.requireAdmin` 鉴权，并补齐 JUnit 测试（加密加解密、掩码、越权拒绝、删除引用保护、审计无明文、同步降级容错与 `ArchitectureFitnessTest` 全部通过）

## 3. Vue 3 平台管理端工作台（`frontend/`）

- [x] 3.1 运行 `scripts/generate-api-contract.py` 与 `scripts/generate-ts-api.py` 同步 OpenAPI、HTTP 契约文档与 `frontend/src/api/generated.ts`，确认 `verify-api-contract.py` 与 `verify-api-schemas.py` 通过
- [x] 3.2 在 `frontend/src/services/backoffice-metadata.js`、`frontend/src/App.vue` 挂载 `/admin/ai-providers` 路由（归入系统设置导航分组），并新增 `frontend/src/pages/AiProviders.vue` 与配套组件（供应商列表与多 Key 池管理、一键厂商预设弹窗、写后只显掩码的密钥轮换交互、在线探活测速徽章、5 能力槽位可视化路由与降级链编排、一键复位冷却/重新同步），全程遵循 AntD/千牛后台样式体系与零 `v-html`
- [x] 3.3 新增 `frontend/tests/admin-ai-providers.test.mjs` 单元测试覆盖预设填充、掩码展示、多 Key 池与路由编排逻辑，执行 `npm run format:check --prefix frontend`、`npm run typecheck --prefix frontend`、`npm test --prefix frontend` 与 `python scripts/build-ui-bundle.py` / `--check` 全绿

## 4. 全栈集成验收与实机端到端验证

- [x] 4.1 执行全仓库质量门禁：`verify-ddd-boundaries.py`、`verify-mybatis-safety.py`、`verify-mapper-scan.py`、`verify-api-contract.py`、`verify-api-schemas.py`、`schema_contract.py --check`、`verify-release.py`（确认源码零错误）与 Java 核心测试（含 `ArchitectureFitnessTest` 与新增 `AdminAiProvider*Test`）
- [x] 4.2 在隔离体验库执行真实数据库迁移 `V20261214_01`，重启本地 Python AI 与 Java 后端，端到端实测：管理员登录 `/admin/ai-providers` → 新增模拟/本地 OpenAI 兼容主备供应商与多 Key → 在线探活测速 → 模拟主供应商返回 `HTTP 402` → 验证流式生成式 UI 导购首包前自动无缝切换至备用供应商并正常完成吐字与 GenUI 渲染，且审计日志与接口响应零明文泄露

## Workflow follow-up

- 待用户确认最终验收结果并授权后，执行代码提交、推送及 `openspec archive admin-ai-provider-routing`。
