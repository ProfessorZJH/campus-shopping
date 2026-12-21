# Phase 00 性能与质量基线报告（真实数据库 + 真实模型）

> **评测原则**：严禁使用 Mock 模型耗时充当真实 LLM 性能数据。本文所有指标均来自 **全新隔离 MySQL 8.0 + 真实 Java Spring Boot (`campus-shopping-app.jar`) + 真实 Python FastAPI (`VECTOR_BACKEND=exact`) + 真实公网 LLM API** 的端到端 SSE 实测。
> **原始脱敏证据**：
> - 任务集：[benchmark/tasks_36.json](benchmark/tasks_36.json)（36 项任务、45 轮对话，覆盖 10 大校园导购场景）
> - 可复现评测脚本：[benchmark/run_phase00_baseline.py](benchmark/run_phase00_baseline.py)
> - DeepSeek 全量结果：[benchmark/results_deepseek_36.json](benchmark/results_deepseek_36.json)（`2026-12-21T02:35:35Z`）
> - Gemini 跨供应商对比结果：[benchmark/results_gemini_8.json](benchmark/results_gemini_8.json)（`2026-12-21T02:36:28Z`）

---

## 1. 测试环境、硬件与边界条件

| 维度 | 配置 / 实测值 |
| :--- | :--- |
| 操作系统与 CPU | Windows 10/11 (`Windows-10-10.0.22631-SP0`)，13th Gen Intel Core i5-13500HX（14 核 20 线程），32 GB RAM |
| 运行时版本 | JDK `17.0.12`、Spring Boot `3.4.3`、Python `3.11.9`、Node `22.16.0`、MySQL `8.0.31`（独立临时数据目录与随机端口） |
| 候选商品基线 | 通过仓库官方演示种子流创建 **4 家活跃校园商户、22 个商品、44 个在售已发布 SKU**（与隔离库实时快照逐项核对） |
| 向量检索后端 | `VECTOR_BACKEND=exact`（MySQL 权威向量投影精确检索；未启用真实外部 Milvus Standalone 容器） |
| Redis 状态 | **未启用（`redisEnabled=false`）**：本机未安装本地 `redis-server` 且 Docker Engine 未启动，隔离基准在关闭 Redis 模式下运行（Redis 共享会话/限流/熔断由既有单元测试与 CI 独立验证，本文不宣称 Redis 集群性能已实测） |
| 主测供应商 | **DeepSeek**：`https://api.deepseek.com/v1`，`LLM_MODEL=deepseek-chat`（直连，`proxyUsed=false`），**36 任务 / 45 轮** |
| 跨供应商对照 | **Google Gemini (OpenAI 兼容端点)**：`https://generativelanguage.googleapis.com/v1beta/openai`，`LLM_MODEL=gemini-3.5-flash-lite`（经 `LLM_PROXY=http://127.0.0.1:7890`），**8 项代表性任务 / 9 轮** |
| 冷/热启动定义 | 每个供应商启动全新 Java + Python 进程后，前 3 个单轮任务（DeepSeek: `T01`–`T03`；Gemini: `T01`）记为 **冷启动（Cold）**，其余任务及多轮后续轮次记为 **热启动（Warm）** |
| 小样本统计限制 | DeepSeek 预期导购真实 LLM 样本 **`N=35`**（冷启动 `N=3`、热启动 `N=32`，另含 `T33` 闲聊误入 LLM 1 轮共 36 次真实模型调用）；Gemini **`N=7`**（冷启动 `N=1`、热启动 `N=6`）。小样本（`N<100`）下 `P95`/`P99` 为经验顺序统计量，对单次公网抖动敏感，**仅作为 Phase 00 回归基线与后续优化对照锚点，不可直接外推为生产级大规模 SLA** |

---

## 2. 总体性能与质量对比（DeepSeek 36 项 vs Gemini 8 项）

### 2.1 质量、Token 与权威一致性指标

