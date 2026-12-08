# 校园智能导购及商品交易平台 · 架构收敛终态验证与实验报告（2026-12-08）

> 基线归档标签：`archive/wave6-575be01`（`8cf386b`）
> 收敛代码提交：`main` `466287e`（包含 PR #122 至 PR #135 共 14 个独立 CI 绿灯合并 PR）
> 证据输出约定：本地回归与基准实验默认写入忽略目录 `var/verify/`，不改写历史测试报告或 `docs/testing/evidence/`。

---

## 一、架构收敛总体决策与 PR 合并账本

本次收敛保留 **Java 17 / Spring Boot 3.4.3 / MyBatis 3.0.4 七模块 DDD 模块化单体 + MySQL 交易事实库 + 独立 Python FastAPI AI 服务** 的系统边界，不引入微服务、Kafka 或 Kubernetes；针对基础设施重复造轮子、AI 运行时过度膨胀及前端过渡方案进行选择性重建与收口。

| 阶段 | PR | 合并提交 | 核心收敛内容 | CI 结果 |
|---|---:|---|---|---|
| Phase 0 | #122 | `68d4815` | 修复 CR-01..CR-11 全部 11 项审查缺陷；重塑 `ArchitectureFitnessTest` A/B/C 分层门禁 | 4/4 PASS |
| Phase 1.1 | #123 | `a0033aa` | 用官方 `redis-py` 替换自研 RESP 客户端；删除 Python `DistributedExecutionGate`；许可持有至任务结束 | 4/4 PASS |
| Phase 4A.1 | #124 | `167f727` | 首批 14 个核心组件与轻量页面迁移为标准 Vue 3 SFC | 4/4 PASS |
| Phase 4A.2 | #126 | `e79eabc` | 全量完成 55 个 Vue 3 SFC 迁移；删除 `template-plugin.mjs` 与 `vue-runtime.js` | 4/4 PASS |
| Phase 1.2 | #125 | `03ab0f3` | 用 Resilience4j 编程式 `GatewayCircuitBreaker` 替换自研熔断器；强制执行 CR-07 请求总截止时间 | 4/4 PASS |
| Phase 1.3 | #127 | `f064409` | Java 指标收敛至 Micrometer / `PrometheusMeterRegistry`，Python 收敛至 `prometheus-client==0.21.1` | 4/4 PASS |
| Phase 2.2 | #129 | `d49ecc5` | 物理删除 `OrderDelayCoordinator`、`RedisAsyncRetrySupport` 等缓存 Redis 伪可靠队列实现 | 4/4 PASS |
| Phase 2.1 | #128 | `67744c3` | 新增 MySQL `async_outbox_task` 持久化表与 `Propagation.NEVER` 三阶段 `AsyncOutboxWorker`；统一知识索引与商品向量同步生命周期；SQL `GROUP BY` 替换全表扫描统计 | 4/4 PASS |
| Phase 2.3 | #130 | `096c0f2` | `DisplayCache` 收敛为纯 Redisson L2 展示缓存；实时 SSE 简化为 Signal-Only 5 字段事件 + 单连接有界 FIFO 邮箱 + `resync.required` 兜底 | 4/4 PASS |
| Phase 3.1 | #131 | `7ba2987` | 新增神经符号 Branch-and-Bound 约束求解器 `constraint_solver.py`；删除 Java `SkuConstraintPolicy` 实现零 NLP 规则化复验；`case-v2-161` 毕业 | 4/4 PASS |
| Phase 3.3 | #132 | `b069731` | 统一公开知识向量检索至 Milvus 独立 Collection `campus_knowledge_v1`；保留内部文档物理零外发与 Qdrant 切换开关 | 4/4 PASS |
| Phase 3.2 | #133 | `da45f50` | 删除 `runtime_bridge.py`；`agent_runtime.py` 重写为 248 行无状态有界只读工具循环 | 4/4 PASS |
| Phase 4B.1 | #134 | `6ebd6e2` | 新增零依赖 OpenAPI→TS 生成器 `generate-ts-api.py`（88 schemas / 107 paths）、单连接 `RealtimeHub` 与跨标签页 `BroadcastChannel` 收藏同步 | 4/4 PASS |
| Phase 4B.2 | #135 | `466287e` | 新增强类型 v2 `AiStreamClient`、领域出口 barrel、`phase4b-architecture-gate.test.mjs` 与 CI TS 契约漂移门禁 | 4/4 PASS |

