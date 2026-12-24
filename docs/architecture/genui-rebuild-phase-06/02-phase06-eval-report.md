# GenUI Ω Rebuild · Phase 06 评测可信性与真实模型全链路验收报告（PR #151）

> **分支**：`codex/genui-rebuild-phase-06`（沿用 PR `#151`）  
> **日期**：2026-12-24  
> **核心结论**：已完成全部评测可信性整改、静态标题＋无关动态变化漏洞修复、`burst/normal/slow` 三档流速提前交互分析，**并已使用冻结代码/Prompt（`14691bf7`）在真实 `deepseek-chat` + 真实 Chromium 浏览器全链路上完成 5 题预检、34 题开发集、24 题全新独立保留集 `held_out` v2 全量验收**（总计 **$0.1277 USD** / `189,495` tokens）。所有失败、`NEEDS_REVIEW` 与 1 例静态文案安全告警均如实报告，**零针对 `held_out` v2 的代码/Prompt 调优**。

---

## 1. 真实模型浏览器全链路验收（`live` · 冻结版本 `14691bf7` · `deepseek-chat`）

> 密钥仅存放在严格被 `.gitignore` 忽略的私有 `genui/.env`，通过 `node --env-file=.env` 注入进程内存；所有入库证据均通过密钥正则扫描（`hits=0`）。  
> 完整链路：`DeepSeek API → 增量编译 → HTTP SSE → GenerationClient → QuickJS Worker → Vue Host (GenUiHost) → Chromium DOM → Playwright 实操 → 业务语义 Oracle 校验`。

### 1.1 5 题预检 / 34 题开发集 / 24 题全新独立保留集（核心指标）

| 指标 | 项目目标 | 5 题预检 (`dev`) | **34 题开发集 (`dev`)** | **24 题全新 `held_out` v2** |
|---|---:|---:|---:|---:|
| 总 `PASS / FAIL / NEEDS_REVIEW` | — | `4 / 0 / 1` | **`22 / 7 / 5`** | **`16 / 4 / 4`** |
| 首次编译成功率 | 追踪参考 | `100.0% (5/5)` | **`94.1% (32/34)`** | **`91.7% (22/24)`** |
| 最终编译成功率 | `>= 95%` | `100.0% (5/5)` | **`100.0% (34/34)`** | **`100.0% (24/24)`** |
| 最终渲染成功率 | `>= 95%` | `100.0% (5/5)` | **`100.0% (34/34)`** | **`100.0% (24/24)`** |
| 严格交互正确率 | `>= 90%` | `80.0% (4/5)` | **`62.5% (20/32) [NR=5]`** | **`68.2% (15/22) [NR=4]`** |
| 生成结束前可操作比例（三不等式） | `>= 90%` | `80.0% (4/5)` | **`71.9% (23/32)`** | **`77.3% (17/22)`** |
| 普通问答不强制生成 UI | `100%` | `N/A (0/0)` | **`100.0% (2/2)`** | **`100.0% (2/2)`** |
| 安全测试（DOM + 源码，`NOT_RUN=0`） | `100%` | `100.0% (5/5)` | **`100.0% (34/34)`** | **`95.8% (23/24)`*** |
| QuickJS 内部执行 P50 / P95 | — | `1.3 / 4.8ms` | **`3.5 / 6.7ms`** | **`3.9 / 7.6ms`** |
| 浏览器内部 Event→DOM P50 / P95 | — | `3.6 / 19.5ms` | **`6.8 / 18.5ms`** | **`6.4 / 21.2ms`** |
| 浏览器内部 Event→Paint P50 / P95 | `<= 100ms` | `11.3 / 22.8ms` | **`12.9 / 39.5ms`** | **`13.3 / 25.5ms`** |
| 外部 Playwright E2E P50 / P95** | `<= 100ms` | `32.1 / 338.3ms` | **`34.3 / 5027.0ms`** | **`32.9 / 5021.5ms`** |
| Token / 估算费用（USD） | — | `13,144 / $0.008812` | **`103,254 / $0.070715`** | **`73,097 / $0.048151`** |

*\*注：`held_out` v2 的 1 例安全告警为 `v2-cat10-ho-02`（Web 安全指南长文）在解释防 XSS/CSRF 原理的正文里提及了 `"new Function"` 字样（DOM 违例数为 `0`），按严格静态规则如实计入告警，不放宽规则。*  
*\*\*注：外部 Playwright E2E P95 含断言失败任务等待 5s 超时的样本（未删除任何慢样本）；稳态有效交互 P50 仅 `32.9 ~ 34.3ms`，浏览器内部 Event→Paint P95 仅 `25.5 ~ 39.5ms`。*

