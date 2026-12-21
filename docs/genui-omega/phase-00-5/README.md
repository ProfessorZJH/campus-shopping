# Project GenUI Ω · Phase 00.5 — 开源生成式 UI 引擎复用评估与实证选型

> **实验分支**：`feat/genui-omega-phase-00-5-engine-evaluation`（基于 Phase 00.1 终态 `5a06f25e`；`origin/main` 基线 `24108752`）  
> **唯一首选结论**：**Route C — `@openuidev/lang-core@1.3.1`（MIT）+ 中央零信任权威水合与安全闸门 + Vue 3.5 薄适配层**（详细论证与淘汰理由见 [07-architecture-decision.md](07-architecture-decision.md)）。

---

## 交付物索引

| # | 文档 / 资产 | 说明 |
| :-: | :--- | :--- |
| 01 | [01-current-architecture.md](01-current-architecture.md) | 现行 GenUI v2（Route A）15 项能力摸底、平台不变量与 3 大结构天花板 |
| 02 | [02-open-source-audit.md](02-open-source-audit.md) | OpenAI Intelligent UI、`thesysdev/openui@cf219d9`、`a2ui-project/a2ui@1ff5fda` 源码级四象限审计 |
| 03 | [03-compatibility-matrix.md](03-compatibility-matrix.md) | Route A / B / C / D / E 十五项核心能力、许可证、真实 Vite 打包体积与零信任集成摩擦矩阵 |
| 04 | [04-poc-implementation.md](04-poc-implementation.md) | 隔离可运行 PoC（[experiments/genui-engine-eval/](../../../experiments/genui-engine-eval/)）架构、命令与工程踩坑实录 |
| 05 | [05-benchmark-results.md](05-benchmark-results.md) | DeepSeek + Gemini 432 轮（18 场景 × 3 重复）真实流式实测与 Playwright Chromium 5 路线交互/落库结果 |
| 06 | [06-failure-analysis.md](06-failure-analysis.md) | 全量失败样本 5 维归因与典型案例解剖（含零示例 vs 单示例、A2UI 截断与版本陷阱、菱形 DAG 炸弹） |
| 07 | [07-architecture-decision.md](07-architecture-decision.md) | 按 7 维优先级的唯一首选架构决策（ADR-GENUI-OMEGA-005）、四路线淘汰理由与缺失证据诚实披露 |
| 08 | [08-migration-plan.md](08-migration-plan.md) | Phase 01 ～ Phase 02 分阶段渐进迁移蓝图、安全门禁与即时回滚策略（本轮不提前执行 Phase 01） |
| — | [benchmark/](benchmark/) | 18 场景定义（`scenarios_18.json`）、真实隔离 MySQL 46 SKU 快照（`catalog_snapshot.json`）、可复现双模型与浏览器脚本及脱敏原始结果 JSON |
| — | [evidence/](evidence/) | 5 条路线真实 Playwright Chromium 桌面截图（`route-{a,b,c,d,e}-desktop.png`）与自动化交互录屏（`phase00-5-chromium-run.webm`） |
