# 02 · 现有实现独立代码审计与资产处理清单

> **审计范围（只读源码核查，未修改旧分支或历史 PR）**：
> - `main`：`24108752d07564e7eced920550c59a4103f75ef9`（v4 第一性原理收敛基线）
> - PR `#142`（Phase 00）：`5a06f25e93b6359f2963abeb7efcc130b3409114`（运行时可观测性、Provider 稳定性与 SSE 加固）
> - PR `#143`（Phase 00.5）：`2092cf7c1a969476d0be55c0ae5917885f55c787`（开源引擎 5 路线对比实验，零生产代码改动）
> - PR `#144`（Phase 01）：`a93d4bfb44b94ffbc7274d58d53d02d10c21f0a9`（`@openuidev/lang-core@1.3.1` + Vue 薄适配层集成）

---

## 1. 现有端到端完整调用链（基于 `#144` `a93d4bfb` 源码）

```mermaid
sequenceDiagram
    participant Browser as Guide.vue / GuideConversation.vue
    participant SSE as AiStreamEndpoint.java
    participant Coord as ShoppingAiTurnCoordinator.java
    participant Hyd as GenUiBlockHydrator.java
    participant Py as ai-service engine.py + genui_stream.py + genui_omega.py
    participant Front as openuiParser.ts + omegaMessageStore.ts + GenUiOmegaBlock.vue
    participant Case as ProposalConfirmationCaseImpl.java

    Browser->>SSE: POST /api/v1/ai/chat/stream {question, conversationId, uiState}
    SSE->>Coord: 限流+有界线程池调度，加载历史与 MySQL 实时报价快照
    Coord->>Py: /recall + /chat/stream (含 candidateSnapshot)
    Py->>Py: 确定性求解器生成 solvedRecommendations；Omega 启用时向 LLM 传 max(8, solved) 候选
    loop 每到达一行 :::ui[omega_ui]
        Py-->>Coord: SSE ui_block (全量累积 openuiSource 经 sanitize_omega_source 清洗)
        Coord->>Hyd: hydrateOmegaUiBlock (全量重建 authority.itemsBySku)
        Coord-->>Browser: SSE ui_block (未写入 block.props.revision)
        Browser->>Front: computed() 全量重跑 preValidate -> createParser().parse() -> walk()
    end
    Py-->>Coord: 返回 recommendations = solvedRecommendations (丢弃 LLM 额外选出的候选 SKU)
    Coord->>Hyd: buildFinalAuthorityBlocks + bindCommittedProposal (仅含 solver SKUs)
    Coord-->>Browser: SSE completed (thinking: true -> false)
    Browser->>Front: 卸载流式行 GenUiOmegaBlock (销毁 Store!) 并重新挂载历史消息行
    Browser->>Case: POST /api/v1/ai/proposals/{id}/confirm (静默过滤非 defaultSkuIds)
    Case->>Case: 按 SDD-DDD-11 锁序实时复验 MySQL 价格/版本/库存并写购物车
```

---

## 2. 十项核心审计问题源码级回答

### Q1. 现有实现真正由模型决定哪些内容？
- **实际由模型决定**：24 个固定目录组件（`frontend/src/genui/protocol/catalogSpec.ts:10-48`、`ai-service/app/genui_omega.py:21-50`）的组合与嵌套结构；从 `engine.py:688-689` 传入的 `max(8, len(solved_ids))` 候选池中挑出哪些 SKU 用于展示、对比维度、初始数量/锁定标记，以及文案字段（`title`/`reason`/`badge`/`note`/`followups`/`Metric.value`/`ConstraintSummary`）。
- **模型实际上不能决定**：(1) 真正可成交的 `Proposal.items` 被 `engine.py:460` 硬锁定为 Python 求解器产物 `solvedRecommendations`；(2) 所有业务事实（单价、库存、门店、状态）由 Java `GenUiBlockHydrator.java:1079-1138` 覆盖（但 `Metric.value` 与 `ConstraintSummary.constraints` 未做权威复验而直接渲染模型原文：`OmegaNodeRenderer.vue:232-236, 330-346`）；(3) **交互逻辑、状态声明与派生公式为零模型控制**。

