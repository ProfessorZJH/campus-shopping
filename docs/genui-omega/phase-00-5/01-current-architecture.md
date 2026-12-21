# 01 · 现有架构与 GenUI v2 运行时能力审计（Route A 基线）

> **审计分支**：`feat/genui-omega-phase-00-5-engine-evaluation`（基于 Phase 00.1 终态 `5a06f25e`；`origin/main` 基线 `24108752`）  
> **多模型交叉审计来源**：Panelist 3（`gemini-4-hydrogen-high`）+ Panelist 4（`gemini-4-carbon-medium`）逐行源码核实，并对照 [Phase 00 架构基线](../phase-00/architecture-baseline.md)、[Phase 00.1 验收报告](../phase-00/acceptance-report.md) 与 [BRANCH-CONSOLIDATION-20261217.md](../../architecture/BRANCH-CONSOLIDATION-20261217.md)。

---

## 1. 现有端到端真实调用链与模块边界

```mermaid
flowchart LR
  U["用户输入 / 画布操作"] --> G["Guide.vue (3,150 LOC)<br/>guide-helpers.ts (2,649 LOC)"]
  G --> SC["ai-stream-client.ts -> guide-conversation.js -> api.js"]
  SC -->|"SSE v2 (CSRF + HttpOnly Cookie)"| SE["AiStreamEndpoint.java<br/>seq + monotonic revision + onTimeout"]
  SE --> TC["ShoppingAiTurnCoordinator.java<br/>@Transactional(NEVER) + 600s turn_token CAS"]
  TC --> PY["ai-service (FastAPI 无状态)<br/>engine.py -> provider.py -> genui_stream.py"]
  PY -->|"SSE: stage/block_*/ui_block/reset/completed"| HYD["GenUiBlockHydrator.java<br/>零信任实时权威水合 (价格/库存/门店/权限)"]
  HYD --> DB["MySQL 8.0<br/>ai_message.blocks_json (v:1) + ai_proposal"]
  HYD -->|"SSE v2"| BL["GenUiBlockList.vue -> registry.ts<br/>6 个白名单 Vue SFC"]
  BL -->|"确认加购 / 下单"| TRD["ProposalConfirmationCaseImpl -> CartCaseImpl -> CheckoutCaseImpl"]
```

### 不可破坏的平台不变量（任何选型均须严格满足）
1. **零信任后端权威事实**：大模型与 Python 辅助服务零交易写权限；价格（`priceCent`）、库存（`available`）、商户状态（`merchantStatus`）、商品状态（`productStatus`/`skuStatus`）、报价版本（`quoteVersion`）、提案（`ai_proposal`）与订单状态（`order_status`）均由 Java/MySQL 实时复验与覆写（[GenUiBlockHydrator.java](../../../campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/service/GenUiBlockHydrator.java)、[ProposalConfirmationCaseImpl.java](../../../campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ProposalConfirmationCaseImpl.java)）。
2. **严格 CSP 与零 `v-html`**：[SessionSecurityConfig.java](../../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/SessionSecurityConfig.java) 强制 `default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'`，[ArchitectureFitnessTest.java](../../../campus-shopping-app/src/test/java/cn/bugstack/ai/test/commerce/ArchitectureFitnessTest.java) 静态门禁全仓零 `v-html`、零 `eval`/`new Function`。
3. **小傅哥 DDD 七模块边界**：`types` 与 `api` 零 Spring 依赖，17 个 `I*Api` 与唯一 `GlobalApiExceptionHandler` 保持不变，保留 7 套懒加载前端皮肤与 `Vue 3.5.45` 单运行时依赖（当前 `frontend/package.json` 仅 1 个 runtime 依赖 `vue: 3.5.45`）。
4. **单引擎演进红线（吸取 `codex/genui-x` 历史教训）**：[BRANCH-CONSOLIDATION-20261217.md](../../architecture/BRANCH-CONSOLIDATION-20261217.md) 记录了 `codex/genui-x` 另起炉灶新增 58 文件 / `+17,614` LOC、35 个碎片组件并最终被迫归档 `archive/genui-x-pre-v4` 的教训；生产系统绝不并行维护第二套 UI 引擎。

---

## 2. Route A（现行 GenUI v2）15 项核心能力逐项摸底

