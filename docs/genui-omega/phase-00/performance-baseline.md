# Phase 00 / 00.1 性能与质量基线报告（真实数据库 + 真实模型 + 真实浏览器）

> **评测原则**：严禁使用 Mock 模型耗时充当真实 LLM 性能数据；严禁使用 SSE 事件到达时间冒充浏览器真实渲染/可交互时间；严禁删除或覆盖原始基线数据。
>
> **完整脱敏证据资产（v1 原基线保留 + v2 修订基线 + 浏览器实测）**：
> - 任务集（原始 36 题零删减、零放宽，新增确定性业务断言）：[benchmark/tasks_36.json](benchmark/tasks_36.json)
> - 确定性业务与权威校验器 + 负向回归测试：[benchmark/phase00_evaluator.py](benchmark/phase00_evaluator.py)、[benchmark/test_phase00_evaluator.py](benchmark/test_phase00_evaluator.py)
> - 全栈评测脚本：[benchmark/run_phase00_baseline.py](benchmark/run_phase00_baseline.py)
> - 真实浏览器交互评测脚本：[benchmark/run_browser_interaction_baseline.py](benchmark/run_browser_interaction_baseline.py)
> - **Phase 00 原始基线（保留原样，禁止覆盖）**：[benchmark/results_deepseek_36.json](benchmark/results_deepseek_36.json)、[benchmark/results_gemini_8.json](benchmark/results_gemini_8.json)
> - **Phase 00.1 修订版基线（严格五维指标 + 权威闭环 + 完整调用/用量账本）**：[benchmark/results_deepseek_36_v2.json](benchmark/results_deepseek_36_v2.json)、[benchmark/results_gemini_8_v2.json](benchmark/results_gemini_8_v2.json)
> - **Phase 00.1 真实 Chromium 浏览器交互基线**：[benchmark/results_browser_interactions.json](benchmark/results_browser_interactions.json)

---

## 1. 测试环境、硬件与边界条件

| 维度 | 配置 / 实测值 |
| :--- | :--- |
| 操作系统与 CPU | Windows 10/11 (`Windows-10-10.0.22631-SP0`)，13th Gen Intel Core i5-13500HX（14 核 20 线程），32 GB RAM |
| 运行时版本 | JDK `17.0.12`、Spring Boot `3.4.3`、Python `3.11.9`、Node `22.16.0`、MySQL `8.0.31`、Playwright Chromium（`1440×900`，严格 CSP `script-src 'self'`） |
| 候选商品与知识库基线 | 每次实验均启停全新临时隔离 MySQL，通过官方种子脚本灌入 **4 家活跃校内商户、22 个商品、44 个在售已发布 SKU、2 篇公开知识文档 + 1 篇内部隔离文档** |
| 向量检索与 Redis 边界 | `VECTOR_BACKEND=exact`（精确向量投影，未启动外部 Milvus Standalone 容器）；`redisEnabled=false`（本机无 `redis-server` 且 Docker Engine 未启动，Redis 共享态/限流由单元测试与 GitHub Actions `Java MySQL & Single Redis Integration` 独立验证） |
| 主测供应商 | **DeepSeek**：`https://api.deepseek.com/v1`，`LLM_MODEL=deepseek-chat`（直连，`proxyUsed=false`），36 任务 / 45 轮 |
| 跨供应商对照 | **Google Gemini (OpenAI 兼容端点)**：`https://generativelanguage.googleapis.com/v1beta/openai`，`LLM_MODEL=gemini-3.5-flash-lite`（经 `LLM_PROXY=http://127.0.0.1:7890`），8 项代表性任务 / 9 轮 |
| 小样本统计限制 | DeepSeek v2 真实 LLM 导购样本 **`N=34`**（冷 `N=3`、热 `N=31`）；Gemini v2 **`N=7`**（冷 `N=1`、热 `N=6`）；浏览器交互实测每类 1 次完整端到端轨迹。小样本（`N<100`）下 `P95`/`P99` 为经验顺序统计量，对单次公网尾延迟敏感，不可直接外推为大规模生产 SLA |

---

## 2. Phase 00.1 修订版五维指标与 v1/v2 口径差异对照（P1-01 + P1-02 + P1-04）

### 2.1 五项严格分离指标（不再混为一谈）

