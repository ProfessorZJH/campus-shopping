# 06 · 增量程序加载、依赖就绪门控与 `EOF_NORMAL` 交互保留

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **权威源码**：[`runtimeSessionEngine.ts`](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)、[`envelopeIntegrity.ts`](../../../../packages/intelligent-ui-runtime/src/protocol/envelopeIntegrity.ts)、[`resourceBindingManager.ts`](../../../../packages/intelligent-ui-runtime/src/resources/resourceBindingManager.ts)、[`runtimePropValidator.ts`](../../../../packages/intelligent-ui-runtime/src/validation/runtimePropValidator.ts)、[`runtimeDiagnostics.ts`](../../../../packages/intelligent-ui-runtime/src/diagnostics/runtimeDiagnostics.ts)。
- **关联契约**：[08-block-patch-envelope.md](../phase-02/08-block-patch-envelope.md)、[09-identity-and-commit-invariants.md](../phase-02/09-identity-and-commit-invariants.md)。

---

## 1. 真正的增量消费原则

[`RuntimeSessionEngine`](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts) 同时支持消费流式 `BlockPatchEnvelope`（`applyPatchEnvelopeNow`）和完整 `ProgramManifest`（`loadProgramManifestNow`），严守三条不变量：

1. **零客户端原始文本重解析**：绝不触碰原始 Markdown、JSX 或未编译 JS 源码字符串。
2. **零逐帧重建 VM 与零历史重初始化**：整个会话生命周期复用同一 `QuickJsSessionVm`（仅在内存超限或探针失败时重建），每帧仅编译注册新增且未退役的 `ProgramFragment`。
3. **信封完整性与单调序列链**：
   - 核验 `protocolVersion === "iui-patch/1.0"`、`protocolIdentifier === "iui-lang/1.0"`、`languageVersion === "1.0.0"`；
   - 核验 `sessionId`、`messageId` 与 5 元组 `stateIdentity` 完全一致；
   - 核验 `computePatchEnvelopeHash(envelope) === envelope.envelopeHash`（零 Node FNV-1a64 实现，与 Phase 02 `computeEnvelopeHash` 逐比特等价）；不符抛 `IUI-RT-FRAG-002`；
   - 已处理序号（`sequence <= lastPatchSequence`）若 `envelopeHash` 相同且 `revision <= programRevision`，视为幂等重放直接返回当前视图；若哈希冲突抛 `IUI-RT-FRAG-002`；
   - 终态信封（`termination.isFinal === true`）到达后置位 `isStreamFinalized`，拒绝任何后续追加补丁；
   - 正常递增必须严格满足 `sequence === lastPatchSequence + 1`、`baseRevision === programRevision`、`revision === programRevision + 1`。

---

## 2. `BlockPatchEnvelope` 与 `programDelta` 逐项处理流程

```mermaid
flowchart TD
  Env["BlockPatchEnvelope (iui-patch/1.0)"] --> Verify["版本 / StateIdentity / FNV-1a64 / 序列链校验"]
  Verify --> Ops["1. operations 应用：<br/>INSERT_NODE / APPEND_TEXT / CONFIRM_CLOSE / ISOLATE_ERROR / STREAM_COMPLETE"]
  Ops --> Prefetch["2. resourcePrefetchDelta：<br/>按 resourceId 单次去重触发预取"]
  Prefetch --> Meta["3. 元数据增量合入：<br/>sourceMappings -> retireFragmentIds -> state/derived/deps -> runtimeValidations -> events -> componentInstructions -> resourceBindings"]
  Meta --> Frags["4. commitFragments 增量注册：<br/>同 codeHash 幂等跳过 / 异 codeHash 报 IUI-RT-FRAG-002<br/>新片段经 verifyFragmentAbiBeforeLoad 后编译入 QuickJS"]
  Frags --> Wait["5. waitingFragments 依赖门控<br/>(requiredScopeIds & requiredFragmentIds)"]
  Wait -->|"全部就绪"| Promo["promoteReadyFragments() 不动点推进：<br/>EXEC_SCOPE_LOGIC -> 标记 ready -> BIND_STATIC_EVENT"]
  Wait -->|"未齐备"| Defer["保留在 waitingFragments<br/>发射 IUI-RT-DEP-003 (零 undefined 猜测)"]
  Promo --> Eval["6. 仅重求值新增就绪与受影响片段 + runtimeValidations -> 保存检查点"]
```

