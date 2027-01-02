# 01 · 与 OpenAI Intelligent UI 公开架构对齐及认识论归属

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **对照来源**：OpenAI 官方技术博文 [How we built Intelligent UI](https://openai.com/index/how-we-built-intelligent-ui/)，并承接 Phase 02 编译器对齐文档 [01-openai-compiler-alignment.md](../phase-02/01-openai-compiler-alignment.md) 与 [17-phase-03-runtime-contract.md](../phase-02/17-phase-03-runtime-contract.md)。
- **认识论标注约定**（与 [02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md) 保持一致，并与 Phase 02 的 `OFFICIAL_FACT` 等标签语义一一对应）：
  - `[OPENAI_PUBLIC_FACT]`：OpenAI 在上述公开文章中明确披露的架构事实。
  - `[ENGINEERING_INFERENCE]`：由公开架构目标与安全隔离/流式一致性原理推导出的工程约束。
  - `[PROJECT_DECISION]`：`campus-shopping` 项目自主选定的运行时内核、隔离载体、目标渲染框架、状态身份协议及数值配额（**绝不宣称为 OpenAI 内部实现或官方指标**）。

---

## 1. 八项核心架构原则逐项对齐

| 编号 | 架构原则 | `[OPENAI_PUBLIC_FACT]` 公开表述 | `[ENGINEERING_INFERENCE]` 工程推论 | `[PROJECT_DECISION]` Phase 03 落地与代码依据 |
| :---: | :--- | :--- | :--- | :--- |
| 1 | **自由 Markdown / JSX / JS 生成** | 模型自然混排说明文本、类 JSX 组件与轻量 JavaScript，面向具体问题现场编写交互算法，而非局限于预设静态模板。 | 运行时必须支持任意合法子集逻辑（比例联动、动态加权排序、撤销/重做栈、`.map()` 内嵌 JSX），不得靠识别题型分派硬编码处理器。 | 消费 Phase 02 基于 `iui-lang/1.0` 编译生成的四类 `ProgramFragment`（`scope_logic`、`prop_expression`、`render_expression`、`event_handler`），通过统一三参闭包接口在沙箱内执行。 |
| 2 | **服务端增量编译** | 服务端随流式输出为每条回答增量构建 JavaScript 程序，临时闭合未完成 JSX 以支持渐进预览，暂缓未完成可执行逻辑，并提前发现与预取资源。 | 客户端运行时不应重新解析原始 Markdown/JSX/JS 文本，否则会破坏前后端安全边界并放大客户端 CPU 与内存消耗。 | [`runtimeSessionEngine.ts`](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts) 仅消费强类型 `BlockPatchEnvelope.programDelta` 与 `ProgramManifest`（`iui-program/1.0`），零原始文本解析器依赖。 |
| 3 | **客户端隔离运行时执行** | 客户端通过安全隔离的 JavaScript 运行时执行服务端编译出的程序，不能让不可信模型代码直接运行于宿主页面主上下文。 | 需要双层纵深隔离：独立 JS 引擎沙箱（限制内存、栈、CPU 与全局对象）+ 独立线程载体（防止卡死 UI 主线程并支持强杀重建）。 | 选用 **QuickJS-NG v0.12.1 WASM**（`@jitl/quickjs-ng-wasmfile-release-sync@0.32.0` + `quickjs-emscripten-core@0.32.0`）运行于浏览器 **Dedicated Web Worker**，配合外部独立宿主 Watchdog；详细见 [03-quickjs-ng-wasm-selection.md](./03-quickjs-ng-wasm-selection.md) 与 [04-worker-lifecycle-and-protocol.md](./04-worker-lifecycle-and-protocol.md)。 |
| 4 | **受限 API 边界** | 模型代码仅能访问运行时提供的受限 API，禁止直接访问任意 DOM 或外部网络，所有外部数据与敏感动作需经受控宿主桥接。 | 必须在协议层、预检层、Worker 全局层和沙箱 Realm 层四处默认拒绝（Default-Deny），且对桥接对象做身份品牌校验防伪造。 | 冻结 `iui-runtime-abi/1.0` 15 项接口与三项受控宿主能力（`readonly_catalog_snapshot`、`readonly_resource_prefetch`、`commerce_draft_intent`）；强制 `directNetworkEgressAllowed: false`、`domAccessAllowed: false`、`directTransactionWriteAllowed: false`。 |
| 5 | **运行时交互状态维护** | 客户端运行时在本地持有程序状态并响应用户交互事件，无需每点一次控件都回源重新生成整条回答。 | 不同租户、会话、消息、实例与UI 块之间的状态必须严密隔离；纯派生/渲染计算须施加写屏障；多状态事件须支持原子提交与失败回滚。 | 继承并强制校验 5 元组 `StateIdentity`（`tenantId`, `conversationId`, `messageId`, `instanceId`, `stateNamespace`）+ `stateDeclarationId`；采用递归 `Proxy` 只读写屏障与两阶段 Copy-on-Write 事务（见 [07-state-and-reactivity.md](./07-state-and-reactivity.md)、[08-event-transactions.md](./08-event-transactions.md)）。 |
| 6 | **安全结构化 UI 输出至渲染器** | 运行时计算出的 UI 结果交给自定义协调器（Reconciler），而不是将任意 HTML 或可执行脚本直接注入宿主页面。 | 跨线程输出必须为纯 JSON 可序列化的平台无关虚拟树，剥离所有沙箱句柄、闭包、DOM 节点及危险 URI/HTML 注入属性。 | 定义契约 `SafeRuntimeEvaluationOutput`（`iui-runtime-output/1.0`）与 `EvaluatedUiNode`（[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)），经 [`runtimePropValidator.ts`](../../../../packages/intelligent-ui-runtime/src/validation/runtimePropValidator.ts) 复验有限数值、枚举、`min <= max`、`step > 0` 与 UI 深度 `<= 18`。 |
| 7 | **后续阶段映射平台原生组件** | 编译与运行时保持平台无关，最终在 Web、iOS、Android 等终端映射至对应平台原生 UI 组件。 | Phase 03 运行时包必须保持零 DOM、零 Vue、零 React 依赖，仅输出结构化虚拟节点树与稳定事件引用供上层协调渲染。 | `@campus-shopping/intelligent-ui-runtime`（[package.json](../../../../packages/intelligent-ui-runtime/package.json)）为纯 TypeScript ES2022 模块；自定义 Reconciler 归属 Phase 04，目标渲染层选用 **Vue 3**（归属 Phase 05）。 |
| 8 | **跨流式生成保留用户交互** | 在回答仍在流式到达甚至到达终态时，不得重置或覆盖用户在已显示控件上完成的交互操作（如拖动滑块、切换开关）。 | 增量程序加载必须满足“同语义状态槽仅初始化一次”、禁止在无关补丁或 `EOF_NORMAL` 时重建 VM，并对连续事件与补丁流做因果排序。 | `ensureStateSlot` 强制 `INIT_ONCE_PRESERVE_USER_STATE`；`SessionCausalQueue` 以补丁与离散事件为硬屏障；`STREAM_COMPLETE`（`EOF_NORMAL`）100% 保留活跃 VM、状态槽与事件绑定（见 [06-incremental-program-loading.md](./06-incremental-program-loading.md)）。 |

---

## 2. 端到端职责分层与 Phase 03 边界

```mermaid
flowchart LR
  subgraph Model["模型生成层 (iui-lang/1.0)"]
    Gen["Markdown + :::js + PascalCase JSX"]
  end

  subgraph Server["服务端增量编译器 (Phase 02)"]
    Compiler["零执行词法扫描 / LIFO 自动闭合<br/>ProgramManifest + BlockPatchEnvelope"]
  end

  subgraph Runtime["客户端隔离 Runtime (Phase 03 · 本文档范围)"]
    Host["BrowserRuntimeHost<br/>(主线程协议门禁 + 外部 Watchdog)"]
    Worker["Dedicated Web Worker<br/>(启动后封锁网络与存储全局)"]
    Sandbox["QuickJS-NG v0.12.1 WASM<br/>(iui-runtime-abi/1.0 + 事务状态 + 拓扑派生)"]
    Host <-->|"Structured Clone RPC"| Worker
    Worker --> Sandbox
  end

  subgraph Render["协调与原生渲染 (Phase 04 / Phase 05)"]
    Output["SafeRuntimeEvaluationOutput<br/>(iui-runtime-output/1.0)"]
    Target["Phase 04 Reconciler -> Phase 05 Vue 3 原生组件"]
    Output --> Target
  end

  Gen --> Compiler -->|"iui-patch/1.0 增量流"| Host
  Sandbox --> Output
```

---

## 3. `[PROJECT_DECISION]` 关键量化选型总览

| 决策项 | 选定方案 / 配额数值 | 定义位置 |
| :--- | :--- | :--- |
| 沙箱 JS 引擎内核 | `QuickJS-ng 0.12.1`（`@jitl/quickjs-ng-wasmfile-release-sync@0.32.0` + `quickjs-emscripten-core@0.32.0`） | [package.json](../../../../packages/intelligent-ui-runtime/package.json)、[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) |
| 浏览器线程隔离载体 | `Dedicated Web Worker`（可信加载 WASM 后调用 `lockDownWorkerGlobals()`） | [runtime.worker.ts](../../../../packages/intelligent-ui-runtime/src/worker/runtime.worker.ts)、[workerSelfLock.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/workerSelfLock.ts) |
| 后续目标渲染框架 | `Vue 3`（Phase 05 接入；Phase 03 保持零 Vue / 零 DOM 依赖） | 阶段路线规划与 `iui-runtime-output/1.0` |
| 会话状态隔离键 | 5 元组 `StateIdentity`（`tenantId`, `conversationId`, `messageId`, `instanceId`, `stateNamespace`）+ `stateDeclarationId` | [envelopeIntegrity.ts](../../../../packages/intelligent-ui-runtime/src/protocol/envelopeIntegrity.ts) |
| 单 VM 堆内存上限 | `MAX_FROZEN_VM_MEMORY_BYTES = 16 MiB`（`16,777,216 B`）；WASM 线性内存硬顶 `48 MiB` | [quotasAndLimits.ts](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts)、[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts) |
| 调用栈上限 | 冻结上限 `MAX_FROZEN_VM_STACK_BYTES = 512 KiB`；Emscripten 影子栈安全帽 `SAFE_WASM_SHADOW_STACK_BYTES = 256 KiB` | [quotasAndLimits.ts](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts) |
| 单次执行 CPU 时间片 | `MAX_FROZEN_CPU_SLICE_MS = 150 ms`（默认外部宿主 Watchdog `600 ms`） | [quotasAndLimits.ts](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts) |
| 普通事务故障恢复目标 | `NORMAL_ROLLBACK_TARGET_MS = 15 ms`（与 Worker 灾难重建 `workerDisasterRecoveryMs` 严格分栏上报） | [quotasAndLimits.ts](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts)、[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts) |
| 动态 UI 树与边界限制 | `maxUiDepth = 18`、`maxDynamicSubtreeNodes = 512`、`maxArrayLength = 256`、`maxStringLength = 16384`、`maxSingleMessageBytes = 524288` | [quotasAndLimits.ts](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts) |

---

## 4. 明确拒绝的五类替代方案及理由

为防止系统退化为伪智能 UI 或不可控代码执行，Phase 03 明确拒绝以下五类方案：

| 被拒绝方案 | 核心缺陷 | 为何不符合本架构目标 |
| :--- | :--- | :--- |
| **1. 固定 UI 卡片（Fixed UI Cards）** | 仅支持有限枚举卡片（如“单商品卡”“订单摘要卡”），交互字段和计算公式写死在前端。 | 无法响应长尾组合问题（如临时多维度权重排序、自定义三滑块预算配平、带撤销栈的方案编辑），违背原则 1。 |
| **2. 固定业务模板（Fixed Business Templates）** | 模型仅填写模板 ID 与静态参数槽位，无法在响应中表达条件分支、迭代映射或定制算法。 | 遇到未预埋模板的校园购物比价/凑单/分期试算场景立即退化为纯文本，丧失通用交互生成能力。 |
| **3. 仅 JSON-Schema 表单（JSON-Schema-Only Forms）** | 适合采集静态字段，缺乏局部响应式派生图、事件辅助函数、集合变换及撤销/重做历史状态机。 | 将复杂联动硬塞入 JSON Schema 会演变成难以验证且极易出错的“字符串表达式补丁”，同时失去清晰事务边界。 |
| **4. 非算法 DSL（Non-Algorithmic DSLs）** | 仅提供声明式绑定或有限公式语法，屏蔽标准数组复制排序、锁定权重回退、循环与辅助函数等通用编程能力。 | 模型训练语料高度熟悉标准 JS/JSX 语义；自造受限 DSL 反而降低模型一次生成成功率，且难以覆盖 EX03/EX04/EX06 等真实算法交互。 |
| **5. 逐问题硬编码 `CampusXXX` 组件** | 为每个演示问题单独新增定制业务组件（如 `CampusThreeSliderBudgetCard`、`CampusRankingEditor`）。 | 属于面向样本作弊，组件数量随场景线性膨胀且零泛化能力；Phase 03 通过在真实 QuickJS-NG WASM 内执行通用 compiled JS 程序，直接以原子原语承载任意组合交互。 |
