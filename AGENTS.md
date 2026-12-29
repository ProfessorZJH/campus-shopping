# 校园智能导购及商品交易平台 · 工程入口

## 主线基线（main / v4 + Agent v5）与核心不变量

- 本仓库当前以 `main` 为唯一主线基线（v4 第一性原理收敛已在 PR #141 合入 `main`，历史分支统一与归档决议见 [BRANCH-CONSOLIDATION-20261217.md](docs/architecture/BRANCH-CONSOLIDATION-20261217.md)）。架构规则以 **[ADR-025](docs/architecture/decisions.md#adr-025第一性原理极简架构收敛与-v4-终态基线2026-12-16accepted)**、**[ADR-026](docs/architecture/decisions.md#adr-026wave-2-双运行模式向量架构exact--milvus轻量版本补偿一致性与单-redis-安全收敛2026-12-16accepted)**、**[ADR-027](docs/architecture/decisions.md#adr-027wave-4-严守小傅哥-ddd-七模块架构不变收口-http-状态码与统一业务错误码协议2026-12-16accepted)** 及 **[ADR-028](docs/architecture/decisions.md#adr-028campus-buyer-agent-v5-控制流反转真相先锁双轨记忆与-intelligent-ui-权威绑定2026-12-24accepted)** 为权威：
  - **Wave 1（ADR-025）**：移除自研 AI Provider 控制面（`/admin/ai-providers`、`domain/aiprovider`、`AdminAiProviderCaseImpl`、`provider_router.py`、`ai_provider*` / `ai_route_*` 等）与僵尸表 `ai_run` / `ai_run_invocation`，回归标准 OpenAI 兼容环境变量配置；前端 7 套皮肤按需拆包懒加载，静态构建产物移出 Git；
  - **Wave 2（ADR-026）**：落地 `VECTOR_BACKEND=exact|milvus` 双运行模式向量检索、MySQL 权威向量/切片表与 `campus_ai_ro` 只读投影、轻量版本状态机补偿器（`VectorSyncCompensator`）及单 Redis 安全收敛；移除 Python 进程内 SQLite、`async_outbox_task`、`ai_sync_checkpoint` 与 `ProductVectorSyncJob`；
  - **Wave 3（ADR-025）**：落地商品/SKU 两级受控结构化属性（`ProductAttributesVO` / `SkuSpecAttributesVO`）、Python 神经符号 v2 导购与首页双冷启动混合推荐对照实验；
  - **Wave 4（ADR-027）**：正式废止原 ADR-025“七模块合一”及引入 Flyway / `springdoc-openapi` / `vue-router` + `pinia` 条款，严守小傅哥 DDD 七模块架构与既有技术栈不变；收口标准 HTTP 2xx/4xx/5xx、唯一 `@RestControllerAdvice`（`GlobalApiExceptionHandler`）、统一业务错误码（含全链路 `traceId`）与 SSE 两阶段异常隔离（施工蓝图见 [WAVE4-HTTP-ERROR-CONTRACT-PLAN.md](docs/architecture/WAVE4-HTTP-ERROR-CONTRACT-PLAN.md)）；
  - **Agent v5（ADR-028，`b83fc779`，OpenSpec 已归档至 `openspec/changes/archive/2026-12-24-campus-buyer-agent-v5`）**：落地原生 6-Tool Agent 循环（`agent_loop.py` + `AgentInternalToolEndpoint`）、真相先锁（Draft-First, Narrate-Second）、引文级多轮与白名单跨会话偏好记忆（`/api/v1/ai/memory`）、SSE v3 透明思考流（6 事件协议）及 Intelligent UI（OpenUI Lang / `@openuidev/react-lang` React Island，已替代原 QuickJS-NG WASM）锁定快照绑定；移除旧 `genui-v2`、`genui-omega-v1` 及正则拦截管道。
- **严禁破坏的核心不变量**：
  - 严守小傅哥 DDD 七模块结构、依赖倒置与既有技术栈边界（`types` / `api` 保持零 Spring 依赖、17 个 `I*Api` 契约与架构门禁不变）；
  - 交易强一致与确定性锁序（幂等下单、15 分钟超时关单、自提核销防重）；
  - AI 零交易写权限与 100% Java/MySQL 实时复验、长 AI 调用不持有数据库事务与行锁、知识库按商户与可见性权限隔离；
  - 明确保留多套前端皮肤（消费端 4 套 + 后台 3 套按需懒加载）、商户自定义 RBAC（`iam_merchant_role*` 与 `/merchant/roles`）、七牛云与本地双模式图片存储、轻量无状态 Python FastAPI 辅助服务（形态 B）及可选 Milvus 向量模式；
  - Web 安全底线（HttpOnly Session / CSRF / BCrypt / 限流 / 禁 `v-html`）与诚实验证（禁止跳过测试、放宽断言或伪造通过）。

