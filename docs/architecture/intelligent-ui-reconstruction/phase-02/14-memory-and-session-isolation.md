# 14 · 多会话并发隔离、生命周期与内存稳定性报告

测试脚本：[`run_complexity_and_memory.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_complexity_and_memory.mjs)、[`tests/sessionIsolationAndLimits.test.ts`](../../../../packages/intelligent-ui-compiler/tests/sessionIsolationAndLimits.test.ts)。
原始结果：[`complexity-and-memory-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/complexity-and-memory-report.json)。

## 1. 100 会话多租户交错并发隔离验证

覆盖 Section 24 全部 10 项生命周期与隔离场景：

1. **测试构造**：同时创建 **100 个活跃 `CompilerSession`**（分布在 5 个不同 `tenantId: tenant_0..tenant_4` 与 20 个 `conversationId`），所有会话**故意使用完全相同的状态变量名 `sharedName`、派生名 `derivedVal` 与组件 `localKey="same-local-key"`**，但各自绑定不同的初始数值 `i * 10`（`0, 10, ..., 990`）。
2. **交错推入与异常取消混合**：按轮询顺序在 100 个会话之间交错推入 3 轮流式分片；第 4 轮中每第 10 个会话调用 `cancel()` 模拟异常中断，其余 90 个会话调用 `finish('EOF_NORMAL')`。
3. **验证结果**：
   - `concurrentInterleavedSessionsChecked = 100`
   - **`isolationFailures = 0`**（A 会话的源码、状态初始值、诊断、节点 ID 与资源 ID 零泄漏至 B 会话；被取消会话正常产出 `SESSION_CANCELLED` 终结信封且不影响相邻会话）。
   - **共享缓存边界审计**：进程级唯一共享对象为 `Object.freeze` 冻结的 `LoadedComponentRegistry`（仅含静态组件 Schema 与版本号，与用户输入 100% 无关）。

## 2. 120 轮连续 `64KiB` 编译-销毁内存趋势（含 `--expose-gc` 检查点）

为避免用单次 GC 前后的 RSS 差值武断宣称“绝对零泄漏”，基准连续执行 **120 轮完整的 `64KiB` 多卡片流式编译 + `finish('EOF_NORMAL')` + `session.dispose()`**（累计处理 `7.68 MiB` 原始输入与超过 `126,000` 个 AST 节点），并在固定迭代检查点触发 V8 GC 记录托管堆与进程内存趋势：

| 检查点 | `heapUsedBytes` | `heapTotalBytes` | `rssBytes` | `externalBytes` |
| :--- | ---: | ---: | ---: | ---: |
| 初始基线（Iteration 0） | `13,374,392` (12.75 MiB) | — | — | — |
| 第 1 轮销毁后 | `13,246,720` (12.63 MiB) | `56,766,464` | `172,941,312` | `13,296,883` |
| 第 20 轮销毁后 | `13,599,504` (12.97 MiB) | `56,766,464` | `157,900,800` | `10,347,763` |
| 第 40 轮销毁后（稳态起点） | `13,655,648` (13.02 MiB) | `56,766,464` | `157,904,896` | `10,347,763` |
| 第 80 轮销毁后 | `13,654,672` (13.02 MiB) | `51,261,440` | `151,220,224` | `6,415,603` |
| 第 120 轮销毁后（稳态终点） | `13,701,888` (13.07 MiB) | `51,523,584` | `153,309,184` | `6,415,603` |
| 全程未 GC 瞬时峰值 `peakHeapUsedBytes` | `41,969,744` (40.03 MiB) | — | — | — |

**内存趋势结论**：
- 从第 40 轮到第 120 轮（跨越 80 轮完整 `64KiB` 编译会话），V8 `heapUsed` 稳态平台期增量仅为 **`+46,240 B`（`+45.2 KiB`，平均每轮 `< 580 B` V8 JIT/字符串驻留波动）**，且 `rssBytes` 从 `172.94 MB` 收敛下降至 `153.31 MB`。
- 结合 `session.dispose()` 对解码页表、`jsxStack`、作用域符号表与诊断表的显式清空及 `SESSION_DISPOSED` 访问锁死单测，证实不存在跨会话累积的语法栈或文档级内存泄漏。
