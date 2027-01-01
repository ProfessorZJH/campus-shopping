# 20 · Phase 02 第一轮独立审查整改响应报告（R1）

- **审查对象**：PR #174（`feat/intelligent-ui-reconstruction-phase-02-incremental-compiler`，堆叠于 Phase 01 已验收基线 `fe95887eeef174129641e46cd8d4a50bcbd5853c`）
- **独立审查基准 HEAD**：`55156aa87c71905ae7571cfe802fd744c4565b67`（`PHASE_02_R1_CHANGES_REQUESTED`）
- **总体架构归属**：OpenAI 服务端流式编译器生成平台无关 JS 程序（`OFFICIAL_FACT`）+ 13 阶段治理与 16 项能力矩阵（`PROJECT_DECISION`）方向已获认可；本轮聚焦外部独立执行确认的核心缺陷（`P02-01`、`P02-01B`、`P02-02`、`P02-03`、`P02-04` 及第 9–12 节编译隔离、性能长尾与补丁字节归因）。
- **硬边界核查**：**0 修改 Phase 00/01 冻结资产**、**0 修改正式商城 `Guide.vue`/`ai-service`/Java 交易链路**、**0 修改 PR #171/#172/#173**、**0 服务端执行模型 JS**、**0 提前实现 QuickJS Runtime 或进入 Phase 03**。

---

## 1. 独立审查问题 100% 复现与闭环整改总表

在修改任何编译器源码前，已在未改动的基准提交 `55156aa87c71905ae7571cfe802fd744c4565b67` 上运行 [`reproduce_r1_baseline.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-02/src/reproduce_r1_baseline.mjs) 复现并永久归档原始失败快照 [`r1-baseline-reproduction-55156aa.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/r1-baseline-reproduction-55156aa.json)：

