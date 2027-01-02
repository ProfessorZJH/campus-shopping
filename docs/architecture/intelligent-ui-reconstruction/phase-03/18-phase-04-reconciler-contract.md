# 18 · Phase 04 Reconciler 演进交接契约

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime` -> `Phase 04 — Custom Reconciler & State Preservation`
- **关联架构文档**：[02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md)、[11-runtime-validation.md](./11-runtime-validation.md)、[11-target-architecture-adr.md](../phase-00/11-target-architecture-adr.md)、[14-phase-roadmap.md](../phase-00/14-phase-roadmap.md)
- **核心源码**：[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)、[quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)、[runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)
- **事实与决策分层声明**：
  - `[OPENAI_PUBLIC_FACT]`：OpenAI *How we built Intelligent UI* 将客户端隔离运行时与平台原生渲染器解耦，通过结构化组件树/补丁协议交接，使 Web 与移动端可各自原生渲染。
  - `[ENGINEERING_INFERENCE]`：Phase 03 的职责边界是“安全求值并输出不可变、平台无关的 `EvaluatedUiNode` 快照与变更提示”，而非过早实现全量节点索引、LIS 重排或 UI Patch 协议——将两者分离可避免耦合返工并保持 `packages/intelligent-ui-runtime` 纯净无 UI 框架依赖。
  - `[PROJECT_DECISION]`：冻结交接契约版本为 `iui-runtime-output/1.0`；Phase 03 **不**提前建设生产级 Reconciler，也**不**引入 React。

---

## 1. Phase 03 -> Phase 04 职责边界切分

```mermaid
flowchart LR
  subgraph P03["Phase 03 已交付边界 (零 DOM / 零 Vue / 零 React)"]
    Eval["QuickJS-NG WASM 安全求值"]
    Validate["RuntimePropValidator & Depth <= 18"]
    Reroot["动态 .map() 子树临时 ID -> 作用域化 nodeId 重根"]
    Fp["节点指纹比对 (changedNodeIds 粗粒度变更提示)"]
    Out["SafeRuntimeEvaluationOutput (iui-runtime-output/1.0)"]
    Eval --> Validate --> Reroot --> Fp --> Out
  end

  subgraph P04["Phase 04 待建边界 (Reconciler & UI Patch)"]
    Index["Map<ScopedNodeId, NodeEntry> O(1) 索引表"]
    Diff["跨 revision 树协调 & LIS 兄弟最小移动重排"]
    Identity["组件实例身份保留 (聚焦 / 光标 / 局部态)"]
    Patch["正式平台无关 UI Patch Protocol"]
    Out --> Index --> Diff --> Identity --> Patch
  end
```

---

## 2. 核心交接 TypeScript 契约（`iui-runtime-output/1.0`）

全部定义于 [runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)，严格零 DOM、零 Vue、零 React、零 QuickJS 句柄、零函数闭包：

### 2.1 顶层求值输出 `SafeRuntimeEvaluationOutput`

```ts
export const RUNTIME_OUTPUT_CONTRACT_VERSION = 'iui-runtime-output/1.0' as const;

export interface SafeRuntimeEvaluationOutput {
  readonly contractVersion: typeof RUNTIME_OUTPUT_CONTRACT_VERSION;
  readonly sessionId: string;
  readonly messageId: string;
  readonly stateIdentity: StateIdentity;
  readonly programRevision: number;
  readonly runtimeRevision: number;
  readonly streamTermination: StreamTermination;
  readonly evaluatedNodes: readonly EvaluatedUiNode[];
  readonly changedNodeIds: readonly string[];
  readonly committedStateSnapshot: Readonly<Record<string, JsonValue>>;
  readonly derivedSnapshot: Readonly<Record<string, JsonValue>>;
  readonly draftIntents: readonly CommerceDraftIntentRecord[];
  readonly prefetchRequests: readonly ResourcePrefetchRequest[];
  readonly diagnostics: readonly RuntimeDiagnostic[];
  readonly timing: EvaluationTimingMetrics;
  readonly lifecycleStats: RuntimeLifecycleStats;
  readonly memory: RuntimeMemoryBreakdown;
}
```

### 2.2 节点与事件引用契约

- **`EvaluatedUiNode`**：包含 `nodeId`、`parentScopePath`、`blockId`、`scopeId`、`nodeKind`（`'markdown' | 'element' | 'fragment' | 'text' | 'error' | 'pending'`）、`componentType`、`localKey`、`textContent?`、`props`、`events`、`children`、`syntheticAutoClosed`、`completionStatus`、`executionEligibility`、`sourceSpan?`、`openingTagSpan?`、`isolatedDiagnostic?`。
- **`EvaluatedEventBindingRef`**（文档与交接语境下亦常称 `BoundEventReference`）：

```ts
export interface EvaluatedEventBindingRef {
  readonly eventId: string;
  readonly eventName: string;
  readonly deliveryMode: EventDeliveryMode; // 'continuous_coalesceable' | 'discrete_barrier'
  readonly ready: boolean;
  readonly origin: 'static_instruction' | 'state_bind' | 'dynamic_element';
}
```

- **`CommerceDraftIntentRecord`**（待确认草稿意向，文档语境下亦对应 `PendingCommerceDraftIntent`）：始终固化 `authoritativeWriteAllowed: false` 与 `requiresUserConfirmation: true`，Phase 04 只透传至宿主确认栏，不得在 Reconciler 中发起交易请求。
- **`RuntimeDiagnostic`**：结构化 `IUI-RT-*` 错误码、`recoverability`、`recoveryAction`、`sourceSpan`、`openingTagSpan` 与脱敏 `message`（见 [11-runtime-validation.md](./11-runtime-validation.md)）。

> **字段命名对齐提醒**：Phase 03 实际导出接口名称为 `EvaluatedEventBindingRef` 与 `CommerceDraftIntentRecord`（见 `runtimeProtocol.ts`），Phase 04 应直接从 `@campus-shopping/intelligent-ui-runtime` 导入这些精确类型，避免重复声明分叉类型。

---

## 3. 动态 `.map()` 子节点从临时 ID 到作用域化 `ScopedNodeId` 的重根机制

在 QuickJS 沙箱内求值 JSX `.map()` 时，`runtimeBridge.createElement()` 是**自底向上**调用的：创建子节点时尚未知晓其最终父节点路径与兄弟序号。因此 [quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts) 采用了两步重根方案：

1. **临时生成（`createElement`）**：
   - 使用单调递增 `provisionalSeq = activeRenderCapture.nodeCount` 生成临时节点 ID：
     `${parentScopePath}/${componentType}:#prov:${provisionalSeq}`；
   - 同步生成临时事件 ID：`${nodeId}:dynBind:${evName}` 或 `${nodeId}:dynEvent:${evName}`，写入 `activeRenderCapture.eventsMap`。
