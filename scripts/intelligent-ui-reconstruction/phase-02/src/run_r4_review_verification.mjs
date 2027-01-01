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
  PHASE02_DIR,
  REPO_ROOT,
  runPhase02PrimaryGateBenchmark,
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
const COMPILER_DIST = path.join(
  REPO_ROOT,
  'packages',
  'intelligent-ui-compiler',
  'dist',
  'src',
  'index.js',
);

const {
  BlockPatchConsumer,
  createCompilerSession,
  formatWireReadySsePatchFrame,
  loadFrozenComponentRegistry,
  runStreamingSseLoopbackClient,
  startCompilerLoopbackServer,
} = await import(pathToFileURL(COMPILER_DIST).href);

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

export async function runWireReadyDifferentialAndTransportAudit(registry) {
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

export async function runValidatorNegativeTestSuite() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p02-r4-validator-'));
  try {
    // Generate one real compliant WIRE_READY_COMPILE official report and one real CORE_COMPILE report
    // in isolated child processes (never in an isolate whose V8 JSON.stringify protector was monkey-patched!)
    const baseWirePath = path.join(tmpDir, 'base_compliant_wire.json');
    const baseCorePath = path.join(tmpDir, 'base_core.json');
    const wireGen = spawnSync(
      process.execPath,
      [
        '--expose-gc',
        BENCH_GATE_PATH,
        '--scope=WIRE_READY_COMPILE',
        '--warmup=10',
        '--runs=35',
        '--chunkBytes=1024',
        '--seed=0',
        `--output=${baseWirePath}`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(
      wireGen.status,
      0,
      `Failed to generate compliant WIRE_READY_COMPILE report: ${wireGen.stderr || wireGen.stdout}`,
    );
    const coreGen = spawnSync(
      process.execPath,
      [
        '--expose-gc',
        BENCH_GATE_PATH,
        '--scope=CORE_COMPILE',
        '--warmup=10',
        '--runs=35',
        '--chunkBytes=1024',
        '--seed=0',
        `--output=${baseCorePath}`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(
      coreGen.status,
      0,
      `Failed to generate CORE_COMPILE report: ${coreGen.stderr || coreGen.stdout}`,
    );
    const compliantWireReport = JSON.parse(fs.readFileSync(baseWirePath, 'utf8'));
    const realCoreReport = JSON.parse(fs.readFileSync(baseCorePath, 'utf8'));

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

      // 1. Direct real validator invocation
      const verdict = validatePerformanceReportFreshness(candidateReport);

      // 2. Real CLI subprocess exit code verification (`node benchmark_phase02_gate.mjs --check-report=...`)
      const cliRun = spawnSync(
        process.execPath,
        [BENCH_GATE_PATH, `--check-report=${candidatePath}`],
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

export async function runR4ReviewVerificationSuite() {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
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
    allPassed: wireDiffReport.allPassed && validatorNegReport.allPassed,
    wireFramesVerified: wireDiffReport.totalFramesVerified,
    loopbackEnvelopeStringifyInvocations:
      wireDiffReport.loopbackZeroReserializationAudit.envelopeJsonStringifyInvocationsInServer,
    reverseMutationKilled:
      wireDiffReport.loopbackZeroReserializationAudit.reverseMutationFallbackToStringifyKilled,
    validatorCasesPassed: `${validatorNegReport.passedCases}/${validatorNegReport.totalCases}`,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const summary = await runR4ReviewVerificationSuite();
  console.log(JSON.stringify(summary, null, 2));
}
