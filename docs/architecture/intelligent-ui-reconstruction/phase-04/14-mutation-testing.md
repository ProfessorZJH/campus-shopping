# 14 · 30 项可执行错误变体（Mutation Testing）与防误判验证

## 1. 反作弊设计准则 `[PROJECT_DECISION]`

为确保验收测试与报告校验器具备真实的缺陷检出能力，我们在 [`mutationHooks.ts`](../../../../packages/intelligent-ui-reconciler/src/testing/mutationHooks.ts) 与 [`run_mutation_suite.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-04/src/run_mutation_suite.mjs) 中实现了 **30 个真实改变运行时行为的错误变体（`M01`–`M30`）**，并严格遵守以下防作弊红线：

1. **盲盒行为探针（Opaque Behavioral Probes）**：探针函数 `runBehavioralOracleBattery(faultHooks)` 仅接收匿名配置句柄并运行真实协调、Patch 消费、事件投递、状态仲裁与报告校验器，**严禁读取 `mutantId` 或变体名称决定测试成败**，严禁通过源码字符串搜索代替运行期行为断言。
2. **生产基线先行验证**：全默认无注入生产基线必须首先 `100%` 通过同一组探针（实测 `productionBaselinePassed: true`，耗时 `17.70 ms`），随后逐一激活 30 个变体并要求 `30 / 30` 全部被真实行为断言或独立 Oracle 捕获。

---

## 2. `M01`–`M30` 检出结果与失败证据全表

原始机器可读证据保存在 [`mutation-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/mutation-report.json)（实测 **`30 / 30` 击杀，击杀率 `100%`**）：

