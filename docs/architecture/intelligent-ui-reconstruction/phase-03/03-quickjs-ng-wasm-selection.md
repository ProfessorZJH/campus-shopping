# 03 · QuickJS-NG WASM 引擎选型、双栈内存几何与 Baseline A 审计

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **权威源码**：[`quickjsEngine.ts`](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts)、[`handleTracker.ts`](../../../../packages/intelligent-ui-runtime/src/sandbox/handleTracker.ts)、[`quotasAndLimits.ts`](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts)、[`quickjsAbiBootstrap.ts`](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)、[package.json](../../../../packages/intelligent-ui-runtime/package.json)。
- **事实与决策声明**：选用 QuickJS-NG WASM 作为客户端隔离沙箱引擎及全部具体版本/字节配额均属 `[PROJECT_DECISION]`；对历史 Baseline A 的缺陷归因基于源码审计事实（见 [02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md) 与 [12-reuse-rebuild-retire.md](../phase-00/12-reuse-rebuild-retire.md)）。

---

## 1. 引擎内核与精确锁定依赖

| 维度 | 锁定值 / 实现事实 | 验证来源 |
| :--- | :--- | :--- |
| **JS 引擎内核** | `QuickJS-ng 0.12.1` | `probeRt.dumpMemoryUsage()` 首行 C Banner |
| **C 运行时 Banner** | `QuickJS-ng memory usage -- 0.12.1 version, 32-bit, Little Endian` | [quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) 提取 `cEngineBanner` |
| **WASM 绑定包** | `@jitl/quickjs-ng-wasmfile-release-sync@0.32.0` | [package.json](../../../../packages/intelligent-ui-runtime/package.json)（精确锁定，无 `^`/`~`） |
| **核心封装包** | `quickjs-emscripten-core@0.32.0` | [package.json](../../../../packages/intelligent-ui-runtime/package.json)（精确锁定，无 `^`/`~`） |
| **WASM 二进制体积** | `528,551` 字节（`emscripten-module.wasm`） | `node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm` 实测字节长度 |
| **魔数完整性校验** | `verifyWasmMagicBytes(buf)` 强制校验头部 4 字节为 `\0asm`（`0x00, 0x61, 0x73, 0x6d`）且 `byteLength >= 8` | [quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) |
| **交付模式与来源限制** | 仅允许 `local_preloaded_arraybuffer` 或 `local_same_origin_url`；`rejectUntrustedWasmUrl` 拒绝一切非同源、非回环（非 `localhost`/`127.0.0.1`/`[::1]`）的第三方 CDN 或模型可控远程 URL | [quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) |
| **模块加载器封禁** | 每次 `newRuntime()` 后立即调用 `rt.removeModuleLoader()`，禁止沙箱内动态 `import` / `require` 模块加载 | [quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) |

---

## 2. 历史 Baseline A（`genui-engine/runtime/*`）审计与重构处置

对照提交 `e8d8f772` 的逐模块源码审计（与 [02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md) 保持一致）：

