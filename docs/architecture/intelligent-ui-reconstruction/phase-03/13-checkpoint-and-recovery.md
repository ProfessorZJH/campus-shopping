# 13 · 健康检查点、双路径故障恢复与 F04 僵尸 UI 根治规范

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **关联架构文档**：[02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md)、[12-quotas-and-watchdog.md](./12-quotas-and-watchdog.md)、[12-reuse-rebuild-retire.md](../phase-00/12-reuse-rebuild-retire.md)
- **核心源码**：[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)、[runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)、[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts)、[quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)、[browserRuntimeHost.ts](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts)
- **事实与决策分层声明**：
  - `[OPENAI_PUBLIC_FACT]`：OpenAI 公开架构强调客户端运行时须在本地保持用户交互状态，并避免单个局部错误导致整张交互卡片永久失活。
  - `[ENGINEERING_INFERENCE]`：历史 Baseline A 缺陷 `F04` 的根本原因是超时或内存超限后直接把实例写入永久 `disposedKeys` 墓碑；只要改为“仅提交推进纯 JSON 健康检查点 + 按故障严重度分级回滚/重建 + 禁止历史事件重放”，即可在保证原子一致性的同时彻底消除僵尸 UI。
  - `[PROJECT_DECISION]`：实现 `HealthyRuntimeCheckpoint`（`iui-checkpoint/1.0`）、`< 15 ms` 普通事务故障回滚目标（与 `150 ms` 故障前执行等待和 Worker 强杀重启严格分列计时）以及零重复副作用恢复契约。

---

## 1. 对历史 Baseline A 缺陷 `F04` 的根治

| 维度 | 历史 Baseline A (`e8d8f772`) | Phase 03 新运行时 |
| :--- | :--- | :--- |
| 触发按钮超时/OOM 后行为 | `EXECUTION_TIMEOUT` / `MEMORY_LIMIT_EXCEEDED` 直接写入永久 `disposedKeys` 墓碑，后续全部点击永久失效（`F04` 僵尸 UI） | **严禁永久墓碑化**（仅保留反作弊变异开关 `permanentTombstoneOnTimeout` 供测试捕获回归）；立即回滚或原地重建干净 VM |
| 已提交用户状态与检查点 | 依赖每次提交后二次跨线程 `exportCheckpoint` IPC | Worker 内就地保留 `lastHealthyCheckpoint` 并随成功提交响应附带镜像至主线程 `mirroredCheckpoints` |
| 下一次正常点击 | 永久无响应 | 同一按钮或其它健康控件在恢复后立即可继续响应 |

---

## 2. `HealthyRuntimeCheckpoint` 纯 JSON 结构与提交门控

定义于 [runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)，**严禁包含任何 QuickJS 对象/函数句柄或闭包引用**：

```ts
export interface HealthyRuntimeCheckpoint {
  readonly checkpointVersion: 'iui-checkpoint/1.0';
  readonly sessionId: string;
  readonly messageId: string;
  readonly conversationId: string;
  readonly tenantId: string | null;
  readonly stateIdentity: StateIdentity;
  readonly lastPatchSequence: number;
  readonly programRevision: number;
  readonly runtimeRevision: number;
  readonly streamTermination: StreamTermination;
  readonly hostBridgeContract: HostBridgeContract;
  readonly catalogItems: readonly ReadonlyCatalogItem[];
  readonly committedStateValues: Readonly<Record<string, JsonValue>>;
  readonly stateInitializerCallCounts: Readonly<Record<string, number>>;
  readonly committedDerivedValues: Readonly<Record<string, JsonValue>>;
  readonly manifestSnapshot: ProgramManifest;
  readonly retiredFragmentIds: readonly string[];
  readonly isolatedNodeDiagnostics: Readonly<Record<string, RuntimeDiagnostic>>;
  readonly textBuffersByNodeId: Readonly<Record<string, string>>;
  readonly resourceSlots: readonly HealthyCheckpointResourceRecord[];
  readonly lastHealthyEvaluatedNodes: readonly EvaluatedUiNode[];
}
```

### 2.1 仅在成功提交时推进检查点（Commit-Only Advancement）

