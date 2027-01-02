# 01 · OpenAI 公开架构对齐与跨阶段契约冲突消解矩阵

## 1. 证据归属标注原则

本阶段全部技术结论严格区分三类认识论标签，绝不将本项目的具体工程选型冒充为 OpenAI 官方未公开的内部实现：

- **`[OPENAI_PUBLIC_FACT]`**：直接来自 OpenAI 官方公开技术博客 *How we built Intelligent UI in ChatGPT*（Andrew Chen & Ethan Kay，2026-12-18）的可核验公开事实。
- **`[ENGINEERING_INFERENCE]`**：由公开事实与通用前端/编译器/分布式系统原理推导出的必然或高置信度工程推论。
- **`[PROJECT_DECISION]`**：`campus-shopping` 项目结合自身 Vue 3 技术栈、Java/MySQL 交易权威边界与离线可验证门禁自主制定的架构与算法决策（例如采用 QuickJS-NG WASM、双端 + $O(k \log k)$ LIS、五元组 `StateIdentity`、`iui-ui-patch/1.0` 具体 JSON 结构）。

---

## 2. OpenAI 官方公开事实与本阶段设计对照表

| 维度 | OpenAI 公开披露事实 `[OPENAI_PUBLIC_FACT]` | 工程必然性推论 `[ENGINEERING_INFERENCE]` | 本项目 Phase 04 具体技术决策 `[PROJECT_DECISION]` |
| :--- | :--- | :--- | :--- |
| **生成内容形态** | 模型输出熟悉的 Markdown + JSX + 受控 JavaScript 混合流，而非固定 JSON 卡片模板或陌生专有 DSL `[OPENAI_PUBLIC_FACT]` | 必须由流式编译器将混合内容降级为可渐进求值的程序单元 `[ENGINEERING_INFERENCE]` | 承接 Phase 01 `iui-lang/1.0`、Phase 02 `iui-program/1.0` 与 Phase 03 `iui-runtime-output/1.0` `[PROJECT_DECISION]` |
| **三层客户端渲染链路** | 服务端增量编译为局部 JS 程序 → 客户端隔离运行时求值 → 自定义 Reconciler 局部协调 → Web 与移动端各自的平台原生渲染器（Platform-native renderer）`[OPENAI_PUBLIC_FACT]` | Reconciler 与下游渲染协议不能耦合浏览器 DOM、React Fiber 或 Vue VNode 内存实例 `[ENGINEERING_INFERENCE]` | 核心包 `packages/intelligent-ui-reconciler` 仅启用 `"lib": ["ES2022"]`，产出纯 JSON 版本化 `iui-ui-patch/1.0` 批次 `[PROJECT_DECISION]` |
| **用户交互状态保护** | 模型流式补充或演进界面期间，用户已调整的滑块等交互控件状态必须被保留，不能被后续流式帧重置回默认值 `[OPENAI_PUBLIC_FACT]` | 必须分离声明初值、运行时已提交状态与用户在途瞬态输入，并建立单调版本因果门控 `[ENGINEERING_INFERENCE]` | 设计 Tier A/B/C/D 四层状态所有权仲裁器 `InteractionStateArbiter`，以 Runtime `runtimeRevision` 为单一业务权威源 `[PROJECT_DECISION]` |
| **提前交互（Early Interaction）** | 首个组件闭合渲染后用户即可立即点击或拖动，无需等待整条消息流结束 `[OPENAI_PUBLIC_FACT]` | 流式临时消息升级为持久化消息时不能因外层容器 Key 切换卸载已挂载组件树 `[ENGINEERING_INFERENCE]` | 设计 `MessageIdentityCoordinator` 维护稳定 `logicalMessageId` 与 `uiComponentInstanceId`，实现 `stream -> done` 零重挂载 `[PROJECT_DECISION]` |
| **宿主安全边界** | 生成代码禁止直接发起 `fetch` 或越权访问，仅通过受控 Host bridge 交互，并通过红队蜜罐测试 `[OPENAI_PUBLIC_FACT]` | UI Patch 协议亦必须禁止携带可执行代码、`innerHTML`、`javascript:` URI 或直接写库指令 `[ENGINEERING_INFERENCE]` | 沿用 QuickJS-NG WASM 隔离沙箱（项目自选，非 OpenAI 披露）+ `validateUiPatchBatch` 协议校验 + `CommerceDraftIntent` 零写权限边界 `[PROJECT_DECISION]` |

> [!IMPORTANT]
> 本项目明确声明：OpenAI 官方文章**并未披露**其内部隔离沙箱是否使用 QuickJS-NG WASM、其自定义 Reconciler 是否采用 LIS 最长递增子序列、其状态键是否采用五元组 `StateIdentity`，亦未公开其内部 UI Patch 的具体 JSON 字段格式。上述具体选型均属 `[PROJECT_DECISION]`。

