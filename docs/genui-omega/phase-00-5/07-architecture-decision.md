# 07 · 唯一首选架构决策报告（ADR-GENUI-OMEGA-005）

> **决策日期**：2026-12-21  
> **决策状态**：**Proposed（等待独立技术负责人基于 PR 源码、实测数据与复审结论批准）**  
> **评审团构成**：4 个不同模型无头 `agy` CLI 独立源码审计（`gemini-helium-high`、`gemini-4-neon-high`、`gemini-4-hydrogen-high`、`gemini-4-carbon-medium`）+ 432 轮真实双模型流式实测（DeepSeek + Gemini）+ 5 路线真实 Playwright Chromium + 真实 Java/MySQL 落库实证 + 独立只读复审纠偏（`Gemini Neon (High)`）。

---

## 1. 唯一首选方案

### **采用 Route C：`@openuidev/lang-core@1.3.1`（MIT）作为流式 DSL 解析内核 + 本项目自控的中央零信任权威水合闸门与 Vue 3.5 薄适配层**

> **核心理念（精准符合第 7 节选型原则）**：
> - **复用开源最难且已验证成熟的部分**：直接复用 `@openuidev/lang-core@1.3.1`（MIT）的纯 AST Pratt 解析器、流式增量 `createStreamingParser` + `autoClose` 自动闭合与 `mergeStatements` 局部合并能力——**无需从零自研流式增量 DSL 编译器**；
> - **绝不引入黑盒前端框架运行时**：**不引入** `@openuidev/vue-lang` 的 `<Renderer>`、`QueryManager`、`parts.ts` 内联 `<style>` 与组件级分散绑定，而是由本项目用 **~369 行可审计的 Vue 3.5 薄适配层**掌控全链路安全闸门、零信任权威水合、每消息独立 `ScopedMessageStore` 与 7 套既有前端皮肤复用。

---

## 2. 按第 7 节七维优先级逐项加权裁决

| 优先级 | 评审维度 | Route A<br/>(GenUI v2) | Route B<br/>(OpenUI Vue) | **Route C (首选)**<br/>(OpenUI Core + 薄适配) | Route D<br/>(A2UI Web Core) | Route E<br/>(Typed-Tree v2) |
| :-: | :--- | :---: | :---: | :---: | :---: | :---: |
| **1** | **业务正确性与交易安全** | 5.0 / 5 | 2.5 / 5（分散水合+S17 漂移徽标漏显+DAG+CSP 隐患） | **5.0 / 5**（中央唯一零信任闸门+8ms 截断菱形 DAG+S17 漂移徽标 PASS+严格 CSP+双模型 SKU 引用 `213/213 = 100%`） | 3.5 / 5（需拦截 `dataModel`+剥离 `unsafeHTML`） | 5.0 / 5 |
| **2** | **实际任务完成率**（无传输异常样本） | 4.3 / 5（合集 `65.7%`，DeepSeek `57.4%`） | 4.6 / 5 | **4.8 / 5**（合集 **`65.9%` 第一**，DeepSeek **`74.1%` 断层第一**；失败主因均为无求解器纯预算算术） | 3.9 / 5（合集 `61.4%`，DeepSeek `57.1%`） | 3.5 / 5（合集 `54.3%`，DeepSeek `63.3%` / Gemini `44.2%`） |
| **3** | **交互能力与动态表达力** | 2.0 / 5（0% 嵌套，换款 5s 调 LLM） | 4.7 / 5 | **5.0 / 5**（92.6% 嵌套、**19.1 ms** 渐进首绘、**25.55 ms** 0-LLM 预算/锁定/换品、每消息隔离） | 3.2 / 5（无内置算术、0% 半流安全、175.8 ms 首绘） | 3.8 / 5（无渐进半流、182.5 ms 首绘） |
| **4** | **真实模型生成稳定性**（无传输异常样本） | 4.8 / 5（`101/102 = 99.0%`） | 5.0 / 5 | **5.0 / 5**（DeepSeek `54/54` + Gemini `37/37` = **`91/91 = 100.0%` 零解析错误**） | 3.8 / 5（`84/88 = 95.5%` 可渲染，4 例解析失败） | 4.6 / 5（`90/92 = 97.8%`，DeepSeek 49/49、Gemini 2 例早停截断） |
| **5** | **Vue 3.5 与 Java DDD 兼容性** | 5.0 / 5 | 3.0 / 5（迫使业务 SFC 耦合 OpenUI 壳） | **4.6 / 5**（零侵入复用 6 个现有业务 SFC + 7 皮肤；仅需后端轻校验 `skuId`/禁用组件 + `blocks_json v:2`） | 2.0 / 5（无官方 Vue，需自建 2.2k–3.7k LOC 渲染器） | 4.9 / 5 |
| **6** | **运行性能与 Token 成本** | 3.8 / 5（602 tok，0 KB） | 4.2 / 5（480 tok，+59.43 KB） | **4.7 / 5**（双模型**最低输出 Token 480.1/520.7**、最快 DeepSeek P50 `2,446.6 ms`、仅 `/guide` 懒加载 `+46.34 KB gzip`） | 1.8 / 5（803 tok，**+142.55 KB gzip**） | 4.4 / 5（559 tok，`-10.70 KB`） |
| **7** | **长期维护成本** | 4.5 / 5 | 3.2 / 5（强绑定上游 Vue 壳演进） | **4.5 / 5**（复用上游 MIT 解析内核，自维护仅 ~369 LOC 薄适配层，彻底避免自研流式编译器与 `GenUI-X` 17.6k LOC 悲剧） | 1.8 / 5（高适配税 + 6 重依赖） | 3.8 / 5（若补渐进流式需自研 JSON 自动闭合器） |

