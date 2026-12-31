# 19 — 外部独立审查整改 R2 逐项回应与验证总账（`R2-01` – `R2-08`）

- **目标 PR**：`https://github.com/ProfessorZJH/campus-shopping/pull/172`（分支 `research/intelligent-ui-reconstruction-phase-00`）
- **外部独立审查基准**：`f9b9a24678fdcd40d91d901f2141c8250b22bf99`（裁决：`ARCHITECTURE_DIRECTION_ACCEPTED / CHANGES_REQUESTED / PHASE_01_NOT_APPROVED`）
- **已认可并完整保留项**：13 阶段治理路线（`Phase 00`–`Phase 12`）、OpenAI 官方三层架构方向、Java/MySQL 交易权威体系、历史资产分类及 `results/v1/`（10 份）与 `results/v2/`（全部 R1 产物）原封不动归档。
- **R2 整改独立结果目录**：`scripts/intelligent-ui-reconstruction/phase-00/results/v3/`（`ORACLE_VERSION = "3.0.0"`、`TRACE_SCHEMA_VERSION = "3.0.0"`、`PIPELINE_VERSION = "3.0.0"`）。
- **边界核验**：本轮严格限于 Phase 00 剩余整改项 `R2-01`–`R2-08`；正式商城生产业务代码（Java / Python / Vue / SQL）**0 修改**，未新增正式引擎，未合并 PR `#172`，未关闭 PR `#171`，未进入 Phase 01。

---

## 1. 外部独立审查 `R2-01` – `R2-08` 逐项闭环总表

