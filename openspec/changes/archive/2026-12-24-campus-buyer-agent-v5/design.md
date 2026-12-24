# Design

## Context

动机与问题定义见 [proposal.md](proposal.md)，可观察行为契约见 4 份增量规格（[agent-tool-loop](specs/agent-tool-loop/spec.md)、[agent-truth-lock](specs/agent-truth-lock/spec.md)、[agent-multi-turn-memory](specs/agent-multi-turn-memory/spec.md)、[agent-transparent-stream](specs/agent-transparent-stream/spec.md)）。

本设计严格承接仓库既有权威约束：
- **小傅哥 DDD 七模块边界（ADR-027）**：`types` / `api` 保持零 Spring 依赖，Controller 只做协议转换与身份提取，跨域编排留在 `case`，聚合规则与策略留在 `domain`，DB/Redis/AI 远程调用留在 `infrastructure`，保留唯一 `GlobalApiExceptionHandler` 与 45 项 `ResponseCode`；
- **MySQL + 双模式向量 + 单 Redis（ADR-026）**：MySQL 8.0 为交易与向量权威事实库，Python 仅持 `campus_ai_ro` 只读投影，向量支持 `VECTOR_BACKEND=exact|milvus`；单 Redis 遵循 Fail-Closed 与 75% 展示缓存写熔断；
- **长 AI 调用零事务与 600 秒租约（SDD-REDIS-12）**：外层 `Propagation.NEVER`，通过 `turn_token` / `turn_expires_at` 防止同会话并发重入，仅在终态短事务原子落库并释放租约；
- **当前分支资产保留**：保留本分支已迁移的 Intelligent UI（QuickJS-NG WASM 编译器 + `frontend/src/genui/iui/**`），移除 `genui-v2` 围栏流与 `genui-omega-v1` 协议。

## Goals / Non-Goals

**Goals:**
- 将导购控制流从“Java 预召回 + Python 单轮填表”反转为“Python 原生 Tool-Calling 循环 + Java 权威只读/草稿工具网关”。
- 以 `commit_recommendation_draft` 真相先锁协议建立唯一事实源（SSOT），令正文锚点、原生 Artifact、Intelligent UI 沙箱与 `ai_proposal` 100% 顺序和价格一致。
- 建立兼顾对话连贯性与防提示注入的双轨记忆（真实 `user`/`assistant` 多轮 + 折叠核验账本 + 白名单结构化跨会话偏好）。
- 将上游 `reasoning_content` 与动态多步工具调用收敛进 SSE v3（6 事件），并按 3 阶段灰度平滑替换与清除旧代码。

**Non-Goals:**
- 不改造交易下单、模拟支付、库存扣减、自提核销与商户 RBAC 链路（`ProposalConfirmationCaseImpl` 与交易域锁序完全不变）。
- 不打破小傅哥 DDD 七模块架构，不引入新中间件或有状态 Python 存储（Python 保持完全无状态）。
- 不允许任何 Agent 工具直接写购物车、订单、商品或库存表。

## Decisions

### Decision 1：控制流反转与内部 Tool RPC 鉴权拓扑
- **方案**：Python `ai-service` 运行无状态原生 OpenAI `messages[]` + `tools[]` Agent 循环（`agent_loop.py`）；当模型发出 `tool_calls` 时，Python 通过受控内部 HTTP RPC（携带 `X-Service-Key`、每轮一次性短期 `X-Turn-Capability-Token`、W3C `traceparent` 与剩余 `X-Deadline-Ms`）回调 Java `AgentInternalToolController` → `AgentToolGateway`。
- **为何优于备选方案**：
  - *备选 A（把整个 Tool Loop 搬进 Java）*：会迫使 Java 重复实现 OpenAI 流式 tool_calls 增量拼接、向量检索引擎绑定与 QuickJS IUI 编译桥接，破坏现有 Java/Python 职责边界；
  - *备选 B（Python 直连 MySQL 读写业务表）*：违反 `campus_ai_ro` 只读隔离与交易/权限规则单一权威原则，易绕过商户停业、商品状态、知识权限与订单归属校验。