### Q2. 哪些交互仍然由开发者预先硬编码？
`frontend/src/genui/security/guardrails.ts:73-88` 的全部 14 个动作及组件行为均硬编码在 Vue 中：
- `OmegaProductCard.vue:43-69`：固定勾选、加减数量、锁定、换购（`replace_slot` 仅发下一轮聊天，未在本地替换；`omegaMessageStore.ts:244` 的 `userModified.swap` 只读从未写入）。
- `OmegaBudgetPanel.vue:27-37, 80-93`：硬编码 `-¥5`/`+¥5`/`step=5` 滑块，仅客户端视觉换算。
- `OmegaCompareGrid.vue:36`：固定维度切换与“仅看差异”——存在明确缺陷：`computed(() => props.store.state.value.diffOnly || props.diffOnlyDefault)` 导致一旦模型设 `diffOnlyDefault=true`，用户永远无法关闭“仅看差异”。
- `OmegaNodeRenderer.vue:406-419` & `openuiParser.ts:437`：`Toggle` 被硬编码限制为 `"sameStoreOnly" | "diffOnly"` 两个开关，且 `sameStoreOnly` 在 `omegaMessageStore.ts:349-353` 切换后**全仓无任何读取方**（死交互）。
- `Tabs`（`OmegaNodeRenderer.vue:162-190`）：仅切换可见面板，但隐藏 Tab 内的商品槽位仍保持 `selected: true` 留在扁平 `slotOrder` 中（`omegaMessageStore.ts:254, 469-478`），导致预算面板和确认栏错误汇总所有隐藏 Tab 的金额。

### Q3. OpenUI 原生运行时有哪些能力未被使用？
经核查已安装的 `@openuidev/lang-core@1.3.1` 类型定义（`dist/index.d.mts`、`dist/runtime.d.mts`），`frontend/src/genui/protocol/openuiParser.ts:2` 仅导入了 `{ createLibrary, createParser, defineComponent }` 3 个导出，**以下 9 项原生能力全部闲置**：
1. 增量流式解析器 `createStreamingParser(schema)`（带已完成语句水位线与 LIFO `autoClose`）；
2. 框架无关运行时 `@openuidev/lang-core/runtime`（`createRendererRuntime`、`render`/`commit`/`subscribe`/`rendersSame`）；
3. 稳定 AST 节点标识 `ElementNode.statementId` 与 `ElementNode.componentId`；
4. 响应式状态变量（`$var`）与 `createStore`；
5. CSP 安全的零 `eval` Pratt 表达式求值器（算术/比较/逻辑/三目/属性访问）及 14 个 `@` 内置函数（`@Count`/`@Sum`/`@Avg`/`@Min`/`@Max`/`@Round`/`@Filter`/`@Sort`/`@Each` 等）；
6. 声明式动作计划 `ActionPlan`（`Run`/`Set`/`ToAssistant`/`OpenUrl`/`Reset`）；
7. `QueryNode` / `MutationNode` / `QueryManager` / `ToolProvider` 数据溯源；
8. 语句级增量补丁 `mergeStatements(existing, patch)` 与不可达语句 GC；
9. Schema 驱动的提示词生成 `generateSystemPrompt` 与表单校验器 `createFieldValidator`。

### Q4. 当前解析和清洗机制限制了哪些表达方式？
- **Python `genui_omega.py:77, 152-166`**：`_STMT_RE` 强制每行匹配 `ident = Component(...)` 且必须存在字面名 `root`，直接阻断 `$var = ...` 状态声明、顶层 `@Builtin(...)` 公式、`Query`/`Mutation` 及任何任意表达式；总长度硬限 16,384 字符 / 24,576 字节 / 96 行。
- **前端 `guardrails.ts:183-215`**：`STMT_ASSIGN_RE` 忽略 `$var`；静态 DAG 环检测在去字符串后匹配所有标识符，若某语句名恰好与对象属性名同名（如 `label = ...` 且其他处出现 `{label: ...}`），会误报假环 `PREPARSE_CYCLE_DETECTED`。
- **前端 `openuiParser.ts:164-449`**：未执行任何表达式求值，任何 `$var` / `@Sum` / `ActionPlan` AST 节点都会被 `sanitizeText`/`Number()` 强转为 `""` 或 `0`；各容器另有硬上限（Shelf 12、Compare 6×6、Tabs 5、Children 24）。
- **Java `GenUiBlockHydrator.java:94-110, 1060-1068`**：正则校验 `OMEGA_FORBIDDEN_CALL` 遗漏了 Python/TS 禁止的 `Html`/`Style`/`CustomCss`/`Fetch` 关键字（虽有前后两端兜底，存在三端规则漂移）。

