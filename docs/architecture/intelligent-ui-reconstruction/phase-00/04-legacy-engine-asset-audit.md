# 04 — 历史自研生成式 UI 引擎逐文件资产审计（Baseline A @ `e8d8f772`）

> **审计对象**：固定基线 A（`e8d8f77253b13c4e954c1ec54917f03e7c74f669`，位于 `PR #163` 删除旧引擎之前）。
> **审计准则**：依据第 7 章全部 10 项强制评估标准，结合真实独立运行（`vitest run` 22 文件 134 用例、`measure_js_parsers.mjs` 1KB–256KB 复杂度实测、Playwright 30 题确定性基准与 72 次真实模型基准），对每个模块给出 `REUSE` / `REFACTOR` / `REBUILD` / `RETIRE` / `UNKNOWN` 明确处置决策（`[Cat-D]`）。

---

## 1. 旧版自研引擎真实调用链 vs 未接入死路径（Section 18 图 #2）

审计发现，Baseline A 仓库内的 `genui-engine/` 实际上包含**两条彼此割裂的管线**。正式商城 `/ai` 路径从未接入 `BlockDeltaAssembler`、`MessageCausalQueue`、`eventBinding.ts` 与 `RenderPatchEnvelope`——这些关键正确性模块仅存在于 `genui-engine/reference/renderer/GenUiHost.vue` 演示工作台中（`[Cat-D]`）。

```mermaid
flowchart TB
  subgraph FormalMall["[现状图 / Current] Baseline A 正式商城运行链路 (IUI_ENGINE != openui)"]
    PyLoop["Python agent_loop.py<br/>SingleStreamInterleavedSplitter (仅支持单个 :::iui 块)"]
    PyLoop -- "HTTP POST /api/compile/session/push" --> NodeSrv["genui-engine/server/index.ts (:4192)<br/>IncrementalCompilerSession + staticVerify"]
    NodeSrv -- "返回 program + delta (Python 丢弃 delta!)" --> PyLoop
    PyLoop -- "SSE artifact_delta 发送完整 ProgramUpdate JSON" --> JavaGw["Java AiStreamEndpoint / AgentTurnOrchestrator"]
    JavaGw --> GuideVue["Guide.vue -> IntelligentUiBlock.vue<br/>硬编码 instanceId='iui-1', 3x JSON深拷贝"]
    GuideVue -- "loadProgram / dispatchEvent (snapshot全量树, 无队列/无重绑定)" --> Sched["sharedClient.ts -> scheduler.ts<br/>lane永久锁死在 streaming Worker"]
    Sched --> QJS["sandbox.worker.ts -> quickjsSandbox.ts<br/>QuickJS-NG WASM (16MB / 150ms, 超时永久墓碑化)"]
    QJS -- "全量 RenderInstruction.tree" --> HostRec["HostReconciler -> GenUiNodeRenderer.vue<br/>失败时 else rootTree=inst.tree 破坏序列同步"]
    HostRec --> VuePrims["frontend/src/genui/iui/renderer/primitives/*<br/>31个 Iui*.vue + Chart.js + Lucide"]
  end

  subgraph DeadRef["[现状图 / Current] 仅存在于 reference / demo 的未接入链路 (正式商城 0% 调用)"]
    DemoUI["demo/App.vue & ChatWorkbench.vue"] --> GenHost["reference/renderer/GenUiHost.vue"]
    GenHost --> CausalQ["runtime/eventQueue.ts (MessageCausalQueue 因果屏障)"]
    GenHost --> EvtBind["runtime/eventBinding.ts (流式版本升级事件重绑定)"]
    GenHost --> DeltaAsm["compiler/delta.ts (BlockDeltaAssembler 增量组装)"]
    DemoUI --> GenSvc["server/generationService.ts + generation/*"]
    RefComp["reference/compiler/{index,tokenizer}.ts (仅单测调用)"]
  end
```

---

## 2. 编译器与语言层逐文件 10 维审计（`genui-engine/compiler/*` & `reference/compiler/*`）

