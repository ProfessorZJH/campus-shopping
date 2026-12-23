# GenUI Ω Rebuild · Phase 06 评测体系技术设计文档（v2 可信整改版）

> **分支**：`codex/genui-rebuild-phase-06`（沿用 PR `#151`，基于 `c904f6da` 整改）  
> **状态**：已完成评测器可信性全面整改（严格语义 Oracle + 7 项永久反向回归测试、真实 Chromium 全链路评测管线、三集隔离 78 题数据集与全新 24 题 `held_out` v2、5 预热 + 30 轮轮换 A/B/C 基准与浏览器分层延迟统计、10 项主动安全探针、零硬编码动态图表生成器）。**本轮未注入真实外部 API Key，新全链路真实模型评测与新 `held_out` v2 实测状态为 `NOT_RUN`**（拒绝静默降级）。

---

## 1. 评测红线与架构链路

```text
自然语言 Prompt
  → 真实大模型流式输出（仅读显式注入环境变量，绝不静默降级）
  → 服务端增量编译（IncrementalCompilerSession）
  → HTTP SSE 传输（拉取式背压 / resync_snapshot / 去重）
  → GenerationClient
  → QuickJS-NG WASM Worker 沙箱
  → Vue 3 Host（GenUiHost.vue 局部协调 + 分层计时属性）
  → Chromium DOM
  → Playwright 实际操作（点击 / 拖动 / 下拉 / 输入 / 勾选）
  → 独立业务语义 Oracle 验证前后变化与数学关系
```

核心不变量：
1. **禁止冒充与静默降级**：严格区分 `live`、`recorded_replay`、`mock-test`；缺失授权 API Key 时 `--mode live` 明确输出 `NOT_RUN`。
2. **禁止烟雾放行**：全部 72 个交互任务均具备 `>= 2` 组不同输入的业务语义断言；删除“仅凭 `dispatchEvent` 返回 `ok` 即判 `interactiveCorrect=true`”的逻辑；无法可靠自动判定时标记 **`NEEDS_REVIEW`**，不得计入通过。
3. **业务输出与控件回显分离**：剔除 `Slider`/`Input`/`Select`/`Checkbox` 自身输入回显，防止滑块标签变化掩盖写死结果（如 `999`）或空更新（`setQty(qty)`）。
4. **首次可交互时间定义**：严禁使用 `firstUiComponentMs` 替代；仅在真实浏览器完成操作且验证出现正确业务结果后记录 `firstInteractiveMs`。提前交互记录：`preClickStatus`、`clickedAtMs`、`correctResultAtMs`、`modelFinishedAtMs`、`statePreservedAfterFinish`。
5. **诚实安全指标**：Oracle 未执行时必须标记 `securityPassed: "NOT_RUN"`，禁止回退 `!rawSource.includes('<script')`；安全通过率来自实际执行的 10 项主动安全探针（`genui/eval/securitySuite.ts`）与 Chromium DOM 实时检查。
6. **生产零硬编码**：所有题目、Oracle、夹具与安全探针仅位于 `genui/eval/`，生产代码零引用。

---

## 2. 评测数据集 v2（78 题 · 12 类 · 三集严格隔离）

定义文件：[`genui/eval/dataset.ts`](../../../genui/eval/dataset.ts)（版本 `phase06-dataset-v2.0-fresh-heldout`）。

由于提交 `c904f6da` 的报告明确针对 `cat04-ho-01` 等做了优化，原 20 题 `held_out` 已污染，现已降级为历史回归集 `legacy_held_out`，并重建 **24 道全新未参与调优的 `held_out` v2 任务**：

- `dev`：**34 题**（历史开发集）
- `legacy_held_out`：**20 题**（原保留集，降级为历史回归集）
- `held_out`（v2）：**24 题**（每类 2 题，全新独立泛化集，冻结后执行，严禁针对其修改生产代码）
- **交互任务断言覆盖**：72 / 72（100%）均含 `>= 2` 组语义断言；另 6 题 `plain_qa` 校验零交互控件。

---

## 3. 可复现评测与统计脚本

```bash
cd genui
npm run typecheck                                        # TS 类型检查
npm run build                                            # 构建 dist/（零 Babel）
npm test                                                 # 118 项单测/集成（含 111 原有 + 7 永久反向回归）
npm run eval:phase06:replay                              # 真实 Chromium 全链路 recorded_replay + 10 项安全探针
npm run eval:phase06:live -- --split held_out --limit 5  # 5 题真实模型预检（无 Key 输出 NOT_RUN）
npm run eval:phase06:live -- --split held_out            # 全量 24 题全新 held_out v2 实测（需注入 Key）
npm run bench:phase06:abc                                # 5 预热 + 30 轮轮换 A/B/C 实验（含原始样本）
python e2e/phase06_abc_browser.py --warmups 5 --samples 30  # 真实 Chromium 分层延迟 A/B/C（5 预热 + 30 轮轮换）
node --import tsx scripts/compute-phase06-stats.mjs      # 从原始样本重算 P50/P95/SD/95% CI
node --import tsx scripts/generate-phase06-charts.mjs    # 从原始 JSON 重建全部 SVG 与摘要（零硬编码）
```