### Q5. 当前组件身份在树结构重排时是否稳定？
**不稳定（严格依赖位置索引）**：
- `openuiParser.ts:212, 226, 229, 234, 442, 451` 使用纯 DFS 路径索引（`n0`, `n0.0`, `n0.1`, `n0.tab0`），完全忽略 `@openuidev/lang-core` 自带的 `statementId`/`componentId`。
- `openuiParser.ts:151, 158-162` 使用全局递增计数器生成 `slot-0`, `slot-1`, ...。
- 当流式前向引用（`root = Stack([hero, alt])` 中 `alt` 先于 `hero` 解析完成）或前置节点插入时，`slot-0` 会中途指向另一个 SKU，`Tabs` 的 `activeTabByNodeId[node.id]` 也会发生错位。

### Q6. 当前流式帧是否存在状态覆盖或丢失风险？
**存在，且已定位 4 条明确失效路径**：
1. **流结束整树卸载清空状态（最严重）**：`GuideConversation.vue:1468-1550` 在 `thinking=true` 时于独立流式行挂载 `<GenUiOmegaBlock>`；预算滑块、Tabs、CompareGrid 与 Toggle 在流式期间并未禁用，用户操作后一旦 `completed` 到达、`thinking` 变为 `false`，流式行整块卸载销毁 `createOmegaMessageStore()`，`messages` 列表重新挂载全新实例，用户状态彻底清零。
2. **槽位索引漂移引发跨 SKU 状态污染**：`omegaMessageStore.ts:241-268` 仅按 `s.slots[seed.slotId]` 合并旧状态，未校验 `prev.originalSkuId === seed.skuId`，导致旧 SKU 的 `quantity`/`selected`/`locked` 错贴到新 SKU。
3. **瞬时缺帧永久丢状态**：`omegaMessageStore.ts:272` 直接 `s.slots = nextSlots`，任一中间流帧短暂缺槽即永久擦除 `userModified`。
4. **Store 级 `revision` 护栏悬空**：`GenUiOmegaBlock.vue:146-147` 读取 `props.block.props?.revision` 防倒流，但 Java 与 `guide-conversation.js` 从未向 `block.props` 写入 `revision`（恒为 `undefined`）。

### Q7. 当前组件树解析是否存在重复全量计算？
**存在，且横跨三端呈 $O(N^2)$ 重复计算**：
- Python `genui_stream.py:798-817` 每到达一行重新 `'\n'.join` 全部累积行、全量执行 `sanitize_omega_source()` 并重发完整 `openuiSource`；
- Java `GenUiBlockHydrator.java:1044-1139` 每帧重新正则校验全文并从头重建完整 `authority.itemsBySku`；
- 前端 `GenUiOmegaBlock.vue:131-157` 的 `computed()` 每帧从头重跑 `preValidateOpenUiSource` + 一次性 `sharedParser.parse()` + 全树 DFS `walk()` + Store 重建。

### Q8. 购物提案与模型选择的 SKU 是否存在范围差异？
**存在，且导致用户所见与实际下单不一致的严重缺陷**：
1. `engine.py:687-689` 开启 Omega 后将候选池放宽至 `max(8, len(solved_ids))`，提示词鼓励 LLM 展示备选/多方案 SKU，但 `engine.py:460` 仍强行只返回 `solvedRecommendations`；
2. `GenUiBlockHydrator.java:1079-1123` 将全部候选报价注水到 `authority.itemsBySku`，使备选 SKU 在页面上以完整可勾选/调数量卡片渲染，而持久化 `Proposal.items`（`defaultSkuIds`）仅包含求解器 1–3 个 SKU；
3. `ProposalConfirmationCaseImpl.java:108-113` 严格拒绝不在 `p.items()` 内的 SKU（返回 `ILLEGAL_PARAMETER`）；
4. `omegaMessageStore.ts:416-437` 在确认时静默过滤所有非 `defaultSkuIds` 的用户勾选；若用户取消默认 SKU 而只勾选了 LLM 展示的备选 SKU，第 430–437 行甚至会**静默忽略用户选择并回退确认 `defaultSkuIds`（数量 1）**。
5. **附加历史回放缺陷**：`ShoppingAiTurnCoordinator.java:245` 仅对 `COMP_PROPOSAL_CARDS` 触发 `reconcileProposalBlocks()`，遗漏 `COMP_OMEGA_UI`，导致历史消息刷新后已确认/过期的 Omega 提案状态不回显。

