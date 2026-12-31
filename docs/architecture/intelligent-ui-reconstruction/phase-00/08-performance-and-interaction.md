# 08 — 全链路性能指标（`T0`–`T12`）、渐进复杂度与交互延迟实测分析

> **原始指标数据源（R2 v3 最新权威口径，v1/v2 归档均完整保留）**：
> - `scripts/intelligent-ui-reconstruction/phase-00/results/v2/p00_reproductions_v2.json`（`1KB–256KB` 精确 op-count、对数斜率、实测回环 HTTP/TCP 字节与序列化 JSON 体积区分）
> - `scripts/intelligent-ui-reconstruction/phase-00/results/v3/deterministic_benchmarks_v3.json`（L1 v3 零 sleep 真实 `First Interactive UI` 与 `Event-to-Paint`，含 `F02`/`F03` 四层归因）
> - `scripts/intelligent-ui-reconstruction/phase-00/results/v3/runs/{v3-live-1400tok,v3-sensitivity-3000tok}/summary.json`、`animation_stability_audit.json`、`l3_realtime_streaming_v3.json`、`sample67_reproduction_v3.json`（`[Cat-D]`）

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
| **`T9`** | 首个控件完成真实交互并产生正确因果变化（**First Interactive UI**） | Playwright 真实操作事件起点 -> 目标依赖 DOM 节点精确变化 + 下一 `rAF` 完成时刻（**零固定 `120ms` sleep 填充**） | L1 v2 中 `firstInteractiveMeasuredCount` 达 **`24/24`（A）、`18/24`（B）、`22/24`（C）**；L3 实时并发流 `D01` Baseline C 实测 `t9 = 4,307.7 ms < t10 = 5,833.2 ms`；无法测量的非交互或失败样本统一标 **`UNKNOWN`** |
| **`T10`** | 模型最后一个有效 Token 到达时刻 | Python `time.perf_counter()` | **72 次真实 `gpt-4.1` 完整记录**：中位数 Baseline B `5,476.2 ms`、Baseline C `6,460.9 ms`、Baseline A `7,147.6 ms` |
| **`T11`** | 浏览器最终渲染稳定时刻 | Chromium `finalizeStream` + `rAF` 稳定点 | **实测记录**（`totalStreamToStableMs`） |
| **`T12`** | 用户操作事件到依赖节点可见重绘完成（**Event-to-DOM / Event-to-Paint**） | **严格以实际点击/拖拽事件为起点** -> 依赖节点更新 + 下一 `rAF`（零固定等待注入） | L1 v2 `medianEventToPaintMs`：Baseline A `277.7 ms`（含多步滑块+Worker IPC）、Baseline B `42.5 ms`、Baseline C `276.0 ms`；未观测到有效变化时标 **`UNKNOWN`** |

---

## 2. 三基线核心性能、质量与资源消耗对比总表

> **统计口径声明**：实验 A 为每基线 $N = 30$ 确定性任务；实验 B 为每基线 $N = 24$ 真实 `gpt-4.1-2025-04-14` 调用（8 题 × 3 轮轮换）。鉴于 $n=3$/题的小样本规模，严格报告**样本中位数（Median）与精确计数**，不宣称生产级 P95/P99。

| 指标维度 | Baseline A (`e8d8f772`, 旧自研引擎) | Baseline B (`780e390a`, 当前 `main`) | Baseline C (`db568d0a`, `PR #171`) |
| :--- | :---: | :---: | :---: |
| **L1 确定性实验通过率 ($N=30$, v3 扣除宿主 `F02/F03`)** | **`22 / 30` (73.3%, `notImpl=2`)** | `13 / 30` (43.3%, `notImpl=2`) | `17 / 30` (56.7%, `notImpl=2`) |
| **L1 `firstInteractiveMeasuredCount` / `medianEventToPaintMs`** | **`23 / 24`** / `278.2 ms` | `17 / 24` / `33.1 ms` | `21 / 24` / `39.7 ms` |
| **L2 实模 `1400` Token 严格语义交互率（仅 6 交互题，Oracle v3.0.0）** | `1 / 18` (5.56% — `11/24` 截断) | **`3 / 18` (16.67%)** | **`2 / 18` (11.11%, `3 NEEDS_REVIEW`)** |
| **L2 实模 `3000` Token 敏感性（`C01, E01, H03`，Oracle v3.0.0）** | **`1 / 3`**（`0/3` 截断，`E01 PASS`；`C01` 锁定越界破和 `sum=237` 被严捕） | `1 / 3` (`E01 PASS`) | `0 / 3` (`E01` 3000tok 仍截断) |
| **L2 实模首次 / 最终编译成功率（已执行 UI 样本）** | `18/18` / `17/18` | `18/18` / `18/18` | `17/18` / `17/18` *(样本 `#67` 记 `null`)* |
| **L2 Baseline B `E01` 动画收敛三指标（`R2-06`）** | 无渐进动画 | `Event-to-DOM 41.9–46.4ms` / `Event-to-Paint 67.6–72.4ms` / **`Animation Settled 324.1–329.6ms`**（12/12 稳定后整数分全等） | 无渐进动画 |
| **L2 简单查询纯文本克制率（`A02+A04`, 6 次）** | `3 / 6` (50.0%) | **`0 / 6` (0.0%)** | **`6 / 6` (100.0%)** |
| **L4 未修改正式 `Guide.vue` `D01` `done` 后保持率** | 不适用 *(早于 SSE v3)* | **`0 / 1` (实测 `165->100` 清零)** | **`0 / 1` (实测 `165->100` 清零)** |
| **L2 实模中位 TTFT (`T3`) / 中位总生成耗时 (`T10`)** | `1,961.7 ms` / `7,147.6 ms` | `1,888.1 ms` / **`5,476.2 ms`** | `1,947.0 ms` / `6,460.9 ms` |
| **L2 总输入 / 输出 Token 与真实费用 (`1400tok`, 72 条)** | `159,012 + 25,137` (`$0.5191`) | **`138,849 + 15,779`** (`$0.4039`) | `161,097 + 16,949` (`$0.4578`) |
| **极端退化隔离韧性（样本 `#67` 250 层 `Box`，`R2-07`）** | JS 在 Web Worker 隔离；但服务端编译器 64KB 触 `12s` 安全中止，Worker 超时永久墓碑化 | 主线程求值；L1 `D04` 双同 `skuId` 触发渲染死循环冻结 | `67C` Node `lang-core` 解析 `43.15ms/7.76ms`；**独立 Chromium `67A(frame_14)/67B(waiting_raf_paint)/67D(collecting_metrics_call)` 全部触 `20s` OS watchdog `BROWSER_TIMEOUT`（证实浏览器执行路径在载荷注入后超时，内部细拆待独立 Profiler 定位）** |