| 指标维度 | DeepSeek 36 项 (v2) | Gemini 8 子集 (v2) | 定义与判定标准 |
| :--- | :---: | :---: | :--- |
| **1. 协议执行成功率** (`protocolExecutionSuccessRate`) | **36 / 36 (100.00%)** | **8 / 8 (100.00%)** | 全部 SSE 回合正常到达 `completed` 终态，0 传输/协议错误 |
| **2. 真实 LLM 调用成功率** (`realLlmCallSuccessRate`) | **34 / 41 (82.93%)** | **7 / 8 (87.50%)** | 预期调用真实 LLM 的轮次中，实际以 `REAL_LLM` / `REAL_LLM_PARSE_FALLBACK` 且 `primaryLlmCalls>=1` 完成的比例 |
| **3. GenUI 生成成功率** (`genUiGenerationSuccessRate`) | **32 / 34 (94.12%)** | **7 / 7 (100.00%)** | 真实 LLM 导购轮次中 `genUiParseStatus == OK` 的比例（DeepSeek 另有 `0` 轮 `PARTIAL_DROPPED`、`2` 轮 `FALLBACK_BLOCKS`） |
| **4. 业务需求满足率** (`businessRequirementSatisfactionRate`) | **25 / 36 (69.44%)** | **6 / 8 (75.00%)** | 通过全部确定性业务语义断言（属性/品类/排除/数量/预算/同店/多轮继承/换款锁定/无结果反馈/知识证据）且权威事实 100% 一致的任务比例 |
| **5. 端到端任务完成率** (`endToEndTaskCompletionRate`) | **23 / 36 (63.89%)** | **6 / 8 (75.00%)** | 同时满足协议执行 + 预期执行模式（LLM/快路径）+ 权威事实闭环 + 业务语义断言 + 真实交易动作的任务比例 |

### 2.2 v1（原始基线）vs v2（Phase 00.1 修订基线）口径差异说明

| 对比项 | Phase 00 v1 原始记录（完整保留） | Phase 00.1 v2 修订基线 | 差异真实原因（科研级口径校准） |
| :--- | :---: | :---: | :--- |
| DeepSeek 任务完成率 | `28 / 36 (77.78%)`（粗粒度） | **`23 / 36 (63.89%)`**（端到端严格）<br>业务满足率 **`25 / 36 (69.44%)`** | v1 仅校验 `proposal` 非空与预算上限，漏放了 **4 项真实业务违约**（`T06` 漏对比美式黑咖啡、`T20` 换款未换出茉莉绿茶、`T22` 首轮漏拿铁/次轮漏黑咖啡、`T26` 组合漏抽纸）及 `T32` 零匹配误答无关知识；同时 v2 修正了 `T30` 次轮知识问答的脚本误判并严格复核 `T30t1` 的真实 LLM 降级 |
| Gemini 8 子集完成率 | `7 / 8 (87.50%)`（粗粒度） | **`6 / 8 (75.00%)`**（端到端严格） | v2 的 `swapCheck` 确定性断言在 Gemini 上同样捕获了 `T20` 换款未产出茉莉绿茶（`SWAP_NEW_ITEM_MISSING`）的真实业务缺陷 |
| DeepSeek LLM 调用计数 | `36`（仅主模型近似计数） | **`43` 逻辑调用（`36` 主 + `7` 辅助）**<br>`43` 上游 HTTP、`0` 重试、`43` 成功、`0` 失败 | P1-04 将 `/v1/recall`、`query_rewrite`、`assist_intent_constraints` 辅助调用完整纳入单轮账本，暴露出 v1 漏计的 **7 次辅助模型调用**与 ~2,955 额外 Token |
| Gemini LLM 调用计数 | `7`（仅主模型） | **`8` 逻辑调用（`7` 主 + `1` 辅助）**<br>`8` 上游 HTTP、`0` 重试、`7` 成功、`1` 失败 | P1-04 精确捕获了 `T20` 中 1 次超时/失败的辅助调用（`failedCalls=1`） |
| 权威事实验证闭环 | 仅计数 `validSkus`，不强制失败 | **`36/36`（DeepSeek）与 `8/8`（Gemini）强制闭环**<br>`161/161` 与 `34/34` 存在且可交易，`0` 违规 | 区分“引用存在（`validSkus`）”与“当前可交易（`tradableSkus`）”，覆盖 6 组件 Schema 并配 6 项负向回归测试（[test_phase00_evaluator.py](benchmark/test_phase00_evaluator.py)） |
| 性能口径命名 | `firstValidUi` 易与浏览器首绘混淆 | **严格拆分 SSE 传输指标与真实 Chromium 渲染/交互指标** | SSE 侧改称 `timeToFirstPreviewEvent` / `timeToFirstGenUiBlock`，浏览器侧独立实测 `timeToFirstRenderedUi` 与 `timeToInteractive` |

