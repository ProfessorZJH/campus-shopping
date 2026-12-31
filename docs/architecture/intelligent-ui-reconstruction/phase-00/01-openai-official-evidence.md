# 01 · OpenAI 官方公开架构证据与四分类边界审计

- **审计对象**：
  1. OpenAI 官方工程文章《How we built Intelligent UI in ChatGPT》（Andrew Chen, Ethan Kay · 2026-12-18）— `https://openai.com/index/how-we-built-intelligent-ui/`
  2. Google Research 官方研究报告与 22 页论文《Generative UI: A rich, custom, visual interactive user experience for any prompt》（Yaniv Leviathan 等 · 2025-11-18）— `https://research.google/blog/generative-ui-a-rich-custom-visual-interactive-user-experience-for-any-prompt/` 及 `https://generativeui.github.io/static/pdfs/paper.pdf`
- **核验时间与方式**：`2026-12-29T09:54:11Z` — `2026-12-29T09:56:23Z`，直接 `HTTP 200 OK` 原文抓取（OpenAI 页面原始 HTML `1,026,446` B + 解码 Next.js RSC 载荷 `445,289` 字符共 `856` 行；Google Research 博客 `195,615` B + 论文 PDF `4,371,532` B 全文 22 页提取；零验证码或反爬拦截）。
- **关联宪章**：[架构宪章](../ARCHITECTURE-CHARTER.md) · [能力追踪矩阵](../CAPABILITY-MATRIX.md)

---

## 1. 信息分类准则

本文严格区分以下五类认识论标签，**拒绝把任何第三方抓包逆向或开源近似协议冒充为 OpenAI 官方已公开事实**：

- **`[Cat-A]`**：OpenAI 官方原文、内嵌架构图、对比表或官方代码示意图中**明确公开**的技术事实。
- **`[Cat-B]`**：使 `[Cat-A]` 事实在计算机科学上成立所**必然蕴含**的工程不变量。
- **`[Cat-C]`**：第三方逆向仓库、技术博客或开源项目（如 `Disdjj/intelligent-ui-demo`、`thesysdev/openui`、`a2ui`）提出的分析或实现。
- **`[Cat-D]`**：Campus Shopping 基于校园电商交易强一致与安全约束自主制定的实现方案。
- **`[UNKNOWN]`**：OpenAI 官方未公开且不可编造的内部实现细节。

---

## 2. OpenAI 官方公开架构图（`[Cat-A]` 严格还原）

以下 Mermaid 架构图严格依据 OpenAI 官方文章 `How ChatGPT renders an answer` 章节（RSC `L578, L765-L771`）与 `Model-authored code runs in a sandbox` 边界图（RSC `L589, L783-L814`）公开标签绘制，**不包含任何未公开引擎名称**：

```mermaid
flowchart TB
    subgraph MODEL_LAYER["1. Model Generation (Cat-A)"]
        M_OUT["MDX-like Unified Stream<br/>Markdown + Delimited JavaScript + JSX Primitives<br/>(+ Optional Inline HTML Escape Hatch)"]
    end

    subgraph SERVER_LAYER["2. Server-Side Compiler (Cat-A)"]
        S_COMP["Streaming Compiler<br/>• Builds JS as tokens arrive<br/>• Auto-closes incomplete Markdown & JSX start tags<br/>• Starts async server work early (e.g. image search tag)<br/>• Patches async results into place when ready"]
        S_STATE[("Server Persistence & Actions<br/>• Saved state store (reopen restore)<br/>• Controlled Server action handler")]
    end

    subgraph CLIENT_SANDBOX["3. Client Isolated Runtime Sandbox (Cat-A)"]
        C_RT["JavaScript Runtime (Isolated from chatgpt.com)<br/>• Executes compiled Partial JS program<br/>• Tracks local state (useState, bindings, callbacks)<br/>• Custom Reconciler computes minimal UI diffs<br/>• Preserves component identity & user-mutated state mid-stream"]
        C_NET_BLOCK["Direct Network Request (fetch / external egress)<br/>❌ BLOCKED AT THE BOUNDARY"]
        C_RT -.->|"Attempted direct egress"| C_NET_BLOCK
    end

    subgraph CLIENT_HOST["4. Host Bridge & Platform-Native Renderer (Cat-A)"]
        H_BRIDGE["Host Bridge<br/>Passes ONLY safe UI updates & allowed actions"]
        N_REND["Platform-Native Renderer<br/>• Web: Native ChatGPT UI components<br/>• iOS / Android: True Native Views (gestures, maps, overlays)<br/>• Escape Hatch: Scoped HTML with shared ChatGPT styles"]
    end

    M_OUT -->|"Token stream"| S_COMP
    S_COMP -->|"Partial JS program"| C_RT
    C_RT <-->|"Render updates / User interactions"| H_BRIDGE
    H_BRIDGE <--> N_REND
    H_BRIDGE <-->|"Persist Saved state / Request Server action"| S_STATE
```

