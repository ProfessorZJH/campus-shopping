# 12 · 真实浏览器对照、严 HTTP CSP、100 次性能与真实 Java 交易证据（Phase 00.5.1）

本报告汇总三项真实 Chromium + 真实隔离 MySQL 8.0 + 真实 `campus-shopping-app.jar` 实测证据：
- **Route B vs Route C 真实挂载 Vue Runtime 离线回放对照**：[run_phase00_5_bc_parity.py](./benchmark/run_phase00_5_bc_parity.py) → [results_bc_vue_parity.json](./benchmark/results_bc_vue_parity.json)
- **生产构建强制 HTTP 严格 CSP + 600 次本地交互性能 + 真实流式延迟 + 10 点真实 Java 购物车交易审计**：[run_phase00_5_csp_tx_perf.py](./benchmark/run_phase00_5_csp_tx_perf.py) → [results_csp_tx_perf_v2.json](./benchmark/results_csp_tx_perf_v2.json)
- **录屏与截图证据**：[phase00-5-1-strict-csp-tx.webm](./evidence/phase00-5-1-strict-csp-tx.webm)（`4.56 MB`）、[phase00-5-1-csp-proof.png](./evidence/phase00-5-1-csp-proof.png)（已通过 Flash 视觉 QA 只读子 Agent 核验 `PASS`）

---

## 一、P0-2：Route B vs Route C 真实挂载 Vue Runtime 公平对照（99 份完整 OpenUI 输出）

将 DeepSeek v2（54 份）与 Gemini v2（45 份）全部 **99 份无传输错误、零截断的真实 `routeBC` 原始输出**，分别输入真实 Chromium 中的 **Route B（`@openuidev/vue-lang@1.3.0` `<Renderer>`）** 与 **Route C（`@openuidev/lang-core@1.3.1` + 自有薄 Vue 适配层）**，逐样本抓取真实 DOM 渲染树、SKU/数量/合计、组件告警与 `pageerror`，再统一送入独立 `semanticEvaluator.ts` 判定：

| 指标 | Route B (`@openuidev/vue-lang@1.3.0`) | Route C (`@openuidev/lang-core@1.3.1` + 薄适配层) | 对照结论 |
| :--- | :---: | :---: | :--- |
| 完整回放样本数 | 99（DeepSeek 54 + Gemini 45，截断跳过 0） | 99 | 100% 同输入 |
| `protocolValid` | `98/99 (99.0%)` | `98/99 (99.0%)` | **完全一致** |
| `authoritativeFactsValid` | `98/99 (99.0%)` | `98/99 (99.0%)` | **完全一致** |
| `semanticConstraintsSatisfied` | `51/99 (51.5%)` | `51/99 (51.5%)` | **完全一致** |
| `endToEndSucceeded` | `51/99 (51.5%)` | `51/99 (51.5%)` | **完全一致** |
| 浏览器 `pageerror` / `console.error` | `0 / 0` | `0 / 0` | 均零运行时崩溃 |
| DOM 与业务结果完全一致样本 | **98/99** | **98/99** | 唯一 1 处差异为 DeepSeek S16 rep 1 畸形输出：Route C 渲染显式安全降级卡（`route-c-fallback`，DOM 探针按 `!fallbackEl` 记 `domRendered=false` 且 `routeC.parseErrors=[]`），Route B 未渲染任何业务组件并抛出 `parse-failed`（仅因外层横幅 `innerText.length > 60` 令探针记 `domRendered=true`）；两者 `protocolValid` 与 `endToEndSucceeded` 均为 `false` |
| S15 流式中断注入与恢复 | `midStreamConfirmBlocked=true`, `noDuplicateItems=true`, `pageErrors=[]`, `recoveryClean=true` | `midStreamConfirmBlocked=true`, `noDuplicateItems=true`, `pageErrors=[]`, `recoveryClean=true` | 双方均通过中断恢复 |

---

## 二、P1-1：生产构建 + 真实强制 HTTP 严格 CSP 实证

### 2.1 强制下发的真实 HTTP 响应头（与 `SessionSecurityConfig.java:161-170` 一致）
```http
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'
```
浏览器响应头实测校验 `headerMatchesProduction = true`，并在导航前通过 `add_init_script` 注册 `securitypolicyviolation` 监听。

### 2.2 正向金丝雀对照（证明严格 CSP 真实生效）
向页面动态插入内联 `<style>body { outline: 9px solid magenta; }</style>` 与内联 `<script>window.__CANARY_RAN__ = true;</script>`：
- `canaryStyleBlocked = true`（捕获 `style-src-elem` 违规）
- `canaryScriptBlocked = true`（`__CANARY_RAN__ === false`，捕获 `script-src-elem` 违规）
- 且 Playwright 自身的 `page.wait_for_function` 在执行字符串 `eval` 时亦被浏览器抛出 `EvalError` 拦截，进一步反向验证无 `'unsafe-eval'` 策略真实生效。

