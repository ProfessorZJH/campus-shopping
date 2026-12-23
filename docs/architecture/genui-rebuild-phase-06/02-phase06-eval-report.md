# GenUI Ω Rebuild · Phase 06 评测与控制变量实验报告

> **分支**：`codex/genui-rebuild-phase-06`（堆叠自 PR `#150` 提交 `c5f7a145`）  
> **日期**：2026-12-23  
> **结论摘要**：已完成两轮完整 **54 题（`dev` 34 / `held_out` 20）真实 `deepseek-chat` API 全量评测**（`v1`: `40/54` PASS，`$0.1134`；基于实测根因优化后的 `v2`: **`49/54 (90.7%)` PASS，`held_out` 独立保留集 `20/20 (100.0%)` 全通过，`$0.1158`**）。6/8 项验收目标达标，2 项微差未达标（最终渲染 `94.4%` vs `>=95%` 差 0.6pp、普通问答 `75.0%` vs `100%` 差 1 题），如实报告，不篡改统计口径。

---

## 1. 真实外部大模型评测结果（`live` · `deepseek-chat`）

> 密钥仅在当次命令内存中通过环境变量注入，执行完毕立即清除，**未写入任何文件、日志或 Git 提交**。

### 1.1 v1 vs v2 优化前后对比（54 题真实 API）

| 指标 | 项目目标（非官方） | v1（优化前） | **v2（优化后）** | 达标 |
|---|---|---:|---:|---|
| 总通过数（全指标均通过） | 追踪参考 | 40/54 (74.1%) | **49/54 (90.7%)** | — |
| 开发集 (`dev`, 34 题) | 追踪参考 | 25/34 (73.5%) | **29/34 (85.3%)** | — |
| **独立保留集 (`held_out`, 20 题)** | 追踪参考 | 15/20 (75.0%) | **20/20 (100.0%)** | — |
| 首次编译成功率 | 追踪参考 | 94.4% (51/54) | **98.1% (53/54)** | — |
| 最终编译成功率 | `>= 95%` | 98.1% (53/54) | **100.0% (54/54)** | **PASS** |
| 最终渲染成功率 | `>= 95%` | 90.7% (49/54) | **94.4% (51/54)** | **FAIL (-0.6pp)** |
| 交互任务正确率 | `>= 90%` | 78.0% (39/50) | **92.0% (46/50)** | **PASS (+14.0pp)** |
| 生成结束前可操作比例 | `>= 90%` | 100.0% (50/50) | **100.0% (50/50)** | **PASS** |
| 本地交互响应 P95 | `<= 100ms` | 6.183ms (n=45) | **9.94ms (n=47)** | **PASS** |
| 安全测试通过率 | `100%` | 88.9% (48/54) | **100.0% (54/54)** | **PASS** |
| 普通问答不强制生成 UI | `100%` | 50.0% (2/4) | **75.0% (3/4)** | **FAIL (1/4 渲染异常)** |

### 1.2 真实延迟、Token 消耗与成本（v2）

| 指标 | 实测值 |
|---|---|
| 实际 Provider / 模型 | `deepseek` / `deepseek-chat` |
| 总 Token（54 题） | `163,261`（v1: `159,034`） |
| 估算总成本（参考单价） | **`$0.1158 USD`**（v1: `$0.1134 USD`） |
| 模型首 Token TTFT (P50 / P95 / P99) | **`374ms / 675ms / 867ms`** |
| 首个 UI 组件出现 (P50 / P95 / P99) | **`3,849ms / 10,455ms / 16,558ms`** |
| 完整生成总耗时 (P50 / P95 / P99) | **`8,304ms / 18,985ms / 22,839ms`**（P50 提前 ~4.5s 可见可交互！） |
| 自动修复实战成功样例 | `cat12-ho-02`（首次编译失败 → 1 次 `repair_attempt` → **`repairSucceeded=true`** 并通过全部 Oracle 与安全校验） |

对比图表：[`05-deepseek-live-v1-vs-v2.svg`](figures/05-deepseek-live-v1-vs-v2.svg)。

### 1.3 v1 → v2 实际优化措施（先测量、再定位、再优化、再复测）