| 历史 Baseline A 模块 | 审计发现 | Phase 03 处置结论 |
| :--- | :--- | :--- |
| `protocol/identity.ts` | 5 元组 `StateIdentity` 与碰撞免疫序列化语义完整。 | **继承收敛**：复用 `@campus-shopping/intelligent-ui-compiler` 的 `StateIdentity` 并在 [envelopeIntegrity.ts](../../../../packages/intelligent-ui-runtime/src/protocol/envelopeIntegrity.ts) 实现零 Node 依赖版本。 |
| `runtime/eventQueue.ts` | 连续事件尾合并与离散事件封存思路正确，但耦合旧协议且无显式回执。 | **重构吸收**：升级为 [`SessionCausalQueue`](../../../../packages/intelligent-ui-runtime/src/events/causalEventQueue.ts)，对接 `iui-patch/1.0` 屏障与 `COALESCED_SUPERSEDED` 回执。 |
| `runtime/quickjsSandbox.ts` | 超时/OOM 时直接写入永久 `disposedKeys` 墓碑（导致历史 **`F04` 僵尸 UI**）；多处 `vm.newString` 缺乏 `try/finally` 导致 OOM 句柄泄漏；硬编码商城全局符号。 | **废弃旧耦合，全新重建**：实现 [`QuickJsWasmEngine`](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) + [`HandleScope`](../../../../packages/intelligent-ui-runtime/src/sandbox/handleTracker.ts) + 检查点原地重建。 |
| `runtime/scheduler.ts` & `sandbox.worker.ts` | 每次提交后二次跨线程 `exportCheckpoint` 往返；未在可信 WASM 启动后封锁 Worker 全局网络/存储 API；缺少外部宿主 Watchdog 强杀重建闭环。 | **拆分重建**：拆分为 [`RuntimeSessionEngine`](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)、[`WorkerRpcController`](../../../../packages/intelligent-ui-runtime/src/worker/workerController.ts)、[`workerSelfLock.ts`](../../../../packages/intelligent-ui-runtime/src/sandbox/workerSelfLock.ts) 与 [`BrowserRuntimeHost`](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts)。 |
| `runtime/eventBinding.ts` | 依赖 `// blk-N` 注释正则从源码切片重绑事件，脆弱且无法表达动态 JSX 嵌套事件。 | **彻底废弃**：直接消费强类型 `EventFunctionDescriptor`、`ProgramFragment.codeHash` 与动态 `ScopedEventId`。 |

---

## 3. 中断控制、有界内存与双栈 WASM 几何

### 3.1 CPU 时间片中断（`IUI-RT-CPU-008`）

每次编译注册片段（`compileAndRegisterFragment`）或调用沙箱协调器（`invokeCoordinator`）之前，`beginSlice()` 设置单次墙钟截止时间 `activeDeadlineMs = performance.now() + budgetMs`（默认 `MAX_FROZEN_CPU_SLICE_MS = 150 ms`），并支持可选确定性轮询上限 `maxInterruptPollsPerEval`。QuickJS-NG 在字节码循环与函数调用边界轮询 `rt.setInterruptHandler`：

1. 若超过 `activeDeadlineMs` 或 `maxInterruptPollsPerEval`，置位 `interruptedInCurrentSlice = true` 并返回 `true` 强制终止字节码执行；
2. 每 64 次轮询（`(activeInterruptPolls & 63) === 0`）执行一次纯 C 的 `parseQuickJsMemoryDump(rt.dumpMemoryUsage())`（零 `QuickJSHandle` / `systemContext` 分配），若 `memoryUsedBytes > vmMemoryLimitBytes` 则置位 `memoryLimitExceededInCurrentSlice = true` 并立即中断，兜底累计堆分配超限；
3. 切片结束时在 `finally` 中调用 `endSlice()` 重置截止时间与内存帽，避免跨调用污染。

### 3.2 有界 `WebAssembly.Memory` 与四层内存口径

在 Emscripten/WASM 编译形态中（例如无法依赖 `HAVE_MALLOC_USABLE_SIZE=0` 精确回查单块 C 分配字节的构建），仅靠 `rt.setMemoryLimit` 可能无法覆盖全部线性内存增长或累积碎片。因此 Phase 03 在 `QuickJsWasmEngine.create()` 中叠加三重约束：

1. **QuickJS 内部堆上限**：`rt.setMemoryLimit(quotas.vmMemoryLimitBytes)`，默认且硬上限 `MAX_FROZEN_VM_MEMORY_BYTES = 16 MiB`（`16,777,216` B）；
2. **有界 `WebAssembly.Memory` 与单切片 `grow` 顶帽**：
   - `WASM_PAGE_BYTES = 65,536`（`64 KiB`）；
   - `INITIAL_WASM_LINEAR_MEMORY_BYTES = 16 MiB`（`256` 页）；
   - `HARD_MAX_WASM_LINEAR_MEMORY_BYTES = 48 MiB`（`768` 页，Worker 总体线性内存硬顶）；
   - `EMSCRIPTEN_STATIC_AND_STACK_HEADROOM_BYTES = 4 MiB`（静态数据段 + 影子栈预留）；
   - 在切片执行期间，包装后的 `wasmMemory.grow(deltaPages)` 强制检查 `nextBytes <= activeLinearMemoryCeilingBytes`，计算公式为：
     ```ts
     const extraSiblingHeadroom =
       Math.max(0, this.handleRegistry.snapshot().liveVmCount - 1) * (2 * 1024 * 1024);
     this.activeLinearMemoryCeilingBytes = Math.min(
       HARD_MAX_WASM_LINEAR_MEMORY_BYTES,
       EMSCRIPTEN_STATIC_AND_STACK_HEADROOM_BYTES + vmMemoryLimitBytes + extraSiblingHeadroom,
     );
     ```
     超出立即抛出 `RangeError('QuickJS-NG WASM linear memory quota ceiling reached')`，由 `classifyQuickJsFailure` 分类为 `IUI-RT-MEM-009`（`requiresVmRebuild: true`）。
