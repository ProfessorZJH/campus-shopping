# 05 · `iui-runtime-abi/1.0` 权威契约一致性与预加载守卫

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **唯一权威源**：[`runtime-abi.json`](../../../../packages/intelligent-ui-compiler/schemas/runtime-abi.json)、[17-phase-03-runtime-contract.md](../phase-02/17-phase-03-runtime-contract.md)、[`program.ts`](../../../../packages/intelligent-ui-compiler/src/types/program.ts)。
- **运行时实现**：[`fragmentAbiGuard.ts`](../../../../packages/intelligent-ui-runtime/src/abi/fragmentAbiGuard.ts)、[`quickjsAbiBootstrap.ts`](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)、[`runtimeSessionEngine.ts`](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)。

---

## 1. 冻结版本标识与四类 `ProgramFragment`

加载任意 `ProgramManifest` 或 `BlockPatchEnvelope` 前，运行时强制核对以下冻结常量（[`runtimeProtocol.ts`](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)），任一不匹配立即抛出 `IUI-RT-ABI-001` 拒绝加载：

| 常量名 | 冻结权威值 |
| :--- | :--- |
| `AUTHORITATIVE_ABI_VERSION` | `"iui-runtime-abi/1.0"` |
| `AUTHORITATIVE_MANIFEST_VERSION` | `"iui-program/1.0"` |
| `AUTHORITATIVE_PROTOCOL_IDENTIFIER` | `"iui-lang/1.0"` |
| `AUTHORITATIVE_LANGUAGE_VERSION` | `"1.0.0"` |
| `AUTHORITATIVE_PATCH_VERSION` | `"iui-patch/1.0"` |
| `RUNTIME_OUTPUT_CONTRACT_VERSION` | `"iui-runtime-output/1.0"` |

四类 `ProgramFragmentKind` 与求值上下文对应关系：

| `ProgramFragment.kind` | 典型 `executionContext` | 协调器调用时机 | 副作用与写状态权限 |
| :--- | :--- | :--- | :--- |
| `scope_logic` | `INITIALIZATION` | 依赖就绪后由 `EXEC_SCOPE_LOGIC` 执行一次 | 允许调用 `ensureStateSlot`、`defineDerivedSlot`、`bindResourceSlot`、`block_scope.exportSymbols`（失败原子回滚本次注册）。 |
| `prop_expression` | `PURE_PROP` | 属性评估期由 `EVAL_PROP` 在只读写屏障内求值 | 严格只读；禁止写 `state.value` 与调用 `batch()`。 |
| `render_expression` | `PURE_RENDER` | 子树渲染期由 `EVAL_RENDER` 在只读写屏障内求值（内嵌 JSX 已编译为 `createElement`/`createFragment`） | 严格只读；允许构造 `createEventTransaction` 包装器但不可直接执行。 |
| `event_handler` | `EVENT_HANDLER` | 绑定阶段由 `BIND_STATIC_EVENT` 取得非可调用品牌对象；触发阶段在 `STAGE_EVENT_TX` 内执行回调函数 | 允许在活跃事务中修改 `state.value` 与调用嵌套 `batch()`。 |

---

## 2. 三参位置注入与符号卫生兼容

全部编译片段均为严格模式 ES2022 三参函数表达式：

```js
(function __iui_unit(param0, param1, param2) {
  "use strict";
  // ...
})
```

| 参数位置 | `ownerObject` | 典型标识符 | 符号卫生说明 |
| :---: | :--- | :--- | :--- |
| `0` | `runtime_bridge` | `__rt` | 模型代码声明同名变量时，编译器确定性重命名为 `__rt$iui0` 等；运行时按位置 `0` 注入，不依赖变量名。 |
| `1` | `doc_scope` | `__docScope` | 文档级共享作用域容器（`scopeId = "doc"`）；仅暴露只读 `symbols`。 |
| `2` | `block_scope` | `__scope` / `__blockScope` | 当前块（或文档）作用域容器；`EXEC_SCOPE_LOGIC` 时开放 `exportSymbols`，其余上下文传只读 `docObj` 视图。 |

在 QuickJS-NG 注册时，`REGISTER_FRAGMENT` 强制验证 `typeof fnArg === "function" && fnArg.length === 3`，不满足即返回 `IUI-RT-ABI-001`。同时沙箱内部通过私有 `WeakMap`（`stateHandleBrand`、`derivedHandleBrand`、`resourceHandleBrand`、`eventDispatcherBrand`）对全部响应式句柄与事件分发器做不可伪造品牌校验。

---

## 3. 15 项冻结 ABI 接口完整对照表（`iui-runtime-abi/1.0`）

