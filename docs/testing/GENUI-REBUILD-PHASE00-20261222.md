# Project GenUI Ω Rebuild — Phase 00 验证、安全与性能对照报告

> **日期**：2026-12-22｜**分支**：`codex/genui-rebuild-phase-00`｜**Base SHA**：`24108752d07564e7eced920550c59a4103f75ef9`
> **结论**：**`CONDITIONAL GO`**（架构原型可行性、8 类功能场景、15+8 安全隔离与性能基准实测通过；真实外部模型 20 任务评测为 `NOT_RUN`）

---

## 1. 测试环境与版本信息

| 项目 | 实际版本 / 配置 |
|---|---|
| 操作系统与架构 | Windows (`win32`, `x64`) |
| Node.js / npm | `v22.16.0` / `10.9.2` |
| Python | `3.11.9` |
| Java | `17.0.12 LTS` |
| 真实浏览器（Playwright） | Chromium `136.0.7103.25` (headless) |
| 核心实验依赖 | `@babel/parser@8.1.9`, `marked@18.4.2`, `quickjs-emscripten-core@0.32.0`, `@jitl/quickjs-ng-wasmfile-release-sync@0.32.0`, `vue@3.5.48`, `vite@6.4.6`, `@openuidev/lang-core@1.3.1`, `zod@4.6.7`, `vitest@3.2.4` |
| 数据与权限边界 | 100% 离线实验隔离环境；零 MySQL 写操作；零真实用户数据；零外部付费 LLM 凭据；原始 JSON 与截图默认输出至忽略目录 `var/verify/genui-rebuild-phase00/` |

---

## 2. 实际执行命令与结果总览

| 验证层级 | 可复现命令（工作目录 `experiments/intelligent-ui-rebuild/`，门禁在仓库根） | 实际结果 | 覆盖范围 |
|---|---|---|---|
| **Typecheck & 构建** | `npm run typecheck && npm run build:client` | **PASS**（`740ms`，0 错误） | 全实验 TS 严格类型检查 + 单 WASM Worker Vite 打包 |
| **单元 + 场景 1–7** | `npm run test:unit` | **PASS**（13/13，`194ms`） | 增量编译缓存、自动闭合、异步标签、场景 1–7 金标准计算 |
| **15 项威胁模型安全** | `npm run test:security` | **PASS**（15/15，`532ms`） | Cookie/Storage/DOM/fetch/宿主金丝雀/能力拒绝/死循环/OOM/栈溢出/超大包/节点校验/事件撤销/跨消息隔离/释放 |
| **独立场景 8 + 对抗安全** | `npm run test:unseen` | **PASS**（10/10，`630ms`；首轮发现 1 项真实缺陷并修复后全绿） | 独立子 Agent G 编写的 GPA 模拟器与分期计算器 + 8 项对抗逃逸探针 |
| **Route A/B/C 性能基准** | `npm run bench && npm run bench:recompute` | **PASS**（`ALL_METRICS_RECOMPUTED_AND_VERIFIED=PASS`） | 30 样本冷热/对比、120 样本本地交互、10–80 块扩展曲线、40 轮内存、gzip 体积 |
| **编译宿主对比** | `python benchmarks/host-comparison.py` | **PASS** | Python 正则 vs Python 拉起 Node 子进程 vs Node 常驻 AST 服务 |
| **真实 Chromium E2E** | `npm run e2e` (`python e2e/browser_e2e.py`) | **PASS**（0 console/page errors，0 长任务） | 真实浏览器安全探针 + 场景 1–8 + 场景 7 真实 HTTP SSE 屏障 + 故障隔离 + 30 次流式 + 100 次绘制延迟 |
| **真实外部模型 20 任务** | `npm run eval:live` | **`NOT_RUN`** | 无授权 `OPENAI_API_KEY`；已保留完整 OpenAI-compatible 入口与 20 任务集 |
| **仓库静态与 DDD 门禁** | `python -X utf8 scripts/verify-release.py`（仓库根） | **PASS**（PR 提交前最终核验） | 全仓 Java/Python/Markdown 链接与围栏、DDD 七模块边界、零生产改动核验 |

---

## 3. 八类功能实验验证结果（含场景 7 时间线与场景 8 独立泛化）

所有 8 个场景共用完全相同的编译器、QuickJS-NG WASM 运行时、校验器与 17 个通用 Vue 3 原语组件，**零场景专用组件、零关键词路由**。

