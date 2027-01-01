# 08 · `BlockPatchEnvelope` 真增量传输协议与独立消费者验证

源码实现：[`src/types/patch.ts`](../../../../packages/intelligent-ui-compiler/src/types/patch.ts)、[`src/patch/patchEmitter.ts`](../../../../packages/intelligent-ui-compiler/src/patch/patchEmitter.ts)、[`src/consumer/blockPatchConsumer.ts`](../../../../packages/intelligent-ui-compiler/src/consumer/blockPatchConsumer.ts)、JSON Schema：[`schemas/block-patch-envelope.schema.json`](../../../../packages/intelligent-ui-compiler/schemas/block-patch-envelope.schema.json)。

## 1. 信封结构（`protocolVersion: "iui-patch/1.0"`）

每个增量信封包含严格单调因果链与确定性 FNV-1a 完整性校验哈希：

- **头部与身份**：`protocolVersion`（`'iui-patch/1.0'`）、`languageVersion`（`'1.0.0'`）、`sessionId`、`messageId`、`stateIdentity`（5 元组）、`sequence`（`1, 2, 3, ...` 严格连续单调）、`baseRevision`、`revision`（`baseRevision + 1`）、`envelopeHash`（`fnv1a64:...`）。
- **`operations`（8 类结构化增量操作）**：
  1. `INSERT_NODE`：插入新 AST 节点（Markdown、JSXElement、JSXFragment、Text、Expression、JavaScriptBlock、ErrorNode、PendingNode）。
  2. `UPDATE_ATTRIBUTES`：局部更新元素属性与事件绑定列表（不重建节点）。
  3. `APPEND_TEXT`：向活跃 `Markdown`、`Text` 或流中 `JavaScriptBlock` **仅追加新增文本切片 `deltaText`**（严禁重传历史全文）。
  4. `REPLACE_EPHEMERAL`：在开始标签 `>` 闭合前发现显式 `key="..."` 或 `:::js scope="document"` 头部确认时，原地替换未锁定临时身份。
  5. `CONFIRM_CLOSE`：真实结束标签（如 `</Card>`）或 `:::` 到达时，原地将 `PREVIEWABLE` 确认为 `COMMITTED`（`syntheticAutoClosed: true → false`，**零节点删除重建**）。
  6. `REMOVE_EPHEMERAL`：移除上一分片末尾临时生成的 `PendingNode`。
  7. `ISOLATE_ERROR`：局部隔离错误子树为 `RECOVERABLE` / `REJECTED` + `BLOCKED_INVALID`，保留兄弟健康节点。
  8. `UPDATE_COMMIT_BOUNDARY`：增量推进 `committedByteOffset`、`newlyCommittedNodeIds`、`pendingTailKind` 与新达成的首帧里程碑。
- **`programDelta`**：仅携带当步新提交的 `commitFragments`、`retireFragmentIds`、`stateDeclarations`、`derivedDeclarations`、`eventDescriptors`、新增/变更 `componentInstructions`、去重后的 `dependencies`、`runtimeValidations`、按键增量更新的 `sourceMappings`（`component` 显式区分 `openingTagSpan` 与完整 `sourceSpan`）以及后续资源使用者绑定增量 `resourceBindings`（`BIND_RESOURCE_TARGET` / `UNBIND_RESOURCE_TARGET`）。
- **`diagnosticsDelta`**：增量 `added`（带单调 ID）、`retiredIds`（退役流中临时提示如 `IUI-I003`）与 `nodeBindings`。
- **`resourcePrefetchDelta`**：流中一旦合法 `resource(kind, params)` 闭合即刻发出的预取计划。
- **`termination` & `metricsReference`**：流状态（`STREAMING` 或终结原因）与当步字节/耗时审计引用。

## 2. 12 项协议安全与幂等保证

独立非执行型消费者 [`BlockPatchConsumer`](../../../../packages/intelligent-ui-compiler/src/consumer/blockPatchConsumer.ts) **零依赖词法/语法解析器、零持有原始回答文本、零调用服务端编译器**，仅消费 `BlockPatchEnvelope` 并强制执行以下校验：

1. **协议与语言版本门禁**：不匹配 `'iui-patch/1.0'` 或 `'1.0.0'` 立即抛出 `PATCH_INCOMPATIBLE_PROTOCOL` / `PATCH_INCOMPATIBLE_LANGUAGE`。
2. **跨会话 / 跨消息隔离**：`sessionId` 或 `messageId` 不匹配立即抛出 `PATCH_CROSS_SESSION_FORBIDDEN` / `PATCH_CROSS_MESSAGE_FORBIDDEN`。
3. **重复补丁幂等去重**：收到 `sequence <= lastSequence` 且 `envelopeHash` 完全一致的重复重传补丁时安全返回 `{ applied: false, deduplicated: true }`，不会造成节点或状态重复添加；若同序列号内容被篡改则抛出 `PATCH_CONFLICTING_DUPLICATE_SEQUENCE`。
4. **缺失序列号 / 基线版本断链拒绝**：`sequence !== lastSequence + 1` 或 `baseRevision !== currentRevision` 立即抛出 `PATCH_SEQUENCE_GAP` / `PATCH_BASE_REVISION_MISMATCH`，绝不静默跳帧应用。
5. **完整性哈希校验**：重算 `computeEnvelopeHash` 不一致立即抛出 `PATCH_HASH_INTEGRITY_MISMATCH`。
6. **正常结束零全量重传**：`finish('EOF_NORMAL')` 信封仅发送最终 `UPDATE_COMMIT_BOUNDARY` 与 `termination.isFinal = true`，绝不重发整份 AST 或历史源码。

## 3. 服务端快照与客户端补丁回放等价性实证

- 在 `12` 组复杂示例 × `5` 种分片（`60/60`）、`126` 条一致性语料 × `5` 种分片（`630/630`）以及 `95,319` 前缀回归中的 `64,673` 次实时增量回放检查中，`consumer.exportCanonicalAst()` 与服务端 `session.exportAstSnapshot()` 实现 **100% 深度结构等价（0 差异）**。
