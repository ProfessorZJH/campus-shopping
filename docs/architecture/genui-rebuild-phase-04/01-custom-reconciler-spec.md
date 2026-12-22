# GenUI Ω Rebuild · Phase 04 状态管理与自定义协调引擎设计规范

> **分支**：`codex/genui-rebuild-phase-04`（堆叠自 PR `#148` 提交 `0af20cf3`）  
> **日期**：2026-12-22  
> **最高优先级公开架构依据**：[OpenAI — How we built Intelligent UI](https://openai.com/index/how-we-built-intelligent-ui/)

---

## 1. 公开架构一致性与归属声明

| 架构理念 | 本阶段工程实现 | 归属说明 |
|---|---|---|
| 模型程序输出与平台原生渲染解耦 | QuickJS-NG WASM 输出声明式 `VNode` / `PatchOp`，Vue 3 仅负责原生 DOM 更新 | 对齐公开文章原则 |
| 离散操作顺序与输入安全 | `MessageCausalQueue` 与 `SandboxWorkerClient` 双层离散事件因果屏障（修复 P0-01） | **本项目工程实现，非官方源码** |
| 增量树协调与稳定实体身份 | `diffTrees` 两阶段差异、`applyPatches` 写时复制原子应用、`HostReconciler` 协议状态机、`__key` 显式键 + AST 路径组合 | **本项目工程实现，非官方源码** |
| 精简线传输协议 | `RenderPatchEnvelope`（增量 `kind: 'patch'` 不再携带完整 `tree`；基线/恢复/缺口自动回退 `kind: 'snapshot'`） | **本项目工程实现，非官方源码** |
| 既有安全边界不变 | 保持 `PROTOCOL_LIMITS.maxNodes = 512`、`maxWireBytes = 256 KB`、`maxEventsPerMessage = 128`、零 Babel 与默认拒绝能力 | 对齐前置阶段契约 |

> 本文档中所有 TypeScript 类型名、协议信封字段、`MessageCausalQueue`、`HostReconciler` 与 `RenderPatchEnvelope` 均为本仓库独立工程设计，**不宣称为 OpenAI 内部实现或官方源码**。

---

## 2. P0-01 跨离散事件输入合并根因与修复

### 复现路径（基线 `0af20cf3`）
快速触发 `滑块=180 → 点击确认 → 滑块=420`：
1. **`GenUiHost.vue` 层**：`queuedContinuousMap` 仅按 `${nodeId}:${eventName}` 索引，离散点击未封口连续输入队列，导致 `420` 原地覆盖尚未执行的 `180`。
2. **`scheduler.ts` 层**：`enqueue()` 在整条 `slot.queue` 中跨过离散点击查找同一 `coalesceKey`，原地篡改 `replaced.payload` 并重置 `enqueuedAt`（导致排序漂移）。

### 双层因果屏障修复
- **`genui/runtime/eventQueue.ts`（`MessageCausalQueue`）**：
  - 所有操作按消息级 FIFO 串行执行。
  - 连续输入仅允许合并**紧邻队尾、尚未开始、尚未封口且 `(coalesceKey, originVersion)` 完全相同**的同类连续输入。
  - 任何离散动作（`Button:onClick`、`BarChart:onSelect`）、不同控件或 `ProgramUpdate` 立即封口当前连续尾段（硬因果屏障）。
- **`genui/runtime/scheduler.ts`**：
  - 为每个 `QueuedTask` 分配不可变单调整型 `orderSeq`，队列按 `(priority, orderSeq)` 排序（不再依赖浮点时钟或篡改入队时间）。
  - 连续输入与 `loadProgram` 合并均**仅回溯同一 `StateIdentity` 的最后一条待执行任务**，绝不跨越任何离散事件或控制任务。

---

## 3. 自定义协调器与增量渲染协议

### 3.1 六种标准补丁与两阶段因果顺序（`genui/protocol/reconciler.ts`）
支持并验证：`REPLACE_ROOT`、`UPDATE_PROPS`、`REPLACE_NODE`、`INSERT_CHILD`、`REMOVE_CHILD`、`REORDER_CHILDREN`。

修复了既有 `diffTrees` 在 `REPLACE_NODE + INSERT_CHILD + REORDER_CHILDREN` 并存时的索引错位缺陷，并改为两阶段输出：
- **Pass 1**：所有 `REMOVE_CHILD`（支持跨父节点重挂载与安全移除）。
- **Pass 2**：`UPDATE_PROPS`（显式覆盖 `props` 与 `events`，支持属性/事件删除）、`REPLACE_NODE`（使用移除后精确游标索引）、`INSERT_CHILD`、`REORDER_CHILDREN`。
- **重复 ID 安全回退**：检测到重复 `node.id` 时安全回退 `REPLACE_ROOT`，确保语义等价性。

### 3.2 原子写时复制（Copy-on-Write）与结构共享
- `applyPatches(baseTree, patches)` 绝不修改 `baseTree`；仅克隆被修改节点到根的路径，未受影响兄弟节点严格保持 `prev === next` 对象引用。
- 配合 `GenUiHost.vue` 的 `shallowRef<VNode | null>`（替代深层响应式 Proxy），Vue 3 原生跳过无关子树重渲染。
- 任意算子非法（未知算子、缺失父/目标节点、越界索引、重复兄弟 ID、非精确排列、禁用属性、树校验失败或后置哈希不匹配）时整体原子拒绝，保留最后有效树。

### 3.3 `HostReconciler` 协议状态机与已删除节点拦截
- 严格校验 5 字段 `StateIdentity`（`tenantId` / `conversationId` / `messageId` / `instanceId` / `stateNamespace`）。
- 强制 `renderSequence` 单调递增；Worker 崩溃恢复与休眠唤醒通过 `minRenderSequence` 延续基线序号，避免回退。
- 重复补丁（同 `renderSequence` + 同 `treeHash`）幂等返回 `idempotent_noop`；冲突返回 `SEQUENCE_CONTENT_CONFLICT`；回退返回 `SEQUENCE_REGRESSION`。
- 缺失补丁（`baseRenderSequence !== active`）或基线哈希不匹配时标记 `requiresSnapshot: true`，宿主自动调用 `requestSnapshot()` 重建基线。
- 节点移除时立即将其旧 `eventId` 移入有界 `revokedEventIds`，在宿主 `handleDispatch` 入口与 QuickJS 沙箱双重拦截。

### 3.4 稳定组件身份与 UX 连续性
- **`quickjsSandbox.ts` `__key` 修复**：真实浏览器测试暴露出 `<Row key={fid}>` 内多个同类型子控件共用 `fid` 导致 `node.id` 和 `eventId` 碰撞（`Ping fieldB` 覆盖 `Delete fieldB`）。现将显式/继承键组合 AST `fallbackPath`（`key@path`，并对极少数同路径冲突追加 `#seq`），同时保持无显式键静态节点的既有 `blk-N:Comp:path` 格式不变，实现零服务端编译器改动。
- **`IuiInput.vue`**：增加 `compositionstart` / `compositionend` 中文输入法保护、本地草稿缓冲及失配旧回显过滤，保护焦点、光标位置与文本选区。
- **`IuiSlider.vue`**：拖拽期间忽略旧回显避免滑块回弹，同时坚持每次 `input` 立即派发以遵守 P0-01 因果顺序。