### 2.1 `genui-engine/compiler/session.ts`（871 行）
- **核心符号**：`IncrementalCompilerSession`（`L74–L861`）、`compileCompleteSource`（`L863–L870`）、`measureJsxDepth`（`L232–L268`）。
- **10 维审计结果**：
  1. **正式运行路径**：`#152–#158` 正式在线运行（经 `:4192/api/compile/session/push`）；`#161` 未设 `IUI_ENGINE=openui` 时仍走此路径。
  2. **Reference 依赖倒置**：虽位于正式 `compiler/`，但 `L29–L30` 直接依赖 `../reference/compiler/markdown.ts` 与 `../reference/compiler/jsTransform.ts`。
  3. **OpenAI 公开架构符合度**：部分符合——支持 `TextDecoder('utf-8', { stream: true })` 跨字节分片安全解码、未闭合 `:::js` 暂缓执行（`JS_INCOMPLETE_DEFERRED`）与未闭合 JSX 自动补全展示；但上游 Python 只喂入单个 `:::iui` 块内部文本，且 `<AsyncResource>` 仅收集元数据未实现服务端提前异步预取。
  4. **伪增量实证**：对已闭合历史块有 `committedBlocks` 缓存，但在**单一活跃根 `<Stack>`/`<Box>` 块流式增长期间（占真实导购 UI 70%–90% 时长）完全退化为全量重解析**，且每帧执行 `utf8ByteLength(this.buffer)`、`wrapAssembledProgram` 全量拼接、`computeContentHash` 全量哈希与 `JSON.stringify(program)`。
  5. **时间/空间复杂度**：单帧 $O(N + L \cdot M)$，整场流式 $K = N/B$ 个固定分片在未闭合根标签内经三重嵌套循环（外层分片 $K$ × 中层 `scanner.ts:498-509` 逐行 $l_k$ × 内层 `analyzeJsxFragment(L112-244)` 从 `0..collected.length` 重扫）严格推导为 **$\Theta(N^3 / (B \cdot c))$**。经 R1 `results/v2/p00_reproductions_v2.json` 操作计数实证：`1KB`（`exactScannerCharVisits = 12,763`，`49.36ms`）-> `4KB`（`311,198`，操作对数斜率 `2.372`）-> `16KB`（`17,166,057`，**操作对数斜率 `2.899`**，墙钟耗时斜率 `1.75` 因 Babel 固定开销）-> **`64KB` 与 `256KB` 触发 `12s` 夹具安全上限主动中止（`HARNESS_12S_SAFETY_ABORT_NOT_BROWSER_FREEZE_OR_CRASH`）**；多闭合块 `256KB` 模式下进程内累计序列化 `ProgramUpdate` JSON 体积达 **`351.45 MB`**（与实测回环 TCP 字节严格区分，见 `06-reproduction-results.md`）。
  6. **状态覆盖/冲突风险**：跨块共享扁平 `usedStateKeys` 集合；`measureJsxDepth`（`L255`）使用裸 `raw.indexOf('>', i)` 未追踪 `{...}` 表达式深度，遇到 `<Box tone={a > b ? "danger" : "neutral"}>` 会提前截断标签扫描。
  7. **异常恢复能力**：具备 `preserveLastValid()` 回退上一合法帧，已闭合损坏 JSX 降级为 `<Alert>` 节点。
  8. **测试真实性**：`incremental-compiler.test.ts` 覆盖了 5 种分片等价性，但缺少 `>` 比较符属性测试与大体积渐进复杂度门禁，且 500ms 墙钟 `compileTimeoutMs` 在并发负载下易误触发 `COMPILE_TIMEOUT`。
  9. **商城业务耦合**：通过 `wrapAssembledProgram` 硬编码注入 `__CATALOG__`、`getCatalog`、`syncProposalDraft`。
  10. **独立可复现性**：在 `baseline-a/genui-engine` 中可独立通过 `tsc --noEmit` 与 Vitest。
- **处置决策**：**`REBUILD`**（必须重建为真正游标式 $O(\Delta n)$ 增量词法/AST 编译器，输出增量块/语句补丁而非每帧全量拼接程序）。

