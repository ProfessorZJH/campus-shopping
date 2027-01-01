# 23 · Phase 02 第四轮独立审查收尾报告（`PHASE_02_R4_READY_FOR_INDEPENDENT_REVIEW`）

- **目标仓库与 PR**：`ProfessorZJH/campus-shopping` · `feat/intelligent-ui-reconstruction-phase-02-incremental-compiler`（[PR #174](https://github.com/ProfessorZJH/campus-shopping/pull/174)，堆叠于已通过审查的 Phase 01 基线 `fe95887eeef174129641e46cd8d4a50bcbd5853c`）
- **独立审查基准 HEAD**：`89dad3856094c698dc59ba8dba645c7ec16714f1`
- **本轮先复现后修复提交链**：
  1. `3761841ed42a1e2da335a29f51bb77318b56ef00`：在修改任何生产实现前，新增 [`benchmark_wire_ready.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_wire_ready.mjs) 与 [`reproduce_r4_baseline.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/reproduce_r4_baseline.mjs)，在 `89dad385` 上真实复现并落盘 [`r4-baseline-reproduction-89dad385.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/r4-baseline-reproduction-89dad385.json)。
  2. `b7fc18edd92c9f1e8cb70ca1d1c2c72a7ed53d76`：完成 `P1-01` Wire-ready `SerializedEnvelope` 生成与 `LoopbackServer` 零重序列化复用、`P1-02` 严格无隐式类型转换报告验收校验器、五轮独立进程性能门禁及 24 项反向测试。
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
- **LoopbackServer 零重序列化与反向变异击杀**：在真实 TCP/HTTP/SSE 流式编译与有状态会话全过程中拦截监控 `JSON.stringify`，确认对 `BlockPatchEnvelope` 的调用次数为 **`0`**；对 `envelope` 注入抛错 `toJSON` 陷阱时生产传输层 `0` 异常通过，而退回 `JSON.stringify(envelope)` 的反向变异被 `toJSON` 陷阱与调用监控双重确定性击杀（`reverseMutationFallbackToStringifyKilled = true`）。

---

## 3. 五轮连续独立 Node 进程正式性能门禁（`WIRE_READY_COMPILE` & `CORE_COMPILE`）

按 Section 4 冻结参数（`scaleBytes = 262144`、`cardCount = 350`、`chunkBytes = 1024`、`chunkCount = 256`、`warmup = 10`、`runs = 35`、`seed = 0`、`threshold = 60ms`、输入摘要 `sha256:9b831cade0ca90aae2a7b3c21f7547e695463b1f682823408a76ef12dfa711c7`），通过 [`run_r4_five_round_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/run_r4_five_round_gate.mjs) 连续启动 **5 个独立 Node 子进程**测量 `WIRE_READY_COMPILE` 与 **5 个独立 Node 子进程**测量 `CORE_COMPILE`（零挑轮、全部保留，完整 350 个原始样本载于 [`performance-r4-five-rounds-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r4-five-rounds-report.json)）：

- **两指标生产路径关系如实说明**：`CORE_COMPILE` 与 `WIRE_READY_COMPILE` 运行**完全相同的单一生产 `CompilerSession` 代码路径**（未引入任何生产不需要的模式开关）。`WIRE_READY_COMPILE` 在计时区间内额外逐帧读取 `delta.serializedEnvelope.json` 并调用 `Buffer.byteLength(json, 'utf8') === utf8Bytes` 强制完成底层连续字符串物化与 UTF-8 字节核验（不再重复执行 `JSON.stringify`）。
- **测试环境**：`Node.js v22.16.0`（`V8 12.4.254.21-node.26`），`13th Gen Intel(R) Core(TM) i5-13500HX`，Windows 11 `win32 10.0.22631 x64`，`compilerSourceSha256 = 66ca1734cc6752ecd2b4f9acb1140a008e809e86b66a12c173d4c9f689926a50`，`benchmarkSourceSha256 = ff6e2c33901c9a13c27073a85e63b6eedac6cacb484413153b74d14bd694a083`。

| 测量范围 (`measurementScope`) | 轮次 / 汇总 | `runId` | `P50` | `P95` | `P99` | `max` | `>=60ms` 次数 | 完整 JSON 字节 | 实测 TCP 字节 | 严格校验器 |
| :--- | :---: | :--- | ---: | ---: | ---: | ---: | :---: | ---: | ---: | :---: |
| **`WIRE_READY_COMPILE`** | 第 1 轮 | `...67f85c43` | **`23.2023 ms`** | `25.7544 ms` | `28.6217 ms` | `29.8829 ms` | `0 / 35` | `3,377,402 B` | `3,402,678 B` | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 2 轮 | `...f279a132` | **`22.9364 ms`** | `27.5377 ms` | `28.2255 ms` | `28.2958 ms` | `0 / 35` | `3,377,405 B` | — | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 3 轮 | `...121f4abb` | **`22.9283 ms`** | `27.6530 ms` | `32.7638 ms` | `35.3768 ms` | `0 / 35` | `3,377,404 B` | — | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 4 轮 | `...dace6ba4` | **`23.0123 ms`** | `28.3070 ms` | `29.3008 ms` | `29.6987 ms` | `0 / 35` | `3,377,402 B` | — | `PASS` |
| **`WIRE_READY_COMPILE`** | 第 5 轮 | `...76d8b136` | **`23.4632 ms`** | `28.1927 ms` | `29.4672 ms` | `29.8081 ms` | `0 / 35` | `3,377,399 B` | — | `PASS` |
| **`WIRE_READY_COMPILE`** | **5 轮 `175` 样本总体** | — | **`23.0937 ms`** | **`27.9777 ms`** | **`29.8275 ms`** | **`35.3768 ms`** | **`0 / 175`** | `3,377,402 B` | `3,402,678 B` | **`5 / 5 PASS`** |
| **`CORE_COMPILE`** | 第 1~5 轮 `P50` | `5` 独立进程 | `21.3537` / `20.9671` / `20.6433` / `20.7756` / `20.6466 ms` | — | — | `28.7519 ms` | `0 / 175` | `3,377,402 B` | `3,402,678 B` | `5 / 5 PASS` |
| **`CORE_COMPILE`** | **5 轮 `175` 样本总体** | — | **`20.8218 ms`** | **`24.9075 ms`** | **`27.9460 ms`** | **`28.7519 ms`** | **`0 / 175`** | `3,377,402 B` | `3,402,678 B` | **`5 / 5 PASS`** |

此外，永久保留的 [`benchmark_wire_ready.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_wire_ready.mjs) 三口径同批对照（[`wire-ready-benchmark-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/wire-ready-benchmark-report.json)）实测：`CORE_COMPILE p50 = 20.1980 ms`、**`WIRE_READY_COMPILE p50 = 22.4221 ms`**、历史双序列化参考 `R3_COMPAT_STRINGIFY p50 = 30.5529 ms`（消除二次 `JSON.stringify` 直接省去 `~8.13 ms / -26.6%` 总耗时）。

---

## 4. `P1-02` 严格报告验收校验器与 24 项强制反向测试逐项结果

[`benchmark_phase02_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs) 中的 `validatePerformanceReportFreshness` 已彻底重写：全程禁止隐式类型转换，严格校验 `reportKind === 'OFFICIAL_GATE_REPORT'`、`measurementScope === 'WIRE_READY_COMPILE'`、`wireReadyProof`、8 项冻结参数严格 `===`、`inputDigest`、`compilerSourceSha256`、`benchmarkSourceSha256`、`nodeVersion`、`v8Version`、`machine.cpuModel`、`rawSamples`（长度 `35`，每项 `typeof === 'number' && Number.isFinite && >= 0`），并从 `rawSamples` 独立重算 `P50 / P95 / P99 / min / max`（容差 `1e-3 ms`）且要求重算 `P50 < 60`。

使用真实校验器与真实 CLI 子进程 `--check-report` 执行的全部 **24 / 24** 项测试结果（载于 [`r4-report-validator-negative-tests.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/r4-report-validator-negative-tests.json)）：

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

---

## 5. 全量历史功能回归与外部复现命令

- `python -X utf8 scripts/intelligent-ui-reconstruction/phase-02/verify_all.py`：**`14 / 14` 步全部通过**（`23/23` Node 单测、`95,319/95,319` 前缀、`60/60` + `630/630` 清单回放、`SourceMapping` 确定性、`ResourceBinding` 增量绑定、`iui-runtime-abi/1.0`、`22+45+16` 变异测试、UTF-8/SSE 拆包、长文本 `1.9999x` 线性度、100 会话隔离、嵌套 JSX、符号卫生、Phase 01 冻结资产 `0` 改动、正式商城业务代码 `0` 改动）。

```powershell
# 1. 构建并运行 23 项 Node 单元测试（含 R4 Wire-ready 与传输层零重序列化单测）
npm --prefix packages/intelligent-ui-compiler test

# 2. 连续五轮独立进程正式性能门禁（WIRE_READY_COMPILE + CORE_COMPILE）
node scripts/intelligent-ui-reconstruction/phase-02/run_r4_five_round_gate.mjs

# 3. 单轮独立正式门禁（默认 WIRE_READY_COMPILE；可传 --scope=CORE_COMPILE）与严格报告校验
node --expose-gc scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs
node scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs --check-report=scripts/intelligent-ui-reconstruction/phase-02/results/performance-r3-report.json

# 4. Wire-ready / Core / R3 双序列化兼容参考三口径对照基准
node --expose-gc scripts/intelligent-ui-reconstruction/phase-02/benchmark_wire_ready.mjs --scope=ALL

# 5. R4 38,658 帧序列化差分 + 24 项严格报告校验器反向测试 + 14 步全量回归
node --expose-gc scripts/intelligent-ui-reconstruction/phase-02/src/run_r4_review_verification.mjs
python -X utf8 scripts/intelligent-ui-reconstruction/phase-02/verify_all.py
```