### 2.1 `commitFragments`：幂等与冲突判定

`ProgramFragment` 一经提交即为不可变单元（`immutable: true`）：

- **已退役忽略**：若 `retiredFragmentIds.has(frag.fragmentId)`，直接跳过；
- **相同 `(fragmentId, codeHash)`**：视为幂等重复到达，累加 `idempotentSkippedFragments`，**不重新编译、不重新执行 `scope_logic`**（反作弊变异开关 `reinitOnEveryPatch` 专用于捕获退化）；
- **相同 `fragmentId` 不同 `codeHash`**：立即产生 `IUI-RT-FRAG-002`（`FRAGMENT_CONFLICT`）诊断并拒绝覆盖已有片段；
- **新片段**：先通过 [`verifyFragmentAbiBeforeLoad`](./05-runtime-abi-conformance.md) 预检，再由 `vm.compileAndRegisterFragment` 在 QuickJS-NG 内编译注册并置入 `waitingFragments`。

### 2.2 `retireFragmentIds`：撤销与清理

收到 `retireFragmentIds` 时，引擎同步完成：

1. 加入 `retiredFragmentIds`，从 `waitingFragments`、`readyFragmentIds`、`compiledInVmFragmentIds`、`cachedPropValues`、`cachedRenderChildren`、`depGraph` 消费者表以及 `sourceMappings('fragment', fid)` 中移除；
2. 扫描所有关联的 `eventDescriptors`（`evDesc.fragmentId === fid || evDesc.readyWhenFragmentIds.includes(fid)`），将其记入 `revokedEventIds` 并从 `boundStaticEventIds` 移除；
3. 调用沙箱协调器 `RETIRE_FRAGMENTS`，撤销对应静态与动态事件处理器，阻止后续晚到点击执行。

### 2.3 声明、依赖与组件指令（`CONFIRM_CLOSE` 与局部隔离）

- **`stateDeclarations` / `derivedDeclarations` / `eventDescriptors` / `dependencies`**：增量写入元数据表并注册至 `ReactiveDependencyGraph`（按 `${fromId}::${toId}::${kind}` 去重）。
- **`CONFIRM_CLOSE` 原地升级**：真实闭合标签到达时，原地更新 `instructionsByNodeId` 中的 `completionStatus`、`executionEligibility`、`syntheticAutoClosed` 与完整 `sourceSpan`，**不删除重建节点、不重置任何状态**；[`SourceMappingIndex`](../../../../packages/intelligent-ui-runtime/src/diagnostics/runtimeDiagnostics.ts) 在更新 `sourceSpan` 时自动保留预览期记录的 `openingTagSpan`。
- **局部异常隔离（对应概念上的 `ISOLATE_INVALID_SUBTREE`）**：在协议与代码实现中通过补丁操作 `ISOLATE_ERROR`（[patch.ts](../../../../packages/intelligent-ui-compiler/src/types/patch.ts)）以及指令字段 `executionEligibility === 'BLOCKED_INVALID'` 落地——执行时立即解绑该节点资源（`unbindNodeFromAllResources`）、撤销关联事件（`REVOKE_EVENTS`）、记录 `isolatedNodeDiagnostics`（含脱敏消息与 `sourceSpan` / `openingTagSpan`），同时保证兄弟健康节点继续正常渲染和交互。
- **`REPLACE_EPHEMERAL` / `REMOVE_EPHEMERAL`**：仅用于临时未闭合占位节点的替换或移除，同步清理文本缓冲、诊断与资源绑定。

---

## 3. 依赖就绪门控（零 `undefined` 猜测）

为防止跨块/跨分片流式乱序到达时在依赖未就绪的情况下提前执行表达式（猜测为 `undefined` 造成静默错误），引擎实施两级就绪门控：

