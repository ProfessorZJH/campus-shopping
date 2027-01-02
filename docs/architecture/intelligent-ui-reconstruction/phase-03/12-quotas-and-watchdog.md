# 12 · 资源配额执行、四层内存口径与外部 Host Watchdog 规范

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **关联架构文档**：[02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md)、[13-checkpoint-and-recovery.md](./13-checkpoint-and-recovery.md)、[19-known-limitations.md](./19-known-limitations.md)
- **核心源码**：[quotasAndLimits.ts](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts)、[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts)、[browserRuntimeHost.ts](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts)、[workerController.ts](../../../../packages/intelligent-ui-runtime/src/worker/workerController.ts)、[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)
- **事实与决策分层声明**：
  - `[OPENAI_PUBLIC_FACT]`：OpenAI 将模型生成代码隔离在受限客户端运行时执行，以免异常脚本破坏宿主交互体验。
  - `[ENGINEERING_INFERENCE]`：QuickJS 的内部中断回调无法抵御 Worker 线程自身完全卡死（如宿主页阻塞或 WASM 不可中断死锁），且 Emscripten WASM 线性内存存在独立于 VM 堆的页分配特征，因此必须区分四层内存统计并叠加线程外 Watchdog。
  - `[PROJECT_DECISION]`：冻结配额为 `<= 16 MiB` QuickJS VM 堆、`<= 512 KiB` JS 调用栈（实际取安全影栈上限 `256 KiB`）、`<= 150 ms` 单次求值 CPU 时间片、`600 ms` 外部 Host Watchdog 超时阈值与 `48 MiB` 单 Worker WASM 线性内存硬顶。

---

## 1. 冻结配额表与 VM 级实际执行机制

`normalizeRuntimeQuotas()`（[quotasAndLimits.ts](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts)）在配置入口即拒绝超出冻结上限的非法参数（抛出 `RangeError`）：

| 配额常量 / 字段 | 冻结上限 | 默认运行值 | 合法范围 | VM 级实际执行点 |
| :--- | ---: | ---: | :--- | :--- |
| `vmMemoryLimitBytes` (`MAX_FROZEN_VM_MEMORY_BYTES`) | `16 MiB`（`16,777,216 B`） | `16 MiB` | `(64 KiB, 16 MiB]` 整数 | 1. `rt.setMemoryLimit(vmMemoryLimitBytes)`<br/>2. 中断回调每 64 次轮询（`(polls & 63) === 0`）调用纯 C `rt.dumpMemoryUsage()` 核验累计分配<br/>3. `wasmMemory.grow` 切片 ceiling 拦截 |
| `vmMaxStackSizeBytes` (`MAX_FROZEN_VM_STACK_BYTES`) | `512 KiB`（`524,288 B`） | `256 KiB`（`SAFE_WASM_SHADOW_STACK_BYTES`） | `(16 KiB, 512 KiB]` 整数 | `rt.setMaxStackSize(Math.min(vmMaxStackSizeBytes, SAFE_WASM_SHADOW_STACK_BYTES))` |
| `cpuTimeSliceMs` (`MAX_FROZEN_CPU_SLICE_MS`) | `150 ms` | `150 ms` | `(0, 150 ms]` 有限数 | `rt.setInterruptHandler()` 比较 `performance.now() > activeDeadlineMs` |
| `hostWatchdogTimeoutMs` | — | `600 ms` | 有限数且 `>= cpuTimeSliceMs` | `BrowserRuntimeHost.sendRpcInternal()` 独立 `setTimeout` 定时器 |
| `maxInterruptPollsPerEval` | — | `0`（关闭） | 仅用于故障注入与确定性测试 | `rt.setInterruptHandler()` 比较 `activeInterruptPolls > maxInterruptPollsPerEval` |

### 1.1 为什么默认栈上限采用 `SAFE_WASM_SHADOW_STACK_BYTES = 256 KiB`

