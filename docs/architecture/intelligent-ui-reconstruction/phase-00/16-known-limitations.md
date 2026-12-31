# 16 — Phase 00 已知局限性、实验边界与统计口径说明（Known Limitations）

> **诚实验证原则**：严格区分“已由源码与实验证实的事实”、“小样本对照实验的统计适用边界”以及“因模型闭源或阶段边界尚无法验证的事项”（`[Cat-D]` / `[UNKNOWN]`）。

---

## 1. OpenAI 内部未公开实现细节的客观不可知边界（`[UNKNOWN]`）

尽管我们完整获取并逐字核验了 OpenAI 官方工程文章 `https://openai.com/index/how-we-built-intelligent-ui/` 全文（`445,289` 字符 RSC 载荷），以下内部实现细节官方并未披露，任何文档均不得臆测或冒充已知事实：
1. **模型专项后训练配方（`[UNKNOWN]`）**：ChatGPT 内部模型针对 MDX-like 原语组合、何时避免过度设计 UI、何时使用内联 HTML 所使用的 SFT/RLHF 数据分布与奖励函数未公开。调用公开 OpenAI API（如 `gpt-4.1`）仅能通过系统提示词、少样本示范与编译器自愈逼近该行为，不等同于拥有 ChatGPT 客户端内部专属权重。
2. **官方底层编译器与沙箱二进制选型（`[UNKNOWN]`）**：官方未披露其 Server-side Compiler 的具体宿主语言，亦未披露其 Web/iOS/Android Isolated Client Runtime 底层采用 QuickJS WASM、JavaScriptCore、Hermes 还是其他引擎。本项目的 QuickJS-NG WASM + Web Worker 属于经过实证验证的自主工程选型（`[Cat-D]`）。
3. **官方精确线上性能分位数（`[UNKNOWN]`）**：官方仅披露 Codex 优化将服务端 >2x CPU 开销降至“低个位数百分比（low single-digit percent）”，未公布 TTFT、首帧可交互毫秒数或客户端内存阈值。

---

## 2. 真实模型实验（Experiment B）的统计与链路范围说明

1. **小样本统计声明（严禁冒充生产级 P95/P99）**：
   - 真实模型实验采用 `gpt-4.1`（上游实测返回 `gpt-4.1-2025-04-14`），覆盖 8 道跨组代表性任务 × 3 套固定基线 × 3 轮顺序轮换重复 = **72 次真实流式 API 调用**（外加 1 次预检）。
   - 单任务单基线样本量 $n = 3$（单基线总计 $N = 24$）足以高置信度暴露结构性能力断层（如 `B01` 多块 100% 泄露、`C01` DSL 100% 不可表达、`D01` `done` 重挂载 100% 清零、`A02/A04` Baseline B 无意义 UI 过度触发），并给出样本中位数（Median），但**不构成生产流量下的 P95 / P99 长尾延迟承诺**。
2. **隔离固定商品快照 vs 完整 MySQL/Redis 分布式压测**：
   - 为确保三套横跨不同历史时期的基线（其中 Baseline A 依赖已删除的 `genui-engine`，而三套基线的数据库 Schema 与环境一致）在**完全相同的商品价格、库存与候选集**下公平对比，实验 A 与实验 B 统一采用冻结的 12-SKU 权威校园商品快照（`catalog_fixture.json`），通过各基线真实未修改的提示词构建器、Python 流切分器、权威守卫与 Vite 生产构建前端包在真实 Headless Chromium 中执行，而非在高并发多副本 MySQL/Redis 集群上施压。
   - Java `ProposalConfirmationCaseImpl` 的 MySQL 事务锁序与并发防超卖能力由仓库既有 Java 集成测试与代码审计交叉确认，Phase 00 未修改任何 Java/MySQL 代码。

---

## 3. 跨进程与浏览器绘制时钟精度边界

1. **单机单调时钟对齐**：本次实验服务端 Python 脚本与 Headless Chromium 均运行于同一台 Windows 实验主机，网络请求耗时（`T2`, `T3`, `T10`）统一使用 Python `time.perf_counter()` 单调时钟，浏览器挂载、首次可见与首次可交互耗时（`T6`–`T9`, `T11`, `T12`）统一使用 Chromium `performance.now()` + `requestAnimationFrame` + `MutationObserver` 测量，不存在跨机器未校准 NTP 时钟相减误差。
2. **浏览器首次实际绘制（Paint）近似误差说明**：Headless Chromium 下 `First Visible UI (T7)` 与 `Event-to-Paint` 采用 `MutationObserver` 捕获非空可见布局尺寸（`getBoundingClientRect().height > 0`）后等待下一帧 `requestAnimationFrame` 完成计算，与物理显示器光栅化上屏之间存在约 `0 ~ 16.7ms`（1 帧以内）的固有近似误差。

---

## 4. 盲测集公开归档后的单次生命周期限制

独立审查角色在实验前冻结的 6 道隐藏任务（`H01–H06`，SHA-256: `eb9761f88f281fe5ac5721bfb639bcb3440a698f91f3a6b30c258c32d4c77cf1`）已随本次 Phase 00 PR 全量归档入库以便外部审查者独立复现。依据第 10 章与第 16 章规则，**`H01–H06` 自本 PR 提交起转为公开回归集，在 Phase 01 及后续阶段不得继续冒充“未公开盲测集”**。
