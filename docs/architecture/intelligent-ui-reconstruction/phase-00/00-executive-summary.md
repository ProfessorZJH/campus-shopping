# 00 — 执行摘要：OpenAI Intelligent UI 核心架构重建 Phase 00 总报告（Executive Summary）

- **仓库与分支**：`ProfessorZJH/campus-shopping` · 独立研究分支 `research/intelligent-ui-reconstruction-phase-00`（基于最新 `origin/main` `780e390ad857f0c40560a7056b92544972003021`）
- **阶段边界与纪律核验**：仅执行 **Phase 00**（正式商城 Java / Python / Vue 生产代码、数据库迁移、现有 OpenUI 运行路径与 PR `#171` **100% 零修改**）
- **信息分类严格区分**：`[Cat-A]` OpenAI 官方公开事实 · `[Cat-B]` 官方事实直接推导需求 · `[Cat-C]` 第三方开源实现 · `[Cat-D]` 本项目实测与自主方案 · `[UNKNOWN]` 官方未披露边界

---

## 1. Phase 00 核心结论

1. **目标架构正式冻结（`[Cat-A]` + `[Cat-D]`）**：
   依据 OpenAI 官方工程文章《How we built Intelligent UI》（2026-12-18 原文逐字核验），正式冻结终态核心架构为：**MDX-like 自由穿插回答语言（Markdown + 受分隔符包裹的 JavaScript + 零属性高质量默认值 JSX 原子原语 + 受控隔离内联 HTML 逃生舱）** 驱动的 **Server-side Incremental Compiler -> Isolated Client Runtime (with Custom Reconciler) -> Platform-native Renderer** 三层架构。明确禁止以固定卡片模板、纯 JSON Schema、单一无函数 OpenUI DSL 或无隔离动态执行替代最终主协议。
2. **三套固定历史基线同条件实测对比揭示清晰的互补与断层（`[Cat-D]`）**：
   - **Baseline A（`e8d8f772`，PR `#163` 删除前自研引擎）**：在 30 题确定性严格公式/状态基准中以 **`24 / 30 PASS`（80.0%）** 位居第一（实模 `gpt-4.1` 1400 Token 上限下 **`7 / 24 PASS`，29.2%**，其中 `C04` 动态权重重排 `3/3` 全过，10 次因未简化 JSX 属性过多触发 1400 Token 截断），证明 **QuickJS-NG WASM + Vue 3 原生原子组件** 是唯一能跑通比例锁定求解（`C01`）、撤销重做栈（`C03`）与非线性促销悬崖（`H03`）的技术底座。但其败于三大硬伤：(1) 活跃根标签内编译器 `scanner.ts` 呈 **$O(N^3)$ 退化**（64KB 超 12s 中止，256KB 全量重发放大至 `351.4MB`）；(2) 正式商城宿主 `IntelligentUiBlock.vue` **漏接了 `reference/` 中已写好的 `MessageCausalQueue`、`eventBinding` 与增量补丁**；(3) QuickJS 超时/OOM 后将消息永久墓碑化为僵尸 UI（`F04` FAIL）。
   - **Baseline B（`780e390a`，当前正式 `main`）**：确定性 **`15 / 30 PASS`（50.0%）**，真实 `gpt-4.1` **`3 / 24 PASS`（12.5%）**。其 Java/MySQL 交易权威与 `drf-sig-v3` 签名复验极其扎实（常规宿舍采购 `E01` 实模 `3/3` 通过），但收缩为 4 个固定 `Campus*` 胖微工具后丧失了通用动态计算能力（`C01–C04`、`H03` 全部 `UNSUPPORTED`），且在真实 `gpt-4.1` 下对简单问题（`A02`/`A04`）**`6/6`（100%）误吐无意义 UI**，多行语句终帧热修补会被截断为空 `Col([])`。
   - **Baseline C（`db568d0a`，`PR #171`）**：确定性提升至 **`18 / 30 PASS`（60.0%）**，真实 `gpt-4.1` 双输入响应通过率达 **`14 / 24 PASS`（58.3%）**。恢复 50+2 原子原语、解耦 60fps 渲染桥接并引入纯文本负向示例后，**简单问题无意义 UI 误触发率从 `100%` 降至 `0%`（`6/6` 纯文本 PASS）**，且紧凑语法在 1400 Token 预算内几乎零截断（`17/18` 有 UI 轮次正常编译且双输入可交互）。但仍受困于四大不可逾越的结构天花板：(1) OpenUI DSL 无函数/循环/可变栈且 `Slider` 无 `onChange`（`C01`/`C03` 永久不可表达）；(2) **无 `maxDepth` 与 Worker 隔离**——实模第 67 次调用（`E01 rep=3`）吐出 250 层未闭合 `Box([`（64KB）直接将 Chromium 主线程卡死超过 12 分钟；(3) `Guide.vue` `event: done` 换 Key 重挂载 100% 清空流中用户编辑（`D01` `0/3` FAIL）；(4) Vue 3 + React 19 双运行时耦合。
