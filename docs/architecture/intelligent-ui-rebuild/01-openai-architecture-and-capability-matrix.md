# 01 · OpenAI Intelligent UI 公开架构研究与能力矩阵

> **原文来源**：Andrew Chen & Ethan Kay (OpenAI Members of Technical Staff), *How we built Intelligent UI in ChatGPT*, 2026-12-18 (`https://openai.com/index/how-we-built-intelligent-ui/`).
> **审计日期**：2026-12-22｜**阶段**：Phase 00（架构重建可行性与原型验证）

---

## 1. 信息边界声明（严格区分四类认知）

| 类别 | 定义与范围 |
|---|---|
| **① OpenAI 官方明确公开事实** | 完整阅读 2026-12-18 官方博文确认的技术设计、问题动机与工程数据（详见第 2 节逐条引用）。 |
| **② 基于公开架构的合理推导** | 由公开组件职责（流式自动闭合、服务端编译、客户端状态保持协调器、沙箱执行、受限 API）推导出的通用系统工程设计（如增量块缓存、语义状态键、版本化事件撤销）。 |
| **③ 本项目自主实现方案** | 本 Phase 00 原型在 `experiments/intelligent-ui-rebuild/` 中落地的具体选型与代码：`iui-mdx-v1` 格式（`:::js ... :::` 分隔符）、Babel AST + `marked` 增量服务端编译器、QuickJS-NG WASM + Web Worker 隔离沙箱、17 个 Vue 3 原生基础组件。 |
| **④ 尚未公开或尚未验证的假设** | OpenAI 未公开的内部实现（精确 JS 分隔符语法、编译器语言、线上字节码/序列化协议、具体沙箱引擎、协调器 Key 算法、后训练奖励函数与 Daybreak 细节）；以及本项目尚未实测的真实外部模型 20 任务生成准确率（`NOT_RUN`）与生产高并发压测。 |

---

## 2. 针对 OpenAI 公开架构 14 项核心问题的逐条研究

### Q1. 为什么传统 Markdown 无法满足需求？
- **官方事实**：Markdown 紧凑、Token 效率高、语法简单适合流式渐进渲染，且预训练数据中极丰富；但它局限于纯文本与静态基础排版（标题、表格），当答案需要图示、对比工具、滑块模拟或让用户直接采取操作时，纯文本成为表达模型智能的上限。

### Q2. 为什么固定业务卡片（Prebuilt Answer Cards）存在表达上限？
- **官方事实**：预制卡片（如单城天气卡、股票走势卡）在可预测场景下速度快、视觉精致、Token 极少；但用户需求稍作变化即失效——例如单城天气卡无法并排对比西雅图与波特兰的周日天气，只能把单城卡片重复放两次。面对每日数十亿条长尾请求，提前为每种需求设计、开发、测试卡片不可扩展；即便用 Agent 提前生成大量卡片，模型仍须额外消耗推理去判断“该用哪张卡”。

### Q3. 为什么直接生成 HTML 存在性能与体验问题？
- **官方事实**：内联 HTML 虽具极高自由度，但存在两大硬伤：
  1. **生成慢且耗 Token**：哪怕小型交互体验也需要大量 Token 描述布局、样式与行为，只适合“发起后离开等待结果”的重任务，不能放到每次日常对话关键路径；
  2. **移动端 WebView 瓶颈**：移动端必须用 WebView 渲染 HTML，多 WebView 同时打开曾导致 App 崩溃，且即便样式正确，视觉与交互上仍有明显“网页嵌入对话”的割裂感。

### Q4. 为什么选取 MDX-like 混合表达格式（Markdown + JSX + JavaScript）？
- **官方事实**：OpenAI 尝试过多种自定义 DSL，最终收敛到模型在预训练阶段已极其熟悉的既有标准组合——**Markdown + JSX + JavaScript**（形似 MDX，但使用自有组件库，仅因安全或延迟需要做受限偏离）。例如官方示例：
  `## Bake sale` + `const [n, setN] = useState(10)` + `${n * 2} raised` + `<button onClick={() => setN(n + 1)}>Sell a cookie</button>`。
  核心收益：模型无需从零学新语法，后训练算力可以集中在**视觉审美与交互判断**；同时保留 Markdown 的高 Token 效率与 JavaScript 的完整交互表达力。

### Q5. 为什么使用基础组件（Primitives）而非全部业务组件？
- **官方事实**：组件粒度是关键权衡——用低层原语（如 `box`、`text` 替代 HTML `div`/`span`）配合高层常用组件（`Heading`、`checkbox`、`button` 等），既足够底层以组合出工程师未预见的新界面，又足够抽象使模型不必每次重造整套 UI 系统。

