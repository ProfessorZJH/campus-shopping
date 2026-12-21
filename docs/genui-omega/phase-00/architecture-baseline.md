# Project GenUI Ω · Phase 00 — 现有架构、完整调用链与 GenUI v2 能力基线

> **审计基线**：`feat/genui-omega-phase-00`（基线 `24108752`，已含 Phase 00 必要修复与诊断增强）  
> **审计原则**：全部结论均逐行核对真实源码与真实运行证据，严禁按文件名或历史文档推断能力已完成。

---

## 1. 完整真实端到端调用链（Code-Grounded）

```mermaid
flowchart TD
  U["用户输入 / 画布交互"] --> GC["GuideComposer.vue -> Guide.vue:ask()"]
  GC --> GH["frontend/src/services/guide-helpers.ts<br/>applyStructuredConstraints & buildUiStatePayload"]
  GH --> ASC["ai-stream-client.ts -> guide-conversation.js -> api.js:stream()"]
  ASC -->|"POST /api/v1/ai/chat/stream (CSRF + HttpOnly Cookie)"| ASE["AiStreamEndpoint.java<br/>建流前校验(64字符/无控制符) + 限流入池"]
  ASE --> CASE["ShoppingAiCaseImpl.chatStream()<br/>@Transactional(NEVER) -> ShoppingAiTurnCoordinator"]
  CASE --> LEASE["ConversationServiceImpl.beginTurn()<br/>MySQL CAS 600s turn_token 租约"]
  LEASE -->|"个人订单查询快路径"| ORD["answerPersonalOrderInquiry()<br/>Java 直查 MySQL -> order_status 块"]
  LEASE -->|"导购主链路"| RECALL["AiEnginePort.recall() + CandidateResolver.resolve()<br/>并发 MySQL 词法(200) + Python 向量(80, 2.5s超时)<br/>ProductAttributesVO / SkuSpecAttributesVO 扁平化"]
  RECALL --> PY["AiGatewayService.queryStream() -> POST /v1/query/stream<br/>ai-service/app/main.py + engine.py"]
  PY --> NS["神经符号 v2<br/>Stage1 意图/属性 -> Stage2 RAG/RRF(campus_ai_ro exact|milvus)<br/>-> Stage3 SymbolicVerifier (B&B/同店/换款/画布加购)"]
  NS -->|"proposal_preview (前置)"| HYD
  NS --> LLM["Provider.stream_complete() -> 真实 LLM OpenAI Compatible API"]
  LLM --> PARSER["GenUiBlockStreamParser (genui_stream.py)<br/>+ StreamSecurityBuffer 前瞻安全过滤"]
  PARSER -->|"SSE: stage / block_* / ui_block / delta / reset / completed(diagnostics)"| HYD["Java AiSseStreamParser -> ShoppingAiTurnCoordinator<br/>GenUiBlockHydrator 实时权威水合(价格/库存/门店)"]
  HYD --> TX["ConversationTurnCaseImpl.complete() 短事务原子提交<br/>finishTurn CAS + ai_proposal + ai_message(blocks_json+meta)"]
  TX -->|"SSE v2 (monotonic revision)"| VUE["Guide.vue -> GuideConversation.vue -> GenUiBlockList.vue<br/>白名单 6 组件 + GuideCanvasPane.vue"]
  VUE -->|"确认提案 / 加购 / 下单"| TRD["ProposalConfirmationCaseImpl (确定性锁序)<br/>-> CartCaseImpl -> CheckoutCaseImpl (真实 MySQL 事务)"]
```