| 审查编号 | 严重级 | 基准 `55156aa` 真实复现证据 | 根因与通用整改方案 | 整改后生产编译器实测结果 | 机器可读报告 |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **`P02-01`** | **P0** | `<Stack><Text>` + 长 `a`（`1024B` 分片）：`16KiB -> 155,424`、`64KiB -> 2,194,608`、`256KiB -> 33,944,304`（放大 **`129.49x`**，`64K→256K` 放大 **`15.47x`**），同时 `historicalBytesRevisited = 0`；另排查发现无换行行内反引号长 Markdown 累计切片 `1,814,838` | 1. `drainFrontierMilestoneCandidates()` 每帧调用 `decoder.sliceText(top.textRunStartIdx, textEnd)` 跨页拼接全量增长中文本，且里程碑已达成后未短路；<br>2. `MARKDOWN` 行首 `<3` 反引号未及时排除围栏，及文本/JS 闭合时重切全段。<br>**修复**：在 [`persistentLexer.ts`](../../../../packages/intelligent-ui-compiler/src/lexer/persistentLexer.ts) 与 [`firstFrameJudge.ts`](../../../../packages/intelligent-ui-compiler/src/firstFrame/firstFrameJudge.ts) 改为维护 `textRunFirstVisibleIdx` + `milestoneEvaluatedStageMask` O(1) 增量摘要（**0 次 `sliceText`**）与里程碑达成短路；`Markdown`/`Text`/`JavaScriptBlock` 改为 `flushedChunks` 增量分段拼接；行首 `<3` 反引号 O(1) 落入行内代码 | `16KiB -> 16,383`、`64KiB -> 65,535`、`256KiB -> 262,143`（切片倍率 **`1.0000x`**，`64K→256K` 严格 **`4.0000x`** 线性）；含闭合单次拼接总热路径文本物化 `524,259 B`（**`1.9999x <= 4.0x`** 门禁）；`frontierCandidateTextBytes = 0` | [`long-text-materialization-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/long-text-materialization-report.json) |
| **`P02-01B`** | **P0** | 仅统计词法游标 `historicalBytesRevisited`，未覆盖跨页切片、拼接、首帧候选、快照导出与解析区间重叠 | 在 [`incrementalDecoder.ts`](../../../../packages/intelligent-ui-compiler/src/utf8/incrementalDecoder.ts)、[`incrementalAnalyzer.ts`](../../../../packages/intelligent-ui-compiler/src/semantics/incrementalAnalyzer.ts)、[`compilerSession.ts`](../../../../packages/intelligent-ui-compiler/src/session/compilerSession.ts) 补齐 21 项真实路径计量，严格区分 UTF-16 码元与 O(1) UTF-8 字节区间、热路径与显式 `exportAstSnapshot()`，并用解析字节区间重叠检测替代常量 `fullDocumentReparseCount: 0` | 外部 `IncrementalUtf8Decoder.prototype.sliceText` 独立插桩与内部 `sliceTextCalls` / `sliceTextRequestedCodeUnits` / `sliceTextRequestedBytes` 在全部 `A..J` 负载下 **100% 精确吻合** | [`long-text-materialization-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/long-text-materialization-report.json) |
| **`P02-02`** | **P0** | 中文 3 字节与 Emoji 4 字节跨 TCP 包切分时稳定触发 `PATCH_INTEGRITY_HASH_MISMATCH: Envelope hash mismatch at seq=1` 且 `res.on('data')` 未捕获异常使进程崩溃 | [`loopbackServer.ts`](../../../../packages/intelligent-ui-compiler/src/server/loopbackServer.ts) 原接收端逐块执行 `buf.toString('utf8')`，将半个多字节字符替换为 `U+FFFD`。<br>**修复**：实现每响应独立隔离的 `IncrementalSseStreamDecoder`（`new TextDecoder('utf-8', { fatal: true })` + `{ stream: true }` + EOF flush），彻底解耦 UTF-8 字节边界与 SSE 帧边界（支持 `\n\n` / `\r\n\r\n` / 跨包 `\r`、同包多事件、微包拆分），并在 `data`/`end`/`aborted`/`close`/`error` 建立确定性异常收敛与服务端 `session.dispose()` 回收 | 12 类确定性输出端分片 + **100 组随机 seed 响应分片 + 5 组真实 TCP 代理随机切包**：**`0` 字符损坏、`0` 哈希失败、`0` AST/程序差异、`0` 未捕获异常**；真实篡改补丁负向对照仍稳定拒绝（`PATCH_INTEGRITY_HASH_MISMATCH`） | [`transport-fragmentation-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/transport-fragmentation-report.json) |
| **`P02-03`** | **P1** | `function draw() { return <Text>Hi</Text> }` 在 Phase 01 Oracle 为 `COMMITTED`，Phase 02 抛未捕获 `SyntaxError: Unexpected token (7:9)` | [`programGenerator.ts`](../../../../packages/intelligent-ui-compiler/src/codegen/programGenerator.ts) 原先仅降级 `state()`/`derived()` 参数中的 JSX，未递归降级 `JavaScriptBlock` 完整语句树中的嵌套 JSX。<br>**修复**：实现基于 ESTree 的统一递归降级器 `lowerEstreeNodeToEs2022`，覆盖函数声明、箭头函数、`JSXFragment`、多层嵌套 JSX、条件短路、`.map()`、多分支 `return`、局部变量 JSX、子表达式与属性 JSX、闭包捕获、事件事务包装、层级 `key`/`parentScopePath` 及跨块依赖记录 | 14 类嵌套 JSX 构造 × 5 种分片模式（共 70 组流式编译 + 消费者回放）全部 `COMMITTED` + `ELIGIBLE`，生成代码 100% 通过无 JSX 插件的标准 ES2022 `acorn.parse` 语法校验且跨分片字节级确定一致 | [`nested-jsx-codegen-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/nested-jsx-codegen-report.json) |
| **`P02-04`** | **P1** | `const __rt = 1` 与 `const __scope = 5` 在 Phase 01 为 `COMMITTED`，Phase 02 抛 `Identifier '__rt' / '__scope' has already been declared` | [`programGenerator.ts`](../../../../packages/intelligent-ui-compiler/src/codegen/programGenerator.ts) 原先硬编码包装形参 `(__rt, __docScope, __scope)` 与 `const { batch, catalog } = __rt`。<br>**修复**：建立基于 ESTree 标识符收集的确定性符号卫生分配器 `allocateHygienicCompilerSymbols`（冲突时按 `${base}$iui0`, `$iui1` 递增分配，无冲突时保持原名），绝不使用 `replaceAll`，绝不改写字符串字面量、注释、对象属性名或局部同名参数；未声明直接访问 `__rt` 仍被 `IUI-E301` 拦截 | `__rt`、`__scope`、`__docScope`、`__blockScope`、`__iui_scope_logic`、`__iui_unit`、级联 `$iui0`、`batch`/`catalog` 顶层声明及同名局部参数遮蔽全部 `COMMITTED` + `ELIGIBLE`；宿主桥接隔离零放开 | [`compiler-symbol-hygiene-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/compiler-symbol-hygiene-report.json) |
| **第 9 节** | **P1** | 代码生成阶段 Acorn 语法校验异常直接向上抛出导致整条编译会话崩溃 | 在 [`programGenerator.ts`](../../../../packages/intelligent-ui-compiler/src/codegen/programGenerator.ts) 与 [`persistentLexer.ts`](../../../../packages/intelligent-ui-compiler/src/lexer/persistentLexer.ts) 区分 5 类失败类别，对局部代码生成失败实施事务回滚（零空片段/零半成品描述符）、撤销该块预取、毒化隔离块导出符号，输出含 `{ failureCategory, diagnosticCode, sourceSpan, affectedBlock, fragmentId, compilationStage, recoveryAction, observableInternalReason }` 的受控 `IUI-E401` 诊断并发射 `ISOLATE_ERROR`；对真正不可恢复基础设施错误保持原样重抛 | 局部生成语法失败时会话零崩溃、失败块 `REJECTED` + `BLOCKED_INVALID`、0 损坏片段流出、0 源码泄漏为 Markdown，**前序已提交交互工具与后续合法块均完整保留 `COMMITTED` + `ELIGIBLE`** | [`compiler-symbol-hygiene-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/compiler-symbol-hygiene-report.json) |