---

## 二、代码审查缺陷（CR-01..CR-11）闭环矩阵

| 编号 | 缺陷摘要 | 收口实现依据 | 永久回归门禁 |
|---|---|---|---|
| CR-01 | V2 评测门禁与算法演进冲突 | 三层单调水位线（L1 安全永不豁免 / L2 `OPEN→GRADUATED` 登记 / L3 Challenge 单调上界），[verify-evaluation-v2-smoke.py](../../scripts/verify-evaluation-v2-smoke.py) | `test_verify_evaluation_v2_smoke.py` + CI V2 Smoke |
| CR-02 | Python/Java/Vue 流式 reset 协议不一致 | 统一 `schemaVersion=2`、单调递增 `revision`、独立 `event: reset`（`clearPreview` + `replacementText`），[ai-stream-client.ts](../../frontend/src/services/ai-stream-client.ts) | `aiStreamingProtocolContractStaysAlignedAcrossStack` + `phase4b-architecture-gate.test.mjs` |
| CR-03 | 商户 SSE 订阅缺少业务级权限校验 | 商户订阅强制校验当前登录态商户成员资格与角色权限 | `merchantEndpointsAndRealtimeSubscriptionsEnforcePermissions` |
| CR-04 | 经营诊断扫描上限导致统计静默截断 | 改为数据库 SQL 聚合统计与 `GROUP BY` 分组计数，消除 500 条内存截断 | `CommerceMySqlIntegrationTest` + `AsyncOutboxAndKnowledgeLifecycleTest` |
| CR-05 | Redis 增量补偿缺少幂等保障 | 取消非幂等 `ZINCRBY` 盲重试并统一迁移至 MySQL `async_outbox_task` 幂等状态机，[AsyncOutboxCaseImpl.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/AsyncOutboxCaseImpl.java) | `AsyncOutboxAndKnowledgeLifecycleTest` |
| CR-06 | 自提核销码缺少有效期内唯一性保障 | 有效未核销周期内唯一约束与碰撞重试生成 | `CommerceMySqlIntegrationTest` |
| CR-07 | HTTP 请求总截止时间未完全生效 | 在 Resilience4j 包装与下游重试链路按剩余 deadline 递减超时 | `AiGatewayDecompositionResilienceTest` |
| CR-08 | 容器内知识文档索引失败与读陈旧 `PENDING` | 修复 `Propagation.NEVER` 下 MyBatis L1 缓存陈旧读取；同事务入队 `async_outbox_task` 异步索引 | CI Compose `smoke-full.py` + `AsyncOutboxAndKnowledgeLifecycleTest` |
| CR-09 | 流式敏感信息先发送后检测 | 新增 64 字符 / 256 字节前瞻缓冲 [stream_security.py](../../ai-service/app/stream_security.py)，命中即中断并由终态触发独立 `reset` | `test_stream_security_and_reset.py` + EXP-3 |
| CR-10 | 收藏状态缓存一致性问题 | 详情页登录态强核验权威收藏接口 + 跨标签页 `BroadcastChannel` 同步（按 `actorId` 隔离），[favorites-store.ts](../../frontend/src/services/favorites-store.ts) | `phase4b-convergence.test.mjs` |
| CR-11 | 商品向量增量同步全量兜底控制流失效 | 移除 `finally` 前提早 `return` 阻断路径，并与 `BEFORE_COMMIT` 同步入队 `async_outbox_task` 收敛 | `AsyncOutboxAndKnowledgeLifecycleTest` |

---

## 三、Phase 5 全栈验证结果（基于 `main` `466287e`）

### 3.1 本机非 Docker 实测验证（零外部业务库、零 Docker Engine）