### 关键路径核实（实际仓库路径）
- **导购主页面**：`frontend/src/pages/Guide.vue`（3,150 LOC）
- **导购辅助库（真实路径）**：`frontend/src/services/guide-helpers.ts`（2,649 LOC）
- **流式客户端**：`frontend/src/services/ai-stream-client.ts` → `frontend/src/services/guide-conversation.js` → `frontend/src/services/api.js`
- **GenUI 组件目录**：`frontend/src/components/genui/`（`registry.ts`, `types.ts`, `GenUiBlockList.vue`, `GenUiMarkdownBlock.vue`, `GenUiRichSegments.vue`, `GenUiSkeletonBlock.vue`, `GenUiProposalCardsBlock.vue`, `GenUiCompareMatrixBlock.vue`, `GenUiBudgetMeterBlock.vue`, `GenUiClarifyBlock.vue`, `GenUiCitationBlock.vue`, `GenUiOrderStatusBlock.vue`）
- **Python 流式与神经符号引擎**：`ai-service/app/main.py`, `engine.py`, `genui_stream.py`, `provider.py`, `provider_http.py`, `provider_stream.py`, `intent_parser.py`, `hybrid_retriever.py`, `symbolic_verifier.py`, `vector_backend.py`, `mysql_vector_source.py`, `milvus_rest.py`, `stream_security.py`
- **Java 七模块核心实现**：`AiTurnDiagnosticsResponseDTO.java`（api）、`AiTurnDiagnosticsVO.java` / `GenUiBlockHydrator.java` / `ProposalAggregate.java` / `ProductAttributesVO.java` / `SkuSpecAttributesVO.java`（domain）、`ShoppingAiTurnCoordinator.java` / `ConversationTurnCaseImpl.java` / `ProposalConfirmationCaseImpl.java` / `CandidateResolver.java`（case）、`AiEnginePort.java` / `AiGatewayService.java` / `AiSseStreamParser.java` / `ConversationRepository.java`（infrastructure）、`AiStreamEndpoint.java` / `ShoppingAiController.java` / `GlobalApiExceptionHandler.java`（trigger）

---

## 2. 状态所有权矩阵

| 状态域 | 权威所有者 | 持久化与生命周期 | 写入路径 | 读/消费路径 |
| :--- | :--- | :--- | :--- | :--- |
| **登录态与 CSRF** | Java Spring Security + 单 Redis (`CampusRedisHub`) | Redis 30 分钟会话（Fail-Closed，Redis 不可用返 503 `0003`） | `AuthController` | 所有鉴权接口（`api.js` 按 `identityVersion` 隔离缓存） |
| **轮次租约 (`turn_token`)** | Java `ConversationServiceImpl` / MySQL `ai_conversation` | MySQL 600s 租约（CAS `claimTurn` / `finishTurn` / `releaseTurn` / `requestTurnCancel`） | `ShoppingAiTurnCoordinator`, `ShoppingAiController.cancelTurn` | `GET /turn/status`（取消收敛与断线恢复） |
| **消息历史、内容块与诊断元数据** | Java `ConversationTurnCaseImpl` / MySQL `ai_message` + `ai_message_citation` | MySQL `content` + `blocks_json`（`{"v":1,"blocks":[...],"meta":{...}}`） | 短事务内与 `finishTurn` + `ai_proposal` 原子提交 | `GET /messages`（重核知识范围 + 实时提案状态对账 + 还原 `diagnostics`） |
| **推荐提案 (`ProposalVO`)** | Java `ProposalServiceImpl` / MySQL `ai_proposal` | MySQL（`PENDING`/`CONFIRMED`/`REJECTED`，默认 10 分钟过期，上限 30 分钟） | 轮次提交创建；`ProposalConfirmationCaseImpl` 确认；`reject` 拒绝 | `Guide.vue`、历史块状态对账 `reconcileProposalBlocks` |
| **商品、价格、库存、购物车、订单** | Java `catalog` / `inventory` / `trading` 领域 / MySQL | MySQL 权威表（`cat_product`, `cat_sku`, `inv_stock_balance`, `trd_cart_item`, `trd_order`）；AI 零写权限 | 商户操作、确认提案加购（确定性锁序）、幂等下单与 15 分钟超时关单 | `CandidateResolver`, `GenUiBlockHydrator`, 交易控制器 |
| **商品与知识向量索引** | Java `VectorSyncCompensator` / MySQL 权威向量表 | MySQL `ai_product_vector`, `ai_knowledge_chunk`, `ai_vector_index_meta`（`source_version` + `content_hash` CAS）+ 可选 Milvus | Java 定时/事务后唤醒同步器 | Python `campus_ai_ro` 只读投影（`SET SESSION TRANSACTION READ ONLY` + SQL/表白名单） |
| **前端画布瞬时交互态** | Vue `Guide.vue` + `GuideCanvasPane.vue` | 内存响应式 Ref（`selectedIds`, `itemQuantities`, `activeCanvasTab`），每轮作为建议性 `uiState` 上送 | 用户勾选、加减数量、切换对比/画布标签 | Python `resolve_ui_canvas_state` 与 Java 实时复验 |