### 2.3 P1-04 模型调用与 Token 用量完整账本

| 账本字段 | DeepSeek 36 项 (v2) | Gemini 8 子集 (v2) | 来源与缺失策略 |
| :--- | :---: | :---: | :--- |
| 主模型逻辑调用 (`primaryLlmCalls`) | **36** | **7** | `provider._core.stream_complete` / `complete` (`call_role="primary"`) |
| 辅助模型逻辑调用 (`auxLlmCalls`) | **7** | **1** | `/v1/recall` + `query_rewrite` + `assist_intent_constraints` (`call_role="aux"`) |
| 逻辑调用合计 (`totalLogicalLlmCalls`) | **43** | **8** | `primaryLlmCalls + auxLlmCalls` |
| 实际上游 HTTP 请求 / 重试次数 | **43 / 0** | **8 / 0** | `run_with_retry` / `open_stream_with_retry` + 400/422 兼容回退实测钩子 |
| 成功调用 / 失败调用 | **43 / 0** | **7 / 1** | 每次逻辑调用明确终态入账 |
| 输入 Token (`promptTotal`) | **52,275** | **12,356** | `PROVIDER_USAGE`（`stream_options.include_usage=true` + 非流式 `usage`） |
| 输出 Token (`completionTotal`) | **15,207** | **3,382** | `PROVIDER_USAGE` |
| 推理 Token (`reasoningTotal`) | `null`（`deepseek-chat` 非推理模型） | `null`（`gemini-3.5-flash-lite` 未返回） | 仅供应商返回 `reasoning_tokens` 时统计，否则明确为 `null` |
| 总 Token (`total`) / 单次成功调用均值 | **67,482** / **1,569.3** | **15,738** / **2,248.3** | 均来自真实供应商返回 |
| Token 用量缺失调用数 (`usageMissingCalls`) | **0**（`COMPLETE: 37`, `NOT_APPLICABLE: 8`） | **0**（`COMPLETE: 7`, `NOT_APPLICABLE: 2`） | 缺失时明确标 `usageStatus="UNKNOWN"` 且 Token 为 `null`，绝不按 `0` 统计 |

### 2.4 P1-02 权威事实组件 Schema 校验范围与结果

| GenUI 组件 / 结构 | 适用商品事实 | 校验字段 | 实测结果（DeepSeek v2 / Gemini v2） |
| :--- | :---: | :--- | :---: |
| `proposal.items[]` | 是 | `skuId` 存在、`ACTIVE`/`PUBLISHED`/商户 `ACTIVE`、`priceCent`、`available`（必填）、`1<=quantity<=available` | 0 违规 / 0 违规 |
| `proposal_cards` | 是 | `props.items[]`（同上）+ `merchantId` + `props.totalCent == sum(price*qty)` | 0 违规 / 0 违规 |
| `compare_matrix` | 是 | `props.items[]`（含 `available` 必填）+ `winnerSkuId`/`lowestPriceSkuId`/`highestStockSkuId` 合法性 | 0 违规 / 0 违规 |
| `budget_meter` | 是 | `props.items[]` 核验 `skuId`/`priceCent`/`quantity`/`subtotalCent` 与 `selectedCent`；**明确标注 `available` 字段不适用**（`toBudgetBreakdown` 不含库存字段） | 0 违规 / 0 违规 |
| `citation_cards` | 否 | 无商品字段；校验 `documentId` 严禁越权泄漏非公开文档（`citationViolations == 0`） | 0 违规 / 0 违规 |
| `clarify_selector` / `order_status` | 否 | 明确标记 `productFactsApplicable=false`，不误报缺货/缺价 | 0 违规 / 0 违规 |

> **负向回归验证**：[test_phase00_evaluator.py](benchmark/test_phase00_evaluator.py) 通过 **6 项负向单测**，实证不存在 SKU、已下架商品（`OFF_SHELF`）、禁用 SKU（`DISABLED`）、停业商户（`SUSPENDED`）、错误单价、错误/缺失库存、超库存数量、跨店违约、禁忌属性、换款未生效、未授权内部文档引用与未知组件均会被确定性识别并判定 `endToEndOk=False`。

