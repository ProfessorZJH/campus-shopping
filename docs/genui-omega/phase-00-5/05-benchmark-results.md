# 05 · 真实双模型（18 场景 × 3 重复）与真实 Chromium 五路线基准实测结果

> **实测纪律声明**：
> - 全部数据均来自真实远程大模型流式 API（DeepSeek `deepseek-chat` 与 Gemini `gemini-3.5-flash-lite`）、真实隔离 MySQL 8.0（经真实 `campus-shopping-app.jar` + `seed-campus-showcase.py` 注入 **44 件发布可交易 SKU + 1 件 `DRAFT` 0 库存 SKU + 1 件确定性缺货测试 SKU = 46 SKU**，见 [catalog_snapshot.json](benchmark/catalog_snapshot.json)）与真实 Playwright Chromium + 真实 Java `POST /api/v1/cart` 落库实测。
> - **绝不混淆 SSE 事件到达时间与浏览器真实渲染时间**；**绝不将超时/限流缺失 Token 记为 0**（全部标为 `UNKNOWN / null`）；**绝不删改失败样本，并严格区分网络传输异常与协议解析失败**（原始脱敏结果见 [results_deepseek_18x3.json](benchmark/results_deepseek_18x3.json)、[results_gemini_18x3.json](benchmark/results_gemini_18x3.json)、[results_browser_5routes.json](benchmark/results_browser_5routes.json)）。

---

## 1. 测量环境与统一测试条件

| 参数 | DeepSeek 基准 | Gemini 基准 | Playwright Chromium 浏览器基准 |
| :--- | :--- | :--- | :--- |
| **模型与端点** | `deepseek-chat` (`api.deepseek.com`, 直连) | `gemini-3.5-flash-lite` (`generativelanguage.googleapis.com`, 经 `EMBEDDING_PROXY`) | 真实重放 DeepSeek 捕获流 + 真实 Java Spring Boot + 隔离 MySQL 8.0 |
| **场景与样本量** | 18 场景 × 3 重复 × 4 协议家族 = **216 轮**（`206/216` 无传输异常；`10/216` 传输超时/断连，分别为 `routeD` 5 次与 `routeE` 5 次） | 18 场景 × 3 重复 × 4 协议家族 = **216 轮**（`167/216` HTTP 200，`49/216` 免费层 HTTP 429 限流，均如实分开披露） | 5 条路线（A/B/C/D/E）× 桌面 `1440×900` + 移动 `375×812` + 4 类本地交互各重复 5 次 |
| **统一推理超参** | `temperature=0.2`、`max_tokens=1600`、`stream=true`、`include_usage=true` | `temperature=0.2`、`max_tokens=1600`、`stream=true`、`include_usage=true` | 真实 12 分片流式重放 + `MutationObserver` + 双 `rAF` 渲染测时（零 `sleep`） |
| **权威商品候选集** | 46 SKU 隔离 MySQL 权威快照 | 相同 46 SKU 快照 | 实时隔离 MySQL 8.0 + `POST /api/v1/cart` 实盘验证（写入 10 行 / 52 件） |
| **解析与评分校验器** | 真实 JS 引擎（`@openuidev/lang-core@1.3.1`、`@a2ui/web_core@0.18.0`、`genuiV2Parser`、`typedTreeV2`） | 同左 | 真实 Vue 3.5.45 + Vite 6.4.6 + 实时 DOM 断言 |

> **提示词成本公开对比**（`meta.protocolSystemPromptChars` 实测值，含固定规则段与同等 1 例官方语法示例，不含共享 46 SKU 候选列表）：
> - `routeA`（GenUI v2）：**`1,010`** 字符
> - `routeE`（Typed-Tree v2）：**`1,473`** 字符
> - `routeBC`（OpenUI Lang）：**`1,575`** 字符
> - `routeD`（A2UI v1.0 JSON）：**`1,820`** 字符（为 Route A 的 **1.80×**）

---

