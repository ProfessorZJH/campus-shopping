# 全栈深度优化专项实施与多轨验证报告（2026-12-06）

> 分支：`codex/deep-optimization-campaign`（基于基线 `perf/full-stack-optimization @ a2fe328`）  
> 实施范围：8 条隔离研发轨道 + 8 轮独立对抗式审查与自动修复，合计变更 150 个文件（`+24,281 / -1,391` 行），零合并冲突。  
> 结论：**列明范围全栈自动测试、静态/契约/DDD/供应链门禁、Chromium 浏览器契约与隔离真实 MySQL 8.0.31 迁移及集成验收全部通过**；真实双实例 Redis、真实外部付费模型/Milvus 与生产部署仍按本文末节单列为 `NOT_RUN`。

---

## 一、8 条优化轨道与独立审查交付清单

| 轨道 | 合并提交（开发 → 审查认证） | 核心架构与能力提升 | 对抗式审查捕获并修复的关键问题 |
|---|---|---|---|
| **Track 1 · AI 导购核心** | `0aad801` → `e294d37` | 加权 RRF 消除 `local-char-ngram-v1` 稀释；可插拔远程/本地多特征 Reranker（[reranker.py](../../ai-service/app/reranker.py)）与 MMR 组合搭配多样性排序；显式多轮槽位状态机（[slot_tracker.py](../../ai-service/app/slot_tracker.py)）；两阶段真流式 `proposal_preview` + 实时防伪造执行回滚；W3C `traceparent`、滑动窗口 P50/P95/P99、`/metrics` 与可选 Redis 分布式 `ExecutionGate`。 | 清理潜在过拟合启发式；修复 `MERCHANT_SCOPE` 将“没停业的门店”误判为未知规格；拦截孤立 UTF-16 代理项崩溃 SSE 编码；修复中段流式失败 `reset=True` 一致性与分布式门控降级 token 释放隔离。 |
| **Track 2 · Java 后端核心** | `d575d4d` → `61ab5f6` | [CandidateResolver.java](../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/CandidateResolver.java) 词面/语义并发扇出与超时预算；纯 Java 滑动窗口熔断器 `DownstreamCircuitBreaker.java`（覆盖 `AiGatewayService` 与 `QiniuObjectGateway`）；`AiStreamEndpoint` 纳入 Spring `SmartLifecycle` 优雅排空；`CampusRedisHub` 按 UTC 日桶时间衰减热榜 + `afterCommit` 有界重试补偿；`ICatalogReadService` 候选读投影免聚合水化。 | 修复 `CampusRedisHub` 事务中 `Map.copyOf` 遇到可空字段引发 NPE 回滚；隔离本地限流背压不误熔断 `ai.query`；消除 `AiStreamEndpoint` 停机 TOCTOU 竞态与 `CandidateResolver` 停机后池复活；补齐 `CatalogQueryRepository` 防御性 `PUBLISHED` 过滤。 |
| **Track 3 · 审计与可观测性** | `90b6927` → `6ce2c99` | 闭环 [audit-trail-gap-20261112.md](../architecture/audit-trail-gap-20261112.md) 缺口：平台/商户分级只读游标分页审计 API（`GET /api/v1/admin/audit-logs`、`GET /api/v1/merchants/{merchantId}/audit-logs`）及敏感脱敏；W3C `traceparent` + 无外部依赖路由 P50/P95/P99 注册表（[ObservabilityMetricsRegistry.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ObservabilityMetricsRegistry.java)）与管理员 JSON/Prometheus 端点；同步 OpenAPI/中文契约；新增 [benchmark-load-chaos.py](../../scripts/benchmark-load-chaos.py) 与 [OBSERVABILITY-AND-CHAOS-RUNBOOK.md](../operations/OBSERVABILITY-AND-CHAOS-RUNBOOK.md)。 | 修复 `RequestCorrelationFilter` 必填注入导致 11 项 `@WebMvcTest` 切片失败（改 `ObjectProvider`）；修补审计脱敏绕过与中文标点吞字；对齐 MySQL 8 vs H2 `DATETIME(3)` 游标毫秒精度并加 `created_at <=` 索引下推；封堵非法 HTTP Method/Path 基数绕过 OOM。 |
| **Track 4 · 前端现代化** | `e846295` → `5277783` | 拆解 `Guide.js` 与 `Merchant.js` 为 4 个 Vue 3 SFC（`GuideComposer.vue`、`GuidePreviewStrip.vue`、`MerchantFilterBar.vue`、`MerchantProductEditPanel.vue`）；接入两阶段流式阶段提示与即时预览卡；新增用户隔离、30 分钟 TTL、登出自动清除的弱网离线自提缓存（[offline-pickup-cache.ts](../../frontend/src/services/offline-pickup-cache.ts)）；新增平台/商户审计日志与可观测性后台面板（`AuditLogPanel.vue`、`ObservabilityPanel.vue`）。 | 对齐后端 `ObservabilitySnapshotResponseDTO`/`AuditLogPageResponseDTO` 精确字段；修复移动端 `430×932` 下 `.chat-composer` 遮挡“确认加购”按钮点击回归；强化 401/403 轮询停止与缓存清理；同步重建并校验静态构建产物。 |
| **Track 5 · 事件驱动同步与任务** | `e924bfd` → `a2e4f4a` | 新增 `ProductCatalogChangedEvent` 与 `@TransactionalEventListener(AFTER_COMMIT)` 有界去重脏商品队列（每 3 秒增量同步 Milvus + 定时全量对账兜底，失败绝不更新 `lastSuccess`）；`OrderExpiryJob` 增加 512 上限毒单指数退避；`OrderDelayCoordinator` 补齐诊断计数与平滑退避停机。 | 修复超过 512 笔毒单时退避表逐轮清空导致的抖动活锁与幽灵条目滞留；修复 `OrderDelayCoordinator` 停机后在途回调重分配未销毁 `RDelayedQueue` 泄漏。 |
| **Track 6 · Agent v1.1 深化** | `6aba534` → `2e65751` | 保持默认开关 `false` 不变，新增严格只读消费工具 `check_pickup_readiness`（仅限本人订单且绝不暴露动态 PIN/密钥）与 `compare_public_product_offers`（实时过滤下架/停业/无货 SKU）；强化 `AgentRuntimeGateway` 仅对预响应体瞬断/502-504 幂等重试 + `traceparent` 透传，强化 `AgentRuntimeSignature` 恒定时间 32 字节校验。 | 拒绝 `traceparent` 与签名规范串中的 ASCII 控制字符/CRLF 走私；所有非 2xx 响应立即丢弃响应体；修复终态取消订单上遗留 `READY` 自提态优先级与显式 `skuIds` 截断问题。 |
| **Track 7 · 交易库存并发加固** | `a3d6b5a` → `35c920c` | 统一交易/购物车/库存多 SKU 裁剪去重与字典序升序锁序；新增领域策略 [PickupSlotPolicy.java](../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/trading/model/valobj/PickupSlotPolicy.java)；消除退款幂等重放重复事件与 `dedupe_key` 超长风险；新增 16 线程库存竞态、逆序防死锁、支付/关单互斥、核销/退款互斥并发回归套件 [TradingFulfillmentConcurrencyTest.java](../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/TradingFulfillmentConcurrencyTest.java)。 | 修复 `CartServiceImpl` 重复 SKU 合并可能绕过 `1..99` 数量上限；修复 `OrderAggregate`/`CheckoutCaseImpl` 裁剪后 `skuId`/`merchantId` 一致性；将并发审批测试升级为真实 `CountDownLatch` 并发并连续 5 轮零抖动通过。 |
| **Track 8 · 安全与生产蓝图** | `71e8760` → `770da7c` | 强化 `ProductionSecurityGuard` 生产启动强校验（弱 `AI_SERVICE_KEY`、不安全 Cookie、弱引导密码、通配符绑定）；新增 `Permissions-Policy`/`COOP`/`CORP` 等现代安全头；限流与反爬过滤器补齐 RFC `Retry-After`、仅信 `getRemoteAddr()` 与 10,000 上限防 OOM 本地回退表；新增 [PRODUCTION-DEPLOYMENT-BLUEPRINT.md](../operations/PRODUCTION-DEPLOYMENT-BLUEPRINT.md)。 | 修复 Nginx `location` 块重写 `proxy_set_header`/`add_header` 导致 `X-Forwarded-For` 清洗与 HSTS 失效的经典陷阱；反爬本地回退表由 FIFO 升级为 LRU 并修复 Redis 健康时惩罚盒传播抑制；补齐 JDBC URL 畸形 `%` 编码防凭据片段泄露。 |