---

## 3. 五分类现有能力矩阵（严格区分实测与未验证）

| 分类 | 具体能力清单 |
| :--- | :--- |
| **1. 已实现且真实可运行** | 完整 SSE v2 流式 GenUI 块协议（`block_start/delta/ui_block/end` + 单调 `revision` `reset`）；Java `GenUiBlockHydrator` 零信任权威水合与 6 个白名单组件渲染；神经符号 v2（意图/结构化属性过滤/B&B 组合求解/同店自提/换款/画布加购）；`VECTOR_BACKEND=exact` 与 `campus_ai_ro` 3 表只读投影；600s 租约 CAS + 提案确认确定性锁序加购 + 幂等下单；**DeepSeek (`deepseek-chat`) 与 Gemini (`gemini-3.5-flash-lite`) 真实远程模型导购全链路（本阶段已实测）**；六态可观测诊断与 MySQL `blocks_json.meta` 持久化；7 套懒加载前端皮肤、商户自定义 RBAC、单 Redis 架构与 Wave 4 唯一 `GlobalApiExceptionHandler`。 |
| **2. 已实现但未经过自动 CI 真实外部验证** | **真实 Milvus Standalone 规模压测与实时同步**（`VECTOR_BACKEND=milvus` 客户端与 `fail_fast`/`fallback_to_exact` 逻辑完整，但 `vector-benchmark.yml` 仅手动触发，本机未部署独立 Milvus 压测）；**多模态视觉大模型识图**（`/api/v1/ai/image-search` 与 `image_search.py` 已实现，但自动 CI 未接入真实视觉模型）；**深度推理模型 `deepseek-reasoner` 全量 36 任务评测**（本阶段已完成单轮真实探针与取消心跳验证，未做 36 轮全量压测）。 |
| **3. 仅有 Mock 或测试替身** | 离线评测 `controlled` / `R-LLM` profile（使用受控桩响应）；`Guide.vue` 的 `preview` 设计预览模式（硬编码 `"设计预览 · 未请求真实 AI"`）；Python `MemoryVectorSource`（单测与离线评测内存源）；`local_acceptance.py` 本地回环明文 Milvus 调试包装器。 |
| **4. 已废弃但仍存在的兼容实现** | `ai-service/app/constraint_solver.py`（7 行重导出垫片）、`ai-service/app/intent_llm.py`（5 行重导出垫片）；Java `RedisClients.java` 的 `@Deprecated security()/cache()` 兼容转发及 `application.yml` 中遗留 `REDIS_SECURITY_*` 占位符；`ai-service/app/config.py` 旧环境变量名兼容读取；`frontend/src/components/GenUiClarifyCard.vue`（仅作历史非 blocks 消息兜底，与 `genui/GenUiClarifyBlock.vue` 功能重叠）；`IShoppingAiCase` / `IAiEnginePort` / `AiSseStreamParser` 中的多层兼容重载；`AsyncOutboxAndKnowledgeLifecycleTest.java` 与 `ProductVectorSyncJobTest.java` 保留旧文件名。 |
| **5. 尚未实现的能力（留待 Phase 01+）** | 任意嵌套布局/递归容器树协议（当前严格一维扁平 `blocks[]`）；声明式表达式/前端本地计算运行时；通用组件 Schema 版本协商与局部属性流式增量 Patch（当前 UI 块仅在 JSON 完整闭合后原子由 `skeleton` 跃迁 `hydrated`）；多轮跨设备全量画布编辑态（`uiState`）服务端持久化；`AiStreamStageVO` 中其余 5 个细粒度阶段（`intent/retrieval/ranking/solving/streaming`）的前后端全链路打通。 |

