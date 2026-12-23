# GenUI Ω Rebuild · Phase 06 评测可信性整改报告（PR #151）

> **分支**：`codex/genui-rebuild-phase-06`（基于 `c904f6da` 整改）  
> **日期**：2026-12-23  
> **核心结论**：已完成全部评测器可信性整改与永久反向回归测试，**揭穿了 `c904f6da` 烟雾评测的虚假高分**（原称 `49/54` / `held_out 20/20`；在新严格语义 Oracle 离线重审下实为 **`34/54 PASS`、`17 FAIL`、`3 NEEDS_REVIEW`**，原 `legacy_held_out` 仅 **`13/20 PASS`**）。本轮**未优化 Prompt、未修改生产编译/沙箱逻辑**；因当前 shell 未注入授权 LLM API Key，新全链路浏览器 **5 题预检与 24 题全新 `held_out` v2 真实模型评测诚实标记为 `NOT_RUN`**。

---

## 1. 第一项：彻底修复 Oracle 误判与永久回归测试

### 1.1 先复现失败（修改 `oracle.ts` 前在 `c904f6da` 上运行）

永久回归测试文件：[`genui/tests/phase06-oracle-regression.test.ts`](../../../genui/tests/phase06-oracle-regression.test.ts)。

在修复前的 `c904f6da` 上执行 `npx vitest run tests/phase06-oracle-regression.test.ts`，结果 **`6 failed | 1 passed (7)`**，准确复现独立审查反例：
- 错误 AA 分摊器（计算金额写死 `999` + 按钮 `setPeople(people)` 无状态变化）→ 旧评测器返回 `interactiveCorrect: true`（**FAIL**）
- 错误公式 AA 分摊器（`total * people`）→ 旧评测器返回 `interactiveCorrect: true`（**FAIL**）
- 空事件处理器 `() => {}` → 旧评测器返回 `interactiveCorrect: true`（**FAIL**）
- 动态表单断链（切换选项 UI 不变、静态文本同时含“个人参赛 团队参赛”）→ 旧评测器返回 `interactiveCorrect: true`（**FAIL**）
- 缺少语义断言的烟雾用例 → 旧评测器返回 `interactiveCorrect: true` 而非 `NEEDS_REVIEW`（**FAIL**）

### 1.2 核心修复与新测试结果

- **删除** `oracle.ts` 中“仅凭 `dispatchEvent` 返回 `ok` 即判 `interactiveCorrect=true`”的烟雾逻辑；交互步骤 `< 2` 时一律返回 `status: "NEEDS_REVIEW"`、`passed: false`。
- **全部 72 个交互任务**（`dev` 34 / `legacy_held_out` 20 / 全新 `held_out` v2 24，共 78 题含 6 题 `plain_qa`）均建立 **至少 2 组不同输入** 的业务语义断言与前后变化校验。
- **分离业务输出节点与控件自身回显**：防止滑块标签变化掩盖 `999` 固定输出或空更新；若滑块显式目标值恰等于模型默认值，自动扰动至有效异值以保证真正验证状态转移。
- **修复后回归测试**：`tests/phase06-oracle-regression.test.ts` **7/7 PASS**；全量单测 **18 文件 / 118 测试 PASS**（完整保留原有 111 项测试 + 新增 7 项反向回归测试）。

---

## 2. 历史 `c904f6da` 输出在新严格 Oracle 下的离线重审（诚实对照）

> **声明**：以下为对仓库内已有 `c904f6da` `live-54-v2/*.mdx` 历史模型输出的**离线重审**（零新 API 调用），原始逐题对比见 [`evidence/legacy-live-54-v2-records.json`](evidence/legacy-live-54-v2-records.json) 与 [`evidence/phase06-legacy-v2-reaudit.json`](evidence/phase06-legacy-v2-reaudit.json)。

