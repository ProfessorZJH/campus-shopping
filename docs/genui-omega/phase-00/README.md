# Project GenUI Ω · Phase 00 — 真实运行基线、模型兼容性与现有实现审计

> **分支**：`feat/genui-omega-phase-00`  
> **基线 Commit SHA**：`24108752d07564e7eced920550c59a4103f75ef9`（`origin/main`，v4 第一性原理终态基线）  
> **阶段范围**：严格限定为 Phase 00（真实运行审计、真实模型兼容与静默降级根治、已确认 GenUI/SSE/状态缺陷修复、36 项真实基线评测与 GenUI-X 历史考古）。未提前开发任何 Phase 01+ 通用组件树协议、DSL 编译器或新应用运行时。

---

## 1. 阶段核心结论

1. **真实调用链已完整打通并经双真实模型供应商端到端实测验证**：
   - 在全新隔离 MySQL 8.0 + 真实 Java Spring Boot（`campus-shopping-app.jar`）+ 真实 Python FastAPI（`VECTOR_BACKEND=exact`）上，通过真实 SSE `POST /api/v1/ai/chat/stream` 完成了 **DeepSeek (`deepseek-chat`) 36 项全量导购任务（v2：45 轮、34/41 轮真实 LLM；原始 v1：45 轮、35 轮真实 LLM）** 与 **Gemini (`gemini-3.5-flash-lite` 经 `LLM_PROXY`) 8 项跨供应商对比任务（v2：9 轮、7/8 轮真实 LLM）** 的全链路实测。
   - 核心商业与权威数据零失真：DeepSeek v2 实测 **161/161（100.0%）** SKU 存在且可交易、价格/库存/状态违规 **0**（原始 v1：163/163）；Gemini v2 实测 **34/34（100.0%）** SKU 存在且可交易、违规 **0**；真实提案确认加购（v2 `15.2 ms` / v1 `15.5 ms`）→ 真实购物车 → 真实创建订单（v2 `18.0 ms` / v1 `16.6 ms`）→ Java 权威 `order_status` 块查询全链路通过。
2. **定位并根治了真实 LLM 失败与“静默本地降级”的 7 类核心根因**：
   - **主线阻断性崩溃**：修复 `ai-service/app/symbolic_verifier.py:133-134` 在触发“同店自提（`same_store_only=True`）”排序分支时因 Python 海象运算符短路导致的未捕获 `UnboundLocalError: rk`。
   - **静默降级与误杀链路**：修复 `stream_security.py` / `engine.py` / `ShoppingAnswerPolicy.java` 中过于宽泛的虚假执行正则误杀否定免责声明（如“不会自动完成下单”）；修复模型仅输出合法 GenUI 块时被 `engine.py` 误判为 `LOCAL_FALLBACK`；修复 `provider.py` 辅助短超时调用污染主 `_llm_breaker` 熔断器、`provider_http.py` 缺少 `LLM_PROXY` 与推理模型 2048 token 硬上限、`provider_stream.py` 思考期（`reasoning_content`）不可取消且无心跳、Java `AiGatewayService` 15s 慢流阈值误熔断正常推理流（上调至 75s）。
   - **六态端到端可观测性**：新增脱敏 `AiTurnDiagnosticsVO` / `AiTurnDiagnosticsResponseDTO`，经 Python `diagnostics` → Java `AiEnginePort` → `ShoppingAiTurnCoordinator` → MySQL `ai_message.blocks_json.meta`（零 DDL 迁移、100% 向后兼容）→ SSE/HTTP → Vue UI 完整贯通，严格区分 **真实 LLM 成功 / 真实 LLM 成功但 GenUI 解析失败 / 供应商故障 / 本地推荐降级 / 用户主动取消 / 连接超时与中断**，彻底杜绝页面刷新或断线恢复后降级消息伪装为正常真实 LLM 回答。
