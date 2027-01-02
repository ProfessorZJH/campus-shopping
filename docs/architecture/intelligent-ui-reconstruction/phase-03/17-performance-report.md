# 17 — 真实浏览器性能测量与资源生命周期可观测性报告

## 1. 测试环境与口径声明

- **`[OPENAI_PUBLIC_FACT]`**：客户端隔离运行时在后台执行生成程序并向渲染层投递更新，避免阻塞用户交互。
- **`[ENGINEERING_INFERENCE]`**：性能基准必须与功能测试解耦，严格区分沙箱事务回滚耗时、用户感知总耗时（含超时时间片等待）以及外部看门狗强杀重建 Worker 的灾难恢复耗时，严禁将纯 VM/Worker 往返耗时冒充正式商城端到端 `Event-to-Paint`。
- **`[PROJECT_DECISION]`**：本报告全部数据由独立基准脚本 [run_browser_performance_benchmark.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/run_browser_performance_benchmark.mjs) 配合严格回滚回执校验器 [rollbackSampleValidator.mjs](../../../../scripts/intelligent-ui-reconstruction/phase-03/src/rollbackSampleValidator.mjs) 在真实 Chromium + Dedicated Web Worker + QuickJS-NG WASM 拓扑下实测生成，**100% 保留全部原始样本，零异常值剔除，严禁将缺失 `rollbackRecoveryMs`（`null`/`undefined`）或非 `ROLLED_BACK` 回执默认补记为 `0 ms`**：
  - **浏览器与运行时**：`Chromium 148.0.7778.96` -> `Dedicated Web Worker` -> `QuickJS-ng 0.12.1 WASM`（`528,551` B）
  - **主机与 Node 环境**：`13th Gen Intel(R) Core(TM) i5-13500HX`（20 逻辑核）、`win32 x64`、`Node.js v22.16.0`
  - **计时精度说明**：Chromium 浏览器 `performance.now()` 遵循浏览器安全规范的 `100 µs`（`0.1 ms`）时钟粒度；只有当回执满足 `status === 'ROLLED_BACK'`、预期诊断码匹配、回滚后响应式状态与普通闭包探针均恢复且 `typeof rollbackRecoveryMs === 'number' && Number.isFinite(rollbackRecoveryMs) && rollbackRecoveryMs >= 0` 时，才作为有效样本计入（真实量化为 `0.0 ms` 的有效样本与无效 `null`/`undefined` 严格区分）。
  - **阶段边界声明**：正式商城端到端 `Event-to-Paint` 验收归属 **Phase 06**；除普通健康事务回滚遵循 `< 15 ms` 冻结目标外，其余无冻结阈值的指标均如实建立诚实基线。

---

## 2. 核心延迟指标实测汇总表（来自 [performance-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/performance-report.json)）

