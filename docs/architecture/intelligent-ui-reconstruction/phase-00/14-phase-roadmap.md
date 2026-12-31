# 14 — 生成式 UI 核心架构 13 阶段正式重建路线图（Phase 00 — Phase 12 Roadmap）

> **治理红线（R1-08 正式恢复）**：未经项目负责人书面授权，**严禁将本 13 阶段正式路线压缩或合并**（已正式撤回 v1 初稿中擅自压缩为 6 阶段及在 Phase 05 切流的错误表述）。**本次 PR 严格停留在 Phase 00，在获得外部独立审查明确批准前，严禁自行启动 Phase 01 或任何正式业务代码改动**（`[Cat-D]`）。

---

## 1. 13 阶段正式路线与能力追踪映射总表

| 阶段 | 正式阶段名称 | 主责 `IUI-ARCH-*` 能力 ID | 核心交付范围与架构不变式 | 准出硬门禁 |
| :---: | :--- | :--- | :--- | :--- |
| **Phase 00** *(当前阶段)* | **架构冻结与历史审计** | `IUI-ARCH-013` (现状基线核验), `IUI-ARCH-016` (`PARTIAL` -> 持续完善) | OpenAI 官方事实冻结、三套不可变基线审计、18+ 份研究与整改报告、统一行为 Oracle v2、三阶段离线可复现流水线、L0–L4 分层实验、零正式业务代码改动 | 独立审查签字通过；`verify_capability_matrix.py` 13 阶段校验通过；零正式代码变更 |
| **Phase 01** | **Markdown + JSX + JavaScript 混合回答语言规范** | `IUI-ARCH-001`, `IUI-ARCH-002` (规范侧) | 1. 正式定义 MDX-like 混合回答语言语法（Markdown、受控 `:::js` 逻辑块、JSX 原语与多块自由穿插规范）；<br/>2. 定义最小安全语法子集、块级作用域与错误恢复语义；<br/>3. 制定跨语言一致性测试语料（覆盖 `P00-01` 多块与非法语法反例） | 语法规范、BNF/AST Schema 与 100+ 正反语料测试集冻结；不触碰线上默认 OpenUI 路径 |
| **Phase 02** | **服务端增量编译器** | `IUI-ARCH-003`, `IUI-ARCH-004` | 1. 持久化词法/标签栈游标式流式编译器（彻底消除 `\n` 阻塞与 `scanner.ts` $\Theta(N^3/(B\cdot c))$ 退化）；<br/>2. 多块自由切分、LIFO 安全自动闭合未完成 JSX/Markdown、暂缓未闭合 `:::js` 执行；<br/>3. 增量静态安全 AST 校验（零服务端 JS 执行）与 `BlockPatchEnvelope` 真增量传输协议 | `1KB–256KB` 流式编译线性度实测验证（`256KB < 60ms`）；5 种分片模式（含 UTF-8 跨字节）字节级等价；无换行推进与真实首帧 AST 门控通过 |
| **Phase 03** | **隔离 JavaScript Runtime** | `IUI-ARCH-002`, `IUI-ARCH-005` | 1. 重构加固 QuickJS-NG WASM + 独立 Web Worker 隔离运行时（启动即抹除 `fetch`/`WebSocket`/`indexedDB`，全路径 `try/finally` 句柄防泄漏）；<br/>2. 强制内存（`<=16MB`）、调用栈（`<=512KB`）与 CPU 时间片中断配额；<br/>3. 实现健康状态检查点与超时/异常 `<15ms` 自动回滚（根治 `F04` 僵尸 UI）；<br/>4. 受控只读 Host Bridge 能力白名单 | `C01–C04`、`H03`、`F04` 在隔离沙箱 100% 通过；恶意死循环、16MB 内存炸弹与原型逃逸红队测试 0 突破 |
| **Phase 04** | **自定义 Reconciler 与状态保持** | `IUI-ARCH-006`, `IUI-ARCH-007`, `IUI-ARCH-012` (协议侧) | 1. 维护 `Map<ScopedNodeId, NodeEntry>` $O(1)$ 索引表的层次化作用域 Reconciler 与 LIS 兄弟重排；<br/>2. 稳定 5 元组 `StateIdentity` 与 `(parentScopePath, localKey)` 跨父隔离；<br/>3. 解决正式 `Guide.vue` 在 `done` 切换卸载 `.is-streaming-row` 导致的用户状态清空问题（`RISK-P0-01`）；<br/>4. 冻结平台无关纯 JSON UI Patch 协议（零 DOM/Vue/React 句柄） | `D01–D04`、`H04` 焦点/光标/异父同 Key/流终态状态保持 100% 通过；250 步随机树差分测试与无头 Node 协议零 DOM 门禁通过 |
| **Phase 05** | **原子组件与视觉设计系统** | `IUI-ARCH-009`, `IUI-ARCH-012` (Web 适配侧) | 1. 构建纯 Vue 3 原生零属性默认值原子组件设计系统（布局、排版、输入、表格、图表、SVG、媒体、超薄业务插槽）；<br/>2. 完整适配商城 7 套皮肤 CSS Tokens、深/浅色主题、360px/390px/1440px 零横向溢出与 ARIA 无障碍；<br/>3. **严禁在本阶段切换默认引擎或删除 OpenUI / React 历史兼容路径** | 全原子组件在 1440/390/360 深浅色视口 0px 溢出、0 控制台错误；OpenUI/React 正式兼容路径 100% 保留未受影响 |
| **Phase 06** | **端到端流式生成与提前交互** | `IUI-ARCH-008`, `IUI-ARCH-001` (全链路) | 1. 串联 Phase 02 服务端增量编译器 + Phase 03 隔离运行时 + Phase 04 Reconciler + Phase 05 Vue 3 原子渲染器；<br/>2. 正式接线 `MessageCausalQueue` 因果屏障与结构化事件重绑定，消除 `REVOKED_EVENT_VERSION`；<br/>3. 启用已闭合按钮/滑块/输入框流中即时交互（无需等待流结束） | 特性开关隔离下 `B01–B04`、`D01–D04`、`H02`、`H04` 真实并发流式提前交互全绿；`Event-to-Paint` 实测达标 |
| **Phase 07** | **OpenAI 真实模型生成验证** | `IUI-ARCH-016`, `IUI-ARCH-002` (实模侧) | 1. 使用真实 OpenAI 模型与合理 Token 预算开展新引擎 vs OpenUI（Baseline B/C）同条件 L2/L3 对照实验；<br/>2. 迭代系统提示词与语法纠偏（严禁针对评测集写死特判），补充全新未公开盲测题集；<br/>3. 核实并修复全链路真实模型溯源与 Token 截断治理 | 新引擎在真实模型 L2/L3 下经统一行为 Oracle 严格评测可复现通过率显著优于基线；所有样本原始流归档可独立复验 |
| **Phase 08** | **动态工具与隔离 HTML 扩展** | `IUI-ARCH-010`, `IUI-ARCH-011` | 1. 实现服务端流式异步资源（图片/受控扩展数据）提前调度与单调 `resourceVersion` 零 CLS 回填；<br/>2. 实现双层隔离 `<IsolatedHtmlFrame>` 逃生舱（`sandbox="allow-scripts"` 无 `allow-same-origin`、静态严格 CSP、外联阻断、超时熔断与只读 `postMessage` 桥）；<br/>3. 受控只读动态工具扩展协议 | 慢速异步资源乱序回填零 CLS；隔离 HTML 越权读 Cookie/DOM/外联红队测试 100% 阻断 |
| **Phase 09** | **正式校园业务集成** | `IUI-ARCH-013`, `IUI-ARCH-014` (诊断侧) | 1. 接入 Java `AgentToolGateway` 真相先锁（`drf-sig-v3` HMAC）与 `ProposalConfirmationCaseImpl` 实时复验链路；<br/>2. 保证历史持久化 OpenUI 消息 100% 向后兼容可读；<br/>3. 修复 Java `AiEnginePort.java:1086` `diagnostics = null` 补齐真实 `effectiveModel` / `iuiFailoverUsed` 全链路诊断 | L4 真实 Java + MySQL + 浏览器全链路（`E01–E04`、`H05` 零库存 `I0001`、改价 `C0002`、重确认落库）100% 通过；DDD 七模块与 OpenAPI 契约门禁全绿 |
| **Phase 10** | **模型界面决策与视觉质量** | `IUI-ARCH-015` | 1. 优化模型“何时生成 UI / 何时仅输出纯文本”决策边界（消除简单查询无意义 UI）；<br/>2. 提升多块图文排版节奏、信息层级、移动/窄屏视觉精致度与对照偏好评测；<br/>3. 沉淀可复用的视觉与审美自动化回归检查 | `A01–A04`、`H01` 及扩展克制集在真实模型下无意义 UI 率收敛至门禁内；5 类视口/主题视觉回归与人工盲评达标 |
| **Phase 11** | **性能、安全、弱网及故障恢复** | `IUI-ARCH-014`, `IUI-ARCH-003` (压测), `IUI-ARCH-005` (红队) | 1. 弱网断线重连（`Last-Event-ID` 幂等回放）、乱序/重复/背压、长会话内存上限与 60fps 帧率稳定性压测；<br/>2. 大规模自动化安全蜜罐红队测试（XSS、原型污染、沙箱逃逸、权限隔离、内部知识零外发）；<br/>3. 跨端协议边界（Web + 移动端原生 Renderer 适配可行性验证） | `F01–F04`、`H06` 故障注入与弱网回归 100% 通过；主线程长任务、掉帧率与内存占用满足生产级门槛；安全红队 0 高危 |
| **Phase 12** | **综合独立验收和最终对标** | `IUI-ARCH-001` .. `IUI-ARCH-016` 全量 | 1. 由独立审查角色在全新盲测集上执行 L0–L4 全链路综合验收与 OpenAI 公开架构终态对标；<br/>2. 全部 16 项能力 ID 核验达到 `VERIFIED` 并形成最终发布证据包；<br/>3. **仅在获得项目负责人显式书面批准后**，执行正式默认引擎切流及后续独立 PR 评估 OpenUI / React 历史兼容路径退役方案 | `IUI-ARCH-001..016` 全量 `VERIFIED`；外部独立验收签字；项目负责人显式批准切流与退役计划 |

