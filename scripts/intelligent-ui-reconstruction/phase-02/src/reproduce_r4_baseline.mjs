#!/usr/bin/env node
/**
 * Phase 02 R4 Pre-Remediation Failure Reproduction Script (Baseline HEAD 89dad385).
 *
 * Reproduces and persists hard evidence of the two R4 blocking defects BEFORE any R4 fix is applied:
 *   1. P1-01: `CompileDelta` only returns an unserialized JS `BlockPatchEnvelope` object (`serializedEnvelope` missing),
 *      `LoopbackServer` re-invokes `JSON.stringify(envelope)` on every emitted frame, and measuring full wire
 *      serialization (`R3_COMPAT_EXTERNAL_STRINGIFY`) incurs an extra full `JSON.stringify` pass over ~3.38 MiB.
 *   2. P1-02: `validatePerformanceReportFreshness` in `benchmark_phase02_gate.mjs` trusts `report.passed`,
 *      `report.allPassed`, and `report.actualP50` without validating `rawSamples` or strict parameters,
 *      allowing Mutations A, B, C, and D to falsely return `usableAsPass = true`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  PHASE02_DIR,
  REPO_ROOT,
  validatePerformanceReportFreshness,
} from '../benchmark_phase02_gate.mjs';
import { runWireReadyBenchmarkSuite } from '../benchmark_wire_ready.mjs';

const __filename = fileURLToPath(import.meta.url);
const RESULTS_DIR = path.join(PHASE02_DIR, 'results');
const COMPILER_DIST = path.join(
  REPO_ROOT,
  'packages',
  'intelligent-ui-compiler',
  'dist',
  'src',
  'index.js',
);

const { runStreamingSseLoopbackClient, startCompilerLoopbackServer } = await import(
  pathToFileURL(COMPILER_DIST).href
);

// 1. Run benchmark_wire_ready.mjs (CORE_COMPILE + WIRE_READY_COMPILE + R3_COMPAT_STRINGIFY) on unmodified 89dad385
const wireBenchPreFix = await runWireReadyBenchmarkSuite({
  scope: 'ALL',
  warmup: 10,
  runs: 35,
  chunkBytes: 1024,
  seed: 0,
  output: null,
});

// 2. Spy on JSON.stringify during LoopbackServer streaming to count redundant envelope JSON.stringify calls
let envelopeStringifyCallsInLoopback = 0;
const origStringify = JSON.stringify;
JSON.stringify = function patchedStringify(value, replacer, space) {
  if (
    value &&
    typeof value === 'object' &&
    value.protocolVersion === 'iui-patch/1.0' &&
    'envelopeHash' in value &&
    'metricsReference' in value
  ) {
    envelopeStringifyCallsInLoopback += 1;
  }
  return origStringify.call(this, value, replacer, space);
};

const enc = new TextEncoder();
const server = await startCompilerLoopbackServer();
try {
  await runStreamingSseLoopbackClient({
    server,
    sessionId: 'r4_repro_lb',
    messageId: 'mr4_repro_lb',
    chunks: [
      enc.encode('<Stack gap="sm">'),
      enc.encode('<Card title="复现"><Text>测试</Text></Card>'),
      enc.encode('</Stack>'),
    ],
    pacedChunkAck: false,
  });
} finally {
  JSON.stringify = origStringify;
  await server.close();
}

// 3. Reproduce the 4 external reviewer report-validation mutations against unmodified 89dad385 validator
const baseR3Report = JSON.parse(
  fs.readFileSync(path.join(RESULTS_DIR, 'performance-r3-report.json'), 'utf8'),
);

const clone = (v) => JSON.parse(JSON.stringify(v));

const reviewerFourMutations = [
  {
    id: 'Mutation_A_delete_rawSamples',
    description: 'delete report.rawSamples',
    mutate: (r) => {
      delete r.rawSamples;
    },
  },
  {
    id: 'Mutation_B_all_91ms_samples_with_36ms_actualP50',
    description: 'report.rawSamples = Array(35).fill(91) while keeping actualP50 = 36.9901',
    mutate: (r) => {
      r.rawSamples = Array(35).fill(91);
      r.actualP50 = 36.9901;
    },
  },
  {
    id: 'Mutation_C_cardCount_1',
    description: 'report.parameters.cardCount = 1',
    mutate: (r) => {
      r.parameters.cardCount = 1;
    },
  },
  {
    id: 'Mutation_D_delete_parameters_runs',
    description: 'delete report.parameters.runs',
    mutate: (r) => {
      delete r.parameters.runs;
    },
  },
];

const mutationResults = reviewerFourMutations.map((m) => {
  const mutated = clone(baseR3Report);
  m.mutate(mutated);
  const verdict = validatePerformanceReportFreshness(mutated);
  return {
    id: m.id,
    description: m.description,
    expectedUsableAsPass: false,
    actualUsableAsPassOn89dad385: verdict.usableAsPass,
    falselyAcceptedLeak: verdict.usableAsPass === true,
    validatorOutput: verdict,
  };
});

const leakedCount = mutationResults.filter((m) => m.falselyAcceptedLeak).length;

const preFixEvidence = {
  generatedAt: new Date().toISOString(),
  baselineHeadSha: wireBenchPreFix.headSha,
  compilerSourceSha256: wireBenchPreFix.compilerSourceSha256,
  nodeVersion: process.version,
  v8Version: process.versions.v8,
  machine: wireBenchPreFix.machine,
  p1_01_wireReadyMissingAndDoubleStringifyReproduction: {
    wireReadyDeliveredOn89dad385: wireBenchPreFix.results.wireReadyCompile.wireReadyDelivered,
    wireReadyFailureReasonOn89dad385: wireBenchPreFix.results.wireReadyCompile.failureReason,
    loopbackServerRedundantEnvelopeJsonStringifyCallsOn3ChunkProbe:
      envelopeStringifyCallsInLoopback,
    coreCompileP50Ms: wireBenchPreFix.results.coreCompile.stats.p50,
    coreCompileP95Ms: wireBenchPreFix.results.coreCompile.stats.p95,
    r3CompatExternalStringifyP50Ms:
      wireBenchPreFix.results.r3CompatExternalStringify.stats.p50,
    r3CompatExternalStringifyP95Ms:
      wireBenchPreFix.results.r3CompatExternalStringify.stats.p95,
    doubleStringifyOverheadDeltaP50Ms: Number(
      (
        wireBenchPreFix.results.r3CompatExternalStringify.stats.p50 -
        wireBenchPreFix.results.coreCompile.stats.p50
      ).toFixed(4),
    ),
    doubleStringifyOverheadPct: Number(
      (
        ((wireBenchPreFix.results.r3CompatExternalStringify.stats.p50 -
          wireBenchPreFix.results.coreCompile.stats.p50) /
          wireBenchPreFix.results.coreCompile.stats.p50) *
        100
      ).toFixed(2),
    ),
    coreCompileRawSamplesMs: wireBenchPreFix.results.coreCompile.stats.rawSamples,
    r3CompatExternalStringifyRawSamplesMs:
      wireBenchPreFix.results.r3CompatExternalStringify.stats.rawSamples,
  },
  p1_02_validatorFourMutationsLeakReproduction: {
    baseReportRunId: baseR3Report.runId,
    totalReviewerMutationsTested: mutationResults.length,
    falselyAcceptedLeakCountOn89dad385: leakedCount,
    allFourReviewerMutationsLeakedOn89dad385: leakedCount === 4,
    mutationResults,
  },
};

const outPath = path.join(RESULTS_DIR, 'r4-baseline-reproduction-89dad385.json');
fs.writeFileSync(outPath, JSON.stringify(preFixEvidence, null, 2) + '\n', 'utf8');

console.log(
  JSON.stringify(
    {
      outPath,
      baselineHeadSha: preFixEvidence.baselineHeadSha,
      wireReadyDeliveredOn89dad385:
        preFixEvidence.p1_01_wireReadyMissingAndDoubleStringifyReproduction
          .wireReadyDeliveredOn89dad385,
      loopbackEnvelopeStringifyCalls: envelopeStringifyCallsInLoopback,
      coreCompileP50Ms:
        preFixEvidence.p1_01_wireReadyMissingAndDoubleStringifyReproduction.coreCompileP50Ms,
      r3CompatExternalStringifyP50Ms:
        preFixEvidence.p1_01_wireReadyMissingAndDoubleStringifyReproduction
          .r3CompatExternalStringifyP50Ms,
      doubleStringifyOverheadPct:
        preFixEvidence.p1_01_wireReadyMissingAndDoubleStringifyReproduction
          .doubleStringifyOverheadPct,
      falselyAcceptedLeakCountOn89dad385: leakedCount,
    },
    null,
    2,
  ),
);
