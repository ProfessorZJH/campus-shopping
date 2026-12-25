# Proposal

## Why

当前校园智能导购链路仍停留在“Java 正则盲盒预召回 + Python 11 个正则罐头拦截 + 丢弃 `assistant` 历史的单轮 JSON 填表 + 事后覆盖排序与 `event: reset`”的旧管道模式。这导致三大核心体验与维护危机：
1. 模型丧失真实多轮记忆与自主探索能力（搜偏无法重召回、跨店/凑单/政策混合诉求易被正则误杀）；
2. 正文流、预热卡片、求解器覆写与终态提案存在四套真相源，引发“正文说 A 第一、卡片排 B 第一”与半途清屏闪烁；
3. 上游推理流 `reasoning_content` 被丢弃为心跳字节计数，前端只能展示写死的三段假进度条；且三端累积了超过 6,000 行冗余正则与冲突协议（`genui-v2` 与 `genui-omega-v1`）。

本变更旨在以 **Campus Buyer Agent v5** 彻底推翻旧单轮管道，在严守交易权属、零长事务与内部知识零外发三条底线的前提下，落地原生多步 Tool-Calling 循环、真相先锁协议、安全双轨记忆与透明思考流，同时保留当前分支已迁移的 **Intelligent UI（QuickJS-NG WASM）** 交互画布并将其接入权威真相锁。

## What Changes

- **原生 Tool-Calling 循环与 Java 权威工具网关（Phase 1）**：
  - **BREAKING**：废除“Java 正则预召回 300 SKU + Python 单轮 JSON 填表 + 11 个正则罐头拦截”的旧执行管道；
  - 将 Python `ai-service` 重构为无状态原生 OpenAI `messages[]` + `tools[]` Agent Runtime，支持并行/多轮工具调用（受最大轮次、调用次数与 `X-Deadline-Ms` 截止时间约束）；
  - 在 Java 侧新增内部只读/草稿工具网关 `AgentToolGateway`，提供最小正交 6 工具内核：`search_catalog`、`get_sku_details`、`search_policy`、`get_user_context`、`simulate_cart_plan`、`commit_recommendation_draft`；
  - 在 `search_policy` 的 Java 出站边界施加物理零外发气闸：命中 `external_allowed=0` 内部文档时剥离正文、标题与切片，仅回传不透明脱敏句柄。
- **真相先锁协议与 Intelligent UI 权威绑定（Phase 1–2）**：
  - **BREAKING**：废除 `genui-v2`（`:::ui[...]` 正则围栏流）与 `genui-omega-v1` 协议；废除投机性预热卡片 `_stream_preview` 与暴力 `event: reset` 清屏机制；
  - 建立 `Draft-First, Narrate-Second` 铁律：推荐类回复开讲正文前必须调用 `commit_recommendation_draft`，由 Java/MySQL 实时复验价格、库存、营业状态、单提案限额与预算并签发不可变有序 `LockedDraftSnapshot`（`#1, #2, ...`）；售罄/超预算即时反馈模型自动二次寻源；
  - 常规导购与规则回复采用 4 种强类型数据驱动原生 Vue Artifact（推荐货架、对比表、订单卡、规则引用卡）；**保留并升级当前分支的 Intelligent UI（QuickJS-NG WASM）作为开放式交互画布**，强制绑定已锁定的 `LockedDraftSnapshot` 权威数据（零自造价格/库存/排序漂移）。
- **安全双轨记忆：真实多轮脉络 + 跨会话受控偏好图谱（Phase 2）**：
  - 恢复原生交替 `user` / `assistant` 对话历史，废除丢弃 `assistant` 消息与仅保留 2~3 条的截断补丁；落库折叠式已核验轮次账本（`turn_summary_json`）与滑动摘要，避免重放冗长原始工具 JSON；
  - 升级历史权限核验为按引用文档粒度校验，兼顾撤权隔离与对话连贯性；
  - 新增 1 份不可变迁移引入 `ai_user_preference_memory`（跨会话受控结构化偏好槽位，白名单枚举/受控词元校验，杜绝自由文本指令注入）与前端可见/可删的 Memory Chips。
- **透明买手思考流与 SSE v3 协议（Phase 1–2）**：
  - **BREAKING**：流式通道收敛为 SSE v3 的 6 种正交事件（`thought_delta`、`tool_call`、`tool_result`、`artifact_locked`、`answer_delta`、`done`/`error`），废除假进度条与单调 `stageRank` 死锁；
  - 透传经 `StreamSecurityBuffer` 实时脱敏的上游 `reasoning_content` 与多步工具调用实况，前端以可折叠“买手思考与核验过程”抽屉呈现，非推理模型自动退化为真实工具时间轴。
- **旧代码分阶段全量清理（Phase 3）**：
  - 在灰度切流与全链路验证通过后，移除 `intent_parser.py`、`genui_stream.py`、`genui_omega.py`、旧兼容薄层、`CandidateResolver.java`、旧 `GenUiBlockHydrator.java` 中 `genui-v2`/`Omega` 逻辑、以及前端 `Omega` 冗余文件；保留并瘦身 `symbolic_verifier.py` 为确定性凑单计算算子，完整保留 Intelligent UI 沙箱组件。

