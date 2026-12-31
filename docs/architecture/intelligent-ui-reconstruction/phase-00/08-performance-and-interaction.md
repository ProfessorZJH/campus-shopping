# 08 — 全链路性能指标（`T0`–`T12`）、渐进复杂度与交互延迟实测分析

> **原始指标数据源**：
> - `scripts/intelligent-ui-reconstruction/phase-00/results/p00_reproductions.json`（`1KB–256KB` 编译/解析/内存/网络字节放大实测）
> - `scripts/intelligent-ui-reconstruction/phase-00/results/deterministic_benchmarks.json`（浏览器渲染、DOM 节点数、帧间隔、长任务）
> - `scripts/intelligent-ui-reconstruction/phase-00/results/live_model_benchmarks.json`（真实 OpenAI `gpt-4.1` `T2/T3/T4/T10`、Token 与费用）（`[Cat-D]`）

---

## 1. `T0`–`T12` 测量点定义、时钟来源与可观测性边界（Section 12 全量对齐）

| 测量点 | 物理定义 | 时钟来源与同步方式 | Phase 00 实测状态与方法说明 |
| :---: | :--- | :--- | :--- |
| **`T0`** | 用户实际提交问题时刻 | 发起侧单调时钟起点 (`0.0 ms`) | 实验 B 以发起单轮生成基准点对齐 `t0 = time.perf_counter()` |
| **`T1`** | 服务端收到请求时刻 | 单机回环 / 进程内调用 | 实验 B 直连模型流与本地切分器（跳过外部公网网关抖动）；完整 Java->Python 网关开销在隔离压测外记为 `UNKNOWN` |
| **`T2`** | 模型 HTTP 请求发出时刻 | Python `time.perf_counter()` | 实测 `0.00 ~ 0.02 ms`（请求构造完成进入 `httpx.stream`） |
| **`T3`** | 模型首个有效 Token 到达（**TTFT**） | Python `time.perf_counter()` | **72 次真实 `gpt-4.1` 完整记录**：中位数 `1,888 ~ 1,974 ms` |
| **`T4`** | 首次识别出 UI 语法单元时刻 | Python `SingleStreamInterleavedSplitter` 单调偏移 | **实测记录**（`t4FirstSyntaxMs`）：首个 `ui_chunk` 产出的相对毫秒数（通常较 `T3` 晚 `250 ~ 650 ms`，受 `P00-02` 首行 `\n` 阻塞影响） |
| **`T5`** | 服务端首次有效编译结果时刻 | Node V8 `performance.now()` (`measure_js_parsers.mjs`) | Baseline A 首片 `1KB` 编译 `2.99 ~ 4.23 ms`；Baseline B/C 服务端无编译器（仅跑行正则守卫 `0.2 ~ 0.4 ms`/行） |
| **`T6`** | 客户端收到首个程序/界面帧时刻 | Chromium `performance.now()` | 本地回环 `< 1 ms` 注入 `window.__phase00` |
| **`T7`** | 浏览器首次实际可见 UI（**First Visible UI**） | Chromium `MutationObserver` (`height > 0`) + `rAF` | **实测记录**（误差 `0 ~ 16.7 ms` 1 帧近似）：确定性流下 Baseline A 中位 `~68 ms`（含 Worker QuickJS 执行），Baseline C 中位 `~21 ms` |
| **`T8`** | 首个符合需求的有效界面（**First Meaningful UI**） | Chromium `MutationObserver` + 非空控件/文本树核验 | **实测记录**：消除 `P00-03` `root = Col(` / `Col([])` 0px 假阳性后的真实非空界面时刻 |
| **`T9`** | 首个控件完成真实交互并产生正确因果变化（**First Interactive UI**） | Playwright 真实事件注入 -> DOM 依赖结果更新完成时刻 | 在确定性提前交互题（如 `C01`/`D01`/`H04`）实测：Baseline A `~364.7 ms` 可完成复杂多滑块比例重算；Baseline B/C 在 `H04` 流中因 `<button disabled>` **无法在流结束前完成按钮交互** |
| **`T10`** | 模型最后一个有效 Token 到达时刻 | Python `time.perf_counter()` | **72 次真实 `gpt-4.1` 完整记录**：中位数 Baseline B `4,991 ms`、Baseline C `6,398 ms`、Baseline A `7,148 ms` |
| **`T11`** | 浏览器最终渲染稳定时刻 | Chromium `finalizeStream` + `rAF` 稳定点 | **实测记录**（`totalStreamToStableMs`） |
| **`T12`** | 用户最后一次操作导致的界面更新完成（**Event-to-DOM / Event-to-Paint**） | Chromium `performance.now()` -> 下一帧 `rAF` | Baseline A Worker 往返 `~4 ~ 14 ms`；Baseline C 同步 React `store.set` `~2 ~ 9 ms` |

---

## 2. 三基线核心性能、质量与资源消耗对比总表

> **统计口径声明**：实验 A 为每基线 $N = 30$ 确定性任务；实验 B 为每基线 $N = 24$ 真实 `gpt-4.1-2025-04-14` 调用（8 题 × 3 轮轮换）。鉴于 $n=3$/题的小样本规模，严格报告**样本中位数（Median）与精确计数**，不宣称生产级 P95/P99。

