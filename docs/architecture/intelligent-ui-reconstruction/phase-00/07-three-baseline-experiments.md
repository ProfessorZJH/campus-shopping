# 07 — 三套固定基线同条件对照实验报告（L1 确定性 / L2 实模回放 / L3 实时并发流 / L4 正式页面与真库交易）

> **R1 & R2 整改与机器可读原始数据说明**：
> - **原始 Phase 00 v1 预审结果完整归档（只读保留）**：`scripts/intelligent-ui-reconstruction/phase-00/results/v1/`
> - **R1 整改归档（只读保留）**：`scripts/intelligent-ui-reconstruction/phase-00/results/v2/`（含脱敏 `raw_captures/`、L0 `p00_reproductions_v2.json`、L4 `formal_guide_d01.json` 与 `l4_java_mysql_e02_e03.json`）
> - **R2 整改最新独立结果目录（v3 权威口径）**：`scripts/intelligent-ui-reconstruction/phase-00/results/v3/`
>   - L1 统一严格 Oracle **v3.0.0** **`45+5`** 自检（含 R2-01/R2-02 外部反例及独立反证加固回归）：`results/v3/oracle_negative_tests_v3.json`
>   - L1 三阶段内容摘要防篡改与缺失 Manifest 拦截 **15 项** 测试：`results/v3/pipeline_cache_tests_v3.json`
>   - L1 确定性浏览器 30 题 v3（90 次，含 `F02`/`F03` 四层归因 `NOT_IMPLEMENTED` 与全 4 SKU `C04`/整数分 `E01`）：`results/v3/deterministic_benchmarks_v3.{json,csv}`
>   - L2 实模浏览器回放三组运行与 v1/v2/v3 判分对照：`results/v3/runs/{v3-v1cache-audit,v3-live-1400tok,v3-sensitivity-3000tok}/` & `results/v3/r2_metrics_comparison.json`
>   - L2 Baseline B `E01` 动画稳定性审计（`R2-06`）：`results/v3/animation_stability_audit.json`
>   - L2 样本 `#67` 同步 `fsync` 分阶段检查点隔离复现（`R2-07`）：`results/v3/sample67_reproduction_v3.json`
>   - L3 历史 v2 兼容审计（`INSUFFICIENT_TRACE`）与 v3 定向实时流并发补测（`R2-05`）：`results/v3/l3_v2_compatibility_audit.json`、`results/v3/l3_realtime_streaming_v3.json`
>   - R1 & R2 逐项回应：`[18-r1-review-response.md](18-r1-review-response.md)` · `[19-r2-review-response.md](19-r2-review-response.md)`（`[Cat-D]`）

---

## 1. 统一严格语义 Oracle v2.1.0 与 23+2 负向回归验证（`R1-01`）

R1 整改已将统一严格行为 Oracle（`oracle.py` v2.1.0，经独立反证审查加固）**直接接入全部真实实验入口**（`run_deterministic_benchmarks.py`、`run_live_model_benchmarks.py -> verify_live_output_in_browser()`、`live_stage_runner.py`、`verify_l3_realtime_stream.py`），绝不允许任何入口仅凭“页面文字有变化”、“存在控件”、“零报错”、“静态预铺数字”或“输入框自身 value 变化”判定通过：
- 每道可操作任务绑定**独立参考算法**（如 `ref_c01_proportional_budget`、`ref_h03_promo_cliff`、`ref_e01_authoritative_price_deltas`），严禁调用被测实现自身输出作为答案；
- 强制双输入 + 逆向/边界操作 + 无关/锁定状态零污染校验；
- 无法可靠定位动态组件语义时诚实标记 **`NEEDS_REVIEW`**，绝不盲目 `PASS`；
- 纯文本题（`A02`, `A04`）独立统计，绝不计入交互成功率。

在真实 Headless Chromium 中执行 **`23` 项负向欺骗陷阱（含 9 项经真实 `verify_live_output_in_browser()` 入口回归的外部与独立反证攻击）+ `2` 项正向对照**（`python scripts/intelligent-ui-reconstruction/phase-00/test_oracle_negative.py`），**`25 / 25` 全部通过**：