3. **修复了审计确认的 GenUI 解析、权威水合与 SSE 前端状态缺陷**：
   - 修复 `GenUiBlockHydrator.fallbackBadge` 跨店组合误标 `"同店现货"`（改为 `"校内现货"`）；
   - 修复 `GenUiBlockStreamParser` 畸形单行指令头进入 `UI_SKIP` 后永久吞噬尾部正文的问题，并精确计数 `dropped_block_count` 与 `parse_errors`；
   - 修复 `engine.py` 安全缓冲前瞻未刷出首字即中止时的孤立 `block_start`；
   - 修复 `AiStreamEndpoint` 建流前 `conversationId` 长度（64）与控制字符校验漂移及 `emitter.onTimeout` 静默关流（补发结构化 `event: error`）；
   - 修复前端 `Guide.vue` 顶栏降级提示漏判 `LOCAL_FALLBACK`、首轮失败泄露空 `conversationId`、`GuideConversation.vue` 流式三段重复挂载与模式胶囊隐藏、`guide-conversation.js` 非块事件遗漏 `revision` 围栏及 `api.js` 流式读取缺少空闲超时。

---

## 2. 核心基线指标速览（Phase 00.1 修订版 v2，真实隔离 MySQL + 真实远程模型 + 真实浏览器）

| 指标 | DeepSeek (`deepseek-chat`) · 36 任务 (v2) | Gemini (`gemini-3.5-flash-lite`) · 8 跨模型子集 (v2) |
| :--- | :---: | :---: |
| 协议执行成功率 (`protocolExecutionSuccessRate`) | **36 / 36 (100.00%)** | **8 / 8 (100.00%)** |
| 真实 LLM 调用成功率 (`realLlmCallSuccessRate`) | **34 / 41 (82.93%)** | **7 / 8 (87.50%)** |
| GenUI 解析成功率 (`genUiGenerationSuccessRate`) | **32 / 34 (94.12%)** | **7 / 7 (100.00%)** |
| 业务需求满足率 (`businessRequirementSatisfactionRate`) | **25 / 36 (69.44%)** | **6 / 8 (75.00%)** |
| 端到端任务完成率 (`endToEndTaskCompletionRate`) | **23 / 36 (63.89%)**（原粗粒度 v1：`28/36`） | **6 / 8 (75.00%)**（原粗粒度 v1：`7/8`） |
| 逻辑 LLM 调用（主 + 辅 / HTTP / 重试） | **36 主 + 7 辅 = 43**（43 HTTP / 0 重试） | **7 主 + 1 辅 = 8**（8 HTTP / 0 重试） |
| 累计真实 Token（`PROVIDER_USAGE`，0 缺失） | **67,482 tok**（均值 1,569.3 / 调用） | **15,738 tok**（均值 2,248.3 / 调用） |
| 权威 SKU 存在率 / 可交易率 / 违规数 | **161/161 (100%) / 161/161 (100%) / 0** | **34/34 (100%) / 34/34 (100%) / 0** |
| SSE Time to First Text Delta (P50 / P95) | **798.4 ms / 2,608.6 ms** | **3,236.2 ms / 7,259.8 ms** |
| SSE Time to First Preview Event (P50 / P95) | **28.6 ms / 873.4 ms** | **32.0 ms / 1,608.0 ms** |
| SSE Time to First GenUI Block (P50 / P95) | **1,577.0 ms / 3,275.8 ms** | **3,869.9 ms / 7,890.9 ms** |
| SSE Full Response Latency (P50 / P95 / P99) | **2,170.6 / 4,251.4 / 5,030.9 ms** | **4,120.0 / 8,285.5 / 8,434.1 ms** |
| 真实 Chromium 交互延迟（数量 `+1` / 加购 / 预算调整 / 换一款） | **`28.9 ms`**（0 LLM）/ **`107.9 ms`**（0 LLM）/ **`1,703.8 ms`**（2 LLM）/ **`5,044.6 ms`**（3 LLM） | 详见 [results_browser_interactions.json](benchmark/results_browser_interactions.json) |

> 统计说明：受小样本（DeepSeek v2 `N=34`、Gemini v2 `N=7`）限制，P95/P99 为经验分位数，对单次公网抖动敏感，不可直接外推为大规模生产 SLA。SSE 事件到达时间与真实浏览器 DOM 渲染/可交互时间已严格分离，原始 v1 基线文件完整保留。

---

## 3. 文档与资产索引