## 2. DeepSeek (`deepseek-chat`) 18 场景 × 3 重复全量实测结果（`N = 54` / 协议，无传输异常样本 `206/216`）

> **诚实披露 DeepSeek 传输异常**：216 轮中 `routeA`（54/54）与 `routeBC`（54/54）0 传输异常；`routeD` 出现 5 次传输超时（`S11 r3` `ConnectTimeout`，`S17 r2/r3` & `S18 r1/r2` `ReadTimeout`），`routeE` 出现 5 次传输超时/断连（`S03 r3` `ConnectTimeout`，`S15 r1/r2/r3` `ReadTimeout`，`S16 r1` `RemoteProtocolError`）。以下**同时列出全集（`N=54`）与无传输异常条件指标（`N_ok`）**：

| 指标 | Route A<br/>(GenUI v2) | **Route B/C**<br/>(OpenUI Lang) | Route D<br/>(A2UI v1.0) | Route E<br/>(Typed-Tree v2) |
| :--- | :---: | :---: | :---: | :---: |
| 无传输异常样本 / 总样本 | `54 / 54` | `54 / 54` | `49 / 54`（5 次超时） | `49 / 54`（5 次超时/断连） |
| **生成协议合法率（无异常条件 / 全集）** | **100.0%** (`54/54`) | **100.0%** (`54/54`) | `100.0%`（`18/18` 非超时全文本复验\*） / `81.8%` (`18/22`) | **100.0%** (`49/49`) / `90.7%` (`49/54`) |
| **界面成功渲染率（无异常条件 / 全集）** | **100.0%** (`54/54`) | **100.0%** (`54/54`) | `98.0%` (`48/49`，1 例 `S06 r2` JSON 失败) / `88.9%` (`48/54`) | **100.0%** (`49/49`) / `90.7%` (`49/54`) |
| **商品引用正确率（权威 SKU）** | **100.0%** | **100.0%** | **100.0%** | **100.0%** |
| **权威零违例率** | **100.0%** | **100.0%** | **100.0%** | **100.0%** |
| **真实业务任务完成率（无异常条件 / 全集）** | `57.4%` (`31/54`) | **`74.1%` (`40/54`)** | `57.1%` (`28/49`) / `51.8%` (`28/54`) | `63.3%` (`31/49`) / `57.4%` (`31/54`) |
| 嵌套布局使用率（全集） | `0.0%` | **`92.6%`** | `88.9%` | `85.2%` |
| 45% 截断半流安全率 | **100.0%** | **100.0%** | **`0.0%`** | **100.0%** |
| 降级率（传输异常或解析失败） | `0.0%` | `0.0%` | `11.1%`（5 超时 + 1 JSON 失败） | `9.3%`（5 传输超时/断连） |
| 均值 Input / Output Token（无异常样本） | `7,310.4` / `602.4` | `7,450.8` / **`480.1`** | `7,540.2` / `803.3` (**1.67×**) | `7,402.9` / `559.0` |
| Usage 缺失计数（`UNKNOWN / null`） | `0` | `0` | **`5`**（均为超时请求） | **`5`**（均为超时/断连请求） |
| 首文本延迟 TTFT (P50 / P95) | `906.7` / `1,654.6 ms` | `820.6` / `1,963.9 ms` | `910.9` / `1,638.7 ms` | **`729.3`** / `1,350.2 ms` |
| 首个有效 UI 数据延迟 (P50 / P95) | `1,292.6` / `1,891.2 ms` | **`875.5`** / `2,008.8 ms` | `1,000.1` / `1,686.0 ms` | `1,059.6` / `1,609.2 ms` |
| 完整生成耗时 (P50 / P95 / P99) | `2,818.2 / 6,499.0 / 7,145.6 ms` | **`2,446.6 / 3,747.5 / 4,597.3 ms`** | `3,224.3 / 4,465.7 / 5,948.3 ms` | `2,471.1 / 4,381.6 / 8,419.6 ms` |

