# 16 · 100 轮完整生命周期与内存零逻辑残留审计

## 1. 测试流程（`create -> mount -> update -> move -> remove -> recover -> dispose`）`[PROJECT_DECISION]`

在 [`run_performance_and_lifecycle_suite.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-04/src/run_performance_and_lifecycle_suite.mjs) 的 `execute100CycleLifecycleAudit()` 中，我们在保持一个长期存活的健康兄弟会话 `healthy-peer`（16 个挂载节点）全程不受干扰的前提下，连续执行 **100 轮完整会话生命周期循环**（同时覆盖 Node 无头 `ReconcilerSessionManager` 与真实 Chromium DOM `WeakRef` 游离节点检测）：

1. **`create`**：创建独立五元组 `StateIdentity` 会话并注册 Patch 订阅器；
2. **`mount`**：挂载包含多个带事件与受控交互控件的子树；
3. **`update`**：模拟用户焦点、选区、属性与文本增量更新及在途事件确认；
4. **`move`**：触发同级 Keyed 兄弟节点 LIS 重排；
5. **`remove`**：删除一半子树节点，验证节点索引、二级映射、事件绑定与交互记录即时缩减；
6. **`recover`**：模拟 Worker 崩溃与 `beginWorkerRecovery -> completeWorkerRecovery` 检查点恢复；
7. **`dispose`**：调用 `disposeSession(sid)`（并在浏览器宿主销毁对应会话 DOM 容器），随后立即执行：
   - **重复 `Dispose` 幂等校验**：再次调用 `disposeSession(sid)` 返回 `alreadyDisposed: true`，零异常；
   - **迟到事件拦截校验**：向刚销毁的节点投递延迟事件，100% 返回 `REJECTED_DISPOSED_OR_UNKNOWN_SESSION`；
   - **Worker 恢复防复活校验**：再次触发全局 Worker 恢复，验证已销毁会话绝不在 `restoredSessionIds` 中复活。

---

## 2. 确定性逻辑资源计数 vs 浏览器/V8 非确定性 GC 趋势严格区分 `[PROJECT_DECISION]`

本阶段严禁仅凭单次 Heap 快照宣称“无内存泄漏”，而是严格区分**可精确确定性计数的九维逻辑资源**与**受 V8 分代垃圾回收周期支配的物理堆内存趋势**（完整 100 轮逐轮数据见 [`performance-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/performance-report.json) `lifecycle100Cycles`）：

### 2.1 九维逻辑资源逐轮归零验证结果（`100 / 100` 轮 100% 归零）

| 逻辑资源维度 | 每轮会话 `Dispose` 后本会话残留值（Cycle 1..100） | 全部会话（含 `healthy-peer`）销毁后全局终值 | 验证结论 |
| :--- | :---: | :---: | :---: |
| **`activeSessions`** | `0` | `0` | **零残留** |
| **`nodeIndexSize`** (`Map<ScopedNodeId, NodeEntry>`) | `0` | `0` | **零残留** |
| **`eventBindings`** (`activeEvents`) | `0` | `0` | **零残留** |
| **`interactionRecords`** (Tier C/D 控件记录) | `0` | `0` | **零残留** |
| **`pendingOperations`** (`inFlightDispatches`) | `0` | `0` | **零残留** |
| **`subscriptions`** (`PatchSubscriber` 集合) | `0` | `0` | **零残留** |
| **`retainedHandles`** (保留映射句柄数) | `0` | `0` | **零残留** |
| **`detachedConnectedDomReferences`** (Chromium 已卸载但仍挂载或被宿主字典引用的 DOM 节点) | `0` | `0` | **零残留** |
| **`runtimeCheckpoints`** (会话镜像检查点引用) | `0` | `0` | **零残留** |

*(注：`disposedSessionTombstones` 仅保留轻量字符串 `sessionId` 墓碑以强制拦截迟到 Worker 消息与防复活攻击，不含任何节点树、属性或闭包引用；兄弟健康会话 `healthyPeerNodeCount` 在全部 100 轮期间恒定保持 `16` 个节点不受任何影响。)*

### 2.2 V8 物理堆内存趋势观察

- 第 1 轮结束时 V8 `heapUsedBytes`：`45,964,896 B`（`43.84 MiB`）；
- 第 100 轮结束时 V8 `heapUsedBytes`：`47,916,040 B`（`45.70 MiB`）；
- 100 轮期间 V8 `heapUsedBytes` 在 `44.8 MiB ~ 47.9 MiB` 窄带锯齿平稳波动（每次新生代/老生代增量回收后即回落至 `~45.6 MiB` 基线），无单调线性爬升趋势。
