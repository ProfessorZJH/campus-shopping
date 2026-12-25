# 01 — GenUI Ω Phase 01 生产架构与完整调用链

> 对应分支：`feat/genui-omega-phase-01-composable-ui`（基于 PR #143 冻结基线 `2092cf7c1a969476d0be55c0ae5917885f55c787`）
> 冻结选型：**Route C** — `@openuidev/lang-core@1.3.1` + `zod@4.6.7` (`jitless: true`) + 自有 Vue 3 原生薄适配层 + 24 组件受控目录 + Java/MySQL 权威水合 + `slotId` 隔离状态模型 + 既有 SSE v2 通道。

## 1. 架构决策与红线遵守

- **零第二套平行引擎 / 零 React**：未引入 React 或 `@openuidev/vue-lang`，未复制 `experiments/` 到生产目录；`frontend/src/genui/` 与 `experiments/` 零导入耦合。
- **严守小傅哥 DDD 七模块边界**：`types` / `api` 保持零 Spring 依赖；所有权威商品/引用水合留在 `campus-shopping-domain`（`GenUiBlockHydrator.java`），流式编排与引文解析留在 `campus-shopping-case`（`ShoppingAiTurnCoordinator.java`），无新增 Controller 或第二套 SSE 协议。
- **严守单交易事实源**：所有价格、库存、门店归属、提案状态与加购写入仍由 Java/MySQL（`ProposalConfirmationCaseImpl.java`）实时校验与原子落库；AI 仅决定界面布局组合、候选引用与推荐理由。
- **严守按需懒加载**：`GenUiOmegaBlock.vue` 通过 `defineAsyncComponent` 懒加载注册在 `frontend/src/components/genui/registry.ts`；首页、商品详情、购物车、商家/平台后台均不加载 OpenUI 解析器与 Zod 运行时（`ui.bundle.js` 仅增 `+0.07 kB` gzip，独立懒包 `chunks/GenUiOmegaBlock.js` 为 `69.13 kB` gzip）。

## 2. 修改前后完整调用链对照

### 改造前（GenUI v2 固定块卡片链路）

```mermaid
flowchart LR
    U["用户提问 (Guide.vue)"] --> SSE["Java AiStreamEndpoint (SSE v2)"]
    SSE --> COORD["ShoppingAiTurnCoordinator"]
    COORD --> PY["Python ai-service (engine.py)"]
    PY --> LLM["LLM 输出 6 类固定 :::ui[...] 块"]
    LLM --> STR["genui_stream.py 逐块提取"]
    STR --> HYD["Java GenUiBlockHydrator (固定块水合)"]
    HYD --> VUE["GenUiBlockList -> 6 个固定大卡片"]
    VUE --> TX["POST /api/v1/ai/proposals/{id}/confirm"]
```

### 改造后（GenUI Ω Phase 01 动态可组合链路）

```mermaid
flowchart LR
    U["用户提问 (Guide.vue)"] --> SSE["Java AiStreamEndpoint (复用既有 SSE v2)"]
    SSE --> COORD["ShoppingAiTurnCoordinator (含 omega_ui 引用解析)"]
    COORD --> PY["Python ai-service (engine.py + genui_omega.py)"]
    PY --> LLM["LLM 在 24 组件目录内动态编写 OpenUI 树"]
    LLM --> STR["genui_stream.py (流式增量推送 omega_ui 帧)"]
    STR --> HYD["Java GenUiBlockHydrator.hydrateOmegaUiBlock (安全门禁 + MySQL 权威 itemsBySku/citationsByDocId)"]
    HYD --> BUS["SSE v2 (schemaVersion=2, seq, revision) -> ai_message.blocks_json"]
    BUS --> LAZY["GenUiBlockList (defineAsyncComponent 懒加载 GenUiOmegaBlock)"]
    LAZY --> GATE["guardrails.ts (字节/DAG/循环/原型污染前置校验) -> @openuidev/lang-core@1.3.1"]
    GATE --> STORE["omegaMessageStore.ts (per-message slotId 隔离 + revision 门禁 + streaming 写锁)"]
    STORE --> RENDER["OmegaNodeRenderer.vue (Vue 3 递归渲染 + onErrorCaptured 局部故障隔离)"]
    RENDER --> TX["Guide.confirm(selectionOverride) -> Java ProposalConfirmationCaseImpl (MySQL 原子落库)"]
```

## 3. 主要修改与新增生产文件及职责

