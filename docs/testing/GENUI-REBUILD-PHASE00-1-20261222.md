# Project GenUI Ω Rebuild — Phase 00.1 独立审查整改与最终技术路线验收报告

> **日期**：2026-12-22｜**分支**：`codex/genui-rebuild-phase-00`｜**PR**：`#145`
> **整改基线 SHA**：`66310a72dcb59e49b91873cd3e9e3a08e1ac3917`（保留历史 [Phase 00 报告](GENUI-REBUILD-PHASE00-20261222.md) 与旧数据 `var/verify/genui-rebuild-phase00/` 不改写）
> **最终建议**：**`CONDITIONAL GO`**（全部 6 项 Phase 00.1 整改项均已闭环实测通过；仅真实外部模型 20 任务评测因无授权 `OPENAI_API_KEY` 仍为 `NOT_RUN`，且生产 CSP `'wasm-unsafe-eval'` 需走 Phase 01 前安全审批）

---

## 1. 整改项总览（修改前后行为、源码位置、自动化测试与复现命令）

| 编号 | 整改前行为（实证） | 整改后行为 | 核心源码位置 | 新增/更新测试与复现命令 |
|---|---|---|---|---|
| **P0-01** | `v1→v2→v1` 重载被错误接受并重新激活已撤销 `v1` 事件（`var:n` 被改写为 `11`）；无同版本冲突检测、无墓碑防复活、无原子回滚、无异步资源版本校验（见 `var/verify/genui-rebuild-phase00-1/pre-fix-repro.json`） | 在可信运行时边界强制单调版本（`< active` 拒 `VERSION_REGRESSION`）、同版本同哈希幂等（`idempotentReplay: true`）、同版本异内容拒 `VERSION_CONTENT_CONFLICT`、跳跃版本双策略（`allow_monotonic_with_warning` / `strict_sequential`，物化上限 64 防大跳跃 DoS）、`disposedMessages` 墓碑禁复活、QuickJS 私有句柄 `hostBridge`（彻底从 `globalThis` 移除 `__IUI_HOST__`）+ `stage/commit/abort` 原子提交回滚、异步资源 `(resourceVersion, minProgramVersion)` 校验、客户端乱序 RPC、可恢复错误保活 UI 与 Worker 崩溃恢复 | `shared/protocol.ts`, `shared/validator.ts`, `runtime/quickjsSandbox.ts`, `runtime/workerClient.ts`, `client/components/IuiMessageHost.vue`, `server/index.ts` | `tests/versioning-and-lifecycle.test.ts`（11/11 PASS）+ `e2e/browser_e2e.py` Worker 崩溃恢复（PASS）；命令：`npx vitest run tests/versioning-and-lifecycle.test.ts` |
| **P0-02** | `eval-live-llm.mjs` 仅以 `rendered.ok` 判 `FIRST_PASS_SUCCESS`，空串、纯文本、静态假组件全部误判通过；且直接在持凭据宿主进程执行生成代码 | 重建 **9 层独立指标**评测器 + **20 条可执行语义任务契约（T01–T20）** + **10 项确定性负向反作弊集** + **9 项正向对照**；在剥离 `OPENAI_API_KEY` 等所有密钥的独立子进程中执行 QuickJS-NG WASM 沙箱（实证 `envAudit.leakedKeys = []`）；10/10 负向全部拒绝（`0%` 假阳性），9/9 正向全通 | `evaluation/types.ts`, `evaluation/taskContracts20.ts`, `evaluation/negativeFixtures.ts`, `evaluation/isolatedEvalWorker.ts`, `evaluation/evaluator.ts`, `scripts/eval-live-llm.mjs` | `tests/evaluator.test.ts`（31/31 PASS）+ `npm run eval:live`（自检全绿，`liveModelEvaluation.status = NOT_RUN`） |
| **P1-01** | Route B 仅执行 `createStreamingParser().push()` 并硬编码 `false` 标记不支持回调，未测试 OpenUI 原生响应式运行时与真实浏览器 DOM 交互 | 使用官方 `@openuidev/lang-core@1.3.1/runtime`（`createRendererRuntime` + `reactive` + `@Set`/`@Reset` + 14 内置 `@` 函数）及同页面 Vue 3 渲染宿主 `OpenUiRouteBHost.vue`，在 6 项共同任务上与 Route C 进行同数据、同断言、同 Chromium 浏览器 30/100 样本实测对比，零硬编码 `false` | `comparison/openuiRuntimeAdapter.ts`, `comparison/scenarios-openui.ts`, `comparison/openuiControl.ts`, `client/components/OpenUiRouteBHost.vue`, `client/components/OpenUiRouteBNode.vue`, `benchmarks/run-benchmarks.ts` | `tests/openui-route-b.test.ts`（6/6 PASS）+ `npm run bench` + `npm run e2e` |
| **P1-02** | `browser_e2e.py` 将滑块出现同一时刻同时记为 TTFT/TTFC/TTFI，且只检 DOM 存在而非真实派生交互 | 统一浏览器 `performance.now()` 时钟，严格拆分为 `submitToFirstTextMs` (TTFT)、`submitToFirstComponentMs` (TTFC)、`submitToFirstUsableInteractionMs` (TTFI，真实改滑块 `100->200` 并校验独立派生指标 `¥150->¥50` 绘制) 与 `submitToFinalCompletionMs` (Completion)；以可编程延迟实证四指标严格可分离；100 次交互拆出 `workerDomCommit` / `singleRaf` / `doubleRaf` | `scenarios/index.ts` (`streaming-staged-timing`), `server/index.ts`, `client/App.vue`, `e2e/browser_e2e.py` | `npm run e2e` + `node benchmarks/recompute-stats.mjs ../../var/verify/genui-rebuild-phase00-1/browser-e2e-phase00-1.json`（全部 `verified=true`） |
| **P1-03** | 缺少多切片策略一致性验证与累计传输放大系数定量边界说明 | 新增 `benchmarks/incremental-boundary.ts`，测试 2–30 状态 / 4–120 组件与单字符（945 片）、随机（44 片）、语义块（9 片）三种切片：证明终态树 100% 一致，同时诚实暴露当前整包重传在未合帧单字符切片下的 `598.39×` 传输放大，并明确 Phase 02/04 演进路径 | `benchmarks/incremental-boundary.ts`, `docs/architecture/intelligent-ui-rebuild/04-phase01-adr-proposals-and-boundaries.md` | `npm run bench:incremental`（输出 `var/verify/genui-rebuild-phase00-1/incremental-boundaries.json`） |
| **P1-04** | 缺少 Phase 01 关键安全与集成边界的专项 ADR 建议 | 形成 7 项明确 ADR 提案（WASM 最小 CSP、Worker/WASM 内存高水位回收、QuickJS 与共享 WASM 线性内存边界、单 Worker 故障影响面、能力调用分级授权、版本/资源/消息契约、Java 提案与展示 SKU 对齐），零改动生产代码 | [04-phase01-adr-proposals-and-boundaries.md](../architecture/intelligent-ui-rebuild/04-phase01-adr-proposals-and-boundaries.md) | 架构文档审查 + `python -X utf8 scripts/verify-release.py`（PASS） |