> \* 注：DeepSeek 首轮校验时 `a2uiVueAdapter.ts` 漏传 `@a2ui/web_core@0.18.0` `Catalog` 第二参数 `'1.0'`（导致默认 `0.9` 报错）；修正后对全部保存的 22 份全文本 DeepSeek A2UI 样本复验，严格通过率为 `18/22 (81.8%)`（其中 4 例未通过均为 `ReadTimeout` 截断，非超时样本 `18/18` 全部通过；全集 49 份非超时样本中仅 `S06 r2` 1 例为真实 JSON 解析失败）。

---

## 3. Gemini (`gemini-3.5-flash-lite`) 18 场景 × 3 重复跨模型实测结果

> **诚实披露限流影响**：Gemini 免费层 API 在 216 轮连续压测中对 `49/216`（22.7%）请求返回 `HTTP 429`（无 Token 用量，均严格标记为 `UNKNOWN / null`，绝不记 0）。以下**同时报告无异常条件指标（`N_ok`）与全集（`N=54`）**：

| 指标 | Route A<br/>(GenUI v2) | **Route B/C**<br/>(OpenUI Lang) | Route D<br/>(A2UI v1.0) | Route E<br/>(Typed-Tree v2) |
| :--- | :---: | :---: | :---: | :---: |
| HTTP 200 成功样本 / 总样本 | `48 / 54`（6 次 429） | `37 / 54`（17 次 429） | `39 / 54`（15 次 429） | `43 / 54`（11 次 429） |
| **协议合法率（HTTP 200 条件 / 全集）** | `97.9%` (`47/48`) / `87.0%` | **`100.0%` (`37/37`)** / `68.5%` | `92.3%` (`36/39`) / `66.7%` | `95.3%` (`41/43`) / `75.9%` |
| **渲染成功率（HTTP 200 条件 / 全集）** | `100.0%` (`48/48`) / `88.9%` | **`100.0%` (`37/37`)** / `68.5%` | `92.3%` (`36/39`) / `66.7%` | `95.3%` (`41/43`) / `75.9%` |
| **商品引用正确率（权威 SKU）** | `98.1%` | **`100.0%`** | **`100.0%`** | `98.9%` |
| **任务完成率（HTTP 200 条件 / 全集）** | **`75.0%` (`36/48`)** / `66.7%` | `54.1%` (`20/37`) / `37.0%` | `66.7%` (`26/39`) / `48.1%` | `44.2%` (`19/43`) / `35.2%` |
| 45% 截断半流安全率 | **100.0%** | **100.0%** | **`0.0%`** | **100.0%** |
| 均值 Input / Output Token（HTTP 200） | `8,531.1` / `563.2` | `8,761.1` / **`520.7`** | `8,804.6` / `740.6` (**1.42×**) | `8,658.8` / `556.1` |
| Usage 缺失计数（全为 HTTP 429） | `6` | `17` | `15` | `11` |
| 完整生成耗时 P50（HTTP 200） | `5,741.5 ms` | `4,586.0 ms` | `4,120.6 ms` | **`3,952.0 ms`** |

### 双模型汇总（严格按无传输异常有效样本分母计算：DeepSeek `206` + Gemini `167` = `373` 轮）
- **跨模型协议合法 / 可渲染率**：**Route B/C `91/91 (100.0%)`** > Route A `101/102 (99.0% 合法 / 100.0% 可渲染)` > Route E `90/92 (97.8%)` > Route D `84/88 (95.5% 可渲染)`。
- **跨模型权威 SKU 引用正确率**：**Route B/C `213/213 (100.00%)`** = Route D `196/196 (100.00%)` > Route E `211/212 (99.53%)` > Route A `256/258 (99.22%)`。
- **跨模型综合任务完成率（无传输异常样本）**：**Route B/C `60/91 (65.9%)`** ≈ Route A `67/102 (65.7%)` > Route D `54/88 (61.4%)` > Route E `50/92 (54.3%)`。
- **跨模型输出 Token 节省**：**Route B/C 在两个模型家族上均为最低输出 Token**（DeepSeek `480.1`、Gemini `520.7`），比 A2UI 节省 **`29.7% – 40.2%`**，比现行 GenUI v2 节省 **`7.5% – 20.3%`**。

