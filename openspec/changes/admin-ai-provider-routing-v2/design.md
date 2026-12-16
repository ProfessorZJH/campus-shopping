# Design: Admin AI Provider Control Plane V2 (Frozen Cross-Lane Contract)

This document is the **single source of truth** shared across the Python (`ai-service`), Java (7-module DDD + DB migration), and Vue 3 frontend implementation lanes.

---

## 1. Immutable Database Migration (`V20261214_02__ai_provider_catalog_and_compat.sql`)

`V20261214_01__ai_provider_routing.sql` MUST NOT be edited. Add `docs/database/migrations/V20261214_02__ai_provider_catalog_and_compat.sql`:

1. Idempotently add 4 columns to `ai_provider` (via `information_schema.COLUMNS` + `PREPARE/EXECUTE/DEALLOCATE PREPARE`):
   - `extra_headers_json VARCHAR(2048) NOT NULL DEFAULT '{}'` AFTER `remark`
   - `endpoint_paths_json VARCHAR(1024) NOT NULL DEFAULT '{}'` AFTER `extra_headers_json`
   - `compat_options_json VARCHAR(1024) NOT NULL DEFAULT '{}'` AFTER `endpoint_paths_json`
   - `models_synced_at DATETIME(3) NULL` AFTER `compat_options_json`
2. `CREATE TABLE IF NOT EXISTS ai_provider_model`:
   - `id VARCHAR(36) PRIMARY KEY`
   - `provider_id VARCHAR(36) NOT NULL`
   - `model_id VARCHAR(128) NOT NULL`
   - `display_name VARCHAR(128) NOT NULL DEFAULT ''`
   - `capabilities_json VARCHAR(256) NOT NULL DEFAULT '["CHAT_MAIN"]'`
   - `suggested_dimensions INT NULL`
   - `context_length INT NULL`
   - `source VARCHAR(16) NOT NULL DEFAULT 'DISCOVERED'`
   - `manual_override TINYINT(1) NOT NULL DEFAULT 0`
   - `enabled TINYINT(1) NOT NULL DEFAULT 1`
   - `created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)`
   - `updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)`
   - `UNIQUE KEY uk_ai_provider_model(provider_id, model_id)`
   - `KEY idx_ai_provider_model_provider(provider_id, enabled)`
   - `CONSTRAINT chk_ai_provider_model_source CHECK (source IN ('DISCOVERED','MANUAL'))`
   - `CONSTRAINT chk_ai_provider_model_dims CHECK (suggested_dimensions IS NULL OR suggested_dimensions = 0 OR (suggested_dimensions >= 64 AND suggested_dimensions <= 4096))`
3. Update `schema.sql`, `00_r1_schema.sql`, and `database-manifest.json` using `python scripts/schema_contract.py`.

---

## 2. Unified Validation Bounds (All Layers Identical)

| Field | Min | Max | Default |
| :--- | ---: | ---: | ---: |
| `connectTimeoutMs` | `500` | `60000` | `8000` |
| `readTimeoutMs` | `1000` | `300000` | `60000` |
| `firstTokenTimeoutMs` | `1000` | `120000` | `15000` |
| `cbFailureThreshold` | `1` | `20` | `3` |
| `cbCooldownSeconds` | `5` | `3600` | `20` |
| `maxAttempts` | `1` | `10` | `3` |
| `priority` | `1` | `1000` | `10` |
| `weight` | `1` | `1000` | `100` |
| `dimensions` / `suggestedDimensions` | `64` | `4096` | `null` |