> [!NOTE]
> **与 Phase 01 冻结规范的一致性边界记录（第 7 节规范冲突核查）**：
> 1. `:::js` 头部属性按冻结 EBNF 必须使用带引号字符串（如 `:::js scope="document"`），无引号 `:::js scope=document` 按规范报 `IUI-E102`。
> 2. 在冻结的 Phase 01 Oracle（`static_analyzer.mjs`）调用图分析中，若纯渲染辅助函数 `function draw()` 内部直接内联编写修改状态的箭头闭包（即使位于子组件 `onClick={() => { count.value += 1; }}` 属性内），Oracle 会保守地将该闭包写入归入 `draw` 的 `mutatedSignals`，从而在 `<Stack>{draw()}</Stack>`（`PURE_RENDER`）处报 `IUI-E305`；而将事件处理器声明为独立函数引用（`function inc() { count.value += 1; }` + `<Button onClick={inc} />`）或直接在顶层 JSX 编写 `onClick={() => ...}` 在 Phase 01 Oracle 与 Phase 02 中均合法 `COMMITTED`。为严格遵守“不得修改既有合法/非法 golden”，Phase 02 保持与 Phase 01 Oracle 100% 一致的调用图保守性。

---

## 2. 10 族对抗负载（`A..J`）近线性复杂度证明（第 3–4 节）

