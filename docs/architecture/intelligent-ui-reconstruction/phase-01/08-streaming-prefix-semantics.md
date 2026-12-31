# 08 — 流式前缀与部分完成语义规范

> **核心定位**：`IUI Language Specification v1.0` 将模型回答视为**随 UTF-8 字节流持续增长的前缀序列**，而非仅在流结束后一次性解析的静态字符串（`OFFICIAL_FACT` + `ENGINEERING_INFERENCE` + `PROJECT_DECISION`）。

---

## 1. 双正交状态模型（展示结构 vs 执行资格）

本规范强制将**节点/文档的展示完成状态（`completionStatus`）**与**JavaScript 执行资格（`executionEligibility`）**解耦为两个完全正交的维度：

### 1.1 五种文档/节点完成状态（`completionStatus`）
| 状态 | 含义 | 允许动作 |
| :--- | :--- | :--- |
| **`PENDING`** | 输入前缀尚不足以形成安全可展示结构（如半截 UTF-8 字节、半截 `:::j` 分隔符、未闭合 `:::js` 块） | 保持等待，不闪烁报错、不伪造内容 |
| **`PREVIEWABLE`** | 已可形成安全、可逆的临时展示结构（如自动闭合的未完成 JSX、流式增长中的 Markdown） | 可渲染渐进视图与稳定 `nodeId`，不可执行未闭合 JS |
| **`COMMITTED`** | 已满足明确闭合与静态校验条件，结构与提交边界不可被后续合法后缀改变 | 可立即交付交互（如首个完整工具提前可点击）或触发 `resource()` 预取 |
| **`RECOVERABLE`** | 存在可隔离的局部错误或尾部截断，但前序/其他合法已提交块完好保留 | 保留全部健康块，仅对故障节点/块呈现隔离错误边界 |
| **`REJECTED`** | 整块或整文档已确定违反规范（如超文档字节上限、整篇唯一块含致命安全/语法错误） | 拒绝该块/文档，绝不执行且绝不将内部源码泄漏给用户 |

### 1.2 四种 JavaScript 执行资格（`executionEligibility`）
| 资格状态 | 适用对象与铁律 |
| :--- | :--- |
| **`NOT_APPLICABLE`** | `Markdown`、`Text`、静态字面量属性等非代码节点 |
| **`DEFERRED_INCOMPLETE`** | 流式未闭合的 `JavaScriptBlock`、`PendingNode`、未闭合 `{expr}` 与未闭合事件回调。**硬不变量：未闭合 JS 永不具备 `ELIGIBLE`！** |
| **`ELIGIBLE`** | 已完整闭合且通过全部静态语法、作用域、纯度与安全白名单校验的 JS 块或表达式 |
| **`BLOCKED_INVALID`** | 存在语法错误、安全违规、未授权能力、截断失败的 JS 块、表达式或 `ErrorNode` |

---

## 2. 二十类流式前缀场景强制行为矩阵（第 9 节 #1 – #20）

