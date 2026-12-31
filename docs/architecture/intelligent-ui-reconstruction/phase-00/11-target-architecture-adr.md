# 11 — 最终目标架构决策记录（Target Architecture ADR：OpenAI Intelligent UI Reconstruction）

- **状态**：`PROPOSED_FOR_INDEPENDENT_REVIEW`（Phase 00 冻结目标规范，严禁在 Phase 00 提前编码接入正式运行路径）
- **信息分类标识**：`[Cat-A]` OpenAI 官方公开事实 · `[Cat-B]` 官方事实直接推导需求 · `[Cat-C]` 第三方开源参考 · `[Cat-D]` 本项目实证设计决策 · `[UNKNOWN]` 官方未公开细节

---

## 0. 核心架构原则与三层主模型（Section 18 图 #6）

本 ADR 正式确立校园智能导购平台下一代生成式 UI 的唯一终态架构：**以 OpenAI 公开的三层模型（`Server-side Compiler -> Isolated Client Runtime -> Platform-native Renderer`，`[Cat-A]`）为核心骨架**，彻底终结“固定业务卡片”、“纯 JSON Schema UI”、“OpenUI Lang 单一无函数 DSL”与“无隔离动态执行”之间的反复摇摆。

```mermaid
flowchart TB
  subgraph LLM["[目标图 / Target] 模型混合输出层 (MDX-like)"]
    StreamIn["单流 MDX-like 回答<br/>Markdown 段落 + :::js 受控逻辑块 + JSX 原子组件 + 受控异步/HTML 声明"]
  end

  subgraph Layer1["[目标图 / Target] 第一层: Server-side Incremental Compiler (无状态流式编译)"]
    Lexer["持久化游标词法/语法状态机 (O(Δn) 单帧推进, 零换行死等)"]
    AutoClose["安全 LIFO 自动闭合器 (渐进闭合 Markdown/JSX, 暂缓未闭合 :::js)"]
    AstGuard["增量 AST 静态安全与权威价格校验 (零服务端 JS 执行)"]
    AsyncSched["流式异步资源提前调度器 (商品媒体/扩展属性并行预取)"]
    DeltaEmit["结构化增量块与程序补丁发射器 (BlockPatchEnvelope SSE)"]
    Lexer --> AutoClose --> AstGuard --> DeltaEmit
    AutoClose --> AsyncSched
  end

  subgraph Layer2["[目标图 / Target] 第二层: Isolated Client Runtime (浏览器独立 Worker 沙箱)"]
    CausalQ["MessageCausalQueue (每消息 FIFO 连续输入合并与离散提交因果屏障)"]
    WorkerPool["双通道 Web Worker 池 (streaming 通道完成后迁移至 interactive 通道)"]
    QjsVm["QuickJS-NG WASM 独立实例 (5元组 StateIdentity, 16MB 堆 / 512KB 栈 / 150ms 时间片)"]
    Ckpt["双阶段提交 + 健康检查点自动回滚 + 结构化语义事件重绑定"]
    HostCap["只读权威 Host Bridge (getAuthorityCatalog / syncDraftSelection, 零网络/零写库)"]
    CausalQ --> WorkerPool --> QjsVm --> Ckpt
    QjsVm <--> HostCap
  end

  subgraph Layer3["[目标图 / Target] 第三层: Platform-native Renderer (跨平台协议边界)"]
    Reconciler["层次作用域增量 Reconciler (Map<scopedNodeId, Node> O(1) 索引 + CoW 局部更新)"]
    WebVue["Web 原生渲染器: Vue 3 零属性默认原子设计系统 (36+ 原子原语, 零 React 19 双栈)"]
    HtmlFrame["受控隔离 HTML 扩展 Frame (null-origin sandbox='allow-scripts' + 严格静态 CSP)"]
    MobileExt["未来移动端扩展边界: iOS SwiftUI / Android Compose 原生 Renderer"]
    Reconciler --> WebVue & HtmlFrame
    Reconciler -. "共享纯 JSON UI Patch Protocol v2" .-> MobileExt
  end

  subgraph JavaAuth["[目标保持 / Invariant] Java 17 / MySQL 8.0 唯一交易权威层"]
    LockRpc["AgentToolGateway (drf-sig-v3 HMAC 签名草稿锁定)"]
    ConfirmTx["ProposalConfirmationCaseImpl (确定性锁序 + priceCent/quoteVersion/库存双遍实时复验)"]
  end

  StreamIn --> Lexer
  DeltaEmit -- "SSE 增量程序与文本流" --> CausalQ
  AsyncSched -- "SSE resource_resolved" --> WorkerPool
  Ckpt -- "纯 JSON UI Patch Envelope" --> Reconciler
  WebVue -- "用户提前交互事件" --> CausalQ
  HostCap -. "只读快照注入" .- LockRpc
  WebVue -- "用户点击确认加购" --> ConfirmTx
```