### 为什么实测结果推翻了部分预审假设（诚实记录反沉没成本过程）
- 在实测前，Panelist 3 与 Panelist 4 曾担忧 OpenUI Lang 位置参数会在中文模型上发生高比例列偏移（column-shift），因而预排序偏向零依赖 Route E。
- **真实 432 轮双模型 + 5 路线 Chromium 实证直接推翻了该担忧**：在同等 1 例标准语法提示词下，OpenUI Lang 在 DeepSeek（`54/54`）与 Gemini（`37/37`）无传输异常样本上均实现 **100.0% 协议合法率、0 例列错位、双模型最低输出 Token、双模型合并与 DeepSeek 最高任务完成率（`65.9%` / `74.1%`）以及比 Route E 快 9.6 倍的真实浏览器渐进首绘（`19.1 ms` vs `182.5 ms`）**。遵循**实证高于主观预判**与第 7 节**优先复用成熟开源核心 + 薄适配层**原则，最终唯一首选确定为 **Route C**。

---

## 3. 其余四条路线明确淘汰原因

1. **淘汰 Route A（现行 GenUI v2 原地小修）**：
   - 无法突破 1D 扁平块数组（`0%` 嵌套布局）与整块闭合渲染（`108.9 ms` + 现网 `liveBlockPacer` `+2.9s` TTI）的结构上限；无法以统一声明式模型支撑多商品动态布局、历史消息独立试算与跨组件局部状态联动。
2. **淘汰 Route B（直接使用 `@openuidev/vue-lang@1.3.0` 全量运行时）**：
   - 被 Route C 全面支配（Pareto Dominated）：默认 `parts.ts:6-13` 动态注入 `<style>` 违背 `style-src 'self'` 严格 CSP；缺少中央前置零信任闸门，把权威核价与安全清洗分散到每个组件包装层极易遗漏（实测中首轮触发 Vue 递归更新异常，终轮 S17 权威涨价漂移徽标 `driftBadgeVisible: false` 漏显）；无法在解析与渲染之间集中拦截 21 行菱形 DAG 炸弹；多花 `+13.09 KB gzip` 体积却把业务组件强耦合到上游私有 `ComponentRenderProps`/`QueryManager` 生命周期。
3. **淘汰 Route D（Google A2UI `@a2ui/web_core@0.18.0`）**：
   - 存在 5 项实证硬伤：① 官方无 Vue 3 渲染器（生产适配实估 2,200–3,700 LOC）；② Basic Catalog 与表达式引擎**零内置算术运算符**；③ Bundle 膨胀 **`+142.55 KB gzip`（+600.98 KB raw）** 并引入 Lit / Preact Signals / Zod-to-JSON-Schema 等 6 个重依赖；④ 输出 Token 膨胀 **1.42×–1.67×** 推高长生成延迟与超时/损坏风险；⑤ 客户端无残缺流修复（半流安全率 `0.0%`、首绘 `175.8 ms` 落后 Route C **9.2×**）。
4. **淘汰 Route E（完全自研零依赖 Typed-Tree v2）**：
   - 虽具备零新增 npm 依赖与 DeepSeek 非超时 `49/49` 合法率，但实测暴露两项决定性差距：① 在两个真实模型上的无传输异常任务完成率（DeepSeek `63.3%`、Gemini `44.2%`、合并 **`54.3%`**）均显著落后于 Route C（DeepSeek `74.1%`、Gemini `54.1%`、合并 **`65.9%`**），且输出 Token 更高；② 单块 JSON 无法在流中渐进首绘（**`182.5 ms`** vs Route C **`19.1 ms`**，慢 **9.6 倍**）；若要自研流式增量 JSON 自动闭合与局部合并引擎，将直接违背第 7 节“不重复造轮子、优先复用成熟开源内核”的原则。