### 2.2 `genui-engine/compiler/scanner.ts`（718 行）
- **核心符号**：`scanIncrementalTail`（`L409–L717`）、`analyzeJsxFragment`（`L100–L305`）、`autoCloseJsxStream`（`L311–L339`）。
- **10 维审计关键证据**：
  - **正式路径**：被 `session.ts:605` 正式调用。
  - **$\Theta(N^3 / (B \cdot c))$ 根因定位（`L498–L521`）**：在扫描未闭合 JSX 块时，`while (true)` 每追加一行就对整个累积字符串 `collected` 从下标 `0` 重新调用 `analyzeJsxFragment(collected)`（单次 `scanIncrementalTail` 字符访问量为 $O(L \cdot M)$，叠加 $K = N/B$ 次流式分片即精确构成 $\Theta(N^3 / (B \cdot c))$，已由 `results/v2/p00_reproductions_v2.json` 中 `exactScannerCharVisits` 实测操作计数斜率 `2.899` 证明）。
  - **换行与边界缺陷**：块类型识别（```` ``` ````、`:::js`、顶层 `<Tag`）按行切分，未闭合单行标签虽能无换行调用 `autoCloseJsxStream`，但多段块切换依赖行边界。
- **处置决策**：**`REBUILD`**（必须用持久化词法/标签栈状态机替代按行从 0 重扫的 `analyzeJsxFragment(collected)` 循环）。

### 2.3 `genui-engine/compiler/staticVerify.ts`（395 行）
- **核心符号**：`staticVerifyCompiledProgram`（`L127–L394`）、`findClosestMatch`（`L56–L84`）、`evalStaticString`（`L98–L118`）。
- **10 维审计关键证据**：
  - `#154` 引入并正式运行于 `:4192` 编译服务，实现了**服务端零模型 JS 执行（`executesModelJs: false`）**的白名单组件、属性、事件、`FORBIDDEN_PROP_KEYS`、`javascript:`/`data:` URL 与 SVG 危险涂刷拦截，并提供 Levenshtein 最近似命名修复提示（供单次自愈修复使用）。
  - **缺陷**：当前对每帧完整组装后的 `program.code` 重新跑全量 `@babel/parser`（$O(N)$），需改为按新增/变更 AST 块增量静态校验，并剥离少量商城专属属性耦合。
- **处置决策**：**`REFACTOR`**。

### 2.4 `genui-engine/compiler/delta.ts`（296 行）与 `diagnostics.ts`（105 行）
- **核心符号**：`BlockDeltaAssembler`、`BlockDeltaUpdate`、`computeDeltaHash`、`wrapAssembledProgram`；`CompilerDiagnostic`、`offsetToLocation`。
- **10 维审计关键证据**：
  - `BlockDeltaAssembler` 具备严格的单调版本号、乱序缓冲队列（`pendingByVersion`）、缺帧检测与 FNV-1a 内容哈希校验（`delta-protocol.test.ts` 验证通过），**但 Python `agent_loop.py` 丢弃了 `compiled["delta"]`，导致 `BlockDeltaAssembler` 在正式商城中 0% 被调用**。
  - `wrapAssembledProgram` 硬编码注入了商城全局变量（`__CATALOG__`、`syncProposalDraft`），且将所有块拼成单一整包函数字符串。
- **处置决策**：**`REFACTOR`**（保留 `BlockDeltaAssembler` 的版本/乱序/哈希状态机与 `CompilerDiagnostic` 结构；移除 `wrapAssembledProgram` 中的商城全局硬编码，改为按模块/块增量更新）。

