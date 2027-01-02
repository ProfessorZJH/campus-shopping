# 04 · 通用 Reconciliation 协调算法设计

## 1. 算法契约（Section 19 规范）`[PROJECT_DECISION]`

- **入口函数**：`reconcileEvaluationOutput(ctx: ReconcileExecutionContext, output: SafeRuntimeEvaluationOutput): UiPatchBatch`（见 [`reconcileTree.ts`](../../../../packages/intelligent-ui-reconciler/src/algorithm/reconcileTree.ts)）。
- **输入**：
  - 当前会话上下文 `ctx`（`Map<ScopedNodeId, NodeEntry>` 索引 `ReconcilerNodeIndex`、四层状态仲裁器 `InteractionStateArbiter`、会话五元组 `StateIdentity`、`sessionEpoch`、`workerGeneration`、当前 `patchRevision` 与安全配额）。
  - Phase 03 运行时求值输出 `SafeRuntimeEvaluationOutput`（`contractVersion: "iui-runtime-output/1.0"`）。
- **输出**：平台无关、可确定性 JSON 序列化的 `UiPatchBatch`（`protocolVersion: "iui-ui-patch/1.0"`），携带因果头部、有序原子操作序列 `operations`、结构化诊断 `diagnostics`、`CommerceDraftIntentRecord[]` 与细粒度步骤指标 `ReconcileStepMetrics`。
- **时间与空间复杂度**：
  - **节点索引查找**：平均 $O(1)$（基于 `Map<ScopedNodeId, NodeEntry>` 哈希表，绝无逐节点全树回溯查找父节点）。
  - **全树协调成本（诚实披露）**：当输入 `SafeRuntimeEvaluationOutput.evaluatedNodes` 为全新反序列化树引用时，必须线性读取整棵输入树以校验变化，读取与属性比对成本为 $O(N_{\text{visited}} \cdot \bar{p}) + \sum_{u} O(k_u \log k_u)$（其中 $N_{\text{visited}}$ 为实际访问节点数，$\bar{p}$ 为单节点平均属性数，$k_u$ 为发生乱序的父节点下保留的中间窗口兄弟数）；当运行时复用了未变化不可变子树对象引用（`latestRawRefs.get(scopedId) === cand.rawNode`）且该子树无待回滚属性重同步时，该子树在 $O(1)$ 时间内直接整棵跳过（计入 `metrics.subtreesSkippedByRef`）。**绝不将 $O(1)$ 索引查找夸大虚报为任意完整输入树下的 $O(1)$ 全树更新。**
  - **辅助空间**：$O(N_{\text{active}} + |\text{operations}|)$。
- **核心不变量**：
  1. **幂等零噪音**：相同输入树与相同版本连续协调产出 `operations.length === 0`（`isNoOp === true`）。
  2. **局部最小变更**：仅文本变化只产出 `UPDATE_TEXT`；单属性增改/删除只产出目标节点的 `UPDATE_PROPS` / `REMOVE_PROPS`；仅事件句柄重绑或就绪态变化只产出 `UPDATE_EVENTS` / `REMOVE_EVENTS`；流式未闭合节点转为正式闭合只产出 `TRANSITION_COMPLETION`（零卸载、零重挂）。
  3. **实例连续与彻底清理**：保留且类型兼容的节点保持同一 `RendererInstanceId` 与 `mountedGeneration`；被删除或被不兼容类型替换的子树递归清理 `entries`、`latestRawRefs`、二级映射、事件绑定（转入 `revokedEvents` 代际墓碑）及 Tier C/D 交互记录，新挂载实例分配严格递增的新 `mountedGeneration`。
  4. **彻底独立于粗粒度 `changedNodeIds`**：无论 `changedNodeIds` 遗漏、冗余、乱序或完全为空 `[]`，协调输出均与精确树差异 100% 一致。