| 用例 ID | 入口函数 | 欺骗陷阱 / 对照构造 | 实测结果 |
| :--- | :--- | :--- | :---: |
| **`EXT-01` / `EXT-02` (外部反例 E01/H03)** | **真实 `verify_live_output_in_browser`** | 外部审查者构造的无关计数器（`0->1` 且第 2 次点击无效，`painted=True`） | **严格拒绝 (`IRRELEVANT_CONTROL_REJECTED` / `H03_MISSING_PROMO_SEMANTICS`)** |
| **`EXT-03` (独立反证 A1-3 E01)** | **真实 `verify_live_output_in_browser`** | 权威底栏假加 `+5.50` 但点击 SKU 行数量永远卡死 `1` 且无 `-` 逆向按钮 | **严格拒绝 (`E01_TOTAL_CHANGED_BUT_SKU_QTY_STUCK`)** |
| **`EXT-04..06` (独立反证 A2-1/2/3 H03)** | **真实 `verify_live_output_in_browser`** | 静态预铺 `220/212.5/245/233.75/235/255` + 死 `+` 按钮 / 垃圾错值按钮 / 死滑块 | **3/3 严格拒绝 (`H03_STATIC_PRE_DUMP_REJECTED`)** |
| **`EXT-07` (独立反证 A2-4 D01)** | **真实 `verify_live_output_in_browser`** | 静态预铺 `"135元 / 165元 / 170元"` + 0 监听器死滑块 | **严格拒绝 (`D01_STATIC_PRE_DUMP_REJECTED`)** |
| **`EXT-08` / `EXT-09` (独立反证 A5-live-4/5 C01)** | **真实 `verify_live_output_in_browser`** | 3 滑块无锁非比例作弊 `[110,90,0]`；3 滑块破损锁在 `S1->200` 产出 `SUM=253` | **2/2 严格拒绝 (`C01_MISSING_LOCK_CONTROLS` / `C01_LOCK_OR_CLAMP_VIOLATION`)** |
| `NEG-01` | `evaluate_page_with_oracle` | 静态香蕉计数器（含按钮与预期初始价，点击零变化） | **拒绝 (`CAUSAL_OUTPUT_UNCHANGED`)** |
| `NEG-02` | `evaluate_page_with_oracle` | 第 1 次点击正常、第 2 次点击无响应 | **拒绝 (`SECOND_ACTION_NO_OP`)** |
| `NEG-03` | `evaluate_page_with_oracle` | 点击按钮修改了错误商品 | **拒绝 (`CAUSAL_OUTPUT_UNCHANGED`)** |
| `NEG-04` | `evaluate_page_with_oracle` | 仅改变滑块自身 `value`，依赖展示未变 | **拒绝 (`DEPENDENT_CALCULATION_DEAD`)** |
| `NEG-05` | `evaluate_page_with_oracle` | 比例分摊算法错误 | **拒绝 (`FORMULA_MISMATCH_INPUT_1`)** |
| `NEG-06` | `evaluate_page_with_oracle` | 单一输入硬编码凑对，第 2 次输入算错 | **拒绝 (`FORMULA_MISMATCH_INPUT_2`)** |
| `NEG-07` | `evaluate_page_with_oracle` | 总价正确但商品数量错误 | **拒绝 (`FORMULA_MISMATCH_INPUT_1`)** |
| `NEG-08` | `evaluate_page_with_oracle` | 锁定商品/滑块被其他操作静默修改 | **拒绝 (`UNRELATED_STATE_CORRUPTED`)** |
| `NEG-09` | `evaluate_page_with_oracle` | 预算不守恒（含已知反例 `S2=53, S1->200 => SUM=253`） | **拒绝 (`FORMULA_MISMATCH_INPUT_1`)** |
| `NEG-10` | `evaluate_page_with_oracle` | 满 300 减 65 阈值算错（输出 `270` 而非 `235`） | **拒绝 (`FORMULA_MISMATCH_INPUT_1`)** |
| `NEG-11` | `evaluate_page_with_oracle` | `S=100` 运费悬崖算错（漏加 6 元运费） | **拒绝 (`FORMULA_MISMATCH_INPUT_2`)** |
| `NEG-12` | `evaluate_page_with_oracle` | 静态输出提前打印全部预期数字欺骗关键词匹配 | **拒绝 (`STATIC_PRE_CONTAINS_ALL_EXPECTED_OUTPUTS`)** |
| `NEG-13` | `evaluate_page_with_oracle` | 流结束后重挂载覆盖用户输入状态 | **拒绝 (`POST_FINALIZE_STATE_OVERWRITTEN`)** |
| `NEG-14` | `evaluate_page_with_oracle` | 局部更新导致兄弟实例状态串用 | **拒绝 (`UNRELATED_STATE_CORRUPTED`)** |
| `POS-01` / `POS-02` | `evaluate_page_with_oracle` | 真隔离步进器；真三滑块锁定比例分配（含 `S2=53, S1->200 => (147,53,0)` 夹紧） | **`2 / 2` 精确放行 (`True`)** |

