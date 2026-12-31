# Campus Shopping — OpenAI Intelligent UI Reconstruction · Phase 00 交付物总索引

本目录完整交付 **Phase 00（目标架构冻结、历史资产审计与同条件对照实验）** 的全部技术研究、源码审计、三基线对照实验分析、视觉证据、目标架构 ADR、风险台账与独立反证审查文档。

> **阶段状态**：`READY_FOR_INDEPENDENT_REVIEW`（仅包含研究文档、长期架构治理契约与独立可复现实验脚本/数据；正式商城生产业务代码 **0 修改**，未进入 Phase 01）。

---

## 1. 长期共享架构防偏移治理文件（上级目录）

- `[../ARCHITECTURE-CHARTER.md](../ARCHITECTURE-CHARTER.md)` — 最高优先级目标架构冻结宪章（6.1–6.9 核心不变量与信息分类纪律）
- `[../CAPABILITY-MATRIX.md](../CAPABILITY-MATRIX.md)` & `[../CAPABILITY-MATRIX.json](../CAPABILITY-MATRIX.json)` — `IUI-ARCH-001` 至 `IUI-ARCH-016` 长期架构能力追踪矩阵（通过 `verify_capability_matrix.py` 自动一致性门禁）
- `[../REVIEW-CHECKLIST.md](../REVIEW-CHECKLIST.md)` — 架构防偏移与实验真实性独立审查清单
- `[../PR-ACCEPTANCE-TEMPLATE.md](../PR-ACCEPTANCE-TEMPLATE.md)` — 后续 **Phase 01–12（13 阶段正式治理路线）** PR 强制验收模板

---

## 2. Phase 00 二十份核心交付文档导航（含 R1 & R2 整改回应总账）

| 序号 | 文档链接 | 核心内容与包含的强制架构图（Section 18） |
| :---: | :--- | :--- |
| **00** | `[00-executive-summary.md](00-executive-summary.md)` | Phase 00 全局执行摘要、三基线量化总表与资产处置结论 |
| **01** | `[01-openai-official-evidence.md](01-openai-official-evidence.md)` | OpenAI 官方《How we built Intelligent UI》原文全文核验与 `[Cat-A/B/C/D/UNKNOWN]` 事实边界 |
| **02** | `[02-open-source-source-audit.md](02-open-source-source-audit.md)` | `Disdjj/intelligent-ui-demo`、`open-intelligent-ui`、`openui`、`json-render`、`A2UI`、`apps-sdk-examples`、Google Research 等 8 项外部源码交叉审计 |
| **03** | `[03-repository-evolution.md](03-repository-evolution.md)` | PR `#142–#171` 完整 Git 血统考古、`#145–#151` 堆叠分支迁移核账 · **含图 #12（历史向目标迁移路线图）** |
| **04** | `[04-legacy-engine-asset-audit.md](04-legacy-engine-asset-audit.md)` | Baseline A (`e8d8f772`) 编译器、QuickJS Worker、协议与渲染器逐文件 10 维审计 · **含图 #2（旧版自研引擎真实调用链 vs 未接入死路径）** |
| **05** | `[05-current-openui-audit.md](05-current-openui-audit.md)` | Baseline B (`main`) 与 Baseline C (`PR #171`) 全栈源码审计 · **含图 #1（正式系统调用链）、图 #3（OpenUI 路径）、图 #4（PR #171 变化）、图 #11（权威商品与交易写边界）** |
| **06** | `[06-reproduction-results.md](06-reproduction-results.md)` | `P00-01`–`P00-07` 独立复现：5 种分片完整事件序列、换行阻塞分层、首帧三重误判、`1KB–256KB` 渐进复杂度与 `done` 重挂载清零 |
| **07** | `[07-three-baseline-experiments.md](07-three-baseline-experiments.md)` | 统一严格 Oracle v2.1.0 23+2 负向回归、L1 确定性（30 题 v2）、L2 实模回放（14 指标 + 3000tok 敏感性 + `#67` 隔离复现）、L3 实时并发流与 L4 正式页面/真库交易 |
| **08** | `[08-performance-and-interaction.md](08-performance-and-interaction.md)` | `T0–T12` 测量体系、零 sleep 首次可交互与 `Event-to-Paint`、$\Theta(N^3/(B\cdot c))$ op-count 证明与回环 TCP 实测字节 |
| **09** | `[09-visual-evidence.md](09-visual-evidence.md)` | **33 张**真实 Headless Chromium 截图（含 4 张未修改正式 `Guide.vue` D01 生命周期实测、多视口 1440/390/360 与深浅色矩阵） |
| **10** | `[10-architecture-gap-matrix.md](10-architecture-gap-matrix.md)` | OpenAI 公开基准 vs Baseline A / B / C 十六维差距矩阵 · **含图 #5（OpenAI 官方公开三层架构）** |
| **11** | `[11-target-architecture-adr.md](11-target-architecture-adr.md)` | 最终目标架构正式 ADR（全量覆盖 17 项强制决策与 13 阶段演进约束）· **含图 #6–#10** |
| **12** | `[12-reuse-rebuild-retire.md](12-reuse-rebuild-retire.md)` | `REUSE` / `REFACTOR` / `REBUILD` / `RETIRE` / `UNKNOWN` 五类模块级处置总账（13 阶段对齐） |
| **13** | `[13-risk-register.md](13-risk-register.md)` | 15 项 P0 / P1 / P2 风险登记册（含精确行号、触发条件、复现步骤与目标解决阶段） |
| **14** | `[14-phase-roadmap.md](14-phase-roadmap.md)` | **官方 13 阶段重建路线图（`Phase 00` – `Phase 12`）**、切流红线与能力 ID 交付边界 |
| **15** | `[15-independent-review.md](15-independent-review.md)` | Agent H 独立反证审查：盲测集 SHA-256 核验、10 大预设判断证伪、R1-09 七项独立反证攻击与 17 项验收条件核查 |
| **16** | `[16-known-limitations.md](16-known-limitations.md)` | OpenAI 闭源未披露边界（`[UNKNOWN]`）、L0–L4 分层边界、小样本统计口径、时钟误差与盲测集单次生命周期说明 |
| **17** | `[17-phase-01-entry-criteria.md](17-phase-01-entry-criteria.md)` | Phase 01（Markdown + JSX + JS 语言规范）准入前置门禁（G01-01..06） |
| **18** | `[18-r1-review-response.md](18-r1-review-response.md)` | 独立审查整改 R1（`R1-01`–`R1-09`）逐项回应、v1/v2 判分差异、降级原 PASS 明细与撤回结论清单 |
| **19** | `[19-r2-review-response.md](19-r2-review-response.md)` | **独立审查整改 R2（`R2-01`–`R2-08`）逐项回应：Oracle v3.0.0 整数分 SKU/结构化榜单反例、内容重算摘要防篡改、四层 `F02/F03` 归因、动画稳定审计、Sample `#67` 检查点与 v1/v2/v3 对比** |

