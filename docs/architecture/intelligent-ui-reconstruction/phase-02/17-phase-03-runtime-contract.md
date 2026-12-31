# 17 · Phase 03 隔离 JavaScript Runtime 交接契约与 8 份真实编译样本

类型与 Schema 权威源：[`src/types/program.ts`](../../../../packages/intelligent-ui-compiler/src/types/program.ts)、[`schemas/program-manifest.schema.json`](../../../../packages/intelligent-ui-compiler/schemas/program-manifest.schema.json)、[`schemas/block-patch-envelope.schema.json`](../../../../packages/intelligent-ui-compiler/schemas/block-patch-envelope.schema.json)。

## 1. 18 项 Phase 03 Runtime 接入契约规范

Phase 03（客户端隔离 QuickJS-NG WASM Runtime）直接消费 `BlockPatchEnvelope.programDelta`（或聚合后的 `ProgramManifest`），**严禁在客户端重新解析原始 Markdown/JSX/JS 模型文本**：

1. **`ProgramManifest` 版本**：`manifestVersion === "iui-program/1.0"`，`protocolIdentifier === "iui-lang/1.0"`，`languageVersion === "1.0.0"`（版本不兼容必须拒绝加载）。
2. **程序片段结构（`ProgramFragment`）**：分四类 `kind`——`scope_logic`（块/文档状态、派生与辅助函数注册）、`prop_expression`（动态属性求值函数）、`render_expression`（子表达式求值函数，内嵌 JSX 已降级为 `__rt.createElement`）、`event_handler`（事件事务包装函数）。全部为标准 ES2022 脚本。
3. **事件函数引用机制**：`ComponentInstruction.events[]` 通过 `(eventId, fragmentId, deliveryMode)` 关联 `EventFunctionDescriptor`；内嵌 `.map()` 动态子树通过 `__rt.createElement(..., { events: { onClick: __rt.createEventTransaction(mode, fn) } })` 绑定。
4. **状态单次初始化（`StateDeclarationDescriptor`）**：`initPolicy` 固定为 `"INIT_ONCE_PRESERVE_USER_STATE"`。Runtime 实现 `__scope.defineState(name, stateDeclarationId, initThunk, { initOnce: true })` 时，若该 `stateDeclarationId` 在当前 5 元组命名空间已存在槽位，**必须直接返回已有响应式句柄且不调用 `initThunk`**。
5. **派生依赖表达（`DerivedDeclarationDescriptor`）**：`dependencies` 列出上游 `stateDeclarationId` / `derivedDeclarationId`（同时体现在 `ProgramManifest.dependencies` 的 `reads_state` / `reads_derived` 有向无环边），供 Runtime 按拓扑序惰性或推式重算。
6. **状态身份确定**：由五元组 `StateIdentity` `(conversationId, turnId, instanceId, componentKey, stateNamespace)` + `stateDeclarationId` 唯一寻址。
7. **程序增量追加**：随着 `BlockPatchEnvelope` 流式到达，Runtime 仅注册 `programDelta.commitFragments` 中尚未加载的 `fragmentId`。
8. **合法更新与重复提交区分**：已提交的 `ProgramFragment`（`immutable: true`）具有稳定 `fragmentId` + `codeHash`；相同 `(fragmentId, codeHash)` 重复到达视为幂等无操作，同 `fragmentId` 不同 `codeHash` 视为协议违例拒绝。`ComponentInstruction` 允许随 `CONFIRM_CLOSE` 更新 `completionStatus` 与 `childNodeIds`。
9. **已失效程序处理**：收到 `programDelta.retireFragmentIds` 或节点 `ISOLATE_ERROR`（`BLOCKED_INVALID`）时，Runtime 必须卸载对应未激活引用并阻断其事件触发。
10. **静态校验与动态校验边界**：语法、词法作用域、禁止全局对象、`derived` 静态纯度/无环、组件名与静态属性类型已由服务端编译器完成；运行期计算值（如算术得到 `min > max`、`NaN`、动态枚举字符串、数组长度爆炸、死循环与内存配额）**必须由 Phase 03 Runtime 动态强制校验**。
11. **只读求值期写屏障（`readOnlyWriteBarrier: true`）**：执行 `PURE_DERIVED`、`PURE_RENDER`、`PURE_PROP` 上下文（即 `__rt.withReadOnlyBarrier(context, thunk)`）期间，Runtime 必须开启写屏障——任何尝试修改 `state.value` 或调用事务写接口的操作立即抛出运行时只读违例并局部隔离，防止静态分析未覆盖的动态别名逃逸。
12. **事件事务要求（`transactional: true`）**：`EVENT_HANDLER` 在 `__rt.createEventTransaction(deliveryMode, fn)` 内执行；同一事件帧内的多次 `state.value = ...`（及显式 `batch(() => ...)`）合并为一次原子状态提交后再触发派生重算。
13. **异常回滚边界（`rollbackOnException: true`）**：若事件回调执行中途抛出异常、超过 CPU 指令/时间片配额（`<=150ms`）或触及内存配额（`<=16MB`），Runtime **必须将该次事务内已暂存的全部状态写入原子回滚至事件前快照**，保留其余健康控件继续可交互（根治 Phase 00 Baseline A `F04` 永久墓碑化缺陷）。
14. **资源声明与结果回填定位**：宿主根据 `resourcePrefetchDelta` 拉取只读数据后，按 `(messageId, resourceId)` 注入 Runtime 的 `__scope.defineResource` 句柄槽位（单调递增 `resourceVersion`，丢弃乱序旧响应），驱动 `targetComponentNodeIds` 重求值。
15. **Runtime 必须重新验证的输入**：`ProgramManifest.runtimeValidations` 显式列出了所有 `staticTypeStatus === "DYNAMIC_REQUIRES_RUNTIME"` 的 `(nodeId, componentType, propName, expectedValueType, enumValues, fragmentId)`，Runtime 在把计算属性交给 Reconciler 前必须逐项复验类型与有限数值（拒绝 `NaN`/`Infinity`）。
16. **受控宿主桥接能力（`HostBridgeContract`）**：仅开放 `'readonly_catalog_snapshot'`、`'readonly_resource_prefetch'`、`'commerce_draft_intent'` 三项受控只读/草稿意图通道；强制 `directNetworkEgressAllowed: false`、`domAccessAllowed: false`、`directTransactionWriteAllowed: false`。
17. **错误定位与源码映射**：所有片段、状态、派生、事件、组件与资源均在 `ProgramManifest.sourceMappings` 中登记原始 UTF-8 `SourceSpan`（字节区间 + 行列号），Runtime 捕获运行异常时可精确回映至模型源码位置。
18. **程序片段依赖就绪条件**：执行任一 `ProgramFragment` 或启用任一 `EventFunctionDescriptor` 前，必须确认 `requiredScopeIds`、`requiredFragmentIds` 与 `readyWhenFragmentIds` 已全部在当前会话加载就绪。

