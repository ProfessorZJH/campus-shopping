# 16 — Phase 02 服务端增量编译器输入输出契约

> **交接目标**：Phase 02 服务端真增量编译器可直接依据本契约与 Phase 01 冻结资产启动开发，**无需重新发明核心语法、状态模型、多块协议或错误诊断码**。Phase 01 严禁提前实现生产增量扫描器、`BlockPatchEnvelope` 传输链或服务端编译服务。

---

## 1. 十八项强制输入输出契约（第 20 节 #1 – #18）

| # | 契约维度 | Phase 02 必须满足的精确规范 |
| :-: | :--- | :--- |
| **1** | **输入流字节编码** | 必须直接接收原始 **UTF-8 字节流**（`Uint8Array` / `bytes`），实现 RFC 3629 增量解码；流中半截多字节尾字节暂扣并发 `IUI-I001`，非法字节/NUL 报 `IUI-E101`，字节 0 的 `EF BB BF` 记 `hasBom=true`。 |
| **2** | **输入分片语义** | 必须接受任意字节分片（含 0 字节心跳片、1 字节分片、跨 UTF-8 字符、跨 `:::js`/`<Tag`/`\r\n` 边界），且单帧仅扫描增量新增字节（**$O(\Delta n)$ 目标**，彻底消灭 Baseline A `scanner.ts` $\Theta(N^3/(B\cdot c))$ 与 Python $O(N^2)$ `"".join`）。 |
| **3** | **输入结束原因** | 显式支持 4 种流终结态：`STREAMING`、`EOF_NORMAL`、`EOF_TRUNCATED_TOKEN_LIMIT`、`EOF_ABORTED_NETWORK`，分别驱动预览、正常提交、截断恢复与断流恢复语义。 |
| **4** | **语言版本协商** | 编译会话初始化必须显式绑定 `protocolIdentifier = "iui-lang/1.0"` 与 `specVersion = "1.0.0"`（读自 [spec/language-version.json](spec/language-version.json)），并在输出元数据透传。 |
| **5** | **文档解析入口** | 提供持久化会话接口（如 `pushBytes(chunk)` + `finish(terminationReason)`），默认资源上限取自 `language-version.json`（`maxDocumentBytes=262144`, `maxJsxDepth=32`, `maxAstNodes=2000`, `maxTopLevelBlocks=64`）。 |
| **6** | **节点类型** | 输出 AST 节点严格服从 [spec/ast.schema.json](spec/ast.schema.json) 全部 14 类节点（`Document`, `Markdown`, `JavaScriptBlock`, `JSXElement`, `JSXFragment`, `Attribute`, `EventBinding`, `Expression`, `Text`, `StateDeclaration`, `DerivedDeclaration`, `ResourceReference`, `ErrorNode`, `PendingNode`），零 DOM/Vue/React 对象。 |
| **7** | **源码范围** | 所有节点与诊断的 `sourceSpan` 严格采用 UTF-8 半开字节区间 `[startByte, endByte)` 与 1-based `(line, scalarColumn)`，满足父包子和精确切片保真。 |
| **8** | **临时节点标记** | 流中自动闭合的 JSX 元素/片段置 `syntheticAutoClosed: true`；暂扣节点置 `synthetic: true`（`PendingNode`）；真实闭合到达时翻转 `syntheticAutoClosed: false` 且不改 `identity.nodeId`。 |
| **9** | **已提交边界** | 每帧维护 `commitBoundary = { committedByteOffset, committedNodeIds, pendingTailStartByte, pendingTailKind }`；已进入 `committedNodeIds` 的前缀块在后续合法分片中不得被重复全量重解析或重传源码。 |
| **10** | **尚未完成的输入尾部** | 明确区分 12 种 `pendingTailKind`（`UTF8_INCOMPLETE_SEQUENCE`、`DELIMITER_PREFIX`、`MARKDOWN_UNCLOSED_FENCE`、`MARKDOWN_INLINE`、`JS_UNCLOSED_BLOCK/STRING/TEMPLATE/COMMENT`、`JSX_UNCLOSED_OPEN_TAG/ATTR_STRING/EXPRESSION/ELEMENT`）。 |
| **11** | **局部错误恢复** | 单块语法/组件/安全/深度错误隔离为 `ErrorNode` 并保留前序与后续合法块（`documentStatus = "RECOVERABLE"`）；严禁把损坏代码泄漏到 Markdown。 |
| **12** | **多块识别规则** | 支持任意数量 Markdown、JS 块与 JSX 块无换行交错，按非空白 Markdown 与新默认 `:::js` 确定性切分隔离 `block:ui-N` 作用域。 |
| **13** | **JavaScript 完整性条件** | 只有完整闭合（遇外层 `:::` 或闭合 `}`）且通过全部 ESTree 语法、词法作用域、派生纯度/无环与安全白名单校验的 JS 块/表达式才可标记 `executionEligibility = "ELIGIBLE"`；未闭合 JS 永远 `DEFERRED_INCOMPLETE` / `BLOCKED_INVALID`；**服务端物理零执行模型 JS**。 |
| **14** | **资源声明识别时机** | 含 `resource(kind, params)` 的 `:::js` 块一经闭合校验通过，立即向 `resourcePrefetchPlan` 发射 `readyForPrefetch: true` 预取指令，不等后续 JSX 或流结束。 |
| **15** | **稳定身份来源** | 按 `IdentityInfo` 生成确定性层次 ID（`blockId`, `parentScopePath`, `localKey`, `componentType`, `nodeId`, `stateDeclarationId`），直接映射至 Phase 00 5 元组 `StateIdentity`。 |
| **16** | **状态声明生命周期** | 区分 `document` 级与 `block` 级状态槽；显式禁止重复初始化覆盖用户状态；验证 `state()` 初值可序列化、`derived()` 纯函数无环、`bind` 仅绑定可写 `state`。 |
| **17** | **任意分片等价不变量** | 对任意合法或非法文档，采用 `whole`、`single_byte`、`utf8_char`、`seeded_random` 与 `syntax_boundary_cut` 五种字节分片流式推入后的最终 AST、诊断、偏移与提交边界 **`MUST` 100% 逐字节一致**。 |
| **18** | **强制接入的一致性夹具** | Phase 02 CI 必须直接接入以下 Phase 01 冻结资产并全部 100% 通过：<br/>- [spec/language.ebnf](spec/language.ebnf) & [spec/ast.schema.json](spec/ast.schema.json) & [spec/component-registry.json](spec/component-registry.json) & [spec/diagnostic.schema.json](spec/diagnostic.schema.json)<br/>- [examples/complex-examples.json](examples/complex-examples.json)（12 组 × 5 分片）<br/>- [fixtures/conformance-corpus.json](fixtures/conformance-corpus.json)（126 样本 × 5 分片 + 30 流式前缀）<br/>- [fixtures/streaming-golden-prefixes.json](fixtures/streaming-golden-prefixes.json)（3 组 14 步）<br/>- R1/R2 专项回归套件：`run_exhaustive_prefix_tests.mjs`、`run_static_semantics_tests.mjs`、`run_reactive_provenance_tests.mjs`（26 场景）与 `run_mutation_tests.mjs`（45 变异）<br/>- 同时在 Phase 02 新增 `1KB / 4KB / 16KB / 64KB / 256KB` 真实 $O(\Delta n)$ 吞吐与内存复杂度门禁。 |