---

## 2. L1 确定性运行时与浏览器实验 v2（30 题 × 3 基线 = 90 次，`R1-04` & `R1-07`）

R1 全面修复了 30 题中的语义偏差与测量缺陷：
- **`C01` 真三滑块升级**：全部三基线均渲染真实 3 个 `<input type="range">` + 锁定开关，执行 5 步参考校验（`S1->110 => (110,53,37)`、锁 `S2=53` 后越界拖 `S1->200 => (147,53,0)` 夹紧防 `253`、零权重边界与逆向恢复）；Baseline A QuickJS 5/5 全部通过，Baseline B/C 诚实 `FAIL`。
- **`F02` 真 HTTP SSE 断线重连**：真实本地 SSE 服务器推送 `seq 1..4` -> 强断 TCP -> 携带 `Last-Event-ID: 4` 重连并注入重叠 `seq 3, 4` + 新帧 `seq 5..6`，校验序号连续、重叠幂等、用户状态不丢（A/B/C 均在传输层验证通过）。
- **`F03` 背压与有界队列**：长载荷 + 4 条非空重复 + 3 条乱序 + 慢消费者 + 有界队列上限 `cap=8` 背压回落（彻底删除静态 `"OK-42"`）。
- **边界诚实标注**：L1 中的 `E02`/`E03` 明确标注 `L1_COMPONENT_ONLY`（`backendTransactionVerified=False`，真后端见第 5 节 L4）；L1 中的 `D01`/`D03`/`H04` 明确标注 `HARNESS_SIMULATED_REMOUNT_INJECTION`（真正式 `Guide.vue` 页面见第 5 节 L4）。
- **真实首次可交互测量**：移除固定 `120ms` sleep 注入，从实际操作事件起点测量 `Event-to-DOM` 与 `Event-to-Paint`，`firstInteractiveMeasuredCount` 从 v1 的 `1/90` 提升至 **`24/24`（A）、`18/24`（B）、`22/24`（C）**。

