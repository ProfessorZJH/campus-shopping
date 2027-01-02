# 05 · 同级 Keyed Children 双端收敛与 $O(k \log k)$ LIS 最少移动算法

## 1. 算法流水线与数学原理 `[ENGINEERING_INFERENCE]` + `[PROJECT_DECISION]`

对于同一父节点 `parentScopedNodeId` 下的旧子节点序列 $O[0 \dots m-1]$ 与新候选子节点序列 $N[0 \dots n-1]$，本阶段实现了无隐藏 $O(k^2)$ 扫描的五阶段同级协调算法（见 [`lis.ts`](../../../../packages/intelligent-ui-reconciler/src/algorithm/lis.ts) 与 [`reconcileTree.ts`](../../../../packages/intelligent-ui-reconciler/src/algorithm/reconcileTree.ts)）：

1. **阶段一：公共前缀快扫（Common Prefix Scan）**
   指针 `head` 从 `0` 向右推进：只要 $O[\text{head}]$ 与 $N[\text{head}]$ 的 `matchSlotToken` 相同，若类型兼容则原位递归 `updateRetainedNodeInPlace`（计入 `prefixRetained`），若同 Key 但组件类型不兼容则原位发出 `REPLACE_NODE`。
2. **阶段二：公共后缀快扫（Common Suffix Scan）**
   双指针 `oldEnd = m - 1`、`newEnd = n - 1` 向左推进：只要 `oldEnd >= head && newEnd >= head` 且两端 `matchSlotToken` 相同且类型兼容，原位递归更新并固定为右侧静止锚点（计入 `suffixRetained`）。
3. **阶段三：纯插入 / 纯删除线性快路径**
   - 若 `head > oldEnd && head <= newEnd`：旧节点已全部匹配，仅以 `newEnd + 1` 处的首尾锚点连续发出 `INSERT_NODE`（`0` 次移动，时间 $O(\Delta k)$）。
   - 若 `head > newEnd && head <= oldEnd`：新节点已全部就位，对 `[head..oldEnd]` 逐个执行 `removeSubtree` 并发出 `REMOVE_NODE`（`0` 次移动，时间 $O(\Delta k)$）。
4. **阶段四：中间窗口哈希索引与 LIS 最长递增子序列求解**
   - 对旧中间窗口 `[head..oldEnd]` 建立哈希映射 `oldIndexByToken: Map<string, number>`（时间 $O(k_{\text{old}})$）。
   - 扫描新中间窗口 `m = 0..midNewLen - 1`：命中且类型兼容的保留节点先原位更新属性/子树，并记录其在旧列表中的严格递增坐标序列 `retainedOldIndices`；未命中的新节点标记为 `INSERT`，同槽位不兼容节点标记为 `REPLACE_STATIONARY`。
   - 先统一移除所有未被消费的旧中间节点（`REMOVE_NODE`），确保已销毁实例在移动前释放索引。
   - 若 `retainedOldIndices` 已严格递增（`isStrictlyIncreasingOrder === true`），直接将全部保留节点记入静止集合（$O(k)$ 免二分快路径）；否则调用 `computeLongestIncreasingSubsequence(retainedOldIndices)`，在 $O(k \log k)$ 时间内使用 `Int32Array` 尾指针二分查找与前驱回溯求得最大长度 $L_{\text{mid}}$ 的严格递增锚点集合 `lisMidSet`。
5. **阶段五：自右向左稳定锚点应用（Right-to-Left Anchor Application）**
   - 初始化右侧锚点 `rightAnchorId = newEnd + 1 < n ? finalChildIds[newEnd + 1] : null`。
   - 从 `m = midNewLen - 1` 递减至 `0`：
     - `step.kind === 'RETAIN'` 且 $m \in \text{lisMidSet}$：**保持静止不动**，仅将 `rightAnchorId` 更新为当前节点 ID；
     - `step.kind === 'RETAIN'` 且 $m \notin \text{lisMidSet}$：发出 `MOVE_NODE(..., anchorScopedNodeId: rightAnchorId)` 并将 `rightAnchorId` 更新为当前节点 ID；
     - `step.kind === 'INSERT'`：发出 `INSERT_NODE(..., anchorScopedNodeId: rightAnchorId)` 并将 `rightAnchorId` 更新为新节点 ID；
     - `step.kind === 'REPLACE_STATIONARY'`：发出 `REPLACE_NODE` 并将 `rightAnchorId` 更新为替换后新节点 ID。

---

## 2. 最少移动数定理与全排列穷举证明 `[PROJECT_DECISION]`

对于具有唯一合法 Key 且类型兼容的保留兄弟节点集合（设保留总数为 $R = \text{prefixRetained} + |\text{retainedOldIndices}| + \text{suffixRetained}$），由于任何静止不动的保留子集在旧列表与新列表中的相对先后次序必须完全一致，静止子集的最大基数上界恰为全序列最长递增子序列长度 $L = \text{prefixRetained} + L_{\text{mid}} + \text{suffixRetained}$。因此任何合法单节点移动算法所需的移动次数下界为：

$$\text{moveCount}_{\min} = R - L$$

在 [`lisAndReconciliation.test.ts`](../../../../packages/intelligent-ui-reconciler/tests/lisAndReconciliation.test.ts) 中，我们编写了完全独立于生产代码的双参考 Oracle（在状态图上运行精确 **BFS 最短单元素抽插路径搜索** + 独立 $O(n^2)$ 动态规划 LIS），对 **$n = 1$ 至 $n = 7$ 的全部 $\sum_{n=1}^{7} n! = 1 + 2 + 6 + 24 + 120 + 720 + 5040 = 5,913$ 个排列**逐一执行生产 Reconciler + `ReferencePatchConsumer` 回放验证：

- **验证结果**：`5,913 / 5,913` 个排列 100% 满足：
  1. `batch.metrics.moveCount === retainedCount - exactDpLisLength === exactBfsShortestMoves`；
  2. `mountCount === 0 && insertCount === 0 && removeCount === 0 && replaceCount === 0`（零销毁重挂作弊）；
  3. `ReferencePatchConsumer` 应用 `MOVE_NODE` 后的子节点顺序与目标排列 100% 一致，且全部 `RendererInstanceId` 100% 保持不变。

---

## 3. 12 类列表编辑模式全覆盖矩阵

除 $n=1\dots7$ 全排列穷举外，单测与真实浏览器场景（`B05`、`B09`、`B29`）同时覆盖全部 12 类复合列表变化：
1. 正序（`0` 次移动，`isNoOp: true`）；
2. 完全逆序（$n$ 节点精确移动 $n - 1$ 次，仅锚点静止）；
3. 循环左移（$n$ 节点精确移动 `1` 次）；
4. 循环右移（$n$ 节点精确移动 `1` 次）；
5. 固定种子随机乱序；
6. 头部插入（公共后缀快扫命中，`0` 次移动，`1` 次 `INSERT_NODE`）；
7. 尾部追加（公共前缀快扫命中，`0` 次移动，`1` 次 `INSERT_NODE`）；
8. 中间插入（前缀 + 后缀双端收敛，`0` 次移动）；
9. 连续区间删除（纯删除快路径，`0` 次移动）；
10. 交叉混合插删；
11. 局部子列表重排伴随属性/文本更新；
12. 多层嵌套列表内外层同步重排与增删。