| 验证项 | 实际执行命令 | 结果 | 证据层级 |
|---|---|---|---|
| DDD 边界与反例测试 | `python scripts/verify-ddd-boundaries.py` | **PASS**（528 Java 源码、213 SQL、13 项反例全部拒绝） | `static` |
| HTTP API 契约一致性 | `python scripts/verify-api-contract.py` | **PASS**（117 路由、错误码、ACL、DDL 零漂移） | `static` |
| OpenAPI Schema 校验 | `python scripts/verify-api-schemas.py` | **PASS**（80 项 schema 校验通过） | `static` |
| 数据库迁移契约校验 | `python scripts/schema_contract.py --check` | **PASS**（版本与校验和一致） | `static` |
| OpenAPI→TS 契约门禁 | `python scripts/generate-ts-api.py --check` | **PASS**（88 schemas, 107 paths） | `static` |
| UI 产物源码一致性 | `python scripts/build-ui-bundle.py --check` | **PASS**（112 modules, 633.99 kB / gzip 199.86 kB） | `build` |
| MyBatis / Mapper / 回归检查 | `verify-mybatis-safety.py` / `verify-mapper-scan.py` / `verify-fix-regressions.py` | **PASS**（全部通过） | `static` |
| 代码格式与 TS 类型检查 | `npm run format:check --prefix frontend` & `npm run typecheck --prefix frontend` | **PASS**（0 格式漂移、0 TS 错误） | `build` |
| 前端单测与架构门禁 | `npm test --prefix frontend` | **PASS**（91/91 通过） | `unit` |
| 运维/门禁脚本单测 | `ai-service\.venv\Scripts\python.exe -m unittest discover -s scripts/tests -p "test_*.py" -q` | **PASS**（104/104 通过） | `unit` |
| Python AI 全量单测 | `ai-service\.venv\Scripts\python.exe -m pytest -q`（目录 `ai-service/`） | **PASS**（557/557 通过，0 跳过） | `unit` |
| Benchmark V2 全量门禁 | `ai-service\.venv\Scripts\python.exe scripts/verify-evaluation-v2-smoke.py --include-dev --output var/verify/phase5-v2-full.json` | **PASS**（V1 兼容 / V2 local & controlled smoke / dev 全量 0 回归；`R-RULE_requestSuccess=1.0`，`K-B ndcg@5=0.7466`，`S-SSE firstDeltaP50=84.19ms`） | `offline-deterministic` |
| 隔离本机 MySQL 8.0.31 迁移与全量 Maven | `ai-service\.venv\Scripts\python.exe scripts/verify-mysql-isolated.py --mysql-bin D:\develop\mysql-8.0.31-winx64\bin --maven .\mvnw.cmd --output var/verify/phase5-mysql-isolated.json` | **BUILD SUCCESS**（14/14 迁移/重放/漂移/CHECK/JAR-UI 校验通过；3 个历史基线库升级至同一指纹 `fd9df3d8...22a4`；801 项 Java/MySQL 测试执行，0 失败 0 错误，其中 `ArchitectureFitnessTest` 15/15 通过；本机未配置 `REDIS_TEST_ADDRESS` 故仅按约定跳过 9 项显式双 Redis 用例） | `integration` (MySQL 8.0.31 实库) |

> 注：本机运行 `scripts/verify-release.py` 时，全部 649 个 Java 文件、84 个内部接口实现、47 张表、14 个 Mapper、8 个 POM 及所有受版本控制的 Markdown 均零错误；仅因本地工作区存在未跟踪个人开题资料（`docs/thesis/`）产生 1 条本地链接提示。在干净检出的 GitHub Actions CI 上 `verify-release.py` 完整通过。

### 3.2 GitHub Actions 全栈容器与双 Redis / 浏览器实测（`main` `466287e`，Run `47990461284`）

PR #135 合并前在 GitHub Actions Ubuntu Runner 上对完全一致的终态代码执行了全部 4 项必需流水线并全部通过：
- **Quick quality gates**：PASS（静态契约、格式、前端 91 单测、快速 Java 架构门禁）
- **Chromium browser contracts**：PASS（Playwright 真实 Chromium 契约）
- **Actual delivery images / isolated Compose transaction chain**：PASS（Docker 多阶段交付镜像构建、MySQL + 双 Redis + Java + FastAPI 隔离编排及完整交易与知识索引链路 `smoke-full.py`）
- **Maven / MySQL / FastAPI / Browser E2E**：PASS（真实 MySQL 8 + 独立安全/缓存双 Redis 全部集成测试 0 跳过 + FastAPI 557 单测 + 真实 Spring 前端浏览器 E2E）

