# Project GenUI Ω Rebuild — Executable Prototype (Phase 00 / 00.1 / 00.2)

Independent feasibility prototype reconstructing the OpenAI Intelligent UI architecture (published Dec 18, 2026) for `campus-shopping` and future cross-domain reuse.

> **Isolation Invariant**: This directory is completely isolated from production `frontend/`, `ai-service/`, `campus-shopping-*`, and MySQL/Redis. No experimental code is imported into production.

## Architecture Pipeline

```
Model-compatible Source (iui-mdx-v1: Markdown + :::js::: + JSX)
  -> HTTP / Real SSE Streaming Server (server/index.ts, controllable barrier)
  -> Incremental Server-Side Compiler (compiler/, Babel AST + marked, zero server JS execution)
  -> Versioned ProgramUpdate (programVersion, cachedBlocks, asyncResources)
  -> Isolated Client Runtime (QuickJS-NG WASM inside Dedicated Web Worker, 16MB heap / 150ms CPU cap)
  -> Host-Validated RenderInstruction (shared/validator.ts + shared/reconciler.ts)
  -> Vue 3 Native Primitive Renderer (17 generic components, zero v-html, zero host eval)
  -> User Events -> Version-Checked EventDispatch -> Incremental UI Patches
```

## Quick Start (Clean-Environment Reproducibility: Windows & Linux)

Prerequisites: Node.js `v22.16.0`, npm `10.9.2`, Python `3.11+` (with Playwright Chromium for E2E).

All TypeScript scripts execute via `node --import tsx` (no `tsx` CLI temporary IPC pipe dependency, compatible across restricted Windows & Linux environments).

```bash
cd experiments/intelligent-ui-rebuild

# 1. Clean install isolated dependencies
npm ci

# 2. Typecheck & build browser workbench (single QuickJS-NG WASM worker bundle)
npm run typecheck
npm run build:client

# 3. Run all automated tests (unit, Scenarios 1-8, P0-01 versioning, P0-02/00.2 evaluator + 20-task matrix + blind holdout, P1-01 OpenUI Route B, security)
npm test

# 4. Run Node benchmarks (Fair Route B vs C 30/120 samples & incremental slicing boundaries)
npm run bench
npm run bench:incremental

# 5. Run real Chromium Playwright E2E (Scenarios 1-8, P1-02 distinct TTFT/TTFC/TTFI/Completion, Route B vs C browser comparison across Counter / Dorm Budget / Weighted Scoring, Worker crash recovery)
npm run e2e

# 6. Independently recompute & verify raw percentile statistics (auto-discovers latest Phase 00.2 benchmark + E2E raw JSONs)
npm run bench:recompute

# 7. Run evaluator self-check (original 10+9, 20-task matrix 20+51+1 open-ended, blind holdout 13+20 in credential-stripped child) & 20-task live harness
npm run eval:live

# 8. Optional host runtime comparison (Node vs Python vs Java)
python benchmarks/host-comparison.py

# 9. One-command interactive browser workbench (press Ctrl+C to stop)
npm run start
# Open http://127.0.0.1:4188
```

> Historical raw datasets can also be explicitly recomputed by passing paths directly:
> `node benchmarks/recompute-stats.mjs ../../var/verify/genui-rebuild-phase00-1/benchmarks-phase00-1.json`

## Dependency & License Inventory

| Package | Version | License | Role |
|---|---:|---|---|
| `@babel/parser` / `traverse` / `generator` / `types` | `8.1.9` / `8.1.8` | MIT | Server-side JS/JSX AST parsing, `useState` semantic rewriting, static security check |
| `marked` | `18.4.2` | MIT | Server-side Markdown lexing to safe primitive VNode IR (zero raw HTML) |
| `quickjs-emscripten-core` / `quickjs-emscripten` | `0.32.0` | MIT | Isolated QuickJS VM host bindings (heap, stack, CPU interrupt controls) |
| `@jitl/quickjs-ng-wasmfile-release-sync` | `0.32.0` | MIT | Single QuickJS-NG WebAssembly binary (`243.19 KB` gzip, loaded asynchronously in Worker) |
| `vue` | `3.5.48` | MIT | Host native primitive component renderer |
| `@openuidev/lang-core` | `1.3.1` | MIT | Route A / Route B OpenUI control benchmark runner |
| `zod` | `4.6.7` | MIT | Schema definitions for Route A / Route B OpenUI control benchmark (`jitless: true`) |
| `vite` / `@vitejs/plugin-vue` | `6.4.6` / `5.2.4` | MIT | Experimental client + ES Module Web Worker bundler |
| `typescript` / `tsx` / `vitest` | `5.8.3` / `4.20.3` / `3.2.4` | Apache-2.0 / MIT | Typechecking, `node --import tsx` loader, unit/security test runner |

## Related Documents

- [01. OpenAI Official Architecture & 22-Item Capability Matrix](../../docs/architecture/intelligent-ui-rebuild/01-openai-architecture-and-capability-matrix.md)
- [02. Legacy Implementation Audit & Asset Disposition](../../docs/architecture/intelligent-ui-rebuild/02-legacy-audit-and-asset-disposition.md)
- [03. Technical Route Selection, Target Architecture & Threat Model](../../docs/architecture/intelligent-ui-rebuild/03-tech-selection-target-architecture-and-threat-model.md)
- [04. Phase 01+ ADR Proposals & Incremental Transmission Boundaries](../../docs/architecture/intelligent-ui-rebuild/04-phase01-adr-proposals-and-boundaries.md)
- [Phase 00 Consolidated Verification & Benchmark Report (Historical Baseline)](../../docs/testing/GENUI-REBUILD-PHASE00-20261222.md)
- [Phase 00.1 Independent Review Rectification Report (Historical Baseline)](../../docs/testing/GENUI-REBUILD-PHASE00-1-20261222.md)
- [Phase 00.2 Semantic Evaluator Credibility & Browser Comparison Report](../../docs/testing/GENUI-REBUILD-PHASE00-2-20261222.md)
