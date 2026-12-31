# 05 · 增量 AST 构建、双维度状态正交性与渐进式自动闭合

源码实现：[`src/types/ast.ts`](../../../../packages/intelligent-ui-compiler/src/types/ast.ts)、[`src/lexer/persistentLexer.ts`](../../../../packages/intelligent-ui-compiler/src/lexer/persistentLexer.ts)、[`src/firstFrame/firstFrameJudge.ts`](../../../../packages/intelligent-ui-compiler/src/firstFrame/firstFrameJudge.ts)。

## 1. 14 类冻结 AST 节点与双状态维度正交性

编译器完整生成并验证 Phase 01 冻结的 14 类 AST 节点（`Document`、`Markdown`、`JavaScriptBlock`、`JSXElement`、`JSXFragment`、`Attribute`、`EventBinding`、`Expression`、`Text`、`StateDeclaration`、`DerivedDeclaration`、`ResourceReference`、`ErrorNode`、`PendingNode`），严格保持两个状态维度正交独立：

- **结构完成态（`CompletionStatus`）**：`PENDING` | `PREVIEWABLE` | `COMMITTED` | `RECOVERABLE` | `REJECTED`。
- **执行资格（`ExecutionEligibility`）**：`NOT_APPLICABLE` | `DEFERRED_INCOMPLETE` | `ELIGIBLE` | `BLOCKED_INVALID`。

**关键正交不变量**：
1. 当 `<Card><Button onClick={() => count.va` 到达时，外层 `<Card>` 已完成开始标签闭合，结构处于 `PREVIEWABLE`；但内层未闭合事件处理器处于 `PENDING` + `DEFERRED_INCOMPLETE`，绝不因外层 JSX 可预览而赋予未闭合 JS 执行资格。
2. 当前序 `<Button onClick={...}>加购</Button>` 已闭合且通过全部静态校验（`COMMITTED` + `ELIGIBLE`）后，即使后续 `:::js const next = state(` 仍在流式生成中（`PENDING` + `DEFERRED_INCOMPLETE`），前序按钮及其事件程序依然保持 `COMMITTED` + `ELIGIBLE` 并已提前交付客户端。
3. 会话内部仅维护增量 `committedByteOffset`、`committedNodeCount` 与单步 `newlyCommittedNodeIds`，绝不在每次 `pushBytes` 导出或复制不断增长的完整 `committedNodeIds` 数组（完整快照仅在显式调用 `exportAstSnapshot()` 时按需构建）。

## 2. 词法感知 LIFO 安全自动闭合与平滑身份演进

对齐 OpenAI 公开渐进渲染原则（`OFFICIAL_FACT`），编译器基于持久化 `jsxStack` 实现 LIFO 临时闭合，并消除同分片内已闭合短标签的冗余预览补丁：

| 流式阶段 | 输入前缀示例 | 增量补丁动作 | 节点稳定身份与标记变化 |
| :---: | :--- | :--- | :--- |
| 1 | `<Card>` | `INSERT_NODE`（`Card`，`PREVIEWABLE`，`syntheticAutoClosed: true`）+ 临时 `IUI-I003` | `block:ui-1/Card:0` 创建（`creationCount = 1`） |
| 2 | `<Card><Text>预算` | `INSERT_NODE`（`Text` 元素，`PREVIEWABLE`，`syntheticAutoClosed: true`）+ `INSERT_NODE`（`Text` 文本叶节点 `"预算"`） | `block:ui-1/Card:0/Text:0` 创建 |
| 3 | `<Card><Text>预算</Text>` | 退役 `Text` 的 `IUI-I003` + `CONFIRM_CLOSE`（`Text`，`COMMITTED`） | **`Text` 身份零变更、零删除重建**（`deletionCount = 0`） |
| 4 | `<Card><Text>预算</Text></Card>` | 退役 `Card` 的 `IUI-I003` + `CONFIRM_CLOSE`（`Card`，`COMMITTED`） | **`Card` 身份零变更**，仅 `syntheticAutoClosed: true → false` |

**严禁自动补全的可执行与业务权威边界**：
- 未闭合 JS 函数、表达式、事件回调、字符串、模板字符串、块注释、`state(...)` 初始化、`resource(...)` 声明一律保持 `DEFERRED_INCOMPLETE`，零自动补全执行。
- 严禁伪造缺失的 SKU ID、商品价格、库存、事件逻辑或用户选择。

## 3. 编译期 6 阶段首帧判定（根治 Phase 00 `P00-03` 首帧误判）

[`FirstFrameTracker`](../../../../packages/intelligent-ui-compiler/src/firstFrame/firstFrameJudge.ts) 严格区分编译器可证明范围（前 4 项 `COMPILER_PROVEN`）与需浏览器/运行时实证范围（后 2 项 `REQUIRES_BROWSER_AND_RUNTIME`）：

1. `FIRST_PARSEABLE_NODE`：首个语法可识别节点。
2. `FIRST_PREVIEWABLE_STRUCTURE`：首个非纯挂起的可预览结构。
3. `FIRST_VISIBLE_CONTENT_CANDIDATE`：**严格过滤以下假首帧**——仅有未闭合开始标记（`<Card title="x`）、空容器（`<Stack><Card></Card></Stack>`）、纯空白文本、纯注释、纯 `:::js` 声明块、隐藏节点（`hidden={true}` / `visible={false}`）、`PendingNode`、子节点全被拒绝的容器、以及无可见标签/默认值的空组件；仅在识别到非空 Markdown 正文、已完成开始标签且具有可见默认值/标签的交互控件（如 `<Slider min={0} max={100} />`）、非空 `<Text>`、合法 `<Metric>` 或 `<ResourceView>` 占位节点时触发。
4. `FIRST_INTERACTIVE_PROGRAM_READY`：首个事件绑定或 `bind={state}` 控件及其全部依赖作用域程序均已 `ELIGIBLE` 可提交的时刻。
5. `FIRST_BROWSER_PAINT` / 6. `FIRST_SUCCESSFUL_USER_INTERACTION`：本阶段未运行真实浏览器渲染器，诚实固定为 `reached: false`（留待 Phase 05/06 验收）。
