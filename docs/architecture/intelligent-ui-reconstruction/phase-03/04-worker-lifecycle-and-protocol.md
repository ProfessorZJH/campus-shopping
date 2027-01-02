# 04 · Dedicated Web Worker 生命周期、启动后自锁与 RPC 协议

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **权威源码**：[`browserRuntimeHost.ts`](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts)、[`runtime.worker.ts`](../../../../packages/intelligent-ui-runtime/src/worker/runtime.worker.ts)、[`workerController.ts`](../../../../packages/intelligent-ui-runtime/src/worker/workerController.ts)、[`workerSelfLock.ts`](../../../../packages/intelligent-ui-runtime/src/sandbox/workerSelfLock.ts)、[`runtimeProtocol.ts`](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)。

---

## 1. 主线程与 Worker 线程职责分离

| 层级 | 核心实现类 / 文件 | 职责边界 | 严禁事项 |
| :--- | :--- | :--- | :--- |
| **浏览器主线程（Host）** | [`BrowserRuntimeHost`](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts) | 管理 Worker 生命周期；跨边界入参/出参结构校验；镜像保存纯 JSON `HealthyRuntimeCheckpoint`；驱动外部独立 Watchdog；仅通过 3 项受控回调代理宿主能力。 | **禁止**在主线程 V8 Realm 执行任何模型 JS（`eval` / `new Function` / 动态 `import` 计数恒为 `0`）。 |
| **传输抽象（Transport）** | `RuntimeWorkerTransport` | 浏览器生产走 `BrowserDedicatedWorkerTransport`（`new Worker(workerScriptUrl, { type: 'module', name: 'iui-quickjs-sandbox' })`）；单元/变异矩阵走共享同一 `WorkerRpcController` + 真实 QuickJS-NG WASM 的 `InProcessQuickJsWorkerTransport`（JSON 克隆模拟结构化边界）。 | 浏览器验收不得降级为 `InProcess` 伪造 Worker 隔离。 |
| **Dedicated Web Worker** | [`runtime.worker.ts`](../../../../packages/intelligent-ui-runtime/src/worker/runtime.worker.ts) + [`WorkerRpcController`](../../../../packages/intelligent-ui-runtime/src/worker/workerController.ts) | 维护单一 `QuickJsWasmEngine` 与按 `sessionId` 键控的多会话 `RuntimeSessionEngine` 映射（并强制 `sessionIdByIsolateKey` 防止 5 元组冲突）；执行单消息 UTF-8 字节上限校验（`maxSingleMessageBytes = 524,288 B`）；向主线程回传纯 JSON 结构体与可观测指标。 | **禁止**向宿主泄露 QuickJS 句柄、Closure 或 DOM 引用；**禁止**在 Worker V8 Realm 执行模型 JS；**禁止**复活已销毁 `sessionId`（`disposedSessionIds` 永久拦截）。 |

> 注意：`runtime.worker.ts` 同时兼容浏览器 `DedicatedWorkerGlobalScope` 与 Node.js `node:worker_threads`（用于 OS 级线程强杀 Watchdog 测试），两条路径均复用同一个 `WorkerRpcController`。

---

## 2. 两阶段可信启动与全局能力物理自锁

Worker 采用**两阶段启动**区分“可信宿主加载引擎”与“不可信模型代码执行”：

1. **阶段 0（入口私有化消息通道）**：[`runtime.worker.ts`](../../../../packages/intelligent-ui-runtime/src/worker/runtime.worker.ts) 在模块顶层、收到 `INIT_WORKER` 之前预先捕获私有绑定：
   ```ts
   const rawPostMessage = g.postMessage.bind(globalThis);
   ```
   确保后续任何自锁或运行时 harden 都不会阻断合法的 Worker RPC 回传。
2. **阶段 1（可信 WASM 加载）**：收到 `INIT_WORKER` 后，`QuickJsWasmEngine.create()` 校验并加载本地预加载 `ArrayBuffer` 或同源/回环 URL 的 QuickJS-NG WASM（`528,551` B，`\0asm` 魔数校验）。
3. **阶段 2（不可信执行前立即自锁 `lockDownWorkerGlobals()`）**：在任何会话创建与模型片段注册之前，[`workerSelfLock.ts`](../../../../packages/intelligent-ui-runtime/src/sandbox/workerSelfLock.ts) 检测 `isDedicatedWorkerGlobal()`（确认非 Node 进程且无 `window`），将以下全局 API 永久定义为不可配置只读 `undefined`（`writable: false, enumerable: false, configurable: false`）：
   - **网络与派生线程 API（`FORBIDDEN_WORKER_NETWORK_GLOBALS`，8 项）**：`fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`、`BroadcastChannel`、`Worker`、`SharedWorker`、`importScripts`（以及存在时的 `navigator.sendBeacon`）；
   - **持久化与存储 API（`FORBIDDEN_WORKER_STORAGE_GLOBALS`，6 项）**：`indexedDB`、`caches`、`CacheStorage`、`localStorage`、`sessionStorage`、`cookieStore`。