| 指标维度 | Baseline A (`e8d8f772`, 旧自研引擎) | Baseline B (`780e390a`, 当前 `main`) | Baseline C (`db568d0a`, `PR #171`) |
| :--- | :---: | :---: | :---: |
| **确定性实验通过率 ($N=30$)** | **`24 / 30` (80.0%)** | `15 / 30` (50.0%) | `18 / 30` (60.0%) |
| **真实 `gpt-4.1` 双输入响应通过率 ($N=24$)** | `7 / 24` (29.2% — 10次撞1400 token截断) | `3 / 24` (12.5%) | **`14 / 24` (58.3%)** |
| **实模首次 / 最终编译通过率（有 UI 轮次）** | `100%` (`21/21`) / `90.5%` (`19/21`) | `100%` (`24/24`) / **`100%` (`24/24`)** | `100%` (`18/18`) / **`94.4%` (`17/18`)** |
| **实模真实交互因果成功率（有 UI 轮次）** | `57.1%` (`12/21`) | `62.5%` (`15/24`) | **`94.4%` (`17/18`)** |
| **流式提前交互并保持至 `done` 后成功率 (`D01–D03`, `H04`)** | **确定性 `4/4` (100%)** *(正式宿主未接队列有竞态风险)* | **`0 / 4` (0%)** (`done` 重挂载清零 + 流中禁用按钮) | **`0 / 4` (0%)** (`done` 重挂载清零 + 流中禁用按钮) |
| **简单查询无意义 UI 误触发率（实模 `A02+A04`, 6 次）** | `50.0%` (`3/6`) | **`100.0%` (`6/6`)** | **`0.0%` (`0/6`)** |
| **实模中位 TTFT (`T3`) / 中位总生成耗时 (`T10`)** | `1,973.7 ms` / `7,147.6 ms` | `1,888.1 ms` / **`4,991.4 ms`** | `1,954.3 ms` / `6,398.2 ms` |
| **确定性流浏览器 `First Visible UI (T7)` 中位数** | `69.8 ms`（含 QuickJS Worker 通信与沙箱求值） | `20.3 ms` *(注：确定性 `E01-E04` 2参数夹具触发 `6s` 权威底栏兜底；实模 6参数 `147.7 ms`)* | **`21.8 ms`**（`E01-E04` `18.5 ~ 26.6 ms`） |
| **平均单次调用输出 Token / 平均单次 API 成本** | `1,045 tokens` / `$0.0216` | **`649 tokens` / `$0.0168`** | `711 tokens` / `$0.0191` |
| **典型复杂界面 DOM 节点数 / 窄屏 `360×800` 横向溢出** | `30 ~ 83` 节点 / **`0 px`** | `20 ~ 49` 节点 / **`0 px`** | `25 ~ 109` 节点 / **`0 px`** |
| **主线程长任务（Long Tasks >50ms）与极端退化韧性** | JS 运行在 **Web Worker**，主线程零死锁；但服务端编译器 64KB 超 12s，且 Worker 超时后永久变僵尸 UI | 主线程求值；`CartBridgeContext` 滑块拖动触发全树重绘 | 修复滑块 60fps 局部重绘；**但无 `maxDepth` 与 Worker 隔离，实模 `E01 rep=3` 250 层 `Box([` 直接冻结主线程 >12 分钟！** |

---

## 3. 渐进复杂度与网络/内存放大实测剖析（`1KB` -> `256KB`）

对 `P00-04` 多档扩展实验数据的定量回归拟合表明：

1. **服务端编译/守卫 CPU 与内存复杂度**：
   - **Baseline A（活跃未闭合根 `<Stack>`）**：`1KB (11.98ms) -> 4KB (47.26ms) -> 16KB (511.93ms) -> 64KB (>12,119ms 中止，堆内存暴涨 +85.1 MB)`。规模每扩大 4 倍，耗时扩大 `3.9x -> 10.8x -> >23.7x`（逼近 $4^2 \sim 4^3$），实证证实 `scanner.ts:508–521` 按行从 0 重跑 `analyzeJsxFragment` 的 **$O(N^3)$ 超二次方退化**。
   - **Baseline B / C（Python 流式循环 + 前端 `@openuidev/lang-core`）**：在 `256KB` 档位下，Python 累计拼接 `286.6M` 字符（`1,679.31x` 放大，耗时 `1,288 ms`），前端 `lang-core` `sp.set()` 累计重扫 `91.5M` 字符（`423.14x` 放大，耗时 **`2,488 ms`**，单帧最高阻塞主线程 **`29.47 ms`**，直接跌破 60fps `16.7ms` 帧预算造成掉帧）。
2. **网络传输放大灾难（Baseline A 正式商城链路）**：
   - 在已闭合多块 `256KB` 基准中，虽然 `genui-engine` 产出的 `BlockDeltaUpdate` 累计仅 `2.02 MB`，但因 Python `agent_loop.py` 丢弃 `delta` 每帧重发完整 `ProgramUpdate`，累计线上传输体积高达 **`351.45 MB`（放大 `1,340 倍`）**！

---

## 4. 对目标架构的性能工程约束导出

由上述实测数据直接导出 Phase 01–03 的硬性性能验收阈值：
1. **编译器单分片常数级预算**：256B 分片单次推进耗时须 $< 1.5\text{ms}$，`256KB` 全流累计重扫放大率须 $\le 2.5\times$（从 `423x–1679x` 下降两个数量级以上）。
2. **线上传输零全量重发**：强制启用 `BlockPatchEnvelope` 增量补丁，严禁在 SSE `artifact_delta` 中重复携带历史已固化代码块或重复携带未变化的 `authority` 大字典。
3. **主线程绝对保护**：一切模型生成的动态计算与深层树构建必须在独立 Web Worker（配 `maxDepth <= 18`、`maxNodes <= 512` 与 `150ms` 中断）中完成，彻底杜绝 `[baseline-c][rep=3][E01]` 式的主线程卡死事故。