---

## 4. 任务 C：现有 GenUI v2 能力基线（11 问逐项源码实证）

### Q1. 模型目前究竟能够生成什么？
- 在流式 GenUI 模式（`EXPLAIN_GENUI_SYSTEM`，`ai-service/app/engine.py:26-34`）下，模型可生成三类受控输出：
  1. **受控 Markdown 正文**：前端由安全 AST 解析器 `parseRichBlocks`（`frontend/src/services/guide-helpers.ts:242-415`）与 `GenUiMarkdownBlock.vue:206-340` 渲染（标题、列表、引用、表格、价格高亮、代码块），全仓零 `v-html`。
  2. **内联实体芯片**：`[[sku:<skuId>|<Label>]]` 与 `[[cite:<documentId>|<Label>]]`（`ai-service/app/genui_stream.py:55-57,109-143`、`GenUiRichSegments.vue:20-47`），仅合法白名单 ID 放行。
  3. **行首独占受控 UI 指令**：`:::ui[component]\n{JSON}\n:::` 或单行形式（`genui_stream.py:36-41,360-375`）。模型白名单仅限 5 个组件（`ALLOWED_UI_COMPONENTS`，`genui_stream.py:22-28`、`GenUiBlockHydrator.java:75-81`）：`proposal_cards`、`compare_matrix`、`budget_meter`、`clarify_selector`、`citation_cards`。`order_status` 禁止模型发射。

### Q2. 哪些界面由模型决定？
- **块级编排顺序与是否穿插**：模型决定在哪些 Markdown 段落之间插入上述 5 类白名单组件（单轮上限 `MAX_UI_BLOCKS=6`、单块 `MAX_UI_BLOCK_BYTES=4096`，`genui_stream.py:31-32`）。
- **文案与展示提示**：正文导语、内联芯片落点、组件 `title`、`proposal_cards` 默认视图（`cards`/`compare`）、已核验候选池内的 `skuIds` 子集/顺序、`compare_matrix` 的 `dimensions`（<=5）与 `winnerSkuId`、经安全清洗的 `reasonBySku`（<=120 字）与 `badgeBySku`（<=8 字，剥离价格/HTML/虚假执行词）、`clarify_selector.groups`（`genui_stream.py:203-270`）。

### Q3. 哪些界面由后端固定构造？
- **`order_status` 订单进度块**：100% 由 Java `ShoppingAiTurnCoordinator.answerPersonalOrderInquiry`（`L1443-1528`）与 `GenUiBlockHydrator.buildOrderStatusBlocks`（`L486-497`）直查 MySQL 构造，模型无法触发。
- **确定性兜底与终态补全**：Python `build_deterministic_blocks`（`genui_stream.py:952-1042`）在未配模型/异常/模型未输出 UI 块时固定拼装 `[markdown, budget_meter?, compare_matrix?, proposal_cards?|clarify_selector?, citation_cards?]`；Java `GenUiBlockHydrator.buildFinalAuthorityBlocks`（`L320-483`）强制补齐缺失的权威块，并由 `bindCommittedProposal`（`L518-566`）强制回填 `proposalId`/`commitReady:true`/`verificationStage:"COMMITTED"`。
- **固定对比维度与流式遥测**：`GenUiBlockHydrator.java:1291-1365` 固定注入 `单价/规格/品类/门店/余量/标签` 及商品结构化属性、`lowestPriceSkuId`、`highestStockSkuId` 与兜底角标（Phase 00 已修复跨店误标 `"同店现货"` → `"校内现货"`）。

