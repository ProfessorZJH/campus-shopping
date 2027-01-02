# 02 · Custom Reconciler 架构决策记录（ADR）

## 1. 背景与决策目标

在 Phase 02（服务端增量编译器）与 Phase 03（QuickJS-NG WASM 隔离运行时）通过独立审查后，客户端每次增量编译片段到达或用户事件事务提交后，都会获得一份经过安全校验的 `SafeRuntimeEvaluationOutput`（`iui-runtime-output/1.0`）`[PROJECT_DECISION]`。若直接将每次求值输出全量重新渲染为 DOM 或依赖外层消息列表按临时流 ID 切换挂载，将导致：

1. 流式追加与 `streaming -> done` 落库切换时整棵组件树被销毁重挂（复现于正式 `Guide.vue` `P00-05` / `D01`）`[PROJECT_DECISION]`。
2. 用户正在进行的滑块拖动、输入框光标位置、中文输入法（IME）未上屏组合串、局部滚动位置被后续到达的模型快照抹除 `[OPENAI_PUBLIC_FACT]` + `[PROJECT_DECISION]`。
3. 渲染逻辑与特定 Web 框架（Vue 3 / React DOM）强绑定，违背平台原生渲染器（Platform-native renderer）解耦边界 `[OPENAI_PUBLIC_FACT]`。

---

## 2. 不可动摇的数据流与分层架构

```mermaid
flowchart TD
    A["Model Stream: Markdown + JSX + JavaScript"] --> B["Phase 02 Incremental Compiler (ProgramManifest / BlockPatchEnvelope)"]
    B --> C["Phase 03 Isolated QuickJS-NG WASM Worker Runtime"]
    C --> D["SafeRuntimeEvaluationOutput (iui-runtime-output/1.0)"]
    D --> E["Phase 04 Custom Reconciler (@campus-shopping/intelligent-ui-reconciler)"]
    E --> F["Platform-Neutral UI Patch Batch (iui-ui-patch/1.0)"]
    F --> G1["Headless ReferencePatchConsumer / JSONL Replayer"]
    F --> G2["Web Vue 3 Native Patch Renderer Host"]
    F --> G3["Future Mobile Native Renderers (iOS / Android)"]
```

---

## 3. 核心包模块划分（`packages/intelligent-ui-reconciler/`）`[PROJECT_DECISION]`