对全部 10 族对抗负载在 `1KiB / 4KiB / 16KiB / 64KiB / 256KiB`（`1KiB` 固定分片，另覆盖 `64B / 256B / 4KiB / 1B / syntax_boundary_cut`）实测 `16KiB → 64KiB → 256KiB` 拟合指数与增长倍率（详见 [`long-text-materialization-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/long-text-materialization-report.json)）：

| 负载族 | `lexicalBytesVisited` 指数 | `sliceTextRequestedBytes` 指数 | `textMaterializationBytes` 指数 | `64K / 16K` 物化倍率 | `256K / 64K` 物化倍率 | `256KiB` 热路径物化 / 输入比 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `A` 单 `Stack` + 单超长 `Text` | `1.0000` | `1.0000` | `1.0003` | `4.0027x` | `4.0007x` | **`1.9999x`** (`<= 4.0x`) |
| `B` 单 `Card` + 单超长 `Text` | `1.0000` | `1.0002` | `1.0007` | `4.0065x` | `4.0016x` | `1.9993x` |
| `C` 单超长无换行 Markdown 段落 | `1.0000` | `0.9995` | `0.9997` | `3.9974x` | `3.9998x` | `2.0332x` |
| `D` 75% 前导空格后才出现可见文字的 `Text` | `1.0000` | `1.0000` | `1.0003` | `4.0027x` | `4.0007x` | `1.9999x` |
| `E` 17 层长期未闭合嵌套容器 | `1.0000` | `1.0036` | `1.0069` | `4.0614x` | `4.0151x` | `1.9958x` |
| `F` 超长 JSX 属性值 | `1.0000` | `1.0003` | `1.0003` | `4.0026x` | `4.0006x` | `0.9999x` |
| `G` 长 JavaScript 模板字符串 | `1.0000` | `1.0003` | `1.0009` | `4.0075x` | `4.0020x` | `1.9991x` |
| `H` 大量短兄弟节点（`<= 820 Badge`） | `1.0000` | `1.0783` | `1.1704` | `4.9762x` | `5.1569x` | `1.2749x` |
| `I` 中文 + 4B Emoji + 组合字符混合长 `Text` | `1.0000` | `1.0000` | `1.0003` | `4.0027x` | `4.0007x` | `1.9999x` |
| `J` 前序交互工具完成后追加超长普通文本 | `1.0000` | `1.0010` | `1.0033` | `4.0293x` | `4.0072x` | `2.0314x` |

- **关于 `H` 族物化指数 `1.1704` 的诚实定位**：为遵守冻结上限 `maxAstNodes = 2000`，`<Badge>` 数量上限控制在 `820` 个；在 `16KiB` 时每个 `<Badge>` 文本极短（多在同一 `1KiB` 分片内直接闭合，仅 1 次切片无跨片 `join`），而在 `64KiB`/`256KiB` 时单个 `<Badge>` 文本跨分片边界，闭合时触发 1 次增量数组 `join('')`，使物化比例从 `0.78x` 平滑过渡至 `1.27x`（256KiB 总物化仅 `334,218 B`），不存在任何跨分片历史重扫。

---

## 3. 性能复测、长尾归因与跨环境说明（第 10 节）

于独立无并发干扰的 Node.js `v22.16.0`（`13th Gen Intel Core i5-13500HX`，Windows 11 `10.0.22631`，完整开启 UTF-8 解码、持久化词法、增量 AST、R1/R2 静态语义、ES2022 代码生成与 `BlockPatchEnvelope` 序列化哈希，保留全部慢样本，显式 `exportAstSnapshot()` 单独计时）实测 `256KiB @ 1KiB 分片` 结果（详见 [`performance-r1-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/performance-r1-report.json)）：

| 256KiB 正式计时负载（`1024B` 固定分片） | 样本数 | Wall `p50` | Wall `p95` | Wall `p99` | 单次 Push `p50 / p95 / p99` | `finish` `p50` | 独立快照导出 `p50` | 状态 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **主冻结门槛：未闭合大 `<Stack>`（350 `Card`）** | `10+35` | **`34.7719 ms`** | **`39.1284 ms`** | **`42.9631 ms`** | `0.1199 / 0.1959 / 0.5512 ms` | `0.1183 ms` | `5.4096 ms` | **`PASS (< 60ms)`** |
| 单连续超长 `<Stack><Text>` | `5+30` | **`13.0923 ms`** | `14.6761 ms` | `15.4845 ms` | `0.0444 / 0.0650 / 0.1381 ms` | `0.0285 ms` | `0.3296 ms` | `COMMITTED` |
| 单连续超长无换行 `Markdown` | `5+30` | `114.7921 ms` | `124.9451 ms` | `134.4576 ms` | `0.3534 / 0.5938 / 0.8981 ms` | `0.6583 ms` | `2.2215 ms` | `COMMITTED` |
| 超长 JSX 属性值 | `5+30` | `108.3307 ms` | `126.3285 ms` | `131.3542 ms` | `0.2772 / 0.4514 / 3.5484 ms` | `0.2011 ms` | `2.4828 ms` | `COMMITTED` |
| 大量小组件（820 `Badge`） | `5+30` | `196.2816 ms` | `207.5088 ms` | `211.4699 ms` | `0.6903 / 1.0191 / 1.6359 ms` | `0.3895 ms` | `14.7841 ms` | `COMMITTED` |
| 合法长 JavaScript（10 块 Acorn + R1/R2 静态语义 + ES2022 代码生成） | `5+30` | `1144.5291 ms` | `1225.3570 ms` | `1234.5193 ms` | `0.3191 / 0.6441 / 105.9964 ms` | `0.1780 ms` | `5.3967 ms` | `COMMITTED` |