| 文件 | 说明 |
| :--- | :--- |
| [architecture-baseline.md](architecture-baseline.md) | 完整真实调用链、模块契约、状态所有权、失败路径、五分类能力矩阵及 Task C 11 问源码级实证 |
| [provider-compatibility.md](provider-compatibility.md) | DeepSeek 与 Gemini 实测兼容性矩阵、静默降级根因、已落地修复清单与六态可观测对照表 |
| [performance-baseline.md](performance-baseline.md) | 36 项 DeepSeek + 8 项 Gemini 跨模型基线数据、分位数、冷热启动、Token 与未通过任务归因 |
| [historical-lessons.md](historical-lessons.md) | `archive/genui-x-pre-v4` 考古总结、有效设计、死胡同路线、红队教训与可复用测试方法论 |
| [acceptance-report.md](acceptance-report.md) | Phase 00 逐项验收门禁结果、自动化测试与构建记录、独立验收结论及未验证边界 |
| [benchmark/tasks_36.json](benchmark/tasks_36.json) | 36 项覆盖 10 类真实校园导购场景任务集（原题零删改 + Phase 00.1 确定性业务语义断言） |
| [benchmark/phase00_evaluator.py](benchmark/phase00_evaluator.py) | Phase 00.1 五维指标评估器 + 6 组件 Schema 权威事实闭环校验器 + 8 类失败归因器 |
| [benchmark/test_phase00_evaluator.py](benchmark/test_phase00_evaluator.py) | 6 项负向回归测试（验证非法 SKU/下架/禁用/错价/错库存/超库存/跨店/禁忌/未授权引用全部拦下） |
| [benchmark/run_phase00_baseline.py](benchmark/run_phase00_baseline.py) | 零业务库污染、零 Mock 的全栈基线评测脚本（自动启停隔离 MySQL 8.0 + FastAPI + Spring Boot） |
| [benchmark/run_browser_interaction_baseline.py](benchmark/run_browser_interaction_baseline.py) | P1-03 真实 Playwright Chromium 渲染与 5 类用户交互延迟实测脚本（严格 CSP 兼容、零 sleep） |
| [benchmark/results_deepseek_36.json](benchmark/results_deepseek_36.json) | Phase 00 v1 原始 DeepSeek 36 项脱敏结果（完整保留） |
| [benchmark/results_gemini_8.json](benchmark/results_gemini_8.json) | Phase 00 v1 原始 Gemini 8 项脱敏结果（完整保留） |
| [benchmark/results_deepseek_36_v2.json](benchmark/results_deepseek_36_v2.json) | Phase 00.1 v2 修订版 DeepSeek 36 项脱敏结果（严格五维指标 + 完整主/辅调用账本） |
| [benchmark/results_gemini_8_v2.json](benchmark/results_gemini_8_v2.json) | Phase 00.1 v2 修订版 Gemini 8 项跨供应商脱敏结果 |
| [benchmark/results_browser_interactions.json](benchmark/results_browser_interactions.json) | Phase 00.1 真实 Chromium 浏览器渲染与交互延迟实测原始结果 |

---

## 4. 可复现执行方式

```powershell
# 1. Python AI 服务全量回归（577+ 用例）
cd ai-service; python -m pytest -q

# 2. API/OpenAPI/TS 契约与 Schema 门禁
python scripts/verify-api-contract.py
python scripts/verify-api-schemas.py
python -X utf8 scripts/verify-ddd-boundaries.py

# 3. 前端格式、类型、单测与零泄漏构建校验
npm run format:check --prefix frontend
npm run typecheck --prefix frontend
npm test --prefix frontend
python scripts/build-ui-bundle.py --check

# 4. Java 编译、测试与可执行 JAR 打包
.\mvnw.cmd package -pl campus-shopping-app -am

# 5. 运行真实隔离 MySQL + 真实远程模型全链路基线评测（凭据仅从本地私有 .env 读取，绝不打印或落盘）
python -X utf8 docs/genui-omega/phase-00/benchmark/run_phase00_baseline.py --provider deepseek
python -X utf8 docs/genui-omega/phase-00/benchmark/run_phase00_baseline.py --provider gemini --subset 8
```