| 子模块路径 | 核心职责 | 平台依赖约束 |
| :--- | :--- | :--- |
| [`src/identity/scopedIdentity.ts`](../../../../packages/intelligent-ui-reconciler/src/identity/scopedIdentity.ts) | 五域身份隔离、双射 `%` 转义编码、类型感知 `LocalKey` 校验与 `ScopedNodeId` 构造 | 纯 ES2022，零 DOM/Vue/React |
| [`src/index/nodeIndex.ts`](../../../../packages/intelligent-ui-reconciler/src/index/nodeIndex.ts) | `Map<ScopedNodeId, NodeEntry>` $O(1)$ 主索引、二级身份映射、事件代际墓碑与递归子树清理 | 纯 ES2022，零 DOM/Vue/React |
| [`src/algorithm/lis.ts`](../../../../packages/intelligent-ui-reconciler/src/algorithm/lis.ts) | $O(k \log k)$ 二分查找 + 前驱链最长递增子序列求解器 | 纯 ES2022，零外部依赖 |
| [`src/algorithm/reconcileTree.ts`](../../../../packages/intelligent-ui-reconciler/src/algorithm/reconcileTree.ts) | 13 操作通用协调器、双端前缀/后缀 + LIS 同级重排、子树引用短路与局部错误隔离 | 纯 ES2022，零 DOM/Vue/React |
| [`src/interaction/interactionStateArbiter.ts`](../../../../packages/intelligent-ui-reconciler/src/interaction/interactionStateArbiter.ts) | Tier A/B/C/D 四层状态所有权仲裁、`runtimeRevision` 因果水位线、IME/拖拽/在途事件保护 | 纯 ES2022，零 DOM/Vue/React |
| [`src/protocol/uiPatchProtocol.ts`](../../../../packages/intelligent-ui-reconciler/src/protocol/uiPatchProtocol.ts) | `iui-ui-patch/1.0` 类型定义、确定性 JSON 序列化与顶层单态 `int32` FNV-1a-64 批次哈希 | 纯 ES2022，零 DOM/Vue/React |
| [`src/protocol/uiPatchValidator.ts`](../../../../packages/intelligent-ui-reconciler/src/protocol/uiPatchValidator.ts) | 纯 JSON 原型/环引用/配额/`innerHTML`/`javascript:`/零交易写权限运行时校验器 | 纯 ES2022，零 DOM/Vue/React |
| [`src/protocol/referencePatchConsumer.ts`](../../../../packages/intelligent-ui-reconciler/src/protocol/referencePatchConsumer.ts) | 独立于生产协调器的事务型参考消费者（含重复/过期/缺口/跨会话拦截与原子回滚） | 纯 ES2022，零 DOM/Vue/React |
| [`src/protocol/uiPatchReplayer.ts`](../../../../packages/intelligent-ui-reconciler/src/protocol/uiPatchReplayer.ts) | 离线 JSONL 与跨 Worker `structuredClone` 确定性回放器 | 纯 ES2022，零 DOM/Vue/React |
| [`src/lifecycle/messageIdentityCoordinator.ts`](../../../../packages/intelligent-ui-reconciler/src/lifecycle/messageIdentityCoordinator.ts) | 逻辑消息 ID、SSE 临时流 ID、持久化消息 ID、UI 组件实例 ID、Runtime Session ID 五重解耦与原子晋升 | 纯 ES2022，零 DOM/Vue/React |
| [`src/session/reconcilerSessionManager.ts`](../../../../packages/intelligent-ui-reconciler/src/session/reconcilerSessionManager.ts) | 多会话隔离、事件目标代际校验、Worker 崩溃恢复协调、快照恢复生成与 9 维生命周期资源计量 | 纯 ES2022，零 DOM/Vue/React |
| [`src/testing/mutationHooks.ts`](../../../../packages/intelligent-ui-reconciler/src/testing/mutationHooks.ts) | 生产默认全 `false`、与业务逻辑解耦的 `M01`–`M29` 故障注入开关表 | 纯 ES2022 |

---

## 4. 关键架构取舍（Rejected Alternatives）`[PROJECT_DECISION]`

1. **拒绝依赖 React Reconciler 或 Vue 3 `patchKeyedChildren` 内部虚拟 DOM**：
   直接调用 React/Vue 运行时不仅引入框架强耦合、破坏跨平台原生渲染协议（`IUI-ARCH-012`），且无法将模型 `runtimeRevision` 因果水位线、QuickJS 事务回滚重同步及流式未闭合节点 `TRANSITION_COMPLETION` 状态机纳入统一确定性协议。
2. **拒绝信任 `changedNodeIds` 作为增量正确性证明**：
   Phase 03 的 `changedNodeIds` 仅是粗粒度指纹提示（在仅重排、节点删除或未键控动态子树变化时可能为空或遗漏）。本阶段仅依赖不可变对象引用同一性（`latestRawRefs.get(scopedId) === nextRawNode` 且无待回滚属性重同步）执行安全子树短路，对 `changedNodeIds` 的遗漏、冗余、乱序与全空保持 100% 结果不变。
3. **拒绝建立与 Runtime 争夺控制权的第二套业务状态存储**：
   Reconciler 绝不复制或接管模型的 `state()` / `derived()` 业务变量计算；Tier B（`SafeRuntimeEvaluationOutput`）始终是唯一业务真值源，Tier C 仅在有明确因果证据（IME 未结束、Pointer 拖拽未释放、特定 `dispatchSeq` 尚未收到 Worker 回执）的极短窗口内保护在途受控属性不被旧流式快照回写。
