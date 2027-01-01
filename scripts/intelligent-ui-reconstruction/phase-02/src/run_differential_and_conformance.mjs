/**
 * Phase 02 Independent Differential & Conformance Verifier against Frozen Phase 01 Oracle.
 *
 * Covers:
 * - 12 complex language examples × 5 chunkings (`whole`, `single_byte`, `utf8_char`, `seeded_random`, `syntax_boundary_cut`)
 * - 126 conformance corpus base cases × 5 chunkings + 30 `[prefix, continuation]` stitched streaming runs
 * - 14 golden streaming prefix steps (`STR-GOLD-01`, `STR-GOLD-02`, `STR-GOLD-03` raw UTF-8 mid-byte splits)
 * - 51 static semantics tests + 17 EBNF grammar conformance groups (34 positive/negative samples)
 * - 47 Phase 01 R2 reactive provenance & parameter-effect tests
 * - 100% `CompilerSession.exportAstSnapshot()` === `BlockPatchConsumer.exportCanonicalAst()` replay parity
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  BlockPatchConsumer,
  createCompilerSession,
  loadFrozenComponentRegistry,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import { generateAllFiveChunkings, encodeUtf8 } from '../../phase-01/src/chunkers.mjs';
import { analyzeDocument as oracleAnalyzeDocument } from '../../phase-01/src/static_analyzer.mjs';
import {
  AssertionFieldTracker,
  checkSpanInvariants,
  deriveActualRecoveryMode,
  verifyCaseAgainstExpectations,
} from '../../phase-01/src/run_node_validator.mjs';
import { runReactiveProvenanceSuite as runPhase01ProvenanceOracle } from '../../phase-01/src/run_reactive_provenance_tests.mjs';
import {
  collectEnvironmentMeta,
  compileIncrementalWithReplay,
  diffFirstMismatchPath,
  getPhase02Validators,
  normalizeAstForOracleComparison,
  normalizeManifestForChunkComparison,
  PHASE01_DOCS_DIR,
  PHASE02_RESULTS_DIR,
  verifyProgramManifestSemanticIntegrity,
} from './common.mjs';

const __filename = fileURLToPath(import.meta.url);

// All 51 static semantics cases + 17 grammar conformance rows mirroring frozen Phase 01 R1/R2
const STATIC_SEMANTICS_SOURCES = [
  { id: 'SEM-P02-01', source: ':::js\nconst x = state(0);\nconst d = derived(() => { x.value++; return x.value; });\n:::' },
  { id: 'SEM-P02-02', source: ':::js\nconst x = state(0);\nfunction f() { x.value++; return x.value; }\nconst d = derived(() => f());\n:::' },
  { id: 'SEM-P02-03', source: ':::js\nconst x = state(0);\nfunction f() { x.value++; }\nfunction g() { f(); }\nconst d = derived(() => g());\n:::' },
  { id: 'SEM-P02-04', source: ':::js\nconst x = state(0);\nfunction f1() { x.value += 1; }\nfunction f2() { return f1(); }\nfunction f3() { return f2(); }\nfunction f4() { return f3(); }\nfunction f5() { return f4(); }\nconst d = derived(() => f5());\n:::' },
  { id: 'SEM-P02-05', source: ':::js\nconst x = state(0);\nconst stepA = () => { x.value = 9; };\nconst stepB = () => stepA();\nconst d = derived(() => stepB());\n:::' },
  { id: 'SEM-P02-06', source: ':::js\nconst x = state(0);\nconst f = () => { x.value++; };\nconst alias = f;\nconst d = derived(() => alias());\n:::' },
  { id: 'SEM-P02-07', source: ':::js scope="document"\nconst shared = state(1);\nfunction bumpShared() { shared.value++; }\n:::\n:::js\nconst d = derived(() => bumpShared());\n:::\n<Text>{d.value}</Text>' },
  { id: 'SEM-P02-08', source: ':::js\nconst x = state(4);\nfunction addTax(v) { return v * 1.1; }\nfunction round2(v) { return Number(v.toFixed(2)); }\nfunction computeFinal(v) { return round2(addTax(v)); }\nconst d = derived(() => computeFinal(x.value));\n:::\n<Text>{d.value}</Text>' },
  { id: 'SEM-P02-09', source: ':::js\nconst n = state(4);\nfunction isEven(k) { return k === 0 ? true : isOdd(k - 1); }\nfunction isOdd(k) { return k === 0 ? false : isEven(k - 1); }\nconst d = derived(() => isEven(n.value));\n:::\n<Text>{d.value ? "偶" : "奇"}</Text>' },
  { id: 'SEM-P02-10', source: ':::js\nconst x = state(0);\nfunction a(k) { if (k <= 0) { x.value++; return 0; } return b(k - 1); }\nfunction b(k) { return a(k - 1); }\nconst d = derived(() => b(3));\n:::' },
  { id: 'SEM-P02-11', source: ':::js\nconst x = state(10);\nfunction pureShadow() { const x = { value: 1 }; x.value++; return x.value; }\nconst d = derived(() => pureShadow() + x.value);\n:::\n<Text>{d.value}</Text>' },
  { id: 'SEM-P02-12', source: ':::js\nconst nums = state([3, 5, 7]);\nconst total = derived(() => { let acc = 0; for (const n of nums.value) { acc += n; } return acc; });\n:::\n<Text>{total.value}</Text>' },
  { id: 'SEM-P02-13', source: ':::js\nconst items = state([5, 1, 3]);\nconst asc = derived(() => [...items.value].sort((a, b) => a - b));\nconst desc = derived(() => { const cp = items.value.slice(); cp.sort((a, b) => b - a); return cp; });\n:::\n<Text>{asc.value.join(",")} / {desc.value.join(",")}</Text>' },
  { id: 'SEM-P02-14', source: ':::js\nconst items = state([1, 2]);\nfunction mutateAlias() { const ref = items.value; ref.push(3); return ref.length; }\nconst d = derived(() => mutateAlias());\n:::' },
  { id: 'SEM-P02-15', source: ':::js\nconst a = state(10);\nconst b = state(20);\nfunction sumBoth() { return a.value + b.value; }\nconst total = derived(() => sumBoth());\n:::\n<Text>{total.value}</Text>' },
  { id: 'SEM-P02-16', source: ':::js\nconst x = state(0);\nfunction helper() { x.value++; }\nfunction wrapper() { function helper() { return 42; } return helper(); }\nconst d = derived(() => wrapper());\n:::\n<Text>{d.value}</Text>' },
  { id: 'SEM-P02-17', source: ':::js\nconst x = state(0);\nfunction helper() { return 42; }\nfunction wrapper() { function helper() { x.value++; return 1; } return helper(); }\nconst d = derived(() => wrapper());\n:::' },
  { id: 'SEM-P02-18', source: ':::js\nconst x = state(0);\nfunction bump() { x.value++; }\nconst fns = [bump];\nconst d = derived(() => fns[0]());\n:::' },
  { id: 'SEM-P04-01', source: '<Slider min="abc" max={false} />' },
  { id: 'SEM-P04-02', source: '<Card elevated="yes"><Button disabled={123}>Go</Button></Card>' },
  { id: 'SEM-P04-03', source: '<Button variant="neon" size={99}>Click</Button>' },
  { id: 'SEM-P04-04', source: '<Slider min={null} max={undefined} />' },
  { id: 'SEM-P04-05', source: '<Button onClick={123}>Bad</Button>' },
  { id: 'SEM-P04-06', source: ':::js\nconst a = state(10);\nconst d = derived(() => a.value * 2);\n:::\n<Slider bind={d} />' },
  { id: 'SEM-P04-07', source: ':::js\nconst txt = state("hello");\n:::\n<Slider bind={txt} />' },
  { id: 'SEM-P04-08', source: '<Select options="not-an-array" />' },
  { id: 'SEM-P04-09', source: '<ResourceView resource={123} />' },
  { id: 'SEM-P04-10', source: ':::js\nconst ok = state(true);\n:::\n<Button variant={ok.value ? "primary" : "bogus"}>Go</Button>' },
  { id: 'SEM-P04-11', source: ':::js\nconst ok = state(true);\n:::\n<Button variant={ok.value ? "primary" : "danger"}>Go</Button>' },
  { id: 'SEM-P04-12', source: '<Slider min={0} max={100 + 50} step={Math.max(1, 5)} disabled={false} />' },
  { id: 'SEM-P04-13', source: ':::js\nconst limit = state(120);\nfunction cap(v) { return v * 2; }\n:::\n<Slider value={limit.value} max={cap(limit.value)} />' },
  { id: 'SEM-P04-14', source: '<Select label="取餐点" />' },
  { id: 'SEM-P04-15', source: '<Slider />' },
  { id: 'SEM-P04-16', source: ':::js\nconst BAD_MIN = "oops";\n:::\n<Slider min={BAD_MIN} />' },
  { id: 'SEM-P04-17', source: ':::js\nconst rows = [{ id: "a" }];\n:::\n<Stack>{rows.map((r) => <Slider key={r.id} min="bad" />)}</Stack>' },
  { id: 'SEM-P05-01', source: ':::js\nconst x = state(0, 1);\n:::\n<Text>{x.value}</Text>' },
  { id: 'SEM-P05-02', source: ':::js\nconst x = state();\n:::\n<Text>{x.value}</Text>' },
  { id: 'SEM-P05-03', source: ':::js\nconst x = state(0);\nconst d = derived((v) => v);\n:::\n<Text>{d.value}</Text>' },
  { id: 'SEM-P05-04', source: ':::js\nconst d = derived(() => 1, 2);\n:::\n<Text>{d.value}</Text>' },
  { id: 'SEM-P05-05', source: ':::js\nconst k = 1;\nk = 2;\n:::\n<Text>{k}</Text>' },
  { id: 'SEM-P05-06', source: ':::js\nconst k = 1;\nk++;\n:::\n<Text>{k}</Text>' },
  { id: 'SEM-P05-07', source: ':::js\nconst n = state(2);\nfunction calc(v) { let k = v; k = k * 3; return k; }\nconst d = derived(() => calc(n.value));\n:::\n<Text>{d.value}</Text>' },
  { id: 'SEM-P05-08', source: ':::js\nconst x = state(0);\n:::\n<Text>{x.value++}</Text>' },
  { id: 'SEM-P05-09', source: ':::js\nconst x = state(0);\nfunction f() { x.value++; return x.value; }\nfunction g() { return f(); }\n:::\n<Text>{g()}</Text>' },
  { id: 'SEM-P05-10', source: ':::js\nconst x = state(0);\n:::\n<Slider min={x.value++} />' },
  { id: 'SEM-P05-11', source: ':::js\nconst x = state(0);\nfunction bump() { x.value++; }\n:::\n<Button onClick={() => { x.value += 1; bump(); }}>{x.value}</Button>' },
  { id: 'SEM-P05-12', source: ':::js\nconst items = state([{ id: "a", q: 1 }]);\nfunction inc(id) { items.value = items.value.map((it) => it.id === id ? { ...it, q: it.q + 1 } : it); }\n:::\n<Stack>{items.value.map((it) => <Button key={it.id} onClick={() => inc(it.id)}>{it.q}</Button>)}</Stack>' },
  { id: 'SEM-P05-13', source: ':::js\nconst x = state(0);\nx.value = 5;\n:::\n<Text>{x.value}</Text>' },
  { id: 'SEM-P05-14', source: ':::js\nconst x = state(0);\nfunction bad() { batch((v) => { x.value = v; }); }\n:::\n<Button onClick={bad}>Go</Button>' },
  { id: 'SEM-P05-15', source: ':::js\nconst x = state(0);\nconst d = derived(() => { batch(() => { x.value = 1; }); return x.value; });\n:::\n<Text>{d.value}</Text>' },
  { id: 'SEM-P05-16', source: ':::js\nconst r = resource("catalog.sku", { skuId: "s1" }, "extra");\n:::\n<ResourceView resource={r} />' },
];

const GRAMMAR_MATRIX_ROWS = [
  { id: 'GCM-01', validSample: '\uFEFF标题\n<Text>正文</Text>', invalidSample: 'a'.repeat(300000) },
  { id: 'GCM-02', validSample: '```jsx\n:::js\nconst a = 1;\n:::\n<Card />\n```', invalidSample: ':::iui\nlegacy\n:::' },
  { id: 'GCM-03', validSample: '行内 `:::js <Card />` 与转义 \\:::js \\<Card>', invalidSample: '孤立分隔符 ::: 泄漏' },
  { id: 'GCM-04', validSample: '提示：<span>已转义良性标签</span>', invalidSample: '<script>alert(1)</script>' },
  { id: 'GCM-05', validSample: ':::js scope="document" block="shared_1"\nconst a = state(1);\n:::\n<Text>{a.value}</Text>', invalidSample: ':::js scope="global"\nconst a = 1;\n:::' },
  { id: 'GCM-06', validSample: ':::js\nconst count = state(0);\n:::\n<Text>{count.value}</Text>', invalidSample: ':::js\nconst count = state(0, 1);\n:::\n<Text>{count.value}</Text>' },
  { id: 'GCM-07', validSample: ':::js\nconst n = state(2);\nconst dbl = derived(() => n.value * 2);\n:::\n<Text>{dbl.value}</Text>', invalidSample: ':::js\nconst n = state(2);\nconst dbl = derived((v) => v * 2);\n:::\n<Text>{dbl.value}</Text>' },
  { id: 'GCM-08', validSample: ':::js\nconst sku = resource("catalog.sku", { skuId: "sku-1" });\n:::\n<ResourceView resource={sku} />', invalidSample: ':::js\nconst sku = resource("media.product_image", { url: "https://evil.test/a.png" });\n:::\n<ResourceView resource={sku} />' },
  { id: 'GCM-09', validSample: ':::js\nconst [a, b] = [1, 2];\nlet total = a + b;\ntotal += 3;\n:::\n<Text>{total}</Text>', invalidSample: ':::js\nconst k = 1;\nk = 2;\n:::\n<Text>{k}</Text>' },
  { id: 'GCM-10', validSample: ':::js\nfunction sum(a, b = 1, ...rest) { return a + b + rest.length; }\n:::\n<Text>{sum(1, 2, 3)}</Text>', invalidSample: ':::js\nasync function fetchIt() { return 1; }\n:::\n<Text>x</Text>' },
  { id: 'GCM-11', validSample: ':::js\nconst n = state(3);\nconst res = derived(() => { let s = 0; for (let i = 1; i <= n.value; i++) { s += i; } return s; });\n:::\n<Text>{res.value}</Text>', invalidSample: ':::js\nwith ({ a: 1 }) { a; }\n:::\n<Text>x</Text>' },
  { id: 'GCM-12', validSample: ':::js\nconst rows = [{ id: "1", name: "水" }];\n:::\n<Stack>{rows.map((r) => <Text key={r.id}>{r.name}</Text>)}</Stack>', invalidSample: ':::js\nconst x = state(0);\n:::\n<Text>{x.value++}</Text>' },
  { id: 'GCM-13', validSample: '<Card title="预算"><Divider /><Text>说明</Text></Card>', invalidSample: '<Card><Text>错配</Card></Text>' },
  { id: 'GCM-14', validSample: '<><Text>A</Text><Badge>B</Badge></>', invalidSample: '<><Text>A</Text></Card>' },
  { id: 'GCM-15', validSample: '<Slider label="预算" min={0} max={200} disabled />', invalidSample: '<Slider min="abc" max={false} />' },
  { id: 'GCM-16', validSample: '<Card>{/* 注释 */}<Text>{1 + 2}</Text></Card>', invalidSample: '<Button onClick={123}>错</Button>' },
  { id: 'GCM-17', validSample: '<Card title="预览"><Text>生成中', validTerm: 'STREAMING', invalidSample: '<Card title="未闭合"><Text>终态缺失' },
];

