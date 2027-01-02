# 22 · Phase 03 独立审查 R2 闭环技术报告（P1-03 捕获参数事务回滚 & P1-04 检查点函数行为恢复）

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime (QuickJS-NG WASM)` · **R2 Closure Transaction & Behavioral Recovery**
- **审查基准提交**：`58e8508769ccd38c813e2ce7bf52e784feb6a369`
- **关联文档**：[00-executive-summary.md](./00-executive-summary.md)、[06-javascript-subset.md](../phase-01/06-javascript-subset.md)、[07-state-scope-and-events.md](../phase-01/07-state-scope-and-events.md)、[07-state-and-reactivity.md](./07-state-and-reactivity.md)、[08-event-transactions.md](./08-event-transactions.md)、[13-checkpoint-and-recovery.md](./13-checkpoint-and-recovery.md)、[17-performance-report.md](./17-performance-report.md)、[18-phase-04-reconciler-contract.md](./18-phase-04-reconciler-contract.md)、[19-known-limitations.md](./19-known-limitations.md)、[20-validation-report.md](./20-validation-report.md)、[21-independent-review-r1-closure.md](./21-independent-review-r1-closure.md)
- **前置失败证据永久留存**：R1 修复前证据 [r1-pre-fix-reproduction-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r1-pre-fix-reproduction-report.json) 与 R2 修复前证据 [r2-pre-fix-reproduction-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r2-pre-fix-reproduction-report.json) 均永久保留于仓库。

---

## 0. 认知归因分层声明

- **`[OPENAI_PUBLIC_FACT]`**：OpenAI 在 *How we built Intelligent UI* 中公开说明：模型自由编写 Markdown、JSX 与受控 JavaScript 交互逻辑；服务端增量编译；客户端在隔离运行时内维护状态并执行程序，避免局部错误导致整张 UI 永久损坏，且用户已有交互状态不因流式生成而丢失。
- **`[ENGINEERING_INFERENCE]`**：当模型采用通用 JavaScript 高阶工厂函数（如 `function make(n) { return (d) => (n += d); }` 或 `make({ n: 0 })`）组织算法时，函数形参及其捕获环境与顶层 `let`/`const` 具有同等跨事件可见性：
  1. 若事务回滚仅覆盖顶层 `let` 与顶层对象字面量，遗漏被内层闭包捕获的函数参数（`P1-03`），失败事件对捕获形参或传入对象的修改将跨事务残留；
  2. 若健康检查点将闭包函数标记为不可序列化占位符 `{ __iuiOpaqueSkip: true }` 而不重建可调用闭包及其捕获单元格绑定（`P1-04`），Worker 强制重启后调用工厂返回函数必将触发 `not a function`。
- **`[PROJECT_DECISION]`**：本仓库在不改动 Phase 02 生产编译器与正式商城代码的前提下，在 ES2022 片段加载层（[closureCellInstrumenter.ts](../../../../packages/intelligent-ui-runtime/src/abi/closureCellInstrumenter.ts) + [quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)）实施**统一捕获词法单元格下沉（Unified Captured Lexical Cell Lowering）**与**基于可信 `ProgramFragment` 构建器注册表的闭包转换恢复（Closure Conversion Behavioral Recovery）**，并在 `RESTORE_CHECKPOINT` 完成前执行 `VERIFY_RESTORED_BEHAVIOR` 硬性自检。

---

## 1. 外部审查两项新阻塞问题（P1-03 / P1-04）修改前真实失败复现

在修改任何运行时源码前，已在冻结基准 `58e8508769ccd38c813e2ce7bf52e784feb6a369` 上通过 [reproduce_r2_baseline.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/reproduce_r2_baseline.mjs) 经真实 Phase 02 编译器、QuickJS-NG `0.12.1` WASM 与真实 Chromium Dedicated Web Worker 原样复现，结果保存于 [r2-pre-fix-reproduction-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r2-pre-fix-reproduction-report.json)（`2027-01-02T09:26:30.310Z`）：

### 1.1 `P1-03` 捕获函数参数在失败事务后残留修改（双变体 × 双环境 100% 复现）

| 复现变体 | 真实执行环境 | 对照组直接点 `good` | 实验组 `bad` 状态与即时 `count` | 实验组随后点 `good`（修复前） | 正确预期 |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **变体 1：`make(0)`（捕获数字形参 `n`）** | `Node + QuickJS-NG 0.12.1 WASM` | `1` | `ROLLED_BACK` (`count = 0`) | **`2`（泄漏）** | **`1`** |
| **变体 1：`make(0)`（捕获数字形参 `n`）** | `Chromium 148.0.7778.96 + Dedicated Worker + QuickJS-NG WASM` | `1` | `ROLLED_BACK` (`count = 0`) | **`2`（泄漏）** | **`1`** |
| **变体 2：`make({ n: 0 })`（捕获对象形参 `box`）** | `Node + QuickJS-NG 0.12.1 WASM` | `1` | `ROLLED_BACK` (`count = 0`) | **`2`（泄漏）** | **`1`** |
| **变体 2：`make({ n: 0 })`（捕获对象形参 `box`）** | `Chromium 148.0.7778.96 + Dedicated Worker + QuickJS-NG WASM` | `1` | `ROLLED_BACK` (`count = 0`) | **`2`（泄漏）** | **`1`** |

- **根因定位**：
  1. R1 的 `assignCellsInScope` 仅对 `b.kind === 'let'` 分配事务单元格，函数形参（`b.kind === 'param'`）虽被标记 `capturedByInnerFunction = true` 却未下沉为单元格，导致 `n += incr` 直接改写原生 JS 闭包帧；
  2. 在 `const fn = make({ n: 0 })` 中，`wrapScope` 包裹的是 `make(...)` 的**返回值**（函数 `fn`），而调用实参 `{ n: 0 }` 在进入 `make(box)` 时未被编码进 `committedClosureObjects`，因此 `box.n += incr` 绕过了 CoW 对象事务堆。

### 1.2 `P1-04` Worker 检查点恢复后工厂返回闭包退化为 `not a function`（双环境 100% 复现）

| 步骤 | `Node OS Worker + QuickJS-NG WASM`（修复前） | `Chromium 148.0.7778.96 + Dedicated Worker + QuickJS-NG WASM`（修复前） |
| :--- | :--- | :--- |
| Step 3：执行 `increase()` (`fn(1)`) | `count = 1` (`COMMITTED`) | `count = 1` (`COMMITTED`) |
| Step 4：执行 `show()` (`fn(0) + 1`) | `count = 2` (`COMMITTED`) | `count = 2` (`COMMITTED`) |
| Step 5：Watchdog 强杀并重建 Worker | `restoredSessionIds = ["p104_node"]` | `restoredSessionIds = ["chr_p104"]` (`63.4 ms`) |
| Step 6：重启后再次执行 `show()` | **`status = ROLLED_BACK`**，诊断 **`[IUI-RT-EXEC-004] not a function`** | **`status = ROLLED_BACK`**，诊断 **`[IUI-RT-EXEC-004] not a function`** |

- **根因定位**：R1 在 `EXPORT_SNAPSHOT` 中将函数类型的作用域根值 `fn` 序列化为 `{ __iuiOpaqueSkip: true }`，且未导出非根部工厂内部捕获单元格；新 Worker 执行 `SEED_CHECKPOINT_STATE` 后，`scopeRootBindings.get("block:ui-1::const::fn")` 存的是普通对象 `{ __iuiOpaqueSkip: true }`，`wrapScope` 直接返回该占位对象，导致 `fn(0)` 抛出 `TypeError: not a function`。

---

## 2. 闭包持久状态八项显式语义规范与 Phase 01 语言边界

### 2.1 八项运行时状态与闭包语义定义（Section 3 要求）

| 序号 | 语义维度 | 权威运行时规则（`[PROJECT_DECISION]`） |
| :-: | :--- | :--- |
| **1** | **事件内临时变量** | 在单次事件或纯计算调用栈帧内声明、且**未被任何内层闭包跨作用域捕获**的局部变量（`const`/`let`/未捕获形参），保持 100% 原生 QuickJS 栈帧执行，调用结束自然释放，零代理与零检查点开销。 |
| **2** | **跨事件持久存在的值** | `state()` 响应式槽位、`scope_logic` 顶层 `const`/`let` 绑定，以及从作用域根（`scopeRootBindings`、`scopeCell`、导出符号表 `scopes`、活跃静态/动态事件处理器、`derived` thunk）传递可达的一切普通对象、数组、捕获词法单元格与闭包函数实例。 |
| **3** | **多闭包共同引用** | 多个闭包共同捕获同一外层词法绑定（如 `makePair(n)` 的 `up`/`down` 共享同一 `cellId`）或共同持有同一普通对象（`const shared = { n: 0 }; f1 = bind(shared); f2 = bind(shared)` 共享同一 `objId`）时，在正常执行、事务内暂存读、失败回滚与 Worker 跨进程检查点恢复后均严格保持引用共享同一性。 |
| **4** | **可被重新赋值的绑定** | 顶层 `let`（`scopeCell`）、被内层闭包捕获的局部 `let`（`localCell(..., false)`）、被内层闭包捕获的全部函数形参（`paramCell(...)`，含标识符形参、默认参数、对象/数组解构形参、剩余参数 `...rest`）及被捕获 `catch` 变量均允许在 `INITIALIZATION` 或活跃 `EVENT_HANDLER` 事务内重新赋值，并在 `ROLLED_BACK` 时原子还原；`const` 捕获单元格标记 `isConst = true`，重赋值抛 `TypeError`。 |
| **5** | **对象内部可变操作** | 任何进入持久作用域或被捕获形参/单元格引用的普通对象与普通数组（含任意深度嵌套属性写入、`delete`、数组长度截断与 `push`/`pop`/`shift`/`unshift`/`splice`/`sort`/`reverse`/`fill`/`copyWithin`）均由 `committedClosureObjects` 按 `objId` 执行浅层结构共享 CoW 暂存。 |
| **6** | **依赖可变捕获环境的函数** | 每个内层函数通过静态词法传递捕获分析得到有序非根单元格向量 `[c_0, ..., c_k]`，绑定唯一定义标识 `fnDefId` 与实例标识 `fnInstId`；函数执行期通过单元格句柄 `.v` 读写受控事务状态。 |
| **7** | **进入健康检查点的值** | `EXPORT_SNAPSHOT` 先执行 `gcUnreachableClosureHeap()` 从根集合做可达性标记清扫（回收已结束事件产生的不可达临时闭包/单元格），随后将 `committedStateValues`、全部可达 `committedClosureObjects`、全部可达 `cells`（含顶层与工厂局部捕获单元格）及纯 JSON 闭包描述符 `{ __iuiClosureFn: fnDefId, fnInstId, cellIds }` 写入 `HealthyRuntimeCheckpoint`（零 QuickJS C 句柄、零可执行源码字符串）。 |
| **8** | **从可信程序定义重建的值** | 新 Worker / 新 QuickJS VM 重建时，先由可信已验签 `ProgramFragment.code` 编译并在片段序言 `__iuiRegAll()` 中向 `closureBuilders` 注册原生 QuickJS 函数构建器，再由 `materializeClosureFnMarker` 将检查点中的 `(fnDefId, fnInstId, cellIds)` 绑定回已恢复的 `ClosureCellHandle` 实例，**既不重跑初始化工厂（避免清零已提交闭包状态），也不重放历史用户事件**。 |

### 2.2 冻结 Phase 01 语言边界对照说明（Section 4 要求）

严格遵循冻结规范 [06-javascript-subset.md](../phase-01/06-javascript-subset.md)，**不默默扩大或缩小语言支持范围**：
- **完整支持并纳入 R2 覆盖的语法**：`const` / `let`、函数声明与箭头函数、数字/字符串/布尔/对象/数组形参、默认参数（含前序参数引用 `b = a + 1`）、对象解构形参（含缩写 `{ a }`、重命名 `{ a: x }`、嵌套与默认值 `{ a = 1 }`）、数组解构形参、剩余参数 `...rest`、多层嵌套高阶工厂、多方法返回对象、`for` / `for...of` 循环每轮独立词法捕获绑定、高阶数组回调（`map`/`filter`/`reduce`/`forEach`/`sort`）及动态 JSX 事件闭包。
- **冻结规范明确禁止的语法（维持编译期/沙箱期拒绝，不暗中放开）**：`var`（`IUI-E401`，运行时插桩器仅做防御性兼容，语言层继续由编译器拒绝）、`class` / `with` / `debugger`（`IUI-E401`）、`async` / `await` / `Promise` / `function*` / `yield`（`IUI-E401`/`IUI-E402`，保证事件事务同步确定性可回滚）、`import` / `export` / 动态 `import()`（`IUI-E401`）、`eval` / `Function`（`IUI-E402`）以及原型链反射篡改 API（`IUI-E403`）。

---

## 3. 函数参数、捕获变量与持久对象之间的统一处理关系

```mermaid
flowchart LR
  Param["捕获形参 (n / box / {a=1} / [x] / ...rest)"] -->|"序言重命名 __iuiArg -> paramCell()"| Cell["统一词法单元格 (ClosureCellHandle .v)"]
  LocalLet["捕获局部 let / const / 循环迭代绑定"] -->|"localCell(val, isConst)"| Cell
  ScopeLet["顶层 let"] -->|"scopeCell(key, initThunk)"| Cell
  ScopeConst["顶层 const"] -->|"惰性 wrapScope(key, initThunk)"| Root["scopeRootBindings"]
  Cell -->|"若值为普通对象/数组"| Heap["CoW 对象图堆 (committedClosureObjects #objId)"]
  Root -->|"若值为普通对象/数组"| Heap
  RawAlias["同一原始对象经非捕获辅助函数传递"] -->|"rawObjectToClosureObjId WeakMap"| Heap
  Cell -->|"若值为受控函数"| FnDesc["闭包描述符 (__iuiClosureFn, fnInstId, cellIds[])"]
  Root -->|"若值为受控函数"| FnDesc
