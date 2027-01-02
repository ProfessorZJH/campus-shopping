# 21 · Phase 03 独立审查 R1 闭环技术报告（P1-01 / P1-02 / P2-01）

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime (QuickJS-NG WASM)` · **R1 Independent Review Closure**
- **审查基线提交**：`5eebd1d3fe5b8b1da4f97af7f55e2a44f9cd329a`
- **关联文档**：[00-executive-summary.md](./00-executive-summary.md)、[07-state-scope-and-events.md](../phase-01/07-state-scope-and-events.md)、[07-state-and-reactivity.md](./07-state-and-reactivity.md)、[08-event-transactions.md](./08-event-transactions.md)、[13-checkpoint-and-recovery.md](./13-checkpoint-and-recovery.md)、[15-browser-behavior-evidence.md](./15-browser-behavior-evidence.md)、[16-fault-injection-and-mutation.md](./16-fault-injection-and-mutation.md)、[17-performance-report.md](./17-performance-report.md)、[18-phase-04-reconciler-contract.md](./18-phase-04-reconciler-contract.md)、[19-known-limitations.md](./19-known-limitations.md)、[20-validation-report.md](./20-validation-report.md)
- **证据留存声明**：修复前复现报告 [r1-pre-fix-reproduction-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r1-pre-fix-reproduction-report.json) 永久保留；修复后全部实测报告（[r1-closure-and-lifecycle-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r1-closure-and-lifecycle-report.json)、[r1-mutation-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r1-mutation-report.json)、[performance-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/performance-report.json)、[phase03_validation_report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/phase03_validation_report.json)）均来自真实运行。

---

## 0. 认知归因与审查结论分层

- **`[OPENAI_PUBLIC_FACT]`**：OpenAI 公开架构强调客户端隔离运行时在本地维护交互状态、避免局部错误令整张卡片失活，并在流式演进期间保留用户已发生的操作状态。
- **`[ENGINEERING_INFERENCE]`**：外部独立审查提出的 `P1-01`（普通闭包对象跨事件回滚泄漏）、`P1-02`（Worker 强杀重启后已销毁会话复活与双端状态分裂）以及 `P2-01`（基准脚本 `?? 0` 将缺失回滚耗时静默补记为 `0 ms`）均为真实可复现缺陷；仅保护显式 `state()` 槽位、仅在单进程保存墓碑集合或对无效样本做空值兜底，无法构成完整的原子回滚、生命周期权威性与可信度量闭环。
- **`[PROJECT_DECISION]`**：本次 R1 闭环在**不改动正式商城生产代码**与**不破坏 Phase 01/02/03 既定契约**的前提下，采用三项纵深修复：
  1. `P1-01`：事务化闭包堆、词法单元格下沉（Lexical Cell Lowering）与区域纪元（Region-Epoch）纯求值屏障；
  2. `P1-02`：`BrowserRuntimeHost` 与 `WorkerRpcController` 权威生命周期墓碑双向同步、`workerEpoch` 代际隔离与 5 元组 `StateIdentity` 检查点校验；
  3. `P2-01`：独立严格回滚回执校验与非零失败门禁模块（`rollbackSampleValidator.mjs`）。

---

## 1. 外部独立审查 3 项发现复现摘要

| 缺陷编号 | 严重度 | 独立审查发现摘要 | 根因定位（修复前基线） | 复现脚本与报告 |
| :---: | :---: | :--- | :--- | :--- |
| **`P1-01`** | **P1** | 事件回调先修改普通闭包对象（如 `const tmp = { n: 0 }; tmp.n += 1;`），再修改 `state()` 并抛错回滚后，仅 `count` 回到 `0`，`tmp.n` 的脏修改被永久保留。 | QuickJS 两阶段 CoW 事务（[quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)）仅包裹并暂存经 `state()` 声明的响应式槽位，未拦截顶层普通对象、嵌套数组或可变 `let` 词法绑定。 | [reproduce_r1_baseline.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/reproduce_r1_baseline.mjs) |
| **`P1-02`** | **P1** | 会话 `"dead"` 销毁后，在 Worker 重启前重复创建会被拒绝；但经外部看门狗强杀并重启 Worker 后，新 Worker 丢失历史 `disposedSessionIds`，导致 `"dead"` 被错误复活，随后第二次重启又被 Host 跳过，形成状态分裂。 | [browserRuntimeHost.ts](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts) 在重启新建 Worker 时未将权威墓碑集合同步给新 Worker，且 `createSession` 入口未优先执行 Host 权威墓碑拦截；`RESTORE_CHECKPOINT` 缺少 5 元组 `StateIdentity` 与代际约束。 | [reproduce_r1_baseline.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/reproduce_r1_baseline.mjs) |
| **`P2-01`** | **P2** | 性能基准脚本在采样异常/CPU 回滚耗时时使用 `(r.rollbackRecoveryMs ?? 0)`，导致回执字段为 `null` 或缺失（如非回滚状态 `REJECTED_REVOKED`）时仍以 `0 ms` 计入成功样本，虚降延迟并掩盖失败。 | [run_browser_performance_benchmark.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_browser_performance_benchmark.mjs) 第 351、363 行缺少严格回执状态检查、中断证明检查、回滚后状态复验与非零失败门禁。 | [reproduce_r1_baseline.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/reproduce_r1_baseline.mjs) |

---

## 2. 修复前失败实证（永久保留基线数据）

以下全部数据直接取自基线提交 `5eebd1d3fe5b8b1da4f97af7f55e2a44f9cd329a` 于 `2027-01-02T08:22:31.669Z` 实测生成的 [r1-pre-fix-reproduction-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r1-pre-fix-reproduction-report.json)（修复前采集，永久留存不删改）：

### 2.1 `P1-01`：普通闭包修改泄漏复现（双环境 100% 复现）

使用审查提供的最小样本（`count = state(0)`、`tmp = { n: 0 }`；`bad` 执行 `tmp.n += 1; count.value = 22; throw "oops";`；`good` 执行 `count.value = tmp.n + 1;`）：

| 执行环境 | 对照组直接点 `good` | 实验组 `bad` 返回状态 | `bad` 回滚后即时 `count` | 实验组随后点 `good` | 是否泄漏 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `Node + QuickJS-NG 0.12.1 WASM` | **`1`** | `ROLLED_BACK` | `0` | **`2`** | **`true`** |
| `Chromium 148.0.7778.96 + Dedicated Web Worker + QuickJS-NG 0.12.1 WASM` | **`1`** | `ROLLED_BACK` | `0` | **`2`** | **`true`** |

结论：`count` 表面上成功回滚至 `0`，但 `tmp.n` 已从 `0` 污染为 `1`，使后续正常操作 `good` 产生错误结果 `2`（对照组为 `1`）。

### 2.2 `P1-02`：Worker 重启后已销毁会话复活与双端分裂（Chromium Worker 实测）

| 步骤 | 实测观测值（来自 `r1-pre-fix-reproduction-report.json`） | 语义判断 |
| :---: | :--- | :--- |
| Step 1–2 | `step1_2_createdAndDisposedDead: true` | 创建并销毁 `"dead"` |
| Step 3–4 | `step3_4_recreateBeforeRestartRejected: true`，报错 `"Error: Disposed sessionId \"dead\" cannot be resurrected"` | 重启前拒绝复活（仅因旧 Worker 内存保留记录） |
| Step 6 | `step6_firstWatchdogRestoredSessions: ["healthy_peer"]` | 首次看门狗强杀重启，仅恢复健康会话 |
| Step 7–8 | `step7_8_recreateAfterRestartErroneouslySucceeded: true`，`step7_8_errorIfRejected: ""` | **新 Worker 丢失墓碑，`"dead"` 被错误复活** |
| Step 9–10 | `step9_10_secondWatchdogRestoredSessions: ["healthy_peer"]`，`step10_activeSessionsInWorkerAfterSecondRestart: ["healthy_peer"]` | **第二次重启 Host 跳过 `"dead"`，`splitBrainReproduced: true`** |

### 2.3 `P2-01`：缺失回滚时间静默强制转零复现

- `hasNullishZeroCoercionInSource`: **`true`**（基准源码存在 `r.rollbackRecoveryMs ?? 0`）
- 构造合成无效回执：`{ status: "REJECTED_REVOKED", rollbackRecoveryMs: null, diagnostics: [] }`
- `legacyCoercedSampleValueMs`: **`0`**
- `falselyTreatedNullAsZeroMs`: **`true`**

---

## 3. 跨事件持久状态与普通变量显式语义规范

- **归属标签**：`[PROJECT_DECISION]`（对齐 Phase 01 [07-state-scope-and-events.md](../phase-01/07-state-scope-and-events.md) 第 1–20 项状态/作用域契约与第 3 节五类求值上下文矩阵，并在 Phase 03 运行时给出可执行的事务语义边界）。

### 3.1 十类变量/对象绑定跨事件事务语义矩阵

| # | 语法/绑定类别 | 示例 | 跨事件持久性 | 事件失败/抛错/超时后语义 | 纯求值屏障（`PURE_DERIVED` / `PURE_RENDER` / `PURE_PROP`） |
| :-: | :--- | :--- | :--- | :--- | :--- |
| **1** | **`state()` 响应式槽位** | `const count = state(0)` | 持久化于 `StateIdentity` 命名槽位；流式补丁与 EOF `INIT_ONCE` 保留 | **原子全量回滚**至提交前快照（含深层嵌套路径） | 严禁写入或原地变异（抛 `IUI-RT-BARRIER-006`） |
| **2** | **顶层 `const` 普通对象** | `const tmp = { n: 0 }` | 若被事件或辅助函数捕获且可变，纳入事务化闭包堆快照管理 | **原子全量回滚**至事件开始前状态（根治 `P1-01`） | 严禁通过纯计算修改闭包对象属性 |
| **3** | **顶层 `const` 普通数组** | `const arr = [1, 2]` | 同上，纳入事务化闭包堆；覆盖 `push`/`pop`/`splice`/`sort`/`reverse`/`fill`/`copyWithin`/`shift`/`unshift` | **原子全量回滚**，数组长度与元素恢复提交前值 | 严禁原地变异 |
| **4** | **闭包捕获变量** | `function inc() { tmp.n++; }` | 与所属作用域绑定在同一事务区域纪元（Region-Epoch）下协同演化 | 回滚或污染重建时同步丢弃脏修改，**禁止复用受污染闭包实例** | 若在纯上下文内经闭包间接写入，由屏障拦截 |
| **5** | **顶层可变 `let` 变量** | `let step = 1; step = 2;` | 经词法单元格下沉（Lexical Cell Lowering）转为可回滚单元格 | **原子全量回滚**（抛错及 CPU 超时后读回旧值 `1`） | 纯上下文内禁止重绑定/修改顶层 `let` 单元格 |
| **6** | **模块/辅助函数捕获数据** | `function mk() { const c = {}; return () => c.x++; }` | 私有可变对象跨事件存活时须与当前作用域事务域同生命周期 | 事务失败回滚（或判定不安全时触发干净 VM 恢复重建） | 纯上下文内禁止对捕获对象执行写入 |
| **7** | **深层嵌套普通对象/数组** | `store.outer.inner.meta.tags.push("x")` | 路径级或闭包堆级深度快照隔离 | **深层全量回滚**（绝不仅恢复最外层引用） | 深度递归写屏障拦截任意层级别名写 |
| **8** | **多别名共享可变对象** | `const a = { n: 0 }; const b = a;` | 保持引用同一性语义（提交前 `a === b` 且变更相互可见） | 按底层堆对象身份整体回滚，**零“回滚 `a` 但泄漏 `b`”分裂** | 经任意别名写入均触发屏障异常 |
| **9** | **事件帧局部临时变量** | `function ok() { let local = 0; local++; }` | **不跨事件持久化**，仅存活于单次调用栈帧（对齐 Phase 01 #2） | 随调用栈展开自然销毁，零残留 | 纯函数内部创建并仅在帧内使用的全新局部副本允许计算 |
| **10** | **动态 JSX `.map()` 事件闭包** | `items.value.map((it) => <Button onClick={() => act(it)} />)` | 迭代参数 `it`/`idx` 按当次渲染快照值捕获；外层 `state`/闭包引用按槽位/事务单元格读取最新值 | 渲染未提交或节点移除时，关联事件立即吊销（`REJECTED_REVOKED`）；回滚时同步恢复上一版 `dynamicEventsByOwnerFrag` | 渲染体本身处于 `PURE_RENDER` 屏障下，仅事件回调执行期允许事务写入 |

### 3.2 已拒绝的替代方案与权衡分析

| 候选方案 | 优点 | 致命缺陷（拒绝原因） |
| :--- | :--- | :--- |
| **方案 A：仅靠文档规定“禁止使用普通变量”，运行时不回滚** | 运行时零额外开销 | 模型自主生成代码天然会出现 `const tmp = {}` 或 `let acc = 0`；无法满足失败原子性，外部审查已实证泄漏（`good = 2`）。 |
| **方案 B：在编译器中一刀切禁用所有顶层普通对象与 `let`** | 语义表面上最简单 | 破坏合法的 JS 表达能力（如局部缓存表、分组映射、迭代辅助结构），严重损伤 Phase 01 语言兼容性与通用性。 |
| **方案 C：仅做浅层 `Object.assign` 回滚顶层属性** | 实现代码行数少 | 对嵌套对象 `a.b.c = 1`、嵌套数组 `a.list.push(x)` 及多别名 `b = a` 必然漏回滚（对应 `R1-MUT-02`、`R1-MUT-03`）。 |
| **方案 D（采纳）：事务化闭包堆 + 词法单元格下沉 + 区域纪元纯屏障 + 污染即从健康检查点重建** | 完整保留合法 JS 语义与对象别名关系，覆盖直接/嵌套/数组/闭包/`let` 与异常/CPU 超时全路径 | 需增加作用域捕获与事务回滚/重建开销，后续通过 Section 10 真实 Chromium 性能基准诚实量化代价。 |

---

## 4. `P1-01` 实现设计：事务化闭包堆、词法单元格下沉与区域纪元纯屏障

- **标签**：`[PROJECT_DECISION]` + `[ENGINEERING_INFERENCE]`
- **涉及模块**：[closureCellInstrumenter.ts](../../../../packages/intelligent-ui-runtime/src/abi/closureCellInstrumenter.ts)、[quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)、[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts)、[runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)。

```mermaid
flowchart TD
  EventStart["事件进入 STAGE_EVENT_TX"] --> Epoch["开启事务与闭包快照检查点 (Region-Epoch + Lexical Cell Snapshot)"]
  Epoch --> Exec["执行事件回调 (含 state() / 嵌套对象 / 数组 / let 单元格 / 多别名)"]
  Exec --> Validate{"异常 / 屏障 / 校验失败 / 150ms CPU 中断 ?"}
  Validate -->|"否: 全部通过"| Commit["COMMIT_STAGED_TX: 推进 state + 闭包堆 + HealthyRuntimeCheckpoint"]
  Validate -->|"是: 普通可恢复失败"| CheckClean{"闭包堆与 VM 均完整可回滚 ?"}
  CheckClean -->|"是"| RollbackAll["ABORT_STAGED_TX: 原子回滚 state + 嵌套闭包对象/数组 + 词法单元格"]
  CheckClean -->|"否: CPU 超时或受污染"| Rebuild["rebuildCleanVm() + restoreIntoCleanVm(ckpt): 丢弃受污染闭包与 VM"]
  RollbackAll --> Safe["status=ROLLED_BACK, draftIntents=[], 立即恢复可交互"]
  Rebuild --> Safe
