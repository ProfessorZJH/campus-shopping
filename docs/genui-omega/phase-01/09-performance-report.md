# 09 — 性能、Token 与前端包体实测报告

> 原始数据：`docs/genui-omega/phase-01/benchmark/results_phase01_real_models.json` 与 `results_phase01_browser_e2e.json`
> 所有指标均明确区分**真实端到端 API/SSE 延迟**、**真实 Chromium 浏览器首绘与可交互延迟**以及**纯本地 DOM 交互延迟**，绝不混用。

## 1. 指标起止事件定义

| 指标名 | 起点事件 | 终点事件 |
| :--- | :--- | :--- |
| `submitToFirstTokenMs` | 用户/客户端发起 `POST /api/v1/ai/chat/stream` | 收到首个非空 `delta` / `block_delta` 文本事件 |
| `submitToFirstProtocolDataMs` | 发起流式请求 | 收到首个 `ui_block` 或 `proposal_preview` 结构化协议帧 |
| `submitToFirstMeaningfulProductMs` | 浏览器点击发送按钮 | 首个 `.omega-product-card` 真实商品卡片可见且完成双 `rAF` 浏览器绘制 |
| `submitToFirstUsableInteractionMs` | 浏览器点击发送按钮 | 首个可见、已水合、非 `disabled` 的交互控件（如数量 `+`）**被实际点击并验证 DOM 状态完成变更**且完成双 `rAF` 绘制 |
| `submitToFinalCompletionMs` | 发起流式请求 | 收到 SSE `completed` 终态事件 |
| `parseDurationMs` | 调用生产 `parseOpenUiOmega(src, true)` | `@openuidev/lang-core@1.3.1` + 安全门禁返回完整校验树 |
| `renderDurationMs` | 收到 SSE `completed` | 浏览器完成终态双 `rAF` 稳定绘制 |
| `bundleGzipDelta` | `frontend` 生产构建（Phase 01 前 vs 后） | `ui.bundle.js` 与懒加载 `chunks/GenUiOmegaBlock.js` gzip 大小差值 |

## 2. 真实模型端到端性能汇总（32 次真实全链路请求）

| 模型 / 样本量 | 指标 | P50 | P95 | Max | 说明 |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **DeepSeek** (`deepseek-chat`, N=24 含 18 次 LLM + 6 次规则快路径) | `submitToFirstTokenMs` | **`343.5 ms`** | `687.2 ms` | `8607.6 ms` | 单次冷抖动 8.6s |
| | `submitToFirstProtocolDataMs` | **`36.1 ms`** | `50.2 ms` | `184.4 ms` | Java 实时预览/流式协议帧到达极快 |
| | `submitToFinalCompletionMs` | **`2052.1 ms`** | `4084.0 ms` | `10103.7 ms` | **P50 2.05s，达成 ≤3s 体验目标** |
| | `parseDurationMs` (N=18) | **`0.5 ms`** | `2.5 ms` | `6.2 ms` | `@openuidev/lang-core@1.3.1` (`jitless`) 解析近零开销 |
| | `inputTokens` / `outputTokens` (N=18) | `2494` / `473.5` | `2524` / `809.6` | `2524` / `1119` | 6 次规则快路径未调 LLM，记 `unknown/None` 不计 0 |
| | `fallbackRate` | **`0.0%`** | — | — | 0/24 上游失败降级 |
| **Gemini** (`gemini-3.5-flash-lite`, N=8 含 7 次 LLM + 1 次规则快路径) | `submitToFirstTokenMs` | `1698.5 ms` | `54470.0 ms` | `60534.2 ms` | 含 1 次代理超时（Q09a）与 1 次长尾（Q09b） |
| | `submitToFinalCompletionMs` | `3779.5 ms` | `54838.9 ms` | `60566.8 ms` | 正常请求约 `1.88s – 5.37s` |
| | `parseDurationMs` (N=6) | **`0.8 ms`** | `5.7 ms` | `7.0 ms` | 跨模型解析耗时一致低于 7 ms |
| | `inputTokens` / `outputTokens` (N=6) | `2787` / `414.0` | `2795` / `511.8` | `2795` / `540` | 1 次超时 + 1 次快路径未产生 Token |
| | `fallbackRate` | `12.5%` (1/8) | — | — | Q09a 真实 `UPSTREAM_CONNECT_ERROR` 安全降级（注：原始 JSON 中 `gemini-r1-Q09a` 记录为 `mode="LOCAL_FALLBACK"`，汇总字段修复前仅按 `degraded` 计数为 `0`，脚本已同步修正） |