## Capabilities

### New Capabilities
- `agent-tool-loop`: 原生多轮 Tool-Calling 导购循环、最小正交 6 工具内核、Java 只读/草稿权威工具网关与内部知识文档物理零外发气闸。
- `agent-truth-lock`: 先锁真相后作答（`commit_recommendation_draft`）单真相源协议、实时缺货自愈重搜、4 类原生锁定 Artifact 及 Intelligent UI 权威绑定。
- `agent-multi-turn-memory`: 原生 `user`/`assistant` 真实多轮对话与折叠账本、引用粒度权限纪元校验、防提示注入的跨会话结构化偏好记忆（Memory Chips）。
- `agent-transparent-stream`: 透明买手思考流（脱敏 `reasoning_content` + 真实多步工具遥测）与 SSE v3 6 事件协议、前端可折叠决策轨迹抽屉。

### Modified Capabilities
- （无既有 `openspec/specs/` 基线能力；既有已接受规则以 `AGENTS.md`、ADR-025/026/027、SDD-AI-RECALL-07、SDD-AI-HYBRID-08、SDD-REDIS-12、SDD-AI-STREAMING-13 为上游约束，本变更保留并显式承接其安全、事务、租约与 DDD 七模块边界。）

## Impact

- **不可动摇的工程不变量（全阶段强制核验）**：
  1. 交易写权限 100% 归属 Java/MySQL（Agent 工具零写库权限，加购仍走用户显式确认 `ProposalConfirmationCaseImpl`；`RecommendationPolicy` 6 条交易护栏在草稿锁定时 100% 强制执行）；
  2. AI 长调用绝不持数据库事务或行锁（延续 `Propagation.NEVER` 与 600 秒 `turn_token` 分布式租约，单次 Tool RPC 仅做毫秒级无锁只读查询，终态单短事务原子落库）；
  3. 内部知识文档（`external_allowed=0`）物理零外发（在 Java 工具网关出站前剥离原文，且经由 `StreamSecurityBuffer` 与出站审计双重防线守卫）；
  4. 严守小傅哥 DDD 七模块结构、`types`/`api` 零 Spring 依赖、唯一 `GlobalApiExceptionHandler` 与标准 HTTP/错误码契约（ADR-027）、`VECTOR_BACKEND=exact|milvus` + `campus_ai_ro`（ADR-026）。
- **受影响模块与文件**：
  - `ai-service/app/`: 新增 `agent_loop.py`、`tool_schemas.py`、`tool_rpc_client.py`；重构 `provider.py`、`provider_http.py`、`provider_stream.py`、`main.py`、`intelligent_ui.py`；瘦身 `symbolic_verifier.py`；Phase 3 移除 `intent_parser.py`、`intent_llm.py`、`slot_tracker.py`、`constraint_solver.py`、`genui_stream.py`、`genui_omega.py`。
  - `campus-shopping-{api,trigger,case,domain,infrastructure,app}`: 新增 `AgentToolGateway`、内部工具 RPC 端点、`AgentTurnOrchestrator`、`ArtifactDraftAssembler`、用户偏好记忆领域服务与 DAO；更新 `AiStreamEndpoint`、`AiSseStreamParser`、`ShoppingAiController` 与 DTO/OpenAPI/TS 契约；新增 1 份不可变数据库迁移 `V20261224_01__agent_v5_memory_and_turn_ledger.sql` 并同步 `schema_contract.py`。
  - `frontend/src/`: 拆解重构 `Guide.vue` 与 `GuideConversation.vue`，新增 `BuyerThoughtTrace.vue`、`MemoryChipsBar.vue` 与 4 类锁定态 Artifact 渲染器；保留并改造 `frontend/src/genui/iui/**` 绑定 `LockedDraftSnapshot`；Phase 3 清理 `Omega*` 与 `genui-v2` 冗余代码。
- **可观察验收标准**：
  - 真实多步探索：模糊/冲突/混合（购物+售后）诉求能自主触发多轮并行工具调用并在缺货/超预算时自愈重搜，零正则罐头拦截；
  - 真相零漂移：任意推荐轮次中，正文 `[#1..#N]` 顺序、前端卡片顺序、Intelligent UI 数据集及 `ai_proposal` 持久化顺序与实时价格 100% 一致，全程零 `event: reset`；
  - 真实多轮与防注入记忆：追问指代上轮 assistant 推荐可准确响应；跨会话记忆仅存储受控白名单槽位，尝试向记忆或商品描述注入改价/提权指令全部被拦截无效；
  - 透明思考与零外发：推理模型真实 `reasoning_content` 与工具轨迹可流畅流式展示与折叠；内部知识文档外发抓包断言零字节泄漏；
  - 全量工程门禁：`verify-release.py`（含 DDD 边界与唯一异常处理器）、`schema_contract.py --check`、API/TS 契约生成与校验、Java 单元/集成测试、Python `pytest`、前端 `typecheck`/`test`/`build-ui-bundle.py --check` 全部诚实通过。