- **鉴权与防重放**：`X-Turn-Capability-Token` 由 Java 在启动轮次时以 HMAC-SHA256 签发，绑定 `(actor, conversationId, turnToken, knowledgeFingerprint, expiresAt)`。Java `AgentToolGateway` 每次执行工具前校验签名、过期时间与轮次活性，**绝不信任 Python 传入的任意 `userId` 或 `allowedDocIds` 参数**。

### Decision 2：最小正交 6-Tool 内核与内部知识物理零外发气闸
- **6 个正交工具边界**（`tool_schemas.py` 与 Java `AgentToolGateway` 严格对齐）：
  1. `search_catalog(query, categoryCode?, priceMinCent?, priceMaxCent?, attributes?, excludedAttributes?, excludeSkuIds?, sort?, limit?)`：Python 先对 `campus_ai_ro` 做可选向量粗召回得到 `semanticSkuIds`，再调 Java `AgentToolGateway.searchCatalog` 合并 MySQL 全量公开词面/结构化属性筛选与实时价格/库存水合，绝不退化为“最新 100 件”截断。
  2. `get_sku_details(skuIds[])`：Java 批量查 1..10 个在售 SKU 实时详情（含单价、单位折算 `unitPriceLabel`、完整结构化属性、实时可用库存、门店名与片区）。
  3. `search_policy(query, limit?)`：Java 按 `turnCapabilityToken` 内锁定的 `actor` 实时授权范围检索知识库；**物理零外发气闸**在 Java 响应构造前强制执行——对 `external_allowed=0` 命中的文档物理删除 `title`、`snippet` 与 `content`，仅返回 `{docRef: "INTERNAL#n", documentId, visibility: "INTERNAL", redacted: true}`，同时在会话内临时记录已核验引用元数据供终态受控引用卡渲染。
  4. `get_user_context(scopes: ["orders" | "canvas" | "prior_proposal"])`：Java 按需返回当前登录用户近 5 笔脱敏订单摘要（物理不含 `pickupPin`）、本轮请求透传的前端画布勾选态、以及上轮最新提案快照。
  5. `simulate_cart_plan(items: [{skuId, qty}], budgetCent?, sameStoreOnly?, optimize?)`：Java 实时拉取单价/库存并用防溢出整数分计算总价、剩余预算、跨店分组与库存缺口；`optimize` 可选调用轻量确定性背包算子（瘦身后的 `symbolic_verifier.py`）返回可行组合建议，仅作参谋不强制覆写模型。
  6. `commit_recommendation_draft(planTitle, items: [{skuId, qty, badge?, reason}], budgetCent?, compareDims?, citationDocumentIds?, renderMode?: "native" | "intelligent_ui")`：触发真相先锁协议（见 Decision 3）。

### Decision 3：真相先锁协议（Draft-First, Narrate-Second）与 Intelligent UI 权威绑定
- **状态机设计**：
  - `AgentToolGateway.commitRecommendationDraft` 内部复用既有 `RecommendationPolicy.select(...)` 6 条交易护栏（在售/去重/数量库存/单提案 10 SKU 与 50 件上限/防溢出预算实算/权威快照回填）与 `EvidenceAssembler.verifyOutput(...)` 引用核验。
  - 若存在缺货/下架/超预算项：返回 `status: "REJECTED_WITH_FEEDBACK"` + 逐项失败原因（如 `sku_01: OUT_OF_STOCK`, `totalCent: 2350 > budgetCent: 2000`），模型可在工具循环预算内立即重搜替代品并再次调用 `commit_recommendation_draft`。
  - 复验通过后：Java 在内存/Redis 短时缓存（TTL = 轮次剩余租约，键 `ai:draft:{conversationId}:{turnToken}:{draftId}`，遵循单 Redis 键基数与 TTL 上限；Redis 不可用时允许当前请求回传经 HMAC 签名的不可变 `draftPayload` 随终态校验）签发不可变 **`LockedDraftSnapshot`**，分配确定性 1-based 槽位 `#1..#N` 与 `draftHash`。
  - Python 收到 `LOCKED` 后**立刻推送 `event: artifact_locked`**，再将精确锁定表（`[#1] 商品名 ¥X.XX ...`）作为 tool result 返回给模型，进入 Phase B 正文流式叙述。