- **结构共享**：`manifestSnapshot` 中的 `ProgramFragment`、`StateDeclarationDescriptor` 等不可变描述符直接复用冻结引用，仅对易变的 `committedStateValues`、`stateInitializerCallCounts`、`committedDerivedValues` 执行 `deepCloneAndFreezeJson()`；
- **推进时机**：仅在会话初始化完成、`COMMIT_STAGED_TX` 成功（`runtimeSessionEngine.ts` `dispatchEventNow`）、或 `finalizeEvaluationPass()` 完成后调用 `saveHealthyCheckpoint()`；
- **回滚期零推进**：`rollbackFailedEventTransaction()` 绝不修改 `lastHealthyCheckpoint`、`runtimeRevision` 或 `lastHealthyEvaluatedNodes`，且 `workerController.ts` 在 `receipt.status !== 'COMMITTED'` 时返回 `checkpoint: null`。

---

## 3. 三级恢复路径分流决策

```mermaid
stateDiagram-v2
  [*] --> StagedTx: "STAGE_EVENT_TX (CoW 写集暂存)"
  StagedTx --> DerivedAndValidate: "RECOMPUTE_DERIVED_LIST + evaluateCandidateTree(strict)"
  DerivedAndValidate --> Commit: "全部校验通过 -> COMMIT_STAGED_TX"
  Commit --> [*]: "runtimeRevision++ & saveHealthyCheckpoint()"

  StagedTx --> FaultDetected: "异常 / 只读屏障 / 栈溢出 / 150ms CPU 中断 / OOM"
  DerivedAndValidate --> FaultDetected: "派生异常 / 校验失败 / 深度超限 / 超时 / OOM"

  FaultDetected --> CheckHealth{"requiresVmRebuild || !vm.isHealthyForReuse() ?"}
  CheckHealth --> FastAbort: "否: 普通异常 / 超时 / 栈 / 校验 / 屏障"
  CheckHealth --> VmRebuild: "是: 16 MiB OOM 或 VM 受污染"

  FastAbort --> Restored: "ABORT_STAGED_TX + 恢复 preTxPropCache / preTxRenderCache"
  VmRebuild --> Restored: "rebuildCleanVm() + SEED_CHECKPOINT_STATE + 重注册片段"
  Restored --> [*]: "status=ROLLED_BACK, draftIntents=[], 立即恢复可交互"

  note right of VmRebuild
    Worker 线程本身彻底卡死/崩溃时
    由外部 Host Watchdog 触发第 3 级灾难恢复:
    worker.terminate() -> 新 Worker -> RESTORE_CHECKPOINT
  end note
```

| 恢复路径 | 适用故障 | 执行动作（精确源码） | 诊断恢复字段 |
| :--- | :--- | :--- | :--- |
| **路径 A：快速事务回滚（`< 15 ms` 目标）** | 普通 JS 异常、只读屏障（`IUI-RT-BARRIER-006`）、动态属性/深度校验失败（`IUI-RT-VAL-005`）、栈溢出（`IUI-RT-STACK-010`）、`150 ms` CPU 超时（VM 仍通过 `isHealthyForReuse()` 探针） | 1. `ABORT_STAGED_TX`（丢弃 `activeTx` 并回退本次渲染期间变更的 `dynamicEventsByOwnerFrag` 与 `revokedEventIds`）；<br/>2. 恢复 `preTxPropCache` 与 `preTxRenderCache`；<br/>3. 保留 `lastHealthyEvaluatedNodes` 且 `draftIntents: []`。 | `recoverability: 'recoverable_transaction_rollback'`<br/>`recoveryAction: 'rollback_event_transaction'` |
| **路径 B：原地干净 VM 重建** | `16 MiB` OOM（`IUI-RT-MEM-009`、`requiresVmRebuild: true`）或 `vm.isHealthyForReuse()` 返回 `false` | 1. `this.vm.rebuildCleanVm()` 销毁受污染 VM 并新建干净 QuickJS-NG VM；<br/>2. `restoreIntoCleanVm(ckpt)`：先 `syncCatalogToVm()` 与 `SEED_CHECKPOINT_STATE`，再重编译活跃已验证片段、重新绑定静态事件与 `REVOKE_EVENTS`，最后执行 `evaluateCandidateTree()` 重建动态事件表。 | `recoverability: 'recoverable_vm_rebuild'`<br/>`recoveryAction: 'rebuild_vm_from_checkpoint'` |
| **路径 C：外部 Host Watchdog Worker 灾难恢复** | Worker 线程自身同步卡死/崩溃（无法自报超时） | `BrowserRuntimeHost.triggerCatastrophicWorkerRecovery()`：`transport.terminate()` -> 重建 Dedicated Worker + 加载 WASM -> 逐会话发送 `RESTORE_CHECKPOINT`（跳过 `disposedSessionIds`）。 | `recoverability: 'recoverable_worker_restart'`<br/>`recoveryAction: 'restart_worker_from_checkpoint'` |

