# 19 · Phase 03 已知边界、有意延期项与代码审计注记

- **阶段标识**：`Phase 03 — Isolated JavaScript Runtime`
- **关联架构文档**：[02-runtime-architecture-adr.md](./02-runtime-architecture-adr.md)、[12-quotas-and-watchdog.md](./12-quotas-and-watchdog.md)、[14-handle-lifecycle-and-memory.md](./14-handle-lifecycle-and-memory.md)、[18-phase-04-reconciler-contract.md](./18-phase-04-reconciler-contract.md)、[14-phase-roadmap.md](../phase-00/14-phase-roadmap.md)
- **事实与决策分层声明**：本文件严格采用 `[OPENAI_PUBLIC_FACT]`、`[ENGINEERING_INFERENCE]` 与 `[PROJECT_DECISION]` 三层标签区分公开事实、工程推理与本阶段主动裁剪决策。

---

## 1. 跨阶段有意延期项（Intentional Deferrals）

以下能力按 [14-phase-roadmap.md](../phase-00/14-phase-roadmap.md) 的 13 阶段治理路线有意不在 Phase 03 提前建设，严禁误判为已完成：

| 延期目标阶段 | 能力边界 | 分层标签 | 本阶段当前状态与交接基线 |
| :---: | :--- | :---: | :--- |
| **Phase 04** | 完整层次化树 Reconciler、`Map<ScopedNodeId, NodeEntry>` $O(1)$ 索引、LIS 兄弟最小移动重排、正式 UI Patch Protocol 与组件焦点/光标保持 | `[PROJECT_DECISION]` | Phase 03 仅输出不可变 `SafeRuntimeEvaluationOutput`（`iui-runtime-output/1.0`）与粗粒度 `changedNodeIds`；未实现增量 DOM/树 diff 引擎。 |
| **Phase 05** | 纯 Vue 3 原生零属性默认值原子组件设计系统、7 套主题 Token 与窄屏自适应适配 | `[PROJECT_DECISION]` | `packages/intelligent-ui-runtime` 保持零 DOM / 零 Vue / 零 React；`runtimePropValidator.ts` 不承担组件视觉或 `[min, max]` UI 交互钳制。 |
| **Phase 06** | 正式商城 SSE 全链路串联、跨帧 `MessageCausalQueue` 端到端接线、流中 `event: done` 零重挂载迁移与 `Event-to-Paint` 门禁 | `[PROJECT_DECISION]` | Phase 03 仅在运行时包内提供会话级因果队列与事件回执，未接入正式商城页面 `Guide.vue` 或切流默认引擎。 |
| **Phase 07** | OpenAI 真实模型 L2/L3 端到端生成评测、提示词迭代与盲测回归 | `[OPENAI_PUBLIC_FACT]` / `[PROJECT_DECISION]` | OpenAI 公开了三层架构思路，但未公开闭源后训练权重细节；Phase 03 仅以编译产物与合成/反作弊语料验证运行时本身。 |
| **Phase 08** | 正式服务端异步资源并发调度器、布局稳定性（CLS）骨架控制与双层隔离 `<IsolatedHtmlFrame>` 逃生舱 | `[PROJECT_DECISION]` | Phase 03 已完成单调 `resourceVersion` 槽位绑定、乱序保护与预取去重发射；尚未接入服务端真实并发调度与隔离 HTML Frame。 |
| **Phase 09** | Java 17 / MySQL 8.0 正式商城确认加购接线、`drf-sig-v3` 签名验证闭环及 `AiEnginePort.java` 诊断透传修复 | `[PROJECT_DECISION]` | Phase 03 仅输出不可写的 `CommerceDraftIntentRecord`（`authoritativeWriteAllowed: false`、`requiresUserConfirmation: true`）；零真实交易写入能力。 |
| **Phase 10–12** | 视觉审美与克制边界、弱网/长会话压测、大规模红队测试及综合独立验收（获批后才允许讨论切流与退役 OpenUI/React） | `[PROJECT_DECISION]` | Phase 00–11 严格保留现网 OpenUI / React 兼容路径不动。 |

---

## 2. 引擎与运行时固有边界（Code-Grounded Limitations）

### 2.1 Emscripten WASM 线性内存“只增不缩”页语义

