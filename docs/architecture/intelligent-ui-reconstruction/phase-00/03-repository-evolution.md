# 03 — 仓库生成式 UI 演进考古与技术偏移复盘（PR #142–#171）

> **信息分类约定**：本章所有仓库提交、分支拓扑与模块命运结论均基于本地与远端 Git 对象库及 GitHub PR 元数据实证核验（`[Cat-D]`），与 OpenAI 官方公开架构（`[Cat-A]`）对照参见 `[01-openai-official-evidence.md](01-openai-official-evidence.md)`。

---

## 1. 核心考古结论

1. **历史堆叠 PR `#142–#151` 并非“全部直接合并”或“全部废弃”，而是分化为两条完全不同的 Git 血统**（`[Cat-D]`）：
   - **血统 I（`#142 -> #143 -> #144`，GenUI Omega 路线）**：尽管 GitHub 状态显示为 `CLOSED`，其全部 19 个 Commit SHA（`a67156e9..a93d4bfb`）均为 **`PR #152`（`e0e6be28`）的直接 Git 祖先**。但在 `#152` 内部，`3beff044` 转向 `genui-engine/`，`b83fc779`（Agent v5）在同一 PR 合入前即删除了 `#144` 的 Omega v1 运行时，仅遗留 `frontend/src/genui/security/zodCspInit.ts` 以及 `#143` 的实验目录 `experiments/genui-engine-eval/` 与 `docs/genui-omega/phase-00-5/`（至今仍孤立存在于 `main` `780e390a` 与 `#171` `db568d0a`）。
   - **血统 II（`#145 -> #146 -> #147 -> #148 -> #149 -> #150 -> #151` -> 未合并分支 `feat/genui-rebuild-visual-polish` `75d3d78d`，自研编译器 + QuickJS 重建路线）**：在 `main` 中**零 Commit SHA 祖先关系**，但**并非被丢弃**——`PR #152` 的提交 `3beff044` 从 `75d3d78d` 将顶层 `genui/` 目录树整体拷贝重命名为 `genui-engine/`（囊括 `#146–#150` 核心代码及 7 个视觉扩展组件）。然而，`#145` 的 20 题评测原型、`#146–#150` 的独立 `benchmarks/` 与 `e2e/` 脚本，以及 **`#151` Phase 06 全部 `genui/eval/*`（4,078 行评测与安全套件）从未进入 `main`**。
2. **固定基线 A（`PR #161`，`e8d8f772`）是“双引擎并存过渡桥”，而非单一旧引擎或单一新引擎**（`[Cat-D]`）：
   - `#158`（`317922b6` = `e8d8f772~1`）是 `genui-engine`（`:4192` 编译服务 + QuickJS-NG WASM Worker + 34 个 `Iui*.vue` 原语）唯一正式在线运行的峰值版本。
   - `#161`（`e8d8f772`，**Baseline A**）引入 OpenUI Lang + `@openuidev/react-ui` React 19 Island，但受环境变量 `IUI_ENGINE=openui`（`ai-service/app/intelligent_ui.py:202-203`）门控，且 `compose.yml` 默认未设置该变量；`genui-engine/` 全部 114 个文件仍完整保留。
   - 物理删除全部 114 个 `genui-engine/` 文件与 38 个 `frontend/src/genui/iui/{renderer,sharedClient}*` 文件发生在下一个合入的 **`PR #163`（`5b53227a`）**。
3. **多轮剧烈摇摆的根本工程原因**（`[Cat-D]`）：
   - 旧引擎（`#152–#158`）虽建立了正确的三层方向（Compiler -> QuickJS WASM Worker -> Native Vue Renderer），但正式商城宿主 `IntelligentUiBlock.vue` **漏接了 `reference/` 中已实现的 `MessageCausalQueue`、`eventBinding.ts` 与 `BlockDeltaAssembler`**，且 `scanner.ts:498-509` 在活跃未闭合根标签内经三重循环与操作计数实证呈 $\Theta(N^3/(B\cdot c))$ 重复扫描，导致真实流式延迟与交互丢事件；
   - `#161–#170` 为快速止血切换至第三方 `@openuidev/react-lang` DSL（OpenUI Lang），消除了 `:4192` 容器跨进程开销与 Worker 版本竞态，却**牺牲了模型自主编写 JavaScript 交互程序的能力（`C01` 比例分配、`C03` 撤销重做不可表达）**，并引入 Vue 3 + React 19 双框架耦合；
   - `#171`（**Baseline C**）重新开放 OpenUI 原子组件并修复了 `CartBridgeContext` 全树重渲染（解锁 `C02`、`C04`、`H03`），但仍受限于 OpenUI Lang 无函数/循环/闭包语法天花板、单块 `SingleStreamInterleavedSplitter` 状态机，以及 `Guide.vue` `event: done` 卸载重挂载清空流中用户编辑等结构性缺陷。

