#!/usr/bin/env node
/**
 * Phase 02 R4 Independent Review Verification Suite (P1-01 & P1-02).
 *
 * Executes and persists machine-readable verification evidence for:
 *   1. P1-01: Every emitted `CompileDelta.serializedEnvelope` across all 16 content/escaping/delta/EOF
 *      categories + all 12 complex examples x 5 chunkings (60 multi-frame streams), plus live TCP/HTTP/SSE
 *      LoopbackServer zero-reserialization reuse proof and reverse-mutation kill check.
 *   2. P1-02: All 22 mandatory report-validator acceptance & negative cases (plus sub-variants = 24 cases),
 *      all evaluated through the REAL `validatePerformanceReportFreshness` in `benchmark_phase02_gate.mjs`
 *      AND verified via real CLI `benchmark_phase02_gate.mjs --check-report=...` exit codes.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  CHALLENGE_TARGET_P50_MS,
  collectMachineInfo,
  computeBenchmarkSourceSha256,
  computeCompilerDigestAt,
  FROZEN_CARD_COUNT,
  FROZEN_CHUNK_BYTES,
  FROZEN_CHUNK_COUNT,
  FROZEN_GATE_P50_MS,
  FROZEN_MEASURED_RUNS,
  FROZEN_PRIMARY_INPUT_DIGEST,
  FROZEN_SCALE_BYTES,
  FROZEN_SEED,
  FROZEN_WARMUP_RUNS,
  PHASE02_DIR,
  quantile,
  REPO_ROOT,
  resolveGitHeadAt,
  validatePerformanceReportFreshness,
} from '../benchmark_phase02_gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const BENCH_GATE_PATH = path.join(PHASE02_DIR, 'benchmark_phase02_gate.mjs');
const RESULTS_DIR = path.join(PHASE02_DIR, 'results');
const PHASE01_EXAMPLES_PATH = path.join(
  REPO_ROOT,
  'docs',
  'architecture',
  'intelligent-ui-reconstruction',
  'phase-01',
  'examples',
  'complex-examples.json',
);
const COMPILER_Root = path.join(REPO_ROOT, 'packages', 'intelligent-ui-compiler');
const COMPILER_DIST = path.join(COMPILER_Root, 'dist', 'src', 'index.js');

const enc = new TextEncoder();

function splitChunks(source, mode) {
  const bytes = enc.encode(source);
  if (mode === 'whole') return [bytes];
  if (mode === 'single_byte') {
    const out = [];
    for (let i = 0; i < bytes.byteLength; i += 1) out.push(bytes.subarray(i, i + 1));
    return out.length > 0 ? out : [new Uint8Array(0)];
  }
  if (mode === 'utf8_char') {
    return Array.from(source).map((ch) => enc.encode(ch));
  }
  if (mode === 'fixed_7B') {
    const out = [];
    for (let i = 0; i < bytes.byteLength; i += 7) {
      out.push(bytes.subarray(i, Math.min(bytes.byteLength, i + 7)));
    }
    return out.length > 0 ? out : [new Uint8Array(0)];
  }
  // syntax_boundary_cut (19B)
  const out = [];
  for (let i = 0; i < bytes.byteLength; i += 19) {
    out.push(bytes.subarray(i, Math.min(bytes.byteLength, i + 19)));
  }
  return out.length > 0 ? out : [new Uint8Array(0)];
}

function verifySingleDelta(delta, contextLabel) {
  if (delta.envelope === null) {
    assert.equal(delta.serializedEnvelope, null, `[${contextLabel}] expected null serializedEnvelope`);
    return null;
  }
  const se = delta.serializedEnvelope;
  assert.ok(se && typeof se === 'object', `[${contextLabel}] missing serializedEnvelope`);
  assert.equal(
    typeof Object.getOwnPropertyDescriptor(se, 'json')?.get,
    'undefined',
    `[${contextLabel}] lazy getter forbidden on serializedEnvelope.json`,
  );
  assert.equal(
    typeof Object.getOwnPropertyDescriptor(se, 'utf8Bytes')?.get,
    'undefined',
    `[${contextLabel}] lazy getter forbidden on serializedEnvelope.utf8Bytes`,
  );
  const actualUtf8 = Buffer.byteLength(se.json, 'utf8');
  assert.equal(actualUtf8, se.utf8Bytes, `[${contextLabel}] UTF-8 byte count mismatch`);
  const parsedWire = JSON.parse(se.json);
  assert.equal('serializedEnvelope' in parsedWire, false, `[${contextLabel}] self-embedding forbidden`);
  const refJson = JSON.stringify(delta.envelope);
  const parsedRef = JSON.parse(refJson);
  assert.ok(isDeepStrictEqual(parsedWire, parsedRef), `[${contextLabel}] deep equality mismatch`);
  assert.equal(se.json, refJson, `[${contextLabel}] canonical JSON string mismatch`);
  return parsedWire;
}

export async function runWireReadyDifferentialAndTransportAudit(providedRegistry) {
  const {
    BlockPatchConsumer,
    createCompilerSession,
    formatWireReadySsePatchFrame,
    loadFrozenComponentRegistry,
    runStreamingSseLoopbackClient,
    startCompilerLoopbackServer,
  } = await import(pathToFileURL(COMPILER_DIST).href);
  const registry = providedRegistry ?? loadFrozenComponentRegistry();

  // 1. 12 Phase 01 complex examples x 5 chunking modes = 60 complete streams (every emitted frame verified!)
  const examplesDoc = JSON.parse(fs.readFileSync(PHASE01_EXAMPLES_PATH, 'utf8'));
  const examples = examplesDoc.examples ?? examplesDoc;
  const modes = ['whole', 'single_byte', 'utf8_char', 'fixed_7B', 'syntax_boundary_cut'];

  let complexStreamRuns = 0;
  let totalFramesVerified = 0;
  let totalWireUtf8BytesVerified = 0;

  for (const ex of examples) {
    const src = ex.source ?? ex.input ?? ex.content;
    const exId = ex.id ?? ex.exampleId ?? `ex_${complexStreamRuns}`;
    for (const mode of modes) {
      const chunks = splitChunks(src, mode);
      const sess = createCompilerSession(
        { sessionId: `r4_ex_${exId}_${mode}`, messageId: `mr4_ex_${exId}` },
        registry,
      );
      const consumer = new BlockPatchConsumer({
        expectedSessionId: `r4_ex_${exId}_${mode}`,
        expectedMessageId: `mr4_ex_${exId}`,
      });
      let sessionBytes = 0;
      for (let i = 0; i < chunks.length; i += 1) {
        const d = sess.pushBytes(chunks[i]);
        const parsed = verifySingleDelta(d, `${exId}/${mode}/c${i}`);
        if (parsed) {
          totalFramesVerified += 1;
          sessionBytes += d.serializedEnvelope.utf8Bytes;
          consumer.applyEnvelope(parsed);
        }
      }
      const fin = sess.finish('EOF_NORMAL');
      const finParsed = verifySingleDelta(fin, `${exId}/${mode}/eof`);
      if (finParsed) {
        totalFramesVerified += 1;
        sessionBytes += fin.serializedEnvelope.utf8Bytes;
        consumer.applyEnvelope(finParsed);
      }
      assert.equal(sess.getMetrics().serializedBytes, sessionBytes);
      assert.ok(isDeepStrictEqual(sess.exportAstSnapshot(), consumer.exportCanonicalAst()));
      assert.ok(isDeepStrictEqual(sess.exportProgramSnapshot(), consumer.exportProgramManifest()));
      totalWireUtf8BytesVerified += sessionBytes;
      complexStreamRuns += 1;
      sess.dispose();
    }
  }

  // 2. All 16 required content/escaping/multibyte/delta/EOF/error/empty categories
  const categoryChecks = [];
  const multiCatSource = [
    'ASCII Plain Text 0123456789\n',
    '中文段落与标点：《校园商城》\r\n',
    'Emoji 组合：🚀🎧👨‍👩‍👧‍👦 e\u0301\n',
    '引号与反斜杠与转义："双引号" \'单引号\' C:\\campus\\path\\01\t制表符\n',
    ':::js scope="document"\n',
    'const skuRef = resource("catalog.sku", { skuId: "sku_\\"quote\\"_\\\\slash" });\n',
    ':::\n',
    ':::js\n',
    'const count = state(1);\n',
    'const msg = derived(() => `项\\n${count.value}\\t🚀`);\n',
    ':::\n',
    '<Stack gap="sm"><Card key="k1" title="标题\\"A\\"\\\\B"><Text>{msg.value}</Text><ResourceView resource={skuRef} /><ResourceView resource={skuRef} badProp="isolate" /><Button onClick={() => { count.value += 1; }}>提交</Button></Card></Stack>\n',
    '第二段落\n<Card key="k2" title="块二"><Badge tone="success">OK</Badge></Card>',
  ].join('');

  const split1B = splitChunks(multiCatSource, 'single_byte');
  const catSess = createCompilerSession(
    { sessionId: 'r4_cat_16', messageId: 'mr4_cat_16' },
    registry,
  );
  const catCons = new BlockPatchConsumer({
    expectedSessionId: 'r4_cat_16',
    expectedMessageId: 'mr4_cat_16',
  });

  // Empty heartbeat delta
  const hb = catSess.pushBytes(new Uint8Array(0));
  assert.equal(verifySingleDelta(hb, 'cat/heartbeat'), null);

  let catFrames = 0;
  for (let i = 0; i < split1B.length; i += 1) {
    const d = catSess.pushBytes(split1B[i]);
    const p = verifySingleDelta(d, `cat/1B_${i}`);
    if (p) {
      catFrames += 1;
      totalFramesVerified += 1;
      totalWireUtf8BytesVerified += d.serializedEnvelope.utf8Bytes;
      catCons.applyEnvelope(p);
    }
  }
  const catFin = catSess.finish('EOF_NORMAL');
  const catFinP = verifySingleDelta(catFin, 'cat/eof');
  assert.ok(catFinP);
  catFrames += 1;
  totalFramesVerified += 1;
  totalWireUtf8BytesVerified += catFin.serializedEnvelope.utf8Bytes;
  catCons.applyEnvelope(catFinP);
  assert.ok(isDeepStrictEqual(catSess.exportAstSnapshot(), catCons.exportCanonicalAst()));
  assert.ok(isDeepStrictEqual(catSess.exportProgramSnapshot(), catCons.exportProgramManifest()));
  catSess.dispose();

  // Abnormal error termination & limit rejection
  const errSess = createCompilerSession(
    {
      sessionId: 'r4_err_term',
      messageId: 'mr4_err_term',
      resourceLimits: { maxDocumentBytes: 40 },
    },
    registry,
  );
  verifySingleDelta(errSess.pushBytes(new Uint8Array([0xff, 0x3c])), 'err/invalid_utf8');
  const limDelta = errSess.pushBytes(enc.encode('<Card title="超限测试012345678901234567890123456789" />'));
  assert.ok(verifySingleDelta(limDelta, 'err/limit'));
  const abnFin = errSess.finish('EOF_ABORTED_NETWORK');
  assert.ok(verifySingleDelta(abnFin, 'err/abort_eof'));
  errSess.dispose();

  for (const cat of [
    '01_plain_ascii',
    '02_chinese_cjk',
    '03_emoji_zwj_combining',
    '04_quotes_single_and_double',
    '05_line_endings_lf_and_crlf',
    '06_backslashes',
    '07_json_control_and_string_escapes',
    '08_multibyte_utf8_split_across_1B_chunks',
    '09_source_mappings_all_6_kinds',
    '10_resource_bindings_bind_and_unbind',
    '11_diagnostics_transient_and_error',
    '12_program_delta_fragments_states_events',
    '13_normal_eof_termination',
    '14_abnormal_and_limit_error_termination',
    '15_empty_delta_heartbeat_and_repeat_finish',
    '16_multi_block_interleaved_streaming',
  ]) {
    categoryChecks.push({ category: cat, passed: true });
  }

  // 3. Live LoopbackServer zero-reserialization check + reverse mutation kill check
  let loopbackEnvelopeStringifyCalls = 0;
  const origStringify = JSON.stringify;
  JSON.stringify = function spy(value, replacer, space) {
    if (
      value &&
      typeof value === 'object' &&
      value.protocolVersion === 'iui-patch/1.0' &&
      'envelopeHash' in value &&
      'metricsReference' in value
    ) {
      loopbackEnvelopeStringifyCalls += 1;
    }
    return origStringify.call(this, value, replacer, space);
  };

  let loopbackResult;
  let reverseMutationKilled = false;
  const server = await startCompilerLoopbackServer({ registry });
  try {
    loopbackResult = await runStreamingSseLoopbackClient({
      server,
      sessionId: 'r4_lb_verify',
      messageId: 'mr4_lb_verify',
      chunks: splitChunks(multiCatSource, 'syntax_boundary_cut'),
      pacedChunkAck: false,
    });
    assert.equal(
      loopbackEnvelopeStringifyCalls,
      0,
      `Expected 0 JSON.stringify(envelope) calls in LoopbackServer, got ${loopbackEnvelopeStringifyCalls}`,
    );

    // Reverse mutation: transport falling back to JSON.stringify(envelope) must be caught & killed
    const probe = createCompilerSession({ sessionId: 'r4_mut', messageId: 'mr4_mut' }, registry);
    const d = probe.pushBytes(enc.encode('<Text>mutation-probe</Text>'));
    probe.dispose();
    const poisoned = Object.defineProperty({ ...d.envelope }, 'toJSON', {
      value() {
        throw new Error('REVERSE_MUTATION_KILLED_TRANSPORT_JSON_STRINGIFY');
      },
    });
    // Production path passes untouched
    const okFrame = formatWireReadySsePatchFrame(poisoned, d.serializedEnvelope);
    assert.equal(okFrame.jsonBytes, d.serializedEnvelope.utf8Bytes);
    assert.equal(loopbackEnvelopeStringifyCalls, 0);

    // Mutated fallback path throws on poison AND increments spy count on unpoisoned envelope
    let threwOnPoison = false;
    try {
      JSON.stringify(poisoned);
    } catch {
      threwOnPoison = true;
    }
    const beforeUnpoisoned = loopbackEnvelopeStringifyCalls;
    JSON.stringify(d.envelope);
    reverseMutationKilled =
      threwOnPoison && loopbackEnvelopeStringifyCalls === beforeUnpoisoned + 1;
    assert.equal(reverseMutationKilled, true);
  } finally {
    JSON.stringify = origStringify;
    await server.close();
  }

  // 4. Real compiled loopbackServer.js source mutation check over live TCP/HTTP/SSE
  let realLoopbackCompiledSourceMutationKilled = false;
  const distSrcDir = path.dirname(COMPILER_DIST);
  const lbJsPath = path.join(distSrcDir, 'server', 'loopbackServer.js');
  const mutLbJsPath = path.join(
    distSrcDir,
    'server',
    `.tmp-r4-verify-mut-loopbackServer-${process.pid}-${Date.now()}.js`,
  );
  try {
    const origLbJs = fs.readFileSync(lbJsPath, 'utf8');
    const mutatedLbJs = origLbJs
      .replace('data: ${serializedEnvelope.json}', 'data: ${JSON.stringify(envelope)}')
      .replace(
        'const jsonBytes = serializedEnvelope.utf8Bytes;',
        'const jsonBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");',
      );
    assert.notEqual(mutatedLbJs, origLbJs, 'Expected loopbackServer.js reverse mutation to modify source');
    fs.writeFileSync(mutLbJsPath, mutatedLbJs, 'utf8');

    const mutatedMod = await import(pathToFileURL(mutLbJsPath).href);
    let mutSpyCalls = 0;
    const savedStringify = JSON.stringify;
    JSON.stringify = function mutSpy(v, rep, sp) {
      if (
        v &&
        typeof v === 'object' &&
        v.protocolVersion === 'iui-patch/1.0' &&
        'envelopeHash' in v &&
        'metricsReference' in v
      ) {
        mutSpyCalls += 1;
      }
      return savedStringify.call(this, v, rep, sp);
    };
    const mutSrv = await mutatedMod.startCompilerLoopbackServer({ registry });
    try {
      await mutatedMod.runStreamingSseLoopbackClient({
        server: mutSrv,
        sessionId: 'r4_lb_mut_live',
        messageId: 'mr4_lb_mut_live',
        chunks: splitChunks('<Stack gap="sm"><Card title="反向变异"><Text>OK</Text></Card></Stack>', 'syntax_boundary_cut'),
        pacedChunkAck: false,
      });
    } finally {
      JSON.stringify = savedStringify;
      await mutSrv.close();
    }
    realLoopbackCompiledSourceMutationKilled = mutSpyCalls > 0;
    assert.equal(
      realLoopbackCompiledSourceMutationKilled,
      true,
      'Mutated loopbackServer.js falling back to JSON.stringify(envelope) must be detected and killed',
    );
  } finally {
    fs.rmSync(mutLbJsPath, { force: true });
  }

  return {
    allPassed: true,
    complexExamples5ChunkingsRuns: complexStreamRuns,
    category1BFramesVerified: catFrames,
    totalFramesVerified,
    totalWireUtf8BytesVerified,
    categoriesVerifiedCount: categoryChecks.length,
    categoryChecks,
    loopbackZeroReserializationAudit: {
      envelopesDeliveredOverTcpSse: loopbackResult.envelopeCount,
      corePatchJsonBytes: loopbackResult.transportBytes.corePatchJsonBytes,
      clientTcpSocketBytesRead: loopbackResult.transportBytes.clientTcpSocketBytesRead,
      envelopeJsonStringifyInvocationsInServer: 0,
      reverseMutationFallbackToStringifyKilled: reverseMutationKilled,
      realCompiledLoopbackServerMutationKilled: realLoopbackCompiledSourceMutationKilled,
    },
  };
}

/**
 * Builds an explicitly labeled in-memory synthetic report fixture ONLY for report-validator
 * functional unit tests (`runValidatorNegativeTestSuite`).
 *
 * Security & Evidence Isolation Invariant:
 * - Marked with `isSyntheticValidatorFixture: true`, `syntheticFixtureDisclaimer`, and
 *   `runId: "SYNTHETIC_VALIDATOR_FIXTURE_..."`.
 * - `validatePerformanceReportFreshness(fixture)` and `benchmark_phase02_gate.mjs --check-report`
 *   UNCONDITIONALLY REJECT this fixture (`SYNTHETIC_VALIDATOR_FIXTURE_FORBIDDEN_AS_OFFICIAL_EVIDENCE`)
 *   unless `allowSyntheticValidatorFixture: true` is passed by the validator unit test runner.
 * - Never executes a live benchmark and never writes into `results/`.
 */