---

## 3. SSE 传输层延迟分位数（DeepSeek 36 v2 vs Gemini 8 v2，单位：`ms`）

> 严格口径声明：本节仅度量 **后端与公网 SSE 传输事件到达耗时**，不代表浏览器 DOM 渲染或可交互时间（后者见第 4 节真实 Chromium 实测）。

### DeepSeek (`deepseek-chat`，v2 真实 LLM 样本 `N=34`，`firstGenUiBlock` `N=33`)

| 指标 | `N` | Min | Mean | **P50** | **P95** | **P99** | Max |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Time to First Text Delta（SSE 首字） | 34 | 282.4 | 1,052.2 | **798.4** | **2,608.6** | **2,786.5** | 2,863.4 |
| Time to First Preview Event（SSE 预览事件） | 34 | 23.1 | 177.7 | **28.6** | **873.4** | **1,488.9** | 1,635.6 |
| Time to First GenUI Block（SSE 首个水合块） | 33 | 493.6 | 1,807.4 | **1,577.0** | **3,275.8** | **3,920.3** | 4,112.5 |
| Full Response Latency（SSE 完整响应） | 34 | 1,178.7 | 2,445.7 | **2,170.6** | **4,251.4** | **5,030.9** | 5,127.8 |
| Cold / Warm Full Response Latency | 3 / 31 | 2,509.3 / 1,178.7 | 2,765.1 / 2,414.8 | **2,804.8 / 2,117.9** | **2,963.7 / 4,385.9** | **2,977.8 / 5,039.7** | 2,981.3 / 5,127.8 |
| Commerce Action API Latency（加购 + 建单） | 2 | 15.2 | 16.6 | **16.6** | 17.9 | 18.0 | 18.0 |

### Gemini (`gemini-3.5-flash-lite` 经 `LLM_PROXY`，v2 真实 LLM 样本 `N=7`)

| 指标 | `N` | Min | Mean | **P50** | **P95** | **P99** | Max |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Time to First Text Delta（SSE 首字） | 7 | 1,027.5 | 3,598.9 | **3,236.2** | **7,259.8** | **7,399.1** | 7,433.9 |
| Time to First Preview Event（SSE 预览事件） | 7 | 27.5 | 360.5 | **32.0** | **1,608.0** | **2,116.9** | 2,244.1 |
| Time to First GenUI Block（SSE 首个水合块） | 7 | 1,661.6 | 4,199.5 | **3,869.9** | **7,890.9** | **8,197.8** | 8,274.5 |
| Full Response Latency（SSE 完整响应） | 7 | 1,716.4 | 4,482.5 | **4,120.0** | **8,285.5** | **8,434.1** | 8,471.2 |

---

## 4. P1-03 真实 Chromium 浏览器渲染与用户交互延迟基线（零 Mock、零 `sleep`）

测试环境：真实 Playwright Chromium (`1440×900`，严格 CSP `script-src 'self'`) + 隔离 MySQL 8.0 + 真实 Java Spring Boot + 真实 Python FastAPI + 真实 DeepSeek (`deepseek-chat`)；通过被动只读 `fetch` 旁路 + `MutationObserver` + 双 `requestAnimationFrame` 实测（原始证据：[benchmark/results_browser_interactions.json](benchmark/results_browser_interactions.json)，**`0` 页内 JS 报错，`5/5` 业务状态验证通过**）：

