# AI SSE 独立协议（v2）

`POST /api/v1/ai/chat/stream` 与 `GET /api/v1/events/stream` 是独立的 `text/event-stream` 入口，不纳入普通 `Response<T>` 路由生成。`POST /api/v1/ai/chat/stream` 仍要求登录、同源 Session Cookie、CSRF 头和 `ChatRequestDTO` JSON，并共享 AI 用户/全局限流；Java 到 Python 的受控桥接入口为 `POST /v1/query/stream`，只接受 Java 服务密钥。

## 0. 两阶段硬隔离原则（SSE 建流前 vs 建流后）

1. **建流前（响应头未提交）**：
   - `POST /api/v1/ai/chat/stream`：未登录（`401/A0004`）、参数校验失败（`400/0002`）、停机排水（`503/0003`）、单用户并发流超限（默认 4 条）或线程池饱和（`429/AI0006`，附 `Retry-After: 3` 与 `Cache-Control: no-store`）直接抛出 `AppException`，由 `GlobalApiExceptionHandler` 返回标准 `application/json` `ErrorResponse`（含 `traceId`），不再建立空 `SseEmitter` 返回 HTTP 200。
   - `GET /api/v1/events/stream`：未登录（`401/A0004`）、停机排水（`503/0003`，附 `Retry-After: 5`）、全局连接上限（`429/A0007`，附 `Retry-After: 5`）统一返回标准 `application/json` `ErrorResponse`；即使请求头携带 `Accept: text/event-stream`，错误响应仍强制输出 `application/json`（避免二次 406）。
2. **建流后（已提交 `text/event-stream`）**：
   - 流执行期捕获业务/系统/下游异常一律通过流内结构化 `event: error`（`AiStreamEndpoint` 与 `RealtimeEventEndpoint` 均附 `code`、`info`、`traceId`）通知客户端并 `complete()`，绝不二次修改已提交的 HTTP 状态码；客户端主动断连 `IOException` 仅静默注销并 `complete()`。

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
- `cancelled`：当前轮次已观察到 `CANCEL_REQUESTED`，不会提交消息或提案；`code` 与 `errorCode` 均为 `"AI0007"`（`ResponseCode.AI_TURN_CANCELLED`），`info` / `errorMessage` 为 `"本轮导购已停止"`，`data` 为 `null`，并附 `traceId`。
- `error`（替代原 `failed`）：流执行期捕获 `AppException` / `RuntimeException` / `Error` 时发送结构化错误帧，除 `schemaVersion`/`seq`/`revision`/`conversationId`/`mode`/`data: null` 外包含标准错误字段 `code`、`info`、`errorCode`、`errorMessage` 与 `traceId`；错误码仅限 `ResponseCode` 白名单业务码（未知异常映射为 `"0001"`），绝不回显下游正文、SQL、URL、堆栈、提示词或凭据。（前端兼容监听 `error` 与历史 `failed` 事件。）
  ```json
  {
    "schemaVersion": 2,
    "seq": 9,
    "revision": 1,
    "conversationId": "conv-123",
    "mode": "FULL_RESPONSE",
    "data": null,
    "code": "AI0001",
    "info": "智能服务暂不可用，普通购物不受影响",
    "errorCode": "AI0001",
    "errorMessage": "智能服务暂不可用，普通购物不受影响",
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736"
  }
  ```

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