`256 KiB <= 512 KiB` 严格满足冻结上限。在 Emscripten 编译的 QuickJS-NG WASM 中，过大的 JS 栈配置可能导致宿主 V8 的原生 WebAssembly 执行栈在 QuickJS C 函数 `js_check_stack_overflow` 触发前先发生原生栈溢出。将 `rt.setMaxStackSize()` 钳制在 `256 KiB`，确保无限递归优先在 QuickJS 内部安全抛出 `stack overflow`，随后被 `classifyQuickJsFailure()` 精确归类为 `IUI-RT-STACK-010`（`requiresVmRebuild: false`）而不击穿 Worker。

### 1.2 `WebAssembly.Memory.grow` 切片硬顶

[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) 在实例化 WASM 时显式传入自定义 `WebAssembly.Memory`：
- 初始线性内存：`INITIAL_WASM_LINEAR_MEMORY_BYTES = 16 MiB`（`256` 页，每页 `64 KiB`）；
- 单 Worker 绝对硬顶：`HARD_MAX_WASM_LINEAR_MEMORY_BYTES = 48 MiB`（`768` 页）；
- 静态数据与影栈预留：`EMSCRIPTEN_STATIC_AND_STACK_HEADROOM_BYTES = 4 MiB`；
- 每次调用 `beginSlice()` 时动态收紧上限：
  `activeLinearMemoryCeilingBytes = min(48 MiB, 4 MiB + vmMemoryLimitBytes + max(0, liveVmCount - 1) * 2 MiB)`；
- 超限时 `wasmMemory.grow` 抛出 `RangeError('QuickJS-NG WASM linear memory quota ceiling reached')`，由外层 `classifyQuickJsFailure()` 归类为 `IUI-RT-MEM-009` 并触发 `rebuildCleanVm()`。

### 1.3 `setInterruptHandler()` 三重中断检查

每次进入 `compileAndRegisterFragment()`、`invokeCoordinator()` 或 `initializeFreshVm()` 均通过 `beginSlice()` 重置状态，并在 `finally` 中调用 `endSlice()`。中断回调依次检查：
1. 每 64 次轮询执行纯 C `rt.dumpMemoryUsage()` 并经 `parseQuickJsMemoryDump()` 取 `max(usedBytes, allocBytes)`；若超过 `vmMemoryLimitBytes` 则置 `memoryLimitExceededInCurrentSlice = true` 并返回 `true`（避免多轮分配绕过单次 `malloc` 拦截且零 `systemContext` 句柄分配）；
2. 若启用确定性 `maxInterruptPollsPerEval > 0` 且超限，置 `interruptedInCurrentSlice = true` 并返回 `true`；
3. 若 `performance.now() > activeDeadlineMs`，置 `interruptedInCurrentSlice = true` 并返回 `true`。

> **注（与 Phase 00 `UNKNOWN-02` 的关系）**：当前实现已支持墙钟时间片（默认）与可选轮询计数上限（`maxInterruptPollsPerEval`，用于确定性故障注入）。跨平台 GC 抖动下的指令计数器标定仍在持续观测范围内。

---

## 2. 四层内存统计口径显式区分

[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts) 的 `RuntimeMemoryBreakdown` 严格区分以下四个完全不同的内存层次，禁止混用或将 `16 MiB` 误宣称为整个浏览器进程内存上限：

```ts
export interface RuntimeMemoryBreakdown {
  readonly quickjsVmHeapUsedBytes: number;
  readonly quickjsVmHeapLimitBytes: number;
  readonly quickjsVmMallocCount: number;
  readonly quickjsVmObjectCount: number;
  readonly quickjsVmAtomCount: number;
  readonly quickjsVmStringCount: number;
  readonly wasmLinearMemoryBytes: number;
  readonly workerHostJsHeapUsedBytes: number | null;
  readonly browserProcessScopeNote: 'VM_16MIB_QUOTA_APPLIES_TO_QUICKJS_HEAP_NOT_TOTAL_BROWSER_PROCESS';
}
```

