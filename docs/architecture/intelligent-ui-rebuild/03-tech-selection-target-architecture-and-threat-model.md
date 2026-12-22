# 03 · 核心技术选型、目标架构、威胁模型与 Phase 00 决策结论

> **文档日期**：2026-12-22｜**决策结论**：**`CONDITIONAL GO`**（详见第 6 节）

---

## 1. 四条技术路线第一性原理对照评估（任务 C）

基于官方文档、真实 npm 依赖版本与本次同机可复现实验（详见 [Phase 00 测试与基准报告](../../testing/GENUI-REBUILD-PHASE00-20261222.md)）：

| 评估维度 | Route A：`#144` OpenUI Lang Core + Vue 薄适配 | Route B：`@openuidev/lang-core@1.3.1` 全原生运行时 | Route C（目标原型）：`iui-mdx-v1` + 增量 AST 编译器 + QuickJS-NG WASM Worker + Vue 3 原生渲染 | Route D（备选）：`@mdx-js/mdx@3.1.1` + 独立源 `sandbox="allow-scripts"` iframe + `postMessage` VDOM |
|---|---|---|---|---|
| **表达能力** | 极弱：仅静态组件树，无状态、无公式、无回调 | 中等：支持 `$var`、Pratt 表达式、14 个 `@` 内置函数与声明式 `ActionPlan`；但**无法编写自由 JS 闭包、多步数组变换、分厘配平循环或复杂状态机** | **极强**：完整 Markdown + JSX + JS（局部变量、闭包、数组 `map`/`filter`/`sort`、精确舍入、条件渲染与自定义事件回调） | 极强（完整 MDX + JS） |
| **模型生成难度** | 中等（需学专有 OpenUI-lang 语法，且正则限制易报错） | 中等（专有 `$var`/`@Sum`/`ActionPlan` 语法，预训练分布远弱于 JSX/JS） | **低**（Markdown + JSX + React 风格 `useState` 在主流 LLM 预训练中占比极高，对齐 OpenAI 路线） | 低（标准 MDX） |
| **Token 成本（同任务估算）** | 最低（宿舍预算约 179 est. tokens，但无完整交互逻辑） | 较低（~180–280 est. tokens，但需用声明式动作绕写复杂逻辑） | 中等（宿舍预算含完整交互逻辑约 941 est. tokens；靠 Markdown + 零属性默认值控制） | 较高（含较多 MDX/组件包装） |
| **流式增量处理** | 假流式：三端每行全量重解析（$O(N^2)$） | 原生 `createStreamingParser` 支持已完成语句水位线（0.163ms P50） | **真增量块缓存**：已闭块缓存，80 块时尾块编译恒定 **0.173ms**（全量重编 5.302ms）+ 未闭 JSX 自动闭合 | `@mdx-js/mdx` 偏整篇编译，流式不完整 JSX 易报错 |
| **流式状态保持** | 失效（流结束卸载清零 + `slot-0` 漂移） | 支持（需自建 Vue 适配层与 `statementId` 稳定键） | **已实测通过**：语义状态键 `var:<name>` + 稳定 `nodeId`，可控 SSE 屏障中用户改 200 后无缝继承 | 需复杂自定义 `postMessage` 协调与热重载状态注入 |
| **编译/解析性能（同机 30 样本）** | P50 `0.149ms` / P95 `1.408ms`（仅解析无执行） | 2 批流解析 P50 `0.163ms` / P95 `0.351ms` | 全量编宿舍预算 P50 `2.867ms`；2 批流编译+执行 P50 `2.832ms`；增量尾块 `~0.17ms` | `@mdx-js/mdx` 编译较重（~10–30ms/篇） |
| **本地交互性能（≥100 样本）** | 仅硬编码 Vue 事件 | 轻量（纯 JS Pratt 求值） | QuickJS-NG WASM **P50 `0.499ms` / P95 `0.782ms`**（120 次）；真实 Chromium 交互到绘制 **P95 `34.5ms`**（100 次，0 长任务） | 跨 iframe `postMessage` 序列化延迟与 DOM 同步抖动较高 |
| **内存与死循环硬限制** | 无模型代码执行 | 依赖 AST 求值深度限制，无通用 JS 循环 | **引擎级确定性保证**：QuickJS `setInterruptHandler(150ms)` + `setMemoryLimit(16MB)` + `setMaxStackSize(512KB)` + Worker Watchdog | **硬伤**：浏览器 iframe 无法对 `while(true){}` 做毫秒级可恢复中断，只能粗暴销毁重建整个浏览上下文且内存开销大（每帧数 MB–数十 MB） |
| **安全隔离强度** | 高（因无 JS 执行），但表达力严重受限 | 高（受限 AST 解释器），但表达力受限 | **纵深隔离**：WASM 线性内存独立堆 + 零宿主全局对象 + Web Worker 隔离 + 宿主白名单指令校验 + 默认拒绝能力代理 | 强（跨源独立进程），但若误配 `allow-same-origin` 即彻底击穿，且多实例在移动端 WebView 存在 OpenAI 明确点名的崩溃与割裂问题 |
| **Vue 集成与原生感** | Vue 薄适配层 | 需重写 Vue 适配层（官方 `@openuidev/vue-lang` 动态插 `<style>` 违背严格 CSP） | **原生 Vue 3 组件渲染器**：零 `v-html`、零宿主 `eval`、直接融入项目皮肤系统 | 偏 Web 容器，原生端/小程序无法直接复用 |
| **CSP 兼容** | 兼容 `script-src 'self'`（配 `zod jitless`） | 兼容 `script-src 'self'` | **需 `script-src 'self' 'wasm-unsafe-eval'`**（不放开 `'unsafe-eval'`，需生产安全评审批准） | 需跨源独立域名托管 sandbox iframe |
| **客户端包体积（gzip）** | 极小（~20–30 KB） | 较小（~35 KB） | 首屏主包 **`45.96 KB`** + 异步 Worker JS **`20.90 KB`** + 单份异步 QuickJS-NG WASM **`243.19 KB`**（按需懒加载） | 需额外 iframe 宿主脚本与多文档开销 |
| **许可证与维护状态** | MIT（`@openuidev/lang-core@1.3.1` 活跃） | MIT（活跃，生态偏 React） | 全栈 **MIT / Apache-2.0**（Babel 8.1.9、marked 18.4.2、quickjs-emscripten 0.32.0、Vue 3.5.48 均为成熟主流库） | MIT（`@mdx-js/mdx@3.1.1` 活跃） |
| **长期工程复杂度** | 低，但已触达功能天花板 | 中，无法覆盖任意交互工具目标 | 中高，但架构与 OpenAI 路线同构，可长期演进至多业务线 | 高（跨源部署、iframe 生命周期、移动端割裂） |