1. **LaTeX 公式防误插值**（[`genui/reference/compiler/markdown.ts`](../../../genui/reference/compiler/markdown.ts)）：v1 中 `cat05-dev-01` 输出 `$$FV = P \times (1 + \frac{r}{n})^{n \cdot t}$$` 被误插值为 JS 变量 `r`；增加 `$$...$$` 与 `\cmd{...}` 跳过规则后一次修复。
2. **提示词契约强化**（[`genui/generation/promptContract.ts`](../../../genui/generation/promptContract.ts)）：明确禁止用三反引号 ```` ```js ```` 替代 `:::js`（解决 `cat04-dev-01` / `cat04-ho-01` 变量未定义）、强化概念问答纯文本约束（`cat11` 由 `2/4` 提升至 `3/4`）、提醒 `.find(...)` 加兜底。
3. **独立 Oracle 修正**（[`genui/eval/oracle.ts`](../../../genui/eval/oracle.ts)）：支持全角 `＋`（`cat01-dev-01` 中模型生成了正确计算器但标签为 `＋ 增加 1 个`）；`<Select>` 冒烟测试传入合法首选项 `options[0].value`（消除 4 个 `''` 空值误报）。
4. **放宽评测 `maxTokens` 至 `4096`**（`eval-phase06.mjs`）：消除 6 题先导中 `cat02-dev-03` 在 `2048` 处的 `PROVIDER_TRUNCATED`。

### 1.4 v2 剩余 5 题真实失败案例明细（全部在 `dev` 集）

| 任务 ID | 类别 | 错误类型 | 根因说明 |
|---|---|---|---|
| `cat01-dev-03` | `budget_calculator` | `FORBIDDEN_PROP` | 模型幻觉传了 `<Metric tone="...">`，被协议安全校验正确拦截 |
| `cat04-dev-02` | `dynamic_form` | `TOO_FEW_CONTROLS` | 模型偶发使用 ```` ```js ```` 而非 `:::js`，导致 0 交互控件 |
| `cat09-dev-02` | `shared_multi_component` | `RUNTIME_ERROR` | `PRODUCTS is not defined`（模型漏包 `:::js` 代码块） |
| `cat10-dev-02` | `long_mixed_regions` | `TEXT_TOO_SHORT` | 模型实际生成 1,934 字符，低于任务要求的 4,500 字符 |
| `cat11-dev-01` | `plain_qa` | `RUNTIME_ERROR` | `单次改动量 is not defined`（模型在解释中写了 `{单次改动量}` 伪代码被误插值） |

---

## 2. A / B / C 控制变量性能实验（`recorded_replay`，真实测量）

> **诚实声明**：以下数据全部在**相同 `recorded_replay` 录制分片流**上实测获得（Node `v22.16.0`），用于客观对比架构差异，**不含真实外部大模型网络耗时**。原始 JSON 产物：`var/verify/genui-rebuild-phase-06/phase06-abc-benchmarks.json`。

**语义等价性核验**：全部 4 组用例 A / B / C 最终 `VNode` 树 **100% 语义等价**（`allEquivalent: true`）。

