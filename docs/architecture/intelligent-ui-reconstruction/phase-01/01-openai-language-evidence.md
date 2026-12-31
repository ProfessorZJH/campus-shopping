# 01 — OpenAI 官方语言设计证据审计与四分类归因表

- **最高权威来源**：OpenAI 官方工程文章《How we built Intelligent UI in ChatGPT》（Andrew Chen, Ethan Kay · 2026-12-18）— `https://openai.com/index/how-we-built-intelligent-ui/`
- **复核记录**：已在 Phase 00 完整抓取官方原文（`1,026,446 B` 原始 HTML + `445,289` 字符解码 RSC 载荷，见 [../phase-00/01-openai-official-evidence.md](../phase-00/01-openai-official-evidence.md)），并在启动 Phase 01 前再次检索复核官方文章关键工程论点（MDX-like 语法、特殊分隔符、强默认样式组件、JS 逻辑前置、流式提前交互、服务端增量编译、隔离客户端运行时、自定义 Reconciler、平台原生渲染与 HTML 逃生舱）。

---

## 1. 强制四类信息归因标准（Epistemic Taxonomy）

Phase 01 全部规范文档严格使用以下四类显式标记（与架构宪章 `[Cat-A]`–`[Cat-D]` / `[UNKNOWN]` 一一对应），**严禁将本项目自研语法或第三方开源设计冒充 OpenAI 官方内部实现**：

| 阶段标签 | 架构宪章映射 | 严格定义 | 本阶段不可混淆的红线示例 |
| :--- | :---: | :--- | :--- |
| **`OFFICIAL_FACT`** | `[Cat-A]` | OpenAI 官方文章正文、内嵌架构图或示意图明确披露的技术事实 | MDX-like（Markdown + JSX + 特殊分隔符 JS）、强零属性默认值原子组件、JS 置于控件前、流式自动闭合 JSX/Markdown、服务端输出 `Partial JS program`、隔离客户端 JS 运行时 + Host bridge、自定义 Reconciler、移动端原生视图渲染、保留内联 HTML 逃生舱 |
| **`ENGINEERING_INFERENCE`** | `[Cat-B]` | 为使 `OFFICIAL_FACT` 在计算机科学上无歧义成立而必然推导出的工程约束 | 未闭合分隔符 JS 必须暂缓执行（不得提前求值）；自动闭合临时标签不可改变节点身份；状态槽值必须 JSON 可序列化以支持 `Saved state` 持久化；跨端协议不能包含浏览器 DOM 对象 |
| **`PROJECT_DECISION`** | `[Cat-D]` | Campus Shopping 面向本仓库约束与语言完备性独立作出的规范选择 | 具体分隔符 `:::js [scope="document"] ... :::`、响应式 API `state()` / `derived()` / `batch()`、PascalCase 组件命名规则、JSON Schema Draft 2020-12 AST 格式、31 项 `IUI-*` 诊断码、`resource()` 语法、QuickJS-NG WASM 候选选型与 Vue 3 目标渲染器 |
| **`UNVERIFIED_HYPOTHESIS`** | `[UNKNOWN]` | 尚未经实测验证的工程假设或 OpenAI 未公开细节 | OpenAI 内部精确 BNF 与分隔符字符；商业 API 模型使用 `state()/derived()` vs `useState()` 的真实生成一次通过率差异（留待 Phase 07 实测）；Phase 02 编译器宿主语言最优绑定形态 |

*(注：引用外部开源项目如 OpenUI Lang、Vercel json-render、Google A2UI 或 Disdjj 逆向分析时另标 `[Cat-C]`，绝不混入 `OFFICIAL_FACT`。)*

---

## 2. OpenAI 官方语言与架构十大核心问题逐条证据回答