- **失败条件与恢复方式**：
  - `contractVersion` 不匹配、跨会话/跨五元组 `StateIdentity` 混入或 `runtimeRevision < causalWatermark`（过期流式快照）：整批安全拒绝并返回 `IUI-RC-CONTRACT-004` / `IUI-RC-STALE-006`，不污染现有 `ReconcilerNodeIndex`。
  - 局部节点 Key 非法、超 `maxUiDepth`（默认 `18`）、超 `maxNodesPerTree` 或命中禁用组件 `HtmlSandbox`：仅将该违规子树降级为局部无事件 `error` 占位节点，其余健康兄弟子树正常协调与交互。

---

## 2. 13 类语义操作全景表 `[PROJECT_DECISION]`

| 需求语义分类 | `iui-ui-patch/1.0` 具体编码 | 精确行为语义 |
| :--- | :--- | :--- |
| **Mount** | `MOUNT_NODE` | 首次在空根节点槽位 `rootIndex` 挂载完整序列化子树快照 |
| **Insert** | `INSERT_NODE` | 在已有父容器 `parentScopedNodeId` 的目标索引及右侧稳定锚点 `anchorScopedNodeId` 前插入新子树 |
| **Remove** | `REMOVE_NODE` | 从父容器移除子树，并附带全部递归销毁的 `disposedRendererInstanceIds` 与吊销的 `revokedEventIds` |
| **Move** | `MOVE_NODE` | 在同一父容器内将已挂载实例移至 `anchorScopedNodeId` 之前，100% 保持原 `RendererInstanceId`、DOM 引用与焦点状态 |
| **Replace** | `REPLACE_NODE` | 同槽位/同 Key 但 `nodeKind` 或 `componentType` 不兼容时，原子销毁旧子树并挂载新 `RendererInstanceId` 子树 |
| **UpdateProps** | `UPDATE_PROPS` | 仅更新发生变化或回滚强制重同步的属性键值，附带 `interactionHints`（焦点、选区、IME、拖拽保护提示） |
| **RemoveProps** | `REMOVE_PROPS` | 显式删除上一版本存在但新版本已移除的属性名列表 |
| **UpdateText** | `UPDATE_TEXT` | 原位更新文本节点、Markdown 块或内联文本内容，不重建父组件 |
| **UpdateEvents** | `UPDATE_EVENTS` | 新增、替换或就绪态翻转事件绑定，绑定当前 `mountedGeneration` |
| **RemoveEvents** | `REMOVE_EVENTS` | 移除已解绑事件名并将旧 `eventId` 记入代际吊销墓碑 |
| **ReorderChildren** | `REORDER_CHILDREN` | 在发生兄弟移动的父容器末尾附带权威 `nextChildOrder`、`retainedCount`、`lisLength` 与 `moveCount` 校验摘要 |
| **Streaming Completion** | `TRANSITION_COMPLETION` | 流式 `AUTO_CLOSED_SYNTHETIC` / `PARTIAL` 原位晋升为 `COMMITTED`（零重挂载） |
| **Dispose / No-op** | `DISPOSE_TREE` / 空 `operations: []` | 会话销毁时一次性释放整棵逻辑树；无变化时产出 0 操作空批次（`isNoOp: true`） |

---

## 3. 对粗粒度 `changedNodeIds` 的 9 类对抗验证

在 [`lisAndReconciliation.test.ts`](../../../../packages/intelligent-ui-reconciler/tests/lisAndReconciliation.test.ts) 中，我们针对 `changedNodeIds` 构造了全部 9 类恶劣输入并逐一验证输出一致性：
1. 提示遗漏（实际属性与文本已改但 `changedNodeIds` 漏报目标 ID）；
2. 提示冗余（`changedNodeIds` 塞满不存在或未变化的节点 ID，验证仍为 `0` 无意义操作）；
3. 提示乱序（子节点在前、祖先在后随机打乱）；
4. 提示为空 `[]` 但树结构已新增/删除子树；
5. 仅子节点顺序变化且 `changedNodeIds: []`；
6. 仅事件绑定 `eventId` / `ready` 变化且 `changedNodeIds: []`；
7. 节点删除且 `changedNodeIds: []`；
8. 动态文本及 Fragment 内部插删更新；
9. 流式节点从 `syntheticAutoClosed: true` 转为 `COMMITTED`。
