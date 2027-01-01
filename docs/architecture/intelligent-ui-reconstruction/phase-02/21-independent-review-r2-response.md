# 21 · Phase 02 第二轮独立审查整改说明（`PHASE_02_R2_READY_FOR_INDEPENDENT_REVIEW`）

- **目标仓库与分支**：`ProfessorZJH/campus-shopping` · `feat/intelligent-ui-reconstruction-phase-02-incremental-compiler`（[PR #174](https://github.com/ProfessorZJH/campus-shopping/pull/174)，堆叠于已通过审查的 Phase 01 基线 `fe95887eeef174129641e46cd8d4a50bcbd5853c`）
- **第二轮独立审查基准提交**：`1452f32caf6a5e2a127629d622ebf750e1ed67dc`（`PHASE_02_R2_CHANGES_REQUESTED`）
- **前置基准故障复现归档**：[`r2-baseline-reproduction-1452f32c.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/r2-baseline-reproduction-1452f32c.json)
- **本轮新增机器可读证据**：
  1. [`program-manifest-parity-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/program-manifest-parity-report.json)
  2. [`source-mapping-determinism-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/source-mapping-determinism-report.json)
  3. [`resource-binding-delta-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/resource-binding-delta-report.json)
  4. [`runtime-abi-conformance-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/runtime-abi-conformance-report.json)
  5. [`manifest-semantic-mutation-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/manifest-semantic-mutation-report.json)

---

## 1. 基准复现与根因定位

在未修改任何编译器源码的 `1452f32caf6a5e2a127629d622ebf750e1ed67dc` 提交上，运行 [`reproduce_r2_baseline.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/reproduce_r2_baseline.mjs)，对冻结的 `12` 组 `complex-examples.json` 执行 `whole` / `single_byte` / `unicode_char` / `fixed_7B` / `fixed_31B` 五种分片（共 `60` 次编译），每帧强制经 `JSON.parse(JSON.stringify(envelope))` 反序列化后送入独立 `BlockPatchConsumer`，100% 复现外部独立审查结论：

| 检查项 | 整改前基准（`1452f32c`） | 整改后实测 |
| :--- | :---: | :---: |
| `60` 次 JSON 回放 `AST` 一致性（`exportAstSnapshot` vs `exportCanonicalAst`） | `60 / 60` | **`60 / 60`** |
| `60` 次 JSON 回放 `ProgramManifest` 全字段深度相等 | `10 / 60`（仅纯 Markdown `EX01`/`EX11`） | **`60 / 60`** |
| `sourceMappings` 长度与内容差异次数 | `50 / 60`（`EX02: 20/14` .. `EX12: 45/20`） | **`0 / 60`（`EX02: 20/20` .. `EX12: 45/45`）** |
| `resources`（`EX07` `targetComponentNodeIds`）差异次数 | `5 / 60`（服务端 `1` 项 vs 客户端 `[]`） | **`0 / 60`（全部收敛至 `CommerceIntentBar:2`）** |
| `<Button>确认</Button>` 整包 vs 两片切分 `component` `sourceSpan` | `[0, 23)` vs `[0, 8)` | **`sourceSpan: [0, 23)` + `openingTagSpan: [0, 8)` 完全一致** |
| `126` 条基础语料 × `5` 分片（`630` 次 JSON 回放）`ProgramManifest` 一致性 | 存在映射/资源元数据缺口 | **`630 / 630` 全绿（含跨分片确定性与悬挂引用检查）** |

### 为什么此前 AST 全绿但 `ProgramManifest` 不完整

`BlockPatchConsumer.exportCanonicalAst()` 仅消费 `BlockPatchEnvelope.operations`、`diagnosticsDelta` 与 `resourcePrefetchDelta` 重建语法树，这三路通道在 R1 已完整闭合；而 `BlockPatchConsumer.exportProgramManifest()` 完全从 `BlockPatchEnvelope.programDelta` 独立重建程序清单，不读取 AST 快照、也不共享服务端内存引用，此前存在三处增量同步缺口：

1. **表达式片段映射漏发（`P02-R2-01`）**：[`programGenerator.ts`](../../../../packages/intelligent-ui-compiler/src/codegen/programGenerator.ts) 中 `compileExpressionFragment` 将 `{ targetId: fragmentId, targetKind: "fragment", sourceSpan }` 写入了服务端私有表，但未随返回值并入 `upsertComponentNodeInstruction` 与 `compileChildRenderExpression` 的 `programDelta.sourceMappings`。
2. **后续组件资源绑定未下发（`P02-R2-02`）**：`:::js` 闭合时资源首先触发单次 `resourcePrefetchDelta`（此时 `targetComponentNodeIds` 为 `[]`）；当后续 JSX 组件（如 `EX07` 的 `<CommerceIntentBar proposalRef={snap} ... />`）到达时，服务端仅在内部 `this.resources` 追加了目标节点，未通过 `programDelta` 发送增量目标绑定操作，且 `ResourcePrefetchDeltaEntry` 缺少声明级 `sourceSpan`、`scopeId` 与 `name`。
3. **预览转正式闭合未增量刷新元素映射范围（`P02-R2-03`）**：当 `<Button>` 与 `确认</Button>` 分属两次 `pushBytes` 时，首片预览按开始标签区间 `[0, 8)` 发射了 `component` 映射；次片 `CONFIRM_CLOSE` 虽将 `ComponentInstruction.sourceSpan` 更新为 `[0, 23)`，但 `upsertComponentNodeInstruction` 仅在 `isFirstSeen` 时写入 `SourceMapping`，导致映射停留在 `[0, 8)`。

---

## 2. 四项核心整改设计

### 2.1 `P02-R2-01` & `P02-R2-03`：按键增量更新源码映射与跨分片确定性

- **双区间语义分离**：在 [`types/program.ts`](../../../../packages/intelligent-ui-compiler/src/types/program.ts) 与 [`program-manifest.schema.json`](../../../../packages/intelligent-ui-compiler/schemas/program-manifest.schema.json) 中为 `component` 类 `SourceMapping` 明确区分 `openingTagSpan`（如 `[0, 8)`）与完整元素 `sourceSpan`（闭合后 `[0, 23)`）。
- **有界增量 `upsertSourceMapping`**：服务端与消费者统一以 `${targetKind}::${targetId}` 为稳定键维护映射表。仅当映射首次创建或区间实际变化（如 `PREVIEWABLE` 容器收到真实结束标签 `CONFIRM_CLOSE`）时才向当帧 `programDelta.sourceMappings` 发射该条更新；`finish('EOF_NORMAL')` 与后续无关文本分片**绝不重发未变更映射**。
- **全类别覆盖与失效清理**：完整覆盖 `scope_logic`、`prop_expression`、`render_expression`、`event_handler` 四类程序片段及 `state`、`derived`、`resource`、`component`、`event`、`fragment` 六类映射目标；收到 `retireFragmentIds` 或 `REMOVE_EPHEMERAL` 时同步移除对应条目，零悬挂映射。
- **规范化源码序导出**：服务端与消费者在导出快照时统一按 `(sourceSpan.startByte, sourceSpan.endByte, id)` 规范化扁平描述符表（保留 `ComponentInstruction.childNodeIds` 真实子节点树序），并对 `STREAMING` 未闭合活跃容器投影当前 `documentSpan.endByte`，确保任意分片粒度（整包、单字节、Unicode 字符、`7B`、`31B`、随机与语法边界切分）产出的 `ProgramManifest` 语义与结构 100% 确定一致。

### 2.2 `P02-R2-02`：单次提前预取与增量资源目标绑定解耦

严格分离三阶段职责（详见 [`types/patch.ts`](../../../../packages/intelligent-ui-compiler/src/types/patch.ts)、[`block-patch-envelope.schema.json`](../../../../packages/intelligent-ui-compiler/schemas/block-patch-envelope.schema.json)、[`blockPatchConsumer.ts`](../../../../packages/intelligent-ui-compiler/src/consumer/blockPatchConsumer.ts)）：

1. **资源首次声明与单次提前预取**：`:::js` 块闭合通过静态校验时，立即通过 `resourcePrefetchDelta`（补齐 `scopeId`、`name`、`sourceSpan`）发出唯一一次预取意图。
2. **后续组件增量绑定 / 解绑**：新增 `programDelta.resourceBindings`（`BIND_RESOURCE_TARGET` / `UNBIND_RESOURCE_TARGET`）。后续组件通过 `resource_bind` 属性或只读属性表达式引用资源时，仅发送局部绑定增量，**绝不重复触发 `resourcePrefetchDelta`，也绝不重发全量 `resources`**；无资源绑定变动的信封省略该字段（零额外字节开销）。
3. **幂等与版本身份校验**：消费者对重复绑定保持幂等去重；组件因局部错误隔离时自动解绑/排除；若 `resourceId` 未声明或 `declarationId` / `messageId` / `scopeId` / `resourceRevision` 不一致，消费者立即确定性抛出 `PATCH_UNKNOWN_RESOURCE_BINDING` 或 `PATCH_RESOURCE_VERSION_OR_IDENTITY_MISMATCH`。

### 2.3 `P02-R2-04`：权威 Runtime ABI 冻结与非执行型 ESTree 词法绑定校验器

- **单一版本化权威源**：新增 [`schemas/runtime-abi.json`](../../../../packages/intelligent-ui-compiler/schemas/runtime-abi.json)（`abiVersion: "iui-runtime-abi/1.0"`）与 [`schemas/runtime-abi.schema.json`](../../../../packages/intelligent-ui-compiler/schemas/runtime-abi.schema.json)，完整定义三参包装器 `(0: runtime_bridge, 1: doc_scope, 2: block_scope)` 及 `ensureStateSlot`、`defineDerivedSlot`、`bindResourceSlot`、`withReadOnlyBarrier`、`createEventTransaction`、`createElement`、`createFragment`、`batch`、`catalog`（含只读 `get`/`list`/`items`）、`doc_scope.symbols`、`block_scope.symbols`、`block_scope.exportSymbols` 共 `15` 项接口的 13 维契约。
- **消除全部文档漂移**：同步更新 [`17-phase-03-runtime-contract.md`](17-phase-03-runtime-contract.md)、[`07-program-generation.md`](07-program-generation.md)、[`06-static-semantics-and-dependencies.md`](06-static-semantics-and-dependencies.md)、[`08-block-patch-envelope.md`](08-block-patch-envelope.md)、[`10-resource-prefetch-plan.md`](10-resource-prefetch-plan.md) 并重新生成全部 8 份 [`handover-samples/*.json`](handover-samples/01-simple-counter.json)，清除旧版 `__scope.defineState`、`__scope.defineResource` 与 `DYNAMIC_REQUIRES_RUNTIME`。
- **非执行型 ESTree 词法作用域校验器**：实现 [`src/abi/runtimeAbiVerifier.ts`](../../../../packages/intelligent-ui-compiler/src/abi/runtimeAbiVerifier.ts)，基于 `acorn` ES2022 AST 与词法作用域栈追踪包装函数形参和解构绑定（不依赖搜索字符串 `"__rt"`），天然兼容符号卫生重命名（如 `__rt$iui0`）与内部局部参数遮蔽（如 `function helper(__rt, __scope)`），并拦截未知接口、参数数量错误、动态计算属性访问、未绑定方法逃逸与桥接对象裸露逃逸。

---

## 3. 16 类语义与 ABI 变异反证及性能保真结果

### 3.1 16 类语义与 ABI 变异反证（`16 / 16` 真实语义击杀，`0` 依赖哈希摘要报错）

所有基于补丁流的变异均重新计算合法 `envelopeHash`（代码变异同步重算 `codeHash`），确保 `BlockPatchConsumer` 不会因通用 `PATCH_INTEGRITY_HASH_MISMATCH` 提前短路，全部由对应的语义完整性或 ABI 校验器精确捕获（详见 [`manifest-semantic-mutation-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/manifest-semantic-mutation-report.json)）：

| 编号 | 变异内容 | 捕获层级与精确错误码 | 结果 |
| :---: | :--- | :--- | :---: |
| `MUT-R2-01` | 删除表达式 `fragment` 的 `SourceMapping` | `MISSING_FRAGMENT_SOURCE_MAPPING` | **KILLED** |
| `MUT-R2-02` | 删除事件函数的 `SourceMapping` | `MISSING_EVENT_SOURCE_MAPPING` | **KILLED** |
| `MUT-R2-03` | 修改源码映射 `endByte` | `SPAN_MISMATCH_WITH_TARGET_DESCRIPTOR` | **KILLED** |
| `MUT-R2-04` | 修改程序片段所在 Block 的身份 | `UNKNOWN_FRAGMENT_SCOPE_OR_BLOCK` | **KILLED** |
| `MUT-R2-05` | 删除 `resourceBindings` 目标绑定 | `MISSING_RESOURCE_TARGET_BACKLINK` | **KILLED** |
| `MUT-R2-06` | 指向错误的资源目标组件 | `SPURIOUS_OR_MISMATCHED_RESOURCE_TARGET` | **KILLED** |
| `MUT-R2-07` | 重复添加同一资源目标节点 ID | `DUPLICATE_RESOURCE_TARGET_NODE_ID` | **KILLED** |
| `MUT-R2-08` | 资源绑定错误地触发重复预取 | `PATCH_DUPLICATE_RESOURCE_PREFETCH` | **KILLED** |
| `MUT-R2-09` | 删除一个状态声明描述符 | `DANGLING_STATE_DECLARATION_REFERENCE` | **KILLED** |
| `MUT-R2-10` | 删除必要程序依赖（`derived -> reads_state`） | `MISSING_REQUIRED_PROGRAM_DEPENDENCY` | **KILLED** |
| `MUT-R2-11` | 删除一个事件描述符 | `DANGLING_COMPONENT_EVENT_DESCRIPTOR` | **KILLED** |
| `MUT-R2-12` | 篡改动态属性运行时验证要求 | `MISSING_OR_MISMATCHED_RUNTIME_PROP_VALIDATION` | **KILLED** |
| `MUT-R2-13` | 临时节点真实闭合后不更新最终映射 | `STALE_PREVIEW_COMPONENT_SOURCE_MAPPING` | **KILLED** |
| `MUT-R2-14` | 修改运行时 ABI 函数名称（`ensureStateSlot -> defineState`） | `ABI_UNKNOWN_INTERFACE` | **KILLED** |
| `MUT-R2-15` | 修改运行时 ABI 参数数量（3 参改 2 参） | `ABI_ARITY_MISMATCH` | **KILLED** |
| `MUT-R2-16` | 删除程序片段但保留事件与属性的悬挂引用 | `DANGLING_PROGRAM_FRAGMENT_REFERENCE` | **KILLED** |

### 3.2 R1 性能与传输量保真核查

- **标准 `256KiB` 大 `<Stack>` 主性能门禁**（`1KiB` 分片，10 预热 + 35 测量）：**`p50 = 36.8164 ms < 60.0 ms`**（`p95 = 41.5365 ms`，`p99 = 45.2467 ms`，见 [`performance-r1-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r1-report.json)），保持充裕余量且无退化。
- **`256KiB` 单连续长 `<Text>` 热路径物化**：`sliceTextRequestedBytes = 262,143 B`（`1.0000x`），`textMaterializationBytes = 524,259 B`（**`1.9999x <= 4.0x`**），`frontierCandidateTextBytes = 0 B`，扫描拟合指数 `1.0000`（见 [`long-text-materialization-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/long-text-materialization-report.json)），与 R1 完全一致。
- **补丁字节增量透明审计**（见 [`patch-byte-breakdown-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/patch-byte-breakdown-report.json)）：
  - `256KiB` 单连续长 `<Text>` 核心补丁 JSON 为 `945,108 B`（`3.61x`），`repeatedHistoricalBusinessDataBytes = 0 B`，`repeatedHistoricalSourceCodeBytes = 0 B`。
  - `256KiB` 350-Card 高密度组件负载核心补丁 JSON 由 R1 的 `3,231,962 B` 变为 `3,636,788 B`（`+404,826 B`），新增字节全部来自 `701` 个 JSX 元素的 `openingTagSpan` 坐标字段、预览容器真实闭合时的单次 `SourceMapping` 终态区间更新以及流中 `Text` 子节点的单次 `ComponentInstruction` 登记；无资源绑定帧不携带 `resourceBindings` 字段（`0 B` 额外开销），终结帧仅 `1,849 B` 且历史节点/历史源码/历史程序重传仍严格为 **`0 B`**。

---

## 4. 一键复现命令

```powershell
npm --prefix packages/intelligent-ui-compiler test
python -X utf8 scripts/intelligent-ui-reconstruction/phase-02/verify_all.py
python -X utf8 scripts/verify-release.py
```
