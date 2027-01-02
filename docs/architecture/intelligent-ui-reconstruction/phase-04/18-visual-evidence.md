# 18 · 真实浏览器视觉证据与 Trace 归档索引

## 1. 视觉证据采集环境 `[PROJECT_DECISION]`

所有视觉截图与 Playwright Trace 均由 [`run_playwright_browser_acceptance.mjs`](../../../../scripts/intelligent-ui-reconstruction/phase-04/src/run_playwright_browser_acceptance.mjs) 在真实 **`Chromium 148.0.7778.96`**（视口 `1280 × 840`）运行 `vue@3.5.45` + Dedicated Web Worker + QuickJS-NG `0.12.1` WASM 期间实时捕获，绝无静态 Mock HTML 或手工拼图。

---

## 2. 关键场景截图与 Trace 清单

| 证据文件 | 对应验收场景 | 画面关键状态与验证证明 |
| :--- | :---: | :--- |
| [`B01-slider-165-post-done.png`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/screenshots/B01-slider-165-post-done.png) | **`B01` / `D01`** | 展示流式生成期间用户将预算滑块由初始 `100` 真实拖动至 `165`，随后经历 SSE `done` 终态晋升后，滑块拇指位置、数值读数 `165` 与尾部追加 Markdown 完整并存，顶部生命周期遥测徽章显示 `unmounts = 0` |
| [`B25-local-error-isolation.png`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/screenshots/B25-local-error-isolation.png) | **`B25`** | 展示局部违规子树被安全降级为结构化隔离占位框的同时，同页面旁侧健康兄弟计数器卡片正常响应点击递增，界面无白屏、无崩溃 |
| [`B29-H04-dorm-checklist-reorder-filter.png`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/screenshots/B29-H04-dorm-checklist-reorder-filter.png) | **`B29`** | 展示动态商品/任务列表同时经历新增条目、删除条目与顺序重排后的原生 DOM 渲染状态，保留条目输入框状态与顺序精确对齐 |
| [`B30-vue3-streaming-to-persisted-zero-remount.png`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/screenshots/B30-vue3-streaming-to-persisted-zero-remount.png) | **`B30` / `P00-05`** | 展示模拟 `Guide.vue` 消息流从 `stream-b30-temp` / `blk-iui-drf_b30` 原子迁移至服务端持久化 ID `msg-persisted-99030` / `art-1` 后的终态画面：`turnMounts=1, turnUnmounts=0, blockMounts=1, blockUnmounts=0`，用户已调滑块值 `165` 与备注输入框焦点/内容完好保持 |
| [`phase04-browser-acceptance-trace.zip`](../../../../scripts/intelligent-ui-reconstruction/phase-04/results/traces/phase04-browser-acceptance-trace.zip) | **`B01`–`B30` 全程** | 完整 Playwright 浏览器交互时间线、DOM 快照、网络资源加载、Worker 控制台与指针/键盘动作回放包（可通过 `npx playwright show-trace` 离线审查） |
