# GenUI Ω Rebuild · Phase 03 客户端隔离执行运行时规范

> **前置基线**：PR `#147`（`codex/genui-rebuild-phase-02`，提交 `620255de`，CI 全绿）  
> **最高优先级架构依据**：Andrew Chen & Ethan Kay, [*How we built Intelligent UI in ChatGPT*](https://openai.com/index/how-we-built-intelligent-ui/)（OpenAI, 2026-12-18）

---

## 1. 与 OpenAI 公开架构对照（严格区分公开事实与自主设计）

| 能力域 | OpenAI 官方公开事实（2026-12-18） | Phase 03 自主工程实现（**不宣称为 OpenAI 内部实现**） |
|---|---|---|
| **隔离客户端运行时** | 客户端 JS 运行时在独立沙箱中执行编译程序，隔离于主站权限，仅通过受限 API 发起动作 | `genui/runtime/quickjsSandbox.ts`（QuickJS-NG WASM）+ `sandbox.worker.ts`（Dedicated Web Worker），零宿主 DOM/`window`/`document`/`fetch`/Cookie/`localStorage`/`IndexedDB` |
| **跨更新状态保持** | 流式更新期间保持组件身份与用户交互状态，不重置滑块等控件 | 延续五维 `StateIdentity` 与语义 `var:<name>` 状态键；新增 `exportCheckpoint` / `restoreFromCheckpoint` 实现 Worker 故障恢复与空闲休眠零状态丢失 |
| **多消息隔离与调度** | 官方未公开内部 Worker 数量、优先级队列或休眠策略 | `genui/runtime/scheduler.ts`：默认 2 通道有界 Worker 池（`interactive` / `streaming` 故障隔离）、三级优先级队列（事件 `0` > 控制/资源 `1` > 流式加载 `2` + 同消息合帧）、LRU 休眠与空闲回收 |
| **协议兼容性扩展** | — | 在 `genui-proto/1.0.0` 下仅做**向后兼容的可选字段扩展**：`RenderInstruction.executionStats?` 与 `PROTOCOL_LIMITS.maxEventsPerMessage = 128`（零破坏变更） |

---

## 2. 执行效率诚实边界（哪些已增量复用，哪些仍需重新执行）

| 执行阶段 | Phase 03 真实行为 | 测量字段 |
|---|---|---|
| **重复相同版本更新** | **完全跳过**（零 `evalCode`、零重渲染） | `executionStats.mode = 'idempotent_skip'` |
| **用户点击 / 滑块 / 输入事件** | **复用已编译程序函数**（**零 `evalCode`**，仅执行回调与树构建） | `executionStats.mode = 'cached_event_rerender'`（实测 P50 **`0.244 ms`**） |
| **异步资源回填** | **复用已编译程序函数**（零 `evalCode`） | `executionStats.mode = 'cached_event_rerender'` |
| **新 `programVersion` 代码变更** | 仍需对新装配的 `__program` 执行 `evalCode`（`full_eval`），但持久保留 `__state` | `executionStats.mode = 'full_eval'`（实测样本 `3.766 ms`） |
| **Worker 崩溃恢复 / 休眠唤醒** | 在新 Isolate 中注入 JSON `stateJson`/`resourcesJson` 检查点并恢复程序 | `executionStats.mode = 'snapshot_restored'`（实测 `3.481 ms`） |

---

## 3. 多层安全防护与异常处理

1. **静态层**：Phase 02 服务端 Babel AST 安全检查（零客户端 Babel）。
2. **语言沙箱层**：QuickJS-NG 独立 Realm + `Object.freeze(Object.prototype/Array.prototype)` + 默认拒绝 Capability Broker。
3. **线程隔离层**：Dedicated Web Worker，与宿主页面内存/DOM/凭据完全隔离。
4. **资源预算层**：CPU 中断（150ms）、内存硬上限（16MB）、栈深度上限（512KB）、宿主 watchdog（600ms）。
5. **输出验证层**：组件/属性/事件白名单、最大树深度 16、最大节点数 512、**最大事件数 128**、Wire 256KB。
6. **原子回滚与有限重试**：事件运行异常调用 `abortStaged()` 完整回滚状态并保留上一有效 UI；Worker 恢复重试上限 `maxRecoveryRetries = 2`（严禁无限重试）。

---

## 4. 可复现性能与内存基准（Node v22.16.0，实测无伪造）

命令：`cd genui && npm run bench:runtime`（原始 JSON：`var/verify/genui-rebuild-phase03/runtime-benchmarks.json`）。

| 指标 | 实测值 |
|---|---|
| WASM 冷启动耗时 | `10.63 ms` |
| 单次 `full_eval` 样本耗时 | `3.766 ms` |
| 100 次 `cached_event_rerender`（零 `evalCode`） | P50 **`0.244 ms`** / P95 `0.568 ms` / P99 `3.443 ms` |
| Checkpoint 导出 + 休眠耗时 | `1.529 ms` |
| Checkpoint 恢复耗时 | `3.481 ms` |
| 并发 Isolate RSS 曲线（1 / 5 / 10 / 20） | `94.18` / `97.10` / `100.71` / `107.75 MB`（边际约 `0.71 MB`/Isolate） |
| 全部销毁后活跃 Isolate 数 | **`0`**（RSS `107.80 MB` 为 Emscripten 线性内存高水位，需空闲回收 `recycleIdleWorkers()` 归还操作系统） |
| 浏览器 Worker IPC 往返与 DOM 绘制代理 | `notMeasuredInNodeHarness`（已在真实 Chromium E2E 完成功能与状态一致性验收） |
