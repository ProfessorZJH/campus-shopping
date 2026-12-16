# Tasks: Admin AI Provider Control Plane V2

## 1. Python AI Service (`ai-service/`)
- [x] 1.1 Unify validation bounds (`readTimeoutMs <= 300000`, `firstTokenTimeoutMs <= 120000`, `cbCooldownSeconds <= 3600`) and extend snapshot model with `extraHeaders`, `endpointPaths`, `compatOptions`.
- [x] 1.2 Fix the 6 audited runtime bugs: enforce `first_token_timeout_ms` & per-candidate `read_timeout_ms` across stream/embed/vision/rerank, isolate embedding failover Redis cache, exclude `DISABLED` keys from `HEALTHY` and return `ewmaTtftMs=None` when unsampled, fix `VISION` 1×1 PNG probe & `EMBEDDING` `detectedDimensions`, and relax `Settings.validate()` / `resolved_knowledge_backend` for DB-routed embeddings.
- [x] 1.3 Implement `POST /v1/internal/providers/discover-models` with 3-tier capability classifier (upstream metadata + regex + known embedding dims) and SSRF/header guards.
- [x] 1.4 Support `extraHeaders`, `endpointPaths`, `compatOptions` (`DASHSCOPE` rerank adapter, `tokenParam`, `supportsJsonMode`, `supportsStreamUsage`), `reasoning_content`, and `usage_sink` token accounting.
- [x] 1.5 Implement `POST /v1/internal/providers/playground` (5 capabilities + safe `simulatePrimaryFailure` dry-fail trace) and `GET /v1/internal/providers/observability` (rolling metrics + 200-event sanitized ring buffer + Prometheus `campus_ai_provider_*` gauges/counters).
- [x] 1.6 Add comprehensive pytest unit tests in `ai-service/tests/` covering every bug fix, discovery classifier, DashScope rerank, playground trace, observability ring buffer, and secret redaction.

## 2. Database Migration & Java 7-Module DDD Control Plane
- [x] 2.1 Add immutable migration `docs/database/migrations/V20261214_02__ai_provider_catalog_and_compat.sql` and run `python scripts/schema_contract.py` to update `schema.sql`, `00_r1_schema.sql`, and `database-manifest.json`.
- [x] 2.2 Extend `campus-shopping-api` (`IAdminAiProviderApi` + new/extended DTOs) and `campus-shopping-domain` (model catalog entity, header/path/compat validation, unified bounds).
- [x] 2.3 Extend `campus-shopping-infrastructure` (`IAiProviderDao`, `iaiproviderdao_mapper.xml`, `AiProviderRepository`, `AiProviderGatewayAdapter`) for `ai_provider_model`, provider compat columns, discover-models, playground, and observability proxying.
- [x] 2.4 Extend `campus-shopping-case` (`AdminAiProviderCaseImpl`) for discover+merge preserving `manualOverride`/`MANUAL`, save catalog, transactional batch key import, playground, observability, `EXHAUSTED` DB key restoration on `ALL`/capability reset, and `ewmaTtftMs` null-safe aggregation.
- [x] 2.5 Extend `campus-shopping-trigger` (`AdminAiProviderController`, `AiProviderSyncReconcilerJob`), update `scripts/api_response_rules.py`, regenerate `docs/api/*` and `frontend/src/api/generated.ts`, and expand `AdminAiProviderControlPlaneTest`.

## 3. Frontend Vue 3 Control Plane & Vendor Brand Logos
- [x] 3.1 Create offline declarative SVG `AiProviderLogo.vue` for all 8 presets (zero `v-html`) and replace letter monograms across all views.
- [x] 3.2 Extend `ai-provider-api.ts` and `ai-provider-helpers.ts` for V2 endpoints, model catalog grouping/filtering, batch key parsing, and latency bar helpers.
- [x] 3.3 Build `AiProviderModelDrawer.vue` (slide-over model catalog with live fetch, capability filters, prefix grouping, manual override & add, single-model probe) and `AiModelCombobox.vue` (capability-aware searchable model picker).
- [x] 3.4 Upgrade `AiProviders.vue`, `AiProviderModal.vue`, and `AiProviderKeyModal.vue`: draft & card model fetch, live 1s cooldown countdown, inline key telemetry & per-key reset, batch key import, custom headers/paths/compat advanced controls, one-click full-pool benchmark, and custom confirm dialog.
- [x] 3.5 Upgrade `AiRoutingEditor.vue` and build `AiRoutingPlaygroundDrawer.vue` (5-capability live playground + dry-fail P1 + hop trace waterfall) + `AiRoutingObservabilityPanel.vue` (3rd segmented tab + auto-refresh + audit logs) + `ObservabilityPanel.vue` AI health summary card.
- [x] 3.6 Update Section 10 of `frontend/src/styles/backoffice.css` (zero `!important`), expand `frontend/tests/admin-ai-providers.test.mjs`, rebuild & check UI bundle.

## 4. Integration, Verification & Visual QA
- [x] 4.1 Run all automated verification gates (Python pytest, Maven JUnit + ArchitectureFitnessTest, `schema_contract --check`, `verify-mysql-isolated.py --skip-maven`, API contract/schema verify, `verify-release.py`, frontend format/typecheck/tests/bundle).
- [x] 4.2 Upgrade isolated experimental DB `campus_shopping_exp_20261213` to `V20261214_02`, restart live full-stack daemon, run live E2E API verification, and complete Chromium visual QA audit across all new drawers, vendor logos, and observability tab.
