# 13 · 独立差分 Oracle 与 12,250 步随机树演化测试

## 1. 独立 Oracle 隔离设计 `[PROJECT_DECISION]`

在 [`run_differential_suite.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-04/src/run_differential_suite.mjs) 中，我们构建了与生产 `packages/intelligent-ui-reconciler` 完全解耦的独立参考模型（Independent Reference Oracle）：

- **零代码复用**：Oracle **不调用**生产 Reconciler 的 `buildScopedNodeId`、`ReconcilerNodeIndex`、`computeLongestIncreasingSubsequence`、`reconcileEvaluationOutput` 或 `InteractionStateArbiter`。
- **独立语义真值推导**：Oracle 直接从当前步骤的目标业务模型状态、父子层级路径 `(parentPath, nodeKind, componentType, typedKey)`、上一帧存活实例集合、因果版本水位线 `oracleWatermarkRev`、活跃受控控件瞬态映射以及已吊销实例集合，从零独立推导出：
  1. 期望渲染树结构（节点总数、层次父子关系、兄弟精确顺序、合并后的有效属性与文本）；
  2. 期望存活节点集合（哪些节点必须保持原 `RendererInstanceId` 不被重建，哪些节点因删除或类型替换必须轮换实例）；
  3. 期望有效事件目标与已失效旧代际目标集合。

---

## 2. 测试规模与 15 类状态转移全覆盖

我们首先完整执行原路线图要求的 **250 步随机树差分基线**（固定种子 `20270400`），随后执行提高后的验收门禁：**12 个固定种子（`20270401`–`20270412`，超额满足 `>= 10` 个种子）× 每个种子 `1,000` 步 = `12,000` 步（累计 `12,250` 步，超额满足 `>= 10,000` 步）**。

随机生成器在每个种子内均匀覆盖全部 **15 类动作**：
1. `add_node`（新增兄弟或嵌套子节点）
2. `remove_node`（删除叶子或整棵容器子树）
3. `update_text`（修改动态文本内容）
4. `update_props`（新增、修改、删除组件属性）
5. `update_events`（新增、重绑、移除事件句柄）
6. `multi_level_reorder`（外层容器与内层列表同步乱序重排）
7. `reuse_deleted_key`（将历史已删除的 Key 重新挂载为新节点）
8. `replace_type`（保持相同 Key 将组件替换为不兼容类型）
9. `fragment_edit`（动态 Fragment 内部插删与跨父并存）
10. `controlled_input`（受控输入框焦点、选区、IME 组合与在途 `dispatchSeq`）
11. `tx_rollback`（模拟运行时事件事务抛错回滚并验证乐观值强制回退）
12. `stale_snapshot`（注入低于因果水位线的过期流式快照并验证零污染拒绝）
13. `session_dispose_and_recreate`（销毁旧会话、验证零残留与墓碑防复活、创建新会话）
14. `worker_restart`（模拟 Worker 崩溃重启并验证状态连续与零事件重放）
15. `stream_done`（流式合成闭合节点晋升为 `EOF_NORMAL` 终态并迁移消息身份）

---

## 3. 每步强制执行的 10 项不变量断言与实测结果

在全部 **12,250 步**中的**每一步**，套件均同步验证以下 10 项不变量（任一步失败即立刻保存 `seed`、`step`、输入树、上一状态、产出 Patch 与最小复现信息至 `failureArtifact` 并以非零退出码终止，绝不跳过或自动换种子）：

1. 渲染结果与独立 Oracle 参考树深度全等；
2. `ReconcilerNodeIndex.size` 索引节点总量与参考树完全一致；
3. 每个节点的 `parentScopedNodeId` 与父子双向包含关系 100% 一致；
4. 所有层级兄弟节点顺序 100% 一致；
5. 全局无任何重复 `ScopedNodeId` 或重复存活 `RendererInstanceId`；
6. 已删除子树节点、二级映射、事件绑定与交互记录零残留；
7. 身份稳定且类型兼容的保留节点 `RendererInstanceId` 100% 保持（零非法重建）；
8. 用户受控输入、焦点选区与回滚重同步归属 100% 正确；
9. `ReferencePatchConsumer` 经 JSON 序列化反序列化回放树与参考树 100% 一致；
10. 针对已删除节点或旧代际同 Key 实例投递试探事件 100% 被拒绝，绝不误投递到新实例。

- **实测结果**（详见 [`differential-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/differential-report.json)）：
  - 路线图基线：种子 `20270400`，`250 / 250` 步通过（耗时 `92.60 ms`）；
  - 强化门禁：12 个固定种子 `20270401`–`20270412`，`12,000 / 12,000` 步全部通过（总计 **`12,250 / 12,250` 步通过**，总耗时 `2,709.13 ms`，`0` 偏差）。
