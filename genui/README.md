# GenUI Ω Rebuild · Phase 01

Formal response language (`genui-mdx/1.0`), versioned protocol (`genui-proto/1.0.0`), executable reference implementation (QuickJS-NG WASM Worker sandbox + Vue 3 primitive renderer), 6 interactive response-source cases + plain Markdown fallback, and standalone demo workbench.

> **Attribution**: Architecture grounded in OpenAI's published engineering post
> [*How we built Intelligent UI in ChatGPT*](https://openai.com/index/how-we-built-intelligent-ui/) (Dec 18, 2026).
> The protocol type names (`ProtocolVersion`, `StateIdentity`, `ResponseSource`, `ProgramUpdate`,
> `RenderInstruction`, `EventDispatch`, `RuntimeError`) and delimiter choice (`:::js ... :::`) are
> **our engineering design**, NOT claimed to be OpenAI internal protocols or syntax.

## Quick Start (Standalone Demo)

```bash
cd genui
npm install
npm run dev      # http://127.0.0.1:5190
```

Or build and preview the production bundle:

```bash
cd genui
npm run build
npm run preview  # http://127.0.0.1:4190
```

## Verification Commands

```bash
cd genui
npm run typecheck    # tsc --noEmit
npm test             # protocol + language + QuickJS-NG WASM runtime & security
npm run build        # vite production build (zero host eval / v-html)
npm run e2e          # real Chromium Playwright E2E + screenshots
npm run eval:live    # optional live LLM check (NOT_RUN if no key injected)
```

## Directory Layout

- `protocol/` — Formal zero-DOM/zero-Vue protocol contract (`version.ts`, `identity.ts`, `catalog.ts`, `messages.ts`, `validator.ts`, `reconciler.ts`)
- `reference/compiler/` — Phase 01 reference `genui-mdx/1.0` compiler (production delta compiler deferred to Phase 02)
- `reference/runtime/` — Phase 01 reference QuickJS-NG WASM sandbox + Web Worker client (production pooled runtime deferred to Phase 03)
- `reference/renderer/` — Platform-agnostic Vue 3 primitive renderer (`17` primitives, zero business cards)
- `examples/` — 6 required interactive cases + plain Markdown fallback (pure `ResponseSource` strings)
- `demo/` — Interactive workbench with live editor, protocol inspector, and illegal-input probe
- `tests/` — Protocol conformance, response language, and runtime/security suites
- `e2e/` — Real Chromium Playwright verification script
