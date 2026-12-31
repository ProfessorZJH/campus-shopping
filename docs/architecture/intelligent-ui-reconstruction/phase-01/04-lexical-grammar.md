# 04 — 形式化词法状态机与语法规范

- **机器可读权威语法**：[spec/language.ebnf](spec/language.ebnf)（ISO/IEC 14977 风格 EBNF，共 `112` 条产生式，Python 独立验证 `0` 未定义非终结符、`0` 不可达产生式）。
- **版本与标准基线**：[spec/language-version.json](spec/language-version.json)（`PROJECT_DECISION` 引用成熟国际标准而非重造矛盾替代品）。

---

## 1. 八态词法状态机与模式切换规则

```mermaid
stateDiagram-v2
    [*] --> MODE_MARKDOWN
    MODE_MARKDOWN --> MODE_MD_FENCED_CODE : 行首 0..3 空格 + >=3 ` 或 ~
    MODE_MD_FENCED_CODE --> MODE_MARKDOWN : 行首匹配闭合围栏

    MODE_MARKDOWN --> MODE_MD_INLINE_CODE : N 个反引号 `
    MODE_MD_INLINE_CODE --> MODE_MARKDOWN : 精确 N 个反引号 `

    MODE_MARKDOWN --> MODE_JS_HEADER : ":::js" (后瞻非 IdentPart)
    MODE_JS_HEADER --> MODE_JS_BODY : 可选 scope/block 属性后遇空白或换行
    MODE_JS_BODY --> MODE_MARKDOWN : 非字符串/非模板/非注释内的 ":::"

    MODE_MARKDOWN --> MODE_JSX_OPEN_TAG : "<" UpperAscii
    MODE_MARKDOWN --> MODE_JSX_CHILDREN : "<>" (JSXFragment)
    MODE_JSX_OPEN_TAG --> MODE_JSX_EXPR : 属性值 "{"
    MODE_JSX_OPEN_TAG --> MODE_MARKDOWN : 自闭合 "/>" (深度归 0)
    MODE_JSX_OPEN_TAG --> MODE_JSX_CHILDREN : ">"
    MODE_JSX_CHILDREN --> MODE_JSX_OPEN_TAG : 子元素 "<" UpperAscii
    MODE_JSX_CHILDREN --> MODE_JSX_EXPR : 子表达式 "{"
    MODE_JSX_EXPR --> MODE_JSX_OPEN_TAG : 表达式内嵌 JSX (如 .map())
    MODE_JSX_EXPR --> MODE_JSX_OPEN_TAG : 属性表达式 "}" 闭合
    MODE_JSX_EXPR --> MODE_JSX_CHILDREN : 子表达式 "}" 闭合
    MODE_JSX_CHILDREN --> MODE_MARKDOWN : 顶层 "</Tag>" 或 "</>" (深度归 0)
