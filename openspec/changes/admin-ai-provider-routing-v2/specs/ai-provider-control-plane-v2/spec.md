# Capability Spec: AI Provider Control Plane V2

## ADDED Requirements

### Requirement: Upstream Model Discovery and Persistent Model Catalog
The platform SHALL allow platform administrators to fetch available models live from any OpenAI-compatible provider's models endpoint (`GET {baseUrl}{modelsPath}`), classify each model into platform capabilities, and persist an enabled model catalog per provider without losing manual administrator overrides on subsequent refreshes.

#### Scenario: Live discovery for a saved provider preserves manual overrides
- **GIVEN** a saved AI provider with at least one `ACTIVE` key and an existing manually overridden model entry (`manualOverride=true`) plus a manually added model (`source='MANUAL'`)
- **WHEN** an administrator calls `POST /api/v1/admin/ai/providers/models/discover` with `providerId`
- **THEN** Java resolves the encrypted key in memory, proxies through Python's SSRF-guarded outbound client to `{baseUrl}{modelsPath}`, classifies discovered models using upstream metadata plus deterministic rules (`CHAT_MAIN`, `CHAT_FAST`, `REASONING`, `VISION`, `EMBEDDING`, `RERANKER`), persists the merged catalog in `ai_provider_model`, updates `ai_provider.models_synced_at`, preserves existing `manualOverride=true` tags and `source='MANUAL'` models, and returns zero plaintext secrets.

#### Scenario: Live discovery for an unsaved draft provider does not persist secrets
- **GIVEN** an administrator configuring an unsaved provider draft in the UI modal with `baseUrl` and transient `apiKey`
- **WHEN** the administrator invokes `POST /api/v1/admin/ai/providers/models/discover` without `providerId`
- **THEN** Python validates SSRF rules, queries upstream `/models`, returns classified model items directly without writing to MySQL, Redis, logs, or `sys_audit`.

#### Scenario: Capability-aware model selection in routing and probing
- **GIVEN** a provider has an enabled model catalog containing chat, embedding, vision, and reranker models
- **WHEN** an administrator selects that provider under the `EMBEDDING` routing tab or opens the provider card probe model selector
- **THEN** matching capability models are prioritized at the top of the searchable combobox (with suggested dimensions auto-filled when empty), and probing a selected model automatically dispatches the probe using that model's capability rather than hardcoded `CHAT_MAIN`.

### Requirement: Provider Compatibility Controls and Batch Key Onboarding
The platform SHALL support validated custom outbound HTTP headers, relative endpoint path overrides, protocol compatibility options, and transactional batch API key import.

#### Scenario: Custom headers and DashScope rerank compatibility
- **GIVEN** a provider configured with `extraHeaders` (e.g., `HTTP-Referer`, `X-Title`), `endpointPaths.rerankPath`, and `compatOptions.rerankAdapter='DASHSCOPE'`
- **WHEN** the provider is saved and synced to Python
- **THEN** Java rejects forbidden header names (`Authorization`, `Host`, `Cookie`, `Content-Length`, `Traceparent`) and CRLF injection or non-relative endpoint paths (`..` or missing leading `/`), persists valid JSON, pushes them in the routing snapshot, and Python sends the validated headers and invokes the DashScope rerank payload/response format on `RERANKER` requests.

#### Scenario: Transactional batch key import
- **GIVEN** an administrator submits up to 50 keys to `POST /api/v1/admin/ai/providers/{providerId}/keys/batch`
- **WHEN** the request contains valid keys and duplicate plaintext entries
- **THEN** Java deduplicates duplicates within the batch, encrypts each unique key with AES-256-GCM in a single short DB transaction, increments monotonic routing `revision` once, pushes one hot-sync snapshot to Python, and returns `createdCount`, `skippedCount`, and masked key records only.

### Requirement: Multi-Capability Live Routing Playground with Failover Trace
The platform SHALL provide an admin-only live routing playground that executes bounded test invocations directly through `ProviderRouter` and returns a hop-by-hop execution and failover trace without persisting prompts or responses.

#### Scenario: Dry-fail primary simulation verifies P1 to P2 failover safely
- **GIVEN** `CHAT_MAIN` has enabled P1 and P2 targets
- **WHEN** an administrator invokes `POST /api/v1/admin/ai/routing/CHAT_MAIN/playground` with `simulatePrimaryFailure=true`
- **THEN** Python simulates a hop-1 failover failure without mutating production circuit breakers or key cooldown state, executes hop-2 against P2, returns structured `hops`, winning provider/keyMask/model, TTFT/total latency, token counts, and truncated output preview, and writes zero prompt/completion content to logs or `sys_audit`.

#### Scenario: Embedding and Vision verification return concrete diagnostic signals
- **GIVEN** an administrator runs playground or probe for `EMBEDDING` or `VISION`
- **WHEN** the upstream succeeds
- **THEN** `EMBEDDING` returns `detectedDimensions` (and cosine similarity when two texts are supplied), and `VISION` transmits a real minimal 1×1 PNG data URI rather than text-only payloads to eliminate false-positive probes on text-only models.

### Requirement: Rolling Runtime Observability, Failover Event Stream and Self-Healing Sync
The platform SHALL expose rolling runtime routing telemetry, sanitized recent failover events, live cooldown countdowns, granular per-key health reset, and automatic background snapshot reconciliation after Python restarts.

#### Scenario: Sanitized failover ring buffer and rolling metrics
- **GIVEN** live AI requests succeed, fail, or fail over across keys/providers
- **WHEN** an administrator queries `GET /api/v1/admin/ai/routing/observability`
- **THEN** Python returns rolling request/success/failover totals, P50/P95 TTFT, token usage captured from upstream `usage`, error category breakdown, active degraded/cooldown/circuit-open items, and up to 200 sanitized recent routing events containing zero prompts, completions, API keys, or raw upstream error bodies.

#### Scenario: Unified timeout enforcement, accurate health aggregation and auto-reconciliation
- **GIVEN** valid upper-bound timeouts (`readTimeoutMs <= 300000`, `firstTokenTimeoutMs <= 120000`, `cbCooldownSeconds <= 3600`, `priority <= 1000`) and mixed key states (`ACTIVE`, `DISABLED`, `EXHAUSTED`)
- **WHEN** snapshots sync, streams execute, embeddings fail over, or Python restarts
- **THEN** Python accepts the unified validation bounds without HTTP 422; pre-first-token stream stalls enforce `first_token_timeout_ms` and per-candidate `read_timeout_ms`; embedding failovers never write backup model vectors under the primary model's Redis cache key; `DISABLED` keys never mask degraded targets as `HEALTHY`; unsampled `ewmaTtftMs` is `null` rather than `0`; capability/ALL health resets also recover `EXHAUSTED` DB keys; and a scheduled reconciler automatically re-pushes the DB snapshot whenever `pythonRevision < dbRevision`.

### Requirement: Offline Vector Vendor Brand Logos
The admin AI provider UI SHALL render crisp, recognizable, offline vector SVG logos for built-in AI providers without using `v-html` or external image hosts.

#### Scenario: CSP-safe declarative SVG brand icons across all views
- **GIVEN** the admin opens `/#/admin/ai-providers` (empty gallery, provider cards, modal preset selector, model drawer, routing targets, playground hops, observability table)
- **WHEN** vendor brand avatars render
- **THEN** each preset (`deepseek`, `qwen`, `siliconflow`, `openrouter`, `openai`, `gemini_openai`, `zhipu`, `custom`) renders a distinct declarative SVG icon component (`AiProviderLogo.vue`) with zero `v-html` directives and zero external network requests.
