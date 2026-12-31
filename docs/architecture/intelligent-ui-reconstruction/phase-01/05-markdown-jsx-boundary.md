# 05 — Markdown、JSX 与 JavaScript 边界判定规范

> 本文细化混合回答中所有容易引发误解析或代码泄漏的边界情形（`PROJECT_DECISION` + `ENGINEERING_INFERENCE`），确保任意流式切分下判定结果唯一确定。

---

## 1. Markdown 代码示例保护（零误识别铁律）

以下三种 Markdown 语境中的 `:::js`、`:::`、`<Card>`、`<>` 与 `<script>` **`MUST`** 保持 100% 字面文本，**`MUST NOT`** 产出任何 `JavaScriptBlock`、`JSXElement` 或 `ErrorNode`：

1. **反引号围栏代码块**（行首 0..3 空格 + `>=3` 个 `` ` ``，info string 不含反引号，至匹配闭合围栏）；
2. **波浪线围栏代码块**（行首 0..3 空格 + `>=3` 个 `~`，至匹配闭合围栏）；
3. **行内代码跨度**（`N` 个连续反引号至精确 `N` 个连续反引号，支持双反引号内含单反引号）；
4. **反斜杠显式转义**（`\:::js`、`\:::`、`\<Component`、`\<>`）。

验证案例：`EX11`、`IUI-C004`、`IUI-C005`、`IUI-C006`、`MUT-11`。

---

## 2. `<` 字符在 Markdown 模式下的确定性五路消歧

在 `MODE_MARKDOWN` 遇到非转义 `<` 时，按严格优先级依次判定：

1. **流式末尾单字符 `<`**（`STREAMING` 且 `pos + 1 == N`）→ 暂扣为 `PendingNode(DELIMITER_PREFIX)`（`IUI-I002`）。
2. **标准自动链接**（`<https://...>`、`<http://...>`、`<mailto:...>`）→ 归属 `Markdown`。
3. **JSX 片段 `<>` 或大写组件 `<[A-Z][A-Za-z0-9_$]*`** → 立即冲刷前序非空 `Markdown`（标记 `COMMITTED`），进入 JSX 模式。
4. **原始小写 HTML 标签 `</?[a-z][A-Za-z0-9-]*...>`**：
   - 命中主动危险标签集合 `{script, iframe, object, embed, style, form, meta, link, base}` → 冲刷前序 `Markdown`，隔离为 `ErrorNode(IUI-E405)`，**物理零执行**；
   - 其余良性标签（如 `<span>`、`<br>`、`<div>`、`<em>`）→ 保留在 `Markdown` 节点内，`escapedRawHtmlCount++`，发出 `IUI-W101`（渲染层按纯文本转义，严禁 `v-html`）。
5. **普通数学/文本符号 `<`**（如 `price < 100`、`a < b`）→ 普通 `Markdown` 字符。

---

## 3. 多 UI Block 自由穿插与块间空白处理

- **多块交错（解决 `P00-01`）**：
  - `Markdown 1 -> JS 1 -> JSX 1 -> Markdown 2 -> JS 2 -> JSX 2 -> Markdown 3` 全部平级挂载于 `Document.children`，**绝不存在**单向状态机锁定 `tail_md` 的缺陷。
- **块间纯空白（Trivia）规范**：
  - 若相邻两个顶层 JS/JSX 块之间仅有空格、Tab、LF/CRLF（如 `:::js ... :::\n<Card/>` 或 `<Card>A</Card>\n\n<Card>B</Card>`），这些纯空白不产生空的 `Markdown` AST 节点（`markdownCount = 0`），同时保留精确字节偏移供后续节点定位。
- **作用域切分边界**：
  - 任何**非空白 `Markdown` 节点**立即关闭前一个开放的 `UIBlockScope`；
  - 前一 `UIBlockScope` 已产出至少一个 JSX 根节点后，若紧接着出现新的默认 `:::js`（无匹配 `block="name"`），同样立即关闭前一个作用域并开启全新隔离块作用域（`IUI-C040`）；
  - 同一块内两个无间隔 JSX 根节点（如 `<Heading/><Slider/>`）共享紧邻其前的 `:::js` 作用域。

---

## 4. 无换行（Zero-Newline）连续流边界

- 如下无换行输入在 `iui-lang/1.0` 中 100% 合法：
  - `开始:::js const n = state(1); :::<Button onClick={() => n.value++}>{n.value}</Button>后续<Badge tone="success">完成</Badge>`（`IUI-C014`）
- 规则要点：
  1. `:::js` 后若紧跟水平空白且后续非 `scope=`/`block=` 属性，即刻进入 `MODE_JS_BODY`；
  2. 闭合 `:::` 后立即退回 `MODE_MARKDOWN`，紧跟的 `<Button` 无需换行直接进入 JSX；
  3. `</Button>` 闭合后立即退回 `MODE_MARKDOWN`，紧跟的“后续”进入 Markdown，紧跟的 `<Badge` 再次进入 JSX。
- 这在语言层彻底消除了 Phase 00 `P00-02`（Python 行缓冲 `\n` 阻塞）的协议根因。

---

## 5. JSX 内部边界规则

- **JSX 内部裸小写 HTML**：在 JSX 子节点中出现 `<div>...</div>` 报 `IUI-E203`（非注册 PascalCase 原子组件）；出现 `<script>...</script>` 报 `IUI-E405`，并吞并其配对闭合标签以防误破坏外层合法 JSX 组件。
- **JSX 表达式内嵌 JSX**：允许 `{items.value.map((it) => <Row key={it.id}>...</Row>)}` 等标准动态列表表达式，由 `acorn-jsx` 完整解析为 ESTree 并递归执行与顶层 JSX 相同的组件/属性/事件/安全校验。
- **属性内 `>` 比较符**：`<Alert tone={spent.value > cap ? "danger" : "success"}>` 由花括号配对器隔离，永不误判 `>` 为标签结束符（`IUI-C058`）。
