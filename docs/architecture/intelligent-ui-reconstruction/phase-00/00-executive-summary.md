# 00 — 执行摘要：OpenAI Intelligent UI 核心架构重建 Phase 00 总报告（Executive Summary）

- **仓库与分支**：`ProfessorZJH/campus-shopping` · 独立研究分支 `research/intelligent-ui-reconstruction-phase-00`（基于最新 `origin/main` `780e390ad857f0c40560a7056b92544972003021`；含独立审查整改 **R1** 与 **R2**，原始预审归档 `results/v1/` 与 R1 归档 `results/v2/` 均完整保留，最新 R2 权威证据位于 **`results/v3/`**，逐项回应见 `[19-r2-review-response.md](19-r2-review-response.md)`）
- **阶段边界与纪律核验**：仅执行 **Phase 00**（正式商城 Java / Python / Vue 生产代码、数据库迁移、现有 OpenUI 运行路径与 PR `#171` **100% 零修改**；已恢复原定 **13 阶段治理路线 `Phase 00` – `Phase 12`**，严禁 Phase 05 提前切流或删除 OpenUI/React）
- **信息分类严格区分**：`[Cat-A]` OpenAI 官方公开事实 · `[Cat-B]` 官方事实直接推导需求 · `[Cat-C]` 第三方开源实现 · `[Cat-D]` 本项目实测与自主方案 · `[UNKNOWN]` 官方未披露边界

---

## 1. Phase 00 核心结论

1. **目标架构正式冻结（`[Cat-A]` + `[Cat-D]`）**：
   依据 OpenAI 官方工程文章《How we built Intelligent UI》（2026-12-18 原文逐字核验），正式冻结终态核心架构为：**MDX-like 自由穿插回答语言（Markdown + 受分隔符包裹的 JavaScript + 零属性高质量默认值 JSX 原子原语 + 受控隔离内联 HTML 逃生舱）** 驱动的 **Server-side Incremental Compiler -> Isolated Client Runtime (with Custom Reconciler) -> Platform-native Renderer** 三层架构。明确禁止以固定卡片模板、纯 JSON Schema、单一无函数 OpenUI DSL 或无隔离动态执行替代最终主协议。