| 任务分组 | 题目数 | Baseline A (`e8d8f772`) | Baseline B (`780e390a`, `main`) | Baseline C (`db568d0a`, `PR #171`) | R1 v2 关键新发现 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **A. 纯文本克制 (`A01–A04`)** | 4 | **4 / 4** | **4 / 4** | **4 / 4** | 确定性纯文本链路均通过 |
| **B. 多 UI 块 (`B01–B04`)** | 4 | `0 / 4` | `0 / 4` | `0 / 4` | Python 切分器 100% 单块锁死 |
| **C. 自主写程序 (`C01–C04`)** | 4 | **4 / 4** | `0 / 4` | **2 / 4** (`C02,C04`) | A 真三滑块 `C01` 通过含 `S2=53,S1->200` 夹紧；B/C `C01,C03` 失败 |
| **D. 提前交互与状态 (`D01–D04`)** | 4 | **4 / 4** | `0 / 4` | **`1 / 4` (`D04 PASS`)** | **真实 DOM 检查揭露两项重要事实**：Baseline B 双同 `skuId` 触发 **`DUPLICATE_SKUID_REACT_RENDER_LOOP_FREEZE`** 死循环；Baseline C 两个 `QtyStepper` 绑定 `$qA/$qB` 实测隔离（更正 v1 硬编码 FAIL 为 `PASS`） |
| **E. 业务组件层 (`E01–E04`, L1)** | 4 | **4 / 4** | **4 / 4** | **4 / 4** | 严格限于 `L1_COMPONENT_ONLY`；真实 Java+MySQL 交易拒单见第 5 节 L4 |
| **F. 故障与恢复 (`F01–F04`)** | 4 | **1 / 4** (`F01 PASS`, `F02/F03 NOT_IMPLEMENTED`, `F04 FAIL`) | **2 / 4** (`F01,F04 PASS`, `F02/F03 NOT_IMPLEMENTED`) | **2 / 4** (`F01,F04 PASS`, `F02/F03 NOT_IMPLEMENTED`) | **R2-04 诚实四层归因**：剥离测试宿主 SSE/队列逻辑（不再计入基线通过率）；原始乱序/重复事件直喂实证三基线运行时均损坏；Baseline A `BlockDeltaAssembler` 仅作为未接入 `REFERENCE_IMPLEMENTATION` 单独实测 |
| **H. 冻结盲测集 (`H01–H06`)** | 6 | **5 / 6** (`H02 FAIL`) | **3 / 6** | **4 / 6** | 盲测 SHA-256 100% 不可变核验 |
| **L1 端到端总计（v3 权威口径）** | **30** | **`22 / 30` (73.3%)**<br/>`fail=6, notImpl=2` | **`13 / 30` (43.3%)**<br/>`fail=15, notImpl=2` | **`17 / 30` (56.7%)**<br/>`fail=11, notImpl=2` | 较 v2（`24/15/19`）各诚实扣除 2 项宿主归因 `F02/F03`；`C04`（全 4 SKU）与 `E01`（整数分 SKU 绑定）全面对齐 Oracle v3.0.0 |

---

## 3. L2 真实 OpenAI `gpt-4.1` 三阶段流水线浏览器回放实验（`R1-02`, `R1-03`, `R1-05`）

### 3.1 三阶段解耦与零缓存误复用证明（`R1-03`）
`live_stage_runner.py` 重构为 **`Capture -> Browser Replay -> Semantic Evaluation`**，每次运行写入独立 `runs/<run-id>/manifest.json`（绑定 15 项一致性哈希含 `oracleSha256`/`harnessSha256`/`runnerSha256`），默认 `replay` 强制重跑浏览器并自动清理过期判分、`--stage evaluate` 强制校验 `fixtureHash`/`taskHash`/`promptHash` 一致性（绝不静默复用过期轨迹或旧判分）。`test_pipeline_cache_isolation.py` **`8 / 8` 全绿**。脱敏原始模型捕获完整提交至 `results/v2/raw_captures/`：
- `v1_recovered_60.jsonl`：60 条可恢复 v1 原流 + 12 条显式 `UNREPRODUCIBLE` 墓碑（对应 v1 缺失的 `rep=1 A02,A04,B01,C01`）；
- `v2_full_72_1400tok.jsonl`：完整 72 条 `max_tokens=1400` 原始流（复用 60 条原流 + 补采 12 条缺失 `rep=1` 原流，`$0.209`）；
- `v2_sensitivity_3000tok.jsonl`：9 条 `max_tokens=3000` 敏感性原始流（`C01, E01, H03` × A/B/C，`$0.2233`）。

### 3.2 `v2-live-1400tok`（72/72 完整运行）14 项 R1-05 分口径汇总表