---

## 1–17 项强制架构决策逐项规范（Section 15 全量对齐）

### 1. 最终采用的回答语言及其设计原则（`[Cat-A]` + `[Cat-D]`）
- **决策**：采用 **MDX-like 混合流式语言（`campus-iui-mdx/2.0`）**，由模型已高度熟练的三类标准语法自由穿插组成：
  1. **标准 GFM Markdown**：自然语言解释、列表、引用；简单问答直接输出纯 Markdown，零围栏负担。
  2. **受分隔符包裹的受控 JavaScript 块（`:::js ... :::`）**：支持 `const/let`、纯函数与事件回调、数组/对象高阶变换、条件/循环、`useState(initial)`、派生计算、撤销/重做历史栈与比例分配求解器。
  3. **JSX 原子组件块（顶层 `<Box>` / `<Stack>` / `<Row>` / `<Grid>` / `<Card>` 等）**：支持 `{expr}` 数据绑定、箭头函数事件回调、`map` 列表渲染与嵌套局部函数组件。
- **最小安全语法约束**：禁止 `import/export`、`eval`、`Function`、`AsyncFunction`、`fetch`、`XMLHttpRequest`、`WebSocket`、`window`/`document`/`globalThis`、`__proto__`/`constructor`/`prototype` 访问与无限递归。
- **彻底废除的旧限制**：废除“整条回答只能有一个 `:::iui` 块”以及 `lead -> ui -> tail` 单向三明治结构，允许 `Markdown 1 -> JSX 1 -> Markdown 2 -> :::js + JSX 2 -> Markdown 3` 任意次序交错。

### 2. 服务端编译器的职责与边界（`[Cat-A]` + `[Cat-D]`）
- **核心职责**：
  1. 维护**持久化游标词法/语法栈状态机**，接收任意切分的 UTF-8 字节/字符流（无需等待 `\n` 换行符），单帧推进时间复杂度严格控制在 **$O(\Delta n)$**（对当前活跃微小表达式节点做受界局部 AST 构建，已闭合兄弟子树直接固化为不可变 IR 节点，彻底消灭 Baseline A `scanner.ts` 的 $O(N^3)$ 重扫与 Baseline B/C 的 $O(N^2)$ `"".join`）；
  2. 对未闭合 Markdown 与未闭合 JSX 标签执行**词法感知 LIFO 安全自动闭合**，对未闭合 `:::js` 块或未闭合事件回调表达式暂缓执行并标记受影响控件的 `bindingPending: true`；
  3. 执行增量静态安全 AST 校验（白名单组件、属性、事件与权威 SKU 引用检查，**服务端物理零执行模型 JS**）；
  4. 提取流中出现的异步媒体/数据引用并立即触发并行预取；
  5. **部署边界**：内聚为 AI 流式管线内的无状态编译模块（淘汰 Baseline A 独立的 `genui:4192` HTTP 容器跨进程往返开销）。