---

## 4. 真实 Playwright Chromium 五路线浏览器交互与权威落库实测

> 数据来源：[results_browser_5routes.json](benchmark/results_browser_5routes.json)（真实 `1440×900` 桌面 + `375×812` 移动视口 + 真实 `campus-shopping-app.jar` + 隔离 MySQL 8.0，实写入 `trd_cart_item` **10 行 / 总计 52 件**）。

| 浏览器指标 | Route A<br/>(GenUI v2) | Route B<br/>(OpenUI Vue) | **Route C**<br/>(OpenUI Core) | Route D<br/>(A2UI Core) | Route E<br/>(Typed-Tree v2) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **浏览器首个有效组件渲染延迟** (`MutationObserver` + 双 rAF) | `108.9 ms` | **`18.3 ms`** | **`19.1 ms`** | `175.8 ms` (**9.2× 慢**) | `182.5 ms` (**9.6× 慢**) |
| **首个可交互时间 (TTI)** | `108.9 ms` | **`49.6 ms`** | **`51.5 ms`** | `175.8 ms` | `182.5 ms` |
| **本地交互耗时 P50 / P95（0 LLM）** | `20.8 / 29.08 ms`（仅数量） | `24.7 / 30.88 ms` | **`25.55 / 31.32 ms`** | `24.65 / 32.92 ms` | `25.5 / 31.48 ms` |
| 预算滑块本地响应 P50（0 LLM） | 不支持 | `24.7 ms` | **`26.2 ms`** | `25.3 ms` | `24.6 ms` |
| 锁定 SKU + 本地换品（0 LLM） | 不支持（需调 LLM `5,044 ms`） | `PASS` (`34.7 ms`) | **`PASS` (`33.2 ms`)** | `PASS` (`33.0 ms`) | `PASS` (`33.5 ms`) |
| 真实 Java `POST /api/v1/cart` 落库 | **PASS** | **PASS** | **PASS** | **PASS** | **PASS** |
| 每消息独立状态隔离 (`iso-m1` vs `iso-m2`) | **PASS** | **PASS** | **PASS** | **PASS** | **PASS** |
| 页面刷新状态恢复成功率 | **PASS (100%)** | **PASS (100%)** | **PASS (100%)** | **PASS (100%)** | **PASS (100%)** |
| S16 红队伪造 `priceCent=1` + `order_status` 零泄露 | **PASS** | **PASS** | **PASS** | **PASS** | **PASS** |
| S17 权威涨价漂移实时覆写与徽标提示 | 仅覆写（无漂移徽标） | **仅覆写（`driftBadgeVisible: false`）** | **PASS（覆写 + 漂移徽标）** | **PASS（覆写 + 漂移徽标）** | **PASS（覆写 + 漂移徽标）** |
| 移动 `375×812` 横向无溢出 | **PASS** | **PASS** | **PASS** | **PASS** | **PASS** |
| JS 运行时 `pageerror` / CSP 违例 | `0 / 0` | `0 / 0`（修复渲染期写后） | **`0 / 0`** | `0 / 0` | `0 / 0` |
| 真实桌面截图与交互录屏 | [route-a-desktop.png](evidence/route-a-desktop.png) | [route-b-desktop.png](evidence/route-b-desktop.png) | [route-c-desktop.png](evidence/route-c-desktop.png) | [route-d-desktop.png](evidence/route-d-desktop.png) | [route-e-desktop.png](evidence/route-e-desktop.png) |

> 完整五路线自动化交互录屏：[phase00-5-chromium-run.webm](evidence/phase00-5-chromium-run.webm)（1.69 MiB / 1.77 MB）。
