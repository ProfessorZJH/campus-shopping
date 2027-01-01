# 17 · Phase 03 隔离 JavaScript Runtime 交接契约、权威 ABI 与 8 份真实编译样本

类型与 Schema 权威源：[`src/types/program.ts`](../../../../packages/intelligent-ui-compiler/src/types/program.ts)、[`schemas/runtime-abi.json`](../../../../packages/intelligent-ui-compiler/schemas/runtime-abi.json)、[`schemas/runtime-abi.schema.json`](../../../../packages/intelligent-ui-compiler/schemas/runtime-abi.schema.json)、[`src/abi/runtimeAbiVerifier.ts`](../../../../packages/intelligent-ui-compiler/src/abi/runtimeAbiVerifier.ts)、[`schemas/program-manifest.schema.json`](../../../../packages/intelligent-ui-compiler/schemas/program-manifest.schema.json)、[`schemas/block-patch-envelope.schema.json`](../../../../packages/intelligent-ui-compiler/schemas/block-patch-envelope.schema.json)。

## 1. 18 项 Phase 03 Runtime 接入契约规范

Phase 03（客户端隔离 QuickJS-NG WASM Runtime）直接消费 `BlockPatchEnvelope.programDelta`（或聚合后的 `ProgramManifest`），**严禁在客户端重新解析原始 Markdown/JSX/JS 模型文本**：