| 场景 | Node 运行时金标准校验 | 真实 Chromium DOM 交互验证 | 关键确定性校验点 |
|---|---|---|---|
| **场景 1：计数器** | **PASS** | **PASS** | 初始 `0`（减/重置禁用）→ `+1`×3 得 `3`/`6` → `-1` 得 `2` → 上限 `10`（增禁用）→ 重置 `0` |
| **场景 2：宿舍预算计算器** | **PASS** | **PASS** | 初始总价 `¥153`/人均 `¥38.25`/余 `¥47` → 3 人/预算 180/加 1 台灯得 `¥222`/`¥74.00`/`¥-42` + 超支警告 |
| **场景 3：商品权重评分（Fixture）** | **PASS** | **PASS** | 明确标注 `EXPERIMENTAL_FIXTURE`；权重 `(50,30,20)` 第一为 Fixture A (`84.8`) → 切续航权重 100 重排为 Fixture B (`98.0`) → 切舒适权重 100 重排为 Fixture C (`96.0`) |
| **场景 4：动态条件表单** | **PASS** | **PASS** | 切换 `repair` → `study-room` 动态替换字段，人数 `20` 触发校验错，改 `6` + 填日期 + 勾规范后提交按钮解锁并生成草稿 |
| **场景 5：费用分摊** | **PASS** | **PASS** | `100/3` 按分精确配平（`33.34+33.33+33.33=¥100.00`）；负数 `-50` 报错；`10.01` 加至 4 人精确配平；删至 0 人安全展示零人数提示（无 `NaN`/`Infinity`） |
| **场景 6：非电商通用工具** | **PASS** | **PASS** | `25°C = 77.0°F = 298.15K` → `100°C = 212.0°F = 373.15K`；番茄钟 4 轮=115 分钟 → 1 轮=25 分钟（休息 0 分钟） |
| **场景 7：流式状态保持（核心）** | **PASS** | **PASS** | 真实 HTTP SSE 可控屏障暂停于 Batch 1 后，用户提前将滑块从 `100` 改为 `200`；放行 Batch 2 后滑块保持 `200`，新统计读取 `¥200`/`¥50.00`/`¥80`，`<AsyncResource>` 异步就绪且不丢状态 |
| **场景 8：陌生任务泛化（独立 Agent G）** | **PASS**（8A GPA + 8B 分期） | **PASS**（8A 实测加载与交互） | 由未参与引擎开发的独立子 Agent 仅按公开目录编写，零改动引擎一次通过；含挂科学分扣除、重修取高分、零利率 `rate===0`、0 课程除零保护 |

### 场景 7 真实 Chromium 脱敏时间线（节选自 `var/verify/genui-rebuild-phase00/browser-e2e-report.json`）

```text
[2144.2ms] [barrier]        v1  Controllable SSE barrier paused after batch 0 (v1). Interact now!
[2145.6ms] [program_update] v1  v1 loaded (compile=1.082ms, exec=1.1ms, cached=0, recompiled=4, patches=1)
[2181.6ms] [user_event]     v1  event v1:blk_3:Slider:budget-slider:onChange payload=200 -> paint 9.7ms (patches=2)
[2305.2ms] [barrier]            SSE barrier released by client; receiving subsequent program updates…
[2306.9ms] [program_update] v2  v2 loaded (compile=1.594ms, exec=0.5ms, cached=4, recompiled=2, patches=2)
[2426.1ms] [completed]          SSE stream completed.
[2427.0ms] [async_patch]    v2  Async resource "dorm-tip" -> ready
```

关键证明：`userEventTsMs (2181.6) < batch2LoadedTsMs (2306.9)`，间隔 `125.3 ms`；Batch 2 复用 `cached=4` 个已编译块、仅重编 `recompiled=2` 个新块；放行后滑块保持 `200`，新指标准确显示 `¥200` / `¥50.00` / `¥80`。

---

## 4. 安全隔离验证与真实缺陷捕获记录