---

## 3. 渐进复杂度数学证明与序列化/回环网络字节严格区分（`R1-07`）

1. **Baseline A 未闭合根 `<Stack>` 的 $\Theta(N^3 / (B \cdot c))$ 循环证明与操作计数验证**：
   - **算法结构**：对 $N$ 字节流按固定 $B=256$ 分片（$K = N/B$），每片进入 `scanner.ts:498-509` 对当前未闭合块逐行（$l_k \approx kB/c$）从下标 `0` 反复调用 `analyzeJsxFragment(L112-244)` 扫描 `collected.length`，总字符访问次数解析界为 $\Theta(N^3/(B \cdot c))$。
   - **实测操作计数斜率（`p00_reproductions_v2.json`）**：`1KB` (`12,763` 次字符访问) -> `4KB` (`311,198` 次，对数斜率 **`2.372`**) -> `16KB` (`17,166,057` 次，对数斜率 **`2.899`**)；墙钟耗时斜率为 `1.14 -> 1.75`（因 Babel 解析常量因子稀释）。`64KB`（处理至第 99 片）与 `256KB`（处理至第 96 片）均明确标记为 **`HARNESS_12S_SAFETY_ABORT_NOT_BROWSER_FREEZE_OR_CRASH`**，与浏览器主线程冻结或进程崩溃严格区分。
2. **序列化体积 vs 理论负载 vs 实测回环 HTTP/TCP 字节**：
   - **`1KB / 4KB / 16KB` 真实回环 HTTP/TCP 实测**：`1KB` 序列化 JSON `15,277 B` / 理论&实测 HTTP Body `15,369 B` / 实测 TCP Socket `15,565 B`；`4KB` `109,171 B` / `109,470 B` / `109,738 B`；`16KB` `1,440,891 B` / `1,442,087 B` / `1,442,667 B`。
   - **`256KB` 闭合多块 `351.45 MB` 口径更正**：原 v1 报告中的 **`351.45 MB`（`351,455,255 B`）** 实为进程内累计序列化 `ProgramUpdate` JSON 字节和（`cumulativeSerializedProgramJsonBytes`），用于推算当服务端丢弃 `BlockDelta`（`2.02 MB`）时的理论放大倍数（`174.4x`），**不再表述为实测 TCP 网络传输字节**。

---

## 4. 对目标架构的性能工程约束导出（对应 13 阶段 `Phase 02 / 03 / 11`）

由上述实测数据直接导出 `Phase 02`（增量编译器）、`Phase 03`（隔离 Runtime）与 `Phase 11`（性能、安全、弱网及故障恢复）的硬性性能验收阈值：
1. **编译器单分片常数级预算**：256B 分片单次推进耗时须 $< 1.5\text{ms}$，`256KB` 全流累计重扫放大率须 $\le 2.5\times$（从 `423x–1679x` 下降两个数量级以上）。
2. **线上传输零全量重发**：强制启用 `BlockPatchEnvelope` 增量补丁，严禁在 SSE `artifact_delta` 中重复携带历史已固化代码块或重复携带未变化的 `authority` 大字典。
3. **主线程绝对保护**：一切模型生成的动态计算与深层树构建必须在独立 Web Worker（配 `maxDepth <= 18`、`maxNodes <= 512` 与 `150ms` 中断）中完成，彻底杜绝 `[baseline-c][rep=3][E01]` 式的主线程渲染超时事故（`67A/67B/67D` 实测 `20s BROWSER_TIMEOUT`）。
