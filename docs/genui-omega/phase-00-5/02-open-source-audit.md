# 02 · 开源生成式 UI 引擎与前沿方案源码级审计

> **审计原则**：严禁仅凭 README 或二手文章下结论。本报告所有技术事实均来自直接检出并阅读官方仓库核心源码、测试、依赖树与许可证，由 4 个不同模型无头 `agy` CLI（`gemini-helium-high`、`gemini-4-neon-high`、`gemini-4-hydrogen-high`、`gemini-4-carbon-medium`）独立交叉质证得出。

---

## 1. OpenAI 官方文章核实：《How we built Intelligent UI in ChatGPT》

- **来源**：`https://openai.com/index/how-we-built-intelligent-ui/`（OpenAI 工程团队 Andrew Chen & Ethan Kay，2026-12-18）
- **核心架构范式**：
  1. **推理格式（MDX-like / DIL）**：融合 Markdown、低层布局原语（`box`/`text`）、高层设计系统组件（`slider`/`table`/`checkbox`/`button`）以及沙箱内局部交互状态；
  2. **服务端流式编译器（Server-Side Compiler）**：在 token 流出途中实时解析并自动闭合未完成标签（Progressive Auto-Closing），在生成结束前异步预取依赖数据，并通过 JSON-Patch 风格的流式更新驱动前端；
  3. **客户端状态协调器与沙箱运行时（State Reconciler + Sandboxed Runtime）**：保证用户在流式尚未结束时拖动滑块/勾选控件的局部状态不被后续分片覆盖；模型生成的动态逻辑被严密隔离在受限 API 沙箱内（经内部 Daybreak 红队渗透测试）；
  4. **对本项目的启示**：OpenAI 的“自研服务端 JSX 编译器 + 客户端 JS 沙箱”依赖超大规模基础设施与模型后训练对齐，**不适合直接照搬到中小规模校园交易系统**；但其**三大设计原则**高度值得吸收——① **流式未闭合自动补全**、② **流中用户交互态不丢失**、③ **确定性高层领域组件默认样式（节省 Token 并消除自由 HTML/CSS 安全风险）**。

---

## 2. OpenUI 官方仓库源码审计（`thesysdev/openui`）

- **审计版本与 Commit**：`https://github.com/thesysdev/openui` @ `cf219d9`（2026-12）
- **许可证**：`MIT`（`LICENSE:1-21`）
- **npm 真实发布版本核实**：
  - `@openuidev/lang-core@1.3.1`（MIT；peerDeps：`zod: ^3.25.0 || ^4.0.0`，可选 `@modelcontextprotocol/sdk: >=1.0.0`；内部强制校验 `zod/v4`，`library.ts:86`）
  - `@openuidev/vue-lang@1.3.0`（MIT；deps：`@openuidev/lang-core: ~1.3.0`；peerDeps：`vue: >=3.5.0`，`zod: ^3.25.0 || ^4.0.0` — **与本仓库 `vue: 3.5.45` 兼容**）
  - `openui-server`（`packages/py-server@0.9.4`）：仅是 OpenUI Cloud 的 `httpx` 客户端，**官方文档明确注明 *"Python has no OpenUI Lang parser"***（`packages/py-server/README.md:90`）
  - `@openuidev/a2ui@0.5.0`：**仅提供 React 渲染器（`./react`）**，无 Vue 导出

### 2.1 源码级核实发现（纠正历史过时认知 + 暴露新红队风险）

1. **纯手写 Pratt AST 解析/求值，零 `eval` / 零 `new Function` / 零 `v-html`**：
   - 扫描 `packages/lang-core/src` 与 `packages/vue-lang/src` 全部生产源码，确认 **0 处 `eval`/`new Function`/`v-html`/`innerHTML`**；表达式通过手写 Pratt 解析器（`expressions.ts:24-335`）与递归 AST 求值器（`evaluator.ts:71-285`）执行，内置 14 个函数（`Count/Sum/Avg/Min/Max/Sort/Filter/Round/Each` 等），**100% 兼容 `script-src 'self'` 严格 CSP**。
2. **流式 `autoClose` 渐进解析能力极强**：
   - `createStreamingParser`（`parser.ts:555-755`）维护已完成语句水位线 `completedEnd` 与 `completedStmtMap`，通过 `autoClose()`（`statements.ts:21-59`）按 LIFO 栈自动闭合未完成字符串、括号与数组，并抑制残缺 `$var` 误声明，在模型仅输出前半段流时即可稳定吐出可渲染的 `ElementNode` 树。