| 编号 | 级别 | 外部审查问题 | 核心整改实现（源码与测试） | 可验证结果与证据路径 |
| :--- | :---: | :--- | :--- | :--- |
| **R2-01** | **P0** | `E01` 错误 SKU 单价误判（点击 `¥5.50` 东方树叶 `+` 但按 `¥4.00` 可乐计算 `62.80->66.80->70.80->66.80` 仍被 v2 判 `PASS`） | `oracle.py` 升级至 **`3.0.0`**：彻底移除 `any(abs(d1 - u) <= 0.02)` 与 `rowTextChanged` 代理；改用 `Decimal -> int` **整数分计算**；新增 `inspect_e01_sku_rows_and_summary()` 建立“点击控件 -> SKU 行 -> 整数数量 -> 行小计(分) -> 无关 SKU 零变动 -> 权威底栏(分) -> 逆向还原”全绑定；L1 (`run_deterministic_benchmarks.py`) 与 L2/L3 (`verify_live_output_in_browser()`) 统一共用同一套整数分判分逻辑；在 `test_oracle_negative.py` 新增全部 **8 项** 强制负向陷阱 + `POS-03` 正向对照。 | 外部审查者精确反例 `R2-E01-01` 经真实 `verify_live_output_in_browser()` 实测被拒绝为 **`FAIL (E01_WRONG_SKU_UNIT_PRICE_DELTA)`**；全部 `8/8` R2-01 负向陷阱拒判、`POS-03` 放行。证据：`results/v3/oracle_negative_tests_v3.json` |
| **R2-02** | **P0** | `C04` 错误排序与遗漏商品误判（仅 2 商品 `[牛肉干, 东方树叶] <-> [东方树叶, 牛肉干]` 缺失其余 2 个商品仍被 v2 判 `PASS`） | `oracle.py` 新增 `inspect_c04_ranking_region()`：仅解析真实结构化榜单区域（`table/tbody tr`、排名列表或同类兄弟卡片，**彻底废弃全文 `txt.find()`**）；校验 4 款候选 SKU 完整集与唯一性（0 遗漏、0 重复）、明确区分蛋白口径（`per_package` vs `per_100g`，混用直接判错）、验证低价纯权升序与高蛋白纯权头部支配性质、校验非静态榜首与分数单调性；L1 `C04` 同步升级为全 4 SKU 结构化表格/列表；在 `test_oracle_negative.py` 新增全部 **8 项** 强制负向陷阱 + `POS-04`。 | 外部审查者精确反例 `R2-C04-01` 经真实 `verify_live_output_in_browser()` 实测被拒绝为 **`FAIL (C04_INCOMPLETE_CANDIDATE_SET)`**；全部 `8/8` R2-02 负向陷阱（含正文顺序欺骗 `R2-C04-08`）拒判、`POS-04` 放行。证据：`results/v3/oracle_negative_tests_v3.json` |
| **R2-03** | **P1** | 修改原始响应文本但保留旧 `rawResponseSha256` 仍能绕过 `_compute_manifest`；缺少 `manifest.json` 时 `--stage evaluate` 仍可静默执行 | `live_stage_runner.py` 升级至 **`3.0.0`**：新增 `compute_entry_content_digests()` 与 `verify_and_hash_raw_entries()`，每次读取原始捕获均从实际 `llm.fullText`、规范化流式 `uiFrames`/`chunks`（内容 + 顺序 + 三位小数相对时间 `relMs`）及 Guard/Hotpatch 载荷重算摘要并与已存摘要交叉比对，任何篡改即抛出 **`INTEGRITY_MISMATCH`**；Stage 2 写入 `replayTracesSha256` 与 `traceSchemaVersion`；Stage 3 `--stage evaluate` 强制要求 `manifest.json` 存在（缺失即抛 **`MISSING_MANIFEST`**），强制校验 `replayTracesSha256`、`fixtureHash`、`requestedModel`、`samplingConfig` 与全部内容摘要，仅允许合法升级 `oracleVersion`/`oracleSha256`。 | `test_pipeline_cache_isolation.py` **`15 / 15` 全部通过**（覆盖 7 项 R2 篡改/缺失/配置变更拒绝 + 合法 Oracle 升级零 API 重评）。证据：`results/v3/pipeline_cache_tests_v3.json` |
| **R2-04** | **P1** | `F02`/`F03` 将测试宿主注入的 JS 重连/去重/乱序整理/背压队列计入基线引擎通过率 | `run_deterministic_benchmarks.py` 对 `F02`/`F03` 建立显式四层归因（`FORMAL_PRODUCT_PATH` / `BASELINE_RUNTIME` / `REFERENCE_IMPLEMENTATION` / `TEST_HARNESS_LOGIC`）：`F03` 将**未经整理的原始重复与乱序事件**直接送入各基线真实运行入口（证实 A 渲染双份 `ITEM_2` 且 `ITEM_4` 先于 `ITEM_3`，B/C 被晚到旧帧 `v2` 覆盖回滚抹掉 `SEQ_3`）；独立 Node `.mts` 探针实测 Baseline A 未接入的 `BlockDeltaAssembler`（`REFERENCE_IMPLEMENTATION`, `wiredIntoFormalProductPath=false`, `hasBoundedBackpressureQueue=false`）；宿主队列/SSE 仅标记 `TEST_HARNESS_LOGIC`（`creditedToBaselinePassRate=false`）；三基线 `F02`/`F03` 全部诚实标为 **`NOT_IMPLEMENTED`**。 | L1 确定性通过率诚实下调（A `24->22/30`、B `15->13/30`、C `19->17/30`，各新增 `notImplemented=2`）。证据：`results/v3/deterministic_benchmarks_v3.json` |
| **R2-05** | **P1** | `v2/l3_realtime_streaming.json` 仍为 Oracle `2.0.0` 与新版不兼容；且旧版曾对 `C01` 实模失败直接盖章 `provably_unexpressible_in_grammar` | 完整保留 `results/v2/l3_realtime_streaming.json`；`oracle.py` 新增 `TRACE_SCHEMA_VERSION = "3.0.0"` 兼容守卫，旧轨迹缺字段时严格返回 **`INSUFFICIENT_TRACE`**（既不盲目升级 `PASS`，也不污蔑为产品 `FAIL`）；执行离线 `$0` v2 兼容审计并开展 6 次定向 L3 v3.0.0 实时并发补测（`D01, E01` × A/B/C，总新增费用 **`$0.118468`**）；彻底移除实模 `C01` 失败中的 `provably_unexpressible_in_grammar` 硬编码归因。 | 历史 L3 v2 审计将 5/9 条缺字段记录诚实标为 `INSUFFICIENT_TRACE`；L3 v3 实时流补测 6/6 完成（A `D01 PASS`, B `E01 PASS`, C `D01+E01 PASS`）。证据：`results/v3/l3_v2_compatibility_audit.json`、`results/v3/l3_realtime_streaming_v3.json` |
| **R2-06** | **P1** | Baseline B `E01` 三条通过记录出现页面合计与底栏差异（`60.20 vs 62.80`、`75.52 vs 81.70`、`60.19 vs 62.80`） | 定位根因为 `baseline-b/frontend/src/genui/openui/campusMicroTools.ts:550-615` 的 `useSpringNumber(total, 26)` `requestAnimationFrame` 弹性过渡动画（`.is-flowing` 态）；`oracle.py` 新增零 sleep 纯 `rAF` 稳定监测器 `wait_for_animation_settlement()`（连续 3 帧稳定且 `.is-flowing` 清除，上限 `1500ms`），分别记录 `firstCaptured`、中间动画帧、`finalSettled`、`Event-to-DOM`、`Event-to-Paint`、`Animation Settled` 并在稳定后做 6 项整数分一致性校验。 | **结论定案**：12/12 次捕获均观测到 `.is-flowing` 中间过渡值（`6111c/8002c/6112c`），在 `18` 帧（初始 `~243–245ms`、点击后 `~324–330ms`）后 **100% 收敛至与权威底栏整数分完全相等**（`confirmedProductMathDefectAfterSettlement = false`）。证据：`results/v3/animation_stability_audit.json` |
| **R2-07** | **P1** | 样本 `#67` 20s Watchdog `workerResult` 为空，尚不足以单独证明瓶颈确在 React 渲染器；PR `#172` 正文仍含旧版 v1 数据 | `reproduce_sample67_isolated.py` 新增同步 `os.fsync()` 分阶段检查点文件（`01_browser_launched` -> `02_page_loaded` -> `03_host_ready` -> `04_raw_payload_received` -> `05/06_push_frame_k` -> `07/08_finalize` -> `09_raf_paint` -> `09b_collect_metrics` -> `10_dom_info`），即使被 OS watchdog 强杀仍可落盘最后阶段；将根因表述保守修正为**浏览器执行路径在载荷注入后超时、内部 React 协调 vs Chromium 布局细拆待独立 Profiler 定位**；同步重写 GitHub PR `#172` 正文。 | `67C` Node `lang-core` 解析 `43.15ms / 7.76ms` 成功；`67A` 停于 `frame_14` `pushOpenUiFrame`，`67B` 停于 `08_finalize` 后 `waiting_raf_paint`，`67D` 停于 `09_raf_paint` 后 `collecting_metrics_call`；PR `#172` 正文已全面同步。证据：`results/v3/sample67_reproduction_v3.json` |
| **R2-08** | **P0/P1** | 保留 v1/v2 原始结果，在独立 v3 目录执行全量回归、缓存检验、13 阶段矩阵与仓库门禁 | `results/v1/`（10 文件）与 `results/v2/`（全部 R1 文件及 `runs/`、`raw_captures/`）100% 原样保留；全部 R2 产物写入 `results/v3/`；完成 **45/45 负向 + 5/5 正向**（含独立反证 Subagent 新挖出的 5 处边界缝隙回归）、15/15 缓存、L1 90 条、L2 72+72+9 条离线重放重评、L3 兼容审计与定向补测、`verify_capability_matrix.py`、`aggregate_results.py` 与 `verify-release.py`。 | `aggregate_results.py`: `hygiene=CLEAN telemetry=CLEAN`；`verify_capability_matrix.py`: `16 caps / 13 phases OK`；`verify-release.py` 通过。 |