---

## 2. 整改前失败证据 vs 整改后回归证据（`P0-01` & `P0-02`）

### 2.1 `P0-01` 整改前复现（基线 `66310a72`，见 `var/verify/genui-rebuild-phase00-1/pre-fix-repro.json`）
- `step1_loadV1_ok: true` (`v1EventId = "v1:blk_1:Button:b1:onClick"`)
- `step2_loadV2_ok: true` → `step3_v1EventDuringV2_rejected: true` (`REVOKED_EVENT_VERSION`)
- `step4_reloadV1_ERRONEOUSLY_ACCEPTED: true` → `step5_v1EventReactivated_ERRONEOUSLY_ACCEPTED: true` → `stateAfterAttack: { "var:n": 11 }`（旧事件被重新激活并篡改状态！）

### 2.2 `P0-01` 整改后验证（`tests/versioning-and-lifecycle.test.ts` 10/10 PASS + 浏览器 Worker 崩溃恢复 PASS）
- `v1 → v2 → v1` 在进入 QuickJS 执行前即拒绝 `VERSION_REGRESSION`（`preservedLastValid: true`），`v1` 事件持续拒绝 `REVOKED_EVENT_VERSION`，状态保持 `{ "var:n": 1 }`；
- 同版本同内容返回 `idempotentReplay: true`（`patches: []`, `executionMs: 0`）；同版本异内容拒绝 `VERSION_CONTENT_CONFLICT`；
- 跳跃版本 `v1 → v3` 在 `allow_monotonic_with_warning` 下记录 `skippedVersions: [2]`，在 `strict_sequential` 下拒绝 `VERSION_GAP_REJECTED`；
- 销毁后迟到程序/事件/异步资源均拒绝 `MESSAGE_DISPOSED`；v2 运行时异常或宿主树校验失败均由 QuickJS `abortStaged()` 原子回滚，v1 状态与事件表完好可用；
- 真实 Chromium 模拟 Worker 崩溃后，Worker 世代从 `1 → 2` 自动重建，新消息计数交互通过。