> **核实外部审查者 v1 统计**：v1 JSONL 确为 A `PASS=7 (causal=4, length=11)`、B `PASS=3 (causal=3)`、C `PASS=14 (causal=8)`、且 `B01` 9/9 条 `leakedSecondFenceToTail=false`。以下为接入严格语义 Oracle v2.1.0 后的分口径实测结果（11 条原 v1 `PASS` 被重新判为 `FAIL`/`NEEDS_REVIEW`，明细见 `[18-r1-review-response.md](18-r1-review-response.md)` 第 6 节）：

| 核心指标（明确分子 / 分母与排除条件） | Baseline A (`e8d8f772`) | Baseline B (`780e390a`) | Baseline C (`db568d0a`) |
| :--- | :---: | :---: | :---: |
| **01. 模型调用成功率**（排除 `UNREPRODUCIBLE`） | `24/24 (100%)` | `24/24 (100%)` | `24/24 (100%)` |
| **02. Token 截断率 (`finishReason == length`)** | **`11/24 (45.83%)`** | `2/24 (8.33%)` | `1/24 (4.17%)` |
| **03. 纯文本选择正确率 (`A02, A04` 独立统计)** | `3/6 (50.0%)` | **`0/6 (0.0%)`** | **`6/6 (100.0%)`** |
| **04. UI 输出协议符合率（排除 `A02/A04`）** | `18/18 (100%)` | `18/18 (100%)` | `18/18 (100%)` |
| **05 / 06. 首次 / 最终编译成功率（已执行 UI 样本）** | `18/18` / `17/18` | `18/18` / `18/18` | `17/18` / `17/18` *(样本 `#67` 超时记 `null`)* |
| **07. 首次有效 UI 展示率 (`painted=True`)** | `18/18 (100%)` | `18/18 (100%)` | `17/18 (94.44%)` |
| **08. 严格语义交互正确率（仅 6 道交互题，Oracle v3.0.0！）** | **`1/18 (5.56%)`** (`C04 rep=1`) | **`3/18 (16.67%)`** (`E01 3/3`, 动画收敛整数分一致) | **`2/18 (11.11%)`** (`E01 rep=1,2` 按 SKU 行精确绑定通过; `3 NEEDS_REVIEW`) |
| **09 / 10. `D01` 提前交互 / 模拟重挂载后状态保持** | `0/3` / `0/3` | `0/3` / `0/3` | `3/3` / `0/3` |
| **11. 完整业务任务成功率（仅 L2 浏览器层 `E01, H03`）** | `0/6 (0.0%)` | `3/6 (50.0%)` | `2/6 (33.3%)` (`E01 rep=1,2 PASS`, `rep=3 #67 TIMEOUT`) |
| **12 / 14. `UNKNOWN/BLOCKED/NOT_RUN/UNREP/INSUF` · `NEEDS_REVIEW`** | `0/0/0/0/0` · **`2`** | `0/0/0/0/0` · **`1`** | `0/0/0/0/0` · **`3`** (`C04 rep=1,2,3`) |
| **B01 6 桶统计**（单块输出 / 解析丢弃 / 泄露正文 / 单块渲染 / 双块渲染 / 双块可操作） | `3 / 0 / 0 / 3 / 0 / 0` | `3 / 0 / 0 / 3 / 0 / 0` | `3 / 0 / 0 / 3 / 0 / 0` |

