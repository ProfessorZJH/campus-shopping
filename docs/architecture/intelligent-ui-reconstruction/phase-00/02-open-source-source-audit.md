# 02 · 外部开源项目源码级交叉审计报告

- **审计性质**：全部信息归属 **`[Cat-C]`（第三方开源项目分析与实现）**，所有结论均基于真实克隆源码（精确固定至 Commit SHA）与本仓库 `frontend/node_modules/@openuidev/*` 实际安装产物的逐行核验，**绝不采信未经代码验证的仓库作者自述**。
- **审计时间戳**：`2026-12-29T09:54:27Z` — `2026-12-29T10:08:00Z`

---

## 1. 八大审计仓库元数据、许可证与核心技术总表

| 编号 | 仓库地址 | 审查 Commit SHA | 访问时间 (UTC) | 许可证 (SPDX) | 许可证兼容性 | 核心技术路线 | 审计总结论 |
|---|---|---|---|---|---|---|---|
| **2.1** | `https://github.com/Disdjj/intelligent-ui-demo` | `33297b8629c82fa5b7cc15dcd157ce90821463f3` | `2026-12-29T09:54:27Z` | `MIT` | 兼容（禁复制抓包原始样本） | 抓包分析 + `replica/` 全量重编译 JS + iframe/Worker | `__dilSafe` 局部容错与双层沙箱思路极佳，但 **`replica/` 存在严重未加固 `new Function`、缺 `GenUI` 桥与无 `key` diff 缺陷** |
| **2.2** | `https://github.com/thesysdev/open-intelligent-ui` | `068982d3135664386641faab7f2c31feebb1969f` | `2026-12-29T09:54:31Z` | `MIT` | 兼容 | ~8,000 Token 位置参数提示词 + OpenUI Lang + 闭源云网关 | **画廊 18 示例全为工程师手写**；复杂逻辑被迫逃逸至 `HtmlView` 裸 Canvas JS 或宿主预写 TS 引擎；直连模型零网关纠错 |
| **2.3** | `https://github.com/thesysdev/openui`（含本地 `@openuidev/*`） | `bc6ce32001122192aefd327786685fc941cc9ad5` | `2026-12-29T09:55:23Z` | `MIT` | 许可证兼容，**含供应链与遥测风险** | `lang-core@1.4.2` Pratt DAG + `react-lang@1.4.2` + `0.0.7` 组件集 | **非图灵完备 DAG**（`Slider` 无 `onChange`、无函数/循环/历史栈）；每帧全量预处理 $O(N^2)$；开发态拉取 jsDelivr 远程脚本 + PostHog 安装遥测 |
| **2.4** | `https://github.com/vercel-labs/json-render` | `6907fa9944d22878bb3b62eb36b4dc1963d45f0b` | `2026-12-29T09:54:29Z` | `Apache-2.0` | 兼容 | `SpecStream` 单行 RFC 6902 JSONL Patch + JSON Pointer | **连 `count + 1` 都无法不靠预注册 `ActionHandler` 独立完成**；`pointer.ts` 原地变异嵌套对象破坏 `===` 浅拷贝优化 |
| **2.5** | `https://github.com/a2ui-project/a2ui` | `ab63c1936ed38aac533eca2bcbb4d9bc53e728bd` | `2026-12-29T09:54:48Z` | `Apache-2.0` | 兼容 | 扁平邻接表稳定组件 ID + `dataModel` 分离 + A2UI Express DSL | 跨平台结构/数据分离与 **`requiresUserActivation` 手势门禁**极佳；但无本地算法执行力（自定义逻辑须走网络 RPC）且无官方 Vue 3 渲染器 |
| **2.6** | `https://github.com/openai/openai-apps-sdk-examples` | `18cc38e78a968712c357bacdc3c79fead5bfc6b4` | `2026-12-29T09:54:41Z` | `MIT` | 兼容 | MCP Tool `_meta["openai/outputTemplate"]` 静态预编译 Widget | 划分了只读 `toolOutput` 与可变 `widgetState`；**但官方购物车示例竟将前端 `widgetState` 硬编码价格置于服务端之上（重大反模式警示）** |
| **2.8a** | `https://github.com/justjake/quickjs-emscripten` | `7b7af98e4e69757c64c27aac46a74e1e07229545` | `2026-12-29T09:54:42Z` | `MIT` | 兼容 | QuickJS / QuickJS-NG WebAssembly 沙箱 VM | 字节级内存/栈硬上限 + `setInterruptHandler` 同步死循环打断 + 物理内存隔离；需严格 `try/finally` `.dispose()` 防 C 堆句柄泄漏 |
| **2.8b** | `https://github.com/vercel/streamdown` | `3cb4202e9ee92632a9b3e986fb8cfb0639403bd1` | `2026-12-29T09:54:49Z` | `Apache-2.0` | 兼容 | `\n\n` 稳定块水位线前缀复用 + `remend` 尾部未闭合语法自愈 | 稳定块跳过重解析与切断 V8 母串切片内存驻留（`parse-blocks.tsx:236`）可直接借鉴至多块流式分段器 |