| 指标名称 | 计时起点 | 计时终点 | 样本量 `N` | 预热次数 | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | 失败次数 | 阈值/判定 |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `wasm_load_ms` | Worker `QuickJsWasmEngine.create()` 开始 | QuickJS-NG WASM 实例化、Worker 全局自锁与 C 探针校验完成 | `30` | `3` | `9.0` | `26.3` | `35.1` | `35.1` | `0` | 基线已建立 |
| `worker_cold_start_ms` | 主线程 `new BrowserRuntimeHost().ensureReady()` | Dedicated Worker 创建 + WASM 加载 + `WORKER_READY` 返回主线程 | `30` | `3` | `35.6` | `59.0` | `61.2` | `61.2` | `0` | 基线已建立 |
| `worker_warm_session_start_ms` | 热 Worker 上调用 `host.createSession()` | 独立 `QuickJSRuntime` + `QuickJSContext` + ABI 协调器就绪 | `35` | `5` | `5.5` | `5.9` | `6.0` | `6.0` | `0` | 基线已建立 |
| `first_fragment_register_ms` | 首个含 `scope_logic` 的增量补丁送入 Worker | 片段静态预检 + QuickJS 编译注册 + 单次状态初始化完成 | `35` | `5` | `0.9` | `1.2` | `1.3` | `1.3` | `0` | 基线已建立 |
| `first_interactive_node_ready_ms` | 创建会话并推入首帧流式分片 | 首个 `<Button>` 节点完成求值且 `events.onClick.ready === true` | `35` | `5` | `9.6` | `10.2` | `10.4` | `10.4` | `0` | 基线已建立 |
| `incremental_patch_load_ms` | 单帧 `host.applyPatchEnvelope()` 发送 | Worker 增量合并求值并返回 `SafeRuntimeEvaluationOutput` | `213` | `71` | `0.5` | `1.1` | `1.8` | `2.2` | `0` | 基线已建立 |
| `single_discrete_click_worker_roundtrip_ms` | 主线程 `host.dispatchEvent(discrete_barrier)` | 主线程收到 `COMMITTED` 回执（非 Phase 06 正式商城 Event-to-Paint） | `60` | `10` | `3.2` | `4.6` | `7.7` | `7.7` | `0` | 基线已建立 |
| `slider_high_freq_burst_per_event_ms` | 连续突发 10 次 `continuous_coalesceable` 滑块事件入队 | 10 份回执全部完成（折算单事件均值耗时） | `40` (400 事件) | `5` | `9.44` | `12.08` | `13.07` | `13.07` | `0` | 基线已建立 |
| `derived_topological_recompute_ms` | 状态写入触发 3 层菱形拓扑 `Derived` 重算开始 | 受影响 `Derived` 与依赖属性在 QuickJS 内全部求值完毕 | `60` | `10` | `1.6` | `2.3` | `2.6` | `2.6` | `0` | 基线已建立 |
| `transaction_commit_ms` | 3 状态 `batch()` 两阶段事务暂存启动 | 动态属性验证 + 派生拓扑更新 + `COMMIT_STAGED_TX` 原子提交完成 | `60` | `10` | `1.1` | `2.4` | `2.6` | `2.6` | `0` | 基线已建立 |
| `healthy_checkpoint_save_ms` | 提交后 `captureHealthyCheckpoint()` 开始 | 纯 JSON `HealthyRuntimeCheckpoint`（含闭包单元格与对象图）更新完成 | `60` | `10` | `0.3` | `0.4` | `0.6` | `0.6` | `0` | 基线已建立 |
| `normal_exception_execution_ms` | Worker 开始执行抛错事件 handler | 捕获运行期异常（进入回滚前） | `50` | `5` | `0.2` | `0.4` | `0.5` | `0.5` | `0` | 独立分项报告 |
| **`normal_exception_rollback_recovery_ms`** | **检测到运行期异常时刻** | **`ABORT_STAGED_TX` 完成且状态、捕获参数与普通闭包探针复验恢复就绪** | `50` | `5` | **`0.1`** | **`0.3`** | **`0.3`** | **`0.3`** | `0` | **PASS (`< 15 ms`, 零补零)** |
| `normal_exception_user_perceived_total_ms` | 主线程点击抛错按钮入队 | 主线程收到回滚诊断回执完整往返耗时 | `50` | `5` | `1.3` | `2.3` | `2.5` | `2.5` | `0` | 独立报告 |
| `cpu_timeout_execution_ms` | Worker 开始执行死循环事件 handler | `150 ms` QuickJS CPU 中断触发时刻 | `15` | `3` | `150.4` | `150.7` | `150.7` | `150.7` | `0` | 真实中断证明 |
| **`cpu_timeout_rollback_recovery_ms`** | **`150 ms` 中断触发并检测到超时失败时刻（不含前置 150ms 等待）** | **健康检查点状态、捕获参数与普通闭包探针复验恢复完成** | `15` | `3` | **`0.2`** | **`0.3`** | **`0.3`** | **`0.3`** | `0` | **PASS (`< 15 ms`, 零补零)** |
| `cpu_timeout_user_perceived_total_ms` | 主线程点击死循环按钮入队 | `150 ms` 时间片耗尽 + 回滚完成 + 主线程收到诊断回执 | `15` | `3` | `152.3` | `152.9` | `152.9` | `152.9` | `0` | 独立报告 |
| `worker_forced_watchdog_disaster_recovery_ms` | 外部 Host Watchdog 判定 Worker 卡死并执行 `worker.terminate()` | 新 Worker 启动 + WASM 重载 + 多会话状态与闭包行为从健康检查点恢复可交互 | `15` | `2` | `334.4` | `343.4` | `343.4` | `343.4` | `0` | 独立灾难恢复基线 |
| `first_post_recovery_interaction_ms` | Worker 灾难恢复刚完成后的首笔 `host.dispatchEvent` | 恢复后的工厂闭包 `fn = make(0)` 真实调用并返回 `COMMITTED` 回执 | `15` | `2` | `6.4` | `8.3` | `8.3` | `8.3` | `0` | 恢复后首笔健康交互 |

### 2.1 Worker 灾难恢复 8 阶段耗时分布（R2 新增可观测拆解，`N = 15`, 预热 `2`）