```

### 关键切换不变量
1. **最高优先级保护**：处于 `MODE_MD_FENCED_CODE` 或 `MODE_MD_INLINE_CODE` 时，**所有** `:::js`、`:::`、`<Component>`、`<>` 与原始 HTML 检测均被完全屏蔽。
2. **零换行模式切换**：`MODE_JS_HEADER -> MODE_JS_BODY` 既接受换行 `\r?\n`，也接受水平空白 `[ \t]+`（只要后续非 `scope=`/`block=` 头属性）；`MODE_JS_BODY -> MODE_MARKDOWN` 在任何列位置遇到有效 `:::` 即立即结束；`MODE_JSX_OPEN_TAG` / `MODE_JSX_CHILDREN` 遇根闭合立即恢复 `MODE_MARKDOWN`。
3. **流式半截分隔符暂扣（Lookahead Holdback）**：在 `STREAMING` 模式下，若 `MODE_MARKDOWN` 末尾剩余字符恰好属于 `:`、`::`、`:::`、`:::j`、`:::js` 或 `<`，词法器 `MUST` 暂扣为 `PendingNode(DELIMITER_PREFIX)`（`IUI-I002`），等待后续字节到达再决定是否进入 JS/JSX 模式。

---

## 2. JavaScript 表达式、语句子集与运算符优先级依据

为避免手写一套不完整且与标准冲突的表达式文法（Prompt 第 13 节硬要求）：
- **权威语法标准**：`JsProgram` 与 `JsExpr` 的词法、语法、自动分号插入（ASI）、**运算符优先级与结合性**完全引用 **ECMAScript 2022（ECMA-262 13th Edition，Sections 12–15）严格模式规范**，外加 Facebook JSX Specification（Draft 2022）内嵌 JSX 表达式扩展；
- **Markdown 基线**：`MarkdownSegment` 引用 **CommonMark 0.31.2 + GitHub Flavored Markdown 0.29-gfm**，并显式关闭原始 HTML 执行扩展；
- **安全子集裁剪**：在标准 ESTree 语法树解析完成之后，通过静态语义与 AST 白名单规则裁剪禁用语法与能力（详见 [06-javascript-subset.md](06-javascript-subset.md) 与 [13-security-model.md](13-security-model.md)）。

---

## 3. 字符串、转义与注释词法规则

| 上下文 | 允许字面量与注释 | 特殊保护规则 |
| :--- | :--- | :--- |
| **Markdown** | `\:::js`、`\:::`、`\<Tag`、`\<>`、`\\`、`` \` `` | 转义序列永不触发 JS/JSX 模式切换 |
| **JS 逻辑块（`MODE_JS_BODY`）** | `'...'`、`"..."`、`` `...${...}...` ``、`//...`、`/*...*/` | 字符串、模板字符串（含嵌套 `${...}`）及注释内出现的 `:::` **绝不**闭合 `:::js` 块；未闭合字符串/模板/块注释分别产生精确尾部态 `JS_UNCLOSED_STRING` / `JS_UNCLOSED_TEMPLATE` / `JS_UNCLOSED_COMMENT` |
| **JSX 属性与子节点** | 属性值 `"..."` / `'...'` / `{expr}`；子节点 `{/* ... */}` 注释 | `{expr}` 内部嵌套 `>`（如 `a > b ? "danger" : "success"`）与字符串内 `}` 均由花括号配对状态机严格跟踪，彻底消除 Baseline A `indexOf('>')` 提前截断 Bug |

---

## 4. 错误恢复同步点（Error Recovery Sync Points）

1. **孤立/遗留分隔符（`:::`、`:::iui`、`:::end`）**：立即发出 `ErrorNode(IUI-E102)` 并消费该分隔符词素后恢复 `MODE_MARKDOWN`，确保后续合法 Markdown 与 UI 块继续正常识别。
2. **危险原始 HTML（`<script>`、`<iframe>` 等）**：消费至匹配闭合标签（如 `</script>`）形成隔离 `ErrorNode(IUI-E405)` 后恢复 `MODE_MARKDOWN`，绝不将脚本正文泄漏进 Markdown。
3. **JSX 内部标签不匹配或超出嵌套深度（`maxJsxDepth=32`）**：隔离故障子树/块为 `ErrorNode`（`IUI-E202` / `IUI-E502`），同步至外层闭合边界或行尾后继续解析后续独立顶层块。
4. **单块 JS 语法错误或安全违规**：该 `JavaScriptBlock` 标记为 `REJECTED` / `BLOCKED_INVALID`，但块闭合 `:::` 之后的独立 Markdown 与其他 UI 块不受牵连。

---

## 5. 规范版本与兼容性策略

- **语义化版本（`specVersion = "1.0.0"`）**：
  - `MAJOR`：破坏性文法变更、删除必填 AST 字段或收紧原合法语法；
  - `MINOR`：向后兼容的新增原子组件、可选 AST 字段或新增诊断码；
  - `PATCH`：文档澄清与扩充一致性语料（不改变任何既有合法/非法判定）。
- **未知字段策略**：核心 AST 节点采用闭合 Schema（`additionalProperties: false`），前向扩展仅允许置于顶层 `Document.extensions` 字典内。
