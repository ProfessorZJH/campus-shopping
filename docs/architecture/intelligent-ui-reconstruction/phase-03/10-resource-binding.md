# 10 · 资源槽绑定、乱序保护与只读快照规范

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **关联架构文档**：[02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md)、[11-target-architecture-adr.md](../phase-00/11-target-architecture-adr.md)
- **核心源码**：[resourceBindingManager.ts](../../../../packages/intelligent-ui-runtime/src/resources/resourceBindingManager.ts)、[runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)、[quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)、[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)
- **事实与决策分层声明**：
  - `[OPENAI_PUBLIC_FACT]`：OpenAI 在 *How we built Intelligent UI* 中指出运行时支持异步数据/媒体资源在流式渲染期间并行回填而不阻塞主交互。
  - `[ENGINEERING_INFERENCE]`：在流式补丁与异步宿主响应并发到达时，声明、组件节点与资源响应可能呈现任意先后顺序，且网络抖动会导致过期版本迟到或重复投递；必须以单调递增 `resourceVersion`、完整会话三元组校验与早到缓冲池消除竞态错乱。
  - `[PROJECT_DECISION]`：由 `ResourceBindingManager` 集中维护资源状态机，消费 Phase 02 输出的 `resourcePrefetchDelta`、`programDelta.resourceBindings` 与 `bindResourceSlot`，并向 QuickJS 内暴露深度冻结的只读 `ResourceHandle` 与 `catalog` 命名空间。

---

## 1. 消费的 Phase 02 契约与核心数据结构

### 1.1 上游输入源

1. **`BlockPatchEnvelope.resourcePrefetchDelta` / `ProgramManifest.resources`**：通过 `applyPrefetchDeltaEntry()` 与 `registerManifestResourceDescriptor()` 注册资源槽元数据（`resourceId`、`declarationId`、`messageId`、`blockId`、`scopeId`、`kind`、`normalizedParameters`、`authoritative`、`readyForPrefetch`、`revision`、`targetComponentNodeIds`）。
2. **`programDelta.resourceBindings`**：通过 `applyTargetBindingDelta()` 处理两类增量绑定指令：
   - `BIND_RESOURCE_TARGET`：将 `delta.targetComponentNodeId` 加入 `rec.targetComponentNodeIds`；
   - `UNBIND_RESOURCE_TARGET`：从 `rec.targetComponentNodeIds` 移除目标节点。
3. **`iui-runtime-abi/1.0` 的 `bindResourceSlot(resourceId, resourceKind, normalizedParameters)`**：仅允许在 `INITIALIZATION` 上下文中调用（见 [quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)）。允许的 `resourceKind` 白名单为：`catalog.sku`、`catalog.snapshot`、`media.product_image`、`merchant.hours`。

### 1.2 平台无关视图与回执类型

来自 [runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)：

```ts
export interface ResourceSlotView {
  readonly __iuiResourceRef: true;
  readonly resourceId: string;
  readonly kind: ResourceKind;
  readonly status: 'pending' | 'ready' | 'error' | 'unbound';
  readonly resourceVersion: number;
  readonly authoritative: boolean;
  readonly readOnly: true;
  readonly params: Readonly<Record<string, JsonValue>>;
  readonly data: JsonValue;
  readonly errorCode?: string;
}

export interface ResourceInjectionReceipt {
  readonly status:
    | 'APPLIED'
    | 'IGNORED_DUPLICATE_VERSION'
    | 'REJECTED_STALE_VERSION'
    | 'REJECTED_IDENTITY_MISMATCH'
    | 'REJECTED_DISPOSED_SESSION'
    | 'REJECTED_BOUNDARY';
  readonly messageId: string;
  readonly resourceId: string;
  readonly acceptedResourceVersion: number;
  readonly affectedNodeIds: readonly string[];
  readonly diagnostics: readonly RuntimeDiagnostic[];
  readonly output: SafeRuntimeEvaluationOutput | null;
}
```

---

## 2. 资源生命周期状态机与全乱序支持矩阵

```mermaid
stateDiagram-v2
  [*] --> EarlyBuffered: "资源响应先于声明到达 (earlyBufferedResponses)"
  [*] --> Pending: "resourcePrefetchDelta / bindResourceSlot 注册"
  EarlyBuffered --> Ready: "声明到达时自动合并 (status=ready)"
  EarlyBuffered --> Error: "声明到达时自动合并 (status=error)"
  Pending --> Ready: "injectHostResourceResponse (v > cur, status=ready)"
  Pending --> Error: "injectHostResourceResponse (v > cur, status=error)"
  Error --> Ready: "更高版本恢复响应 (v > cur, status=ready)"
  Ready --> Ready: "更高版本刷新 (v > cur); 重复 v 幂等忽略; v < cur 拒绝"
  Ready --> Error: "更高版本失败响应 (v > cur)"
```