---

## 2. R2 静态来源分析与 Phase 03 运行时写屏障交接约束

Phase 02 服务端增量编译器在实现静态语义子阶段时，必须完整继承并不得弱化 R2 冻结的来源追踪与上下文权限契约（详见 [07-state-scope-and-events.md](07-state-scope-and-events.md) 与 [13-security-model.md](13-security-model.md)）：

1. **统一来源追踪与 `freshDepth` 代数**：必须追踪 `REACTIVE_HANDLE`（含多层别名与容器包裹）、`REACTIVE_VALUE_REF(freshDepth)`（区分 `0` 实时引用、`1` 单层浅拷贝与 `2` 显式对象映射克隆）、`PARAM_REF` 与词法遮蔽；不得退化为仅按变量名或仅检查直接 `.value` 写入。
2. **参数相关函数摘要与有限不动点**：必须支持单/多参数重命名、换序、跨块调用、返回可变引用、延迟闭包工厂以及递归环路有限步终止，并区分形参自身重赋值（合法）与写入实参指向对象（按实参来源裁决）。
3. **五类上下文统一权限**：同一辅助函数在 `PURE_DERIVED`/`PURE_RENDER`/`PURE_PROP` 拒绝响应式写入（`IUI-E305`，JSX 块局部隔离不丢弃前序健康 JS 块），在 `EVENT_HANDLER` 放行合法 `state` 写入，而 `derived`/`resource`（含 `resource.data`）写入在全部上下文拒绝（`IUI-E304`）。
4. **节点区域级执行资格与 Phase 03 写屏障协同**：前序已闭合健康控件与后续未闭合 JS 块必须按节点级独立标记 `executionEligibility`（禁止以整文档状态抹杀已就绪前序交互或放行未闭合尾部 JS）；对无法静态证明的动态引用/计算键保留 `RUNTIME_VALIDATION_REQUIRED` 契约，交由 Phase 03 QuickJS-NG WASM 运行时只读写屏障强制兜底。