- **长尾与跨机器差异根因**：
  1. 基准 `55156aa` 在 `computeEnvelopeHash` 与 `accountEmittedEnvelope` 中对每个补丁信封执行了 **2 次**完整 `JSON.stringify`（每轮 `256KiB` 额外分配 ~`6.4 MiB` 短生命周期大字符串，诱发 V8 Major Mark-Compact GC 使 `p95` 跳至 `252ms`）。本轮在 [`patchEmitter.ts`](../../../../packages/intelligent-ui-compiler/src/patch/patchEmitter.ts) 合并为单次子树序列化，独立性能基准 `p50 = 34.7719ms`、`p95 = 39.1284ms`（全量套件 `complexity-and-memory-report.json` 中 `p50 = 33.2787ms`、`p95 = 37.2786ms`）。
  2. 在 Intel 大小核混合架构（P-core + E-core）与 Windows 11 EcoQoS 后台调度下，长时间连续跑批的后段负载可能被操作系统迁移至能效核（例如上表连续长 Markdown 首轮在 P-core 为 `17.69ms`，后台能效核稳态为 `110.22ms`，我们完整保留全部原始样本未做任何剔除），但硬件无关的操作计数严格保持 `lexicalBytesVisited = 262,144`、`historicalLexicalBytesRevisited = 0`、`reparsedHistoricalBytes = 0`。
  3. **运行环境如实声明**：当前主机仅安装 Node.js `v22.16.0`（未安装 `nvm`/`fnm`/`volta` 或 Node 24），按第 10 节第 9 条规定如实披露单一运行环境，未虚构任何第二环境数据。

---

## 4. `256KiB` 补丁传输量 13 类字节组成归因（第 11 节）