### 3. 程序增量传输方式（Section 18 图 #7 — `[Cat-B]` + `[Cat-D]`）
- **决策**：废除每帧重传完整 `ProgramUpdate`（Baseline A 256KB 下放大至 351.4MB）与终帧全量重写覆盖（Baseline B/C `hotpatched: True`）。采用 **`BlockPatchEnvelope` 单调序列增量协议**：
  - `prose_delta`：追加/闭合指定 `blockId` 的 Markdown 流；
  - `logic_commit`：仅在 `:::js` 块闭合通过静态校验后发送该逻辑块的增量字节码/AST 编译单元及导出的状态/处理函数签名表；
  - `jsx_view_delta`：发送指定 UI `blockId` 内新增或闭合的编译渲染片段增量（已固化兄弟节点只传引用 ID，不重传历史子树源码）；
  - 每个增量帧携带单调 `streamSeq`、`programVersion` 与 FNV-1a/XXHash 增量校验摘要，客户端按序组装并在缺帧时精确请求单块快照。

```mermaid
sequenceDiagram
  participant LLM as "上游模型 Token 流"
  participant Comp as "Server-side Incremental Compiler"
  participant Async as "受控异步资源解析器"
  participant Client as "Client Worker Sandbox + Reconciler"
  participant DOM as "Vue 3 Native Renderer"

  LLM->>Comp: Token 分片 "<Stack><Slider label='预算' value={b" (无换行)
  Comp->>Comp: 游标推进 O(Δn), 暂缓未闭合 value 表达式, LIFO 自动闭合 <Slider/><Stack/>
  Comp-->>Client: SSE jsx_view_delta (seq=1, block=ui-1, partial=true)
  Client->>DOM: 立即挂载首帧可见 Slider 骨架与标签 (T7 First Visible UI)
  LLM->>Comp: Token 分片 "udget} onChange={setBudget} /><AsyncMedia sku='sku_1'/>"
  Comp->>Async: 流未结束即并行发起 sku_1 高清图/扩展规格预取
  Comp-->>Client: SSE jsx_view_delta (seq=2, Slider 绑定闭合 interactive=true, Media 占位)
  Client->>DOM: Slider 立即可拖拽交互 (T9 First Interactive UI, 零CLS占位)
  Async-->>Comp: 资源就绪 (resourceVersion=1)
  Comp-->>Client: SSE resource_resolved (sku_1, resourceVersion=1)
  Client->>DOM: 因果校验通过后平滑回填图片, 不打断用户正在拖拽的 Slider
```

### 4. 客户端 JavaScript 执行方式（`[Cat-A]` + `[Cat-D]`）
- **决策**：采用重构加固后的 **QuickJS-NG WASM + 双通道独立 Web Worker（`streaming` Worker + `interactive` Worker）** 作为客户端隔离运行时：
  - 每个消息内独立 UI/程序上下文按 5 元组 `StateIdentity(tenantId, conversationId, turnId, instanceId, stateNamespace)` 分配独立 `QuickJSRuntime` + `QuickJSContext`；
  - 硬性资源配额：单实例堆上限 `16 MiB`、最大调用栈 `512 KiB`、单次渲染/事件中断预算 `150 ms`、Worker 级看门狗 `800 ms`；
  - Worker 启动自锁：在加载 WASM 前显式冻结并置空 Worker 全局 `self.fetch`、`self.XMLHttpRequest`、`self.WebSocket`、`self.EventSource`、`self.indexedDB`、`self.caches`；
  - 生命周期迁移：流式结束（`completed: true`）后，自动导出检查点并将实例从 `streaming` Worker 迁移至 `interactive` Worker（修复 `scheduler.ts:656` 永久锁死 Bug），确保下一轮新流若发生死循环强杀绝不影响历史已稳定卡片的交互。