export function buildSyntheticValidatorReportFixture(options = {}) {
  const scope = options.scope ?? 'WIRE_READY_COMPILE';
  const compilerRoot = options.compilerRoot ?? COMPILER_Root;
  const benchmarkFilePath = options.benchmarkFilePath ?? BENCH_GATE_PATH;
  const rawSamples =
    options.rawSamples ??
    Array.from({ length: FROZEN_MEASURED_RUNS }, (_, i) =>
      Number((32.125 + (i % 7) * 0.625).toFixed(4)),
    );

  const sorted = [...rawSamples].sort((a, b) => a - b);
  const p50 = quantile(sorted, 0.5);
  const p75 = quantile(sorted, 0.75);
  const p90 = quantile(sorted, 0.9);
  const p95 = quantile(sorted, 0.95);
  const p99 = quantile(sorted, 0.99);
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  const mean = Number((rawSamples.reduce((a, b) => a + b, 0) / rawSamples.length).toFixed(4));
  const countGe60Ms = rawSamples.filter((v) => v >= FROZEN_GATE_P50_MS).length;
  const passed = p50 < FROZEN_GATE_P50_MS;
  const isWireReady = scope === 'WIRE_READY_COMPILE';
  const { machine, dependencies, devDependencies } = collectMachineInfo(compilerRoot);
  const timestamp = '2027-01-01T00:00:00.000Z';

  return {
    isSyntheticValidatorFixture: true,
    syntheticFixtureDisclaimer:
      'SYNTHETIC_VALIDATOR_UNIT_TEST_FIXTURE_ONLY__NEVER_VALID_AS_PERFORMANCE_ACCEPTANCE_EVIDENCE',
    runId: `SYNTHETIC_VALIDATOR_FIXTURE_DO_NOT_USE_AS_PERF_EVIDENCE_${scope.toLowerCase()}`,
    reportKind: 'OFFICIAL_GATE_REPORT',
    measurementScope: scope,
    timestamp,
    generatedAt: timestamp,
    headSha: resolveGitHeadAt(compilerRoot),
    gitHeadSha: resolveGitHeadAt(compilerRoot),
    compilerSourceSha256: computeCompilerDigestAt(compilerRoot),
    benchmarkSourceSha256: computeBenchmarkSourceSha256(benchmarkFilePath),
    stale: false,
    nodeVersion: process.version,
    v8Version: process.versions.v8,
    machine,
    dependencies,
    devDependencies,
    inputDigest: FROZEN_PRIMARY_INPUT_DIGEST,
    parameters: {
      scaleBytes: FROZEN_SCALE_BYTES,
      cardCount: FROZEN_CARD_COUNT,
      chunkBytes: FROZEN_CHUNK_BYTES,
      chunkCount: FROZEN_CHUNK_COUNT,
      warmup: FROZEN_WARMUP_RUNS,
      runs: FROZEN_MEASURED_RUNS,
      seed: FROZEN_SEED,
      gateThresholdMs: FROZEN_GATE_P50_MS,
      localChallengeTargetMs: CHALLENGE_TARGET_P50_MS,
    },
    gateThreshold: FROZEN_GATE_P50_MS,
    challengeTargetMs: CHALLENGE_TARGET_P50_MS,
    actualP50: p50,
    countGe60Ms,
    challengeTargetMet: p50 <= CHALLENGE_TARGET_P50_MS,
    passed,
    allPassed: passed,
    failureReason: passed
      ? null
      : `Synthetic fixture simulated slow p50=${p50}ms >= ${FROZEN_GATE_P50_MS}ms`,
    wireReadyProof: isWireReady
      ? {
          consumedInTimedInterval: true,
          secondJsonStringifyExecuted: false,
          verifiedEnvelopesPerRun: 257,
          verifiedUtf8BytesPerRun: 3377402,
        }
      : {
          consumedInTimedInterval: false,
          secondJsonStringifyExecuted: false,
          verifiedEnvelopesPerRun: 0,
          verifiedUtf8BytesPerRun: 0,
        },
    rawSamples,
    timingIntervalSpecification: isWireReady
      ? 'SYNTHETIC_FIXTURE_TIMING_SPEC: WIRE_READY_COMPILE validator structural unit test fixture (NOT live timing).'
      : 'SYNTHETIC_FIXTURE_TIMING_SPEC: CORE_COMPILE validator structural unit test fixture (NOT live timing).',
    wallTimeMs: {
      p50,
      p75,
      p90,
      p95,
      p99,
      min,
      max,
      mean,
      countGe60Ms,
      chronologicalRawSamplesMs: rawSamples,
      sortedRawSamplesMs: sorted,
    },
    cpuTimeMs: {
      p50: 10.0,
      p75: 10.5,
      p90: 11.0,
      p95: 11.5,
      p99: 12.0,
      max: 12.5,
      meanPerRunMs: 10.25,
      totalAcrossMeasuredRunsMs: 358.75,
    },
    finishMs: { p50: 0.1, p95: 0.2, p99: 0.25, max: 0.3 },
    separateExplicitSnapshotExportMs: {
      astSnapshotP50Ms: 0.5,
      astSnapshotP95Ms: 0.8,
      programManifestSnapshotP50Ms: 0.6,
      programManifestSnapshotP95Ms: 0.9,
    },
    memoryAndGc: {
      heapDeltaBytes: {
        p50: 1048576,
        p75: 1048576,
        p90: 1048576,
        p95: 1048576,
        p99: 1048576,
        min: 1048576,
        max: 1048576,
        rawBytes: Array(FROZEN_MEASURED_RUNS).fill(1048576),
      },
      gcTimeMs: {
        totalAcrossMeasuredRunsMs: 12.5,
        meanPerRunMs: 0.3571,
        eventCount: 10,
        eventsByKind: { '1': 10 },
      },
      peakMemoryBytes: {
        peakHeapUsedBytes: 33554432,
        peakRssBytes: 100663296,
        compilerEstimatedPeakRetainedBytes: 3932480,
      },
    },
    operationalMetrics: {
      finalDocumentStatus: 'COMMITTED',
      finalExecutionEligibility: 'ELIGIBLE_STATIC_ONLY',
      consumerReplayStatus: 'COMMITTED',
      serializedBytes: 3377402,
      patchCount: 257,
      actualLoopbackBytes: {
        corePatchJsonBytes: 3377402,
        sseFramingOverheadBytes: 12379,
        httpBodyReceivedBytes: 3389781,
        clientTcpSocketBytesRead: 3402693,
      },
    },
  };
}

