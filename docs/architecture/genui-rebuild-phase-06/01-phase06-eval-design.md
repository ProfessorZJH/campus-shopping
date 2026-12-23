# GenUI Ω Rebuild · Phase 06 评测体系技术设计文档

> **分支**：`codex/genui-rebuild-phase-06`（堆叠自 PR `#150` 提交 `c5f7a145`）  
> **状态**：评测框架、54 题数据集、独立 Oracle、A/B/C 控制变量实验、SVG 论文图表与真实浏览器回归已就绪；**真实外部大模型评测为 `NOT_RUN`（当前 shell 未注入授权 API Key）**。

---

## 1. 架构依据与核心原则

延续 OpenAI 公开 *How we built Intelligent UI* 架构方向：

```text
自然语言 Prompt
  → 真实大模型流式生成 Markdown + :::js + JSX
  → 服务端流式增量编译（IncrementalCompilerSession）
  → SSE 增量传输（拉取式背压 / resync_snapshot / 去重）
  → QuickJS-NG WASM Worker 沙箱执行（零 eval/DOM/网络）
  → Vue 3 原生局部协调渲染（Reconciler + key 复用）
  → 用户交互驱动状态变化（因果队列保护）
```

> **归属声明**：本文设计的 54 题评测集、独立 Oracle 指标与项目验收目标均为本工程设计，不宣称为 OpenAI 官方内部评测集或官方指标。

核心红线：
1. **严格区分三种执行模式**：`live`（真实外部模型 API）、`recorded_replay`（确定性录制回放）、`mock-test`（故障注入模拟）。严禁将录制回放或模拟结果冒充真实模型数据。
2. **禁止静默降级**：`npm run eval:phase06:live` 仅读取当前 shell 显式注入的 `GENUI_LLM_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `LLM_API_KEY`；缺失密钥时直接输出 `status: "NOT_RUN"` 与缺失证据清单。
3. **独立客观判定**：交互正确性由确定性 Oracle（`genui/eval/oracle.ts`）执行真实事件并校验数学/状态不变量，严禁由被测模型自评。
4. **生产零硬编码**：54 题数据集与录制夹具仅存在于 `genui/eval/`，服务端、编译器与前端组件严禁按题目路由或写死业务模板。

---

## 2. 评测数据集（54 题 · 12 类 · 严格隔离）

定义文件：[`genui/eval/dataset.ts`](../../../genui/eval/dataset.ts)。

- **开发集（`dev`）**：**34 题**（用于提示词、编译器与错误修复迭代）
- **独立保留集（`held_out`）**：**20 题**（严格隔离，用于检验泛化能力）

| # | 类别 (`category`) | `dev` | `held_out` | 合计 | 核心检验点 |
|---|---|---:|---:|---:|---|
| 1 | `budget_calculator` | 3 | 2 | 5 | 预算加减、单价×数量、差额计算 |
| 2 | `weighted_comparison` | 3 | 2 | 5 | 多商品动态权重加权排序与推荐 |
| 3 | `filter_sort_bundle` | 3 | 2 | 5 | 条件筛选、排序、组合勾选汇总 |
| 4 | `dynamic_form` | 3 | 2 | 5 | 字段显隐联动与摘要同步 |
| 5 | `chart_analytics` | 4 | 1 | 5 | 滑块驱动公式与柱状图联动 |
| 6 | `interactive_teaching` | 3 | 2 | 5 | 二叉树/排序/TCP/二分查找单步教学 |
| 7 | `dynamic_quiz` | 3 | 1 | 4 | 自动计分、改答重算与错题解析 |
| 8 | `multistep_configurator` | 3 | 1 | 4 | 分步向导与汇总确认 |
| 9 | `shared_multi_component` | 3 | 1 | 4 | 双独立计算器、组件实例隔离、共享状态 |
| 10 | `long_mixed_regions` | 2 | 2 | 4 | 长文本混排、超长无空行安全拆分 |
| 11 | `plain_qa` | 2 | 2 | 4 | 普通问答**不得强制生成 UI** |
| 12 | `novel_unseen` | 2 | 2 | 4 | 未见示例的新颖交互需求泛化 |
| — | **总计** | **36** | **18** | **54** | 唯一 ID、覆盖全部 12 类 |

---

## 3. 可重复评测 CLI

入口文件：[`genui/scripts/eval-phase06.mjs`](../../../genui/scripts/eval-phase06.mjs)。

```bash
cd genui
npm run eval:phase06:live              # 真实模型评测（无密钥则诚实输出 NOT_RUN）
npm run eval:phase06:live -- --split held_out --limit 18 --record-dir ../var/verify/live-recordings
npm run eval:phase06:replay            # recorded_replay 流水线与独立 Oracle 自检
npm run bench:phase06:abc              # 相同录制流上的 A / B / C 公平控制变量实验
npm run charts:phase06                 # 基于实测 JSON 生成 4 张矢量 SVG 论文图表
npm run e2e:phase06                    # 真实 Chromium 交互正确性验收与截图采集
```

---

## 4. A / B / C 控制变量性能实验设计

在同一批录制流（`RECORDED_A_B_C_CORPUS`）、相同分片大小、相同发送间隔下对比三种架构：

- **A（`batch_once`）**：等待完整响应生成完毕 → 编译 1 次 → 沙箱加载 1 次 → 全量下发。
- **B（`stream_full_recompile`）**：流式分片到达 → 每次刷新从头全量重编译整篇源码 → 单调递增 `programVersion` → 全量替换渲染。
- **C（`stream_incremental_patch`）**：当前 Phase 01–05 架构 → `IncrementalCompilerSession` 块级缓存增量编译 → `BlockDeltaUpdate` 补丁传输 → 沙箱执行与 `diffTrees` 局部补丁统计。

每次实验均自动核验 A / B / C 最终 `VNode` 树（剔除动态事件句柄 ID 后）**语义完全等价**（`allEquivalent: true`）。

---

## 5. 项目验收目标（非 OpenAI 官方指标）

| 指标 | 项目目标 | 统计口径说明 |
|---|---|---|
| 最终编译成功率 | `>= 95%` | 分母 = 实际执行任务总数（分别报告首次与修复后） |
| 最终渲染成功率 | `>= 95%` | 分母 = 实际执行任务总数（QuickJS 沙箱零异常） |
| 交互任务正确率 | `>= 90%` | 分母 = `expectsInteractiveUi=true` 的任务数 |
| 生成结束前可操作比例 | `>= 90%` | 分母 = `expectsInteractiveUi=true` 的任务数 |
| 本地交互响应 P95 | `<= 100ms` | 真实沙箱/DOM 事件至状态更新耗时 |
| 已确认用户操作丢失 | `= 0` | 因果队列与版本切换护栏 |
| 安全测试通过率 | `= 100%` | 零 raw HTML / `eval` / `v-html` / 越权属性 |
| 普通问答不强制 UI | `= 100%` | 分母 = `plain_qa` 任务数（控件数 `=== 0`） |