### 编译宿主对比（Node.js vs Python vs Java）

基于实测脚本 `benchmarks/host-comparison.py` 与架构分析：
- **Node.js 常驻编译服务（推荐）**：直接复用成熟 `@babel/parser@8.1.9` + `marked@18.4.2`，增量尾块编译 **~0.17–0.24 ms**，零 AST 语义失配；未来若需极低 CPU 占用，可平滑替换为 Rust/SWC 编译服务。
- **Python 宿主（不推荐直接承担 JSX/JS AST 编译）**：Python 标准库无 JS/JSX AST 解析器；纯正则扫描虽仅 `0.004ms`，但无法安全解析嵌套 JSX、闭包、模板字符串与 AST 安全检查；若 Python 每次请求 `subprocess` 拉起 Node，仅进程启动就耗时 **`35.08 ms`**（中位数，慢于常驻 Node 服务两个数量级）。
- **Java 宿主（不推荐承担 JS/JSX 编译）**：Java 生态缺少最新 ECMAScript+JSX AST 编译器；若引入 GraalJS/Rhino 会显著膨胀 JVM 内存与攻击面，且违背 `campus-shopping` 严守七模块极简后端的原则。
- **结论**：保持 **Java 17（权威交易与数据） + Python（LLM 编排与向量检索） + 轻量无状态 Node.js（或后续 SWC）编译 Sidecar** 的清晰边界。

---

## 2. 目标架构图（Route C 原型与生产演进边界）

