# 12 — 历史与现有资产五类处置决策总账（REUSE / REFACTOR / REBUILD / RETIRE / UNKNOWN）

> **决策准则**：严格依据第 7 章与第 15 章冻结目标架构（`Server-side Compiler -> Isolated Client Runtime -> Platform-native Renderer`），每项处置均绑定具体源码路径、核心符号、实测证据与工程原因；既不因代码已存在而盲目复用，也不因曾被 `#163` 删除或实现复杂而草率废弃（`[Cat-D]`）。

---

## 1. 处置统计总览

| 处置类别 | 定义 | 模块组数量 | 代表性核心资产 |
| :---: | :--- | :---: | :--- |
| **`REUSE`** | 经源码与实测双重验证核心正确、零业务污染，可直接复入目标架构 | **4** | `protocol/identity.ts`（5元组隔离）、`runtime/eventQueue.ts`（因果屏障）、Java 交易权威与 `drf-sig-v3` 签名链、Phase 00 负向检验行为 Oracle |
| **`REFACTOR`** | 核心机制与目标架构一致，存在已定位的具体缺陷或业务耦合，局部重构加固后复用 | **10** | `runtime/quickjsSandbox.ts`、`scheduler.ts`、`sandbox.worker.ts`、`compiler/staticVerify.ts`、`compiler/delta.ts`（乱序重组状态机）、34 个 Vue 3 原生 `Iui*.vue` 原语、`authorityGuard` 价格防篡改规则、PR `#171` 反过度设计提示词准则 |
| **`REBUILD`** | 现有实现存在复杂度退化（$O(N^2)$–$O(N^3)$）、单块死锁或架构方向冲突，必须按新规范重建 | **7** | `compiler/session.ts`、`compiler/scanner.ts`、`jsTransform.ts`、`protocol/reconciler.ts`、Python `SingleStreamInterleavedSplitter`、`IntelligentUiBlock.vue` 宿主外壳、`Guide.vue` 流式到终态消息块生命周期 |
| **`RETIRE`** | 仅属历史演示死代码、已被证明不安全、或与三层原生目标架构冲突的过渡依赖，在对应阶段退役 | **9** | `reference/compiler/{index,tokenizer}.ts`、`generation/*`、`server/{index,generation*}`（`:4192` 容器）、`IuiHtmlSandbox.vue`、4 个胖 `Campus*` 微工具、`@openuidev/*` + React 19 双框架栈（**严禁在 Phase 05 切流；须至 Phase 12 综合独立验收通过并获明确批准后方可退役**） |
| **`UNKNOWN`** | 缺少跨端或特定实现形态对比数据，需在 Phase 01–03 专项基准后定夺 | **2** | Python 进程内增量编译器宿主语言绑定形态（Phase 02）、QuickJS 指令级 vs 墙钟中断跨平台抖动阈值（Phase 03） |

---

## 2. 逐模块处置明细台账

### 2.1 `REUSE`（直接复用资产）

| 来源基线与精确路径 | 核心符号 | 验证证据 | 直接复用原因 |
| :--- | :--- | :--- | :--- |
| **Baseline A**：`genui-engine/protocol/identity.ts` (`L17–L127`) | `StateIdentity`, `createStateIdentity`, `isolateKeyOf`, `buildScopedStateKey` | `protocol.test.ts` + `component-instance-state.test.ts` 通过；$O(1)$ JSON 元组防分隔符注入 | 零业务耦合、边界严密的 5 元组实例身份模型，直接满足多租户、多会话、单消息多 UI 块隔离需求 |
| **Baseline A**：`genui-engine/runtime/eventQueue.ts` (`L30–L150`) & `runtime/index.ts` | `MessageCausalQueue` (`sealBarrier`, `enqueueBarrier`, `enqueueContinuous`) | `p0-01-coalesce-barrier.test.ts` 全部通过；$O(1)$ 队尾合并与硬屏障 | 150 行纯 TypeScript 无外部依赖，彻底解决连续滑块拖拽与离散确认点击之间的异步竞态；此前问题仅在于正式宿主漏接而非模块缺陷 |
| **Baseline B / C**：`campus-shopping-case/.../AgentToolGateway.java` & `ProposalConfirmationCaseImpl.java` | `commitRecommendationDraft`, `signLockedDraft` (`drf-sig-v3`), `verifyAndRecoverSignedDraft`, `ProposalConfirmationCaseImpl.confirm` | `E01–E04`、`H05` 确定性测试与 Maven 门禁验证通过 | Java/MySQL 唯一交易写权威、确定性加锁顺序、1分钱改价（`quoteVersion`）与零库存实时拦截完全符合最高安全约束 |
| **Phase 00 新增（R1 升级）**：`scripts/intelligent-ui-reconstruction/phase-00/oracle.py` & `test_oracle_negative.py` | `verify_proportional_three_sliders_browser`, `evaluate_live_interaction_semantics`, `run_negative_self_tests` 等 | `results/v2/oracle_negative_tests_v2.json`（16/16 欺骗陷阱拒绝，含外部 E01/H03 反例通过真实入口；2/2 正向通过） | 杜绝静态关键词/空壳按钮误判的可执行行为验收基石，直接作为 Phase 01–12 准入门禁 |

