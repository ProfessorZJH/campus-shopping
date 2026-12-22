# GenUI Ω Rebuild · Phase 01 响应语言与版本化协议规范

> **前置基线**：PR `#145`（`codex/genui-rebuild-phase-00`，提交 `4d78d0c0`）  
> **最高优先级架构依据**：Andrew Chen & Ethan Kay, [*How we built Intelligent UI in ChatGPT*](https://openai.com/index/how-we-built-intelligent-ui/)（OpenAI, 2026-12-18）  
> **阶段边界**：Phase 01 正式落地**响应语言**、**7 项版本化协议实体**与**可执行参考实现**；正式增量/差量编译器留待 Phase 02，正式池化/生命周期运行时留待 Phase 03。

---

## 1. 与 OpenAI 官方原文逐项对照（严格区分公开事实与自主设计）

| 维度 | OpenAI 官方公开事实（2026-12-18 原文） | 本项目自主工程设计（Phase 01 实现，**不宣称为 OpenAI 内部实现**） |
|---|---|---|
| **响应格式** | Markdown + JSX + JavaScript 混合（类 MDX）；使用自有组件库原语（如 `box`、`text`、`Heading`、`checkbox`、`button`）；允许仅因安全/延迟做受限偏离 | `genui-mdx/1.0`：Markdown + `:::js ... :::` 逻辑块 + JSX，支持小写原语别名（`box`/`stack`/`row`/`grid`/`text`/`button` 等）映射到 17 个受控原语，屏蔽 `<script>`/`<iframe>`/`<div>` 等原始 HTML 标签 |
| **就近脚本与流式可用** | 通过 JS 特殊分隔符把控件最小逻辑写在控件之前；流式自动闭合 JSX 与 Markdown，使用户可在未生成完时交互 | 选用 `:::js ... :::` 作为分隔符（`reference/compiler/tokenizer.ts`）；未闭合 JSX 执行 LIFO 自动闭合，未闭合 JS 安全挂起等待闭合分隔符 |
| **状态与交互** | React 风格状态与回调（官方示例 `const [n, setN] = useState(10)` + `${n * 2} raised` + `<button onClick={() => setN(n + 1)}>Sell a cookie</button>`）；跨流式更新保持组件身份与用户状态 | 编译期 Babel AST 将 `useState` 改写为语义键 `__useState("var:<name>", init)`；支持派生计算、条件渲染、`.map()` 列表渲染、局部函数子组件（`__withScope` 隔离作用域）及多组件共享状态 |
| **服务端编译** | 服务端编译器把模型响应编译为可运行 JS 程序，并可在标签完整时提前启动异步工作（如图片搜索）再原地回填 | `ReferenceCompilerSession` / `compileResponseSource()` 输出 `ProgramUpdate`，纯 AST 解析改写，**服务端零执行模型 JS**；预留 `asyncResources[]` 与 `AsyncResourcePatch` 协议通道 |
| **客户端运行时与沙箱** | 客户端 JS 运行时执行编译程序、维护局部状态、运行自定义 Reconciler 输出增量更新；模型代码运行在隔离沙箱，仅通过受限 API 动作，不能触及主页面权限 | QuickJS-NG WASM 运行于独立 Dedicated Web Worker（独立线性内存堆、零宿主 DOM/`window`/`document`/`fetch`/`localStorage`/凭据、原型冻结、`setInterruptHandler` 150ms CPU 中断、16MB 内存与 512KB 栈硬上限、默认拒绝 Capability Broker） |
| **渲染器与默认值** | 平台原生渲染器把同一运行时输出适配到 Web/iOS/Android 原生视图；每个组件具备零属性好默认值 | `RenderInstruction` 与 `PatchOp[]` 完全平台无关；Web 参考渲染器仅含 17 个通用 Vue 3 原语组件，零业务卡片、零 `v-html`、零按场景 ID 分支 |
| **HTML 逃生舱** | 极少数 3D / Web Audio 等场景允许内联 HTML 逃生舱并注入共享样式 | Phase 01 **不开放**内联 HTML 逃生舱，全部 6+1 案例 100% 运行在受控原语之上（原始 HTML 按纯文本中和） |
| **协议命名与 Wire 格式** | **官方未公开内部协议名、编译器语言、字节码格式、沙箱引擎或身份 Key 算法** | 本文第 2 节定义的 7 项协议实体与 `genui-proto/1.0.0` 标识均属本项目工程设计 |

---

## 2. 正式版本化协议（`genui/protocol/`）

全部协议代码零 Vue / 零 QuickJS / 零 DOM 依赖，可供编译器、运行时、渲染器、服务端及测试共享：

1. **`ProtocolVersion`**（[`version.ts`](../../../genui/protocol/version.ts)）
   - 规范格式：`genui-proto/<major>.<minor>.<patch>`，当前基线 `genui-proto/1.0.0`。
   - 版本演进规则：
     - `major` 变更：破坏性信封/生命周期/安全边界变更 → **硬拒绝**（`INCOMPATIBLE_PROTOCOL_VERSION`）；
     - `minor` 变更：向后兼容的可选字段或新原语 → 低版本向高版本接收方兼容；高版本向低版本接收方默认拒绝，可显式开启 `allowFutureMinor` 容忍未知可选字段；
     - `patch` 变更：文档/无破坏校验修正 → 兼容；
     - Phase 00 旧标签 `iui-rebuild-v0.1` 显式标记为废弃，拒绝与正式协议混跑。
2. **`StateIdentity`**（[`identity.ts`](../../../genui/protocol/identity.ts)）
   - 隔离元组：`{ tenantId?, conversationId, messageId, instanceId, stateNamespace }`。
   - 隔离键 `isolateKeyOf(identity)` 确保跨租户、跨会话、跨消息、跨重挂载实例之间**零状态共享、零事件串线**。
   - 状态锚定：`buildSemanticStateKey(name)` 产生 `var:<name>`，组件节点锚定为 `blockId:Component:semanticKey`（配合 `__withScope` 保证局部嵌套组件与 `.map()` 列表内无碰撞）。
3. **`ResponseSource`**（[`messages.ts`](../../../genui/protocol/messages.ts)）
   - 模型响应源码输入信封，携带 `protocolVersion`、`identity`、`sourceId`、`revision`、`format: 'genui-mdx/1.0'`、`content`、`completed`、`metadata`。
   - 源码硬上限 `64 KB`（UTF-8）。
4. **`ProgramUpdate`**（[`messages.ts`](../../../genui/protocol/messages.ts)）
   - 编译器输出程序信封，携带 `programVersion`（单调递增）、`sourceRevision`、`code`、`codeHash`（确定性 64 位 FNV-1a 防篡改校验）、`stats`、`warnings`、`asyncResources`。
   - 幂等/冲突/乱序策略：
     - `incoming < active` → `VERSION_REGRESSION`（保留最后有效 UI）；
     - `incoming === active && hash 相同` → 幂等重放（`idempotentReplay: true`，零重执行）；
     - `incoming === active && hash 不同` → `VERSION_CONTENT_CONFLICT`；
     - `incoming > active + 1` → 默认 `allow_monotonic_with_warning` 并记录 `skippedVersions`，支持切换 `strict_sequential`（`VERSION_GAP_REJECTED`）。
5. **`RenderInstruction`**（[`messages.ts`](../../../genui/protocol/messages.ts)）
   - 沙箱输出且经宿主**二次全量校验**的结构化 UI 指令，携带 `programVersion`、`renderSequence`、`tree: VNode`、`activeEventIds`、`patches: PatchOp[]`、`reconcileStats`、`executionMs`、`stateKeys`、`warnings`。
   - 宿主严格校验证件：仅放行 17 个白名单组件、受控 props/events、最大深度 16、最大节点数 512、单条 Wire 256 KB、拒绝 `javascript:`/`vbscript:`/`data:text/html` 与 `__proto__`/`innerHTML`/`style`/`class`/`is`/`on*` 原始属性。
6. **`EventDispatch`**（[`messages.ts`](../../../genui/protocol/messages.ts)）
   - 宿主 → 沙箱用户交互事件信封，携带 `identity`、`programVersion`、`eventId`、`eventSequence`（单调递增）、`dispatchedAt`、`payload`。
   - 生命周期规则：事件严格绑定注册时的 `programVersion`；程序升级后旧版事件立即撤销（`REVOKED_EVENT_VERSION`）；乱序/重复序号拒绝（`EVENT_SEQUENCE_REGRESSION`）；未注册事件 ID 拒绝（`UNKNOWN_EVENT_ID`）。
7. **`RuntimeError`**（[`messages.ts`](../../../genui/protocol/messages.ts)）
   - 统一结构化错误信封，区分 `category`（`protocol`/`compile`/`security`/`validation`/`runtime`/`lifecycle`/`resource`）与 `severity`（`recoverable`/`fatal_message`/`fatal_worker`），明确 `preservedLastValid` 与 `retryable`。
   - 原子回滚与墓碑：可恢复异常调用 `abortStaged()` 保留上一有效 UI；`EXECUTION_TIMEOUT` / `MEMORY_LIMIT_EXCEEDED` 立即销毁并写入墓碑（`MESSAGE_DISPOSED`），防止中毒 Isolate 复活。

---

## 3. 安全边界与工程隔离

- **正式代码与实验目录隔离**：正式代码位于顶层 `genui/`，`experiments/intelligent-ui-rebuild/`（Phase 00）完整保留未修改。
- **Java DDD 与商城业务零侵入**：未修改 `campus-shopping-*` 七模块及现有 `frontend/` 生产构建与 CSP。
- **宿主零不安全执行**：自动化静态测试验证 `genui/{protocol,reference,demo}` 中零 `eval()`、零 `new Function()`、零 `v-html=` 指令。
- **CSP**：独立演示页 `genui/index.html` 采用 `script-src 'self' 'wasm-unsafe-eval'`（绝不放开 `'unsafe-eval'`），`worker-src 'self' blob:`。