```

1. **形参解构与默认值零语义偏移**：[closureCellInstrumenter.ts](../../../../packages/intelligent-ui-runtime/src/abi/closureCellInstrumenter.ts) 将被捕获形参在形参列表中重命名为 `__iuiArg$name$k`（处理 `{ a }` -> `{ a: __iuiArg$a$0 }` 与 `{ a = 5 }` -> `{ a: __iuiArg$a$0 = 5 }`，并在同一形参列表后续默认值表达式中引用 `__iuiArg$a$0`），在函数体首句注入 `const __iuiCell$a$0 = __iuiTx.paramCell(__iuiArg$a$0);`（简写箭头函数体自动包裹为 `{ const ...; return (expr); }`），完整保留 `fn.length` 与左到右默认参数求值顺序。
2. **原始对象跨辅助函数共享同一性**：`encodeClosureValue` 维护 `rawObjectToClosureObjId`（`WeakMap`），即使普通对象先在未直接捕获它的中间辅助函数中创建再多次传给不同工厂 `makeBox(shared)`，两次 `paramCell` 也会命中同一 `#objId`，杜绝引用分裂。

---

## 4. 两阶段事务回滚与区域纪元只读屏障设计（P1-03 闭环）

1. **事件事务暂存（`STAGE_EVENT_TX`）**：任何对 `ClosureCellHandle.v` 的赋值（含 `n += incr`）写入 `activeTx.stagedClosureCells`；任何对 `ClosureProxy(#objId)` 的属性/数组原地修改浅拷贝暂存至 `activeTx.stagedClosureObjects`；事件中新建的对象与单元格登记于 `activeTx.newClosureObjIds` / `activeTx.newClosureCellIds`。
2. **全路径原子回滚（`ABORT_STAGED_TX`）**：无论是普通抛错（`IUI-RT-EXEC-004`）、`150 ms` QuickJS CPU 时间片硬中断（`IUI-RT-CPU-008`）、动态属性校验失败（`IUI-RT-VAL-005`）还是派生异常，统一调用 `ABORT_STAGED_TX` 丢弃全部暂存表并清理当次事务新建 ID，回滚耗时保持 `< 0.5 ms`，且 `draftIntents` 严格置空 `[]`。
3. **纯求值上下文持久副作用拦截（`PURE_DERIVED` / `PURE_RENDER` / `PURE_PROP`）**：当 `derived(() => fn(1))` 或渲染/属性表达式调用会修改持久捕获形参的闭包时，因目标单元格/对象的 `createdToken` 不等于当前纯求值栈顶 `token`，立即抛出 `IUI-RT-BARRIER-006` 并保持原捕获值不变。