### 2.3 `P0-02` 整改前假阳性复现 vs 整改后 9 层评测器自检
- **整改前**（`pre-fix-repro.json`）：空串 `""`、纯文本、静态 `<Text text="Count: 0" />` 全部 `rendered.ok = true`；
- **整改后**（`var/verify/genui-rebuild-phase00-1/live-llm-eval-phase00-1.json`，在剥离凭据子进程内执行）：
  - **10/10 负向反作弊全部拒绝**（`falsePositiveCount = 0`, `categoryMatched = 10/10`）：`EMPTY_RESPONSE`、`PLAIN_TEXT_ONLY`、`NO_CALLBACK_OR_STATIC`（静态假计算器 & 无回调按钮）、`STATE_UNCHANGED_ON_INTERACTION`（空回调）、`WRONG_FORMULA`、`WRONG_CONDITIONAL_LOGIC`、`IGNORED_USER_CONSTRAINT`、`UNRELATED_APP`、`PARTIAL_COMPILE_ERROR_ALERT`；
  - **9/9 正向控制全部通过**（`fullTaskSucceeded = true`，覆盖 T01–T09）；
  - **子进程凭据剥离实证**：在父进程设置假密钥 `OPENAI_API_KEY="TEST_SECRET_DO_NOT_LEAK"` 等 6 项密钥变量后，子进程审计 `envAudit.strippedVerified = true`、`envAudit.leakedKeys = []`；
  - **真实外部模型 20 任务状态**：**`NOT_RUN`**（当前环境无授权 `OPENAI_API_KEY`，严禁私用凭据或伪造模型输出）。

---

## 3. `P1-01` 公平对照实验结果：OpenUI Route B vs 目标架构 Route C

> 原始数据：`var/verify/genui-rebuild-phase00-1/benchmarks-phase00-1.json` 与 `var/verify/genui-rebuild-phase00-1/browser-e2e-phase00-1.json`（均经 `benchmarks/recompute-stats.mjs` 重算 `ALL_METRICS_RECOMPUTED_AND_VERIFIED=PASS`）。

### 3.1 六项共同任务真实能力对照（零硬编码 `false`，全由 `tests/openui-route-b.test.ts` 与源码实证）