### Q6. 服务端编译器负责哪些工作？
- **官方事实**：服务端在模型 Token 流式输出期间即时编译，承担三类核心职责：
  1. 将模型输出编译为可在各端运行的 JavaScript 程序；
  2. **流式自动闭合**：一旦 JSX 起始标签完整到达即补齐隐式结束标签，使客户端在子节点仍在生成时即可显示；
  3. **提前触发服务端异步工作**：一旦识别到需要异步资源（如埃菲尔铁塔图片搜索标签），立即在服务端并发拉取，待结果返回后原地回填（patch into place），不阻塞模型继续生成。
- **官方性能教训**：早期压测中，把编译器/运行时引入每条请求关键路径曾令服务端 CPU 翻倍；OpenAI 通过多 Codex Agent 并行剖析落地数十项细微优化，最终将增量 CPU 成本降至低个位数百分比。

### Q7. 如何在生成未结束时提供可用交互？
- **官方事实**：传统模型生成 HTML 常把 `<script>` 放在文末，导致用户在整段生成结束前无法交互。Intelligent UI 采用两项配合机制：
  1. **JSX 与 Markdown 自动闭合**，让局部组件提前可见；
  2. **JavaScript 代码块特殊分隔符**，允许模型在每个交互控件出现之前就近写出该控件所需的最小逻辑代码，从而在后续内容尚未生成完成时，前半部分控件已具备真实交互能力。

### Q8. 为什么 JavaScript 必须隔离执行？
- **官方事实**：模型生成的 JS 代码属于不可信代码。若直接在主页面（`chatgpt.com`）执行，代码将继承页面完整权限，可篡改回答之外的宿主内容或借 `fetch` 外泄用户数据。OpenAI 将代码运行在隔离沙箱中，仅通过受限 API 发起动作，并仅向渲染器发送安全的 UI 更新；同时使用 Daybreak 驱动的大规模自动化红队（尝试向蜜罐端点外泄合成数据）持续加固隔离边界。

### Q9. 为什么需要客户端 Runtime？
- **官方事实**：服务端只编译出程序，客户端 Runtime 负责：(1) 在沙箱中执行编译后的程序；(2) 管理单条回答的局部状态；(3) 响应用户交互并在本地即时重算，避免每次拖动滑块/点击按钮都重新请求 LLM；(4) 通过自定义 Reconciler（协调器）计算变更范围并仅向渲染器下发增量更新。

### Q10. 如何保持组件身份及已有状态？
- **官方事实**：流式生成期间用户可能已开始操作（例如拖动滑块修改数值），下一版流式程序到达时绝不能把滑块重置回初始值。客户端 Runtime 必须在跨程序版本更新时**保持组件身份（component identity）与用户状态（state）**。
- **本项目自主实现方案（推导 + 原型验证）**：OpenAI 未公开其内部身份算法；本原型采用两层稳定锚定——(a) 编译期 Babel AST 将 `const [budget, setBudget] = useState(100)` 重写为语义键 `__useState("var:budget", () => 100)`，跨版本升级复用隔离区持久状态表，永不覆盖用户已改值；(b) 组件 `nodeId` 锚定到 `blockId + component + 显式 id/key`（而非全局 DFS 位置索引）。

### Q11. 如何处理异步资源？
- **官方事实**：由服务端编译器在流式解析阶段提前发现异步资源声明并立刻发起后台获取，完成后以补丁形式回填至占位位置，不中断流式主链路。
- **本项目原型验证**：`<AsyncResource resourceId="dorm-tip" query="..." />` 被编译器识别后立即在服务端并发执行模拟预取，通过 SSE `async_resource_patch` 回填至 QuickJS 运行时并局部刷新 UI，且不重置用户已修改的 `budget=200`。

### Q12. 如何实现不同平台的渲染适配？
- **官方事实**：ChatGPT 大量对话发生在移动端，WebView 无法满足原生流畅度与系统能力。因此客户端 Runtime 输出平台无关的 UI 更新指令，由 Web/iOS/Android 各自的**平台原生渲染器**映射为原生视图，无缝接入系统手势、动画、导航、地图与图片查看器。
- **本项目推导与适用性**：保持 `ProgramUpdate -> RenderInstruction (JSON VNode + PatchOp)` 与 Vue 渲染器解耦，使同一套编译器与沙箱引擎未来可直接复用至校园商城 Web、微信小程序/移动端、RAG 客服、WMS Agent 与 B2B 选品等不同宿主。

