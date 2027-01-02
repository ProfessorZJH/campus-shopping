# 07 · 独立 Reference Patch Consumer 与离线确定性回放器

## 1. 架构独立性约束 `[PROJECT_DECISION]`

为彻底杜绝“用生产 Reconciler 自己的输出验证自己”的自证陷阱，[`ReferencePatchConsumer`](../../../../packages/intelligent-ui-reconciler/src/protocol/referencePatchConsumer.ts) 与 [`UiPatchReplayer`](../../../../packages/intelligent-ui-reconciler/src/protocol/uiPatchReplayer.ts) 严格遵守以下隔离准则：

1. **零调用生产协调算法**：`ReferencePatchConsumer` 不导入、不调用 `reconcileEvaluationOutput`、`ReconcilerNodeIndex`、`InteractionStateArbiter` 或 `computeLongestIncreasingSubsequence`。
2. **仅依据 `UiPatchBatch` JSON 指令独立维护目标树**：消费者完全根据接收到的 `MOUNT_NODE`、`INSERT_NODE`、`REMOVE_NODE`、`MOVE_NODE`、`REPLACE_NODE`、`UPDATE_PROPS`、`REMOVE_PROPS`、`UPDATE_TEXT`、`UPDATE_EVENTS`、`REMOVE_EVENTS`、`REORDER_CHILDREN`、`TRANSITION_COMPLETION`、`DISPOSE_TREE` 与 `FULL_SNAPSHOT_RECOVERY` 在自身工作树上执行状态转移。
3. **等价性验证定理**：在 `5,913` 个全排列测试、`12,250` 步随机差分测试以及全部模型程序回归中，每一步均强制断言：
   $$\text{ReferenceApply}(\text{oldTree}, \text{patchBatch}) \equiv \text{expectedNewTree}$$

---

## 2. 两阶段影子工作副本与中途失败原子回滚 `[PROJECT_DECISION]`

### 2.1 算法契约

- **输入**：当前已提交消费者状态 `(currentRevision, roots, nodesById, activeEventIds, lastBatchHash)` 与待应用 `candidateBatch: unknown`。
- **输出**：`PatchApplyResult`（`APPLIED` | `IGNORED_DUPLICATE_BATCH` | `REJECTED_INVALID_PROTOCOL` | `REJECTED_IDENTITY_MISMATCH` | `REJECTED_STALE_BATCH` | `REJECTED_REVISION_GAP` | `ROLLED_BACK_ATOMIC`）。
- **复杂度**：校验与深拷贝影子工作树 $O(N_{\text{consumer}} + |\text{operations}|)$，单条指令定位目标节点 $O(1)$（哈希表查找）+ 父容器子列表局部索引调整 $O(\deg(\text{parent}))$。
- **原子性不变量（All-or-Nothing Commit）**：
  1. 在执行批次内第 1 条操作前，消费者先在独立的影子工作副本 `(workingRoots, workingMap, workingActiveEvents)` 上执行变更（或通过 `M17` 变异开关在反作弊测试中验证非原子写入必被检出）。
  2. 若批次中第 $k$ 条操作（$1 < k \le m$）因目标 `scopedNodeId` 不存在、`rendererInstanceId` 代际不匹配、锚点非法、重复 ID 或 `REORDER_CHILDREN` 子序列校验不一致而失败，**影子副本被直接丢弃**，消费者的 `currentRevision`、`roots`、`nodesById` 与 `activeEventIds` 100% 保持该批次开始前的状态，并返回 `status: "ROLLED_BACK_ATOMIC"` 与 `needsFullSnapshotRecovery: true`。

---

## 3. 原生渲染器部分失败同步与离线 JSONL 回放 `[PROJECT_DECISION]`

1. **原生渲染器重同步协议**：
   当真实宿主 DOM / 原生控件在应用某个批次期间遭遇不可预期的平台异常（或网络丢包导致 `REJECTED_REVISION_GAP`）时，宿主适配器向 `ReconcilerSessionManager.createFullSnapshotRecoveryBatch(sessionId)` 请求一份 `deliveryKind: "FULL_SNAPSHOT_RECOVERY"` 批次，消费者以权威全量快照原子替换逻辑树并对齐 `targetRevision`（已在单测与真实 Chromium 场景 **`B22`** 中完整验证）。
2. **离线保存与跨 Worker 回放（`UiPatchReplayer`）**：
   - `exportPatchLogToJsonl(batches)` 将任意批次序列通过规范化键序 `serializeUiPatchBatchDeterministic` 导出为跨平台比特一致的 `.jsonl` 文本日志。
   - `replayPatchLogFromJsonl()` 与 `replayPatchBatchesViaStructuredClone()` 分别验证离线 `JSON.parse` 与跨 Worker `structuredClone` 回放后的最终树结构、事件表及 `targetRevision` 与在线实时执行 100% 一致。