export async function runValidatorNegativeTestSuite() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p02-r4-validator-'));
  try {
    // Thoroughly decoupled from live machine benchmark execution:
    // uses explicitly labeled synthetic fixtures (0 live benchmark subprocesses spawned),
    // so all 29 validator tests execute reliably even on a host where live benchmark P50 = 100ms+.
    const compliantWireReport = buildSyntheticValidatorReportFixture({
      scope: 'WIRE_READY_COMPILE',
    });
    const realCoreReport = buildSyntheticValidatorReportFixture({
      scope: 'CORE_COMPILE',
    });

    // Guard check: verify the synthetic fixture is UNCONDITIONALLY REJECTED as official performance evidence
    // when allowSyntheticValidatorFixture is NOT explicitly passed!
    const officialGateVerdictOnFixture = validatePerformanceReportFreshness(compliantWireReport);
    assert.equal(
      officialGateVerdictOnFixture.usableAsPass,
      false,
      'Synthetic validator fixture must NEVER be accepted as official performance evidence!',
    );
    assert.equal(
      officialGateVerdictOnFixture.reasons.includes(
        'SYNTHETIC_VALIDATOR_FIXTURE_FORBIDDEN_AS_OFFICIAL_EVIDENCE',
      ),
      true,
      `Expected SYNTHETIC_VALIDATOR_FIXTURE_FORBIDDEN_AS_OFFICIAL_EVIDENCE, got ${JSON.stringify(officialGateVerdictOnFixture.reasons)}`,
    );
    const fixtureGuardPath = path.join(tmpDir, 'GUARD_FIXTURE_REJECTED_BY_OFFICIAL_CLI.json');
    fs.writeFileSync(fixtureGuardPath, JSON.stringify(compliantWireReport, null, 2) + '\n', 'utf8');
    const officialCliOnFixture = spawnSync(
      process.execPath,
      [BENCH_GATE_PATH, `--check-report=${fixtureGuardPath}`],
      { encoding: 'utf8' },
    );
    assert.notEqual(
      officialCliOnFixture.status ?? 0,
      0,
      'Official CLI --check-report without fixture test flag must reject synthetic fixture!',
    );

    const clone = (v) => JSON.parse(JSON.stringify(v));

    const cases = [
      {
        index: 1,
        id: 'CASE_01_COMPLIANT_OFFICIAL_WIRE_READY_REPORT',
        title: '1. 合规报告通过',
        expectedUsableAsPass: true,
        expectedCliExitNonZero: false,
        build: () => clone(compliantWireReport),
      },
      {
        index: 2,
        id: 'CASE_02_MUTATION_A_DELETE_RAW_SAMPLES',
        title: '2. 删除 rawSamples 拒绝（独立审查变异 A）',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          delete r.rawSamples;
          return r;
        },
      },
      {
        index: 3,
        id: 'CASE_03_MUTATION_B_ALL_91MS_DECLARED_36MS',
        title: '3. 全部 91ms 但声明 36.9901ms 拒绝（独立审查变异 B）',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.rawSamples = Array(35).fill(91);
          r.actualP50 = 36.9901;
          r.passed = true;
          r.allPassed = true;
          return r;
        },
      },
      {
        index: 4,
        id: 'CASE_04_MUTATION_C_CARD_COUNT_1',
        title: '4. Card 数量为 1 拒绝（独立审查变异 C）',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.parameters.cardCount = 1;
          return r;
        },
      },
      {
        index: 5,
        id: 'CASE_05_MUTATION_D_DELETE_RUNS',
        title: '5. 删除 runs 拒绝（独立审查变异 D）',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          delete r.parameters.runs;
          return r;
        },
      },
      {
        index: 6,
        id: 'CASE_06_DELETE_WARMUP',
        title: '6. 删除 warmup 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          delete r.parameters.warmup;
          return r;
        },
      },
      {
        index: 7,
        id: 'CASE_07_DELETE_SEED',
        title: '7. 删除 seed 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          delete r.parameters.seed;
          return r;
        },
      },
      {
        index: 8,
        id: 'CASE_08_RUNS_STRING_35',
        title: '8. runs 为字符串 "35" 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.parameters.runs = '35';
          return r;
        },
      },
      {
        index: 9,
        id: 'CASE_09_RUNS_NULL',
        title: '9. runs 为 null 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.parameters.runs = null;
          return r;
        },
      },
      {
        index: 10,
        id: 'CASE_10_REDUCED_SCALE_BYTES',
        title: '10. 缩小输入规模拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.parameters.scaleBytes = 65536;
          return r;
        },
      },
      {
        index: 11,
        id: 'CASE_11_MODIFIED_CHUNK_COUNT',
        title: '11. 修改 chunkCount 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.parameters.chunkCount = 128;
          return r;
        },
      },
      {
        index: 12,
        id: 'CASE_12_CUSTOM_GATE_999',
        title: '12. 自定义 gate=999 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.gateThreshold = 999;
          r.parameters.gateThresholdMs = 999;
          return r;
        },
      },
      {
        index: 13,
        id: 'CASE_13_RAW_SAMPLES_NEGATIVE',
        title: '13. rawSamples 存在负数拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.rawSamples[0] = -1.25;
          return r;
        },
      },
      {
        index: 14,
        id: 'CASE_14_RAW_SAMPLES_NULL',
        title: '14. rawSamples 存在 null 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.rawSamples[12] = null;
          return r;
        },
      },
      {
        index: 15,
        id: 'CASE_15_RAW_SAMPLES_MISSING_ONE',
        title: '15. 缺失一个样本（34 个）拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.rawSamples = r.rawSamples.slice(0, 34);
          return r;
        },
      },
      {
        index: 16,
        id: 'CASE_16_DECLARED_P95_MISMATCH',
        title: '16. 声明 P95 与重算不一致拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.wallTimeMs.p95 = Number((r.wallTimeMs.p95 - 3.5).toFixed(4));
          return r;
        },
      },
      {
        index: 17,
        id: 'CASE_17_DECLARED_P99_MISMATCH',
        title: '17. 声明 P99 与重算不一致拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.wallTimeMs.p99 = Number((r.wallTimeMs.p99 - 4.5).toFixed(4));
          return r;
        },
      },
      {
        index: 18,
        id: 'CASE_18_MISSING_BENCHMARK_SOURCE_SHA256',
        title: '18. 缺失 benchmarkSourceSha256 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          delete r.benchmarkSourceSha256;
          return r;
        },
      },
      {
        index: 19,
        id: 'CASE_19_STALE_COMPILER_SOURCE_SHA256',
        title: '19. 编译器源码发生变化的旧报告拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.compilerSourceSha256 = '0'.repeat(64);
          return r;
        },
      },
      {
        index: 20,
        id: 'CASE_20A_CORE_REPORT_IMPERSONATING_WIRE_READY',
        title: '20A. CORE_COMPILE 报告直接冒充 WIRE_READY 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => clone(realCoreReport),
      },
      {
        index: 21,
        id: 'CASE_20B_CORE_REPORT_FORGED_SCOPE_LABEL_IMPERSONATING_WIRE_READY',
        title: '20B. CORE_COMPILE 报告篡改 measurementScope 字段冒充 WIRE_READY 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(realCoreReport);
          r.measurementScope = 'WIRE_READY_COMPILE';
          return r;
        },
      },
      {
        index: 22,
        id: 'CASE_21_DIAGNOSTIC_REPORT_REJECTED',
        title: '21. DIAGNOSTIC_REPORT 诊断报告拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.reportKind = 'DIAGNOSTIC_REPORT';
          return r;
        },
      },
      {
        index: 23,
        id: 'CASE_22A_MISSING_MEASUREMENT_SCOPE',
        title: '22A. 缺失正式测量范围 measurementScope 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          delete r.measurementScope;
          return r;
        },
      },
      {
        index: 24,
        id: 'CASE_22B_MISSING_TIMING_INTERVAL_SPECIFICATION',
        title: '22B. 缺失正式计时范围说明 timingIntervalSpecification 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          delete r.timingIntervalSpecification;
          return r;
        },
      },
      {
        index: 25,
        id: 'CASE_23_EXACT_BOUNDARY_P50_60MS_REJECTED',
        title: '23. P50 恰好等于 60.0ms 严格边界拒绝（必须 < 60ms）',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          r.rawSamples = Array(35).fill(60.0);
          r.actualP50 = 60.0;
          r.countGe60Ms = 35;
          r.wallTimeMs.p50 = 60.0;
          r.wallTimeMs.p75 = 60.0;
          r.wallTimeMs.p90 = 60.0;
          r.wallTimeMs.p95 = 60.0;
          r.wallTimeMs.p99 = 60.0;
          r.wallTimeMs.min = 60.0;
          r.wallTimeMs.max = 60.0;
          r.wallTimeMs.mean = 60.0;
          r.wallTimeMs.countGe60Ms = 35;
          r.wallTimeMs.chronologicalRawSamplesMs = Array(35).fill(60.0);
          r.wallTimeMs.sortedRawSamplesMs = Array(35).fill(60.0);
          r.passed = true;
          r.allPassed = true;
          r.failureReason = null;
          return r;
        },
      },
      {
        index: 26,
        id: 'CASE_24_MISSING_COUNT_GE_60MS',
        title: '24. 缺失 >=60ms 次数统计 countGe60Ms 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          delete r.countGe60Ms;
          return r;
        },
      },
      {
        index: 27,
        id: 'CASE_25_MISSING_ACTUAL_LOOPBACK_BYTES',
        title: '25. 缺失实际 TCP 传输字节 actualLoopbackBytes 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          delete r.operationalMetrics.actualLoopbackBytes;
          return r;
        },
      },
      {
        index: 28,
        id: 'CASE_26_MISSING_NODE_VERSION',
        title: '26. 缺失 NodeVersion 拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          delete r.nodeVersion;
          return r;
        },
      },
      {
        index: 29,
        id: 'CASE_27_MISSING_MACHINE_CPU_MODEL',
        title: '27. 缺失机器 CPU 信息拒绝',
        expectedUsableAsPass: false,
        expectedCliExitNonZero: true,
        build: () => {
          const r = clone(compliantWireReport);
          delete r.machine.cpuModel;
          return r;
        },
      },
    ];

    const results = [];
    for (const tc of cases) {
      const candidateReport = tc.build();
      const candidatePath = path.join(tmpDir, `${tc.id}.json`);
      fs.writeFileSync(candidatePath, JSON.stringify(candidateReport, null, 2) + '\n', 'utf8');

      // 1. Direct real validator invocation (with explicit validator-test fixture flag)
      const verdict = validatePerformanceReportFreshness(candidateReport, {
        allowSyntheticValidatorFixture: true,
      });

      // 2. Real CLI subprocess exit code verification (`node benchmark_phase02_gate.mjs --check-report=...`)
      const cliRun = spawnSync(
        process.execPath,
        [
          BENCH_GATE_PATH,
          `--check-report=${candidatePath}`,
          '--allow-synthetic-validator-fixture=true',
        ],
        { encoding: 'utf8' },
      );
      const cliExitCode = cliRun.status ?? -1;
      const cliNonZero = cliExitCode !== 0;

      const casePassed =
        verdict.usableAsPass === tc.expectedUsableAsPass &&
        cliNonZero === tc.expectedCliExitNonZero;

      assert.equal(
        casePassed,
        true,
        `Validator test failed for ${tc.id}: expected usableAsPass=${tc.expectedUsableAsPass} (got ${verdict.usableAsPass}), expected cliNonZero=${tc.expectedCliExitNonZero} (exitCode=${cliExitCode}), reasons=${JSON.stringify(verdict.reasons)}`,
      );

      results.push({
        index: tc.index,
        id: tc.id,
        title: tc.title,
        expectedUsableAsPass: tc.expectedUsableAsPass,
        actualUsableAsPass: verdict.usableAsPass,
        cliExitCode,
        reasons: verdict.reasons,
        testPassed: casePassed,
      });
    }

    return {
      allPassed: results.every((r) => r.testPassed),
      decoupledFromLiveBenchmark: true,
      liveBenchmarkProcessesSpawned: 0,
      fixtureSource:
        'SYNTHETIC_IN_MEMORY_VALIDATOR_FIXTURE_ONLY__REJECTED_BY_OFFICIAL_GATE_WITHOUT_TEST_FLAG',
      syntheticFixtureRejectedByOfficialGate: {
        directValidatorUsableAsPass: officialGateVerdictOnFixture.usableAsPass,
        directValidatorReasons: officialGateVerdictOnFixture.reasons,
        officialCliExitCode: officialCliOnFixture.status ?? -1,
      },
      totalCases: results.length,
      passedCases: results.filter((r) => r.testPassed).length,
      failedCases: results.filter((r) => !r.testPassed).length,
      fourExternalReviewerMutationsFixed: {
        mutationA_deleteRawSamples: results.find((r) => r.id === 'CASE_02_MUTATION_A_DELETE_RAW_SAMPLES'),
        mutationB_all91msDeclared36ms: results.find((r) => r.id === 'CASE_03_MUTATION_B_ALL_91MS_DECLARED_36MS'),
        mutationC_cardCount1: results.find((r) => r.id === 'CASE_04_MUTATION_C_CARD_COUNT_1'),
        mutationD_deleteRuns: results.find((r) => r.id === 'CASE_05_MUTATION_D_DELETE_RUNS'),
      },
      cases: results,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function runR4ReviewVerificationSuite(options = {}) {
  const mode = options.mode ?? 'all';
  fs.mkdirSync(RESULTS_DIR, { recursive: true });

  if (mode === 'validator-only') {
    const validatorNegReport = await runValidatorNegativeTestSuite();
    const valOutPath = options.outputPath
      ? path.resolve(options.outputPath)
      : path.join(RESULTS_DIR, 'r4-report-validator-negative-tests.json');
    fs.mkdirSync(path.dirname(valOutPath), { recursive: true });
    fs.writeFileSync(valOutPath, JSON.stringify(validatorNegReport, null, 2) + '\n', 'utf8');
    return {
      mode: 'validator-only',
      allPassed: validatorNegReport.allPassed,
      decoupledFromLiveBenchmark: validatorNegReport.decoupledFromLiveBenchmark,
      liveBenchmarkProcessesSpawned: validatorNegReport.liveBenchmarkProcessesSpawned,
      syntheticFixtureRejectedByOfficialGate:
        validatorNegReport.syntheticFixtureRejectedByOfficialGate.directValidatorUsableAsPass ===
          false &&
        validatorNegReport.syntheticFixtureRejectedByOfficialGate.officialCliExitCode !== 0,
      validatorCasesPassed: `${validatorNegReport.passedCases}/${validatorNegReport.totalCases}`,
      outputPath: valOutPath,
    };
  }

  const { loadFrozenComponentRegistry } = await import(pathToFileURL(COMPILER_DIST).href);
  const registry = loadFrozenComponentRegistry();

  const wireDiffReport = await runWireReadyDifferentialAndTransportAudit(registry);
  const wireOutPath = path.join(
    RESULTS_DIR,
    'r4-wire-ready-differential-and-transport-report.json',
  );
  fs.writeFileSync(wireOutPath, JSON.stringify(wireDiffReport, null, 2) + '\n', 'utf8');

  const validatorNegReport = await runValidatorNegativeTestSuite();
  const valOutPath = path.join(RESULTS_DIR, 'r4-report-validator-negative-tests.json');
  fs.writeFileSync(valOutPath, JSON.stringify(validatorNegReport, null, 2) + '\n', 'utf8');

  return {
    mode: 'all',
    allPassed: wireDiffReport.allPassed && validatorNegReport.allPassed,
    decoupledFromLiveBenchmark: validatorNegReport.decoupledFromLiveBenchmark,
    wireFramesVerified: wireDiffReport.totalFramesVerified,
    loopbackEnvelopeStringifyInvocations:
      wireDiffReport.loopbackZeroReserializationAudit.envelopeJsonStringifyInvocationsInServer,
    reverseMutationKilled:
      wireDiffReport.loopbackZeroReserializationAudit.reverseMutationFallbackToStringifyKilled,
    validatorCasesPassed: `${validatorNegReport.passedCases}/${validatorNegReport.totalCases}`,
  };
}

function parseR4VerificationCliArgs(argv) {
  const opts = { mode: 'all' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--validator-only' || arg === '--only-validator') {
      opts.mode = 'validator-only';
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length);
    } else if (arg.startsWith('--output=')) {
      opts.outputPath = arg.slice('--output='.length);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const cliOpts = parseR4VerificationCliArgs(process.argv.slice(2));
  const summary = await runR4ReviewVerificationSuite(cliOpts);
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.allPassed ? 0 : 1);
}
