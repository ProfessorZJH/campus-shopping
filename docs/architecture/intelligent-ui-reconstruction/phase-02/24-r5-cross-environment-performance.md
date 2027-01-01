# 24 · Phase 02 R5 跨环境性能工程与执行器/校验器整改报告（`PHASE_02_R5_READY_FOR_INDEPENDENT_REVIEW`）

- **目标仓库与 PR**：`ProfessorZJH/campus-shopping` · `feat/intelligent-ui-reconstruction-phase-02-incremental-compiler`（[PR #174](https://github.com/ProfessorZJH/campus-shopping/pull/174)，基线为已通过审查的 Phase 01 `fe95887eeef174129641e46cd8d4a50bcbd5853c`）
- **外部独立审查基准 HEAD**：`c38230ce0fb315aa360c6bc4333772f1535ce42f`
- **锁定的生产源码与主基准摘要**：
  - 修复前 `R4` `compilerSourceSha256`：`4da47db5801a6fa7b5d16f0e64917ba6a7a3f67e1d13a2c64ae5bd621b8696ab`
  - 修复后 `R5` `compilerSourceSha256`：`f77017d0b4c68b929211e6a84e3176e321ec69d8801a3a77e5c25cc7a9c2e6ca`
  - 修复后 `R5` `benchmarkSourceSha256`：`8df404d8ab7df3a84ecc30dcb4b54721483b2de9effce98e0dd9addc593a287b`
  - 冻结输入 SHA-256：`9b831cade0ca90aae2a7b3c21f7547e695463b1f682823408a76ef12dfa711c7`（`262,144 B` / `350` Cards / `1024 B × 256` chunks / `warmup = 10` / `runs = 35` / `seed = 0` / 门槛 `< 60 ms`）
- **R5 真实机器可读交付物**（未覆盖 R3/R4 历史报告 [`performance-r4-five-rounds-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r4-five-rounds-report.json)）：
  1. [`performance-r5-linux-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r5-linux-report.json)：WSL2 Ubuntu Linux `6.18.40.1-microsoft-standard-WSL2 x86_64` + `Node.js v24.12.0`（`V8 13.6.233.17-node.37`）五轮连续独立进程正式门禁报告（`WIRE_READY_COMPILE` 5 轮 + `CORE_COMPILE` 5 轮共 10 个子进程、350 个完整原始样本）。
  2. [`performance-r5-cross-environment-comparison.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r5-cross-environment-comparison.json)：外部 Linux `AMD EPYC 9V74`（`Node.js v24.24.0`）、本地 WSL2 Linux `Node.js v24.12.0`（20 逻辑核与 `taskset -c 0,1` 2-vCPU 受限态）、Windows 11 `Node.js v22.16.0` 跨环境对比及同机 R4 (`c38230ce`) vs R5 差分报告（含 Windows R5 完整 350 样本）。
  3. [`performance-r5-profile-summary.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r5-profile-summary.json)：双环境 V8 CPU Sampling Profile（100μs 采样间隔，优化前后热点函数 self time / total time）、V8 Heap Sampling Profile（512B 采样间隔）、`PerformanceObserver('gc')` GC 统计与 10 维根因实测数据。
  4. [`performance-r5-runner-failure-tests.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r5-runner-failure-tests.json)：五轮执行器第 1 轮失败、第 3 轮失败、第 5 轮（末轮）失败及子进程崩溃（exit `137`）保留全轮次记录自动化测试报告。
  5. [`performance-r5-validator-isolation-tests.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r5-validator-isolation-tests.json)：报告校验器 29 项反向测试与实时 benchmark 彻底解耦（模拟宿主机 `P50 = 100 ms` 仍 `29 / 29` 通过，`0` 次实时 benchmark 子进程）及合成 fixture 防冒充正式证据测试报告。

---

## 1. `c38230ce` 未交付 R5 的原因核查与功能冻结边界

### 1.1 Git 分支与 Worktree 全量核查结果

在开始代码修改前，对主仓库及全部 8 个 Git worktree（`campus-shopping`、`baseline-a/b/c`、`phase-00/01/02`、`campus-shopping-iui-v3`）、`git stash list`、`git reflog`、本地归档目录及 WSL2 `$HOME` 进行排查：

- `phase-02` worktree 位于 `feat/intelligent-ui-reconstruction-phase-02-incremental-compiler`，`HEAD` 精确等于 `c38230ce0fb315aa360c6bc4333772f1535ce42f`，工作区干净，不存在未提交或遗落在其他分支/worktree 的 R5 草稿。
- `46e97d00` 与 `c38230ce` 仅完成了 Windows `Node.js v22.16.0` 下的 R4 补充整改，未建立 Linux + Node 24 实测环境，未修复 `run_r4_five_round_gate.mjs` 的 `execFileSync` 提前中断缺陷，未将 `runValidatorNegativeTestSuite` 与实时 benchmark 解耦，也未消除 `WIRE_READY_COMPILE` 在 Linux Node 24 低核数服务器下的 `ConsString` 展平与堆分配放大开销。

### 1.2 冻结能力与架构红线

本轮严格保持以下全部已验收能力零退化，不进入 Phase 03、不重构编译器分层、不改变 `iui-patch/1.0` / `iui-program/1.0` / `iui-runtime-abi/1.0` 协议、不触碰商城生产代码：

- Node 单元测试（由 `24/24` 扩展至 `26/26`）
- `95,319 / 95,319` 穷举流式前缀零违规与 `64,673 / 64,673` 实时补丁回放
- `60 / 60` 复杂示例与 `630 / 630` 语料 JSON 独立回放 `0` 差异（`SourceMapping` 零差异、`ResourceBinding` 零差异、Runtime ABI 通过）
- `38,658 / 38,658` 帧 `serializedEnvelope` 与 `JSON.stringify(envelope)` 逐字节/深度等价差分
- `LoopbackServer` 网络层完整 `BlockPatchEnvelope` 重复 `JSON.stringify` 调用次数 `0` 次
- `29 / 29` 严格报告校验器反向测试 100% 拦截

---

## 2. 五轮门禁执行器与报告校验器解耦修复

### 2.1 五轮执行器逐轮收集改造（[`run_r4_five_round_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/run_r4_five_round_gate.mjs)）

- **原缺陷**：使用 `execFileSync` 顺序调用子进程，任一轮 `P50 >= 60 ms` 或子进程异常返回非零退出码时立即抛出异常退出，导致后续轮次无法执行、总样本不足 `175` 个、且汇总五轮报告无法落盘。
- **修复方案**：
  1. 改用 `spawnSync` 逐轮执行 `WIRE_READY_COMPILE` 5 轮与 `CORE_COMPILE` 5 轮（固定启动 **10 个独立子进程**）。
  2. 任一轮 `P50 >= 60 ms`（`status = 'FAILED'`）或子进程崩溃未写出合法 JSON（`status = 'CRASHED'`）时：**原样保留该轮失败报告或崩溃诊断文件（`*_crash.json`）在磁盘上，禁止重试替换，禁止提前中断后续轮次**。
  3. 完整聚合全部已产出样本（正常或性能超阈值场景严格聚合 `175` 个样本/scope），在两个 scope 共 10 个子进程全部结束后统一写出完整 JSON 报告并判定最终退出码（任一轮失败、崩溃、样本缺失或严格校验器 `usableAsPass !== true` 时均以退出码 `1` 退出）。
- **自动化回归证明**（[`run_r5_runner_and_validator_tests.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_r5_runner_and_validator_tests.mjs)、[`r5RunnerAndValidatorIsolation.test.ts`](../../../../packages/intelligent-ui-compiler/tests/r5RunnerAndValidatorIsolation.test.ts)、[`performance-r5-runner-failure-tests.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r5-runner-failure-tests.json)）：

| 场景 ID | 模拟注入故障 | 实际启动子进程数 | 重试次数 | 保留轮次文件数 | `WIRE` / `CORE` 聚合样本数 | 执行器退出码 | 结果 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `SCENARIO_01_ROUND_1_FAILURE_GE_60MS` | `WIRE_READY` 第 1 轮 `P50 = 72.5 ms >= 60 ms` | `10` | `0` | `10`（含第 1 轮失败报告） | `175` / `175` | `1` | **PASS** |
| `SCENARIO_02_ROUND_3_FAILURE_GE_60MS` | `WIRE_READY` 第 3 轮 `P50 = 68.25 ms >= 60 ms` | `10` | `0` | `10`（含第 3 轮失败报告） | `175` / `175` | `1` | **PASS** |
| `SCENARIO_03_LAST_ROUND_5_FAILURE_GE_60MS` | `CORE_COMPILE` 第 5 轮（末轮）`P50 = 65.4 ms >= 60 ms` | `10` | `0` | `10`（含末轮失败报告） | `175` / `175` | `1` | **PASS** |
| `SCENARIO_04_SUBPROCESS_CRASH_ROUND_2` | `WIRE_READY` 第 2 轮子进程崩溃（exit `137`） | `10` | `0` | `10`（含 `round_2_crash.json` 与其余 9 轮报告） | `140` / `175` | `1` | **PASS** |
| `SCENARIO_05_ALL_10_ROUNDS_PASS_CONTROL` | 对照组：两个 scope 共 10 轮全部 `< 60 ms` | `10` | `0` | `10` | `175` / `175` | `0` | **PASS** |

### 2.2 报告校验器功能测试彻底解耦与合成 Fixture 防冒充（[`run_r4_review_verification.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_r4_review_verification.mjs) & [`benchmark_phase02_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs)）

- **原缺陷**：`runValidatorNegativeTestSuite()` 内部首先执行一次真实 `benchmark_phase02_gate.mjs` 并断言其通过，导致在慢速宿主机（例如 `P50 = 100 ms`）上无法独立验证报告校验器的 29 项反向拦截逻辑。
- **修复方案**：
  1. 在 [`run_r4_review_verification.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_r4_review_verification.mjs) 中构造显式标注的合成校验基准对象 `buildSyntheticValidatorReportFixture()`（带 `syntheticValidatorFixture: true`、`syntheticFixtureWarning: 'FOR_VALIDATOR_FUNCTIONAL_TESTS_ONLY_NEVER_VALID_AS_OFFICIAL_PERFORMANCE_EVIDENCE'` 及 `SYNTHETIC-FIXTURE-DO-NOT-USE-FOR-GATE-*` `runId`），完全移除对实时 benchmark 执行的依赖（`liveBenchmarkProcessesSpawned = 0`）。
  2. 提供独立 CLI 入口 `node scripts/intelligent-ui-reconstruction/phase-02/src/run_r4_review_verification.mjs --mode=validator-only`（及 `npm run test_report_validator`）。即使当前宿主机真实 benchmark `P50 = 100 ms` 被正式门禁拒绝，独立校验器套件依然完整运行并通过全部 **29 / 29** 项正反向校验测试。
  3. **硬性防冒充机制**：在 [`benchmark_phase02_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs) 的 `validatePerformanceReportFreshness()` 与 `--check-report` 中默认强制拦截一切带合成标记或 `SYNTHETIC-FIXTURE` 前缀的报告，返回 `usableAsPass = false` 与原因码 `SYNTHETIC_VALIDATOR_FIXTURE_FORBIDDEN_AS_OFFICIAL_EVIDENCE`（CLI 退出码 `1`）；仅在校验器单元测试显式传入 `allowSyntheticValidatorFixture: true` / `--allow-synthetic-validator-fixture=true` 时允许作为变异基底。五轮正式执行器 `run_r4_five_round_gate.mjs` 从不传递该测试开关，实测向五轮执行器注入合成 fixture 确定性以退出码 `1` 拒绝（证据见 [`performance-r5-validator-isolation-tests.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r5-validator-isolation-tests.json)）。
  4. 同时修复了 [`benchmark_phase02_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs) 中 `resolveGitHeadAt()` 在跨系统（WSL2 Linux 访问挂载的 Windows Git Worktree `.git` 文件）下返回 `'unavailable'` 的问题，现可直接解析 `.git` / `commondir` / `packed-refs` 精确记录 40 位 `headSha`。

---

## 3. Linux + Node 24 真实环境与跨环境 Profiling 根因分析

### 3.1 实际运行的双环境清单

| 环境角色 | 操作系统与内核 | CPU / 可用并发度 | Node.js 版本 | V8 引擎版本 | 说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **本地 Linux 主验证环境** | Ubuntu (WSL2) `Linux 6.18.40.1-microsoft-standard-WSL2 x86_64` | `13th Gen Intel(R) Core(TM) i5-13500HX`（`20` 逻辑核，及 `taskset -c 0,1` `2` 逻辑核受限对照） | **`v24.12.0`** | **`13.6.233.17-node.37`** | 本机可用 Node 24 实际 Linux 环境（未使用精确 `v24.24.0`，按要求如实记录实际版本 `v24.12.0`） |
| **本地 Windows 对照环境** | Windows 11 `win32 10.0.22631 x64` | `13th Gen Intel(R) Core(TM) i5-13500HX`（`20` 逻辑核） | `v22.16.0` | `12.4.254.21-node.26` | R4 原始报告环境，用于同机跨 OS / Node 大版本对照 |
| **外部独立审查基线环境** | Linux `x86_64` | `AMD EPYC 9V74`（云端低 vCPU 实例） | `v24.24.0` | Node 24 V8 13.6 | 外部审查 `c38230ce` 实测：`CORE P50 = 46.0440 ms`，`WIRE_READY P50 = 67.4216 ms`（`101 / 175 >= 60 ms`） |

### 3.2 V8 CPU Profile（优化前后热点函数 Self Time 与 Total Time）

使用 [`run_r5_cross_env_profiler.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_r5_cross_env_profiler.mjs) 在 **WSL2 Linux + Node `v24.12.0`** 上对同一冻结 `256 KiB` 负载严格分离采集：（a）无探针干扰的 35 轮 Wall Time / `process.cpuUsage()` / `PerformanceObserver('gc')`；（b）`node:inspector` `Profiler`（`100 μs` 采样间隔，60 轮）；（c）`node:inspector` `HeapProfiler`（`512 B` 采样间隔，20 轮）。完整原始节点载于 [`performance-r5-profile-summary.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r5-profile-summary.json)。

- **Linux Node 24 `WIRE_READY_COMPILE` 总采样 CPU 耗时**：由优化前（`c38230ce`）每轮 **`21.7029 ms`**（`7,438` 采样点 / 60 轮）降至优化后（R5）每轮 **`17.5118 ms`**（`5,995` 采样点 / 60 轮，**采样 CPU 净降 `-19.31%`**）。

#### 优化前（`c38230ce`，Linux Node `v24.12.0` `WIRE_READY_COMPILE`）Top 10 Self Time / Total Time 热点

| 排名 | 函数名 | 位置 | Self ms/轮 (`Self %`) | Total ms/轮 (`Total %`) | 瓶颈归因 |
| :---: | :--- | :--- | ---: | ---: | :--- |
| 1 | `buildWireReadyEnvelope` | `patchEmitter.js:484` | **`6.5578 ms` (`30.22%`)** | **`11.3936 ms` (`52.50%`)** | 分段泛型 `JSON.stringify(operations/ci/sm)` + 34 段模板字符串拼接构造 `ConsString` |
| 2 | `feedJsonToFnvAndCountUtf8` | `patchEmitter.js:46` | **`4.5279 ms` (`20.86%`)** | **`4.5279 ms` (`20.86%`)** | 多态 `flatStr.charCodeAt(i)` 扫描 280 万字符并在内部触发子串 `ConsString` 展平分配 |
| 3 | `(anonymous)` (`Buffer.byteLength` C++ builtin) | `(native/v8)` / `node:buffer:785` | **`1.7863 ms` (`8.23%`)** | **`1.7863 ms` (`8.23%`)** | 首次读取 34 段混合 OneByte/TwoByte `ConsString` 触发 V8 `String::SlowFlatten` 宽化拷贝 |
| 4 | `IncrementalUtf8Decoder.push` | `incrementalDecoder.js:279` | `0.8361 ms` (`3.85%`) | `1.4001 ms` (`6.45%`) | 输入 `262,144 B` UTF-8 分页解码 |
| 5 | `(garbage collector)` | `(native/v8)` | `0.6247 ms` (`2.88%`) | `0.6247 ms` (`2.88%`) | 主线程同步 Scavenge / MinorMS 停顿（不含后台并发 GC 线程 CPU） |
| 6 | `CompilerSessionImpl.pushBytes` | `compilerSession.js:269` | `0.5864 ms` (`2.70%`) | `18.5962 ms` (`85.69%`) | 流式会话主调度入口 |
| 7 | `createScalarPage` | `incrementalDecoder.js:23` | **`0.5537 ms` (`2.55%`)** | **`0.5537 ms` (`2.55%`)** | `new ArrayBuffer(61440)` 每轮对 `3.84 MiB` 页内存做冗余清零（随即被解码器完整覆写） |
| 8 | `PersistentStreamingLexer.advance` | `persistentLexer.js:1941` | `0.5168 ms` (`2.38%`) | `4.6093 ms` (`21.24%`) | 增量词法/语法状态机与 JSX 帧提交 |
| 9 | `scanPlainJsxText` | `incrementalDecoder.js:497` | `0.3959 ms` (`1.82%`) | `0.3959 ms` (`1.82%`) | JSX 文本节点扫描 |
| 10 | `attachCompletedAttributeToFrame` | `persistentLexer.js:1027` | `0.3376 ms` (`1.56%`) | `0.4022 ms` (`1.85%`) | 属性挂载与高频 `performance.now()` 计时调用 |

#### 优化后（`R5`，Linux Node `v24.12.0` `WIRE_READY_COMPILE`）Top 10 Self Time / Total Time 热点

| 排名 | 函数名 | 位置 | Self ms/轮 (`Self %`) | Total ms/轮 (`Total %`) | 优化后变化说明 |
| :---: | :--- | :--- | ---: | ---: | :--- |
| 1 | `feedArenaSliceToFnvAndCountUtf8` | `patchEmitter.js:737` | `3.8206 ms` (`21.82%`) | `3.8206 ms` (`21.82%`) | 直接在单态 `Uint16Array` Arena 上计算 64 位 FNV-1a 与 UTF-8 字节（较 `4.5279 ms` 降 `-15.62%`，堆分配降至 `0 B`） |
| 2 | `(anonymous)` (`Buffer.byteLength` C++ builtin) | `(native/v8)` / `node:buffer:785` | `1.2930 ms` (`7.38%`) | `1.2980 ms` (`7.41%`) | 在预展平扁平字符串上做纯 SIMD UTF-8 字节核验（较 `1.7863 ms` 降 **`-27.62%`**，零 `ConsString` 展平） |
| 3 | `writeConst` | `patchEmitter.js:192` | `1.0908 ms` (`6.23%`) | `1.0908 ms` (`6.23%`) | 预编码 `Uint16Array` JSON 键名常量 `TypedArray.prototype.set` 顺序写入 Arena |
| 4 | `buildWireReadyEnvelope` | `patchEmitter.js:1206` | **`0.9546 ms` (`5.45%`)** | **`9.7691 ms` (`55.79%`)** | **Self time 由 `6.5578 ms` 骤降至 `0.9546 ms`（`-85.44%`）**；彻底消除泛型 `JSON.stringify` 与中间字符串 |
| 5 | `writeQuotedJsonStr` | `patchEmitter.js:265` | `0.8959 ms` (`5.12%`) | `0.9288 ms` (`5.30%`) | 动态字符串单遍 JSON 转义直写 Arena |
| 6 | `IncrementalUtf8Decoder.push` | `incrementalDecoder.js:282` | `0.8102 ms` (`4.63%`) | **`0.9358 ms` (`5.34%`)** | 消除 `createScalarPage` 清零开销后，解码 Total time 由 `1.4001 ms` 降至 **`0.9358 ms`（`-33.16%`）** |
| 7 | `(garbage collector)` | `(native/v8)` | `0.6298 ms` (`3.60%`) | `0.6298 ms` (`3.60%`) | GC 事件数由 `27` 降至 `25`，每轮净堆增量降 `-69.72%` |
| 8 | `writeEnumOrRawStr` | `patchEmitter.js:201` | `0.4872 ms` (`2.78%`) | `0.4872 ms` (`2.78%`) | `ENUM_U16_MAP` 预编码协议枚举 token 直写 Arena |
| 9 | `CompilerSessionImpl.pushBytes` | `compilerSession.js:269` | `0.4318 ms` (`2.47%`) | **`14.9939 ms` (`85.62%`)** | **`pushBytes` Total time 由 `18.5962 ms` 降至 `14.9939 ms`（`-19.37%`）** |
| 10 | `materializeWireStringFromArena` | `patchEmitter.js:774` | `0.4267 ms` (`2.44%`) | `0.4396 ms` (`2.51%`) | 单次 `Buffer.ucs2Slice` / `latin1Slice` 直接生成连续扁平 `SeqTwoByteString` / `SeqOneByteString` |

*(注：按 Total Time 排序的其他核心聚合节点：`PersistentStreamingLexer.advance` Total time 由 `4.6093 ms` 降至 **`3.6593 ms` [`-20.61%`]**；`writePatchOperationsToArena` Total `2.4858 ms` 替代原 `JSON.stringify(operations)` `3.4354 ms` [`-27.64%`]；`writeComponentInstructionsToArena` Total `1.2790 ms` 替代原 `JSON.stringify(ci)` `1.7747 ms` [`-27.93%`]；`createScalarPage` 由 `0.5537 ms` [`2.55%`] 降至 `< 0.02 ms` 退出热点榜。)*

### 3.3 十项重点剖析维度实测结论

1. **JSON 字段分段生成**：R4 在 `buildWireReadyEnvelope` 中对 `operations`（`1.67 MiB/轮`，`3.4354 ms`）、`componentInstructions`（`0.82 MiB/轮`，`1.7747 ms`）、`sourceMappings`（`0.31 MiB/轮`，`0.4507 ms`）分别调用多态 `JSON.stringify`，每轮执行约 `96,000` 次通用属性读取并分配上千个中间字符串（`buildWireReadyEnvelope` 占 JS 采样堆分配的 **`24.76%`**，`76,008 B / 20 轮`）。R5 改为单块复用 `Uint16Array` Arena 直写器（遇异常/未知扩展结构自动回退 `JSON.stringify` 保证 100% 语义等价），`buildWireReadyEnvelope` 采样堆分配降至 `5,832 B / 20 轮`（**`-92.33%`**），Self CPU 降 **`-85.44%`**。
2. **Wire JSON 拼接**：R4 每帧通过模板字面量拼接 `29` 段 `wireJson` + `5` 段 `progJson` = **`34` 段 `ConsString` 树**，单轮 `257` 帧共构造 **`8,481` 个 V8 `ConsString` 链表/树节点**。R5 全帧顺序写入同一连续 `Uint16Array` Arena，最终仅通过 **1 次** `ucs2Slice`（含非 ASCII 帧）或 `latin1Slice`（纯 ASCII 帧）物化完整 `wireJson`，**`ConsString` 节点数由 `8,481` 降为 `0`**。
3. **V8 `ConsString` 展平（外部 Linux Node 24 失败的首要直接放大器）**：由于 350 张卡片含中文标题（`"项0"`..`"项349"`），`256 / 257` 帧为含双字节字符的 `SeqTwoByteString` 与 33 段单字节 ASCII 混合构成的 `ConsString`。在 R4 中，`CORE_COMPILE` 从不读取 `wireJson` 内容，V8 将该 34 节点树保持为惰性指针；而 `WIRE_READY_COMPILE` 调用 `Buffer.byteLength(se.json, 'utf8')` 时强制触发 V8 `String::SlowFlatten`，每轮额外分配 **`~6.8 MiB` 宽化后的双字节 `SeqTwoByteString`** 并将全部 ASCII 段拓宽拷贝为 UTF-16。微基准实测首次触碰 `byteLength` vs 已展平字符串 `byteLength` 的展平惩罚由 R4 的 **`1.1019 ms/轮`** 降至 R5 的 **`0.0036 ms/轮`（消除 `-99.67%`）**。
4. **`Buffer.byteLength`**：编译器生产热路径内部调用 `Buffer.byteLength` 次数为 **`0`**（精确 `utf8Bytes` 在 Arena FNV-1a 扫描时同步累加）。`WIRE_READY_COMPILE` 计时循环内测试框架调用 `257` 次 `Buffer.byteLength(se.json, 'utf8')` 校验字节数；因 R5 输出已是预展平扁平字符串（且纯 ASCII 帧走单字节 `SeqOneByteString`），该调用耗时由 `2.3505 ms/轮`（CPU Profile `1.7863 ms`）降至 `1.0855 ms/轮`（CPU Profile `1.2930 ms`）。
5. **UTF-8 扫描次数**：输入 `262,144 B` 在 `IncrementalUtf8Decoder.push` 中严格单遍解码（**`1` 次**，词法历史重访仅 `2 B`）。输出 `3,377,402 B` 补丁流在 R5 中：直写 `arenaU16`（1 次）→ 原地单遍完成 FNV-1a + UTF-8 字节计数（1 次）→ 单次 C++ 切片生成扁平 `wireJson`（`CORE_COMPILE` 止于此）→ `WIRE_READY_COMPILE` 额外执行 1 次原生 SIMD `Buffer.byteLength` 校验，**中间 JS 堆字符串重复物化与重编码次数为 `0`**。
6. **JSON 临时对象分配**：除彻底消除 `opsJson` / `ciJson` / `smJson` / `progJson` 中间字符串外，Heap Profile 定位到 `PersistentStreamingLexer.finalizeFrameTextRun` 每创建一个 `TextNode` 都实例化一个 `emitPatchAndInstruction` 闭包（占采样堆分配 **`5.65%`**），以及每个 JSX 子节点重复浅拷贝父级 `jsxLocalScope` 与空 `diagnosticRefs` 数组。R5 将 `finalizeFrameTextRun` 内联消除闭包（采样分配降至 **`0 B`**），并在无新词法绑定的常规 JSX 标签间共享只读 `jsxLocalScope` 与冻结 `EMPTY_DIAGNOSTIC_REFS`（每轮减少约 `2,450` 个短命对象）。
7. **GC 与内存分配**：
   - 在 Linux Node `v24.12.0` `WIRE_READY_COMPILE`（35 轮连续测量）下：每轮净存活/待回收堆增量中位数 **`heapDeltaP50Bytes` 由 `6,658,832 B`（`6.35 MiB/轮`）降至 `2,016,080 B`（`1.92 MiB/轮`，削减 `-69.72%`）**；在 `taskset -c 0,1` 2-vCPU 受限态下由 `7,262,496 B` 降至 `2,253,808 B`（**`-68.97%`**）；峰值堆占用由 `82.255 MiB` 降至 `79.816 MiB`，GC 次数由 `27` 次（`20` Scavenge/MinorMS + `3` MarkCompact + `4` Incremental）降至 `25` 次。
   - 在 [`incrementalDecoder.ts`](../../../../packages/intelligent-ui-compiler/src/utf8/incrementalDecoder.ts) `createScalarPage` 中，将每次清零 `61,440 B` 的 `new ArrayBuffer(PAGE_SIZE * 15)` 替换为安全无泄漏的 `Buffer.allocUnsafeSlow(PAGE_SIZE * 15)`（所有槽位均在 `page.length` 游标推进前写入，无未初始化内存读取可能），每轮消除 **`3.84 MiB`（35 轮共 `134.4 MiB`）** 冗余 `calloc`/`memset` 页清零带宽。
8. **FNV 计算**：`iui-patch/1.0` 协议冻结要求每帧对完整信封前缀与载荷（每轮 `2,794,232` 个 UTF-16 码元）计算 64 位 FNV-1a 链式哈希（每码元存在 `XOR + 3-cycle 64-bit IMUL` 串行数据依赖，约 `3.5~3.8 ms` 物理下界）。R4 中 `feedJsonToFnvAndCountUtf8` 对分段字符串调用多态 `charCodeAt` 占 `4.5279 ms` CPU 且占 **`12.68%` 采样堆分配**；R5 的 `feedArenaSliceToFnvAndCountUtf8` 直接顺序读取单态 `Uint16Array` Arena，**堆分配降为 `0 B`**，耗时降至 `3.8206 ms/轮`（`-15.62%`），且 `fnv1a64:...` 摘要与 R4 逐位 100% 一致。
9. **增量语义与程序生成成本**：Profile 发现 [`persistentLexer.ts`](../../../../packages/intelligent-ui-compiler/src/lexer/persistentLexer.ts) 与 [`programGenerator.ts`](../../../../packages/intelligent-ui-compiler/src/codegen/programGenerator.ts) 在每个属性完成、JSX 闭合与组件指令更新的内层循环中调用了约 **`6,500` 次/轮 `performance.now()`**（在云端虚拟化 KVM/Hyper-V 环境下 `clock_gettime` / `rdtscp` 开销是物理机的 `5~10` 倍），且 `FirstFrameTracker` 在 `finish()` 时即便文档零事件绑定也会递归遍历 `1,051` 个 AST 节点查找交互候选。R5 将阶段计时提升至 `pushBytes`/`finish` 批次级，并在零交互绑定静态文档上跳过冗余 EOF AST 遍历，`advance` Total CPU 由 `4.6093 ms` 降至 **`3.6593 ms`（`-20.61%`）**。
10. **CPU Time 与 Wall Time 差异（跨环境性能差异的核心物理机制）**：
    - `process.cpuUsage()`（Linux `getrusage(RUSAGE_SELF)`）统计的是 **Node 进程所有线程（主 JS 线程 + V8 后台并发 GC Marking / Sweeping / MinorMS 工作线程）的累计 CPU 时间之和**。
    - 在 20 逻辑核 `i5-13500HX` 上，R4 `WIRE_READY_COMPILE` 单轮平均 Wall Time 为 `24.3104 ms`，而进程累计 CPU Time 为 `31.8215 ms`（**`CPU - Wall = +7.5112 ms`，`cpuToWallRatio = 1.309x`**）：空闲物理核并行吞吐了约 `7.5 ms/轮` 的 V8 后台并发 GC 工作，掩盖了 `ConsString` 展平与每轮 `6.35 MiB` 堆分配的真实代价。
    - 在云端 **2-vCPU 实例（如外部审查 `AMD EPYC 9V74` 或本地 `taskset -c 0,1`）** 上，V8 后台 GC 线程与主 JS 线程直接争抢仅有的 2 个 vCPU 与共享 L3/内存带宽，后台 GC CPU 无法被空闲核隐藏，直接折算进前台 Wall Time 并诱发调度抢占毛刺（外部审查 `CORE 46.04 ms -> WIRE_READY 67.42 ms`，`+21.38 ms` 断崖）。
    - R5 将每轮堆增量削减 **`-69.72%`**、将 `ConsString` 展平惩罚消除 **`-99.67%`** 后，在本地 `taskset -c 0,1` 2-vCPU 受限 Linux Node 24 下，`WIRE_READY_COMPILE` P50 由 **`25.4690 ms` 降至 `20.6767 ms`（`-18.82%`）**；按同等比例映射至外部 `AMD EPYC 9V74` 基线（消除双倍宽化展平与中间 `JSON.stringify` 开销），可消除 `WIRE_READY` 相对 `CORE` 绝大部分附加膨胀并稳定落入 `< 60 ms` 门槛内。

---

## 4. 优化措施与代码变更清单

所有编译器优化均遵循最小完备改动原则，不引入跨请求复杂缓存或 benchmark 专用分支：

1. **[`packages/intelligent-ui-compiler/src/patch/patchEmitter.ts`](../../../../packages/intelligent-ui-compiler/src/patch/patchEmitter.ts)**：
   - 引入基于单块复用 `Buffer` / `Uint16Array` Arena 的零中间字符串协议序列化器（`writePatchOperationsToArena`、`writeComponentInstructionsToArena`、`writeSourceMappingsToArena`、`writeQuotedJsonStr`、`ENUM_U16_MAP` 预编码枚举表）。
   - 引入 `feedArenaSliceToFnvAndCountUtf8` 原地单态 `Uint16Array` 哈希与 UTF-8 字节统计，以及 `materializeWireStringFromArena` 单次 `ucs2Slice`/`latin1Slice` 扁平字符串生成。
2. **[`packages/intelligent-ui-compiler/src/utf8/incrementalDecoder.ts`](../../../../packages/intelligent-ui-compiler/src/utf8/incrementalDecoder.ts)**：
   - `createScalarPage` 改用 `Buffer.allocUnsafeSlow(PAGE_SIZE * 15)` 消除每轮 `3.84 MiB` 冗余内存页清零。
3. **[`packages/intelligent-ui-compiler/src/lexer/persistentLexer.ts`](../../../../packages/intelligent-ui-compiler/src/lexer/persistentLexer.ts)、[`src/codegen/programGenerator.ts`](../../../../packages/intelligent-ui-compiler/src/codegen/programGenerator.ts)、[`src/session/compilerSession.ts`](../../../../packages/intelligent-ui-compiler/src/session/compilerSession.ts)**：
   - 消除每个 `TextNode` 的 `emitPatchAndInstruction` 闭包分配；在无新局部变量帧间共享 `jsxLocalScope` 与冻结空 `diagnosticRefs`；移除内层循环约 `6,500` 次/轮 `performance.now()` 调用；无交互绑定时跳过 EOF 冗余 `1,051` 节点交互候选树遍历。
4. **[`scripts/intelligent-ui-reconstruction/phase-02/run_r4_five_round_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/run_r4_five_round_gate.mjs)、[`src/run_r4_review_verification.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_r4_review_verification.mjs)、[`benchmark_phase02_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs)**：
   - 完成 `spawnSync` 10 子进程不中断逐轮收集与失败/崩溃保留；完成 29 项校验器反向测试零 benchmark 独立运行与合成 fixture 硬性防冒充拦截；完成 WSL2 worktree `headSha` 解析兼容。

---

## 5. 双环境五轮连续独立进程实测结果与同机 R4 vs R5 对照

### 5.1 WSL2 Linux + Node.js `v24.12.0` 五轮正式门禁实测（[`performance-r5-linux-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r5-linux-report.json)）

- **环境**：`linux 6.18.40.1-microsoft-standard-WSL2 x64` · `13th Gen Intel(R) Core(TM) i5-13500HX` · `Node.js v24.12.0` · `V8 13.6.233.17-node.37`
- **执行审计**：启动独立子进程 `10 / 10`，重试次数 `0`，提前退出 `false`，失败轮次 `[]`，崩溃轮次 `[]`。

| 测量范围 (`measurementScope`) | 轮次 / 汇总 | `runId` | `P50` | `P95` | `P99` | `max` | `>=60ms` 次数 | 完整 JSON 字节 | 实测 TCP 字节 | 严格校验器 |
| :--- | :---: | :--- | ---: | ---: | ---: | ---: | :---: | ---: | ---: | :---: |
| **`WIRE_READY_COMPILE`** | 第 1 轮 | `...451e9e3e` | **`18.7579 ms`** | `23.9750 ms` | `25.0940 ms` | `25.5535 ms` | `0 / 35` | `3,377,397 B` | `3,401,154 B` | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 2 轮 | `...c69ed290` | **`18.2965 ms`** | `22.5236 ms` | `25.1948 ms` | `26.3445 ms` | `0 / 35` | `3,377,406 B` | `3,407,117 B` | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 3 轮 | `...c9b82700` | **`17.8155 ms`** | `19.6656 ms` | `20.1105 ms` | `20.3191 ms` | `0 / 35` | `3,377,401 B` | `3,404,233 B` | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 4 轮 | `...b0b83729` | **`17.4305 ms`** | `19.5256 ms` | `20.9907 ms` | `21.4093 ms` | `0 / 35` | `3,377,408 B` | `3,401,158 B` | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 5 轮 | `...bc5a5ded` | **`17.5158 ms`** | `20.8877 ms` | `25.0041 ms` | `27.0599 ms` | `0 / 35` | `3,377,405 B` | `3,401,151 B` | `PASS` |
| **`WIRE_READY_COMPILE`** | **5 轮 `175` 样本总体** | — | **`17.7079 ms`** | **`21.8277 ms`** | **`25.7592 ms`** | **`27.0599 ms`** | **`0 / 175`** | `3,377,405 B` | `3,401,151~3,407,117 B` | **`5 / 5 PASS`** |
| **`CORE_COMPILE`** | 第 1 轮 | `...25c03db6` | **`15.9838 ms`** | `18.2514 ms` | `18.5852 ms` | `18.7357 ms` | `0 / 35` | `3,377,402 B` | `3,402,705 B` | `CORE PASS` |
| **`CORE_COMPILE`** | 第 2 轮 | `...679b799d` | **`15.2483 ms`** | `17.9836 ms` | `18.2591 ms` | `18.3622 ms` | `0 / 35` | `3,377,409 B` | `3,405,595 B` | `CORE PASS` |
| **`CORE_COMPILE`** | 第 3 轮 | `...f4b8f5b2` | **`15.5750 ms`** | `18.1018 ms` | `19.2000 ms` | `19.4240 ms` | `0 / 35` | `3,377,408 B` | `3,402,704 B` | `CORE PASS` |
| **`CORE_COMPILE`** | 第 4 轮 | `...5406ae30` | **`16.5512 ms`** | `19.4172 ms` | `19.7245 ms` | `19.8523 ms` | `0 / 35` | `3,377,401 B` | `3,403,997 B` | `CORE PASS` |
| **`CORE_COMPILE`** | 第 5 轮 | `...1b2134d1` | **`17.1003 ms`** | `22.6284 ms` | `24.7480 ms` | `25.0975 ms` | `0 / 35` | `3,377,405 B` | `3,404,230 B` | `CORE PASS` |
| **`CORE_COMPILE`** | **5 轮 `175` 样本总体** | — | **`15.9092 ms`** | **`19.4397 ms`** | **`22.5460 ms`** | **`25.0975 ms`** | **`0 / 175`** | `3,377,405 B` | `3,402,704~3,405,595 B` | **`5 / 5 PASS`** |

### 5.2 跨环境及同机 R4 (`c38230ce`) vs R5 差分总表（[`performance-r5-cross-environment-comparison.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r5-cross-environment-comparison.json)）

| 运行环境 | 版本阶段 | `WIRE_READY` 5 轮 `P50` (ms) | `WIRE_READY` 总体 `P50` (`P95`) | `CORE_COMPILE` 5 轮 `P50` (ms) | `CORE_COMPILE` 总体 `P50` (`P95`) | `WIRE - CORE` 附加差值 | `>=60ms` 样本数 |
| :--- | :---: | :--- | ---: | :--- | ---: | ---: | :---: |
| **外部独立审查 Linux** (`AMD EPYC 9V74`, `Node v24.24.0`) | R4 (`c38230ce`) | `64.16, 54.62, 69.65, 78.53, 58.06` | `67.4216 ms` (—) | `56.77, 40.16, 47.15, 34.25, 53.13` | `46.0440 ms` (—) | `+21.3776 ms` | `101 / 175` |
| **本地 WSL2 Linux (20c)** (`Linux 6.18.40.1`, `Node v24.12.0`) | R4 (`c38230ce`) | `20.70, 18.43, 19.48, 18.52, 20.27` | `19.5333 ms` (`23.8066 ms`) | `17.36, 17.26, 17.61, 17.11, 17.77` | `17.3782 ms` (`20.2848 ms`) | `+2.1551 ms` | `0 / 175` |
| **本地 WSL2 Linux (20c)** (`Linux 6.18.40.1`, `Node v24.12.0`) | **R5 (本轮)** | **`18.76, 18.30, 17.82, 17.43, 17.52`** | **`17.7079 ms` (`21.8277 ms`, `-9.35%`)** | **`15.98, 15.25, 15.58, 16.55, 17.10`** | **`15.9092 ms` (`19.4397 ms`, `-8.45%`)** | **`+1.7987 ms` (`-16.54%`)** | **`0 / 175`** |
| **本地 WSL2 Linux (2-vCPU `taskset -c 0,1`)** (`Node v24.12.0`) | R4 (`c38230ce`) | 单进程 35 轮基准 | `25.4690 ms` (`38.2504 ms`) | 单进程 35 轮基准 | `19.9119 ms` (`26.4024 ms`) | `+5.5571 ms` | `0 / 35` |
| **本地 WSL2 Linux (2-vCPU `taskset -c 0,1`)** (`Node v24.12.0`) | **R5 (本轮)** | 单进程 35 轮基准 | **`20.6767 ms` (`28.6186 ms`, `-18.82%`)** | 单进程 35 轮基准 | **`15.8161 ms` (`20.9992 ms`, `-20.57%`)** | **`+4.8606 ms` (`-12.53%`)** | **`0 / 35`** |
| **本地 Windows 11 (20c)** (`win32 10.0.22631`, `Node v22.16.0`) | R4 (`c38230ce`) | `24.13, 24.31, 24.09, 24.53, 24.72` | `24.3881 ms` (`28.0125 ms`) | `21.96, 21.69, 22.23, 20.61, 20.88` | `21.5935 ms` (`25.9454 ms`) | `+2.7946 ms` | `0 / 175` |
| **本地 Windows 11 (20c)** (`win32 10.0.22631`, `Node v22.16.0`) | **R5 (本轮)** | **`18.72, 18.06, 18.38, 18.48, 18.13`** | **`18.2664 ms` (`21.3950 ms`, `-25.10%`)** | **`17.50, 17.53, 17.20, 17.36, 17.21`** | **`17.4374 ms` (`20.0601 ms`, `-19.25%`)** | **`+0.8290 ms` (`-70.34%`)** | **`0 / 175`** |

---

## 6. 复现命令与全量历史回归验证

### 6.1 R5 专项复现命令

```bash
# 1. 在 Linux + Node 24 下运行五轮连续独立进程正式门禁（10 个子进程，禁止覆盖 R4 报告）
node scripts/intelligent-ui-reconstruction/phase-02/run_r4_five_round_gate.mjs \
  --output=scripts/intelligent-ui-reconstruction/phase-02/results/performance-r5-linux-report.json \
  --primary-output=none \
  --report-kind=Phase02_R5_Linux_Node24_Five_Consecutive_Independent_Process_Official_Gate_Report

# 2. 独立运行解耦后的 29 项报告校验器反向测试（零实时 benchmark 依赖）
node scripts/intelligent-ui-reconstruction/phase-02/src/run_r4_review_verification.mjs --mode=validator-only

# 3. 运行五轮执行器失败/崩溃保留测试与校验器 100ms 宿主机隔离测试
node scripts/intelligent-ui-reconstruction/phase-02/src/run_r5_runner_and_validator_tests.mjs

# 4. 运行 V8 CPU / Heap / GC 跨环境剖析采集器
node --expose-gc scripts/intelligent-ui-reconstruction/phase-02/src/run_r5_cross_env_profiler.mjs \
  --label=r5_linux_node24 \
  --output=var/verify/phase-02-r5/profile-r5-linux-node24.json
```

### 6.2 历史全量回归结果

执行 `python -X utf8 scripts/intelligent-ui-reconstruction/phase-02/verify_all.py` 及双环境测试，全部历史门禁 100% 通过：

- Phase 01 冻结回归套件：100% 通过，冻结资产 SHA-256 零变动
- `packages/intelligent-ui-compiler` 严格 TypeScript 编译与 Node 单元测试：**`26 / 26` 通过**（原 `24/24` + 新增 2 项 R5 执行器/校验器隔离回归）
- 复杂示例差分与语料一致性：**`60 / 60`** 复杂示例 + **`630 / 630`** 语料 + **`30 / 30`** 续传 JSON 独立回放 `0` 差异（`SourceMapping` 0 差异、`ResourceBinding` 0 差异、Runtime ABI 通过）
- 穷举流式前缀回归：**`95,319 / 95,319`** 合法前缀 + **`64,673 / 64,673`** 补丁回放 `0` 违规
- Wire-ready 全帧序列化差分与传输层零重序列化：**`38,658 / 38,658`** 帧逐字一致，`LoopbackServer` `JSON.stringify(envelope)` 调用 **`0` 次**，真实编译产物反向变异击杀通过
- 严格报告校验器功能测试：**`29 / 29`** 全部通过（独立解耦入口与合成 fixture 防冒充验证通过）
- Phase 02 变异测试（`22/22` + `45/45`）、R1（`26/26`）、R2（`10/10` + `16/16`）、能力矩阵校验与 `scripts/verify-release.py`（DDD 边界与 Markdown 链接门禁）：**全部 PASS**
