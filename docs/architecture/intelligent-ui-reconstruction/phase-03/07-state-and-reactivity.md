# 07 · 5 元组状态隔离、拓扑选择性派生与递归子图只读写屏障

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **权威源码**：[`envelopeIntegrity.ts`](../../../../packages/intelligent-ui-runtime/src/protocol/envelopeIntegrity.ts)、[`dependencyGraph.ts`](../../../../packages/intelligent-ui-runtime/src/reactive/dependencyGraph.ts)、[`quickjsAbiBootstrap.ts`](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)、[`workerController.ts`](../../../../packages/intelligent-ui-runtime/src/worker/workerController.ts)。

---

## 1. 5 元组 `StateIdentity` 与全维度隔离

每条运行时会话严格绑定唯一的 5 元组 `StateIdentity`，并结合声明级 `stateDeclarationId`（如 `<scopeId>::state:<name>`）寻址具体状态槽：

```ts
export interface StateIdentity {
  readonly tenantId: string | null;
  readonly conversationId: string;
  readonly messageId: string;
  readonly instanceId: string;
  readonly stateNamespace: string;
}
```

[`envelopeIntegrity.ts`](../../../../packages/intelligent-ui-runtime/src/protocol/envelopeIntegrity.ts) 提供的安全保证：

- **段格式校验**：`IDENTITY_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/` 校验 `conversationId`、`messageId`、`instanceId` 与非空 `tenantId`；`stateNamespace` 默认拼接 `${conversationId}::${messageId}::${instanceId}`（长度 `(0, 320]`）。
- **无分隔符碰撞序列化**：`runtimeIsolateKeyOf(identity)` 使用 `JSON.stringify([tenantId, conversationId, messageId, instanceId, stateNamespace])`，彻底消除朴素拼串导致的边界碰撞。
- **物理实例隔离**：[`WorkerRpcController`](../../../../packages/intelligent-ui-runtime/src/worker/workerController.ts) 维护 `sessionIdByIsolateKey` 拒绝碰撞会话，且每个会话独占一个独立的 `QuickJsSessionVm`（`QuickJSRuntime` + `QuickJSContext` + 独立 Coordinator 闭包），实现**跨租户、跨会话、跨消息、跨实例、跨 UI 块**五级隔离。

---

## 2. `document` 作用域与 `block:*` 作用域共享模型

| 作用域 | `scopeId` | 参数位置 | 导出机制 | 可见范围与隔离语义 |
| :--- | :--- | :---: | :--- | :--- |
| **文档级共享作用域** | `"doc"` | `param 1`（`doc_scope`） | `:::js scope="document"` 的 `scope_logic` 调用 `param2.exportSymbols(...)` | 同一消息内全部 UI 块可通过 `doc_scope.symbols` 只读读取；无法从子块覆盖或篡改字典本身。 |
| **块级私有作用域** | `"block:ui-N"` 等 | `param 2`（`block_scope`） | 该块 `scope_logic` 在 `INITIALIZATION` 阶段调用 `block_scope.exportSymbols(...)` | 仅同块内的 `prop_expression`、`render_expression`、`event_handler` 可见；不同 UI 块的同名状态（如两个块各自 `const count = state(0)`）物理隔离、互不干扰。 |

**原子导出与只读字典**：`exportSymbols(exportedRecord)` 先校验 `arguments.length === 1`、`currentExecContext === "INITIALIZATION"` 且为普通对象，拒绝 `__proto__`/`constructor`/`prototype` 键；非句柄纯常量/数组被 `cloneAndValidateSerializable` 后经 `wrapDeepReadOnly` 包裹，暂存入 `activeScopeLogicStaging.exports`。仅当整个 `scope_logic` 无异常返回时，才原子写入 `targetScopeRec.rawSymbols`；任一步抛错即完整回滚本次注册的新增 state/derived/resource 槽位。外部读取的 `symbols` 属性为只读 `Proxy`（`set`/`deleteProperty`/`defineProperty`/`setPrototypeOf` 均抛 `IUI-RT-ABI-001`）。

---

## 3. `INIT_ONCE_PRESERVE_USER_STATE` 单次初始化语义

`ensureStateSlot(stateDeclarationId, initThunk, { initOnce: true })` 保证流式增量追加、重复投递甚至 VM 灾备重建都绝不会覆盖用户已修改状态：

1. 若 `committedStateValues.has(stateDeclarationId)` 已为 `true`，直接返回现有 `StateHandle`，**绝不再次调用 `initThunk`**；
2. 首次建槽时递增 `stateInitCallCounts`（通过 `SafeRuntimeEvaluationOutput.timing.stateInitializerCallsBySlot` 暴露可观测计数）；
3. `initThunk()` 在 `readOnlyBarrierStack.push("INITIALIZATION_THUNK")` 保护下执行，禁止在初始化表达式中产生修改其它状态槽的副作用；
4. VM 原地重建或 Worker 灾难重启恢复时，`restoreIntoCleanVm()` 会**先**执行 `SEED_CHECKPOINT_STATE` 预填 `committedStateValues` 与 `stateInitializerCallCounts`，**再**重注册 `scope_logic`，使 `ensureStateSlot` 100% 跳过 `initThunk`（且零历史事件重放）。

---

## 4. 拓扑选择性 `ReactiveDependencyGraph`

