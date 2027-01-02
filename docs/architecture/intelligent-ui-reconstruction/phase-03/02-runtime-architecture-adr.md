# 02 · Phase 03 隔离 JavaScript Runtime 架构设计说明（ADR）

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **对应长期架构能力**：`IUI-ARCH-002`（模型自主编写受控交互程序，执行侧）、`IUI-ARCH-005`（客户端隔离 JavaScript Runtime），并支撑 `IUI-ARCH-014`（局部异常恢复与健康检查点回滚，根治历史 `F04` 僵尸 UI）。
- **事实与决策分层声明**：
  - `[OPENAI_PUBLIC_FACT]`：OpenAI 在 *How we built Intelligent UI* 中公开披露其系统由服务端编译器、安全隔离的客户端运行时与平台原生渲染器三层组成；模型输出结合 Markdown、类 JSX 组件与轻量 JavaScript；运行时在本地管理状态与用户交互且不因后续流式生成丢失用户已发生的交互。
  - `[ENGINEERING_INFERENCE]`：为防止流式增量补丁重置用户状态，状态槽必须具备幂等单次初始化语义；纯派生与渲染求值需施加运行期只读写屏障以兜底动态别名逃逸；多状态事件需原子事务提交并在异常/超时时回滚至最近健康状态。
  - `[PROJECT_DECISION]`：选用 `@jitl/quickjs-ng-wasmfile-release-sync@0.32.0` + `quickjs-emscripten-core@0.32.0`（内核 `QuickJS-NG v0.12.1`）、浏览器 `Dedicated Web Worker`、5 元组 `StateIdentity`、`iui-runtime-abi/1.0` 三参位置注入契约，以及 `16 MiB` VM 堆、`512 KiB` 调用栈、`150 ms` 单次时间片与 `< 15 ms` 普通事务故障恢复指标。

---

## 1. 历史 Baseline A 审计与资产处置结论

对历史 Baseline A（`e8d8f772`，`genui-engine/runtime/*`）的逐模块源码审计结论：

| 历史模块 | 处置方式 | 审计依据与 Phase 03 处理策略 |
| :--- | :---: | :--- |
| `protocol/identity.ts`（5 元组 `StateIdentity`） | **直接继承** | 已在 Phase 02 收敛至 `@campus-shopping/intelligent-ui-compiler` 的 `stateIdentity.ts`，本阶段 100% 继承 `isolateKeyOf` 碰撞免疫序列化。 |
| `runtime/eventQueue.ts`（因果屏障与队尾合并） | **重构吸收** | 保留连续事件（`continuous_coalesceable`）仅在未封存队尾合并、离散事件（`discrete_barrier`）及补丁到达立即封存屏障的核心状态机，升级为直接消费 `iui-patch/1.0` / `iui-program/1.0` 版本与显式事件回执。 |
| `runtime/quickjsSandbox.ts` | **废弃旧耦合，按新 ABI 重建** | 历史实现将 `EXECUTION_TIMEOUT` / `MEMORY_LIMIT_EXCEEDED` 直接写入永久 `disposedKeys` 墓碑（导致 `F04` 整卡永久失效），多处 `vm.newString` 缺失 `try/finally` 存在 OOM 句柄泄漏，且硬编码商城全局变量。本阶段按 `iui-runtime-abi/1.0` 全新实现严格句柄作用域与检查点自动恢复。 |
| `runtime/scheduler.ts` & `sandbox.worker.ts` | **按职责拆分重建** | 消除每次提交后二次 `exportCheckpoint` 跨线程往返（改为 Worker 内就地保留检查点并随提交增量镜像），在 Worker 可信 WASM 启动完成后物理封锁 `fetch`/`XMLHttpRequest`/`WebSocket`/`EventSource`/`indexedDB`/`Worker` 等宿主全局能力，并补齐外部宿主独立 Watchdog 强杀重建闭环。 |
| `runtime/eventBinding.ts`（正则源码切片重绑） | **明确废弃** | 历史实现依赖 `// blk-N` 注释正则抓取；Phase 03 直接消费 Phase 02 强类型 `EventFunctionDescriptor`、`ProgramFragment.codeHash` 与动态虚拟树 `ScopedEventId`。 |

---

## 2. 核心分层与模块职责边界

包路径：`packages/intelligent-ui-runtime`（`@campus-shopping/intelligent-ui-runtime`，纯 TypeScript ES2022 模块，**零 DOM、零 Vue、零 React、零原始文本解析器依赖**）。