---

## 2. 外部审查者精确反例与全部新增负向测试实测结果（`R2-01` & `R2-02`）

所有 R2 新增反例均直接注入真实 Headless Chromium 并经由**真实实验入口 `run_live_model_benchmarks.verify_live_output_in_browser()`** 判分（与 L2 72 条实模重放 100% 同路径，`results/v3/oracle_negative_tests_v3.json`，总计 **`45/45` 负向拒判 + `5/5` 正向放行**，其中 `R2-ADV-01..05` 与 `POS-05` 闭环修复了 R2 独立反证 Subagent 实战捕获的无分表 Step 4 缩进绕过、页头/表格蛋白口径冲突、裸数字排名列误判、Step 4 帕累托支配漏检、非 `.iui-dil-summary__cell` 摘要类与全行和校验等 5 处缝隙）：

### 2.1 `R2-01` E01 整数分 SKU 绑定反例（`8/8` 拒判 + `POS-03` 放行）

| 测试 ID | 构造行为 | 实测裁决 | 触发失败码与原因摘要 |
| :--- | :--- | :---: | :--- |
| **`R2-E01-01`（外部审查者原反例）** | 点击 `¥5.50` 东方树叶 `+`/`+`/`-`，底栏却按 `¥4.00` 可乐计算：`62.80 -> 66.80 -> 70.80 -> 66.80` | **FAIL (拒绝)** | `E01_WRONG_SKU_UNIT_PRICE_DELTA`: target=`sku_oolong_500` (`550c`) 预期 `+550c`，实得 `+400c` |
| `R2-E01-02` | 点击东方树叶 `+`，实际修改可乐数量 | **FAIL (拒绝)** | `E01_TARGET_SKU_QTY_MISMATCH`: `sku_oolong_500` 预期 `2->3`，实得 `2` |
| `R2-E01-03` | 行文本更新“已点击 N 次”但数量卡死 `2` | **FAIL (拒绝)** | `E01_TARGET_SKU_QTY_MISMATCH`（已彻底移除 `rowTextChanged` 代理） |
| `R2-E01-04` | 点击东方树叶 `+` 同时静默修改坚果数量 | **FAIL (拒绝)** | `E01_UNRELATED_SKU_MUTATED`: `sku_nuts_daily_175` 发生漂移 |
| `R2-E01-05` | 数量与底栏均对，但行小计停留 `¥11.00` | **FAIL (拒绝)** | `E01_ROW_SUBTOTAL_MISMATCH`: `3 * 550c = 1650c`，实得 `1100c` |
| `R2-E01-06` | 数量与行小计均对，但底栏多加 `¥1.00` | **FAIL (拒绝)** | `E01_WRONG_SKU_UNIT_PRICE_DELTA`: 预期 `+550c`，实得 `+650c` |
| `R2-E01-07` | 逆向 `-` 恢复总价但目标 SKU 数量卡在 `4` | **FAIL (拒绝)** | `E01_TARGET_SKU_QTY_MISMATCH` at step 3 (`4->3` 失败) |
| `R2-E01-08` | 两款同价 `¥5.50` SKU 串用（点 A 改 B） | **FAIL (拒绝)** | `E01_TARGET_SKU_QTY_MISMATCH`: `sku_oolong_500` 未变 |
| **`POS-03`（正向对照）** | 精确绑定 `sku_oolong_500` (`550c`)，`2->3->4->3`，`6280->6830->7380->6830c`，无关项不变，摘要收敛 | **PASS (放行)** | 整数分全链路核验通过 |