---

## 5. Worker 检查点行为恢复设计与八阶段耗时拆解（P1-04 闭环）

```mermaid
sequenceDiagram
  participant Host as "BrowserRuntimeHost"
  participant W2 as "New Dedicated Worker (Fresh QuickJS-NG WASM)"
  participant Coord as "In-Sandbox ABI Coordinator"

  Host->>W2: "1. Spawn Worker + 2. INIT_WORKER (Load 528,551B WASM & Self-Lock)"
  Host->>W2: "RESTORE_CHECKPOINT (5-Tuple StateIdentity Guard)"
  W2->>Coord: "3. SEED_CHECKPOINT_STATE (State Slots + Closure Objects + All Captured Cells + __iuiClosureFn Descriptors)"
  W2->>Coord: "4. Compile Active ProgramFragments"
  W2->>Coord: "5. EXEC_SCOPE_LOGIC (__iuiRegAll registers native builders; wrapScope/scopeCell skip initThunk & materialize live closures)"
  W2->>Coord: "6. BIND_STATIC_EVENT + EVAL_RENDER (Rebind static & dynamic events)"
  W2->>Coord: "7. VERIFY_RESTORED_BEHAVIOR (Verify zero __iuiOpaqueSkip, all closures callable, all cells/refs/events/deps ready)"
  W2-->>Host: "EVALUATION_RESULT + CheckpointSessionRestoreMetrics"
  Host->>W2: "8. First Post-Recovery Healthy Interaction -> COMMITTED"
```