`ResourceBindingManager`（[resourceBindingManager.ts](../../../../packages/intelligent-ui-runtime/src/resources/resourceBindingManager.ts)）与 `RuntimeSessionEngine`（[runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)）对以下全部乱序与异常场景提供确定性语义：

| 场景 | 触发路径与处理机制 | 预期结果 |
| :--- | :--- | :--- |
| **先声明后绑定** | `applyPrefetchDeltaEntry()` 创建槽位，后续 `BIND_RESOURCE_TARGET` 或 `bindStaticTarget()` 登记目标节点 | 槽位保留既有 `resourceVersion`/`data`，绑定集合追加节点 ID。 |
| **组件先到、资源后到** | 组件先按 `status: 'pending'` / `data: null` 渲染；随后 `INJECT_RESOURCE_RESPONSE` 抵达 | 同步 QuickJS `UPSERT_RESOURCE_SLOT`，仅重算依赖该 `resourceId` 的拓扑 `Derived` 与消费者片段/节点。 |
| **资源先到、组件/声明后到** | `injectHostResourceResponse()` 发现 `slots.get(resourceId)` 不存在 | 写入 `earlyBufferedResponses`（同样实施单调版本与重复幂等保护），待声明到达或 `bindResourceSlot()` 时自动合并并清除缓冲条目。 |
| **多节点共享同一资源** | 多个组件通过 `BIND_RESOURCE_TARGET`、`bindStaticTarget()` 或动态渲染 `registerDynamicFragmentConsumer()` 订阅同一 `resourceId` | 一次响应更新同时通知 `targetComponentNodeIds` 与 `dynamicConsumerFragmentIds` 全部消费者，避免重复预取。 |
| **节点解绑 / 节点隔离** | `UNBIND_RESOURCE_TARGET` 或节点转为 `BLOCKED_INVALID` 时调用 `unbindNodeFromAllResources(nodeId)` | 精确移除目标节点引用，不再因后续资源更新触发已隔离/解绑节点重算。 |
| **过期版本拒绝** | `params.resourceVersion < rec.resourceVersion`（或 `< prevEarly.resourceVersion`） | 返回 `REJECTED_STALE_VERSION` 并记录 `IUI-RT-RES-011` 诊断，严禁旧数据覆盖新数据。 |
| **重复版本幂等** | `params.resourceVersion === rec.resourceVersion`（或 `=== prevEarly.resourceVersion`） | 返回 `IGNORED_DUPLICATE_VERSION`，`diagnostics: []`，`output: null`，零重复重算。 |
| **错误 -> 恢复** | `v1` 返回 `status: 'error'`（记录 `errorCode` 与 `IUI-RT-RES-011`），随后 `v2` 返回 `status: 'ready'` | `v2 > v1` 正常覆盖状态为 `ready`、清空 `errorCode` 并触发消费者局部刷新恢复。 |
| **已销毁会话拒绝** | `workerController.ts` 检查 `this.disposedSessionIds.has(request.sessionId)`；`RuntimeSessionEngine.enqueueResourceResponse()` 检查 `this.disposed` | 返回 `REJECTED_DISPOSED_SESSION` 与 `IUI-RT-RES-011` 诊断，拒绝复活已销毁会话。 |
| **去重预取发射** | `applyPrefetchDeltaEntry()` 检查 `entry.readyForPrefetch && !rec.prefetchDispatched` | 同一 `resourceId` 在整条消息流中**最多发射 1 次** `ResourcePrefetchRequest`，无关补丁绝不重复预取。 |

---

## 3. 身份与边界一致性校验