---

## 2. PR #142–#171 完整演进时间线与模块去向矩阵

| PR / 分支 | 状态 | 关键 Commit SHA | 时间 (UTC) | 核心技术变更 | 模块真实归宿（Git 历史核验） |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **#142** | CLOSED | `5a06f25e` | 2026-12-25 | 6 态 AI 诊断、`AiStreamEndpoint` 超时治理、浏览器延迟基线 | **通过 `#152` 祖先链合入 `main`**（9 commits `a67156e9..5a06f25e`） |
| **#143** | CLOSED | `2092cf7c` | 2026-12-25 | 五路线选型对比实验 `experiments/genui-engine-eval/` | **通过 `#152` 祖先链合入 `main`**，孤立实验目录至今仍留在 `main` |
| **#144** | CLOSED | `a93d4bfb` | 2026-12-25 | GenUI Omega Phase 1（Vue 版 `@openuidev/lang-core` `GenUiOmegaBlock.vue`） | 合入 `#152` 分支后**仅隔 3 个提交即被 `b83fc779` 删除**（仅留 `zodCspInit.ts`） |
| **#145** | CLOSED | `4d78d0c0` | 2026-12-25 | `codex/genui-rebuild-phase-00`：原型编译器 + 9 层 20 题评测器 | **仅存在于未合并分支**（零文件进入 `main`） |
| **#146** | CLOSED | `3d304cb0` | 2026-12-25 | `phase-01`：`genui/protocol/*`（5 元 `StateIdentity`、`reconciler.ts`）+ `reference/*` | 核心目录经 `75d3d78d -> 3beff044` **目录树拷贝进 `#152` `genui-engine/`** |
| **#147** | CLOSED | `620255de` | 2026-12-25 | `phase-02`：`genui/compiler/{session,scanner,delta,diagnostics}.ts` + `server/*` | 核心代码拷贝进 `#152` `genui-engine/`；`genui/benchmarks/*` 留在旧分支 |
| **#148** | CLOSED | `0af20cf3` | 2026-12-25 | `phase-03`：`genui/runtime/{quickjsSandbox,sandbox.worker,scheduler,eventBinding}.ts` | 核心代码拷贝进 `#152` `genui-engine/`；`eventBinding.ts` 从未接入正式商城 |
| **#149** | CLOSED | `b5e8db97` | 2026-12-25 | `phase-04`：`eventQueue.ts` 因果屏障、局部组件 `__scopeKey` 状态隔离 | 核心代码拷贝进 `#152` `genui-engine/`；`eventQueue.ts` 从未接入正式商城 |
| **#150** | CLOSED | `c5f7a145` | 2026-12-25 | `phase-05`：`generation/*`、`server/generationService.ts`、`ChatWorkbench.vue` | 拷贝进 `#152` `genui-engine/`，但**在正式商城中 100% 为零调用死代码** |
| **#151** | CLOSED | `e4519314` | 2026-12-25 | `phase-06`：`genui/eval/*`（Oracle、录制、安全套件）+ Playwright E2E | **在拷贝前被剥离，仅留在未合并分支**，导致后续主线丧失严格行为 Oracle 门禁 |
| *(未提 PR 分支)* | UNMERGED | `75d3d78d` | 2026-12-24 | `feat/genui-rebuild-visual-polish`：新增 `Timer`/`LineChart`/`Table`/`Tabs` 等 7 原语 | **`#152` 提交 `3beff044` 的直接目录树来源** |
| **#152** | **MERGED** | **`e0e6be28`** | 2026-12-25 | 合入 `genui-engine/` + Agent v5 6-Tool 循环（`b83fc779`）+ `:4192` 编译会话接口 | 首次将 QuickJS-NG WASM + 服务端编译器接入 `/ai` 正式链路 |
| **#154** | **MERGED** | **`c8313115`** | 2026-12-25 | 新增 `staticVerify.ts` 替代服务端 QuickJS 执行，移除前端 `HtmlSandbox` 白名单 | 确立服务端零模型 JS 执行边界与 `genui:4192` 容器化 |
| **#155** | **MERGED** | **`d8cbf5a5`** | 2026-12-26 | 单流 `SingleStreamInterleavedSplitter`（`:::iui ... :::end`）+ Chart.js / Lucide 升级 | 埋下 `lead -> ui -> tail` 单向状态机无法支持多 UI Block 的根因（`P00-01`） |
| **#156** | **MERGED** | **`40cb4831`** | 2026-12-26 | `catalog.ts -> protocol/spec.json` 单一事实源同步 + 8 个 `Fn.*` 纯函数 | 协议 schema 自动化同步的优秀工程实践 |
| **#157** | **MERGED** | **`b1800cff`** | 2026-12-26 | Round-0 确定性商品预取 + 单轮 `commit_recommendation_draft` 快车道 | 显著降低工具阶段 TTFT，保留至当前主线 |
| **#158** | **MERGED** | **`317922b6`** | 2026-12-26 | 4 类布局原型路由 + `:4192` 32 并发会话测试 + 23 例双模评测 | **旧自研引擎单一正式运行态的最终峰值提交** |
| **#161** | **MERGED** | **`e8d8f772`** | 2026-12-26 | **固定基线 A**：新增 OpenUI Lang React 19 Island（`IUI_ENGINE=openui` 可选开关） | 双引擎并存；未开启环境变量时仍走 `:4192` + QuickJS |
| **#163** | **MERGED** | **`5b53227a`** | 2026-12-27 | **Wave 1 单引擎收敛**：强制启用 OpenUI，**物理删除 `genui-engine/` 114 文件与 `iui/renderer` 38 文件** | 旧编译器、QuickJS 沙箱与 Vue 原生原语从 `main` 移除 |
| **#164** | **MERGED** | **`90cc6601`** | 2026-12-27 | **Wave 2**：禁用普通导购图表，收敛为 5 个 `Campus*` 微工具 + `@ToAssistant` 状态回传 | 表达能力大幅收缩至预制校园业务卡片，背离通用原子组合目标 |
| **#165** | **MERGED** | **`d405703b`** | 2026-12-27 | **Wave 3**：`PreVerifiedCandidatePool` + `# @lock` 单流快速锁定 | 提升常见导购首帧响应，但与单块 `:::iui` 强绑定 |
| **#166–#170** | **MERGED** | **`780e390a`** | 2026-12-29 | **固定基线 B（当前 `main`）**：`drf-sig-v3` 签名、渲染层权威价格、拆出 `authorityGuard.ts` / `campusMicroTools.ts`、P0/P1 审计清理 | 业务权威价格/库存防篡改成熟，但 UI 仅限 4 个 `Campus*` 微工具与静态展示块 |
| **#171** | **OPEN** | **`db568d0a`** | 2026-12-30 | **固定基线 C**：恢复 OpenUI `0.0.7` 原子组件（`Slider`/`Select`/`Table`/`TagBlock` 等）、新增 `QtyStepper`/`ProductThumb`、解耦 `CartBridgeContext` 60fps 渲染、补齐多行语句合并 | 显著提升声明式组合与帧率，但仍受限于 OpenUI DSL 无函数/循环、单块限制与 `done` 重挂载丢状态 |

