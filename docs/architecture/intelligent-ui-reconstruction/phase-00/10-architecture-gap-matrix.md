# 10 — OpenAI 官方公开架构 vs 本仓三套基线能力差距矩阵

> **信息分类约定**：OpenAI 官方披露事实标记为 `[Cat-A]`，由官方事实直接推导的工程需求标记为 `[Cat-B]`，第三方开源实现标记为 `[Cat-C]`，本仓三套基线实测事实标记为 `[Cat-D]`，官方未披露内部细节标记为 `[UNKNOWN]`。

---

## 1. OpenAI 官方公开三层架构还原图（Section 18 图 #5 — `[Cat-A]`）

依据 `https://openai.com/index/how-we-built-intelligent-ui/` 原文逐句核验（详见 `[01-openai-official-evidence.md](01-openai-official-evidence.md)`），OpenAI 明确公开的核心架构由**类 MDX 回答语言**与**服务端编译器 -> 客户端隔离运行时 -> 平台原生渲染器**三层构成，严禁将第三方猜测的 `DIL`、`JSON Patch` 或特定沙箱引擎冒充为官方公开事实：

```mermaid
flowchart LR
  subgraph ModelPlane["[公开架构 / Cat-A] 模型生成层"]
    MDX["MDX-like 混合流式输出<br/>- 标准 Markdown 解释文本<br/>- 受分隔符包裹的 JavaScript 交互逻辑<br/>- 原子 JSX 原语 (box/text/Heading/button/checkbox/slider)<br/>- 零属性高质量默认值 + 特殊需求受控内联 HTML"]
  end

  subgraph Layer1["[公开架构 / Cat-A] 1. Server-side Compiler"]
    SComp["服务端增量流式编译器<br/>- 边流式生成边编译为 Partial JS program<br/>- 自动补全未闭合 Markdown 与 JSX 标签<br/>- 暂缓不完整可执行代码直至闭合<br/>- 提前触发异步图片/资源检索<br/>- 服务端 CPU 额外开销优化至个位数百分比"]
  end

  subgraph Layer2["[公开架构 / Cat-A] 2. Isolated Client Runtime"]
    CRun["客户端隔离运行时 + Custom Reconciler<br/>- 隔离执行模型生成的 JS 程序<br/>- 阻断直接 fetch, 仅经 Host bridge 受控通信<br/>- 经 Daybreak 10,000 次蜜罐红队攻击测试<br/>- Custom Reconciler 保护流中用户滑块/输入状态不被覆盖"]
  end

  subgraph Layer3["[公开架构 / Cat-A] 3. Platform-native Renderer"]
    PRend["跨平台原生渲染层<br/>- Web 原生设计系统组件<br/>- 移动端原生视图 (Native mobile views, 非整页塞入 WebView)"]
  end

  MDX --> SComp -- "流式 Partial JS program + 异步资源回填" --> CRun -- "安全原生视图树与增量协调" --> PRend
  PRend -- "用户提前交互事件回传" --> CRun
```

> **必须显式标记为 `[UNKNOWN]` 的官方未披露边界**：OpenAI 原文**未披露**其服务端编译器的具体实现语言（Rust/Go/C++/TS 均属 `[UNKNOWN]`）、客户端隔离运行时的具体引擎选型（QuickJS WASM / Web Worker / iframe / iOS JavaScriptCore / Hermes 均属 `[UNKNOWN]`）、以及线上 Partial JS program 的精确二进制/JSON 帧字段格式（`[UNKNOWN]`）。

---

## 2. 十六维架构差距对照矩阵（OpenAI 目标 vs Baseline A / B / C）

