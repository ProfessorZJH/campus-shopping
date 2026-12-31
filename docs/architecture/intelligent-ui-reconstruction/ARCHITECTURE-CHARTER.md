# Campus Shopping — OpenAI Intelligent UI Reconstruction · 架构宪章（Architecture Charter）

- **版本**：`v1.1.0-frozen-r1`（Phase 00 R1 独立审查整改冻结基线）
- **生效日期**：2026-12-31
- **适用范围**：Campus Shopping 生成式 UI 全栈重建计划（完整 13 阶段：`Phase 00` — `Phase 12`）
- **关联权威规则**：[AGENTS.md](../../../AGENTS.md) · [ADR 决策集](../decisions.md) · [目标架构 ADR](phase-00/11-target-architecture-adr.md) · [13 阶段路线图](phase-00/14-phase-roadmap.md) · [架构能力追踪矩阵](CAPABILITY-MATRIX.md)

---

## 1. 信息来源四分类铁律（Mandatory Attribution Taxonomy）

本计划内所有架构文档、ADR、代码注释与实验报告必须严格标注并区分以下四类信息及未知边界，**严禁将第三方逆向分析、开源近似协议或本项目自研设计描述为 OpenAI 官方内部实现**：

| 标记 | 类别定义 | 典型实例与边界 |
|---|---|---|
| **`[Cat-A]`** | **OpenAI 官方明确公开的技术事实** | 来自 OpenAI 官方工程文章《How we built Intelligent UI》（2026-12-18）：MDX-like（Markdown + JSX + 特殊分隔符包裹的 JavaScript）混合生成、服务端流式增量编译为 `Partial JS program`、自动闭合未完成 Markdown/JSX 标签、提前启动异步工作（如图片搜索标签回填）、客户端隔离沙箱通过 `Host bridge` 通信并阻断直接网络外发、自定义 Reconciler 保持已交互控件状态（如滑块已移动后不被流式更新打回）、低层原子 JSX 组件带强零属性默认样式、保留内联 HTML 逃生舱、移动端原生视图渲染、Daybreak 万次红队测试、Codex 优化将服务端 CPU 开销降至个位数百分比。 |
| **`[Cat-B]`** | **由官方事实可严格推导的工程需求** | 未闭合的分隔符 JS 块必须在语法完整前暂缓下发执行；Reconciler 状态槽一旦初始化或被用户修改必须忽略后续流式帧的初始默认值；可持久化的 `Saved state` 必须具备 JSON 可序列化性与稳定实例键；跨端原子组件属性必须使用平台无关语义设计令牌而非仅浏览器可用的任意 DOM/CSS 句柄。 |
| **`[Cat-C]`** | **第三方开源项目的分析、逆向或近似实现** | `Disdjj/intelligent-ui-demo` 中的抓包术语 `"DIL"`、`{@body}`/`{#if}`/`{#each}`、`__dilSafe`、`/dil/view_state`；Thesys `OpenUI Lang`（`root = Col(...)` 非图灵完备声明式 Pratt DAG）；Vercel `json-render`（`SpecStream` RFC 6902 JSON Patch）；Google `A2UI`（扁平邻接表 + `dataModel`）；社区 `QuickJS-NG WASM` 沙箱选型。 |
| **`[Cat-D]`** | **本项目自主提出的领域与工程实现方案** | Java 17 / Spring Boot 七模块 DDD 交易强一致边界、`commit_recommendation_draft` 真相先锁（`LockedDraftSnapshot` + `drf-sig-v3` HMAC）、AI 零交易写权限、`Propagation.NEVER` 长调用禁事务、`external_allowed=0` 内部知识物理零外发、Web 首期 QuickJS-NG WASM + 独立 Web Worker 候选运行时与 Vue 3 7 套皮肤设计令牌桥接。 |
| **`[UNKNOWN]`** | **官方未公开且无法从公开权威资料核实的内容** | OpenAI 内部精确 BNF 语法与分隔符字符、服务端编译器实现语言、客户端沙箱具体引擎（官方全文 0 次提及 `QuickJS`/`WASM`/`iframe`/`Worker`/`JSC`/`Hermes`/`SES`）、精确线上延迟/胜率数值、专项后训练 SFT/RLHF 奖励配方。 |