3. **三基线共性结构缺陷已全部实证复现（`[Cat-D]`）**：
   - **单块锁死（`P00-01`）**：三套基线上游均经过单向三态机 `SingleStreamInterleavedSplitter`（`lead -> ui -> tail`），在全部 5 种分片模式下第二个 UI 块 100% 裸露进尾部文本（`B01–B04`、`H02` 全败）。
   - **全链路伪增量（`P00-04`）**：`256KB` 流式输入下 Python `"".join` 放大 `1,679.31x`（`286.6M` 字符），前端 `@openuidev/lang-core` 重扫放大 `423.14x`（`91.5M` 字符，`2,488ms`）。
   - **跨层模型诊断断裂（`P00-07`）**：Java `AiEnginePort.java:1086` 硬编码 `diagnostics = null`，抹除了全部上游模型标识与降级遥测。

---

## 2. 固定基线与实验执行总账

| 审计/实验项目 | 固定基线 / 执行规模 | 核心量化结果 | 证据位置 |
| :--- | :--- | :--- | :--- |
| **三套固定历史基线** | A: `e8d8f772` · B: `780e390a` · C: `db568d0a` | 3 个独立 Worktree 原生单测全绿（Vitest `134/134`、Frontend `210/210`、Pytest `25/25`） | `results/baseline_manifest.json` |
| **Oracle 负向自检** | 6 类欺骗性假 UI 陷阱 + 1 正向对照 | **`6 / 6` 欺骗陷阱精准拒绝** + **`1 / 1` 正向通过** | `results/oracle_negative_tests.json` |
| **`P00-01..07` 专项复现** | 5 种分片 + `1KB..256KB` 五档规模 + 浏览器探针 | 7 大已知缺陷 100% 源码定位并量化复现 | `results/p00_reproductions.json` |
| **实验 A（确定性浏览器）** | 30 题（24 公开 + 6 盲测）× 3 基线 = **90 次** + **12 次**视口/主题 | A: `24/30` · B: `15/30` · C: `18/30`；12 组视口 `0px` 横向溢出 | `results/deterministic_benchmarks.json` |
| **实验 B（真实 `gpt-4.1`）** | 8 代表题 × 3 基线 × 3 轮轮换 = **72 次流式调用**（+1 预检，`$1.38`） | 上游实测 `gpt-4.1-2025-04-14`；A: `7/24` · B: `3/24` · C: `14/24`（`0 BLOCKED`） | `results/live_model_benchmarks.json` |

---

## 3. 资产处置与后续路线

- **直接复用（`REUSE`）**：`protocol/identity.ts`（5 元组隔离）、`runtime/eventQueue.ts`（因果屏障队列）、Java `AgentToolGateway` + `ProposalConfirmationCaseImpl`（`drf-sig-v3` 签名与锁序交易权威）、Phase 00 负向验证行为 Oracle。
- **局部重构（`REFACTOR`）**：`quickjsSandbox.ts` / `scheduler.ts` / `sandbox.worker.ts`（补齐超时检查点回滚、`try/finally` 句柄释放、Worker 网络封闭与双通道迁移）、`staticVerify.ts`、34 个原生 Vue 3 `Iui*.vue` 原语、`authorityGuard` 数字防幻觉规则及 PR `#171` 反过度设计提示词准则。
- **全新重建（`REBUILD`）**：游标式 $O(\Delta n)$ MDX-like 多块增量编译器、`BlockPatchEnvelope` 增量传输、$O(1)$ 索引层次作用域 Reconciler、零业务耦合 `IsolatedUiHost.vue`、跨 `streaming -> done` 零重挂载消息生命周期、Java `AiEnginePort` 真实模型诊断透传。
- **分阶段退役（`RETIRE`）**：立即放弃 `:4192` 独立编译容器与 `reference/generation` 死代码；在 Phase 05 新引擎全量达标切流后，退役 4 个胖 `Campus*` 微工具及 `@openuidev/*` + React 19 双框架栈（**Phase 00–04 期间严禁提前删除现有正式 OpenUI 引擎**）。