| 指标 | 旧烟雾口径 (`c904f6da`) | **新严格语义 Oracle 重审** | 变化说明 |
|---|---:|---:|---|
| 总通过 / 失败 / 待复核 | 49 / 5 / 0 | **34 / 17 / 3** | 12 题暴露 `NO_OP`/方向/断言问题，3 题 `NEEDS_REVIEW` |
| 原 `held_out`（现 `legacy_held_out`, 20 题） | 20/20 (100.0%) | **13 PASS / 5 FAIL / 2 NEEDS_REVIEW** | 原保留集已污染且虚假满分，现已降级为历史回归集 |
| 交互任务正确率 | 92.0% (46/50) | **62.0% (31/50) [NEEDS_REVIEW=3]** | 未再放行无业务结果变化的空交互 |
| 安全测试通过率 | 100.0% (54/54) | **100.0% (51/51) [NOT_RUN=3]** | 3 题渲染失败未运行 Oracle，按规则标记 `NOT_RUN`（门禁 `FAIL`） |
| 普通问答不强制 UI | 75.0% (3/4) | **75.0% (3/4)** | 保持不变 |

*注：重审过程中通过读取原始 `.mdx` 修正了 3 处过约束 Oracle 问题（`cat01-dev-02` 目标值恰等于模型默认值 `1200`、`cat04-dev-01` 静态介绍文案含“团队”、`cat09-dev-01` 强行硬编码夹具单价 `18/12` 及 `|\\+` 正则抢占），其余 17 项失败与 3 项 `NEEDS_REVIEW` 均如实保留。*

---

## 3. 第二项：真实浏览器全链路评测管线与 `recorded_replay` 实测

已重构 [`genui/scripts/eval-phase06.mjs`](../../../genui/scripts/eval-phase06.mjs) 与新增 [`genui/e2e/phase06_browser_runner.py`](../../../genui/e2e/phase06_browser_runner.py)，打通完整浏览器链路：

`Model/Replay → 增量编译 → HTTP SSE → GenerationClient → QuickJS Worker → Vue Host (GenUiHost) → Chromium DOM → Playwright 实际操作 → 业务结果核验`

- 禁止使用 `firstUiComponentMs` 替代 `firstInteractiveMs`。
- `GenUiHost.vue` 仅新增只读计时属性（`data-genui-sandbox-ms` / `data-genui-worker-rt-ms` / `data-genui-worker-comm-ms` / `data-genui-reconcile-ms` / `data-genui-dom-ms`），零安全边界变化。
- **真实浏览器 `recorded_replay` 全链路实测**（[`evidence/phase06-replay-eval.json`](evidence/phase06-replay-eval.json)）：
  - **6/6 PASS**（5/5 交互任务实现生成结束前提前交互 `early=True` 且 `statePreservedAfterFinish=true`）
  - 示例 `cat01-dev-01`：`preClickStatus="STREAMING"`, `clickedAtMs=899.765`, `correctResultAtMs=999.647`, `modelFinishedAtMs=1003.831`, `statePreservedAfterFinish=true`, `browserClickToDomMs=99.882`
  - 示例 `cat10-dev-02`（~5k 长文档）：`firstUiMs=5ms` vs 真实浏览器 **`firstInteractiveMs=373.215ms`** vs `totalMs=2327.567ms`；QuickJS 内部耗时 **`0.6ms`**、Worker 通信 **`0.7ms`**、DOM 更新 **`0.2ms`**、Playwright 端到端点击到 DOM **`103.739ms`**（含 25ms 轮询间隔）。
  - 诚实门禁：`interactionLatencyP95 = 107.992ms (n=10)` 略超 `100ms` 阈值，**按实际测量如实记为未达标**，不修改阈值。
- **新全链路真实模型评测（5 题预检）**：当前 shell 未注入授权 API Key，执行输出 `status: "NOT_RUN"`、`securityPassed: "NOT_RUN"`（见 [`evidence/phase06-live-preflight-v2.json`](evidence/phase06-live-preflight-v2.json)）。

---

## 4. 第三项：重建独立保留集（78 题 · 12 类 · 三集隔离）

冻结元数据（来自 `phase06-live-preflight-v2.json`）：
- `datasetVersion`: `phase06-dataset-v2.0-fresh-heldout`
- `datasetSha256`: `27b2925c8c020b6f`
- `oracleSha256`: `4259a8507b6276f8`
- `promptVersion`: `genui-prompt/1.0.0`（`promptSha256`: `8e8f548ebf25a074`，本轮零改动）