---

## 3. Phase 00–03 跨阶段文档冲突核查与消解矩阵

在进入编码前，我们对 Phase 00、Phase 01、Phase 02、Phase 03 文档与真实源码进行了全量交叉核对，消解了以下 10 项历史表述差异：

| 编号 | 历史阶段差异点 | 冲突来源位置 | 权威裁决依据（已冻结总体架构及真实源码） | Phase 04 执行准则 `[PROJECT_DECISION]` |
| :---: | :--- | :--- | :--- | :--- |
| **C-01** | `StateIdentity` 元组维度（旧文档偶见四元组简写 vs 编译器五元组） | Phase 00 早期草稿 vs `packages/intelligent-ui-compiler/src/identity/stateIdentity.ts` | 编译器真实导出接口与 Phase 03 `18-phase-04-reconciler-contract.md` | 统一复用编译器导出的五元组 `(tenantId, conversationId, messageId, instanceId, stateNamespace)`，零重复定义 |
| **C-02** | 状态槽声明标识格式 | Phase 01 概念描述 vs `buildStateDeclarationId` 实现 | `stateIdentity.ts` 真实格式 `state::<scopeId>::<name>` | 结合五元组 `StateIdentity` + `stateDeclarationId` 唯一标识状态槽 |
| **C-03** | 状态原语命名（Baseline A 遗留 `useState` vs 新规范 `state/derived/batch`） | Phase 00 历史基线审计 vs Phase 01 `iui-lang/1.0` | Phase 01–03 已冻结 `state()` / `derived()` / `batch()` | 全量测试与回归严格使用 `state()` / `derived()` / `batch()` |
| **C-04** | UI 树最大嵌套深度（Phase 01 静态语法上限 `32` vs Phase 03 运行时默认配额 `18`） | `phase-01/spec` vs `DEFAULT_BOUNDARY_LIMITS.maxUiDepth = 18` | Phase 03 `runtimeProtocol.ts` 已验收生产安全配额 | Reconciler 与 `DEFAULT_UI_PATCH_BOUNDARY_LIMITS` 严格对齐运行时默认 `maxUiDepth = 18`，超限局部隔离为错误占位节点 |
| **C-05** | 组件白名单范围（历史 34/52 组件 vs 冻结 29 启用组件 + 禁用 `HtmlSandbox`） | Phase 00 基线对比 vs `phase-01/spec/component-registry.json` | Phase 01–03 冻结 30 组件注册表（29 启用，`HtmlSandbox` 在 Phase 08 前禁用） | Reconciler 显式拦截 `HtmlSandbox` 并产出 `IUI-RC-ISOLATE-009` 局部隔离诊断 |
| **C-06** | 动态 `text` / `fragment` 节点 ID 缺少真实父节点路径前缀 | Phase 03 `18-phase-04-reconciler-contract.md` & `19-known-limitations.md` | Phase 03 交接文档明确要求 Phase 04 建索引前根治 | 在 `quickjsAbiBootstrap.ts` 与 `runtimeSessionEngine.ts` 将 `parentNodeId` + `exprNodeId` 注入动态子树重定根，保留修复前后实证 |
| **C-07** | 动态 `.map()` 同父重复兄弟 Key 在 `capture.eventsMap` 静默后写覆盖前写 | `quickjsAbiBootstrap.ts` 源码审计发现 | 本阶段第 4 节“不得静默覆盖、不得破坏其他健康节点” | 运行时与 Reconciler 双重追加 `#dup$k` / `#dup:k` 消歧后缀并发出 `IUI-RC-DUP-KEY-002` 诊断，完整保护首个健康兄弟节点 |
| **C-08** | 事件绑定与交易草稿 TypeScript 类型名（文档简写 vs 源码真实导出名） | Phase 03 文档简写 vs `runtimeProtocol.ts` | `EvaluatedEventBindingRef` 与 `CommerceDraftIntentRecord` | 严格导入并使用 `runtimeProtocol.ts` 真实类型，保持零破坏兼容 |
| **C-09** | Worker 拓扑表述（Phase 00 ADR 双通道概念 vs Phase 03 单 Dedicated Worker + Host Watchdog） | `phase-00/11-target-architecture-adr.md` vs `phase-03/02-runtime-architecture-adr.md` | Phase 03 已验收架构 `BrowserRuntimeHost` + Watchdog | 完整对接 `BrowserRuntimeHost` 与 `workerGeneration` 因果围栏，不推翻已验收架构 |
| **C-10** | 数值范围夹紧职责（`Slider` `[min, max]` UI 交互夹紧 vs 沙箱通用数值状态） | Phase 03 `19-known-limitations.md` | 模型状态槽本身为通用 `number`，范围约束属控件交互边界 | 原生控件交互输入遵循 `[min, max]`，同时模型显式业务写入按 Tier B 权威状态如实投影 |
