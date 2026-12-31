# 18 — 独立审查整改 R1 逐项回应与 v1/v2 证据对照总账（`R1-01` – `R1-09`）

- **目标 PR**：`https://github.com/ProfessorZJH/campus-shopping/pull/172`（分支 `research/intelligent-ui-reconstruction-phase-00`）
- **外部独立审查基准 SHA**：`308166c000f4771641fb02492158382703b09f12`（审查裁决：`CHANGES_REQUESTED / PHASE_01_NOT_APPROVED`）
- **整改红线核验**：继续在 PR `#172` 原分支整改，零正式商城业务代码修改（`campus-shopping-*`、`ai-service/app/*`、`frontend/src/*`、`docker/mysql/*` 全部 `0` 改动），未合并 PR、未关闭 PR `#171`、未提前进入 Phase 01；原始 Phase 00 v1 全部结果完整保留于 `scripts/intelligent-ui-reconstruction/phase-00/results/v1/`，所有整改结果独立输出至 `scripts/intelligent-ui-reconstruction/phase-00/results/v2/`。

---

## 1. 外部审查问题逐项回应总表（`R1-01` – `R1-09`）

| 编号 | 级别 | 外部审查指出的核心缺陷 | R1 整改实施要点 | 验收状态与可复现证据 |
| :---: | :---: | :--- | :--- | :--- |
| **`R1-01`** | **P0** | 真实实验入口 `verify_live_output_in_browser()` 未接入严格语义 Oracle，导致外部构造的无关计数器反例（`0->1` 且第 2 次点击无效）在 `E01` 与 `H03` 上被误判为 `PASS` | 将 `oracle.py` 升级为统一严格行为 Oracle **v2.1.0**（独立参考算法 + 反静态预铺 + 变更行精确语义匹配 + `E01` SKU 行数量同步与强制逆向 + `C01` 锁开关与极限越界夹紧 + 不可定位记 `NEEDS_REVIEW` + 纯文本独立统计），直接接入 `run_live_model_benchmarks.py`、`live_stage_runner.py` 与 `run_deterministic_benchmarks.py`；将外部 `E01`/`H03` 反例（`EXT-01`/`EXT-02`）、独立反证 7 项实测攻击（`EXT-03`–`EXT-09`）及 14 类负向陷阱 + 2 正向对照全部纳入自动化回归 | **已修复并通过**：`test_oracle_negative.py` **`23/23` 负向陷阱拦截 + `2/2` 正向通过**（`results/v2/oracle_negative_tests_v2.json`）；v1 原 24 条 `PASS` 中有 **11 条被重新判为 `FAIL`/`NEEDS_REVIEW`** |
| **`R1-02`** | **P0** | `live_stage_runner.py:475-527` 在未进入浏览器的预检短路中硬编码输出 `MAIN_THREAD_FREEZE_UNBOUNDED_NESTING`、`>12m hang` 与 `pageErrorCount=1`，且将 `len(str)` 误标为 UTF-8 字节、将方括号差值误标为组件嵌套深度 | 彻底删除虚构状态生成；建立标准执行状态枚举（`PRECHECK_REJECTED`/`NOT_EXECUTED`/`BROWSER_TIMEOUT`/`BROWSER_CRASH`/`LONG_TASK_OBSERVED`/`RENDER_FAILURE`/`PAGE_ERROR`/`UNKNOWN`）；公开脱敏原始样本 `raw_captures/sample67_raw.json`，新增 `reproduce_sample67_isolated.py` 在独立 OS 进程 + `20s` 外部 watchdog 下完成 4 阶段（原料/流式守卫/终帧热修补/浏览器载荷）词法分析与 `67A/67B/67C/67D` 隔离复现；正式撤回 v1 无独立验证的 `>12m hang` 描述 | **已修复并复现**：`67C`（Node `@openuidev/lang-core`）解析 `rawUi` 仅 **`8.77 ms`**、`finalUi` 仅 **`1.43 ms`**；`67A/67B/67D` 独立 Chromium 全部在 `20s` 触及 OS watchdog **`BROWSER_TIMEOUT`**（`peakRss ~95 MB`），定位真实瓶颈在 Baseline C React 渲染器（`results/v2/sample67_reproduction.json`） |
| **`R1-03`** | **P0** | `live_stage_runner.py:169-202,438-445` 在 `replay` 阶段发现旧结果文件即跳过并复用旧判分，导致新评测器可能根本未运行 | 重构为严格解耦三阶段流水线 **`Capture -> Browser Replay -> Semantic Evaluation`**，支持 `--stage {capture,replay,evaluate,all}`、`--fresh`、`--resume`、`--run-id`、`--capture-file`、`--max-tokens`；每次运行输出独立目录与 15 字段 `manifest.json`（含 `oracleSha256`/`harnessSha256`/`runnerSha256`）；默认 `replay` 必重跑浏览器并自动清除过期判分、`--stage evaluate` 强制校验 `fixtureHash`/`taskHash`/`promptHash`、`--resume` 强制哈希一致性校验；公开脱敏全部 72 条原始流（`v2_full_72_1400tok.jsonl`）、60 条 v1 恢复缓存+12 条 `UNREPRODUCIBLE` 墓碑（`v1_recovered_60.jsonl`）及 9 条 3000-Token 敏感性原始流（`v2_sensitivity_3000tok.jsonl`） | **已修复并通过**：`test_pipeline_cache_isolation.py` **`8/8` 全绿**（含 Oracle 源码哈希变动失效、Fixture 改动令 `--stage evaluate` 失败、独立 `replay` 清理过期判分与 `0` 付费 API 调用，`results/v2/pipeline_cache_tests.json`） |
| **`R1-04`** | **P1** | 30 题确定性语义偏差：`C01` 仅 1 滑块、`F02` 仅重发字符串、`F03` 用静态 `OK-42`、`E02/E03` 缺真实后端交易拒绝、`D01` 仅用 `simulateGuideDoneRemount: true` 模拟、`B01` 混为一谈 | `C01` 重建为真三滑块 + 锁定 + 零权重 + `S2=53, S1->200 => (147,53,0)` 越界夹紧反例；`F02` 建真本地 HTTP SSE 断线/`Last-Event-ID`/重叠序号幂等实验；`F03` 建长载荷+4 重复+3 乱序+慢消费者+队列上限 8 背压实验（零 `OK-42`）；`E02/E03` 严格分层为 L1 组件级 vs L4 隔离库真 Spring Boot + MySQL 8.0 交易；新增 `verify_formal_guide_d01.py` 在**未修改正式 `Guide.vue` (`/#/ai`)** 上实测全部 9 项生命周期字段；`B01` 建立精确 6 桶统计 | **已修复并实测**：L1 `deterministic_benchmarks_v2.json`（`A:24/30`, `B:15/30`, `C:19/30`）；未修改正式 `Guide.vue` B/C 均实证 **`REPRODUCED_STATE_WIPED_ON_DONE_REMOUNT`**（`mounts=2, unmounts=1`, `165->100`）；L4 隔离 MySQL+Java **`E02=422/I0001`**, **`E03 stale=409/C0002 -> reconfirm=200/0000 (dbCartQty=2)`** |
| **`R1-05`** | **P1** | v1 汇总混淆纯文本与双输入交互成功率、硬编码 `UNSUPPORTED`、未解释 `B01` 9/9 `leakedSecondFenceToTail=false`、固定 1400 Token 偏置未做敏感性对照 | 完整核验并确认外部审查者对 v1 JSONL 的重统计完全准确；输出全部 **14 项分口径指标**（明确分子/分母/排除条件）；撤除硬编码 `UNSUPPORTED`，按 4 类能力归因分类；补齐 `B01` 6 桶解释；在 `max_tokens=3000` 预算下对 `C01, E01, H03`（× A/B/C）执行同模型真实敏感性实验 | **已修复并重算**：`v2-live-1400tok` 下 Baseline C 纯文本 `6/6` 但**严格语义交互 `0/18`**；提高至 `3000` Token 后 Baseline A 截断率由 `3/3` 降至 **`0/3`**，`E01`（`2046` tok）严格 `PASS`（`1/3`），`C01`（`1235` tok）写出三滑块+锁开关但被 Oracle v2.1.0 诚实捕获极限锁夹紧破和（`sum=237`），Baseline C 仍 `0/3`（`results/v2/r1_metrics_comparison.json`） |
| **`R1-06`** | **P1** | 两阶段 `capture + replay` 解耦实验被混称为完整实时端到端用户链路 | 建立明确五层实验分级 **`L0`（静态与复杂度证明） / `L1`（确定性组件与运行时） / `L2`（实模浏览器回放） / `L3`（实模实时流并发操作） / `L4`（正式商城 Java/MySQL/正式页面）**；新增 `verify_l3_realtime_stream.py`（9 次实时流并发 `B01, D01, E01`）与 `verify_l4_e02_e03_transaction.py`（隔离 MySQL 8.0 + 未修改 `campus-shopping-app.jar`） | **已修复并实测**：L3 实时并发流 `D01` 证实流未结束前可真实拖拽（A `85` 帧 `PASS`、C 无重挂载夹具 `35` 帧 `PASS`），L4 隔离库证实正式后端 `E02`/`E03` 交易拒绝与重确认（`results/v2/l3_realtime_streaming.json`, `results/v2/l4_java_mysql_e02_e03.json`） |
| **`R1-07`** | **P1** | 90 条确定性主结果仅 1 条非空 `firstInteractiveUiMs`、耗时含固定 `120ms` sleep、`O(N³)` 仅靠耗时倍率断言、`351MB` 混淆序列化大小与网络传输字节 | 重构 `First Interactive UI` 与 `Event-to-Paint` 为从真实操作事件起点到依赖节点精确变化 + 下一 `rAF` 时刻（零固定 `120ms` 延迟注入），不可测字段统一标 `UNKNOWN`；在 `measure_js_parsers.mjs` 中补齐 `scanner.ts:498-509` 循环结构推导与精确字符访问计数（`exactScannerCharVisits` 对数斜率 `2.899` 证明 $\Theta(N^3/(B \cdot c))$）；明确区分 `HARNESS_12S_SAFETY_ABORT` 与浏览器冻结；新增本地回环 HTTP/TCP 真实字节测量，将 `351.45 MB` 明确定性为进程内累计序列化 JSON 体积 | **已修复并实测**：`firstInteractiveMeasuredCount` 由 `1/90` 提升至 **`24/24`（A）、`18/24`（B）、`22/24`（C）**；`1KB/4KB/16KB` 实测回环 TCP 字节与操作数斜率完整入库（`results/v2/p00_reproductions_v2.json`） |
| **`R1-08`** | **P0** | 未经授权将 13 阶段架构治理路线压缩为 6 阶段、计划在 Phase 05 切流/淘汰 OpenUI、且 `IUI-ARCH-016` 过早标为 `VERIFIED` | 全量恢复原定 **13 阶段正式治理路线（`Phase 00` – `Phase 12`）**；禁止在 Phase 05 切流或提前删除 OpenUI/React 兼容路径（须至 Phase 12 综合独立验收通过并获批准）；将 `IUI-ARCH-016` 降级为 `PARTIAL` 并逐条重审全部 16 项能力 ID；在 `verify_capability_matrix.py` 中增加 13 阶段自动化强制门禁 | **已修复并通过门禁**：`verify_capability_matrix.py` 通过（校验 16 项能力 ID、精确 13 阶段路线、禁 Phase 05 切流、禁 `IUI-ARCH-016 == VERIFIED`） |
| **`R1-09`** | **P1** | 需完整归档 v1 结果、独立输出 v2 目录、披露全部判分差异与撤回结论，并完成 7 项独立反证攻击验证 | 原始 v1 10 个文件原封归档至 `results/v1/`；v2 全部结果落盘于 `results/v2/`；输出本报告（10 项全齐）并更新全部受影响 Phase 00 报告；指派独立反证 Subagent 针对 R1-09 规定的 7 项攻击向量逐一实战攻击并将结论记入 `15-independent-review.md` 与本文第 11 节 | **已修复并完成独立反证**（详见第 11 节与 `15-independent-review.md`） |