| 指标 | DeepSeek (`deepseek-chat`, 36 任务) | Gemini (`gemini-3.5-flash-lite`, 8 子集) | 说明 |
| :--- | :---: | :---: | :--- |
| 任务完成率 | **28 / 36 (77.78%)** | **7 / 8 (87.50%)** | 未通过项的真实原因详见第 4 节 |
| 总对话轮次 / 真实 LLM 轮次 | 45 轮 / **36 轮**（35 轮预期导购 + 1 轮 `T33`） | 9 轮 / **7 轮** | 其余轮次命中规则快路径（`RULE_FAST_PATH`） |
| 真实 LLM 请求次数（`llmCalls` 合计） | **36 次** | **7 次** | 仅主导购流调用；`intent_parser` 规则命中时 0 额外调用 |
| 累计 Input / Output / Total Token | **51,015 / 13,512 / 64,527** | **12,145 / 3,438 / 15,583** | 来自供应商真实 `usage` 块（`include_usage: true`） |
| 单轮平均 Token（均值 / 预期导购 LLM 轮） | **1,843.6 tok/轮**（36 次调用均值 `1,792.4`，扣除 `T33` 后 35 轮导购均值 `1,826.8`） | **2,226.1 tok/轮** | 含系统提示词、候选商品上下文与 GenUI 块指令 |
| GenUI 流式解析成功率（`genUiParseStatus=OK`） | **31 / 35 (88.57%)** | **7 / 7 (100.00%)** | DeepSeek 另有 `1` 轮 `PARTIAL_DROPPED`、`3` 轮 `FALLBACK_BLOCKS`（均已完整水合展示） |
| 商品引用有效率（对照隔离 MySQL 权威表） | **163 / 163 (100.00%)** | **34 / 34 (100.00%)** | 含所有 `proposal.items` 及所有水合 `ui_block` 卡片引用的 SKU |
| 权威价格偏差 / 权威库存偏差 | **0 / 0** | **0 / 0** | 100% 与 MySQL `cat_sku` + `inv_stock_balance` 实时一致 |
| 异常降级率（`LOCAL_FALLBACK`） | **0.00% (0 / 45)** | **0.00% (0 / 9)** | 修复后 0 次误触发虚假执行拦截或熔断降级 |
| 接口错误率（非 `completed` 终态） | **0.00% (0 / 45)** | **0.00% (0 / 9)** | 全量 SSE 流正常到达 `event: completed` |
| MySQL 历史消息诊断持久化往返校验 | **3 / 3 通过** | **1 / 1 通过** | 抽样复查 `GET /api/v1/ai/conversations/{id}/messages` 完整保留 `diagnostics` |

### 2.2 端到端关键交互延迟分位数（单位：`ms`）

> 指标口径说明：
> - **TTFT（首 Token 时间）**：发出 `POST /api/v1/ai/chat/stream` 到收到首个非空 `delta` 或 `block_delta` 文本帧。
> - **首个有效 UI 时间（`firstValidUi`）**：到收到首个可渲染结构化 UI 帧（`proposal_preview` 预览卡片或 `ui_block` 水合块，取最早者）。
> - **首个 LLM `ui_block` 时间（`firstGenUiBlock`）**：到收到首个经 LLM 生成并经 Java 水合下发的 `event: ui_block`。
> - **完整响应时间（`fullResponse`）**：到收到 `event: completed` 终态帧。
> - **真实交易动作时间（`commerceAction`）**：`POST /api/v1/ai/proposals/{id}/confirm`（加购）与 `POST /api/v1/orders`（建单）同步 HTTP 耗时。

#### DeepSeek (`deepseek-chat`，真实 LLM 导购样本 `N=35`，`firstGenUiBlock` `N=34`)

| 指标 | 样本数 `N` | Min | Mean | **P50** | **P95** | **P99** | Max |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 首 Token 时间（TTFT） | 35 | 391.8 | 1,250.5 | **1,109.3** | **2,688.7** | **2,827.7** | 2,861.9 |
| 首个有效 UI 时间（含 `proposal_preview`） | 35 | 24.3 | 211.7 | **30.9** | **912.0** | **1,344.1** | 1,509.3 |
| 首个 LLM `ui_block` 时间 | 34 | 864.2 | 2,237.5 | **2,111.2** | **4,288.1** | **4,463.1** | 4,492.9 |
| 完整响应时间（全部） | 35 | 881.2 | 2,788.9 | **2,768.9** | **4,969.2** | **5,747.0** | 6,098.5 |
| 完整响应时间 — **冷启动（Cold）** | 3 | 1,583.5 | 1,629.2 | **1,623.5** | 1,674.8 | 1,679.4 | 1,680.5 |
| 完整响应时间 — **热启动（Warm）** | 32 | 881.2 | 2,897.6 | **2,786.8** | **4,989.7** | **5,778.0** | 6,098.5 |
| 真实交易动作耗时（加购 + 建单） | 2 | 15.5 | 16.1 | **16.1** | 16.5 | 16.6 | 16.6 |

> **为什么冷启动 P50（1,623.5 ms）低于热启动 P50（2,786.8 ms）？**  
> 本次 `T01`–`T03` 为简单单商品推荐（输出简短、单卡 `proposal_cards`），而热启动样本包含多商品对比矩阵（`T05`–`T08`）、多轮组合与预算重算（`T21`–`T30`），其输出 Token 显著更长，说明当前系统端到端延迟由 **LLM 生成 Token 数量与上游推理耗时** 主导（占 95%+），Java/MySQL 本地水合与建单开销仅 ~15–35 ms。

#### Gemini (`gemini-3.5-flash-lite` 经 `LLM_PROXY`，真实 LLM 样本 `N=7`)

