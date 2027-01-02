# 05b · Phase 02 嵌套 JSX 事件辅助函数作用域解构缺陷最小复现与最小兼容修复说明

- **文档性质**：遵循 Phase 03 阶段边界规则（“如果发现 Phase 02 存在真实契约缺陷，先写最小失败复现与独立说明；允许针对阻塞问题实施最小兼容修复，不得借机重新设计整个编译器”）出具的独立缺陷说明。
- **发现阶段**：Phase 03 隔离 QuickJS-NG WASM Runtime 接入 Phase 02 冻结基准（`68afa008b9c7bbf9ad79dde192e16e5e5e0ca6e3`）交接样本执行期。
- **协议影响**：**零协议变更**（`iui-patch/1.0`、`iui-program/1.0`、`iui-runtime-abi/1.0`、`iui-lang/1.0` Schema 与 Phase 01 冻结 AST 完全不变）。

---

## 1. 最小失败复现（Minimal Failure Reproduction）

### 1.1 最小输入源码

```markdown
:::js
const count = state(0);
function bump(delta) {
  count.value = count.value + delta;
}
:::
<Stack>
  {[1].map((step) => (
    <Button key={String(step)} onClick={() => bump(step)}>加一({count.value})</Button>
  ))}
</Stack>
```

### 1.2 冻结基准 `68afa008` 的实际编译产物（缺陷态）

在 `68afa008` 中，`frag::block:ui-1/js:1`（`scope_logic`）已正确导出 `bump`：

```js
__scope.exportSymbols({ count, bump });
```

但 `frag::block:ui-1/Stack:1/Expr:0`（`render_expression`）实际生成的代码为：

```js
(function __iui_unit(__rt, __docScope, __blockScope) {
  "use strict";
  const { batch, catalog } = __rt;
  const { count } = __blockScope.symbols;
  return __rt.withReadOnlyBarrier("PURE_RENDER", () => ([1].map((step) => (
    __rt.createElement("Button", {
      parentScopePath: "block:ui-1/Stack:1",
      key: (String(step)),
      props: {  },
      events: {
        "onClick": __rt.createEventTransaction("discrete_barrier", (() => bump(step)))
      }
    }, ["加一(", (count.value), ")"])
  ))));
})
```

### 1.3 QuickJS-NG WASM 真实执行失败现象

1. 由于 Phase 02 严格遵守“服务端零执行模型 JS”原则，`verifyPureEs2022Syntax`（`acorn.parse`）与 `verifyProgramManifestAbi` 仅做语法与 ABI 静态绑定校验，在 `68afa008` 中未触发运行期解析。
2. 当 Phase 03 将该片段送入严格隔离、零全局符号泄漏的 QuickJS-NG WASM 沙箱执行时：
   - 首次渲染（`PURE_RENDER`）成功返回 `Button` 虚拟节点（闭包 `() => bump(step)` 尚未调用）；
   - 用户点击按钮触发 `onClick` 事务时，严格模式闭包查找词法作用域内的 `bump`，因头部仅生成了 `const { count } = __blockScope.symbols;`（漏解构 `bump`），立即抛出 `ReferenceError: 'bump' is not defined`；
   - 同时 `ProgramManifest.dependencies` 缺失了 `frag::block:ui-1/Stack:1/Expr:0 -> fn::block:ui-1::bump`（`calls_helper`）依赖边。

### 1.4 受影响的 Phase 02 交接样本清单

在 `68afa008` 的 8 份交接样本中，以下 3 份含 `.map()` 内嵌 JSX 事件回调的样本均存在同一漏解构现象：

| 交接样本 | 片段 ID | 已解构符号 | 漏解构的已导出事件辅助函数 |
| :--- | :--- | :--- | :--- |
| [`02-three-slider-linkage.json`](../phase-02/handover-samples/02-three-slider-linkage.json) | `frag::block:ui-1/Card:2/Stack:0/Stack:1/Expr:0` | `labels, values, locks` | `rebalance, toggleLock` |
| [`03-product-budget-simulation.json`](../phase-02/handover-samples/03-product-budget-simulation.json) | `frag::block:ui-1/Card:2/Stack:0/Expr:1` | `plan, resolveRef` | `setQty, moveRow` |
| [`04-undo-redo-editor.json`](../phase-02/handover-samples/04-undo-redo-editor.json) | `frag::block:ui-1/Card:2/Stack:0/Stack:3/Expr:0` | `items` | `adjustQty, removeItem` |

---

## 2. 精确根因定位

1. 在 [`packages/intelligent-ui-compiler/src/semantics/incrementalAnalyzer.ts`](../../../../packages/intelligent-ui-compiler/src/semantics/incrementalAnalyzer.ts) 处理内嵌 JSX 元素事件属性时，为保持与 Phase 01 冻结 `static_analyzer.mjs` 的 `ExpressionNode.referencedIdentifiers` 字段逐字一致，内嵌 `EventBinding` 使用了独立的 `innerRefs` 集合记录 `ev.expression.referencedIdentifiers`，未并入外层 `PURE_RENDER` 表达式的 `ctx.referencedIdentifiers`。
2. 在 [`packages/intelligent-ui-compiler/src/codegen/programGenerator.ts`](../../../../packages/intelligent-ui-compiler/src/codegen/programGenerator.ts) 的 `compileExpressionFragment` 中，生成 `__docScope.symbols` / `__blockScope.symbols` 解构语句与 `ProgramDependency` 时仅遍历了外层 `opts.referencedIdentifiers`，未合并内嵌 JSX 子树中自由引用的作用域符号（如事件回调引用的 `rebalance`、`toggleLock`、`setQty`、`moveRow`、`adjustQty`、`removeItem`）。

---

## 3. 最小兼容修复边界（禁止借机重构编译器）

1. **不动 `incrementalAnalyzer.ts` 与 Phase 01 AST 语义**：保持 `DocumentNode` 与 Phase 01 冻结 Oracle 100% 零差异。
2. **严禁在 Phase 03 Runtime 中把作用域符号泄漏到 QuickJS `globalThis`**：若靠污染沙箱全局对象绕过该问题，会破坏块级同名状态隔离与严格 ABI 契约。
3. **仅在 `programGenerator.ts::compileExpressionFragment` 实施最小词法自由标识符补全**：
   - 当 `opts.estree` 包含内嵌 JSX（`JSXElement` / `JSXFragment`）时，词法扫描 `opts.estree` 中未被内部函数形参或局部声明遮蔽的自由标识符，按序并入 `effectiveReferencedIdentifiers`；
   - 自动补齐 `const { ... } = __blockScope.symbols;` / `__docScope.symbols;` 解构绑定及对应 `ProgramDependency`（如 `calls_helper`）。
4. **完整重跑受影响的全部 Phase 02 编译器门禁**：
   - 新增独立回归单测 [`phase03HandoverNestedEventScope.test.ts`](../../../../packages/intelligent-ui-compiler/tests/phase03HandoverNestedEventScope.test.ts)；
   - 重新生成 8 份交接样本并重跑 Phase 02 全套单元、差分、95,319 前缀、38,658 帧 Wire-Ready 序列化、变异测试及五轮独立进程性能门禁。