- **Intelligent UI 接入真相锁（用户已确认保留）**：
  - 当 `renderMode == "intelligent_ui"` 且 `compiler_available()` 为真时，模型在 `commit_recommendation_draft` 返回 `LOCKED` 后，仅基于该 `LockedDraftSnapshot` 生成受控交互画布代码；Python 通过 4192 编译器做增量编译 + QuickJS-NG WASM 干跑预检（至多 1 次有界 Self-Repair），所有 `__CATALOG__.items`、`defaultSkuIds`、`proposalQuantities` 与 `budgetMaxCent` **100% 取自 `LockedDraftSnapshot`**；
  - 若编译/预检失败或 4192 不可达，**零闪烁无缝回退**至同一 `LockedDraftSnapshot` 驱动的原生 `RecommendationShelf` / `CompareTable` Artifact，保证顺序、价格与可确认提案零漂移。
  - 彻底移除 `genui-v2`（`:::ui[...]` 围栏）与 `genui-omega-v1`，避免三套协议并存。
- **防跳过草稿硬门禁**：若本轮调用过 `search_catalog` 但未产生 `LockedDraftSnapshot` 模型即开始输出正文，Python 仅允许其作为纯澄清/无现货说明/纯规则回复（绝不渲染未锁定商品卡片，也不创建 `ai_proposal`）。

### Decision 4：双轨记忆、权限纪元核验与防提示注入存储
- **数据模型增量（新增 1 份不可变迁移 `V20261224_01__agent_v5_memory_and_turn_ledger.sql`）**：
  1. `ai_message` 新增可空列 `turn_summary_json JSON NULL`（存储折叠核验账本：`draftId`、有序 `[#1..#N]` SKU/实价/数量、引用文档 ID 列表、工具调用步数与耗时摘要；不存任何内部文档原文）与 `thought_summary_json JSON NULL`（存储脱敏后的思考折叠摘要与工具轨迹，供刷新回看）。
  2. `ai_conversation` 新增可空列 `rolling_summary_json JSON NULL`（超过 8 轮滑动窗口时的结构化会话摘要）。
  3. 新增表 `ai_user_preference_memory`：
     - `user_id VARCHAR(64) PRIMARY KEY`
     - `preferences_json JSON NOT NULL`（仅允许白名单键：`dietaryExclusions`、`tastePreferences`、`defaultPickupZone`、`typicalBudgetMinCent`、`typicalBudgetMaxCent`、`dislikedTerms`）
     - `version INT NOT NULL DEFAULT 1`
     - `updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)`
- **防提示注入三道防线**：
  1. **原生消息层级隔离**：`provider_http.py` 改为原生 `messages[]` 数组（`system/developer` 宪法规则 → `user`/`assistant` 历史 → 当轮 `user` → `assistant(tool_calls)` / `tool`），严禁将用户文本、商品描述或记忆字段拼入高优先级指令模板。
  2. **白名单 Schema 校验**：所有记忆写入（无论是轮次结束自动提取还是用户编辑）必须在 Java `UserPreferenceMemoryService` 通过强类型枚举 + 受控词元长度/字符集校验（单个排除词 ≤ 12 字且禁止含指令动词、价格符号、角色标记），非法项静默丢弃。
  3. **引用粒度权限纪元**：`EvidenceAssembler.sanitizeHistory` 保留对历史消息的权限重验，但仅当某条历史消息 `citations` 中存在已撤权/版本失效文档时才遮蔽该条消息及其 `turn_summary_json`；未引用失效文档的对话轮次保持完整可读。
- **新增用户记忆 API**（纳入 `IShoppingAiApi` 与 OpenAPI/TS 契约）：
  - `GET /api/v1/ai/memory`：查看当前登录用户生效的偏好记忆胶囊；
  - `DELETE /api/v1/ai/memory/items`（或按 key/value 删除单项）与 `DELETE /api/v1/ai/memory`：单条删除或清空本人偏好记忆，严格按 `Principal` 隔离防越权。