---

## 2. 冻结的核心目标架构（OpenAI 公开三层模型）

本项目最终生成式 UI 核心架构冻结为与 OpenAI 公开设计一致的三层解耦模型：

```mermaid
flowchart LR
    LLM["Foundation / Post-Trained LLM<br/>Markdown + JSX + Delimited JS"] --> COMP["Layer 1: Server-side Incremental Compiler<br/>Token/AST Streaming · Auto-Close JSX/MD<br/>Hold Incomplete JS · Early Async Prefetch"]
    COMP -->|"Incremental Partial JS Program<br/>+ Authoritative Snapshot Binding"| RT["Layer 2: Isolated Client Runtime<br/>Sandboxed JS Execution (QuickJS-NG WASM + Worker)<br/>Memory/CPU Fuel Limits · Host Bridge · Checkpoints"]
    RT -->|"Platform-Agnostic UI Tree / Patch Protocol<br/>+ Custom Reconciler (User-State Priority)"| REND["Layer 3: Platform-Native Renderer<br/>Web: Vue 3 Atomic Design System (7 Skins)<br/>Future Boundary: iOS / Android Native Views"]
    HOST["Java/MySQL Mall Authority (Cat-D)<br/>Real-time Price · Stock · RBAC · Cart Lock"] <-->|"Read-Only Truth & Explicit User Gesture Confirm"| REND
```

### 2.1 九大不可降级核心能力红线

任何后续阶段 PR **不得以毕业设计周期、MVP、维护成本或既有代码沉没成本为由削减以下核心能力**：

1. **回答语言（`IUI-ARCH-001`）**：采用模型预训练熟知的 **Markdown + JSX + JavaScript（MDX-like）** 自由穿插体系；严禁退回“整轮只能产出一个 UI Block”、“强制 `lead -> UI -> tail` 单向三段式”、“纯 JSON Schema 描述交互”或“固定购物卡片模板”。
2. **模型自主编写交互程序（`IUI-ARCH-002`）**：模型可在受控运行时内编写局部变量、函数与回调、数组/对象变换、条件与循环、State 与派生状态、多组件比例联动、撤销/重做（Undo/Redo）及实时模拟算法；严禁将每项新交互需求转化为新增 `CampusXXX` 预制业务组件或专用主机函数。
3. **服务端真增量编译器（`IUI-ARCH-003`、`IUI-ARCH-004`、`IUI-ARCH-010`）**：支持任意字节流分片（含跨分片多字节 UTF-8）、不依赖换行符即可渐进输出合法语法单元、自动闭合未完成 Markdown/JSX、暂缓不完整可执行 JS、稳定节点身份、局部错误恢复、异步资源提前调度与真增量程序传输；严禁将每帧全量字符串拼接重扫（$O(N^2)$ / $O(N^3)$）冒充增量编译器。
4. **客户端隔离运行时（`IUI-ARCH-005`、`IUI-ARCH-014`）**：具备真正的沙箱化 JavaScript 执行能力（首选研究与落地候选：QuickJS-NG WASM + 独立 Web Worker），强制执行内存上限、CPU 时间片中断、独立消息/实例生命周期、受控宿主能力白名单、状态检查点与崩溃自愈；严禁赋予模型代码宿主 DOM、Cookie、凭据或直接外网访问权限。
5. **自定义 Reconciler 与用户状态优先（`IUI-ARCH-006`、`IUI-ARCH-007`、`IUI-ARCH-008`）**：支持流式生成期间提前交互，后续流式分片与流结束（`done`）切换绝不覆盖用户已修改状态、不丢失输入焦点与光标、不重置滚动位置；严格按父节点作用域隔离同 `key` 子节点与多组件实例状态；严禁整树卸载重挂载。
6. **原子组件设计系统（`IUI-ARCH-009`）**：提供低层可自由组合的布局、排版、输入、表格、图表、SVG 绘图、异步媒体及超薄业务绑定原语，内置高质量零属性默认值、深浅色主题、7 套皮肤令牌兼容、多视口响应式（桌面/移动/窄屏零横向溢出）与无障碍语义。
7. **受控 HTML 隔离扩展路径（`IUI-ARCH-011`）**：为超出原子组件表达范围的复杂绘图/物理模拟保留 opaque-origin 强 CSP 沙箱化 HTML 逃生舱架构设计；未完成完整隔离验证前严禁开放未受控 HTML 或 `v-html`。
8. **跨平台原生渲染边界（`IUI-ARCH-012`）**：Web（Vue 3 原生组件）为第一落地平台，但编译器、隔离 Runtime 与安全 UI 更新协议必须保持平台无关（零 DOM 句柄泄漏进协议层），确保未来可平滑接入 iOS / Android 原生 Renderer。
9. **商城权威业务边界与模型能力诚实性（`IUI-ARCH-013`、`IUI-ARCH-015`、`IUI-ARCH-016`）**：商品价格、库存、经营资格、权限与成交 100% 由 Java/MySQL 实时复验（AI 零交易写权限）；明确区分基础 API 模型提示词工程与 ChatGPT 内部专项后训练边界，使用严苛多输入因果行为 Oracle 与真实浏览器评测。