4. **自锁报告**：返回 `WorkerLockdownReport`（`applied`、`networkLocked`、`storageLocked`、`lockedProperties`），并写入 `QuickJsEngineIdentity` 供宿主与验收脚本断言。随后引擎执行一次性 `PROBE_IDENTITY` 验证并销毁探测 VM，最后回传 `WORKER_READY`。

---

## 3. 结构化 RPC 协议（`runtimeProtocol.ts`）

所有跨线程消息均以单调递增 `rpcId: number` 配对。

### 3.1 请求消息（`WorkerRpcRequest`，共 13 种）

| `kind` | 关键载荷字段 | 作用与约束 |
| :--- | :--- | :--- |
| `INIT_WORKER` | `wasmBinary?`, `wasmUrl?`, `quotas?`, `limits?` | 启动并锁定 QuickJS-NG WASM 引擎；唯一跳过 `maxSingleMessageBytes` 体积校验以允许传输本地 `528,551` B WASM 二进制的请求。 |
| `PING` | 无 | 轻量存活探针，返回 `PONG`。 |
| `CREATE_SESSION` | `payload: CreateSessionRequestPayload` | 创建隔离会话（独立 `QuickJsSessionVm`），拒绝重复 `sessionId`、已销毁 `sessionId` 或重复 5 元组 `StateIdentity`。 |
| `APPLY_PATCH_ENVELOPE` | `sessionId`, `envelope: BlockPatchEnvelope` | 经因果队列按序增量消费 `iui-patch/1.0` 信封并返回 `EVALUATION_RESULT` + 最新检查点镜像。 |
| `LOAD_PROGRAM_MANIFEST` | `sessionId`, `manifest: ProgramManifest` | 加载完整 `iui-program/1.0` 清单（如静态交接样本），校验版本/消息身份/宿主契约。 |
| `DISPATCH_EVENT` | `sessionId`, `dispatchSeq`, `eventId`, `deliveryMode`, `payload`, `clientEnqueueTimestampMs` | 投递用户交互事件；主线程预检载荷结构安全，已销毁会话直接返回 `REJECTED_DISPOSED`。 |
| `INJECT_RESOURCE_RESPONSE` | `sessionId`, `messageId`, `resourceId`, `resourceVersion`, `status`, `data?`, `errorCode?`, `errorMessage?` | 回填只读异步资源，实施单调 `resourceVersion` 乱序保护。 |
| `UPDATE_CATALOG_SNAPSHOT` | `sessionId`, `catalogItems` | 刷新深度冻结只读 `catalog` 快照并触发相关计算重求值。 |
| `EXPORT_CHECKPOINT` | `sessionId` | 显式导出纯 JSON `HealthyRuntimeCheckpoint`。 |
| `RESTORE_CHECKPOINT` | `sessionId`, `checkpoint` | 灾难重启后在新 Worker 中重建会话并预填已提交状态，零历史事件重放。 |
| `QUERY_OBSERVABILITY` | `sessionId?` | 查询 `engineIdentity`、配额、活跃会话列表、VM/Context/Handle 计数器及四层内存。 |
| `DISPOSE_SESSION` | `sessionId` | 永久注销会话、释放全部 QuickJS 句柄/Context/VM 并返回销毁后可观测快照。 |
| `DEBUG_FORCE_WORKER_HANG` | `durationMs` | 仅用于故障注入测试，确定性阻塞 Worker 线程以触发外部 Watchdog 强杀重建。 |

### 3.2 响应消息（`WorkerRpcResponse`，共 9 种）

| `kind` | `ok` | 关键载荷 |
| :--- | :---: | :--- |
| `WORKER_READY` | `true` | `engineIdentity`, `wasmLoadMs` |
| `PONG` | `true` | `workerNowMs` |
| `EVALUATION_RESULT` | `true` | `output: SafeRuntimeEvaluationOutput`, `checkpoint: HealthyRuntimeCheckpoint` |
| `EVENT_RECEIPT` | `true` | `receipt: EventDispatchReceipt`, `checkpoint: HealthyRuntimeCheckpoint \| null`（仅 `COMMITTED` 随响应镜像更新检查点，避免二次往返） |
| `RESOURCE_RECEIPT` | `true` | `receipt: ResourceInjectionReceipt`, `checkpoint: HealthyRuntimeCheckpoint \| null` |
| `CHECKPOINT_EXPORTED` | `true` | `checkpoint: HealthyRuntimeCheckpoint` |
| `OBSERVABILITY_RESULT` | `true` | `snapshot: WorkerObservabilitySnapshot` |
| `SESSION_DISPOSED` | `true` | `sessionId`, `postDisposeObservability: WorkerObservabilitySnapshot` |
| `RPC_ERROR` | `false` | `diagnostic: RuntimeDiagnostic` |