### Decision 5：透明思考流与 SSE v3（6 事件协议）
- **上游解析改造**：`provider_stream.py` 保留流式 `delta.reasoning_content` 原文与增量 `delta.tool_calls` 拼接，**删除 `IncrementalAnswerExtractor` 与强制 `response_format: json_object` 主链路依赖**；思考流经 `StreamSecurityBuffer` 实时扫描凭据、内网 URL、取件码形态与非公开文档标题后以 `thought_delta` 推送。
- **SSE v3 六事件协议**：
  - `thought_delta`: `{ "text": "..." }`
  - `tool_call`: `{ "callId": "...", "tool": "...", "label": "..." }`
  - `tool_result`: `{ "callId": "...", "tool": "...", "summary": "...", "durationMs": 42, "status": "ok"|"empty"|"rejected" }`
  - `artifact_locked`: `{ "draftId": "...", "artifactType": "recommendation"|"compare"|"order"|"citation"|"intelligent_ui", "payload": {...} }`
  - `answer_delta`: `{ "text": "..." }`
  - `done`: `{ "conversationId", "messageId", "proposal", "citations", "artifacts", "memoryUpdates", "diagnostics", "traceId" }`
  - `error`: 沿用 ADR-027 白名单安全错误码 `{ "code", "message", "traceId" }`（建流前仍返回标准 HTTP 4xx/5xx `ErrorResponse`）。
- **同步接口 `/api/v1/ai/chat` 兼容**：复用同一 `AgentTurnOrchestrator` 与 `agent_loop.py`，忽略中间思考/工具流式推送，返回相同结构化 `ChatResponseDTO`（含锁定后的 `proposal`、`blocks`/artifacts、`diagnostics`）。

### 事务、锁顺序、幂等、并发与故障治理
- **事务与锁顺序**：
  - 轮次抢占（`claimTurn` 短事务）→ 退出事务 → `Propagation.NEVER` 下执行 Python Agent 循环与只读 Tool RPC → 终态单短事务按固定顺序写入 `ai_message` → `ai_message_citation` → `ai_proposal`（若存在锁定草稿）→ 更新 `ai_conversation` 活跃时间与 `finishTurn` 释放租约。
  - 偏好记忆更新采用**独立异步或轮次后短事务**（乐观锁 `version = version + 1`），绝不阻塞或回滚导购主回答提交。
- **幂等与并发安全**：
  - 同一会话同一时刻仅允许 1 个活跃 `turn_token`（冲突返回 HTTP 409 `STATE_CONFLICT`）；
  - 最终提交前再次核验 `turn_token` 活性与知识权限快照；若在途被取消或撤权，不落库且通过 `finally` 条件释放租约。
- **故障与降级边界**：
  - 上游 LLM 熔断/超时/4xx-5xx：返回明确 `event: error`（白名单错误码 `AI_UNAVAILABLE`）并记录完整诊断账本，绝不伪造假回复；
  - 向量服务不可用：沿用 ADR-026 自动退化为 MySQL 词面/属性检索并在 `diagnostics.vectorDegraded=true` 如实上报；
  - Redis 展示/草稿缓存熔断或不可用：安全会话与限流坚持 Fail-Closed（HTTP 503），草稿锁定自动回退至签名载荷随响应回传验证，不阻塞正常导购；
  - Intelligent UI 4192 编译器不可用：自动回退至同一锁定草稿的原生 Artifact 卡片。

## Risks / Trade-offs