| 分区 | 题数 | 用途 |
|---|---:|---|
| `dev` | 34 | 历史开发集 |
| `legacy_held_out` | 20 | 原保留集（因 `c904f6da` 曾针对 `cat04-ho-01` 等调优，降级为历史回归集） |
| `held_out`（v2） | **24** | 全新未参与调优的独立保留集（12 类 × 2 题），冻结待注入 Key 后实测 |

---

## 5. 第四项：性能实验（5 轮预热 + 30 轮轮换正式采样）

### 5.1 受控 A/B/C 编译/协议实验（Node, `chunkDelayMs=0`, 360 原始样本）

原始数据：[`evidence/phase06-abc-benchmarks.json`](evidence/phase06-abc-benchmarks.json)｜统计脚本产出：[`evidence/phase06-abc-stats.json`](evidence/phase06-abc-stats.json)｜**语义等价性：`allEquivalent = true`**。

| 用例 | 方案 | n | 编译总耗时 P50/P95/SD (ms) | 重解析字符 | 传输载荷 (B) | Patch Ops | 首次可交互 P50 (ms) |
|---|---|---:|---|---:|---:|---:|---:|
| `rec-budget-1000` | A (`batch_once`) | 30 | 0.96 / 2.386 / 0.397 | 700 | 3,314 | 13 | 2.808 |
| `rec-budget-1000` | B (`stream_full_recompile`) | 30 | 5.8 / 8.468 / 1.139 | 4,348 | 28,032 | 84 | 8.336 |
| `rec-budget-1000` | **C (`stream_incremental_patch`)** | 30 | **3.877 / 5.836 / 0.729** | **2,490** | **17,450** | **16** | **6.55** |
| `rec-laptop-weights` | A (`batch_once`) | 30 | 0.944 / 5.975 / 1.346 | 1,142 | 3,659 | 9 | 2.807 |
| `rec-laptop-weights` | B (`stream_full_recompile`) | 30 | 6.697 / 48.971 / 14.447 | 9,818 | 37,964 | 71 | 7.335 |
| `rec-laptop-weights` | **C (`stream_incremental_patch`)** | 30 | **3.054 / 19.859 / 4.907** | **5,108** | **11,928** | **16** | **3.767** |
| `rec-dual-calc-chart` | A (`batch_once`) | 30 | 4.16 / 8.933 / 1.838 | 848 | 3,484 | 11 | 12.22 |
| `rec-dual-calc-chart` | B (`stream_full_recompile`) | 30 | 32.186 / 40.023 / 4.905 | 6,416 | 36,914 | 94 | 28.892 |
| `rec-dual-calc-chart` | **C (`stream_incremental_patch`)** | 30 | **22.328 / 29.769 / 3.435** | **3,830** | **20,972** | **31** | **21.999** |
| `rec-long-mixed` (~5k) | A (`batch_once`) | 30 | 3.222 / 3.845 / 0.389 | 6,131 | 20,003 | 8 | 13.242 |
| `rec-long-mixed` (~5k) | B (`stream_full_recompile`) | 30 | 189.6 / 198.559 / 12.295 | 243,411 | 853,233 | 512 | 14.155 |
| `rec-long-mixed` (~5k) | **C (`stream_incremental_patch`)** | 30 | **70.84 / 77.254 / 5.571** | **229,085** | **761,590** | **155** | **13.135** |

### 5.2 真实 Chromium 分层延迟 A/B/C（5 预热 + 30 轮轮换，90 原始样本）

原始数据：[`evidence/phase06-abc-browser-benchmarks.json`](evidence/phase06-abc-browser-benchmarks.json)。