---

## 2. 逐项目源码深度审计与缺陷实证

### 2.1 `Disdjj/intelligent-ui-demo`（ChatGPT 抓包分析与 `replica/` 复刻）

- **关键审计路径**：`ANALYSIS.md`、`RUNNER-SANDBOX.md`、`ARTICLE.md`、`replica/server/compiler/{index,parser,scanner,repair,validate,statements,codegen}.js`、`replica/server/http/chat.js`、`replica/server/sandbox/frame.js`、`replica/sandbox/worker.js`、`replica/public/dil/renderer/{index,patch}.js`、`replica/test/robustness.test.js`。
- **抓包观察（属 `[Cat-C]` 第三方观测，严禁冒充 `[Cat-A]` 官方文档）**：
  - 作者抓包观察到线上流采用节流**全量重编译 + SSE `replace`**（2.5 MB 样本替换 134 次）、字符串常量池 `constants`、`fallbackMarkdown` 兜底、138 处 `__dilSafe(() => (expr), fallback)` 表达式级容错包裹，以及 `Origin: null`（无 `allow-same-origin`，CSP `default-src 'none'`）iframe + Blob Worker 双层隔离与 `useState` 语义键回传。
- **对作者 `replica/` 源码的独立证伪（发现 4 项严重缺陷，严禁直接复用代码）**：
  1. **高危沙箱裸奔（`replica/sandbox/worker.js:254-258`）**：注释声称“不可信代码只能触及 `DIL` 与 `__dil`”，但第 257 行直接执行 `new Function('DIL', '__dil', '"use strict";\n' + program)`——其词法外层即 Worker 全局 `self`，模型代码可直接篡改 `Object.prototype`、`self.postMessage` 或 `self.close()`，完全未实现全局冻结。
  2. **承诺能力未实现必崩（`replica/server/agent/system-prompt.js:70`）**：系统提示词向模型承诺 `GenUI.copy(text)`、`GenUI.openUrl(url)`、`GenUI.issueNewTurn(query)`，但整个 `replica/` 运行时**零处注入 `GenUI` 对象**，调用即抛 `ReferenceError: GenUI is not defined`。
  3. **解构声明漏保护与单行截断（`compiler/statements.js:45-54`、`parser.js:180-199`）**：`PLAIN_DECL` 不匹配对象/数组解构（`const { a } = obj` 未包裹 `__dilSafe`，流式 `undefined` 直接炸毁整帧）；跨行辅助函数遇未闭合花括号按单行 `\n` 强行腰斩。
  4. **闭包序号竞态与无 `key` DOM 复用（`worker.js:230-235`、`renderer/patch.js:100-118`）**：每轮 `renderPass()` 重置 `fnSeq = 0`，流式更新瞬间点击旧按钮会错绑新闭包；`patchChildren` 100% 按数组下标 `i` 复用 DOM，列表排序或筛选必然导致输入框焦点与状态串位。

---

### 2.2 `thesysdev/open-intelligent-ui`（OpenUI 官方展示站）