| # | 评估能力 | 现行状态 | 实证源码位置与具体局限 |
| :-: | :--- | :---: | :--- |
| 1 | 动态界面结构组合 | **部分支持** | 仅允许模型在 Markdown 段落间穿插 5 个白名单组件（`genui_stream.py:22-28`，单轮上限 6 块）；无法动态拼装多栏、折叠分区或自定义组合容器 |
| 2 | 嵌套布局 | **不支持** | `MessageBlockVO.java:10`、`GenUiBlockStreamParser`（`genui_stream.py:408`）与 `GenUiBlockList.vue:138-211` 均为严格 **1D 扁平块数组**，无 `children`/`grid`/`section` |
| 3 | 跨组件状态共享 | **根页面硬编码耦合** | `selectedIds` / `itemQuantities` / `activeBudgetCent` 硬编码在 `Guide.vue:228-305`，逐层 prop 透传，新组件无法声明式共享局部状态 |
| 4 | 局部更新 | **不支持** | UI 块无属性级 Patch；仅在 `:::` 闭合后整块水合（`GenUiBlockHydrator.java:184-275`），或通过 `event: reset` 整轮重置 |
| 5 | 流式增量渲染 | **正文逐字 / UI 整块** | Markdown 通过 `block_delta` 逐字流出，UI 块在闭合前仅显示静态骨架（`GenUiSkeletonBlock.vue`）；且 `liveBlockPacer` 60fps 打字节拍在 Phase 00.1 实测引入 **`+2,936.5 ms`** TTI 拖尾（`2,397.8 ms → 5,334.3 ms`） |
| 6 | 未完成结构安全展示 | **强** | 畸形/未闭合 `:::ui[` 块与 `[[sku:...` 芯片均离流缓冲或安全降级为骨架（`genui_stream.py:146-165,833-863`） |
| 7 | 复用已有 Vue 业务组件 | **原生（但耦合硬逻辑）** | 通过 `GENUI_COMPONENT_REGISTRY`（`registry.ts:15-24`）挂载 6 个生产 SFC；但 `GenUiBlockList.vue:94-114` 硬编码隐藏 `budget_meter` 及折叠 `compare_matrix` |
| 8 | 错误协议与异常输出处理 | **强** | 清洗尾随逗号/代码块围栏、限制 4096B/块、隔离 `UI_SKIP` 敏感键值并回退至 `build_deterministic_blocks` |
| 9 | 业务动作白名单 | **硬编码 Vue 事件** | `GenUiBlockList.vue:60-74` 固定 13 个 `@emit` 事件，安全但不具备声明式意图扩展性 |
| 10 | 消息恢复与历史兼容 | **块持久化完备 / 瞬时态缺失** | `ai_message.blocks_json` 持久化 `{"v":1,"blocks":[...],"meta":{...}}` 并由 `GET /messages` 重核权限与提案状态；但画布临时改量/锁定态不落库 |
| 11 | 不同消息状态隔离 | **单活跃 Owner + 只读快照** | 仅最新提案消息可交互，历史轮次在 `GenUiProposalCardsBlock.vue:22-90` 降级为只读快照，无法在历史卡片内做独立试算 |
| 12 | 零 LLM 确定性交互 | **半完成（痛点显著）** | 数量 `+/-` 与加购已零 LLM（`28.9 ms` / `107.9 ms`）；但**换一款（`5,044.6 ms` / 3 LLM 调用）与预算调整（`1,703.8 ms` / 2 LLM 调用）仍触发完整大模型往返** |
| 13 | SSE 生命周期兼容 | **强** | `AiStreamEndpoint.java` + `guide-conversation.js` 完备支持 `seq`、`monotonic revision`、`reset`、`onTimeout` 与断线恢复 |
| 14 | 保留订单/购物车/提案接口 | **100% 保留** | 展示层与交易层完全解耦 |
| 15 | 大规模不可控代码执行风险 | **零风险** | 0 `eval`、0 `new Function`、0 `v-html`，完全满足严格 CSP |

---

## 3. 核心结论：为什么必须评估开源引擎？

Route A（现行 GenUI v2）在**零信任交易安全、权威水合（Phase 00.1 实测 195/195 SKU 零偏差）与 SSE 稳定性**上已是极佳的生产基线，但其核心短板集中在 **3 个结构性天花板**：
1. **无嵌套布局与组合表达力**（严格 1D 扁平块列表）；
2. **UI 块缺乏半流式渐进展示**（必须等整个 JSON 块闭合 + `liveBlockPacer` 拖尾）；
3. **高频二次交互未完全“零 LLM 化”**（预算动态调整、商品锁定后换款、历史消息独立试算仍依赖多轮重调模型）。

Phase 00.5 的核心任务即是实证检验：引入 **OpenUI** 或 **A2UI** 能否以更低总拥有成本突破上述 3 个天花板，同时不破坏任何交易安全与架构不变量。