| 指标 | 样本数 `N` | Min | Mean | **P50** | **P95** | **P99** | Max |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 首 Token 时间（TTFT） | 7 | 1,135.2 | 1,378.6 | **1,355.5** | **1,809.5** | 1,953.4 | 1,989.4 |
| 首个有效 UI 时间（含 `proposal_preview`） | 7 | 31.0 | 207.1 | **35.6** | **834.4** | 1,071.0 | 1,130.2 |
| 首个 LLM `ui_block` 时间 | 7 | 1,693.5 | 2,140.7 | **2,047.2** | **2,584.9** | 2,683.8 | 2,708.5 |
| 完整响应时间（全部） | 7 | 2,030.5 | 2,272.1 | **2,113.6** | **2,766.0** | 2,916.0 | 2,953.5 |
| 完整响应时间 — 冷启动 / 热启动 | 1 / 6 | 2,113.6 / 2,030.5 | 2,113.6 / 2,298.5 | **2,113.6 / 2,196.4** | 2,113.6 / 2,797.3 | 2,113.6 / 2,922.3 | 2,113.6 / 2,953.5 |

---

## 3. 10 类校园导购场景分维度表现（DeepSeek 36 项）

| 场景分类 | 任务数 | 通过数 | 总轮次 | 真实 LLM 轮次 | 真实 LLM 完整耗时中位数 (ms) | 核心观察 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `single_recommend`（单商品推荐） | 4 | **4 / 4** | 4 | 4 | 1,652.0 | 全部直出 `REAL_LLM` + `OK`，延迟最低 |
| `multi_compare`（多商品比较） | 4 | **4 / 4** | 4 | 4 | 3,399.7 | 对比矩阵输出 Token 较多，全部合法水合 |
| `budget_constraint`（预算约束） | 4 | **3 / 4** | 4 | 3 | 2,115.0 | `T11` 命中规则规格冲突快路径；`T10` `FALLBACK_BLOCKS` 但提案合格 |
| `multi_filter`（多条件筛选 / 同店自提） | 4 | **4 / 4** | 4 | 4 | 2,286.0 | 修复 `symbolic_verifier.py` `rk` 崩溃后同店自提 100% 稳定；`T13` 出现 1 块 `PARTIAL_DROPPED` |
| `quantity_adjust`（商品数量调整） | 3 | **2 / 3** | 4 | 3 | 3,329.2 | `T17` 因“500ml”命中规格冲突快路径；`T18`–`T19` 多轮数量调整通过 |
| `item_swap`（商品替换） | 3 | **3 / 3** | 6 | 6 | 2,573.2 | 两轮替换全部由真实 LLM 承接并通过 |
| `bundle_recommend`（多商品组合推荐） | 4 | **4 / 4** | 4 | 4 | 2,841.1 | 含跨店与同店整套组合，价格与预算 100% 合规 |
| `multi_turn_refine`（多轮需求修改） | 4 | **0 / 4** | 9 | 6 | 3,334.2 | **最大现网能力短板**（详见第 4 节，多轮上下文缺失导致词法检索 0 命中） |
| `no_result_fallback`（无结果与闲聊） | 3 | **2 / 3** | 3 | 1 | 1,051.5 | `T31` OOC 与 `T32` 极端低预算 0 命中正确走快路径；`T33` 问候闲聊未走快路径 |
| `commerce_action`（加购、建单与查单） | 3 | **2 / 3** | 3 | 1 | 1,612.5 | `T35` 真实加购（15.5 ms）→ 真实建单（16.6 ms）全通；`T36` 真实查单 `order_status` 块通过；`T34` 同 `T17` 命中规格冲突 |

---

## 4. 未通过任务与非 `OK` 解析的诚实根因分析（Phase 01+ 核心输入）

DeepSeek 36 项任务中有 **8 项未通过**（`T11, T17, T27, T28, T29, T30, T33, T34`），Gemini 8 项子集中有 **1 项未通过**（`T34`）。这些均不是 LLM 连接失败，而是暴露出当前 **GenUI v2 + 神经符号检索基线的 4 个真实能力瓶颈**（按 Phase 00 范围纪律仅记录为基线事实，不越界改动业务算法）：

1. **规格属性强过滤导致过早触发 `RULE_FAST_PATH_SPEC_CONFLICT`（`T11`, `T17`, `T34`；DeepSeek & Gemini 一致复现）**：
   - 示例：`T17`（`"帮我买2瓶500ml无糖原叶乌龙茶，预算20元以内"`）与 `T34`（`"推荐一瓶500ml无糖原叶乌龙茶，10元以内"`）中，演示库乌龙茶商品的结构化属性未完整标注 `500ml` 容量或规格词精确匹配过严，Python 神经符号校验直接返回 `RULE_FAST_PATH_SPEC_CONFLICT` 而不进入 LLM。