## 项目事实

- **后端栈与模块**：Java 17 / Spring Boot 3.4.3 / MyBatis 3.0.4，严守小傅哥 DDD 七模块结构——`campus-shopping-types`（公共错误与类型，零 Spring）、`campus-shopping-api`（17 个 `I*Api` 接口与 DTO，零 Spring）、`campus-shopping-domain`（聚合规则与 Port）、`campus-shopping-case`（跨域事务与补偿编排）、`campus-shopping-infrastructure`（数据库/Redis/对象存储/AI 远程适配）、`campus-shopping-trigger`（17 个 Controller 共 122 条 OpenAPI 路由 + 5 个独立协议 Endpoint + 唯一 `GlobalApiExceptionHandler`）与 `campus-shopping-app`（启动配置）。
- **数据与缓存基础设施**：MySQL 8.0（47 张权威表 / 28 份不可变迁移）为交易与向量唯一权威事实库；单 Redis 实例（`maxmemory 256mb` + `volatile-lfu` + 键基数/TTL 上限 + 75% 内存水位缓存写熔断）通过 Redis/Redisson 提供共享会话、限流、自提核销、展示缓存与任务协调。
- **前端与 AI 服务**：`frontend/` 为 Vue 3（唯一前端源在 `frontend/src/`，7 套皮肤按需拆包懒加载，零静态构建副本入 Git）；`ai-service/` 为完全无状态 Python 3.11 FastAPI 服务（零进程内 SQLite、`VECTOR_BACKEND=exact|milvus` 双模式向量检索 + `campus_ai_ro` 只读 MySQL 投影）。构建使用 Node 22.16.0、Python 3.11、Maven Wrapper 3.9.9 和仓库锁文件。
- **扩展与验证边界**：支持多 Java 实例与多无状态 Python 实例连接同一 MySQL 8.0 / 单 Redis（已解除单 Python 进程状态限制）；支付均为模拟。生产部署、多副本高并发、真实 Milvus 规模压测与真实外部 AI 的验证范围以对应报告为准。

## 规范与开发顺序

- 先读 [AI 开发流程](docs/development/AI-WORKFLOW.md)，再读任务相关源码、测试与契约；复用已有能力，完成实际功能链路，不擅自扩大为无关重构。
- 较大需求变更可按 [OpenSpec 试用](docs/development/OPENSPEC.md)管理提案、行为规格和任务；简单修复不强制使用。纳入新能力基线时明确与原 SDD 的归属并更新引用，不重复维护两份规则。
- 业务目标以当前已接受需求、[R1及增量规格](docs/specs/RELEASE-01.md)、[已接受ADR](docs/architecture/decisions.md)为准。源码用于确认当前行为，不能用既有缺陷否定需求；发现冲突先说明并按本次授权范围收口，实质业务决策不确定时再澄清。
- HTTP 以 [生成契约](docs/api/http-api.md)、[OpenAPI](docs/api/openapi.json)、[错误码表](docs/api/error-codes.md)与 [行为契约](docs/api/behavior-v1.1.md)核对。DDD 遵循现有小傅哥七模块约定及 [Java规范](docs/development/JAVA-STYLE.md)，不重复建立另一套分层标准。
- 普通修复在 PR 写清目标、范围、不变量和验收标准即可；跨域业务、API/数据/权限变化补齐相应规格或 ADR。历史教程、候选决策和测试记录不能自动覆盖当前已接受规则。

## 不得破坏的项目约束