```

关键设计约束：
1. **事务化闭包堆（Transactional Closure Heap）**：覆盖顶层/模块级普通对象、嵌套子对象、普通数组及全部 9 个数组原地变异方法，保留多别名引用同一性，避免“只回滚最外层对象”或“忽略嵌套数组修改”。
2. **词法单元格下沉（Lexical Cell Lowering）**：对跨事件被函数捕获的可变 `let` 绑定提供统一单元格读/写边界，使事件失败回滚能够同步还原变量值；当事务失败无法证明单元格未被部分污染时，禁止复用已污染单元格。
3. **区域纪元纯求值屏障（Region-Epoch Pure Barrier）**：结合现有 `readOnlyBarrierStack`，按执行区域纪元阻止 `PURE_DERIVED`、`PURE_RENDER`、`PURE_PROP` 与 `INITIALIZATION_THUNK` 写入任何响应式状态或可变闭包单元格（抛出 `IUI-RT-BARRIER-006`）。
4. **CPU 超时与异常污染兜底**：任何导致闭包状态完整性不确定（例如 `IUI-RT-CPU-008` 硬中断或 `IUI-RT-MEM-009` OOM）的故障，不得直接复用受污染闭包实例继续服务后续事件，而必须回滚至上一健康检查点或执行干净 VM 重建，同时确保不产生 `F04` 永久僵尸 UI。
5. **反作弊变异开关（预留于 `SandboxMutationFlags`）**：
   - `r1RollbackStateOnlyKeepPlainClosure`（`R1-MUT-01`）
   - `r1RollbackTopLevelPlainObjectOnly`（`R1-MUT-02`）
   - `r1IgnoreNestedArrayClosureRollback`（`R1-MUT-03`）
   - `r1ReuseContaminatedLexicalCellAfterThrow`（`R1-MUT-04`）
   - `r1KeepContaminatedClosureOnCpuTimeout`（`R1-MUT-05`）

---

## 5. `P1-02` 实现设计：权威墓碑同步、`workerEpoch` 隔离与 5 元组检查点校验

- **标签**：`[PROJECT_DECISION]`
- **涉及模块**：[browserRuntimeHost.ts](../../../../packages/intelligent-ui-runtime/src/session/browserRuntimeHost.ts)、[workerController.ts](../../../../packages/intelligent-ui-runtime/src/worker/workerController.ts)、[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)、[envelopeIntegrity.ts](../../../../packages/intelligent-ui-runtime/src/protocol/envelopeIntegrity.ts)。

```mermaid
sequenceDiagram
  participant Host as "BrowserRuntimeHost (权威墓碑 & workerEpoch)"
  participant W1 as "Worker Epoch #1 (已故障)"
  participant W2 as "Worker Epoch #2 (新启动)"

  Host->>W1: "createSession(dead) -> disposeSession(dead)"
  Note over Host,W1: "Host 与 W1 均记录墓碑 dead"
  Host->>W1: "看门狗判定卡死 -> transport.terminate()"
  Host->>W2: "spawn Worker Epoch #2 + INIT_WORKER(syncedDisposedSessionIds)"
  Note over W2: "新建即继承完整墓碑集 dead"
  Host->>W2: "RESTORE_CHECKPOINT(healthy_peer, 5 元组 StateIdentity 校验)"
  W2-->>Host: "恢复成功 (拒绝任何已销毁或身份不匹配检查点)"
  Note over Host,W2: "后续 createSession(dead) / dispatchEvent(dead) / injectResourceResponse(dead) 均被双端拒绝"