```mermaid
sequenceDiagram
  participant Host as "BrowserRuntimeHost"
  participant Ctrl as "WorkerRpcController"
  participant Mgr as "ResourceBindingManager"
  participant Engine as "RuntimeSessionEngine"
  participant QJS as "QuickJS-NG VM"

  Host->>Ctrl: INJECT_RESOURCE_RESPONSE(sessionId, messageId, resourceId, resourceVersion, status, data)
  Ctrl->>Ctrl: 校验 disposedSessionIds & maxSingleMessageBytes
  Ctrl->>Engine: enqueueResourceResponse(...)
  Engine->>Mgr: injectHostResourceResponse(...)
  Mgr->>Mgr: 校验 (sessionId, messageId) 三元组 & resourceVersion >= 1 & integer
  Mgr->>Mgr: validateStructuredBoundaryValue(data, limits)
  alt 身份不匹配 / 过期 / 边界越界
    Mgr-->>Engine: REJECTED_IDENTITY_MISMATCH / REJECTED_STALE_VERSION / REJECTED_BOUNDARY
    Engine-->>Host: ResourceInjectionReceipt(output=null, diagnostic)
  else 重复版本
    Mgr-->>Engine: IGNORED_DUPLICATE_VERSION
    Engine-->>Host: ResourceInjectionReceipt(output=null, diagnostics=[])
  else 新版本有效
    Mgr-->>Engine: APPLIED (已深度克隆冻结 cleanData)
    Engine->>QJS: UPSERT_RESOURCE_SLOT
    Engine->>Engine: 拓扑重算依赖 Derived + 局部评估受影响节点/片段
    Engine-->>Host: ResourceInjectionReceipt(APPLIED, affectedNodeIds, output, checkpoint)
  end
```

`applyTargetBindingDelta()` 在执行 `BIND_RESOURCE_TARGET` / `UNBIND_RESOURCE_TARGET` 前额外校验：
- `delta.messageId === this.lockedMessageId`；
- `delta.resourceId` 已在 `this.slots` 中声明；
- `rec.declarationId === delta.declarationId`、`rec.scopeId === delta.scopeId`、`rec.compilerRevision === delta.resourceRevision`。

任一项不符均丢弃绑定变更并产出 `IUI-RT-RES-011`（`drop_stale_or_invalid_resource`）。

---

## 4. 只读 `ResourceHandle` 与深度冻结 `catalog` 快照

### 4.1 沙箱内 `ResourceHandle`

[quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts) 中的 `createResourceHandle(resourceId)` 创建原型为 `null` 且 `Object.freeze()` 的句柄，仅暴露 6 个只读 getter：`resourceId`、`kind`、`status`、`version`、`data`（再经 `wrapDeepReadOnly()` 递归代理包裹）、`error`。任何写入尝试均抛出 `IUI-RT-ABI-001`。当 `bindResourceSlot` 在 `scope_logic` 中晚于宿主响应调用时，若 `resourceSlots` 已存在对应 `resourceId`，会**保留已到达的宿主数据**而仅更新 `kind`/`params`/`authoritative`。

### 4.2 深度冻结 `catalog` 快照

Host 侧经 `sanitizeReadonlyCatalogSnapshot()`（[resourceBindingManager.ts](../../../../packages/intelligent-ui-runtime/src/resources/resourceBindingManager.ts)）校验结构边界并执行 `deepCloneAndFreezeJson()`；同步进 QuickJS 的 `SET_CATALOG` 分支再次逐项执行 `cloneAndValidateSerializable()` 与 `wrapDeepReadOnly()` 并冻结数组 `catalogListFrozen`。沙箱内仅暴露三个只读接口：

- `catalog.get(skuId: string)`：严格校验参数个数为 `1` 且为字符串，返回只读代理或 `null`；
- `catalog.list()`：严格校验参数个数为 `0`，返回冻结数组 `catalogListFrozen`；
- `catalog.items`：只读 getter，返回同一 `catalogListFrozen`。

---

## 5. 检查点序列化与故障恢复

`ResourceBindingManager.exportCheckpointRecords()` 将 `this.slots` 导出为纯 JSON 的 `HealthyCheckpointResourceRecord[]`（含 `resourceVersion`、`status`、`data`、`targetComponentNodeIds`、`prefetchDispatched`，零 QuickJS 句柄）；VM 重建或 Worker 灾难重启时，`restoreFromCheckpoint()` 与 `SEED_CHECKPOINT_STATE` 会完整恢复资源版本与已到达数据，避免重启后重复发起预取或数据回退。

> **实现细节提示**：`restoreFromCheckpoint()` 会清空 `earlyBufferedResponses` 与 `dynamicConsumerFragmentIds`（后者会在 `restoreIntoCleanVm()` 第 4 步重新执行动态 `EVAL_RENDER` 时重新登记）；`injectResourceResponseNow()` 若遇到 `BUFFERED_EARLY`（尚未声明的早到资源），也会在当前实现中同步写入 QuickJS `UPSERT_RESOURCE_SLOT` 并返回 `APPLIED` 状态，使早到数据在声明到达前亦保持一致。