- **恢复完成前硬性自检（`VERIFY_RESTORED_BEHAVIOR`）**：在 `restoreFromCheckpointNow` 返回成功前，遍历全部 `scopeRootBindings`、`committedClosureCells`、`committedClosureObjects` 与 `scopes`，强制校验：(1) 不存在任何 `{ __iuiOpaqueSkip: true }` 残留；(2) 所有 `{ __iuiClosureFn }` 构建器已注册、捕获 `cellIds` 全部存在且实例化结果 `typeof fn === "function"`；(3) 所有应就绪的静态与动态事件均已绑定可调用 `handlerFn`；(4) 所有已就绪片段的依赖均满足。任一检查未通过立即拒绝恢复并返回结构化诊断。

---

## 6. 函数恢复、多实例隔离与共享引用恢复实证

详见 [run_r2_capture_and_recovery_suite.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_r2_capture_and_recovery_suite.mjs) 产出的 [r2-capture-and-recovery-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r2-capture-and-recovery-report.json)：

1. **外部审查 `P1-03` 双变体修复实证（Node + Chromium Worker）**：
   - `make(0)`：对照组 `good = 1`；实验组 `bad`（`ROLLED_BACK`, `count = 0`）后执行 `good` -> **`count = 1`**。
   - `make({ n: 0 })`：对照组 `good = 1`；实验组 `bad`（`ROLLED_BACK`, `count = 0`）后执行 `good` -> **`count = 1`**。
2. **外部审查 `P1-04` 8 步恢复实证（Node OS Worker + Chromium Dedicated Worker）**：
   - Step 3 `increase` -> `count = 1`；Step 4 `show` -> `count = 2`；Step 5 Watchdog 强制终止并重建 Worker；Step 6 `show` -> **`COMMITTED`, `count = 2`**（零 `not a function`）；Step 7 `increase` -> **`COMMITTED`, `count = 2`**（内部 `n` 从 `1` 增至 `2`）；Step 8 `show` -> **`COMMITTED`, `count = 3`**。
3. **多实例隔离与共享对象引用保持**：
   - 同一工厂不同实例 `c1 = make(0)`、`c2 = make(50)` 在 Worker 强制重启后各自独立维护已提交捕获计数，互不合并；
   - 多闭包共享同一对象 `shared = { v: 0 }`、`f1 = bind(shared)`、`f2 = bind(shared)` 在 Worker 强制重启后，`f1` 的写入对 `f2` 即时可见，保持单一共享对象拓扑。

---

## 7. 新增 30 项捕获绑定测试与 15 项真实 Chromium Worker 恢复差分用例

全部测试源码见 [run_r2_capture_and_recovery_suite.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_r2_capture_and_recovery_suite.mjs)，实测原始报告见 [r2-capture-and-recovery-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r2-capture-and-recovery-report.json)（`51 / 51` 内联程序均由真实 Phase 02 `createCompilerSession` 零诊断增量编译并通过 `verifyProgramManifestAbi`，Chromium 全程 `pageerror = 0`、`consoleError = 0`）。

### 7.1 30 项捕获绑定系统性对照行为测试（`P103-01` .. `P103-30`：Path A 健康对照 vs Path B 插入失败事务）

每项测试均在完成后完整比对 `committedStateSnapshot`、`derivedSnapshot`、归一化 `evaluatedNodes`（含动态属性与动态子树）、后续健康事件回执以及 `<CommerceIntentBar>` `draftIntents`：

