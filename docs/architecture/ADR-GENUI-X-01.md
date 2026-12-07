# ADR-GENUI-X-01: Streaming Generative UI Dual-Layer Architecture

- **Date**: 2026-12-07
- **Status**: Accepted (Synthesized from 3 Independent Competitive PoCs + Anonymized Blind Judge `W1-BLIND-JUDGE-R2`)
- **Branch**: `codex/genui-x` (base `a7a88b3`)

## Context

`campus-shopping` runs Spring Boot 3.4.3 / JDK 17 (DDD Hexagonal), Python FastAPI (`ai-service/`), and Vue 3.5.45 TypeScript bundled as a single CSP-strict IIFE (`frontend/ui.bundle.js`, ~668 kB). Hard platform invariants include:
- Strict CSP (`script-src 'self'; style-src 'self'`), zero `unsafe-eval`, and automated zero `v-html` gate.
- Java/MySQL is the sole authoritative source for SKU prices, stock, merchant eligibility, permissions, and transactional Proposal confirmation (`turn_token` 600s lease, short commit tx).
- Existing SSE v2 envelope (`schemaVersion: 2`, `seq`, `revision`, `reset`, `started`, `stage`, `proposal_preview`, `progress`, `delta`, `completed`, `cancelled`, `failed`).

## Competitive PoC Evidence (5 Scenarios, 7B UTF-8 Stream, 10k-Node Stress, 8 Security Vectors)

Baseline = verbose nested JSON with inline product facts (`7,775 B` / `3,174` est. tokens across S1–S5).

| Candidate (Blind Alias) | 5-Scenario Wire / Tokens | 7B First-UI Avg (S1) | 10k Parse P50 | 1-Node Patch P50 | 10k Heap Delta | Security | LOC | Blind Score |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **A**: json-render SpecStream JSONL (`Gamma`) | 5,191 B (-33.2%) / 2,282 tok (-28.1%; **S4 +41.7% worse**) | 24.95% (25.45%) | 25.04 ms | 1.90 µs (13,191x) | 16.46 MB | 8/8 | **330** | 7.88 |
| **B**: OpenUI Compact DSL (`Alpha`) | 2,255 B (-71.0%) / 896 tok (-71.8%) | **23.54% (18.63%)** | 24.46 ms | **1.30 µs (18,817x)** | **8.91 MB** | 8/8 | 1,489 | **8.47** |
| **C**: A2UI Surface/DataModel + Compact Hybrid (`Beta`) | **1,712 B (-78.0%) / 593 tok (-81.3%)** | 42.87% (19.00%) | **21.95 ms** | 4.60 µs (4,773x; **1 Vue render/10k**) | 119.30 MB (⚠️ eager refs) | 8/8 | 1,647 | 7.00 |

## Decision: Synthesized Dual-Layer Architecture ("GenUI-X")

Reject single-format end-to-end coupling and avoid multi-megabyte third-party UI runtime packages (`@copilotkit/vue` 8.8 MB, `@json-render/*+zod` 7.9 MB, `@openuidev/*+zod` 7.7 MB). Adopt a zero-runtime-dependency three-layer architecture:

1. **Layer 1 — LLM → Python FastAPI (GenUI Compact Tagged-DSL + Dual-Format Normalizer)**:
   - Line-oriented hoisted tagged-DSL (`id = Component key="val" sku=$sku-tea-01 children=[a,b]`, plus `@patch id key="val"` and `@remove id` for multi-turn partial updates), eliminating positional column-shift bugs while preserving **75%–85%+ token compression** via `$ref` authoritative DataModel separation (LLM never emits prices, stock, URLs, or full merchant/product facts).
   - Python parses incrementally per newline (fixing S5 batch stalls), runs `StreamSecurityBuffer` + auto-normalizer (also accepting legacy/JSONL fallback), and emits typed flat delta ops. Raw LLM syntax never crosses to Java or the browser.
2. **Layer 2 — Python → Java Spring Boot → Browser (SSE v2 `ui_patch` Transport)**:
   - Additive SSE v2 event `ui_patch` inside the existing `schemaVersion: 2` envelope (`seq`, `revision`, `conversationId`, `mode: "STREAMING"`), carrying `{ surfaceId, revision, baseRevision, reset, ops: [...] }` with ops `set_root`, `upsert_node`, `patch_props`, `remove_node`, `upsert_data`.
   - **Java Sole Authority Gate**: `ShoppingAiTurnCoordinator` intercepts every `ui_patch`, enforces strict allowlist of components/actions, blocks prototype pollution (`__proto__`/`constructor`/`prototype`) and unsafe URLs (`javascript:`/`data:`/`vbscript:`), strips LLM-spoofed price/stock/URL fields, and injects/overwrites `upsert_data` for `sku:*`, `citation:*`, and `proposal:*` directly from live Java `CandidateSnapshot` / MySQL quotes before SSE flush.
   - `reset` events increment `revision` and carry `clearPreview: true`, instructing the browser to discard stale surfaces cleanly.
3. **Layer 3 — Vue 3.5.45 Runtime (Plain-Map Store + Lazy Mounted `shallowRef` Ticks + Virtualization)**:
   - Store the full surface graph (`root`, `nodes: Map<string, UiNode>`, `data: Map<string, unknown>`) in plain non-reactive JS Maps (preserving `~9 MB` 10k-node heap and `~1–2 µs` patch speed).
   - Allocate `shallowRef<number>` ticks **lazily only for mounted node IDs** (deleted in `onUnmounted`), achieving **O(1) 1-component re-render out of 10,000 nodes** without eager watcher memory blowup.
   - Apply windowed virtualization for long lists/threads (>40 items) and frozen static Vue SFC component registry (zero `v-html`, zero inline `style`, 100% token-themed across `taobao`/`jd`/`youpin`/`xiaohongshu`).

## Consequences & Security Invariants

- **Bundle Budget**: Entire GenUI-X runtime + 30-component registry stays pure Vue 3 + TS (`0` new npm runtime deps), keeping incremental gzip overhead well below `60 kB`.
- **Zero-Break Compatibility**: All existing SSE v2 events (`started`, `stage`, `proposal_preview`, `progress`, `delta`, `reset`, `completed`, `cancelled`, `failed`) remain intact; legacy clients ignoring `ui_patch` continue working unmodified.
- **Transactional Safety**: Action callbacks (`confirm_proposal`, `toggle_sku`, `clarify_submit`, `open_product`, `open_cart`, `refine_query`) route strictly through `Guide.js` -> existing Java CSRF/auth/idempotency endpoints. No UI node can mutate carts/orders directly or enable `confirm_proposal` before a verified Java `Proposal` is `PENDING` and `commitReady`.