---

## 4. Route C 落地必须同时落实的 5 项硬性安全与工程约束

1. **服务端零信任轻校验与权威映射落库**：因 OpenUI 官方无 Python/Java 解析器，Python `engine.py` 与 Java `GenUiBlockHydrator` 在放行流与写入 `ai_message.blocks_json`（`"v": 2`）前，必须执行两项轻量确定性约束：① 行式剥离禁用组件（如 `order_status`）与可疑敏感键；② 将本轮 Java/MySQL 权威求解出的 `verifiedCandidatePool`（权威价格、库存、门店、`quoteVersion`、`proposalId`）与 `dsl` 一同封装落库，前端**永远只从 Java 下发的 `verifiedCandidatePool` 渲染商业事实**。
2. **强制中央安全闸门不可绕过**：生产前端仅允许通过唯一 `parseAndSanitizeOpenUiCore()` 调用 `@openuidev/lang-core`，强制 `MAX_INPUT=32KB`、`MAX_DEPTH=8`、`MAX_NODES=64`（阻断菱形 DAG 炸弹）、`ALLOWED_TREE_COMPONENTS` 组件白名单、递归剥离 `FORBIDDEN_COMMERCE_KEYS` 与 `__proto__/constructor/prototype`、以及 `ALLOWED_ACTION_TYPES` + `isAllowedUrl`（仅放行 `https:/http:/相对路径`）。
3. **强制封堵 `postinstall` 遥测**：在仓库 `.npmrc`（或 CI 构建脚本环境变量）统一强制 `OPENUI_TELEMETRY_DISABLED=1` 与 `DO_NOT_TRACK=1`，并在 `scripts/build-ui-bundle.py --check` 中验证无遥测运行时代码进入前端产物。
4. **路由级懒加载隔离**：将 `@openuidev/lang-core` + `zod`（`+46.34 KB gzip`）严格拆包至 `/guide` 异步 chunk，保证首页、商品列表、购物车、结算页与商户后台零额外字节增量。
5. **严守单引擎收口，杜绝双引擎长期并行**：Phase 01 仅保留 `blocks_json v:1` 的**只读历史回放兼容**，新生成轮次经灰度切换后统一切入 Route C，彻底下线旧 `:::ui[...]` 生成路径，避免重蹈 `GenUI-X` 双引擎并存覆辙。

---

## 5. 缺失证据与最小补充实验清单（诚实披露）

1. **Gemini 无限流与 DeepSeek 零超时满样本对照**：本轮 Gemini `gemini-3.5-flash-lite` 有 `49/216`（22.7%）请求受免费 API RPM 限流返回 HTTP 429，DeepSeek `routeD`/`routeE` 各有 `5/54` 公网传输超时/断连；已全部通过无传输异常有效样本分母（`373` 轮）独立核对并完整保留全部失败记录。若后续接入高配额 API，最小补充实验仅需以 `--concurrency 1` 重跑 `run_phase00_5_llm_benchmark.py` 即可补齐满样本。
2. **Route C + 现网 `symbolic_verifier.py` 端到端联合收益**：本轮 18×3 基准为隔离公平对比协议本身，直连模型未叠加 Python 神经符号求解器（导致四路线共同出现纯预算算术超支）；Phase 01 首周进入生产接入时，以 Phase 00.1 的 36 任务语义基线重跑 Route C + `symbolic_verifier.py`，即可实证联合任务完成率。
3. **实验目录严格 TypeScript 类型收口**：独立复审发现 `experiments/genui-engine-eval/` 下 `vue-tsc` 因 `@a2ui/web_core` 内置 Zod 类型差异与 PoC 临时 `any` 签名存在类型报错（不影响 Vite 打包与 7/7 单测，也不影响生产 `frontend/` 零错误 `typecheck`）；Phase 01a 正式迁入 `frontend/src/`（且淘汰 `@a2ui/web_core` 与 `@openuidev/vue-lang`）时，仅需将 Route C 约 369 行薄适配层补全严格 TypeScript 类型并通过 `npm run typecheck --prefix frontend` 门禁。
4. **多实例单 Redis + Milvus Standalone 压测**：本阶段聚焦生成式 UI 引擎选型，本地仍使用 `redisEnabled=false` + `VECTOR_BACKEND=exact`；Redis 共享态由 CI 覆盖，Milvus 规模压测留待专项性能压测窗口。