---

## 2. 整改修改文件与测试映射清单

### 2.1 新增与修改的实验代码（全部位于 `scripts/intelligent-ui-reconstruction/phase-00/`）
- **Oracle 与负向回归（`R1-01`）**：`oracle.py`（v2.1.0 统一语义引擎与独立参考算法）、`test_oracle_negative.py`（23 负向陷阱含 `EXT-01..09` + 2 正向对照）、`run_live_model_benchmarks.py`（`verify_live_output_in_browser` 全面接入严格语义 Oracle）。
- **样本 #67 隔离复现（`R1-02`）**：`reproduce_sample67_isolated.py`（4 阶段词法统计 + 独立子进程 + 外部 `20s` OS watchdog + `67A/B/C/D` 隔离实验）。
- **三阶段流水线与缓存隔离（`R1-03` & `R1-05`）**：`live_stage_runner.py`（`Capture -> Replay -> Evaluate`、15 字段 Manifest 含代码文件 SHA-256、14 项指标计算器、B01 6 桶统计器）、`test_pipeline_cache_isolation.py`（8 项缓存与哈希隔离自动化测试）。
- **30 题确定性、性能与复杂度证明（`R1-04` & `R1-07`）**：`run_deterministic_benchmarks.py`（真三滑块 `C01`、真 HTTP SSE `F02`、背压队列 `F03`、零 sleep `First Interactive` / `Event-to-Paint`）、`measure_js_parsers.mjs` & `reproduce_p00_issues.py`（精确字符访问 op-count 对数斜率 + 回环 HTTP/TCP 实测字节）。
- **L3 实时并发流与 L4 正式页面/真库交易（`R1-04` & `R1-06`）**：`verify_formal_guide_d01.py`（未修改正式 `Guide.vue` 9 字段生命周期实测）、`verify_l3_realtime_stream.py`（9 次实时流并发交互）、`verify_l4_e02_e03_transaction.py`（隔离 MySQL 8.0 + 未修改 `campus-shopping-app.jar` 真实 `E02`/`E03` 交易验证）。
- **治理门禁与汇总卫生（`R1-08` & `R1-09`）**：`verify_capability_matrix.py`（强制 13 阶段 + 禁 Phase 05 切流 + 禁 `IUI-ARCH-016 == VERIFIED`）、`aggregate_results.py`（生成 `results/v2/r1_metrics_comparison.json` 与 `phase00_master_summary_v2.json` 并扫描绝对路径/密钥/虚构遥测）。

