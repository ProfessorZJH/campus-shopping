# 14 · QuickJS 句柄生命周期、C 堆遥测与内存防泄漏规范

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **关联架构文档**：[02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md)、[12-quotas-and-watchdog.md](./12-quotas-and-watchdog.md)、[19-known-limitations.md](./19-known-limitations.md)
- **核心源码**：[handleTracker.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/handleTracker.ts)、[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts)、[quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)、[runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)、[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)
- **事实与决策分层声明**：
  - `[OPENAI_PUBLIC_FACT]`：无针对 QuickJS WASM 句柄回收的官方公开实现细节；此层完全属于本仓工程实现。
  - `[ENGINEERING_INFERENCE]`：QuickJS-NG WASM 运行于 Emscripten 管理的独立 C 堆之上，宿主 V8 垃圾回收器与 `FinalizationRegistry` 无法提供确定性的 C 堆引用计数释放时序；任何 `try/finally` 遗漏都会在连续编译、异常抛错或 OOM 路径上永久泄漏 `JSValue` 引用，最终触发 `JS_FreeRuntime` 断言崩溃。
  - `[PROJECT_DECISION]`：所有临时 `QuickJSHandle` 强制纳入词法 `HandleScope`（`withHandleScope` `try / finally` 逆序 LIFO 释放）；内存遥测仅走纯 C `rt.dumpMemoryUsage()`；销毁前执行 `DISPOSE_REALM` 清理闭包引用环后再调用 `ctx.dispose()` 与 `rt.dispose()`。

---

## 1. 确定性 `HandleScope` 与所有权矩阵（`handleTracker.ts`）

[handleTracker.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/handleTracker.ts) 定义了三个核心原语：

- **`QuickJsLifecycleRegistry`**：全局维护 `liveVmCount`、`liveContextCount`、`liveHandleCount`、`disposedHandleCount`、`totalAllocatedHandleCount`，并使用 `WeakSet`（`trackedHandles`、`disposedHandles`）确保重复 `disposeHandle()` 严格幂等、不会重复递减计数器。同时保留仅供反作弊变异测试 #16 使用的 `skipHandleDisposalForMutationTest` 开关。
- **`HandleScope`**：记录本调用栈内创建的全部临时句柄，`disposeAll()` 按 **LIFO 逆序**逐一调用 `registry.disposeHandle()` 并清空数组。
- **`withHandleScope(registry, fn)`**：利用 `try { return fn(scope); } finally { scope.disposeAll(); }` 保障在所有正常返回与异常抛出路径下 100% 执行释放。

### 1.1 句柄所有权归属

| 句柄/对象类型 | 所有者 | 创建点 | 释放点 |
| :--- | :--- | :--- | :--- |
| 一次性自检探针 `probeRt` / `probeCtx` / 临时句柄 | `QuickJsWasmEngine.create()` | 引擎冷启动 | `withHandleScope` + 外层 `try/finally` 立即销毁 |
| 会话唯一持久闭包 `coordinatorHandle` | `QuickJsSessionVm` | `initializeFreshVm()`（`reg.registerHandle(initRes.value)`） | `releaseCurrentVmHandles()`（先于 `ctx.dispose()` 释放） |
| 片段编译/注册临时句柄（`evalRes`、`fnHandle`、`actionH`、`metaH`、`callRes`、`outH`、`errH`） | 单次 `compileAndRegisterFragment()` | 每次片段注册 | `withHandleScope` `finally` |
| 协调器调用临时句柄（`actionH`、`metaH`、`callRes`、`outH`、`errH`） | 单次 `invokeCoordinator()` | 每次求值/事件/快照/恢复 | `withHandleScope` `finally` |
| 销毁清理临时句柄（`actH`、`metaH`、`res`） | `releaseCurrentVmHandles()` | 销毁前 `DISPOSE_REALM` | `withHandleScope` `finally` |

---

## 2. 全路径（正常 + 故障）无泄漏保障

