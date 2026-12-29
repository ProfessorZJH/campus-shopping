# Tasks

## 1. Phase 1 · 数据库迁移与权威工具契约基础

- [x] 1.1 新增不可变迁移 `docs/database/migrations/V20261224_01__agent_v5_memory_and_turn_ledger.sql`（为 `ai_message` 新增 `turn_summary_json`、`thought_summary_json`，为 `ai_conversation` 新增 `rolling_summary_json`，新增 `ai_user_preference_memory` 表），同步 `schema.sql`、`database-manifest.json` 与 `IAiDao`/Mapper，并执行 `python scripts/schema_contract.py` 与 `python scripts/schema_contract.py --check` 验证校验和与升级重放零漂移。
- [x] 1.2 在 Java 侧新增轮次能力令牌签发与验签组件（HMAC-SHA256 绑定 `actor`、`conversationId`、`turnToken`、`knowledgeFingerprint`、`expiresAt`）与内部工具鉴权拦截器，编写单元测试验证伪造签名、过期令牌、跨用户篡改与已取消轮次全部被拒绝（`./mvnw -pl campus-shopping-case,campus-shopping-trigger test -Dtest=*TurnCapability*` 通过）。
- [x] 1.3 定义 6 个正交工具的 Java/Python 双向 JSON Schema 契约（`ai-service/app/tool_schemas.py` 与 Java DTO）：`search_catalog`、`get_sku_details`、`search_policy`、`get_user_context`、`simulate_cart_plan`、`commit_recommendation_draft`，编写 Python Schema 校验单测确认未知字段、越界数量与非法枚举均被拦截（在 `ai-service/` 执行 `python -m pytest tests/test_tool_schemas.py -q` 通过）。

## 2. Phase 1 · Java 权威工具网关与真相先锁实现

- [x] 2.1 在 `campus-shopping-case` 与 `campus-shopping-trigger` 实现只读工具网关 `AgentToolGateway` 与内部端点 `AgentInternalToolController`（`search_catalog`、`get_sku_details`、`get_user_context`、`simulate_cart_plan`），确保全部走独立无锁短读快照、全量公开目录检索不退化为最新 100 件截断、`get_user_context` 物理脱敏取件码，并通过单元测试覆盖并发与跨用户越权隔离。
- [x] 2.2 实现 `search_policy` 工具的物理零外发气闸：对命中 `external_allowed=0` 内部文档物理剥离正文、标题与切片仅返回不透明句柄，保留公开文档的 `version` + `chunkHash` 核验；编写安全测试断言内部文档原文与非公开标题字节零出现在工具响应体中。
- [x] 2.3 在 `campus-shopping-domain` 与 `campus-shopping-case` 实现 `ArtifactDraftAssembler` 与 `commit_recommendation_draft` 真相锁逻辑：复用 `RecommendationPolicy.select` 6 条交易护栏与 `EvidenceAssembler.verifyOutput`，签发带 1-based 有序槽位（`#1..#N`）与 `draftHash` 的不可变 `LockedDraftSnapshot`；针对缺货/下架/超预算返回 `REJECTED_WITH_FEEDBACK` 结构化明细；编写单元测试验证并发售罄反馈、超预算拒绝与 Redis 不可用时签名载荷兜底回退。

## 3. Phase 1 · Python 原生 Agent Loop、透明思考流与 SSE v3 灰度贯通

