# 11 · 运行时动态属性校验、输出契约与诊断脱敏规范

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **关联架构文档**：[02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md)、[09-host-bridge-security.md](./09-host-bridge-security.md)、[18-phase-04-reconciler-contract.md](./18-phase-04-reconciler-contract.md)
- **核心源码**：[runtimePropValidator.ts](../../../../packages/intelligent-ui-runtime/src/validation/runtimePropValidator.ts)、[runtimeDiagnostics.ts](../../../../packages/intelligent-ui-runtime/src/diagnostics/runtimeDiagnostics.ts)、[runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)、[runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts)、[quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts)
- **事实与决策分层声明**：
  - `[OPENAI_PUBLIC_FACT]`：OpenAI 客户端运行时输出面向平台原生渲染器的安全结构化组件树，拒绝任意未受控 HTML/脚本直注。
  - `[ENGINEERING_INFERENCE]`：Phase 02 编译期的静态 AST 校验无法获知运行期动态表达式（如 `value={a / b}`、`options={items}`、动态拼接 URL）的真实取值；因此必须在运行期提交前再次验证类型、枚举、数值有限性、范围不变量、树深与节点规模，同时通过脱敏避免堆栈、本地路径与凭据泄露。
  - `[PROJECT_DECISION]`：由 `RuntimePropValidator` 消费 Phase 02 `runtimeValidations`，所有异常统一归一化为 `RuntimeDiagnostic`（错误码 `IUI-RT-ABI-001` 至 `IUI-RT-BOUNDARY-013`），并回映至 Phase 02 `SourceMapping`。

---

## 1. 动态属性校验链（`runtimePropValidator.ts`）

### 1.1 `validateDynamicPropRequirement()`：消费 Phase 02 `runtimeValidations`

[runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts) 在求值组件属性后，按 `${inst.nodeId}::${pb.propName}` 查表取出 `RuntimePropValidationRequirement`（支持单类型或联合类型 `expectedValueType` 数组），逐项匹配 `matchesSingleExpectedType()`：

| `expectedValueType` | 运行时校验规则 |
| :--- | :--- |
| `'number'` | `typeof val === 'number' && Number.isFinite(val)`（拒绝 `NaN`、`Infinity`、`-Infinity`） |
| `'string'` | `typeof val === 'string'` 且 `val.length <= limits.maxStringLength`（默认 `16384`） |
| `'boolean'` | `typeof val === 'boolean'` |
| `'enum'` | `typeof val === 'string'`；若 `req.enumValues` 非空则必须命中其中之一 |
| `'array'` | `Array.isArray(val)` 且 `val.length <= limits.maxArrayLength`（默认 `256`）且通过 `validateStructuredBoundaryValue()` |
| `'object'` | 非 `null` 非数组纯对象，且通过 `validateStructuredBoundaryValue()` |
| `'resource_handle'` | 必须为带 `{ __iuiResourceRef: true }` 标记的只读 `ResourceSlotView` |
| `'any_json'` / 其他 | 统一通过 `validateStructuredBoundaryValue()` |

### 1.2 `validateComponentEvaluatedProps()`：安全注入与数值范围不变量

无论是否存在显式 `runtimeValidations` 条目，每个 `'element'` 节点（静态指令节点与动态 JSX lowering 节点）均须经过以下校验：

1. **禁止原始 HTML 注入属性**（`FORBIDDEN_RAW_HTML_PROP_NAMES`）：
   - `innerHTML`、`outerHTML`、`dangerouslySetInnerHTML`、`v-html`、`srcdoc`
2. **禁止可执行 URL Scheme**（`URL_LIKE_PROP_NAMES`：`src`、`href`、`url`、`imageUrl`、`action`、`formAction`）：
   - 对字符串值执行 `trim().toLowerCase()` 后，拒绝以 `javascript:`、`vbscript:` 或 `data:text/html` 开头的 URI。
3. **跨属性数值范围不变量**：
   - `min` / `max`（若存在且非 `null`）必须为有限数值；
   - 当 `min` 与 `max` 均为数值时强制 `min <= max`；
   - `step`（若存在且非 `null`）必须为有限数值且严格 `> 0`。
4. **结构化 JSON 边界校验**：对每个属性调用 `validateStructuredBoundaryValue()`（深度 `<= 16`、数组 `<= 256`、字符串 `<= 16384`、对象键 `<= 128`、对象总数 `<= 2048`、禁原型污染键/循环引用/非有限数）。