---

## 3. 明确禁止升格为最终主协议的路线

以下方案可作为局部设计参考或对照实验基线，但**严禁擅自升格为最终主协议**：

- 固定卡片模板路由
- 普通 JSON UI Schema / RFC 6902 JSON Patch 单一路线
- OpenUI Lang（`@openuidev/*` 非图灵完备 DSL + React 19 双框架孤岛）单一路线
- 完整 HTML 单页直接输出（1–2 分钟高延迟且破坏宿主设计一致性）
- 预定义校园业务微工具（`Campus*`）堆叠路线
- 无隔离的主线程 `new Function` / `eval` 客户端动态执行

任何偏离上述冻结架构的替代提案，必须单独撰写替代方案报告、量化列出全部能力损失并提交项目负责人显式裁决，**严禁在实现 PR 中静默偏移**。

---

## 4. 不可压缩的 13 阶段治理路线与默认引擎切换禁令（R1-08 硬约束）

本计划严格遵循以下 **13 阶段正式治理路线**，未经项目负责人书面批准，**严禁压缩、合并阶段或擅自提前切流**：

- **Phase 00**：架构冻结与历史审计
- **Phase 01**：Markdown + JSX + JavaScript 混合回答语言规范
- **Phase 02**：服务端增量编译器
- **Phase 03**：隔离 JavaScript Runtime
- **Phase 04**：自定义 Reconciler 与状态保持
- **Phase 05**：原子组件与视觉设计系统
- **Phase 06**：端到端流式生成与提前交互
- **Phase 07**：OpenAI 真实模型生成验证
- **Phase 08**：动态工具与隔离 HTML 扩展
- **Phase 09**：正式校园业务集成
- **Phase 10**：模型界面决策与视觉质量
- **Phase 11**：性能、安全、弱网及故障恢复
- **Phase 12**：综合独立验收和最终对标

**默认引擎切换与兼容路径保留铁律**：
- 严禁在 `Phase 05` 或任何未完成 `Phase 12` 全量综合独立验收的阶段将新引擎切换为正式默认引擎；
- 严禁提前删除现有 OpenUI Lang（`@openuidev/*`）或 React 历史兼容路径；
- 任何线上默认引擎切流、特性开关翻转或旧引擎退役，必须在 `Phase 12` 综合独立验收全部通过后获得项目负责人显式批准。