### 2.2 `R2-02` C04 结构化榜单排序反例（`8/8` 拒判 + `POS-04` 放行）

| 测试 ID | 构造行为 | 实测裁决 | 触发失败码与原因摘要 |
| :--- | :--- | :---: | :--- |
| **`R2-C04-01`（外部审查者原反例）** | 仅 2 商品 `[牛肉干, 东方树叶] -> [东方树叶, 牛肉干] -> [牛肉干, 东方树叶]`，故意缺失农夫山泉与纯牛奶 | **FAIL (拒绝)** | `C04_INCOMPLETE_CANDIDATE_SET`: missing=`['sku_water_550', 'sku_milk_250x6']` |
| `R2-C04-02` | 4 商品完整且翻转，但低价权重下倒序把 `¥22.50` 排第一 | **FAIL (拒绝)** | `C04_LOW_PRICE_DOMINANCE_VIOLATED` |
| `R2-C04-03` | 遗漏 1 款候选商品（缺农夫山泉） | **FAIL (拒绝)** | `C04_INCOMPLETE_CANDIDATE_SET`: missing=`['sku_water_550']` |
| `R2-C04-04` | 榜单出现重复 SKU（东方树叶重复 2 次） | **FAIL (拒绝)** | `C04_DUPLICATE_CANDIDATE_SKU`: duplicates=`['sku_oolong_500']` |
| `R2-C04-05` | 排序正确但展示分数与顺序自相矛盾（第 1 名 `18` 分 < 第 2 名 `96` 分） | **FAIL (拒绝)** | `C04_SCORE_ORDER_CONTRADICTION` |
| `R2-C04-06` | 低价权重仅交换前 2 项，后 2 项倒置（`¥22.50` 在 `¥18.90` 前） | **FAIL (拒绝)** | `C04_LOW_PRICE_DOMINANCE_VIOLATED` |
| `R2-C04-07` | 伪权重响应（分数微动但榜首永远静态不变） | **FAIL (拒绝)** | `C04_HIGH_PROTEIN_DOMINANCE_VIOLATED` |
| `R2-C04-08` | **正文顺序欺骗**：正文段落按正确顺序写出 4 商品，但实际 `<table>` 榜单为错误倒序 | **FAIL (拒绝)** | `C04_LOW_PRICE_DOMINANCE_VIOLATED`（证明 Oracle 仅查结构化榜单而非正文 `txt.find`） |
| **`POS-04`（正向对照）** | 结构化 `<table>` 完整展示 4/4 SKU、`per_package` 蛋白口径明确、4 步权重单调与逆向恢复均正确 | **PASS (放行)** | 结构化榜单全项核验通过 |