### 2.5 `genui-engine/reference/compiler/*`、`generation/*`、`server/*`
| 文件路径 | 核心符号 | 正式运行路径 | 关键审计发现 | 处置决策 |
| :--- | :--- | :---: | :--- | :---: |
| `genui-engine/reference/compiler/jsTransform.ts` | `compileJsLogicBlock`, `compileJsxBlock`, `assertSafeAst` | **是**（被 `session.ts` 引用） | 负责 `useState -> __useState("var:x")` 语义键改写与 AST 危险标识符拦截（阻断 `eval`/`Function`/`fetch`/`constructor`/`__proto__`）；但全量 Babel 重解析且原始组件 `__key` 漏传父容器栈 `__containerStack` | **`REBUILD`** |
| `genui-engine/reference/compiler/markdown.ts` | `compileMarkdownBlock`, `compileInterpolatedText` | 边缘（Python 已预先剥离文本） | 基于 `marked` 将 Markdown 转为 `<Prose>`/`<Heading>` VNode，耦合全量 VNode 重建 | **`REBUILD`** |
| `genui-engine/reference/compiler/index.ts` & `tokenizer.ts` | `ReferenceCompilerSession`, `scanIncrementalBlocks` | **否（0%）** | Phase 01 早期原型，已被 `compiler/session.ts` 与 `scanner.ts` 取代 | **`RETIRE`** |
| `genui-engine/generation/{promptContract,sessionProtocol}.ts` | `buildGenerationSystemPrompt`, `GenerationSseEnvelope` | **否（0%）** | Phase 05 独立工作台协议，正式商城由 Python `agent_loop.py` 驱动 | **`RETIRE`** |
| `genui-engine/server/{index,client,generationService,generationClient,providers}.ts` | `createCompileServer`, `GenerationSessionService` | 部分（仅 `/api/compile/session/*` 3 个路由） | 额外引入 `genui:4192` Node 容器跨进程 HTTP 往返；未来应内聚为单一无状态编译库/原生扩展或紧耦合流管线，淘汰死工作台服务 | **`RETIRE`** |

---

## 3. 客户端隔离运行时与沙箱逐文件 10 维审计（`genui-engine/runtime/*` & `frontend/src/genui/iui/*`）

### 3.1 `genui-engine/runtime/quickjsSandbox.ts`（1,913 行）
- **核心符号**：`QuickJsSandboxHost`（`L775–L1913`）、`SANDBOX_BOOTSTRAP_JS`（`L105–L722`）。
- **10 维审计结果**：
  1. **正式运行路径**：`#152–#158` 正式打包进 Vite ES Web Worker 运行；Baseline A（`#161`）在 `isOpenUiMode === false` 时运行，且即使在 OpenUI 模式下也被 `Guide.vue:1124` 预热。
  2. **OpenAI 架构符合度**：高度契合 Isolated Client Runtime 核心特征——基于 `quickjs-emscripten-core@0.32.0` + `@jitl/quickjs-ng-wasmfile-release-sync@0.32.0`，每个 5 元 `StateIdentity` 独占 `QuickJSRuntime` + `QuickJSContext`，硬性限制 `16 MiB` 内存、`512 KiB` 调用栈、`150 ms` CPU 中断句柄；冻结 `Object.prototype` / `Array.prototype`，捕获并立即 `delete globalThis.__hostInvokeCapability`，沙箱内 `window`/`document`/`fetch`/`localStorage` 全部为 `undefined`。在 `C01`（三滑块比例锁定分配）、`C03`（撤销/重做栈）、`C04`（动态权重重排）、`H03`（非线性满减悬崖）基准测试中**100% 真实编译并正确执行交互算法**。
  3. **已定位的 6 项具体缺陷**：
     - **缺陷 1（P0 — `F04` 实测复现）**：当触发 `150ms` CPU 超时或 `16MB` OOM 时，`handleIsolateError`（`L1092–L1096`）将消息永久加入墓碑集合（`preservedLastValid: false`），后续所有用户点击均报错 `MESSAGE_DISPOSED`，而非回滚至最近健康检查点。
     - **缺陷 2（P1 — 句柄泄漏风险）**：`restoreFromCheckpoint`（`L1445`）、`dispatchEvent`（`L1630`）、`patchAsyncResource`（`L1722`）、`applyAuthorityToIsolate`（`L1870`）在调用 `vm.newString(...)` 时缺少 `try/finally`，若恰逢 16MB 堆耗尽抛错会泄漏 `QuickJSHandle` 引用计数。
     - **缺陷 3（P1 — 旁路状态未回滚）**：`__proposalDraft` 与 `__proposalBudgetCent`（`L117–L118, L609–L615`）独立于 `__state` 存储，事件处理器调用 `syncProposalDraft` 后抛错时不会回滚旁路草稿。
     - **缺陷 4（P1 — $O(M^2)$ 深度冻结）**：`__deepFreeze(parsed, [])` 使用 `seen.indexOf(obj)`（`L256`），对嵌套权威快照呈二次方扫描。
     - **缺陷 5（P1 — 原始节点父容器作用域缺失）**：`__scopeKey`（局部函数组件）包含 `__containerStack`，但原始组件 `__key`（`L136–L152`）忽略 `__containerStack`，导致无 key 父容器下复用辅助函数返回的 `<Input key="sku1">` 退化为 `#1` 渲染序后缀。
     - **缺陷 6（架构解耦）**：沙箱引导脚本直接内嵌了商城专属 `__authority`、`syncProposalDraft` 与 `Fn.formatYuan`。
