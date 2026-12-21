# Project GenUI Ω · Phase 00 — 真实运行基线、模型兼容性与现有实现审计

> **分支**：`feat/genui-omega-phase-00`  
> **基线 Commit SHA**：`24108752d07564e7eced920550c59a4103f75ef9`（`origin/main`，v4 第一性原理终态基线）  
> **阶段范围**：严格限定为 Phase 00（真实运行审计、真实模型兼容与静默降级根治、已确认 GenUI/SSE/状态缺陷修复、36 项真实基线评测与 GenUI-X 历史考古）。未提前开发任何 Phase 01+ 通用组件树协议、DSL 编译器或新应用运行时。

---

## 1. 阶段核心结论

1. **真实调用链已完整打通并经双真实模型供应商端到端实测验证**：
   - 在全新隔离 MySQL 8.0 + 真实 Java Spring Boot（`campus-shopping-app.jar`）+ 真实 Python FastAPI（`VECTOR_BACKEND=exact`）上，通过真实 SSE `POST /api/v1/ai/chat/stream` 完成了 **DeepSeek (`deepseek-chat`) 36 项全量导购任务（45 轮、35 轮真实 LLM）** 与 **Gemini (`gemini-3.5-flash-lite` 经 `LLM_PROXY`) 8 项跨供应商对比任务（9 轮、7 轮真实 LLM）** 的全链路实测。
   - 核心商业与权威数据零失真：DeepSeek 实测 **163/163（100.0%）** SKU 有效、价格/库存偏差 **0**；Gemini 实测 **34/34（100.0%）** SKU 有效、价格/库存偏差 **0**；真实提案确认加购（15.5 ms）→ 真实购物车 → 真实创建订单（16.6 ms）→ Java 权威 `order_status` 块查询全链路通过。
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

## 2. 核心基线指标速览（真实隔离 MySQL + 真实远程模型，零 Mock）

| 指标 | DeepSeek (`deepseek-chat`) · 36 任务 | Gemini (`gemini-3.5-flash-lite`) · 8 跨模型子集 |
| :--- | :---: | :---: |
| 任务完成率 | **28 / 36 (77.78%)** | **7 / 8 (87.50%)** |
| 真实 LLM 轮次 / 总轮次 | 36 / 45（35 轮预期导购 + 1 轮 `T33`；9 轮规则快路径） | 7 / 9（其余 2 轮为规则快路径） |
| GenUI 流式解析成功率 (`OK`) | **31 / 35 (88.57%)** | **7 / 7 (100.00%)** |
| 商品引用有效率（对照 MySQL 权威库） | **163 / 163 (100.00%)** | **34 / 34 (100.00%)** |
| 权威价格 / 库存偏差 | **0 / 0** | **0 / 0** |
| 真实 LLM 首 Token 时间 TTFT (P50 / P95) | **1,109.3 ms / 2,688.7 ms** | **1,355.5 ms / 1,809.5 ms** |
| 首个有效 UI 时间 (P50 / P95) | **30.9 ms / 912.0 ms** | **35.6 ms / 834.4 ms** |
| 首个 LLM `ui_block` 时间 (P50 / P95) | **2,111.2 ms / 4,288.1 ms** | **2,047.2 ms / 2,584.9 ms** |
| 完整响应时间 (P50 / P95 / P99) | **2,768.9 / 4,969.2 / 5,747.0 ms** | **2,113.6 / 2,766.0 / 2,916.0 ms** |
| 真实交易动作耗时（加购 / 建单） | **15.5 ms / 16.6 ms** | 未在此子集建单 |
| 平均单轮 Token（输入 + 输出） | **1,843.6 tok**（累计 64,527） | **2,226.1 tok**（累计 15,583） |
| 异常降级率 / 接口错误率 | **0.0% / 0.0%** | **0.0% / 0.0%** |

> 统计说明：受小样本（DeepSeek `N=35` 真实 LLM 轮次、Gemini `N=7` 真实 LLM 轮次）限制，P95/P99 为经验分位数，对单次公网抖动敏感，不可直接外推为大规模生产 SLA。

---

## 3. 文档与资产索引

| 文件 | 说明 |
| :--- | :--- |
| [architecture-baseline.md](architecture-baseline.md) | 完整真实调用链、模块契约、状态所有权、失败路径、五分类能力矩阵及 Task C 11 问源码级实证 |
| [provider-compatibility.md](provider-compatibility.md) | DeepSeek 与 Gemini 实测兼容性矩阵、静默降级根因、已落地修复清单与六态可观测对照表 |
| [performance-baseline.md](performance-baseline.md) | 36 项 DeepSeek + 8 项 Gemini 跨模型基线数据、分位数、冷热启动、Token 与未通过任务归因 |
| [historical-lessons.md](historical-lessons.md) | `archive/genui-x-pre-v4` 考古总结、有效设计、死胡同路线、红队教训与可复用测试方法论 |
| [acceptance-report.md](acceptance-report.md) | Phase 00 逐项验收门禁结果、自动化测试与构建记录、独立验收结论及未验证边界 |
| [benchmark/tasks_36.json](benchmark/tasks_36.json) | 36 项覆盖 10 类真实校园导购场景的可复现任务集 |
| [benchmark/run_phase00_baseline.py](benchmark/run_phase00_baseline.py) | 零业务库污染、零 Mock 的全栈基线评测脚本（自动启停隔离 MySQL 8.0 + FastAPI + Spring Boot） |
| [benchmark/results_deepseek_36.json](benchmark/results_deepseek_36.json) | DeepSeek (`deepseek-chat`) 36 项任务脱敏原始评测结果 |
| [benchmark/results_gemini_8.json](benchmark/results_gemini_8.json) | Gemini (`gemini-3.5-flash-lite`) 8 项跨供应商脱敏原始评测结果 |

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