| 能力 ID | 评估维度 | OpenAI 公开基准 (`[Cat-A]` / `[Cat-B]`) | Baseline A (`e8d8f772`, 旧自研引擎) (`[Cat-D]`) | Baseline B (`780e390a`, 当前 `main`) (`[Cat-D]`) | Baseline C (`db568d0a`, `PR #171`) (`[Cat-D]`) | 核心差距根因 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`IUI-ARCH-001`** | 回答语言与多块混排 | MDX-like 任意穿插 Markdown + JS + JSX | 编译器支持 MDX，**但 Python 截断为单块** (`B01-B04` FAIL) | 自定义 OpenUI 行式 DSL，**单块限制** (`B01-B04` FAIL) | 自定义 OpenUI 行式 DSL，**单块限制** (`B01-B04` FAIL) | `SingleStreamInterleavedSplitter` 单向 `lead->ui->tail` 锁死单块 |
| **`IUI-ARCH-002`** | 模型自主写程序 | 自主编写状态、函数、循环与联动算法 | **支持**（QuickJS ES2020，`C01-C04`+`H03` 全部 PASS） | **不支持**（仅 4 个固定 `Campus*` 微工具，`C01-C04` UNSUPPORTED） | **部分支持**（Pratt 表达式 + `@Sort` 通过 `C02/C04/H03`；**`C01/C03` 语法不可表达**） | OpenUI DSL 无函数/循环/可变栈且 `Slider` 无 `onChange` |
| **`IUI-ARCH-003`** | 服务端增量编译 | 真流式增量编译，服务端 CPU 开销低个位数 % | **伪增量**：活跃根标签内 $O(N^3)$（64KB 超 12s 中止）；Python 丢弃 Delta 放大 174x 带宽 | **伪增量**：Python 死等 `\n` + `"".join` $O(N^2)$（256KB 放大 `1679x`） | **伪增量**：流式仍为 `\n` 阻塞 + $O(N^2)$ 拼接与 `sp.set()` 重扫（放大 `423x`） | 缺少持久化词法/AST 游标状态机与增量补丁直传 |
| **`IUI-ARCH-004`** | 未完成语法渐进展示 | 自动闭合 Markdown/JSX，暂缓未完成 JS | 支持 JSX 自动闭合与 `:::js` 暂缓；`{a > b}` 深度扫描有 Bug | `P00-03` 首帧正则三重误判 + 多行 `Col([\n...])` 终帧截断为空 | 修复多行截断，但 **`P00-03` 首帧三重误判与空白 `@ready` 仍在** | 用粗糙正则 `_OPENUI_ROOT_RE` 代替真实 AST 与可见像素门控 |
| **`IUI-ARCH-005`** | 客户端隔离运行时 | 隔离执行环境 + Host bridge + 禁直接 `fetch` + 10k 红队验证 | **具备** QuickJS-NG WASM Worker（16MB/150ms），但超时永久墓碑化 (`F04` FAIL) | **缺失**（主线程 React 直接求值 DSL，无独立 JS 沙箱） | **缺失**（主线程 React 直接求值 DSL，无独立 JS 沙箱） | `#163` 为省去跨容器编译直接删去了 QuickJS WASM 层 |
| **`IUI-ARCH-006`** | 组件身份与状态保持 | 流式演进绝不覆盖用户已修改滑块/输入值 | 5 元组 + `__scopeKey` 保持良好（`D01-D04` PASS），正式宿主硬编码 `iui-1` | **`D01-D04` 全部 FAIL**：`event: done` 重挂载清空流中编辑，`skuId` 跨父卡串用 | **`D01-D04` 全部 FAIL**：`Guide.vue` `done` 换 key 重挂载与 `skuId` 全局串用未修 | `blk-iui-drf_* -> art-1` 换 key 销毁组件树 + 全局扁平 Store |
| **`IUI-ARCH-007`** | 自定义 Reconciler | 增量差异协调，保持焦点、选中态与兄弟节点身份 | CoW 树补丁保留引用，但 `findNodePath` 为 $O(k \cdot N)$ 且跨父重 key 整树替换 | React `renderDeep` 用数组下标 `key={i}` + `CartBridgeContext` 全树重渲染 | 修复 60fps 桥接重渲染，但 `@openuidev/react-lang` 内部仍为 `key={i}` 与 $O(N)$ 求值 | 第三方 `react-lang` 内核使用位置下标 `key={i}` |
| **`IUI-ARCH-008`** | 流式提前交互 | 首组件出现即可交互并保持因果顺序 | 参考宿主支持，**正式 `IntelligentUiBlock` 漏接因果队列丢事件** | 流中 `Button` 被禁用 (`H04` FAIL)，滑块流后被重置 (`D01` FAIL) | 流中 `Button` 仍被强制 `disabled` (`H04` FAIL)，滑块流后仍重置 (`D01` FAIL) | OpenUI `Button` 在 `isStreaming` 锁死 `disabled` + `Guide.vue` 重挂载 |
| **`IUI-ARCH-009`** | 原子组件设计系统 | 正交小原语 + 零属性高质量默认值 + 深浅色自适应 | **34 个原生 Vue 3 原子组件**（零 React 开销，多视口 0px 溢出） | 退化为 4 个预制 `Campus*` 胖组件 + React 19 双栈 | 恢复 50+2 原子组件 + 精美样式（0px 溢出），但背负 **Vue 3 + React 19 双运行时** | 在 Vue 3 应用内嵌入 `@openuidev/react-lang` 导致双框架膨胀 |
| **`IUI-ARCH-010`** | 异步资源提前调度 | 流未结束即提前发起异步图片/资源检索并渐进回填 | 仅定义 `<AsyncResource>` 协议占位，未接线 | 仅同步读取已锁定商品快照图片 | 仅同步读取已锁定商品快照图片 | 服务端流式编译器与客户端异步资源通道尚未打通 |
| **`IUI-ARCH-011`** | 隔离 HTML 扩展 | 复杂特殊交互支持受隔离的内联 HTML | `#154` 移除不安全的 `IuiHtmlSandbox.vue` | 显式禁用 `HtmlView` | 显式禁用 `HtmlView` | 尚未建设独立 null-origin + 严格 CSP 双层隔离 Frame |
| **`IUI-ARCH-012`** | 跨平台原生渲染边界 | Web 与 iOS/Android 移动端共享编译/运行时，各自原生渲染 | 纯 JSON `VNode`/`Patch` 协议（含少量商城字段） | 紧耦合浏览器 React DOM | 紧耦合浏览器 React DOM | `@openuidev/react-lang` 与 React Fiber 直接耦合 |
| **`IUI-ARCH-013`** | 权威业务数据边界 | Host bridge 控制宿主交互，禁止模型越权 | Java 锁定 + 只读 `__authority` (`E01-E04`, `H05` PASS) | **`drf-sig-v3` HMAC + 确定性锁序双遍复验** (`E01-E04`, `H05` PASS) | **同 B** (`E01-E04`, `H05` 全部 PASS) | **无架构缺口（已达标，须在重建中 100% 保留）** |
| **`IUI-ARCH-014`** | 故障隔离与真实诊断 | 单点故障不波及全局，遥测可观测 | `F04` 超时变僵尸 UI；Java 丢弃 `diagnostics=null` | `ElementErrorBoundary` 通过 `F04`；Java 丢弃 `diagnostics=null` | Python 补溯源字段，但 `meta_sink.clear()` 且 **Java 仍硬编码 `diagnostics=null`** | QuickJS 缺检查点回滚；`AiEnginePort.java:1086` 未映射诊断字段 |
| **`IUI-ARCH-015`** | UI 决策克制与审美 | 简单问题纯文本，复杂需求才出高价值 UI | 确定性 PASS；实模 `gpt-4.1` 在 `A04` 误吐 UI | 实模 `gpt-4.1` 在 `A02` 与 `A04` 均误吐无意义 UI | 实模 `gpt-4.1` 在 `A02` 与 `A04` **100% 克制为纯文本** | PR `#171` 新增非 UI `policy_qa` 示例显著改善模型克制性 |
| **`IUI-ARCH-016`** | 严格多输入因果评测 | 真实交互有效性对照实验，拒绝静态假 UI | 历史测试缺真实浏览器正式宿主接线 | 历史单测多为正则/快照断言 | 新增组件单测，仍缺端到端多输入负向检验 Oracle | **已在 Phase 00 补齐**（6 陷阱负向验证 Oracle + 三基线实测） |