| 编号 | 覆盖捕获绑定与故障组合场景 | 对比维度（Path A vs Path B） | 实测结论 |
| :---: | :--- | :--- | :---: |
| `P103-01` | 捕获数字参数（`function make(n)`）+ 抛错回滚 | 状态 / Derived / 子树 / 后续事件 | **PASS (`A === B`)** |
| `P103-02` | 捕获字符串参数（`function make(prefix)`）+ 抛错回滚 | 状态 / Derived / 子树 / 后续事件 | **PASS (`A === B`)** |
| `P103-03` | 捕获布尔参数（`function make(flag)`）+ 抛错回滚 | 状态 / Derived / 子树 / 后续事件 | **PASS (`A === B`)** |
| `P103-04` | 捕获普通对象参数（`function make(box)`）+ 抛错回滚 | 状态 / 对象字段 / 子树 / 后续事件 | **PASS (`A === B`)** |
| `P103-05` | 捕获数组参数（`function make(arr)`，`push`/`splice`）+ 抛错回滚 | 状态 / 数组长度与元素 / 后续事件 | **PASS (`A === B`)** |
| `P103-06` | 捕获深层嵌套对象参数（`cfg.l1.l2.l3 += d`）+ 抛错回滚 | 深层对象字段 / 状态 / 后续事件 | **PASS (`A === B`)** |
| `P103-07` | 捕获多个函数参数（`function make(a, b, c)`）+ 抛错回滚 | 多参数联动状态 / 后续事件 | **PASS (`A === B`)** |
| `P103-08` | 默认参数（`function make(a = 10, b = { k: 2 }, c = BASE_A + 5)`）+ 抛错回滚 | 默认标量与默认对象字段 / 后续事件 | **PASS (`A === B`)** |
| `P103-09` | 对象解构参数（`function make({ base, meta: { step = 3 } })`）+ 抛错回滚 | 解构绑定与默认值 / 后续事件 | **PASS (`A === B`)** |
| `P103-10` | 数组解构参数（`function make([head, second = 4, [inner]])`）+ 抛错回滚 | 嵌套数组解构绑定 / 后续事件 | **PASS (`A === B`)** |
| `P103-11` | 剩余参数（`function make(first, ...rest)`，修改 `rest` 数组）+ 抛错回滚 | `...rest` 数组快照 / 后续事件 | **PASS (`A === B`)** |
| `P103-12` | 事件内部辅助函数返回临时闭包并与持久闭包交互后抛错 | 临时计算与持久闭包隔离 | **PASS (`A === B`)** |
| `P103-13` | 工厂函数返回单闭包计数器（`makeCounter(5)`）+ 抛错回滚 | 工厂捕获计数 / 后续事件 | **PASS (`A === B`)** |
| `P103-14` | 工厂函数返回含多方法的对象（`{ inc, dec, addObj, summary }`）+ 抛错回滚 | 共享词法环境多方法一致性 | **PASS (`A === B`)** |
| `P103-15` | 多个独立闭包共享同一计数变量（`up` / `down` / `peek`）+ 抛错回滚 | 共享标量单元格回滚一致性 | **PASS (`A === B`)** |
| `P103-16` | 多个闭包共享同一普通对象（`f1 = bind(shared); f2 = bind(shared)`）+ 抛错回滚 | 共享对象引用别名一致性 | **PASS (`A === B`)** |
| `P103-17` | 同一工厂创建的不同实例相互隔离（`a = make(0); b = make(100)`）+ 单侧抛错 | 实例间零串改 / 后续事件 | **PASS (`A === B`)** |
| `P103-18` | 三层嵌套闭包（`makeL1(a) -> makeL2(b) -> (c) => ...`）修改多层参数后抛错 | 跨层自由单元格原子回滚 | **PASS (`A === B`)** |
| `P103-19` | 闭包内捕获变量整体重新赋值（`cur = nextObj`）后抛错 | 引用重绑定回滚一致性 | **PASS (`A === B`)** |
| `P103-20` | 高阶数组回调（`forEach` / `map`）修改上层工厂捕获参数后抛错 | 回调闭包写入原子回滚 | **PASS (`A === B`)** |
| `P103-21` | 闭包内部调用另一个持久闭包（`c2` 调用 `c1`）修改状态后抛错 | 跨闭包调用链整体回滚 | **PASS (`A === B`)** |
| `P103-22` | 动态 JSX 渲染辅助函数参数被事件闭包捕获（`(label, box) => <Row ...>`） | 动态子树属性与事件闭包回滚 | **PASS (`A === B`)** |
| `P103-23` | `.map((row, idx) => (<Row ...>))` 列表项事件闭包修改捕获参数与计数后抛错 | 列表项动态事件与子树一致性 | **PASS (`A === B`)** |
| `P103-24` | 连续 3 笔成功提交事务后第 4 笔修改捕获参数并抛错 | 前 3 笔历史保留、仅第 4 笔回滚 | **PASS (`A === B`)** |
| `P103-25` | 修改捕获参数后触发 `150 ms` CPU 死循环超时（`IUI-RT-CPU-008`） | CPU 硬中断后参数回滚（`< 15 ms`） | **PASS (`A === B`)** |
| `P103-26` | 修改捕获参数后触发 `<Slider min={50} max={maxState.value} />` 动态属性非法（`IUI-RT-VAL-005`） | 提交期属性校验失败全量回滚 | **PASS (`A === B`)** |
| `P103-27` | 修改捕获参数 + `<CommerceIntentBar>` 草稿意图变更后抛错 | 回滚回执 `draftIntents === []`，后续提交一致 | **PASS (`A === B`)** |
| `P103-28` | `PURE_DERIVED` / `PURE_RENDER` / `PURE_PROP` 三类纯求值上下文写入捕获参数 | `IUI-RT-BARRIER-006` 拦截，零持久污染 | **PASS (`3/3` 子项)** |
| `P103-29` | 连续两次失败事务（抛错 + 动态属性校验失败）后继续多步健康交互 | 双重回滚零累积残留 | **PASS (`A === B`)** |
| `P103-30` | 同程序同名变量双会话（`sess_1`, `sess_2`）并行交错提交与回滚 | 跨会话词法单元格零串扰 | **PASS (`A === B`)** |

### 7.2 15 项真实 Chromium Dedicated Web Worker 行为恢复差分测试（`P104-01` .. `P104-15`）

每项测试均在真实 `Chromium 148.0.7778.96` 中并行驱动两份相同会话实例（`Instance A` 无重启 vs `Instance B` 调用 `simulateWedgedWorkerAndRecover(1000)` 真实强杀并重建 Dedicated Web Worker），随后输入完全相同的用户事件序列：

| 编号 | 恢复差分场景 | 重建总耗时 (ms) | 状态槽数 | 可调用函数绑定数 | 事件绑定数 | 失败原因 | 恢复后首笔健康操作 | 差分结论 (`A === B`) |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `P104-01` | 工厂计数器 `make(0)` 重启后继续递增与读取 | `88.8` | `1` | `6` | `4` | `null` | `COMMITTED` | **PASS** |
| `P104-02` | 对象参数工厂 `make({ n: 0, tag: "init" })` + `<CommerceIntentBar>` 零重复草稿 | `73.6` | `2` | `5` | `3` | `null` | `COMMITTED` | **PASS** |
| `P104-03` | 数组参数工厂 `make(["a", "b"])` 重启后继续推入与汇总 | `59.2` | `1` | `6` | `4` | `null` | `COMMITTED` | **PASS** |
| `P104-04` | 返回多方法对象 `{ inc, dec, reset, peek }` 的工厂恢复 | `261.5` | `1` | `10` | `5` | `null` | `COMMITTED` | **PASS** |
| `P104-05` | 同一工厂多实例 `c1 = make(0)`、`c2 = make(50)` 恢复后保持实例隔离 | `249.7` | `1` | `5` | `2` | `null` | `COMMITTED` | **PASS** |
| `P104-06` | 多闭包 `f1`、`f2` 共享同一普通对象恢复后保持引用别名互通 | `251.1` | `2` | `5` | `2` | `null` | `COMMITTED` | **PASS** |
| `P104-07` | 多层嵌套闭包 `makeOuter(2)(3)` 全层级捕获状态恢复 | `283.5` | `1` | `6` | `4` | `null` | `COMMITTED` | **PASS** |
| `P104-08` | 动态 `.map()` 列表事件（新增项 -> Worker 重启 -> 点击动态项与删除） | `297.1` | `2` | `6` | `5` | `null` | `COMMITTED` | **PASS** |
| `P104-09` | 工厂闭包内维护 `past`/`future` 撤销重做历史栈跨重启交互 | `281.8` | `1` | `10` | `5` | `null` | `COMMITTED` | **PASS** |
| `P104-10` | 已提交操作后发生抛错事务（`ROLLED_BACK`），随即强制重启 Worker 并继续交互 | `274.4` | `1` | `6` | `4` | `null` | `COMMITTED` | **PASS** |
| `P104-11` | 同一会话连续强制重启 Worker 3 次（每次重启后真实执行闭包交互） | `282.8` | `1` | `6` | `4` | `null` | `COMMITTED` | **PASS** |
| `P104-12` | 同一 Host 上双并发会话（`sess_alpha`, `sess_beta`）交错操作后单次重启双恢复 | `357.1` | `2` | `10` | `6` | `null` | `COMMITTED` | **PASS** |
| `P104-13` | 带副作用计数的工厂初始化器在改至 `7` 后重启，严禁重跑 `init` 清零状态 | `275.1` | `1` | `6` | `4` | `null` | `COMMITTED` | **PASS** |
| `P104-14` | 流式半途强杀重启 Worker 后继续投递新增 `<Card>` 的 `BlockPatchEnvelope` | `270.2` | `1` | `3` | `1` | `null` | `COMMITTED` | **PASS** |
| `P104-15` | `EOF_NORMAL` + 就绪 `ResourceView` 后强杀重启 Worker，资源与闭包同步保留 | `275.8` | `2` | `4` | `2` | `null` | `COMMITTED` | **PASS** |