---

### 2.2 `REFACTOR`（核心正确、局部重构加固后复用）

| 来源基线与精确路径 | 核心符号 | 必须修复的具体问题（证据定位） | 目标阶段 |
| :--- | :--- | :--- | :---: |
| **Baseline A**：`genui-engine/runtime/quickjsSandbox.ts` (`L105–L1913`) | `QuickJsSandboxHost`, `SANDBOX_BOOTSTRAP_JS` | 1. 修复 `L1092` 超时/OOM 永久墓碑化（`F04` FAIL），改为自动恢复最近健康检查点；<br/>2. 为 `L1445/1630/1722/1870` `vm.newString` 补齐 `try/finally` 防 OOM 句柄泄漏；<br/>3. 修复 `L136` 原始组件 `__key` 漏传 `__containerStack`；<br/>4. 修复 `L256` `__deepFreeze` `seen.indexOf` $O(M^2)$ 为 `Set` $O(M)$；<br/>5. 剥离硬编码 `__authority` / `syncProposalDraft` 为通用 Host Capability | Phase 03 |
| **Baseline A**：`genui-engine/runtime/scheduler.ts` (`L1–L1006`) & `sandbox.worker.ts` | `SandboxWorkerClient` | 1. 修复 `scheduler.ts:656` 流结束后永久锁死在 `streaming` Worker 的 Bug；<br/>2. 修复 `setAuthority` 未更新 `rec.lastProgram.authority` 导致崩溃恢复丢失最新价格；<br/>3. 将检查点保留在 Worker 内消除每次操作的第二次 `exportCheckpoint` IPC；<br/>4. 在 `sandbox.worker.ts` 启动时显式封闭 `self.fetch`/`WebSocket`/`indexedDB` | Phase 03 / 11 |
| **Baseline A**：`genui-engine/runtime/eventBinding.ts` (`L21–L286`) | `resolveSemanticRebindEventId`, `resolveSafeDiscreteBindEventId` | 移除对 `// blk-N` 注释与源码切片的脆弱正则抓取，改为消费编译器输出的强类型事件签名表；补齐 `Tabs`/`Switch`/`Segmented`/`Stepper` 连续控件分类 | Phase 03 / 06 |
| **Baseline A**：`frontend/src/genui/iui/sharedClient.ts` (`L1–L189`) | `acquireSharedSandboxClient`, `scheduleIsolateDispose` | 避免非激活态无条件预热 Worker；在 15s 空闲回收 Worker 前将最新状态检查点持久化至宿主会话内存，防止重挂载丢失用户编辑 | Phase 03 / 06 |
| **Baseline A**：`genui-engine/compiler/staticVerify.ts` (`L1–L395`) & `diagnostics.ts` | `staticVerifyCompiledProgram`, `findClosestMatch`, `CompilerDiagnostic` | 由全量拼装代码重解析（$O(N)$）改为针对增量编译 AST 单元的单遍校验；保留零服务端 JS 执行、危险属性拦截与 Levenshtein 修复提示 | Phase 02 |
| **Baseline A**：`genui-engine/compiler/delta.ts` (`L1–L296`) | `BlockDeltaAssembler`, `computeDeltaHash` | 保留版本连续性、乱序缓冲队列与哈希校验状态机；删除 `wrapAssembledProgram` 中商城专属全局变量拼接，并真正接通服务端到前端传输链 | Phase 02 / 06 |
| **Baseline A**：`genui-engine/protocol/{catalog,validator,messages}.ts` & `scripts/sync-protocol-spec.ts` | `ALLOWED_COMPONENTS`, `FORBIDDEN_PROP_KEYS`, `buildProtocolSpec` | 保留 `catalog -> spec.json` 单一事实源生成机制与 XSS/原型污染/SVG 安全白名单；从核心 UI 协议中解耦商城专属 `AuthoritySnapshot` 字段 | Phase 01 / 05 |
| **Baseline A**：`frontend/src/genui/iui/renderer/*`（37 文件）& `reference/renderer/GenUiHost.vue` | `GenUiNodeRenderer.vue`, 34 个 `Iui*.vue`, `useChartJs.ts`, `GenUiHost.vue` | 吸收 `GenUiHost.vue` 的因果队列与补丁接线架构；升级 34 个原生 Vue 3 组件（修复跨消息全局 HTML `:id` 重名、`onErrorCaptured` 不自愈、输入框失焦回声），融合 PR `#171` 的排版视觉细节与薄 `ProductThumb` | Phase 05 |
| **Baseline B / C**：`frontend/src/genui/openui/authorityGuard.ts` & `ai-service/app/iui_authority_guard.py` | `computeAllowedAuthorityNumbers`, `isSafeImageUrl`, `sanitize_prose_with_authority` | 剥离对 OpenUI Lang 行语法的重写耦合，提炼为协议无关的**权威商品数字防幻觉校验器与安全媒体 URL 守卫** | Phase 09 |
| **Baseline C（PR #171）**：`ai-service/app/intelligent_ui.py` & `genui-engine/tests/*` | `policy_qa` 纯文本负向示范、布局原型路由、134 项历史单测核心用例 | 将 PR `#171` 实测有效的反过度设计提示词准则迁移至 MDX-like 提示词；将 250 步随机树差分与 100 实例隔离测试升级为真实挂载 DOM 测试 | Phase 04 / 10 |