3. **`@openuidev/vue-lang@1.3.0` 确有官方 Vue 3.5 实现与 23 个单元测试**（甚至多于 `react-lang` 的 14 个），包含 `Renderer`、`RenderNode`、`useStateField`、`useTriggerAction`、`useFormValidation` 与 `onErrorCaptured` 渲染错误边界。
4. **源码检出的 5 项实质工程与安全硬伤**：
   - **硬伤 1（红队高危 · 菱形 DAG VNode 爆炸）**：`packages/lang-core/src/parser/materialize.ts:73-77` 对语句引用做了 `memo` 记忆化且**无最大展开节点数与嵌套深度上限**；仅 21 行 `n_k = LayoutStack([n_{k-1}, n_{k-1}])` 即可绕过解析耗时并在 `vue-lang/src/RenderNode.ts:303-318` 中瞬间展开 $2^{20}=1,048,576$ 个 Vue VNode 导致标签页假死（已在 Phase 00.5 单测复现，并验证由 Route C 中央门控 8 ms 内截断）。
   - **硬伤 2（CSP `style-src 'self'` 冲突）**：`packages/vue-lang/src/parts.ts:6-13` 在默认加载器中执行 `document.createElement("style")` 动态注入 `@keyframes openui-spin`，在主线 `SessionSecurityConfig.java:166` 严格 `style-src 'self'` 下会触发浏览器 CSP 拦截。
   - **硬伤 3（安全校验缺失）**：`@OpenUrl`（`builtins.ts:310`）无协议白名单（放行 `javascript:`）；`evaluator.ts:260,271` 成员与下标读取未拦截 `__proto__` / `constructor` / `prototype`；`QueryManager`（`queryManager.ts:250-325`）无请求超时与 `AbortController`。
   - **硬伤 4（安装期默认外传遥测）**：`packages/lang-core/package.json:66` 的 `postinstall.cjs` 默认向 PostHog CloudFront 上报项目哈希、OS/Node/CI 元数据及公网 IP，必须强制设置 `OPENUI_TELEMETRY_DISABLED=1` / `DO_NOT_TRACK=1` 才能关闭。
   - **硬伤 5（无 Python/Java 解析器）**：OpenUI 官方只有 TypeScript 解析器，没有 Python 或 Java 版本；若直接用于生产，需明确服务端零信任权威水合与 `ai_message.blocks_json` 落库的跨端边界（见 `07-architecture-decision.md`）。

### 2.2 OpenUI 四象限能力分类

| 分类 | 具体能力清单 |
| :--- | :--- |
| **官方源码已实现并有测试** | Pure-AST OpenUI Lang 词法/Pratt 解析器、`createStreamingParser` + `autoClose`、`$state` 存储与 14 个内置算术/聚合函数、`mergeStatements` 局部补丁与 GC、`WeakSet` 防伪自定义动作、`vue-lang@1.3.0` Vue 3.5 运行时（23 份单测） |
| **仅文档设想或 React 专属（Vue 缺失）** | `useDataSources`、`readSourceTarget` 溯源、`WithPreviewRenderer`、Devtools 观测、`@openuidev/a2ui`（仅 React）、Python 服务端解析器（明确不存在）；`useFormState` 与 `@Validate` 动作步骤在源码中均不存在 |
| **需本项目自行适配** | ① 中央零信任权威水合与禁止字段剥离（`priceCent`/`available`/`merchantId`/`order_status`）；② 菱形 DAG 节点/深度/字节硬配额、`@OpenUrl` 协议白名单与原型键拦截；③ SSE v2 `revision`/`reset` 与 MySQL `blocks_json` 持久化；④ 现有 Vue 3.5 业务组件与 7 套皮肤无侵入包装；⑤ 禁用 `postinstall` 遥测并绕过 `parts.ts` 内联 `<style>` |
| **本阶段已通过 PoC 与 18×3 实测验证** | Vite 6.4.6 + Vue 3.5.45 真实打包体积（Route B `+59.43 KB gzip` / Route C `+46.34 KB gzip`）、DeepSeek & Gemini 18×3 真模型协议合法率与 Token 成本、真实 Chromium 渐进首绘（`18.3–19.1 ms`）与真实 Java 购物车落库 |

---

## 3. A2UI 官方仓库源码审计（`a2ui-project/a2ui`）

- **审计版本与 Commit**：`https://github.com/a2ui-project/a2ui` @ `1ff5fda`（2026-12）
- **许可证**：`Apache-2.0`（`LICENSE:1-4`）
- **npm 真实发布版本核实**：
  - `@a2ui/web_core@0.18.0`（Apache-2.0；非测试源码 **150 文件 / 43,044 LOC**；直接依赖 `lit@^3.3.3`、`@lit/context@^1.1.6`、`@preact/signals-core@^1.14.2`、`zod@^4.6.6`、`zod-to-json-schema@^3.25.2`、`validate-color@^2.2.4`）
  - 官方 `typescript/renderers/` 仅含 `angular`、`lit`、`markdown-it`、`react` —— **零官方 Vue 3 渲染器**（仅社区第三方 `shawnwang15/a2ui-vue` 等）。