---

## 8. 1,000 步故障与 Worker 重启穿插确定性差分结果

在 [run_r2_capture_and_recovery_suite.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_r2_capture_and_recovery_suite.mjs) Part D 中，使用确定性伪随机发生器 `mulberry32(seed = 20270302)` 对综合程序（同时包含数字参数工厂、对象参数工厂、多闭包共享对象、闭包内撤销/重做历史栈、`derived` 派生摘要、`.map()` 动态列表事件、`<Slider>` 动态边界验证及 `<CommerceIntentBar>` 草稿意图）并行驱动两套实例执行 **1,000 步健康交互序列**：

- **对照实例 `Instance A`**：零注入故障、零 Worker 重启，顺序执行 1,000 步确定性健康事件。
- **故障穿插实例 `Instance B`（真实 OS Worker + QuickJS-NG WASM）**：在同一 1,000 步序列中穿插注入 **`132` 笔失败事务**（其中抛错异常 `65` 笔、动态属性越界校验失败 `49` 笔、`150 ms` CPU 死循环硬中断超时 `18` 笔）以及在步号 `[100, 225, 350, 475, 600, 725, 850, 950]` 处的 **`8` 次强制 Watchdog 杀进程重建恢复**。
- **逐步差分验证结论**：全部 **`1,000 / 1,000` 步** 的 `committedStateSnapshot`、`derivedSnapshot`、归一化 `evaluatedNodes` 与累计已提交 `draftIntents` 计数均满足 **`Instance B === Instance A`（0 偏差，0 重复草稿发射）**。

| 强制重启步号 | 重建总耗时 (ms) | 恢复状态槽数 | 恢复词法单元格数 | 恢复闭包对象数 | 可调用函数绑定数 | 恢复事件绑定数 | 失败原因 |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Step `100` | `676.94` | `9` | `20` | `16` | `28` | `17` | `null` |
| Step `225` | `698.43` | `9` | `20` | `21` | `28` | `17` | `null` |
| Step `350` | `685.75` | `9` | `20` | `18` | `28` | `17` | `null` |
| Step `475` | `704.24` | `9` | `20` | `14` | `28` | `17` | `null` |
| Step `600` | `704.76` | `9` | `20` | `21` | `28` | `17` | `null` |
| Step `725` | `660.42` | `9` | `20` | `20` | `28` | `17` | `null` |
| Step `850` | `698.98` | `9` | `20` | `22` | `28` | `17` | `null` |
| Step `950` | `657.61` | `9` | `20` | `19` | `28` | `17` | `null` |

---

## 9. 新增 15 项 R2 反作弊变异结果（累计 50 / 50 全击杀）

独立判分器 [run_r2_mutation_suite.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_r2_mutation_suite.mjs) 严禁读取变异 ID、标志名或文件名，实测报告见 [r2-mutation-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r2-mutation-report.json)：

- **基线自检**：生产运行时基线 `productionRuntimeBaselinePassed = true`，恢复行为校验器基线 `productionVerifierBaselinePassed = true`。
- **变异击杀率**：新增 **`15 / 15`（`100%`）** 全部被纯行为 Oracle 探针击杀；叠加原有 20 项（[mutation-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/mutation-report.json)）与 R1 新增 15 项（[r1-mutation-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r1-mutation-report.json)），Phase 03 累计 **`50 / 50`（`100%`）** 变异全部识别击杀。

| 变异 ID | 变异类别 | 注入的错误实现行为 | 独立行为探针命中记录 | 结果 |
| :---: | :---: | :--- | :--- | :---: |
| `R2-MUT-01` | `runtime` | 忽略捕获数字参数 | `PROBE_R2_CAPTURED_NUMERIC_PARAM_LEAKED_ON_ROLLBACK` 等 | **KILLED** |
| `R2-MUT-02` | `runtime` | 忽略捕获对象参数 | `PROBE_R2_CAPTURED_OBJECT_PARAM_LEAKED_ON_ROLLBACK` | **KILLED** |
| `R2-MUT-03` | `runtime` | 只处理 `let`，遗漏 `param` | `PROBE_R2_PARAM_SKIPPED_WHEN_LET_HANDLED` 等 | **KILLED** |
| `R2-MUT-04` | `runtime` | 回滚时保留函数工厂内部递增值 | `PROBE_R2_FACTORY_CLOSURE_INCREMENT_LEAKED_ON_ROLLBACK` | **KILLED** |
| `R2-MUT-05` | `runtime` | 恢复时将闭包函数替换为 `undefined` | `PROBE_R2_POST_RECOVERY_CLOSURE_OR_EVENT_DISPATCH_FAILED` | **KILLED** |
| `R2-MUT-06` | `runtime` | 恢复时将闭包函数替换为无操作函数 | `PROBE_R2_POST_RECOVERY_CAPTURED_DATA_MISMATCH` 等 | **KILLED** |
| `R2-MUT-07` | `runtime` | 恢复函数但清空捕获数据 | `PROBE_R2_POST_RECOVERY_CAPTURED_DATA_MISMATCH` 等 | **KILLED** |
| `R2-MUT-08` | `runtime` | 恢复数据但不恢复事件绑定 | `PROBE_R2_POST_RECOVERY_CLOSURE_OR_EVENT_DISPATCH_FAILED` | **KILLED** |
| `R2-MUT-09` | `runtime` | 将两个不同工厂实例合并 | `PROBE_R2_DISTINCT_FACTORY_INSTANCES_MERGED_ON_RESTORE` | **KILLED** |
| `R2-MUT-10` | `runtime` | 将共享引用错误拆成两个对象 | `PROBE_R2_SHARED_CLOSURE_OBJECT_SPLIT_ON_RESTORE` | **KILLED** |
| `R2-MUT-11` | `runtime` | Worker 恢复时重复执行最后一次成功事件 | `PROBE_R2_LAST_COMMITTED_EVENT_REPLAYED_ON_RESTORE` | **KILLED** |
| `R2-MUT-12` | `runtime` | 回滚后遗留失败操作的草稿意图 | `PROBE_R2_DRAFT_INTENTS_LEAKED_ON_ROLLBACK` | **KILLED** |
| `R2-MUT-13` | `runtime` | 恢复前错误宣称所有依赖已就绪 | `PROBE_R2_PREMATURE_READY_BEFORE_DEPENDENCIES_ON_RESTORE` | **KILLED** |
| `R2-MUT-14` | `verifier` | 只验证 `count` 快照，不执行恢复后的真实交互 | `PROBE_R2_VERIFIER_SKIPPED_POST_RECOVERY_INTERACTION` | **KILLED** |
| `R2-MUT-15` | `runtime` | 重新执行初始化导致闭包状态清零 | `PROBE_R2_REEXEC_INIT_CLEARED_CLOSURE_STATE` | **KILLED** |

