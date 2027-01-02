# 06 · 平台无关 UI Patch Protocol (`iui-ui-patch/1.0`) 冻结规范

## 1. Program Patch 与 UI Patch 的职责边界 `[PROJECT_DECISION]`

本架构严格区分两套处于不同抽象层级的增量补丁协议，严禁混用：

| 协议名称 | 版本标识 | 生产方 → 消费方 | 作用对象与职责 |
| :--- | :--- | :--- | :--- |
| **Program Patch**（Phase 02） | `iui-patch/1.0` (`BlockPatchEnvelope`) | 服务端增量编译器 → 客户端隔离 Runtime | 修改**尚未求值**的文档块 AST、资源绑定增量与编译后的 ES2022 局部程序片段 |
| **UI Patch**（Phase 04 本阶段冻结） | `iui-ui-patch/1.0` (`UiPatchBatch`) | 客户端 Custom Reconciler → 平台原生 Renderer（Web Vue 3 / iOS / Android / 离线回放器） | 修改**求值与状态仲裁完成后**的保留逻辑 UI 树结构、属性、文本与事件引用 |

---

## 2. `UiPatchBatch` 批次结构规范 `[PROJECT_DECISION]`

定义位于 [`uiPatchProtocol.ts`](../../../../packages/intelligent-ui-reconciler/src/protocol/uiPatchProtocol.ts)：

```ts
export interface UiPatchBatch {
  readonly protocolVersion: 'iui-ui-patch/1.0';
  readonly patchBatchId: string;
  readonly batchHash: string; // fnv1a64:<16-hex> 规范化内容完整性摘要
  readonly deliveryKind: 'INCREMENTAL_PATCH' | 'FULL_SNAPSHOT_RECOVERY';
  readonly sessionId: string;
  readonly messageId: string;
  readonly logicalMessageId: string;
  readonly stateIdentity: StateIdentity; // 五元组严格绑定
  readonly sessionEpoch: number;
  readonly workerGeneration: number;
  readonly baseRevision: number;
  readonly targetRevision: number; // 增量批次严格满足 targetRevision === baseRevision + 1
  readonly programRevision: number;
  readonly runtimeRevision: number;
  readonly streamTermination: StreamTermination;
  readonly operations: readonly UiPatchOperation[];
  readonly fullSnapshot?: SerializedLogicalUiTreeSnapshot;
  readonly draftIntents: readonly CommerceDraftIntentRecord[];
  readonly diagnostics: readonly ReconcilerDiagnostic[];
  readonly metrics: ReconcileStepMetrics;
}
```

---

## 3. 纯 JSON 与安全封禁清单（Runtime Validator 强制拦截）`[PROJECT_DECISION]`

[`validateUiPatchBatch()`](../../../../packages/intelligent-ui-reconciler/src/protocol/uiPatchValidator.ts) 在运行时对每一份输入负载执行深度结构校验，**无条件拒绝**以下任何违规内容：

1. **宿主与框架实例混入**：DOM 节点、自定义类实例（`Object.getPrototypeOf(v) !== Object.prototype && !== null`）、Getter/Setter 访问器属性、Vue VNode/Ref 标记（`__v_isVNode`, `__v_isRef`）、React 元素标记（`$$typeof`, `_owner`）、QuickJS 句柄、函数对象、`Symbol`、`BigInt`、`undefined`、`NaN`、`±Infinity` 及循环引用。
2. **原型污染与代码注入属性**：禁止任何层级的 `__proto__`、`constructor`、`prototype` 键；禁止 `innerHTML`、`outerHTML`、`v-html`、`dangerouslySetInnerHTML`、`srcdoc`、`srcDocRaw` 属性；禁止组件类型 `HtmlSandbox`；对 `*url`、`*href`、`*src`、`*uri`、`*action` 属性强制拦截 `javascript:`、`vbscript:`、`data:text/html` 协议。
3. **资源配额越界**：默认限制 `maxUiDepth <= 18`、`maxNodesPerTree <= 2048`、`maxOperationsPerBatch <= 4096`、`maxPropObjectDepth <= 16`、`maxPropsPerNode <= 64`、`maxArrayLength <= 512`、`maxStringLength <= 16384`、`maxBatchBytes <= 1 MiB`。
4. **批次篡改校验**：重新计算 `computeUiPatchBatchHash` 并与 `batch.batchHash` 比对，任何单比特篡改立即拒绝。
5. **交易零写权限不变量**：每个 `draftIntent` 必须满足 `authoritativeWriteAllowed === false` 且 `requiresUserConfirmation === true`。

---

## 4. 因果序列校验、版本演进与恢复策略 `[PROJECT_DECISION]`

- **重复批次（Duplicate）**：`targetRevision === consumerRevision && batchHash === lastBatchHash` 时幂等忽略（`IGNORED_DUPLICATE_BATCH`），不重复触发任何 UI 操作。
- **过期或分叉批次（Stale / Divergent）**：`targetRevision < consumerRevision` 或同版本号但 `batchHash` 不一致时立即拒绝（`REJECTED_STALE_BATCH`）。
- **前序版本缺口（Revision Gap）**：`deliveryKind === 'INCREMENTAL_PATCH'` 且 `baseRevision > consumerRevision` 时拒绝（`REJECTED_REVISION_GAP`）并携带 `needsFullSnapshotRecovery: true` 信号；上游调用 `ReconcilerSessionManager.createFullSnapshotRecoveryBatch(sessionId)` 投递 `FULL_SNAPSHOT_RECOVERY` 完成无损对齐。
- **跨会话与跨身份隔离**：`sessionId` 或五元组 `StateIdentity` 任一字段不匹配时立即拒绝（`REJECTED_IDENTITY_MISMATCH`）。
- **兼容性演进策略**：主次版本号采用 `iui-ui-patch/<major>.<minor>`；向后兼容的可选诊断或统计字段递增 `<minor>`，不兼容操作语义变更必须递增 `<major>` 并并存双解析器。