1. **片段级门控（`areFragmentDependenciesReady`）**：要求 `frag.requiredScopeIds` 全部存在于 `knownScopeIds`，且 `frag.requiredFragmentIds` 全部存在于 `readyFragmentIds`。未满足前片段**留在 `waitingFragments` 集合**（对应设计概念中的 `WAITING_DEPENDENCIES` 待就绪态）；当渲染表达式被引用但仍在 `waitingFragments` 中时，引擎返回 `IUI-RT-DEP-003`（`category: 'DEPENDENCY_NOT_READY'`、`recoveryAction: 'defer_until_dependencies_ready'`），不执行该片段也不猜测返回值。
2. **不动点推进（`promoteReadyFragments`）**：使用 `while (progressed)` 循环反复检查 `waitingFragments`；每当一个前置 `scope_logic` 成功执行（原子发布 `exportSymbols` 并加入 `readyFragmentIds`），立即解锁依赖它的后续 `scope_logic`、`prop_expression`、`render_expression` 与 `event_handler`。
3. **事件级门控**：静态 `event_handler` 仅当 `evDesc.readyWhenFragmentIds` 全部属于 `readyFragmentIds` 且自身片段已就绪时，才调用 `BIND_STATIC_EVENT`；若用户提前点击未就绪事件，直接返回回执 `REJECTED_NOT_READY` + `IUI-RT-DEP-003`。

---

## 4. 动态属性校验、源码映射与异步资源绑定

- **`runtimeValidations`**：按 `${nodeId}::${propName}` 索引。在输出交由宿主/Reconciler 之前，[`runtimePropValidator.ts`](../../../../packages/intelligent-ui-runtime/src/validation/runtimePropValidator.ts) 逐项校验动态类型、枚举成员、有限数值（拒绝 `NaN`/`Infinity`）、组件级跨属性不变式（`min <= max`、`step > 0`）、禁用原始 HTML 注入属性（`innerHTML`/`outerHTML`/`dangerouslySetInnerHTML`/`v-html`/`srcdoc`）、禁用可执行 URI scheme（`javascript:`/`vbscript:`/`data:text/html`）及 UI 嵌套深度 `<= 18`。
- **`sourceMappings`**：`programDelta.sourceMappings` 先于片段与组件指令加载，确保注册期、依赖期、执行期与校验期的所有 `RuntimeDiagnostic` 均能精确回映 UTF-8 `sourceSpan`（及保留的 `openingTagSpan`），且经 `redactRuntimeDiagnosticMessage` 脱敏堆栈、本地路径、令牌与 PII。
- **`resourceBindings` 与 `resourcePrefetchDelta`**：[`ResourceBindingManager`](../../../../packages/intelligent-ui-runtime/src/resources/resourceBindingManager.ts) 负责：
  - 按 `resourceId` 对 `readyForPrefetch` 做单次去重（无关补丁绝不重复预取）；
  - 消费 `BIND_RESOURCE_TARGET` / `UNBIND_RESOURCE_TARGET`（核验 `messageId`、`declarationId`、`scopeId`、`resourceRevision`，违例报 `IUI-RT-RES-011`）；
  - 支持全部到达顺序（包括资源响应早于组件/声明到达时的 `earlyBufferedResponses` 缓冲）；
  - 对宿主回填强制执行单调 `resourceVersion` 保护（重复版本忽略 `IGNORED_DUPLICATE_VERSION`，旧版本拒绝 `REJECTED_STALE_VERSION`）。

---

## 5. `EOF_NORMAL` 会话交互完整保留

当收到终态信封 `STREAM_COMPLETE`（`reason: 'EOF_NORMAL'`）时：

- `this.streamTermination` 置为 `'EOF_NORMAL'`，`this.isStreamFinalized` 置为 `true`（拒绝后续迟到补丁）；
- **100% 保留**活跃 `QuickJsSessionVm`、全部已提交状态槽、派生值、资源槽、静态/动态事件分发器及选择性缓存，用户仍可在回答生成完毕后无限次交互；
- 代码中仅留有反作弊变异开关 `rebuildRuntimeOnEof` 用于验证测试套件能够捕获“流结束重建 VM 丢失用户状态”的回归缺陷。
- 异常终止（`STREAM_TERMINATED_ABNORMAL`）若携带 `rejectAllChildren: true`，则清空顶层节点、指令与 `waitingFragments` 并向沙箱执行 `RETIRE_FRAGMENTS`。
