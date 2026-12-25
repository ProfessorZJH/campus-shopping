# 05 — SSE 流式集成与 `slotId` 状态系统

## 1. 七层状态所有权划分

Phase 01 严格按职责拆分状态，杜绝将解析、业务计算与用户交互堆砌在 `Guide.vue`：

| 状态层 | 所有者 | 生命周期 | 核心职责 |
| :--- | :--- | :--- | :--- |
| **会话状态** | `Guide.vue` + `guide-conversation.js` | 切换会话重置 | `activeConversationId`、消息列表、流取消控制器 `AbortController`、历史回读 |
| **消息状态** | `MessageBlockVO` + `GenUiBlockList.vue` | 单条助手消息独立 | 按 `block.id` 路由渲染 `omega_ui` 或旧版 `genui-v2` 块 |
| **购物方案状态** | `omegaMessageStore.ts` (`state.authority`) | 绑定单条 `omega_ui` 块 | `proposalId`、`proposalStatus`、`budgetMaxCent`、`commitReady`、`expiresAt` |
| **商品槽位状态** | `omegaMessageStore.ts` (`state.slots[slotId]`) | 绑定唯一 `slotId` | `slotId`、`originalSkuId`、`currentSkuId`、`quantity`、`selected`、`locked`、`userModified` |
| **用户编辑状态** | `omegaMessageStore.ts` (`userModified`, `userBudgetCent`, `sameStoreOnly`, `choices`) | 优先于后续流帧 | 记录用户主动修改的数量、勾选、锁定、预算滑块与偏好，不被后续流式默认覆盖 |
| **真实业务数据** | `state.authority.itemsBySku` / `citationsByDocId` | Java 权威水合驱动 | 售价、库存、门店、规格、图片、引用片段（只读权威事实） |
| **流式渲染状态** | `state.streaming`、`state.revision`、`parsed` | SSE 增量驱动 | 控制未完成占位提示、渐进渲染、防旧帧倒灌、流式写锁 |

## 2. `slotId` 槽位隔离机制（从 Phase 00.5.1 正式迁移）

- **稳定槽位标识**：`openuiParser.ts` 按组件树声明顺序为每个商品出现位置生成稳定 `slotId`（如 `slot-0`、`slot-1`），并保存 `originalSkuId` 与 `currentSkuId`。
- **同 SKU 多位置互不覆盖**：当同一款商品同时出现在主推卡（`slot-0`）与备选分组（`slot-1`）时，两处拥有独立 `slotId` 槽位态；修改 `slot-0` 的数量或取消勾选 `slot-1`，彼此完全独立。
- **用户编辑优先于流式默认**：`syncFromPayload` 在流式增量更新与终态合入时检查 `existing.userModified`；凡用户已手动修改过数量/勾选/锁定的槽位，后续到达的模型默认值绝不回滚用户选择（已在 `frontend/tests/genui-omega.test.mjs` 中单元测试锁定）。
- **多消息天然隔离**：每个 `GenUiOmegaBlock` 实例以 `props.block.id` 创建独立的 `createOmegaMessageStore(block.id, ...)`；多轮对话中操作第 2 条消息的步进器，第 1 条消息的状态纹丝不动。

## 3. SSE 流式状态机与一致性保障

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Streaming: POST /api/v1/ai/chat/stream (commitReady=false)
    Streaming --> Streaming: ui_block(omega_ui, streaming=true, revision=r)
    Streaming --> Resetting: reset(revision >= cur)
    Resetting --> Streaming: 后续新 revision 帧
    Streaming --> Committed: completed(proposalId, commitReady=true)
    Streaming --> Cancelled: 用户点击停止 / turn/cancel
    Streaming --> Failed: 流内 event error
    Committed --> Confirmed: POST /api/v1/ai/proposals/{id}/confirm (HTTP 200)
    Cancelled --> Idle: 丢弃迟到帧，不覆盖页面
    Failed --> Idle: 显示清晰可重试反馈
```

关键边界防护：
1. **旧 `revision` 防倒灌**：`omegaMessageStore.syncFromPayload` 检查 `typeof revision === 'number' && revision < state.value.revision`，直接忽略乱序或过期的旧 SSE 帧。
2. **流式写锁**：`streaming === true || !authority.commitReady` 时，`OmegaActionBar` 确认按钮保持 `disabled`，且 `dispatchAction('confirm_proposal')` 硬拦截返回 `false`。
3. **取消安全**：`guide-conversation.js` 结合 `AbortController` 与 `POST /api/v1/ai/conversations/{id}/turn/cancel` 双重终止，取消后的迟到数据帧被 `activeStreamToken` 丢弃，绝不覆盖新会话或当前页面。
4. **原始 DSL 防泄漏**：`ai-service/app/genui_stream.py` 在服务端拦截 `:::ui[omega_ui]`；`GenUiBlockHydrator.stripFenceArtifacts` 与前端 `guide-conversation.js` 的 `stripLeakedGenUiDirectives` 作为双保险，确保任何残缺围栏都不泄漏到聊天气泡中。

## 4. 旧版 `genui-v2` 历史兼容策略

- `frontend/src/components/genui/registry.ts` 保留全部 6 个既有 `genui-v2` 组件（`proposal_cards`、`compare_matrix`、`budget_meter`、`clarify_chips`、`citation_bar`、`order_status`）并与懒加载 `omega_ui` 并存；
- 数据库中已有的旧版 `ai_message.blocks_json` 无需迁移、无需重建、无需重调大模型即可直接正常渲染；
- 若某轮因运维关闭 `GENUI_OMEGA_ENABLED=false` 或模型输出非法导致 `omega_ui` 无法解析，系统自动以结构化降级提示或既有的权威兜底块平滑承接，不中断导购流程。
