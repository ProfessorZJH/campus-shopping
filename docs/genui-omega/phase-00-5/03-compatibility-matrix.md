# 03 · 五路线 15 项核心能力、依赖与架构兼容性矩阵

> **对比范围**：Route A（现行 GenUI v2）、Route B（`@openuidev/vue-lang@1.3.0` 官方 Vue 运行时）、Route C（`@openuidev/lang-core@1.3.1` + 中央零信任薄适配层）、Route D（`@a2ui/web_core@0.18.0` + 自研 Vue 3 适配）、以及独立审计中提出的候选第 5 路线 **Route E（零新增依赖 Typed-Tree `v:2` + Plain-Map 局部运行时）**。  
> **实测体积口径**：均在 `experiments/genui-engine-eval/` 下基于同一套 `Vite 6.4.6 + Vue 3.5.45` 工具链执行 `npm run build:bundles`（`vue` 设为 `external`），测得纯增量 JS 体积。

---

## 1. 十五项重点能力对比矩阵（源码 + PoC + 实测）

| # | 重点验证能力 | Route A<br/>(GenUI v2) | Route B<br/>(OpenUI Vue) | Route C<br/>(OpenUI Core + 薄适配) | Route D<br/>(A2UI Web Core) | Route E<br/>(Typed-Tree v2) |
| :-: | :--- | :---: | :---: | :---: | :---: | :---: |
| 1 | **真正动态界面结构组合** | 差（仅 5 块线性穿插） | **强**（任意声明式组合） | **强**（任意声明式组合） | **强**（扁平邻接表组合） | **强**（单父树 JSON 组合） |
| 2 | **嵌套布局** | **不支持**（1D 数组） | **支持**（`Stack/Grid/Section`） | **支持**（实测深度<=8） | **支持**（ID 引用嵌套） | **支持**（实测深度<=8） |
| 3 | **跨组件状态共享** | 弱（`Guide.vue` 硬编码） | **强**（内置 `$state` + Store） | **强**（中央 `ScopedMessageStore`） | 中（JSON Pointer + 信号桥接） | **强**（中央 `ScopedMessageStore`） |
| 4 | **局部更新** | 不支持（整块水合/reset） | 支持（`mergeStatements` + `$state`） | 支持（`mergeStatements` + 局部 ref） | 支持（`updateDataModel` 路径更新） | 支持（局部 ref；流式仍整树闭合） |
| 5 | **流式增量渲染** | 文本渐进 / UI 整块（`108.9 ms`） | **极强**（`autoClose`，**`18.3 ms`**） | **极强**（`autoClose`，**`19.1 ms`**） | 弱（客户端无解析器，`175.8 ms`） | 弱（单 JSON 需闭合，`182.5 ms`） |
| 6 | **未完成结构安全展示** | **强**（`GenUiSkeletonBlock`） | **强**（`autoClose` 半结构安全渲染） | **强**（`autoClose` + 中央校验） | **差**（半流安全率 `0.0%`，只能干等） | 中（导语先行 + 树骨架） |
| 7 | **复用已有 Vue 业务组件** | 原生复用 | 需 `ComponentRenderProps` 包装 | **原生薄映射复用**（零侵入现有 SFC） | 需重度重写信号/双向绑定壳 | **原生薄映射复用**（零侵入现有 SFC） |
| 8 | **错误协议与异常输出处理** | **强**（丢弃+确定性兜底） | 中（渲染期错误边界；缺中央 DoS 门） | **强**（中央门控过滤+安全兜底） | 中（`processMessagesWithErrors`，无残缺 JSON 修复） | **强**（JSON 容错+节点白名单丢弃） |
| 9 | **业务动作白名单** | 硬编码 `@emit` | 需在 `onAction` 手动白名单 + 补 `@OpenUrl` 校验 | **中央唯一 `ALLOWED_ACTION_TYPES` + URL 白名单** | 需宿主封装 `onAction` 拦截 | **中央唯一 `ALLOWED_ACTION_TYPES` + URL 白名单** |
| 10 | **消息恢复与历史兼容** | **强**（`blocks_json v:1`） | 需自建 DSL/状态快照持久化 | 可平滑兼容 `blocks_json v:2`（存 DSL 或水合树）+ 局部状态恢复 | 需拆分存储 `components` + `dataModel` 快照 | **原生兼容 `blocks_json v:2`（v:1 零成本兼容）** |
| 11 | **不同消息状态隔离** | 仅最新消息可交互 | 需强制 `:key="messageId"`（实测通过） | **原生每消息独立 `ScopedMessageStore`（实测通过）** | 需多 `SurfaceModel` 生命周期管理（内存偏高） | **原生每消息独立 `ScopedMessageStore`（实测通过）** |
| 12 | **零 LLM 确定性交互（数量/合计/预算/锁定换款）** | 部分（仅数量/加购；换款 `5,044 ms`） | **支持**（实测 P50 **`24.7 ms`**，0 LLM） | **支持**（实测 P50 **`25.55 ms`**，0 LLM） | **需自研全部算术函数**（Basic Catalog 零加减乘除；实测 P50 `24.65 ms`） | **支持**（实测 P50 **`25.5 ms`**，0 LLM） |
| 13 | **现有 SSE 生命周期兼容** | **100% 原生** | 需适配 `revision`/`reset` 桥接 | **平滑复用现有 `block_delta`/`reset` 通道** | 需新增 A2UI JSONL 分帧协议 | **100% 复用现有 `block_*`/`reset` 通道** |
| 14 | **保留订单/购物车/提案接口** | **100% 保留** | 100% 保留（严禁开放 LLM `Mutation` 直调） | **100% 保留（实测直连真实 `POST /api/v1/cart` 落库）** | 100% 保留 | **100% 保留** |
| 15 | **代码执行与安全风险** | **极低**（严格 CSP 通过） | **高隐患**（`parts.ts` `<style>` 违背 `style-src 'self'`、21 行菱形 DAG 炸弹、组件内分散水合易遗漏、postinstall 遥测） | **可控（需封堵）**（中央门控已阻断菱形 DAG/原型键/URL 注入；仍须处理 `postinstall` 遥测与服务端水合策略） | **中高隐患**（`universal` 含 `unsafeHTML`、`sanitizeMediaUrl` 放行 `data:image/svg+xml`） | **极低**（无 `eval`/无共享 ID 菱形 DAG/零新增依赖/严格 CSP） |