### 2.3 启动期 Zod v4 CSP 发现与全路线独立刷新页严 CSP 实测

- **重要实测发现（Zod v4 `eval` 探测与修复）**：首轮严格 CSP 启动监测捕获到 `zod@4.6.7` 在 Schema 初始化时执行 `new Function("")` JIT 探测，触发 1 次 `script-src` (`blockedURI: "eval"`) 违规。通过在应用首入口引入 [zodCspInit.ts](../../../experiments/genui-engine-eval/src/shared/zodCspInit.ts)（`z.config({ jitless: true })`）并重编生产包后，实测 **`initialBootViolations = []`（0 启动违规）**。该配置已列入 Phase 01 强制前置项。
- **独立刷新页隔离**：下表全部 8 组配置均在**各自全新 `page.goto(...)` 独立页面**中执行，杜绝模块级单例（如 `loadingStyleInjected`）跨用例污染：

| 测试配置（均独立刷新页） | CSP 违规次数 | 违规指令 | `openui-spin` `<style>` 注入 | 样式排版完好 | 点击交互正常 | `pageerror` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Route A (GenUI v2)** | `0` | `[]` | 否 | 是 | 是 | 0 |
| **Route B · 默认官方 `<Renderer>`（常规渲染）** | **`0`** | `[]` | 否 | 是 | 是 | 0 |
| **Route B · 薄包装 CSP 安全模式（`<Renderer.Root :query-loader="noopLoader"><Renderer.Content /></Renderer.Root>`，常规渲染）** | **`0`** | `[]` | 否 | 是 | 是 | 0 |
| **Route B · 薄包装 CSP 安全模式（触发 `Query`）** | **`0`** | `[]` | **否**（独立刷新页实证未注入） | 是 | 是 | 0 |
| **Route B · 默认官方 `<Renderer>`（触发 `Query` Spinner）** | **`1`** | `['style-src-elem']` | **是**（`ensureLoadingStyle()`） | 是 | 是 | 0 |
| **Route C (`@openuidev/lang-core` + 薄适配层)** | **`0`** | `[]` | 否 | 是 | 是 | 0 |
| **Route D (`@a2ui/web_core`)** | **`0`** | `[]` | 否 | 是 | 是 | 0 |
| **Route E (Typed-Tree v2)** | **`0`** | `[]` | 否 | 是 | 是 | 0 |

**如实记录**：Phase 00.5 对 Route B 的 CSP 风险描述过于绝对。真实生产构建实测证明：Route B 在**不使用内置 `Query` 默认 `Spinner`** 时零 CSP 违规，且仅通过 **8 行薄包装**（传入自定义 `:query-loader` 与 `<Renderer.Root><Renderer.Content /></Renderer.Root>`）即可在 `Query` 场景下也达到 0 CSP 违规。因此 CSP **不再**作为一票否决 Route B 的理由（真正的差异见 [13-final-architecture-decision.md](./13-final-architecture-decision.md)）。

---

## 三、P0-4：6 类纯本地交互各 100 次正式基准 + 真实流式延迟

### 3.1 6 类纯本地交互（每类 10 次预热 + 100 次正式实测，双 `requestAnimationFrame` DOM 绘制同步）

| 交互类型 | 预热 / 正式次数 | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | 失败率 | LLM 调用 | 后端 API |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 数量修改 (`quantity_modify`) | 10 / 100 | `33.25` | `34.4` | `35.1` | `35.2` | `0.0%` | 0 | 0 |
| 预算调节 (`budget_adjust`) | 10 / 100 | `33.4` | `34.2` | `34.6` | `34.7` | `0.0%` | 0 | 0 |
| 商品锁定 (`lock_toggle`) | 10 / 100 | `33.4` | `34.1` | `34.5` | `35.0` | `0.0%` | 0 | 0 |
| 本地换品 (`local_swap`) | 10 / 100 | **`33.3`** | `34.4` | `34.8` | `35.1` | `0.0%` | 0 | 0 |
| 同店切换 (`same_store_toggle`) | 10 / 100 | `33.3` | `34.4` | `34.8` | `34.8` | `0.0%` | 0 | 0 |
| 本地重算 (`local_re_solve`) | 10 / 100 | `33.4` | `34.2` | `34.6` | `34.7` | `0.0%` | 0 | 0 |

> **耗时拆解**：600 次纯本地操作中，JS 状态计算耗时仅 `0.016 ms`（见 [results_swap_30pairs.json](./benchmark/results_swap_30pairs.json)），剩余 `~33.3 ms` 全部为 60Hz Chromium 浏览器等待 2 帧 `requestAnimationFrame`（`2 × 16.67 ms`）确认 DOM 绘制完成的稳定帧周期耗时；网络耗时 = `0 ms`、后端耗时 = `0 ms`、LLM 耗时 = `0 ms`。

### 3.2 显式拆分：12 段回放指标 vs 真实 DeepSeek 直连流式端到端指标