> **实现精确边界**：当前 `runtimePropValidator.ts` 校验 `min <= max`、`step > 0` 与 `value` 的类型/有限性，但**不对 `value` 执行 `[min, max]` 静默钳制**（是否钳制或报越界交由 Phase 05 原子组件契约与后续规范决定）。

### 1.3 动态子树规模与 UI 树深度上限（`<= 18`）

- **动态子树节点总数上限**：`maxDynamicSubtreeNodes = 512`，在 QuickJS 沙箱内 `runtimeBridge.createElement()` 执行期间实时递增 `activeRenderCapture.nodeCount` 并拦截（`IUI-RT-VAL-005`）。
- **UI 树最大嵌套深度上限**：`maxUiDepth = DEFAULT_MAX_UI_DEPTH = 18`（`fragment` 节点不增加深度计数，仅 `element` 层级 `+1`）。在三处协同校验：
  1. QuickJS `createElement` / `createFragment` 内的 `measureVNodeMaxDepth()`；
  2. [runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts) `convertDynamicVNode()` 与 `evalInstructionNode()`；
  3. 候选树构建完成后的 `validateEvaluatedSubtree()`。

### 1.4 事务严格中止 vs 局部隔离策略

- **事件事务求值（`transactionalStrictAbortOnInvalid: true`）**：任何动态属性校验、范围校验或深度超限失败都会立即返回 `{ ok: false }`，驱动 `rollbackFailedEventTransaction()` 整体回滚至健康检查点，绝不提交半合法树。
- **补丁/资源流求值（`transactionalStrictAbortOnInvalid: false`）**：失败仅隔离故障属性或局部节点（`recoverability: 'recoverable_local'`、`recoveryAction: 'isolate_prop_or_subtree'` 或 `'isolate_expression_unit'`），若存在 `cachedPropValues` / `cachedRenderChildren` 历史健康缓存则优先沿用，否则生成 `nodeKind: 'error'`、`executionEligibility: 'BLOCKED_INVALID'` 的隔离占位节点。

---

## 2. 平台无关 `EvaluatedUiNode` 输出契约

定义于 [runtimeProtocol.ts](../../../../packages/intelligent-ui-runtime/src/protocol/runtimeProtocol.ts)，严格零 DOM 节点、零 Vue 实例、零 React 元素、零 QuickJS 句柄、零可执行函数闭包：

```ts
export interface EvaluatedUiNode {
  readonly nodeId: string;
  readonly parentScopePath: string;
  readonly blockId: string | null;
  readonly scopeId: string;
  readonly nodeKind: 'markdown' | 'element' | 'fragment' | 'text' | 'error' | 'pending';
  readonly componentType: string | null;
  readonly localKey: string | null;
  readonly textContent?: string;
  readonly props: Readonly<Record<string, JsonValue>>;
  readonly events: Readonly<Record<string, EvaluatedEventBindingRef>>;
  readonly children: readonly EvaluatedUiNode[];
  readonly syntheticAutoClosed: boolean;
  readonly completionStatus: CompletionStatus;
  readonly executionEligibility: ExecutionEligibility;
  readonly sourceSpan?: SourceSpan;
  readonly openingTagSpan?: SourceSpan;
  readonly isolatedDiagnostic?: RuntimeDiagnostic;
}
```

事件绑定仅输出纯描述性引用 `EvaluatedEventBindingRef`（`eventId`、`eventName`、`deliveryMode`、`ready`、`origin`），绝不导出函数引用；输出树经 `deepCloneAndFreezeJson()` 与 `Object.freeze()` 固化后经 structured clone 跨线程回传至宿主。

---

## 3. 结构化诊断、`SourceMapping` 回映与敏感信息脱敏

### 3.1 13 项结构化错误码台账（`runtimeDiagnostics.ts`）

> **源码注释差异说明**：`runtimeDiagnostics.ts` 文件顶部注释仍写作“12 mandatory runtime error categories”，实际代码已扩展为 **13 个**错误码（追加了 `IUI-RT-BOUNDARY-013`）。