3. **四层显式内存口径（`RuntimeMemoryBreakdown`）**：严格区分 `quickjsVmHeapUsedBytes`（受 `<= 16 MiB` 配额约束）、`wasmLinearMemoryBytes`、`workerHostJsHeapUsedBytes` 以及 `browserProcessScopeNote: 'VM_16MIB_QUOTA_APPLIES_TO_QUICKJS_HEAP_NOT_TOTAL_BROWSER_PROCESS'`，杜绝口径混淆。

### 3.3 双栈 WASM 几何与栈溢出安全边界

WebAssembly 模块同时拥有**宿主 V8 原生 WASM 执行栈**与**Emscripten 线性内存影子栈**。若将 QuickJS 的 `setMaxStackSize` 直接设满至 `512 KiB`，极端深递归可能在 QuickJS 触发自身栈检查之前先击穿宿主 V8 的原生 WASM 栈帧，造成难以恢复的原生 `RuntimeError` 中断。因此 Phase 03 采用双层安全裕度：

- 协议/配额冻结上限：`MAX_FROZEN_VM_STACK_BYTES = 512 KiB`（`524,288` B）；
- 实际注入 QuickJS-NG 的安全影子栈帽：`SAFE_WASM_SHADOW_STACK_BYTES = 256 KiB`（`262,144` B `<= 512 KiB`）；
- `initializeFreshVm()` 中强制 `rt.setMaxStackSize(Math.min(this.quotas.vmMaxStackSizeBytes, SAFE_WASM_SHADOW_STACK_BYTES))`，确保 QuickJS-NG 内部的 C `js_check_stack_overflow` 始终在宿主 V8 原生栈溢出前干净抛出 `RangeError: Maximum call stack size exceeded`（分类为 `IUI-RT-STACK-010`）。

```mermaid
flowchart TD
  subgraph HostProcess["Browser Worker Thread"]
    V8Heap["Worker Host JS Heap (workerHostJsHeapUsedBytes)<br/>调度器 / 检查点 / RPC 编解码"]
    V8NativeStack["Host V8 Native WASM Call Stack<br/>(未受 QuickJS 配置控制，禁止 C 帧击穿)"]
    subgraph WasmMem["WebAssembly.Memory (initial 16 MiB / hard max 48 MiB)"]
      StaticData["Emscripten 静态段 + 影子栈预留<br/>(4 MiB Headroom)"]
      QjsHeap["QuickJS-NG VM Heap<br/>(setMemoryLimit <= 16 MiB + 64-poll dumpMemoryUsage)"]
      QjsStack["QuickJS-NG Shadow Stack Cap<br/>(SAFE_WASM_SHADOW_STACK_BYTES = 256 KiB <= 512 KiB)"]
      GrowGuard["切片期 wasmMemory.grow 顶帽<br/>(4 MiB + vmLimit + sibling*2 MiB)"]
    end
  end
  QjsStack -->|"先触发 C 栈检查 (IUI-RT-STACK-010)"| V8NativeStack
  GrowGuard -->|"超限抛 RangeError (IUI-RT-MEM-009)"| QjsHeap
```

---

## 4. 异常分类、健康探测与确定性资源释放

### 4.1 故障分类与恢复路径

`classifyQuickJsFailure(rawMessage, interruptedFlag, memoryLimitFlag)` 将沙箱异常精确归入以下路径：

