# 19 · 已知局限性与未提前跨越的阶段边界（诚实披露）

遵循工程实事求是原则，现将本阶段（Phase 04）的真实算法适用边界、自动化测试固有限制以及按 13 阶段治理路线留待后续阶段实施的能力逐项如实披露 `[PROJECT_DECISION]`：

## 1. 全量树反序列化输入下的线性读取成本

- **客观事实**：Phase 03 隔离运行时通过 Worker `postMessage` 传回的 `SafeRuntimeEvaluationOutput.evaluatedNodes` 在跨线程结构化克隆（`structuredClone`）后，每个批次为全新的 JS 对象图引用。在此条件下，尽管 `ReconcilerNodeIndex` 节点查找为平均 $O(1)$ 且产出的 `UiPatchBatch` 仅包含变化的 $O(k)$ 条增量操作（例如 `1,024` 节点单叶文本更新仅产出 `1` 条 `UPDATE_TEXT`、`1,259 B`，五轮 `P95 = 0.9748 ms`），Reconciler 仍需以 $O(N_{\text{visited}})$ 线性扫描一次输入树以识别哪些叶子发生了变化。
- **优化路径**：仅在同线程传入共享不可变子树引用时 `latestRawRefs` 可实现 $O(1)$ 整棵子树引用短路（如 `09_full_tree_no_change` `inputNodesVisited = 1`）；若未来 Phase 11 需要在超大规模树上消除跨 Worker 全树克隆，可在 Phase 03→04 契约 v1.1 引入运行时细粒度 CoW 子树脏路径增量输出。在当前生产配额（`maxNodesPerTree <= 2048`、`maxDynamicSubtreeNodes <= 512`）下，`1,024` 节点单叶协调 `P95 = 0.9748 ms` 远低于 `8 ms` 帧预算。

## 2. 自动化浏览器测试中的中文 IME 合成事件边界

- **客观事实**：场景 `B04` 在真实 Chromium `148` 的 `<input>` 元素上验证了 `compositionstart -> compositionupdate -> compositionend` 期间并发到达模型流式补丁时的组合串保护与上屏提交，但该测试使用的是浏览器标准 `CompositionEvent` 派发，**不等同于**真实用户在 Windows / macOS / 移动端调用操作系统原生拼音输入法候选框的人工测试。后续正式商城全链路集成验收（Phase 06 / Phase 12）仍应保留操作系统原生输入法手工冒烟核验。

## 3. 无显式 `key` 动态交互列表在兄弟增删时的语义身份不可判定性

- **客观事实**：当模型编写动态列表且未提供显式 `key` 时，若列表仅更新属性而长度不变，槽位身份可稳定维持；但若列表头部或中间发生元素插入/删除导致无 `key` 交互控件（如 `<Input>`）发生位置平移，没有任何通用协调算法能在不借助业务主键的前提下从数学上区分“原第 0 项被删除”还是“原第 1 项被删除并改了值”。本阶段对此制定了明确的保守失效策略（清除平移无 `key` 交互控件未绑定的瞬态焦点/选区并发出 `IUI-RC-UNKEYED-003` 诊断），并在 Phase 07/10 提示词与组件规范中要求动态列表绑定稳定业务 `key`。

## 4. 未提前完成的后续阶段职责（严守 Gate O 与 13 阶段路线）

1. **正式商城 `Guide.vue` / `GuideConversation.vue` 默认生产引擎尚未切流（属 Phase 06 / Phase 09）**：
   本阶段已通过 `MessageIdentityCoordinator` 与真实 `vue@3.5.45` 集成宿主完整复现并解决了 `stream-*` / `blk-iui-*` 转 `msg-*` / `art-1` 的重挂载根因（实测 `unmounts = 0`），但按 **Gate O** 要求未改动线上默认生产 `Guide.vue` 代码。
2. **29 个启用原子组件的完整 Vue 3 7 皮肤视觉设计系统尚未建设（属 Phase 05）**：
   本阶段测试宿主仅实现了面向协调语义、焦点选区、拖拽、滚动与生命周期验证的最小真实原生控件映射，完整的零属性高审美 Vue 3 原生原子组件库与多视口（`1440 / 390 / 360`）7 套皮肤视觉系统归属 **Phase 05**。
3. **异步资源提前预取回填与受控 `HtmlSandbox` 隔离扩展尚未开放（属 Phase 08）**：
   `HtmlSandbox` 在本阶段继续保持显式拦截隔离。