### 3.3 Token 预算敏感性对照（`1400` vs `3000` Token，`C01, E01, H03`，`rep=1`，Oracle v2.1.0 严格重审）
- **核心结论**：固定 `1400` Token 并非中立条件——它将 Baseline A 的 `C01, E01, H03` 全部截断（`finishReason=length`, `3/3`）。当输出预算放宽至合理值 **`3000` Token** 时：
  - **Baseline A** 截断率从 `100%` 降至 **`0%`**（`0/3` 截断），严格语义交互通过 **`1 / 3`**：其中 **`E01`（`2046` tok）完整通过权威价格双加购 + SKU 行数量同步 + `-` 逆向恢复校验（`53.30->58.80->64.30->58.80`, `PASS`）**；而 **`C01`（`1235` tok）虽成功写出三滑块 + 锁定开关且普通比例重算无误（`[110,42,48]`），但在 Oracle v2.1.0 严格执行锁定 `S2=42` + 极限推 `S1->190` 越界夹紧检查时暴露真实模型算法缺陷（实出 `[190, 42, 5], sum=237 != 200`，预期 `[158, 42, 0]`），被诚实判为 `FAIL (C01_LOCK_OR_CLAMP_VIOLATION)`**；`H03`（`1680` tok）未出现初始参考值 `220/212.5` 判 `FAIL`；
  - **Baseline B** 保持 **`1 / 3`**（仅 `E01` 通过权威底栏 + SKU 行数量同步 + `-` 逆向；`C01`/`H03` 受限于固定微工具）；
  - **Baseline C** 仍为 **`0 / 3`**（`C01` 缺锁开关与语法不可表达、`H03` 缺满减语义、`E01` 在 3000 Token 再次撞 `length` 截断且无合法 SKU 绑定）。

### 3.4 样本 `#67`（`[baseline-c][rep=3][E01]`）独立 OS Watchdog 分阶段检查点隔离复现（`R1-02` & `R2-07`）
已正式撤回 v1 中未经浏览器实测的 `>12m hang`、`pageErrorCount=1` 与误标字节数结论。经 `reproduce_sample67_isolated.py` v3（增加同步 `os.fsync()` 落盘的分阶段检查点）在独立子进程 + `20.0s` 外部 OS watchdog 下四阶段实测（`results/v3/sample67_reproduction_v3.json`）：
- `Stage 1` 原始模型输出：`64,746` 字符 / `64,883` UTF-8 字节 / `62,833` 空格 / 词法真实组件嵌套深度 **`250`**（`Col -> Box × 250`）；
- `Stage 2` 流式守卫输出 `rawUi`：`64,669` 字符 / **`64,734` UTF-8 字节** / 未闭合深度 `250`；
- `Stage 3` 终帧热修补输出 `finalUi`：`2,379` 字符 / `2,444` UTF-8 字节 / 真实组件嵌套深度仍为 `250`（未闭合数 `0`）；
- **R2-07 分阶段检查点与保守根因结论**：`67C`（纯 Node `@openuidev/lang-core`）解析 `rawUi` 仅 **`43.15 ms` (`ok=True`)**、`finalUi` 仅 **`7.76 ms` (`ok=True`)**；独立 Chromium 子进程中全部三组均完成 `01_browser_launched -> 02_page_loaded -> 03_host_ready -> 04_raw_payload_received` 并在载荷注入后触及 `20s` OS watchdog **`BROWSER_TIMEOUT`**：`67A`（`20,220.5ms`）停于 `05_parse_and_render_push_started_frame_14`，`67B`（`20,304.3ms`）完成 `08_finalize_completed` 后停于 `waiting_raf_paint`，`67D`（`20,448.4ms`）完成 `09_raf_paint_completed` 后停于 `collecting_metrics_call`。**保守表述**：现有证据证实瓶颈发生在 Baseline C 浏览器执行路径（载荷注入之后），而非独立 `lang-core` 语法解析；但浏览器内部 `@openuidev/react-lang` 协调、React Fiber 构建与 Chromium DOM/布局的具体耗时占比在不修改冻结 Baseline C 源码的前提下尚待独立 Profiler 定位。

---

## 4. L3 实模实时流式生成 + 浏览器并发操作实验（`R1-06`）