---

## 2. 13 阶段递进依赖与切流门禁图

```mermaid
flowchart TD
  P00["Phase 00: 架构冻结与历史审计 (当前)"] -->|"外部独立审查批准"| P01["Phase 01: Markdown+JSX+JS 语言规范"]
  P01 --> P02["Phase 02: 服务端增量编译器"]
  P02 --> P03["Phase 03: 隔离 JavaScript Runtime"]
  P03 --> P04["Phase 04: 自定义 Reconciler 与状态保持"]
  P04 --> P05["Phase 05: 原子组件与视觉设计系统<br/>(严禁本阶段切流或删除 OpenUI/React)"]
  P05 --> P06["Phase 06: 端到端流式生成与提前交互"]
  P06 --> P07["Phase 07: OpenAI 真实模型生成验证"]
  P07 --> P08["Phase 08: 动态工具与隔离 HTML 扩展"]
  P08 --> P09["Phase 09: 正式校园业务集成 (L4 Java+MySQL)"]
  P09 --> P10["Phase 10: 模型界面决策与视觉质量"]
  P10 --> P11["Phase 11: 性能、安全、弱网及故障恢复"]
  P11 --> P12["Phase 12: 综合独立验收和最终对标<br/>(全量验收并获批后方可决定切流/退役)"]
```

---

## 3. 明确禁止的治理偏移行为

1. **禁止未经授权压缩阶段**：不得把 Phase 01–Phase 12 合并为 5–6 个大包 PR，避免将语言规范、编译器、沙箱、Reconciler、组件系统与切流混在一个不可审计的巨型变更中。
2. **禁止在 Phase 05 切换正式引擎**：Phase 05 仅完成原子组件与视觉设计系统建设；此时尚未完成端到端流式集成（Phase 06）、真实模型验证（Phase 07）、隔离 HTML（Phase 08）、业务 L4 集成（Phase 09）、视觉决策（Phase 10）及性能安全压测（Phase 11），绝不允许切流。
3. **禁止提前删除 OpenUI / React 历史兼容路径**：在 Phase 12 综合独立验收通过并获得项目负责人显式批准之前，现网 OpenUI Lang（`@openuidev/*`）与 React 兼容渲染路径必须完整保留并可安全回退。