| 模块层 | 文件路径 | 核心职责 |
| :--- | :--- | :--- |
| **前端依赖** | `frontend/package.json`、`frontend/package-lock.json` | 精确锁定 `@openuidev/lang-core@1.3.1`（MIT）与 `zod@4.6.7`（MIT） |
| **安全初始化与前置门禁** | `frontend/src/genui/security/zodCspInit.ts`、`guardrails.ts` | 全局启用 `z.config({ jitless: true })` 严格 CSP 模式；解析前执行 UTF-8 字节上限（24 KiB）、字符上限（16,384）、静态 DAG 指数展开/循环引用拦截、原型污染拦截、URL/文本消毒 |
| **协议目录与核心解析** | `frontend/src/genui/protocol/catalogSpec.ts`、`openuiParser.ts` | 声明 24 组件规范、调用 `@openuidev/lang-core@1.3.1` 生成 AST、深度/节点数截断、`unknown-component` 与禁止组件丢弃计数、确定性 `slotId` 种子分配 |
| **消息级隔离状态仓** | `frontend/src/genui/store/omegaMessageStore.ts` | 按 `messageId` 隔离 `slotId` 槽位态、同 SKU 多槽位互不覆盖、用户编辑优先于流式默认、SSE `revision` 单调递增防倒灌、`streaming \|\| !commitReady` 交易写锁、动作白名单派发 |
| **原生 Vue 3 组件与递归渲染** | `frontend/src/genui/components/{OmegaProductCard,OmegaBudgetPanel,OmegaCompareGrid,OmegaActionBar}.vue`、`runtime/{OmegaNodeRenderer,GenUiOmegaBlock}.vue`、`styles/genui-omega.css` | 24 组件原生 Vue 3 实现、递归嵌套渲染、`onErrorCaptured` 局部降级隔离、桌面/移动端响应式校园商城视觉 |
| **导购页集成与旧版兼容** | `frontend/src/components/genui/{types.ts,registry.ts,GenUiBlockList.vue}`、`GuideConversation.vue`、`Guide.vue`、`services/guide-conversation.js` | 懒加载注册 `omega_ui`、将 `selectionOverride` 接入既有 `Guide.confirm` 提案确认接口、完整保留 6 类旧 `genui-v2` 块渲染、剥离泄漏的 `:::ui[omega_ui]` 原始语法 |
| **Java 领域水合与历史回放** | `campus-shopping-domain/.../GenUiBlockHydrator.java`、`campus-shopping-case/.../ShoppingAiTurnCoordinator.java` | 新增 `omega_ui` (`genui-omega-v1`) 水合、服务端字节/禁调门禁、注入 MySQL 权威 `itemsBySku` 与 `citationsByDocId`、绑定 `ProposalVO`、历史重放 `reconcileProposalBlocks` 零 LLM 复原 |
| **Python 提示词与流式提取** | `ai-service/app/genui_omega.py`、`genui_stream.py`、`engine.py` | 24 组件目录常量与提示词（`EXPLAIN_GENUI_OMEGA_SYSTEM`）、`GENUI_OMEGA_ENABLED` 开关（默认开启）、逐行流式推送 `omega_ui` 块与终态清洗、扩大候选池至 `max(8, len(solved_ids))` 支持对比与分组 |
| **Phase 00.5.1 审查遗留闭环** | `experiments/genui-engine-eval/src/shared/{semanticEvaluator.ts,messageStore.ts}`、`tests/semantic-evaluator.test.mjs` | 新增 `notMeasured` 状态语义区分离线生成与真实 E2E、修复价格变化时误清空 `committedSkuIds` 的重复提交风险 |

## 4. 开源依赖与许可证清单

| 包名 | 锁定版本 | 许可证 | 作用与范围 |
| :--- | :--- | :--- | :--- |
| `@openuidev/lang-core` | `1.3.1` | MIT | OpenUI 语言词法/语法解析与流式增量 AST 生成（仅在 `chunks/GenUiOmegaBlock.js` 按需加载） |
| `zod` | `4.6.7` | MIT | `@openuidev/lang-core` 运行时 Schema 校验依赖，已通过 `zodCspInit.ts` 强制启用 `jitless: true` 零 `new Function` 模式 |
| `vue` | `3.5.45` | MIT | 既有前端框架（未升级/未引入 React） |

## 5. Phase 00.5.1 独立审查遗留项收口核对

1. **验收器 `notMeasured` 语义**：已在 `experiments/genui-engine-eval/src/shared/semanticEvaluator.ts` 增加 `'notMeasured'` 状态并拆分 `offlineSemanticSucceeded` 与 `fullEndToEndSucceeded`；未执行交互/交易的场景不再计入完整 E2E 成功（`npm test --prefix experiments/genui-engine-eval` 18/18 通过）。历史 `432` 条 JSON 原始结果保持只读未改写。
2. **性能倍率表述修正**：明确 Phase 00.5.1 中的 `36.5×` 仅作为 24 组 LLM 样本与 100 次独立本地操作的实验估算值，不宣称已严格证明 `36.5×` 或 `100×`；正式同条件对比留待后续专项性能阶段。
3. **首次可用交互观测补齐**：Phase 01 浏览器 E2E 脚本已实现真实的 `submitToFirstUsableInteractionMs` 探针（等待组件可见、权威数据就绪、按钮非 `disabled`，并实际点击触发状态变化后记录双 `rAF` 绘制完成时刻），不再为 `null`。
4. **交易幂等边界收口**：已修复实验台 `messageStore.ts` 中价格漂移时清空 `committedSkuIds` 的缺陷；生产 `GenUiOmegaBlock` 全面复用既有 Java `ProposalConfirmationCaseImpl`（`POST /api/v1/ai/proposals/{id}/confirm`，含行锁排序、报价版本校验、库存复验与幂等消费），不将实验台逐 SKU 循环带入生产。