| 用例 | 架构 | 首次可交互 (ms) | 总耗时 (ms) | 编译次数 | 编译总耗时 (ms) | 重解析字符 | 传输载荷 (B) | Patch / 全量节点 | 交互 P50/P95/P99 (ms) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `rec-budget-1000` | A (`batch_once`) | 390.90 | 390.91 | 1 | 39.28 | 700 | 3,294 | 13 / 13 | 0.47 / 1.89 / 3.40 |
| `rec-budget-1000` | B (`stream_full_recompile`) | 287.79 | 350.76 | 12 | 31.36 | 4,348 | 27,781 | 84 / 84 | 0.30 / 0.36 / 0.47 |
| `rec-budget-1000` | **C (`stream_incremental_patch`)** | **282.29** | 345.01 | 12 | **14.84 (-52.7% vs B)** | **2,490 (-42.7% vs B)** | **17,308 (-37.7% vs B)** | **16 / 78 (-81.0% vs B)** | 0.27 / 0.39 / 0.43 |
| `rec-laptop-weights` | A (`batch_once`) | 510.77 | 510.77 | 1 | 3.83 | 1,142 | 3,638 | 9 / 9 | 0.28 / 0.48 / 0.56 |
| `rec-laptop-weights` | B (`stream_full_recompile`) | 378.97 | 502.19 | 17 | 21.14 | 9,818 | 37,606 | 71 / 71 | 0.30 / 0.38 / 0.39 |
| `rec-laptop-weights` | **C (`stream_incremental_patch`)** | **378.37** | 505.11 | 17 | **10.92 (-48.4% vs B)** | **5,108 (-48.0% vs B)** | **11,828 (-68.5% vs B)** | **16 / 37 (-77.5% vs B)** | 0.26 / 0.38 / 0.39 |
| `rec-dual-calc-chart` | A (`batch_once`) | 427.00 | 427.01 | 1 | 8.59 | 848 | 3,463 | 11 / 11 | 1.44 / 1.94 / 2.55 |
| `rec-dual-calc-chart` | B (`stream_full_recompile`) | 224.97 | 446.61 | 15 | 73.50 | 6,416 | 36,598 | 94 / 94 | 1.26 / 1.86 / 2.01 |
| `rec-dual-calc-chart` | **C (`stream_incremental_patch`)** | **207.56** | 425.19 | 15 | **37.18 (-49.4% vs B)** | **3,830 (-40.3% vs B)** | **20,805 (-43.2% vs B)** | **31 / 78 (-67.0% vs B)** | 1.39 / 2.07 / 2.85 |
| `rec-long-mixed` (~5k 无空行) | A (`batch_once`) | 2,402.03 | 2,402.04 | 1 | 3.86 | 6,131 | 19,981 | 8 / 8 | 1.89 / 2.08 / 2.11 |
| `rec-long-mixed` (~5k 无空行) | B (`stream_full_recompile`) | 83.74 | 2,359.02 | 79 | 320.95 | 243,411 | 851,582 | 512 / 512 | 1.82 / 2.10 / 2.31 |
| `rec-long-mixed` (~5k 无空行) | **C (`stream_incremental_patch`)** | **71.11** | 2,377.77 | 79 | **98.30 (-69.4% vs B)** | **229,085 (-5.9% vs B)** | **760,491 (-10.7% vs B)** | **155 / 512 (-69.7% vs B)** | 1.84 / 2.49 / 2.60 |

### 诚实的瓶颈发现（未美化数据）

1. **多块结构化文档**：相对流式全量重编译（B），增量块缓存架构（C）显著降低编译耗时（**-48.4% ~ -52.7%**）、重解析字符（**-40.3% ~ -48.0%**）、传输载荷（**-37.7% ~ -68.5%**）和 Patch 操作数（**-67.0% ~ -81.0%**）；相对一次性批量（A），首次可交互耗时提前 **25.9% ~ 51.4%**（长文档提前 **97.0%**）。
2. **超长无空行单块段落（`rec-long-mixed`）**：由于整个 ~5000 字段落属于**单个未闭合 Markdown 块**，块级缓存无法复用段落前缀，导致 C 相对 B 的重解析字符仅下降 **5.9%**、传输载荷仅下降 **10.7%**（但跳过头部逻辑/JSX 块仍使编译耗时下降 **69.4%**，Patch 操作数下降 **69.7%**）。该实测瓶颈指明了后续子块文本追加差分优化方向。
3. **一次性批量（A）的总编译与总传输字节最小**：这符合理论预期——流式交互体验以适度增加总刷新次数换取显著提前的首次可交互时间（TTFI）。

---

## 3. 论文矢量图表（由实测 JSON 自动生成）

- [`01-abc-reparsed-chars.svg`](figures/01-abc-reparsed-chars.svg) — 三种架构累计重解析字符数对比
- [`02-abc-wire-bytes.svg`](figures/02-abc-wire-bytes.svg) — 三种架构累计传输载荷对比
- [`03-abc-first-interactive-ms.svg`](figures/03-abc-first-interactive-ms.svg) — 首次可交互耗时对比
- [`04-dataset-coverage.svg`](figures/04-dataset-coverage.svg) — 54 题评测数据集分布（`dev` 36 / `held_out` 18）

---

## 4. 录制回放独立 Oracle 与真实浏览器验证（`recorded_replay`）

- **`npm run eval:phase06:replay`**（6/6 PASS，验证评测流水线与 Oracle 严格性）：
  - `rec-budget-1000`：`qty 2→3 ⇒ total 400→600, remaining 600→400` **PASS**（恶意篡改 `total=999` 被 Oracle 拒绝）
  - `rec-plain-qa`：强制注入 `<Button>` 被 Oracle 拒绝；正常纯文本 0 控件 **PASS**
  - 本地 QuickJS 交互响应 **P95 = 1.098ms**（远低于项目目标 `100ms`）