---

## 2. 依赖版本、许可证、打包体积与维护成本实测对照

| 指标 | Route A (GenUI v2) | Route B (OpenUI Vue) | Route C (OpenUI Core) | Route D (A2UI Web Core) | Route E (Typed-Tree v2) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **新增直接运行时 npm 依赖** | `0` | `3` (`@openuidev/vue-lang@1.3.0`, `@openuidev/lang-core@1.3.1`, `zod@4.6.7`) | `2` (`@openuidev/lang-core@1.3.1`, `zod@4.6.7`) | `2+6` (`@a2ui/web_core@0.18.0` 及其强依赖 `lit`/`@lit/context`/`@preact/signals-core`/`zod`/`zod-to-json-schema`/`validate-color`) | **`0`** |
| **开源许可证** | 仓库自有 | MIT + MIT + MIT | MIT + MIT | Apache-2.0 + BSD-3/MIT | 仓库自有 |
| **安装期遥测风险** | 无 | **有**（`postinstall.cjs` 默认上报 PostHog） | **有**（`postinstall.cjs` 默认上报 PostHog） | 无 | 无 |
| **实测生产 JS Raw 体积** | `181.05 KB` | `399.12 KB` | `351.24 KB` | `782.03 KB` | **`125.02 KB`** |
| **实测生产 JS Gzip 体积** | `43.00 KB` | `102.42 KB` | `89.34 KB` | `185.54 KB` | **`32.30 KB`** |
| **相对 Route A Gzip 增量** | `0.00 KB` | **`+59.43 KB`** | **`+46.34 KB`** | **`+142.55 KB`** | **`-10.70 KB`**（叠加现有 6 块约 `+4.5 KB`） |
| **PoC 路线专属源码 LOC / 模块数** | `407 LOC` / 2 文件 | `377 LOC` / 2 文件 | `369 LOC` / 2 文件 | `472 LOC` / 2 文件（全功能生产适配估 2.2k–3.7k LOC） | `420 LOC` / 2 文件 |
| **后端 DDD 七模块侵入度** | 零侵入 | 高（无 Python/Java 解析器，无法服务端落库前清洗） | 中（需服务端轻解析或双段校验 `skuIds` + 前端中央水合） | 高（需新增 A2UI SSE 帧与 `dataModel` 覆写器） | **极低**（原地升级 `genui_stream.py` + `GenUiBlockHydrator.java` + `blocks_json v:2`） |
| **严格 CSP (`style-src 'self'`)** | **PASS** | **需覆写 `queryLoader`**（默认 `parts.ts` 注入 `<style>`） | **PASS** | **PASS（必须弃用 `universal`）** | **PASS** |