> **嵌套对象/数组零半更新残留**：`quickjsAbiBootstrap.ts` 对事件事务内的嵌套写入通过 `ensureCowContainerInActiveTx()` 执行路径级 Copy-on-Write，仅修改 `activeTx.stagedState` 副本；一旦 `STAGE_EVENT_TX`、`RECOMPUTE_DERIVED_LIST` 或 `evaluateCandidateTree` 中途失败，直接置空 `activeTx = null`，已提交对象与数组保持 100% 字节级未变。

---

## 4. 三类耗时指标的严格分离口径

为防止把故障前等待时间或 Worker 冷启动掩盖/混入 `< 15 ms` 回滚指标，[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts) 与 [browserRuntimeHost.ts](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts) 强制输出三项彼此独立的计时字段：

| 计时字段 | 起止区间 | 适用路径 | 目标口径 |
| :--- | :--- | :--- | :--- |
| `rollbackRecoveryMs` | `tHealthyStateRestored - tFailureDetected`（**严格排除** `150 ms` 超时前的执行等待时间） | 路径 A / B | 普通回滚目标 **`< 15 ms`** |
| `executionElapsedMs` | `tFailureDetected - tExecStart`（或提交时为完整执行耗时，含故障前等待） | 全部事件 | 死循环场景接近 `150 ms` |
| `userPerceivedTotalMs` | `now - task.clientEnqueueTimestampMs`（含排队 + RPC + 执行 + 恢复） | 全部事件 | 完整端到端感知延迟 |
| `workerDisasterRecoveryMs` | `WorkerDisasterRecoveryRecord`：`tAllSessionsRestored - tFaultDetected`（含强杀 + 重建 Worker + 加载 WASM + 检查点恢复） | 路径 C | 单独审计，不混入 `< 15 ms` |

---

## 5. 零重复副作用与零历史事件重放不变量

`restoreIntoCleanVm()`（[runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)）按以下严格顺序执行：
1. 调用 `syncCatalogToVm()` 恢复只读商品快照；
2. 调用 `SEED_CHECKPOINT_STATE` 将 `committedStateValues`、`stateInitializerCallCounts` 与 `resourceSlots` 预写入新 VM，并创建对应 `StateHandle`；
3. 重新编译注册活跃已验证片段并执行 `promoteReadyFragments()`——当 `scope_logic` 再次调用 `ensureStateSlot()` 时，由于 `committedStateValues.has(stateDeclarationId)` 已为 `true`，直接命中 `INIT_ONCE_PRESERVE_USER_STATE`，**100% 跳过 `initThunk`**，初始化计数不变；
4. 重新应用 `REVOKE_EVENTS`，确保已撤销事件不会因 VM 重建而复活；
5. 执行 `evaluateCandidateTree()` 恢复动态渲染树与其最新动态事件表，**全程零重放任何历史已提交用户事件，也不重发历史 `commerce_draft_intent`**。

> **实现边界提示**：当 `restoreFromCheckpointNow()`（路径 C）在 Worker 重建后调用 `restoreIntoCleanVm()` 时，注意 `this.revokedEventIds` 集合当前未包含在 `HealthyRuntimeCheckpoint` 顶层字段中，路径 C 主要依赖从 `manifestSnapshot` 重新构建未退休片段及重评动态渲染来恢复当前有效事件集；跨重启历史已撤销事件 ID 集合的持久化将在后续加固中补齐。