| 共同任务 | Route B (`@openuidev/lang-core@1.3.1/runtime`) | Route C (`iui-mdx-v1` + QuickJS-NG WASM) | Route B / C 估算 Token | 实证依据（源码与测试） |
|---|---|---|---:|---|
| 1. 计数器 | **`SUPPORTED`** | **`SUPPORTED`** | `226 / 300` | Route B 使用 `@Set($count, $count +/- 1)`、`@Reset($count)` 与条件禁用完整通过 |
| 2. 宿舍预算计算器 | **`SUPPORTED`** | **`SUPPORTED`** | `399 / 941` | Route B 使用 `reactive($people/$budget)`、`@Set($lampQty)`、`@Round` 与超支条件 `Alert` 完整通过 |
| 3. 商品权重评分 | **`SUPPORTED`** | **`SUPPORTED`** | `355 / 679` | Route B 使用内联对象数组表达式 + `@Round` + `@Sort("score","desc")` + `@First` + `@Each` 完整通过 |
| 4. 动态条件表单 | **`PARTIALLY_SUPPORTED`** | **`SUPPORTED`** | `468 / 970` | Route B 支持三目切字段与提交解锁；但内置 14 函数（`validation-DA3o_HZM.mjs:231-391`）无 `trim()`/`length`/字符串转数范围校验，空白串 `"   "` 无法原生拒绝 |
| 5. 费用分摊 | **`PARTIALLY_SUPPORTED`** | **`SUPPORTED`** | `275 / 889` | Route B 支持 `@Count` 零人保护与 `@Filter` 移除成员；但无数组追加函数且 `@Each` 无索引变量，无法原生实现动态新增成员与 `100/3` 分厘精确配平（`33.33×3=99.99`） |
| 6. 流式状态保持 | **`PARTIALLY_SUPPORTED`** | **`SUPPORTED`** | `187 / 420` | 源码实证（`runtime.d.mts:66`, `runtime.mjs:537-538`）：官方 `view.isStreaming=true` 约定流式期组件禁用交互且分帧协议阻断 `triggerAction`；非分帧下直接 `store.set` 实测可保留 `200` |

### 3.2 同机与同 Chromium 浏览器（`136.0.7103.25`）性能实测对比（全部 0 失败样本）

| 指标（样本数） | Route B（OpenUI 原生运行时 + Vue 3） | Route C（增量 AST + QuickJS-NG WASM Worker + Vue 3） | 工程解读 |
|---|---:|---:|---|
| 冷启动初始化 + 首渲染（Node） | **`7.928 ms`** | `63.594 ms` | Route B 进程内轻量解释器无 WASM 实例化成本 |
| 宿舍预算首渲染（Node, n=30） | P50 `0.289` / P95 `0.716 ms` | 编译 P50 `3.004` + 沙箱 P50 `2.166 ms` | Route C 服务端编译与客户端沙箱分离，单帧仍 <6ms |
| 2 批流式状态保持总耗时（Node, n=30） | P50 `0.629` / P95 `1.396 ms` | P50 `3.888` / P95 `6.303 ms` | 两者均远低于网络/LLM 首 Token 延迟 |
| 高频本地交互（Node, n=120） | P50 `0.016` / P95 `0.019` / P99 `0.033 ms` | P50 `0.591` / P95 `0.902` / P99 `1.064 ms` | Route C 为完整 JS 隔离虚拟机，P99 仅 `1.064 ms` |
| **同浏览器交互：DOM 提交**（Chromium, n=100） | P50 `0.4` / P95 `0.6` / P99 `0.7 ms` | **P50 `1.6` / P95 `2.3` / P99 `2.6 ms`** | Worker+WASM 往返仅增加 **`1.2 ms`** |
| **同浏览器交互：单 rAF（1× rAF）**（n=100） | P50 `16.6` / P95 `17.6` / P99 `18.4 ms` | **P50 `17.3` / P95 `18.4` / P99 `18.9 ms`** | 在 60Hz（16.67ms/帧）刷新周期内基本不可感知 |
| **同浏览器交互：双 rAF 绘制近似（2× rAF）**（n=100） | P50 `33.3` / P95 `34.3` / P99 `34.5 ms` | **P50 `33.4` / P95 `34.2` / P99 `34.6 ms`** | 两条路线视觉绘制延迟完全打平（均 ≤ 50 ms 目标） |
| 客户端异步引擎包体积（gzip） | `57.74 KB` (`openui-control`) | `23.49 KB` (Worker JS) + `243.19 KB` (单 WASM) | Route C 用 ~210 KB 异步 WASM 换取完整 JS 表达与强沙箱 |