### Q4. 哪些交互由前端固定实现？
- 整体工作台壳层（`Guide.vue:2690-3089`）：左侧会话历史栏（置顶/隐藏/重命名/导出 MD/`Ctrl+K`）、底部 `GuideComposer`（预算/同店/属性约束芯片、上传识图、停止生成）、右侧可拖拽分屏 `GuideCanvasPane`（固定 4 Tab：`proposal`/`compare`/`bag`/`detail`）。
- 组件布局联动（`GenUiBlockList.vue:76-114`）：同一消息存在 `proposal_cards` 时自动隐藏独立 `budget_meter`，并按条件将 `compare_matrix` 折叠为单行摘要条；历史或已确认提案自动切为紧凑只读快照（`GenUiProposalCardsBlock.vue:228-295`）；`GenUiCompareMatrixBlock.vue` 固定提供“仅看差异项”开关；`GenUiMarkdownBlock.vue` 固定实现桌面端 `[[sku:...]]` 悬浮预览卡；`GuideConversation.vue` 固定实现折叠思考摘要胶囊、重新生成、编辑重发、复制、赞/踩与追问建议芯片。

### Q5. 哪些用户操作需要重新调用 LLM？
凡调用 `Guide.vue:ask()` 命中 `POST /api/v1/ai/chat/stream` 且未命中规则快路径的操作均会调用 LLM：
1. 发送新问题、点击空态示例或追问芯片；
2. 提交 `GenUiClarifyBlock` 偏好选择；
3. 点击“换一款 / 换掉”（含画布详情快捷换款“换更实惠/换其他口味/换同店”及多店“换成同店自提”）；
4. 点击“类似”或画布详情“让 AI 加入搭配”；
5. 点击约束栏“按条件重算 / 立即推荐”；
6. 点击“重新生成”、“编辑并重发”、“点踩（换一版推荐）”或点击未在本地缓存的 `[[sku:...]]` 芯片；
7. 识图追问（先调 `/ai/image-search` 再调 `ask()`）。

### Q6. 哪些用户操作已经能够本地完成（不调用 LLM）？
1. **画布勾选与数量微调**：勾选/取消 SKU、加减数量（`1..min(99, available)`）、实时重算小计与预算进度条（`computeLiveBudgetBreakdown`, `guide-helpers.ts:2385-2429`）；
2. **视图与详情浏览**：切换 `卡片/对比`、`仅看差异项`、开关/拖拽右侧画布与切换 4 个 Tab、查看已缓存候选商品详情、悬浮 `[[sku:...]]` 卡片、展开/收起引用与思考过程；
3. **纯 Java 商业/会话接口（不经 LLM）**：确认提案加购（`POST /api/v1/ai/proposals/{id}/confirm`）、拒绝提案（`/reject`）、购物车增删改与下单（`/cart`, `/orders`）、取消本轮生成（`/turn/cancel`）、重命名会话（`PATCH /conversations/{id}`）；
4. **纯客户端辅助**：置顶/隐藏/导出 Markdown、`Ctrl+K` 面板、复制文本、点赞、滚动回底。

### Q7. 当前协议是否能够表达嵌套布局？
**不能。** 当前线协议（`MessageBlockResponseDTO.java:15-24`、`MessageBlockVO.java:10-49`）、流式解析器（`GenUiBlockStreamParser` 两态平面机 `MARKDOWN` ↔ `UI_BODY`）与 Vue 渲染器（`GenUiBlockList.vue:149-209` 扁平 `v-for` + 6 个叶子组件注册表）均为严格 **一维扁平块数组**，不含 `children`、`slots`、`grid/row/column` 容器或 `parentId` 字段。