- **处置决策**：**`REFACTOR`**（保留 QuickJS-NG WASM 隔离执行、双阶段提交与语义键 `__useState` 核心，修复超时检查点回滚、`try/finally` 句柄释放、父容器 `__key` 作用域，并将商城业务能力抽离为标准宿主 Capability 接口）。

### 3.2 `genui-engine/runtime/scheduler.ts`（1,006 行）与 `sandbox.worker.ts`（189 行）
- **10 维审计关键证据**：
  - 实现了 `Priority 0 (用户事件) > Priority 1 (异步资源) > Priority 2 (流式代码更新)` 优先级调度、16 活跃实例 LRU 休眠快照导出、40 累计实例自动回收 Worker 与 800ms 看门狗。
  - **关键缺陷**：
    1. **Lane 永久锁死 Bug（`scheduler.ts:655–656`）**：`const targetLane = existing?.lane ?? this.resolveLane(options?.lane)` 导致任何经历过流式帧的消息在流结束后永远停留在 `streaming` Worker，无法迁移至 `interactive` Worker，破坏了双通道故障隔离；
    2. **权威快照恢复丢失（`scheduler.ts:729–756`）**：`setAuthority()` 未同步更新 `rec.lastProgram.authority`，Worker 崩溃或休眠唤醒后会回退至旧价格/旧库存快照；
    3. **双倍 IPC 往返（`scheduler.ts:587–600`）**：每次 `loadProgram` 和 `dispatchEvent` 成功后立即追加一次 `exportCheckpoint` Worker 往返；
    4. **同源 Worker 全局网络 API 未显式封闭**：`sandbox.worker.ts` 启动时未主动置空 `self.fetch` / `self.WebSocket` / `self.indexedDB`（纵深防御缺口）。
- **处置决策**：**`REFACTOR`**。

### 3.3 `genui-engine/runtime/eventQueue.ts`（150 行）与 `eventBinding.ts`（286 行）
- **`eventQueue.ts`（`MessageCausalQueue`）**：零业务耦合的每消息 FIFO 因果屏障队列——连续滑块事件在未跨越离散点击/版本屏障时原地合并（$O(1)$），一旦出现离散按钮点击立即 `sealBarrier()` 封存前置滑块终值，严防“先调滑块再点确认，确认读到旧值或滑块越过确认屏障”。`p0-01-coalesce-barrier.test.ts` 验证完备。虽此前漏接正式宿主，代码本身可直接复用 -> **`REUSE`**。
- **`eventBinding.ts`**：解决流式版本从 `vK` 升至 `vK+1` 时在途用户事件的重绑定（连续控件按语义指纹重绑、离散按钮按前置逻辑哈希安全重绑），但当前通过正则抓取 `// blk-N` 注释和 `__key(...)` 源码切片，且 `CONTINUOUS_INPUT_EVENTS` 漏列了 `Tabs`/`Switch`/`Segmented`/`Stepper` -> **`REFACTOR`**（改为消费编译器输出的结构化处理函数签名表）。

### 3.4 `frontend/src/genui/iui/IntelligentUiBlock.vue`（830 行）与 `sharedClient.ts`（189 行）
- **`IntelligentUiBlock.vue`**：
  - 混杂了 OpenUI React Island、QuickJS Worker 宿主和商城购物车确认栏三套职责；
  - `L123–L139` 硬编码 `instanceId: 'iui-1'` 并忽略 `block.id`，同一消息内若出现两个 UI 块将直接撞击同一 QuickJS 实例；
  - 完全漏接 `MessageCausalQueue`、`eventBinding.ts` 与 `RenderPatchEnvelope`；
  - `L448–L450` 在 `HostReconciler` 校验拒绝时强行执行 `else { rootTree.value = inst.tree }`，破坏序列号同步导致后续每帧退化为全树替换；
  - `L507–L513` 每次同步在主线程执行 3 次 `JSON.parse(JSON.stringify(...))`。
  - **处置决策**：**`REBUILD`**（拆分为零业务耦合的 `IsolatedUiHost.vue` 内核 + 轻量商城交易确认外层适配器）。