在以下全部 11 类执行路径中，所有临时句柄均被 `withHandleScope` 的 `finally` 块覆盖，不会因异常中断而泄漏：

| 路径类别 | 句柄释放保障机制 |
| :--- | :--- |
| 1. 编译失败（语法错误 / 非法片段） | `compileAndRegisterFragment()` 内 `evalRes.error` 经 `scope.manage()` 托管后返回失败结果，`finally` 释放。 |
| 2. 一般求值失败（`EVAL_PROP` / `EVAL_RENDER` 异常） | `invokeCoordinator()` 内 `errH` 或 `outH` 均经 `scope.manage()` 托管，返回后 `finally` 释放。 |
| 3. 事件执行失败 / 只读屏障违例 | `STAGE_EVENT_TX` 返回 `{ ok: false }` JSON 或抛出错误均在 `withHandleScope` `finally` 释放，并触发 `ABORT_STAGED_TX` 丢弃暂存写集。 |
| 4. 属性 / 派生求值失败 | `RECOMPUTE_DERIVED_LIST` 与 `EVAL_PROP` 每次均独立进入/退出 `withHandleScope`。 |
| 5. `scope_logic` 初始化失败 | `EXEC_SCOPE_LOGIC` 内部回滚 `newStateIds`、`newDerivedIds`、`newResourceIds`，外部 `withHandleScope` 释放全部句柄。 |
| 6. `150 ms` CPU 超时 | `setInterruptHandler()` 返回 `true` 抛中断错误；`extractErrorMessage()` 包裹 `try/catch` 后由 `withHandleScope` 释放 `errH`。 |
| 7. `16 MiB` OOM | `releaseCurrentVmHandles()` 先调用 `runtime.setMemoryLimit(-1)` 解除限制以便安全执行清理，再释放 `coordinatorHandle`、`context`、`runtime`。 |
| 8. Worker 强杀（Watchdog） | 浏览器/操作系统 `worker.terminate()` 整块回收该 Worker 的 WASM 线性内存与全部 C 对象；新 Worker 从零初始化。 |
| 9. 片段退休（`retireFragmentIds`） | `RETIRE_FRAGMENTS` 从 `compiledFragments` 删除函数引用并清理 `dynamicEventsByOwnerFrag`、`staticEventDispatchers`（同时写入 `revokedEventIds`），释放 JS 闭包引用。 |
| 10. 会话销毁（`disposeSession`） | `RuntimeSessionEngine.dispose()` 清空宿主缓存映射并调用 `this.vm.dispose()` -> `releaseCurrentVmHandles()`，归零该会话的 VM/Context/Handle。 |
| 11. 资源回填错误 | `UPSERT_RESOURCE_SLOT` 或边界校验失败时，边界拒绝在进入 VM 前已拦截；进入 VM 后均受 `withHandleScope` 保护。 |

---

## 3. 纯 C `rt.dumpMemoryUsage()` 遥测（零 `systemContext` 泄漏）

在 `quickjs-emscripten-core` 中，如果通过跨上下文 JS 辅助函数采集堆内存，可能在内部触发 `systemContext` 或额外 `QuickJSHandle` 分配。因此 [quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) 在两处均严格使用纯 C 导出方法 `rt.dumpMemoryUsage()` 并经 `parseQuickJsMemoryDump()` 正则解析：

1. **运行期中断回调**：`setInterruptHandler()` 每 64 次轮询读取 `memoryUsedBytes`，不创建任何 `QuickJSHandle`；
2. **可观测性快照**：`measureMemoryBreakdown()` 提取 `quickjsVmHeapUsedBytes`（`max(usedBytes, allocBytes)`）、`quickjsVmMallocCount`、`quickjsVmObjectCount`、`quickjsVmAtomCount`、`quickjsVmStringCount`。

---

## 4. `DISPOSE_REALM` 环引用清理与释放顺序

销毁单个 VM 时，`releaseCurrentVmHandles()`（[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts)）按如下严格顺序执行：