| 交互场景 | 触发 LLM / 后端 API | LLM 调用（主+辅） / Token | SSE 首字 / 预览 / 首块 (ms) | **Time to First Rendered UI** (DOM 真绘制, ms) | **Time to Interactive / 交互总耗时** (ms) | 耗时拆解（浏览器渲染 vs 非 SSE API vs SSE+LLM） | 最终业务状态校验 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- | :---: |
| **1. 首轮流式组合推荐** (`initial_streaming_bundle`) | LLM: 是<br>API: 是 (2) | `1+0` / `1,811` | `1,073.4` / `207.1` / `1,519.6` | **235.7**（预览后 DOM 仅 `28.6`） | **5,334.3**（SSE 完结 `2,397.8`） | 浏览器渲染/打字机节拍 `2,936.5` · API `11.9` · SSE+LLM `2,340.1` | **PASS**（2 件 `¥17.90 <= ¥25`） |
| **2. 数量修改（画布 `+1` 步进器）** (`quantity_increment_stepper`) | **LLM: 否**<br>**API: 否 (0)** | `0+0` / `null` | N/A | **28.9** | **28.9** | 纯浏览器 Vue 响应式渲染 **`28.9`** · API **`0.0`** · LLM **`0`** | **PASS**（`1 -> 2`，总价实时重算） |
| **3. 商品替换（点击“换一款”）** (`canvas_swap_item_button`) | LLM: 是<br>API: 是 (2) | **`1+2` (共 3 次)** / `2,929` | `3,490.1` / `3,189.0` / `4,789.5` | **60.6**（响应占位行） | **5,044.6**（SSE 完结 `4,992.2`） | 浏览器渲染 `52.4` · API `10.9` · SSE+LLM **`4,953.0`** | **PASS**（2 件 `¥23.90` 替换成功） |
| **4. 预算调整追问** (`budget_adjustment_followup`) | LLM: 是<br>API: 是 (2) | **`1+1` (共 2 次)** / `1,821` | `1,111.8` / `515.3` / `1,610.3` | **69.1**（响应占位行） | **1,703.8**（SSE 完结 `1,642.5`） | 浏览器渲染 `61.3` · API `11.0` · SSE+LLM **`1,592.2`** | **PASS**（1 件 `¥6.00 <= ¥10`） |
| **5. 提案确认加购** (`confirm_proposal_to_cart`) | **LLM: 否**<br>API: 是 (2) | `0+0` / `null` | N/A | **107.9** | **107.9** | 浏览器渲染 `32.3` · Java 事务 API `28.1` · LLM **`0`** | **PASS**（`POST /confirm` 200 + 加购反馈可见） |

> **关键科研洞察（为后续百倍性能挑战立锚点）**：
> 1. **纯本地交互 vs 重调 LLM 的 174 倍差距**：数量步进器（`28.9 ms`, 0 LLM）相比“换一款”（`5,044.6 ms`, 3 LLM 调用）快 **`174.6x`**；预算筛选、排序与备选替换若能在本地状态层承接（不重调 2–3 次 LLM），即可稳定实现 **50x–100x** 交互提速。
> 2. **打字机节拍器 TTI 尾延迟**：首轮流式推荐中，SSE 预览事件在 `207.1 ms` 到达且 DOM 在 `235.7 ms` 完成首绘（`+28.6 ms`），SSE 在 `2,397.8 ms` 即全部结束，但前端 60fps 逐字打字机节拍器令“确认加购”可交互时间延后至 `5,334.3 ms`（`+2,936.5 ms`）。
> 3. **辅助模型串行叠加开销**：“换一款”交互中 2 次辅助 LLM 调用令首个 `proposal_preview` 推迟至 `3,189.0 ms`，成为交互延迟最大单一瓶颈。

---

## 5. DeepSeek 36 项 v2 未通过任务逐项 8 类归因（13 / 36）

严格按 8 类根因分类，绝不删题、改题意或放宽断言：