| # | 流式输入场景 | `completionStatus` | `executionEligibility` | `pendingTailKind` | 规范行为与验证样本 |
| :-: | :--- | :---: | :---: | :--- | :--- |
| **1** | Markdown 围栏/行内尚未闭合 | `PREVIEWABLE` | `NOT_APPLICABLE` | `MARKDOWN_UNCLOSED_FENCE` / `MARKDOWN_INLINE` | 渐进预览文本；围栏内仍屏蔽 JS/JSX（`IUI-C097`, `C098`） |
| **2** | JSX 开始标签尚未闭合（`<Card title="预算"`） | `PREVIEWABLE` | `NOT_APPLICABLE` / `ELIGIBLE` | `JSX_UNCLOSED_OPEN_TAG` | 合成闭合 `<Card>` 预览已闭合属性；暂不校验必填属性缺失（`IUI-C101`） |
| **3** | JSX 属性字符串尚未闭合（`<Card title="宿舍采购`） | `PREVIEWABLE` | `DEFERRED_INCOMPLETE` | `JSX_UNCLOSED_ATTR_STRING` | 未闭合属性标记 `PENDING` 且**零伪造属性值**（`IUI-C102`） |
| **4** | JSX 表达式花括号尚未闭合（`value={b + ` / `onClick={() => n.`） | `PREVIEWABLE` | `DEFERRED_INCOMPLETE` | `JSX_UNCLOSED_EXPRESSION` | 严格暂缓执行，不伪造表达式值或事件体（`IUI-C103`, `C104`, `C105`） |
| **5** | JSX 子节点生成途中（`<Stack><Text>A</Text>`） | `PREVIEWABLE` | `ELIGIBLE` | `JSX_UNCLOSED_ELEMENT` | 已闭合子 `<Text>` 为 `COMMITTED`，外层 `<Stack>` `syntheticAutoClosed=true`（`IUI-C106`） |
| **6** | JSX 根标签缺失结束标签（流中 vs `EOF_NORMAL`） | 流中 `PREVIEWABLE` / 终态 `REJECTED` | 流中依表达式 / 终态 `BLOCKED_INVALID` | 流中 `JSX_UNCLOSED_ELEMENT` / 终态 `NONE` | 流中发 `IUI-I003`；正常终态仍缺闭合报 `IUI-E201`（`IUI-C068`） |
| **7** | 多层嵌套标签缺失结束标签 | `PREVIEWABLE` | 依表达式 | `JSX_UNCLOSED_ELEMENT` | 按 LIFO 栈逐层合成闭合且全部层级 `nodeId` 与终态一致（`IUI-C107`） |
| **8** | JS 函数体尚未闭合 | `PENDING` *(若无前序块)* | **`DEFERRED_INCOMPLETE`** | `JS_UNCLOSED_BLOCK` | 发 `IUI-I004`，严禁自动补 `}` 后执行（`IUI-C109`） |
| **9** | JS 字符串尚未闭合 | `PENDING` | **`DEFERRED_INCOMPLETE`** | `JS_UNCLOSED_STRING` | 追踪转义与引号，绝不误把半截串当可执行 JS（`IUI-C110`） |
| **10** | JS 模板字符串尚未闭合 | `PENDING` | **`DEFERRED_INCOMPLETE`** | `JS_UNCLOSED_TEMPLATE` | 追踪嵌套 `${...}` 花括号栈，严禁执行（`IUI-C111`） |
| **11** | JS 块注释尚未闭合 | `PENDING` | **`DEFERRED_INCOMPLETE`** | `JS_UNCLOSED_COMMENT` | 注释内 `:::` 不闭合块，严禁执行（`IUI-C112`） |
| **12** | JS 分隔符仅收到部分字符（`:` / `::` / `:::j`） | `PREVIEWABLE` / `PENDING` | `NOT_APPLICABLE` | `DELIMITER_PREFIX` | 暂扣为 `PendingNode(IUI-I002)`，防止泄漏半截 `:::j` 到正文（`IUI-C099`） |
| **13** | JS 后紧接未闭合 JSX | `PREVIEWABLE` | `ELIGIBLE` *(若无未闭表达式)* | `JSX_UNCLOSED_ELEMENT` | JS 已 `COMMITTED` & `ELIGIBLE`，JSX 渐进预览（`IUI-C113`） |
| **14** | 已闭合 JSX 后紧接流式 Markdown | `PREVIEWABLE` | `ELIGIBLE` | `NONE` | JSX 已 `COMMITTED` 可提前交互，尾部 Markdown 渐进追加（`IUI-C114`） |
| **15** | Block 1 已完成，Block 2 仍在生成 | `PREVIEWABLE` | `ELIGIBLE` | `JSX_UNCLOSED_ELEMENT` | Block 1 `COMMITTED` 立即可交互，Block 2 渐进预览（`EX10`, `IUI-C115`） |
| **16** | 输入流异常断开（`EOF_ABORTED_NETWORK`） | `RECOVERABLE` *(若有已提交块)* | 未闭合块 `BLOCKED_INVALID` | `NONE` | 发 `IUI-E501`，保留全部已提交块（`IUI-C122`） |
| **17** | 输入流正常结束（`EOF_NORMAL`） | `COMMITTED` *(合法)* / `REJECTED` *(残缺)* | `ELIGIBLE` / `BLOCKED_INVALID` | `NONE` | 所有未闭合语法在终态按正式错误裁决（`IUI-C068`） |
| **18** | 模型输出达 Token 上限（`EOF_TRUNCATED_TOKEN_LIMIT`） | `RECOVERABLE` *(若有已提交块)* | 未闭合 JS `BLOCKED_INVALID` | `NONE` | 发 `IUI-E501`，已提交块保持完好，未闭合 JS 永不执行（`IUI-C121`） |
| **19** | 片段正好切断 UTF-8 多字节序列 | `PENDING` / `PREVIEWABLE` | `NOT_APPLICABLE` | `UTF8_INCOMPLETE_SEQUENCE` | 字节级暂扣不完整尾字节（`IUI-I001`），零 `U+FFFD` 乱码（`STR-GOLD-03`） |
| **20** | 无任何换行的连续流式输入 | 渐进 `PENDING -> PREVIEWABLE -> COMMITTED` | 仅闭合后 `ELIGIBLE` | 随前缀精确变化 | 零换行即可完成全部状态跃迁（`STR-GOLD-02`, `IUI-C116`） |

---

## 3. 逐前缀黄金追踪（摘自 `fixtures/streaming-golden-prefixes.json` · `STR-GOLD-01`）