---

## 10. 完整历史回归验证结果

全量一键门禁 `python -X utf8 scripts/intelligent-ui-reconstruction/phase-03/verify_all.py` 已完整重跑，**`12 / 12` 步全部通过**（汇总产物见 [phase03_validation_report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/phase03_validation_report.json)）：

| 序号 | 门禁步骤 | 覆盖的历史与新增验证范围 | 耗时 (s) | 状态 |
| :---: | :--- | :--- | :---: | :---: |
| 1 | `compiler_pkg_typecheck` | Phase 02 编译器严格类型检查（**R2 编译器源码 0 改动**） | `1.96` | **PASS** |
| 2 | `compiler_pkg_unit_tests` | Phase 02 编译器 `27 / 27` 冻结单元与契约测试 | `19.28` | **PASS** |
| 3 | `runtime_pkg_typecheck` | Phase 03 Runtime 严格 TypeScript 类型检查 | `1.56` | **PASS** |
| 4 | `runtime_pkg_unit_security_mutation_tests` | 8 份 Phase 02 交接样本 + 19B 流式等价、20 项通用测试、1,000 步历史差分、50 轮句柄零泄漏、`16/16` 安全故障注入、**`50/50` 累计变异门禁（20 + 15 + 15）** | `124.67` | **PASS** |
| 5 | `phase03_playwright_chromium_browser_acceptance` | 真实 Chromium `C01`–`C04`、`H03`、`F04` + 流中修改滑块后到达 **`314` 个后续补丁（状态恒为 `7`，`initCalls = 1`）** | `4.75` | **PASS** |
| 6 | `phase03_r1_closure_and_lifecycle_e2e_suite` | R1 `20/20` 普通闭包测试 + R1 `20/20` 会话墓碑生命周期（**确认未重新引入已销毁会话复活**）+ 真实鼠标拖动 Slider | `18.34` | **PASS** |
| 7 | `phase03_r1_anti_cheat_mutation_suite` | R1 `15/15` 变异与严格回滚采样校验器自检（**确认未重新引入回滚缺失值 `?? 0` 补零**） | `26.72` | **PASS** |
| 8 | `phase03_r2_capture_and_behavioral_recovery_suite` | R2 外部 `P1-03`/`P1-04` 双环境 `6/6`、`P103` `30/30`、Chromium `P104` `15/15`、1,000 步故障/重启穿插差分 | `78.01` | **PASS** |
| 9 | `phase03_r2_anti_cheat_mutation_suite` | R2 `15/15` 捕获参数与行为恢复反作弊变异套件 | `42.34` | **PASS** |
| 10 | `phase03_chromium_worker_quickjs_performance_benchmark` | 解耦 Chromium + Dedicated Worker + QuickJS-NG WASM 性能、8 阶段恢复拆解与 100 周期零泄漏基准 | `29.43` | **PASS** |
| 11 | `capability_matrix_governance_gate` | Phase 00 13 阶段治理与 16 项能力矩阵一致性校验 | `0.09` | **PASS** |
| 12 | `repo_verify_release_gate` | 仓库 DDD 边界、相对 Markdown 链接与代码块闭合校验 | `3.27` | **PASS** |

---

## 11. 性能、八阶段 Worker 恢复分布与内存原始数据

完整原始样本与分位数保存在 [performance-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/performance-report.json)、[performance-samples.csv](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/performance-samples.csv)（`1,003` 条单次原始采样记录，零异常值剔除，零缺失回滚值补零）及 [17-performance-report.md](./17-performance-report.md)：

### 11.1 关键冻结配额与回滚实测指标（`Chromium 148.0.7778.96` + `QuickJS-ng 0.12.1 WASM`）

- **硬配额保持不变**：QuickJS VM 堆上限 `16,777,216` B（`16 MiB`）、JS 调用栈上限 `<= 512 KiB`（WASM 影子栈实配 `256 KiB`）、单次执行 CPU 时间片 `150 ms`、主线程长任务 `mainThreadLongTaskCount = 0`。
- **普通异常事务回滚（`normal_exception_rollback_recovery_ms`, `N = 50`, 预热 `5`）**：**`P50 = 0.1 ms, P95 = 0.3 ms, Max = 0.3 ms < 15 ms`**（`failureCount = 0`，同时复验响应式 `state()` 与工厂闭包捕获参数状态均回到失败前）。
- **CPU 超时事务回滚（`cpu_timeout_rollback_recovery_ms`, `N = 15`, 预热 `3`）**：前置真实执行 `P50 = 150.4 ms` 触发中断，中断后纯回滚恢复 **`P50 = 0.2 ms, P95 = 0.3 ms, Max = 0.3 ms < 15 ms`**（`failureCount = 0`；用户感知总耗时 `P50 = 152.3 ms`）。
- **100 周期内存与句柄生命周期**：Cycle `1` 至 Cycle `100` 活跃 `quickjsVmHeapUsedBytes` 恒定为 **`349,482` B（0 字节漂移）**，`wasmLinearMemoryBytes` 恒定 `16,777,216` B，每次销毁后 `liveVmCount = 0`、`liveContextCount = 0`、`liveHandleCount = 0`（累计显式释放句柄 `6,181` 个）。