- **关键审计路径**：`src/lib/chat-handler.ts:76-195`、`src/generated/system-prompt.txt:1-291`、`src/app/gallery/tool-programs.ts:1-560`、`src/lib/chess/position.ts`、`src/lib/coach/sim.ts`、`src/app/page.tsx:24-30`、`scripts/bench/run.mjs:214-224`。
- **源码核实真相**：
  1. **本地直连 vs 云端闭源网关鸿沟**：默认请求发往闭源商业接口 `https://api.thesys.dev/v1/embed`；一旦配置本地或直连 `LLM_BASE_URL`（`chat-handler.ts:102-112`），服务端退化为塞入 ~8,000 Token 位置参数说明书并裸透传 `delta.content`，**零服务端语法校验、零自动修复**。
  2. **画廊示例 vs 真实模型生成差异**：`/gallery` 全部 18 个复杂案例均为工程师手写静态字符串（`tool-programs.ts`）。遇到太空侵略者游戏（`L370-410`）被迫放弃 OpenUI Lang 往 `HtmlView` 字符串塞 40 行原生 `<canvas>` JS；遇到象棋与卡组模拟被迫在宿主预写数百行 TypeScript 专用函数（`@LegalMoves`、`@BestMove`）。
  3. **URL 安全补丁脆弱（`src/app/page.tsx:24-30`）**：靠顶层全局覆写 `window.open` 拦截 `javascript:` 协议。
- **可借鉴项**：三级间距节奏规范（`4-8px / 12-16px / 24px`）、参数化响应式 `Svg` 图元思想，以及 `bench/run.mjs` 多视口横向溢出自动化检测。

---

### 2.3 `thesysdev/openui` 与本地 `node_modules/@openuidev/*` 深度审计

- **关键审计路径**：上游 `packages/lang-core/src/parser/{parser,statements,expressions,materialize,builtins}.ts`、`packages/lang-core/src/runtime/{evaluator,store}.ts`、`packages/react-lang/src/{Renderer,devtoolsBootstrap}.tsx`、`packages/libraries/intelligent-ui/src/lib/Slider/index.tsx`；本地 `frontend/node_modules/@openuidev/lang-core/dist/{validation-CDnBBPkK.mjs,postinstall.cjs}`、`frontend/node_modules/@openuidev/devtools/dist/index.mjs`。
- **核心源码实证**：
  1. **流式解析与渐进复杂度（`parser.ts:555-746` + Phase 00 实测 `results/p00_reproductions.json`）**：
     - 单条未闭合语句（如 `root = Col([Text("NoNewlineYet")])`）可通过尾部 `autoClose` 在无 `\n` 前先行产出预览 AST；**但语句之间 100% 强依赖深度 0 的 `\n` 断句**——同行两条语句（`t1 = Text("One") root = Col([t1])`）或二元运算符后换行会被无报错静默吞掉。
     - `stripFences` 丢弃围栏外全部 Markdown 正文，并将多个围栏拼入同一全局表，后一个 `root = ...` 直接覆盖抹杀前一个 UI 块（实测 `firstBlockOverwrittenBySecondRoot = true`）。
     - 每个流式分片对全量累积缓冲重跑 `preprocess`（`stripFences` + `stripComments`）并从 `root` 全树重跑 `buildResult` 与 `evaluateRoot`（`256KB` 256B 分片实测累计扫描字符 `91,503,290`，**扫描放大比 `423.14x`**）。
  2. **复杂逻辑表达力硬上限（数学与 AST 双重证明）**：
     - 无函数声明、无 `while`/`for`/递归、无 `@Reduce`；`Slider` Schema 仅允许 `["value","min","max","step","label","unit","marks"]`（`hasOnChangeActionCallbackProp = false`），拖动滑块只能改写单一绑定 `$var`。
     - 因此：**`C01` 三滑块锁定按比例联动重分配（保持总和恒等于 200）** 与 **`C03` 覆盖输入控件的通用 Undo/Redo 历史栈** 在不新增宿主定制组件的前提下 **100% 无法表达**；且在流式 `isStreaming = true` 期间，OpenUI `Button` 渲染为 `<button disabled>`，**直接锁死全部按钮类流式提前交互**（已在 `H04` Chromium 实测复现）。
  3. **供应链、CSP 与双框架隐患（本地 `node_modules` 已逐行核实）**：
     - `@openuidev/devtools/dist/index.mjs:21-73` 在非 `production` 环境下自动执行 `import(/* @vite-ignore */ "https://cdn.jsdelivr.net/npm/@openuidev/devtools@0/dist/devtools.browser.js?t=...")` 远程加载第三方未锁补丁脚本；
     - `@openuidev/lang-core/dist/postinstall.cjs:10-95` 默认落盘 `~/.config/openui/telemetry.json` 并外发安装遥测；
     - 在 Vue 3 主站内强行寄生 React 19 + ReactDOM + Zustand + Goober 双框架运行时。