### 3.1 源码级核实发现

1. **安全护栏工程质量最高**：`DataModel`（`data-model.ts:45-75`）内置 `FORBIDDEN_KEYS` 原型污染防护与 `MAX_ARRAY_INDEX=10_000`；`ComponentGraphBound`（`validation-helpers.ts:85-143`）强制增量无环检测、`MAX_GLOBAL_DEPTH=50`、`MAX_EXPANDED_NODES=10_000`；内置 `SafeRegex` 静态 ReDoS 分析器；`ExpressionParser` 无 `eval`。
2. **与校园智能导购系统存在 5 项结构性硬错配**：
   - **错配 1（零内置算术与聚合运算符）**：`expression_parser.ts:342-350` 注释明确写明 *"The grammar has no arithmetic operators"*，`basic_functions.ts:88-105` 仅含校验/格式化/布尔 14 个函数，**无 `add/sub/mul/div/sum/lt/gt`**。实现 `单价 × 数量`、合计与预算余额必须全部自研自定义函数并在 JSON 中手写多层嵌套 `@call`。
   - **错配 2（客户端无流式文本解析器 + v1.0 整块缓冲）**：`MessageProcessor.processMessages()`（`message-processor.ts:109-123`）只收已解析 JS 对象；Python `response_stream.py:149-155` 对 v1.0 强制 `_buffers_components = True`，不支持单组件未闭合半结构渲染（实测半流安全率 `0.0%`）。
   - **错配 3（无官方 Vue 3 渲染器 + 重依赖污染）**：生产级纯 Vue 3 + 7 套皮肤适配层实估需自建并维护 **~2,200–3,700 LOC**（含测试 3,500–5,500 LOC）；且 `@a2ui/web_core@0.18.0` 实测给前端带来 **`+600.98 KB raw / +142.55 KB gzip`** 体积增量（并拉入 Lit / Preact Signals / Zod-to-JSON-Schema 6 个运行时依赖），`universal` Markdown 指令还调用 `unsafeHTML` 违背零 `v-html` 红线。
   - **错配 4（极高 Schema 与输出 Token 税）**：v1.0 基础 JSON Schema 合计 **67.3 KB**；官方单商品卡 JSON（4,026 B）是其自家实验压缩语法 A2UI Express（968 B）的 **4.16 倍**；实测 DeepSeek 输出 Token 均值达 `803.3 tok`（是 OpenUI Lang 的 **1.67 倍**），导致复杂场景频繁 JSON 截断损坏。
   - **错配 5（协议细节陷阱多）**：`Catalog` 构造函数默认 `protocolVersion: '0.9'`（必须显式传第二参数 `'1.0'` 才匹配 v1.0 消息）；UAX #31 ID 禁止连字符（如 `price-card` 直接拒收）；`@path`/`path` 混用增加中小模型出错率。

### 3.2 A2UI 四象限能力分类

| 分类 | 具体能力清单 |
| :--- | :--- |
| **官方源码已实现并有测试** | `@a2ui/web_core@0.18.0` 多版本适配器（v0.8/v0.9/v1.0）、`MessageProcessor`、RFC 6901 JSON Pointer `DataModel`（防原型污染）、拓扑防环与深度/节点上限、ReDoS 安全正则、Python `DirectJsonResponseStream` |
| **仅 Spec/文档或非 Vue 专属** | 官方渲染器仅覆盖 Angular / Lit / React / Flutter / SwiftUI / Compose（**无 Vue 3**）；`A2UI Express` 低 Token 语法尚处实验提案阶段未稳定 |
| **需本项目自行适配** | 整套纯 Vue 3 渲染器 + `@vue/reactivity` 信号桥接（~2.2k–3.7k LOC）、全套电商算术/聚合自定义函数目录、客户端流式分片缓冲器、Java 零信任 `dataModel` 权威覆写与 `blocks_json` 持久化、零 `v-html` Markdown 渲染器 |
| **本阶段已通过 PoC 与 18×3 实测验证** | 实测打包体积 `+142.55 KB gzip`、自定义数学函数注册、DeepSeek & Gemini 18×3 输出 Token 膨胀与 JSON 截断率、真实 Chromium 首绘延迟（`175.8 ms`，落后 Route C `9.2×`） |