| # | 核心问题 | 官方原文证据与归因 | 对 Phase 01 语言规范的直接约束 |
| :-: | :--- | :--- | :--- |
| **1** | **为什么使用 Markdown、JSX、JavaScript？** | `OFFICIAL_FACT`：模型在预训练阶段已阅读海量 Web 代码与 React/JSX/Markdown，天然精通该语法体系；无需把有限的后训练预算浪费在教模型一门陌生语法上，而可集中训练**设计品位（taste）与何时用 UI vs 纯文本的判断力（judgment）**。 | 语言规范 `MUST` 以标准 GFM Markdown、标准 PascalCase JSX 与标准 ES2022 JS 子集为骨架，零陌生位置参数 DSL。 |
| **2** | **为什么放弃过度定制的专用语法？** | `OFFICIAL_FACT`：固定卡片模板与封闭专用语法无法适应千变万化的长尾交互需求，且每增新场景都要工程师维护路由和专用模板；过于专有的新语法则会迫使模型耗费后训练容量学语法并抬高语法错误率。 | `MUST NOT` 采用 OpenUI Lang 式调用链、JSON UI Schema 或 `CampusXXX` 业务微工具集合作为模型输出主语言。 |
| **3** | **为什么使用 MDX-like 混合表达方式？** | `OFFICIAL_FACT`：真实回答需要在解释性文字、公式列表、交互控件、图表之间自然过渡；MDX-like 允许简单问题直接输出纯 Markdown，复杂问题在同一条回答中自然混排任意数量图文与交互元素。 | 废除 `lead -> single UI -> tail` 单向结构；`Document` 顶层 `MUST` 允许任意有序交错的 `Markdown`、`JavaScriptBlock`、`JSXElement` 与 `JSXFragment`。 |
| **4** | **为什么组件需要强大的默认值？** | `OFFICIAL_FACT`：以受控原子设计系统组件（原文示例 `box`、`text`、`Heading`、`button`、`checkbox`、`slider`）替代裸 HTML `div`/`span`，并让每个组件在**零属性（"no properties set"）时即具备高质量默认样式**，降低模型单遍流式生成时的样式决策负担与 Token 开销。 | `component-registry.json` 中视觉属性 `MUST` 提供高质量语义令牌默认值；同时依据 `ENGINEERING_INFERENCE` 与校园交易红线，**商业关键数据字段（`skuRef`、`proposalRef`、`quantity`）`MUST NOT` 设虚假默认值**。 |
| **5** | **为什么 JavaScript 逻辑可以出现在控件之前？** | `OFFICIAL_FACT`：整页 HTML 生成通常把 `<script>` 放在页面末尾，导致用户必须苦等整条回答生成完才能交互；通过用特殊分隔符包裹 JS 块并允许模型**紧邻控件之前输出该控件所需的最小逻辑**，服务端编译后即可在回答前半段立刻交付可交互控件。 | 规范 `MUST` 支持 `:::js ... :::` 在对应 JSX 控件之前声明状态、派生值与事件函数，并支持多段逻辑块随回答进程分段出现。 |
| **6** | **为什么用户必须能在回答尚未生成完时开始交互？** | `OFFICIAL_FACT`：生成丰富交互回答往往持续数秒至十余秒；首个控件渲染完成即允许拖动滑块或点击按钮，能显著降低感知延迟并提升交互连贯性，且用户操作后的状态不可被后续流式更新重置。 | 规范 `MUST` 定义逐前缀 `COMMITTED` 提交边界、节点稳定身份（`syntheticAutoClosed` 转真闭合时不改 `nodeId`）以及用户状态优先不变量。 |
| **7** | **为什么需要服务端增量编译？** | `OFFICIAL_FACT`：模型按 token 流式输出，不能等全部输出结束才编译；服务端编译器边收边构建 `Partial JS program`、自动闭合未完成 Markdown/JSX（*"supplies an implicit end tag"*）并提前触发异步任务（如搜图），经 Codex 优化后服务端增量 CPU 开销降至个位数百分比。 | 语言规范 `MUST` 支持无换行边界切换、任意 UTF-8 字节切分等价、安全可逆自动闭合及 `resource()` 声明提前识别（供 Phase 02 实现 $O(\Delta n)$ 编译器）。 |
| **8** | **为什么需要隔离 JavaScript Runtime？** | `OFFICIAL_FACT`：模型自主编写的程序可能出错或被提示注入诱导外泄数据；因此编译后的程序必须在与主站隔离的客户端沙箱运行时中执行，仅经由 `Host bridge` 传递安全 UI 更新与受控动作，直接 `fetch` 外发在边界硬阻断（经 Daybreak `10,000` 次蜜罐红队测试）。 | 语言规范 `MUST` 划清四层防御边界：语法禁绝动态代码加载与宿主全局，静态语义校验作用域与能力白名单，同时明示 AST 白名单不能替代 Phase 03 运行时沙箱隔离。 |
| **9** | **为什么需要自定义 Reconciler？** | `OFFICIAL_FACT`：程序在流式生成过程中不断演进，若整树重挂载将清空用户正在操作的控件状态；自定义 Reconciler 持续追踪组件身份与本地状态，仅向渲染器发送最小 UI 差异，保证用户已拖动的滑块不被后续流式更新打回原位。 | Phase 01 `MUST` 在 AST 与语义层冻结与 Phase 00 5 元组 `StateIdentity` 一致的层次化节点身份（`parentScopePath` + `localKey` + `componentType` + `stateDeclarationId`），为 Phase 04 Reconciler 提供无歧义锚点。 |
| **10** | **为什么需要平台原生组件渲染？** | `OFFICIAL_FACT`：大量对话发生在移动端，多 WebView 既沉重又易崩溃且与系统手势/地图/浮层割裂；将编译后逻辑经自定义 Reconciler 映射为各平台原生组件（Web 原生组件、iOS/Android 原生视图），同时保留隔离 HTML 逃生舱服务于 3D/Web Audio 等极少数特殊场景。 | Phase 01 的 AST Schema 与组件契约 `MUST` 100% 平台无关（零 DOM/Vue/React 对象、零 `style`/`className` 泄漏），仅保留禁用态 `<HtmlSandbox>` 占位契约供 Phase 08 隔离验证。 |