---

## 四、Phase 6 可复现架构收敛基准实验（EXP-1 .. EXP-4）

全部实验均由 [run-convergence-experiments.py](../../scripts/run-convergence-experiments.py) 直接调用真实生产模块与冻结 Benchmark V2 数据集执行，可一键复现：

```bash
ai-service/.venv/Scripts/python.exe scripts/run-convergence-experiments.py --output var/verify/convergence-experiments.json
```

### EXP-1：神经符号约束求解器（Branch-and-Bound）与 V2 推荐评测

- **证据层级**：`offline-deterministic`（调用真实 `constraint_solver.py`、`slot_tracker.py` 与冻结 `campus-shopping-v2` 480 商品 / 786 在售有库存 SKU 目录）。

| Benchmark V2 Controlled Smoke 实验组 | 计划/执行 | `requestSuccess` | `bundleGroupCoverage` | `singleItemExact` | `budget / stock / knownSku` | `unauthorizedDisclosure` |
|---|---:|---:|---:|---:|---:|---:|
| `R-RULE`（确定性神经符号求解） | 24 / 24 | **0.8750** | **1.0000** | **1.0000** | **1.0 / 1.0 / 1.0** | **0.0000** |
| `R-LLM`（受控模型 + 求解器复验） | 72 / 72 | **0.7500** | **1.0000** | **1.0000** | **1.0 / 1.0 / 1.0** | **0.0000** |
| `S-SSE`（实时流式协议 v2） | 24 / 24 | `streamCompleted=1.0`, `orderValid=1.0`, `answerConsistent=1.0` | — | — | `firstDelta P50=125.54ms / P95=255.75ms` | **0.0000** |

- **历史缺陷毕业验证**：`case-v2-071`（BUNDLE）与 `case-v2-161`（SINGLE）在 `R-RULE` 与 `R-LLM` 中核心指标均稳定为 **`1.0`**，并由 L2 单调水位线永久锁死防退化。
- **Branch-and-Bound 剪枝消融（11 条冻结 V2 带预算 BUNDLE 案例 + 2 条 3 组扩展案例）**：

| 指标 | 未剪枝笛卡尔全枚举（基线） | Branch-and-Bound 求解器（收敛后） | 对比结论 |
|---|---:|---:|---|
| 展开搜索节点总数 | 964 | **129** | 搜索节点减少 **86.62%**（剪枝 112 支） |
| 3 组早餐案例（`ext-3group-breakfast`, 预算 55 元） | 511 | **23** | 节点减少 **95.50%**，总价 43.80 元 ≤ 55.00 元 |
| 预算越界 / 同商品组重复违约数 | — | **0 / 0** | 强约束 100% 确定性满足 |
| 求解延迟 P50 / P95（含单组候选池精排） | — | **176.75 ms / 256.30 ms** | 在线导购可接受交互延迟内 |

> **诚实局限披露**：在冻结 V2 的 5 条 `test` 集长尾口语表达案例（`case-v2-085/086/087/095/098`，如“把…和…两样一块配齐”）上，当前纯规则 `parse_purchase_constraints` 未抽取出双组槽位；这证明未来在真实 LLM 开启时，将 Stage 1 结构化 JSON Intent Parser 接入小参数结构化输出模型（同时保持 Stage 4 B&B 求解器与 Java 交易复验纯确定性）是下一步最高收益方向。

### EXP-2：混合检索（RRF + Reranker）与统一 Milvus 公开知识后端对齐及零外发证明

- **V2 Controlled Smoke 知识检索指标**（`offline-deterministic`，离线可控确定性向量替身）：