---

### 2.4 `vercel-labs/json-render`、`a2ui-project/a2ui` 与 `openai/openai-apps-sdk-examples`

1. **`vercel-labs/json-render`（`6907fa99`）**：
   - `SpecStream` 严格按 `\n` 逐行 `JSON.parse` RFC 6902 Patch；`ActionBinding.params` 仅走 `resolveDynamicValue`（不支持 `$math`），无宿主预注册 `ActionHandler` 时连按钮点击 `+1` 都无法表达。
   - **实证源码 Bug**：`pointer.ts:192-235` 原地改写嵌套对象，而 `types.ts:798` 仅做顶层 `{ ...result }` 浅拷贝，导致嵌套 `prevSpec.elements[id] === nextSpec.elements[id]` 恒成立，破坏基于引用相等的增量渲染优化。
   - **可借鉴项**：`TextBudget` / `ActionStepBudget` 资源配额控制与 `__proto__` 路径拦截。
2. **`a2ui-project/a2ui`（`ab63c193`）**：
   - 以扁平邻接表（稳定组件 `id`）与 JSON Pointer `dataModel` 解耦 UI 结构与状态，并提出支持“位置参数 + `key=value` 混写”的 `<a2ui>` Express DSL（节省 55%–70% Token）。
   - **局限**：Basic Catalog 无算术与本地循环能力，自定义逻辑依赖 `callAgentFunction` 网络往返，无法支撑 60fps 本地即时计算。
   - **高价值可复用机制**：**`requiresUserActivation: true` 用户手势激活门禁**（严禁被动属性求值触发导航/工具动作）、`allowedParents/Children` 嵌套约束、结构 50 层 / 表达式 100 层递归硬上限。
3. **`openai/openai-apps-sdk-examples`（`18cc38e7`）**：
   - 适用于 MCP 静态预编译 Widget 而非单遍流式生成 UI，但其 `window.openai` 宿主桥清晰划分了只读 `toolOutput`、会话状态 `widgetState` 与 6 个受控宿主 API。
   - **重大反面教材警示**：`shopping_cart_python/main.py:196` 注释掉了服务端购物车持久化，且 `src/pizzaz-shop/index.tsx:582-599` 将前端硬编码单价存入可变 `widgetState` 并赋予高于 `toolOutput` 的优先级——从反面印证本项目 **Java/MySQL `LockedDraftSnapshot` 只读不可覆盖、`viewState` 严禁存价格/库存** 铁律的必要性。

---

## 3. 外部调研对目标架构的约束结论

1. **为什么不能停留在 OpenUI Lang / A2UI / `json-render`**：三者均为非图灵完备声明式 DSL 或 JSON Patch，面对 `C01`（多滑块约束重分配）、`C03`（通用 Undo/Redo）及任意未预见的长尾计算任务时，必然退化为“每遇到一个新问题就由程序员新增一个 `CampusXXX` 组件或宿主函数”，直接违背第 6.1–6.2 章冻结目标。
2. **可合法吸收的跨项目精华（全部为 `MIT` / `Apache-2.0` 思想级吸收，零违规代码照搬）**：
   - 来自 `vercel/streamdown`：稳定已闭合块水位线跳过重解析 + 切断 V8 母串切片驻留；
   - 来自 `Disdjj` 架构分析：表达式级 `__safe(() => expr, fallback)` 细粒度容错包裹（避免单表达式报错炸毁整棵组件树）+ 仅回传 `user_modified` 语义状态快照；
   - 来自 `justjake/quickjs-emscripten`：WASM 线性内存上限 + 栈上限 + `setInterruptHandler` 同步死循环打断；
   - 来自 `a2ui`：`requiresUserActivation` 真实用户手势门禁 + 跨边界负载原型污染与深度校验。