---

## 3. 全文关键词存在性实证扫描（防幻觉铁证）

对 OpenAI 官方页面完整 HTML 与 `445,289` 字符解码 RSC 载荷执行精确词边界扫描：

- **原文明确出现（`count >= 1`）**：`MDX`（*"MDX-like"*）、`JSX`（8 次）、`React`（*"familiar React concepts like state, bindings, and callbacks"*）、`useState`（2 次）、`box`、`text`、`Heading`、`button`、`checkbox`、`slider`、`auto-close`、`implicit end tag`、`delimiters`、`Partial JS program`、`reconciler`、`sandbox`、`Host bridge`、`Saved state`、`Server action`、`escape hatch`、`WebView`、`Web Audio`、`3D`、`Daybreak`、`honeypot`、`10,000`、`Codex`。
- **原文零次出现（`count == 0`，全部属于 `[UNKNOWN]` 或 `[Cat-C]`）**：`DIL`、`QuickJS`、`WASM`、`WebAssembly`、`iframe`、`Web Worker`、`JavaScriptCore`、`Hermes`、`V8`、`SES`、`ShadowRealm`、`JSON Patch`、`RFC 6902`、`SwiftUI`、`UIKit`、`Jetpack Compose`、`RLHF`、`SFT`。

---

## 4. 九大架构维度四分类逐项核定表