| 任务 ID | 场景分类 | 归因分类（8 类标准） | 业务满足 | 真实失败证据与技术解释 |
| :---: | :--- | :--- | :-: | :--- |
| `T06` | `multi_compare` | **业务约束不满足** (`BUSINESS_CONSTRAINT_UNMET`) | 否 | 要求对比美式黑咖啡与生椰燕麦拿铁，推荐/对比集遗漏 `美式/黑咖啡` |
| `T20` | `item_swap` | **业务约束不满足** (`BUSINESS_CONSTRAINT_UNMET`) | 否 | 要求保留能量棒、把乌龙茶换成冷泡茉莉雪芽绿茶，最终方案未出现 `茉莉/绿茶`（Gemini 子集亦同） |
| `T22` | `item_swap` | **业务约束不满足** (`BUSINESS_CONSTRAINT_UNMET`) | 否 | 首轮漏推荐拿铁、次轮换款未换入 `美式/黑咖啡` |
| `T26` | `bundle_recommend` | **业务约束不满足** (`BUSINESS_CONSTRAINT_UNMET`) | 否 | 要求北苑同店配齐抽纸+湿纸巾+泡面，最终组合漏掉了 `抽纸` |
| `T11` | `budget_constraint` | **商品数据不足** (`INSUFFICIENT_PRODUCT_DATA`) | 否 | 词法规格提取命中 `RULE_FAST_PATH_SPEC_CONFLICT`（演示库商品结构化规格属性不足以核实） |
| `T17` | `quantity_adjust` | **商品数据不足** (`INSUFFICIENT_PRODUCT_DATA`) | 否 | `500ml` 规格强校验与当前结构化规格字段冲突触发 `RULE_FAST_PATH_SPEC_CONFLICT` |
| `T34` | `commerce_action` | **商品数据不足** (`INSUFFICIENT_PRODUCT_DATA`) | 否 | 同 `T17`（DeepSeek 与 Gemini 一致复现），触发 `RULE_FAST_PATH_SPEC_CONFLICT` |
| `T27` | `multi_turn_refine` | **真实检索失败** (`REAL_RETRIEVAL_FAILURE`) | 否 | 首轮“图书馆提神饮品”无向量词法召回 0 命中（`ZERO_MATCH`）；次轮仅靠“无糖”词法召回误推 `EDI纯水弱酸便携消毒湿纸巾`（被 v2 属性断言精准拦截！） |
| `T32` | `no_result_fallback` | **真实检索失败** (`REAL_RETRIEVAL_FAILURE`) | 否 | “1 元以内买降噪耳机”命中 `RULE_FAST_PATH_ZERO_MATCH`，但无商品时回落输出了无关的公开知识片段，未明确告知“暂无/预算不足” |
| `T28` | `multi_turn_refine` | **多轮上下文丢失** (`MULTI_TURN_CONTEXT_LOSS`) | 否 | 第 2 轮漏保留首轮水果杯；第 3 轮“改到 30 元以内重新搭配”不含商品名关键词，词法召回归零触发 `ZERO_MATCH` |
| `T29` | `multi_turn_refine` | **多轮上下文丢失** (`MULTI_TURN_CONTEXT_LOSS`) | 否 | 第 2 轮“只要预算 25 元以内优先性价比套装”丢失首轮“中性笔/荧光笔”实体，触发 `ZERO_MATCH` |
| `T30` | `multi_turn_refine` | **模型生成失败** (`MODEL_GENERATION_FAILURE`) | **是** | 首轮推荐泡面通过；次轮知识问答上游返回空响应触发 `LOCAL_FALLBACK (UPSTREAM_EMPTY_RESPONSE)`，本地知识兜底满足了营业时间与自提规则问答（`bizOk=True`） |
| `T33` | `no_result_fallback` | **其他已确认原因** (`OTHER_CONFIRMED_CAUSE`) | **是** | 问候语“你好呀，你能帮我做什么？”未命中 `RULE_FAST_PATH_CHITCHAT` 正则，消耗 1 次真实 LLM 调用（回答内容本身满足能力引导要求，`bizOk=True`） |

> 注：本轮 36 项任务中，**`BENCHMARK_SCRIPT_ERROR`（评测脚本错误）为 `0`**（此前首跑中捕获的 `T35` 建单后提前刷新 `auth_catalog` 导致的时序错误已修复并重跑验证 `T35` 端到端通过）。

---

## 6. 原始 Phase 00 v1 基线保留说明与复现命令

- **原始 Phase 00 v1 数据保留**：[benchmark/results_deepseek_36.json](benchmark/results_deepseek_36.json)（DeepSeek 36 项原口径 `28/36`，TTFT P50 `1,109.3 ms`，Full P50 `2,768.9 ms`）与 [benchmark/results_gemini_8.json](benchmark/results_gemini_8.json)（Gemini 8 项原口径 `7/8`，TTFT P50 `1,355.5 ms`，Full P50 `2,113.6 ms`）保持原封不动供历史对照。
- **可复现执行命令**：

```powershell
# 1. 运行评测器负向回归测试（验证非法 SKU/下架/禁用/错价/错库存/超库存/跨店/禁忌均被拦截）
python -m pytest -q docs/genui-omega/phase-00/benchmark/test_phase00_evaluator.py

# 2. 运行真实 Chromium 浏览器交互延迟基线（5 类真实交互，零 Mock、零 sleep）
python -X utf8 docs/genui-omega/phase-00/benchmark/run_browser_interaction_baseline.py --provider deepseek

# 3. 运行修订版 DeepSeek 36 项与 Gemini 8 项全链路基线（输出 *_v2.json，绝不覆盖 v1 原始文件）
python -X utf8 docs/genui-omega/phase-00/benchmark/run_phase00_baseline.py --provider deepseek
python -X utf8 docs/genui-omega/phase-00/benchmark/run_phase00_baseline.py --provider gemini --subset 8
```