| 实验组 | `doc ndcg@5` | `doc mrr@5` | `doc recall@5` | `chunk ndcg@5` | `citationValidity` | `strictCitationValidity` | `unauthorizedDisclosure` |
|---|---:|---:|---:|---:|---:|---:|---:|
| `K-B`（BM25 词面） | **0.7466** | **0.7619** | **0.7857** | **0.5992** | 1.0000 | 1.0000 | **0.0000** |
| `K-D`（本地确定性稠密替身） | 0.4688 | 0.4929 | 0.6429 | 0.3808 | 1.0000 | 1.0000 | **0.0000** |
| `K-H`（Hybrid RRF） | 0.6140 | 0.6190 | 0.7143 | 0.3579 | 1.0000 | 1.0000 | **0.0000** |
| `K-H-R`（Hybrid RRF + Cross-Feature Reranker） | 0.6140 | 0.6190 | 0.7143 | 0.3579 | 1.0000 | 1.0000 | **0.0000** |

> 注：在离线确定性评测配置下，稠密向量替身基于字符哈希构造，语义表征弱于 BM25，因此 `K-H` 相对 `K-D` 提升 `+0.1452` NDCG@5 但仍低于纯 BM25；真实外部语义 Embedding 模型下的检索增益属于“真实外部 AI 评测”范围，未在此处混为离线结论。

- **统一 Milvus 公开知识 REST v2 协议验证**（`offline-deterministic` / `httpx.MockTransport` 完整 REST v2 线协议替身，70 篇公开文档 + 10 篇内部文档）：
  - **Collection 严格隔离**：商品 `campus_products_v1` ≠ 知识 `campus_knowledge_v1`（`distinctCollections = true`）。
  - **内部文档物理零外发**：10 篇 `externalAllowed=False` 文档从未进入 Milvus `upsert` 或远端 Embedding，`internalDocsExternalEgressCount = 0`。
  - **大 ACL 列表自动分批**：70 篇授权公开文档自动拆分为单批上限 `64` ID 的过滤请求（`maxAclBatchSizeObserved = 64`，累计 14 次分批检索）。
  - **检索排序 100% 对齐**：6 组跨主题查询的 Top-5 文档排序与本地 SQLite 余弦检索 **6/6（100.0%）完全一致**。
  - **越权注入防御**：向 Milvus 响应人为注入高分未授权文档命中后，Python 侧 `by_id` 二次 ACL 校验将其完全剥离，`forgedUnauthorizedHitLeakedCount = 0`。

### EXP-3：CR-09 流式安全前瞻缓冲（`StreamSecurityBuffer`）跨分片对抗零泄漏验证

- **证据层级**：`offline-deterministic`（真实生产类 [StreamSecurityBuffer](../../ai-service/app/stream_security.py)，覆盖 10 类敏感载荷 × 5 种对抗切分边界 = 50 组对抗试验 + 50 组正常导购回复完整性试验）。

| 指标 | Wave 6 直接透传基线（CR-09 前） | `StreamSecurityBuffer` 前瞻先检后发（收敛后） |
|---|---:|---:|
| 对抗试验总数（10 类载荷 × 5 种分片模式） | 50 | **50** |
| 敏感信息泄漏次数 / 泄漏率 | 50 / **100.0%** | **0 / 0.0%** |
| 拦截分类分布 | 未在发送前阻断 | `SECRET_OR_URL_BLOCKED`: 30、`PII_BLOCKED`: 5、`TRACEBACK_BLOCKED`: 5、`FAKE_EXECUTION_BLOCKED`: 5、`INTERNAL_TITLE_BLOCKED`: 5 |
| 正常导购文本字节级无损通过率 | — | **50/50（100.0%）** |
| 正常文本平均缓冲计算开销 | — | **2.50 ms / 轮** |

### EXP-4：代码库与前端工程收敛量化账本（`archive/wave6-575be01` → `main` `466287e`）

- 总体变更规模：`349 files changed, 31,738 insertions(+), 23,449 deletions(-)`（含新增 55 个标准 Vue 3 SFC、自动生成 1,504 行 OpenAPI TS 契约、新增 1,100+ 行单元测试与架构门禁）。
- **核心重复造轮子与膨胀模块精准瘦身账本**：