### 5. State、Binding、Callback 的生命周期（Section 18 图 #8 — `[Cat-B]` + `[Cat-D]`）
- **State 身份**：顶层 `:::js` 中的 `const [x, setX] = useState(init)` 编译为语义槽位 `state::top::<varName>`（辅以声明序号回退映射）；局部组件内 `useState` 编译为 `state::scope::<hierarchicalParentPath>::<componentType>::<localKey>::<varName>`。一旦用户交互修改了某状态槽位，该槽位即打上 `userDirtyEpoch > 0`，后续任何流式增量重执行均跳过 `initThunk`，100% 读取用户最新值。
- **跨 `streaming -> done` 零重挂载契约**：前端流式消息与落库确认消息必须共享后端在 `event: started` / 首个 `artifact_delta` 即颁发的稳定 `turnId` + `instanceId` 作为 Vue 组件 `:key`（严禁 `Guide.vue` 在 `event: done` 时从 `blk-iui-drf_*` 切换为 `art-1` 并整树 `loadHistory` 重挂载！）。
- **流中事件因果与版本重绑定**：正式宿主强制接入 `MessageCausalQueue`：连续滑块输入在未跨越离散点击屏障时在队尾 $O(1)$ 合并；离散按钮点击立即 `sealBarrier()` 封存前置滑块终值；若事件在途期间流式 `programVersion` 递增，按编译器输出的结构化处理函数 AST 签名表执行确定性重绑定。

```mermaid
sequenceDiagram
  participant User as "用户真实操作"
  participant DOM as "Vue 3 原生控件 (IuiSlider / IuiButton)"
  participant Queue as "MessageCausalQueue (主线程因果屏障)"
  participant Worker as "QuickJS-NG WASM Worker"
  participant Stream as "SSE 流式编译器推送"

  Stream->>Queue: jsx_view_delta (programVersion=3, Slider 已闭合渲染)
  Queue->>Worker: loadProgramPatch(v3) -> 产出 Slider(value=100)
  User->>DOM: 拖拽第一个滑块 100 -> 165 (流仍在继续生成下方表格!)
  DOM->>Queue: enqueueContinuous(Slider.onChange, val=165, baseVer=3)
  Stream->>Queue: jsx_view_delta (programVersion=4, 新增下方对比表格)
  Note over Queue,Worker: Priority 0 用户事件优先于或与 v4 严格因果排序:<br/>语义重绑定 Slider.onChange 至 v4, state["var:budget"]=165 (userDirty=true)
  Queue->>Worker: dispatchEvent(val=165) + applyProgramPatch(v4)
  Worker-->>DOM: 局部 Patch: Slider 保持 165 + 新表格立即按 165 元预算高亮过滤!
  User->>DOM: 点击「锁定此预算方案」离散按钮
  DOM->>Queue: sealBarrier() + enqueueBarrier(Button.onClick)
  Stream->>DOM: event: done (稳定 turnId:instanceId key 不变, 零卸载/零重挂载!)
  Note over DOM: 滑块值 165、输入框焦点与展开折叠态在流结束后 100% 完好保持!
```

### 6. 组件身份与自定义 Reconciler（Section 18 图 #9 — `[Cat-A]` + `[Cat-D]`）
- **层次化节点寻址**：废除 Baseline A 要求全局唯一 `VNode.id`（遇跨父同 key 退化为 `REPLACE_ROOT`）与 Baseline B/C `@openuidev/react-lang` 使用数组位置下标 `key={i}` 的缺陷。每个渲染节点的规范身份定义为 **`ScopedNodeId = hash(ParentScopeId + "/" + ComponentTag + ":" + ExplicitOrCallsiteKey)`**：
  - 两个不同父卡片下各自包含 `key="sku_water_550"` 的子组件拥有完全不同的 `ParentScopeId`，天然互不冲突、互不串状态（完美通过 `D04`）；
  - 同一父容器下兄弟节点按 `ExplicitOrCallsiteKey` 执行双端 LIS（最长递增子序列）最小移动重排（`REORDER_CHILDREN`），绝不因排序变化卸载 `<input>` 或错位挂载局部状态（完美通过 `C04`、`D03`）。
