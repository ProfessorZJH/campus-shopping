# AI SSE 独立协议（v2）

`POST /api/v1/ai/chat/stream` 是独立的 `text/event-stream` 入口，不纳入普通 `Response<T>` 路由生成。它仍要求登录、同源 Session Cookie、CSRF 头和 `ChatRequestDTO` JSON，并共享 AI 用户/全局限流。Java 到 Python 的受控桥接入口为 `POST /v1/query/stream`，只接受 Java 服务密钥。

## 1. Java → 前端 SSE v2 信封与事件规范

所有面向前端的 SSE 事件均采用统一 JSON 信封：

```json
{
  "schemaVersion": 2,
  "seq": 1,
  "revision": 1,
  "conversationId": "conv-...",
  "mode": "FULL_RESPONSE | STREAMING",
  "data": {},
  "errorCode": null
}
```

- `schemaVersion`：固定为 `2`。
- `seq`：单次流连接内严格单调递增的事件序号（自 `1` 起），在连接级发送锁内分配。
- `revision`：文本/预览修订代次，初始为 `1`；每次发出 `reset` 事件时严格 `+1`，后续 `delta` / `completed` 延续新 `revision`。前端必须丢弃 `revision < activeRevision` 的迟到旧帧。

支持的事件类型：

- `started`：表示已接受轮次并建立租约，`mode` 为 `FULL_RESPONSE`，`data` 为 `null`。
- `stage`：`data` 为 `{ "stage": "recall" | "generating" | "verifying" }`。
- `proposal_preview`：`mode` 为 `STREAMING`，`data` 为 `{ "items": ProposalItemResponseDTO[], "preview": true, "verificationStage": "SNAPSHOT", "commitReady": false }`。仅表示经 Java 当前报价与库存快照过滤的只读预览，不具备成交/加购提交效力；真实确认仍以 `completed` 落库提案为准。
- `progress`：`data` 为 `{ "bytes": number }`，只表示供应商已读取的受控字节数，不包含模型正文。
- `delta`：`mode` 为 `STREAMING`，`data` 为 `{ "text": string }`，携带通过安全缓冲检验的增量正文。
- `reset`：`mode` 为 `STREAMING`，信封 `revision` 严格 `+1`，`data` 为：
  ```json
  {
    "reason": "STREAM_RECONCILED | FAKE_EXECUTION_BLOCKED | JAVA_STREAM_GUARD_ABORTED | FINAL_ANSWER_RECONCILED | PREVIEW_INVALIDATED",
    "clearPreview": true,
    "replacementText": "最终已校验安全正文"
  }
  ```
  当 Python 安全缓冲中止、上游流异常降级、Java 跨分片敏感窗拦截或终态 `buildSafeAnswer` 正文/提案复核与已发流不一致时下发；前端原子替换当前流式正文为 `replacementText`，并在 `clearPreview !== false` 时立即清空预览卡片，不重新挂载气泡。
- `completed`：`data` 为现有 `ChatResponseDTO`，作为终态权威结果。
- `cancelled`：当前轮次已观察到 `CANCEL_REQUESTED`，不会提交消息或提案；`errorCode` 为 `"CANCELLED"`，`data` 为 `null`。
- `failed`：仅返回白名单安全 `errorCode`（`data` 为 `null`），绝不回显下游正文、SQL、URL、堆栈、提示词或凭据。

## 2. Python → Java 桥接与先检后发安全缓冲（`POST /v1/query/stream`）

- **先检后发缓冲（`StreamSecurityBuffer`）**：
  - 前瞻窗口 `LOOKAHEAD_CHARS = 64`、`LOOKAHEAD_MAX_BYTES = 256`、`HOLD_CAP_CHARS = 128`、`MAX_HOLD_SECONDS = 1.5`。
  - 合并检测 PII（手机号/身份证/邮箱/固话）、密钥与凭据（`Bearer`、`sk-`、`rk-`、`pk-`、`nvapi-`、服务 URL、6 位取件码/验证码）、异常堆栈、虚假交易执行声称（`已下单`/`完成支付` 等）以及本轮非公开文档真实标题集合。
  - 仅在 `len(pending) > lookahead` 且未命中敏感规则或敏感前缀嫌疑时安全刷出前缀；一旦命中立即中止流式透传，并在终态下发独立 `event: reset`（`schemaVersion: 2`、`revision` 递增、`reason`、`clearPreview: true`、`replacementText`）。
  - 本轮存在非公开内部引用（`has_non_public_citation`）时，禁止实时透传未全检 LLM 草稿，改由全检后统一分块或安全模板下发。
- **Java 零延迟尾窗快检与终态对账**：
  - `AiSseStreamParser` 同时解析标准 `event: reset` 与向后兼容旧版 `event: delta`（`reset: true`）。
  - `ShoppingAiTurnCoordinator` 采用零延迟直通 + 64 字已发尾窗 `emittedTail` 快检（不叠加二次 hold-back 缓冲）：一旦跨分片命中敏感诊断或虚假执行规则，或终态 `buildSafeAnswer` 与已发正文/预览不一致，立即中断后续增量透传、记录脱敏告警日志 `ai_stream_gate_bypass_triggered`（绝不打印敏感正文），并经 `reset` 事件下发 `reset(clearPreview=true, replacementText=safeText)`。
- **前端 SSE 行解析规范**：
  - `frontend/src/services/api.js` 严格遵循 WHATWG SSE 规范，仅剥离 `data:` 后的单个可选前导空格，保留增量文本中的合法前导/尾随空格。

取消请求通过 `/api/v1/ai/conversations/{conversationId}/turn/cancel` 写入跨实例状态；Java 在供应商进度/增量回调和提交前复核该状态，断线不自动重发，恢复使用状态查询和历史结果。