- **标签**：`[ENGINEERING_INFERENCE]` + `[PROJECT_DECISION]`
- **源码依据**：[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts)（`INITIAL_WASM_LINEAR_MEMORY_BYTES = 16 MiB`、`HARD_MAX_WASM_LINEAR_MEMORY_BYTES = 48 MiB`）。
- **边界说明**：WebAssembly 线性内存一旦通过 `wasmMemory.grow()` 扩张页数，即使 `JS_FreeRuntime` 释放了内部全部 QuickJS C 堆字节，`wasmLinearMemoryBytes` 也不会归还操作系统（仅保留供后续新建 VM 复用）。因此单 Worker 硬性限制在 **`<= 48 MiB`**；当出现极少数重型会话触发线性内存高位驻留时，彻底释放操作系统页需依赖销毁并重建该 Dedicated Web Worker。

### 2.2 墙钟 CPU 中断与跨平台抖动

- **标签**：`[ENGINEERING_INFERENCE]`
- **源码依据**：[quotasAndLimits.ts](../../../../packages/intelligent-ui-runtime/src/limits/quotasAndLimits.ts)、[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts)。
- **边界说明**：默认 `cpuTimeSliceMs = 150 ms` 基于 `performance.now()` 墙钟时间片判断；当宿主 CPU 遭受剧烈 OS 调度抢占或 GC 停顿时，极端情况下可能对接近边界的合法脚本触发误中断（可通过 `maxInterruptPollsPerEval` 做确定性测试）。精确指令计数器替代方案仍在后续跨平台压测中评估。

### 2.3 Worker 宿主内存指标跨环境差异

- **标签**：`[ENGINEERING_INFERENCE]`
- **源码依据**：`measureMemoryBreakdown()`（[quickjsEngine.ts](../../../../packages/intelligent-ui-runtime/src/sandbox/quickjsEngine.ts)）。
- **边界说明**：Chromium 非标准 `performance.memory.usedJSHeapSize` 在部分浏览器配置或隔离上下文中可能不可用，此时 `workerHostJsHeapUsedBytes` 如实返回 `null`；`16 MiB` 配额始终仅指第 1 层 `quickjsVmHeapUsedBytes`。

### 2.4 源码审计发现的局部待加固项（不影响当前核心安全不变量）

- **标签**：`[ENGINEERING_INFERENCE]`
- **如实披露**：
  1. **`DISPOSE_REALM` 遗留引用**（[quickjsAbiBootstrap.ts](../../../../packages/intelligent-ui-runtime/src/abi/quickjsAbiBootstrap.ts) 第 1861 行）：`draftIntents.length = 0;` 引用了未在该闭包声明的标识符，导致 `DISPOSE_REALM` 抛 `ReferenceError`（被 `outerErr` 捕获）而跳过第 1862 行 `catalogById.clear()`。由于紧接着会执行 `coordinatorHandle.dispose()`、`ctx.dispose()` 与 `rt.dispose()` 销毁整块 Realm，不会产生跨会话泄漏，但后续维护应删除该行。
  2. **动态 `text` / `fragment` 节点 ID 前缀**（[runtimeSessionEngine.ts](../../../../packages/intelligent-ui-runtime/src/program/runtimeSessionEngine.ts) `convertDynamicVNode()`）：动态文本与片段节点当前使用 `${scopeId}/dynText:${depth}:${idxInParent}` 与 `${scopeId}/dynFrag:${depth}:${idxInParent}`，同 `scopeId` 下异父同深同序节点存在撞车风险，Phase 04 建索引时需改用真实父元素 `nodeId` 作为前缀。
  3. **跨 Worker 重启的 `revokedEventIds` 持久化**：`HealthyRuntimeCheckpoint` 当前未顶层持久化已撤销事件 ID 集合；路径 C（Worker 强杀重启）依赖 `manifestSnapshot` 中的未退休片段重建活跃事件表，后续加固可显式镜像该集合以增强跨重启防御。
  4. **诊断文件注释与实际错误码数量**：[runtimeDiagnostics.ts](../../../../packages/intelligent-ui-runtime/src/diagnostics/runtimeDiagnostics.ts) 顶部注释仍提及“12”类错误码，实际导出并实现为 **13** 个错误码（新增 `IUI-RT-BOUNDARY-013`）。
  5. **Node 环境下的 `workerSelfLock.ts`**：`isDedicatedWorkerGlobal()` 在 Node.js 中默认返回 `false` 以避免封锁测试运行器自身的网络/模块能力；生产安全属性必须以浏览器真实 `DedicatedWorkerGlobalScope`（及 `forceInNonWorker: true` 单测）下的自锁报告为准。
