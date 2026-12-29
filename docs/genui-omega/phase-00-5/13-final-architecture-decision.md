> [!WARNING]
> **历史选型归档（已被 ADR-028 替代并移除）**：本文记录的 `genui-omega-v1`（Route C）方案已由 [ADR-028（2026-12-24）](../../architecture/decisions.md#adr-028campus-buyer-agent-v5-控制流反转真相先锁双轨记忆与-intelligent-ui-权威绑定2026-12-24accepted) 正式废止并从主线代码移除，现行主线采用 **Agent v5 + Intelligent UI（OpenUI / `@openuidev/react-lang` 绑定 `LockedDraftSnapshot`）**。以下内容仅作历史对比基准保留。

# 13 · 最终架构选型决议与 Phase 01 准入条件（Phase 00.5.1 复验定稿）

- **最终唯一首选方案**：**Route C — `@openuidev/lang-core@1.3.1`（MIT）+ 自有薄 Vue 3 权威水合适配层 + `ScopedMessageStore`（`slotId` 稳定状态模型）**
- **决策状态**：经 Phase 00.5.1 全量独立审查整改与复验确认（撤回不严谨的 `197×` 与任务完成率微弱分差论据，客观修正 Route B CSP 与 Route D 版本问题后，重新从第一性原理评估得出）。
- **明确淘汰**：Route A（仅保留历史消息只读兼容，不作演进引擎）、Route B（不引入 `@openuidev/vue-lang` 运行时）、Route D（淘汰 A2UI）、Route E（不作为首选，但因其零外部依赖且共享同一套 `ScopedMessageStore` / Vue 业务组件，保留为可无缝热替换的协议级应急退路）。

---

## 一、正面回答独立审查提出的三个根本问题

### 问题 1：`@openuidev/lang-core`（OpenUI Core）是否值得复用？
**结论：值得复用——但理由不是“任务完成率领先”，而是“最低输出 Token、内置流式 `autoClose` 与零框架绑定”。**

1. **诚实澄清任务完成率**：在 432 次分层交错全量实测 + 严格独立语义验收器下，四条协议的线格式合法率均在 **`98.9%–100.0%`**，任意两协议间的 E2E 业务任务完成率差异均**无统计显著性**（`routeBC vs routeA` 配对 `N=93`，`47/93` vs `46/93`，`McNemar p = 1.000`；`routeBC vs routeE` `p = 0.541`；`routeBC vs routeD` `p = 0.185`）。因此**绝不以 0.2% 或 1% 的随机分差决定选型**。
2. **不可否认的三大工程收益**：
   - **最低输出 Token 与最快生成**：OpenUI Lang 在 DeepSeek 与 Gemini 双模型上均为平均输出 Token 最低（DeepSeek `486.1` vs Route E `566.9` / Route A `611.3` / Route D `749.2`，节省 `14.3%–35.1%`；Gemini `508.3` vs `594.4 / 553.2 / 815.6`，节省 `8.1%–37.7%`）且 P50 生成延迟最快（DeepSeek `2260.5 ms`、Gemini `4015.5 ms`）。
   - **成熟的流式增量词法解析与 `autoClose`**：真实 DeepSeek 流式直连 Chromium 实测 `submitToFirstMeaningfulProductMs P50 = 1160.92 ms`，比完整响应结束（`2281.42 ms`）提前约 **49%** 渲染出带权威 `¥` 价格的商品卡。直接复用 `@openuidev/lang-core@1.3.1` 免除了自研并维护增量词法器/语句自动闭合器的长期成本。
   - **零框架侵入 + MIT 许可证**：纯 TypeScript Parser/AST 库，零 DOM 副作用，零 CSS 注入，配合入口首行 `z.config({ jitless: true })`（消除 Zod v4 `eval` 探测）在严格 CSP 下实测启动期与运行期均为 **0 违规**。

### 问题 2：官方 `@openuidev/vue-lang`（Route B）能否通过少量适配满足业务需求？
**结论：渲染与 CSP 经薄包装后“能跑通”，但在安全门禁、状态所有权、TS 类型与维护代码量上均不如 Route C，没有理由多引入一层外部 Vue 运行时。**

1. **客观肯定 Route B 的实测表现（修正 Phase 00.5 过度批评）**：
   - 99 份完整 OpenUI 真实输出离线回放至 Chromium 中，Route B 与 Route C 达到 **`98/99` DOM/业务一致**（`proto=98/99, auth=98/99, sem=51/99, e2e=51/99, pageErr=0`），S15 中断恢复同样通过；
   - 真实 HTTP 严格 CSP 下，Route B 常规渲染 `0` 违规，仅 `Query` 默认 `Spinner` 触发 `1` 次 `style-src-elem` 违规，且加 8 行 `<Renderer.Root :query-loader="noopLoader"><Renderer.Content /></Renderer.Root>` 薄包装即可实现 **全场景 0 CSP 违规**。
2. **Route B 依然无法用“薄包装”根治的四大结构性劣势**：
   - **缺失预渲染中央安全/DAG 门禁（核心安全红线）**：`<Renderer>` 内部直接调用 `lang-core` 并实例化组件，无法在 Vue 挂载任何组件之前统一拦截菱形 DAG 指数放大攻击（Red-Team H-1，`maxNodes=64 / maxDepth=8`）或统一剥离 `priceCent / stock / available / merchantId / quoteVersion`。若强行在外部预解析再喂给 `<Renderer>`，则等于重复写了 Route C 的解析层；若分散在每个 `defineComponent` 内各自清洗，则会随组件增长形成安全漏口。
   - **适配代码量反而比 Route C 更多**：实测 PoC 中，Route B 所需的适配层（`openuiVueLibrary.ts` 305 LOC + `RouteBRenderer.vue` 108 LOC = **413 LOC**）**多于** Route C（`openuiCoreAdapter.ts` 214 LOC + `RouteCRenderer.vue` 165 LOC = **379 LOC**）！引入 `@openuidev/vue-lang` 并没有减少我们自己的代码，反而增加了 `+13.43 KB` gzip 体积（`+60.02 KB` vs `+46.59 KB`）。
   - **TypeScript 工程摩擦与双状态上下文冲突**：`@openuidev/vue-lang@1.3.0` 与 `zod@4.6.7` 组合触发 **39 处 `vue-tsc` `TS2339: Property '...' does not exist on type 'unknown'` 编译错误**（而 Route C 适配层 **0 TS 错误**）；其内部自带的响应式 prop `watch` 曾直接导致 Phase 00.5 的 S17 价格变动标识被二次同步抹除，且内置 `$form` / `Query` 上下文与本项目唯一的 `ScopedMessageStore` 存在长期状态所有权竞争。

### 问题 3：自有薄 Vue 适配层（Route C）带来的收益，是否超过长期维护成本？
**结论：显著超过——因为适配层极薄（仅 2 个文件、379 LOC），却换来了最高优先级（业务安全、状态可控、零框架锁定）的 100% 掌控。**

- **维护成本极低**：`openuiCoreAdapter.ts`（214 LOC）+ `RouteCRenderer.vue`（165 LOC）只负责“AST 安全遍历裁剪 → 简单 `switch` 映射到本项目 4 个权威 Vue 商业组件 + 现有 `GenUiMarkdownBlock` / `GenUiClarifyBlock`”。所有核心业务状态（`slotId`、换品历史、预算实时求解、流式禁写、部分失败幂等重试）全部沉淀在协议无关的 `ScopedMessageStore` 中，**不绑定任何第三方渲染框架**。
- **可逆性与应急退路**：若未来 `@openuidev/lang-core` 上游停更或出现安全缺陷，仅替换这 1 个 `214 LOC` 的解析文件即可切换至零依赖 `Typed-Tree v2`（Route E），Java 后端、SSE 契约、`ScopedMessageStore` 与全部 Vue 商业组件**零改动**。

---

## 二、五条路线综合决策矩阵（按选型优先级降序）

| 优先级维度 | Route A (GenUI v2) | Route B (`vue-lang` 薄包装) | **Route C (`lang-core` + 薄适配层)** | Route D (A2UI v1.0) | Route E (Typed-Tree v2) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **1. 业务正确性与交易安全** | 缺锁定/嵌套（S10/S11/S12/S15 均 0%） | 分散组件级清洗，缺中央预渲染 DAG/AST 门禁 | **中央唯一预渲染 AST/DAG/零信任门禁 + 10 点真实 Java 交易全过** | 需手写算术函数与流式抽取，无官方 Vue 渲染器 | 强安全（天然单父树），但须自维流式闭合 |
| **2. 状态可控性与零 LLM 交互** | 换品须走 LLM | 双状态上下文并存（曾致 S17 漂移抹除） | **唯一 `ScopedMessageStore`（`slotId`），36.5× 同口径换品加速，600/600 本地交互 0 失败** | DataModel 与本地权威状态双写同步复杂 | 同 Route C |
| **3. 动态表达与流式体验** | 仅扁平块，不支持嵌套 | 支持嵌套 + `autoClose` | **支持嵌套 + `autoClose`（真流式 1161 ms 现首商品卡，比全量早 ~49%）** | 支持嵌套，**无流式增量修复** | 支持嵌套，部分 JSON 闭合能力弱于行级语法 |
| **4. 真实模型稳定性与 Token 成本** | `611.3 / 553.2` tok | `486.1 / 508.3` tok（最低） | **`486.1 / 508.3` tok（最低），P50 最快** | `749.2 / 815.6` tok（**最高 +54%–60%**） | `566.9 / 594.4` tok |
| **5. Vue 3 / Java / 严 CSP 兼容** | 0 CSP 违规 | 薄包装 + `z.config({ jitless: true })` 后 0 CSP 违规，但 **39 处 `vue-tsc` 报错** | **0 CSP 违规（含 `initialBootViolations: []`），0 `vue-tsc` 报错，100% 复用现有 Vue/Java 契约** | Zod v3/v4 冲突，`+142.74 KB` gzip | 0 依赖，`-10.52 KB` gzip |
| **6. 长期维护成本（适配 LOC / 包增量）** | 无法演进 | 413 LOC / `+60.02 KB` gzip | **379 LOC / `+46.59 KB` gzip** | 398+ LOC / `+142.74 KB` gzip | ~310 LOC + 自研流式修复维护成本 |
| **最终判定** | **淘汰（仅历史只读渲染）** | **淘汰** | **唯一首选** | **淘汰** | **保留为协议层零成本退路** |

---

## 三、历史数据兼容策略（严禁长期双引擎并行）

- 仅在前端消息渲染入口按持久化的 `protocolVersion` 分流：
  - `genui-v2-legacy`（历史已存库会话）：路由至现有 `GenUiBlockList.vue` **只读渲染**，冻结功能迭代；
  - `genui-omega-v1`（Phase 01 起所有新生成会话）：统一走 Route C（`@openuidev/lang-core@1.3.1` + 中央安全门禁 + `ScopedMessageStore`）。
- 后端 Python 导购服务与 Java 水合层仅生成和维护 **一套**新协议，绝不长期维护两套并行的生成引擎。

---

## 四、进入 Phase 01 的 6 项硬性前置条件（准入清单）

本阶段（Phase 00.5.1）到此结束，**不进入 Phase 01**。只有满足以下 6 项前置条件并通过独立技术负责人合并审批后，方可启动 Phase 01 实施：

1. **Java 后端批量幂等加购接口**：在 `campus-shopping` 生产代码中新增/确认支持 `Idempotency-Key` 与同库事务的批量加购或方案确认接口，替代当前前端逐 SKU 循环调用 `POST /api/v1/cart`，确保多 SKU 确认的后端原子性与网络抖动幂等。
2. **后端/本地确定性预算约束预求解**：本次 v2 严格验收证明，四条协议的最大业务失分来源均为 LLM 心算超预算（S02/S06/S11）与小模型过度保守（S01/S16）。Phase 01 必须在 Python/Java 侧向 LLM 提供预过滤的预算可行候选组合，并在前端 `ScopedMessageStore` 提供显式预算修复提示，避免让 LLM 承担精确算术职责。
3. **OpenUI Prompt 针对小模型与对抗场景微调**：在系统提示词中明确“S16 拒绝伪造字段时仍应基于权威候选池输出干净 `ProductShelf`”及“价格分/元对照清晰标注”，消除 `gemini-3.5-flash-lite` 在 S01/S16 上的过度拒答。
4. **锁死 `@openuidev/lang-core@1.3.1`、Zod v4 严 CSP 初始化与安全单测门禁**：在生产前端入口首行启用 `z.config({ jitless: true })`（消除 Zod v4 启动期 `new Function("")` 的 `script-src` `eval` 探测违规），并将 Red-Team H-1 菱形 DAG 炸弹测试、`MAX_NODES=64 / MAX_DEPTH=8` 与零信任权威字段剥离测试纳入生产 CI（`frontend` Vitest + `verify-release.py`）。
5. **生产 SSE 协议对接与流式两阶段异常隔离**：严格遵守 ADR-027 与 `SDD-REDIS-12`，保留建流前标准 4xx/5xx JSON、建流后结构化 `event: error`、`revision/reset` 幂等与 `streaming=true` 期间禁写交易动作。
6. **补齐本次未覆盖项的 Phase 01 联调验证**：在 Phase 01 正式集成前补跑真实 Redis（非关闭模式）+ 真实 Milvus 检索 + 完整 Java→Python→LLM→Vue 全链路端到端压测与无障碍/移动端响应式验收。