---

## 3. 核心架构诊断总结

1. **没有任何一套现有基线单独满足目标架构**：
   - **Baseline A** 拥有唯一正确的底层能力上限（MDX-like + QuickJS-NG WASM 自主程序执行 + Vue 3 原生原子原语 + 5 元组作用域隔离，确定性通过率最高 `24/30`），但败在**编译器活跃块 $O(N^3)$ 性能崩溃、正式宿主 `IntelligentUiBlock.vue` 漏接因果队列/增量补丁、以及超时永久墓碑化**。
   - **Baseline B / C** 拥有成熟的**商城权威价格/库存防篡改护栏（`drf-sig-v3` + `authorityGuard`）**与优秀的**UI 决策克制提示词工程（PR `#171`）**，但 OpenUI Lang 作为纯声明式无函数 DSL **从语言层封死了 `IUI-ARCH-001`、`IUI-ARCH-002`、`IUI-ARCH-005`、`IUI-ARCH-012` 四大冻结核心目标**，且存在 Vue+React 双框架包体负担与 `Guide.vue` `done` 重挂载丢状态缺陷。
2. **正确重建路径不是“回退到旧代码”也不是“留在 OpenUI DSL”**，而是：**以 OpenAI 三层架构为骨架，融合 Baseline A 经重构加固的 QuickJS-NG WASM + Vue 3 原生原子组件资产，以及 Baseline C 经验证的 Java 权威交易护栏与反过度设计提示词准则，全新重建 $O(\Delta n)$ 服务端增量编译器与层次作用域 Reconciler**。