- **内存超限（`IUI-RT-MEM-009`）**：标记 `requiresVmRebuild: true`，释放当前受污染 VM 并原地重建全新 VM 后从健康检查点恢复；
- **CPU 时间片中断（`IUI-RT-CPU-008`）**：标记 `requiresVmRebuild: false`，随后由 `isHealthyForReuse()` 执行轻量 `ABORT_STAGED_TX` 探针（`25 ms` 切片），仅在探针失败时才升级为 VM 重建；
- **栈溢出（`IUI-RT-STACK-010`）**：标记 `requiresVmRebuild: false`，回滚当前事务并保持其余健康控件可交互；
- **带标签协议/屏障/依赖/验证错误**：匹配 `\[(IUI-RT-[A-Z]+-\d{3})\]` 映射至对应 `RuntimeErrorCode` 与 `RuntimeErrorCategory`；
- **兜底运行异常**：映射为 `IUI-RT-EXEC-004`（`PROGRAM_EXECUTION_ERROR`）。

### 4.2 确定性句柄与 VM 生命周期释放（`HandleTracker`）

Phase 03 **严禁依赖宿主 V8 `FinalizationRegistry` 或 GC 回收 QuickJS C 堆句柄**。[`QuickJsLifecycleRegistry`](../../../../packages/intelligent-ui-runtime/src/sandbox/handleTracker.ts) 与词法作用域 `withHandleScope(registry, fn)` 保证：

- 所有临时 `QuickJSHandle` 均注册入 `HandleScope.owned`，并在 `finally` 块按 LIFO 逆序调用 `handle.dispose()`（带 `disposedHandles` `WeakSet` 防双释放）；
- 每个 `QuickJsSessionVm` 仅长期持有唯一的 `coordinatorHandle`；销毁时执行 `releaseCurrentVmHandles()`：先放宽 `setMemoryLimit(-1)` 防止清理期 OOM，再尽力调用 `DISPOSE_REALM` 清空内部 `Map`/`Set`/符号表，最后依次销毁 `coordinatorHandle`、`removeInterruptHandler()`、`disposeContext()` 与 `disposeRuntime()`；
- 实时导出可观测计数器：`liveVmCount`、`liveContextCount`、`liveHandleCount`、`disposedHandleCount`、`totalAllocatedHandleCount`。

---

## 5. 可验证引擎身份与启动自证探针（`QuickJsEngineIdentity`）

`QuickJsWasmEngine.create()` 完成 WASM 实例化与 Worker 全局封锁后，会创建一次性的探测 VM，执行 `QUICKJS_ABI_BOOTSTRAP_JS` 并调用协调器动作 `PROBE_IDENTITY`，验证以下 6 项硬不变量全部为 `true` 后**立即销毁探测 VM**：

1. `ok === true`
2. `evalBlocked === true`（`globalThis.eval("1+1")` 抛出异常）
3. `fnCtorBlocked === true`（`(function(){}).constructor("return 1")` 抛出异常）
4. `objectProtoFrozen === true`（且 `Array.prototype`、`Function.prototype` 均已冻结）
5. `windowUndefined === true`
6. `fetchUndefined === true`

自证结果以不可变对象 [`QuickJsEngineIdentity`](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts) 返回给宿主，并附带 `probeProofToken`（格式为 `"qjs-ng-realm-verified:" + String(Math.imul(0x9e3779b9, 7) >>> 0)`）：

```ts
export interface QuickJsEngineIdentity {
  readonly engineFamily: 'quickjs-ng';
  readonly engineVersion: '0.12.1';
  readonly cEngineBanner: string;
  readonly bindingPackage: '@jitl/quickjs-ng-wasmfile-release-sync';
  readonly bindingVersion: '0.32.0';
  readonly corePackage: 'quickjs-emscripten-core';
  readonly coreVersion: '0.32.0';
  readonly wasmLoaded: boolean;
  readonly wasmByteLength: number; // 528551
  readonly wasmMagicVerified: boolean;
  readonly wasmDeliveryMode: 'local_same_origin_url' | 'local_preloaded_arraybuffer';
  readonly workerGlobalNetworkLocked: boolean;
  readonly workerGlobalStorageLocked: boolean;
  readonly hostRealmModelCodeExecutions: 0;
  readonly probeProofToken: string;
}
```