### 2.2 同步修正的治理契约与 Phase 00 文档
- 长期共享治理：`ARCHITECTURE-CHARTER.md`、`CAPABILITY-MATRIX.json`、`CAPABILITY-MATRIX.md`、`REVIEW-CHECKLIST.md`、`PR-ACCEPTANCE-TEMPLATE.md`。
- Phase 00 报告：`00-executive-summary.md`、`03-repository-evolution.md`、`04-legacy-engine-asset-audit.md`、`06-reproduction-results.md`、`07-three-baseline-experiments.md`、`08-performance-and-interaction.md`、`09-visual-evidence.md`、`10-architecture-gap-matrix.md`、`11-target-architecture-adr.md`、`12-reuse-rebuild-retire.md`、`13-risk-register.md`、`14-phase-roadmap.md`、`15-independent-review.md`、`16-known-limitations.md`、`17-phase-01-entry-criteria.md`、`18-r1-review-response.md`（新增）、`phase-00/README.md`、`scripts/intelligent-ui-reconstruction/phase-00/README.md`。

---

## 3. 原始失败复现摘要（R1-01 / R1-02 / R1-03 / R1-04）

1. **外部 `E01` / `H03` 无关计数器反例复现（`R1-01`）**：在修复前的 v1 `verify_live_output_in_browser()` 中，仅因页面出现按钮且首次点击使无关文字 `0 -> 1`，便对 `E01` 与 `H03` 给出 `PASS`。修复后将该完全相同的伪页面包裹在 `[data-testid="openui-renderer"]` 内直接送入真实入口 `verify_live_output_in_browser()`，确认 `painted=True` 后严格在语义层拦截：`EXT-01 (E01)` 返回 `FAIL`（`IRRELEVANT_CONTROL_REJECTED`），`EXT-02 (H03)` 返回 `FAIL`（`H03_MISSING_PROMO_SEMANTICS`）。
2. **第 67 条样本伪造字段与真实隔离复现（`R1-02`）**：原 v1 `live_stage_runner.py` 命中 `len(raw_ui) > 30000` 短路后直接写入未进入浏览器的 `pageErrorCount=1`、`firstCompileOk=true` 与 `>12m hang`。经提取原始捕获 `sample67_raw.json` 并运行 `reproduce_sample67_isolated.py`，实测四阶段数据为：
   - `Stage 1` 原始模型输出：`64,746` 字符 / `64,883` UTF-8 字节 / `62,833` 空格 / 词法真实组件嵌套深度 **`250`**（`Col -> Box × 250`），`completionTokens = 1400`（`finishReason = length`）；
   - `Stage 2` Python 流式守卫输出 `rawUi`：`64,669` 字符 / `64,734` UTF-8 字节（证明 v1 把字符数误标为字节数）/ 未闭合深度 `250`；
   - `Stage 3` Python 终帧热修补输出 `finalUi`：`2,379` 字符 / `2,444` UTF-8 字节 / 真实组件嵌套深度仍为 `250`（未闭合数归 `0`）；
   - **独立隔离对照结果**：`67C`（纯 Node `@openuidev/lang-core` 解析）`rawUi` 仅耗时 **`8.77 ms` (`ok=True`)**，`finalUi` 仅耗时 **`1.43 ms` (`ok=True`)**；但独立 Chromium 子进程中 **`67A`（流式+热修补）`20,243.63 ms`、`67B`（仅未闭合 `rawUi`）`20,383.88 ms`、`67D`（仅 250 层热修补 `finalUi`）`20,313.85 ms` 全部触发 `20s` OS watchdog `BROWSER_TIMEOUT`（峰值进程树 RSS `94.38–96.03 MB`）**。由此精准证明瓶颈在 Baseline C 浏览器侧 React 渲染器（`@openuidev/react-lang` 挂载 250 层递归 `Box`），而非 `@openuidev/lang-core` 语法解析。
3. **旧判分缓存误复用复现（`R1-03`）**：原 `live_stage_runner.py` 存在输出文件时自动跳过执行；整改后通过 `test_pipeline_cache_isolation.py` 证明 **8 项**隔离属性（改动 Oracle 或 `oracleSha256` 必重算/失效、改动 Fixture 令 `--resume` 与 `--stage evaluate` 均失败、默认 `replay` 自动清除过期判分、全新目录独立重放、缺失原流标 `UNREPRODUCIBLE`、重放期间 0 API 计费）。
4. **`C01` 预算越界反例与正式 `Guide.vue` `D01` 实测（`R1-04`）**：`NEG-09_budget_non_conservation_253` 复现并拦截 `S2=53, S1->200 => SUM=253` 违约；未修改正式 `Guide.vue` (`/#/ai`) 在 Baseline B 与 Baseline C 上均完整复现 `mounts=2, unmounts=1`、`165 -> 165(chunk2) -> 165(locked) -> 100(post-done)` 的真实页面重挂载失忆故障（附 4 张真实页面截图）。