2. **多轮追问缺乏会话级商品/约束继承，导致词法召回 `RULE_FAST_PATH_ZERO_MATCH`（`T27t0`, `T28t2`, `T29t1`）**：
   - 示例：`T28` 第 3 轮只说 `"如果改到30元以内呢，帮我重新搭配一下"`、`T29` 第 2 轮只说 `"只要预算25元以内，优先性价比高的套装"`，不含上轮商品名关键词；在无 Embedding 向量服务仅靠词法召回时候选集归零，直接短路返回 `RULE_FAST_PATH_ZERO_MATCH`。这正是 Phase 01+ 引入持久应用状态与多轮状态继承的关键量化基线。
3. **非交易知识追问与任务预期定义差异（`T30t1`）**：
   - `T30` 第 1 轮成功推荐泡面，第 2 轮追问 `"再顺便告诉我学一食堂自提店几点营业、怎么自提"`，真实 LLM 正常回答营业与自提规则（无新购物提案），被任务集 `expectProposal: true` 判为未通过（反映多轮中“购物提案态”与“知识问答态”切换时，上轮提案与本轮块展示的语义边界）。
4. **闲聊问候未命中规则快路径（`T33`）**：
   - `"你好呀，你能帮我做什么？"` 未触发当前 `RULE_FAST_PATH_CHITCHAT`，而是消耗了 1 次真实 LLM 调用（1,051.5 ms，无商品卡片，`FALLBACK_BLOCKS`）。
5. **模型偶发未输出围栏 `ui` 块或单块被丢弃（DeepSeek `T10, T13, T20t1, T35`）**：
   - DeepSeek 在 `3/35` 轮输出了合规中文建议与提案但省略了 ` ```ui ` 块（`FALLBACK_BLOCKS`），在 `T13` 出现 `1` 个畸形块被丢弃（`PARTIAL_DROPPED`, `droppedBlockCount=1`），均由 Java 权威水合兜底且前端正常展示；Gemini 7/7 轮 `100%` 输出合法 `ui` 块。

---

## 5. 六态运行探针实测结果（非正常路径）

在隔离环境中对两大供应商均额外执行了 2 项真实非正常态探针（证据见两个 JSON 的 `sixStateProbes` 字段）：

| 探针场景 | DeepSeek 实测结果 | Gemini 实测结果 | 结论 |
| :--- | :--- | :--- | :---: |
| **用户主动取消（状态 5）** | `terminalEvent="cancelled"`, `errorCode="AI0007"`, `totalMs=24.5 ms` | `terminalEvent="cancelled"`, `errorCode="AI0007"`, `totalMs=25.7 ms` | PASS |
| **无效 API Key 供应商故障（状态 3+4）** | `mode="LOCAL_FALLBACK"`, `answerSource="LOCAL_FALLBACK"`, `fallbackReason="UPSTREAM_HTTP_401"`, `upstreamHttpStatus=401`, `llmCalls=1`, warning 明确提示降级且未泄露 Key | `mode="LOCAL_FALLBACK"`, `answerSource="LOCAL_FALLBACK"`, `fallbackReason="UPSTREAM_HTTP_400"`, `upstreamHttpStatus=400`, `llmCalls=1`, warning 明确提示降级且未泄露 Key | PASS |

---

## 6. 后续百倍性能挑战的基线锚点与复现方式

本基线为后续 Phase 01+ 的性能优化提供明确拆分靶点：
- **本地编排与交易水合层**：当前 `firstValidUi` P50 为 `30.9 ms`（预览卡）、真实加购/建单 `15.5–16.6 ms`，已非常轻快。
- **LLM 首块与完整生成层**：当前 `firstGenUiBlock` P50 为 `2,111.2 ms`（DeepSeek）/ `2,047.2 ms`（Gemini），`fullResponse` P50 为 `2,768.9 ms` / `2,113.6 ms`，单轮均耗 `1,843.6–2,226.1` Token；且交互式筛选、预算修改、数量调整与替换全部依赖重新发起完整 LLM 回合（~2.1–3.4 s）。后续通过本地可交互状态与紧凑流式协议将局部操作降至 `<50 ms`（即 **50x–100x** 交互提速），即可以本文档数据为基准对照。

复现命令：

```powershell
# DeepSeek 36 项全量实测（自动启停独立隔离 MySQL 8.0 + FastAPI + Spring Boot，不污染业务库）
python -X utf8 docs/genui-omega/phase-00/benchmark/run_phase00_baseline.py --provider deepseek

# Gemini 8 项跨供应商对比实测
python -X utf8 docs/genui-omega/phase-00/benchmark/run_phase00_baseline.py --provider gemini --subset 8
```
