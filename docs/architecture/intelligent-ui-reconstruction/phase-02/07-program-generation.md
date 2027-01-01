# 07 · 服务端平台无关 JavaScript 程序生成（`iui-program/1.0`）

源码实现：[`src/types/program.ts`](../../../../packages/intelligent-ui-compiler/src/types/program.ts)、[`src/codegen/programGenerator.ts`](../../../../packages/intelligent-ui-compiler/src/codegen/programGenerator.ts)、Schema：[`schemas/program-manifest.schema.json`](../../../../packages/intelligent-ui-compiler/schemas/program-manifest.schema.json)。

## 1. 设计原则（`OFFICIAL_FACT` + `PROJECT_DECISION`）

OpenAI 公开架构指出服务端编译器将模型回答构建为供客户端隔离运行时消费的 JavaScript 程序（`OFFICIAL_FACT`）。本项目设计了平台无关、版本化的 `ProgramManifest`（`manifestVersion: "iui-program/1.0"`，`PROJECT_DECISION`），由**结构化描述符 + 标准 ES2022 可执行程序片段（`ProgramFragment`）**组成：

- **100% 保留模型自定义 JS 算法结构**：局部变量、`if/else`、`for/while` 循环、数组 `.map/.filter/.reduce/.sort`、对象解构、比例预算重分配（`EX03`）、撤销/重做历史栈（`EX04`）、满减门槛分段求解（`EX05`）、多指标动态加权排序（`EX06`）均原样编译为受控 ES2022 函数体，**绝不退化为固定 JSON 动作枚举或服务端预制业务模板**。
- **JSX 内嵌表达式服务端降级**：对于 `{rows.map(r => <Row key={r.id}><Button onClick={() => pick(r.id)}>{r.name}</Button></Row>)}`，编译器在服务端将内嵌 JSX 递归降级为纯 ES2022 `__rt.createElement(...)` / `__rt.createFragment(...)` 调用，并自动提取内嵌交互事件描述符（`EventFunctionDescriptor`），使 Phase 03 QuickJS-NG 沙箱可直接加载标准 ES2022 脚本而无需内置 JSX 解析器。
- **服务端零执行语法证明**：每个生成的 `ProgramFragment.code` 在入队前必须通过**无 JSX 插件**的 `acorn.parse(code, { ecmaVersion: 2022, sourceType: 'script' })` 纯语法解析校验（`syntaxVerifiedEs2022: true`），严禁在服务端运行生成代码。

## 2. 核心产物结构

| 结构名称 | 职责与关键字段 |
| :--- | :--- |
| `ProgramManifest` | 顶层版本化清单：绑定 `sessionId`、`messageId`、`StateIdentity`、作用域表、全部已提交片段与描述符、以及 `hostBridgeContract`（显式声明 `directNetworkEgressAllowed: false`、`domAccessAllowed: false`、`directTransactionWriteAllowed: false`） |
| `ProgramFragment` | 不可变程序单元（`scope_logic` / `prop_expression` / `render_expression` / `event_handler`），含 `executionContext`、`readOnlyWriteBarrier`、`transactional`、`requiredScopeIds`、`requiredFragmentIds`、`code` 与 `codeHash` |
| `StateDeclarationDescriptor` | 状态槽位描述符：绑定 5 元组 `stateIdentity`、`initializerCode` 与强制策略 `initPolicy: "INIT_ONCE_PRESERVE_USER_STATE"` |
| `DerivedDeclarationDescriptor` | 派生计算描述符：记录 `dependencies`、`pure: true` 与 `requiresReadOnlyBarrier: true` |
| `EventFunctionDescriptor` | 事件回调描述符：区分 `continuous_coalesceable`（如 `Slider.onChange`）与 `discrete_barrier`（如 `Button.onClick`），强制 `transactional: true`、`rollbackOnException: true` 及依赖就绪集 `readyWhenFragmentIds` |
| `ComponentInstruction` | 平台无关组件树指令（零 Vue/React/DOM 引用）：携带 `static_literal`、`state_bind`、`resource_bind`、`expression_thunk` 属性绑定与事件引用 |
| `ResourceDescriptor` | 异步资源描述符：含规范化静态参数 `normalizedParameters`、`authoritative`、`readOnly: true` 与回填目标 `targetComponentNodeIds` |
| `ProgramDependency` & `SourceMapping` | 显式数据流边（`reads_state`、`reads_derived`、`reads_resource`、`calls_helper`、`binds_state`）及每个产物回溯至原始 UTF-8 `SourceSpan` 的映射表 |

## 3. 防重复初始化与零重复发送机制

1. **防用户状态被后续分片覆盖**：`state(init)` 编译为 `__rt.ensureStateSlot("block:ui-1::state:count", () => (1), { initOnce: true })`（若模型源码声明了同名标识符 `__rt`，内部形参按作用域符号卫生自动分配为 `__rt$iui0`，严格对齐 [`schemas/runtime-abi.json`](../../../../packages/intelligent-ui-compiler/schemas/runtime-abi.json)）。当后续 100 个文本分片或第二个 UI Block 到达时，一是不再重复发送前序片段，二是 Runtime 侧 `ensureStateSlot(..., { initOnce: true })` 按 `stateDeclarationId` 命中已有槽位后直接返回现有句柄，绝不覆盖用户流中已操作的滑块值。
2. **已提交片段单次发射**：`ProgramGenerator` 维护 `emittedFragmentIds`、`emittedStateIds`、`emittedDerivedIds`、`emittedEventIds` 集合。已闭合且通过校验的 `scope_logic`、`event_handler`、`prop_expression`、`render_expression` 仅在闭合当次分片通过 `programDelta.commitFragments` 发送 **1 次**，后续无关 Markdown 或新 UI Block 增长时绝不重发。