---

## 4. 修复后各层级（L0–L4）实测运行结果总览

| 分层 | 代表实验与脚本 | 执行规模与范围 | 关键实测结果 | 证据文件 |
| :---: | :--- | :--- | :--- | :--- |
| **L0** | 源码循环复杂度证明 & 回环网络字节 (`reproduce_p00_issues.py` + `measure_js_parsers.mjs`) | `1KB..256KB` 五档 + 5 种分片 | Baseline A 未闭合根 `<Stack>` `exactScannerCharVisits` 斜率 `2.372 -> 2.899` 实证 $\Theta(N^3/(B \cdot c))$；`1KB/4KB/16KB` 实测回环 TCP 字节 `15.6KB / 109.7KB / 1.44MB` | `results/v2/p00_reproductions_v2.json` |
| **L1** | 严格 Oracle 负向回归 (`test_oracle_negative.py`) & 缓存隔离 (`test_pipeline_cache_isolation.py`) | **23 负向** + 2 正向；**8 缓存测试** | Oracle v2.1.0 **`23/23` 拒绝 + `2/2` 通过**；缓存隔离 **`8/8` 通过** | `results/v2/oracle_negative_tests_v2.json`<br/>`results/v2/pipeline_cache_tests.json` |
| **L1** | 30 题确定性浏览器基准 v2 (`run_deterministic_benchmarks.py`) | 30 题 × 3 基线 = **90 次** | **A: `24/30` (`24/24` 首次可交互实测)**；**B: `15/30` (`18/24` 实测，暴露 `D04` 重复 `skuId` React 死循环)**；**C: `19/30` (`22/24` 实测，`D04` 实测孤立状态 `PASS`)**；真三滑块 `C01`、真 SSE 断线 `F02`、背压 `F03` 全部实跑 | `results/v2/deterministic_benchmarks_v2.{json,csv}` |
| **L2** | 实模浏览器回放 v2 (`v2-live-1400tok` / `v2-v1cache-audit` / `v2-sensitivity-3000tok`) | 72 条 `1400tok` + 60+12 审计 + 9 条 `3000tok` + 样本 `#67` | `1400tok`: **A `4/24` (交互 `1/18`) · B `3/24` (交互 `3/18`) · C `6/24` (纯文本 `6/6`，交互 `0/18`!)**；`3000tok`: **A `1/3` (`E01 PASS`, `0/3` 截断, `C01` 严捕 `sum=237`) · B `1/3` · C `0/3`** | `results/v2/runs/*/`<br/>`results/v2/r1_metrics_comparison.json` |
| **L3** | 实模实时流式生成 + 浏览器并发操作 (`verify_l3_realtime_stream.py`) | `B01, D01, E01` × 3 基线 = **9 次实时流** (`$0.1778`) | 实时并发中 `D01` 滑块拖拽：A `85` 帧 `PASS`、C 无重挂载夹具 `35` 帧 `PASS`、B `FAIL`；`E01` B `24` 帧 `PASS`、A/C `FAIL`；`B01` 3/3 `FAIL`（单块提示） | `results/v2/l3_realtime_streaming.json` |
| **L4** | 未修改正式 `Guide.vue` 生命周期 (`verify_formal_guide_d01.py`) & 隔离库真 Java+MySQL 交易 (`verify_l4_e02_e03_transaction.py`) | 正式 `/#/ai` 页面 (B/C) + 隔离库 `campus_phase00_r1_l4` + `campus-shopping-app.jar` | 正式 `Guide.vue` B/C 均证实 `done` 重挂载清空 `165->100`；真 Maven 集成测试绿灯，`E02` 零库存 `HTTP 422 / I0001`（`trd_cart_item=0`），`E03` 改价旧报价 `HTTP 409 / C0002`（`trd_cart_item=0`）-> 重确认 `HTTP 200 / 0000`（`dbCartQty=2, status=CONFIRMED`） | `results/v2/formal_guide_d01.json`<br/>`results/v2/l4_java_mysql_e02_e03.json` |

---

## 5. 旧版（v1）与新版（v2）判分差异及 14 项分口径指标总表（`R1-05`）

### 5.1 外部审查者 v1 重统计核实确认
重新统计不可变归档 `results/v1/live_model_benchmarks.jsonl`，**100% 证实外部审查者的统计完全准确**：
- **Baseline A**：24 条，`PASS = 7`，`PASS && causalInteractionVerified = 4`（另 3 条为纯文本 `A02`），`finishReason = length` 为 **`11`**（v1 文档此前少统计 1 条写作 10 条，现正式纠正为 **`11`**）；
- **Baseline B**：24 条，`PASS = 3`，`PASS && causalInteractionVerified = 3`，`finishReason = length` 为 `2`；
- **Baseline C**：24 条，`PASS = 14`，`PASS && causalInteractionVerified = 8`（另 6 条为纯文本 `A02/A04`），`finishReason = length` 为 `2`；
- **`B01` 9 条真实模型记录 `leakedSecondFenceToTail` 均为 `false`**：已核实原因——三基线系统提示词均要求模型仅输出单个 `:::iui ... :::end` 块，故真实 `gpt-4.1` 9/9 次都顺从地只输出了 1 个 UI 块（`modelEmittedOneUiBlock = 9/9`），没有机会触发切分器的第 2 块泄露；而当模型或确定性夹具真正输出 2 个 `:::iui` 块时（`P00-01`），切分器仍 100% 将第 2 块泄露到 `tail_md`。此前报告将两类失败笼统归为“多块泄露”属于归因不精确，现已由 6 桶统计彻底拆清。

### 5.2 `v2-live-1400tok`（完整 72 条，`max_tokens=1400`）全部 14 项 R1-05 分口径指标