### Header & Endpoint Path Security Rules (Enforced in BOTH Java Domain & Python)
- `extraHeaders`: at most 16 entries; header name matches `^[A-Za-z0-9-]+$` (max 64 chars); forbidden names (case-insensitive): `authorization`, `host`, `cookie`, `set-cookie`, `content-length`, `transfer-encoding`, `connection`, `traceparent`, `tracestate`, `x-forwarded-for`, `x-real-ip`, `proxy-authorization`; header value max 256 chars, printable ASCII without `\r`, `\n`, `\0`.
- `endpointPaths`: keys `chatPath`, `embeddingPath`, `rerankPath`, `modelsPath`; empty string means default; non-empty MUST start with `/`, max 160 chars, no `..`, no whitespace, no `://`, no `?` or `#`.
- `compatOptions`:
  - `rerankAdapter`: `"OPENAI_COMPAT"` (default) | `"DASHSCOPE"`
  - `tokenParam`: `"AUTO"` (default) | `"MAX_COMPLETION_TOKENS"` | `"MAX_TOKENS"`
  - `supportsJsonMode`: boolean (default `true`)
  - `supportsStreamUsage`: boolean (default `true`)

---

## 3. Python Internal API Contract (`/v1/internal/providers/*`)

All endpoints require internal auth (`X-Internal-Token` when configured) and NEVER log or return API keys, prompts, completions, or raw upstream error bodies.

### 3.1 Updated `PUT /v1/internal/providers/snapshot`
Each item in `providers[]` adds optional fields with safe defaults:
- `extraHeaders: dict[str, str] = {}`
- `endpointPaths: dict[str, str] = {}` (`chatPath`, `embeddingPath`, `rerankPath`, `modelsPath`)
- `compatOptions: dict[str, Any] = {}` (`rerankAdapter`, `tokenParam`, `supportsJsonMode`, `supportsStreamUsage`)
Widened validation bounds: `readTimeoutMs <= 300000`, `firstTokenTimeoutMs <= 120000`, `cbCooldownSeconds <= 3600`.

### 3.2 Updated `GET /v1/internal/providers/health`
- Excludes `DISABLED` keys from being reported as `HEALTHY` (explicitly reports `state: "DISABLED"` and skips them in active pools).
- `ewmaTtftMs` MUST be `null` (Python `None`) when no samples exist (NEVER `0`).
- Adds per-item fields (default-safe):
  `circuitState` (`"CLOSED"`|`"HALF_OPEN"`|`"OPEN"`), `failuresInWindow` (`int`), `promptTokens` (`int`), `completionTokens` (`int`), `totalTokens` (`int`), `lastSuccessAt` (`str | None`), `lastFailureAt` (`str | None`).

### 3.3 New `POST /v1/internal/providers/discover-models`
Request:
```json
{
  "protocol": "OPENAI_COMPAT",
  "baseUrl": "https://api.deepseek.com/v1",
  "egressProxyUrl": "",
  "apiKey": "sk-...",
  "extraHeaders": {},
  "endpointPaths": {"modelsPath": ""},
  "timeoutMs": 12000
}
```
Response:
```json
{
  "ok": true,
  "httpStatus": 200,
  "totalMs": 312,
  "errorCategory": "",
  "safeMessage": "已发现 2 个模型",
  "models": [
    {
      "modelId": "deepseek-chat",
      "displayName": "deepseek-chat",
      "ownedBy": "deepseek",
      "capabilities": ["CHAT_MAIN"],
      "suggestedDimensions": null,
      "contextLength": 65536
    }
  ]
}
```
3-tier classifier tags (subset of `CHAT_MAIN`, `CHAT_FAST`, `REASONING`, `VISION`, `EMBEDDING`, `RERANKER`):
1. Upstream metadata (`architecture.input_modalities`, `type`, `capabilities`, `context_length`/`context_window`).
2. Deterministic slug regexes (`rerank`, `embed|bge-(?!rerank)`, `-vl|vision|gpt-4o|gemini-2|claude-3|glm-4v|qvq`, `reasoner|-r1|qwq|^o[134]`, `flash|mini|turbo|lite|7b|8b|haiku`).
3. Known suggested embedding dimensions (`bge-m3`→1024, `bge-large`→1024, `text-embedding-3-small`→1536, `text-embedding-3-large`→3072, `text-embedding-v3`→1024, `text-embedding-004`→768).