- **$O(k)$ 局部补丁应用**：`HostReconciler` 内部维护 `nodeIndex: Map<ScopedNodeId, NodeEntry>` 哈希索引表，将单次补丁查找从 Baseline A 的 `findNodePath` 全树 DFS $O(N)$ 降至 **$O(1)$**（$k$ 个变更节点总耗时 **$O(k + D)$**，$D \le 18$ 为树深），并采用增量节点脏哈希替代每帧全树 `canonicalizeTree` 排序序列化。

```mermaid
flowchart TD
  subgraph Conflict["[目标图 / Target] 状态冲突与层次身份协调机制"]
    InPatch["新编译帧 v(K+1) 到达"] --> CheckKey["计算层次化 ScopedNodeId<br/>ParentScopeId / Tag : Key"]
    CheckKey --> Lookup["O(1) 查表 Map<ScopedNodeId, NodeEntry>"]
    Lookup -- "节点已存在且同类型" --> CheckDirty{"该节点绑定状态槽<br/>userDirtyEpoch > 0 ?"}
    CheckDirty -- "是 (用户已交互修改)" --> KeepUser["强制保留用户状态值<br/>仅合并模型新增的非状态布局/子节点属性"]
    CheckDirty -- "否 (用户未触碰)" --> ApplyModel["应用模型更新属性 (CoW 仅克隆祖先链)"]
    Lookup -- "同父列表顺序变化" --> LisReorder["LIS 最小 DOM 移动重排<br/>保持焦点、selectionStart 与滚动条"]
    Lookup -- "全新子节点" --> MountNew["局部挂载新子树 (兄弟节点 0 重渲染)"]
  end
```

### 7. 原子组件设计系统（`[Cat-A]` + `[Cat-D]`）
- **决策**：在 `frontend/` 构建**纯 Vue 3 原生零属性默认值原子组件系统**（重构升级 Baseline A 的 34 个 `Iui*.vue` 原语并吸收 Baseline C 优秀的排版与薄电商原语设计，彻底移除 React 19 双框架依赖）：
  - **布局与容器（9）**：`Box`, `Stack`/`Col`, `Row`, `Grid`, `Card`, `Divider`, `Tabs`, `Accordion`/`Collapsible`, `Carousel`
  - **排版与语义展示（8）**：`Heading`, `Text`, `Prose`, `Badge`/`Pill`, `Alert`/`Callout`, `Stat`/`Metric`, `CodeBlock`, `Quote`
  - **交互输入控件（10）**：`Button`, `IconButton`, `Slider`, `Stepper`, `Input`, `Textarea`, `Select`, `Checkbox`, `RadioGroup`, `Switch`, `Segmented`
  - **数据可视化与绘图（6）**：`Table`, `BarChart`, `LineChart`, `DonutChart`, `RadarChart`, `Svg`（含受控子标签 `Path`/`Polyline`/`Circle`/`Rect`/`Line`/`G`/`SvgText`）
  - **异步与薄商城原语（3）**：`AsyncMedia`, `ProductThumb`（只读绑定权威图片与详情抽屉触发）, `AuthoritativePriceTag`（只读绑定权威锁定单价/小计）
- **零属性默认值契约**：任何原语在 `<Card><Heading>标题</Heading><Slider /></Card>` 零样式参数调用下即自动继承商城当前激活皮肤（消费端 4 套 / 后台 3 套深浅色 CSS 变量）、间距节奏、焦点环、`min-width: 0` 防窄屏溢出与 ARIA 标签。

### 8. 异步资源获取与更新（`[Cat-A]` + `[Cat-D]`）
- 服务端流式编译器在扫描到 `<AsyncMedia>` 或白名单受控查询声明时，不等 LLM 流结束即在受控协程池并发拉取；
- 客户端渲染固定宽高比骨架占位符（零 CLS 跳动）；
- 服务端通过 SSE `resource_resolved` 推送 `{ resourceId, resourceVersion, payload }`，沙箱校验 `incoming.resourceVersion > currentVersion` 后单向更新资源槽并触发局部重渲染，绝不接受过期乱序响应。