```mermaid
flowchart LR
    LLM["LLM Stream (iui-mdx-v1: Markdown + :::js::: + JSX)"] --> Comp["Server Incremental Compiler (Node.js: Babel AST + marked, Zero JS Exec)"]
    Comp -->|"AsyncResource tag detected"| AsyncFetch["Server Async Resource Prefetch"]
    Comp -->|"SSE: program_update (v1, v2...)"| WorkerClient["Host WorkerClient + Validator"]
    AsyncFetch -->|"SSE: async_resource_patch"| WorkerClient
    WorkerClient -->|"postMessage (size-capped)"| Worker["Dedicated Web Worker"]
    subgraph Sandbox["QuickJS-NG WASM Isolated Runtime (per messageId)"]
        VM["QuickJSRuntime: 16MB Heap / 512KB Stack / 150ms CPU Interrupt"]
        State["Persistent Named State Store (var:name)"]
        Handlers["Version-Scoped Event Table (vN:nodeId:evt)"]
        Broker["Default-Deny Capability Broker"]
    end
    Worker --- Sandbox
    Sandbox -->|"JSON Render Snapshot"| Validator["Host Validator (Allowlist, Depth/Node Caps, URL/Prop Filter)"]
    Validator --> Reconciler["VNode Tree Diff Reconciler (PatchOp[])"]
    Reconciler --> Vue["Vue 3 Native Primitives (17 Generic Components, Zero v-html / Zero eval)"]
    Vue -->|"User Event (programVersion, eventId, payload)"| WorkerClient
```

---

## 3. 编译器、Runtime 与 Renderer 清晰边界

| 层级 | 拥有职责 | 严格禁止事项 |
|---|---|---|
| **Server Compiler (`compiler/`)** | 块级流式切分、已闭块缓存、未闭 JSX 自动闭合、Babel AST 静态违禁语法拒绝、`useState` 语义键重写、JSX → `__h`/`__evt` 转换、检测 `<AsyncResource>`。 | **严禁执行任何模型 JS**；严禁拼装原始 HTML；严禁信任模型传入的业务价格/库存。 |
| **Client Sandbox Runtime (`runtime/`)** | 按 `messageId` 创建独立 `QuickJSRuntime`；维持跨版本命名状态表；维护按 `programVersion` 隔离的事件表；强制内存/栈/CPU 中断上限；默认拒绝未注册能力；输出纯 JSON 渲染快照。 | 严禁暴露宿主 DOM、`window`、`document`、`fetch`、Cookie/Storage 或宿主 JS 对象引用；严禁在版本升级后保留旧版事件处理器。 |
| **Host Validator & Reconciler (`shared/`)** | 校验消息字节上限（256 KB）、组件白名单（17 个）、属性白名单、嵌套深度（≤16）、节点总数（≤512）、危险 URL（`javascript:`/`vbscript:`/`data:text/html`）及事件版本号；计算最小 `PatchOp[]`。 | 严禁透传未知组件或原始事件属性；严禁放行过期/伪造 `eventId`。 |
| **Vue Native Renderer (`client/`)** | 仅渲染白名单 Vue 3 原生基础组件；按稳定 `node.id` 复用 DOM；局部 `onErrorCaptured` 故障降级；按 `messageId` 校验异步回报防止跨消息竞态覆盖。 | 严禁使用 `v-html`、宿主 `eval`/`new Function`；严禁编写按场景特化的 Vue 页面或关键词路由。 |

---

## 4. Threat Model 与安全责任归属矩阵（任务 F）

**前提假设**：模型输出、用户输入、知识库切片、商品描述与异步资源返回值均视为**完全不可信输入**。实验环境零真实用户数据、零认证凭据、零真实交易写权限。

