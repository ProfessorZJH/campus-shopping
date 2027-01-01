# 22 · Phase 02 第三轮独立审查性能收尾报告（`PHASE_02_R3_READY_FOR_INDEPENDENT_REVIEW`）

- **目标仓库与 PR**：`ProfessorZJH/campus-shopping` · `feat/intelligent-ui-reconstruction-phase-02-incremental-compiler`（[PR #174](https://github.com/ProfessorZJH/campus-shopping/pull/174)，堆叠于已通过审查的 Phase 01 基线 `fe95887eeef174129641e46cd8d4a50bcbd5853c`）
- **本轮审查基准（B）**：`4071e807b53c1052ce66bc677e40bec7fcda9402`（`PHASE_02_FUNCTIONAL_REVIEW_PASSED` / `PHASE_02_PERFORMANCE_REVIEW_PENDING`）
- **上一轮对照基准（A）**：`1452f32caf6a5e2a127629d622ebf750e1ed67dc`
- **本轮性能整改提交（C 代码基线）**：`3c642a93f29d213cb40c21077f3d427adc48a113`（`compilerSourceSha256: 211d1aa9666b5651b3bfcb06144d9de05627893077b1dbbc8e5e890574f34c0c`）
- **本轮独立主基准入口**：[`benchmark_phase02_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs)
- **本轮机器可读性能证据**：
  1. [`performance-r3-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r3-report.json)
  2. [`performance-abc-comparison.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-abc-comparison.json)
  3. [`cpu-profile-summary.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/cpu-profile-summary.json)

---

## 1. 真实 V8 CPU / Heap Profile 热点定位（先剖析后优化）

在修改任何编译器代码前，使用 `node:inspector` 在与正式计时严格分离的独立进程通道上对基准 `4071e807` 执行冻结主负载（`256KiB` / `350 Card` / `1024B` 固定分片 + `finish("EOF_NORMAL")`）：
- **V8 Sampling CPU Profiler**（`100μs` 采样间隔，预热后连续采样 `120` 轮，基准捕获 `7,941` 个真实 CPU 样本，优化后同口径降至 **`4,300` 个样本，总 CPU 采样削减 `-45.85%`**）；
- **V8 Precise Coverage Call Count**（单轮精确记录每个编译函数的实际调用次数）；
- **V8 Sampling Heap Profiler**（`512B` 采样间隔，采样 `20` 轮分配热点）。

### 1.1 基准 `4071e807` 实测 Top 10 CPU 热点（`7,941` 样本 = `100%`）

完整 20 阶段拆解与分配统计载于 [`cpu-profile-summary.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/cpu-profile-summary.json)：

| 排名 | 函数名称 | 文件位置 | 自身 CPU | 累计 CPU | 单轮调用次数 | 分配特征 | 改进方案 | 是否必要工作 |
| :---: | :--- | :--- | ---: | ---: | ---: | :--- | :--- | :--- |
| `1` | `PatchEnvelopeEmitter.buildEnvelope` | [`patchEmitter.ts`](../../../../packages/intelligent-ui-compiler/src/patch/patchEmitter.ts) | `41.75%` (`3,315`) | `48.57%` (`3,857`) | `257` | 每帧 10 次 `JSON.stringify`、11 次 `[...arr]` 克隆、拼接两个 ~14KiB 混合编码 `ConsString`（触发 ~7.1MiB UTF-16 扁平化） | 会话常量头与 FNV-1a 前缀构造期单次预计算；直接移交非空数组零克隆；抑制无诊断节点空 `nodeBindings`；单遍融合 FNV-1a 哈希与精确 UTF-8 字节计数（优化后自身样本 `3,315 -> 2,123`） | 部分必要（增量序列化与完整性哈希必要；重复头部序列化、空绑定、克隆与双 `ConsString` 展平冗余） |
| `2` | `(garbage collector)` | V8 Native Runtime GC | `10.24%` (`813`) | `10.24%` (`813`) | — | 由 `261,444` 次 `chars[]` 指针数组写入、`3,399` 次 `chars.slice()`、`>25,000` 个空数组、`1,752` 个急切 `Map/Set` 及 `ConsString` 展平触发 | 解码页改为单块连续 `60KiB` `ArrayBuffer` 无指针布局（惰性分配 Astral `cp`）、复用冻结空数组、延迟初始化 `Map/Set`、消除巨型 `ConsString` 展平 | 否（优化后 GC CPU 样本 `813 -> 326`，下降 **`-59.90%`**） |
| `3` | `PersistentIncrementalEngine.advance` | [`persistentLexer.ts`](../../../../packages/intelligent-ui-compiler/src/lexer/persistentLexer.ts) | `7.86%` (`624`) | `24.03%` (`1,908`) | `257` | 直接分配低，但每标量执行 `switch` + 4 次解码器边界检查方法调用（约 `105` 万次/轮） | 合并单次页查表 `charAndRecordLenAt`，并在 `JSX_CHILDREN` 对非 `{`/`<` 连续纯文本执行 TypedArray 页内批量快扫 `scanPlainJsxText` | 是（核心词法状态机，优化后自身样本 `624 -> 80`，累计 `1,908 -> 817`） |
| `4` | `IncrementalUtf8Decoder.emitScalar` | [`incrementalDecoder.ts`](../../../../packages/intelligent-ui-compiler/src/utf8/incrementalDecoder.ts) | `7.49%` (`595`) | `7.49%` (`595`) | `261,444` | 每字节调用 `String.fromCodePoint` 并写入 `Array<string>(4096)` 触发 V8 GC 写屏障 | 单块 `ArrayBuffer` 承载 `u16/startByte/byteLen/line/col`，并在 `push()` 内联可打印 ASCII 快循环与同分片多字节 UTF-8 直接解码 | 坐标索引必要，逐字节建 JS 字符串与指针数组非必要（样本 `595 -> 0`） |
| `5` | `process.cpuUsage` | [`compilerSession.ts`](../../../../packages/intelligent-ui-compiler/src/session/compilerSession.ts) | `5.48%` (`435`) | `5.48%` (`435`) | `514` | 每 `1KiB` 分片进出各调 1 次 OS `GetProcessTimes` 内核调用并分配 `{ user, system }` | 改为会话首帧与 `finish()`（及显式 `getMetrics()`）按会话边界采样 | 否（逐分片内核调用纯属计量层开销，样本 `435 -> 0`） |
| `6` | `Buffer.byteLength` | [`patchEmitter.ts`](../../../../packages/intelligent-ui-compiler/src/patch/patchEmitter.ts) | `4.65%` (`369`) | `4.65%` (`369`) | `257` | 对未扁平化 `fullEnvelopeJson`（含中文双字节段）触发 C++ 整串 UTF-16 展平与二次扫描（3.56MiB/轮） | 在 `feedJsonToFnvAndCountUtf8` 单遍哈希循环中同步精确计算 UTF-8 字节数（含 BMP/代理对边界单测校验），热路径 `0` 次 `Buffer.byteLength` | 字节计量必要，拼接整包与跨 C++ 二次扫描非必要（样本 `369 -> 0`） |
| `7` | `IncrementalUtf8Decoder.sliceText` | [`incrementalDecoder.ts`](../../../../packages/intelligent-ui-compiler/src/utf8/incrementalDecoder.ts) | `4.61%` (`366`) | `4.61%` (`366`) | `3,399` | 每次调用执行 `page.chars.slice(...).join('')` 分配子数组并逐字符拼接 | 短串走无分配快循环，长 ASCII 串走共享 `ASCII_SLICE_BUF.toString('latin1')` 生成 V8 单字节串，BMP 串走 `utf16le` | 切片必要，中间子数组与 `join` 非必要（自身样本 `366 -> 25`） |
| `8` | `computeDeterministicHash` | [`stateIdentity.ts`](../../../../packages/intelligent-ui-compiler/src/identity/stateIdentity.ts) | `2.00%` (`159`) | `2.00%` (`159`) | `257` | 展平 3.50MiB `hashCanonicalJson` 且重复哈希相同会话头 257 次 | 构造期预哈希常量会话头前缀，区分单态 `feedAsciiToFnv` 与单遍融合 `feedJsonToFnvAndCountUtf8` 写入无装箱 `Int32Array(3)` 寄存器 + `HEX_BYTE` 查表 | 是（协议完整性校验必要工作；融合后 472 样本同时替代原哈希 + `Buffer.byteLength` + `7.1MiB` `ConsString` 展平） |
| `9` | `upsertComponentNodeInstruction` | [`programGenerator.ts`](../../../../packages/intelligent-ui-compiler/src/codegen/programGenerator.ts) | `1.85%` (`147`) | `3.48%` (`276`) | `1,775` | 入口无条件分配 8 个空数组 + `emptyDelta()` 展开 11 个空数组；跨分片 `Text` 闭合重发完整 16 字段指令 `238` 次；`component::` 模板拼接 | 共享冻结空数组、组件 `SourceMapping` 以 `nodeId` 直连索引、新增 `registerTextNodeInstruction`，跨分片 `Text` 闭合由 `APPEND_TEXT` 原地同步 `sourceSpan` | `1,537` 条指令必要，`238` 次重复 `Text` 指令与空数组风暴冗余（自身样本 `147 -> 66`） |
| `10` | `IncrementalUtf8Decoder.push` | [`incrementalDecoder.ts`](../../../../packages/intelligent-ui-compiler/src/utf8/incrementalDecoder.ts) | `1.28%` (`102`) | `8.30%` (`659`) | `256` | 逐字节函数分派 `expectedUtf8Len` + `emitScalar` 共 52 万次调用，多字节中文每次分配 `pendingBytes = [b]` | 页内可打印 ASCII 段与同分片多字节 UTF-8 全部内联解码，跨分片尾字节改用固定 `Uint8Array(4)` | 是（RFC 3629 流式 UTF-8 解码必要工作，累计样本 `659 -> 342`，解码器保留内存估算由 `6.29MiB` 降至 `3.93MiB`） |

### 1.2 R2 额外开销 12 项逐项核查结论

对 `4071e807` 补丁体积增长（`patch-byte-breakdown-report.json` 口径 `3,231,962 -> 3,636,788 B`，`+404,826 B`）的精确拆解与处置：
1. **`openingTagSpan` 重复对象**：`4071e807` 对 `486` 个跨分片元素在流中预览和 `CONFIRM_CLOSE` 各调一次 `spanFromIndices`（共构造 `1,187` 个对象、序列化 `1,187` 次）。本轮在 `OpenJsxFrame` 缓存 `openingTagSpanCache`（仅构造 `701` 次），且在 `CONFIRM_CLOSE` 更新 `SourceMapping` 时省略未变化的 `openingTagSpan`（服务端与 `BlockPatchConsumer` 原地保留原 `openingTagSpan`），消除 `486` 次重复序列化（节省约 `56 KiB`）。
2. **`Text` `ComponentInstruction` 重复上下文**：`4071e807` 在 `flushStreamingFrameTextRunDelta` 构造 4 层临时 `previewTextNode` 包装对象，且在 `</Text>` 闭合时重发完整 16 字段 `Text` 指令（`588` 次发射对应 `350` 个 `Text` 节点）。本轮消除 `previewTextNode` 临时包装，改为首次出现发射 1 次 `Text` 指令（`350` 次），跨分片追加由 [`blockPatchConsumer.ts`](../../../../packages/intelligent-ui-compiler/src/consumer/blockPatchConsumer.ts) 在 `APPEND_TEXT` 时原地同步 `Text` 指令 `sourceSpan`（节省约 `118 KiB`）。
3. **无诊断节点空 `nodeBindings` 抑制**：`IncrementalDiagnosticTable` 新增 `nodesWithEmittedDiagnostics` 追踪，对从未发射过诊断的节点跳过 `{ nodeId, diagnosticIds: [] }` 空增量（仍对曾发过瞬态 `IUI-I003` 的跨分片闭合节点照常发射 `[]` 清空绑定），消除 `~701` 条空绑定并使 `255/257` 帧直接命中 `EMPTY_DIAG_JSON` 常量串（再省约 `13.5 KiB`）。
4. **其余核查项与两套会话 ID 字节口径说明**：热路径存在 **0 次**全量 `Map -> Array` 转换、**0 次**全量程序/AST 快照构建、**0 次**历史文本重拼接；`WeakMap` 缓存整包 `fullEnvelopeJson` 实测使 V8 Ephemeron GC 样本上升 `+44%`（`813 -> 1,168`），故采用无整包拼接的单遍融合哈希与字节计量。在相同 `patch-byte-breakdown-report.json` 长会话 ID 口径下核心补丁 JSON 降至 **`3,449,083 B`**（较 R2 `3,636,788 B` 减少 **`187,705 B` / `-5.16%`**）；在 `benchmark_phase02_gate.mjs` 短会话 ID（`audit_gate`/`maudit_gate` 跨 `257` 帧信封头差异）口径下 `serializedBytes` 由 B 的 `3,566,649 B` 降至 **`3,378,936 B`**（减少 **`187,713 B` / `-5.26%`**，回环 `corePatchJsonBytes = 3,387,171 B`、`clientTcpSocketBytesRead = 3,399,550 B`），历史业务与源码重传严格为 `0 B`。

---

## 2. 同环境隔离 Worktree A / B / C 交错性能对照

在同一主机（`13th Gen Intel Core i5-13500HX`，Windows 11 `10.0.22631`）、相同依赖版本（`acorn@8.14.1`、`acorn-jsx@5.3.2`、`ajv@8.17.1`）、相同 `262,144 B` 输入（`sha256:9b831cade0ca90aae2a7b3c21f7547e695463b1f682823408a76ef12dfa711c7`）、相同 `1024B` 分片与相同计时边界下，使用三个独立 Git Worktree 子进程按 `A → B → C → C → B → A` 严格交错顺序串行测量（零并发 CPU 干扰，完整原始样本见 [`performance-abc-comparison.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-abc-comparison.json)）：

| 运行时与版本 | 样本数（预热+正式） | `p50` | `p75` | `p90` | `p95` | `p99` | `max` | 单轮均摊 CPU | 累计 GC 耗时（次数） | `serializedBytes` | 相对 B (`4071e807`) `p50` | 相对 A (`1452f32c`) `p50` |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Node `v22.16.0` · A (`1452f32c`)** | `40 + 140` | `32.8542 ms` | `34.1952 ms` | `36.1064 ms` | `37.2704 ms` | `39.8662 ms` | `40.8695 ms` | `12.6071 ms` | `377.82 ms` (`373`) | `3,217,712 B` | — | 基准 |
| **Node `v22.16.0` · B (`4071e807`)** | `40 + 140` | `35.3252 ms` | `36.4317 ms` | `38.9587 ms` | `40.2136 ms` | `44.8345 ms` | `45.1606 ms` | `12.6286 ms` | `401.39 ms` (`408`) | `3,566,649 B` | 基准 (`+7.52%` vs A) | `+7.52%` |
| **Node `v22.16.0` · C (`3c642a93`)** | `40 + 140` | **`20.2066 ms`** | **`21.0485 ms`** | **`22.4558 ms`** | **`23.3804 ms`** | **`26.3758 ms`** | **`28.2393 ms`** | **`8.0500 ms`** | **`158.35 ms` (`140`)** | **`3,378,942 B`** | **`-42.80%` (`-15.12ms`)** | **`-38.50%` (`-12.65ms`)** |
| **Node `v22.23.2` · A (`1452f32c`)** | `20 + 70` | `32.6371 ms` | `33.8127 ms` | `35.1443 ms` | `36.4796 ms` | `40.4232 ms` | `42.9932 ms` | `9.6143 ms` | `187.24 ms` (`186`) | `3,217,703 B` | — | 基准 |
| **Node `v22.23.2` · B (`4071e807`)** | `20 + 70` | `36.0015 ms` | `37.5986 ms` | `39.5563 ms` | `40.5588 ms` | `45.4963 ms` | `46.3075 ms` | `13.8714 ms` | `200.49 ms` (`205`) | `3,566,654 B` | 基准 (`+10.31%` vs A) | `+10.31%` |
| **Node `v22.23.2` · C (`3c642a93`)** | `20 + 70` | **`20.4050 ms`** | **`21.6387 ms`** | **`24.0666 ms`** | **`24.5853 ms`** | **`26.9544 ms`** | **`28.7197 ms`** | **`9.5858 ms`** | **`80.33 ms` (`73`)** | **`3,378,936 B`** | **`-43.32%` (`-15.60ms`)** | **`-37.48%` (`-12.23ms`)** |

- **独立最小主基准 [`performance-r3-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r3-report.json)（10 预热 + 35 正式测量）**：**`p50 = 20.6619 ms`**（**同时达成 `< 60ms` 冻结硬门槛与 `<= 30ms` 本地挑战目标，连最慢单次 `max = 26.5554 ms` 亦低于 `30ms`**），`p75 = 21.5446 ms`，`p90 = 22.4737 ms`，`p95 = 23.1410 ms`，`p99 = 25.5021 ms`，单轮均摊 CPU `4.4571 ms`（35 轮合计 `156 ms`），35 轮累计 GC `42.5768 ms`（`37` 次事件，均摊 `1.2165 ms/轮`），峰值 V8 Heap `36,572,240 B`（`34.88 MiB`，编译器保留内存估算 `3,932,480 B`），`finish p50 = 0.0953 ms`，`serializedBytes = 3,378,936 B`，真实回环 TCP 读取 `3,399,550 B`，`patchCount = 257`，`sourceMappingUpdates = 1,187`（`701` 唯一键 + `486` 闭合更新），`astNodesCreated = 1,051`，`astNodesReused = 44,506`。
- **仓库正式命令 [`performance-r1-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r1-report.json)**：**`p50 = 20.2980 ms < 60.0 ms`**（`p95 = 23.6142 ms`，`p99 = 27.9033 ms`，`max = 28.2423 ms`，通过）。
- **环境限制诚实声明**：当前主机安装了 Node.js `v22.16.0` 与 `v22.23.2`，未安装 Node.js `24.x`（无 `nvm`/`fnm`/`volta` 或 Node 24 二进制），按规定零虚构外部 Node 24 数据；同机 `p50` 较 `4071e807` 削减 `-42.80% ~ -43.32%`、CPU 采样削减 `-45.85%`、GC 总耗时削减 `-60.55%`，为外部独立审查 Node 24 环境（原 `61.18~65.05ms`）留出充裕安全余量。

---

## 3. 失败证据持久化与防陈旧报告误用修复

针对外部审查发现的“先断言抛错导致失败样本未落盘、目录残留旧成功报告”缺陷，已在 [`run_r1_review_verification.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_r1_review_verification.mjs) 与 [`benchmark_phase02_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs) 同步完成整改并经强制失败注入验证：

1. **先落盘后判定退出码（含异步 GC 记录刷新）**：在 `gcObserver.disconnect()` 前通过 `setImmediate` + `takeRecords()` 刷新真实 V8 GC 事件；无论 `passed` 或 `COMMITTED` 状态如何，均先生成唯一 `runId`，将包含 `timestamp`、`headSha`、`compilerSourceSha256`、`nodeVersion`、`machine`、`inputDigest`、`parameters`、`rawSamples`、`gateThreshold`、`actualP50`、`passed`、`failureReason` 的完整报告写入目标路径，并归档至 `var/verify/phase-02-perf-history/<runId>.json`（追加式保留全部历史样本），落盘完成后若 `passed === false` 再抛出断言错误 / 以退出码 `1` 退出。
2. **陈旧与非标准参数报告自动拒绝**：`evaluatePersistedPerfReportFreshness` 与 `--check-report`（支持 `--mark-stale=true` 落盘标记）严格校验 `compilerSourceSha256`、`nodeVersion`、`machine.cpuModel`、`inputDigest`、冻结标准参数（`256KiB / 1024B / warmup>=10 / runs>=35 / gate<=60ms`）及 `passed === true && allPassed === true`。

---

## 4. 全量功能、安全与长文本线性度回归核查

- **全量 13 步验证套件**（`python -X utf8 scripts/intelligent-ui-reconstruction/phase-02/verify_all.py`）：**`13 / 13` 全部通过**，Phase 01 冻结资产 SHA-256 `100%` 零改动。
- **已冻结能力零退化**：`21/21` Node 编译器单测（含单遍 UTF-8 字节计量与 `Buffer.byteLength(JSON.stringify(envelope))` 精确等价断言）、`60/60` + `630/630` 完整 `ProgramManifest` JSON 回放一致、`95,319/95,319` 流式前缀、`16/16` R2 语义与 ABI 变异、`22/22` + `45/45` 防作弊变异、`12` 确定性 + `105` 随机 UTF-8/SSE 网络拆包、`14×5` 嵌套 JSX 与符号卫生全部通过。
- **单连续长 `<Text>` 线性度保持**（[`long-text-materialization-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/long-text-materialization-report.json)）：`16KiB -> 64KiB -> 256KiB` 词法扫描指数 `1.0000`、切片指数 `1.0000`（`262,143 B = 1.0000x`）、总热路径物化指数 `1.0003`（`524,259 B = 1.9999x <= 4.0x`），`frontierCandidateTextBytes = 0`。

---

## 5. 外部独立复现命令

```powershell
# 1. 构建编译器并运行 21 项单测
npm --prefix packages/intelligent-ui-compiler test

# 2. 独立最小主基准（支持 --warmup=10 --runs=35 --chunkBytes=1024 --seed=0 --output=...）
node --expose-gc scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs

# 3. 仓库正式 R1 性能门禁命令
node --expose-gc scripts/intelligent-ui-reconstruction/phase-02/src/run_r1_review_verification.mjs --mode=performance

# 4. 校验现有性能报告是否与当前源码摘要一致（防陈旧报告误用）
node scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs --check-report=scripts/intelligent-ui-reconstruction/phase-02/results/performance-r3-report.json

# 5. 一键离线全量回归与发布静态门禁
python -X utf8 scripts/intelligent-ui-reconstruction/phase-02/verify_all.py
python -X utf8 scripts/verify-release.py
```