### Q13. 为什么需要 HTML 扩展机制（Escape Hatch）？
- **官方事实**：再通用的原语组件库也会遇到超出设计边界的需求（如 3D 渲染库、调用 Web Audio API 的和弦探索器）。OpenAI 保留内联 HTML 作为逃生舱，并注入共享设计样式使其融入回答。
- **本项目边界**：Phase 00 8 类核心场景 100% 运行在原生基础组件上（零 `v-html`）；HTML 扩展机制在 Phase 01+ 仅可作为显式隔离的独立源 `sandbox="allow-scripts"`（禁止 `allow-same-origin`）iframe 逃生舱按需开放。

### Q14. 模型训练、组件默认值与生成质量之间的关系？
- **官方事实**：日常对话在数秒内即开始流式展示，模型没有“运行→看错→改样式”的多轮修正循环，必须在单次生成中做对。OpenAI 把大量视觉规范内化为**组件零属性默认值（Good Defaults）**——每个组件在不传任何样式属性时，单独或组合展示都美观协调。这使得模型单次生成需要做出的决策更少、Token 更省，后训练得以聚焦在“何时该用图表/滑块/表格而非纯文本”的交互判断上。

---

## 3. 架构能力矩阵（22 项核心工程能力）

> 状态说明：`已有` = `main`/`#144` 已有生产代码；`原型已验证` = 本次 Phase 00 独立实验已实测通过；`待 Phase 01+` = 尚未进入生产链路。

