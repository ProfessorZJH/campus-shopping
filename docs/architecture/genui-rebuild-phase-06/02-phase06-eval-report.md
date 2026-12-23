# GenUI Ω Rebuild · Phase 06 评测与控制变量实验报告

> **分支**：`codex/genui-rebuild-phase-06`（堆叠自 PR `#150` 提交 `c5f7a145`）  
> **日期**：2026-12-23  
> **结论摘要**：评测框架、54 题双集数据集、独立 Oracle、公平 A/B/C 控制变量基准、4 张矢量 SVG 论文图表及真实浏览器交互回归已全部落地并通过；**因当前 shell 未注入授权 LLM API Key，真实外部大模型评测严格标记为 `NOT_RUN`，现阶段不宣称 Phase 06 全面通过。**

---

## 1. 真实外部大模型评测状态（`live`）

| 项目 | 结果 |
|---|---|
| 执行命令 | `npm run eval:phase06:live` |
| 状态 | **`NOT_RUN`** |
| 原因 | shell 环境变量 `GENUI_LLM_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` / `LLM_API_KEY` 全部为 `UNSET`；遵守安全边界未读取外部 `.env` 文件，未静默降级，未伪造任何数据 |
| 计划任务数 | `54` 题（`dev`: 36，`held_out`: 18） |
| 缺失证据清单 | (1) 真实模型 54 题编译/渲染/交互正确率（首次与修复后）；(2) 真实模型首 Token、首字、首 UI、首交互、Token 消耗与成本；(3) 真实模型失败样本分类及有界修复前后对比 |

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
| `npm run eval:phase06:live` | `live` | **`NOT_RUN`**（无授权 API Key） |
| `npm run eval:phase06:replay` | `recorded_replay` | **PASS**（6/6） |
| `npm run bench:phase06:abc` | `recorded_replay` | **PASS**（4/4 语义等价，已采集真实数据） |
| `npm run e2e:phase06` | `e2e` | **PASS**（5/5，0 console/page errors） |
| `python -X utf8 scripts/verify-release.py` | `static` | **PASS**（见交付输出） |

### 未解决问题 / 后续工作

1. **真实外部模型评测尚未执行（`NOT_RUN`）**：注入授权 API Key 后执行 `npm run eval:phase06:live -- --record-dir ../var/verify/live-recordings`，并用真实录制流复跑 `bench:phase06:abc` 与浏览器验收。
2. **超长无空行单块段落增量传输效率受限**：`rec-long-mixed` 实测重解析字符仅降 5.9%、字节仅降 10.7%，后续可评估子块 append-only 文本差分策略。
3. **本阶段 `budget_calc` E2E 中 `preFinishStatus` 显示 `COMPLETED`**：因 18ms/块 在页面 `domcontentloaded` 与 Worker 初始化期间已接近结束；如需严格测得流中早期交互比例，建议在真实模型慢速流（或更长流）中独立采样 `preFinishInteractive`。