- [x] 3.1 重构 `ai-service/app/provider_http.py` 与 `ai-service/app/provider_stream.py`：切换为原生 OpenAI `messages[]` + `tools[]` 请求体，流式保留并输出 `delta.reasoning_content` 原文与按 `index` 增量组装的 `delta.tool_calls`，延续既有熔断/超时/SSRF/凭据脱敏韧性；编写流式分片单测覆盖 `reasoning_content`、并行 `tool_calls` 与 `finish_reason == "tool_calls" | "stop"`（`python -m pytest tests/test_provider_stream_v5.py -q` 通过）。
- [x] 3.2 新增 `ai-service/app/tool_rpc_client.py` 与 `ai-service/app/agent_loop.py`（含瘦身后的确定性试算助手 `symbolic_verifier.py`）：实现多轮/并行工具循环（上限 6 轮/12 次调用 + `X-Deadline-Ms` 截止时间 + 即时取消）、思考流与正文流经 `StreamSecurityBuffer` 实时脱敏、防跳过 `commit_recommendation_draft` 门禁及 SSE v3 6 事件输出，通过 `python -m pytest tests/test_agent_loop.py -q` 覆盖多步重召回、缺货自愈、购物+政策并行查询与循环上限收口。
- [x] 3.3 在 Java `AgentTurnOrchestrator`、`AiSseStreamParser`、`AiStreamEndpoint` 与 `ShoppingAiController` 接入 SSE v3 六事件流与同步 `/api/v1/ai/chat` 适配，保留 `Propagation.NEVER` + 600 秒 `turn_token` 租约与两阶段异常隔离，通过 `campus.ai.agent.version=v5|v4` 配置开关隔离灰度；编写 Java 集成测试验证 `thought_delta` → `tool_call` → `tool_result` → `artifact_locked` → `answer_delta` → `done` 全链路顺序、零 `reset` 及流前/流内异常码契约。

## 4. Phase 2 · 安全双轨记忆与跨会话偏好 API

- [x] 4.1 在 `AgentTurnOrchestrator` 与 `agent_loop.py` 启用原生交替 `user`/`assistant` 历史回放（默认 8 轮）+ `turn_summary_json` 折叠核验账本 + 超过窗口后的 `rolling_summary_json` 压缩，并升级 `EvidenceAssembler.sanitizeHistory` 为按引用文档粒度权限纪元校验；编写测试验证追问指代上轮 `#1/#2` 准确承接、撤权仅遮蔽受影响单条消息且历史绝不泄露内部文档。
- [x] 4.2 实现跨会话受控结构化偏好记忆领域服务 `UserPreferenceMemoryService`（强类型白名单枚举与受控词元校验、乐观锁更新、按 `Principal` 严格隔离）及轮次后异步偏好提取；在 `IShoppingAiApi` 与 `ShoppingAiController` 新增 `GET /api/v1/ai/memory`、`DELETE /api/v1/ai/memory/items`、`DELETE /api/v1/ai/memory`，执行 `python scripts/generate-api-contract.py`、`python scripts/generate-ts-api.py`、`python scripts/verify-api-contract.py`、`python scripts/verify-api-schemas.py` 并通过红队防提示注入单测（拒绝向记忆写入改价/提权自由指令）。

## 5. Phase 2 · Intelligent UI 真相锁接入与前端 Agent Surface 重构

- [x] 5.1 改造 `ai-service/app/intelligent_ui.py` 与前端 `frontend/src/genui/iui/**`：当 `renderMode == "intelligent_ui"` 时强制注入已锁定的 `LockedDraftSnapshot` 作为唯一 `__CATALOG__` 权威数据源，保留 QuickJS-NG WASM 干跑预检与最多 1 次有界 Self-Repair，并在编译器不可用或预检失败时无缝回退至同一快照的原生推荐/对比 Artifact；编写 Python 与 Vitest 单元测试验证顺序一致与回退零白屏。
- [x] 5.2 重构 `frontend/src/services/guide-conversation.js`、`Guide.vue` 与 `GuideConversation.vue`，新增可折叠买手思考抽屉 `BuyerThoughtTrace.vue`、可控记忆胶囊栏 `MemoryChipsBar.vue` 与 4 类锁定态原生 Artifact 组件（推荐货架、横向对比表、脱敏订单卡、授权规则引用卡），实现 `[#1..#N]` 正文锚点与卡片双向高亮联动、非推理模型自动退化为纯工具时间轴，以及刷新历史后回看思考摘要；执行 `npm run typecheck --prefix frontend`、`npm test --prefix frontend` 与 `npm run format:check --prefix frontend` 全部通过。