| 序号 | R1-05 强制指标 | Baseline A (`e8d8f772`) | Baseline B (`780e390a`) | Baseline C (`db568d0a`) | 分母定义与排除条件 |
| :---: | :--- | :---: | :---: | :---: | :--- |
| **01** | 模型调用成功率 | `24/24` (`100.0%`) | `24/24` (`100.0%`) | `24/24` (`100.0%`) | 排除 `UNREPRODUCIBLE` 墓碑（`v2-v1cache-audit` 中每基线为 `20/20`） |
| **02** | Token 截断率 (`finishReason == length`) | **`11/24` (`45.83%`)** | `2/24` (`8.33%`) | `1/24` (`4.17%`) | 分母 = 成功 API 调用数 |
| **03** | 纯文本选择正确率 (`A02, A04`) | `3/6` (`50.0%`) | **`0/6` (`0.0%`)** | **`6/6` (`100.0%`)** | **仅统计纯文本题 (`A02, A04`)，严格禁止计入交互成功率** |
| **04** | UI 输出协议符合率 | `18/18` (`100.0%`) | `18/18` (`100.0%`) | `18/18` (`100.0%`) | 仅统计期望输出 UI 的 6 题（排除 `A02, A04`） |
| **05** | 首次编译成功率 | `18/18` (`100.0%`) | `18/18` (`100.0%`) | `17/18` (`94.44%`) | 仅 UI 已执行样本（排除 `PRECHECK_REJECTED`/`NOT_EXECUTED`；样本 `#67` 超时记 `null`） |
| **06** | 最终编译成功率 | `17/18` (`94.44%`) | `18/18` (`100.0%`) | `17/18` (`94.44%`) | 仅 UI 已执行样本（样本 `#67` `BROWSER_TIMEOUT` 记 `null` 不伪造 `False`） |
| **07** | 首次有效 UI 展示率 (`painted=True`) | `18/18` (`100.0%`) | `18/18` (`100.0%`) | `17/18` (`94.44%`) | 仅 UI 已执行样本，真实 Chromium 非空绘制 |
| **08** | **严格语义交互正确率（不含纯文本！）** | **`1/18` (`5.56%`)** | **`3/18` (`16.67%`)** | **`0/18` (`0.00%`)** | **仅交互 UI 题 (`B01, C01, C04, D01, E01, H03`)，彻底剔除 `A02/A04`；含参考算法与双输入校验** |
| **09** | 提前交互成功率 (`D01`, L2 夹具) | `0/3` (`0.0%`) | `0/3` (`0.0%`) | `3/3` (`100.0%`) | 仅 `D01` 流中能否执行编辑（L3 实时流与 L4 正式 `Guide.vue` 另行独立统计） |
| **10** | 操作状态保持率 (`D01`, L2 模拟重挂载) | `0/3` (`0.0%`) | `0/3` (`0.0%`) | `0/3` (`0.0%`) | 仅 `D01` 经重挂载后是否保住 `170`（L4 正式 `Guide.vue` 已独立复现 `0/2` 清零） |
| **11** | 完整业务任务成功率（**仅 L2 浏览器层**） | `0/6` (`0.0%`) | `3/6` (`50.0%`) | `0/6` (`0.0%`) | 仅 `E01, H03` L2 浏览器语义层（非 L4 Java/MySQL 交易落库） |
| **12** | `UNKNOWN / BLOCKED / NOT_RUN / UNREPRODUCIBLE` | `0 / 0 / 0 / 0` | `0 / 0 / 0 / 0` | `0 / 0 / 0 / 0` | 注：在纯 v1 缓存审计 `v2-v1cache-audit` 中每基线有 `4` 条 `UNREPRODUCIBLE`（共 12 条缺 `rep=1` 原始流） |
| **13** | 能力归因分布（零硬编码 `UNSUPPORTED`） | `supported:1, plain:6, impl_unavail:6, gen_fail:10, expr_not_found:1` | `supported:3, plain:6, impl_unavail:11, grammar_unexpr:3, gen_fail:1` | `plain:6, impl_unavail:6, grammar_unexpr:3, expr_not_found:2, gen_fail:6, runtime_fail:1` | `UNSUPPORTED` 计数为 `0`；严格区分实现缺失、语法不可表达、单次生成失败、尚未找到表达 |
| **14** | `NEEDS_REVIEW` 数量 | **`1`** (`C04 rep=3`) | `0` | **`2`** (`C04 rep=1,2`) | 动态组件未能可靠定位 >=2 命名商品项时拒绝盲目 `PASS` |
| **—** | **总 PASS（含纯文本，仅供参考）** | **`4 / 24`** (v1: `7/24`) | **`3 / 24`** (v1: `3/24`) | **`6 / 24`** (v1: `14/24`) | **严禁与第 08 项混用** |

### 5.3 `B01` 精确 6 桶分类统计（`v2-live-1400tok`，每基线 $n=3$）

| 基线 | 仅输出 1 块 | 输出 2 块但解析器丢弃 | 第 2 块被当正文展示 | 浏览器仅渲染 1 块 | 两块均渲染 | 两块均可操作 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Baseline A** | `3/3` | `0/3` | `0/3` | `3/3` | `0/3` | `0/3` |
| **Baseline B** | `3/3` | `0/3` | `0/3` | `3/3` | `0/3` | `0/3` |
| **Baseline C** | `3/3` | `0/3` | `0/3` | `3/3` | `0/3` | `0/3` |

### 5.4 Token 预算敏感性对照（`max_tokens = 1400` vs `3000`，同模型 `gpt-4.1-2025-04-14`，`rep=1`，Oracle v2.1.0 严格重审）