---

### 2.3 `REBUILD`（必须按目标规范全新重建）

| 来源路径 | 核心符号 | 无法靠局部修补解决的根本缺陷（实测证据） | 重建目标阶段 |
| :--- | :--- | :--- | :---: |
| `genui-engine/compiler/scanner.ts` & `compiler/session.ts` | `scanIncrementalTail`, `IncrementalCompilerSession` | 活跃根 `<Stack>` 内逐行从 0 重跑 `analyzeJsxFragment`，经源码循环结构与操作计数实证呈 **$\Theta(N^3/(B \cdot c))$**（`4KB->16KB` 操作斜率 `2.899`，64KB/256KB 在 181 片触及 12s 安全中止）；每帧全量 `JSON.stringify` 与 `measureJsxDepth` `>` 误判 | Phase 02（游标式 $O(\Delta n)$ 流式编译器） |
| `genui-engine/reference/compiler/{jsTransform,markdown}.ts` | `compileJsLogicBlock`, `compileJsxBlock`, `compileMarkdownBlock` | 全量 Babel 重解析、缺乏增量块级作用域缓存、原始节点 `__key` 无父容器路径 | Phase 02 |
| `ai-service/app/intelligent_ui.py`（流切分器） | `SingleStreamInterleavedSplitter`, `_OPENUI_ROOT_RE` | 不可逆单向 `lead -> ui -> tail` 状态机（`P00-01` 多块 100% 失败）、`phase="ui"` 死等 `\n`（`P00-02`）、首帧正则三重误判（`P00-03`） | Phase 02 / 06 |
| `genui-engine/protocol/reconciler.ts` | `diffTrees`, `applyPatches`, `HostReconciler` | `findNodePath` 每补丁全树 DFS（$O(k \cdot N)$）、每帧全树排序哈希、全局扁平 `node.id` 遇异父同 key 强制 `REPLACE_ROOT` | Phase 04（$O(1)$ 索引表 + 层次作用域 Reconciler） |
| `frontend/src/genui/iui/IntelligentUiBlock.vue` | `IntelligentUiBlock.vue` | 混杂双引擎与购物车逻辑、硬编码 `instanceId: 'iui-1'`、漏接因果队列、校验失败强覆盖 `rootTree`、3x `JSON.parse(JSON.stringify)` | Phase 05 / 06（通用 `IsolatedUiHost.vue` + 薄业务确认栏） |
| `frontend/src/pages/Guide.vue` & `AgentTurnOrchestrator.java`（消息块组装层） | `liveIuiBlock`, `buildInterleavedLiveIuiBlocks`, `buildArtifactBlocks` | 单槽位 `liveIuiBlock` 无法承载多 UI 块；**经未修改正式 `Guide.vue` 页面实测（`verify_formal_guide_d01.py`），`event: done` 将流中 `.is-streaming-row` 卸载并重挂载为持久化消息（`mounts=2, unmounts=1`），将用户流中调整的滑块值 `165` 重置回 `100`** | Phase 06 / 09（多块数组流 + 稳定 `turnId:instanceId` 零重挂载迁移） |
| `campus-shopping-infrastructure/.../AiEnginePort.java` (`L1086`) & `ai-service/app/main.py` (`L133–L200`) | `toAgentTurnResponse`, `_record_provenance` | Java 硬编码 `diagnostics = null` 抹除全部模型诊断；Python `meta_sink.clear()` 抹除失败重试记录且优先用静态配置覆盖真实 `response.model`（`P00-07`） | Phase 07 / 09（端到端真实模型溯源信封） |