---

## 3. 演进谱系与目标迁移路线图（Section 18 图 #12）

### 3.1 历史分支与 PR 真实演进谱系（`[现状图 / Current]`）

```mermaid
flowchart TD
  subgraph Lineage1["血统 I: GenUI Omega (#142-#144)"]
    P142["PR #142 (5a06f25e)<br/>6态诊断与SSE超时修复"] --> P143["PR #143 (2092cf7c)<br/>五路线选型 PoC"]
    P143 --> P144["PR #144 (a93d4bfb)<br/>Vue lang-core Omega v1"]
  end

  subgraph Lineage2["血统 II: Codex 自研引擎堆叠分支 (#145-#151, 无 commit 祖先进入 main)"]
    P145["PR #145 (4d78d0c0)<br/>Phase 00 原型与20题评测(未合并)"] --> P146["PR #146 (3d304cb0)<br/>protocol + reference"]
    P146 --> P147["PR #147 (620255de)<br/>compiler + server"]
    P147 --> P148["PR #148 (0af20cf3)<br/>QuickJS Worker + scheduler"]
    P148 --> P149["PR #149 (b5e8db97)<br/>eventQueue + 局部组件作用域"]
    P149 --> P150["PR #150 (c5f7a145)<br/>generation 工作台(死代码)"]
    P150 --> P151["PR #151 (e4519314)<br/>Phase 06 eval Oracle(被剥离未入主线)"]
    P151 --> B75["分支 feat/genui-rebuild-visual-polish (75d3d78d)<br/>新增7个图表/表格/Tab原语"]
  end

  P144 --> P152["PR #152 (e0e6be28)<br/>3beff044 拷贝 genui-engine + b83fc779 Agent v5"]
  B75 -. "目录树拷贝 (无Git祖先)" .-> P152
  P152 --> P154["PR #154-#158 (317922b6)<br/>staticVerify + 单流 :::iui + SSOT 峰值自研态"]
  P154 --> BA["Baseline A: PR #161 (e8d8f772)<br/>双引擎并存 (默认 QuickJS / IUI_ENGINE=openui)"]
  BA --> P163["PR #163 (5b53227a)<br/>物理删除 genui-engine 114文件与 Vue 渲染器"]
  P163 --> P164["PR #164-#169<br/>收缩为 Campus* 微工具 + 单流 # @lock + 权威价格护栏"]
  P164 --> BB["Baseline B: PR #170 (780e390a, 当前 main)<br/>OpenUI Lang + 4个 Campus* 微工具"]
  BB --> BC["Baseline C: PR #171 (db568d0a, OPEN)<br/>开放 OpenUI 0.0.7 原子组件 + 60fps 桥接解耦"]
```