- **`sharedClient.ts`**：引用计数 Worker 池与 1.5s 重挂载宽限期合理，但 15s 空闲终止会清空全部内存检查点且在 OpenUI 模式下被无条件持有 -> **`REFACTOR`**。

---

## 4. 协议、Reconciler 与组件渲染层审计（`genui-engine/protocol/*` & `renderer/*`）

| 模块路径 | 核心符号 | 正式路径 | 关键审计证据与复杂度 | 处置决策 |
| :--- | :--- | :---: | :--- | :---: |
| `genui-engine/protocol/identity.ts` | `StateIdentity`, `isolateKeyOf`, `buildScopedStateKey` | **是** | 5 元组 JSON 数组序列化防分隔符注入（$O(1)$），零商城耦合 | **`REUSE`** |
| `genui-engine/protocol/reconciler.ts` | `diffTrees`, `applyPatches`, `HostReconciler` | **是** | CoW 结构共享保留 `99/100` 未变兄弟引用，**但存在三大结构缺陷**：(1) `applyPatches` 每个补丁调 `findNodePath` 全树 DFS（**$O(k \cdot N)$**）；(2) 每帧执行全树 `validateRenderTree` + `canonicalizeTree` 排序哈希（**$O(N \cdot P \log P)$**）；(3) 要求 `VNode.id` 全局唯一，不同父节点相同 key 触发 `hasDuplicateNodeIdsInTree` 强制退化为 `REPLACE_ROOT` | **`REBUILD`** |
| `genui-engine/protocol/catalog.ts` & `validator.ts` & `messages.ts` | `ALLOWED_COMPONENTS` (39), `FORBIDDEN_PROP_KEYS`, `validateRenderTree` | **是** | 39 个零属性默认值原子组件目录与 XSS/原型污染/SVG 涂刷安全白名单扎实；但 `messages.ts` 硬耦合了 `AuthoritySnapshot` 与 `proposalBudgetCent` | **`REFACTOR`** |
| `frontend/src/genui/iui/renderer/*`（37 文件） | `GenUiNodeRenderer.vue` + 34 个 `Iui*.vue` + `useChartJs.ts` | **是** | 原生 Vue 3 原子组件实现（无 React 19 双框架开销），`D04` 跨父组件同 key 隔离实测通过；需修复 HTML `:id` 跨消息全局重名、`onErrorCaptured` `localError` 不自愈，以及 `IuiInput`/`IuiSlider` 失焦回声细节 | **`REFACTOR`** |
| `genui-engine/reference/renderer/GenUiHost.vue` | `GenUiHost.vue` | **否（仅 demo）** | 唯一正确接通 `MessageCausalQueue` + `eventBinding` + `patch` 信封 + 快照自愈的参考宿主，应提炼为正式内核蓝本 | **`REFACTOR`** |
| `genui-engine/reference/renderer/primitives/IuiHtmlSandbox.vue` | `IuiHtmlSandbox.vue` | **否（#154 已禁用）** | 使用 `<iframe sandbox="allow-scripts" :srcdoc>` 直接拼接 `${props.html}${resizeScript}`，缺乏独立 origin、CSP 与脚本配额隔离 | **`RETIRE`** |
| `genui-engine/tests/*`（22 个测试文件，134 用例） | `reconciler-differential.test.ts`, `component-instance-state.test.ts`, `p0-01-coalesce-barrier.test.ts` 等 | 测试资产 | 实测 `134/134` 全部通过；250 步随机树差分、100 实例作用域隔离、WASM 真实 OOM/CPU 中断测试极具价值，但缺乏真实浏览器 DOM 焦点与正式宿主接线测试 | **`REFACTOR`** |