### Q9. 哪些能力可以直接复用？
- **Java 零信任交易与强一致骨架**：`ProposalConfirmationCaseImpl.java`（锁序、价格/版本/库存双复验、幂等重放）、`ConversationTurnCaseImpl.java`（600s 租约 fencing token CAS 短事务提交）、`AiStreamEndpoint.java`（有界线程池与优雅排空）、`ShoppingAiTurnCoordinator.java`（实时快照与权限边界）；
- **Phase 00 可观测性与可靠性（`#142`）**：`AiTurnDiagnosticsVO` 6 态诊断、`provider_http.py` / `provider.py` Token 账本与回退分类、`guide-conversation.js` 信封级 `revision` 保护；
- **安全与拆包基线**：`zodCspInit.ts`（`jitless: true`）、`FORBIDDEN_AUTHORITY_KEYS` / URL & SKU 白名单、`registry.ts` 异步懒加载、以及 `scripts/build-ui-bundle.py` 零源码泄漏构建门禁。

### Q10. 哪些应该提取、替换或者删除？
- **提取（EXTRACT）**：`GenUiBlockHydrator.java` 中的权威报价/引用字典查询（与 1,666 行旧块构建解耦）；`guardrails.ts` 中的基础限额与权威字段黑名单；`guide-conversation.js` 的 SSE 传输与断线恢复。
- **替换（REPLACE）**：`genui_omega.py`（脆性正则）、`genui_stream.py` 的 Omega 全量重发分支、`openuiParser.ts`（一次性解析+位置键）、`omegaMessageStore.ts`（跨 SKU 污染+静默回退默认 SKU）、`GenUiOmegaBlock.vue` + `GuideConversation.vue` 流式卸载边界、以及硬编码的 `OmegaNodeRenderer.vue`；修复 `engine.py:460` 提案范围失配与 `ShoppingAiTurnCoordinator.java:245` 历史对账遗漏。
- **退役（RETIRE，待新引擎 Phase 01+ 替代并完成历史消息兼容后）**：`experiments/genui-engine-eval/`（Phase 00.5 临时沙盘）及 GenUI v2 专属提示词与旧卡片（若历史 DB 仍有 v2 `blocks_json`，保留只读降级渲染器）。

---

## 3. 逐模块资产处理清单（本阶段只评估，不删除旧实现）