### 3.4 Updated `POST /v1/internal/providers/probe`
Request adds optional: `dimensions: int | None`, `extraHeaders: dict[str, str] = {}`, `endpointPaths: dict[str, str] = {}`, `compatOptions: dict[str, Any] = {}`.
Response adds: `detectedDimensions: int | None`.
- `VISION` sends a real minimal 1×1 PNG `data:image/png;base64,...` image_url message.
- `EMBEDDING` sends optional `dimensions` and NVIDIA `input_type="query"` / `truncate="END"` when model starts with `nvidia/`, and returns `detectedDimensions = len(embedding)`.
- `RERANKER` honors `endpointPaths.rerankPath` and `compatOptions.rerankAdapter` (`OPENAI_COMPAT` vs `DASHSCOPE`).
- `CHAT_*` honors `compatOptions.tokenParam` (`MAX_COMPLETION_TOKENS` vs `MAX_TOKENS` vs `AUTO`) and treats `reasoning_content` chunks as valid first-token output.

### 3.5 New `POST /v1/internal/providers/playground`
Request:
```json
{
  "capability": "CHAT_MAIN",
  "prompt": "预算300元宿舍护眼台灯推荐",
  "secondText": "",
  "documents": [],
  "imageBase64": "",
  "simulatePrimaryFailure": false,
  "maxTokens": 256,
  "timeoutMs": 20000
}
```
Response:
```json
{
  "ok": true,
  "capability": "CHAT_MAIN",
  "strategy": "PRIORITY_FAILOVER",
  "winningProviderId": "prov-2",
  "winningProviderName": "通义千问备用",
  "winningKeyMask": "sk-****c9d4",
  "winningModel": "qwen-plus",
  "usedEnvFallback": false,
  "ttftMs": 310,
  "totalMs": 1120,
  "tokensPerSec": 42.5,
  "promptTokens": 18,
  "completionTokens": 48,
  "totalTokens": 66,
  "outputPreview": "...",
  "detectedDimensions": null,
  "embeddingSimilarity": null,
  "rerankResults": [],
  "errorCategory": "",
  "safeMessage": "演练成功",
  "hops": [
    {
      "attempt": 1,
      "tierCode": "P1",
      "providerId": "prov-1",
      "providerName": "DeepSeek 主力",
      "keyMask": "sk-****a1b2",
      "model": "deepseek-chat",
      "ok": false,
      "httpStatus": 503,
      "errorCategory": "SIMULATED_FAILURE",
      "safeMessage": "已按演练配置模拟首跳故障并触发自动故障转移",
      "ttftMs": null,
      "totalMs": 1,
      "simulated": true
    }
  ]
}
```
- When `simulatePrimaryFailure=true`, hop 1 is synthetically failed in memory **without mutating** real key cooldowns or circuit breakers, then execution proceeds to the next candidate in `resolve_plan()`.
- Never writes prompts/responses/keys to logs or disk.

### 3.6 New `GET /v1/internal/providers/observability`
Response:
```json
{
  "revision": 12,
  "windowSeconds": 3600,
  "summary": {
    "totalRequests": 42,
    "successRequests": 40,
    "failedRequests": 2,
    "failoverSuccessCount": 3,
    "successRate": 95.2,
    "avgTtftMs": 340,
    "p50TtftMs": 310,
    "p95TtftMs": 680,
    "promptTokens": 12800,
    "completionTokens": 6400,
    "totalTokens": 19200,
    "activeCooldownCount": 1,
    "circuitOpenCount": 0,
    "exhaustedKeyCount": 1
  },
  "errorBreakdown": [{"category": "RATE_LIMIT", "count": 2}],
  "degradedItems": [
    {
      "capability": "CHAT_MAIN",
      "providerId": "prov-1",
      "providerName": "DeepSeek 主力",
      "keyId": "key-1",
      "keyLabel": "主账号",
      "keyMask": "sk-****a1b2",
      "state": "COOLDOWN",
      "circuitState": "CLOSED",
      "cooldownRemainingSec": 18,
      "lastErrorCategory": "RATE_LIMIT",
      "lastHttpStatus": 429,
      "failureCount": 2
    }
  ],
  "recentEvents": [
    {
      "eventId": "evt-...",
      "timestamp": "2026-12-14T07:35:00Z",
      "capability": "CHAT_MAIN",
      "strategy": "PRIORITY_FAILOVER",
      "outcome": "FAILOVER_OK",
      "failoverOccurred": true,
      "totalMs": 1420,
      "ttftMs": 310,
      "promptTokens": 120,
      "completionTokens": 85,
      "winningProviderName": "通义千问备用",
      "winningKeyMask": "sk-****c9d4",
      "winningModel": "qwen-plus",
      "errorCategory": "",
      "attemptsCount": 2,
      "hopsSummary": "DeepSeek 主力(402) → 通义千问备用(200)"
    }
  ]
}
```
Bounded `deque(maxlen=200)` strictly metadata-only (zero prompts/keys/raw error bodies).