### 3.3 跨边界结构安全与受控宿主回调

- **入参/出参结构校验**：[`validateStructuredBoundaryValue`](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts) 拒绝非有限数值（`NaN`/`Infinity`）、循环引用、非纯对象（DOM/类实例/TypedArray）、Symbol 键、访问器 getter/setter、原型污染键（`__proto__`/`constructor`/`prototype`）、超深对象（`> 16`）、超长数组（`> 256`）与超长字符串（`> 16,384`）。
- **受控宿主桥接代理**：`BrowserRuntimeHost.isHostCapabilityAllowed()` 仅放行 `ALLOWED_HOST_CAPABILITIES`（`readonly_catalog_snapshot`、`readonly_resource_prefetch`、`commerce_draft_intent`）；`processHostSideEffects()` 仅在校验通过后派发 `onResourcePrefetchRequested`，且 `dispatchEvent` 仅在 `receipt.status === 'COMMITTED'` 时派发 `onCommerceDraftIntentCommitted`。

---

## 4. 外部宿主独立 Watchdog 与灾难恢复

QuickJS-NG 的 `setInterruptHandler` 可拦截模型代码死循环，但无法应对 Worker 线程自身阻塞、死锁或浏览器 OOM 崩溃。为此 `BrowserRuntimeHost` 维护独立的外部 `setTimeout` Watchdog（默认 `hostWatchdogTimeoutMs = 600 ms`，强制 `>= cpuTimeSliceMs`）：

```mermaid
sequenceDiagram
  participant Main as BrowserRuntimeHost (主线程)
  participant WD as External Watchdog Timer
  participant W1 as Dedicated Worker #1
  participant W2 as Dedicated Worker #2

  Note over Main,W1: 两阶段启动：WASM 可信加载 -> 自锁全局 -> 探针自证
  Main->>W1: INIT_WORKER (wasmBinary/local wasmUrl, quotas, limits)
  W1->>W1: verifyWasmMagicBytes + instantiate QuickJS-NG WASM
  W1->>W1: lockDownWorkerGlobals() + PROBE_IDENTITY
  W1-->>Main: WORKER_READY (engineIdentity, probeProofToken)

  Note over Main,W1: 正常交互（提交即随响应镜像 checkpoint）
  Main->>W1: DISPATCH_EVENT (rpcId=N)
  Main->>WD: 启动 timer (hostWatchdogTimeoutMs)
  W1-->>Main: EVENT_RECEIPT (COMMITTED, checkpoint)
  Main->>WD: clearTimeout(timer)

  Note over Main,W2: Worker 卡死 / onerror 触发灾难恢复
  Main->>W1: RPC (rpcId=M)
  Main->>WD: 启动 timer (hostWatchdogTimeoutMs)
  WD-->>Main: Watchdog 超时触发 (tFaultDetected)
  Main->>W1: transport.terminate() (物理强杀)
  Main->>Main: 拒绝其余 pendingRpcs (IUI-RT-WORKER-012)
  Main->>W2: spawnAndInitializeWorker() + INIT_WORKER
  W2-->>Main: WORKER_READY
  loop 遍历全部活跃未销毁 mirroredCheckpoints
    Main->>W2: RESTORE_CHECKPOINT (sessionId, checkpoint)
    W2-->>Main: EVALUATION_RESULT (零历史事件重放)
  end
  Main->>Main: 记录 WorkerDisasterRecoveryRecord.workerDisasterRecoveryMs
```

- **指标严格隔离**：Worker 灾难恢复耗时记录在 `WorkerDisasterRecoveryRecord.workerDisasterRecoveryMs` 中，**绝不与**普通事务回滚目标指标 `rollbackRecoveryMs`（`< 15 ms`）混为一谈。
- **零宿主执行保证**：无论是冷启动、正常运行还是 Watchdog 重启恢复，主线程与 Worker 宿主 V8 Realm 对模型代码的执行次数始终严格为 `0`（`engineIdentity.hostRealmModelCodeExecutions === 0`）。
