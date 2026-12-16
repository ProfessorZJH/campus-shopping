# Proposal: Admin AI Provider Control Plane V2 (Model Discovery, Live Playground, Observability & Compatibility)

## Why

Phase 1 (`admin-ai-provider-routing`) delivered encrypted 1:N multi-key provider pools, 5-capability routing policies, and atomic hot-sync to Python `ai-service`. However, comparing against open-source benchmarks (**CC Switch**, **Cherry Studio**, **LobeChat**, **Magpie**, **New-API**, **LiteLLM**) and auditing our live 5-capability pipeline surfaced concrete operational and reliability gaps:

1. **Blind model entry**: Admins currently type model slugs manually or rely on 2-3 hardcoded preset suggestions, with no live `/v1/models` discovery, capability auto-classification, or enabled model catalog feeding routing pickers.
2. **No live routing verification**: Admins cannot test a configured capability policy end-to-end (including verifying P1→P2 failover, Milvus embedding dimensions, vision input, or reranker scoring) without impacting real shopper traffic.
3. **Buried telemetry & missing failover visibility**: Backend runtime fields (`cooldownRemainingSec`, `successCount`, `failureCount`, `failoverCount`, `lastProbeError`) and per-key reset are not surfaced effectively; there is no rolling failover event stream, P50/P95 TTFT, token usage accounting, or Prometheus integration.
4. **Real-world vendor incompatibilities & 6 pipeline bugs**: Hardcoded `/rerank` breaks DashScope native rerank; missing custom HTTP headers block OpenRouter `HTTP-Referer`/`X-Title`; Java/MySQL vs Python validation upper bounds drift causing HTTP 422 sync degradation; `first_token_timeout_ms` is not enforced during pre-first-token socket stalls; embedding failover can poison Redis cache keys; `DISABLED` keys & `ewmaTtftMs=0` distort health status; `VISION` probe uses text-only `"hi"` instead of an image; Python restarts lack automatic background snapshot re-sync.
5. **Visual identity & key-pool ops**: Provider presets use plain letter monograms instead of recognizable vector vendor brand logos, and multi-key onboarding lacks batch key import and one-click batch latency benchmarking.

## What Changes

- **Upstream Model Discovery & Catalog (`P0`)**:
  - Immutable migration `V20261214_02__ai_provider_catalog_and_compat.sql` adding `ai_provider_model` table and `extra_headers_json`, `endpoint_paths_json`, `compat_options_json`, `models_synced_at` on `ai_provider`.
  - Live `/v1/models` discovery endpoint (for both saved providers and unsaved modal drafts) with 3-tier capability auto-tagging (`CHAT_MAIN`, `CHAT_FAST`, `REASONING`, `VISION`, `EMBEDDING`, `RERANKER`, suggested dimensions, context length) that preserves manual overrides on refresh.
  - Slide-over **Model Catalog Drawer** + capability-aware searchable **`AiModelCombobox`** feeding routing targets and capability-accurate provider card probes.
- **Provider Compatibility, Batch Pool Ops & 6 Pipeline Bug Fixes (`P0`)**:
  - Custom validated HTTP headers (`extraHeaders`, with OpenRouter 1-click template), relative `endpointPaths` overrides, and `compatOptions` (`rerankAdapter`: `OPENAI_COMPAT` | `DASHSCOPE`, `tokenParam`, `supportsJsonMode`, `supportsStreamUsage`).
  - Batch key import (`POST /providers/{providerId}/keys/batch`), live 1-second cooldown countdowns, inline key telemetry & per-key instant reset, and one-click full-pool & full-chain latency benchmarking.
  - Unify validation bounds across MySQL/Java/Python/UI; enforce `first_token_timeout_ms` & per-candidate `read_timeout_ms`; isolate embedding failover Redis caching; fix `DISABLED` key health & `ewmaTtftMs=None`; send real 1×1 PNG on `VISION` probe & return `detectedDimensions` on `EMBEDDING` probe; add background sync reconciler for Python restarts.
- **Live Routing Playground & Observability Tab (`P1`)**:
  - Slide-over **Routing Playground & Failover Trace Drawer** (`POST /routing/{capability}/playground`) supporting all 5 capabilities, optional `simulatePrimaryFailure` dry-fail mode (no prod circuit-breaker mutation), hop-by-hop trace waterfall, TTFT/tok/s/token/dimension outputs, strictly ephemeral (zero prompt/secret persistence).
  - 3rd segmented tab **运行观测与日志** (`GET /routing/observability`) backed by Python bounded in-memory rolling metrics & 200-event sanitized ring buffer (zero prompts/keys), wired into `usage_sink`, Prometheus `/metrics`, and `ObservabilityPanel.vue`.
- **Vector Vendor Brand Logos**:
  - Offline, CSP-safe declarative SVG `AiProviderLogo.vue` component for DeepSeek, Qwen, SiliconFlow, OpenRouter, OpenAI, Gemini, Zhipu, and Custom gateways (zero `v-html`).

## Non-Goals

- Multi-tenant external API reselling, user virtual keys, or USD billing ledger reconciliation.
- Browser-direct upstream API calls (all secrets and outbound egress stay strictly server-side).
- Persisting prompts, completions, or raw upstream error bodies to database or audit logs.

## Impact

- **Database**: New immutable migration `V20261214_02__ai_provider_catalog_and_compat.sql`; `V20261214_01` remains untouched.
- **Python `ai-service`**: `provider_router.py`, `provider_http.py`, `provider_stream.py`, `provider.py`, `reranker.py`, `image_search.py`, `retrieval.py`, `config.py`, `observability_prometheus.py`, `main.py`.
- **Java 7 Modules**: `api` (new & extended DTOs/endpoints), `domain`, `case`, `infrastructure`, `trigger` (Controller + background sync reconciler), `app` (schema/tests), regenerated `docs/api/*` and `frontend/src/api/generated.ts`.
- **Frontend**: `AiProviderLogo.vue`, `AiProviderModelDrawer.vue`, `AiModelCombobox.vue`, `AiRoutingPlaygroundDrawer.vue`, `AiRoutingObservabilityPanel.vue`, updated `AiProviders.vue`, `AiProviderModal.vue`, `AiProviderKeyModal.vue`, `AiRoutingEditor.vue`, `ObservabilityPanel.vue`, `backoffice.css`.
