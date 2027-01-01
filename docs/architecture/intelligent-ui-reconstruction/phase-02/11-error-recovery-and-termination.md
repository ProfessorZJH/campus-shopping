# 11 · 局部错误隔离、资源上限边界与异常终结处理

源码实现：[`src/lexer/persistentLexer.ts`](../../../../packages/intelligent-ui-compiler/src/lexer/persistentLexer.ts)、[`src/session/compilerSession.ts`](../../../../packages/intelligent-ui-compiler/src/session/compilerSession.ts)、测试：[`tests/sessionIsolationAndLimits.test.ts`](../../../../packages/intelligent-ui-compiler/tests/sessionIsolationAndLimits.test.ts)。

## 1. 18 类故障与终结场景全覆盖

编译器对以下 18 类场景均实现确定性局部隔离或受控终结，严禁将损坏尾部的内部 JS/JSX 源码泄漏为聊天 Markdown 正文，亦严禁因尾部局部错误清空前序已提交健康块：

| 类别 | 覆盖场景 | 诊断码与恢复策略 |
| :--- | :--- | :--- |
| **流中未完成结构** | 1. 未闭合 JSX；2. 未闭合 JS 块/字符串/模板/注释 | 流中 JSX LIFO 自动闭合（`PREVIEWABLE` + `IUI-I003`），未闭合 JS 暂缓（`DEFERRED_INCOMPLETE` + `IUI-I004`）；正常 EOF 未闭合升格为 `IUI-E102`/`IUI-E103` |
| **组件与属性契约** | 3. 未知/禁用组件或原始 HTML 标签；4. 非法属性类型/缺必填项；5. 事件签名错误；7. 同父重复 `key` | `IUI-E203`、`IUI-E204`、`IUI-E205`、`IUI-E207`；局部节点/块标记 `RECOVERABLE`→`REJECTED` + `BLOCKED_INVALID`，危险标签（如 `<script>`）整段吞噬隔离为 `[redacted:NB]` `ErrorNode`（`IUI-E405`），**零源码泄漏至 Markdown** |
| **静态语义与安全** | 6. `derived` 副作用/环路；8. 跨块私有引用；9. 非法资源声明或外网 URL | `IUI-E301`..`IUI-E309`、`IUI-E401`..`IUI-E406`；阻断该单元代码生成，前序已提交块保持 `COMMITTED` + `ELIGIBLE`（详见 [`08-local-failure-recovery.json`](handover-samples/08-local-failure-recovery.json)） |
| **资源配额超限** | 10. JSX 深度超限；11. AST 节点数超限；12. 顶层块数超限；13. 总输入字节超限 | **流中实时拦截**（绝不拖延至 EOF）：分别发出 `IUI-E502`、`IUI-E501`、`IUI-E503`、`IUI-E504` 并拒绝超限分配 |
| **字节编码异常** | 14. 非法 UTF-8 引导/续字节、Overlong、Surrogate、`NUL`（`0x00`） | 按 Maximal Subpart 同步并发出 `IUI-E101`，会话不崩溃 |
| **流终结状态** | 15. `EOF_NORMAL`；16. `EOF_TRUNCATED_TOKEN_LIMIT`；17. `EOF_ABORTED_NETWORK`；18. `SESSION_CANCELLED` | 截断/断网/取消时发出 `IUI-W101`，安全收拢未闭合尾部，保留所有前序已提交 `COMMITTED` 节点与程序片段 |

## 2. 冻结资源上限 `limit - 1 / limit / limit + 1` 流中实时门禁

严格遵循 [`../phase-01/spec/language-version.json`](../phase-01/spec/language-version.json) 权威默认值（零篡改），并在 [`sessionIsolationAndLimits.test.ts`](../../../../packages/intelligent-ui-compiler/tests/sessionIsolationAndLimits.test.ts) 中逐项验证三点边界：

| 冻结资源上限 | 权威默认值 | `limit - 1` | `limit` | `limit + 1`（流中即时拦截） |
| :--- | :---: | :---: | :---: | :--- |
| `maxDocumentBytes` | `262,144` | `262,143 B` → `COMMITTED` | `262,144 B` → `COMMITTED` | `262,145 B` → `pushBytes` 当步触发 `IUI-E504`（`REJECTED`） |
| `maxJsxDepth` | `32` | 深度 `31` → `COMMITTED` | 深度 `32` → `COMMITTED` | 深度 `33` → 进入 `JSX_DEPTH_OVERFLOW_SYNC` 并发出 `IUI-E502` |
| `maxAstNodes` | `2,000` | `<= 1,999` → `COMMITTED` | `2,000` → `COMMITTED` | `>= 2,001` → 节点创建当步触发 `IUI-E501` 硬上限熔断 |
| `maxTopLevelBlocks` | `64` | `63` 块 → `COMMITTED` | `64` 块 → `COMMITTED` | `65` 块 → 第 65 块闭合当步触发 `IUI-E503` 硬上限熔断 |