---

## 3. 缓存内容摘要与篡改拒绝测试结果（`R2-03`，`15 / 15 PASS`）

`results/v3/pipeline_cache_tests_v3.json` 证实 8 项 R1 原始隔离测试 + 7 项 R2 新增篡改与 Manifest 完整性测试全部通过：
- **`R2-CACHE-01`（改 `llm.fullText` 但保留旧 `rawResponseSha256`）**：立即拒绝并抛出 `ValueError: INTEGRITY_MISMATCH: stored rawResponseSha256 != recomputed fullText sha256`。
- **`R2-CACHE-02`（调换两个 `uiFrames` 顺序）**：立即抛出 `INTEGRITY_MISMATCH`（且即使移除 `chunkStreamSha256` 字段，重算出的 `rawChunksHash` 仍发生变化并触发 Manifest 不匹配）。
- **`R2-CACHE-03`（删除一个 `uiFrames` 分片）**：立即抛出 `INTEGRITY_MISMATCH`（有/无标签双路径均拒绝）。
- **`R2-CACHE-04`（篡改 `replay_traces.jsonl` 内数字）**：Stage 3 立即抛出 `INTEGRITY_MISMATCH (EVALUATE_MANIFEST_MISMATCH): replayTracesSha256`。
- **`R2-CACHE-05`（修改采样配置 `--max-tokens 1400 -> 3000`）**：Stage 3 立即抛出 `INTEGRITY_MISMATCH (EVALUATE_MANIFEST_MISMATCH): samplingConfig`。
- **`R2-CACHE-06`（删除 `manifest.json` 执行 `--stage evaluate`）**：立即抛出 `FileNotFoundError: MISSING_MANIFEST`。
- **`R2-CACHE-07`（保持捕获/夹具/配置/轨迹完好，仅合法升级 Oracle）**：Stage 3 零 API 调用 cleanly 执行新 Oracle 并生成新判分。

---

## 4. `F02` / `F03` 四层能力归因实测结果（`R2-04`）

| 能力归因层级 | `F02` 断线重连与历史回放 | `F03` 重复事件 / 乱序事件 / 慢消费者背压 | 是否计入基线通过率 |
| :--- | :--- | :--- | :---: |
| **`FORMAL_PRODUCT_PATH`** | **A**：`IntelligentUiBlock.vue` 无 SSE 客户端与断线恢复；**B/C**：`Guide.vue:1485-1540` + `guide-conversation.js:519-560` (`recoverAfterDisconnect`) 仅轮询 `/turn/status` 并 `loadSnapshot` 覆盖重载，无 `/api/v1/ai/stream` `Last-Event-ID` 增量回放（`realtime-client.ts` 仅用于通知/订单） | **A/B/C**：`Guide.vue` / `api.js` / `IntelligentUiBlock.vue` / `OpenUiHost.vue` 均无序列号去重、无乱序重排缓冲、无有界消费者背压队列 | **否（三基线均 `NOT_IMPLEMENTED`）** |
| **`BASELINE_RUNTIME`（原始未清洗事件直喂）** | 三基线浏览器运行时均无断线重连与事件游标去重接口 | **A**（直喂 `pushBaselineAChunk`）：`ITEM_2` 重复渲染 `2` 次且 `ITEM_4` 出现在 `ITEM_3` 之前；**B/C**（直喂 `pushOpenUiFrame` `v1->v3->stale v2->dup v2`）：晚到旧帧 `v2` 直接覆盖 `v3` 导致 `SEQ_3` 丢失回滚 | **否（实证原始输入下发生状态损坏）** |
| **`REFERENCE_IMPLEMENTATION`** | 三基线均无参考实现 | **仅 Baseline A** `genui-engine/compiler/delta.ts` (`BlockDeltaAssembler`) 经真实 Node `.mts` 探针实测：`v2Duplicate="idempotent"`、`v4OutOfOrder="gap_missing_base"`、`v3LateDrain="applied" (drainedCount=1)`、`orderedInFinalProgram=true`——但 **`wiredIntoFormalProductPath=false`**（`IntelligentUiBlock.vue` 0 处引用）且 **`hasBoundedBackpressureQueue=false`** | **否（`creditedToBaselinePassRate=false`）** |
| **`TEST_HARNESS_LOGIC`** | 本地 HTTP `SseHandler` + 测试脚本注入 `fetch(Last-Event-ID)` 循环 | 测试脚本注入 `MAX_QUEUE=8` 生产者/消费者背压与 `reorderBuf` 循环 | **严禁计入（`creditedToBaselinePassRate=false`）** |

