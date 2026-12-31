# 12 — 平台无关 AST Schema 与 UTF-8 源码偏移规范

- **权威 JSON Schema（Draft 2020-12）**：[spec/ast.schema.json](spec/ast.schema.json) · [spec/diagnostic.schema.json](spec/diagnostic.schema.json)
- **双语言实测验证**：Node.js `Ajv 2020` 与 Python `jsonschema.Draft202012Validator` 独立校验全部 `168` 份序列化 AST（`12` 复杂示例 + `126` 语料 + `30` 流式前缀），`0` Schema 违规、`0` 偏移不一致。

---

## 1. 十四类规范 AST 节点与能力映射

| # | AST 节点类型 | 核心职责 | 关键必填字段 |
| :-: | :--- | :--- | :--- |
| 1 | **`Document`** | 回答根容器 | `specVersion`, `astSchemaVersion`, `sourceMeta`, `commitBoundary`, `children`, `diagnostics`, `resourcePrefetchPlan` |
| 2 | **`Markdown`** | GFM 自然语言与受保护代码块 | `raw`, `containsFencedCode`, `containsInlineCode`, `escapedRawHtmlCount`, `executionEligibility="NOT_APPLICABLE"` |
| 3 | **`JavaScriptBlock`** | `:::js ... :::` 逻辑块 | `blockScopeMode` (`block\|document`), `closed`, `rawCode`, `declarations`, `stateDeclarations`, `derivedDeclarations`, `resourceReferences`, `helperFunctions` |
| 4 | **`JSXElement`** | 注册原子组件节点 | `componentName`, `selfClosing`, `syntheticAutoClosed`, `attributes`, `events`, `children` |
| 5 | **`JSXFragment`** | `<>...</>` 轻量分组 | `syntheticAutoClosed`, `children` |
| 6 | **`Attribute`** | 非事件属性节点 | `name`, `valueKind` (`string\|boolean_shorthand\|expression\|pending`), `literalValue?`, `expression?` |
| 7 | **`EventBinding`** | `on[A-Z]*` 强类型事件绑定 | `eventName`, `handlerKind` (`arrow_function\|function_reference\|pending\|invalid`), `expression` |
| 8 | **`Expression`** | 受控 JS 表达式（可内嵌 JSX） | `raw`, `estreeKind`, `referencedIdentifiers`, `containsJsx`, `nestedJsxElements?` |
| 9 | **`Text`** | JSX 内部纯文本节点 | `value`, `executionEligibility="NOT_APPLICABLE"` |
| 10 | **`StateDeclaration`** | `const x = state(init)` | `name`, `initializerRaw`, `initializerKind`, `serializable`, `identity.stateDeclarationId` |
| 11 | **`DerivedDeclaration`** | `const d = derived(() => ...)` | `name`, `expressionRaw`, `dependencies`, `pure` |
| 12 | **`ResourceReference`** | `const r = resource(kind, params)` | `name`, `resourceKind`, `params`, `readOnly=true`, `authoritative` |
| 13 | **`ErrorNode`** | 局部隔离故障块/节点 | `errorCode`, `recoveryAction`, `rawSnippetRedacted`, `executionEligibility="BLOCKED_INVALID"` |
| 14 | **`PendingNode`** | 流式暂扣节点（半截 UTF-8/分隔符/表达式） | `pendingKind`, `completionStatus="PENDING"`, `executionEligibility="DEFERRED_INCOMPLETE"`, `synthetic=true` |

**公共必填元数据**：全部 14 类节点均强制具备 `type`、`sourceSpan`、`completionStatus`、`executionEligibility`、`synthetic`、`scope`、`identity`、`diagnosticRefs`。

---

## 2. UTF-8 字节偏移、行列换算与特殊字符规范（第 13 节 #1 – #10）

1. **UTF-8 字节偏移**：`startByte` 与 `endByte` **`MUST`** 严格采用原始输入流的 UTF-8 字节偏移（而非 JavaScript UTF-16 `string.length` 码元或 Python `len(str)` 码点）。例如中文 `'预'` 占 `3` 字节，Emoji `'🚀'` 占 `4` 字节（在 JS UTF-16 中占 2 码元，不可混淆——由 `MUT-12` 强制回归验证）。
2. **半开区间规则**：统一采用左闭右开 **`[startByte, endByte)`**，满足 `0 <= startByte <= endByte <= sourceMeta.totalBytes`；切片字节长度为 `endByte - startByte`。
3. **行列位置与字节偏移换算**：
   - `startLine` / `endLine` 为 **1-based** 逻辑行号；
   - `startColumn` / `endColumn` 为 **1-based Unicode 标量码点列号**（而非字节列或 UTF-16 代理对列，例如 `'🚀'` 占 1 列而非 2 列或 4 列）；
   - `\r\n`（CRLF）整体计作 **1 次**换行；若 `STREAMING` 模式下输入流恰巧在 `\r` 与 `\n` 之间切分，末尾 `\r` 暂不提前推进行号，待后续 `\n` 到达后再合并为单次 CRLF 换行（由 `IUI-C125` 与 Node/Python 跨语言一致性实测验证）。
4. **Unicode Emoji、ZWJ 与 BOM 行为**：
   - 4 字节 Emoji（`🚀`）与多码点 ZWJ 序列（`👨‍👩‍👧‍👦`）每个 Unicode 标量按精确 UTF-8 字节长度（4B/3B）计入字节偏移，跨字节切分时由 RFC 3629 流式解码器无损重组（零 `U+FFFD` 替换字符）；
   - 仅字节 `0..3` 的 `EF BB BF` 视为 UTF-8 BOM（`sourceMeta.hasBom = true`），首个内容节点从 `startByte = 3` 起算（`IUI-C015`）。
5. **合成节点的位置语义**：流式自动闭合诊断锚点或零宽合成节点使用锚定零宽区间 `[anchorByte, anchorByte)` 并标记 `synthetic: true`；流中待补全的 `PendingNode` 使用待处理原始字节范围 `[pendingStartByte, totalBytes)` 并标记 `synthetic: true`。
6. **嵌套节点范围不变量**：对任意非合成子节点 `C` 及其父节点 `P`，**`MUST`** 满足 `P.sourceSpan.startByte <= C.sourceSpan.startByte <= C.sourceSpan.endByte <= P.sourceSpan.endByte`（Node 与 Python 双重校验，并由 `MUT-07` 变异验证）。
7. **JSON 序列化确定性**：所有数组按源码出现顺序确定性排列，任意 5 种字节分片策略产出的规范化 JSON 字符串 **`MUST`** 逐字节一致（`chunkInvarianceFailures == 0`）。
8. **AST 版本兼容性**：通过 `Document.specVersion` 与 `Document.astSchemaVersion` 显式协商；破坏性节点结构变更必须升级主版本号。
9. **未知字段处理策略**：全部核心 AST 节点在 `ast.schema.json` 中强制 `additionalProperties: false` 防止静默字段拼写错误；允许的前向实验扩展仅可置于顶层 `Document.extensions`。
10. **绝对禁止进 AST 的内容**：严禁包含浏览器 `HTMLElement` / DOM 引用、Vue 实例、React Element、可直接调用的宿主函数、未序列化运行时闭包或真实用户凭证（Python 跨语言校验器自动扫描拦截）。