| 阶段指标 | 阶段职责 | Min (ms) | P50 (ms) | P95 (ms) | Max (ms) | Mean (ms) | 失败次数 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `worker_spawn_and_rpc_connect_ms` | 旧 Worker 终止 -> 新 Dedicated Worker 启动并连接 `INIT_WORKER` RPC | `98.4` | `105.5` | `110.8` | `110.8` | `105.20` | `0` |
| `recovery_wasm_load_ms` | 新 Worker 实例化 `528,551` B QuickJS-NG WASM 并锁死全局网络/存储 | `37.0` | `42.8` | `45.8` | `45.8` | `42.74` | `0` |
| `recovery_program_fragment_recompile_ms` | 重新编译注册全部已提交 `ProgramFragment`（懒初始化不重跑工厂表达式） | `38.9` | `49.1` | `55.5` | `55.5` | `48.91` | `0` |
| `recovery_state_slot_restore_ms` | 恢复已提交 `state()` 槽位与拓扑 `Derived` 计算值 | `0.9` | `1.1` | `1.3` | `1.3` | `1.10` | `0` |
| `recovery_closure_environment_restore_ms` | 恢复词法单元格、共享对象图、具象化工厂闭包并完成 `VERIFY_RESTORED_BEHAVIOR` | `3.7` | `4.9` | `6.1` | `6.1` | `4.94` | `0` |
| `recovery_resource_binding_restore_ms` | 恢复只读目录快照与 `resource()` 槽位单调版本绑定 | `0.1` | `0.2` | `0.3` | `0.3` | `0.16` | `0` |
| `recovery_event_rebind_and_tree_eval_ms` | 重绑静态/动态事件并求值输出 `SafeRuntimeEvaluationOutput` | `14.9` | `15.9` | `16.7` | `16.7` | `15.82` | `0` |
| `recovery_first_healthy_interaction_ms` | 恢复后首笔离散点击调用恢复后的工厂闭包 `fn = make(0)` 并提交 | `4.9` | `6.4` | `8.3` | `8.3` | `6.42` | `0` |

---

## 3. 四层内存统计与 100 周期句柄零泄漏趋势

- **主线程长任务监控（`PerformanceObserver('longtask')`）**：全程实测 **`mainThreadLongTaskCount = 0`**（所有 QuickJS 编译、求值与 `150 ms` 死循环均隔离于 Dedicated Web Worker 内，主线程零阻塞）。
- **四层内存严格区分**：
  1. **QuickJS VM 内部堆（`quickjsVmHeapUsedBytes`）**：单会话活跃实测 `349,482` B（`~341.3 KiB`，含 R1/R2 统一词法参数单元格、闭包注册表与事务化闭包堆），硬性上限 `16,777,216` B（`16 MiB`）。
  2. **WebAssembly 线性内存（`wasmLinearMemoryBytes`）**：全程稳定在初始 `16,777,216` B（`256` 页 = `16 MiB`），Worker 级硬上限 `48 MiB`（`768` 页）。
  3. **Worker 宿主 V8 堆（`workerHostJsHeapUsedBytes`）**：在公开该字段的运行时环境中独立采样，不与 QuickJS VM 16 MiB 堆混同。
  4. **浏览器进程总内存**：包含 Chromium 渲染进程、网络栈与合成器开销，**绝不将 QuickJS VM `16 MiB` 配额错误声称为浏览器进程总内存 `16 MiB`**。

| 生命周期循环轮次 | 活跃 `quickjsVmHeapUsedBytes` | `wasmLinearMemoryBytes` | 销毁后 `liveVmCount` | 销毁后 `liveContextCount` | 销毁后 `liveHandleCount` | 累计已显式释放句柄数 `disposedHandleCount` |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Cycle `1` | `349,482` B | `16,777,216` B | `0` | `0` | `0` | `241` |
| Cycle `20` | `349,482` B | `16,777,216` B | `0` | `0` | `0` | `1,381` |
| Cycle `40` | `349,482` B | `16,777,216` B | `0` | `0` | `0` | `2,581` |
| Cycle `60` | `349,482` B | `16,777,216` B | `0` | `0` | `0` | `3,781` |
| Cycle `80` | `349,482` B | `16,777,216` B | `0` | `0` | `0` | `4,981` |
| Cycle `100` | `349,482` B | `16,777,216` B | `0` | `0` | `0` | `6,181` |

100 轮完整创建 -> 加载程序 -> 事件交互 -> 销毁会话循环后，活跃 QuickJS VM 堆保持 **`349,482` B（0 字节漂移）**，销毁后存活 VM / Context / Handle 恒为 **`0`**，不存在任何线性句柄泄漏。

---

## 4. 原始数据产物与复现命令

- **原始 JSON 报告（含 100% 原始样本数组与 8 阶段 Worker 恢复拆解）**：[performance-report.json](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/performance-report.json)
- **原始 CSV 样本明细（1,003 条单次采样记录）**：[performance-samples.csv](../../../../scripts/intelligent-ui-reconstruction/phase-03/results/performance-samples.csv)
- **复现命令**：
  ```bash
  node scripts/intelligent-ui-reconstruction/phase-03/src/run_browser_performance_benchmark.mjs
  ```