```mermaid
flowchart LR
    S1["Step 1: '预算概览：'<br/>PREVIEWABLE · committed=0"] --> S2["Step 2: '...:::j'<br/>DELIMITER_PREFIX · committed=1(md)"]
    S2 --> S3["Step 3: '...const budget = state(120);'<br/>JS_UNCLOSED_BLOCK · exec=DEFERRED_INCOMPLETE"]
    S3 --> S4["Step 4: '...:::<Card title=预算'<br/>JS COMMITTED(ELIGIBLE) · Card nodeId=block:ui-1/Card:2(synthetic)"]
    S4 --> S5["Step 5: '...<Slider bind={budget}/>'<br/>Card PREVIEWABLE · nodeId 保持不变"]
    S5 --> S6["Step 6: '...<Card title=摘要><Text>总额：120'<br/>Block 1 全部 COMMITTED(4节点) · Block 2 PREVIEWABLE"]
    S6 --> S7["Step 7: EOF_NORMAL<br/>全文档 COMMITTED(5节点) · syntheticAutoClosed=false"]
```

全部 3 组 14 步逐前缀黄金测试（含无换行 `STR-GOLD-02` 与 UTF-8 跨字节 `STR-GOLD-03`）均已通过离线参考识别器实测验证（`14/14 PASS`）。

---

## 4. R1 新增：词法边界确认机制（Lexical Boundary Confirmation，P01-01）

流式前缀解析 **`MUST NOT`** 在词法单元尚未看到明确界定符时就提前执行注册表或语法终裁，亦 **`MUST NOT`** 在 `STREAMING` 模式下笼统屏蔽全部错误。规范强制区分以下九类词法边界态（见 [spec/ast.schema.json](spec/ast.schema.json) `PendingNode.lexicalBoundaryState` 与 [20-exhaustive-prefix-analysis.md](20-exhaustive-prefix-analysis.md)）：

| 词法边界态 | 触发条件（仅 `STREAMING` 态且恰好抵达当前流尾） | 规范行为 | 一旦遇到后续确定字符（非合法延伸） |
| :--- | :--- | :--- | :--- |
| **`IDENTIFIER_IN_PROGRESS`** | `<But`（`<` + 标识符字符后立即到流尾，未见空白/`/`/`>`） | 产出 `PendingNode(PENDING, DEFERRED_INCOMPLETE, IUI-I003)`，**禁止**提前报 `IUI-E203` | `<UnknownWidget ` / `<UnknownWidget />` 立即确认并报 **`IUI-E203`** |
| **`IDENTIFIER_COMPLETE`** | 组件名后已出现空白、`/` 或 `>` | 立即对照 `component-registry.json` 校验 | 未注册组件即刻报 **`IUI-E203`**（绝不延迟） |
| **`ATTRIBUTE_NAME_IN_PROGRESS`** | `<Slider min={0} ma`（属性名后仅余空白或直抵流尾，未见 `=`/`>`/`/`） | 暂不写入 `attrs`、不伪造布尔简写、不提前报 `IUI-E204` | `<Slider unknownProperty=` / `unknownProperty />` 立即报 **`IUI-E204`** |
| **`ATTRIBUTE_VALUE_IN_PROGRESS`** | `<Slider min=` / `<Card title="预算` / `<Slider min={1 + ` | 属性标记 `PENDING`、`DEFERRED_INCOMPLETE`，零伪造属性值 | 闭合后按注册表静态类型立即校验 |
| **`PENDING_SELF_CLOSE`** | `<Slider min={0} /`（开标签内 `/` 恰好位于流尾，等待 `>`） | 保持开标签 `PREVIEWABLE`（`IUI-I003`），**禁止**提前报 `IUI-E101` | `<Slider min={0} /x>` 立即报 **`IUI-E101`** |
| **`PENDING_CLOSING_TAG`** | `<Card></Ca` 或 `<></`（闭合标签尚未收到 `>`） | 保持外层元素合成闭合 `PREVIEWABLE`，**禁止**提前报 `IUI-E202` | `<Card></Row>` 收到 `>` 后立即报 **`IUI-E202`** |
| **`PENDING_BLOCK_HEADER`** | `:::js sco` / `:::js blo`（头属性名前缀抵达流尾） | JS 块保持 `PENDING` + `DEFERRED_INCOMPLETE`（`IUI-I004`） | 非法完整头属性立即报 **`IUI-E102`** |
| **`PENDING_SCOPE_VALUE`** | `:::js scope=` / `:::js scope="doc`（等待引号闭合） | JS 块保持 `PENDING` + `DEFERRED_INCOMPLETE`（`IUI-I004`） | `:::js scope="global"` / `:::js scope=bad` 立即报 **`IUI-E102`** |
| **`PENDING_DELIMITER`** | 顶层或 JSX 子节点末尾出现 `:` / `::` / `:::` / `:::j` / `<` | 暂扣 `PendingNode(DELIMITER_PREFIX, IUI-I002)` | 后续组成孤立 `:::` 或 `:::iui` 时立即报 **`IUI-E102`** |
