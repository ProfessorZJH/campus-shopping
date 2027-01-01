# 09 · 稳定节点身份、提交单调性与用户状态保护

源码实现：[`src/identity/stateIdentity.ts`](../../../../packages/intelligent-ui-compiler/src/identity/stateIdentity.ts)、[`src/consumer/blockPatchConsumer.ts`](../../../../packages/intelligent-ui-compiler/src/consumer/blockPatchConsumer.ts)、专项测试：[`tests/patchReplayAndStateProtection.test.ts`](../../../../packages/intelligent-ui-compiler/tests/patchReplayAndStateProtection.test.ts)。

## 1. 五元组 `StateIdentity` 与层次化 `IdentityInfo`

完整继承 Phase 00 `StateIdentity` 与 Phase 01 `IdentityInfo` 规范：

1. **会话/消息五元组 `StateIdentity`**：
   - `(conversationId, turnId, instanceId, componentKey, stateNamespace)` + 确定性 `identityHash`（`fnv1a64:...`），确保不同对话、不同回答轮次（`messageId`）、不同 UI Block（`block:ui-1` vs `block:ui-2`）之间的状态命名空间天然隔离。
2. **节点级层次化身份 `IdentityInfo`**：
   - `blockId`：顶层 UI 块或代码块作用域（如 `block:ui-1`、`doc`）。
   - `parentScopePath`：自顶向下的稳定父容器路径（如 `block:ui-1/Stack:0/Card:c0`）。
   - `localKey`：显式字面量 `key="sl-budget"`、表达式键 `expr:...` 或缺省 `null`。
   - `nodeId`：
     - 含显式字面量 `key`：`${parentScopePath}/${ComponentName}:${localKey}`（如 `block:ui-1/Card:card-a/Slider:sl-1`）。
     - 无显式字面量 `key`：`${parentScopePath}/${ComponentName}:${ordinalIndex}`（基于父容器内确定性子序号）。
   - `stateDeclarationId`：`${scopeId}::state:${identifierName}`（如 `block:ui-1::state:budget`）。

## 2. 身份唯一性与稳定性不变量

- **同父容器字面量 `key` 唯一**：同一父元素或 `JSXFragment` 下出现重复字面量 `key="dup"` 时，确定性触发 `IUI-E207` 错误诊断并隔离父容器，同时消费者通过内部 `slotKey` 槽位区分兄弟记录避免覆盖。
- **跨父容器允许相同 `localKey`**：`<Card key="a"><Slider key="val" /></Card>` 与 `<Card key="b"><Slider key="val" /></Card>` 的 `nodeId` 分别为 `.../Card:a/Slider:val` 与 `.../Card:b/Slider:val`，100% 互不冲突。
- **自动闭合 → 真实闭合零身份替换**：`<Card>` 开始标签闭合后锁定的 `nodeId` 在后续子节点追加及 `</Card>` 真实到达（`CONFIRM_CLOSE`）全过程中恒定不变。
- **提交边界单调不退**：`committedByteOffset` 与已提交顶层节点列表在流式追加与局部错误恢复过程中严格单调递增（`95,319` 前缀实测 `commitMonotonicityViolations = 0`、`identityStabilityViolations = 0`）。

## 3. Section 16 强制场景验证（首个 Slider 状态标记跨 100 文本分片 + 第二 UI Block 保持）

在 [`patchReplayAndStateProtection.test.ts`](../../../../packages/intelligent-ui-compiler/tests/patchReplayAndStateProtection.test.ts) 中已完整执行并自动化验证：

1. 输入第一个 `:::js const budget = state(100); :::` 与 `<Card key="c1"><Slider key="budget-slider" bind={budget} min={0} max={300} /></Card>`。
2. 消费者应用增量补丁后，通过 `consumer.attachClientStateMarker(sliderNodeId, { simulatedSliderValue: 165, epoch: 1 })` 在消费者的**实时节点对象引用（`WeakMap<ConsumerNodeRecord, object>`）**上挂载非执行型客户端测试状态标记。
3. 继续逐分片推入 **100 个无关 Markdown 文本分片**。
4. 继续推入第二个独立 `:::js const second = state(20); :::` 与第二个 `<Card key="c2"><Slider key="budget-slider" bind={second} /></Card>`（故意使用相同 `localKey="budget-slider"`）。
5. 调用 `finish('EOF_NORMAL')`。

**实测断言全部通过**：
- 第一个 Slider 的 `nodeId`（`block:ui-1/Card:c1/Slider:budget-slider`）全程不变，`creationCount === 1`、`deletionCount === 0`（零先删后建）。
- `WeakMap` 上的实时测试状态标记 `{ simulatedSliderValue: 165, epoch: 1 }` 完好保留（证明底层节点引用未被替换）。
- `block:ui-1::state:budget` 的初始化描述符在整个流生命周期内仅发射 **1 次**（`getStateInitEmissionCount === 1`），后续 100 个文本分片与第二个 UI Block 期间**零重复发送历史初始化指令或历史程序片段**。
- *诚实边界说明*：此处使用的是非执行型对象引用保持标记，用于证明编译器与补丁协议层绝不触发重挂载或重复初始化；真实 QuickJS 沙箱与真实浏览器 DOM 用户交互状态保持归属 Phase 03/04/06 验收。