| 维度 | `[Cat-A]` OpenAI 官方明确公开事实 | `[Cat-B]` 合理工程推导需求 | `[Cat-C]` 第三方分析/近似（严禁冒充官方） | `[Cat-D]` 本项目自主工程方案 | `[UNKNOWN]` 官方未披露边界 |
|---|---|---|---|---|---|
| **1. 回答语言** | 采用预训练熟知的 **Markdown + JSX + JavaScript**（*"MDX-like"*），用特殊分隔符包裹 JS 块并置于对应控件之前，简单问答保持纯文本，复杂问答自由混排图文与控件。 | 词法层须支持单遍流式扫描且不要求外层单根 JSON 包裹；同一回答内多段 JS 块须共享消息级词法/状态作用域（如前文 `<checkbox/>` 与末尾 `{done}/2 done`）。 | `Disdjj` 抓包所称 `"DIL"` 与 `{@body}`/`{#if}`/`{#each}`；Thesys `OpenUI Lang`（`root = Col(...)` 纯位置参数无外部正文）。 | 采用 `Markdown + JSX + :::js ... :::` 多块自由混排规范，所有商品事实通过只读权威句柄绑定。 | 官方精确 BNF 语法及原始 JS 分隔符字符（官方图注显式声明为 *"Simplified response source"*）。 |
| **2. 模型自主编程** | 模型可编写完整特性 JS，使用 `useState`、数据绑定与箭头函数回调（`onClick={() => setN(n + 1)}`）；客户端将 `Saved state` 持久化至服务端供重开会话恢复，并可请求受控 `Server action`。 | 状态槽值必须具备 JSON 可序列化性以跨端持久化；运行时必须支持图灵完备局部纯计算（循环、数组变换、多状态耦合函数），而非固定十几个聚合器。 | OpenUI Pratt 表达式求值器（无自定义函数、无循环）；`json-render`（无算术 `setState`）。 | 允许模型在沙箱内自主编写任意局部交互算法（比例重分配、Undo/Redo、多维加权排序、阶梯优惠试算），禁止新增 `CampusXXX` 特制微工具顶替。 | 是否直接暴露 `useEffect`/`setInterval`、单次执行精确指令燃料上限及 `Server action` 具体传输 Schema。 |
| **3. 服务端增量编译器** | 随 Token 到达将回答流式编译为 **`Partial JS program`**；自动闭合未完成 Markdown 与 JSX 起始标签（*"supplies an implicit end tag"*）；一旦异步标签（如埃菲尔铁塔搜图）闭合即提前并发启动服务端异步拉取并在就绪后原地打补丁；经 **Codex** 并行剖析将最初 >2 倍的服务端 CPU 开销压降至**个位数百分比**。 | 未闭合的分隔符 JS 逻辑块在闭合前必须暂缓下发执行以防半截语法炸毁状态；解析器必须维护游标水位或块级增量状态，绝不能每 Token 从字节 0 做 $O(N^2)/O(N^3)$ 重解析；异步占位节点必须拥有确定性稳定 ID。 | 若干二手博客声称“OpenAI 服务端直接流式下发 RFC 6902 JSON-Patch UI 树”（与官方 `Partial JS program` 明确矛盾）。 | 构建游标可恢复的 $O(\|\text{chunk}\|)$ 服务端流式编译器，消除 Baseline A `scanner.ts` 的 $O(N^3)$ 逐行重扫及 Python 全量重发。 | 编译器实现语言（Rust/Go/C++/TS）、精确帧合并窗口毫秒数及永久性语法损坏时的降级细则。 |
| **4. 客户端隔离沙箱** | 每个客户端内置隔离 JS 运行时，与 `chatgpt.com` 宿主页面权限物理隔离；仅通过 `Host bridge` 发送安全 UI 更新与受控动作；直接外部网络请求（`fetch`）在边界被硬阻断；经 **Daybreak** `10,000` 次自动化红队向受控蜜罐（Honeypot）发起外泄探测直至 100% 拦截。 | 沙箱全局环境严禁暴露 `window`、`document`、`cookie`、`localStorage`、`fetch`/`WebSocket`；`Host bridge` 与渲染器必须二次校验入站属性与 URL 协议（防 `<img src>` 信标外泄）。 | `LittlePress` 与本项目旧版采用 `QuickJS-NG WASM`；`Disdjj` 观察到 null-origin CSP iframe + Blob Worker。 | 以 **QuickJS-NG WASM + 独立 Web Worker（清洗 `self.fetch`/`WebSocket`）** 为首选隔离方案，保留与 opaque-origin iframe + Worker 的性能对标验证。 | OpenAI 在 Web、iOS、Android 三端各自使用的具体 JS 引擎与进程/线程隔离载体。 |
| **5. 自定义 Reconciler** | 客户端运行时的 **Custom Reconciler** 计算界面差异并驱动渲染器；用户在流式尚未结束时即可操作已出现控件（如拖动滑块），后续流式程序更新保持组件身份与用户已改状态，绝不跳回初始值。 | 状态槽一旦初始化或被用户事件改写，后续流式帧重求值时必须忽略源码中的初始默认值；父级容器键与列表 `key` 必须形成层级作用域隔离。 | React 默认索引 `key={i}` 协调（OpenUI `renderDeep`）；`Disdjj replica` 无 `key` 下标 `patch.js`。 | 构建带因果事件队列（`MessageCausalQueue`）、层级作用域 `(blockId, parentScope, key)` 与跨 `done` 生命周期零卸载状态保持的协调器。 | OpenAI 内部协调器是否基于裁剪版 `react-reconciler` 或全自研信号/VDOM 树算法。 |
| **6. 原子组件设计系统** | 以 JSX 低层原子组件（原文点名 `box`、`text`、`Heading`、`button`、`checkbox`、`slider`、表格、搜图标签等）替代裸 HTML `div`/`span`；内置高审美**零属性默认样式**（*"look good with no properties set"*），降低单遍流式生成的决策负担与 Token 消耗。 | 原子组件属性须采用跨端语义设计令牌（间距档位、字阶、语义色）而非浏览器专属任意 CSS 选择器，自动适配深浅色模式。 | Thesys OpenUI `0.0.7` 的 50 组件位置参数签名（`Box` 13 个位置参数）。 | 设计具名属性原子组件目录（布局、排版、输入、表格、图表、参数化 SVG、异步资源 + 超薄权威 SKU 绑定原语），原生映射 Vue 3 7 套皮肤令牌。 | OpenAI 内部完整组件清单数量、完整 Props 定义，以及 2D 图表/几何示意图走原生矢量原语还是 HTML 逃生舱。 |
| **7. HTML 逃生舱** | 明确保留内联 HTML 作为超出原子组件能力边界（如 3D 库、Web Audio API、一次性微应用）的逃生舱，并注入 ChatGPT 共享样式以消除视觉割裂。 | 逃生舱必须在独立受限容器（沙箱 iframe / 受管 WebView）中挂载，限制并发实例数以防移动端多 WebView 崩溃。 | 部分社区解读误称“OpenAI 彻底废除了 HTML 生成”。 | Phase 00 仅冻结 opaque-origin + `default-src 'none'` CSP 隔离 HTML 扩展架构设计规范；正式路径继续严禁未受控 HTML 与 `v-html`。 | 触发 HTML 逃生舱的精确标签语法、第三方 3D 库加载白名单及移动端 WebView 池回收阈值。 |
| **8. 跨端原生渲染** | 大多数会话始于移动端，因此移动端将组件渲染为**真正的原生视图（Native Views）**以融入系统手势、动画、地图与浮层，彻底告别多 WebView 崩溃与割裂感。 | Runtime 与 Renderer 之间的协议必须是纯 JSON/结构化可序列化的保留态 UI 树/补丁协议，零浏览器 DOM 对象跨界。 | Google `A2UI` 跨 Flutter/SwiftUI/Web JSONL 协议；OpenUI 仅面向 Web React/Vue。 | Web（原生 Vue 3，移除 React 19 双框架税）为第一落地平台，同时在协议层强制执行零 DOM 依赖 Schema 门禁，预留未来 iOS/Android Renderer 接入边界。 | iOS（SwiftUI vs UIKit）与 Android（Compose vs View）具体宿主框架及二进制桥接格式。 |
| **9. 后训练与评测** | 依托预训练对 Markdown/JSX/JS 的高度熟悉，将后训练（Post-training）算力集中于**审美（Taste）、何时该用纯文本 vs 交互界面的判断力（Judgment）与设计原则**，消除人工维护固定卡片路由表。 | 对未经专有后训练的通用商业 API 模型，必须通过**极低心智负担的标准 JSX/JS 语法 + 强组件默认样式 + 精炼反膨胀提示词 + 严苛行为 Oracle** 弥补后训练差距。 | Google Research 公开了 `~3,000` 词哲学提示词消融（去掉设计哲学与示例掉 `~102 ELO`）及双盲偏好评测协议。 | 建立 24 公开题 + 冻结盲测题 + 7 门禁多输入因果行为 Oracle + UI 克制率（无意义 UI 生成率）量化门禁，绝不假定调 OpenAI API 即自动获得 ChatGPT 内部后训练权重。 | OpenAI 内部 SFT/RL 奖励模型细节及生产环境定量胜率、TTFT、帧率统计表。 |

