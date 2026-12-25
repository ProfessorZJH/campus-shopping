# Project GenUI Ω · Phase 00 — 真实模型兼容性与静默降级问题定位报告

> **实测时间**：2026-12-21  
> **实测环境**：本地隔离 MySQL 8.0 + 真实 Java Spring Boot + 真实 Python FastAPI + 真实远程供应商（凭据仅从私有 `.env` 读取，全部日志与报告零密钥/零 Cookie 泄露）

---

## 1. 真实配置供应商兼容性矩阵（实测验证）

| 供应商 / 端点 | 实测模型 | 代理需求 | `Accept-Encoding: identity` | `response_format` 实测表现 | `stream_options.include_usage` | `reasoning_content` | 实测状态 |
| :--- | :--- | :---: | :---: | :--- | :---: | :---: | :---: |
| **DeepSeek**<br/>`https://api.deepseek.com/v1` | `deepseek-chat`<br/>(上游返回 `deepseek-flash`) | 直连可达 | 支持（响应无 `gzip`） | `json_object` 200 OK（852ms）；`json_schema` 实测返回 200（2.9s），按兼容策略跳过 strict `json_schema` 改用 `json_object` 更稳 | **支持**，完整返回 `prompt/completion/total_tokens` | 无 | **36 项全链路通过** |
| **DeepSeek**<br/>`https://api.deepseek.com/v1` | `deepseek-reasoner` | 直连可达 | 支持 | 跳过 `response_format` 避免思考与结构化冲突；默认上限提至 `4096` | **支持**（含 `reasoning_tokens`） | **已适配**：思考期发送 `progress` 心跳并实时响应 `cancel_event` | **单轮流式与 GenUI 实测通过** |
| **Gemini OpenAI-Compat**<br/>`generativelanguage.googleapis.com/v1beta/openai` | `gemini-3.5-flash-lite` | 建议配 `LLM_PROXY=http://127.0.0.1:7890`（直连 1.2–2.0s / 代理 1.3–1.6s） | 支持（响应无 `gzip`） | `json_object` 200 OK；流式 GenUI 无需 `response_format` | **支持**，完整返回 `prompt/completion/total_tokens` | 无 | **8 项跨模型全链路通过（GenUI 解析 100%）** |
| **Gemini OpenAI-Compat** | `gemini-flash-latest` / `gemini-2.5-flash` / `gemini-2.0-flash` | 需代理 | — | `2.5-flash`/`2.0-flash` 上游返回 **HTTP 404 已下线**（提示迁移 `gemini-3.5-flash-lite`/`3.8-flash`）；`gemini-flash-latest` 实测返回 **HTTP 503 高负载 / ReadTimeout** | — | — | **上游不可用（已如实记录，未用 Mock 掩盖）** |
| **Gemini Embedding**<br/>`generativelanguage.googleapis.com/v1beta/openai` | `gemini-embedding-2`<br/>(fallback `gemini-embedding-001`) | `EMBEDDING_PROXY=http://127.0.0.1:7890` | 支持 | Proto3 首条省略 `index=0` 已兼容；1536 维实测 1,203ms 成功 | N/A | N/A | **真实远程向量调用通过** |

---

## 2. 用户此前遇到“未调用真实 LLM / 自动静默降级”的 7 类实证根因

通过代码审计 + 真实请求复现，定位出以下 7 条导致真实模型不可用或静默降级的根因（均已在本阶段修复或显式可观测化）：

### 根因 1（实测复现的阻断性崩溃）：“同店自提”海象运算符短路 `UnboundLocalError: rk`
- **位置**：`ai-service/app/symbolic_verifier.py:133-134`（及 `L72-73` 隐患）。
- **复现**：当用户查询包含“同店自提”并进入 `solve_ranked_candidates` 时，原代码写为 `if sr.recommendations and (best_rk is None or (rk := (...)) < best_rk): best_rk, best_res, best_mid = rk, sr, mid`。首轮 `best_rk is None` 短路 `or`，导致 `rk` 未绑定即被赋值，Python 直接抛出未捕获 `UnboundLocalError`，整轮导购失败。
- **修复**：改为先无条件计算 `rk = (...)`，再判断 `if best_rk is None or rk < best_rk:`；新增 `test_same_store_only_ranked_and_bundle_no_unbound_rk` 回归测试，且 36 项基线中 T13/T14/T24/T26 四个同店自提任务全部真实通过。

### 根因 2（实测复现的静默误杀）：`StreamSecurityBuffer` 误杀否定免责声明触发 `LOCAL_FALLBACK`
- **位置**：`ai-service/app/stream_security.py:29`、`ai-service/app/engine.py:40`、`ShoppingAnswerPolicy.java:25`。
- **复现**：三处正则表达式直接匹配 `完成下单|已支付|已付款` 而无否定前瞻。当真实 LLM 复述安全提示（如“确认后**不会自动完成下单**”、“当前**未支付**”）时，`StreamSecurityBuffer` 中途静默中止流并跳过 `block_parser.finalize()`，使 `plain_text=""` 且 `blocks=[]`，`engine.py:590` 随即抛 `ValueError('回答格式错误')` 被吞成 `LOCAL_FALLBACK`！
- **修复**：统一收紧三处正则增加否定回溯 `(?<!未)(?<!不)(?<!没)(?<!尚未)(?<!不会自动)`，同时保留对正面虚假执行声称（“已为您完成下单并已付款”）的 100% 拦截。