---

## 二、Benchmark V2 (`campus-shopping-v2`, `local`) 优化前后量化对照

固定 `PYTHONHASHSEED=20261031`；调优仅面向 `dev` 集，`test` 集（216 例）仅在所有代码冻结后执行一次只读盲测以验证真实泛化（严格遵循留出协议，未针对 `test` 调参）。

### 1. `dev` 集（144 例）前后实测对照

| 实验 | 指标 | 基线 (`a2fe328`) | 本次终版 (`cf7703e`) | 变化 |
|---|---|---:|---:|---:|
| `K-B` (BM25) | `documents/ndcg@5` / `chunks/ndcg@5` | `0.8339` / `0.7452` | `0.8339` / `0.7452` | `+0.0000` / `+0.0000` |
| `K-H` (Hybrid) | `documents/ndcg@5` / `chunks/ndcg@5` | `0.7197` / `0.5927` | **`0.8417`** / **`0.7485`** | **`+0.1220`** / **`+0.1557`** |
| `K-H` (Hybrid) | `evidenceRecall` / `evidenceCoverage` | `0.7670` / `0.7955` | **`0.8712`** / **`0.9318`** | **`+0.1042`** / **`+0.1364`** |
| `K-H-R` (+Rewrite) | `documents/ndcg@5` / `chunks/ndcg@5` | `0.7532` / `0.6106` | **`0.8770`** / **`0.7819`** | **`+0.1237`** / **`+0.1713`** |
| `K-H-R` (+Rewrite) | `evidenceRecall` / `evidenceCoverage` | `0.8239` / `0.8409` | **`0.9280`** / **`0.9773`** | **`+0.1042`** / **`+0.1364`** |
| `R-RULE` | `requestSuccess` | `0.6042` | **`0.9167`** | **`+0.3125`** |
| `R-RULE` | `recommendationCoverage` | `0.5714` | **`0.9048`** | **`+0.3334`** |
| `R-RULE` | `bundleGroupCoverage` | `0.3000` | **`1.0000`** | **`+0.7000`** |
| `R-RULE` | `clarificationAccuracy` | `0.5833` | **`1.0000`** | **`+0.4167`** |
| `R-RULE` | `noMatchAccuracy` | `0.4000` | **`1.0000`** | **`+0.6000`** |
| `R-RULE` | `singleItemExact` | `0.6271` | **`0.9492`** | **`+0.3221`** |
| `R-RULE` | `recommendations/hit@1` / `ndcg@3` | `0.6931` / `0.4153` | **`0.7822`** / **`0.4487`** | **`+0.0891`** / **`+0.0334`** |
| `S-SSE` / 全实验 | `constraintPass` / `strictCitationValidity` / `unauthorizedDisclosure` / `streamAnswerConsistent` | `1.0 / 1.0 / 0.0 / 1.0` | **`1.0 / 1.0 / 0.0 / 1.0`** | 零退化 |