2. **三套固定历史基线同条件实测对比揭示清晰的互补与断层（`[Cat-D]`，经 R2 统一严格语义 Oracle v3.0.0 整数分 SKU 绑定、结构化榜单校验、四层 `F02/F03` 归因与 L0–L4 分层验证）**：
   - **Baseline A（`e8d8f772`，PR `#163` 删除前自研引擎）**：在 L1 30 题确定性严格语义基准（v3，将 `F02`/`F03` 诚实标为 `NOT_IMPLEMENTED`）中以 **`22 / 30 PASS`（73.3%，`fail=6, notImplemented=2`，含真三滑块 `C01` 及全 4 SKU 结构化 `C04`）** 位居第一。在 L2 实模 `gpt-4.1` `1400` Token 上限下总通过 **`4 / 24`**（纯文本 `3/6` + 严格语义交互 `1/18`，`2 NEEDS_REVIEW`，`11/24` 次触发 `finishReason=length` 截断）；在 `3000` Token 敏感性对照（`C01, E01, H03`）中截断率降至 `0%`（`0/3`），`E01`（`2046` tok）通过整数分权威联动校验（`1/3 PASS`），`C01`（`1235` tok）暴露真实锁定越界破和 Bug（`[190,42,5], sum=237 != 200`）；L3 v3 实时并发流 `D01` 通过。三大硬伤仍成立：(1) 未闭合根标签内 `scanner.ts:498-509` 实证为 **$\Theta(N^3 / (B \cdot c))$**（`4KB->16KB` 操作斜率 `2.899`，64KB 触 `12s` 夹具中止；256KB 闭合多块进程内累计序列化 JSON 达 `351.45 MB`）；(2) 正式宿主 `IntelligentUiBlock.vue` 漏接 `MessageCausalQueue` 与 `BlockDeltaAssembler`（`F03` 直喂原始乱序/重复块损坏 DOM）；(3) QuickJS 超时后永久墓碑化（`F04` FAIL）。
   - **Baseline B（`780e390a`，当前正式 `main`）**：L1 确定性 v3 **`13 / 30 PASS`（43.3%，`fail=15, notImplemented=2`，暴露 `D04` 重复 `skuId` 渲染死循环）**，L2 实模 `1400` Token 总通过 **`3 / 24`**（纯文本 `0/6` 全部误吐 UI，严格语义交互 **`3/18`** — 常规 `E01` `3/3` 全过；`3000` Token `1/3`）。**R2-06 动画稳定性审计**证实其 `useSpringNumber` 弹簧动画在点击后经 `18` 帧（`~324–330ms`）100% 收敛至与权威底栏整数分完全相等（R1 观测的 `60.20/75.52/60.19` 确系过渡态中间帧而非业务算错）。L4 隔离库真 Spring Boot + MySQL 8.0 证实其交易权威护栏完备（`E02=422/I0001`，`E03 stale=409/C0002 -> reconfirm=200/0000`）；未修改正式 `Guide.vue` 证实 `event: done` 重挂载清空 `165 -> 100`。
   - **Baseline C（`db568d0a`，`PR #171`）**：L1 确定性 v3 **`17 / 30 PASS`（56.7%，`fail=11, notImplemented=2`，全 4 SKU `C04` 与 `D04` 均通过）**。引入纯文本负向示例后 L2 实模 **`A02/A04` 纯文本克制率达 `6/6`（100%）**；在 Oracle v3.0.0 按 SKU 行精确定位 `sku_oolong_500` 后，**`1400` Token 严格语义交互率为 `2 / 18`（`E01 rep=1,2` 通过精确整数分与无关项零漂移核验；总 PASS `8/24`, `3 NEEDS_REVIEW`），`3000` Token 敏感性 `0 / 3`**；L3 v3 实时流 `D01` 与 `E01` 均通过。仍存在四大天花板：(1) OpenUI DSL 缺少函数/循环/可变栈与 `Slider.onChange`；(2) **无 `maxDepth` 与 Worker 隔离**——样本 `#67`（`E01 rep=3`，250 层递归 `Box`）经带同步 `fsync` 检查点的独立 OS watchdog 复现：`67C` Node `lang-core` 解析仅 `43.15ms / 7.76ms`，而独立 Chromium `67A`（`frame_14`）、`67B`（`waiting_raf_paint`）、`67D`（`collecting_metrics_call`）全部在 `20s` 触发 **`BROWSER_TIMEOUT`**（确认浏览器执行路径在载荷注入后超时，内部 React 协调 vs 布局细拆待独立 Profiler 定位）；(3) 未修改正式 `Guide.vue` `event: done` 重挂载同样清空 `165 -> 100`；(4) Vue 3 + React 19 双运行时耦合。
3. **三基线共性结构缺陷已全部实证复现（`[Cat-D]`）**：
   - **单块锁死（`P00-01`）**：三套基线上游均经过单向三态机 `SingleStreamInterleavedSplitter`（`lead -> ui -> tail`），在全部 5 种分片模式下第二个 UI 块 100% 裸露进尾部文本（`B01–B04`、`H02` 全败）。
   - **全链路伪增量（`P00-04`）**：`256KB` 流式输入下 Python `"".join` 放大 `1,679.31x`（`286.6M` 字符），前端 `@openuidev/lang-core` 重扫放大 `423.14x`（`91.5M` 字符，`2,488ms`）。
   - **跨层模型诊断断裂（`P00-07`）**：Java `AiEnginePort.java:1086` 硬编码 `diagnostics = null`，抹除了全部上游模型标识与降级遥测。

---

## 2. 固定基线与 L0–L4 分层实验执行总账（v3 最新权威口径，v1/v2 原档均完整保留）