1. **`ProgramManifest` 与 Runtime ABI 版本**：`manifestVersion === "iui-program/1.0"`，`abiVersion === "iui-runtime-abi/1.0"`，`protocolIdentifier === "iui-lang/1.0"`，`languageVersion === "1.0.0"`（版本不兼容必须拒绝加载）。
2. **程序片段结构与三参包装签名（`ProgramFragment`）**：分四类 `kind`——`scope_logic`（块/文档状态、派生、资源与辅助函数注册）、`prop_expression`（动态属性求值函数）、`render_expression`（子表达式求值函数，内嵌 JSX 已降级为 `createElement` / `createFragment`）、`event_handler`（事件事务包装函数）。全部编译为标准 ES2022 三参函数表达式 `(function <fn>(<rt>, <docScope>, <blockScope>) { "use strict"; ... })`；当模型代码使用 `__rt` / `__scope` 等标识符时，服务端符号卫生机制确定性重命名内部形参（如 `__rt$iui0`），Runtime 按形参位置 `(0: runtime_bridge, 1: doc_scope, 2: block_scope)` 注入受控桥接对象，不依赖固定形参字符串。
3. **事件函数引用机制**：`ComponentInstruction.events[]` 通过 `(eventId, fragmentId, deliveryMode)` 关联 `EventFunctionDescriptor`；内嵌 `.map()` 或辅助函数动态子树通过 `<rt>.createElement(..., { events: { onClick: <rt>.createEventTransaction(mode, fn) } }, children)` 绑定。
4. **状态单次初始化（`StateDeclarationDescriptor`）**：`initPolicy` 固定为 `"INIT_ONCE_PRESERVE_USER_STATE"`。生成代码调用 `<rt>.ensureStateSlot(stateDeclarationId, () => (initExpr), { initOnce: true })`；若该 `stateDeclarationId` 在当前 5 元组 `StateIdentity` 命名空间已存在槽位，**Runtime 必须直接返回已有响应式句柄且绝不重新调用 `initThunk`**。
5. **派生依赖表达（`DerivedDeclarationDescriptor`）**：生成代码调用 `<rt>.defineDerivedSlot(derivedDeclarationId, dependencyIds, () => <rt>.withReadOnlyBarrier("PURE_DERIVED", computeFn))`；`dependencies` 列出上游 `stateDeclarationId` / `derivedDeclarationId`（同时体现在 `ProgramManifest.dependencies` 的 `reads_state` / `reads_derived` 有向无环边），供 Runtime 按拓扑序重算。
6. **状态身份确定**：由五元组 `StateIdentity` `(tenantId, conversationId, messageId, instanceId, stateNamespace)` + `stateDeclarationId` 唯一寻址。
7. **程序增量追加**：随着 `BlockPatchEnvelope` 流式到达，Runtime 仅注册 `programDelta.commitFragments` 中尚未加载的 `fragmentId`。
8. **合法更新与重复提交区分**：已提交的 `ProgramFragment`（`immutable: true`）具有稳定 `fragmentId` + `codeHash`；相同 `(fragmentId, codeHash)` 重复到达视为幂等无操作，同 `fragmentId` 不同 `codeHash` 视为协议违例拒绝。`ComponentInstruction` 与对应 `SourceMapping` 允许随 `CONFIRM_CLOSE` 增量更新 `completionStatus`、`childNodeIds` 与完整元素 `sourceSpan`（同时保留 `openingTagSpan`）。
9. **已失效程序处理**：收到 `programDelta.retireFragmentIds` 或节点 `ISOLATE_ERROR`（`BLOCKED_INVALID`）时，Runtime 必须卸载对应未激活引用、同步移除失效映射与 `UNBIND_RESOURCE_TARGET` 资源关联，并阻断其事件触发。
10. **静态校验与动态校验边界**：语法、词法作用域、禁止全局对象、`derived` 静态纯度/无环、组件名与静态属性类型已由服务端编译器完成；运行期计算值（如算术得到 `min > max`、`NaN`、动态枚举字符串、数组长度爆炸、死循环与内存配额）**必须由 Phase 03 Runtime 动态强制校验**。
11. **只读求值期写屏障（`readOnlyWriteBarrier: true`）**：执行 `PURE_DERIVED`、`PURE_RENDER`、`PURE_PROP` 上下文（即 `<rt>.withReadOnlyBarrier(context, thunk)`）期间，Runtime 必须开启写屏障——任何尝试修改 `state.value` 或调用事务写接口的操作立即抛出运行时只读违例并局部隔离，防止静态分析未覆盖的动态别名逃逸。
12. **事件事务要求（`transactional: true`）**：`EVENT_HANDLER` 在 `<rt>.createEventTransaction(deliveryMode, fn)` 内执行；同一事件帧内的多次 `state.value = ...`（及从 `<rt>` 解构的显式 `batch(() => ...)`）合并为一次原子状态提交后再触发派生重算。
13. **异常回滚边界（`rollbackOnException: true`）**：若事件回调执行中途抛出异常、超过 CPU 指令/时间片配额（`<=150ms`）或触及内存配额（`<=16MB`），Runtime **必须将该次事务内已暂存的全部状态写入原子回滚至事件前快照**，保留其余健康控件继续可交互（根治 Phase 00 Baseline A `F04` 永久墓碑化缺陷）。
14. **资源声明、预取与增量目标绑定定位**：`scope_logic` 通过 `<rt>.bindResourceSlot(resourceId, resourceKind, normalizedParameters)` 同步绑定只读资源槽位；宿主根据单次 `resourcePrefetchDelta` 提前拉取只读数据，并结合后续增量到达的 `programDelta.resourceBindings`（`BIND_RESOURCE_TARGET` / `UNBIND_RESOURCE_TARGET`）维护 `targetComponentNodeIds`，按 `(messageId, resourceId)` 注入结果（单调递增 `resourceVersion`，丢弃乱序旧响应）驱动关联组件重求值。
15. **Runtime 必须重新验证的输入**：`ProgramManifest.runtimeValidations` 显式列出了所有 `staticTypeStatus === "RUNTIME_VALIDATION_REQUIRED"` 的 `(nodeId, componentType, propName, expectedValueType, enumValues, fragmentId)`，Runtime 在把计算属性交给 Reconciler 前必须逐项复验类型与有限数值（拒绝 `NaN`/`Infinity`）。
16. **受控宿主桥接能力（`HostBridgeContract`）**：仅开放 `'readonly_catalog_snapshot'`、`'readonly_resource_prefetch'`、`'commerce_draft_intent'` 三项受控只读/草稿意图通道；强制 `directNetworkEgressAllowed: false`、`domAccessAllowed: false`、`directTransactionWriteAllowed: false`。
17. **错误定位与确定性源码映射**：所有 `fragment`、`state`、`derived`、`event`、`component` 与 `resource` 均通过 `programDelta.sourceMappings` 增量同步至 `ProgramManifest.sourceMappings`（`component` 同时区分 `openingTagSpan` 与闭合后的完整 `sourceSpan`），Runtime 捕获运行异常时可精确回映至模型 UTF-8 源码位置。
18. **程序片段依赖就绪条件**：执行任一 `ProgramFragment` 或启用任一 `EventFunctionDescriptor` 前，必须确认 `requiredScopeIds`、`requiredFragmentIds` 与 `readyWhenFragmentIds` 已全部在当前会话加载就绪，且 `<docScope>.symbols` / `<blockScope>.symbols` 已由前置 `scope_logic` 通过 `<blockScope>.exportSymbols({ ... })` 导出完毕。

## 2. 冻结 Runtime ABI 权威接口速览（`iui-runtime-abi/1.0`）

完整 13 维契约（所属对象、版本、参数数量、参数类型、返回类型、同步/异步语义、可用求值上下文、是否允许写状态、是否要求事务、错误处理、生命周期、宿主权限范围）以 [`schemas/runtime-abi.json`](../../../../packages/intelligent-ui-compiler/schemas/runtime-abi.json) 为唯一权威源，并由非执行型 ESTree 词法绑定检查器 [`verifyProgramManifestAbi`](../../../../packages/intelligent-ui-compiler/src/abi/runtimeAbiVerifier.ts) 强制验证：

