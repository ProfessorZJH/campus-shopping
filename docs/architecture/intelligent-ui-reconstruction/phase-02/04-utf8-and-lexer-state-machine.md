# 04 · 真增量 UTF-8 解码与 18 模态持久化词法状态机

源码实现：[`src/utf8/incrementalDecoder.ts`](../../../../packages/intelligent-ui-compiler/src/utf8/incrementalDecoder.ts)、[`src/lexer/persistentLexer.ts`](../../../../packages/intelligent-ui-compiler/src/lexer/persistentLexer.ts)。

## 1. 分页式 `O(Δn)` RFC 3629 UTF-8 增量解码器

`IncrementalUtf8Decoder` 直接消费原始 `Uint8Array` 字节流，严禁将完整历史字符串重新编码为 UTF-8 或混用 UTF-16 `codeUnit` 下标与 UTF-8 字节偏移：

1. **跨分片不完整多字节驻留**：内部维护固定 4 字节 `pendingBytes` 缓冲。当 2 字节扩展拉丁字符、3 字节中文或 4 字节 Emoji（如 `🛒`、`🚀`）在任意字节边界被切分时，未满字节暂驻 `pendingBytes`（`hasIncompleteTail = true`，流中发出 `IUI-I001` 提示且绝不泄漏 `U+FFFD`），下一分片到达后精确拼接解码。
2. **严格 RFC 3629 合法性校验与错误恢复**：
   - 拒绝过长编码（Overlong，如 `0xC0`/`0xC1`、`0xE0 <0xA0`、`0xF0 <0x90`）、UTF-16 代理项区间（`0xED >=0xA0`，`U+D800..U+DFFF`）、超范围引导字节（`0xF4 >0x8F`、`>=0xF5`）、孤立续字节（`0x80..0xBF`）以及 `NUL`（`0x00`）。
   - 遇到非法字节序列或 EOF 残余半字符时，按 Unicode Maximal Subpart 规则同步推进并发射精确字节区间的 `IUI-E101` 错误诊断，不崩溃、不死循环。
3. **跨分片 `CRLF` 与 `BOM` 处理**：
   - 首字符 `U+FEFF`（UTF-8 BOM `EF BB BF`）自动识别为 `hasBom = true`，词法游标跳过该标量但保留其真实 3 字节偏移（后续首个正文字符从 `startByte = 3, startColumn = 1` 起算，严格对齐 Phase 01 `scalarColumn` 规范）。
   - 分片末尾单独到达 `\r`（`pendingCr = true`）时先行递增行号；若下一分片首字节为 `\n`，合并为单个 `CRLF` 换行而不二次递增行号。
4. **分页 `Int32Array` `O(1)` 源码定位**：每个已解码 Unicode 标量在 4096 槽位分页类型化数组中记录 `(startByte, endByte, line, scalarColumn)`，`spanFromIndices(startIdx, endIdx)` 以 `O(1)` 直接生成精确半开区间 `[startByte, endByte)`，零历史字符串重编码。
5. **流中 `maxDocumentBytes` 即时熔断**：累计输入一旦超过 `262,144` 字节立即在当前 `pushBytes` 内停止解码并发出 `IUI-E504`，拒绝无界内存增长。

## 2. 18 模态持久化词法状态机

`PersistentIncrementalEngine` 维护单调前移的标量游标 `cursor` 与显式词法模式（跨 `pushBytes` 无损挂起与恢复）：

- **Markdown 域（3 模态）**：`MARKDOWN`、`MARKDOWN_INLINE_CODE`、`MARKDOWN_FENCED_CODE`（支持 ```` ``` ```` 与 `~~~` 围栏及多反引号行内代码；代码块内的 `<Button>` 与 `:::js` 100% 识别为普通示例文本，绝不误触发 UI 编译）。
- **JavaScript 块域（7 模态）**：`JS_BLOCK_HEADER`、`JS_BLOCK`、`JS_SINGLE_QUOTE`、`JS_DOUBLE_QUOTE`、`JS_TEMPLATE`、`JS_TEMPLATE_EXPRESSION`（维护嵌套 `${...}` 花括号栈）、`JS_LINE_COMMENT`、`JS_BLOCK_COMMENT`（字符串、模板字符串与注释内的 `:::` 绝不误闭合代码块）。
- **JSX 组件域（6 模态）**：`JSX_OPEN_TAG`、`JSX_ATTRIBUTE`、`JSX_ATTRIBUTE_STRING`、`JSX_EXPRESSION`（维护嵌套花括号、字符串、模板与注释子状态，确保 `{a > b && c < d}` 中的 `>` / `<` 绝不误闭合 JSX 标签）、`JSX_CHILDREN`、`JSX_CLOSE_TAG`。
- **流边界暂扣模态（2+2 模态）**：`PENDING_DELIMITER`（暂扣末尾 `:` / `::` / `<`）、`PENDING_SELF_CLOSE`（暂扣 `<Slider min={0} /` 末尾 `/`），外加局部隔离态 `RAW_HTML_ISOLATION` 与 `JSX_DEPTH_OVERFLOW_SYNC`。

## 3. Phase 01 首轮边界回归防御验证

| 边界前缀输入 | 持久化状态机行为 | 实测结果 |
| :--- | :--- | :--- |
| `<But` | 识别为 `IDENTIFIER_IN_PROGRESS` 暂扣，发出 `PendingNode`（`IUI-I003`），**零 `IUI-E203` 未知组件误报** | 单测 + `95,319` 前缀全通过 |
| `<Slider min={0} /` | 进入 `PENDING_SELF_CLOSE` 等待 `>`，**零 `IUI-E101` 非法字符误报** | 单测 + `95,319` 前缀全通过 |
| `:::js scope=` | 保持在 `JS_BLOCK_HEADER` 等待换行或头部闭合，**零 `IUI-E105` 块头误报**，且延后锁定作用域直至 `scope="document"` 完整到达 | 单测 + 5 分片差分全通过 |
| 无任何换行的完整混合流 | `:::js ... :::` 支持同行内联闭合，JSX 标签按 `>` / `/>` / `</Tag>` 即时推进，**零等待换行阻塞** | `Demo A`（0 个 `\n`/`\r`）通过 |