---

## 3. 零信任后端权威集成摩擦分析

在 `campus-shopping` 中，**“大模型不得直接决定价格、库存、商户资格、订单状态与交易结果”**是一票否决安全红线：
- **Route B（`@openuidev/vue-lang`）的核心摩擦**：官方 `<Renderer>` 直接实例化组件并执行表达式，缺乏一个官方的“AST 水合中间件”钩子。我们在 PoC 中实测发现，必须在每个业务组件包装层内手写 `stripUntrustedFields` + `watch` 同步权威商品池，一旦漏写一个组件（或开放 LLM `Query()`/`Mutation()`），伪造价格就会直出到 DOM；首轮浏览器实测中还因渲染函数内同步触发权威写入导致 `<RouteBRenderer>` 报 2 次 Vue 递归更新异常。
- **Route C（`@openuidev/lang-core` + 薄适配层）的优势**：在 `createStreamingParser` 输出 `ElementNode` 与 Vue 渲染之间插入**唯一中央闸门 `parseAndSanitizeOpenUiCore()`**，一次性完成字节上限、树深度（`<=8`）、展开节点上限（`<=64`，彻底免疫 21 行菱形 DAG 炸弹）、原型键剥离、禁止商业字段剥离与 SKU 权威引用提取。但仍存在一项硬约束：**OpenUI 官方无 Python/Java 解析器**，因此在进入 Java `ConversationTurnCaseImpl` 持久化 `ai_message.blocks_json` 前，后端需要极轻量的行式 `skuId`/组件名预校验（或将解析收敛至规范化子集），避免未清洗原始文本落库。
- **Route D（`@a2ui/web_core`）的摩擦**：虽然 `web_core` 自身拓扑与原型安全极强，但必须拦截 `updateDataModel` 递归剥离价格/库存并覆写真实数据，同时自建客户端流式分片器、全套自定义算术函数与数千行 Vue 3 渲染层，性价比最低。
- **Route E（零依赖 Typed-Tree v2）的摩擦**：在后端契合度、零依赖与零信任水合上最为顺滑，但实测暴露出**两项实打实的体验与稳定性短板**——① 单块深层嵌套 JSON 必须等整块闭合才能渲染，真实 Chromium 首绘延迟（`182.5 ms`）慢于 Route C（`19.1 ms`）近 **9.6 倍**；② 合并双模型无传输异常样本的任务完成率（`54.3%`，DeepSeek `63.3%` / Gemini `44.2%`）显著落后于 Route C（`65.9%`，DeepSeek `74.1%` / Gemini `54.1%`），且在 Gemini 上出现 2 例半截断短回复失效（`97.8%` vs Route C `100.0%`）。