---

### 2.4 `RETIRE`（明确淘汰与分阶段退役资产）

| 来源路径 / 依赖 | 淘汰时机 | 淘汰证据与理由 |
| :--- | :---: | :--- |
| `genui-engine/reference/compiler/{index,tokenizer}.ts` | 立即（不恢复） | Phase 01 早期原型，在 Baseline A 中已是 0% 正式调用的重复代码 |
| `genui-engine/generation/{promptContract,sessionProtocol}.ts` & `server/{generationService,generationClient,providers,client}.ts` | 立即（不恢复） | Phase 05 独立演示工作台死代码，正式商城全程由 Python/Java Agent v5 驱动 |
| `genui-engine/server/index.ts`（独立 `genui:4192` HTTP 容器） | 立即（不恢复） | 跨容器每分片 HTTP JSON 往返带来不必要延迟与运维复杂度，由流管线内聚无状态编译模块替代 |
| `genui-engine/reference/runtime/*`（3 个 2 行垫片）& `runtime/workerClient.ts` | 立即（不恢复） | 冗余导出别名，统一收敛至 `@iui/runtime` 单一入口 |
| `genui-engine/reference/renderer/primitives/IuiHtmlSandbox.vue` | 立即（不恢复） | 原始字符串拼接 `srcdoc` 且无静态 CSP / opaque-origin 强约束，已在 `#154` 判定不安全；**Phase 08** 重新建设双层隔离 `<IsolatedHtmlFrame>` |
| `experiments/genui-engine-eval/` & `docs/genui-omega/phase-00-5/` | **Phase 12 综合验收批准后清理** | `#143` 遗留在 `main` 的历史 Omega 选型孤立目录，与当前生产无任何引用 |
| 胖业务微工具集合（`CampusProductRow`, `CampusBudgetSlider`, `CampusBudgetSummary`, `CampusCaffeineSandbox`） | **严禁在 Phase 05 退役；仅在 Phase 12 综合独立验收通过并获正式批准切流后退役**（保留历史消息只读兼容适配器） | 违背“禁止将新需求转化为专用 `CampusXXX` 组件”的架构宪章，且内部按全局 `skuId`/`label` 寻址导致 Baseline B `D04` 重复 `skuId` 死循环冻结 |
| `@openuidev/lang-core`、`@openuidev/react-lang`、`@openuidev/intelligent-ui-library`、`react`、`react-dom`、`zustand` | **Phase 00–11 严禁删除**（保留为正式运行路径与灰度对照基线）；**仅在 Phase 12 综合独立验收全部通过并获项目负责人明确批准后方可正式退役** | 语言层无函数/循环/闭包封死 `IUI-ARCH-002`，`renderDeep` `key={i}` 破坏重排，捆绑 PostHog `postinstall` / DevTools CDN 隐患及 Vue+React 双框架包体膨胀 |

---

### 2.5 `UNKNOWN`（证据尚不足、留待下一阶段专项实验裁决）

1. **增量编译器最佳工程承载形态（`UNKNOWN-01`）**：在 AI 流式服务（Python 3.11 FastAPI）中内嵌游标式 MDX-like 增量编译器时，采用 **Rust/SWC 编译为 Python 原生扩展（PyO3）**、**纯 Python 状态机 + 轻量字节码生成**、还是 **常驻本地 Unix Domain Socket / stdio 高速编译进程**，需在 **Phase 02** 通过 `1KB–256KB` 吞吐、内存占用与 CI 跨平台构建复杂度实测裁决（硬指标：单 256B 分片 P99 $< 1.5\text{ms}$，256KB 全流编译总耗时 $< 60\text{ms}$）。
2. **QuickJS-NG WASM CPU 中断计量方式（`UNKNOWN-02`）**：当前 `Date.now() > deadlineMs` 墙钟中断在宿主主线程或 OS 发生偶发 GC 抢占时可能误杀合法的 $O(N \log N)$ 排序脚本；QuickJS-NG `setInterruptHandler` 的回调触发频率与确定性计数器开销需在 **Phase 03** 跨 Windows/Linux CI 负载下实测标定。