下表完整映射 [`runtime-abi.json`](../../../../packages/intelligent-ui-compiler/schemas/runtime-abi.json) 的全部 15 条接口定义：

| # | `ownerObject` | 接口名 | `kind` | `arity` | 参数类型签名 | 返回类型 | 允许的 `EvaluationContext` | 允许写状态 / 须事务 | 宿主权限范围 | 异步语义与错误隔离 |
| :---: | :--- | :--- | :--- | :---: | :--- | :--- | :--- | :---: | :--- | :--- |
| 1 | `runtime_bridge` | `ensureStateSlot` | `method` | `3` | `(stateDeclarationId: string, initThunk: () => SerializableValue, options: { readonly initOnce: true })` | `StateHandle<SerializableValue>` | `INITIALIZATION` | `true`（仅首次建槽）/ `false` | `none` | 同步；`initThunk` 处只读屏障下执行；异常回滚 `scope_block` 本次注册 |
| 2 | `runtime_bridge` | `defineDerivedSlot` | `method` | `3` | `(derivedDeclarationId: string, dependencyIds: readonly string[], computeWithBarrierThunk: () => unknown)` | `ReadonlyDerivedHandle<unknown>` | `INITIALIZATION` | `false` / `false` | `none` | 同步；注册期检环；异常隔离该派生槽不拖垮兄弟控件 |
| 3 | `runtime_bridge` | `bindResourceSlot` | `method` | `3` | `(resourceId: string, resourceKind: "catalog.sku" \| "catalog.snapshot" \| "media.product_image" \| "merchant.hours", normalizedParameters: Readonly<Record<string, JsonValue>>)` | `ReadonlyResourceHandle` | `INITIALIZATION` | `false` / `false` | `readonly_resource_prefetch` | 同步建槽 + 宿主异步单调版本回填；异常仅影响 `resource_slot` |
| 4 | `runtime_bridge` | `withReadOnlyBarrier` | `method` | `2` | `(context: "PURE_DERIVED" \| "PURE_RENDER" \| "PURE_PROP", computeThunk: () => unknown)` | `unknown` | `INITIALIZATION`, `PURE_DERIVED`, `PURE_RENDER`, `PURE_PROP` | `false` / `false` | `none` | 同步入栈、`finally` 出栈；写逃逸抛 `IUI-RT-BARRIER-006` 隔离 `expression_unit` |
| 5 | `runtime_bridge` | `createEventTransaction` | `method` | `2` | `(deliveryMode: "continuous_coalesceable" \| "discrete_barrier", handlerFn: (...args: unknown[]) => void)` | `TransactionalEventDispatcher` | 全部 5 类 | `true`（仅触发期）/ `true` | `none` | 同步返回不可调用品牌对象；触发时开事务，异常/超时原子回滚 `event_transaction` |
| 6 | `runtime_bridge` | `createElement` | `method` | `3` | `(componentType: string, descriptor: { parentScopePath, key, props, events }, children: readonly unknown[])` | `VirtualUiElement` | 全部 5 类 | `false` / `false` | `none` | 同步构造虚拟节点；校验节点数 `<=512`、深度 `<=18`、事件须由 `createEventTransaction` 包装 |
| 7 | `runtime_bridge` | `createFragment` | `method` | `1` | `(children: readonly unknown[])` | `VirtualUiFragment` | 全部 5 类 | `false` / `false` | `none` | 同步构造片段节点；异常传播至所属 `expression_unit` |
| 8 | `runtime_bridge` | `batch` | `method` | `1` | `(mutatorFn: () => void)` | `void` | `INITIALIZATION`, `EVENT_HANDLER` | `true` / `true` | `none` | 同步可重入（`batchDepth`）；只读屏障下抛 `IUI-RT-BARRIER-006`，事务外抛 `IUI-RT-TX-007` |
| 9 | `runtime_bridge` | `catalog` | `namespace_object` | — | — | `ReadonlyCatalogSnapshotNamespace` | 全部 5 类 | `false` / `false` | `readonly_catalog_snapshot` | 同步深度冻结命名空间对象，写操作抛异常 |
| 10 | `catalog_namespace` | `catalog.get` | `method` | `1` | `(skuId: string)` | `ReadonlyCatalogItem \| null` | 全部 5 类 | `false` / `false` | `readonly_catalog_snapshot` | 同步查询本轮快照；未知 SKU 返回 `null`，零网络请求 |
| 11 | `catalog_namespace` | `catalog.list` | `method` | `0` | `()` | `readonly ReadonlyCatalogItem[]` | 全部 5 类 | `false` / `false` | `readonly_catalog_snapshot` | 同步返回冻结只读数组；空快照返回 `[]` |
| 12 | `catalog_namespace` | `catalog.items` | `property` | — | — | `readonly ReadonlyCatalogItem[]` | 全部 5 类 | `false` / `false` | `readonly_catalog_snapshot` | 同步冻结数组 getter；原地 `.sort`/`.push` 抛异常 |
| 13 | `doc_scope` | `doc_scope.symbols` | `property` | — | — | `Readonly<Record<string, unknown>>` | 全部 5 类 | `false` / `false` | `none` | 同步只读 `Proxy`；直写/删除/重定义抛 `IUI-RT-ABI-001` |
| 14 | `block_scope` | `block_scope.symbols` | `property` | — | — | `Readonly<Record<string, unknown>>` | 全部 5 类 | `false` / `false` | `none` | 同步只读 `Proxy`；直写/删除/重定义抛 `IUI-RT-ABI-001` |
| 15 | `block_scope` | `block_scope.exportSymbols` | `method` | `1` | `(exportedRecord: Readonly<Record<string, unknown>>)` | `void` | `INITIALIZATION` | `false` / `false` | `none` | 同步暂存入 `activeScopeLogicStaging.exports`，仅在 `scope_logic` 成功时原子发布 |