### 9. 受控业务能力接口（Host Bridge）（Section 18 图 #10 — `[Cat-A]` + `[Cat-D]`）
- 沙箱内模型 JS **零直接网络权限、零 DOM 权限、零 Cookie/Session 访问权、零数据库/购物车直写权**；
- 唯一通信通道为初始化后立即从 `globalThis` 删除引用的闭包桥接句柄，仅开放严格 Schema 校验的窄能力：
  - `host.getCatalogSnapshot()`：读取本轮经 Java 锁定的只读商品权威字典（深度冻结副本）；
  - `host.proposeDraftSelection({ items: [{ skuId, quantity }], budgetCent })`：仅更新前端待确认提案选择态（供底部 Vue 权威确认栏实时核算展示），**绝不直接调用加购或下单 HTTP 接口**；
  - `host.openSkuDetail(skuId)`：通知宿主打开对应商品只读详情抽屉；
  - `host.sendFollowUpIntent(summary)`：需用户显式点击触发的下一轮对话意图建议（含流中门控与频率限制）。

```mermaid
flowchart LR
  subgraph SandboxWorker["[目标图 / Target] Web Worker 隔离边界 (self.fetch/WS/IDB 已物理抹除)"]
    subgraph QjsRealm["QuickJS-NG WASM 实例 (16MB 堆 / 512KB 栈 / 150ms 中断 / 冻结 Object.prototype)"]
      ModelCode["模型生成的 :::js + JSX 渲染程序"]
    end
    RpcValidator["Worker 侧 Schema & 节点数/深度/URL 白名单校验器"]
    ModelCode -- "纯 JSON 序列化树 + 草案建议" --> RpcValidator
  end

  subgraph HtmlExt["[目标图 / Target] 可选受控 HTML 扩展边界 (仅特殊模拟需求激活)"]
    NullIframe["<iframe sandbox='allow-scripts'><br/>(无 allow-same-origin -> 独立 opaque null origin)<br/>静态注入 CSP: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"]
  end

  subgraph HostPage["[目标图 / Target] Vue 3 商城主页面 (持有 HttpOnly Session & CSRF)"]
    HostReconciler["HostReconciler + Vue 3 原生原子组件"]
    AuthBar["Vue 权威价格核算与用户显式确认栏"]
    JavaApi["Java /api/v1/ai/proposals/{id}/confirm<br/>(唯一真实加购写入口)"]
  end

  RpcValidator -- "postMessage: UI Patch Envelope (零函数/零DOM句柄)" --> HostReconciler
  HostReconciler -- "单向只读 postMessage 数据快照 + 高度上报校验" --> NullIframe
  RpcValidator -- "仅 skuId + qty 建议" --> AuthBar
  AuthBar -- "用户真人点击 + CSRF Token" --> JavaApi
```

### 10. 商品价格、库存和权限的权威来源（`[Cat-D]` 核心不变量）
- **100% 保持现有 Java/MySQL 唯一权威架构不变**：
  - 候选商品召回、实时售价（`priceCent`）、规格单位价、库存余量与商家状态完全来自 Java `AgentToolGateway` 与 MySQL；
  - 锁定提案继续强制校验 `drf-sig-v3` HMAC-SHA256 签名；
  - 底部应付总价与确认加购请求完全由宿主 Vue `IntelligentUiBlock` 依据 `effectiveAuthority` 计算并发起；
  - `ProposalConfirmationCaseImpl.confirm` 保持确定性锁序与 `priceCent` / `quoteVersion` / 可用库存双遍实时复验，商家改价 1 分钱或库存归零立即在事务层拒绝并返回结构化错误码。

