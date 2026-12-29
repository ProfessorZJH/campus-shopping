# 当前状态与剩余工作

> 更新日期：2026-12-29。本页替代早期“下一批/已完成阶段”流水账；历史验收报告仍见 `docs/testing/`，历史原始证据归档于 Git 标签 `archive/evidence-pre-20261202`。架构演进以 [ADR-025–028](architecture/decisions.md#adr-025第一性原理极简架构收敛与-v4-终态基线2026-12-16accepted) 为当前主线基线。

## 已完成的主线能力

- **Java 七模块模块化单体（ADR-027）**：严守小傅哥 DDD 七模块结构（`types` / `api` / `domain` / `case` / `infrastructure` / `trigger` / `app`），覆盖身份、商户、商品（含商品/SKU 两级受控结构化属性 `V20261217_01`）、库存、交易、履约、购物 AI 七个上下文及跨域 Case；当前权威 MySQL DDL 共 47 张表、28 份不可变迁移（最新至 `V20261224_01__agent_v5_memory_and_turn_ledger.sql`）。
- **消费者、商户、店员和平台管理员主链路**：注册会话、CSRF、入驻审核、商户自定义 RBAC、商品与 SKU、收藏与订单评价、购物车、幂等下单、模拟支付、备货、6 位短码/动态令牌核销、未提货退款与争议；平台与商户游标分页审计日志只读查询入口（`AuditController`：`GET /api/v1/admin/audit-logs`、`GET /api/v1/merchants/{merchantId}/audit-logs` 及前端 `AuditLogPanel.vue`）已落地。
- **单 Redis 安全收敛与无状态 Python AI 扩展（ADR-026）**：合并原双 Redis 为单 Redis 7.4 实例（`maxmemory 256mb` + `volatile-lfu` + 键基数/TTL 上限 + 75% 内存水位非关键缓存写熔断），提供共享会话、四层防爬防刷、展示缓存、延迟关单与实时推送；移除 Python 进程内 SQLite、`async_outbox_task`、`ai_sync_checkpoint` 与 `ProductVectorSyncJob`，Python `ai-service` 完全无状态（通过受限只读账号 `campus_ai_ro` 读取 3 张向量投影表 + Java `VectorSyncCompensator` 轻量版本状态机），支持多 Java 实例与多无状态 Python 实例共享同一 MySQL 8.0 / 单 Redis。
- **双模式向量检索与 Agent v5 导购（ADR-026 / ADR-028）**：支持 `VECTOR_BACKEND=exact|milvus` 双运行模式（无 Qdrant）+ BM25/RRF 混合召回与 Java/MySQL 实时复验；落地原生 6-Tool Agent 循环（`agent_loop.py` + `AgentInternalToolEndpoint`）、真相先锁（Draft-First, Narrate-Second，`LockedDraftSnapshot`）、引文级多轮与白名单跨会话偏好记忆（`/api/v1/ai/memory`）、SSE v3 六事件透明思考流，以及绑定 `LockedDraftSnapshot` 的 **Intelligent UI（OpenUI Lang / `@openuidev/react-lang` React Island，已替代原 QuickJS-NG WASM）**；旧自研 AI Provider 控制面（`/admin/ai-providers`、`provider_router.py`、`ai_provider*`）、旧 `genui-v2` 与 `genui-omega-v1` 已移除；前端 7 套皮肤按主题拆包懒加载且零静态构建副本入 Git。
- **标准 HTTP 契约与全链路门禁（ADR-027）**：唯一 `@RestControllerAdvice`（`GlobalApiExceptionHandler`）+ `ResponseCode`（1:1 映射标准 HTTP 2xx/4xx/5xx）+ 全链路 `traceId` + SSE 两阶段异常隔离；自动生成 OpenAPI（17 个 Controller 共 122 条路由，按 13 个中文模块分包支持直导 Apifox，另有 5 个独立协议 Endpoint）、数据库指纹、供应链、Mapper、DDD 边界、UI 可复现构建、JUnit 5 / Python / Playwright Chromium 契约与隔离 MySQL/Redis 门禁。

最近记录在案的阶段验收见[架构收敛终态验证与实验报告](testing/ARCHITECTURE-CONVERGENCE-FINAL-20261208.md)、[V2 真实外部模型实测](testing/AI-EVALUATION-V2-REAL-LIVE-20261208.md)、[答辩前综合修复](testing/DEFENSE-REVIEW-FIXES-20261118.md)与[全链路 UI/UX 验收](testing/UX-CONVERGENCE-POLISH-20261118.md)。这些结果只代表对应提交和环境。

## 尚未完成或仍需单独验收

### P0：正式 AI 质量结论

- `campus-shopping-v2`（360 条主场景 + 24 条 `UNSUPPORTED` 挑战场景、480 商品 / 1,020 SKU / 80 知识版本）与 `campus-shopping-v1`（120 例历史基线）当前均保持 `DRAFT`，需人工复核 `cases`/`qrels`、裁决争议样本（V2 共 22 条争议样本）后方可冻结为 `ACCEPTED`。
- 需人工复核回答断言支撑性（`citationGrounded`）、推荐解释与语义级隐式泄漏，再基于已保存结果重算正式配对报告。
- V2 已完成本地、受控、隔离真实 MySQL 召回复验、`dev` 集真实 `gemini-embedding-001`（48 例 × 5 组实验）与 `smoke` 集真实 `deepseek-chat`（`R-RULE`/`R-LLM`/`S-SSE`）实测；`test`（216 例）与 `holdout` 盲测集（为防止过拟合尚未动用）以及真实云端 Milvus 联调实测（`real-milvus` / `live-full`）仍待单独预算与凭据授权执行（保持 `NOT_RUN`）。

对应入口：[评测说明](../ai-service/evaluation/README.md)、[V2 实验报告](testing/AI-EVALUATION-V2-20261127.md)、[V2 真实外部模型实测](testing/AI-EVALUATION-V2-REAL-LIVE-20261208.md)、[Benchmark V2 变更任务](../openspec/changes/campus-shopping-benchmark-v2/tasks.md)、[V1 历史评测变更](../openspec/changes/evaluate-shopping-retrieval-recommendations/tasks.md)。

### P1：生产化与运行治理

- 生产 HTTPS/可信反向代理、网络策略、密钥轮换、备份恢复演练和灾备。
- 持续负载、容量上限、SLO、故障注入和生产级可观测性；现有局部压测与隔离容器验收不等同生产压测。
- 多副本高并发压测与大规模（10 万～100 万级）真实 Milvus 生产压测验收（注：Python 进程内 SQLite 已在 ADR-026 移除，架构已支持无状态多 Python 副本）。
- 七牛正式 HTTPS 域名、浏览器展示与备案边界仍需按实际环境验收。
- 平台/商户审计日志**只读查询**入口（`GET /api/v1/admin/audit-logs` 与 `GET /api/v1/merchants/{merchantId}/audit-logs`）已落地，**审计日志批量导出**能力尚未立项；若需要导出，应作为新增 API/权限能力立项。

### P2：可选产品演进，不阻塞当前交付

- 可将剩余前端页面热点继续细化拆包优化，仅为可量化维护收益，不做全仓重写。
- 可继续收窄 `ICatalogService` 等宽接口，但应先有查询成本、并发或职责变更证据。

## 明确不在当前范围

真实资金支付与清结算、物流配送、跨商户合并支付、优惠券/秒杀/积分、开放式评价社区/论坛互动（已完成订单基础评分与商品收藏见 `V20261126_01`）、买卖双方即时聊天、扫描 PDF OCR、已提货退货、部分退款和自动合并/部署。

## 交付判定

“代码完成”“自动/自动化测试通过”“列明范围业务验收通过”是不同状态。当前项目只能按最新提交、实际环境和证据逐项声明；CI 绿色、旧报告或生成文档都不能自动扩大验收范围。