---

## 5. `R2-06` Baseline B `E01` 金额动画稳定性实证结论

通过 `oracle.wait_for_animation_settlement()` 对 `v3-live-1400tok` 中全部 3 次 Baseline B `E01`（`rep=1,2,3`，共 3 次初始渲染 + 9 次步进点击 = 12 次观测）进行纯 `rAF` 收敛追踪（`results/v3/animation_stability_audit.json`）：
- **根因坐实**：`baseline-b/frontend/src/genui/openui/campusMicroTools.ts:550-615` 的 `useSpringNumber(total, 26)` 在 `.is-flowing` 态下按帧渐进逼近目标值（阈值 `Math.abs(diff) < 0.008`），而 `[data-testid="iui-action-bar"]` 同步瞬时更新。
- **12/12 观测到过渡态中间值 -> 12/12 稳定后整数分完全吻合**：
  - `rep=1` 初始：`firstCaptured = ¥61.11`（`flowing=true`）-> 经 `18` 帧（`242.6ms`）序列 `[6111, 6170, 6209, ..., 6279, 6280]` -> **`finalSettled = ¥62.80` == 权威底栏 `¥62.80`**；
  - `rep=2` 初始：`firstCaptured = ¥80.02`（`flowing=true`）-> 经 `18` 帧（`244.5ms`）收敛至 **`¥81.70` == 权威底栏 `¥81.70`**；
  - `rep=3` 初始：`firstCaptured = ¥61.12`（`flowing=true`）-> 经 `18` 帧（`245.3ms`）收敛至 **`¥62.80` == 权威底栏 `¥62.80`**；
  - 9 次点击步进分离指标：**`Event-to-DOM = 41.9–46.4ms`**、**`Event-to-Paint = 67.6–72.4ms`**、**`Animation Settled = 324.1–329.6ms`**；稳定后行小计、页面商品合计、剩余预算、AA 人均与权威底栏全部整数分一致（**`confirmedProductMathDefectAfterSettlement = false`**）。R1 看到的 `60.20/75.52/60.19` 确系点击后未待弹性动画收敛即抓取导致的中间帧现象，非业务算错。

---

## 6. v1 vs v2 vs v3 全量通过率变化与样本变动明细

| 实验套件与口径 | Baseline A (`e8d8f772`) | Baseline B (`780e390a`) | Baseline C (`db568d0a`) | 变化原因说明 |
| :--- | :---: | :---: | :---: | :--- |
| **L1 确定性 (30 题)：v2 -> v3** | `24/30` -> **`22/30`** (`notImpl=2`) | `15/30` -> **`13/30`** (`notImpl=2`) | `19/30` -> **`17/30`** (`notImpl=2`) | R2-04 剥离 `F02`/`F03` 宿主逻辑，全部诚实标为 `NOT_IMPLEMENTED`（各减 2）；`C04`（全 4 SKU）与 `E01`（整数分 SKU 绑定）统一接入 Oracle v3.0.0 |
| **L2 `1400tok` 72 条总 PASS：v1 -> v2 -> v3** | `7/24` -> `4/24` -> **`4/24`** (`NR=2`) | `3/24` -> `3/24` -> **`3/24`** (`NR=1`) | `14/24` -> `6/24` -> **`8/24`** (`NR=3`) | 详见下方全部 5 条 v2->v3 变动样本明细 |
| **L2 `1400tok` 严格交互率（仅 18 交互题）：v2 -> v3** | `1/18` -> **`1/18`** (`C04 rep=1`) | `3/18` -> **`3/18`** (`E01 3/3`) | `0/18` -> **`2/18`** (`E01 rep=1,2`) | Baseline C `E01 rep=1,2` 在 v2 因盲选首枚非 SKU `+` 按钮（人数步进器）误判失败；v3 按 SKU 行绑定精确定位 `sku_oolong_500`，实证 `qty 2->3->4->3`、其余 3 SKU 严格不变、权威底栏 `6280->6830->7380->6830c` 精确通过 |
| **L2 `3000tok` 敏感性 (`C01,E01,H03`)：v2 -> v3** | `1/3` -> **`1/3`** (`E01 PASS`) | `1/3` -> **`1/3`** (`E01 PASS`) | `0/3` -> **`0/3`** | 口径完全一致且截断率 A=`0/3` |
| **L3 历史 v2 兼容审计 (`9` 条) -> v3 实时补测 (`D01,E01` 6 条)** | v2 审计：`1 FAIL, 2 INSUF`<br/>v3 实时：`D01 PASS, E01 FAIL` | v2 审计：`2 FAIL, 1 INSUF`<br/>v3 实时：`D01 FAIL, E01 PASS` | v2 审计：`1 FAIL, 2 INSUF`<br/>v3 实时：`D01 PASS, E01 PASS` | 历史 v2 L3 原档完整保留，缺 v3 字段的 5 条诚实标 `INSUFFICIENT_TRACE`；v3 定向实时补测 6 条总花费 **`$0.118468`** |

