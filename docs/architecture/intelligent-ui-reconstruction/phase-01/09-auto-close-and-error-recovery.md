# 09 — 自动闭合、错误恢复与正式诊断体系规范

> **归属声明**：流式期间自动补全未完成 Markdown/JSX 起始标签（*"supplies an implicit end tag"*）为 OpenAI 官方公开机制（`OFFICIAL_FACT`）；以下可逆合成标记规则、禁止伪造清单、局部错误隔离策略与 31 项稳定诊断码为本项目规范（`PROJECT_DECISION` + `ENGINEERING_INFERENCE`）。

---

## 1. 可逆安全自动闭合与禁止伪造原则

### 1.1 允许隐式临时闭合的范围（仅限展示层 `STREAMING` 态）
1. **未闭合 JSX 元素与 `JSXFragment`**：按 LIFO 打开栈插入隐式闭合，并在节点上置 **`syntheticAutoClosed = true`**，同时发出 `info` 级诊断 `IUI-I003`；
2. **未闭合 JSX 开标签**：仅输出已经完整闭合的属性，忽略尾部不完整属性；
3. **未闭合 Markdown 围栏代码 / 行内代码**：预览期间视作延续至当前流尾，仍屏蔽内部 JS/JSX 触发。

### 1.2 绝对禁止自动补全或伪造的内容（硬红线）
编译器与识别器 **`MUST NOT`** 为凑出预览而自动补全或伪造：
- 不完整 `:::js` 逻辑块的函数体、括号、字符串或 `:::` 结束符以赋予执行资格；
- 不完整事件处理函数体（如 `onClick={() => n.`）；
- 不完整条件表达式求值结果（如 `a > b ? `）；
- 不完整属性值（如 `<Card title="宿舍`）、商品 `skuId` / `skuRef`、商品价格、业务动作或 `state()` 初始值。

### 1.3 身份稳定性不变量
临时合成闭合的 JSX 节点必须使用与终态完全一致的 `identity.nodeId = "${parentScopePath}/${ComponentName}:${localKey ?? ordinalIdx}"`（仅依赖开标签顺序与显式 `key`，不依赖 `endByte`）。当真实 `</Tag>` 到达时，仅将 `syntheticAutoClosed` 从 `true` 翻转为 `false`，**绝不产生重复组件或触发 Reconciler 卸载重挂载**（经 `IUI-C101`–`C108`、`C113`、`C115`–`C120`、`C124` 全部验证）。

---

## 2. 局部错误隔离与“零源码泄漏”规则

- **局部隔离（`RECOVERABLE`）**：当文档中存在多个顶层块（如 `Block 1 -> Block 2(错误) -> Block 3`），Block 2 出现语法错误、未知组件（`IUI-E203`）、超深嵌套（`IUI-E502`）或尾部截断（`IUI-E501`）时：
  1. 已 `COMMITTED` 的 Block 1、Markdown 段落及其他合法 Block 3 **`MUST`** 完整保留；
  2. 故障块收敛为隔离 `ErrorNode`（`executionEligibility = "BLOCKED_INVALID"`，`rawSnippetRedacted` 仅保留脱敏长度摘要），整文档状态为 `RECOVERABLE`；
  3. **严禁将损坏的 `:::js` 或残缺 JSX 原始代码降级成普通 Markdown 文本暴露给终端用户**（彻底杜绝 Phase 00 `P00-01` 代码裸露事故）。
- **整文档拒绝（`REJECTED`）**：仅当触发不可恢复文档级限制（如超 `maxDocumentBytes=262144`，`IUI-E504`）或文档中所有有效内容块全部失败（`0` 个保留健康块）时，整文档置为 `REJECTED`。

---

## 3. 正式稳定诊断码表（31 项，符合 `spec/diagnostic.schema.json`）

每条诊断均严格包含：`code`、`severity`、`category`、`sourceSpan`、`message`、`recoveryAction`、`affectedBlock`、`recoverable`。