| 层次与实验项目 | 固定基线 / 执行规模 | 核心量化结果 | 证据位置 |
| :--- | :--- | :--- | :--- |
| **三套固定历史基线** | A: `e8d8f772` · B: `780e390a` · C: `db568d0a` | 3 个独立 Worktree 原生单测全绿（Vitest `134/134`、Frontend `210/210`、Pytest `25/25`） | `results/baseline_manifest.json` |
| **L0 源码复杂度与 `P00-01..07`** | 5 分片 + `1KB..256KB` op-count + 回环 TCP 实测 | 实证 $\Theta(N^3/(B\cdot c))$（斜率 `2.899`）与 `1KB/4KB/16KB` 真实回环 TCP 字节；7 大缺陷全复现 | `results/v2/p00_reproductions_v2.json` |
| **L1 严格 Oracle v3.0.0 负向与缓存完整性** | **45 负向**（含 R1/R2 外部反例 + 独立反证加固 + 兼容守卫）+ **5 正向**；**15 项缓存/篡改测试** | **`45/45` 拒绝 + `5/5` 放行**；三阶段内容重算摘要与缺失 Manifest 拦截 **`15/15` 通过** | `results/v3/oracle_negative_tests_v3.json`<br/>`results/v3/pipeline_cache_tests_v3.json` |
| **L1 确定性浏览器套件 v3** | 30 题（24 公开 + 6 盲测）× 3 基线 = **90 次** | A: **`22/30`** · B: **`13/30`** · C: **`17/30`**（`F02/F03` 全部诚实标 `NOT_IMPLEMENTED`；全 4 SKU `C04` + 整数分 `E01`） | `results/v3/deterministic_benchmarks_v3.json` |
| **L2 实模 `gpt-4.1` 浏览器回放 v3** | `1400tok` 72 条 + `3000tok` 9 条 + 动画稳定审计 + `#67` 分阶段检查点 | `1400tok` 严格交互：A `1/18` · B `3/18` · C **`2/18`**（总 PASS A=4, B=3, C=8）；`3000tok`：A `1/3` · B `1/3` · C `0/3`；B `E01` 动画 `12/12` 稳定后整数分完全一致；`#67` `67C=43.15ms/7.76ms` vs `67A(frame14)/67B(raf)/67D(metrics)=20s BROWSER_TIMEOUT` | `results/v3/r2_metrics_comparison.json`<br/>`results/v3/animation_stability_audit.json`<br/>`results/v3/sample67_reproduction_v3.json` |
| **L3 历史 v2 兼容审计 & v3 实时流补测** | v2 9 条离线兼容审计 + v3 定向 `D01,E01` 6 条实时并发流（`$0.1185`） | 历史 v2 缺字段 5/9 诚实标 `INSUFFICIENT_TRACE`；v3 实时流 A `D01 PASS`、B `E01 PASS`、C `D01+E01 PASS` | `results/v3/l3_v2_compatibility_audit.json`<br/>`results/v3/l3_realtime_streaming_v3.json` |
| **L4 正式 `Guide.vue` & 真 Java/MySQL 交易** | 未修改 `/#/ai` (B/C) + 隔离 MySQL 8.0 + 未修改 `campus-shopping-app.jar` | 正式 `Guide.vue` B/C 均证实 `165->100` 重挂载清零；真后端 `E02=422/I0001`，`E03 stale=409/C0002 -> reconfirm=200/0000 (dbCartQty=2)` | `results/v2/formal_guide_d01.json`<br/>`results/v2/l4_java_mysql_e02_e03.json` |

---

## 3. 资产处置与 13 阶段治理路线

- **直接复用（`REUSE`）**：`protocol/identity.ts`（5 元组隔离）、`runtime/eventQueue.ts`（因果屏障队列）、Java `AgentToolGateway` + `ProposalConfirmationCaseImpl`（`drf-sig-v3` 签名与锁序交易权威）、Phase 00 统一严格行为 Oracle v3.0.0。
- **局部重构（`REFACTOR`）**：`quickjsSandbox.ts` / `scheduler.ts` / `sandbox.worker.ts`（Phase 03）、`staticVerify.ts` / `delta.ts`（Phase 02）、34 个原生 Vue 3 `Iui*.vue` 原语（Phase 05）、`authorityGuard` 数字防幻觉规则（Phase 09）及 PR `#171` 反过度设计提示词准则（Phase 10）。
- **全新重建（`REBUILD`）**：MDX-like 规范（Phase 01）、游标式 $O(\Delta n)$ 服务端增量编译器（Phase 02）、$O(1)$ 索引层次作用域 Reconciler（Phase 04）、流式提前交互与零重挂载消息生命周期（Phase 06）、隔离 HTML 扩展（Phase 08）及 Java `AiEnginePort` 真实模型诊断透传（Phase 07/09）。
- **分阶段退役与切流红线（`RETIRE`）**：立即放弃 `:4192` 独立编译容器与 `reference/generation` 死代码；**严禁在 Phase 05 切流或提前删除 OpenUI/React 兼容路径**，必须按原定 **13 阶段路线（`Phase 00` – `Phase 12`）** 推进，仅在 `Phase 12` 综合独立验收通过并获明确批准后方可切换默认引擎与退役过渡栈（完整整改记录见 `[18-r1-review-response.md](18-r1-review-response.md)` 与 `[19-r2-review-response.md](19-r2-review-response.md)`）。
