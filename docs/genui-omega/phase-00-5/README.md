# Project GenUI Ω · Phase 00.5 — 开源生成式 UI 引擎复用评估与实证选型

> **实验分支**：`feat/genui-omega-phase-00-5-engine-evaluation`（基于 Phase 00.1 终态 `5a06f25e`；`origin/main` 基线 `24108752`）  
> **最终唯一首选结论（Phase 00.5.1 复验定稿）**：**Route C — `@openuidev/lang-core@1.3.1`（MIT）+ 中央零信任权威水合与安全闸门 + Vue 3.5 薄适配层**（独立审查整改与最终复验结论见 [09-independent-review-response.md](09-independent-review-response.md) ～ [13-final-architecture-decision.md](13-final-architecture-decision.md)）。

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
| 09 | [09-independent-review-response.md](09-independent-review-response.md) | **Phase 00.5.1**：独立技术审查问题逐条复核与整改矩阵、历史过宽/不严谨结论诚实修订清单 |
| 10 | [10-corrected-benchmark-results.md](10-corrected-benchmark-results.md) | **Phase 00.5.1**：历史 v1 独立复算 + 432 次 v2 分层随机交错全量不截断基准 + 30 组同口径换品对照（取代 `197×`） |
| 11 | [11-semantic-validation.md](11-semantic-validation.md) | **Phase 00.5.1**：独立于解析器的 7 指标业务语义验收器（`semanticEvaluator.ts`）、9 组负向反例单测与 `slotId` 状态回归 |
| 12 | [12-browser-and-transaction-evidence.md](12-browser-and-transaction-evidence.md) | **Phase 00.5.1**：99 份真实 OpenUI 输出 Route B/C Vue Runtime 对照、强制 HTTP 严 CSP（含金丝雀）、600 次本地性能与 10 点真实 Java/MySQL 交易审计 |
| 13 | [13-final-architecture-decision.md](13-final-architecture-decision.md) | **Phase 00.5.1**：正面回答三大核心选型问题、五路线最终决策矩阵、历史兼容策略与 Phase 01 准入前置条件 |
| — | [benchmark/](benchmark/) | 18 场景定义、46 SKU 快照、v1 不可变原始数据、v2 零截断 `.json.gz`、独立复算脚本与 30 对换品/严 CSP/真交易原始结果 |
| — | [evidence/](evidence/) | 5 路线截图、Phase 00.5 与 Phase 00.5.1 严 CSP/交易录屏（`phase00-5-1-strict-csp-tx.webm`）及严 CSP 截图（`phase00-5-1-csp-proof.png`） |