```

关键不变量：
1. **双端权威墓碑同步**：`BrowserRuntimeHost` 作为会话销毁生命周期的单一权威源，维护持久化 `disposedSessionIds`；每次 `INIT_WORKER`（含看门狗强杀重建）都将权威墓碑同步下发至新 `WorkerRpcController`，杜绝重启清空墓碑。
2. **Host 入口前置拦截**：`createSession`、`applyPatchEnvelope`、`loadProgramManifest`、`dispatchEvent` 与 `injectResourceResponse` 均在 Host 端校验 `disposedSessionIds`，防止已销毁 ID 绕过 Host 复活或接受迟到资源响应。
3. **`workerEpoch` 代际隔离**：每次 Worker 重建单调递增 `workerEpoch`；绑定旧代际的迟到异步 RPC 响应或资源回填在边界处丢弃，避免旧代际响应污染新代际状态。
4. **5 元组 `StateIdentity` 检查点严格校验**：`RESTORE_CHECKPOINT` 强制核验 `tenantId`、`conversationId`、`messageId`、`instanceId`、`stateNamespace` 与目标会话及检查点内部记录完全一致；任一维度（如 `tenantId` 或 `instanceId`）篡改均立即拒绝恢复，禁止跨租户或跨实例串态。
5. **反作弊变异开关**：
   - `r1WorkerClearDisposedOnRestart`（`R1-MUT-06`）
   - `r1HostSkipDisposedSessionCheck`（`R1-MUT-07`）
   - `r1AcceptResourceAfterDispose`（`R1-MUT-08`）
   - `r1IgnoreTenantIdOnRestore`（`R1-MUT-09`）
   - `r1IgnoreInstanceIdOnRestore`（`R1-MUT-10`）

---

## 6. `P2-01` 实现设计：严格回滚回执校验器与非零失败门禁

- **标签**：`[PROJECT_DECISION]`
- **涉及模块**：[rollbackSampleValidator.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/rollbackSampleValidator.mjs)（导出 `validateSingleRollbackSample` 与 `summarizeValidatedRollbackSeries`）及 [run_browser_performance_benchmark.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_browser_performance_benchmark.mjs)。

严格拒绝策略（零 `?? 0` 兜底）：
1. **状态白名单**：仅接受真实回滚状态 `receipt.status === 'ROLLED_BACK'`；`REJECTED_REVOKED`、`REJECTED_DISPOSED`、`COALESCED_SUPERSEDED`、`COMMITTED` 等一律判定为无效样本。
2. **数值严格性**：`receipt.rollbackRecoveryMs` 必须为有限非负实数（`typeof === 'number' && Number.isFinite(v) && v >= 0`）；`null`、`undefined`、`NaN`、`Infinity` 或负数均直接计入失败并拒绝补记为 `0 ms`。
3. **CPU 中断真实性证明**：对 CPU 超时回滚序列，要求存在明确的中断分类诊断码（`IUI-RT-CPU-008`）并排除将普通无操作/瞬时提交事件混充超时测试的情况。
4. **回滚后状态复验**：核验回滚完成后的 `postObservedStateSnapshot` 已严格恢复至健康期望快照（不存在如脏值 `999` 等未回滚残留）。
5. **非零失败门禁**：序列汇总函数 `summarizeValidatedRollbackSeries` 若检测到任何无效样本（`failureCount > 0`），基准脚本必须以非零退出码终止，禁止输出伪通过的 `P50 = 0 ms`。

---

## 7. 新增行为测试与真实 Chromium 指针拖拽证据

全部测试由 [run_r1_closure_and_lifecycle_suite.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_r1_closure_and_lifecycle_suite.mjs) 经过真实 Phase 02 增量编译器 -> 实际 JSON `BlockPatchEnvelope` -> QuickJS-NG 0.12.1 WASM -> 独立状态 Oracle 执行，机器可读报告见 [r1-closure-and-lifecycle-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r1-closure-and-lifecycle-report.json)：

| 证据类别 | 覆盖范围 | 目标数量 | 执行状态与实测结果 |
| :--- | :--- | :---: | :--- |
| **外部审查 `P1-01` 原样复现修复核验（Part A）** | Node + QuickJS-NG WASM 与 `Chromium 148.0.7778.96` + Dedicated Web Worker + QuickJS-NG WASM 双环境：对照组直接点 `good` 与实验组 `bad`（`ROLLED_BACK`）后再点 `good` | `2` 环境 | **`2 / 2 PASS`**（`controlGoodCount = 1`，`experimentCountAfterBad = 0`，`experimentGoodCount = 1`，`rollbackMs = 0.2 ms`，`deepEqualControlVsExperiment = true`） |
| **`P1-01` 新增独立行为测试（Part B `P101-01`..`P101-20`）** | 普通闭包对象、数组 `push`、嵌套对象、多别名同一对象（`ALIAS_SEEN:9` 事务内可见与原子共退）、辅助函数修改闭包、可变 `let` 词法单元格、150ms CPU 超时回滚、动态属性 `IUI-RT-VAL-005` 回滚、`state()`+普通对象双改回滚、历史已提交保护、失败后连续健康事件与 `<CommerceIntentBar>` 草稿防泄漏、`PURE_DERIVED`/`PURE_RENDER`/`PURE_PROP` 越权写持久对象拦截（`IUI-RT-BARRIER-006`，`count = 100`）、事件内临时数组排序/临时对象计算、跨事件受控 `state({})`/`state([])` 提交、OS Worker 灾难恢复后闭包语义一致、异常/超时前后 `onClick`/`onChange` 绑定有效、动态 `.map()` 列表事件闭包回滚 | `20` 项 | **`20 / 20 PASS`**（全部故障用例满足 Control Group A === Experiment Group B 状态、树节点与草稿意图深度一致） |
| **`P1-02` 新增会话生命周期与并发测试（Part C `P102-01`..`P102-20` + Chromium 10 步 3 连重启）** | 销毁后重复创建拦截、销毁后单次与**连续 3 次** Worker 强杀重启（Node OS Worker + **真实 Chromium Dedicated Worker 10 步复现**）均拒绝复活 `"dead"`（`IUI-RT-WORKER-012`）且 `healthy_peer` 保持 `2 -> +1 = 3`、迟到事件（`REJECTED_DISPOSED`）/资源（`REJECTED_DISPOSED_SESSION`）/补丁/清单/检查点恢复拦截、恢复中并发 `disposeSession`、事件飞行中并发 `disposeSession`、3 会话仅销毁 `s2` 恢复 `s1=1`/`s3=3`、同 `messageId` 异 `conversationId`/`tenantId`/`instanceId` 隔离与跨身份恢复拒绝、同 `sessionId` 异 `StateIdentity` 拒绝、已提交事件零重复重放、损坏检查点诊断、销毁后 `0` 存活 VM/Context/Handle、旧代 Worker 伪造同 `rpcId` 响应丢弃、同 `messageId` 新 `sessionId+instanceId` 合法重建、`host.dispose()` 后全拒绝 | `20` 项 + Chromium 3 连重启 | **`20 / 20 PASS`** + **Chromium 3 连重启 `PASS`**（三次灾难恢复耗时 `62.6 ms` / `63.4 ms` / `79.0 ms`，`"dead"` 三次重建均报 `IUI-RT-WORKER-012`） |
| **真实 Chromium 鼠标指针拖拽证据（Part D）** | 在 `Chromium 148.0.7778.96` 中加载 `C01` 三滑块预算联动样本，对首滑块（`boundingBox: 870x16`）执行真实 `page.mouse.move -> down -> move -> up` 指针拖拽，采集原生 `input` 轨迹并与独立 `oracleC01ProportionalBudget` 逐步回放比对（作为增强证据，DOM 节点就地保留归属 Phase 04 Reconciler） | 真实 E2E 轨迹 | **`PASS`**（初始 `[80, 70, 50]`，真实指针轨迹 `[86, 116, 121]`，终态 `[121, 46, 33]` 与独立 Oracle 完全一致，总预算严格 `¥200.00`，`pageErrors = 0`，`consoleErrors = 0`） |

---

## 8. 反作弊独立变异套件（15 项新增 R1 + 20 项原有 = 35 / 35）

### 8.1 原有 20 项 Phase 03 变异基线（已实测通过）

来自 [mutation-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/mutation-report.json)（[run_mutation_suite.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_mutation_suite.mjs)）：
- **基线与击杀率**：`productionBaselinePassed = true`，**`20 / 20` 全部击杀（`100%`）**，`survivedMutants = 0`。

### 8.2 新增 15 项 R1 反作弊变异（[run_r1_mutation_suite.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_r1_mutation_suite.mjs)）

独立判分器仅通过不透明行为接口（`evaluateR1CandidateSubjectBehavior` 与 `evaluateRollbackReportCandidate`）执行探测，**零变异名读取、零文件名判断、零变异 ID 感知、零宿主 `eval`/`new Function`**。实测产物见 [r1-mutation-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/r1-mutation-report.json)：

| 变异编号 | 错误实现定义 | 对应控制机制 / 开关 | 独立行为探针标识 | R1 实测结果 |
| :---: | :--- | :--- | :--- | :---: |
| `R1-MUT-01` | 只回滚 `state` 而保留普通闭包修改 | `r1RollbackStateOnlyKeepPlainClosure` | `PROBE_R1_PLAIN_CLOSURE_MUTATION_LEAKED` | **KILLED** (`872.2 ms`) |
| `R1-MUT-02` | 只回滚最外层对象 | `r1RollbackTopLevelPlainObjectOnly` | `PROBE_R1_NESTED_PLAIN_OBJECT_LEAKED` | **KILLED** (`858.4 ms`) |
| `R1-MUT-03` | 忽略嵌套数组修改 | `r1IgnoreNestedArrayClosureRollback` | `PROBE_R1_NESTED_ARRAY_CLOSURE_LEAKED` | **KILLED** (`2037.1 ms`) |
| `R1-MUT-04` | 异常后复用已污染的闭包 | `r1ReuseContaminatedLexicalCellAfterThrow` | `PROBE_R1_LEXICAL_CELL_CONTAMINATED_AFTER_THROW` | **KILLED** (`2547.5 ms`) |
| `R1-MUT-05` | CPU 超时后继续使用受污染状态 | `r1KeepContaminatedClosureOnCpuTimeout` | `PROBE_R1_CLOSURE_CONTAMINATED_AFTER_CPU_TIMEOUT` | **KILLED** (`2607.1 ms`) |
| `R1-MUT-06` | Worker 重启后清空已销毁会话记录 | `r1WorkerClearDisposedOnRestart` | `PROBE_R1_DISPOSED_SESSION_RESURRECTED_AFTER_RESTART` | **KILLED** (`2783.6 ms`) |
| `R1-MUT-07` | Host 不检查已销毁 ID | `r1HostSkipDisposedSessionCheck` | `PROBE_R1_DISPOSED_SESSION_RESURRECTED_AFTER_RESTART` | **KILLED** (`2815.8 ms`) |
| `R1-MUT-08` | 销毁后接受旧资源响应 | `r1AcceptResourceAfterDispose` | `PROBE_R1_RESOURCE_ACCEPTED_AFTER_DISPOSE` | **KILLED** (`2839.7 ms`) |
| `R1-MUT-09` | 恢复检查点时忽略 `tenantId` | `r1IgnoreTenantIdOnRestore` | `PROBE_R1_RESTORE_IGNORED_TENANT_ID` | **KILLED** (`2769.3 ms`) |
| `R1-MUT-10` | 恢复检查点时忽略 `instanceId` | `r1IgnoreInstanceIdOnRestore` | `PROBE_R1_RESTORE_IGNORED_INSTANCE_ID` | **KILLED** (`2718.4 ms`) |
| `R1-MUT-11` | 无效回执 `rollbackRecoveryMs` 为 `null` 仍放行通过 | 采样候选变异 | `PROBE_R1_VALIDATOR_ACCEPTED_NULL_ROLLBACK_MS` | **KILLED** (`3.5 ms`) |
| `R1-MUT-12` | 将未发生的回滚（缺失时间）默认补记为 `0 ms` | 采样候选变异 | `PROBE_R1_VALIDATOR_COERCED_MISSING_MS_TO_ZERO` | **KILLED** (`1.7 ms`) |
| `R1-MUT-13` | 将 `REJECTED_REVOKED` 统计为回滚成功 | 采样候选变异 | `PROBE_R1_VALIDATOR_COUNTED_REVOKED_AS_ROLLBACK` | **KILLED** (`7.1 ms`) |
| `R1-MUT-14` | CPU 回滚测试替换为普通无操作/瞬时事件 | 采样候选变异 | `PROBE_R1_VALIDATOR_ACCEPTED_NON_CPU_NOOP_EVENT` | **KILLED** (`0.6 ms`) |
| `R1-MUT-15` | 报告声明回滚成功但状态未恢复（残留脏值 `999`） | 采样候选变异 | `PROBE_R1_VALIDATOR_ACCEPTED_DIRTY_POST_STATE` | **KILLED** (`0.6 ms`) |

- **实测合计**：`productionRuntimeBaselinePassed = true`、`productionValidatorBaselinePassed = true`，`20 / 20`（原有）+ `15 / 15`（新增 R1）= **`35 / 35`（`100%` 击杀率，`survivedMutants = 0`）**。

---

## 9. 全量回归验证摘要

以下对照修复前基线与 R1 修复后最新全量门禁 [phase03_validation_report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/phase03_validation_report.json)（`2027-01-02T09:07:25Z`，**`10 / 10 PASS`**）：

| 回归套件 | 修复前基线证据 | R1 修复后实测复跑状态 |
| :--- | :--- | :---: |
| `@campus-shopping/intelligent-ui-compiler` (`typecheck` + `npm test`, 零源码改动保持 Phase 02 冻结基线) | `27/27 PASS`（`19.693 s`） | **`27 / 27 PASS`**（`19.042 s`） |
| 8 份 Phase 02 交接样本 + 19B 增量补丁与完整清单等价 | `PASS`（`424.9 ms`） | **`PASS`**（`510.7 ms`） |
| 20 项通用性、状态保护、屏障、事务与资源测试 | `PASS`（`233.9 ms`） | **`PASS`**（`280.0 ms`） |
| 1,000 步确定性 PRNG 状态演化差分（`seed=20270102`） | `PASS`（`354.3 ms`） | **`PASS`**（`404.4 ms`） |
| 50 周期零泄漏基线 + OS Worker 外部看门狗灾难恢复 | `PASS`（`893.8 ms`） | **`PASS`**（`1037.7 ms`） |
| 16 项安全边界与故障注入（[security-and-fault-injection-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/security-and-fault-injection-report.json)） | `16/16 PASS`，`anyUnauthorizedSideEffect = false` | **`16 / 16 PASS`**（`976.6 ms`，`0` 越权副作用） |
| 原有 20 项 + R1 新增 15 项反作弊变异门禁 | `20/20 KILLED`（`100%`） | **`35 / 35 KILLED`**（`20/20` + `15/15 = 100%`） |
| 真实 Chromium 核心用例（`C01`–`C04`, `H03`, `F04` + 流中 **`314`** 补丁保持 `count = 7`、`initCalls = 1`） | `PASS`（`Chromium 148.0.7778.96`, `WASM=528,551 B`, `pageErrorCount=0`, 10 张截图） | **`PASS`**（`4.619 s`，`C01`–`C04`/`H03`/`F04` 全过，`314` 补丁状态恒为 `7`） |
| R1 40 项闭包/生命周期 E2E + Chromium 3 连重启 + 真实指针滑块拖拽 | 新增套件 | **`PASS`**（`16.655 s`，`PartA=2/2`, `P101=20/20`, `P102=20/20`, `PartD=true`, `page:0, console:0`） |
| 能力矩阵与仓库发布门禁（`verify_capability_matrix.py` + `verify-release.py`） | `PASS`（16 能力 / 13 阶段，静态边界 0 错误） | **`PASS`**（16 能力 / 13 阶段，519 Java / 242 SQL 静态边界 `0` 错误） |

---

## 10. 实测 Chromium 性能指标与原始样本引用

以下右列全部取自 R1 修复后在真实 `Chromium 148.0.7778.96` + Dedicated Web Worker + QuickJS-NG 0.12.1 WASM 下最新实跑生成的 [performance-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/performance-report.json)（`2027-01-02T09:07:20Z`）与 [performance-samples.csv](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/performance-samples.csv)（启用 `STRICT_RECEIPT_VALIDATION_NO_NULLISH_ZERO_COERCION` 与回滚后闭包 `tmp.n` 探针复验）：

| 核心指标（原始 JSON/CSV 全量留存，零异常值剔除） | 修复前基线参考（ms） | R1 修复后实测（ms） | 目标 / 口径 |
| :--- | :---: | :---: | :--- |
| `wasm_load_ms` (`P50` / `P95` / `Max`) | `P50 = 7.9` | `P50 = 8.9`, `P95 = 9.8`, `Max = 10.3` | 基线对比（`N = 30`, `failureCount = 0`） |
| `single_discrete_click_worker_roundtrip_ms` (`P50` / `P95` / `Max`) | `P50 = 0.7` | `P50 = 0.8`, `P95 = 1.2`, `Max = 1.6` | Worker 往返（`N = 60`, 非 Phase 06 Event-to-Paint） |
| `normal_exception_execution_ms` (`P50` / `P95` / `Max`) | 新增分项报告 | `P50 = 0.3`, `P95 = 0.5`, `Max = 0.6` | 普通抛错前置执行耗时（`N = 50`, `failureCount = 0`） |
| **`normal_exception_rollback_recovery_ms`** (`P50` / `P95` / `Max` / `failureCount`) | `P50 = 0.0`, `Max = 0.1` | **`P50 = 0.2`, `P95 = 0.2`, `Max = 0.3` (`failureCount = 0`, `missing = 0`)** | **PASS（`< 15 ms` 冻结目标，含闭包回滚复验）** |
| `normal_exception_user_perceived_total_ms` (`P50` / `P95` / `Max`) | `P50 = 0.4` | `P50 = 1.8`, `P95 = 5.3`, `Max = 10.8` | 普通异常用户感知总耗时（独立报告） |
| `cpu_timeout_execution_ms` (`P50` / `P95` / `Max`) | 新增分项报告 | `P50 = 150.4`, `P95 = 150.5`, `Max = 150.5` | 真实 `150 ms` QuickJS CPU 中断前置执行耗时（`N = 15`） |
| **`cpu_timeout_rollback_recovery_ms`** (`P50` / `P95` / `Max` / `failureCount`) | `P50 = 0.2`, `Max = 0.3` | **`P50 = 0.2`, `P95 = 0.4`, `Max = 0.4` (`failureCount = 0`, `missing = 0`)** | **PASS（`< 15 ms` 冻结目标，不含前置 `150 ms`）** |
| `cpu_timeout_user_perceived_total_ms` (`P50` / `P95` / `Max`) | `P50 = 151.9` | `P50 = 152.0`, `P95 = 152.6`, `Max = 152.6` | CPU 超时用户感知总耗时（独立报告） |
| `worker_forced_watchdog_disaster_recovery_ms` (`P50` / `P95` / `Max`) | `P50 = 141.3` | `P50 = 222.4`, `P95 = 231.0`, `Max = 231.0` | 外部 Watchdog 灾难重启恢复（绝不混充普通回滚） |
| 100 周期销毁后 `liveVmCount` / `liveContextCount` / `liveHandleCount` | `0 / 0 / 0` | **`0 / 0 / 0`**（活跃 VM 堆恒为 `298,450` B，`0` 漂移） | 零持续泄漏（累计显式释放句柄 `6,094`） |
| 主线程长任务数 `mainThreadLongTaskCount` | `0` | **`0`** | 零主线程阻塞 |

- **原始样本引用**：[performance-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/performance-report.json)、[performance-samples.csv](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/performance-samples.csv)（[17-performance-report.md](./17-performance-report.md) 已同步更新至同一轮 `2027-01-02T09:07:20Z` 实测快照）。

---

## 11. 已知局限与 Phase 04 Reconciler 交接边界

- **标签**：`[ENGINEERING_INFERENCE]` + `[PROJECT_DECISION]`
- **诚实边界声明（不宣称“绝对安全”或“完美零缺陷”）**：
  1. **WebAssembly 线性内存“只增不缩”语义**：单 Worker 硬限制为 `48 MiB`，极端重型会话触发页扩张后须通过销毁并重建 Dedicated Web Worker 才能将页归还操作系统（详见 [19-known-limitations.md](./19-known-limitations.md)）。
  2. **墙钟 CPU 中断受 OS 调度抖动影响**：`cpuTimeSliceMs = 150 ms` 基于 `performance.now()`，宿主极高负载下可能对接近边界的合法脚本触发误中断；精确指令计数方案留待后续跨平台压测评估。
  3. **动态反射与宿主逃逸纵深边界**：尽管已叠加 QuickJS-NG WASM 字节码隔离、Worker 启动后网络/存储自锁、递归只读代理及事务化闭包堆，但无法在未接入 Phase 11 外部红队模糊测试前宣称抵御全部未知引擎级漏洞（如潜在 WASM/QuickJS C 内核缺陷）；安全策略始终依赖多层防御与服务端权威交易校验。
  4. **生命周期墓碑持久化范围**：当前 `disposedSessionIds` 权威存在于单个 `BrowserRuntimeHost` 内存及同步至其 Worker；跨浏览器标签页刷新或服务端重新加载同一消息会话时的墓碑与已撤销事件集合持久化，留待 Phase 06 / Phase 09 与服务端会话存储统一闭环。
  5. **Phase 04 Reconciler 交接边界**：Phase 03 仅交付不可变 `SafeRuntimeEvaluationOutput`（`iui-runtime-output/1.0`，见 [18-phase-04-reconciler-contract.md](./18-phase-04-reconciler-contract.md)）；`Map<ScopedNodeId, NodeEntry>` $O(1)$ 索引、LIS 兄弟最小移动重排、动态 `text`/`fragment` 父前缀去撞车改造、组件焦点/光标保持及正式 Vue 3 组件系统分别归属 **Phase 04** 与 **Phase 05**。

---

## 12. 可复现 CLI 入口

```bash
# 1. Phase 03 全量一键离线与真实浏览器验收门禁
python -X utf8 scripts/intelligent-ui-reconstruction/phase-03/verify_all.py