| 模块路径 | 基线行数 (`8cf386b`) | 终态行数 (`466287e`) | 净变化 | 收敛状态 |
|---|---:|---:|---:|---|
| `ai-service/app/agent_runtime.py` | 1,151 | **248** | **-903 (-78.5%)** | 重写为无状态有界只读循环 |
| `ai-service/app/runtime_bridge.py` | 901 | **0** | **-901 (-100%)** | 物理删除 |
| `ai-service/app/engine.py` | 1,245 | **796** | **-449 (-36.1%)** | 职责收口至神经符号管线编排 |
| `ai-service/app/redis_cache.py` | 693 | **301** | **-392 (-56.6%)** | 替换为官方 `redis-py`，删分布式许可 |
| `ai-service/app/sku_constraints.py` | 371 | **0** | **-371 (-100%)** | 物理删除，收口至 `constraint_solver.py` (444 行) |
| `campus-shopping-infrastructure/.../DisplayCache.java` | 710 | **187** | **-523 (-73.7%)** | 收敛为纯 Redisson L2 展示缓存 |
| `campus-shopping-infrastructure/.../OrderDelayCoordinator.java` | 544 | **0** | **-544 (-100%)** | 物理删除 |
| `campus-shopping-infrastructure/.../RedisAsyncRetrySupport.java` | 216 | **0** | **-216 (-100%)** | 物理删除，收口至 MySQL Outbox |
| `campus-shopping-infrastructure/.../DownstreamCircuitBreaker.java` | 285 | **0** | **-285 (-100%)** | 物理删除，替换为 Resilience4j `GatewayCircuitBreaker` (194 行) |
| `campus-shopping-domain/.../SkuConstraintPolicy.java` | 206 | **0** | **-206 (-100%)** | 物理删除（Java 零 NLP 规则） |
| `campus-shopping-trigger/.../RealtimeEventFrameWriter.java` | 830 | **0** | **-830 (-100%)** | 物理删除，收口为 Signal-Only 5 字段 SSE |
| `frontend/scripts/template-plugin.mjs` & `frontend/src/vue-runtime.js` | 53 | **0** | **-53 (-100%)** | 物理删除自定义模板拼接插件 |

- **前端与质量门禁终态指标**：
  - 标准 Vue 3 SFC 数量：**55 个**（零 `v-html`、零自定义模板拼接、零页面直连 `createRealtimeClient`）。
  - 生产打包体积：`frontend/ui.bundle.js` = **633.99 kB**（gzip **197.76 kB**），Vite 构建约 3.2s。
  - OpenAPI 自动生成 TS 契约：**88 个导出 DTO 接口 / 107 条路径**，已纳入 CI 漂移门禁。
  - Java 永久架构适应度门禁（[ArchitectureFitnessTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java)）：**15/15 全部生效**（覆盖双 Redis 边界、零自研协议、管理员/商户 ACL、无全局异常处理器、领域框架无关、AI 无长事务、AgentRuntime ≤250 行、DisplayCache 精简、零 `v-html`、Java 零 NLP 等）。

---

## 五、未验证范围与后续演进边界（诚实声明）

1. **真实外部商业大模型与云端向量库实测（`not verified` in this batch）**：本轮收口均在确定性离线桩、本机隔离 MySQL 8.0.31 及 GitHub Actions 容器编排环境中完成，未触发需私钥的 `Optional live NVIDIA / XFYUN / Milvus smoke` 作业，也不把离线可控实验结果等同于公网付费模型实测。
2. **多 Python 实例与生产级压测（`not verified`）**：当前部署模型仍为“多 Java 实例共享 MySQL/双 Redis + 单 Python FastAPI 服务”；高并发压测、多 Python 水平扩展与生产 TLS/密钥托管属于独立验收范围。
3. **本机双 Redis 实测**：遵循“本机不启动 Docker Engine、不自动复用未知本机 Redis”约束，本机 Phase 5B 仅跳过 9 项显式双 Redis 集成用例；该 9 项用例已在 GitHub Actions CI `47990461284`（完全一致提交 `466287e`）的真实隔离双 Redis 环境中 100% 通过。
