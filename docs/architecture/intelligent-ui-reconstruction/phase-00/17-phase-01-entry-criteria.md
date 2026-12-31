# 17 — Phase 01 准入条件与启动门禁规范（Phase 01 Entry Criteria）

> **重要声明**：满足本文列出的技术准备度**绝不授权任何 Agent 或开发者自动开始 Phase 01**。Phase 00 PR（PR #172）完成 R1 整改提交后必须严格停止，**唯有项目负责人与外部独立审查明确批准 Phase 00 并下达 Phase 01 指令后，方可进入 Phase 01**（`[Cat-D]`）。

---

## 1. 进入 Phase 01 必须全部满足的前置准入条件（Entry Gates）

| 编号 | 准入维度 | 具体核查标准 | 当前状态 |
| :---: | :--- | :--- | :---: |
| **G01-01** | **外部独立复审签字** | Phase 00 PR #172 完成 R1-01 至 R1-09 全部整改项，并获得外部独立审查明确批准结论；目标架构 ADR（[11-target-architecture-adr.md](11-target-architecture-adr.md)）无未决方向性异议 | **WAITING_FOR_EXTERNAL_REVIEW** |
| **G01-02** | **13 阶段架构宪章与能力矩阵生效** | [ARCHITECTURE-CHARTER.md](../ARCHITECTURE-CHARTER.md)、[14-phase-roadmap.md](14-phase-roadmap.md)（完整 13 阶段 `Phase 00`–`Phase 12`）、[CAPABILITY-MATRIX.json](../CAPABILITY-MATRIX.json) / `.md` 一致；`verify_capability_matrix.py` 校验返回 `0`（含禁止 Phase 05 切流与 13 阶段完整性门禁） | 已就绪（待复审） |
| **G01-03** | **统一严格行为 Oracle 与三阶段流水线就绪** | `test_oracle_negative.py`（16/16 负向陷阱拦截含外部 `E01`/`H03` 反例直穿真实入口 + 2/2 正向通过）、`test_pipeline_cache_isolation.py`（5/5 缓存与离线可复现通过）、`reproduce_sample67_isolated.py`（OS 看门狗隔离实测）可独立一键重跑 | 已就绪（实测通过） |
| **G01-04** | **L0–L4 分层基线与历史证据归档完整** | 原始 v1 结果原样归档于 `results/v1/`，整改后 v2 结果独立写入 `results/v2/`，包含 L1 确定性 30 题、L2 72 次回放 + 3000-token 敏感性、L3 实时并发流式、L4 正式未修改 `Guide.vue` `D01` 与隔离库 Java+MySQL `E02`/`E03` 实测 | 已就绪（待复审） |
| **G01-05** | **正式商城零污染确认** | Phase 00 分支对 `campus-shopping-*`、`ai-service/app/*`、`frontend/src/*`、`docker/mysql/*` 改动行数为 **0**；`scripts/verify-release.py` 全绿；未提前删除任何 OpenUI / React 兼容代码 | 已就绪（待最终核验） |
| **G01-06** | **新一轮未公开隐藏集准备机制** | 确认 `H01–H06` 降级为公开回归集；后续阶段（尤其是 Phase 07 与 Phase 12）验收前须由独立审查角色重新冻结全新的未公开盲测题集 | 已确立流程 |

---

## 2. Phase 01 严格范围边界（对照 13 阶段正式路线）

依据恢复后的 13 阶段治理路线（[14-phase-roadmap.md](14-phase-roadmap.md)），**Phase 01 仅负责「Markdown + JSX + JavaScript 混合回答语言规范」**，绝不与 Phase 02 编译器实现或 Phase 03 沙箱实现混作一个 PR：

1. **核心产出（仅对应 `IUI-ARCH-001` 与 `IUI-ARCH-002` 语言规范层）**：
   - 正式冻结 MDX-like 混合回答语言的词法与语法规范（BNF / PEG 语法定义、AST 节点 Schema、块分隔符规则）；
   - 明确 Markdown 段落、受控 JavaScript 逻辑块、JSX 原子组件树与多 UI Block 自由穿插的合法组合与边界规则（根治 `P00-01` 的协议层约束）；
   - 明确未闭合 JSX/Markdown 自动闭合语义与未闭合 JS 暂缓执行语义（供 Phase 02 编译器严格实现）；
   - 冻结受控 JS 语言子集白名单（允许状态、派生值、函数、循环、数组/对象变换，语法级禁绝 `eval`/`Function`/`import`/`fetch`/原型修改）与组件插槽/事件签名规范；
   - 交付覆盖全部边界条件（多块穿插、无换行、多字节 UTF-8 跨分片、嵌套引号/注释、恶意语法注入）的语言规范一致性测试语料库。
2. **Phase 01 明确不做事项（留待后续独立阶段）**：
   - 不在 Phase 01 交付生产级服务端流式增量编译器实现（属 **Phase 02**）；
   - 不在 Phase 01 接入 QuickJS-NG WASM 运行时（属 **Phase 03**）；
   - 不在 Phase 01 修改正式商城默认渲染引擎或移除任何 OpenUI / React 代码（默认切流与退役评估仅可在 **Phase 12** 全量验收后经书面批准执行）。