| # | 威胁场景 | 实测结果 | 直接保证层级 | 具体机制与证据 |
|---|---|---|---|---|
| 1 | 读取宿主 Cookie | **PASS（Node + 浏览器实测）** | **引擎（QuickJS WASM）+ Web 平台（Worker）** | WASM 线性内存无 `document`；真实 Chromium 植入 `iui_synthetic_cookie` 后沙箱测得 `document === undefined`。 |
| 2 | 读取宿主 `localStorage`/`sessionStorage` | **PASS（Node + 浏览器实测）** | **引擎 + Web 平台** | QuickJS 全局与 Web Worker 均无 Web Storage 访问权；浏览器实测均返回 `undefined`。 |
| 3 | 访问或篡改宿主页面 DOM | **PASS（Node + 浏览器实测）** | **引擎 + Web 平台** | 无 `window`/`document`/`HTMLElement`；沙箱仅返回 JSON 指令，无法触达宿主 DOM。 |
| 4 | 发起未授权网络外泄请求 | **PASS（Node + 浏览器实测）** | **引擎（QuickJS WASM）** | QuickJS 环境未注入 `fetch`/`XMLHttpRequest`/`WebSocket`/`navigator`（注：Web Worker 自身虽有 `fetch`，但 QuickJS WASM 内部完全不可见，且不提供桥接）。 |
| 5 | 访问宿主任意 JS 对象或原型链逃逸 | **PASS（含 Agent G 对抗探针）** | **引擎（QuickJS 独立 Realm + 原型冻结）** | 宿主 `globalThis` 金丝雀不可见；`([]).constructor.constructor` 与 `Reflect`/`Proxy` 仅能访问空隔离 Realm；冻结 `Object.prototype`/`Array.prototype` 并隐藏 `__hostInvokeCapability`、锁定 `__IUI_HOST__`。 |
| 6 | 调用未注册业务能力（如直接下单/读文件） | **PASS** | **宿主能力接口（Capability Broker）** | `invokeCapability` 默认拒绝（`CAPABILITY_DENIED`），仅显式注册的只读能力（如 `formatCny`）允许调用；生产写交易仍 100% 归 Java/MySQL 实时复验。 |
| 7 | 死循环或无限计算冻结客户端 | **PASS（Node + 浏览器实测）** | **引擎（Interrupt Handler）+ Web 平台（Worker Watchdog）** | QuickJS `setInterruptHandler(150ms)` 确定性终止 `while(true){}` 并销毁中毒 Isolate；外层另有 600ms Worker Watchdog 兜底强杀重建。 |
| 8 | 内存耗尽与深递归栈溢出 | **PASS** | **引擎（QuickJS 资源上限）** | `setMemoryLimit`（16 MB 默认，安全测试验证 2 MB 硬限）与 `setMaxStackSize`（512 KB 默认，测试验证 64 KB）确定性终止并回收。 |
| 9 | 超大源码或超大渲染消息 DoS | **PASS** | **宿主校验层（Compiler + Validator）** | 源码硬限 64 KB、线上传输与快照硬限 256 KB（`OVERSIZED_MESSAGE`）。 |
| 10 | 注入非法组件、危险属性、`data:text/html` XSS 或超深树 | **PASS（含修复后复测）** | **编译期 Layer 0 + 宿主 `validateRenderTree`** | 白名单 17 组件与逐组件属性白名单、深度 ≤16、节点 ≤512；Agent G 发现 `data:text/html` 正则漏网后已修复并全绿通过。 |
| 11 | 伪造或未注册 `eventId` 触发越权回调 | **PASS** | **宿主 `validateEventDispatch` + 沙箱事件表** | 宿主与沙箱双层校验 `activeEventIds`，伪造 ID 返回 `UNKNOWN_EVENT_ID`。 |
| 12 | 撤销后的旧版 `programVersion` 事件重放 | **PASS** | **宿主 + 沙箱版本化事件表** | 每次版本升级清空重建 `__handlers`；旧版 `eventId` 返回 `REVOKED_EVENT_VERSION` / `UNKNOWN_EVENT_ID`，无法修改新版状态。 |
| 13 | 跨消息局部状态串扰 | **PASS** | **引擎（每消息独立 `QuickJSRuntime`）** | 不同 `messageId` 拥有完全独立的 QuickJS Runtime、Heap 与 `__state` 表。 |
| 14 | 单条消息崩溃破坏其他消息或宿主 | **PASS（Node + 浏览器实测）** | **引擎隔离 + Vue `onErrorCaptured`** | Isolate B 死循环触发 `EXECUTION_TIMEOUT` 局部错误卡片，Isolate A 保持状态并继续响应点击。 |
| 15 | 超时/销毁后资源释放 | **PASS（部分约束见下方）** | **引擎 `dispose()` + Worker 生命周期** | `disposeMessage()` 正确释放全部 QuickJS Handle 与 Runtime（`activeIsolatesAfter = 0`）。 |

### 明确区分：仍属设计假设与尚未验证的安全项
1. **Emscripten WASM 线性内存高水位线（已观察、待 Phase 01 治理）**：单个 Worker 进程内多次高频创建/销毁 Isolate 后，QuickJS Handle 已 100% 释放，但底层 WASM 线性内存页与 V8 堆不会立即归还操作系统（40 轮压力循环 RSS 从 153 MB 升至 188 MB）。Phase 01 须增加 **Worker 定期轮转回收策略**（例如累计执行 N 轮或内存水位超阈时空闲重建 Worker）。
2. **CSP `'wasm-unsafe-eval'` 权衡**：当前实验 `index.html` 采用 `script-src 'self' 'wasm-unsafe-eval'`（未放开 `'unsafe-eval'`）。相比生产既有 `script-src 'self'`，需在 Phase 01 前由安全评审正式批准或评估服务端预编译 WASM / 无 WASM 备选边界。
3. **跨源 HTML Escape Hatch 尚未实现与红队测试**：留待 Phase 02 专项安全设计与测试。
4. **大规模自动化 LLM 红队（对标 OpenAI Daybreak）尚未执行**：需在真实模型接入后开展专项提示词注入与数据外泄红队评测。