- **[Risk] 多轮 Tool-Calling 导致首字时间（TTFT）与总耗时上升** → Mitigation：允许单轮并行 `tool_calls`（如同时搜零食+饮料+政策）；`thought_delta` 与 `tool_call` 在首轮请求后 <300ms 即可开始流式反馈，显著降低体感等待；默认上限 6 轮/12 次调用并严格继承 `X-Deadline-Ms`。
- **[Risk] 部分兼容 OpenAI 的模型不支持 `reasoning_content` 或严格 `tool_calls` 流式分片** → Mitigation：无 `reasoning_content` 时前端自动退化为真实工具时间轴；`provider_stream.py` 严格按 OpenAI chunk `index` 累积增量 `tool_calls`，并在 `finish_reason == "tool_calls"` 与非流式/单步边界均做单元测试覆盖。
- **[Risk] 模型试图跳过 `commit_recommendation_draft` 直接在正文中报商品和价格** → Mitigation：system/developer 提示明确约束 + Runtime 状态机硬门禁（未锁定不生成卡片/提案，若检测到商品推荐意图未锁定可执行 1 次有界 nudge 补锁）。
- **[Risk] 跨会话记忆提取误记一次性偶发需求（如“帮室友买辣条”）为长期偏好** → Mitigation：提取提示明确区分“长期个人偏好/忌口”与“单次代买场景”，且所有记忆在前端 Memory Chips 一键可见可删，用户掌握最终控制权。
- **[Risk] Phase 1–2 期间新旧链路并存导致测试矩阵变大** → Mitigation：通过明确配置开关 `campus.ai.agent.version=v5|v4`（仅 Phase 1–2 过渡存在）隔离灰度，Phase 3 验收后彻底删除 v4 代码与开关，确保终态零双轨包袱。

## Migration Plan

### 分阶段部署与清理路径
1. **Phase 1（后端双轨灰度：Tool Gateway + Agent Loop v5 + 真相锁 + SSE v3）**：
   - 新增不可变迁移 `V20261224_01__agent_v5_memory_and_turn_ledger.sql` 并运行 `python scripts/schema_contract.py` 刷新基线与迁移校验和；
   - 上线 Java `AgentToolGateway`、`AgentInternalToolController`、`ArtifactDraftAssembler`、`AgentTurnOrchestrator` 及 Python `agent_loop.py` / `tool_schemas.py` / 新版 `provider_stream.py`；
   - 以配置开关 `campus.ai.agent.version=v5` 开启灰度验证，保留 v4 路径供即时回退。
2. **Phase 2（双轨记忆 + Intelligent UI 真相锁接入 + 前端 Agent Surface）**：
   - 上线 `UserPreferenceMemoryService` 与 `/api/v1/ai/memory` API，刷新 OpenAPI 与 TS 契约；
   - 改造 `intelligent_ui.py` 与 `frontend/src/genui/iui/**` 绑定 `LockedDraftSnapshot`；
   - 拆解重构 `Guide.vue` / `GuideConversation.vue`，上线 `BuyerThoughtTrace.vue`、`MemoryChipsBar.vue` 与 4 类锁定态原生 Artifact。
3. **Phase 3（全量切流与旧代码核爆清理）**：
   - 端到端与红队验收通过后将默认链路切为 v5 并移除灰度开关；
   - 删除以下旧代码：
     - Python：`intent_parser.py`、`intent_llm.py`、`slot_tracker.py`、`constraint_solver.py`、`genui_stream.py`、`genui_omega.py`、旧 `engine.py` 单轮逻辑、`IncrementalAnswerExtractor`；
     - Java：`CandidateResolver.java`、`GenUiBlockHydrator.java` 中 `genui-v2`/`Omega` 逻辑、`ShoppingAnswerPolicy.java` 中正则意图拦截方法、`ShoppingAiTurnCoordinator.java` 中旧正则与 `stageRank`/`reset` 逻辑；
     - Frontend：`frontend/src/genui/runtime/GenUiOmegaBlock.vue`、`OmegaNodeRenderer.vue`、`frontend/src/genui/components/Omega*.vue`、`frontend/src/genui/protocol/**`、`frontend/src/genui/store/omegaMessageStore.ts` 及旧 `genui-v2` 围栏兼容分支（完整保留 `frontend/src/genui/iui/**`）。

### 回退策略
- **Phase 1–2 期间**：配置 `campus.ai.agent.version=v4` 即可秒级回退旧链路；新增数据库表与可空列完全向后兼容旧代码，无需执行破坏性回滚 DDL。
- **Phase 3 清理后**：通过 Git 回滚对应清理提交恢复；已发布不可变迁移文件永不修改。