---

## 5. Google Research Generative UI 权威对照实验基准提炼

由于 OpenAI 官方文章侧重定性架构披露而未公布定量用户实验表，Google Research 论文（`paper.pdf`，`N=156` 提示词：LMArena `92` 题 + Info-Seeking `64` 题，对比 `18` 名人类前端专家耗费 `3–5 小时/站` 构建的 **PAGEN** 上界基线）提供了经核实的定量参照：

1. **交互式生成 UI 的压倒性用户偏好**：在 LMArena 盲评中，Generative UI（`1710.7` ELO）在 **`44.0%`** 的提示词上达到或优于人类专家定制网站（`43.0%` 胜 + `1.0%` 平；人类专家 `1756.0` ELO），并以 **`82.8%` 胜率击败标准 Markdown**（在信息探索集上更高达 **`92.6%` 胜率**），以 **`97.0%` 胜率击败纯文本**。
2. **模型规模涌现与错误率悬崖**：完整 HTML/JS 生成在小模型上极度脆弱（`Gemini 2.0 Flash-Lite` 输出错误率高达 **`60%`**，`Gemini 2.0 Flash` 为 **`29%`**），直至前沿模型（`Gemini 2.5+` / `Gemini 3`）才降至 **`0%`**。
3. **整页裸 HTML 路线的致命延迟瓶颈**：Google Research 在论文第 6 节坦承整页 HTML/Tailwind/JS 生成耗时高达 **1～2 分钟**（流式下仍需 30～60 秒）。这一实证数据直接印证了 OpenAI 在官方文章中的核心论断：**日常对话绝不能走整页裸 HTML 生成，必须走“强默认原子组件 + 服务端流式编译 + 客户端沙箱协调”路线**。