# 2. 独立运行 R1 新增 15 项反作弊变异套件（输出 results/r1-mutation-report.json）
node scripts/intelligent-ui-reconstruction/phase-03/src/run_r1_mutation_suite.mjs

# 3. 独立运行原有 20 项反作弊变异套件（输出 results/mutation-report.json）
node scripts/intelligent-ui-reconstruction/phase-03/src/run_mutation_suite.mjs

# 4. 独立运行安全边界与故障注入测试（输出 results/security-and-fault-injection-report.json）
node scripts/intelligent-ui-reconstruction/phase-03/src/run_security_and_fault_injection.mjs

# 5. 独立运行真实 Chromium 浏览器交互验收（含 C01-C04 / H03 / F04 / 流中 314 补丁）
node scripts/intelligent-ui-reconstruction/phase-03/src/run_playwright_browser_acceptance.mjs

# 6. 独立运行解耦 Chromium + Worker + QuickJS-NG WASM 性能与严格回滚采样基准
node scripts/intelligent-ui-reconstruction/phase-03/src/run_browser_performance_benchmark.mjs

# 7. 重新核对修复前复现脚本（注意：不要用新运行结果覆盖已留存的 r1-pre-fix-reproduction-report.json 基线证据）
node scripts/intelligent-ui-reconstruction/phase-03/src/reproduce_r1_baseline.mjs
```
