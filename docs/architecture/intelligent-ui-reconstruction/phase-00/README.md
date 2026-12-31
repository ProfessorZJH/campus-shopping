# Campus Shopping — OpenAI Intelligent UI Reconstruction · Phase 00 交付物总索引

本目录完整交付 **Phase 00（目标架构冻结、历史资产审计与同条件对照实验）** 的全部技术研究、源码审计、三基线对照实验分析、视觉证据、目标架构 ADR、风险台账与独立反证审查文档。

> **阶段状态**：`READY_FOR_INDEPENDENT_REVIEW`（仅包含研究文档、长期架构治理契约与独立可复现实验脚本/数据；正式商城生产业务代码 **0 修改**，未进入 Phase 01）。

---

## 1. 长期共享架构防偏移治理文件（上级目录）

- `[../ARCHITECTURE-CHARTER.md](../ARCHITECTURE-CHARTER.md)` — 最高优先级目标架构冻结宪章（6.1–6.9 核心不变量与信息分类纪律）
- `[../CAPABILITY-MATRIX.md](../CAPABILITY-MATRIX.md)` & `[../CAPABILITY-MATRIX.json](../CAPABILITY-MATRIX.json)` — `IUI-ARCH-001` 至 `IUI-ARCH-016` 长期架构能力追踪矩阵（通过 `verify_capability_matrix.py` 自动一致性门禁）
- `[../REVIEW-CHECKLIST.md](../REVIEW-CHECKLIST.md)` — 架构防偏移与实验真实性独立审查清单
- `[../PR-ACCEPTANCE-TEMPLATE.md](../PR-ACCEPTANCE-TEMPLATE.md)` — 后续 Phase 01–05 阶段 PR 强制验收模板

---

## 2. Phase 00 十八份核心交付文档导航

| 序号 | 文档链接 | 核心内容与包含的强制架构图（Section 18） |
| :---: | :--- | :--- |
| **00** | `[00-executive-summary.md](00-executive-summary.md)` | Phase 00 全局执行摘要、三基线量化总表与资产处置结论 |
| **01** | `[01-openai-official-evidence.md](01-openai-official-evidence.md)` | OpenAI 官方《How we built Intelligent UI》原文全文核验与 `[Cat-A/B/C/D/UNKNOWN]` 事实边界 |
| **02** | `[02-open-source-source-audit.md](02-open-source-source-audit.md)` | `Disdjj/intelligent-ui-demo`、`open-intelligent-ui`、`openui`、`json-render`、`A2UI`、`apps-sdk-examples`、Google Research 等 8 项外部源码交叉审计 |
| **03** | `[03-repository-evolution.md](03-repository-evolution.md)` | PR `#142–#171` 完整 Git 血统考古、`#145–#151` 堆叠分支迁移核账 · **含图 #12（历史向目标迁移路线图）** |
| **04** | `[04-legacy-engine-asset-audit.md](04-legacy-engine-asset-audit.md)` | Baseline A (`e8d8f772`) 编译器、QuickJS Worker、协议与渲染器逐文件 10 维审计 · **含图 #2（旧版自研引擎真实调用链 vs 未接入死路径）** |
| **05** | `[05-current-openui-audit.md](05-current-openui-audit.md)` | Baseline B (`main`) 与 Baseline C (`PR #171`) 全栈源码审计 · **含图 #1（正式系统调用链）、图 #3（OpenUI 路径）、图 #4（PR #171 变化）、图 #11（权威商品与交易写边界）** |
| **06** | `[06-reproduction-results.md](06-reproduction-results.md)` | `P00-01`–`P00-07` 独立复现：5 种分片完整事件序列、换行阻塞分层、首帧三重误判、`1KB–256KB` 渐进复杂度与 `done` 重挂载清零 |
| **07** | `[07-three-baseline-experiments.md](07-three-baseline-experiments.md)` | Oracle 6 陷阱负向自检、实验 A（30 题确定性浏览器 90+12 次）与实验 B（真实 `gpt-4.1` 72 次轮换）同条件对照 |
| **08** | `[08-performance-and-interaction.md](08-performance-and-interaction.md)` | `T0–T12` 测量体系、TTFT / First Visible / First Interactive / Token / 成本 / 主线程死锁与带宽放大分析 |
| **09** | `[09-visual-evidence.md](09-visual-evidence.md)` | 29 张真实 Headless Chromium 多视口（1440/390/360）、深浅色、实模输出与关键缺陷现场截图索引 |
| **10** | `[10-architecture-gap-matrix.md](10-architecture-gap-matrix.md)` | OpenAI 公开基准 vs Baseline A / B / C 十六维差距矩阵 · **含图 #5（OpenAI 官方公开三层架构）** |
| **11** | `[11-target-architecture-adr.md](11-target-architecture-adr.md)` | 最终目标架构正式 ADR（全量覆盖 17 项强制决策）· **含图 #6（目标总架构）、图 #7（流式生成时序）、图 #8（提前交互并发时序）、图 #9（状态冲突协调）、图 #10（沙箱与宿主安全边界）** |
| **12** | `[12-reuse-rebuild-retire.md](12-reuse-rebuild-retire.md)` | `REUSE` / `REFACTOR` / `REBUILD` / `RETIRE` / `UNKNOWN` 五类模块级处置总账 |
| **13** | `[13-risk-register.md](13-risk-register.md)` | 15 项 P0 / P1 / P2 风险登记册（含精确行号、触发条件、复现步骤与目标解决阶段） |
| **14** | `[14-phase-roadmap.md](14-phase-roadmap.md)` | Phase 00 – Phase 05 分阶段重建路线图与能力 ID 交付边界 |
| **15** | `[15-independent-review.md](15-independent-review.md)` | Agent H 独立反证审查：盲测集 SHA-256 完整性核验、10 大预设判断逐一证伪与 17 项验收条件逐条核查 |
| **16** | `[16-known-limitations.md](16-known-limitations.md)` | OpenAI 闭源未披露边界（`[UNKNOWN]`）、小样本统计口径、时钟误差与盲测集单次生命周期说明 |
| **17** | `[17-phase-01-entry-criteria.md](17-phase-01-entry-criteria.md)` | Phase 01 准入前置门禁（G01-01..06）与定量性能/正确性红线 |

---

## 3. 可执行复现脚本与机器可读证据目录

全部复现脚本与脱敏 JSON/JSONL/CSV 实验输出位于：
- 脚本说明与一键复现命令：`[../../../../scripts/intelligent-ui-reconstruction/phase-00/README.md](../../../../scripts/intelligent-ui-reconstruction/phase-00/README.md)`
- 机器可读结果集：`scripts/intelligent-ui-reconstruction/phase-00/results/`
  - `baseline_manifest.json`
  - `environment_manifest.json`
  - `oracle_negative_tests.json`
  - `p00_reproductions.json`
  - `deterministic_benchmarks.json` & `deterministic_benchmarks.csv`
  - `live_model_benchmarks.json`、`live_model_benchmarks.jsonl` & `live_model_benchmarks.csv`
  - `phase00_master_summary.json`