| 变体 ID | 真实行为篡改内容 | 命中的独立行为探针与真实失败证据摘要 | 状态 |
| :---: | :--- | :--- | :---: |
| **M01** | 全局仅按 Key 建索引 | `PROBE_CROSS_PARENT_PATCH_COLLISION`: 跨父同 `shared-key` 产生重复 ID `"globalKey\|s:shared-key"` 触发消费者原子回滚且索引丢失节点 (`12 vs 13`) | **KILLED** |
| **M02** | 忽略父节点作用域 | `PROBE_CROSS_PARENT_PATCH_COLLISION`: 跨父同类型同 Key 碰撞为 `"$root/element:Input:s:shared-key"` 导致索引覆盖 (`8 vs 13`) | **KILLED** |
| **M03** | 同 Key 不同组件类型强制复用 | `PROBE_INCOMPATIBLE_TYPE_FORCED_REUSE:Card`: `<Card>` 变 `<Badge>` 未发出 `REPLACE_NODE`，消费者仍残留旧 `Card` 类型 | **KILLED** |
| **M04** | 使用数组下标代替 Key | `PROBE_REORDER_RESULT_MISMATCH:k1,k2,k3,k4` & `PROBE_KEY_IDENTITY_LOST_ON_REORDER`: 列表重排后实例身份与顺序错乱 | **KILLED** |
| **M05** | 动态 `text` 取消父节点身份 | `PROBE_CROSS_PARENT_PATCH_COLLISION`: 同深度跨父动态文本碰撞为 `"$root/dynTextFlat:2/..."` | **KILLED** |
| **M06** | `fragment` 取消父节点身份 | `PROBE_CROSS_PARENT_PATCH_COLLISION`: 同深度跨父动态 Fragment 碰撞为 `"$root/dynFragFlat:3/..."` | **KILLED** |
| **M07** | 重排时全部销毁并重新 Mount | `PROBE_REORDER_ILLEGALLY_REMOUNTED:removes=4,inserts=4` & `PROBE_FOCUS_LOST_ON_KEYED_REORDER`: 违反最少移动且丢失焦点实例 | **KILLED** |
| **M08** | 禁用 LIS 最长递增子序列 | `PROBE_NON_MINIMAL_LIS_MOVES:expected=1,got=4`: 单元素位移本应移动 `1` 次却退化移动全部 `4` 项 | **KILLED** |
| **M09** | 忽略节点删除 | `PROBE_NODE_DELETION_IGNORED:count=5,expected=3`: 已删节点残留在索引与消费者树中且仍接受旧事件 | **KILLED** |
| **M10** | 不清理已解绑/已删旧事件 | `PROBE_OLD_EVENT_NOT_CLEANED_IN_CONSUMER` & `PROBE_EVENT_BINDING_MISMATCH:active=2,expected=1` | **KILLED** |
| **M11** | 忽略事件 `mountedGeneration` | `PROBE_STALE_EVENT_GENERATION_ACCEPTED`: 删除后重用相同 Key，旧代际迟到事件错误命中新实例 | **KILLED** |
| **M12** | 忽略 `runtimeRevision` 因果比较 | `PROBE_STALE_RUNTIME_REVISION_ACCEPTED`: 低于因果水位线的旧快照被放行回退用户状态 | **KILLED** |
| **M13** | 接受过期流式快照 | `PROBE_STALE_RUNTIME_REVISION_ACCEPTED` & `PROBE_USER_VALUE_OVERWRITTEN_BY_DEFAULT` | **KILLED** |
| **M14** | 消费者重复应用同一 Patch 批次 | `PROBE_DUPLICATE_PATCH_NOT_IGNORED:ROLLED_BACK_ATOMIC`: 未执行幂等去重导致二次插入碰撞失败 | **KILLED** |
| **M15** | 跨会话 / 跨五元组应用 Patch | `PROBE_CROSS_SESSION_PATCH_ACCEPTED:APPLIED`: 异构 `sessionId` / `StateIdentity` 批次未被拒绝 | **KILLED** |
| **M16** | 不校验 `baseRevision` 连续性 | `PROBE_MISSING_BASE_REVISION_ACCEPTED:APPLIED`: 缺失前序版本的跳跃批次被非法应用 | **KILLED** |
| **M17** | 批次中途失败时保留前半部分已执行修改 | `PROBE_PARTIAL_PATCH_MUTATION_LEAKED_ON_FAILURE`: 第 2 条指令失败后第 1 条修改泄漏至已提交树，破坏原子性 | **KILLED** |
| **M18** | 忽略属性删除 (`REMOVE_PROPS`) | `PROBE_PROP_REMOVAL_IGNORED`: 新快照已移除的属性仍残留在消费者节点上 | **KILLED** |
| **M19** | 忽略文本变化 (`UPDATE_TEXT`) | `PROBE_TEXT_CHANGE_IGNORED:TXT-V1`: 文本更新后消费者仍停留旧文本 `"TXT-V1"` | **KILLED** |
| **M20** | 忽略事件绑定变化 (`UPDATE_EVENTS`/`REMOVE_EVENTS`) | `PROBE_OLD_EVENT_NOT_CLEANED_IN_CONSUMER`: 事件句柄替换未同步至消费者 | **KILLED** |
| **M21** | `changedNodeIds` 为空时直接跳过协调更新 | `PROBE_REORDER_RESULT_MISMATCH:k1,k2,k3,k4`: `changedNodeIds: []` 但发生重排时漏更新 | **KILLED** |
| **M22** | 流式 `done` (`EOF_NORMAL`) 时卸载重挂整棵树 | `PROBE_BLOCK_COMPONENT_KEY_SWAPPED_ON_DONE` & `PROBE_REMOUNTED_ON_STREAM_DONE` | **KILLED** |
| **M23** | 模型声明默认值覆盖用户已修改值 | `PROBE_USER_VALUE_OVERWRITTEN_BY_DEFAULT:default-init` | **KILLED** |
| **M24** | 属性更新或重排时清空焦点 | `PROBE_FOCUS_LOST_ON_KEYED_REORDER` & `PROBE_FOCUS_CLEARED_ON_UPDATE` | **KILLED** |
| **M25** | 属性更新时清空光标 `selection` | `PROBE_SELECTION_CLEARED_ON_UPDATE`: `selectionStart/End` 被置空 | **KILLED** |
| **M26** | 忽略中文 IME `composition` 组合态保护 | `PROBE_IME_COMPOSITION_CLOBBERED`: 正在输入拼音缓冲被流式帧覆盖 | **KILLED** |
| **M27** | 重复派发单次用户交互事件 | `PROBE_DUPLICATE_USER_EVENT_DISPATCHED:count=2`: 单次用户操作产生两条派发计划 | **KILLED** |
| **M28** | Worker 崩溃恢复时重复执行已提交事件 | `PROBE_WORKER_RECOVERY_REPLAYED_COMMITTED_EVENTS:1`: 恢复流程非法重放已提交历史事件 | **KILLED** |
| **M29** | `Dispose` 会话后保留旧节点索引 | `PROBE_RESIDUAL_INDEX_AFTER_DISPOSE:nodes=1,sessions=0`: 会话销毁后 `nodeIndexSize` 未归零 | **KILLED** |
| **M30** | 性能统计器将失败样本（`ok: false`）计为 `0ms` | `PROBE_FAILED_PERF_SAMPLE_COUNTED_AS_ZERO_MS:minMs=0`: 解耦报告校验器捕获失败样本被篡改为 `0ms` | **KILLED** |