| 诊断码 | 级别 | 类别 | 语义说明 | 默认恢复动作 |
| :--- | :---: | :---: | :--- | :--- |
| `IUI-I001` | `info` | `streaming` | 流末尾不完整 UTF-8 多字节序列暂扣 | `hold_pending` |
| `IUI-I002` | `info` | `streaming` | 流末尾半截分隔符（`:` / `:::j` / `<`）暂扣 | `hold_pending` |
| `IUI-I003` | `info` | `streaming` | 流中未闭合 JSX/属性安全合成预览闭合 | `auto_close_preview` / `hold_pending` |
| `IUI-I004` | `info` | `streaming` | 流中未闭合 JS 块或表达式严格暂缓执行 | `defer_execution` |
| `IUI-W101` | `warning` | `security` | Markdown 中良性原始 HTML 标签已按纯文本转义 | `escape_as_text` |
| `IUI-W102` | `warning` | `syntax` | 流结束时 Markdown 围栏代码未闭合（已安全闭合） | `auto_close_preview` |
| `IUI-E101` | `error` | `lexical` | 非法字符（如 NUL `0x00`）或流结束时非法 UTF-8 序列 | `isolate_block` |
| `IUI-E102` | `error` | `lexical` | 非法块边界（孤立 `:::`、未转义遗留 `:::iui`/`:::end`、非法 `:::js` 头部属性） | `isolate_block` |
| `IUI-E201` | `error` | `syntax` | 流正常结束（`EOF_NORMAL`）时存在未闭合 JSX 元素/属性/表达式 | `isolate_block` |
| `IUI-E202` | `error` | `syntax` | JSX 闭合标签与开标签不匹配（含 Fragment 误用具名闭合） | `isolate_block` |
| `IUI-E203` | `error` | `component` | 未知组件、JSX 内裸小写 HTML 或 `<Svg>` 内非法非矢量子组件 | `isolate_node` |
| `IUI-E204` | `error` | `component` | 未知属性、禁用全局属性（`style`/`className`/`dangerouslySetInnerHTML`/`javaMethod`）、展开属性、非法枚举值或缺失必填属性 | `drop_prop` / `isolate_node` |
| `IUI-E205` | `error` | `component` | 同一 JSX 元素上出现重复属性 | `drop_prop` |
| `IUI-E206` | `error` | `component` | 未声明事件名、字面量事件值或非函数事件表达式 | `disable_event` |
| `IUI-E207` | `error` | `component` | 同一父容器内存在重复静态字面量兄弟 `key` | `isolate_node` |
| `IUI-E301` | `error` | `scope` | 引用未声明标识符 | `isolate_block` |
| `IUI-E302` | `error` | `scope` | 同作用域重复声明，或块内非法遮蔽文档级响应式符号 | `isolate_block` |
| `IUI-E303` | `error` | `scope` | 非法跨块引用另一 UI Block 的私有局部变量 | `isolate_block` |
| `IUI-E304` | `error` | `state` | 错误状态用法（写只读 `derived`/`resource`、嵌套调用 `state()`、非可序列化初值、`bind` 绑定非 `state`） | `isolate_block` / `isolate_node` |
| `IUI-E305` | `error` | `state` | `derived()` 内出现非法副作用（写 `.value`、调用变异函数或数组原地变更） | `isolate_block` |
| `IUI-E306` | `error` | `state` | `derived()` 形成循环依赖环 | `isolate_block` |
| `IUI-E401` | `error` | `syntax`/`security` | JS 语法错误或禁用语法（`var`/`import`/`export`/`with`/`debugger`/`class`/`async`/`await`/`yield`） | `isolate_block` |
| `IUI-E402` | `error` | `security` | 禁用运行时全局与动态求值（`eval`/`Function`/`window`/`document`/`fetch`/`localStorage` 等） | `isolate_block` |
| `IUI-E403` | `error` | `security` | 原型链修改与未授权反射（`__proto__`/`prototype`/`constructor`/`Proxy`/`Reflect`/`Object.defineProperty`） | `isolate_block` |
| `IUI-E404` | `error` | `security` | 未授权宿主/交易/扩展能力（`host.*`/`java.*` 或 v1.0 禁用态 `<HtmlSandbox>`） | `isolate_block` |
| `IUI-E405` | `error` | `security` | 危险原始 HTML 标签（`<script>`/`<iframe>`/`<style>`/`<form>` 等） | `isolate_block` |
| `IUI-E406` | `error` | `resource` | 非法 `resource()` 类型、非静态对象参数或尝试传入任意外链 URL | `isolate_block` / `isolate_node` |
| `IUI-E501` | `error` | `recovery` | 流因 Token 上限或网络断流被截断，未完成块不可执行 | `isolate_block` |
| `IUI-E502` | `error` | `limits` | JSX 嵌套深度超过 `maxJsxDepth`（默认 `32`，防 Sample `#67` 式深度攻击） | `isolate_block` |
| `IUI-E503` | `error` | `limits` | AST 节点数、顶层块数或单块状态数超限 | `isolate_block` |
| `IUI-E504` | `error` | `limits` | 不可恢复文档级错误（文档超 `maxDocumentBytes=262144` 或单 JS 块超 `32768B`） | `reject_document` / `isolate_block` |