| 所属对象 | 接口名称 | 类型 / 参数数量 | 允许写状态 / 要求事务 | 可用 `ProgramFragment` 上下文 | 宿主权限范围 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `runtime_bridge` (`param 0`) | `ensureStateSlot(id, initThunk, { initOnce: true })` | `method` (`3`) | `true`（仅首次建槽）/ `false` | `INITIALIZATION` | `none` |
| `runtime_bridge` (`param 0`) | `defineDerivedSlot(id, depIds, barrierThunk)` | `method` (`3`) | `false` / `false` | `INITIALIZATION` | `none` |
| `runtime_bridge` (`param 0`) | `bindResourceSlot(id, kind, normalizedParams)` | `method` (`3`) | `false` / `false` | `INITIALIZATION` | `readonly_resource_prefetch` |
| `runtime_bridge` (`param 0`) | `withReadOnlyBarrier(context, thunk)` | `method` (`2`) | `false` / `false` | `INITIALIZATION`, `PURE_DERIVED`, `PURE_RENDER`, `PURE_PROP` | `none` |
| `runtime_bridge` (`param 0`) | `createEventTransaction(deliveryMode, handlerFn)` | `method` (`2`) | `true`（触发期）/ `true` | 全部 5 类（构造包装器同步无副作用，触发时开启事务） | `none` |
| `runtime_bridge` (`param 0`) | `createElement(type, descriptor, children)` | `method` (`3`) | `false` / `false` | 全部 5 类 | `none` |
| `runtime_bridge` (`param 0`) | `createFragment(children)` | `method` (`1`) | `false` / `false` | 全部 5 类 | `none` |
| `runtime_bridge` (`param 0`) | `batch(mutatorFn)` | `method` (`1`) | `true` / `true` | `INITIALIZATION`（供事件调用的辅助函数）, `EVENT_HANDLER` | `none` |
| `runtime_bridge` (`param 0`) | `catalog`（及只读 `get`/`list`/`items`） | `namespace_object` | `false` / `false` | 全部 5 类 | `readonly_catalog_snapshot` |
| `doc_scope` (`param 1`) | `symbols` | `property` | `false` / `false` | 全部 5 类 | `none` |
| `block_scope` (`param 2`) | `symbols` | `property` | `false` / `false` | 全部 5 类 | `none` |
| `block_scope` (`param 2`) | `exportSymbols(exportedRecord)` | `method` (`1`) | `false` / `false` | `INITIALIZATION` | `none` |

## 3. 8 份真实可消费编译输出样本清单

全部由 [`run_streaming_demos.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_streaming_demos.mjs) 真实流式编译生成，并通过 `program-manifest.schema.json`、`block-patch-envelope.schema.json`、`acorn` ES2022 纯语法校验及 `verifyProgramManifestAbi` ABI 一致性校验：

1. **简单计数器**：[`handover-samples/01-simple-counter.json`](handover-samples/01-simple-counter.json)（`COMMITTED` / `ELIGIBLE`，4 个程序片段，6 个增量信封）
2. **三滑块比例预算联动（`EX03` / `C01`）**：[`handover-samples/02-three-slider-linkage.json`](handover-samples/02-three-slider-linkage.json)（含锁定与零权重回退完整算法）
3. **商品预算与异步资源模拟**：[`handover-samples/03-product-budget-simulation.json`](handover-samples/03-product-budget-simulation.json)（含 `catalog.snapshot` 提前预取与 `ResourceView` 绑定）
4. **支持撤销重做的动态方案编辑器（`EX04` / `C03`）**：[`handover-samples/04-undo-redo-editor.json`](handover-samples/04-undo-redo-editor.json)（6 状态、3 派生、4 事件回调、8 程序片段）
5. **多 UI Block 共享与隔离状态混排**：[`handover-samples/05-multi-ui-block.json`](handover-samples/05-multi-ui-block.json)（`scope="document"` 跨块共享状态 + 两个块级私有状态，10 程序片段）
6. **多指标商品动态加权排序（`EX06` / `C04`）**：[`handover-samples/06-complex-ranking.json`](handover-samples/06-complex-ranking.json)（纯派生复制排序 + `.map()` 内嵌 JSX 降级）
7. **流中局部未完成快照（`STREAMING`）**：[`handover-samples/07-partial-incomplete-streaming.json`](handover-samples/07-partial-incomplete-streaming.json)（前序按钮已 `COMMITTED` + 可交互，尾部未闭合 `:::js` 保持 `DEFERRED_INCOMPLETE`）
8. **局部失败隔离恢复**：[`handover-samples/08-local-failure-recovery.json`](handover-samples/08-local-failure-recovery.json)（前序健康按钮保留 `COMMITTED` + 可消费程序片段，尾部 `IUI-E305` 与未知组件局部隔离为 `BLOCKED_INVALID`）