### 11. HTML 特殊扩展设计（`[Cat-A]` + `[Cat-D]`）
- **定位**：95% 以上导购、对比、图表、计算器与表单任务由第 7 节原子组件 + QuickJS 完成；仅针对原子组件无法表达的特殊自由 Canvas/物理光学模拟/富交互画布保留 `<IsolatedHtmlFrame>` 逃生舱。
- **硬性隔离条件（Phase 08 完整红队验证通过前不得启用）**：
  1. `sandbox="allow-scripts"`（**严禁添加 `allow-same-origin`、`allow-top-navigation`、`allow-popups`、`allow-forms`**），强制浏览器赋予独立不透明 `null` origin，物理阻断访问宿主 `document.cookie`、`localStorage` 与同源 API；
  2. 编译器在 `srcdoc` 头部强制注入不可绕过的 `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;">`，100% 阻断外联网络请求与数据外带；
  3. 宿主仅通过结构化 `postMessage` 单向投递脱敏只读业务快照，并对回传的尺寸消息做数值范围钳制（`height: 80px..720px`）与心跳超时销毁。

### 12. 运行时故障恢复（`[Cat-B]` + `[Cat-D]`）
- **彻底修复 Baseline A `F04` 僵尸 UI 缺陷**：
  - QuickJS 每次成功提交帧后在 Worker 内存就地保留轻量 `LastHealthyCheckpoint(programVersion, stateJson, treeHash)`（无需第二次跨线程 IPC）；
  - 若新流式帧或某个非关键事件处理器触发运行时抛错、`150ms` CPU 超时或 `16MB` OOM：自动销毁污染的 `QuickJSContext`，在 `<15ms` 内从 `LastHealthyCheckpoint` 重建干净上下文恢复用户已修改状态，仅对故障子树降级展示内联可恢复提示，**绝不将整条消息永久加入 `disposedKeys` 墓碑**；
  - 若整个 Worker 线程意外崩溃，`SandboxWorkerClient` 自动拉起新 Worker 并重放最近检查点 + 最新 `effectiveAuthority`（修复权威快照丢失缺陷）。

### 13. 未来多端 Renderer 的扩展边界（`[Cat-A]` + `[Cat-D]`）
- `compiler`、`runtime` 与 `protocol` 三个核心包强制实行**零浏览器 DOM、零 Vue、零 React API 依赖门禁**；
- 跨层通信仅使用平台中立的 `UiPatchEnvelope`（语义设计 Token 如 `gap="md"`、`tone="brand"`，禁止裸传 Web CSS class 字符串）与 `UiEventEnvelope`；
- Web 端使用 Vue 3 原生 Renderer 消费该协议；未来 iOS（SwiftUI）与 Android（Jetpack Compose）只需实现同一 `UiPatchEnvelope` 的原生组件映射表即可直接复用同一服务端编译器与 JS 沙箱逻辑。

### 14. 模型适配、提示词和评测体系（`[Cat-A]` + `[Cat-C]` + `[Cat-D]`）
- **能力分层认知**：明确区分基础模型通用编码能力、本仓 MDX-like 协议提示词与少样本示例、服务端静态诊断自愈，绝不假设调用公开 OpenAI API 即可自动获得 ChatGPT 内部闭源专项后训练权重（`[Cat-A]` / `[UNKNOWN]`）。
- **提示词准则**：吸收 PR `#171` 在实模实验中验证成功的**反过度设计负向示范**（问候、政策、单品直买输出纯 Markdown，零 UI 块）与高信息密度布局指南，同时移除所有为单一题目定制硬编码模板的做法。
- **门禁化评测**：保留 Phase 00 R1 升级后的 **16 项负向陷阱（含外部 E01/H03 反例直穿真实入口）+ 2 项正向对照行为 Oracle（`test_oracle_negative.py`）**、三阶段离线可复现流水线与 L0–L4 分层实验基准作为后续 12 个阶段的硬门禁；同步在 **Phase 09** 修复 Java `AiEnginePort.java:1086` `diagnostics = null` 丢失问题，确保真实 `upstreamResponseModel` 与降级次数 100% 可审计。