2. **返回前自顶向下重根（`rerootDynamicSubtree`）**：
   - 在 `EVAL_RENDER` 完成 `normalizeDynamicChildren()` 后，对每棵根 VNode 递归调用 `rerootDynamicSubtree(vnode, rootScope, i, capture)`；
   - 每个 `element` 的最终稳定 `nodeId` 计算为：
     `${actualParentScopePath}/${vnode.componentType}:${vnode.localKey ?? ordinalInParent}`；
   - 同步更新 `vnode.parentScopePath = actualParentScopePath`；
   - 同步把 `capture.eventsMap` 中旧临时 `oldEvId` 迁移为 `${nextNodeId}:${suffix}` 并更新 `evRef.eventId`，保证事件派发 ID 与最终渲染树 `nodeId` 精确一一对应；
   - 嵌套 `fragment` 的作用域路径推导为 `${actualParentScopePath}/Fragment:${ordinalInParent}`。
3. **撤销事件清理**：重根完成后，将上一帧 `dynamicEventsByOwnerFrag` 中不再出现在新 `capture.eventsMap` 里的旧事件 ID 加入 `revokedEventIds`（若该渲染处于事件事务中且后续校验失败，则由 `ABORT_STAGED_TX` 依据 `prevDynamicEventsBackup` 精确恢复）。

---

## 4. Phase 04 必须承接的演进清单与注意项

1. **层次化 `ScopedNodeId` 哈希索引与 LIS 重排**：Phase 03 的 `lastNodeFingerprints` 与 `changedNodeIds` 仅基于序列化属性快照做粗粒度变更提示，**不包含** `REORDER_CHILDREN`、双端 LIS 最小移动或 `Map<ScopedNodeId, NodeEntry>` $O(1)$ 补丁引擎；Phase 04 需直接基于 `EvaluatedUiNode.nodeId`、`parentScopePath`、`localKey` 与 `children` 构建正式 Reconciler。
2. **动态 `text` / `fragment` 节点唯一性加固提示**：经核对 [runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts) `convertDynamicVNode()`，当前动态 `'text'` 节点 ID 生成为 `${scopeId}/dynText:${depth}:${idxInParent}`，动态 `'fragment'` 生成为 `${scopeId}/dynFrag:${depth}:${idxInParent}`。当同一 `scopeId` 下存在两个不同父元素且在相同 `depth` 与 `idxInParent` 各有一个动态文本/片段子节点时，二者 `nodeId` 可能撞车。Phase 04 建设 `Map<ScopedNodeId, NodeEntry>` 索引时，应在节点转换或建索引阶段改用**真实父元素 `nodeId`** 作为前缀（即 `${actualParentNodeId}/dynText:${idxInParent}`）。
3. **流式到终态零重挂载**：Phase 04 需结合 `stateIdentity`（5 元组）与稳定 `sessionId` / `messageId` 消除历史 `Guide.vue` 在 `event: done` 卸载重建导致用户滑块/焦点丢失的缺陷（详见 [14-phase-roadmap.md](../phase-00/14-phase-roadmap.md)）。
4. **严禁引入 React / DOM 到核心包**：`packages/intelligent-ui-runtime` 与后续 Phase 04 Reconciler 协议层均须保持零 DOM、零 Vue、零 React 依赖，仅在 Phase 05 Web 适配层接入 Vue 3 原生渲染器。