---

## 4. Java HTTP API Contract (`/api/v1/admin/ai/*`)

All routes remain strictly admin-only (`requirePlatformAdmin`) and obey `Response<T>` + `api_response_rules.py` + `generate-api-contract.py` + `verify-api-schemas.py`:

| Method | Path | Request DTO | Response `data` DTO |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/admin/ai/providers/models/discover` | `DiscoverAiModelsRequestDTO` | `AiProviderModelDiscoveryResponseDTO` |
| `PUT` | `/api/v1/admin/ai/providers/{providerId}/models` | `SaveAiProviderModelsRequestDTO` | `AiProviderModelCatalogResponseDTO` |
| `POST` | `/api/v1/admin/ai/providers/{providerId}/keys/batch` | `BatchCreateAiProviderKeysRequestDTO` | `BatchCreateAiProviderKeysResponseDTO` |
| `POST` | `/api/v1/admin/ai/routing/{capability}/playground` | `AiRoutingPlaygroundRequestDTO` | `AiRoutingPlaygroundResponseDTO` |
| `GET` | `/api/v1/admin/ai/routing/observability` | — | `AiRoutingObservabilityResponseDTO` |

Plus additive fields on:
- `AiProviderResponseDTO`: `extraHeaders`, `endpointPaths`, `compatOptions`, `modelsSyncedAt`, `enabledModelCount`, `totalModelCount`, `models`
- `CreateAiProviderRequestDTO` & `UpdateAiProviderRequestDTO`: `extraHeaders`, `endpointPaths`, `compatOptions`
- `ProbeAiProviderRequestDTO`: `dimensions`, `extraHeaders`, `endpointPaths`, `compatOptions`
- `AiProviderProbeResponseDTO`: `detectedDimensions`
- `AiKeyRuntimeHealthResponseDTO`: `circuitState`, `failuresInWindow`, `promptTokens`, `completionTokens`, `totalTokens`, `lastSuccessAt`, `lastFailureAt`

### Java Reliability Upgrades
1. `AdminAiProviderCaseImpl.resetHealth`: when `providerId`/`keyId` are blank (capability-level or `ALL` reset), also restore DB `ai_provider_key.status = 'EXHAUSTED' -> 'ACTIVE'` for affected providers (or all providers on `ALL`) before pushing snapshot + calling Python reset!
2. New scheduled reconciler `AiProviderSyncReconcilerJob` (in `trigger/job`, gated by `campus.jobs.enabled=true` and `fixedDelayString="${campus.ai.provider-sync-reconcile-ms:30000}"`) checks Python health `revision < dbRevision` and triggers idempotent `syncSnapshot` so Python restarts self-heal automatically.

---

## 5. Python 6-Bug Remediation Details

1. **Validation bounds**: `main.py` & `provider_router.py` align to `readTimeoutMs <= 300000`, `firstTokenTimeoutMs <= 120000`, `cbCooldownSeconds <= 3600`.
2. **True timeout enforcement**:
   - `execute_stream_complete`: pass `min(first_token_remaining, cand_read_sec)` on initial stream connect/first-chunk wait, and respect `cand_read_sec` rather than overriding with global `llm_timeout_seconds`.
   - `execute_embed`, `reranker.py`, `image_search.py`: pass explicit `timeout=httpx.Timeout(connect=cand_connect_sec, read=cand_read_sec, write=cand_read_sec, pool=cand_connect_sec)` / deadline respecting provider `readTimeoutMs`.
3. **Embedding failover cache isolation**: track `used_primary_model = (cand.upstream_model == primary_model and cand.dimensions == primary_dims)` and NEVER write non-primary failover vectors under primary's Redis cache key; if partial cache hits occurred before failover to a different model, compute all texts cleanly on the failover model rather than mixing vector spaces.
4. **Health accuracy**: exclude `DISABLED` keys from `HEALTHY` pool (`state="DISABLED"`), return `ewmaTtftMs=None` when unsampled, skip `None`/`<=0` in Java min/avg calculations.
5. **Real Vision & Embedding probes + Chat compatibility**: 1×1 PNG `image_url` for `VISION`; `dimensions` + `detectedDimensions` + `nvidia/` fields for `EMBEDDING`; `DASHSCOPE` rerank adapter; `tokenParam` (`MAX_COMPLETION_TOKENS` vs `MAX_TOKENS`) + `reasoning_content` support + `usage_sink` wiring (`stream_options: {"include_usage": true}` when `supportsStreamUsage=true`).
6. **DB-routed Milvus compatibility**: `Settings.validate()` allows `MILVUS_URI` without static env `EMBEDDING_*` when DB-managed providers can supply embeddings, and `resolved_knowledge_backend` / `retrieval.py` consult live embedding availability.
7. **Prometheus metrics**: export `campus_ai_provider_requests_total`, `campus_ai_provider_failovers_total`, `campus_ai_provider_tokens_total`, `campus_ai_provider_degraded_keys` in `observability_prometheus.py`.

---

## 6. Frontend UX Architecture (`frontend/src/`)

- **Vector Vendor Brand Logos (`AiProviderLogo.vue`)**: Declarative `<svg>` brand emblems for `deepseek`, `qwen`, `siliconflow`, `openrouter`, `openai`, `gemini_openai`, `zhipu`, `custom` (zero `v-html`, zero CDN).
- **3-Tab Segmented Control**:
  1. `供应商与密钥池`: 2-col cards with vendor SVG logos, enabled model strip (`模型目录 · 已启用 N/M` + `↻ 拉取` + top model pills), live 1s cooldown countdown ticker, inline `成功/失败/切换` & `lastProbeError`, per-key `复位` button, `⚡ 全池测速` with latency bars, `AiProviderModelDrawer.vue` (slide-over catalog), `AiProviderKeyModal.vue` (`单条添加 | 批量导入`), `AiProviderModal.vue` (draft model fetch + advanced custom headers/paths/compat options).
  2. `能力路由与降级`: Single-row 5-slot bar (with unsaved dirty dot + switch guard), Magpie 65:35 workbench, **`AiModelCombobox.vue`** (capability-filtered enabled models + auto-fill embedding dims + custom entry + inline fetch trigger), `⚡ 全链路测速` with latency comparison bars + "按实测延迟重排", and **`▶ 路由演练`** opening `AiRoutingPlaygroundDrawer.vue` (5-capability live test + Dry-Fail P1 toggle + hop-by-hop failover trace waterfall).
  3. `运行观测与日志` (`AiRoutingObservabilityPanel.vue`): KPI strip, error distribution bar, degraded/cooldown/circuit-open matrix with 1-click per-key reset, recent failover event stream, 5s/15s auto-refresh toggle, plus filtered control-plane audit logs (`AI_PROVIDER_*`, `AI_ROUTING_*`, `AI_HEALTH_RESET`). Also add a concise "AI 路由健康概览" card in `ObservabilityPanel.vue`.
- Replace `window.confirm` with clean inline/custom confirm dialog. Zero `!important` in Section 10 of `backoffice.css`.