**技术取舍结论**：Route B 在轻量表单/卡片型计算任务中性能优异、体积更小；但受限于 14 个封闭内置函数与流式交互契约，无法支撑自由 JS 闭包、精确分厘配平、动态集合增删与通用未知工具（如 GPA/等额本息/WMS/B2B 复杂计算）。**坚持以 Route C 作为长期通用生成式 UI 引擎路线**（并完全不退回固定业务卡片）。

---

## 4. `P1-02` 独立分阶段流式指标实测（统一浏览器 `performance.now()` 时钟）

> 测量范围：`LOCAL_SSE_REPLAY_UNIFIED_BROWSER_PERFORMANCE_NOW_CLOCK_NO_EXTERNAL_LLM`（不含外部网络与真实模型首 Token 延迟）。冷启动整页+沙箱就绪 `716.51 ms`（其中 Worker WASM 初始化 `94.3 ms`）；全程主线程长任务（>50 ms）观测到 `1` 次（`92 ms`，发生在页面冷启动解析与 Route B chunk 挂载阶段，高频交互阶段为 0）。

### 4.1 可编程延迟分离证明（`componentDelayMs=60`, `completionDelayMs=80`）
- `submitToFirstTextMs` (TTFT)：**`22.0 ms`**
- `submitToFirstComponentMs` (TTFC)：**`71.2 ms`**（晚于 TTFT `+49.2 ms`）
- `submitToFirstUsableInteractionMs` (TTFI，真实改滑块 `100->200` + 独立派生指标 `¥150->¥50` + rAF)：**`87.7 ms`**（晚于 TTFC `+16.5 ms`）
- `submitToFinalCompletionMs` (Completion，v3 提交且继承预算 `¥200`/`¥50.00`/`¥80`)：**`171.5 ms`**（晚于 TTFI `+83.8 ms`）
- 结论：`strictOrdering = true`，证明 4 项指标绝未复用同一时间戳，且真实验证了独立派生状态。

### 4.2 30 次零人工延迟本地 SSE 流式实验（0 失败，经 `recompute-stats.mjs` 全项核验）

| 独立阶段指标 | n | 失败 | P50 (ms) | P95 (ms) | Max (ms) | 定义边界 |
|---|---:|---:|---:|---:|---:|---|
| `submitToFirstTextMs` (TTFT) | 30 | 0 | **13.2** | **14.6** | 16.3 | 首个真实可见有效文本节点（`Heading`）挂载 |
| `submitToFirstComponentMs` (TTFC) | 30 | 0 | **28.6** | **30.6** | 30.7 | 首个交互滑块 DOM 挂载且初始派生 `¥150` 就绪 |
| `submitToFirstUsableInteractionMs` (TTFI) | 30 | 0 | **45.5** | **47.4** | 47.6 | 实际触发滑块改为 `200` 且独立派生指标变为 `¥50` 并绘制 |
| `submitToFinalCompletionMs` (Completion) | 30 | 0 | **61.8** | **64.1** | 64.2 | 最终 v3 完成提交（继承 `¥200`/`¥50.00`/`¥80`）且 SSE 闭合 |

---

## 5. `P1-03` 增量编译与传输边界实测（`var/verify/genui-rebuild-phase00-1/incremental-boundaries.json`）

### 5.1 不同切片方式的行为一致性与放大系数（4 状态 / 8 派生组件，终态程序 `2,804 B`）