**宿主桥接安全契约（`HostBridgeContract`）**：`verifyHostBridgeContract()` 强制校验 `allowedCapabilities` 仅为 `['readonly_catalog_snapshot', 'readonly_resource_prefetch', 'commerce_draft_intent']` 子集，且 `directNetworkEgressAllowed === false`、`domAccessAllowed === false`、`directTransactionWriteAllowed === false`。

---

## 4. 预注册静态守卫（`fragmentAbiGuard.ts`）

在将任何 `ProgramFragment` 送入 QuickJS-NG 编译之前，[`verifyFragmentAbiBeforeLoad`](../../../../packages/intelligent-ui-runtime/src/abi/fragmentAbiGuard.ts) 在浏览器安全、零 Node 依赖的前提下执行静态预检：

```mermaid
flowchart TD
  In["ProgramFragment 到达"] --> Hash["校验 codeHash === computeDeterministicFnv1a64(code)<br/>(不符 -> IUI-RT-FRAG-002)"]
  Hash --> Meta["校验 kind / executionContext / syntaxVerifiedEs2022 === true<br/>(不符 -> IUI-RT-ABI-001)"]
  Meta --> Tok["tokenizeJsSurface()<br/>剥离字符串/模板/注释，零 Markdown/JSX 解析"]
  Tok --> Sig["解析三参包装函数签名 (param0, param1, param2)<br/>支持 __rt$iui0 等卫生重命名"]
  Sig --> Alias["追踪 const { batch, catalog } = param0 解构别名<br/>拒绝未知成员"]
  Alias --> Scan["逐成员检查 param0 / param1 / param2 / catalog：<br/>禁动态索引 obj[expr]、禁未绑定方法提取、禁 ...spread、核对 arity 与 allowedContexts"]
  Scan -->|"通过"| Qjs["送入 QuickJS-NG REGISTER_FRAGMENT<br/>(校验 fn.length === 3 并位置注入)"]
  Scan -->|"拒绝"| Err["记录 IUI-RT-ABI-001 并标记 failedFragmentIds"]
```

1. **零误报字符串剥离**：`tokenizeJsSurface` 将字符串、模板字符串与注释折叠为中性 `'string'` 令牌，避免用户文案中的 `__rt.foo` 触发误拦截。
2. **禁止反射与逃逸语法**：拒绝计算成员访问（`param0[expr]`）、`catalog[expr]`、脱离调用的裸方法引用（如 `const f = param0.ensureStateSlot`）以及展开参数调用（`param0.ensureStateSlot(...args)`）。

---

## 5. 与 Phase 02 代码生成缺陷复现文档的协同

在接入 Phase 02 冻结基准 `68afa008` 的交接样本时，Phase 03 严格隔离执行立即捕获了 3 份含 `.map()` 内嵌 JSX 事件回调样本中的真实缺陷（`rebalance`、`toggleLock`、`setQty`、`moveRow`、`adjustQty`、`removeItem` 未被解构导致点击抛 `ReferenceError`），详见独立缺陷报告：[05b-phase-02-codegen-defect-reproduction.md](./05b-phase-02-codegen-defect-reproduction.md)。

**关键架构守则**：Phase 03 明确拒绝通过将作用域符号写入 QuickJS `globalThis` 来“绕过”该缺陷，而是坚持严守 `iui-runtime-abi/1.0` 三参作用域隔离，并推动在编译器 `programGenerator.ts::compileExpressionFragment` 中完成最小兼容词法自由标识符补全。