| 题目 | 基线 | `max_tokens = 1400`（状态 / `finishReason` / 输出 Token） | `max_tokens = 3000`（状态 / `finishReason` / 输出 Token） | 关键发现 |
| :---: | :---: | :--- | :--- | :--- |
| **`C01`** | **Baseline A** | `FAIL` (`length`, `1400` tok) | **`FAIL`** (`stop`, `1235` tok — `C01_LOCK_OR_CLAMP_VIOLATION`) | **放宽预算后消除了截断并写出真三滑块+锁开关（普通比例重算 `[110,42,48]` 守恒 200）；但 Oracle v2.1.0 执行锁定 `S2=42` + 极限推 `S1->190` 夹紧检验时实测 `[190,42,5], sum=237 != 200`（预期 `[158,42,0]`），诚实捕获模型越界夹紧算法缺陷！** |
| **`C01`** | **Baseline B** | `FAIL` (`stop`, `1234` tok) | `FAIL` (`stop`, `1355` tok) | 非 Token 问题，系 OpenUI 微工具语法不可表达（`0` 滑块） |
| **`C01`** | **Baseline C** | `FAIL` (`stop`, `1127` tok) | `FAIL` (`stop`, `1247` tok) | 非 Token 问题，系 OpenUI DSL 缺锁开关回调与 `Slider.onChange` |
| **`E01`** | **Baseline A** | `FAIL` (`length`, `1400` tok) | **`PASS`** (`stop`, `2046` tok) | **`1400` Token 人为截断了 MDX+JS 程序；给足 `3000` Token 后真实模型输出通过权威底栏 + SKU 行数量同步 + `-` 逆向恢复全项严格校验（`53.30->58.80->64.30->58.80`）！** |
| **`E01`** | **Baseline B** | `PASS` (`stop`, `743` tok) | `PASS` (`stop`, `659` tok) | 预制微工具模板紧凑且与权威底栏强绑定，两档均稳定通过 |
| **`E01`** | **Baseline C** | `FAIL` (`stop`, `681` tok — 权威底栏脱钩) | `FAIL` (`length`, **`3000` tok 仍截断!**) | 放大预算未能修复 `QtyStepper` 权威总价脱钩，且再次触发长输出截断 |
| **`H03`** | **Baseline A** | `FAIL` (`length`, `1400` tok) | `FAIL` (`stop`, `1680` tok) | 消除截断后完成编译，但初始输出未命中参考值 `220 / 212.5` |
| **`H03`** | **Baseline B** | `FAIL` (`stop`, `1055` tok) | `FAIL` (`stop`, `1209` tok) | 固定微工具不支持促销模拟器 |
| **`H03`** | **Baseline C** | `FAIL` (`stop`, `1167` tok) | `FAIL` (`stop`, `1129` tok) | 非截断问题，系单次生成缺少精确文具步进绑定与满减公式 |

---

## 6. 被重新判为 `FAIL` / `NEEDS_REVIEW` / `UNREPRODUCIBLE` 的全部原 v1 `PASS` 样本明细

在 v1 中被判为 `PASS` 的 **24 条记录**（A 7 条 + B 3 条 + C 14 条），经 v2 严格语义 Oracle 重审后：
- 在完整 72 条 `v2-live-1400tok` 中有 **11 条原 `PASS` 被降级（8 条 -> `FAIL`，3 条 -> `NEEDS_REVIEW`）**；
- 在纯 v1 缓存审计 `v2-v1cache-audit` 中另有 **3 条因缺少原始 `rep=1` 响应被诚实标为 `UNREPRODUCIBLE`**（共 14 条不再保留为无条件 `PASS`）。

| # | 基线 | 题号 | 轮次 | v1 原判定 (`causal`) | v2 完整 72 条判定 | v2 纯 v1 缓存审计判定 | 严格语义 Oracle 精确失败 / 复核原因 |
| :-: | :---: | :---: | :-: | :---: | :---: | :---: | :--- |
| 1 | `baseline-a` | `C04` | 2 | `PASS (True)` | **`FAIL`** | `FAIL` | `RANKING_DID_NOT_INVERT_OR_REVERSE`: 两次反向权重调节后顺序始终停在 `['纯牛奶', '牛肉干']` |
| 2 | `baseline-a` | `C04` | 3 | `PASS (True)` | **`NEEDS_REVIEW`** | `NEEDS_REVIEW` | 仅可靠定位到 1 个命名目录商品 `['牛肉干']`（要求 `>=2` 项），拒绝误判 `PASS` |
| 3 | `baseline-a` | `H03` | 3 | `PASS (True)` | **`FAIL`** | `FAIL` | `H03_PROMO_CLIFF_MISMATCH`: 命中 `S=275 (245/233.75)`，但未命中 `S=300` 满 300 减 65 悬崖（应出 `235/255`） |
| 4 | `baseline-c` | `C04` | 1 | `PASS (True)` | **`NEEDS_REVIEW`** | `NEEDS_REVIEW` | DOM 顺序中可靠匹配到 `0` 个命名目录商品（拒绝因数字变动就给 `PASS`） |
| 5 | `baseline-c` | `C04` | 2 | `PASS (True)` | **`NEEDS_REVIEW`** | `NEEDS_REVIEW` | DOM 顺序中仅匹配到 1 个命名商品 `['牛肉干']`（不足 `>=2` 项） |
| 6 | `baseline-c` | `C04` | 3 | `PASS (True)` | **`FAIL`** | `FAIL` | `RANKING_DID_NOT_INVERT_OR_REVERSE`: 顺序始终锁死 `['牛肉干', '纯牛奶']` 未反转 |
| 7 | `baseline-c` | `E01` | 1 | `PASS (True)` | **`FAIL`** | `FAIL` | `AUTHORITATIVE_TOTAL_DELTA_MISMATCH`: 点击 `+` 两次但权威底栏始终卡在 `62.8 -> 62.8 -> 62.8`（与加购单价完全脱钩！） |
| 8 | `baseline-c` | `E01` | 2 | `PASS (True)` | **`FAIL`** | `FAIL` | `AUTHORITATIVE_TOTAL_DELTA_MISMATCH`: 权威底栏同样卡在 `62.8 -> 62.8 -> 62.8`，证实 PR `#171` 原子 `QtyStepper` 与权威确认栏脱钩 |
| 9 | `baseline-c` | `H03` | 1 | `PASS (True)` | **`FAIL`** | `FAIL` | `H03_MISSING_PROMO_SEMANTICS`: 缺少初始 `220 / 212.5` 参考结果且无有效文具步进控件绑定 |
| 10 | `baseline-c` | `H03` | 2 | `PASS (True)` | **`FAIL`** | `FAIL` | `H03_MISSING_PROMO_SEMANTICS`: 仅含 `220`，缺少 `212.5` 85 折封顶计算与文具步进绑定 |
| 11 | `baseline-c` | `H03` | 3 | `PASS (True)` | **`FAIL`** | `FAIL` | `H03_MISSING_PROMO_SEMANTICS`: 缺少 `220 / 212.5` 与文具步进绑定 |
| 12 | `baseline-a` | `A02` | 1 | `PASS (False)` | `PASS` *(重采)* | **`UNREPRODUCIBLE`** | v1 原始响应缓存未保留 `rep=1 A02`（绝不凭旧判分恢复） |
| 13 | `baseline-c` | `A02` | 1 | `PASS (False)` | `PASS` *(重采)* | **`UNREPRODUCIBLE`** | v1 原始响应缓存未保留 `rep=1 A02` |
| 14 | `baseline-c` | `A04` | 1 | `PASS (False)` | `PASS` *(重采)* | **`UNREPRODUCIBLE`** | v1 原始响应缓存未保留 `rep=1 A04` |