| 模块 / 源码路径 | 所在提交 | 处理结论 | 源码依据与理由 |
|---|---|---|---|
| `campus-shopping-case/.../ProposalConfirmationCaseImpl.java` | `main`–`#144` | **KEEP** | SDD-DDD-11 锁序、MySQL 实时复验与幂等重放是不可破坏交易基线；后续仅按需支持候选集提案作用域。 |
| `campus-shopping-case/.../ConversationTurnCaseImpl.java` | `#142`–`#144` | **KEEP** | 600s 租约 CAS 与消息/提案短事务原子提交，遵循 `Propagation.NEVER` 约束。 |
| `campus-shopping-trigger/.../AiStreamEndpoint.java` | `#142` | **KEEP** | 有界 SSE 执行器、单用户并发限制与超时收口修复（`5a06f25e`）已生产就绪。 |
| `campus-shopping-domain/.../AiTurnDiagnosticsVO.java` | `#142` | **KEEP** | 6 态 `answerSource`/`fallbackReason`/Token 账本可观测性模型可直接服务新引擎。 |
| `ai-service/app/provider.py` / `provider_http.py` / `provider_stream.py` | `#142` | **KEEP** | OpenAI-compatible 真实流式调用、重试分类与用量统计可直接复用。 |
| `frontend/src/genui/security/zodCspInit.ts` | `#144` | **KEEP** | Zod v4 严格 CSP `jitless: true` 初始化仅 9 行，零副作用。 |
| `frontend/src/components/genui/registry.ts` | `#144` | **KEEP** | 白名单 + `defineAsyncComponent` 懒加载机制可直接挂载新 Intelligent UI 运行时分包。 |
| `frontend/src/components/genui/GenUiOrderStatusBlock.vue` / `GenUiCitationBlock.vue` / `GenUiClarifyBlock.vue` | `main`–`#144` | **KEEP** | 职责单一的受控叶子块（`order_status` 严格由 Java 独占）。 |
| `campus-shopping-case/.../ShoppingAiTurnCoordinator.java` | `#142`–`#144` | **EXTRACT** | 保留轮次编排与 `AuthorityMetadata`；Phase 01 须修复第 245 行遗漏 `COMP_OMEGA_UI` 历史对账，并抽出提案 SKU 范围对齐逻辑。 |
| `campus-shopping-domain/.../GenUiBlockHydrator.java` | `#144` | **EXTRACT** | 从 1,666 行大类中抽取纯权威事实注水能力（价格/库存/引用字典）；废弃每行全量重建 `itemsBySku` 的开销。 |
| `frontend/src/genui/security/guardrails.ts` | `#144` | **EXTRACT** | 提取尺寸/深度限额与权威字段禁写表；废弃存在属性名误报假环的静态正则 DAG 检查。 |
| `frontend/src/services/guide-conversation.js` | `#142`–`#144` | **EXTRACT** | 保留 SSE 连接管理与信封 `revision` 护栏；扩展支持增量 `program_update` 与 `async_resource_patch` 事件。 |
| `ai-service/app/engine.py`（GenUI 交接段） | `#142`–`#144` | **REPLACE** | 保留检索与约束求解主干；替换第 460 行强制锁定 `solvedRecommendations` 的逻辑，使 UI 展示与可确认提案范围一致。 |
| `ai-service/app/genui_omega.py` | `#144` | **REPLACE** | 手写 24 组件提示词与脆性 `_STMT_RE` 阻断状态/逻辑表达；由新 `iui-mdx-v1` 协议与服务端 AST 编译器替代。 |
| `ai-service/app/genui_stream.py`（Omega 分支） | `#144` | **REPLACE** | 逐行全量拼接清洗重发（$O(N^2)$）；替换为增量流式编译器推送版本化 `ProgramUpdate`。 |
| `frontend/src/genui/protocol/catalogSpec.ts` | `#144` | **REPLACE** | 电商绑定型 24 组件目录替换为领域无关通用原语目录 + 受控业务能力插件。 |
| `frontend/src/genui/protocol/openuiParser.ts` | `#144` | **REPLACE** | 一次性重解析、位置键 `n0.0`/`slot-0`、无表达式求值；由服务端增量 AST 编译 + 客户端沙箱运行时替代。 |
| `frontend/src/genui/store/omegaMessageStore.ts` | `#144` | **REPLACE** | 存在跨 SKU 污染、静默回退默认 SKU、`sameStoreOnly` 死代码与 `revision` 悬空；由沙箱内语义键状态管理 + 受控能力桥替代。 |
| `frontend/src/genui/runtime/GenUiOmegaBlock.vue` + `GuideConversation.vue`（流式挂载） | `#144` | **REPLACE** | 消除 `thinking=true` 卸载清空 Store 的生命周期断层，确保流式态到持久态共享同一消息 Isolate。 |
| `frontend/src/genui/runtime/OmegaNodeRenderer.vue` & `Omega*.vue` | `#144` | **REPLACE** | 消除硬编码 14 项交互及 `diffOnlyDefault || diffOnly` / 跨 Tab 汇总错误，改为通用原语渲染器。 |
| `frontend/src/components/genui/GenUiProposalCardsBlock.vue` / `CompareMatrix` / `BudgetMeter` | `main` | **RETIRE** | 新引擎 Phase 01+ 稳定后退役（若历史库仍有 v2 记录则仅保留只读兼容）。 |
| `experiments/genui-engine-eval/**` | `#143`–`#144` | **RETIRE** | 旧 Phase 00.5 评估沙盘，已被本次 Phase 00 重建实验取代；后续清理前保留以维护历史 PR #143/#144 完整性。 |
| 历史数据库 `blocks_json` 中 v2/omega 存量数据迁移策略 | `main` | **UNKNOWN** | 需在 Phase 01 开工前确认历史消息保留兼容策略（只读兼容旧渲染器或版本字段分流）。 |