```mermaid
flowchart LR
  subgraph HostThread["Browser Main Thread (Runtime Host)"]
    HostClient["BrowserRuntimeHost<br/>(Session & Worker Lifecycle)"]
    Watchdog["Independent Host Watchdog<br/>(Hard Kill & Disaster Restore)"]
    ProtocolGuard["Boundary Schema & Size Validator"]
    HostBridge["Controlled Host Bridge Proxy<br/>(Catalog Snapshot / Resource Prefetch / Draft Intent)"]
    HostClient --> Watchdog
    HostClient --> ProtocolGuard
    HostClient --> HostBridge
  end

  subgraph WorkerThread["Dedicated Web Worker (Post-Boot Self-Locked Globals)"]
    CausalQueue["SessionCausalQueue<br/>(Patch Stream + Coalesce/Barrier Events)"]
    ProgLoader["IncrementalProgramLoader<br/>(Idempotent Fragment & Dependency Gate)"]
    AbiBridge["RuntimeAbiBridge (iui-runtime-abi/1.0)<br/>Positional (rt, docScope, blockScope)"]
    ReactiveTx["Transactional State & Topological Derived Engine<br/>+ Recursive Subgraph Read-Only Barrier"]
    Validator["RuntimeProp & Output Depth/Size Validator"]
    Checkpoint["HealthyRuntimeCheckpoint & <15ms Rollback/Rebuild"]
    HandleScope["HandleTracker & Deterministic try/finally Disposal"]
    QjsWasm["QuickJS-NG v0.12.1 WASM VM<br/>(<=16MiB Heap / <=512KiB Stack / <=150ms Slice)"]
    CausalQueue --> ProgLoader --> AbiBridge --> QjsWasm
    ReactiveTx <--> QjsWasm
    ReactiveTx --> Validator --> Checkpoint
    HandleScope --- QjsWasm
  end

  HostClient <-->|"Structured Clone RPC / MessagePort"| CausalQueue
```

### 模块目录映射

- `src/protocol/`：Host <-> Worker 结构化协议消息、版本常量、平台无关 `SafeRuntimeEvaluationOutput`（Phase 04 Reconciler 输入契约）。
- `src/diagnostics/`：12 类结构化错误码（`IUI-RT-*`）、`SourceMapping` 源码区间回映（含 `openingTagSpan` 保留）与敏感路径/堆栈脱敏器。
- `src/limits/`：VM 级配额（`16 MiB` / `512 KiB` / `150 ms`）、独立 Watchdog 阈值及跨边界对象深度/数组长度/字符串字节数限制器。
- `src/sandbox/`：QuickJS-NG WASM 加载器、引擎身份自证探针、Worker 全局能力自锁器（`workerSelfLock.ts`）、确定性句柄追踪器（`handleTracker.ts`）。
- `src/abi/`：权威 `iui-runtime-abi/1.0` 15 项接口注入与版本/参数/上下文运行期契约执行器。
- `src/program/`：`BlockPatchEnvelope.programDelta` 与 `ProgramManifest` 增量片段加载器、幂等/冲突检测、依赖就绪门控（`requiredScopeIds` / `requiredFragmentIds` / `readyWhenFragmentIds`）与 `retireFragmentIds` 撤销器。
- `src/state/` & `src/reactive/`：5 元组 `StateIdentity` 隔离槽位、`INIT_ONCE_PRESERVE_USER_STATE` 单次初始化、递归子图代理只读写屏障（`PURE_DERIVED` / `PURE_RENDER` / `PURE_PROP`）与拓扑序局部 `Derived` 重算器。
- `src/transactions/` & `src/events/`：`createEventTransaction`、`batch` 嵌套可重入事务、写集暂存与原子回滚、`continuous_coalesceable` / `discrete_barrier` 因果队列。
- `src/resources/` & `src/bridge/`：`bindResourceSlot`、`BIND_RESOURCE_TARGET` / `UNBIND_RESOURCE_TARGET`、单调 `resourceVersion` 乱序保护、只读深度冻结 `catalog` 快照与待确认 `commerce_draft_intent` 草稿收集。
- `src/validation/` & `src/evaluation/`：`runtimeValidations` 动态属性校验（有限数值、枚举、`min <= max`、最大深度 `<= 18`）与平台无关虚拟节点树求值输出。
- `src/recovery/`：`HealthyRuntimeCheckpoint` 结构共享快照、`< 15 ms` 事务异常回滚、污染 VM 原地重建及 Worker 强杀灾难恢复。
- `src/worker/` & `src/session/`：Dedicated Web Worker 入口与浏览器主线程 `BrowserRuntimeHost` 客户端（同时提供共享同一核心引擎的受控 Worker 线程适配器供单元级故障注入，浏览器验收强制走真实 Chromium `Worker` + `.wasm`）。

---

## 3. 关键安全与正确性不变量

1. **零宿主直接执行**：主线程与 Worker 宿主 V8 Realm 对模型代码的 `eval` / `new Function` / 动态 `import` 调用次数严格等于 `0`；全部四类 `ProgramFragment` 仅在 QuickJS-NG WASM 字节码解释器内编译求值。
2. **位置注入与符号卫生兼容**：Wrapper 严格按位置 `(0: runtime_bridge, 1: doc_scope, 2: block_scope)` 调用，天然兼容 `__rt$iui0` 等服务端卫生重命名。
3. **深层嵌套只读写屏障与写集隔离**：响应式对象与数组子图在沙箱内通过递归代理按路径追踪——纯求值期对任意嵌套层级的属性赋值或数组原地方法（`push`/`splice`/`sort` 等）立即抛出 `IUI-RT-BARRIER-006`；事件事务期采用路径级 Copy-on-Write 暂存，中途异常或校验失败时 `O(1)` 丢弃暂存写集，已提交状态零半更新残留。
4. **健康检查点零重复副作用恢复**：检查点仅保存已提交纯 JSON 状态快照、资源版本与已验证不可变片段表（绝不保存 QuickJS 内部句柄）。VM 重建或 Worker 灾难恢复时先预填已提交状态槽再重注册 `scope_logic`，`ensureStateSlot` 因槽位已存在而 100% 跳过 `initThunk`，且绝不重放历史已提交事件。