[`ReactiveDependencyGraph`](../../../../packages/intelligent-ui-runtime/src/reactive/dependencyGraph.ts) 消费 Phase 02 输出的 `DerivedDeclarationDescriptor` 与 `ProgramDependency` 边，避免无关 UI 块或派生的全量重算：

- **Kahn 局部拓扑排序（`planDerivedRecomputation`）**：从 `dirtySourceIds` 出发沿 `downstreamDerivedBySource` 做 BFS，仅收集**传递可达**的受影响 `derived` 子集 `reachable`（其余节点直接列入 `skippedDerivedIds`），然后仅在 `reachable` 子图上运行 Kahn 拓扑排序确定求值次序。
- **双重循环依赖检测（`IUI-RT-DEP-003`）**：
  1. 注册期：`defineDerivedSlot` 沿上游 `derivedSlots` 做 DFS 检测自环与传递环；
  2. 执行期：Kahn 排序若发现 `ordered.length !== reachable.size` 或自引用，立即返回 `{ ok: false, cycleDetected: true, cycleParticipantIds }` 触发事务回滚。
- **运行期未声明读取拦截（`IUI-RT-DEP-003`）**：`evaluateDerivedSlotInternal` 期间维护 `activeDerivedEvalMeta = { derivedId, allowedDeps: slot.depSet }`；每次读取任何 `state.value` 或 `derived.value` 均经 `recordReactiveRead(depId)` 校验，若读取了不在 `depSet` 中的上游槽位则立即抛错阻止隐式漏依赖。
- **下游消费精准收集（`collectAffectedConsumerIds`）**：针对 `reads_state`、`reads_derived`、`reads_resource`、`binds_state` 四类边，返回受变更集合直接影响的全部 `prop_expression`、`render_expression` 与组件节点 ID；无关片段直接命中 `cachedPropValues` / `cachedRenderChildren`。

---

## 5. 递归子图 `Proxy` 只读写屏障

```mermaid
flowchart TD
  WriteAttempt["任意写入尝试：<br/>state.value = x / alias.a.b = x / arr.push(x) / batch(...)"] --> CheckBarrier{"readOnlyBarrierStack.length > 0 ?<br/>(PURE_DERIVED / PURE_RENDER / PURE_PROP / INITIALIZATION_THUNK)"}
  CheckBarrier -->|"是"| Trap["立即抛出 IUI-RT-BARRIER-006<br/>局部隔离表达式单元，已提交状态零变更"]
  CheckBarrier -->|"否"| CheckTx{"activeTx !== null &&<br/>EVENT_HANDLER ?"}
  CheckTx -->|"否"| TrapTx["立即抛出 IUI-RT-TX-007<br/>禁止事务外写状态"]
  CheckTx -->|"是"| Cow["ensureCowContainerInActiveTx(slotId, path)<br/>路径级 Copy-on-Write 写入 activeTx.stagedState"]
```

为彻底封堵静态纯度分析无法覆盖的**动态别名逃逸**（例如把 `items.value[0]` 存入局部变量或传入辅助函数后再修改深层属性或调用数组原地方法），[`quickjsAbiBootstrap.ts`](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts) 维护两套递归 `Proxy`：

1. **状态子图代理 `wrapStateSubgraph(slotId, path, currentObj)`**：
   - `get` 读取始终穿透 `readRawStateSlot(slotId)` 沿 `path` 解析最新目标（事务期内自动读取暂存写入，实现 read-your-own-staged-writes）；返回嵌套对象或数组时递归包裹为携带 `path.concat([String(prop)])` 的子代理；
   - 拦截全部 9 个数组原地变异方法（`ARRAY_MUTATOR_METHODS`）：`push`、`pop`、`shift`、`unshift`、`splice`、`sort`、`reverse`、`fill`、`copyWithin`，在调用前强制经过 `ensureCowContainerInActiveTx(slotId, path)` 检查屏障与事务并做路径级 CoW 克隆，调用后复验完整序列化边界；
   - `set` / `deleteProperty` 同样经过 `ensureCowContainerInActiveTx`，禁止 Symbol 键与原型污染键；`defineProperty` / `setPrototypeOf` 直接抛 `IUI-RT-ABI-001`。
2. **深度只读代理 `wrapDeepReadOnly(val, ownerLabel)`**：
   - 用于 `derived.value`、`catalog` 快照与 `exportSymbols` 导出的纯常量/数组；
   - 内部以 `WeakMap`（`deepReadOnlyCache`）缓存代理对象，拦截全部数组原地方法与 `set`/`deleteProperty`/`defineProperty`/`setPrototypeOf`；处于 `readOnlyBarrierStack` 期间抛出 `IUI-RT-BARRIER-006`，否则抛出 `IUI-RT-ABI-001`。
3. **纯求值上下文栈管理**：`withReadOnlyBarrier(context, computeThunk)` 覆盖 `PURE_DERIVED`、`PURE_RENDER`、`PURE_PROP`（在 `EVENT_HANDLER` 内直接调用被拒），始终在 `finally` 中 `readOnlyBarrierStack.pop()`；同时 `batch()` 在检测到 `readOnlyBarrierStack.length > 0` 时立即抛 `IUI-RT-BARRIER-006`，`createEventTransaction` 返回不可调用的冻结品牌对象防止纯求值期私自启动事务。