- **浏览器模拟回放指标**：`replayFirstComponentDomMs = 58.5 ms`（明确标识为 12 等分片段 + `rAF` 浏览器回放，不与真实模型首绘混用）。
- **真实 DeepSeek (`deepseek-chat`) 流式直连 Chromium 实测（3 轮完整流式）**：
  - `submitToFirstTokenMs` P50 = **`469.95 ms`**（`459.3 / 470.0 / 589.3 ms`）
  - `submitToFirstProtocolDataMs` P50 = **`531.67 ms`**（`500.5 / 531.7 / 677.0 ms`）
  - `submitToFirstMeaningfulProductMs` P50 = **`1160.92 ms`**（真实商品卡挂载且 `¥` 权威价格可见、元素高度 >20px：`1035.9 / 1160.9 / 1228.9 ms` — **比完整流结束提前约 49%**！）
  - `submitToFinalCompletionMs` P50 = **`2281.42 ms`**（`2101.4 / 2281.4 / 2426.5 ms`）
  - `submitToFirstUsableInteractionMs`：因脚本在流结束微任务同步读取 `confirmBtn.disabled` 尚未等待 Vue `nextTick` 刷新，按“无法确认不填 0”纪律记为 **`null`**（实际按钮解锁发生在 `submitToFinalCompletionMs + 1 Vue tick ≈ 2300 ms`）。

---

## 四、P0-3：真实 Java + 隔离 MySQL 8.0 购物车交易 10 点审计

所有测试在真实启动的隔离 MySQL 8.0 + `campus-shopping-app.jar`（通过真实 `/api/v1/auth/register`、`/api/v1/auth/login`、`/api/v1/auth/csrf`、`/api/v1/cart`）下逐项核对 `trd_cart_item` 真实数据库表行：

### 4.1 五条路线独立逐 SKU 数据库比对（每次测试前清空买家购物车）

| 路线 | 确认前 DB 行数 | `streaming=true` 禁写 | 真实 HTTP `POST /api/v1/cart` | 最终交易状态 | `transactionSucceeded` | 期望 vs 实际 MySQL `trd_cart_item`（SKU1×1, SKU2×2） | 双击防重 | 结论 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Route A** | 0 | 拦截（DB=0） | 2 次 `200 / code=0000` | `javaApiSucceeded` | `true` | 100% 精确匹配 | 仅 2 次写入 | **PASS** |
| **Route B** | 0 | 拦截（DB=0） | 2 次 `200 / code=0000` | `javaApiSucceeded` | `true` | 100% 精确匹配 | 仅 2 次写入 | **PASS** |
| **Route C** | 0 | 拦截（DB=0） | 2 次 `200 / code=0000` | `javaApiSucceeded` | `true` | 100% 精确匹配 | 仅 2 次写入 | **PASS** |
| **Route D** | 0 | 拦截（DB=0） | 2 次 `200 / code=0000` | `javaApiSucceeded` | `true` | 100% 精确匹配 | 仅 2 次写入 | **PASS** |
| **Route E** | 0 | 拦截（DB=0） | 2 次 `200 / code=0000` | `javaApiSucceeded` | `true` | 100% 精确匹配 | 仅 2 次写入 | **PASS** |

### 4.2 交易异常与幂等防重负向验证（4/4 通过）

| 负向验证项 | 注入条件 | 实测结果 | MySQL `trd_cart_item` 状态 | 结论 |
| :--- | :--- | :--- | :--- | :---: |
| **未登录加购** | 未调用登录前点击确认 | `status = 'javaApiFailed'`, `transactionSucceeded = false` | 0 行（零写入） | **PASS** |
| **CSRF 403 失败** | 拦截 `/api/v1/auth/csrf` 返回 HTTP 403 | `status = 'javaApiFailed'`, `transactionSucceeded = false`（彻底根除旧版误报 `ok=true`） | 0 行（零写入） | **PASS** |
| **库存不足拦截** | 数据库将测试 SKU `on_hand` 置 1，请求加购 `quantity=5` | Java 后端直接返回 **HTTP 422 `code=I0001`（可售库存不足）** | 0 行（零写入） | **PASS** |
| **部分失败 + 幂等重试** | 2 款 SKU 提交时，首轮拦截第 2 款返回 HTTP 503，随后用户点击重试 | 首轮：`status = 'partialSucceeded'`, `transactionSucceeded = false`；重试仅补交第 2 款，终态 `javaApiSucceeded` | 首轮 DB 仅 `{SKU1: 1}`；重试后 DB 为精确 `{SKU1: 1, SKU2: 2}`（**SKU1 零重复累加**） | **PASS** |

> **生产端缺口披露（仅记录不越界改造）**：当前 `POST /api/v1/cart` 为单 SKU 接口，批量确认多个 SKU 在客户端按 `committedSkuIds` 实现幂等防重；**Phase 01 进入生产前**，建议在 Java 侧补充幂等批量加购端点（如 `POST /api/v1/cart/batch` + `Idempotency-Key` + 同库事务），将多 SKU 原子性与防重能力彻底收口至 Java 后端。