### 根因 3：辅助 2.0s/2.5s 同步调用污染主 LLM 熔断器 + `LLM_PROXY` 缺失 + `max_tokens` 限制
- **位置**：`ai-service/app/provider.py:298-392`、`ai-service/app/intent_parser.py:725-745`、`ai-service/app/config.py:86,238`、`ai-service/app/provider_http.py:757,903-948`。
- **根因**：
  1. `recall_terms`(2.0s)、`query_rewrite`(2.0s)、`assist_intent_constraints`(2.5s) 与主回答共用 `_ProviderCore._llm_breaker`（30s 内 3 次超时即熔断 20s），慢模型或网络抖动会直接打穿主熔断器，使主调用未发请求即抛 `LlmCircuitOpenError` 落入 `LOCAL_FALLBACK`；
  2. `EndpointHttpPool` 仅对 `embed` 注入 `EMBEDDING_PROXY`，`llm_client` 写死 `trust_env=False` 且无 `LLM_PROXY`，需代理访问 Gemini Chat 时必败；
  3. `provider_http.py:757` 硬钳位 `max_tokens <= 2048` 易导致推理模型思考截断；`provider.py` 从未传 `stream_options={"include_usage": True}` 或 `usage_sink`，所有流式调用 Token 用量与实际返回模型名完全丢失；
  4. `provider_stream.py` 在 `reasoning_content` 阶段不检查取消也不发心跳；
  5. `scripts/run-local-live.py` 解析 `.env` 未做 `.strip()` / 去引号，`local_acceptance.py` 猴子补丁丢弃 `**kwargs`。
- **修复**：新增 `affect_circuit_breaker=False` 彻底隔离辅助调用并跳过慢推理模型的短超时辅助调用；新增 `LLM_PROXY` 对称校验与注入；推理模型默认 token 上限提至 4096；流式启用 `include_usage=True`（400/422 自动回退不带 `stream_options`）提取真实 Token 与模型名；思考分片支持 `cancel_check` 与 `on_reasoning_activity` 心跳；修复 `run-local-live.py` 与 `local_acceptance.py`。

### 根因 4：Java `ai.query` 15 秒慢调用熔断误杀健康长流
- **位置**：`campus-shopping-app/src/main/resources/application.yml:91`、`AiGatewayService.java:74`。
- **根因**：Resilience4j `slow-call-threshold-ms` 默认 `15000` ms 且按完整 SSE 流结束计时，健康的长思考/多块流超过 15s 即被记为慢调用并触发 15s 熔断返回 `AI_UNAVAILABLE`。
- **修复**：上调默认值至 `75000` ms（覆盖 `LLM_TIMEOUT_SECONDS=60` 及服务端核验余量）。

### 根因 5：GenUI 解析失败被误判为 LLM 故障或完全不可观测
- **位置**：`ai-service/app/genui_stream.py:610-865`、`ai-service/app/engine.py:590,631`。
- **根因**：① 模型仅输出合法 `:::ui[...]` 块而块外正文为空时，`engine.py:590` 抛 `ValueError` 被吞成 `LOCAL_FALLBACK`；② `GenUiBlockStreamParser` 丢弃畸形 JSON 块时不统计次数、不记录错误码，静默替换为确定性块后仍返回 `mode="LLM", warning=""`；③ 畸形单行指令头会令解析器卡死在 `UI_SKIP` 吞噬整篇后续回复。
- **修复**：有合法 UI 块时自动补齐简短导语不再误判失败；解析器新增 `dropped_block_count` / `parse_errors` 并修复 `UI_SKIP` 恢复逻辑；全部 UI 块丢弃时标记 `answerSource="REAL_LLM_PARSE_FALLBACK"`、`fallbackReason="GENUI_PARSE_FAILED"`、`genUiParseStatus="FALLBACK_BLOCKS"` 并下发明确告警。

### 根因 6：Python/Java 护栏本地模板覆写与规则快路径导致真假模型混淆
- **位置**：`ai-service/app/engine.py:601-603`、`ShoppingAiTurnCoordinator.java:1285-1410`。
- **根因**：① 命中护栏改写或求解器覆写时，内容已替换为本地模板却仍返回 `mode="LLM", warning=""`；② 本地 `RULE_FAST_PATH`（如规格冲突、目录外、零匹配）在已配置真实 LLM 时也返回 `mode="LOCAL_RETRIEVAL_DEMO", warning=""`，前端反而弹出“未接入大语言模型”的错误横幅。
- **修复**：护栏改写显式标注 `answerSource="GUARDRAIL_REWRITE"` + 具体 `fallbackReason` + 非空 `warning`；规则快路径显式标注 `answerSource="RULE_FAST_PATH"` + 具体原因（如 `RULE_FAST_PATH_SPEC_CONFLICT`），与 `LLM_UNCONFIGURED` 严格分离。