### 2. 未接触盲测 `test` 留出集（216 例）泛化验证

对照历史 `test` 基线（[AI-EVALUATION-V2-20261127.md](AI-EVALUATION-V2-20261127.md)）：

| 实验 | 指标 | 历史 V2 `test` 基线 | 本次盲测 `test` (`cf7703e`) | 泛化增益 |
|---|---|---:|---:|---:|
| `K-H` | `documents/ndcg@5` / `chunks/ndcg@5` | `0.7566` / `0.6791` | **`0.8548`** / **`0.7821`** | **`+0.0982`** / **`+0.1030`**（反超纯 BM25 `0.8318 / 0.7294`） |
| `K-H-R` | `documents/ndcg@5` / `chunks/ndcg@5` | `0.7951` / `0.7015` | **`0.8662`** / **`0.7958`** | **`+0.0711`** / **`+0.0943`** |
| `K-H-R` | `evidenceRecall` / `evidenceCoverage` | `0.7923` / `0.8525` | **`0.8839`** / **`0.9344`** | **`+0.0916`** / **`+0.0819`** |
| `R-RULE` | `requestSuccess` | `0.6389` | **`0.7361`** | **`+0.0972`** |
| `R-RULE` | `recommendationCoverage` | `0.6032` | **`0.6746`** | **`+0.0714`** |
| `R-RULE` | `clarificationAccuracy` | `0.7647` | **`0.8824`** | **`+0.1177`** |
| `R-RULE` | `noMatchAccuracy` | `0.3889` | **`0.6667`** | **`+0.2778`** |
| `R-RULE` | `constraintPass` | `0.9397`（7 例违规） | **`0.9915`**（仅 1 例 `case-v2-069`） | **`+0.0518`** |
| 全实验 | `strictCitationValidity` / `unauthorizedDisclosure` / `streamAnswerConsistent` | `1.0` / `0.0` / `N/A` | **`1.0`** / **`0.0`** / **`1.0`** | 零泄漏、流式完全一致 |

---

## 三、已执行的权威验证清单与证据分级