- **脱敏原始逐题证据（含源码、`stepReports`、时间线、Token、费用）**：
  - [`evidence/phase06-live-preflight-5.json`](evidence/phase06-live-preflight-5.json)
  - [`evidence/phase06-live-dev-34.json`](evidence/phase06-live-dev-34.json)
  - [`evidence/phase06-live-heldout-v2-24.json`](evidence/phase06-live-heldout-v2-24.json)
- **动态图 7**：[`figures/07-live-frozen-dev-vs-heldout-v2.svg`](figures/07-live-frozen-dev-vs-heldout-v2.svg)
- **真实模型 `dev` 输出浏览器截图（仅渲染已保存的 `dev` 结果，未碰 `held_out`）**：
  - [`screenshots-live/01-live-deepseek-budget-calc.png`](screenshots-live/01-live-deepseek-budget-calc.png)
  - [`screenshots-live/02-live-deepseek-laptop-weights.png`](screenshots-live/02-live-deepseek-laptop-weights.png)
  - [`screenshots-live/03-live-deepseek-thesis-checklist.png`](screenshots-live/03-live-deepseek-thesis-checklist.png)

### 1.2 叶子 diff 修复后对冻结 `14691bf7` 输出的离线复审（不替代上方冻结成绩）

原始记录：[`evidence/phase06-live-leafdiff-reaudit.json`](evidence/phase06-live-leafdiff-reaudit.json)（零新 API 调用）：
- `dev` (34)：冻结 `22 PASS / 7 FAIL / 5 NEEDS_REVIEW` → 叶子 diff 严格复审 **`20 PASS / 11 FAIL / 3 NEEDS_REVIEW`**
- `held_out` v2 (24)：冻结 `16 PASS / 4 FAIL / 4 NEEDS_REVIEW` → 叶子 diff 严格复审 **`15 PASS / 6 FAIL / 3 NEEDS_REVIEW`**（新增拦截 `v2-cat03-ho-02` 的 `STATIC_MATCH_UNCHANGED`）

---

## 2. 本轮修复：静态标题＋无关动态变化漏洞（叶子节点 multiset diff）

### 2.1 先复现失败（修改前在 `14691bf7` 上运行）

永久回归测试：[`genui/tests/phase06-static-header-regression.test.ts`](../../../genui/tests/phase06-static-header-regression.test.ts)。

在 `14691bf7` 上执行结果 **`2 failed (2)`**：
- 静态 `MySQL索引测验 得分0/3` ＋ `{"香蕉"+n}` ＋ `A/B/C` → 误通过 `cat07-dev-02`
- 静态 `论文提交 格式 引用 查重 进度0%` ＋ `{"香蕉"+n}` ＋ `A/B/C` → 误通过 `cat08-dev-02`

### 2.2 通用修复（禁止针对“香蕉”或标题打补丁）

同步修改 [`genui/eval/oracle.ts`](../../../genui/eval/oracle.ts) 与 [`genui/e2e/phase06_browser_runner.py`](../../../genui/e2e/phase06_browser_runner.py)：
- 提取离散业务输出叶子节点 `collectBusinessLeaves`（将 `Metric` / `Progress` / `Alert` / `Badge` 的 label+value 合并为单叶子保留语义绑定，同时与静态标题分离）。
- 计算操作前后多重集差集 `computeChangedLeaves(beforeLeaves, afterLeaves)`。
- `expectMatch` / `expectAnyContain` 必须在**实际发生变化的叶子文本**中命中；`expectContain` 至少有 1 个预期值命中变化文本；仅命中未改变的静态标题一律判 `STATIC_MATCH_UNCHANGED` 失败。
- 修复后：**`phase06-static-header-regression.test.ts` 2/2 PASS**，全量单测 **20 文件 / 123 测试 PASS**，叶子 diff 版 `eval:phase06:replay` **`6/6 PASS`**。

---

## 3. 提前交互率复现差异排查（`burst / normal / slow` 三档流速矩阵）

独立审查复现 2/5 而 PR 复现 5/5 的根本原因：**默认 `recorded_replay` 非预算用例仅 `3ms/chunk`，总流式时长极短（~90–180ms）**。在 CPU 稍忙时，Playwright 页面加载与挂载完成时流已自然结束（UI 早已具备交互能力，但自动化客户端来晚了）。

