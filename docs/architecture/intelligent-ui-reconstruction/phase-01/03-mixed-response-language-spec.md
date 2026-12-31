# 03 — 混合回答语言正式规范（IUI Language Specification v1.0）

- **规范标识**：`IUI Language Specification v1.0`（协议号 `iui-lang/1.0`，媒体类型 `text/x-iui-mdx; version=1.0`，规范版本 `1.0.0`，详见 [spec/language-version.json](spec/language-version.json)）
- **归属标注**：基于 OpenAI MDX-like 公开架构（`OFFICIAL_FACT`）与流式不变量（`ENGINEERING_INFERENCE`）制定的本项目正式语言契约（`PROJECT_DECISION`）。
- **规范用语**：本文中的 **`MUST`**、**`MUST NOT`**、**`SHOULD`**、**`MAY`** 遵循 RFC 2119 语义解释。

---

## 1. 支持的 12 种核心回答形态（A – L）

符合 `iui-lang/1.0` 的实现 **`MUST`** 无歧义支持以下全部 12 种回答形态（全部在 [fixtures/conformance-corpus.json](fixtures/conformance-corpus.json) 与 [examples/complex-examples.json](examples/complex-examples.json) 中具备可执行测试）：

| 编号 | 回答形态 | 规范要求 | 对应验证样本 |
| :---: | :--- | :--- | :--- |
| **A** | 纯 Markdown 回答 | 无需任何围栏或包裹，`Document.children` 仅含 `Markdown` 节点，零 UI 块 | `EX01`, `IUI-C001`–`C003` |
| **B** | 纯 JSX UI | 文档可直接以 `<Component>` 或 `<>` 开头并结束，零强制前言/尾言 | `IUI-C007`, `IUI-C008`, `IUI-C013` |
| **C** | Markdown + JSX | 任意顺序组合静态或无状态组件与 Markdown 解释 | `IUI-C009` |
| **D** | Markdown + JavaScript + JSX | Markdown 引导后声明 `:::js ... :::` 并在紧随 JSX 中绑定状态与回调 | `EX03`–`EX07`, `IUI-C016` |
| **E** | Markdown + UI + Markdown + UI + Markdown | 任意数量 UI 块与 Markdown 段落交错，**`MUST NOT`** 截断为单块或泄露至尾部 | `EX02`, `IUI-C010`, `IUI-C011` |
| **F** | 多个独立 JavaScript 逻辑块 | 支持同一 UI 块内多个 `:::js` 或不同 UI 块各自独立 `:::js` | `IUI-C037`, `IUI-C038`, `EX08` |
| **G** | JavaScript 出现在控件之前 | 逻辑块先于控件闭合以允许 Phase 02 编译器提前提交前半段可交互工具 | `EX10`, `STR-GOLD-01`, `IUI-C113` |
| **H** | JSX 内部受控 JavaScript 表达式 | 属性与子节点均支持 `{expr}`（含三元、模板字符串与 `.map(x => <Row .../>)`） | `IUI-C023`, `IUI-C048`, `IUI-C058` |
| **I** | 多个 UI Block 显式共享回答级状态 | 通过 `:::js scope="document"` 显式声明跨块共享状态与派生值 | `EX09`, `IUI-C041`, `IUI-C120` |
| **J** | 多个 UI Block 相互隔离局部状态 | 默认 `:::js` 绑定当前块作用域，不同块中同名变量严格隔离 | `EX08`, `IUI-C039`, `IUI-C040` |
| **K** | 无换行、连续 Token 输入 | 整条回答不含任何 `\n` 或 `\r` 仍 `MUST` 正确切换 Markdown/JS/JSX 边界 | `IUI-C014`, `IUI-C116`, `STR-GOLD-02` |
| **L** | 纯文本中出现类似 UI 语法的代码示例 | Markdown 围栏代码、行内代码与转义序列中的 `:::js`/`<Tag>` `MUST` 保持字面文本 | `EX11`, `IUI-C004`–`C006` |

**绝对禁止项**：任何实现 **`MUST NOT`** 恢复 `prefix + single UI + suffix` 单块限制或要求模型用单一根容器包裹整条回答。

---

## 2. 二十项强制语言结构与边界规范（第 6 节 #1 – #20）