| # | 能力域 | 官方公开依据 | 目标能力 | 当前仓库实现（`main` / `#144`） | 差距 | 可行技术方案 | 验收方法 | 归属阶段 |
|---|---|---|---|---|---|---|---|---|
| 1 | 混合表达协议 | Markdown + JSX + JS 混合格式 | 支持文本、组件、状态、表达式与回调混排 | `#144` 仅用 OpenUI-lang 静态声明语句，正则拒绝 `$var` 与逻辑代码 | 无法表达自由计算、条件渲染与自定义事件回调 | `iui-mdx-v1`（Markdown + `:::js:::` + JSX） | 编译器单测 + 8 类场景实测 | Phase 00（原型已验证）→ Phase 01 |
| 2 | 流式自动闭合 | 起始标签完整即补隐式结束标签 | 未闭合 JSX 在流式期间提前可渲染 | `#144` 调用一次性 `createParser().parse()`，未使用 `createStreamingParser` | 缺失增量自动闭合与未闭合 JS 安全延后 | 流式块扫描器 + LIFO JSX 自动闭合 + 未闭 JS 挂起 | `tests/compiler.test.ts` 流式自动闭合单测 | Phase 00（原型已验证）→ Phase 01 |
| 3 | 真增量服务端编译 | 服务端逐 Token 编译并压低增量 CPU | 已闭合块缓存，仅重编脏尾部（$O(\Delta)$） | `#144` Python/Java/前端三端每行全量重解析（$O(N^2)$） | 文档增长时编译耗时线性膨胀 | `IncrementalCompilerSession` 块级 AST 缓存（Node.js / SWC 服务） | 10–80 块扩展曲线基准（尾块编译恒定 ~0.2ms） | Phase 00（原型已验证）→ Phase 01 |
| 4 | 服务端零模型 JS 执行 | 服务端只编译不执行不可信模型逻辑 | 编译器仅做 AST 解析、改写与静态校验 | `main`/`#144` 不执行 JS（因无 JS 逻辑） | 须确保引入 JS 表达后服务端零执行风险 | 纯 Babel AST 解析+代码生成，严禁 Node `vm`/`eval` | 源码审计 + 恶意代码编译期不触发执行测试 | Phase 00（原型已验证） |
| 5 | 编译期静态安全闸门 | 限制偏离以保障安全与延迟 | 拒绝 `import`/`export`/`with`/`eval`/`__proto__`/危险属性 | `#144` 仅正则过滤，存在标识符误报循环缺陷 | 正则易被绕过或误伤合法语法 | Babel AST 遍历强制拒绝违禁语法节点 | `tests/compiler.test.ts` + 对抗性探针 | Phase 00（原型已验证） |
| 6 | 客户端强隔离 JS 沙箱 | 模型代码在隔离沙箱执行，无法触及宿主页面 | 独立线性内存堆、无宿主 DOM/Cookie/Storage/网络 API | `#144` 无客户端模型 JS 运行时 | 宿主 `eval`/Worker/普通 iframe 均不构成完整沙箱 | QuickJS-NG WASM 运行于 Dedicated Web Worker | 15 项威胁模型 + 浏览器 Canary 隔离实测 | Phase 00（原型已验证）→ Phase 01 |
| 7 | 确定性 CPU 超时中断 | 不可信代码不能卡死客户端主线程 | 死循环/重计算可在毫秒级确定性中断并回收 | 无 | JS 单线程死循环将冻死浏览器标签页 | QuickJS `setInterruptHandler`（150ms）+ Worker Watchdog（600ms） | `while(true){}` 中断与主线程 0 长任务测试 | Phase 00（原型已验证） |
| 8 | 硬内存与栈上限控制 | 隔离运行边界与稳定性保障 | 内存炸弹与无限递归触发隔离区 OOM/栈溢出而不崩宿主 | 无 | 恶意数组分配可令浏览器 Tab OOM 崩溃 | QuickJS `setMemoryLimit(16MB)` + `setMaxStackSize(512KB)` + 故障隔离销毁 | 内存炸弹/深递归安全测试 + 宿主恢复验证 | Phase 00（原型已验证）→ Phase 01（增 Worker 定期回收） |
| 9 | 响应式状态与局部派生 | React 风格 `useState`、绑定与派生公式 | 模型自主声明状态、派生计算与条件分支，本地零 LLM 交互 | `#144` 全部 14 项交互均由 Vue 硬编码，`sameStoreOnly` 为死代码 | 无法由模型定义新公式或新状态机 | 编译期 `useState` 语义键改写 + QuickJS 持久状态表 | 场景 1–8 确定性金标准数学校验（0 次 LLM 请求） | Phase 00（原型已验证） |
| 10 | 跨版本组件与状态身份保持 | 流式更新不重置用户已拖动滑块状态 | 跨 `ProgramUpdate` 保留状态与稳定节点 ID | `#144` 流式结束卸载重挂载直接清空状态；`slot-0` 位置键导致跨 SKU 污染 | 流式交互后状态丢失或错位 | 语义状态键 `var:<name>` + `blockId:Comp:key` 稳定 ID + 同宿主不卸载 | 场景 7 真实 HTTP SSE 可控屏障 E2E | Phase 00（原型已验证）→ Phase 01 |
| 11 | 流式期间真实即时交互 | 代码就近写在控件前，流未结束即可用 | 第一批控件到达即可交互，后续批次继承最新用户值 | `#144` 仅靠思考态禁用部分按钮，且结束后清零 | 流式期间无真实持久交互 | 分隔符 `:::js:::` 就近声明 + 可控 SSE 屏障验证 | 场景 7 时间线证明 `userEventTs < batch2Ts` | Phase 00（原型已验证）→ Phase 01 |
| 12 | 渲染树 Diff 与增量协调 | 自定义 Reconciler 计算最小 UI 变更 | 仅对变化节点打补丁，复用未变组件与焦点 | `#144` 每次全量替换解析树与 Store | 高频交互与流式帧存在无效重建 | `shared/reconciler.ts` VNode Diff 输出最小 `PatchOp[]` | Reconciler 统计 `reusedNodes`/`patchedNodes` + 100 次绘制 P95 ≤ 50ms | Phase 00（原型已验证） |
| 13 | 宿主结构化指令与事件校验 | 沙箱仅发送安全 UI 更新与受限事件 | 白名单组件/属性/深度/节点数/消息大小校验 + 撤销旧版事件 | `#144` `guardrails.ts` 无事件版本撤销，遗漏 `data:text/html` 正则 | 需防伪造 VNode、原型污染与过期事件重放 | `shared/validator.ts` 全量白名单 + `programVersion` 事件表隔离 | `tests/security.test.ts` + Agent G 8 项对抗探针 | Phase 00（原型已验证） |
| 14 | 通用基础与可视化组件库 | 低层原语 + 高层组件 + 零属性好默认值 | 至少 12+ 领域无关基础与图表组件，零属性美观 | `#144` 24 组件高度绑定校园商品卡片与固定预算面板 | 无法直接复用于非电商或未知工具 | 17 个通用 Vue 3 原语组件（含 `BarChart`/`Progress`/`Metric`）+ 统一设计 Token | 场景 6（非电商）与场景 8（陌生任务）零新增组件通过 | Phase 00（原型已验证）→ Phase 02（扩展表格/折线图） |
| 15 | 异步资源提前预取与回填 | 服务端识别标签即并发拉取并原地补丁 | 流式期并行获取异步资源，就绪后局部更新且保状态 | `main`/`#144` 仅同步全量注水 `itemsBySku` | 缺失流式期按需异步预取与局部回填协议 | 编译器输出 `asyncResources[]` → 服务端并发拉取 → SSE `async_resource_patch` | 场景 7 `AsyncResource` 从 `loading` → `ready` 且保持 `budget=200` | Phase 00（原型已验证）→ Phase 02（接入真实商品/图片预取） |
| 16 | 受控业务能力调用（Default-Deny） | 沙箱内代码仅能通过受限 API 发起动作 | 默认拒绝所有未注册能力，白名单能力经宿主/Java 权威复验 | `main`/`#144` 提案确认由 Java 强一致复验（需保留），但 `#144` UI 与提案 SKU 失配 | 需将沙箱动作安全桥接到 Java 零写权限提案链路 | 默认拒绝 Capability Broker + Java 实时复验（价格/库存/权限全归 MySQL） | 安全测试验证 `placeOrder` 默认拒绝、`formatCny` 允许；Phase 01 联调 Java 提案 | Phase 00（Broker 已验证）→ Phase 01 |
| 17 | 跨消息隔离与局部故障降级 | 单条回答故障不影响宿主与其他消息 | 每消息独立 Isolate，崩溃/超时降级为局部错误卡片 | `#144` `OmegaNodeRenderer` 有 `onErrorCaptured`，但无 Isolate 级资源隔离 | 需确保单消息死循环/OOM 不影响同会话其他消息 | 每 `messageId` 独立 `QuickJSRuntime` + `onErrorCaptured` | 浏览器跨消息故障隔离 E2E（Isolate B 超时，Isolate A 正常计数） | Phase 00（原型已验证） |
| 18 | 平台渲染器解耦 | 同一编译程序与运行时适配 Web/移动端原生视图 | 渲染指令 JSON 协议与 Vue 解耦，可替换渲染端 | `#144` 组件与 Vue Store 紧耦合 | 难以复用到小程序/移动端或其他业务前端 | `RenderInstruction` + `PatchOp` 平台无关 JSON 契约 | 协议 Schema 独立于 Vue；Node 无头测试与 Vue 浏览器共用同一 Runtime | Phase 00（契约已验证）→ Phase 03 |
| 19 | 隔离 HTML 扩展逃生舱 | 复杂 3D/Web Audio 场景提供内联 HTML 逃生舱 | 独立源 `sandbox="allow-scripts"` iframe，禁 `allow-same-origin`，仅高度通信 | 无（生产严禁 `v-html`） | 超出原语库的高级图形/音频能力尚无安全载体 | 独立源 sandboxed iframe + 严苛内部 CSP + 共享 CSS Token 注入 | Phase 02 专项安全红队与隔离验收 | Phase 02（设计已明确，未实现） |
| 20 | CSP 与静态安全边界兼容 | 安全隔离不放松宿主站脚本策略 | 严禁宿主 `eval`/`new Function`/`v-html`；评估 WASM CSP 策略 | `main` 生产为严格 `script-src 'self'` | QuickJS-NG WASM 需 `script-src 'self' 'wasm-unsafe-eval'` | 仅在 Worker/页面评估新增 `'wasm-unsafe-eval'`（绝不放开 `'unsafe-eval'`），并附 ADR 审批 | 真实 Chromium 带 CSP Meta 零违规通过；生产需 ADR 评审 | Phase 00（实验 CSP 已通过）→ Phase 01（需安全审批） |
| 21 | 真实外部模型自主生成与提示工程 | 预训练熟悉语法 + 后训练/提示引导交互判断 | 20+ 自然语言任务首次编译/渲染/交互与语义正确率可量化 | `#142` 有真实 LLM 6 态诊断，但尚无新协议实测数据 | 本环境无授权 `OPENAI_API_KEY`，尚未实测真实模型生成质量 | `scripts/eval-live-llm.mjs` 20 任务标准化评测 + 语法自动修复回路 + Few-shot 规范 | 授权后运行 20 任务统计首次成功率、修复成功率、Token 与延迟 | Phase 00（入口就绪，`NOT_RUN`）→ Phase 01 准入门槛 |
| 22 | 跨业务域可复用引擎边界 | 通用生成式 UI 基础设施而非单页特化 | 零业务硬编码内核，支持校园导购/RAG 客服/WMS/B2B/数据分析 | `#144` 紧耦合校园商城 SKU 与购物车模型 | 无法抽离为独立可复用包 | 内核（`shared`/`compiler`/`runtime`/`primitives`）零业务依赖，业务仅通过 Capability 与异步资源插件注入 | 场景 6、场景 8A/8B（GPA/贷款/温标/番茄钟）零改引擎全部通过 | Phase 00（内核通用性已验证）→ Phase 02 |