通过 `verify_l3_realtime_stream.py` 直接将 OpenAI `gpt-4.1-2025-04-14` 实时 SSE token 流边到达边推入 Chromium（零 capture/replay 解耦），覆盖 `B01, D01, E01` × 3 基线 = **9 次真实并发流（`$0.1778`）**：
- **`D01`（流式未结束前真实拖拽滑块）**：**Baseline A（`85` 帧，`t7=7,964ms` 后实时拖至 `170` 且流结束保持 `PASS`）** 与 **Baseline C（无重挂载夹具，`35` 帧，`t9=4,307.7ms < t10=5,833.2ms`，流结束保持 `PASS`）** 均实证流中途可并发操作；Baseline B 失败（`EARLY_STREAM_EDIT_LOST_POST_DONE`）。注：Baseline C 正式页面重挂载失忆由 L4 未修改 `Guide.vue` 独立复现。
- **`E01`（实时流宿舍购物）**：Baseline B `24` 帧 `PASS`（`62.80->68.30->73.80` 精确逆向联动）；Baseline C `46` 帧再次复现 `AUTHORITATIVE_TOTAL_DELTA_MISMATCH`（权威底栏卡死 `62.8`）；Baseline A 缺有效步进按钮 `FAIL`。
- **`B01`（多 UI 块实时流）**：三基线均 `FAIL`（`model_emitted_single_ui_block`）。

---

## 5. L4 正式商城未修改 `Guide.vue` 生命周期与隔离库真 Java + MySQL 8.0 交易实测（`R1-04`, `R1-06`）

1. **未修改正式 `Guide.vue` (`/#/ai`) `D01` 生命周期实测（`verify_formal_guide_d01.py`）**：
   - 在**未修改源码**的 Baseline B (`780e390a`) 与 Baseline C (`db568d0a`) 正式 SPA 导购页上通过 Playwright 路由至 `/#/ai` 并实时喂入 Agent v5 SSE v3 事件流，记录全部 9 项强制字段：
     - 首次生成挂载于 `.is-streaming-row`（`blk-iui-drf_formal_d01`，`mounts=1`）；
     - 用户流中拖拽滑块至 **`165`** -> 后续 `artifact_delta` 保持 `165` -> `artifact_locked` 保持 `165`；
     - `event: done` 到达后，`.is-streaming-row` 被正式卸载（`unmounts=1`）并新挂载持久化消息 `art-1`（`mounts=2`），**最终可见滑块与页面文案在 B/C 均实测回退为 `100`（`REPRODUCED_STATE_WIPED_ON_DONE_REMOUNT`）**。
   - Baseline A 早于 SSE v3 协议，诚实标注不适用 L4 正式 `Guide.vue` 路径。
2. **隔离 MySQL 8.0 + 未修改 Spring Boot `campus-shopping-app.jar` 真实 `E02` / `E03` 交易验证（`verify_l4_e02_e03_transaction.py`）**：
   - 真实执行仓库 Maven 交易/租约集成测试（`ProposalAndTurnLeaseHardeningTest`、`AgentV5EndToEndAndRedTeamTest`、`AgentToolGatewayAndTruthLockTest`，`exitCode=0`）；
   - 新建隔离数据库 `campus_phase00_r1_l4` 并通过正式 `scripts/migrate-database.py` 执行全量迁移，启动未修改 `campus-shopping-app.jar` 于 `127.0.0.1:18099`，通过真实 HTTP + HttpOnly Session + CSRF 链路验证：
     - **`E02` 库存归零后端拒单**：将锁定 SKU 库存改为 `0` 后提交确认，Java 真实返回 **`HTTP 422 / code=I0001`（`可售库存不足`）**，MySQL 实查 `trd_cart_item = 0`、`ai_proposal.status = 'PENDING'`；
     - **`E03` 改价旧报价拒单 -> 恢复历史 -> 重确认落库**：草稿锁定 `550c / quoteVersion=1` -> 商户改价为 `680c` 且升级 `cat_product.version=2, cat_sku.version=2` -> 恢复历史方案尝试提交旧报价 `prop_l4_e03_v1`，Java 真实返回 **`HTTP 409 / code=C0002`（`商品价格或版本已变化，请重新确认`）**，MySQL `trd_cart_item = 0` -> 用户重新确认更新报价 `prop_l4_e03_v2` (`680c / v2`)，Java 返回 **`HTTP 200 / code=0000`**，MySQL 实查 **`trd_cart_item.quantity = 2`、`ai_proposal.status = 'CONFIRMED'`**。验证结束后自动停机并 `DROP DATABASE campus_phase00_r1_l4`。
