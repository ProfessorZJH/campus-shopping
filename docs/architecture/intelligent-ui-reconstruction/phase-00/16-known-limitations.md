# 16 — Phase 00 已知局限性、实验边界与统计口径说明（Known Limitations）

> **诚实验证原则**：严格区分“已由源码与实验证实的事实”、“小样本对照实验的统计适用边界”以及“因模型闭源或阶段边界尚无法验证的事项”（`[Cat-D]` / `[UNKNOWN]`）。

---

## 1. OpenAI 内部未公开实现细节的客观不可知边界（`[UNKNOWN]`）

尽管我们完整获取并逐字核验了 OpenAI 官方工程文章 `https://openai.com/index/how-we-built-intelligent-ui/` 全文（`445,289` 字符 RSC 载荷），以下内部实现细节官方并未披露，任何文档均不得臆测或冒充已知事实：
1. **模型专项后训练配方（`[UNKNOWN]`）**：ChatGPT 内部模型针对 MDX-like 原语组合、何时避免过度设计 UI、何时使用内联 HTML 所使用的 SFT/RLHF 数据分布与奖励函数未公开。调用公开 OpenAI API（如 `gpt-4.1`）仅能通过系统提示词、少样本示范与编译器自愈逼近该行为，不等同于拥有 ChatGPT 客户端内部专属权重。
2. **官方底层编译器与沙箱二进制选型（`[UNKNOWN]`）**：官方未披露其 Server-side Compiler 的具体宿主语言，亦未披露其 Web/iOS/Android Isolated Client Runtime 底层采用 QuickJS WASM、JavaScriptCore、Hermes 还是其他引擎。本项目的 QuickJS-NG WASM + Web Worker 属于经过实证验证的自主工程选型（`[Cat-D]`）。
3. **官方精确线上性能分位数（`[UNKNOWN]`）**：官方仅披露 Codex 优化将服务端 >2x CPU 开销降至“低个位数百分比（low single-digit percent）”，未公布 TTFT、首帧可交互毫秒数或客户端内存阈值。

---

## 2. 实验分层（L0–L4）、小样本统计口径与真实商城边界（R1 更新）

1. **严格五层区分（严禁将离线回放或组件模拟冒充正式端到端）**：
   - **`L0`（静态源码与复杂度证明）**：循环结构推导、精确操作计数与回环 TCP 字节测量（`results/v2/p00_reproductions_v2.json`）。
   - **`L1`（确定性组件与运行时实验）**：30 题确定性浏览器基线、16+2 严格 Oracle 负向回归与 5 项缓存隔离测试；其中 `E02/E03` 明确标为 `L1_COMPONENT_ONLY`，`D01/D03/H04` 明确标为 `HARNESS_SIMULATED_REMOUNT_INJECTION`。
   - **`L2`（实模浏览器回放）**：三阶段流水线（`Capture -> Replay -> Evaluate`），覆盖 `v2-live-1400tok`（72 条）、`v2-v1cache-audit`（60 原流 + 12 条显式 `UNREPRODUCIBLE` 墓碑，绝不凭旧判分恢复缺失的 v1 `rep=1` 原文）、`v2-sensitivity-3000tok`（9 条 `C01/E01/H03` 预算敏感性对照）及样本 `#67` 独立 OS Watchdog 隔离复现。
   - **`L3`（实模实时流并发操作）**：9 次实时流式生成 + 流中并发浏览器操作（`B01, D01, E01` × A/B/C，`$0.1778`，无 capture/replay 解耦）。
   - **`L4`（正式商城未修改页面 & 隔离库真 Java + MySQL 8.0 交易）**：未修改正式 `Guide.vue` (`/#/ai`) `D01` 生命周期实测（Baseline B & C；Baseline A 早于 Agent v5 SSE v3 协议诚实标为不适用）与隔离库 `campus_phase00_r1_l4` + 未修改 `campus-shopping-app.jar` 真实 `E02`（`HTTP 422 / I0001`）与 `E03`（`HTTP 409 / C0002 -> HTTP 200 / 0000`, `dbCartQty=2`）交易验证。
2. **小样本统计声明（严禁冒充生产级 P95/P99）**：
   - L2 主实验每基线每题 $n=3$（总 $N=24$），L2 `3000` Token 敏感性与 L3 实时并发流每基线每题 $n=1$，足以高置信度暴露结构性能力断层并报告样本中位数与精确分子/分母，但**不构成生产流量下的 P95 / P99 长尾延迟承诺**。
   - 多副本 Java + Redis + MySQL 高并发压测与其余 6 套前端皮肤视觉回归归属后续 `Phase 05`、`Phase 09` 与 `Phase 11`。

---

## 3. 跨进程与浏览器绘制时钟精度边界

1. **单机单调时钟对齐**：本次实验服务端 Python 脚本与 Headless Chromium 均运行于同一台 Windows 实验主机，网络请求耗时（`T2`, `T3`, `T10`）统一使用 Python `time.perf_counter()` 单调时钟，浏览器挂载、首次可见与首次可交互耗时（`T6`–`T9`, `T11`, `T12`）统一使用 Chromium `performance.now()` + `requestAnimationFrame` + `MutationObserver` 测量，不存在跨机器未校准 NTP 时钟相减误差。
2. **浏览器首次实际绘制（Paint）近似误差说明**：Headless Chromium 下 `First Visible UI (T7)` 与 `Event-to-Paint` 采用 `MutationObserver` 捕获非空可见布局尺寸（`getBoundingClientRect().height > 0`）后等待下一帧 `requestAnimationFrame` 完成计算，与物理显示器光栅化上屏之间存在约 `0 ~ 16.7ms`（1 帧以内）的固有近似误差。

---

## 4. 盲测集公开归档后的单次生命周期限制

独立审查角色在实验前冻结的 6 道隐藏任务（`H01–H06`，SHA-256: `eb9761f88f281fe5ac5721bfb639bcb3440a698f91f3a6b30c258c32d4c77cf1`）已随本次 Phase 00 PR 全量归档入库以便外部审查者独立复现。依据第 10 章与第 16 章规则，**`H01–H06` 自本 PR 提交起转为公开回归集，在 Phase 01 及后续阶段不得继续冒充“未公开盲测集”**。