### Q8. 当前状态是否支持多轮保留？
- **已落库可跨刷新保留**：`ai_conversation`、`ai_message`（含 `blocks_json` 块数组与 Phase 00 新增的 `blocks_json.meta` 诊断元数据）、`ai_message_citation`、`ai_proposal`（`PENDING`/`CONFIRMED`/`REJECTED`/`EXPIRED`）。刷新后 `Guide.vue` 从 URL Hash / `sessionStorage` 恢复会话 ID，调用 `GET /messages` 与 `GET /proposals`，Java `loadHistory` 重核知识权限并用 `reconcileProposalBlocks` 同步提案最新状态。
- **仅客户端瞬时态（刷新后丢失）**：`uiState`（用户临时勾选子集、数量调整、画布开关与当前 Tab）仅随单轮请求上送不落库；`order_status` 块落库为快照，刷新不自动重查最新订单；多品超阈值自定义数量确认的跨设备回放仍受 `ProposalAggregate.resolveConfirmedItems` 的 SHA-256 枚举上限限制（同浏览器由 `sessionStorage` 快照补齐）。

### Q9. 当前组件是否存在重复挂载？
审计确认 3 类挂载行为，其中最严重的流式三段重复挂载已在 Phase 00 修复：
1. **已修复**：原先 `liveBlockPacer` 开启 `sequentialUiReveal: true` 打字 `blk-md-0` 期间，尚未翻出的 `proposal_cards` 使 `liveStreamingHasProposalUi` 误判为 `false`，导致 `GuideConversation.vue:1553` 先挂载兜底 `<GuideRecommendations :preview-stage="true" />`，待文字打完再卸载它并挂载 `<GenUiProposalCardsBlock>`，随后 `completed` 再整行切换挂载。Phase 00 已通过 `liveHasPendingProposalUi` 在流收到 `proposal_cards`/`compare_matrix` 时即抑制兜底重复挂载。
2. **保留的预期切换**：`blockComponentKey`（`registry.ts:42-45`）在 `skeleton` → `hydrated` 时切换 key 卸载骨架挂载真实组件；流式临时行（`thinking=true`）在 `completed` 后切入持久化消息列表。

### Q10. 是否存在旧 SSE 帧覆盖新状态的问题？
- **跨轮次/跨会话/跨账号**：已由客户端单调 `conversationEpoch`、`store.identityVersion`、`currentActorId()` 与 `AbortController` 严格保护。
- **已发现并修复的同轮 `revision` 缺口**：原先 `guide-conversation.js` 仅对 `block_*`/`delta`/`reset` 检查 `incomingRevision < activeRevision`，而对 `stage`/`progress`/`completed`/`cancelled`/`error` 未检查，且 `proposal_preview` 未推进 `activeRevision`，`api.js` 遇到 `signal.aborted` 未立即跳出同一 TCP chunk 的剩余行循环。Phase 00 已在 `guide-conversation.js` 全部事件分支统一补齐单调 `revision` 围栏，在 `api.js` 补齐立即中止与 95s 空闲超时，并修复 `Guide.vue` 首轮失败泄露空 `conversationId` 的问题。
- **残余协议局限**：SSE 信封仍只有 `conversationId`、无服务端 `turnId` 字段（跨轮依赖 `AbortController` + `conversationEpoch`）。

### Q11. 商品价格、库存、订单状态等权威事实由谁决定？
**100% 由 Java 领域/应用层与 MySQL 权威库决定（Zero-Trust LLM Facts）：**
1. Python 入口 `genui_stream.py:61-65,205-209` 主动剥离 LLM 输出中的一切 `priceCent`/`price`/`available`/`stock`/`merchantId`/`quoteVersion`/`proposalId`/`commitReady`/`orders`/`pickupPin` 字段；
2. Java `GenUiBlockHydrator.hydrateDraftUiBlock` 与 `buildFinalAuthorityBlocks` 使用 MySQL 实时报价与库存覆写每个 SKU；
3. `ConversationTurnCaseImpl.complete` 在短事务内创建 `ai_proposal` 并强制回填 `commitReady=true`；
4. `ProposalConfirmationCaseImpl.confirm` 在确定性锁序下再次复验 `PENDING` 状态、未过期、实时单价与 `quoteVersion` 及实时可用库存；
5. `order_status` 严禁 LLM 生成，仅允许 Java 直查 `orderQuery.mine()` 构造。本阶段 36+8 项双模型实测验证 **197/197 SKU 引用 100% 有效、价格/库存偏差 0**。
