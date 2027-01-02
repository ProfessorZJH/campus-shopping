# 08 · 事件因果队列、嵌套 `batch` 与两阶段原子事务回滚

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **权威源码**：[`causalEventQueue.ts`](../../../../packages/intelligent-ui-runtime/src/events/causalEventQueue.ts)、[`quickjsAbiBootstrap.ts`](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)、[`runtimeSessionEngine.ts`](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)、[`browserRuntimeHost.ts`](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts)。

---

## 1. 双源因果排序队列（`SessionCausalQueue`）

每个会话的异步输入由两股流汇聚而成：服务端流式 `BlockPatchEnvelope`（及控制任务）与用户交互事件（分为 `continuous_coalesceable` 连续可合并与 `discrete_barrier` 离散屏障两类）。[`SessionCausalQueue`](../../../../packages/intelligent-ui-runtime/src/events/causalEventQueue.ts) 严守因果边界：

```mermaid
flowchart LR
  S1["Slider#1 (continuous, v=10)<br/>unsealed"] -.->|"同 eventId 队尾 O(1) 合并<br/>旧回执 COALESCED_SUPERSEDED"| S2["Slider#1 (continuous, v=25)<br/>unsealed"]
  S2 -->|"离散事件到达立即 sealTailBarrier()"| B1["Click#Add (discrete_barrier)<br/>sealed = true"]
  B1 -->|"绝不越过屏障合并"| S3["Slider#1 (continuous, v=40)<br/>新队尾 unsealed"]
  S3 -->|"补丁到达立即 sealTailBarrier()"| P1["PROGRAM_PATCH<br/>sealed = true"]
  P1 --> C1["CONTROL (如资源回填/目录更新)<br/>sealed = true"]
```

- **队尾 O(1) 连续合并**：仅当队列尾元素同时满足 `kind === 'USER_EVENT'`、`!tail.sealed`、`deliveryMode === 'continuous_coalesceable'` 且 `tail.eventId === input.eventId` 时，才以最新 payload 替换队尾，并把被取代事件记入 `supersededResolvers`；最终执行完毕后，全部被取代的旧请求立即获得显式回执 `status: 'COALESCED_SUPERSEDED'`（携带总合并次数 `coalescedCount` 与输出快照）。
- **硬因果屏障**：任一 `discrete_barrier` 事件（点击、增删、锁切换、撤销/重做）、`PROGRAM_PATCH` 或 `CONTROL` 任务入队时，立即调用 `sealTailBarrier()` 将当前队尾置为 `sealed = true`。**连续事件绝不跨越离散屏障或程序补丁合并**，且**离散点击绝不被静默丢弃**。

---

## 2. `createEventTransaction` 与可重入嵌套 `batch()`

- **`createEventTransaction(deliveryMode, handlerFn)`**：强制校验 `arguments.length === 2`、合法 `deliveryMode` 与函数回调，返回一个不可调用、不可篡改的冻结对象（`{ deliveryMode }`），其真实回调函数保存在协调器私有 `WeakMap` `eventDispatcherBrand` 中——因此模型代码在 `PURE_DERIVED` / `PURE_RENDER` / `PURE_PROP` 中即使拿到分发器引用也无法直接调用启动写事务。
- **嵌套可重入 `batch(mutatorFn)`**：同一事件处理帧内支持多层嵌套调用（`activeTx.batchDepth += 1` … `finally { activeTx.batchDepth -= 1 }`），将所有 `state.value = ...`、对象属性修改与数组变异合并进同一次 `activeTx`，待回调完全结束并校验通过后再统一触发派生重算与提交。若在只读屏障内调用 `batch()` 抛 `IUI-RT-BARRIER-006`；在活跃事务之外调用抛 `IUI-RT-TX-007`。

---

## 3. 两阶段 Copy-on-Write 事务提交流程

[`RuntimeSessionEngine.executeUserEventNow`](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts) 先执行五项前置拦截（`REJECTED_DISPOSED`、`REJECTED_ISOLATED`、`REJECTED_NOT_READY`、`REJECTED_REVOKED`、`REJECTED_BOUNDARY`），随后快照 `preTxPropCache` / `preTxRenderCache`，并进入严格两阶段事务：