### 11.2 Worker 灾难恢复 8 阶段耗时分布（`N = 15`, 预热 `2`, 多会话含 `const fn = make(0)` 恢复负载）

本基准在单宿主多活跃会话负载下强制终止并重建 Dedicated Web Worker（总恢复 `worker_forced_watchdog_disaster_recovery_ms`：`P50 = 334.4 ms, P95 = 343.4 ms, Max = 343.4 ms`；单会话如 `P104-01`–`P104-03` 实测总恢复 `59.2 ms`–`88.8 ms`），8 阶段实测分布如下：

| 恢复阶段指标 | 计时起点 -> 计时终点 | Min (ms) | P50 (ms) | P95 (ms) | Max (ms) | Mean (ms) | 失败数 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `worker_spawn_and_rpc_connect_ms` | 终止旧 Worker -> 新 Dedicated Worker 启动并建立 `INIT_WORKER` RPC | `98.4` | `105.5` | `110.8` | `110.8` | `105.20` | `0` |
| `recovery_wasm_load_ms` | 新 Worker 开始实例化 WASM -> `528,551` B WASM 就绪并锁死 Worker 全局 | `37.0` | `42.8` | `45.8` | `45.8` | `42.74` | `0` |
| `recovery_program_fragment_recompile_ms` | `RESTORE_CHECKPOINT` 开始 -> 全部已提交 `ProgramFragment` 重新编译注册（懒初始化不重跑工厂） | `38.9` | `49.1` | `55.5` | `55.5` | `48.91` | `0` |
| `recovery_state_slot_restore_ms` | 开始恢复 `state()` 槽位 -> 已提交响应式状态与拓扑 `Derived` 重建完毕 | `0.9` | `1.1` | `1.3` | `1.3` | `1.10` | `0` |
| `recovery_closure_environment_restore_ms` | 开始灌入 `IMPORT_SNAPSHOT` -> 词法单元格、共享对象图、闭包具象化与 `VERIFY_RESTORED_BEHAVIOR` 通过 | `3.7` | `4.9` | `6.1` | `6.1` | `4.94` | `0` |
| `recovery_resource_binding_restore_ms` | 开始恢复目录与 `resource()` 槽位 -> 资源版本与只读快照重绑完成 | `0.1` | `0.2` | `0.3` | `0.3` | `0.16` | `0` |
| `recovery_event_rebind_and_tree_eval_ms` | 开始重绑静态/动态事件 -> 就绪事件绑定并产出 `SafeRuntimeEvaluationOutput` | `14.9` | `15.9` | `16.7` | `16.7` | `15.82` | `0` |
| `recovery_first_healthy_interaction_ms` | 恢复完成后首笔 `dispatchEvent` -> 真实调用恢复后的工厂闭包 `fn = make(0)` 返回 `COMMITTED` | `4.9` | `6.4` | `8.3` | `8.3` | `6.42` | `0` |

---

## 12. 已知限制与 Phase 04 Reconciler 交接边界

- **归属标签**：`[ENGINEERING_INFERENCE]` + `[PROJECT_DECISION]`
- **诚实工程与安全边界（不宣称“绝对安全完美”）**：
  1. **动态闭包转换覆盖边界**：当前 `closureCellInstrumenter` 完整覆盖 Phase 01 ES2022 受控子集（函数声明、函数表达式、箭头函数、全部解构/默认/剩余参数与多层词法闭包）；若不遵循 Phase 01 规范强行依赖箭头函数捕获外层非严格 `arguments` 的非标写法，插桩器会放弃提升并在检查点校验期由 `VERIFY_RESTORED_BEHAVIOR` 显式报错拒绝静默退化。
  2. **跨环境灾难恢复耗时自然波动**：Worker 灾难恢复总耗时包含 OS 线程/浏览器进程创建 Worker、加载 `528,551` B WASM 模块及重编译片段（不同宿主机如 Linux EPYC `119.7 ms`–`188 ms` 与本地 Windows i5-13500HX 存在正常调度差异），本轮已提供 8 阶段分项实测拆解，不省略任何实际恢复与验证步骤。
  3. **WASM 线性内存页与引擎纵深边界**：WASM 线性内存遵循只增不缩规范（单 Worker 上限 `48 MiB`），未知底层引擎漏洞仍需配合服务端权威交易校验与 Phase 11 模糊测试纵深防御。
  4. **Phase 04 交接边界**：本阶段严格停留在输出不可变 `SafeRuntimeEvaluationOutput`（`iui-runtime-output/1.0`），正式跨版本节点协调、DOM 焦点保持与最小移动 Patch 协议交由 **Phase 04 Reconciler** 实现。

### 可独立重复执行的 CLI 入口

```bash
# 1. Phase 03 全量 12 步一键验证门禁（含编译器、Runtime 50 变异、Chromium 核心验收、R1 套件、R2 套件、性能基准与发布门禁）
python -X utf8 scripts/intelligent-ui-reconstruction/phase-03/verify_all.py

# 2. 单独运行 R2 30 项捕获绑定 + 15 项真实 Chromium Worker 恢复差分 + 1,000 步故障穿插差分套件
node scripts/intelligent-ui-reconstruction/phase-03/src/run_r2_capture_and_recovery_suite.mjs

# 3. 单独运行 R2 新增 15 项反作弊变异套件
node scripts/intelligent-ui-reconstruction/phase-03/src/run_r2_mutation_suite.mjs

# 4. 单独运行解耦 Chromium 性能与 8 阶段 Worker 恢复拆解基准
node scripts/intelligent-ui-reconstruction/phase-03/src/run_browser_performance_benchmark.mjs
```