- 价格、库存、经营资格、权限和成交由 Java/MySQL 实时复验；模型和向量索引只能提供建议/检索投影，不拥有交易写权限。Python 仅允许通过受限只读账号（`campus_ai_ro`，`READ ONLY`）读取 3 张向量投影表。全量公开商品召回不得退回“最新100件”的无条件预截断。
- Case 保证同库事务、锁顺序和幂等；查询 Repository/DAO 只允许白名单只读投影。状态/权限字典和聚合规则留在领域层，调用方依赖窄能力，Controller 不编排跨域规则。
- AI 长调用不持有数据库事务/行锁（严守 `Propagation.NEVER`）；会话使用 `turn_token` / `turn_expires_at` 的 600 秒租约，消息、提案与租约完成在短事务内原子提交。旧 `processing_*` 仅兼容迁移，两种租约版本不能混跑，详见 [SDD-12](docs/specs/SDD-REDIS-12.md)。
- 知识索引完成须匹配当前 `index_attempt`；商品与知识向量同步须遵守 `source_version` + `content_hash` 条件乐观锁与 `VectorSyncCompensator` 状态机（未同步态不得伪装 `SYNCED`，失败不得更新成功时间）；共享准入不等于任务已取消，Python 许可须持有到实际执行结束；内部知识文档（`external_allowed=0`）物理零外发。
- 保留中文业务注释、`AppException` 与 `ResponseCode`（45 项 1:1 映射标准 HTTP 2xx/4xx/5xx）、唯一 `@RestControllerAdvice`（`GlobalApiExceptionHandler`）、统一 `traceId` 信封（`Response<T>` / `ErrorResponse` + `ApiErrorWriter`）与 SSE 两阶段异常隔离（建流前返回标准 4xx/5xx JSON，建流后流内以结构化 `event: error` 安全结束）；禁止在 Controller 内新增重复业务异常 `try/catch` 包装 HTTP 200 错误，不新增远程密码 Port、多余自研控制面或第二处分散全局异常处理器；不削弱响应必填/非空契约来规避失败。

## 安全与数据

- 不提交、打印、截图或写入日志任何真实凭据、提示词或下游异常正文；使用私有 `.env` / secrets。公网 Redis/Milvus 不放开明文凭据连接，测试例外不等于生产授权。
- 单 Redis 下安全会话、限流与防爆破校验坚持 Fail-Closed（依赖不可用返回 HTTP 503 + `ResponseCode.SERVICE_UNAVAILABLE("0003")`）；75% 内存水位缓存写熔断仅作用于非关键展示/推荐缓存，严禁驱逐安全状态。
- 未经明确授权，不迁移、清理既有业务库，不替换正在运行的服务；默认使用新建隔离库。Redis 测试禁止 `FLUSHDB/FLUSHALL`；不因本机已有 Redis 就自动复用。仅确认是测试专用实例且显式配置 `REDIS_TEST_ADDRESS` 时可复用，并使用随机命名空间；否则使用隔离测试实例，缺失所需 Redis 的验收不能记为通过。
- 迁移文件发布后不可修改；已有库先备份、维护窗口显式迁移并登记历史。应用启动只读核验版本/校验和，不执行升级 DDL。
- 不绕过服务端权限、CSRF 或交易复验，不通过删除测试、放宽断言、伪造数据或跳过必需检查换取通过。

## 常用检查与交付

- Java/前端格式：`npm run format:check --prefix frontend`；Java 4 空格/160 列，前端 2 空格/100 列。
- 前端构建与防泄漏：唯一前端源在 `frontend/src/`，打包产物输出至 `frontend/dist` 与 `campus-shopping-app/target/generated-ui`，严禁提交静态构建副本进 Git；前端修改后执行 `python scripts/build-ui-bundle.py --check` 校验零源码泄漏，并执行 `npm run typecheck --prefix frontend` 与 `npm test --prefix frontend`（`mvnw clean verify` 会重新从源码构建 UI）。
- API/DTO 修改后：`python scripts/generate-api-contract.py`、`python scripts/generate-ts-api.py`、`python scripts/verify-api-contract.py`、`python scripts/verify-api-schemas.py`；响应字段同步 `scripts/api_response_rules.py`。
- 新增迁移后：`python scripts/schema_contract.py`（及 `--check`），审查生成结果并执行升级/重放检查。
- 源码与 DDD 门禁：`python -X utf8 scripts/verify-release.py`（同步执行 `verify-ddd-boundaries.py` 与唯一 `GlobalApiExceptionHandler` 校验）；Python：在 `ai-service/` 执行 `python -m pytest -q`。按实际影响补充真实 MySQL/Redis、HTTP、浏览器验证，命令与选择见开发流程。
- 测试默认只写 `var/verify`；只有 CI 或明确发布证据时设置 `CAMPUS_EVIDENCE_DIR`，普通本地回归不得修改 `docs/testing/evidence/`。
- 文档只保留最终决定、代码依据、可复现命令、测试结果和未验证范围；不提交 AI 内部推理、逐轮过程草稿或无引用的一次性思考记录。历史测试证据只追加，不把旧报告当作当前验收。
- PR 使用仓库模板，交付说明修改、实际执行的命令/结果、风险及未验证事项；区分代码完成、测试通过和列明范围业务验收。合并与部署遵循用户授权和仓库门禁，不默认自动合并。
- 报告统一保留在 [docs/testing](docs/testing/)，从 [文档索引](docs/README.md)查当前范围。不要向本文件追加历史测试数量、运行流水或阶段总结。
