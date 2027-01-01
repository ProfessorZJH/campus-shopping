# `@campus-shopping/intelligent-ui-compiler`

Production server-side true incremental compiler, versioned JavaScript program generator (`ProgramManifest` v1.0), and `BlockPatchEnvelope` v1.0 streaming patch protocol for **Campus Shopping Intelligent UI Reconstruction — Phase 02** (`IUI-ARCH-003` & server-side compile/preview half of `IUI-ARCH-004`).

## Architectural Scope & Epistemic Attribution

- **`OFFICIAL_FACT`** (OpenAI, *"How we built Intelligent UI in ChatGPT"*, Dec 18, 2026):
  - Models emit mixed prose (Markdown), UI (JSX), and logic (JavaScript).
  - A server-side compiler incrementally builds a JavaScript program per response, temporarily auto-closing incomplete JSX elements for progressive display without prematurely executing incomplete JavaScript.
  - An isolated client runtime executes the compiled program and manages state/interactions, while a custom reconciler renders native UI components.
- **`PROJECT_DECISION`**:
  - Concrete `iui-lang/1.0` (`specVersion: 1.0.0`) lexical/semantic rules inherited from Phase 01.
  - Concrete `ProgramManifest` (`iui-program/1.0`) and `BlockPatchEnvelope` (`iui-patch/1.0`) schemas.
  - Zero server-side execution of model JavaScript (`eval`, `new Function`, `node:vm` strictly forbidden).
  - Zero browser/DOM/Vue/React binding in compiler output.

## Package Layout

- `src/utf8/incrementalDecoder.ts` — Paged `Int32Array` RFC 3629 incremental UTF-8 decoder with $O(\Delta n)$ decode and $O(1)$ byte/line/scalarColumn span lookup.
- `src/lexer/persistentLexer.ts` — 18-mode persistent resumable lexical automaton, LIFO JSX open-tag stack, progressive auto-close, and zero-newline block advancement.
- `src/semantics/` — Incremental ESTree static semantic validator inheriting all Phase 01 R1/R2 rules (scope resolution, `derived()` purity, cycle detection, parameter-sensitive call graph, reactive handle alias & `freshDepth` provenance tracking, registry prop/event contracts, resource rules).
- `src/codegen/programGenerator.ts` — Non-executing ES2022 `ProgramManifest` & `ProgramFragment` generator (`INIT_ONCE_PRESERVE_USER_STATE`, `withReadOnlyBarrier`, `createEventTransaction`, embedded `.map()` JSX lowering, verified via pure ES2022 `acorn.parse`).
- `src/firstFrame/firstFrameJudge.ts` — 6-stage First-Frame milestone tracker separating `COMPILER_PROVEN` milestones from `REQUIRES_BROWSER_AND_RUNTIME`.
- `src/patch/patchEmitter.ts` — Monotonic `BlockPatchEnvelope` v1.0 emitter with FNV-1a deterministic envelope hash.
- `src/consumer/blockPatchConsumer.ts` — Platform-agnostic, zero-parser, non-executing `BlockPatchEnvelope` replay consumer preserving live node identities, incremental `SourceMapping` updates (`openingTagSpan` + full element `sourceSpan`), incremental `ResourceTargetBindingDelta` (`BIND_RESOURCE_TARGET` / `UNBIND_RESOURCE_TARGET`), and client state markers.
- `src/abi/runtimeAbiVerifier.ts` — Non-executing ESTree + lexical-scope-aware Runtime ABI conformance verifier (`iui-runtime-abi/1.0`), resolving hygienic wrapper parameters (`__rt$iui0`, ...) and inner parameter shadowing without string-search fragility.
- `src/server/loopbackServer.ts` — Resident local `node:http` HTTP/SSE compiler loopback service, streaming `TextDecoder` SSE frame decoder, & TCP byte-accounting probe.
- `schemas/` — Draft 2020-12 JSON Schemas & frozen contracts (`block-patch-envelope.schema.json`, `program-manifest.schema.json`, `runtime-abi.json`, `runtime-abi.schema.json`).

## Usage Example

```ts
import {
  createCompilerSession,
  BlockPatchConsumer,
} from '@campus-shopping/intelligent-ui-compiler';

const session = createCompilerSession({
  sessionId: 'sess_demo_01',
  messageId: 'msg_demo_01',
  conversationId: 'conv_demo_01',
});
const consumer = new BlockPatchConsumer({
  expectedSessionId: 'sess_demo_01',
  expectedMessageId: 'msg_demo_01',
});

const encoder = new TextEncoder();
const chunks = [
  '预算说明',
  ':::js\nconst count = state(1);\n:::',
  '<Button onClick={() => { count.value = count.value + 1; }}>加一</Button>',
];

for (const text of chunks) {
  const delta = session.pushBytes(encoder.encode(text));
  if (delta.envelope) {
    consumer.applyEnvelope(delta.envelope);
  }
}

const finalDelta = session.finish('EOF_NORMAL');
if (finalDelta.envelope) {
  consumer.applyEnvelope(finalDelta.envelope);
}

const replayedAst = consumer.exportCanonicalAst();
const programManifest = consumer.exportProgramManifest();
const metrics = session.getMetrics();
session.dispose();
```

## Build, Typecheck & Unit Tests

```bash
npm install
npm run typecheck
npm run build
npm test
```