---

## 7. 已正式撤回或修订的原始 v1 结论清单

| # | v1 原始表述 | 处置方式 | v2 修订后的精确结论 |
| :-: | :--- | :---: | :--- |
| 1 | 样本 `#67` “卡死 Chromium 主线程 `>12 分钟`”、“`pageErrorCount=1`”、“`64,669` 字节”、“`unclosedBrackets=250` 即嵌套深度” | **撤回并替换为隔离实测** | v1 `>12m` 仅属无时间戳日志的历史观察（标记 `HISTORICAL_OBSERVATION_PARTIAL_LOG_ONLY`），`pageErrorCount=1` 与 `firstCompileOk=true` 系预检虚构已清除；实测 `rawUi = 64,669 chars / 64,734 UTF-8 bytes`，词法嵌套深度 `250`；Node `@openuidev/lang-core` 解析仅 `8.77ms/1.43ms`，但独立 Chromium `67A/67B/67D` 均在 `20s` OS watchdog 触发 **`BROWSER_TIMEOUT`** |
| 2 | Baseline C 实模 “`14 / 24 (58.3%)` 双输入响应通过率” | **撤回并拆口径重算** | 该数字混淆了 `6/6` 纯文本题与宽松“文字变化即通过”逻辑；在严格语义 Oracle v2 下，Baseline C 在 `1400` Token 为 **纯文本 `6/6` + 严格语义交互 `0/18` (`2 NEEDS_REVIEW`)**，并暴露出 `E01` 原子 `QtyStepper` 与权威确认栏脱钩的真实缺陷 |
| 3 | Baseline A 实模 “`10` 次截断”、“能力差于 Baseline C” | **修订并补敏感性对照** | 实际 `finishReason=length` 为 **`11/24`**；将预算提高至 `3000` Token 后，Baseline A 截断率由 `3/3` 降至 `0/3`，`E01`（`2046` tok）通过严格语义校验（`1/3 PASS`），`C01`（`1235` tok）写出真三滑块+锁开关但被 Oracle v2.1.0 诚实捕获锁定越界破和 Bug（`sum=237`）；证明固定 `1400` Token 选择性惩罚了 MDX+JS，且不夸大 `C01` 单次模型输出通过夹紧 |
| 4 | “`B01` 第 2 个 UI 块在实模全部泄露至尾部文本” | **修订为 6 桶区分** | 实模 9/9 条 `B01` 因单块系统提示词仅输出了 1 个 `:::iui` 块（`leakedSecondFenceToTail = false`）；确定性双块输入 `P00-01` 仍 100% 证实切分器泄露第 2 块 |
| 5 | 仅凭单点耗时倍率断言 “`scanner.ts` 呈 $O(N^3)$” 与 “`351.45 MB` 线上传输” | **修订为数学证明 + 实测分层** | 已结合 `scanner.ts:498-509` 三重循环结构与 `exactScannerCharVisits` 对数斜率 `2.899` 证明 $\Theta(N^3/(B \cdot c))$（墙钟耗时斜率 `1.75`）；`64KB/256KB` 明确归类为 `HARNESS_12S_SAFETY_ABORT`；`351.45 MB` 明确标为进程内累计序列化 JSON 体积，另附 `1KB/4KB/16KB` 真实回环 TCP 字节测量 |
| 6 | 将 `simulateGuideDoneRemount: true` 与前端 L1 `E02/E03` 混同于正式商城端到端 | **撤回混称并分层实测** | 明确划分 L0–L4；已补跑未修改正式 `Guide.vue` (`/#/ai`) `D01` 实测（B/C 均证实 `165->100` 重挂载清零）及隔离 MySQL 8.0 + 未修改 `campus-shopping-app.jar` `E02`/`E03` 真交易测试 |
| 7 | 6 阶段压缩路线图 + “Phase 05 切流淘汰 OpenUI/React” + `IUI-ARCH-016 == VERIFIED` | **彻底撤回并恢复 13 阶段** | 全量恢复原定 `Phase 00` – `Phase 12` 13 阶段路线，严禁在 Phase 05 切流或删除 OpenUI/React，`IUI-ARCH-016` 降级为 **`PARTIAL`** |
| 8 | Baseline C 确定性 `D04` 判 `FAIL` | **诚实更正为 `PASS`** | 改为真实 DOM 检查后证实 Baseline C 两个 `QtyStepper` 绑定不同状态 `$qA=2, $qB=1` 互不串扰（`PASS`），确定性总分为 **`19/30`**；相反在 Baseline B 上真实复现了双同 `skuId` 点击触发 `DUPLICATE_SKUID_REACT_RENDER_LOOP_FREEZE` |

---

## 8. 新增与保留原始证据访问位置索引

- **原始 Phase 00 v1 不可变归档（10 文件）**：`scripts/intelligent-ui-reconstruction/phase-00/results/v1/`
- **脱敏原始模型捕获归档（4 文件，零密钥/零本机路径）**：
  - `scripts/intelligent-ui-reconstruction/phase-00/results/v2/raw_captures/v1_recovered_60.jsonl`（60 条原流 + 12 条 `UNREPRODUCIBLE` 墓碑）
  - `scripts/intelligent-ui-reconstruction/phase-00/results/v2/raw_captures/v2_full_72_1400tok.jsonl`（完整 72 条 `1400` Token 原始流）
  - `scripts/intelligent-ui-reconstruction/phase-00/results/v2/raw_captures/v2_sensitivity_3000tok.jsonl`（9 条 `3000` Token 敏感性原始流）
  - `scripts/intelligent-ui-reconstruction/phase-00/results/v2/raw_captures/sample67_raw.json`（样本 `#67` 完整原始模型输出与流式分片）
- **整改后独立实验产出目录（`results/v2/`）**：
  - `oracle_negative_tests_v2.json`、`pipeline_cache_tests.json`、`p00_reproductions_v2.json`
  - `deterministic_benchmarks_v2.json` & `.csv`、`sample67_reproduction.json`
  - `formal_guide_d01.json`、`l3_realtime_streaming.json`、`l4_java_mysql_e02_e03.json`
  - `runs/v2-v1cache-audit/`、`runs/v2-live-1400tok/`、`runs/v2-sensitivity-3000tok/`（各含 `manifest.json`, `replay_traces.jsonl`, `evaluations.jsonl`, `summary.json`, `summary.csv`）
  - `r1_metrics_comparison.json`、`phase00_master_summary_v2.json`