### 根因 7：前端漏报 `LOCAL_FALLBACK` 且刷新/断线恢复后降级态 100% 失忆
- **位置**：`frontend/src/pages/Guide.vue:1106,2354`、`frontend/src/components/GuideConversation.vue:467`、`ConversationRepository.java`。
- **根因**：① `Guide.vue` 顶栏 `degradedNotice` 仅判断 `mode === 'LOCAL_RETRIEVAL_DEMO'`，彻底漏掉 `LOCAL_FALLBACK`；② `shouldShowCompletedTrace` 在 `candidateCount===0 && itemCount===0` 时隐藏模式胶囊；③ MySQL `ai_message` 不保存任何 `mode`/`warning`/`diagnostics`，刷新页面或断线恢复后所有降级消息 100% 伪装成真实 LLM。
- **修复**：在 `ai_message.blocks_json` 中向后兼容持久化 `"meta"` 字段（零 DDL 迁移），经 `MessageResponseDTO.diagnostics` 还原至前端；前端顶栏与胶囊统一感知全部 6 类状态。

---

## 3. 六类核心状态修复后可观测性矩阵（实测验证）

| # | 状态类别 | Python `diagnostics` | Java SSE / HTTP / MySQL | 日志记录（脱敏） | 前端 UI 呈现 | 实测证据 |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | **真实 LLM 成功** | `answerSource="REAL_LLM"`, `genUiParseStatus="OK"`, `llmCalls>=1`, `model`, `providerHost`, `prompt/completion/totalTokens` | `mode="LLM"`, `blocks_json.meta` 持久化并经 `GET /messages` 原样回读 | Python `ai_turn_outcome` + Java `ai_turn_completed` | 正常展示穿插 GenUI 块，无降级告警 | DeepSeek 31 轮 + Gemini 7 轮实测通过 |
| **2** | **真实 LLM 成功但 GenUI 解析失败** | `answerSource="REAL_LLM_PARSE_FALLBACK"`, `fallbackReason="GENUI_PARSE_FAILED"`, `genUiParseStatus="FALLBACK_BLOCKS"`（部分丢块为 `PARTIAL_DROPPED`）, `droppedBlockCount>=1` | `mode="LLM"`, `warning` 明确提示结构化 UI 解析失败改用权威卡片，落库持久化 | `dropped_blocks>=1` + `genui_parse_status` | 胶囊显示 `模型文本·兜底卡片` / `部分UI块已跳过` + 顶栏提示 | `test_phase00_runtime_baseline.py` + 36 任务实测 T13 (`PARTIAL_DROPPED`) |
| **3** | **供应商调用失败** (400/401/429/5xx/连接异常) | `mode="LOCAL_FALLBACK"`, `answerSource="LOCAL_FALLBACK"`, `fallbackReason="UPSTREAM_HTTP_401"`/`400`/`429`/`5XX`/`UPSTREAM_CONNECT_ERROR`, `upstreamHttpStatus` | 透传 `mode="LOCAL_FALLBACK"` + 含原因码 `warning` + `diagnostics` 落库 | Python `dependency_failed` + `ai_turn_outcome` + Java `ai_turn_completed` | 顶栏显示降级横幅 + 胶囊显示 `模型故障·本地兜底`（刷新后不丢失） | DeepSeek 错 Key 实测 `UPSTREAM_HTTP_401`；Gemini 错 Key 实测 `UPSTREAM_HTTP_400` |
| **4** | **本地推荐降级 / 规则快路径 / 护栏改写** | 明确区分 `LLM_UNCONFIGURED`、`RULE_FAST_PATH`（含子码）、`GUARDRAIL_REWRITE`（含子码）、`LOCAL_FALLBACK` | 全量落库 `blocks_json.meta` 并透传至前端 | `answer_source` + `fallback_reason` 明确分离 | 分别展示 `基础检索降级模式` / `规则快路径` / `实时核验改写` / `模型故障·本地兜底`，不再误报 | 36 项基线 T31/T32/T36 + 单测全覆盖 |
| **5** | **用户主动取消** | `cancel_event` 实时中断流（含 `reasoning_content` 思考期），释放并发门控 | 置位 `CANCEL_REQUESTED`，释放 600s 租约，不落脏库，SSE 发 `event: cancelled` (`AI0007`) | 受控取消码 `AI0007` | 保留已流式片段 + `已停止生成` 标记 | DeepSeek & Gemini 实测 `cancelled / AI0007`（24.5ms / 25.7ms） |
| **6** | **连接中断或超时** | 上游超时归因 `UPSTREAM_TIMEOUT` 显式降级；客户端断连立即置位 `stopped` | `SseEmitter.onTimeout` 发送结构化 `event: error` (`AI0001` + `traceId`) 后关流；Java 90s 网关超时返 `event: error` | `ai_dependency_failed` + `traceId` | `api.js` 95s 空闲超时明确报错 `TIMEOUT`，断连触发 `recoverAfterDisconnect` 恢复并保留真实降级标记 | 回归测试 + 静态契约验证通过 |
