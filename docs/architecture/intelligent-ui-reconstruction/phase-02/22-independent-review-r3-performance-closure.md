# 22 · Phase 02 第三轮独立审查性能收尾报告（`PHASE_02_R3_READY_FOR_INDEPENDENT_REVIEW`）

- **目标仓库与 PR**：`ProfessorZJH/campus-shopping` · `feat/intelligent-ui-reconstruction-phase-02-incremental-compiler`（[PR #174](https://github.com/ProfessorZJH/campus-shopping/pull/174)，堆叠于已通过审查的 Phase 01 基线 `fe95887eeef174129641e46cd8d4a50bcbd5853c`）
- **本轮审查基准（B）**：`4071e807b53c1052ce66bc677e40bec7fcda9402`（`PHASE_02_FUNCTIONAL_REVIEW_PASSED` / `PHASE_02_PERFORMANCE_REVIEW_PENDING`）
- **上一轮对照基准（A）**：`1452f32caf6a5e2a127629d622ebf750e1ed67dc`
- **本轮独立主基准入口**：[`benchmark_phase02_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs)
- **本轮机器可读性能证据**：
  1. [`performance-r3-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r3-report.json)
  2. [`performance-abc-comparison.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-abc-comparison.json)
  3. [`cpu-profile-summary.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/cpu-profile-summary.json)

---

## 1. 真实 V8 CPU / Heap Profile 热点定位（先剖析后优化）

在修改任何编译器代码前，使用 `node:inspector` 在与正式计时严格分离的独立进程通道上对基准 `4071e807` 执行冻结主负载（`256KiB` / `350 Card` / `1024B` 固定分片 + `finish("EOF_NORMAL")`）：
- **V8 Sampling CPU Profiler**（`100μs` 采样间隔，预热后连续采样 `120` 轮，共捕获 `7,941` 个真实 CPU 样本）；
- **V8 Precise Coverage Call Count**（单轮精确记录每个编译函数的实际调用次数）；
- **V8 Sampling Heap Profiler**（`512B` 采样间隔，采样 `20` 轮分配热点）。

### 1.1 基准 `4071e807` 实测 Top 10 CPU 热点（`7,941` 样本 = `100%`）

完整 20 阶段拆解与分配统计载于 [`cpu-profile-summary.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/cpu-profile-summary.json)：

| 排名 | 函数名称 | 文件位置 | 自身 CPU | 累计 CPU | 单轮调用次数 | 分配特征 | 改进方案 | 是否必要工作 |
| :---: | :--- | :--- | ---: | ---: | ---: | :--- | :--- | :--- |
| `1` | `PatchEnvelopeEmitter.buildEnvelope` | [`patchEmitter.ts`](../../../../packages/intelligent-ui-compiler/src/patch/patchEmitter.ts) | `41.75%` | `48.57%` | `257` | 每帧 10 次 `JSON.stringify`、11 次 `[...arr]` 克隆、拼接两个 ~14KiB 混合编码 `ConsString`（触发 ~7.1MiB UTF-16 扁平化） | 会话常量头与 FNV-1a 前缀构造期单次预计算；直接移交非空数组零克隆；空字段走常量串快路径；对扁平片段直接哈希与计字节 | 部分必要（增量序列化与完整性哈希必要；重复头部序列化、克隆与双 `ConsString` 展平冗余） |
| `2` | `(garbage collector)` | V8 Native Runtime GC | `10.24%` | `10.24%` | — | 由 `261,444` 次 `chars[]` 指针数组写入、`3,399` 次 `chars.slice()`、`>25,000` 个空数组、`1,752` 个急切 `Map/Set` 及 `ConsString` 展平触发 | 移除解码页指针数组、复用冻结空数组、按需延迟初始化 `Map/Set`、消除巨型 `ConsString` 展平 | 否（随临时分配消除同步下降 `-58.4%`） |
| `3` | `PersistentIncrementalEngine.advance` | [`persistentLexer.ts`](../../../../packages/intelligent-ui-compiler/src/lexer/persistentLexer.ts) | `7.86%` | `24.03%` | `257` | 直接分配低，但每标量执行 `switch` + 4 次解码器边界检查方法调用（约 `105` 万次/轮） | 合并单次页查表 `charAndRecordLenAt`，并在 `JSX_CHILDREN` 对非 `{`/`<` 连续纯文本在 `Int32Array` 页内批量快扫 | 是（核心词法状态机，改为页内批量扫描后自身样本 `624 -> 68`） |
| `4` | `IncrementalUtf8Decoder.emitScalar` | [`incrementalDecoder.ts`](../../../../packages/intelligent-ui-compiler/src/utf8/incrementalDecoder.ts) | `7.49%` | `7.49%` | `261,444` | 每字节调用 `String.fromCodePoint` 并写入 `Array<string>(4096)` 触发 V8 GC 写屏障 | 解码页改为纯无装箱 `Int32Array` + `Uint8Array` + `Uint16Array`，并在 `push()` 内联可打印 ASCII 页内快循环 | 坐标索引必要，逐字节建 JS 字符串与指针数组非必要 |
| `5` | `process.cpuUsage` | [`compilerSession.ts`](../../../../packages/intelligent-ui-compiler/src/session/compilerSession.ts) | `5.48%` | `5.48%` | `514` | 每 `1KiB` 分片进出各调 1 次 OS `GetProcessTimes` 内核调用并分配 `{ user, system }` | 改为会话首帧与 `finish()`（及流中显式 `getMetrics()`）按会话边界采样 | 否（逐分片内核系统调用纯属计量层开销） |
| `6` | `Buffer.byteLength` | [`patchEmitter.ts`](../../../../packages/intelligent-ui-compiler/src/patch/patchEmitter.ts) | `4.65%` | `4.65%` | `257` | 对未扁平化 `fullEnvelopeJson`（含中文双字节段）触发整串 UTF-16 展平与扫描（3.56MiB/轮） | 仅对已扁平分段调用 `Buffer.byteLength`（单字节串 V8 O(1) 直接返回长度），固定模板长度算术累加 | 字节计量必要，拼接整包再展平非必要 |
| `7` | `IncrementalUtf8Decoder.sliceText` | [`incrementalDecoder.ts`](../../../../packages/intelligent-ui-compiler/src/utf8/incrementalDecoder.ts) | `4.61%` | `4.61%` | `3,399` | 每次调用执行 `page.chars.slice(...).join('')` 分配子数组并逐字符拼接 | 短串走无分配快循环，长串直接通过 `Buffer.from(typedPage).toString('latin1'/'utf16le')` 单次解码 | 切片必要，中间子数组与 `join` 非必要（样本 `366 -> 22`） |
| `8` | `computeDeterministicHash` | [`patchEmitter.ts`](../../../../packages/intelligent-ui-compiler/src/patch/patchEmitter.ts) | `2.00%` | `2.00%` | `257` | 展平 3.50MiB `hashCanonicalJson` 且重复哈希相同会话头 257 次 | 构造期预哈希常量会话头前缀，逐帧将扁平 JSON 段流式馈入无装箱 `Int32Array(3)` 寄存器 | 是（协议完整性校验必要工作） |
| `9` | `upsertComponentNodeInstruction` | [`programGenerator.ts`](../../../../packages/intelligent-ui-compiler/src/codegen/programGenerator.ts) | `1.85%` | `3.48%` | `1,775` | 入口无条件分配 8 个空数组 + `emptyDelta()` 展开 11 个空数组；跨分片 `Text` 闭合重复发送完整 16 字段指令 `238` 次 | 共享冻结空数组、按需延迟分配、新增 `registerTextNodeInstruction`，跨分片 `Text` 闭合由 `APPEND_TEXT` 原地同步 `sourceSpan` | `1,537` 条指令必要，`238` 次重复 `Text` 指令与空数组风暴冗余 |
| `10` | `IncrementalUtf8Decoder.push` | [`incrementalDecoder.ts`](../../../../packages/intelligent-ui-compiler/src/utf8/incrementalDecoder.ts) | `1.28%` | `8.30%` | `256` | 逐字节函数分派 `expectedUtf8Len` + `emitScalar` 共 52 万次调用 | 页内可打印 ASCII 段批量解码，多字节/CR/非法字节/上限截断保持原精确分支 | 是（RFC 3629 流式 UTF-8 解码必要工作） |

### 1.2 R2 额外开销 12 项逐项核查结论

对 `4071e807` 补丁体积增长（`3,231,962 -> 3,636,788 B`，`+404,826 B`）的精确拆解与处置：
1. **`openingTagSpan` 重复对象**：`4071e807` 对 `486` 个跨分片元素在流中预览和 `CONFIRM_CLOSE` 各调一次 `spanFromIndices`（共构造 `1,187` 个对象、序列化 `1,187` 次）。本轮在 `OpenJsxFrame` 缓存 `openingTagSpanCache`（仅构造 `701` 次），且在 `CONFIRM_CLOSE` 更新 `SourceMapping` 时省略未变化的 `openingTagSpan`（消费者与服务端映射表原地保留原 `openingTagSpan`），消除 `486` 次重复序列化（节省约 `56 KiB`）。
2. **`Text` `ComponentInstruction` 重复上下文**：`4071e807` 在 `flushStreamingFrameTextRunDelta` 构造 4 层临时 `previewTextNode` 包装对象，且在 `</Text>` 闭合时重发完整 16 字段 `Text` 指令（`588` 次发射对应 `350` 个 `Text` 节点）。本轮消除 `previewTextNode` 临时包装，改为首次出现发射 1 次 `Text` 指令（`350` 次），跨分片追加由 [`blockPatchConsumer.ts`](../../../../packages/intelligent-ui-compiler/src/consumer/blockPatchConsumer.ts) 在 `APPEND_TEXT` 时同步更新 `Text` 指令 `sourceSpan`（节省约 `118 KiB`）。
3. **其余核查项确认**：热路径存在 **0 次**全量 `Map -> Array` 转换、**0 次**全量程序/AST 快照构建、**0 次**历史文本重拼接；尝试以 `WeakMap` 缓存整包 `fullEnvelopeJson` 实测使 V8 Ephemeron GC 样本上升 `+44%`（`813 -> 1,168`），故采用无整包拼接的分段直接计量方案，总核心补丁 JSON 降至 **`3,462,554 B`**（较 R2 减少 **`174,234 B`**，历史业务与源码重传仍严格为 `0 B`）。

---

## 2. 同环境隔离 Worktree A / B / C 交错性能对照

在同一主机（`13th Gen Intel Core i5-13500HX`，Windows 11 `10.0.22631`）、相同依赖版本（`acorn@8.14.1`、`acorn-jsx@5.3.2`、`ajv@8.17.1`）、相同 `262,144 B` 输入（`sha256:9b831cade0ca90aae2a7b3c21f7547e695463b1f682823408a76ef12dfa711c7`）、相同 `1024B` 分片与相同计时边界下，使用三个独立 Git Worktree 子进程按 `A → B → C → C → B → A` 严格交错顺序串行测量（零并发 CPU 干扰，完整原始样本见 [`performance-abc-comparison.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-abc-comparison.json)）：

| 运行时与版本 | 样本数（预热+正式） | `p50` | `p75` | `p90` | `p95` | `p99` | `max` | 峰值 V8 Heap | `serializedBytes` | 相对 B (`4071e807`) `p50` | 相对 A (`1452f32c`) `p50` |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Node `v22.16.0` · A (`1452f32c`)** | `40 + 140` | `32.0920 ms` | `33.5028 ms` | `35.9446 ms` | `37.2079 ms` | `39.9397 ms` | `43.6962 ms` | `53.68 MiB` | `3,217,706 B` | — | 基准 |
| **Node `v22.16.0` · B (`4071e807`)** | `40 + 140` | `34.8832 ms` | `36.4760 ms` | `38.9048 ms` | `39.7540 ms` | `43.5500 ms` | `46.6205 ms` | `54.25 MiB` | `3,566,660 B` | 基准 (`+8.70%` vs A) | `+8.70%` |
| **Node `v22.16.0` · C（本轮 R3）** | `40 + 140` | **`21.6850 ms`** | **`22.5413 ms`** | **`24.0257 ms`** | **`25.1940 ms`** | **`27.5920 ms`** | **`28.5843 ms`** | **`42.67 MiB`** | **`3,392,388 B`** | **`-37.84%` (`-13.20ms`)** | **`-32.43%` (`-10.41ms`)** |
| **Node `v22.23.2` · A (`1452f32c`)** | `20 + 70` | `32.6582 ms` | `33.8906 ms` | `35.7548 ms` | `36.6743 ms` | `39.2974 ms` | `40.4281 ms` | `53.91 MiB` | `3,217,708 B` | — | 基准 |
| **Node `v22.23.2` · B (`4071e807`)** | `20 + 70` | `35.1000 ms` | `36.7051 ms` | `38.9830 ms` | `40.5765 ms` | `43.8049 ms` | `44.9120 ms` | `54.34 MiB` | `3,566,655 B` | 基准 (`+7.48%` vs A) | `+7.48%` |
| **Node `v22.23.2` · C（本轮 R3）** | `20 + 70` | **`22.1452 ms`** | **`22.9711 ms`** | **`24.3193 ms`** | **`25.6481 ms`** | **`27.4981 ms`** | **`28.1104 ms`** | **`42.91 MiB`** | **`3,392,390 B`** | **`-36.91%` (`-12.95ms`)** | **`-32.19%` (`-10.51ms`)** |

- **独立最小主基准 [`performance-r3-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r3-report.json)（10 预热 + 35 正式测量）**：`p50 = 21.7243 ms`（**同时达成 `< 60ms` 冻结硬门槛与 `<= 30ms` 本地挑战目标**），`p75 = 22.7070 ms`，`p90 = 24.5039 ms`，`p95 = 26.2008 ms`，`p99 = 29.1025 ms`，`max = 29.7064 ms`，`finish p50 = 0.0946 ms`，真实回环 TCP 读取 `3,412,881 B`，`patchCount = 257`，`sourceMappingUpdates = 1,187`（`701` 唯一键 + `486` 闭合更新），`astNodesCreated = 1,051`，`astNodesReused = 44,506`。
- **仓库正式命令 [`performance-r1-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r1-report.json)**：`p50 = 21.4818 ms < 60.0 ms`（通过）。
- **环境限制诚实声明**：当前主机安装了 Node.js `v22.16.0` 与 `v22.23.2`，未安装 Node.js `24.x`（无 `nvm`/`fnm`/`volta` 或 Node 24 二进制），按规定零虚构外部 Node 24 数据；CPU 总样本削减 `-40.75%` 与峰值堆内存下降 `-21.3%` 为跨机器 Node 24 环境提供了充足余量。

---

## 3. 失败证据持久化与防陈旧报告误用修复

针对外部审查发现的“先断言抛错导致失败样本未落盘、目录残留旧成功报告”缺陷，已在 [`run_r1_review_verification.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/run_r1_review_verification.mjs) 与 [`benchmark_phase02_gate.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs) 同步完成整改：

1. **先落盘后判定退出码**：无论 `passed` 为 `true` 或 `false`，均先生成唯一 `runId`，将包含 `timestamp`、`headSha`、`compilerSourceSha256`、`nodeVersion`、`machine`、`inputDigest`、`parameters`、`rawSamples`、`gateThreshold`、`actualP50`、`passed`、`failureReason` 的完整报告写入目标路径，同时按 `runId` 归档至 `var/verify/phase-02-perf-history/<runId>.json`（永不覆盖或删除不利历史样本），落盘完成后若 `passed === false` 再抛出断言错误 / 以退出码 `1` 退出。
2. **陈旧报告自动识别与拒绝**：`evaluatePersistedPerfReportFreshness` / `--check-report` 严格比对 `compilerSourceSha256`、`nodeVersion` 与 `machine.cpuModel`；一旦源码摘要或环境不一致，立即标记 `stale: true` 并拒绝复用旧通过报告。

---

## 4. 全量功能、安全与长文本线性度回归核查

- **全量 13 步验证套件**（`python -X utf8 scripts/intelligent-ui-reconstruction/phase-02/verify_all.py`）：**`13 / 13` 全部通过**，Phase 01 冻结资产 SHA-256 `100%` 零改动。
- **已冻结能力零退化**：`21/21` Node 编译器单测、`60/60` + `630/630` 完整 `ProgramManifest` JSON 回放一致、`95,319/95,319` 流式前缀、`16/16` R2 语义与 ABI 变异、`22/22` + `45/45` 防作弊变异、`12` 确定性 + `105` 随机 UTF-8/SSE 网络拆包、`14×5` 嵌套 JSX 与符号卫生全部通过。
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