```mermaid
flowchart LR
  Unlimit["1. clearActiveSliceMemoryQuota() + rt.setMemoryLimit(-1)"] --> Realm["2. DISPOSE_REALM (清理 Map/Proxy/Scope 闭包引用环)"]
  Realm --> Coord["3. reg.disposeHandle(coordinatorHandle)"]
  Coord --> RmInt["4. rt.removeInterruptHandler()"]
  RmInt --> Ctx["5. reg.disposeContext(ctx) (JS_FreeContext)"]
  Ctx --> Rt["6. reg.disposeRuntime(rt) (JS_FreeRuntime)"]
```

- 在调用 `DISPOSE_REALM` 前临时放宽内存上限（`setMemoryLimit(-1)`），防止 OOM 状态下无法分配 `action` 字符串句柄导致清理被跳过。
- 先断开 `scopes`、`compiledFragments`、`stateHandles`、`derivedSlots`、`resourceSlots`、`staticEventDispatchers`、`dynamicEventsByOwnerFrag` 等内部引用环，再释放 `coordinatorHandle`、`ctx`、`rt`，最大程度消除 QuickJS 引用计数循环残留。

> **代码审计如实记录（待修复小瑕疵）**：经逐行检查 [quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts) `DISPOSE_REALM` 分支，第 1861 行存在一条遗留语句 `draftIntents.length = 0;`，但 `draftIntents` 并未在该闭包内声明（草稿意图实际在宿主侧 `extractCommittedCommerceDraftIntents()` 提取）。因此该行会抛出 `ReferenceError` 并被外层 `catch (outerErr)` 捕获（随后被 `releaseCurrentVmHandles()` 的 `try/catch` 忽略），导致紧随其后的第 1862 行 `catalogById.clear()` 被跳过。由于紧接着会执行 `coordinatorHandle.dispose()`、`ctx.dispose()` 与 `rt.dispose()` 释放整块 Realm，当前**不会**造成跨会话泄漏或未释放句柄残留；但建议在后续维护中移除该无效语句（详见 [19-known-limitations.md](./19-known-limitations.md)）。

---

## 5. 可观测生命周期指标口径

`RuntimeLifecycleStats`（[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)）与 `WorkerObservabilitySnapshot` 实时暴露以下核心计数器：

| 指标字段 | 采集来源 | 泄漏/健康判定语义 |
| :--- | :--- | :--- |
| `liveVmCount` | `handleRegistry.snapshot()` | 每个活跃会话对应 `1`；全部会话 `dispose` 后应归 `0` |
| `liveContextCount` | `handleRegistry.snapshot()` | 与 `liveVmCount` 对齐；全部销毁后应归 `0` |
| `liveHandleCount` | `handleRegistry.snapshot()` | 每个活跃 VM 稳态下仅持 `1` 个持久 `coordinatorHandle`；销毁后应归 `0` |
| `disposedHandleCount` | `handleRegistry.snapshot()` | 单调递增，与 `totalAllocatedHandleCount - liveHandleCount` 相等 |
| `activeFragmentCount` | QuickJS `EXPORT_SNAPSHOT` | 活跃未退休已注册片段数（含内部绑定读取探针片段） |
| `activeEventCount` | QuickJS `EXPORT_SNAPSHOT` | `staticEventDispatchers.size` + 所有活跃动态渲染片段事件数 |
| `activeStateSlotCount` | QuickJS `EXPORT_SNAPSHOT` | `committedStateValues.size`（受 `INIT_ONCE` 保护，不因补丁重复增长） |
| `retiredFragmentCount` / `revokedEventCount` / `activeDerivedSlotCount` / `activeResourceSlotCount` | 宿主 + QuickJS 聚合 | 监控片段退休、事件撤销与槽位规模是否平稳 |
| `vmRebuildCount` / `transactionCommitCount` / `transactionRollbackCount` | `RuntimeSessionEngine` | 审计恢复频次与事务吞吐 |