## 2. 8 份真实可消费编译输出样本清单

全部由 [`run_streaming_demos.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_streaming_demos.mjs) 真实流式编译生成并通过 `program-manifest.schema.json`、`block-patch-envelope.schema.json` 与 `acorn` ES2022 纯语法校验：

1. **简单计数器**：[`handover-samples/01-simple-counter.json`](handover-samples/01-simple-counter.json)（`COMMITTED` / `ELIGIBLE`，4 个程序片段，6 个增量信封）
2. **三滑块比例预算联动（`EX03` / `C01`）**：[`handover-samples/02-three-slider-linkage.json`](handover-samples/02-three-slider-linkage.json)（含锁定与零权重回退完整算法）
3. **商品预算与异步资源模拟**：[`handover-samples/03-product-budget-simulation.json`](handover-samples/03-product-budget-simulation.json)（含 `catalog.snapshot` 提前预取与 `ResourceView` 绑定）
4. **支持撤销重做的动态方案编辑器（`EX04` / `C03`）**：[`handover-samples/04-undo-redo-editor.json`](handover-samples/04-undo-redo-editor.json)（6 状态、3 派生、4 事件回调、8 程序片段）
5. **多 UI Block 共享与隔离状态混排**：[`handover-samples/05-multi-ui-block.json`](handover-samples/05-multi-ui-block.json)（`scope="document"` 跨块共享状态 + 两个块级私有状态，10 程序片段）
6. **多指标商品动态加权排序（`EX06` / `C04`）**：[`handover-samples/06-complex-ranking.json`](handover-samples/06-complex-ranking.json)（纯派生复制排序 + `.map()` 内嵌 JSX 降级）
7. **流中局部未完成快照（`STREAMING`）**：[`handover-samples/07-partial-incomplete-streaming.json`](handover-samples/07-partial-incomplete-streaming.json)（前序按钮已 `COMMITTED` + 可交互，尾部未闭合 `:::js` 保持 `DEFERRED_INCOMPLETE`）
8. **局部失败隔离恢复**：[`handover-samples/08-local-failure-recovery.json`](handover-samples/08-local-failure-recovery.json)（前序健康按钮保留 `COMMITTED` + 可消费程序片段，尾部 `IUI-E305` 与未知组件局部隔离为 `BLOCKED_INVALID`）