### 15. 旧引擎、当前 OpenUI 与未来新引擎的 13 阶段迁移关系（R1-08，`[Cat-D]`）
- **Phase 00（当前）**：不触碰任何正式运行代码；当前 `main` OpenUI 路径保持 100% 原样运行，PR `#171` 保持开放不动。
- **Phase 01–04（核心语言、编译器、沙箱与 Reconciler 隔离建设）**：依次独立完成 MDX-like 语言规范（Phase 01）、服务端增量编译器（Phase 02）、隔离 JS Runtime（Phase 03）、自定义 Reconciler 与状态保持（Phase 04），全程位于独立命名空间内，零修改线上默认路径。
- **Phase 05（原子组件与视觉设计系统）**：完成纯 Vue 3 原生零属性默认原子组件系统与 7 套皮肤适配；**严禁在本阶段切换默认引擎，严禁提前删除 OpenUI / React 历史兼容路径**。
- **Phase 06–11（端到端流式、真实模型、动态工具/隔离 HTML、校园 L4 业务集成、决策审美与性能安全压测）**：在受控特性开关与隔离环境下逐阶段完成端到端流式提前交互（Phase 06）、OpenAI 真实模型验证（Phase 07）、异步资源与隔离 HTML 扩展（Phase 08）、正式校园业务 L4 集成（Phase 09）、模型界面决策与视觉质量（Phase 10）及弱网/安全/故障恢复压测（Phase 11）。
- **Phase 12（综合独立验收和最终对标）**：仅在 Phase 12 完成全新盲测集上的综合独立验收、全部 `IUI-ARCH-001..016` 达到 `VERIFIED` 并获得项目负责人显式书面批准后，方可决策生产默认切流及后续 OpenUI / React 兼容路径退役。

### 16. 已冻结技术决策 vs 需后续阶段继续实验的决策清单（`[Cat-D]`）

| 类别 | 具体技术项 | 当前判定状态 |
| :--- | :--- | :--- |
| **已冻结确定决策** | 1. OpenAI 三层架构（Server Compiler -> Isolated Client Runtime -> Platform-native Renderer）<br/>2. MDX-like 多块自由穿插语言（Markdown + `:::js` + JSX）<br/>3. QuickJS-NG WASM + 双通道独立 Web Worker 隔离执行<br/>4. 5 元组 `StateIdentity` + `MessageCausalQueue` + 层次化 `(ParentScope, LocalKey)` Reconciler<br/>5. 纯 Vue 3 原生零属性默认原子组件系统（OpenUI/React 兼容路径须保留至 Phase 12 验收获批后）<br/>6. Java/MySQL 唯一交易写权威、`drf-sig-v3` 签名与确定性锁序实时复验<br/>7. 13 阶段不可压缩治理路线与统一严格行为 Oracle 验收制度 | **FROZEN（已冻结）** |
| **需 Phase 02/03/04 实验敲定** | 1. 游标式增量编译器在 Python 流进程内以原生扩展/子模块实现 vs 嵌入式轻量编译协程的进程部署形态（Phase 02，目标：零跨容器 HTTP 延迟且单帧 $<1.5\text{ms}$）<br/>2. QuickJS CPU 中断预算采用纯墙钟时间片 vs 指令计数器的跨平台稳定性对比（Phase 03）<br/>3. 模型重编译改变顶层 `useState` 变量名时的位置+类型混合槽位迁移启发式准确率（Phase 04） | **EXPERIMENT_IN_PHASE_02_TO_04** |

### 17. 未解决的 P0 / P1 / P2 风险总览
全部未解决风险已按严重度、源码位置、触发条件、实际/预期行为、复现步骤与目标处置阶段完整登记于 `[13-risk-register.md](13-risk-register.md)`（共 5 项 **P0**、6 项 **P1**、4 项 **P2**）。