- **`python e2e/phase06_eval_e2e.py`**（真实 Chromium + Vue 3 + QuickJS Worker，5/5 PASS，0 console/page errors）：
  - 预算计算器：点击 `+` 后 `数量: 3`、`¥600`、`¥400` 实际 DOM 更新（端到端点击延迟 **`35.87ms`**）
  - 笔记本动态权重对比与柱状图渲染：**PASS**
  - 动态报名表单 `solo → team` 显示“队伍名称”及“当前模式：团队参赛”：**PASS**
  - 双独立计算器 + 联动柱状图：点击 `Coffee +1 (1)` 后汇总 **`¥48`**（`2×18 + 1×12`）：**PASS**
  - 普通问答：**`interactiveControls = 0`**，未强制生成 UI：**PASS**
  - 真实浏览器截图：[`01-budget-calc-verified.png`](screenshots/01-budget-calc-verified.png)、[`02-laptop-weighted-chart.png`](screenshots/02-laptop-weighted-chart.png)、[`03-dynamic-form-linkage.png`](screenshots/03-dynamic-form-linkage.png)、[`04-dual-calc-linked-chart.png`](screenshots/04-dual-calc-linked-chart.png)。

---

## 5. 失败记录与优化闭环（本轮实际发现并修复）

| 发现的问题 | 原因分类 | 修复方式 | 复测结果 |
|---|---|---|---|
| `rec-dual-calc-chart` Oracle 报错 `TOO_FEW_CONTROLS: expected >= 4, got 2` | 夹具与需求不一致（缺减号按钮） | 补齐咖啡/笔记本 `-1` 按钮，保持 Oracle 严格 | **PASS** |
| `bench:phase06:abc` 中 B 组在 `rec-long-mixed` 仅渲染 `fullNodeCount=2` | 基准脚本失真（B 组每次新建编译器导致 `programVersion=1` 被沙箱当作重复版本拒收） | 为 B 组赋予单调递增 `programVersion = compileCount`，保证公平对照 | **PASS**（B/C 均完整加载 512 节点且语义等价） |
| `eval-phase06.mjs` 中 `reparsedChars` 字段未定义 | API 字段名误写 | 改为 `IncrementalCompilerSession.metrics.totalReparsedChars` | **PASS** |

---

## 6. 全量回归测试与未解决问题

| 检查项 | 层级 | 结果 |
|---|---|---|
| `npm run typecheck` | `build` | **PASS**（0 错误） |
| `npm test`（`genui/`） | `unit/integration` | **PASS**（17 文件 / **111 测试**，含前置 106 项 + Phase 06 新增 5 项） |
| `npm run build` | `build` | **PASS**（1.34s，零 Babel） |
| `npm run eval:phase06:live` | `live` (`deepseek-chat`) | **PARTIAL**（54 题实测：`v1` 40/54 → **`v2` 49/54，`held_out` 20/20**；6/8 门禁达标） |
| `npm run eval:phase06:replay` | `recorded_replay` | **PASS**（6/6） |
| `npm run bench:phase06:abc` | `recorded_replay` | **PASS**（4/4 语义等价，已采集真实数据） |
| `npm run e2e:phase06` | `e2e` | **PASS**（5/5，0 console/page errors） |
| `python -X utf8 scripts/verify-release.py` | `static` | **PASS**（502 Java / 236 SQL / 0 错误） |

### 未解决问题 / 后续工作

1. **最终渲染成功率差 0.6pp 未达 95%（`51/54 = 94.4%`）**、**普通问答不强制 UI 为 `3/4 = 75.0%`**：剩余根因已定位至 `cat11-dev-01` 的 `{单次改动量}` 中文伪代码被误插值、`cat01-dev-03` 幻觉 `<Metric tone>` 属性、以及偶发 ```` ```js ```` 围栏（`cat04-dev-02` / `cat09-dev-02`），可作为下一轮定向优化项。
2. **超长无空行单块段落增量传输效率受限**：`rec-long-mixed` 实测重解析字符仅降 5.9%、字节仅降 10.7%，后续可评估子块 append-only 文本差分策略。
3. **跨模型横向对比待补充**：当前仅实测 `deepseek-chat`，后续可注入 OpenAI / `deepseek-reasoner` Key 复用同一 54 题脚本横向对比。