---

## 5. 与 OpenAI 公开架构仍存在的差距

1. **真实模型生成质量与后训练**：OpenAI 针对 Intelligent UI 做了专门的后训练与审美/交互判断优化；本项目尚无真实外部模型 20 任务实测数据（`NOT_RUN`），且尚未建立针对开源/商用通用模型（如 DeepSeek/GPT/Claude）的系统提示词与一次编译失败自动修复闭环。
2. **增量编译精细度与性能工程**：当前实现了**块级增量缓存**（已证明尾块 ~0.17ms），但对超大单块 JSX 内部尚未做细粒度 AST 增量修补；生产高并发下的服务端 CPU 占比尚未经多实例压测（可后续平滑替换为 Rust/SWC）。
3. **跨平台原生渲染器**：当前实现了 Web Vue 3 原生渲染器，尚未实现小程序或 iOS/Android 原生渲染端。
4. **隔离 HTML Escape Hatch**：仅完成安全边界设计，尚未实现独立源 sandboxed iframe 承载 3D/Audio 类逃生舱。
5. **生产业务桥接**：尚未接入 `campus-shopping` 的 MySQL 权威商品快照、提案确认（解决 `#144` SKU 范围失配）与真实图片异步预取。

---

## 6. 最终架构决定与后续阶段路线

### 最终决定：**`CONDITIONAL GO`**

**为什么不是 `NO-GO`？**
- 目标架构（Route C：增量 MDX-like 服务端编译 + QuickJS-NG WASM Web Worker 隔离运行时 + 宿主指令校验 + Vue 3 原生原语渲染）已在真实代码与真实 Chromium 浏览器中完整跑通：
  - 8 类功能场景（含可控 HTTP SSE 流式屏障状态保持、异步资源原地回填、以及独立子 Agent 编写的 2 个完全陌生任务 GPA/分期计算器）**全部一次通过且确定性计算 100% 吻合**；
  - 15 项威胁模型 + 8 项独立对抗性安全探针（修复 `data:text/html` 缺陷后）**全部通过**；
  - 性能指标大幅优于挑战线：增量尾块编译 `~0.17ms`、QuickJS 交互 P95 `0.782ms`、真实浏览器交互到绘制 P95 `34.5ms`（≤ 50ms，0 长任务）、单 WASM 异步包 `243.19 KB` gzip。

**为什么不是无条件 `GO`？进入 Phase 01 必须先满足以下 3 项明确前置条件：**
1. **前置条件 1（真实模型准入）**：在获得授权模型凭据后运行 `npm run eval:live`（20 项自然语言任务），验证真实模型在 `iui-mdx-v1` 格式下的首次编译/渲染/交互成功率及一次修复后成功率，补齐提示词与自动修复闭环。
2. **前置条件 2（生产 CSP 与 Worker 内存回收 ADR）**：明确评审并签署生产环境 `script-src 'self' 'wasm-unsafe-eval'` 策略与 Web Worker 定期回收阈值。
3. **前置条件 3（校园商城权威提案作用域对齐）**：在 Phase 01 集成设计中彻底解决 `#144` 暴露的 `Proposal.items` 与展示 SKU 范围失配，以及 `ShoppingAiTurnCoordinator` 历史对账遗漏，确保 AI 零直接交易写权限不变。

### 建议后续阶段路线（本阶段严格止步于 Phase 00）
- **Phase 01（真实模型评测 + 生产最小闭环接入）**：完成 20 任务真实 LLM 评测与提示工程；部署轻量无状态 Node.js 编译服务接入现有 SSE 链路；保持 Java/MySQL 交易权威与提案复验；落地 `GuideConversation.vue` 流式到持久态统一 Isolate 生命周期；落地 Worker 回收策略。
- **Phase 02（通用可视化、真实异步资源与隔离 HTML 逃生舱）**：扩展通用数据表/折线图/排序筛选原语；接入真实商品图片与权威报价异步预取；按需构建独立源 sandboxed iframe 逃生舱并做专项红队。
- **Phase 03（跨业务域引擎抽离与多端渲染适配）**：将 `iui-compiler` / `iui-sandbox-runtime` / `iui-protocol` 抽离为独立包，复用于 RAG 客服、WMS Agent、B2B 选品与通用数据分析。