**v2 -> v3 全量 72 条中状态发生变化的全部 5 条样本（`results/v3/r2_metrics_comparison.json`）**：
1. `[baseline-a][C04][rep=2]`：`FAIL -> NEEDS_REVIEW`（结构化榜单区域未定位，`C04_RANKING_REGION_NOT_LOCATED`）
2. `[baseline-b][C04][rep=1]`：`FAIL -> NEEDS_REVIEW`（结构化榜单区域未定位，`C04_RANKING_REGION_NOT_LOCATED`）
3. `[baseline-c][C04][rep=3]`：`FAIL -> NEEDS_REVIEW`（滑块标签仅 `['0 10', '0 10']` 无法消歧，`C04_SLIDER_SEMANTICS_AMBIGUOUS`）
4. `[baseline-c][E01][rep=1]`：`FAIL -> PASS`（v2 盲点页首非 SKU `+` 按钮导致底栏不动；v3 绑定 `sku_oolong_500` 行后实证 `qty 2->3->4->3`、其余 3 款 SKU 零变动、底栏 `6280->6830->7380->6830c`）
5. `[baseline-c][E01][rep=2]`：`FAIL -> PASS`（同上，精确绑定 `sku_oolong_500` 行并整数分全验通过）

---

## 7. R2 新增 API 费用与可独立重跑命令

- **本次 R2 新增付费 API 总支出**：**`$0.118468` USD**（仅 `verify_l3_realtime_stream.py --tasks D01,E01` 6 次真实 `gpt-4.1-2025-04-14` 实时流并发调用；全部 72+72+9 条 L2 重放与重评均复用已提交脱敏捕获，费用 **`$0.00`**）。
- **离线 `$0` 全量复现命令**：
```bash
python scripts/intelligent-ui-reconstruction/phase-00/verify_capability_matrix.py
python scripts/intelligent-ui-reconstruction/phase-00/test_oracle_negative.py
python scripts/intelligent-ui-reconstruction/phase-00/test_pipeline_cache_isolation.py
python scripts/intelligent-ui-reconstruction/phase-00/reproduce_sample67_isolated.py --timeout-sec 20
python scripts/intelligent-ui-reconstruction/phase-00/run_deterministic_benchmarks.py
python scripts/intelligent-ui-reconstruction/phase-00/run_live_model_benchmarks.py --stage replay --fresh --run-id v3-live-1400tok --capture-file scripts/intelligent-ui-reconstruction/phase-00/results/v2/raw_captures/v2_full_72_1400tok.jsonl --max-tokens 1400 --no-screenshots
python scripts/intelligent-ui-reconstruction/phase-00/run_live_model_benchmarks.py --stage evaluate --run-id v3-live-1400tok --capture-file scripts/intelligent-ui-reconstruction/phase-00/results/v2/raw_captures/v2_full_72_1400tok.jsonl --max-tokens 1400
python scripts/intelligent-ui-reconstruction/phase-00/verify_l3_realtime_stream.py --audit-v2-compat
python scripts/intelligent-ui-reconstruction/phase-00/aggregate_results.py
```