| 切片方式 | 分片数 | 累计编译 (ms) | 尾块编译 (ms) | 累计传输字节 | 传输放大倍数 | 与一次性编译终态行为一致 |
|---|---:|---:|---:|---:|---:|:---:|
| `one_shot_full`（整篇一次） | 1 | 7.530 | 7.530 | 2,804 B | `1.00×` | **YES** |
| `semantic_blocks`（语义块） | 9 | 10.808 | 0.814 | 16,232 B | `5.79×` | **YES** |
| `random_slices_1_to_48_chars`（随机切片） | 44 | 37.539 | 0.019 | 76,469 B | `27.27×` | **YES** |
| `single_char_slices`（单字符未合帧） | 945 | 143.424 | 0.007 | 1,677,885 B | **`598.39×`** | **YES** |

### 5.2 输入规模增长（2→30 状态，4→120 组件，`531 B → 11,511 B`）
- 全量一次编译耗时随规模从 `0.964 ms` 增至 **`11.376 ms`**；
- 语义块流式尾块编译耗时始终恒定在 **`0.234–0.368 ms`**（真块级 AST 缓存）；
- 但因当前每次升级仍拼接重传整段 `ProgramUpdate.code`，语义块累计传输放大从 `3.59×` 线性增至 **`31.10×`**（随机切片 `17.43× → 233.45×`）。因此**明确声明当前仅实现服务端块级增量编译缓存，尚未实现端到端差量传输与差量执行**（Phase 02/04 方案见 [04 ADR 文档](../architecture/intelligent-ui-rebuild/04-phase01-adr-proposals-and-boundaries.md#8-p1-03增量编译与传输能力边界及-phase-02--phase-04-演进路线)）。

---

## 6. 全量测试汇总与最终结论

| 检查项 | 实际结果 |
|---|---|
| `npm run typecheck && npm run build:client` | **PASS**（0 TS 错误，Vite 构建通过） |
| `npm test`（全量 7 个 Vitest 文件） | **PASS（86 / 86 用例通过）**：`compiler` (6) + `runtime-scenarios` (7) + `versioning-and-lifecycle` (11) + `security` (15) + `unseen-scenario8` (10) + `openui-route-b` (6) + `evaluator` (31) |
| `npm run bench && recompute-stats.mjs` | **PASS**（`ALL_METRICS_RECOMPUTED_AND_VERIFIED=PASS`） |
| `npm run bench:incremental` | **PASS**（4 种切片行为 100% 一致，放大系数如实量化） |
| `npm run e2e && recompute-stats.mjs` | **PASS**（真实 Chromium 场景 1–8 + Worker 崩溃恢复 + 可编程延迟分离 + 30 次流式 + Route B/C 100 次交互绘制，0 console/page 错误，全部 `verified=true`） |
| `npm run eval:live` | 自检 **PASS**（10/10 负向 0 假阳性、9/9 正向全通、凭据剥离验证通过）；真实外部模型 **20 任务 `NOT_RUN`** |
| `python -X utf8 scripts/verify-release.py` | **PASS**（零生产改动，全仓链接/围栏/DDD 门禁全绿） |

### 最终建议：**`CONDITIONAL GO`**
- 本轮已彻底解决独立审查指出的全部 6 项问题（`P0-01` 版本回退与原子状态生命周期、`P0-02` 9 层评测器与 0 假阳性反作弊、`P1-01` OpenUI Route B 公平同浏览器实测对照、`P1-02` 四阶段独立指标与延迟分离、`P1-03` 增量与传输放大边界量化、`P1-04` 7 项 ADR 建议）。
- **暂不建议直接输出无条件 `GO` 的唯一客观事实**：真实外部模型 20 任务生成质量评测因无授权 `OPENAI_API_KEY` 仍处于 **`NOT_RUN`**，且生产环境启用 `'wasm-unsafe-eval'` CSP 仍须安全审批。待完成授权真模型 20 任务评测与 CSP 审批后，即可具备进入 Phase 01 的全部前置条件。
