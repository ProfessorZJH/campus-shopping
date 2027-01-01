# 23 · Phase 02 第四轮独立审查收尾报告（`PHASE_02_R4_READY_FOR_INDEPENDENT_REVIEW`）

- **目标仓库与 PR**：`ProfessorZJH/campus-shopping` · `feat/intelligent-ui-reconstruction-phase-02-incremental-compiler`（[PR #174](https://github.com/ProfessorZJH/campus-shopping/pull/174)，堆叠于已通过审查的 Phase 01 基线 `fe95887eeef174129641e46cd8d4a50bcbd5853c`）
- **独立审查基准 HEAD**：`89dad3856094c698dc59ba8dba645c7ec16714f1`
- **本轮先复现后修复提交链**：
  1. `3761841ed42a1e2da335a29f51bb77318b56ef00`：在修改任何生产实现前，新增 [`benchmark_wire_ready.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_wire_ready.mjs) 与 [`reproduce_r4_baseline.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/reproduce_r4_baseline.mjs)，在 `89dad385` 上真实复现并落盘 [`r4-baseline-reproduction-89dad385.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/r4-baseline-reproduction-89dad385.json)。
  2. `b7fc18edd92c9f1e8cb70ca1d1c2c72a7ed53d76`、`6590233ffdc28d009c5712cebb72ba9f0bf80c3c`、`46e97d009eaafdecd8854f956e94eab3a245a8cc`：完成 `P1-01` Wire-ready `SerializedEnvelope` 单遍生成与 `LoopbackServer` 零重序列化复用（含真实编译产物源码反向变异击杀）、`P1-02` 严格无隐式类型转换报告验收校验器、全五轮含真实 TCP 字节实测的独立进程性能门禁及 29 项反向测试。
- **本轮机器可读证据文件**：
  1. [`r4-baseline-reproduction-89dad385.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/r4-baseline-reproduction-89dad385.json)
  2. [`performance-r4-five-rounds-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r4-five-rounds-report.json)
  3. [`wire-ready-benchmark-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/wire-ready-benchmark-report.json)
  4. [`r4-wire-ready-differential-and-transport-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/r4-wire-ready-differential-and-transport-report.json)
  5. [`r4-report-validator-negative-tests.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/r4-report-validator-negative-tests.json)

---

## 1. 修复前基线 `89dad385` 失败复现证据

在修改任何编译器或校验器实现之前，于 `89dad385` 执行 [`benchmark_wire_ready.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_wire_ready.mjs) 与 [`reproduce_r4_baseline.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/reproduce_r4_baseline.mjs)（证据载于 [`r4-baseline-reproduction-89dad385.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/r4-baseline-reproduction-89dad385.json)）：

1. **`P1-01` 复现**：`CompileDelta` 未交付可发送 JSON（`11,565 / 11,565` 帧缺失 `serializedEnvelope`，`benchmark_wire_ready.mjs` 以退出码 `1` 失败）；`LoopbackServer` 每发一帧均调用一次 `JSON.stringify(envelope)`；在同一主机上执行外部审查方的完整序列化参考循环（`R3_COMPAT_EXTERNAL_STRINGIFY`）导致 `p50` 由 `19.9752 ms` 上升至 `31.2889 ms`（**`+56.64%` 二次整树 `JSON.stringify` 开销**，这正是外部审查 AMD EPYC 9V74 / Node `v24.24.0` 由 `CORE_COMPILE` `40~45ms` 升至 `62.7965ms` 超出 `60ms` 门槛的直接根因）。
2. **`P1-02` 复现**：对合格报告施加外部审查四项变异（变异 A 删除 `rawSamples`、变异 B 35 个样本全改为 `91ms` 但保留 `actualP50 = 36.9901`、变异 C `parameters.cardCount = 1`、变异 D 删除 `parameters.runs`），`89dad385` 的 `validatePerformanceReportFreshness` **4 / 4 全部误判 `usableAsPass = true`**。

---

## 2. `P1-01` Wire-ready Envelope 闭环设计与传输层复用

### 2.1 生成与复用位置

1. **类型契约（[`types/session.ts`](../../../../packages/intelligent-ui-compiler/src/types/session.ts)）**：新增 `SerializedEnvelope { readonly json: string; readonly utf8Bytes: number }`，并在 `CompileDelta` 上同时提供 `envelope: BlockPatchEnvelope | null`（保持既有对象 ABI 100% 兼容）与 `serializedEnvelope: SerializedEnvelope | null`。
2. **单遍构造位置（[`patchEmitter.ts`](../../../../packages/intelligent-ui-compiler/src/patch/patchEmitter.ts) `PatchEnvelopeEmitter.buildWireReadyEnvelope`）**：在计算 64 位 FNV-1a `envelopeHash` 与精确 UTF-8 字节数时，直接复用同一次编码产生的 `opsJson`、`progJson`（含 `PROG_JSON_HEAD/ciJson/PROG_JSON_MID/smJson` 快路径）、`diagJson`、`resJson`、`termJson` 与构造期预编码的 `fullEnvelopePrefix`，在 `pushBytes` / `finish` 返回前同步拼装完整协议 JSON 字符串 `wireJson` 及精确 `utf8Bytes`。**零惰性 getter / 闭包、零历史补丁缓存（`terminalDeltaCache` 亦不驻留历史 JSON）、零 `serializedEnvelope` 自嵌套**。
3. **会话交付位置（[`compilerSession.ts`](../../../../packages/intelligent-ui-compiler/src/session/compilerSession.ts)）**：`pushBytes`、`finish`、`cancel` 与超限终止路径统一同步返回 `{ envelope, serializedEnvelope }`；无增量帧与幂等重复 `finish` 严格返回 `{ envelope: null, serializedEnvelope: null }`。
4. **网络传输复用位置（[`loopbackServer.ts`](../../../../packages/intelligent-ui-compiler/src/server/loopbackServer.ts) `formatWireReadySsePatchFrame`）**：移除原 `formatSsePatchFrame` 中的 `JSON.stringify(envelope)` 与 `Buffer.byteLength(json, 'utf8')`；`/v1/stream-compile` 与有状态 `/v1/sessions/:id/{push,finish,events}` 全部直接消费 `delta.serializedEnvelope.json` 与 `delta.serializedEnvelope.utf8Bytes`，缺失 `serializedEnvelope` 时显式抛 `LOOPBACK_MISSING_WIRE_READY_ENVELOPE`，禁止回退至二次 `JSON.stringify`。

### 2.2 全帧序列化差分与传输层反向变异验证

- **全帧差分测试**（[`r4WireReadyAndTransport.test.ts`](../../../../packages/intelligent-ui-compiler/tests/r4WireReadyAndTransport.test.ts) + [`r4-wire-ready-differential-and-transport-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/r4-wire-ready-differential-and-transport-report.json)）：覆盖全部 16 类场景（ASCII、中文、Emoji/ZWJ/组合符、单双引号、`\n`/`\r\n` 换行、反斜杠、JSON 控制符转义、`1B` 跨多字节拆包、6 类 `SourceMapping`、`BIND/UNBIND` `ResourceBindings`、瞬态与错误 `Diagnostics`、完整 `ProgramDelta`、正常 `EOF`、异常/超限错误结束、空心跳/合并空增量、多块流式输出）以及 12 组复杂示例 × 5 种分片（`60` 条完整流），逐帧校验共 **`38,658` 个补丁帧（`109,858,613` UTF-8 字节）**：`JSON.parse(serializedEnvelope.json)` 与 `JSON.parse(JSON.stringify(delta.envelope))` `100%` 深度相等且字符串逐字一致，`Buffer.byteLength(serializedEnvelope.json, 'utf8') === serializedEnvelope.utf8Bytes` `100%` 成立。
- **LoopbackServer 零重序列化与真实编译源码反向变异击杀**：在真实 TCP/HTTP/SSE 流式编译与有状态会话全过程中拦截监控 `JSON.stringify`，确认对 `BlockPatchEnvelope` 的调用次数为 **`0`**；同时建立双层反向变异验证：（1）对 `envelope` 注入抛错 `toJSON` 陷阱时生产传输层 `0` 异常通过；（2）在 `P1-01C` 与 [`run_r4_review_verification.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_r4_review_verification.mjs) 中将真实编译产物 `dist/src/server/loopbackServer.js` 的传输帧退回 `JSON.stringify(envelope)` 并启动真实 HTTP/SSE 服务回放，测试确定性失败拦截（`reverseMutationFallbackToStringifyKilled = true`，`realCompiledLoopbackServerMutationKilled = true`）。

---

## 3. 五轮连续独立 Node 进程正式性能门禁（`WIRE_READY_COMPILE` & `CORE_COMPILE`）

按 Section 4 冻结参数（`scaleBytes = 262144`、`cardCount = 350`、`chunkBytes = 1024`、`chunkCount = 256`、`warmup = 10`、`runs = 35`、`seed = 0`、`threshold = 60ms`、输入摘要 `sha256:9b831cade0ca90aae2a7b3c21f7547e695463b1f682823408a76ef12dfa711c7`），通过 [`run_r4_five_round_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/run_r4_five_round_gate.mjs) 连续启动 **5 个独立 Node 子进程**测量 `WIRE_READY_COMPILE` 与 **5 个独立 Node 子进程**测量 `CORE_COMPILE`（每轮均执行真实 TCP/HTTP/SSE 回环字节计量并通过严格校验器，零挑轮、全部保留，完整 350 个原始样本载于 [`performance-r4-five-rounds-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r4-five-rounds-report.json)）：

- **两指标生产路径关系如实说明**：`CORE_COMPILE` 与 `WIRE_READY_COMPILE` 运行**完全相同的单一生产 `CompilerSession` 代码路径**（未引入任何生产不需要的模式开关）。`WIRE_READY_COMPILE` 在计时区间内额外逐帧读取 `delta.serializedEnvelope.json` 并调用 `Buffer.byteLength(json, 'utf8') === utf8Bytes` 强制完成底层连续字符串物化与 UTF-8 字节核验（不再重复执行 `JSON.stringify`）。
- **测试环境与跨版本边界说明**：`Node.js v22.16.0`（`V8 12.4.254.21-node.26`），`13th Gen Intel(R) Core(TM) i5-13500HX`，Windows 11 `win32 10.0.22631 x64`，`compilerSourceSha256 = 4da47db5801a6fa7b5d16f0e64917ba6a7a3f67e1d13a2c64ae5bd621b8696ab`，`benchmarkSourceSha256 = 48bcdb2a863a88f329a30c5accb21e8e3bfac7f47f8ca366fbf5c95d4423a7e9`（本机仅安装 `Node.js v22.16.0`，未伪造 Linux / `Node.js v24.24.0` 数据）。

| 测量范围 (`measurementScope`) | 轮次 / 汇总 | `runId` | `P50` | `P95` | `P99` | `max` | `>=60ms` 次数 | 完整 JSON 字节 | 实测 TCP 字节 | 严格校验器 |
| :--- | :---: | :--- | ---: | ---: | ---: | ---: | :---: | ---: | ---: | :---: |
| **`WIRE_READY_COMPILE`** | 第 1 轮 | `...38ea6669` | **`24.1347 ms`** | `27.7658 ms` | `32.5842 ms` | `34.6906 ms` | `0 / 35` | `3,377,402 B` | `3,402,693 B` | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 2 轮 | `...11690674` | **`24.3120 ms`** | `27.3144 ms` | `30.7339 ms` | `32.4650 ms` | `0 / 35` | `3,377,402 B` | `3,402,700 B` | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 3 轮 | `...b9df215d` | **`24.0895 ms`** | `28.0125 ms` | `31.0246 ms` | `32.5670 ms` | `0 / 35` | `3,377,399 B` | `3,402,681 B` | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 4 轮 | `...6b5e9f9d` | **`24.5256 ms`** | `27.5108 ms` | `29.2397 ms` | `29.8420 ms` | `0 / 35` | `3,377,402 B` | `3,402,665 B` | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 5 轮 | `...0332d7a6` | **`24.7233 ms`** | `27.2227 ms` | `28.8746 ms` | `29.2148 ms` | `0 / 35` | `3,377,396 B` | `3,402,677 B` | `PASS` |
| **`WIRE_READY_COMPILE`** | **5 轮 `175` 样本总体** | — | **`24.3881 ms`** | **`28.0125 ms`** | **`32.4915 ms`** | **`34.6906 ms`** | **`0 / 175`** | `3,377,402 B` | `3,402,693 B` | **`5 / 5 PASS`** |
| **`CORE_COMPILE`** | 第 1~5 轮 `P50` | `5` 独立进程 | `21.9614` / `21.6860` / `22.2257` / `20.6080` / `20.8822 ms` | — | — | `30.6692 ms` | `0 / 175` | `3,377,402 B` | `3,402,680 B` | `5 / 5 PASS` |
| **`CORE_COMPILE`** | **5 轮 `175` 样本总体** | — | **`21.5935 ms`** | **`25.9454 ms`** | **`30.3917 ms`** | **`30.6692 ms`** | **`0 / 175`** | `3,377,402 B` | `3,402,680 B` | **`5 / 5 PASS`** |

此外，永久保留的 [`benchmark_wire_ready.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_wire_ready.mjs) 三口径同批对照（[`wire-ready-benchmark-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/wire-ready-benchmark-report.json)）实测：`CORE_COMPILE p50 = 20.6787 ms`、**`WIRE_READY_COMPILE p50 = 21.9530 ms`**、历史双序列化参考 `R3_COMPAT_STRINGIFY p50 = 30.9272 ms`（消除二次 `JSON.stringify` 削除了 **`87.57%`** 的外部重序列化附加开销，总耗时缩短 `-8.97 ms / -29.02%`）。

---

## 4. `P1-02` 严格报告验收校验器与 29 项强制反向测试逐项结果

[`benchmark_phase02_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs) 中的 `validatePerformanceReportFreshness` 已彻底重写：全程禁止隐式类型转换，严格校验 `reportKind === 'OFFICIAL_GATE_REPORT'`、`measurementScope === 'WIRE_READY_COMPILE'`、`wireReadyProof`、8 项冻结参数严格 `===`、`inputDigest`、`compilerSourceSha256`、`benchmarkSourceSha256`、`nodeVersion`、`v8Version`、`machine.{cpuModel,osPlatform,osRelease,osArch}`、`countGe60Ms`、`operationalMetrics.actualLoopbackBytes`（`httpBodyReceivedBytes === corePatchJsonBytes + sseFramingOverheadBytes` 且 `clientTcpSocketBytesRead > httpBodyReceivedBytes`）、`rawSamples`（长度 `35`，每项 `typeof === 'number' && Number.isFinite && >= 0`），并从 `rawSamples` 独立重算 `P50 / P95 / P99 / min / max`（容差 `1e-3 ms`）且要求重算 `P50 < 60`。

使用真实校验器与真实 CLI 子进程 `--check-report` 执行的全部 **29 / 29** 项测试结果（载于 [`r4-report-validator-negative-tests.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/r4-report-validator-negative-tests.json)）：

| # | 测试项 | 期望 `usableAsPass` | 实测 `usableAsPass` | CLI 退出码 | 真实校验器判定原因码 | 结果 |
| :---: | :--- | :---: | :---: | :---: | :--- | :---: |
| 1 | 合规 `OFFICIAL_GATE_REPORT` (`WIRE_READY_COMPILE`) | `true` | `true` | `0` | `[]` | **PASS** |
| 2 | 删除 `rawSamples`（独立审查变异 A） | `false` | `false` | `1` | `MISSING_OR_NON_ARRAY_RAW_SAMPLES` | **PASS** |
| 3 | 全部 `91ms` 但声明 `actualP50 = 36.9901`（独立审查变异 B） | `false` | `false` | `1` | `DECLARED_ACTUAL_P50_MISMATCH`, `RECOMPUTED_P50_EXCEEDS_FROZEN_GATE(91>=60)` 等 | **PASS** |
| 4 | `parameters.cardCount = 1`（独立审查变异 C） | `false` | `false` | `1` | `INVALID_PARAM_CARD_COUNT(1)` | **PASS** |
| 5 | 删除 `parameters.runs`（独立审查变异 D） | `false` | `false` | `1` | `INVALID_PARAM_RUNS(undefined)` | **PASS** |
| 6 | 删除 `parameters.warmup` | `false` | `false` | `1` | `INVALID_PARAM_WARMUP(undefined)` | **PASS** |
| 7 | 删除 `parameters.seed` | `false` | `false` | `1` | `INVALID_PARAM_SEED(undefined)` | **PASS** |
| 8 | `parameters.runs` 为字符串 `"35"` | `false` | `false` | `1` | `INVALID_PARAM_RUNS(35)` | **PASS** |
| 9 | `parameters.runs` 为 `null` | `false` | `false` | `1` | `INVALID_PARAM_RUNS(null)` | **PASS** |
| 10 | 缩小输入规模（`scaleBytes = 65536`） | `false` | `false` | `1` | `INVALID_PARAM_SCALE_BYTES(65536)` | **PASS** |
| 11 | 修改 `chunkCount = 128` | `false` | `false` | `1` | `INVALID_PARAM_CHUNK_COUNT(128)` | **PASS** |
| 12 | 自定义 `gate = 999` | `false` | `false` | `1` | `INVALID_PARAM_GATE_THRESHOLD_MS(999)`, `INVALID_GATE_THRESHOLD(999)` | **PASS** |
| 13 | `rawSamples` 存在负数（`-1.25`） | `false` | `false` | `1` | `INVALID_RAW_SAMPLE_VALUE(index=0,value=-1.25)` | **PASS** |
| 14 | `rawSamples` 存在 `null` | `false` | `false` | `1` | `INVALID_RAW_SAMPLE_VALUE(index=12,value=null)` | **PASS** |
| 15 | 缺失一个样本（`34` 个） | `false` | `false` | `1` | `INVALID_RAW_SAMPLES_LENGTH(expected=35,actual=34)` | **PASS** |
| 16 | 声明 `P95` 与重算不一致 | `false` | `false` | `1` | `DECLARED_P95_MISMATCH` | **PASS** |
| 17 | 声明 `P99` 与重算不一致 | `false` | `false` | `1` | `DECLARED_P99_MISMATCH` | **PASS** |
| 18 | 缺失 `benchmarkSourceSha256` | `false` | `false` | `1` | `MISSING_OR_MALFORMED_BENCHMARK_SOURCE_DIGEST` | **PASS** |
| 19 | 编译器源码摘要变化的旧报告 | `false` | `false` | `1` | `STALE_COMPILER_SOURCE_DIGEST` | **PASS** |
| 20A | `CORE_COMPILE` 报告直接冒充 `WIRE_READY` | `false` | `false` | `1` | `MEASUREMENT_SCOPE_MISMATCH`, `WIRE_READY_NOT_CONSUMED_IN_TIMED_INTERVAL` | **PASS** |
| 20B | `CORE_COMPILE` 篡改 `measurementScope` 字段冒充 `WIRE_READY` | `false` | `false` | `1` | `WIRE_READY_NOT_CONSUMED_IN_TIMED_INTERVAL`, `INVALID_WIRE_READY_UTF8_BYTES` | **PASS** |
| 21 | `DIAGNOSTIC_REPORT` 诊断报告拒绝 | `false` | `false` | `1` | `NON_OFFICIAL_REPORT_KIND` | **PASS** |
| 22A | 缺失正式测量范围 `measurementScope` | `false` | `false` | `1` | `MISSING_OR_INVALID_MEASUREMENT_SCOPE(undefined)` | **PASS** |
| 22B | 缺失正式计时范围说明 `timingIntervalSpecification` | `false` | `false` | `1` | `MISSING_TIMING_INTERVAL_SPECIFICATION` | **PASS** |
| 23 | `P50` 恰好等于 `60.0ms` 严格边界拒绝（必须 `< 60ms`） | `false` | `false` | `1` | `RECOMPUTED_P50_EXCEEDS_FROZEN_GATE(recomputedP50=60,gate=60)` | **PASS** |
| 24 | 缺失 `>=60ms` 次数统计 `countGe60Ms` | `false` | `false` | `1` | `MISSING_OR_MISMATCHED_COUNT_GE_60(declared=undefined,recomputed=0)` | **PASS** |
| 25 | 缺失实际 TCP 传输字节 `actualLoopbackBytes` | `false` | `false` | `1` | `MISSING_ACTUAL_LOOPBACK_BYTES` | **PASS** |
| 26 | 缺失 `nodeVersion` | `false` | `false` | `1` | `MISSING_NODE_VERSION` | **PASS** |
| 27 | 缺失机器 CPU 信息 `machine.cpuModel` | `false` | `false` | `1` | `MISSING_MACHINE_CPU_MODEL` | **PASS** |

---

## 5. 全量历史功能回归与外部复现命令

- `python -X utf8 scripts/intelligent-ui-reconstruction/phase-02/verify_all.py`：**`14 / 14` 步全部通过**（`24/24` Node 单测含真实编译产物源码反向变异击杀、`95,319/95,319` 前缀、`60/60` + `630/630` 清单回放、`SourceMapping` 确定性、`ResourceBinding` 增量绑定、`iui-runtime-abi/1.0`、`22+45+16` 变异测试、UTF-8/SSE 拆包、长文本 `1.9999x` 线性度、100 会话隔离、嵌套 JSX、符号卫生、Phase 01 冻结资产 `0` 改动、正式商城业务代码 `0` 改动）。

```powershell
# 1. 构建并运行 24 项 Node 单元测试（含 R4 Wire-ready、零重序列化与真实编译产物反向变异单测）
npm --prefix packages/intelligent-ui-compiler test

# 2. 连续五轮独立进程正式性能门禁（WIRE_READY_COMPILE + CORE_COMPILE，每轮均实测 TCP 字节）
node scripts/intelligent-ui-reconstruction/phase-02/run_r4_five_round_gate.mjs

# 3. 单轮独立正式门禁（默认 WIRE_READY_COMPILE；可传 --scope=CORE_COMPILE）与严格报告校验
node --expose-gc scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs
node scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs --check-report=scripts/intelligent-ui-reconstruction/phase-02/results/performance-r3-report.json

# 4. Wire-ready / Core / R3 双序列化兼容参考三口径对照基准
node --expose-gc scripts/intelligent-ui-reconstruction/phase-02/benchmark_wire_ready.mjs --scope=ALL

# 5. R4 38,658 帧序列化差分 + 29 项严格报告校验器反向测试 + 14 步全量回归
node --expose-gc scripts/intelligent-ui-reconstruction/phase-02/src/run_r4_review_verification.mjs
python -X utf8 scripts/intelligent-ui-reconstruction/phase-02/verify_all.py
```
