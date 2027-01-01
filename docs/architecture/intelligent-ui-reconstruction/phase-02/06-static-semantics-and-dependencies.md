# 06 · 增量静态语义分析与 Phase 01 R1/R2 能力完整继承

源码实现：[`src/semantics/incrementalAnalyzer.ts`](../../../../packages/intelligent-ui-compiler/src/semantics/incrementalAnalyzer.ts)、[`src/semantics/provenance.ts`](../../../../packages/intelligent-ui-compiler/src/semantics/provenance.ts)、[`src/semantics/callGraph.ts`](../../../../packages/intelligent-ui-compiler/src/semantics/callGraph.ts)、[`src/semantics/propTypeChecker.ts`](../../../../packages/intelligent-ui-compiler/src/semantics/propTypeChecker.ts)。

## 1. 18 项继承语义能力与五类执行上下文

编译器零删减继承 Phase 01 R1/R2 全部静态语义与安全边界，保留五类求值上下文（`INITIALIZATION`、`PURE_DERIVED`、`PURE_RENDER`、`PURE_PROP`、`EVENT_HANDLER`）：

1. **双层作用域名称解析**（`scope="document"` 文档共享作用域 + `block:ui-N` 块级隔离作用域 + 函数/箭头参数/块级局部变量词法遮蔽，未声明标识符报 `IUI-E301`）。
2. **`state(init)` 初始化与位置规则**（仅允许 `:::js` 顶层 `const x = state(...)`；拒绝函数/条件/循环内调用与未初始化调用 `IUI-E302`/`IUI-E308`；校验可序列化初始值）。
3. **`const` 绑定与只读句柄重赋值拒绝**（`const` 变量重赋值、`derived.value = ...` 写入、`resource.data = ...` 写入报 `IUI-E303`/`IUI-E304`）。
4. **`derived(() => ...)` 纯度校验**（禁止直接或间接修改 `state.value`、变更外部对象/数组、调用非纯内置如 `Math.random`/`Date.now`，违例报 `IUI-E305`）。
5. **派生依赖有向图无环校验**（Tarjan/DFS 环路检测 `a -> b -> a`，报 `IUI-E306`）。
6. **函数调用图与跨块函数调用**（支持 `scope="document"` 已提交辅助函数被后续 `:::js` 块和 JSX 事件/渲染表达式调用，传递闭包依赖与副作用摘要）。
7. **间接副作用传播与参数敏感副作用摘要（R2 核心继承）**：记录每个自定义函数对第 `i` 个参数的写入路径（如 `function bump(h) { h.value++; }` 标记 `paramWritesValueHandle[0] = true`；`function pushRow(arr) { arr.push(1); }` 标记 `paramMutatesContainer[0] = true`）。当 `PURE_DERIVED` / `PURE_RENDER` / `PURE_PROP` 调用该函数时，仅当传入实参具有响应式句柄来源或非新鲜外部容器来源时精确报 `IUI-E305`，而对函数内新鲜局部副本（`[...items].sort(...)`）零误报。
8. **响应式状态句柄别名与对象解构/浅拷贝来源追踪（`freshDepth`）**：追踪 `const alias = count; alias.value++`、`const box = { h: count }; box.h.value++`、浅拷贝 `{ ...obj }`（`freshDepth = 1`，顶层属性新鲜但嵌套响应式句柄仍受保护）以及词法遮蔽。
9. **组件契约、属性静态类型、`RUNTIME_VALIDATION_REQUIRED` 复验声明与事件签名校验**（未知组件 `IUI-E203`、非法属性类型/缺失必填属性 `IUI-E204`、非法事件名/非函数处理器 `IUI-E205`、子元素策略与具名插槽校验 `IUI-E206`、同父容器重复字面量 `key` 拒绝 `IUI-E207`）。
10. **资源白名单与安全沙箱红线**（仅允许 4 类冻结 `ResourceKind` 且静态可分析参数对象 `IUI-E309`；禁止 `eval`/`Function`/`import`/`fetch`/`XMLHttpRequest`/`WebSocket`/`window`/`document`/`globalThis`/`process`/`__proto__`/`constructor.prototype` 等逃逸原语 `IUI-E401`..`IUI-E406`；禁止业务权威关键属性伪造与外网裸 URL 注入）。

## 2. 增量分析边界、失效范围与提交时机

- **分析触发时机**：仅当单个 `:::js ... :::` 块完整闭合，或单个 JSX `{...}` 属性/子表达式/事件处理器花括号完整闭合时，才对该**有界语法单元**执行一次 `acorn` 解析与静态语义校验（记录于 `unitCloseAnalysisCount` 与 `unitCloseAnalysisBytes`）。
- **输入与依赖范围**：闭合单元仅查询当前活跃块符号表 `BlockScopeRecord.symbols` 与文档级共享符号表 `documentSymbols`（哈希表 `O(1)` 查找），不重扫前序已闭合块的源码或 AST。
- **局部隔离与提交准入**：若某 `:::js` 块存在任何语义/安全错误（如 `IUI-E305` 或 `IUI-E401`），该块标记为 `BLOCKED_INVALID`，其内部未通过校验的符号与资源预取声明被整块撤销隔离，**绝不进入 `ProgramManifest` 可交付程序区**；前序已通过校验并提交的健康块不受波及。

## 3. 回归验证证据

- `51 / 51` 静态语义专项测试 + `17 / 17` EBNF 语法矩阵组通过。
- `47 / 47` Phase 01 R2 响应式状态来源、句柄别名、`freshDepth` 与参数副作用专项测试 100% 通过（[`differential-and-conformance-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/differential-and-conformance-report.json)）。
