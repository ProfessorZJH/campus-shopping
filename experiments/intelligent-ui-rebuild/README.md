# Project GenUI Ω Rebuild — Phase 00 Executable Prototype

Independent Phase 00 feasibility prototype reconstructing the OpenAI Intelligent UI architecture (published Dec 18, 2026) for `campus-shopping` and future cross-domain reuse.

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

## Quick Start (One-Command Run, Test, Benchmark, Stop)

Prerequisites: Node.js `v22.16.0`, npm `10.9.2`, Python `3.11+` (with Playwright Chromium for E2E).

```powershell
cd experiments/intelligent-ui-rebuild

# 1. Install isolated dependencies
npm install

# 2. Typecheck & build browser workbench (single QuickJS-NG WASM worker bundle)
npm run typecheck
npm run build:client

# 3. Run all 86 deterministic unit, Scenarios 1-8, P0-01 versioning, P0-02 evaluator, P1-01 OpenUI Route B & security tests
npm test

# 4. Run Node benchmarks (Fair Route B vs C 30/120 samples, incremental slicing boundaries & stats recompute)
npm run bench
node benchmarks/recompute-stats.mjs ../../var/verify/genui-rebuild-phase00-1/benchmarks-phase00-1.json
npm run bench:incremental
python benchmarks/host-comparison.py

# 5. Run real Chromium Playwright E2E (Scenarios 1-8, P1-02 distinct TTFT/TTFC/TTFI/Completion, Route B vs C browser perf, Worker crash recovery)
npm run e2e
node benchmarks/recompute-stats.mjs ../../var/verify/genui-rebuild-phase00-1/browser-e2e-phase00-1.json

# 6. Run P0-02 evaluator self-check (10 negative + 9 positive controls in credential-stripped child) & 20-task live harness
npm run eval:live

# 7. One-command interactive browser workbench (press Ctrl+C to stop)
npm run start
# Open http://127.0.0.1:4188
```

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
| `typescript` / `tsx` / `vitest` | `5.8.3` / `4.20.3` / `3.2.4` | Apache-2.0 / MIT | Typechecking, server runner, unit/security test runner |

## Related Documents

- [01. OpenAI Official Architecture & 22-Item Capability Matrix](../../docs/architecture/intelligent-ui-rebuild/01-openai-architecture-and-capability-matrix.md)
- [02. Legacy Implementation Audit & Asset Disposition](../../docs/architecture/intelligent-ui-rebuild/02-legacy-audit-and-asset-disposition.md)
- [03. Technical Route Selection, Target Architecture & Threat Model](../../docs/architecture/intelligent-ui-rebuild/03-tech-selection-target-architecture-and-threat-model.md)
- [04. Phase 01+ ADR Proposals & Incremental Transmission Boundaries](../../docs/architecture/intelligent-ui-rebuild/04-phase01-adr-proposals-and-boundaries.md)
- [Phase 00 Consolidated Verification & Benchmark Report (Historical Baseline)](../../docs/testing/GENUI-REBUILD-PHASE00-20261222.md)
- [Phase 00.1 Independent Review Rectification & Final Route Acceptance Report](../../docs/testing/GENUI-REBUILD-PHASE00-1-20261222.md)
