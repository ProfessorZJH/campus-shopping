# 03 · 持久化编译会话 API 与生命周期规范

源码实现：[`src/types/session.ts`](../../../../packages/intelligent-ui-compiler/src/types/session.ts)、[`src/session/compilerSession.ts`](../../../../packages/intelligent-ui-compiler/src/session/compilerSession.ts)。

## 1. 会话初始化绑定契约

通过 `createCompilerSession(config, preloadedRegistry?)` 创建独立会话，强制校验并冻结以下元数据：

- `protocolIdentifier`: 固定 `'iui-lang/1.0'`（不匹配立即抛出 `RangeError`）。
- `specVersion`: 固定 `'1.0.0'`。
- `sessionId` / `messageId`: 非空唯一标识，绑定至所有输出 `BlockPatchEnvelope`、`ProgramManifest`、节点身份与资源预取项。
- `conversationId` / `tenantId`: 多租户会话隔离上下文，注入 5 元组 `StateIdentity`。
- `componentRegistryVersion`: 默认绑定冻结注册表版本 `'1.0.0'`；`loadFrozenComponentRegistry()` 采用进程级 `Object.freeze` 不可变单例缓存，**严禁每次 `pushBytes` 或新建会话重复读取磁盘 Schema**。
- `resourceLimits`: 默认严格继承 [`../phase-01/spec/language-version.json`](../phase-01/spec/language-version.json)（`maxDocumentBytes = 262144`、`maxJsxDepth = 32`、`maxAstNodes = 2000`、`maxTopLevelBlocks = 64`）。
- `minCoalesceBytes`: 可选有界小分片补丁合并阈值（默认 `0`，即每次非空 `pushBytes` 立即输出增量信封；设置如 `64` 时对 `1B` 流进行有界合并，遇到组件闭合、程序片段提交、资源预取、首帧里程碑或错误时立即冲刷，绝不等待全文结束）。

## 2. 核心接口语义

```ts
export interface CompilerSession {
  readonly sessionId: string;
  readonly messageId: string;
  readonly lifecycleState: 'STREAMING' | 'FINISHED' | 'DISPOSED';
  readonly isFinished: boolean;
  readonly isDisposed: boolean;

  pushBytes(chunk: Uint8Array): CompileDelta;
  finish(reason?: TerminationReason): CompileDelta;
  cancel(): CompileDelta;
  getMetrics(): CompilerMetrics;
  recordWireBytes(wireBytesDelta: number, serializationBytesDelta?: number, adapterMsDelta?: number): void;
  exportAstSnapshot(): DocumentNode;
  exportProgramSnapshot(): ProgramManifest;
  dispose(): void;
}
```

### 终结原因（`TerminationReason`）

- `'EOF_NORMAL'`：模型流正常结束。
- `'EOF_TRUNCATED_TOKEN_LIMIT'`：上游达到 `max_tokens` 截断，触发未闭合结构安全收尾与隔离。
- `'EOF_ABORTED_NETWORK'`：网络中断或连接断开。
- `'SESSION_CANCELLED'`（或调用 `cancel()`）：宿主/用户主动取消会话，内部映射为网络/取消中止终结语义并标记 `termination.cancelledByCaller = true`。

## 3. 确定性状态转换与防御式约束

1. **零字节心跳分片**（`pushBytes(new Uint8Array(0))`）：合法无副作用操作，返回 `envelope: null`，不推进序列号、不产生空补丁。
2. **`finish(reason)` 幂等与冲突拒绝**：
   - 使用**相同** `reason` 重复调用 `finish(reason)`：确定性幂等返回终态摘要，且 `envelope: null`（绝不重复发射终结信封）。
   - 使用**不同** `reason` 重复调用 `finish(otherReason)`：立即抛出 `CompilerSessionLifecycleError('SESSION_CONFLICTING_FINISH_REASON')`。
3. **`finish` 后继续 `pushBytes`**：确定性拒绝并抛出 `CompilerSessionLifecycleError('SESSION_ALREADY_FINISHED')`。
4. **`dispose()` 后任何操作**：释放全部内部引用（UTF-8 页表、词法栈、作用域表、补丁收集器、代码生成表），后续调用 `pushBytes` / `finish` / `getMetrics` / `exportAstSnapshot` 一律抛出 `CompilerSessionLifecycleError('SESSION_DISPOSED')`（重复调用 `dispose()` 本身安全幂等）。
5. **跨会话绝对隔离**：零模块级可变全局变量；所有 16 类内部状态（UTF-8 尾字节缓冲、累计字节偏移、词法模式、Markdown 围栏状态、`jsxStack`、JS 词法栈、作用域表、节点序号、提交边界、诊断表、程序片段表、资源预取集合、补丁序列号、性能计数器）均严格封装于会话实例私有字段中。