通过真实本地 HTTP/SSE/TCP 回环对两类 `256KiB @ 1KiB 分片` 负载进行 100% 互斥字节归因（详见 [`patch-byte-breakdown-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/patch-byte-breakdown-report.json)）：

| 字节组成类别 | 标准 350-Card 未闭合 `<Stack>` (`262,144 B`) | 单连续 `<Stack><Text>` (`262,144 B`) | 性质归类 |
| :--- | ---: | ---: | :--- |
| 1. 节点有效文本与源码载荷 | `245,314 B` | `262,628 B` | 必要业务输出（`1.00x`） |
| 2. 组件属性净载荷（不含 span/id） | `151,993 B` | `0 B` | 必要业务输出 |
| 3. 程序片段 / 状态 / 派生 / 事件描述符 | `2,056 B` | `2,056 B` | 必要程序输出（**0 重复发射**） |
| 4. `ComponentInstruction` 结构指令净载荷 | `471,705 B` | `2,268 B` | 必要程序指令 |
| 5. `sourceSpan` 精确字节与行列坐标 | `567,392 B` | `28,580 B` | 可压缩定位元数据 |
| 6. `identity` & `scope` 层级身份（含重复父路径前缀） | `677,624 B` *(其中重复父路径前缀 `101,367 B`)* | `12,142 B` *(重复前缀 `114 B`)* | 可压缩身份元数据 |
| 7. `diagnosticsDelta`（含流中 `IUI-I003` 自动闭合标记与退休） | `377,077 B` | `224,193 B` | 可压缩流式诊断元数据 |
| 8. `dependencies` & `runtimeValidations` | `1,028 B` | `1,028 B` | 必要依赖契约 |
| 9. `resourcePrefetchDelta` | `514 B` | `514 B` | 必要预取契约 |
| 10. 协议公共头（`protocolVersion`/`sessionId`/`stateIdentity`/`sequence` 等 257 帧） | `176,233 B` | `168,523 B` | 协议固定开销 |
| 11. 完整性哈希（`envelopeHash`）与 `metricsReference` | `43,016 B` | `42,926 B` | 协议固定开销 |
| 12. JSON 字段键名与语法标点开销 | `573,886 B` | `199,031 B` | 可压缩序列化语法 |
| **核心补丁 JSON 合计（`corePatchJsonBytes`）** | **`3,287,838 B` (`12.54x`)** | **`943,889 B` (`3.60x`)** | **历史业务/源码重传 = `0 B`** |
| 13. SSE 帧包装开销（`id/event/data`） | `7,461 B` | `7,461 B` | 协议固定开销 |
| **客户端 TCP Socket 实测读取（含 HTTP chunked + summary 帧）** | **`3,318,484 B` (`12.66x`)** | **`971,243 B` (`3.71x`)** | 真实 OS `socket.bytesRead` |

- **7 项重传核查结论**：同一程序片段重复发送 **`0` 次**；同一状态声明重复发送 **`0` 次**；已提交历史源码重发 **`0 B`**；长文本真实使用 `APPEND_TEXT`（单连续长文本 `255` 次 `APPEND_TEXT` 累计文本字节恰好等于 `262,116 B` 净文本长度）；空补丁 **`0` 帧**；正常 `EOF_NORMAL` 终结帧重传历史节点 **`0` 个**、重传历史程序片段 **`0` 个**。标准负载约 `12.5x` 完全来自 `350` 张带属性卡片共 `1,751` 个规范化 AST 对象与 `1,537` 条组件指令的自解释 JSON 字段/坐标/层级身份开销。

---

## 5. 必增 26 项回归测试清单（第 12 节）

全部 26 项测试均通过生产编译器真实入口（`createCompilerSession` / `startCompilerLoopbackServer` / `BlockPatchConsumer`）执行，完整前后对照载于 [`compiler-symbol-hygiene-report.json`](../../../../scripts/intelligent-ui-reconstruction/phase-02/results/compiler-symbol-hygiene-report.json) 与单测 [`r1ReviewRegressions.test.ts`](../../../../packages/intelligent-ui-compiler/tests/r1ReviewRegressions.test.ts)：

| 编号 | 测试项 | 基准 `55156aa` 真实结果 | 整改后真实结果 |
| :---: | :--- | :--- | :--- |
| `01` | 16KiB 单连续 Text 实际切片统计 | 切片 `155,424 B` (`9.49x`) | 切片 `16,383 B` (`1.00x`)，`COMMITTED` |
| `02` | 64KiB 单连续 Text 实际切片统计 | 切片 `2,194,608 B` (`33.49x`) | 切片 `65,535 B` (`1.00x`)，`COMMITTED` |
| `03` | 256KiB 单连续 Text 实际切片统计 | 切片 `33,944,304 B` (`129.49x`) | 切片 `262,143 B` (`1.00x`)，总热路径物化 `524,259 B` (`1.9999x`) |
| `04` | 多层嵌套容器超长 Text | 切片 `2,135,149 B` | 切片 `65,451 B` (`1.00x`)，`frontierCandidateTextBytes = 0` |
| `05` | 长 Markdown 历史物化统计（行首行内反引号无换行） | 切片 `1,814,838` 标量跨度 | 切片 `65,551 B` (`1.00x`)，`COMMITTED` |
| `06` | 首个可见候选已确认后的持续追加 | 256 分片累计切片 `8,452,072 B` | 第 1 分片确认后其余 255 分片 **0 首帧切片**，总切片 `65,523 B` |
| `07` | 纯空白与非空白切换（32KiB 空格 + 可见字） | 累计切片 `1,069,144 B` | 128 个空白分片 0 误触发，第 128 分片精确触发，切片 `32,813 B` |
| `08` | HTTP 响应 UTF-8 中文跨包 | `PATCH_INTEGRITY_HASH_MISMATCH` + 未捕获异常 | `PASS`（0 损坏、AST/Manifest 100% 一致） |
| `09` | HTTP 响应 Emoji 跨包 | `PATCH_INTEGRITY_HASH_MISMATCH` + 未捕获异常 | `PASS`（4B Emoji 任意 +1/+2/+3 切点 0 损坏） |
| `10` | SSE 帧边界跨包（`data:` 与 `\r\n\r\n` 切分） | 缺乏独立流式解码器，跨包 `\r\n` 易损 | `PASS`（CRLF/LF 跨包帧边界精确重组） |
| `11` | 多个 SSE 事件同包 | 同包 ASCII 可过，混合跨包不稳 | `PASS`（单包多事件 + metrics 帧顺序精确解析） |
| `12` | 截断 UTF-8 异常收尾 | `buf.toString('utf8')` 静默输出 `U+FFFD` | 确定性抛出 `SSE_UTF8_TRUNCATED_AT_EOF` 并安全释放资源 |
| `13` | 真正损坏补丁仍被拒绝 | `PATCH_INTEGRITY_HASH_MISMATCH` | 继续严格拒绝并抛 `PATCH_INTEGRITY_HASH_MISMATCH` |
| `14` | JS 函数返回 JSX | 未捕获 `SyntaxError: Unexpected token` | `COMMITTED` + `ELIGIBLE` + 纯 ES2022 通过 Acorn 校验 |
| `15` | 箭头函数返回 JSX | 未捕获 `SyntaxError: Unexpected token` | `COMMITTED` + `ELIGIBLE` + 纯 ES2022 |
| `16` | JSX Fragment 嵌入逻辑块 | 未捕获 `SyntaxError: Unexpected token` | `COMMITTED` + `ELIGIBLE`（降级为 `createFragment`） |
| `17` | `.map()` 回调返回 JSX | 未捕获 `SyntaxError: Unexpected token` | `COMMITTED` + `ELIGIBLE`（保留动态 `key` 与闭包） |
| `18` | 条件表达式嵌套 JSX | 未捕获 `SyntaxError: Unexpected token` | `COMMITTED` + `ELIGIBLE`（保留条件短路求值语义） |
| `19` | `__rt` 合法用户变量 | `Identifier '__rt' has already been declared` | `COMMITTED` + 内部桥接形参确定性重命名为 `__rt$iui0` |
| `20` | `__scope` 合法用户变量 | `Identifier '__scope' has already been declared` | `COMMITTED` + 内部作用域形参确定性重命名为 `__scope$iui0` |
| `21` | 内部变量与局部参数同名 | `function add(__rt, __scope)` 触发重复声明/遮蔽冲突 | `COMMITTED` + 局部参数词法意义完全保留，外层分配 `$iui0` |
| `22` | 输出代码语法失败局部隔离 | `verifyPureEs2022Syntax` 未捕获抛错使会话崩溃 | 受控 `IUI-E401`（含完整定位与阶段元数据）、失败块 `BLOCKED_INVALID`、0 损坏片段 |
| `23` | 前序合法工具在后续错误后保持 | 静态错误可保留，代码生成异常会崩溃 | 前序 `Button` 与后续恢复块均 `COMMITTED` + `ELIGIBLE` |
| `24` | 独立补丁消费者完整回放 | `P02-03`/`P02-04` 因编译抛错无法回放 | 14 类嵌套 JSX × 5 分片 + 符号卫生 + 错误隔离回放 100% 等价 |
| `25` | 正常终结不重传历史程序 | 非嵌套 JSX 用例为 `0` | 含嵌套 JSX 与符号卫生场景下 `EOF_NORMAL` 终结帧 `commitFragments = 0` |
| `26` | 跨分片最终代码生成确定性 | 嵌套 JSX / `__rt` 用例抛错 | 5 种分片模式生成代码与 `fnv1a64` 哈希 100% 字节级一致 |

---

## 6. 复现命令

```powershell
npm --prefix packages/intelligent-ui-compiler test
node --expose-gc scripts/intelligent-ui-reconstruction/phase-02/src/run_r1_review_verification.mjs --mode=all
python -X utf8 scripts/intelligent-ui-reconstruction/phase-02/verify_all.py
python -X utf8 scripts/verify-release.py
```
