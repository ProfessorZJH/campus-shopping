# 08 — 真实浏览器 E2E、视觉截图、操作录屏与严格 CSP 证据

> 原始脱敏数据：`docs/genui-omega/phase-01/benchmark/results_phase01_browser_e2e.json`
> 测试对象：由 `mvnw package` 打包的真实 `campus-shopping-app.jar`（含 `generated-ui` 生产构建与真实 Spring Security CSP 响应头）+ 真实隔离 MySQL 8.0 + 真实 Python `ai-service` (`GENUI_OMEGA_ENABLED=true`) + 真实 DeepSeek 模型。

## 1. 生产构建严格 CSP 实测结果

- **真实 HTTP 响应头（来自 Spring Boot `GET /`）**：
  ```text
  default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'
  ```
- **首屏与全流程交互 CSP 违规数（`bootAndRuntimeViolationCount`）**：**`0`**（`@openuidev/lang-core@1.3.1` + `zod@4.6.7` `jitless: true` + 原生 Vue 3 组件在无 `'unsafe-eval'`、无 `'unsafe-inline'` 环境下零违规运行）
- **正向金丝雀探针（`canaryBlockedAndReported`）**：**`true`**（注入受控内联 `<script>` 被浏览器 CSP 拦截并被 `securitypolicyviolation` 监听捕获，证明严格 CSP 确实处于强制执行态）
- **未捕获页面脚本异常（`pageErrors`）**：**`0`**

## 2. 端到端交互、真实交易与状态隔离实测汇总

| 验证项 | 实测结果 | 证据详情 |
| :--- | :---: | :--- |
| **全部 7 轮浏览器动态生成** | **7 / 7 PASS** | 每轮均渲染新 `omega_ui` 节点（`newOmegaRendered: true`），每轮均完成真实点击状态变更（`qty 1 -> 2`） |
| **默认买家 UI 零调试信息泄漏** | **7 / 7 PASS** | `leakedDebugTokens: []`，零出现 `DSL` / `Prompt` / `Token` / `deepseek` / `lang-core` / `前店后仓` / `WMS` |
| **真实 Java 提案确认加购（MySQL 落库）** | **PASS** | 点击 `[data-testid="omega-confirm-btn"]` -> `POST /api/v1/ai/proposals/{id}/confirm` 返回 **HTTP 200**；MySQL `trd_cart_item` 行数 `0 -> 2`、总件数 `0 -> 2`（`dbWriteVerified: true`） |
| **流式生成途中取消并重试** | **PASS** | 点击 `.stream-cancel` 中止流式生成（`stopButtonClicked: true`），随后连续两轮追问均干净完成（`followupTurn1Completed: true`, `followupTurn2Completed: true`） |
| **多消息状态隔离** | **PASS** | 同一对话存在 2 个独立 `omega_ui` 块：操作第 2 条消息数量步进器后 `msg2Qty: 1 -> 2`，第 1 条消息 `msg1Qty: 1 -> 1` 纹丝不动（`isolated: true`） |
| **刷新页面零 LLM 历史恢复** | **PASS** | `page.reload()` 后完整恢复 2 条 `omega_ui` 消息，`omegaReloadLlmCalls: 0` |
| **旧版 `genui-v2` 历史兼容** | **单元测试 PASS / 浏览器侧栏说明** | `frontend/tests/genui-omega.test.mjs`、`guide-genui-blocks.test.mjs` 与 `GenUiOmegaHydrationTest.java` 全量验证旧版 `proposal_cards`/`budget_meter` 块零 LLM 兼容渲染；浏览器脚本中直接向 DB 插入历史会话后因 `Guide.vue` 默认优先恢复当前激活会话而非自动切换新插会话，`legacyTextRendered` 记为 `false`（如实披露，未伪造） |

## 3. 桌面端与移动端 4 视口真实截图证据

全部 7 张截图存放于 `docs/genui-omega/phase-01/evidence/`，并已通过独立视觉 QA 子 Agent（`flash`）完成无图缓存隔离检查：

| 截图文件 | 视口尺寸 | 场景内容 | 横向溢出 | 视觉审查结论 |
| :--- | :---: | :--- | :---: | :--- |
| [desktop-1440x900-composable.png](evidence/desktop-1440x900-composable.png) | `1440×900` | 6 人宿舍观影动态组合方案（分组+步进+预算+确认栏） | 无 | 商品图/价格/库存/按钮清晰对齐，零破图 |
| [desktop-1440x900-compare.png](evidence/desktop-1440x900-compare.png) | `1440×900` | 3 款饮料多维度对比（`CompareGrid` + `仅看差异` + `Metric` 结论卡） | 无 | 对比表与结论指标层级清晰 |
| [desktop-1440x900-grouped.png](evidence/desktop-1440x900-grouped.png) | `1440×900` | 10 元以内自习无糖茶（主推 `ProductCard` + `平价备选` `Group` + `BudgetPanel` + `ActionBar`） | 无 | 强视觉层级，无重叠无裁切 |
| [desktop-1280x800-bundle.png](evidence/desktop-1280x800-bundle.png) | `1280×800` | 1280 宽屏笔记本视口适配 | 无 | 卡片与侧栏比例协调，无拥挤 |
| [mobile-390x844-composable.png](evidence/mobile-390x844-composable.png) | `390×844` | 移动端单品推荐与平价备选 | **`false`** | 步进器/锁定/换一款单行完整展示，零溢出 |
| [mobile-390x844-compare.png](evidence/mobile-390x844-compare.png) | `390×844` | 移动端多款饮料对比与交互 | 无（视觉确认） | 表格与卡片自适应换行，零横向撑破 |
| [mobile-375x812-bundle.png](evidence/mobile-375x812-bundle.png) | `375×812` | 窄屏移动端（375px）适配 | **`false`** | 控件可读可点，零横向溢出 |

> 视觉 QA 记录的 3 项非阻断打磨建议（桌面端登录 Toast 与顶部警告条瞬时重叠、移动端降级横幅遮挡首行半字、知识引用胶囊重复展示）已完整登记在 [10-known-limitations.md](10-known-limitations.md)，归入 Phase 05 视觉精修专项。

## 4. 三段真实操作录屏（WebM）

| 录屏文件 | 大小 | 覆盖操作链路 |
| :--- | :---: | :--- |
| [video-01-composable-and-confirm.webm](evidence/video-01-composable-and-confirm.webm) | `1.70 MB` | `1440×900` 实时流式动态组合生成 -> 100 次本地数量步进交互 -> 真实点击确认加购（HTTP 200 落库 `trd_cart_item`）-> 3 款对比与 `1280×800` 切换 |
| [video-02-cancel-and-multiturn.webm](evidence/video-02-cancel-and-multiturn.webm) | `0.95 MB` | 流式生成途中点击停止取消 -> 立即重新发起两轮对话 -> 多消息 `slotId` 状态隔离验证 -> 页面刷新零 LLM 历史恢复 |
| [video-03-mobile-and-history.webm](evidence/video-03-mobile-and-history.webm) | `0.76 MB` | 移动端 `390×844` 与 `375×812` 动态推荐、三款对比滚动交互与历史会话切换 |