```mermaid
sequenceDiagram
  participant Engine as RuntimeSessionEngine
  participant Qjs as QuickJS-NG Coordinator
  participant Dep as ReactiveDependencyGraph
  participant Val as RuntimePropValidator

  Engine->>Qjs: STAGE_EVENT_TX(eventId, stateBindTargetId, payload)
  Note over Qjs: 创建 activeTx (stagedState / dirtyStateIds / stagedDerived / prevDynamicEventsBackup)<br/>执行 handlerFn：路径级 CoW 写入 activeTx.stagedState<br/>readRawStateSlot 读出自身暂存写 (committedStateValues 保持不动)

  alt STAGE_EVENT_TX 抛出异常 / 超时 / 栈溢出 / OOM
    Qjs-->>Engine: ok=false (errorCode, requiresVmRebuild?)
    Engine->>Engine: rollbackFailedEventTransaction() -> ABORT 或重建 VM
  else 暂存成功，返回 dirtyStateIds
    Engine->>Dep: planDerivedRecomputation(dirtyStateIds, false)
    Dep-->>Engine: orderedDerivedIds (检测循环依赖 IUI-RT-DEP-003)
    Engine->>Qjs: RECOMPUTE_DERIVED_LIST(orderedDerivedIds)
    Note over Qjs: 仅写入 activeTx.stagedDerived，失败即返回 error
    Engine->>Val: evaluateCandidateTree(transactionalStrictAbortOnInvalid: true)
    Note over Val: 仅重求值受影响 EVAL_PROP / EVAL_RENDER<br/>强制校验动态类型/枚举/min<=max/step>0/深度<=18
    alt 派生或属性/渲染校验失败
      Engine->>Qjs: ABORT_STAGED_TX (O(1) 丢弃暂存并恢复 dynamicEvents/revokedEventIds)
      Engine->>Engine: 恢复 preTxPropCache / preTxRenderCache，draftIntents=[]
    else 全部校验通过
      Engine->>Qjs: COMMIT_STAGED_TX
      Note over Qjs: 原子将 stagedState/stagedDerived 落入 committedMap，activeTx=null
      Engine->>Engine: runtimeRevision += 1, saveHealthyCheckpoint()<br/>extractCommittedCommerceDraftIntents()
    end
  end
```

### 3.1 零部分对象/数组残留保证

- 所有深层对象修改与数组原地方法（如 `arr.push`、`arr.splice`、`obj.nested.x = 1`）都经过 `ensureCowContainerInActiveTx(slotId, path)`：首次触及某个 `slotId` 时从 `committedStateValues` 深克隆一份根节点放入 `activeTx.stagedState`，并沿 `path` 逐层复制容器（`next.slice()` / `Object.assign({}, next)`）。
- 因此，即便事件回调前半段已完成 `items.value.push(a)` 与 `count.value += 1`、后半段抛错或触发 `min > max` 校验失败，`ABORT_STAGED_TX` 仅需置空 `activeTx = null` 即可 O(1) 丢弃全部暂存写入，**已提交数组与嵌套对象保持 100% 原始引用与内容，零半更新残留**。
- **动态事件映射同步回滚**：若 `evaluateCandidateTree` 在提交前中途更新过某 `render_expression` 的动态事件映射，事务通过 `activeTx.prevDynamicEventsBackup` 保存旧表；回滚时精准恢复旧表并重新吊销未提交的新增动态事件 ID。
- 反作弊变异开关 `partialRollbackForMutationTest`（故意泄漏 `firstDirtyOrder[0]`）仅用于验证测试套件能稳定检出半回滚回归。

### 3.2 故障恢复耗时分栏与 `F04` 防复发

- 若失败属于 `requiresVmRebuild`（如 `IUI-RT-MEM-009`）或 `isHealthyForReuse()` 探针失败，`rollbackFailedEventTransaction()` 调用 `rebuildVmFromHealthyCheckpoint()` 原地释放旧 VM、重建干净 QuickJS-NG VM、先 `SEED_CHECKPOINT_STATE` 再重注册片段并重绑事件；**绝不将实例写入永久墓碑**（彻底根治历史 Baseline A `F04` 僵尸 UI）。
- `EventDispatchReceipt` 严格区分三个时间指标，禁止混淆：
  - `executionElapsedMs`：事件开始至检测到失败/完成暂存的执行耗时（不含恢复时间）；
  - `rollbackRecoveryMs`：纯恢复耗时（`tHealthyStateRestored - tFailureDetected`，目标 `< 15 ms`）；
  - `userPerceivedTotalMs`：从宿主入队到收到回执的端到端用户感知耗时。

---

## 4. 失败或回滚事务中的 `commerce_draft_intent` 丢弃

为保证不可信模型程序绝不越权提交半成品商业草稿意图，Phase 03 在双层同时阻断：

1. **Worker 会话引擎层**：[`rollbackFailedEventTransaction`](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts) 构造 `preservedOutput` 时硬编码 `draftIntents: []`；仅在 `COMMIT_STAGED_TX` 成功之后，才由 `extractCommittedCommerceDraftIntents()` 从已提交且无 `isolatedDiagnostic` 的 `<CommerceIntentBar>` 节点中提取带 `authoritativeWriteAllowed: false`、`requiresUserConfirmation: true` 的待确认草稿意图。
2. **宿主桥接层**：[`BrowserRuntimeHost.dispatchEvent`](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts) 仅在 `resp.receipt.status === 'COMMITTED'` 时才会调用 `onCommerceDraftIntentCommitted` 回调，回滚、`REJECTED_*` 或 `COALESCED_SUPERSEDED` 状态绝不向宿主发射任何草稿意图。