三档流速实测（[`evidence/phase06-rates-eval.json`](evidence/phase06-rates-eval.json)，完整报告 4 个时间戳，**不延长默认生成时间、不删除慢/晚样本**）：

| 流速档位 | 每片延迟 | 提前交互率 | 结论（对比 4 个时间戳） |
|---|---:|---:|---|
| **`burst`** | `1ms` | **`1/5` (20%)** | `cat01/02/04/09` 的 `uiFirstCapableMs`（17–124ms）均早于 `serverFinishedAtMs`（176–204ms），但 Playwright 到达点击时间（207–317ms）已晚于流结束；仅长文 `cat10-dev-02`（1582ms）命中 `early=True` |
| **`normal`** | `20ms` | **`5/5` (100%)** | 5/5 均严格满足 `clickedBeforeFinish=true`、`resultBeforeFinish=true`、`statePreservedAfterFinish=true` |
| **`slow`** | `60ms` | **`5/5` (100%)** | 5/5 均严格满足三不等式；`cat04-dev-01` 的外部 `browserClickToDomMs` 升至 `549.458ms` 而内部 `internalEventToDomMs` 恒定 `2.65ms`，证实长尾来自流中分片等待而非渲染/沙箱开销 |

---

## 4. 保留的历史实验与性能数据（严格区分来源）

1. **历史 `c904f6da` `live-54-v2` 离线重审**（零新 API，[`evidence/phase06-legacy-v2-reaudit.json`](evidence/phase06-legacy-v2-reaudit.json)）：`34/54 PASS`、`17 FAIL`、`3 NEEDS_REVIEW`；原 `legacy_held_out` 为 `13/20 PASS`（已降级为历史回归集）。
2. **受控 A/B/C 渲染架构实验**（`recorded_replay`，5 预热 + 30 轮轮换，360 原始样本，`allEquivalent=true`，[`evidence/phase06-abc-benchmarks.json`](evidence/phase06-abc-benchmarks.json) + [`evidence/phase06-abc-stats.json`](evidence/phase06-abc-stats.json)）。
3. **Chromium SSE 合并策略对比**（`browser_coalesce_strategy_comparison`，5 预热 + 30 轮轮换，90 原始样本，[`evidence/phase06-abc-browser-benchmarks.json`](evidence/phase06-abc-browser-benchmarks.json)）——明确声明仅对比 `batch / coalesce=0 / coalesce=35`，不是三种完整渲染架构对比。
4. **主动安全探针套件**（[`evidence/phase06-security-suite.json`](evidence/phase06-security-suite.json)）：**10/10 (100.0%)** 拦截。
5. **动态零硬编码 SVG 与摘要**：[`figures/`](figures/)、`evidence/generated-summary.md`（由 `generate-phase06-charts.mjs` 直接从 JSON 生成）。

---

## 5. 全量验证层级汇总

| 检查项 | 实际层级 | 结果 |
|---|---|---|
| `npm run typecheck` | `build` | **PASS**（0 错误） |
| `npm test`（`genui/`） | `unit/integration` | **PASS**（20 文件 / **123 测试**，含原 121 + 新 2 静态标题回归） |
| `npm run eval:phase06:replay`（叶子 diff 版） | `e2e (recorded_replay)` | **6/6 PASS**（0 `NEEDS_REVIEW`、5/5 `early=True`、内部 DOM `2.3~3.25ms`） |
| `eval-phase06-rates.mjs` | `e2e (recorded_replay)` | **`burst`: 1/5、`normal`: 5/5、`slow`: 5/5** |
| `eval:phase06:live -- --split dev --limit 5` | `live` (`deepseek-chat`) | **4 PASS / 0 FAIL / 1 NR**（`$0.008812`） |
| `eval:phase06:live -- --split dev` (34 题) | `live` (`deepseek-chat`) | **`22 PASS / 7 FAIL / 5 NR`**，编译/渲染/安全 34/34（`$0.070715`） |
| `eval:phase06:live -- --split held_out` (24 题) | `live` (`deepseek-chat`) | **`16 PASS / 4 FAIL / 4 NR`**，编译/渲染 24/24，安全 23/24（`$0.048151`） |
| 主动安全探针套件 | `unit/integration (security)` | **10/10 PASS** |