| 层级 | 字段名 | 采集来源 | 物理含义与上限约束 |
| :---: | :--- | :--- | :--- |
| 第 1 层 | `quickjsVmHeapUsedBytes` / `quickjsVmHeapLimitBytes` | 纯 C `rt.dumpMemoryUsage()` 正则解析 `max(memory used, memory allocated)` | **受 `<= 16 MiB` 冻结配额严格约束的 QuickJS VM 内部堆**（含 `mallocCount`、`objectCount`、`atomCount`、`stringCount`）。 |
| 第 2 层 | `wasmLinearMemoryBytes` | `this.wasmMemory.buffer.byteLength` | Emscripten WASM 线性内存池总字节数（初始 `16 MiB`，硬顶 `48 MiB`；按规范只增不缩，释放 VM 后供后续新 VM 复用）。 |
| 第 3 层 | `workerHostJsHeapUsedBytes` | Node: `process.memoryUsage().heapUsed`；Chromium: `performance.memory.usedJSHeapSize`（不可用时 `null`） | Worker 线程内宿主 V8 JS 堆（不含 QuickJS C 堆与浏览器多进程开销）。 |
| 第 4 层 | 浏览器进程总内存 | 仅通过 `browserProcessScopeNote` 明确作用域 | 包含渲染器、GPU、网络、V8 引擎与 WASM 映射页，**`16 MiB` 配额绝不等于浏览器进程总内存**。 |

---

## 3. 外部 Host Watchdog（失联 Worker 强杀与灾难重建）

当 Worker 线程遭遇不可中断的宿主阻塞、同步死循环或底层崩溃（无法向主线程自报超时）时，QuickJS 内部中断回调无能为力，必须由主线程的 [browserRuntimeHost.ts](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts) 承担外部看门狗职责：

```mermaid
sequenceDiagram
  participant Host as "BrowserRuntimeHost (主线程)"
  participant Timer as "Independent Host Watchdog Timer"
  participant W1 as "Wedged Worker #1"
  participant W2 as "Fresh Worker #2"

  Host->>W1: postMessage(request, rpcId)
  Host->>Timer: setTimeout(hostWatchdogTimeoutMs=600ms)
  Note over W1: 线程完全卡死 (无法响应 PING 或自报超时)
  Timer-->>Host: 超时触发 (rpcId 仍在 pendingRpcs)
  Host->>Host: 记录 tFaultDetected = performance.now()
  Host->>W1: transport.terminate() (操作系统级强杀)
  Host->>Host: 拒绝 W1 上所有其余 pending RPC (IUI-RT-WORKER-012)
  Host->>W2: spawnAndInitializeWorker() (重载 WASM + workerSelfLock)
  loop 遍历 mirroredCheckpoints (跳过 disposedSessionIds)
    Host->>W2: RESTORE_CHECKPOINT(sessionId, ckpt)
    W2-->>Host: EVALUATION_RESULT (已提交状态恢复，零 initThunk 重跑，零事件重放)
  end
  Host->>Host: 写入 WorkerDisasterRecoveryRecord (workerDisasterRecoveryMs)
```

关键设计约束：
- **单实例防重入**：`recoveringDisaster` 互斥标志防止多个并发 RPC 超时或 `onerror` 同时拉起多个替代 Worker；
- **独立计时口径**：灾难恢复耗时单独记录为 `WorkerDisasterRecoveryRecord.workerDisasterRecoveryMs`，**严禁**与普通事务回滚目标 `< 15 ms` 混同；
- **不复活已销毁会话**：恢复循环显式跳过 `this.disposedSessionIds.has(sid)`；
- **启动/恢复 RPC 宽松窗口**：`INIT_WORKER` 与 `RESTORE_CHECKPOINT` 使用 `Math.max(this.quotas.hostWatchdogTimeoutMs, 5000)` 以避免冷启动加载 WASM 被误杀；
- **故障注入验真接口**：`simulateWedgedWorkerAndRecover(hangDurationMs)` 通过 `DEBUG_FORCE_WORKER_HANG` 在真实 Worker 线程中同步忙等（最高钳制至 `10000 ms`），用于端到端验收外部强杀与状态无损恢复。