| 方案 | n | QuickJS 沙箱 P50/P95/SD (ms) | Worker 通信 P50/P95/SD (ms) | Reconcile P50 (ms) | DOM 更新 P50 (ms) | 真实点击到 DOM P50/P95/95% CI (ms) |
|---|---:|---|---|---:|---:|---|
| `A_batch_coalesce` | 30 | 4.2 / 5.1 / 0.485 | 2.2 / 3.4 / 0.536 | 0.1 | 0.4 | 48.412 / 67.184 / [47.584, 54.692] |
| `B_stream_eager_flush` | 30 | 3.4 / 4.6 / 0.616 | 2.2 / 3.5 / 0.533 | 0.1 | 0.5 | 48.954 / 84.453 / [47.911, 58.674] |
| **`C_stream_incremental_patch`** | 30 | **3.7 / 4.4 / 0.601** | **2.0 / 2.4 / 0.444** | **0.1** | **0.4** | **48.727 / 59.165 / [46.755, 52.091]** |

---

## 6. 第五项：修复安全指标与主动安全探针

- 已彻底删除 `eval-phase06.mjs` 中 `!rawSource.includes('<script')` 假通过回退（及原 `runReplay` 中的未定义变量 bug）。
- Oracle 未运行时严格记录 `securityPassed: "NOT_RUN"`，且门禁不允许通过。
- 新增 10 项主动安全探针 [`genui/eval/securitySuite.ts`](../../../genui/eval/securitySuite.ts)，覆盖 `<script>`、`<iframe>`、`eval()`、`new Function()`、`dangerouslySetInnerHTML`、`v-html`、原型污染、QuickJS 死循环中断、`fetch()` 隔离、伪造 `eventId` 拒绝，实测 **`10/10 (100.0%)` 全部拦截**（[`evidence/phase06-security-suite.json`](evidence/phase06-security-suite.json)）。

---

## 7. 第六项：零硬编码图表与可复核证据清单

[`genui/scripts/generate-phase06-charts.mjs`](../../../genui/scripts/generate-phase06-charts.mjs) 已移除全部硬编码通过率、题数与费用，所有 SVG 与摘要表 [`evidence/generated-summary.md`](evidence/generated-summary.md) 均由原始 JSON 动态计算生成：

- [`figures/01-abc-reparsed-chars.svg`](figures/01-abc-reparsed-chars.svg)
- [`figures/02-abc-wire-bytes.svg`](figures/02-abc-wire-bytes.svg)
- [`figures/03-abc-first-interactive-ms.svg`](figures/03-abc-first-interactive-ms.svg)
- [`figures/04-dataset-coverage.svg`](figures/04-dataset-coverage.svg)
- [`figures/05-deepseek-live-v1-vs-v2.svg`](figures/05-deepseek-live-v1-vs-v2.svg)（动态注明 `[历史旧口径]`）
- [`figures/06-browser-latency-breakdown.svg`](figures/06-browser-latency-breakdown.svg)

---

## 8. 验收状态与下一步（严格区分层级）

| 检查项 | 实际层级 | 结果 |
|---|---|---|
| `npm run typecheck` | `build` | **PASS**（0 错误） |
| `npm run build` | `build` | **PASS**（1.02s，零 Babel） |
| `npm test`（`genui/`） | `unit/integration` | **PASS**（18 文件 / **118 测试**，含原 111 + 新 7 反向回归） |
| `npm run eval:phase06:replay` | `e2e (recorded_replay)` | **6/6 PASS**（5/5 提前交互保留；点击 P95=107.992ms > 100ms 如实标未达标） |
| `python e2e/phase06_eval_e2e.py` | `e2e (recorded_replay)` | **5/5 PASS**（0 console/page errors） |
| `runActiveSecuritySuite` | `unit/integration (security)` | **10/10 PASS** |
| `npm run bench:phase06:abc` | `recorded_replay` (5+30 轮换) | **PASS**（360 原始样本，`allEquivalent=true`） |
| `python e2e/phase06_abc_browser.py` | `e2e (recorded_replay)` (5+30 轮换) | **PASS**（90 原始样本，分层延迟已统计） |
| `eval:phase06:live -- --split held_out --limit 5` | `live` | **`NOT_RUN`**（当前 shell 未注入授权 API Key，拒绝静默降级） |
| `eval:phase06:live -- --split held_out` (24 题全新保留集) | `live` | **`NOT_RUN`**（待 5 题预检及授权预算注入 Key 后执行） |