### 3.2 历史方案向冻结目标架构的受控迁移路线（`[目标图 / Target]` — Section 18 图 #12）

```mermaid
flowchart LR
  subgraph Assets["现有三基线可提取资产 (现状输入)"]
    A1["Baseline A (e8d8f772)<br/>- StateIdentity 5元组与 MessageCausalQueue (REUSE)<br/>- QuickJS-NG WASM + 2-lane Scheduler (REFACTOR)<br/>- staticVerify + 34 Vue 3 原生原子组件 (REFACTOR)"]
    BC1["Baseline B/C (780e390a / db568d0a)<br/>- Java/MySQL 交易权威与 drf-sig-v3 签名 (REUSE)<br/>- authorityGuard 价格/库存防篡改逻辑 (REFACTOR)<br/>- OpenUI 路径保留为特性开关回退对照基线"]
    P00["Phase 00 实验基线 (本阶段)<br/>- 30题确定性基准 + 负向检验行为 Oracle<br/>- IUI-ARCH-001..016 防偏移矩阵"]
  end

  subgraph Rebuild["Phase 01–12 官方 13 阶段重建轨道 (严禁压缩阶段或提前切流)"]
    PH1["Phase 01: Markdown + JSX + JS<br/>混合回答语言规范"]
    PH2["Phase 02: 服务端游标式<br/>O(Δn) 增量编译器"]
    PH3["Phase 03: QuickJS-NG WASM<br/>隔离 JS Runtime 加固"]
    PH4["Phase 04: 层次作用域自定义<br/>Reconciler 与状态保持"]
    PH5["Phase 05: 原子组件与视觉设计系统<br/>(严禁本阶段切流或删除 OpenUI)"]
    PH6["Phase 06: 端到端流式生成与提前交互<br/>(零重挂载消息生命周期)"]
    PH7["Phase 07–08: 真实模型生成验证<br/>+ 动态工具与隔离 HTML 扩展"]
    PH9["Phase 09–11: 正式校园业务集成<br/>+ 审美决策 + 性能安全故障恢复"]
    PH12["Phase 12: 综合独立验收与最终对标<br/>(验收通过获批后方可评估切流与退役)"]
  end

  A1 --> PH2
  A1 --> PH3
  A1 --> PH4
  A1 --> PH5
  BC1 --> PH9
  P00 --> PH1
  PH1 --> PH2 --> PH3 --> PH4 --> PH5 --> PH6 --> PH7 --> PH9 --> PH12
```

---

## 4. 远端分支最新状态核查（Section 5 合规记录）

在 Phase 00 执行期间对远端仓库执行 `git fetch --all --prune` 实测核验（`[Cat-D]`）：
- 远端 `origin/main` 最新提交即为固定 **Baseline B**：`780e390ad857f0c40560a7056b92544972003021`（零新增漂移）。
- 远端 `PR #171`（`feat/iui-atomic-primitives-phase1`）最新提交即为固定 **Baseline C**：`db568d0a3791a05e25b9e2576ae73578848a3143`（零新增漂移）。
- 三套固定基线均已在独立隔离 Git Worktree 中按原 Commit SHA 精确检出并完成校验（详见 `scripts/intelligent-ui-reconstruction/phase-00/results/baseline_manifest.json`）。