export function runDifferentialAndConformanceSuite(options = {}) {
  const mode = options.mode ?? 'all';
  const resultsDir = options.resultsDir ?? PHASE02_RESULTS_DIR;
  const registry = loadFrozenComponentRegistry();
  const validators = getPhase02Validators();

  const report = {
    ...collectEnvironmentMeta(
      `node scripts/intelligent-ui-reconstruction/phase-02/src/run_differential_and_conformance.mjs --mode=${mode}`,
    ),
    mode,
    sharedDependencyAudit: {
      sharedImmutableAssets: [
        'docs/architecture/intelligent-ui-reconstruction/phase-01/spec/component-registry.json',
        'docs/architecture/intelligent-ui-reconstruction/phase-01/spec/ast.schema.json',
        'docs/architecture/intelligent-ui-reconstruction/phase-01/spec/diagnostic.schema.json',
        'docs/architecture/intelligent-ui-reconstruction/phase-01/spec/language-version.json',
      ],
      sharedThirdPartyLibraries: [
        'acorn@8.14.1 + acorn-jsx@5.3.2 (pure ESTree parser for closed JS blocks and closed JSX {...} expressions)',
        'ajv@8.17.1 + ajv-formats@3.0.1 (Draft 2020-12 JSON Schema validation)',
      ],
      strictlyIndependentImplementations: [
        'UTF-8 decoding: Phase 02 paged Int32Array IncrementalUtf8Decoder vs Phase 01 batch StreamingUtf8Decoder',
        'Lexical & JSX structure: Phase 02 18-mode resumable PersistentIncrementalEngine + explicit jsxStack vs Phase 01 recursive batch parseDocumentStructure',
        'Incremental AST & patch replay: Phase 02 PatchEnvelopeEmitter + zero-parser BlockPatchConsumer (absent in Phase 01)',
        'Static semantics & call graph: Phase 02 TypeScript IncrementalSemanticAnalyzer + ScopedCallGraph vs Phase 01 static_analyzer.mjs',
        'Program generation: Phase 02 IncrementalProgramGenerator (ProgramManifest v1.0 + ES2022 ProgramFragments, absent in Phase 01)',
      ],
      allowedNonSemanticNormalizationsForOracleDiff: [
        'Diagnostic human-prose message string (code, severity, category, sourceSpan, recoveryAction, affectedBlock, recoverable strictly compared)',
        '1-pass streaming vs 2-pass batch diagnostic array index ordering (node diagnosticRefs resolved to sorted semantic diagnostic tuples)',
      ],
    },
    complexExamples: { total: 0, passed: 0, failed: 0, chunkRuns: 0, replayParityPasses: 0, failures: [] },
    conformanceCorpus: {
      totalBaseCases: 0,
      passedBaseCases: 0,
      failedBaseCases: 0,
      chunkRuns: 0,
      stitchedContinuationRuns: 0,
      replayParityPasses: 0,
      chunkInvarianceFailures: 0,
      oracleDiffFailures: 0,
      unconsumedNormativeAssertionFields: 0,
      failures: [],
    },
    goldenStreamingPrefixes: { totalSteps: 0, passedSteps: 0, failedSteps: 0, failures: [] },
    staticSemantics: { total: 0, passed: 0, failed: 0, grammarGroupsTotal: 0, grammarGroupsPassed: 0, failures: [] },
    reactiveProvenance: { total: 0, passed: 0, failed: 0, failures: [] },
    oracleDiscrepanciesFound: [],
    allPassed: false,
  };

  // 1. 12 Complex Examples × 5 Chunkings
  if (['all', 'conformance', 'differential', 'patch_replay'].includes(mode)) {
    const examplesDoc = JSON.parse(
      fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'examples', 'complex-examples.json'), 'utf8'),
    );
    for (const ex of examplesDoc.examples) {
      report.complexExamples.total += 1;
      const term = ex.streamTermination || 'EOF_NORMAL';
      const oracleAst = oracleAnalyzeDocument(ex.source, { streamTermination: term });
      const normOracle = normalizeAstForOracleComparison(oracleAst);

      const chunkings = generateAllFiveChunkings(ex.source);
      let wholeCanonicalP2 = null;
      let wholeManifestP2 = null;
      const exFailures = [];

      for (const [chunkMode, chunks] of Object.entries(chunkings)) {
        report.complexExamples.chunkRuns += 1;
        const run = compileIncrementalWithReplay(chunks, {
          registry,
          streamTermination: term,
          sessionId: `sess_${ex.id}_${chunkMode}`,
          messageId: `msg_${ex.id}`,
        });

        if (run.schemaErrors.length > 0) {
          exFailures.push(`[${chunkMode}] schema/syntax: ${run.schemaErrors.join('; ')}`);
        }

        // Exact server snapshot === consumer replay parity (AST + ProgramManifest)
        if (!isDeepStrictEqual(run.serverAst, run.consumerAst)) {
          const diff = diffFirstMismatchPath(run.consumerAst, run.serverAst);
          exFailures.push(`[${chunkMode}] consumer AST != server AST at ${diff}`);
        } else if (!isDeepStrictEqual(run.serverManifest, run.consumerManifest)) {
          const diff = diffFirstMismatchPath(run.consumerManifest, run.serverManifest);
          exFailures.push(`[${chunkMode}] consumer ProgramManifest != server ProgramManifest at ${diff}`);
        } else {
          report.complexExamples.replayParityPasses += 1;
        }

        const semCheck = verifyProgramManifestSemanticIntegrity(run.consumerManifest);
        if (!semCheck.valid) {
          exFailures.push(
            `[${chunkMode}] ProgramManifest semantic integrity: ${semCheck.errors.map((e) => `${e.code}: ${e.message}`).join('; ')}`,
          );
        }

        // Exact 5-chunking invariance within Phase 02 (AST + ProgramManifest)
        const normP2 = normalizeAstForOracleComparison(run.serverAst);
        const normP2Json = JSON.stringify(normP2);
        const normMan = normalizeManifestForChunkComparison(run.consumerManifest);
        const normManJson = JSON.stringify(normMan);
        if (wholeCanonicalP2 === null) {
          wholeCanonicalP2 = normP2Json;
          wholeManifestP2 = normManJson;
        } else {
          if (normP2Json !== wholeCanonicalP2) {
            const diff = diffFirstMismatchPath(normP2, JSON.parse(wholeCanonicalP2));
            exFailures.push(`[${chunkMode}] 5-chunking AST divergence from whole at ${diff}`);
          }
          if (normManJson !== wholeManifestP2) {
            const diff = diffFirstMismatchPath(normMan, JSON.parse(wholeManifestP2));
            exFailures.push(`[${chunkMode}] 5-chunking ProgramManifest divergence from whole at ${diff}`);
          }
        }

        // Differential parity against frozen Phase 01 Oracle
        if (chunkMode === 'whole') {
          const oracleDiff = diffFirstMismatchPath(normP2, normOracle);
          if (oracleDiff) {
            exFailures.push(`Oracle differential mismatch at ${oracleDiff}`);
          }
          const spanErrs = checkSpanInvariants(run.serverAst, ex.source);
          if (spanErrs.length > 0) {
            exFailures.push(`Span invariants: ${spanErrs.join('; ')}`);
          }
        }
      }

      if (exFailures.length === 0) {
        report.complexExamples.passed += 1;
      } else {
        report.complexExamples.failed += 1;
        report.complexExamples.failures.push({ id: ex.id, errors: exFailures });
      }
    }

    // 2. 126 Conformance Corpus Base Cases × 5 Chunkings + 30 Continuation Runs
    const corpusDoc = JSON.parse(
      fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'fixtures', 'conformance-corpus.json'), 'utf8'),
    );
    const tracker = new AssertionFieldTracker();

    for (const c of corpusDoc.cases) {
      report.conformanceCorpus.totalBaseCases += 1;
      tracker.recordDeclarations(c);
      const term = c.streamTermination || 'EOF_NORMAL';
      const limitsOverride = c.resourceLimitsOverride || undefined;
      const caseFailures = [];

      const oracleDoc = oracleAnalyzeDocument(c.input, {
        streamTermination: term,
        resourceLimits: limitsOverride,
      });
      const normOracle = normalizeAstForOracleComparison(oracleDoc);

      const chunkings = generateAllFiveChunkings(c.input);
      let wholeNormP2 = null;
      let wholeNormManifestP2 = null;
      let wholeServerAst = null;

      for (const [chunkMode, chunks] of Object.entries(chunkings)) {
        report.conformanceCorpus.chunkRuns += 1;
        const run = compileIncrementalWithReplay(chunks, {
          registry,
          streamTermination: term,
          resourceLimits: limitsOverride,
          sessionId: `sess_${c.id}_${chunkMode}`,
          messageId: `msg_${c.id}`,
        });

        if (run.schemaErrors.length > 0) {
          caseFailures.push(`[${chunkMode}] schema/syntax: ${run.schemaErrors.join('; ')}`);
        }

        if (!isDeepStrictEqual(run.serverAst, run.consumerAst)) {
          const diff = diffFirstMismatchPath(run.consumerAst, run.serverAst);
          caseFailures.push(`[${chunkMode}] consumer AST != server AST at ${diff}`);
        } else if (!isDeepStrictEqual(run.serverManifest, run.consumerManifest)) {
          const diff = diffFirstMismatchPath(run.consumerManifest, run.serverManifest);
          caseFailures.push(`[${chunkMode}] consumer ProgramManifest != server ProgramManifest at ${diff}`);
        } else {
          report.conformanceCorpus.replayParityPasses += 1;
        }

        const semCheck = verifyProgramManifestSemanticIntegrity(run.consumerManifest);
        if (!semCheck.valid) {
          caseFailures.push(
            `[${chunkMode}] ProgramManifest semantic integrity: ${semCheck.errors.map((e) => `${e.code}: ${e.message}`).join('; ')}`,
          );
        }

        const normP2 = normalizeAstForOracleComparison(run.serverAst);
        const normP2Str = JSON.stringify(normP2);
        const normMan = normalizeManifestForChunkComparison(run.consumerManifest);
        const normManStr = JSON.stringify(normMan);
        if (wholeNormP2 === null) {
          wholeNormP2 = normP2Str;
          wholeNormManifestP2 = normManStr;
          wholeServerAst = run.serverAst;
        } else {
          if (normP2Str !== wholeNormP2) {
            report.conformanceCorpus.chunkInvarianceFailures += 1;
            const diff = diffFirstMismatchPath(normP2, JSON.parse(wholeNormP2));
            caseFailures.push(`[${chunkMode}] 5-chunking AST divergence at ${diff}`);
          }
          if (normManStr !== wholeNormManifestP2) {
            report.conformanceCorpus.chunkInvarianceFailures += 1;
            const diff = diffFirstMismatchPath(normMan, JSON.parse(wholeNormManifestP2));
            caseFailures.push(`[${chunkMode}] 5-chunking ProgramManifest divergence at ${diff}`);
          }
        }
      }

      const oracleDiff = diffFirstMismatchPath(JSON.parse(wholeNormP2), normOracle);
      if (oracleDiff) {
        report.conformanceCorpus.oracleDiffFailures += 1;
        caseFailures.push(`Oracle differential mismatch at ${oracleDiff}`);
      }

      // Stitched [prefix, continuation] incremental session run on 30 streaming_prefix cases!
      let prefixDoc = null;
      let stitchedDoc = null;
      if (typeof c.prefix === 'string') {
        const sStream = createCompilerSession(
          {
            sessionId: `sess_${c.id}_stitch`,
            messageId: `msg_${c.id}`,
            resourceLimits: limitsOverride,
          },
          registry,
        );
        const cStream = new BlockPatchConsumer({
          expectedSessionId: `sess_${c.id}_stitch`,
          expectedMessageId: `msg_${c.id}`,
        });

        const dPre = sStream.pushBytes(encodeUtf8(c.prefix));
        if (dPre.envelope) cStream.applyEnvelope(dPre.envelope);
        prefixDoc = sStream.exportAstSnapshot();
        const prefixReplayDoc = dPre.envelope ? cStream.exportCanonicalAst() : prefixDoc;
        if (!isDeepStrictEqual(prefixDoc, prefixReplayDoc)) {
          caseFailures.push(
            `[prefix] consumer replay != server snapshot at ${diffFirstMismatchPath(prefixReplayDoc, prefixDoc)}`,
          );
        }

        // Compare prefix snapshot against Oracle prefix snapshot!
        const oraclePrefix = oracleAnalyzeDocument(c.prefix, {
          streamTermination: 'STREAMING',
          resourceLimits: limitsOverride,
        });
        const prefixOracleDiff = diffFirstMismatchPath(
          normalizeAstForOracleComparison(prefixDoc),
          normalizeAstForOracleComparison(oraclePrefix),
        );
        if (prefixOracleDiff) {
          caseFailures.push(`[prefix] Oracle mismatch at ${prefixOracleDiff}`);
        }

        if (typeof c.continuation === 'string') {
          report.conformanceCorpus.stitchedContinuationRuns += 1;
          const dCont = sStream.pushBytes(encodeUtf8(c.continuation));
          if (dCont.envelope) cStream.applyEnvelope(dCont.envelope);
          if (term !== 'STREAMING') {
            const dFin = sStream.finish(term);
            if (dFin.envelope) cStream.applyEnvelope(dFin.envelope);
          }
          stitchedDoc = sStream.exportAstSnapshot();
          const stitchedReplay = cStream.exportCanonicalAst();
          if (!isDeepStrictEqual(stitchedDoc, stitchedReplay)) {
            caseFailures.push(
              `[continuation] consumer replay != server snapshot at ${diffFirstMismatchPath(stitchedReplay, stitchedDoc)}`,
            );
          }
        }
        sStream.dispose();
      }

      const expErrs = verifyCaseAgainstExpectations(
        c,
        wholeServerAst,
        prefixDoc,
        tracker,
        stitchedDoc,
      );
      if (expErrs.length > 0) {
        caseFailures.push(...expErrs);
      }

      // Verify recovery mode parity
      if (
        deriveActualRecoveryMode(wholeServerAst, prefixDoc) !==
        deriveActualRecoveryMode(oracleDoc, prefixDoc)
      ) {
        caseFailures.push('Recovery mode diverged from Phase 01 Oracle');
      }

      if (caseFailures.length === 0) {
        report.conformanceCorpus.passedBaseCases += 1;
      } else {
        report.conformanceCorpus.failedBaseCases += 1;
        report.conformanceCorpus.failures.push({ id: c.id, errors: caseFailures });
      }
    }

    const covReport = tracker.buildReport();
    report.conformanceCorpus.unconsumedNormativeAssertionFields =
      covReport.unconsumedNormativeCount;
    if (covReport.unconsumedNormativeCount > 0) {
      report.conformanceCorpus.failures.push({
        id: 'ASSERTION_COVERAGE',
        errors: [`Unconsumed fields: ${covReport.unconsumedNormativeFields.join(', ')}`],
      });
    }

    // 3. 14 Golden Streaming Prefix Steps (single continuous incremental session per progression!)
    const goldenDoc = JSON.parse(
      fs.readFileSync(
        path.join(PHASE01_DOCS_DIR, 'fixtures', 'streaming-golden-prefixes.json'),
        'utf8',
      ),
    );
    for (const prog of goldenDoc.progressions) {
      const steps = prog.steps || prog.byteSplitSteps || [];
      const sess = createCompilerSession(
        { sessionId: `sess_${prog.id}`, messageId: `msg_${prog.id}` },
        registry,
      );
      const cons = new BlockPatchConsumer({
        expectedSessionId: `sess_${prog.id}`,
        expectedMessageId: `msg_${prog.id}`,
      });

      let prevBytes = new Uint8Array(0);
      for (const st of steps) {
        report.goldenStreamingPrefixes.totalSteps += 1;
        const stepErrors = [];
        const fullStepBytes = st.hexBytes
          ? Uint8Array.from(Buffer.from(st.hexBytes, 'hex'))
          : encodeUtf8(st.prefix);
        const deltaBytes = fullStepBytes.subarray(prevBytes.length);
        prevBytes = fullStepBytes;

        if (deltaBytes.length > 0) {
          const d = sess.pushBytes(deltaBytes);
          if (d.envelope) {
            if (!validators.validateEnvelope(d.envelope)) {
              stepErrors.push('Envelope schema validation failed');
            }
            cons.applyEnvelope(d.envelope);
          }
        }
        if (st.streamTermination !== 'STREAMING') {
          const fin = sess.finish(st.streamTermination);
          if (fin.envelope) {
            if (!validators.validateEnvelope(fin.envelope)) {
              stepErrors.push('Final envelope schema validation failed');
            }
            cons.applyEnvelope(fin.envelope);
          }
        }

        const serverSnap = sess.exportAstSnapshot();
        const consumerSnap = cons.exportCanonicalAst();
        if (!isDeepStrictEqual(serverSnap, consumerSnap)) {
          stepErrors.push(
            `Consumer != Server at ${diffFirstMismatchPath(consumerSnap, serverSnap)}`,
          );
        }

        const oracleSnap = oracleAnalyzeDocument([fullStepBytes], {
          streamTermination: st.streamTermination,
        });
        const diff = diffFirstMismatchPath(
          normalizeAstForOracleComparison(serverSnap),
          normalizeAstForOracleComparison(oracleSnap),
        );
        if (diff) {
          stepErrors.push(`Oracle mismatch at ${diff}`);
        }

        if (stepErrors.length === 0) {
          report.goldenStreamingPrefixes.passedSteps += 1;
        } else {
          report.goldenStreamingPrefixes.failedSteps += 1;
          report.goldenStreamingPrefixes.failures.push({
            id: `${prog.id}#step${st.step}`,
            errors: stepErrors,
          });
        }
      }
      sess.dispose();
    }
  }

  // 4. 51 Static Semantics Cases + 17 EBNF Grammar Conformance Groups
  if (['all', 'static_semantics', 'differential'].includes(mode)) {
    for (const tc of STATIC_SEMANTICS_SOURCES) {
      report.staticSemantics.total += 1;
      const oracleDoc = oracleAnalyzeDocument(tc.source, { streamTermination: 'EOF_NORMAL' });
      const run = compileIncrementalWithReplay(generateAllFiveChunkings(tc.source).syntax_boundary_cut, {
        registry,
        streamTermination: 'EOF_NORMAL',
        sessionId: `sess_${tc.id}`,
        messageId: `msg_${tc.id}`,
      });
      const errs = [...run.schemaErrors];
      if (!isDeepStrictEqual(run.serverAst, run.consumerAst)) {
        errs.push(`Replay mismatch: ${diffFirstMismatchPath(run.consumerAst, run.serverAst)}`);
      }
      const diff = diffFirstMismatchPath(
        normalizeAstForOracleComparison(run.serverAst),
        normalizeAstForOracleComparison(oracleDoc),
      );
      if (diff) errs.push(`Oracle mismatch: ${diff}`);

      if (errs.length === 0) {
        report.staticSemantics.passed += 1;
      } else {
        report.staticSemantics.failed += 1;
        report.staticSemantics.failures.push({ id: tc.id, errors: errs });
      }
    }

    for (const row of GRAMMAR_MATRIX_ROWS) {
      report.staticSemantics.grammarGroupsTotal += 1;
      const validTerm = row.validTerm || 'EOF_NORMAL';
      const oraclePos = oracleAnalyzeDocument(row.validSample, { streamTermination: validTerm });
      const oracleNeg = oracleAnalyzeDocument(row.invalidSample, { streamTermination: 'EOF_NORMAL' });

      const runPos = compileIncrementalWithReplay(
        generateAllFiveChunkings(row.validSample).seeded_random,
        {
          registry,
          streamTermination: validTerm,
          sessionId: `sess_${row.id}_pos`,
          messageId: `msg_${row.id}_pos`,
        },
      );
      const runNeg = compileIncrementalWithReplay(
        generateAllFiveChunkings(row.invalidSample).seeded_random,
        {
          registry,
          streamTermination: 'EOF_NORMAL',
          sessionId: `sess_${row.id}_neg`,
          messageId: `msg_${row.id}_neg`,
        },
      );

      const errs = [...runPos.schemaErrors, ...runNeg.schemaErrors];
      const dPos = diffFirstMismatchPath(
        normalizeAstForOracleComparison(runPos.serverAst),
        normalizeAstForOracleComparison(oraclePos),
      );
      const dNeg = diffFirstMismatchPath(
        normalizeAstForOracleComparison(runNeg.serverAst),
        normalizeAstForOracleComparison(oracleNeg),
      );
      if (dPos) errs.push(`Positive sample Oracle mismatch: ${dPos}`);
      if (dNeg) errs.push(`Negative sample Oracle mismatch: ${dNeg}`);
      if (!isDeepStrictEqual(runPos.serverAst, runPos.consumerAst)) {
        errs.push('Positive sample consumer replay mismatch');
      }
      if (!isDeepStrictEqual(runNeg.serverAst, runNeg.consumerAst)) {
        errs.push('Negative sample consumer replay mismatch');
      }

      if (errs.length === 0) {
        report.staticSemantics.grammarGroupsPassed += 1;
      } else {
        report.staticSemantics.failures.push({ id: row.id, errors: errs });
      }
    }
  }

  // 5. 47 Phase 01 R2 Reactive Provenance Cases (read via fresh Oracle report in OS tmp dir so Phase 01 results stay untouched!)
  if (['all', 'reactive_provenance', 'differential'].includes(mode)) {
    const tmpOracleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iui-p02-prov-oracle-'));
    try {
      const provOracleReport = runPhase01ProvenanceOracle({ resultsDir: tmpOracleDir });
      for (const item of provOracleReport.results) {
        report.reactiveProvenance.total += 1;
        if (!item.source) {
          // PROV-25-BOOL-01 / PROV-25-BOOL-02 validator boolean gate checks (verified on Phase 02 prefix AST!)
          const c126Doc = JSON.parse(
            fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'fixtures', 'conformance-corpus.json'), 'utf8'),
          ).cases.find((x) => x.id === 'IUI-C126');
          const prefixRun = compileIncrementalWithReplay(
            generateAllFiveChunkings(c126Doc.prefix).syntax_boundary_cut,
            {
              registry,
              streamTermination: 'STREAMING',
              sessionId: `sess_${item.id}`,
              messageId: `msg_${item.id}`,
            },
          );
          const mutated = structuredClone(c126Doc);
          mutated.intermediateExpectation.jsExecutionForbidden = false;
          const mutErrs = verifyCaseAgainstExpectations(mutated, prefixRun.serverAst, prefixRun.serverAst);
          if (mutErrs.length > 0 && prefixRun.schemaErrors.length === 0) {
            report.reactiveProvenance.passed += 1;
          } else {
            report.reactiveProvenance.failed += 1;
            report.reactiveProvenance.failures.push({
              id: item.id,
              errors: ['Failed to detect mutated intermediateExpectation.jsExecutionForbidden'],
            });
          }
          continue;
        }

        const oracleDoc = oracleAnalyzeDocument(item.source, { streamTermination: 'EOF_NORMAL' });
        const run = compileIncrementalWithReplay(
          generateAllFiveChunkings(item.source).syntax_boundary_cut,
          {
            registry,
            streamTermination: 'EOF_NORMAL',
            sessionId: `sess_${item.id}`,
            messageId: `msg_${item.id}`,
          },
        );
        const errs = [...run.schemaErrors];
        if (!isDeepStrictEqual(run.serverAst, run.consumerAst)) {
          errs.push(`Consumer replay mismatch: ${diffFirstMismatchPath(run.consumerAst, run.serverAst)}`);
        }
        const diff = diffFirstMismatchPath(
          normalizeAstForOracleComparison(run.serverAst),
          normalizeAstForOracleComparison(oracleDoc),
        );
        if (diff) errs.push(`Oracle mismatch: ${diff}`);

        if (errs.length === 0) {
          report.reactiveProvenance.passed += 1;
        } else {
          report.reactiveProvenance.failed += 1;
          report.reactiveProvenance.failures.push({ id: item.id, errors: errs });
        }
      }
    } finally {
      fs.rmSync(tmpOracleDir, { recursive: true, force: true });
    }
  }

  report.allPassed =
    report.complexExamples.failed === 0 &&
    report.conformanceCorpus.failedBaseCases === 0 &&
    report.conformanceCorpus.unconsumedNormativeAssertionFields === 0 &&
    report.goldenStreamingPrefixes.failedSteps === 0 &&
    report.staticSemantics.failed === 0 &&
    report.staticSemantics.grammarGroupsPassed === report.staticSemantics.grammarGroupsTotal &&
    report.reactiveProvenance.failed === 0;

  fs.mkdirSync(resultsDir, { recursive: true });
  const outName =
    mode === 'all'
      ? 'differential-and-conformance-report.json'
      : `${mode}-report.json`;
  fs.writeFileSync(
    path.join(resultsDir, outName),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );

  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  let mode = 'all';
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--mode=')) mode = arg.slice(7);
  }
  const rep = runDifferentialAndConformanceSuite({ mode });
  console.log(
    JSON.stringify(
      {
        mode: rep.mode,
        allPassed: rep.allPassed,
        complexExamples: {
          total: rep.complexExamples.total,
          passed: rep.complexExamples.passed,
          failed: rep.complexExamples.failed,
          chunkRuns: rep.complexExamples.chunkRuns,
          replayParityPasses: rep.complexExamples.replayParityPasses,
          failures: rep.complexExamples.failures.slice(0, 5),
        },
        conformanceCorpus: {
          totalBaseCases: rep.conformanceCorpus.totalBaseCases,
          passedBaseCases: rep.conformanceCorpus.passedBaseCases,
          failedBaseCases: rep.conformanceCorpus.failedBaseCases,
          chunkRuns: rep.conformanceCorpus.chunkRuns,
          stitchedContinuationRuns: rep.conformanceCorpus.stitchedContinuationRuns,
          replayParityPasses: rep.conformanceCorpus.replayParityPasses,
          unconsumedNormativeAssertionFields:
            rep.conformanceCorpus.unconsumedNormativeAssertionFields,
          failures: rep.conformanceCorpus.failures.slice(0, 10),
        },
        goldenStreamingPrefixes: rep.goldenStreamingPrefixes,
        staticSemantics: {
          total: rep.staticSemantics.total,
          passed: rep.staticSemantics.passed,
          failed: rep.staticSemantics.failed,
          grammarGroupsTotal: rep.staticSemantics.grammarGroupsTotal,
          grammarGroupsPassed: rep.staticSemantics.grammarGroupsPassed,
          failures: rep.staticSemantics.failures.slice(0, 5),
        },
        reactiveProvenance: {
          total: rep.reactiveProvenance.total,
          passed: rep.reactiveProvenance.passed,
          failed: rep.reactiveProvenance.failed,
          failures: rep.reactiveProvenance.failures.slice(0, 5),
        },
      },
      null,
      2,
    ),
  );
  process.exit(rep.allPassed ? 0 : 1);
}