## 6. Phase 3 · 全量切流与旧管道代码核爆清理

- [x] 6.1 将默认引擎切换至 Agent v5 并移除过渡开关 `campus.ai.agent.version`，删除 Python 旧管道文件与死代码：`ai-service/app/intent_parser.py`、`intent_llm.py`、`slot_tracker.py`、`constraint_solver.py`、`genui_stream.py`、`genui_omega.py`、旧 `engine.py` 单轮逻辑与 `provider_stream.py` 中的 `IncrementalAnswerExtractor`；清理并更新对应 Python 测试集，确认 `ai-service/` 全量 `python -m pytest -q` 通过。
  > 事实补充（per ADR-028 §6）：纯无副作用的确定性 `ai-service/app/intent_parser.py` 与 `ai-service/app/symbolic_verifier.py` 实际保留，专供 `/v1/query*` 无密钥兼容兜底、检索调试与 V1/V2 离线基准回归使用；其余 `intent_llm.py`、`slot_tracker.py`、`constraint_solver.py`、`genui_stream.py`、`genui_omega.py` 已删除。
- [x] 6.2 删除 Java 旧正则与冗余协议代码：移除 `CandidateResolver.java`、`GenUiBlockHydrator.java` 中 `genui-v2`/`Omega` 水合分支、`ShoppingAnswerPolicy.java` 中正则意图拦截方法、`ShoppingAiTurnCoordinator.java` 中旧正则/`stageRank`/`reset` 逻辑，精简并统一至 `AgentTurnOrchestrator` 与 `ArtifactDraftAssembler`；同步清理前端 `Omega` 冗余文件（`GenUiOmegaBlock.vue`、`OmegaNodeRenderer.vue`、`Omega*.vue`、`genui/protocol/**`、`omegaMessageStore.ts`）同时完整保留 `frontend/src/genui/iui/**`；重新生成并校验 API/TS 契约与 `python scripts/build-ui-bundle.py --check`。

## 7. 跨层系统验收、红队安全回归与发布门禁

- [x] 7.1 补齐跨服务端到端与红队自动化验证（输出写入 `var/verify`，不污染 `docs/testing/evidence/`）：覆盖 1) 购物+政策混合并行查询与多步重召回；2) 并发售罄草稿自愈重搜且正文/卡片/Intelligent UI/数据库提案 100% 顺序价格一致、零 `event: reset`；3) 真实多轮指代、跨会话记忆生效/删除与记忆/商品描述提示注入防御；4) 内部知识文档出站抓包物理零外发断言；5) 加购确认继续走 `ProposalConfirmationCaseImpl` 实时复验与防重放。
- [x] 7.2 补充架构决策记录（在 `docs/architecture/decisions.md` 记录 ADR-028：Campus Buyer Agent v5 控制流反转、真相先锁与 Intelligent UI 绑定），并全量执行仓库发布门禁：`python -X utf8 scripts/verify-release.py`（含 DDD 七模块边界与唯一 `GlobalApiExceptionHandler`）、`python scripts/schema_contract.py --check`、`./mvnw clean verify`、Python `python -m pytest -q`、前端 `typecheck`/`test`/`format:check`/`build-ui-bundle.py --check`，汇总真实验证层级与未验证范围。

## Workflow follow-up

- 在用户审阅并确认本 OpenSpec 提案、规格、设计与任务清单后，再以 `$openspec-apply-change` 或明确指令启动分阶段实施。
- 全部阶段实施、业务回归与文档引用同步完成后，按 `docs/development/OPENSPEC.md` 核对验收证据并执行变更归档（`openspec archive campus-buyer-agent-v5`）。