## 3. 真实 Chromium 浏览器首绘与可交互延迟（DeepSeek, N=7 轮）

| 指标（N=7 真实浏览器端到端轮次） | Min | P50 | Max | 与体验目标对照 |
| :--- | :---: | :---: | :---: | :--- |
| `submitToFirstTokenMs` | `419.0 ms` | **`439.6 ms`** | `560.8 ms` | 首字响应流畅 |
| `submitToFirstProtocolDataMs` | `75.9 ms` | **`96.7 ms`** | `218.4 ms` | 协议帧 <100ms 到达 |
| `submitToFirstMeaningfulProductMs` | `2024.5 ms` | **`2567.9 ms`** | `3047.1 ms` | 高于 1.5s 理想目标（主要受限于完整 OpenUI 树生成 + 200ms 打字机收尾，详见下节说明） |
| **`submitToFirstUsableInteractionMs`** | `2381.3 ms` | **`3173.3 ms`** | `3492.6 ms` | **全部 7/7 实测非空且验证真实点击 `qty 1 -> 2` 状态生效**（补齐 Phase 00.5.1 `null` 缺口） |
| `submitToFinalCompletionMs` | `1613.3 ms` | **`2404.6 ms`** | `2880.8 ms` | **P50 2.40s，达成 ≤3s 体验目标** |
| `renderDurationMs` | `45.0 ms` | `198.9 ms` | `1420.2 ms` | 含 `GuideConversation` 渐进打字机动画周期 |

> **如实说明**：`submitToFirstMeaningfulProductMs` 实测 P50 为 `2567.9 ms`（尚未压至 `1.5s` 理想目标），原因是当前 DeepSeek 完整生成 OpenUI 树约需 `1.6s–2.6s`，且 `Guide.vue` 会在正文流式吐出后通过平滑打字机节流展示最终块；后续在 Phase 02 中可通过提前流式挂载首张 `ProductCard` 进一步缩短首个有效商品首绘时间。

## 4. 纯本地浏览器交互性能（100 次正式操作 + 10 次预热）

在实时渲染完成的 `GenUiOmegaBlock` 内连续执行 **100 次**真实数量步进器（`+` / `-`）点击并等待真实 DOM 文本变更与双 `rAF` 绘制完成：

| 指标 | Min | Mean | **P50** | **P95** | P99 | Max | 触发 API 数 | 触发 LLM 数 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **本地步进交互延迟** | `20.7 ms` | `24.8 ms` | **`24.9 ms`** | **`26.4 ms`** | `26.6 ms` | `27.1 ms` | **`0`** | **`0`** |

- **达成 `< 100 ms` P95 体验目标**（实测 `26.4 ms`，且 100% 零网络、零大模型调用）。
- **关于 Phase 00.5.1 的 `36.5×` 表述修订**：历史实验中的 `36.5×` 仅作为 24 组 LLM 换品与 100 次独立本地操作的实验估算值，本报告不再宣称已严格证明 `36.5×` 或 `100×` 同条件加速比。

## 5. 前端生产构建包体变化（`bundleGzipDelta`）

通过 `vite build` 生产构建实测（`python scripts/build-ui-bundle.py --check` 验证通过）：

| 构建产物 | Phase 01 前 (gzip) | Phase 01 后 (gzip) | 增量 (`bundleGzipDelta`) | 影响范围 |
| :--- | :---: | :---: | :---: | :--- |
| `ui.bundle.js`（全站主入口：首页/购物车/订单/后台） | `119.28 kB` | `119.35 kB` | **`+0.07 kB`** | **几乎零增量**（与导购无关入口完全不加载 OpenUI 解析器与 Zod） |
| `chunks/Guide.js`（导购页按需块） | `61.42 kB` | `61.42 kB` | `+0.00 kB` | 零侵入膨胀 |
| `chunks/GenUiOmegaBlock.js`（独立懒加载块） | — | **`69.27 kB`**（初始 `69.13 kB`） | `+69.27 kB`（按需） | 仅当消息包含 `omega_ui` 时由 `defineAsyncComponent` 异步加载，内含 `@openuidev/lang-core@1.3.1` + `zod@4.6.7` + 全部 24 组件（初始基线 JSON 记为 `69.13 kB`，补齐提案 SKU 过滤后最新 Vite 实测为 `69.27 kB`） |
