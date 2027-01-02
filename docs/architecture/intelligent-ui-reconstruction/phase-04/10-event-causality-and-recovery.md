# 10 · 事件因果一致性、代际围栏与 Worker 故障恢复

## 1. 六元组事件目标有效性围栏 `[ENGINEERING_INFERENCE]` + `[PROJECT_DECISION]`

在异步流式 UI 中，主线程原生控件点击与 Worker 沙箱树更新并发交错。若仅按 `eventId` 字符串投递事件，会导致已删除节点的延迟点击或同 Key 重建前旧实例的残余事件错误作用到新业务实例上。[`ReconcilerSessionManager.validateAndPrepareEventDispatch()`](../../../../packages/intelligent-ui-reconciler/src/session/reconcilerSessionManager.ts) 对每次用户事件强制执行 $O(1)$ 六重围栏校验：

1. **会话存活与墓碑校验**：若 `sessionId` 已调用 `disposeSession()`（位于 `disposedSessionIds` 墓碑集）或不存在，立即返回 `REJECTED_DISPOSED_OR_UNKNOWN_SESSION`。
2. **Worker 代际校验**：若事件携带的 `sourceWorkerGeneration < currentWorkerGeneration`，立即返回 `REJECTED_STALE_WORKER_GENERATION`。
3. **客户端幂等去重**：若 `clientDedupKey` 已在当前会话 `seenClientEventDedupKeys` 登记，立即返回 `REJECTED_DUPLICATE_EVENT_DELIVERY`（杜绝网络抖动或宿主重发导致二次扣减/二次草稿意图）。
4. **节点存在性校验**：在 `ReconcilerNodeIndex` 中查询 `scopedNodeId`，已删除节点立即返回 `REJECTED_DELETED_NODE`。
5. **实例与挂载代际一致性校验**：严格比对 `entry.rendererInstanceId === candidate.rendererInstanceId && entry.mountedGeneration === candidate.mountedGeneration`。当某个组件被删除后再次以**完全相同的 Key** 重新插入（或被 `REPLACE_NODE` 替换）时，新实例拥有严格递增的新 `mountedGeneration`，旧实例迟到事件被精准拦截为 `REJECTED_INSTANCE_OR_GENERATION_MISMATCH`。
6. **绑定存活与编译闭合就绪态校验**：核对 `activeEvents.get(eventId)` 未被吊销且 `binding.ready === true` 且节点 `executionEligibility === 'ELIGIBLE'`（未闭合半成品回调返回 `REJECTED_NOT_READY_EVENT`）。

---

## 2. 12 类并发事件与故障恢复场景验证矩阵 `[PROJECT_DECISION]`

| 序号 | 场景定义 | 因果保障机制 | 验证位置 |
| :---: | :--- | :--- | :--- |
| **1** | 用户点击后模型继续流式生成 | 点击在 QuickJS 推进 `runtimeRevision`，后续流式增量补丁仅追加新块，不重跑已初始化 `state()` | `B01`, `B02`, `B27` |
| **2** | 用户点击后旧流式快照迟到 | `InteractionStateArbiter` 按 `minCausalRuntimeRevision` 拒绝过期快照（`IUI-RC-STALE-006`） | `B15`, `M12`, `M13` |
| **3** | 用户点击触发运行时异常 | QuickJS CoW 事务原子回滚 + `acknowledgeEventReceipt('ROLLED_BACK')` 强制将权威旧值重推回 DOM 控件 | `B16`, `B28` |
| **4** | Worker 崩溃重启后继续点击 | `beginWorkerRecovery` 递增 `workerGeneration`，`completeWorkerRecovery` 从最近健康检查点重建沙箱后新点击平滑续接 | `B17`, `patchProtocolAndGenerality.test.ts` |
| **5** | 用户操作与节点重排同时发生 | Keyed `MOVE_NODE` 保持 `RendererInstanceId` 与 `mountedGeneration`，事件与状态精确命中移动后新位置同一实例 | `B05`, `B09`, `B29` |
| **6** | 事件目标已删除 | `ReconcilerNodeIndex` 缺失目标 `scopedNodeId`，$O(1)$ 返回 `REJECTED_DELETED_NODE` | `B18` |
| **7** | 已删除节点的旧事件延迟到达 | `revokedEvents` 墓碑表记录吊销代际与版本，安全丢弃并产出 `IUI-RC-EVENT-007` 诊断 | `B18`, `M10` |
| **8** | 同一个 Key 被删除后新实例再次使用 | `mountedGeneration` 递增，迟到旧事件因代际不匹配被拦截，绝不污染新实例 | `B19`, `M11` |
| **9** | 重复投递同一用户事件 | `clientDedupKey` 幂等拦截，且无 `duplicateUserEventDispatch` 放大 | `B18`, `M27` |
| **10** | 多会话并发事件 | 独立 `InternalSessionRecord` 与五元组 `isolateKeyOf(stateIdentity)` 隔离，零跨会话污染 | `B23`, `M15` |
| **11** | 旧 Worker 返回迟到求值结果 | `reconcileRuntimeOutput(output, sourceWorkerGeneration)` 对比 `workerGeneration`，直接丢弃旧代际输出 | `B24` |
| **12** | 已销毁 Session 的迟到 Patch 或恢复请求 | `disposedSessionIds` 永久墓碑拦截迟到输出，且 `beginWorkerRecovery` 严禁复活已销毁会话 | `B24`, `100` 轮生命周期审计 |

---

## 3. Worker 灾难恢复的五项铁律验证 `[PROJECT_DECISION]`

在 Node 真实 OS `worker_threads` 看门狗强杀恢复测试（[`patchProtocolAndGenerality.test.ts`](../../../../packages/intelligent-ui-reconciler/tests/patchProtocolAndGenerality.test.ts)）与 Chromium Web Worker 重启场景（`B17`）中，我们逐项实证 Worker 恢复严格满足：
1. **绝不重新执行已提交的历史点击**（`eventsToReplay` 在生产环境恒为空列表 `[]`；变体 `M28` 验证一旦重放即被检出）；
2. **绝不重复产生 `CommerceDraftIntent`**；
3. **绝不丢失健康闭包捕获关系**（Phase 03 R2 四类闭包结构在恢复后进入 Reconciler 依然正常工作）；
4. **绝不复活已调用 `disposeSession()` 的会话**；
5. **绝不清空同宿主内其他健康组件或兄弟会话的状态**。