1. **Document 结构**：`Document` 是按输入出现顺序排列的 `TopLevelNode[]`（可含 `Markdown`、`JavaScriptBlock`、`JSXElement`、`JSXFragment`、`ErrorNode`、`PendingNode`），受可配置默认上限保护（[spec/language-version.json](spec/language-version.json)：`maxDocumentBytes=262144`、`maxTopLevelBlocks=64`、`maxJsxDepth=32`、`maxAstNodes=2000`）。
2. **Markdown 节点与 UI 节点关系**：两者在 `Document.children` 中为平级兄弟关系；非空白 `Markdown` 节点作为自然章节分隔符，**关闭当前尚未关闭的默认 `UIBlockScope`**，使前后 UI 块天然隔离。
3. **JSX 根节点识别方式**：在 `MODE_MARKDOWN` 下（非代码围栏/行内代码/转义），遇到 `<>` 或 `<` 后紧跟 ASCII 大写字母 `[A-Z]` 即进入 JSX 解析，直至匹配闭合标签（`</Tag>`、`/>`、`</>`）立即退回 `MODE_MARKDOWN`。
4. **JavaScript 逻辑块起止方式**：以 `:::js`（后瞻非 `[A-Za-z0-9_-]`）开启，支持可选头部属性 `scope="block" | scope="document"` 与 `block="<ident>"`，后跟换行或水平空白（支持无换行内联）；以首个不在字符串、模板字符串或注释内的 `:::`（后瞻非 `:`）闭合。
5. **多块交错输入边界判定**：任何已闭合的 `:::js` 或顶层 JSX 结束后立即恢复 `MODE_MARKDOWN`，无需空行或换行符即可衔接下一段 Markdown、下一个 `:::js` 或下一个 JSX 节点。
6. **块分隔符转义规范**：在 `MODE_MARKDOWN` 中，`\:::js`、`\:::`、`\<Component`、`\<>`、`` \` `` 与 `\\` 均按字面 Markdown 文本处理，不触发模式切换。
7. **空白、换行、缩进与 BOM 行为**：
   - 仅允许位于字节偏移 `0` 处的 UTF-8 BOM（`EF BB BF`，`sourceMeta.hasBom = true`），解析首节点从字节偏移 `3` 开始；
   - 围栏代码允许行首 `0..3` 个空格缩进（遵循 CommonMark 0.31.2）；
   - `0x00`（NUL）及非法 UTF-8 字节序列 `MUST` 报 `IUI-E101`。
8. **CRLF 与 LF 规范**：同时接受 LF（`\n`）、CRLF（`\r\n`）及混合行尾，并在 `sourceMeta.lineEndingStyle` 中如实标记 `"none" | "lf" | "crlf" | "mixed"`；`\r\n` 计作单个逻辑换行，流式切分在 `\r` 与 `\n` 之间时待 `\n` 到达后再推进逻辑行号。
9. **UTF-8 多字节字符位置定义**：所有 `sourceSpan` `MUST` 使用原始输入流的 **UTF-8 半开字节区间 `[startByte, endByte)`**；行列号为 1-based，列号按 Unicode 标量码点计数（详见 [12-ast-and-source-span.md](12-ast-and-source-span.md)）。
10. **多根 JSX 节点语义**：同一回复允许出现多个顶层 JSX 元素；相邻顶层 JSX 元素若无非空 Markdown 或新 `:::js` 分隔，共享同一 UI Block 作用域（便于模型写出 `:::js ... :::` 后跟 `<Heading/><Slider/>`）；若被 Markdown 或新 `:::js` 分隔，则归属各自独立的 UI Block 作用域。
11. **JSX Fragment 决策**：**明确支持**无属性短语法 `<>...</>`（AST 节点 `JSXFragment`），用于不增加多余布局容器的轻量分组；禁止带属性 Fragment（如 `<Fragment key=...>` 非注册组件名）。
12. **普通 Markdown 中 HTML 的处理**：**严禁执行任何原始 HTML**。主动危险标签（`script`/`iframe`/`object`/`embed`/`style`/`form`/`meta`/`link`/`base`）`MUST` 隔离并报 `IUI-E405`；良性标签（`span`/`div`/`br` 等）保留在 Markdown 中但标记为转义纯文本并发出 `IUI-W101`（详见 [05-markdown-jsx-boundary.md](05-markdown-jsx-boundary.md)）。
13. **未知组件处理**：未在 [spec/component-registry.json](spec/component-registry.json) 中注册的组件名或 JSX 内裸小写 HTML 标签 `MUST` 报 `IUI-E203` 并隔离该节点，绝不透传至 DOM。
14. **非法属性处理**：全局禁用属性（`style`/`class`/`className`/`dangerouslySetInnerHTML`/`v-html`/`ref`/`javaMethod` 等）、未声明属性、JSX 展开属性（`{...props}`）、非法静态枚举值或闭合后缺失必填属性 `MUST` 报 `IUI-E204`。
15. **重复属性处理**：同一 JSX 元素上重复声明同名属性 `MUST` 报 `IUI-E205`（`recoveryAction: "drop_prop"`）。
16. **非法事件处理**：以 `on[A-Z]` 开头的属性若未在组件事件契约中声明，或绑定值不是箭头函数/函数表达式/已声明函数标识符（例如字符串 `onClick="x"` 或字面量 `onClick={123}`），`MUST` 报 `IUI-E206` 并禁用该事件（`BLOCKED_INVALID`）。
17. **注释处理**：`:::js` 内支持 `//` 行注释与 `/* ... */` 块注释（注释中的 `:::` 与禁用词均不触发误判）；JSX 子节点支持 `{/* ... */}` 注释并自动忽略不产生空节点。
18. **Markdown fenced code block 处理**：行首 `0..3` 空格 + `>=3` 个 `` ` `` 或 `~` 开启围栏，直至行首同字符且长度 `>=` 开启长度的闭合围栏；围栏内一切 `:::js` 与 `<Component>` 均属字面文本。
19. **Markdown inline code 处理**：`N` 个连续反引号开启行内代码，直至精确 `N` 个连续反引号闭合；其内一切分隔符与标签均属字面文本。
20. **连续多个 UI 块及其间空文本处理**：两个块级节点（`JavaScriptBlock` / `JSXElement` / `JSXFragment`）之间若仅存在纯空白字符（空格、制表符、空行），`MUST` 视作无语义块间空白（trivia），**`MUST NOT`** 生成多余的空白 `Markdown` AST 节点；原始字节偏移仍严格保真。