1. **15 项基础威胁模型测试（`tests/security.test.ts`）**：15/15 PASS（见 [03 威胁模型矩阵](../architecture/intelligent-ui-rebuild/03-tech-selection-target-architecture-and-threat-model.md#4-threat-model-与安全责任归属矩阵任务-f)）。
2. **真实 Chromium 浏览器 Canary 隔离验证**：宿主页面写入 `document.cookie`、`localStorage`、`sessionStorage` 与 `window.__BROWSER_HOST_CANARY__` 后，QuickJS-NG WASM Web Worker 内全部测得 `undefined`。
3. **独立对抗性安全测试（Agent G）发现并修复的真实缺陷**：
   - **缺陷 1（高危，已修复并回归通过）**：首轮 `Probe 5B` 暴露 `shared/validator.ts:28` 的 `UNSAFE_URL_RE` 将 `data:text/html` 放在 `\s*:` 前，导致漏放 `data:text/html,<script>alert(1)</script>`。已修复为 `/^\s*(?:(?:javascript|vbscript)\s*:|data\s*:\s*text\/html\b)/i`，复测通过。
   - **加固项 2（中危，已加固）**：Agent G 指出 `Object.getPrototypeOf({})` 与内部 `__hostInvokeCapability`/`__IUI_HOST__` 在单消息 Realm 内可见/可写。已在 `runtime/quickjsSandbox.ts` 隐藏并删除全局 `__hostInvokeCapability`、只读不可配置锁定 `__IUI_HOST__`、并冻结 `Object.prototype` 与 `Array.prototype`。
   - **并发缺陷 3（真实 E2E 捕获并修复）**：30 次连续 SSE 流切换至 `dorm-budget` 时暴露旧消息在途 Worker RPC 回包覆盖新消息的竞态，已在 `IuiMessageHost.vue` 与 `App.vue` 全部 `await` 前后增加 `messageId` 归属校验，并修复 `IuiSlider.vue`/`IuiProgress.vue` 在 Vue 3 中未用 `withDefaults` 导致可选 Boolean 默认变 `false` 的真实渲染缺陷。

---

## 5. 性能与多路线对照实测数据（本地确定性回放，不含真实外部 LLM 延迟）

> 所有统计均经独立脚本 `benchmarks/recompute-stats.mjs` 从 `var/verify/genui-rebuild-phase00/benchmarks-raw.json` 原始样本重算核验（`verified=true`），失败样本数全部计入（本次全部为 `0`）。

### 5.1 Node.js 引擎微基准与 Route A / B / C 对比

| 指标 | 样本数 | 失败数 | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | 备注 |
|---|---:|---:|---:|---:|---:|---:|---|
| QuickJS-NG WASM 冷启动 + 首渲染 | 1 | 0 | **59.337** | — | — | 59.337 | 首次加载 WASM 模块并完成首帧 |
| 热 Isolate 创建 + 首渲染 | 30 | 0 | **1.238** | **2.444** | — | 2.759 | 单消息新建 `QuickJSRuntime` + 渲染 |
| Route A：`#144` OpenUI 一次性解析（计数器） | 30 | 0 | 0.137 | 0.280 | — | 3.264 | 仅语法解析，无逻辑/无状态/无执行 |
| Route A：`#144` OpenUI 一次性解析（宿舍预算） | 30 | 0 | 0.149 | 1.408 | — | 2.094 | 仅语法解析，无模型回调 |
| Route B：OpenUI 原生 `createStreamingParser`（2 批） | 30 | 0 | 0.163 | 0.351 | — | 0.925 | 原生流解析极快，但不支持自由 JS 闭包 |
| Route C：本原型编译器（计数器全量） | 30 | 0 | 1.036 | 3.662 | — | 4.197 | Babel AST + `marked` + 安全校验 |
| Route C：本原型编译器（宿舍预算全量） | 30 | 0 | 2.867 | 9.945 | — | 10.425 | 含 3 个商品步进器 + 滑块 + 派生逻辑 |
| Route C：2 批流式增量编译 + 沙箱执行总耗时 | 30 | 0 | 2.832 | 5.987 | — | 6.525 | 含状态保持 + Reconciler Diff |
| Route C：Batch 2 程序升级耗时（保状态） | 30 | 0 | **1.278** | **2.187** | — | 4.845 | 复用 Batch 1 缓存块 + 升级沙箱程序 |
| **Route C：高频本地交互执行（零 LLM 请求）** | **120** | **0** | **0.499** | **0.782** | **2.538** | **2.563** | 远低于 50ms 挑战目标 |

### 5.2 真实 Chromium 浏览器端到端性能（`136.0.7103.25`）

| 浏览器实测指标 | 样本数 | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | 说明 |
|---|---:|---:|---:|---:|---:|---|
| Web Worker QuickJS-NG WASM 初始化 | 1 | **59.30** | — | — | 59.30 | 异步 Worker 内初始化，不阻塞主线程 |
| 真实 SSE 首文本/首组件/首真实可交互时间（TTFT/TTFC/TTFI） | 30 | **10.958** | **16.555** | — | 20.925 | 本地可控回放流（不含外部 LLM 首 Token 网络延迟） |
| 真实 SSE 完整响应结束（含 40ms 模拟批间隔 + 120ms 模拟异步资源） | 30 | 202.685 | 221.851 | — | 224.480 | 含预设 40ms+120ms 人工模拟延迟 |
| **真实 DOM 交互 → Worker WASM → Vue 渲染 → rAF 绘制** | **100** | **33.40** | **34.50** | **34.60** | **35.10** | **P95 `34.50ms ≤ 50ms` 达标**（含两次 60Hz 帧采样确认） |
| 主线程长任务（Long Task > 50ms） | 全程 | **0 次** | — | — | — | `PerformanceObserver(longtask)` 实测零卡顿 |

### 5.3 输入长度增长时的增量编译扩展趋势（真增量 vs 全量重编）

| 总块数 | 源码字节 | 增量尾块编译 (ms) | 全量重编译 (ms) | 复用缓存块数 | 实际重编块数 |
|---:|---:|---:|---:|---:|---:|
| 10 | 525 B | **0.177** | 0.777 | 8 | 2 |
| 20 | 1,050 B | **0.235** | 1.348 | 18 | 2 |
| 40 | 2,160 B | **0.173** | 3.528 | 38 | 2 |
| 80 | 4,380 B | **0.173** | **5.302** | 78 | 2 |

结论：文档规模扩大 8 倍时，全量重编译耗时增长 **6.8 倍**（`0.777 -> 5.302ms`），而增量编译尾块耗时恒定在 **`0.17–0.24 ms`**（$O(\Delta)$）。

### 5.4 包体积、Token 估算与内存回收

- **客户端包体积（gzip，已优化为单 WASM 变体）**：
  - 初始主包（`index.js` + `vue-vendor.js` + `index.css`）：**`45.96 KB` gzip**；
  - 异步 Web Worker JS 块：**`20.90 KB` gzip**；
  - 异步单份 QuickJS-NG WASM（`emscripten-module.wasm`）：**`243.19 KB` gzip**（仅在 Worker 内按需异步加载）。
- **Token 估算（明确标注为启发式估算 ~3.2 chars/token，非真实 API 账单）**：
  - 计数器：OpenUI 静态壳 ~98 tokens vs `iui-mdx-v1` 完整交互程序 ~300 tokens；
  - 宿舍预算：OpenUI 静态壳 ~179 tokens vs `iui-mdx-v1` 完整交互程序 ~941 tokens（多出的 Token 换取了完整自由计算、条件警告与本地交互逻辑）。
- **内存回收观测（40 轮同步创建+销毁循环，未手动触发 V8 GC）**：
  - `activeIsolatesAfter = 0`（全部 QuickJS Handle 与 Runtime 均正常释放，无泄漏报错）；
  - Node 进程 `heapUsed: 68.07 MB -> 107.10 MB`，`rss: 153.09 MB -> 188.09 MB`（Emscripten 单模块线性内存高水位不主动缩容，Phase 01 需配置 Worker 空闲轮转回收）。

---

## 6. 未验证事项、已知限制与最终结论

### 尚未验证事项（显式列出）
1. **真实外部模型 20 任务生成准确率**：**`NOT_RUN`**（当前环境无授权 `OPENAI_API_KEY`，严禁伪造模型输出；可执行入口为 `experiments/intelligent-ui-rebuild/scripts/eval-live-llm.mjs`）。
2. **多副本并发服务端编译压测**：本阶段仅完成单机本地基准，未开展百并发多实例 CPU 剖析。
3. **生产 Java/MySQL 联调与跨源 HTML 逃生舱**：严格遵守 Phase 00 禁改生产代码红线，留待 Phase 01/02。

### 已知限制
1. 浏览器运行 QuickJS-NG WASM 需要 CSP 允许 `script-src 'self' 'wasm-unsafe-eval'`（不放开 `'unsafe-eval'`）。
2. 当前块级增量编译以顶层 Markdown / `:::js:::` / JSX 块为缓存粒度，单个超大 JSX 块内部尚未实现子节点级增量 AST 修补。
3. 需在 Phase 01 引入 Web Worker 空闲轮转回收策略以控制长会话下 WASM 线性内存高水位。

### 最终判定
**`CONDITIONAL GO`** — 本原型已用真实可运行代码、真实浏览器 E2E、独立陌生任务泛化、15+8 项安全隔离与 30/100 样本基准证明目标架构（Route C）技术可行且显著突破旧 OpenUI 方案的表达与状态保持瓶颈；完成真实外部模型 20 任务评测与生产 CSP/提案作用域评审后，即可启动 Phase 01 正式工程建设。