---

## 3. 可执行复现脚本与机器可读证据目录（v1 & v2 完整保留 + v3 最新独立目录）

全部复现脚本与脱敏 JSON/JSONL/CSV 实验输出位于：
- 脚本说明与一键复现命令：`[../../../../scripts/intelligent-ui-reconstruction/phase-00/README.md](../../../../scripts/intelligent-ui-reconstruction/phase-00/README.md)`
- **预审原始归档（不可变只读）**：`scripts/intelligent-ui-reconstruction/phase-00/results/v1/`（10 份原始文件完整保留）
- **R1 整改归档（不可变只读）**：`scripts/intelligent-ui-reconstruction/phase-00/results/v2/`（含全部脱敏 `raw_captures/`、L4 正式 `Guide.vue` 与真库交易证据）
- **R2 整改最新独立结果集**：`scripts/intelligent-ui-reconstruction/phase-00/results/v3/`
  - `oracle_negative_tests_v3.json`（45 负向 + 5 正向）、`pipeline_cache_tests_v3.json`（15/15 内容完整性与防篡改）
  - `deterministic_benchmarks_v3.{json,csv}`（90 次运行，含 `F02/F03` 四层归因 `NOT_IMPLEMENTED` 与全 4 SKU `C04`/整数分 `E01`）
  - `sample67_reproduction_v3.json`（同步 `fsync` 分阶段检查点）、`animation_stability_audit.json`（Baseline B `E01` 动画收敛审计）
  - `l3_v2_compatibility_audit.json`（历史 v2 轨迹 `INSUFFICIENT_TRACE` 兼容审计）& `l3_realtime_streaming_v3.json`（6 次定向实时流补测）
  - `runs/{v3-v1cache-audit,v3-live-1400tok,v3-sensitivity-3000tok}/`（各自独立 `manifest.json` 含 `replayTracesSha256`、`replay_traces.jsonl`, `evaluations.jsonl`, `summary.{json,csv}`）
  - `r2_metrics_comparison.json` & `phase00_master_summary_v3.json`