| 错误码 | `RuntimeErrorCategory` | 典型触发场景 |
| :--- | :--- | :--- |
| `IUI-RT-ABI-001` | `ABI_INCOMPATIBLE` | 版本不匹配、ABI 参数/上下文违规、未知能力、禁用 `eval`/`Function` 触发 |
| `IUI-RT-FRAG-002` | `FRAGMENT_CONFLICT` | `codeHash` 校验失败或不可变片段冲突覆写 |
| `IUI-RT-DEP-003` | `DEPENDENCY_NOT_READY` | 依赖片段未就绪、派生循环依赖或未声明动态依赖读取 |
| `IUI-RT-EXEC-004` | `PROGRAM_EXECUTION_ERROR` | 一般运行期 JS 异常或非序列化值写入 |
| `IUI-RT-VAL-005` | `DYNAMIC_PROP_INVALID` | 类型/枚举/有限数/范围/深度/节点数/XSS prop/非法 URL scheme 校验失败 |
| `IUI-RT-BARRIER-006` | `READONLY_BARRIER_VIOLATION` | 纯上下文（`PURE_DERIVED`/`PURE_RENDER`/`PURE_PROP`）或嵌套代理尝试写状态/数组 mutator/`batch()` |
| `IUI-RT-TX-007` | `EVENT_TRANSACTION_FAILURE` | 事务外写状态、已撤销或未绑定事件触发 |
| `IUI-RT-CPU-008` | `CPU_TIMEOUT` | 单次执行超过 `150 ms`（或测试配置的 interrupt poll 上限） |
| `IUI-RT-MEM-009` | `MEMORY_LIMIT_EXCEEDED` | 超过 `16 MiB` QuickJS VM 堆配额或 WASM 线性内存切片上限 |
| `IUI-RT-STACK-010` | `STACK_LIMIT_EXCEEDED` | 超过 `SAFE_WASM_SHADOW_STACK_BYTES`（`256 KiB <= 512 KiB`）调用栈配额 |
| `IUI-RT-RES-011` | `RESOURCE_INVALID` | 资源身份不匹配、过期版本、未声明绑定或宿主资源失败状态 |
| `IUI-RT-WORKER-012` | `WORKER_LIFECYCLE_ERROR` | 会话已销毁拒绝、Worker 崩溃或外部 Watchdog 强杀重启 |
| `IUI-RT-BOUNDARY-013` | `BOUNDARY_VALIDATION_ERROR` | 跨界 JSON 结构违规、原型污染键、单消息或输出超 `512 KiB` |

`createRuntimeDiagnostic()` 仅写入适用的非空可选字段（无 `null`/`undefined` 噪声字段）。

### 3.2 `SourceMappingIndex` 与 `openingTagSpan` 保留

`SourceMappingIndex` 以 `${targetKind}::${targetId}` 建索引。当后续 `CONFIRM_CLOSE` 更新某节点的 `sourceSpan` 但未携带 `openingTagSpan` 时，`upsert()` 会自动继承保留既有的 `openingTagSpan`（防止闭合更新抹除起始标签定位信息）。检查点保存/恢复时通过 `exportAll()` 与 `loadAll()` 完整持久化。

### 3.3 敏感信息脱敏规则（`redactRuntimeDiagnosticMessage()`）

暴露到 `RuntimeDiagnostic.message` 前强制执行以下清洗：
1. 截断 `\r?\n\s+at\s+` 之后的内部多行 V8 / QuickJS 堆栈帧，仅保留首行标题错误；
2. 替换为 `[REDACTED_PATH]`：`file` URI 协议路径（三斜杠形式）、Windows 盘符绝对路径、Unix 宿主目录（`/Users/...`、`/home/...`、`/root/...`、`/var/...`、`/tmp/...`、`/etc/...`、`/opt/...`、`/mnt/...`）；
3. 替换为凭据占位符：`Bearer ...` -> `Bearer [REDACTED_TOKEN]`、`Cookie: ...` -> `Cookie: [REDACTED_COOKIE]`，以及 `authorization`、`api_key`/`apiKey`、`access_token`、`refresh_token`、`secret`、`password`/`passwd`、`session_id` 的值 -> `[REDACTED_CREDENTIAL]`；
4. 替换为 PII 占位符：11 位中国大陆手机号 -> `[REDACTED_PHONE]`，邮箱地址 -> `[REDACTED_EMAIL]`；
5. 压缩连续空白并截断至最长 `360` 字符（超长以 `...` 结尾）。