| 证据层级 | 执行命令 | 实测结果 |
|---|---|---|
| **格式 / TS / 前端单测 / UI 构建** (`build` + `unit`) | `npm run format:check --prefix frontend`<br>`npm run typecheck --prefix frontend`<br>`npm test --prefix frontend`<br>`python -X utf8 scripts/build-ui-bundle.py --check` | **全部 PASS**（Prettier 全仓 0 差异、`vue-tsc` 0 错误、前端 **47/47** 单测、UI 构建字节一致） |
| **API / Schema / DDD / Mapper / 供应链 / 压测自检** (`static` + `unit`) | `python -X utf8 scripts/generate-api-contract.py --check`<br>`python -X utf8 scripts/verify-api-contract.py`<br>`python -X utf8 scripts/verify-api-schemas.py`<br>`python -X utf8 scripts/schema_contract.py --check`<br>`python -X utf8 scripts/verify-ddd-boundaries.py`<br>`python -X utf8 scripts/verify-fix-regressions.py`<br>`python -X utf8 scripts/verify-supply-chain.py`<br>`python -X utf8 scripts/benchmark-load-chaos.py --self-test` | **全部 PASS**（114 条路由与 OpenAPI/中文文档一致、80 项 schema 校验、496 Java 源 + 201 SQL DDD 边界 0 违例、7 locked images、1,919 次自检请求 + 混沌告警拦截准确） |
| **Python AI 全量单测与 V2 评测** (`unit` + `local-eval`) | `ai-service/.venv/Scripts/python.exe -m pytest -q`（于 `ai-service/`）<br>`PYTHONHASHSEED=20261031 evaluate.py --dataset campus-shopping-v2 --split dev/test --profile local --experiments K-B,K-H,K-H-R,R-RULE,S-SSE` | **474 passed, 0 failed**；`dev` 退出码 `0`，`test` 盲测泛化大幅提升并诚实暴露 `case-v2-069`（退出码 `1`，不针对 `test` 调参） |
| **真实浏览器 UI 契约矩阵** (`e2e-contract`) | `frontend/tests/suite_{consumer_catalog,guide_and_pagination,orders_aftersale,permissions_and_regressions,shell_and_contracts}.py` | **27/27 PASS**（5 套 Chromium Playwright 契约套件全绿） |
| **隔离真实 MySQL 8.0.31 迁移 + 全量 Maven `clean verify`** (`integration / real-DB`) | `python -X utf8 scripts/verify-mysql-isolated.py --mysql-bin D:\develop\mysql-8.0.31-winx64\bin --maven G:\develop\campus-shopping\mvnw.cmd --dataset campus-shopping-v2 --output var/verify/final-mysql-isolated-20261206.json` | **PASS (`exit=0`)**：14 项真实 MySQL 8.0.31 新库/旧库升级/二次重放/脏数据拒绝/CHECK 约束/JAR 静态一致校验全过；**560 run / 0 failures / 0 errors / 9 skipped**（含 `CommerceMySqlIntegrationTest` 98/99、`ShoppingEvaluationMySqlTest` 120 例 V2 召回复验、`ShoppingEvaluationSafetyMySqlTest` 全绿） |

---

## 四、未验证范围与后续边界（`NOT_RUN`）

1. **隔离双实例 Redis 集成测试（9 项跳过）**：本机未显式配置 `REDIS_TEST_ADDRESS` / `REDIS_TEST_CACHE_ADDRESS`，按 `AGENTS.md` 安全规则不自动复用未知 Redis，因此 5 个 Redis 集成套件记为 `NOT_RUN`。
2. **真实外部付费 LLM / Embedding / Reranker / Milvus / Qdrant 联调**：未配置外部付费凭据，保持 `NOT_RUN`。
3. **跨进程 Uvicorn Agent 运行时测试（`AGENT_RUNTIME_PROCESS_TEST`）与生产高并发长稳压测**：未在本机启用，后续可在具备隔离双 Redis 与生产形态环境的 CI/预发环境复验。
4. **`campus-shopping-v2` 人工 Gold 复核与 `test` 集 `case-v2-069`**：`campus-shopping-v2` 仍保持 `DRAFT` 标签，待人工裁决全部样本后冻结为 `ACCEPTED`。

---

## 五、后续演进追加记录（Append-Only）

- **2026-12-07（Phase 1.2 · PR #125）**：原 Track 2 交付的自研纯 Java 滑动窗口熔断器 `DownstreamCircuitBreaker.java` 已物理删除并由编程式 Resilience4j 适配器 [GatewayCircuitBreaker.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/GatewayCircuitBreaker.java) 替代；上表 Track 2 仍保留该历史提交实际交付的类名。