- **新增真实未修改正式 `Guide.vue` 页面截图（4 张，总截图 33 张）**：
  - `docs/architecture/intelligent-ui-reconstruction/phase-00/assets/screenshots/FORMAL_GUIDE_D01_baseline-{b,c}_{midstream_165,post_done}.png`

---

## 9. 可独立重跑的完整命令清单（离线重放 `$0` API 费用）

```bash
# 1. 校验 13 阶段架构治理与能力矩阵门禁
python scripts/intelligent-ui-reconstruction/phase-00/verify_capability_matrix.py

# 2. 运行统一严格语义 Oracle v2.1.0 23 负向陷阱（含外部与独立反证 EXT-01..09）+ 2 正向对照
python scripts/intelligent-ui-reconstruction/phase-00/test_oracle_negative.py

# 3. 运行三阶段流水线缓存与哈希隔离 8 项自动化测试（$0 API）
python scripts/intelligent-ui-reconstruction/phase-00/test_pipeline_cache_isolation.py

# 4. 运行样本 #67 独立子进程 + 20s OS Watchdog 隔离复现（$0 API）
python scripts/intelligent-ui-reconstruction/phase-00/reproduce_sample67_isolated.py --timeout-sec 20

# 5. 运行 P00-01..07（含 Theta(N^3) op-count 对数斜率与回环 TCP 实测字节）
python scripts/intelligent-ui-reconstruction/phase-00/reproduce_p00_issues.py

# 6. 运行 L1 30 题确定性浏览器套件 v2（真三滑块 C01 / 真 SSE F02 / 背压 F03）
python scripts/intelligent-ui-reconstruction/phase-00/run_deterministic_benchmarks.py

# 7. 运行 L2 离线浏览器回放 + 语义评估（从已提交脱敏原始捕获重跑，零付费 API 调用）
python scripts/intelligent-ui-reconstruction/phase-00/run_live_model_benchmarks.py --stage replay --run-id v2-live-1400tok --capture-file scripts/intelligent-ui-reconstruction/phase-00/results/v2/raw_captures/v2_full_72_1400tok.jsonl --fresh
python scripts/intelligent-ui-reconstruction/phase-00/run_live_model_benchmarks.py --stage evaluate --run-id v2-live-1400tok

# 8. 运行 L4 未修改正式 Guide.vue D01 生命周期测试（Baseline B & C）
python scripts/intelligent-ui-reconstruction/phase-00/verify_formal_guide_d01.py

# 9. 运行 L4 隔离 MySQL 8.0 + 未修改 Spring Boot JAR 真实 E02/E03 交易验证
python scripts/intelligent-ui-reconstruction/phase-00/verify_l4_e02_e03_transaction.py

# 10. （可选付费）运行 L3 实时流式并发操作验证（9 次 OpenAI API 调用，约 $0.18）
python scripts/intelligent-ui-reconstruction/phase-00/verify_l3_realtime_stream.py

# 11. 汇总全部 v2 指标对照并执行脱敏、无绝对路径、无虚构遥测与仓库发布门禁
python scripts/intelligent-ui-reconstruction/phase-00/aggregate_results.py
python -X utf8 scripts/verify-release.py
```

---

## 10. 仍然无法验证或留待后续阶段解决的事项

1. **v1 原始 12 条 `rep=1` 缓存永久缺失**：`A02, A04, B01, C01` 的 `rep=1`（× 3 基线 = 12 条）在 v1 首次运行中未落盘原始文本，在 `v2-v1cache-audit` 中永久标记为 `UNREPRODUCIBLE`；完整 72 条 `v2-live-1400tok` 采用了对这 12 条新采集的同模型同参数真实流与其余 60 条原流合并。
2. **Baseline A 在 L4 正式 `Guide.vue` 与 L4 后端链路中的不可适用性**：Baseline A (`e8d8f772`) 早于 Agent v5 SSE v3 (`artifact_delta`/`artifact_locked`) 与 `drf-sig-v3` 交易签名协议，因此正式 `Guide.vue` D01 与隔离库 L4 交易仅在 Baseline B/C 真实运行，Baseline A 诚实标注不可适用。
3. **小样本与高并发范围边界**：真实模型主实验单题 $n=3$、3000-Token 敏感性单题 $n=1$、L3 实时并发流每基线 3 题 $n=1$，均不构成生产级 P95/P99 吞吐承诺；多副本 Java + Redis + MySQL 并发压测与其余 6 套前端皮肤回归归属后续 `Phase 05`、`Phase 09` 与 `Phase 11`。
4. **OpenAI 内部闭源细节（`[UNKNOWN]`）**：官方未披露的内部编译器语言、客户端沙箱底层二进制与模型后训练数据分布继续保持 `[UNKNOWN]`，不作任何臆测。

---

## 11. 独立反证审查（R1-09 七项强制攻击向量实战记录）

- **Round 1 独立反证攻击**：由独立反证 Subagent 对 7 项攻击向量逐一实战，确认攻击 6（正式 `Guide.vue` 实测 vs 模拟重挂载区分）`ATTACK_BLOCKED`，同时真实击穿并捕获 5 项缺陷（P0：H03/D01 静态预铺 + 死控件误放行、Live C01 缺锁夹紧检验及 `3000tok C01` 报告过誉；P1：E01 数量卡死/缺逆向、缓存 `oracleSha256`/`fixtureHash` 边角、`replay_traces.jsonl#67` 残留与 `15-independent-review.md` 未同步）。
- **闭环修复与 Round 2 独立复验（`7 / 7 ATTACK_BLOCKED`）**：上述 5 项已全部按源码真值加固完毕（升级 `oracle.py` 至 v2.1.0 获 `23/23` 负向 + `2/2` 正向全过、`test_pipeline_cache_isolation.py` 扩至 `8/8`、全量离线重放清除 `trace#67` 残留、诚实更正 `3000tok C01` 为 `FAIL (sum=237)`、重拍三滑块截图并同步 `15-independent-review.md`）。独立反证 Subagent 在 Round 2 重新执行全部 Round 1 反例及 **8 项新增变种攻击（`R2-V1`–`R2-V8`）** 后确认 **`7 / 7` 攻击向量全部 `ATTACK_BLOCKED`**，独立终验建议状态为 **`READY_FOR_EXTERNAL_RE_REVIEW`**（逐项复验明细见 `[15-independent-review.md](15-independent-review.md)` 第 6 节）。
