#!/usr/bin/env node
/**
 * Phase 02 R4 Wire-Ready Envelope vs Core Compile vs R3 Double-Stringify Reference Benchmark.
 *
 * Permanently preserves:
 *   1. `R3_COMPAT_STRINGIFY`: External independent reviewer's exact R3 reproduction loop
 *      (calling `JSON.stringify(delta.envelope)` + `Buffer.byteLength(json, 'utf8')` on every emitted delta).
 *   2. `CORE_COMPILE`: Default production `CompilerSession` (`pushBytes` + `finish('EOF_NORMAL')`).
 *   3. `WIRE_READY_COMPILE`: Official R4 wire-ready benchmark consuming `delta.serializedEnvelope`
 *      (`{ json, utf8Bytes }`) inside the timed interval with ZERO second `JSON.stringify(delta.envelope)`,
 *      plus post-timing 257-frame full deep-equality, byte-length, non-getter, and TCP loopback verification.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import v8 from 'node:v8';

import {
  PHASE02_DIR,
  REPO_ROOT,
  buildPrimary256KiBStackPayload,
  collectMachineInfo,
  computeCompilerDigestAt,
  generatePerfRunId,
  quantile,
  resolveGitHeadAt,
} from './benchmark_phase02_gate.mjs';

export const FROZEN_PRIMARY_INPUT_SHA256 =
  '9b831cade0ca90aae2a7b3c21f7547e695463b1f682823408a76ef12dfa711c7';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_COMPILER_ROOT = path.join(REPO_ROOT, 'packages', 'intelligent-ui-compiler');
const DEFAULT_OUTPUT_PATH = path.join(PHASE02_DIR, 'results', 'wire-ready-benchmark-report.json');

export function computeBenchmarkFileSha256(filePath = __filename) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function summarizeSamples(samples, thresholdMs = 60) {
  if (samples.length === 0) {
    return {
      count: 0,
      p50: null,
      p75: null,
      p90: null,
      p95: null,
      p99: null,
      min: null,
      max: null,
      mean: null,
      countGeThreshold: 0,
      rawSamples: [],
    };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = Number((samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(4));
  const countGeThreshold = samples.filter((v) => v >= thresholdMs).length;
  return {
    count: samples.length,
    p50: quantile(sorted, 0.5),
    p75: quantile(sorted, 0.75),
    p90: quantile(sorted, 0.9),
    p95: quantile(sorted, 0.95),
    p99: quantile(sorted, 0.99),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean,
    countGeThreshold,
    rawSamples: samples,
    sortedSamples: sorted,
  };
}

/**
 * Permanent R3-compatible reference benchmark reproducing the exact external review loop
 * where the caller had to invoke `JSON.stringify(delta.envelope)` + `Buffer.byteLength` externally.
 */
export function runR3CompatExternalStringifyReference({
  createCompilerSession,
  registry,
  payloadBytes,
  warmup = 10,
  runs = 35,
  chunkBytes = 1024,
  thresholdMs = 60,
}) {
  const chunkCount = Math.ceil(payloadBytes.byteLength / chunkBytes);
  const chunks = Array.from({ length: chunkCount }, (_, i) =>
    payloadBytes.subarray(i * chunkBytes, Math.min(payloadBytes.byteLength, (i + 1) * chunkBytes)),
  );

  if (typeof globalThis.gc === 'function') globalThis.gc();

  const samples = [];
  let verifiedSerializedBytes = 0;

  for (let i = 0; i < warmup + runs; i += 1) {
    const session = createCompilerSession(
      {
        sessionId: 'p_gate_' + i,
        messageId: 'mp_gate_' + i,
      },
      registry,
    );

    let actualBytes = 0;

    function consume(delta) {
      if (!delta.envelope) return;
      const json = JSON.stringify(delta.envelope);
      actualBytes += Buffer.byteLength(json, 'utf8');
    }

    const start = performance.now();
    for (const chunk of chunks) {
      consume(session.pushBytes(chunk));
    }
    consume(session.finish('EOF_NORMAL'));
    const elapsed = performance.now() - start;

    if (i >= warmup) {
      samples.push(Number(elapsed.toFixed(4)));
    }

    assert.equal(session.getMetrics().serializedBytes, actualBytes);
    verifiedSerializedBytes = actualBytes;
    session.dispose();
  }

  return {
    scope: 'R3_COMPAT_EXTERNAL_STRINGIFY_REFERENCE',
    description:
      'Historical R3 reference loop executing external JSON.stringify(delta.envelope) + Buffer.byteLength(json, "utf8") on every emitted envelope.',
    serializedBytes: verifiedSerializedBytes,
    stats: summarizeSamples(samples, thresholdMs),
  };
}

export function runCoreCompileScope({
  createCompilerSession,
  registry,
  chunks,
  warmup = 10,
  runs = 35,
  thresholdMs = 60,
}) {
  if (typeof globalThis.gc === 'function') globalThis.gc();

  const samples = [];
  let verifiedSerializedBytes = 0;

  for (let i = 0; i < warmup + runs; i += 1) {
    const session = createCompilerSession(
      {
        sessionId: 'p_gate_' + i,
        messageId: 'mp_gate_' + i,
      },
      registry,
    );

    const start = performance.now();
    for (const chunk of chunks) {
      session.pushBytes(chunk);
    }
    const fin = session.finish('EOF_NORMAL');
    const elapsed = performance.now() - start;

    assert.equal(fin.documentStatus, 'COMMITTED');
    if (i >= warmup) {
      samples.push(Number(elapsed.toFixed(4)));
    }
    verifiedSerializedBytes = session.getMetrics().serializedBytes;
    session.dispose();
  }

  return {
    scope: 'CORE_COMPILE',
    description:
      'Default production CompilerSession pushBytes + finish("EOF_NORMAL") without extra external post-processing.',
    serializedBytes: verifiedSerializedBytes,
    stats: summarizeSamples(samples, thresholdMs),
  };
}

export function runWireReadyCompileScope({
  createCompilerSession,
  registry,
  chunks,
  warmup = 10,
  runs = 35,
  thresholdMs = 60,
}) {
  if (typeof globalThis.gc === 'function') globalThis.gc();

  const samples = [];
  let verifiedSerializedBytes = 0;
  let missingWireReadyCount = 0;
  let totalEnvelopesConsumed = 0;
  let antiDeadCodeChecksum = 0;

  for (let i = 0; i < warmup + runs; i += 1) {
    const session = createCompilerSession(
      {
        sessionId: 'p_gate_' + i,
        messageId: 'mp_gate_' + i,
      },
      registry,
    );

    let actualBytes = 0;

    function consume(delta) {
      if (!delta.envelope) return;
      totalEnvelopesConsumed += 1;
      const se = delta.serializedEnvelope;
      if (!se || typeof se.json !== 'string' || se.json.length === 0 || typeof se.utf8Bytes !== 'number') {
        missingWireReadyCount += 1;
        return;
      }
      // Materialize full wire JSON string & verify exact UTF-8 byte count inside timed interval (zero second JSON.stringify)
      const realUtf8Bytes = Buffer.byteLength(se.json, 'utf8');
      assert.equal(realUtf8Bytes, se.utf8Bytes);
      antiDeadCodeChecksum =
        (antiDeadCodeChecksum + se.json.charCodeAt(0) + se.json.charCodeAt(se.json.length - 1)) |
        0;
      actualBytes += realUtf8Bytes;
    }

    const start = performance.now();
    for (const chunk of chunks) {
      consume(session.pushBytes(chunk));
    }
    const fin = session.finish('EOF_NORMAL');
    consume(fin);
    const elapsed = performance.now() - start;

    assert.equal(fin.documentStatus, 'COMMITTED');
    if (missingWireReadyCount === 0) {
      assert.equal(session.getMetrics().serializedBytes, actualBytes);
      verifiedSerializedBytes = actualBytes;
    }
    if (i >= warmup) {
      samples.push(Number(elapsed.toFixed(4)));
    }
    session.dispose();
  }

  // Separate integrity & wire-equivalence audit pass across all 257 envelopes (outside timed loop)
  let allEnvelopesParityPassed = false;
  let auditedEnvelopeCount = 0;
  let parityFailureReason = null;

  if (missingWireReadyCount > 0) {
    parityFailureReason = `WIRE_READY_ENVELOPE_MISSING: ${missingWireReadyCount}/${totalEnvelopesConsumed} emitted CompileDelta frames lacked serializedEnvelope { json, utf8Bytes }`;
  } else {
    const auditIdx = warmup;
    const auditSession = createCompilerSession(
      {
        sessionId: 'p_gate_' + auditIdx,
        messageId: 'mp_gate_' + auditIdx,
      },
      registry,
    );
    let auditUtf8Sum = 0;
    const verifyDelta = (d) => {
      if (!d.envelope) {
        assert.equal(d.serializedEnvelope, null);
        return;
      }
      auditedEnvelopeCount += 1;
      const se = d.serializedEnvelope;
      assert.ok(se, 'Expected non-null serializedEnvelope when envelope is non-null');
      const jsonProp = Object.getOwnPropertyDescriptor(se, 'json');
      const bytesProp = Object.getOwnPropertyDescriptor(se, 'utf8Bytes');
      assert.equal(typeof jsonProp?.get, 'undefined', 'serializedEnvelope.json must not be a lazy getter');
      assert.equal(typeof bytesProp?.get, 'undefined', 'serializedEnvelope.utf8Bytes must not be a lazy getter');
      const realUtf8 = Buffer.byteLength(se.json, 'utf8');
      assert.equal(realUtf8, se.utf8Bytes, `UTF-8 byte length mismatch at seq=${d.envelope.sequence}`);
      const parsedWire = JSON.parse(se.json);
      const parsedRef = JSON.parse(JSON.stringify(d.envelope));
      assert.equal('serializedEnvelope' in parsedWire, false, 'serializedEnvelope must not be embedded in wire JSON');
      assert.ok(
        isDeepStrictEqual(parsedWire, parsedRef),
        `JSON.parse(serializedEnvelope.json) != JSON.parse(JSON.stringify(delta.envelope)) at seq=${d.envelope.sequence}`,
      );
      auditUtf8Sum += realUtf8;
    };
    for (const chunk of chunks) {
      verifyDelta(auditSession.pushBytes(chunk));
    }
    verifyDelta(auditSession.finish('EOF_NORMAL'));
    assert.equal(auditSession.getMetrics().serializedBytes, auditUtf8Sum);
    auditSession.dispose();
    allEnvelopesParityPassed = true;
  }

  const stats = summarizeSamples(samples, thresholdMs);
  const wireReadyDelivered = missingWireReadyCount === 0 && allEnvelopesParityPassed;
  const gatePassed = wireReadyDelivered && stats.p50 !== null && stats.p50 < thresholdMs;

  return {
    scope: 'WIRE_READY_COMPILE',
    description:
      'Official R4 wire-ready benchmark retrieving every emitted serializedEnvelope.json and exact utf8Bytes inside the timed interval without re-running JSON.stringify.',
    wireReadyDelivered,
    allEnvelopesParityPassed,
    auditedEnvelopeCount,
    antiDeadCodeChecksum,
    serializedBytes: verifiedSerializedBytes,
    gateThresholdMs: thresholdMs,
    passed: gatePassed,
    failureReason: !wireReadyDelivered
      ? parityFailureReason
      : !(stats.p50 < thresholdMs)
        ? `WIRE_READY_COMPILE gate (< ${thresholdMs}ms) failed: actual p50=${stats.p50}ms`
        : null,
    stats,
  };
}

const SCOPE_ALIASES = {
  ALL: 'ALL',
  WIRE_READY_COMPILE: 'WIRE_READY_COMPILE',
  WIRE_READY: 'WIRE_READY_COMPILE',
  CORE_COMPILE: 'CORE_COMPILE',
  CORE: 'CORE_COMPILE',
  R3_COMPAT_STRINGIFY: 'R3_COMPAT_STRINGIFY',
  R3_COMPAT: 'R3_COMPAT_STRINGIFY',
};

export async function runWireReadyBenchmarkSuite(options = {}) {
  const compilerRoot = path.resolve(options.compilerRoot ?? DEFAULT_COMPILER_ROOT);
  const rawScope = String(options.scope ?? 'ALL').toUpperCase();
  const scope = SCOPE_ALIASES[rawScope];
  if (!scope) {
    throw new RangeError(
      `Invalid --scope="${rawScope}"; expected one of: ALL, WIRE_READY_COMPILE, CORE_COMPILE, R3_COMPAT_STRINGIFY`,
    );
  }
  const warmup = Number(options.warmup ?? 10);
  const runs = Number(options.runs ?? 35);
  const chunkBytes = Number(options.chunkBytes ?? 1024);
  const seed = Number(options.seed ?? 0);
  const gateThresholdMs = Number(options.gateThresholdMs ?? 60.0);
  const skipLoopback = Boolean(options.skipLoopback ?? false);
  const outputPath =
    options.output === null ? null : path.resolve(options.output ?? DEFAULT_OUTPUT_PATH);

  const distEntry = path.join(compilerRoot, 'dist', 'src', 'index.js');
  const compilerMod = await import(pathToFileURL(distEntry).href);
  const {
    createCompilerSession,
    loadFrozenComponentRegistry,
    runStreamingSseLoopbackClient,
    startCompilerLoopbackServer,
  } = compilerMod;

  const registry = loadFrozenComponentRegistry();
  const payload = buildPrimary256KiBStackPayload(262144, seed);
  if (seed === 0) {
    assert.equal(
      payload.inputDigest,
      `sha256:${FROZEN_PRIMARY_INPUT_SHA256}`,
      'Primary 256KiB input SHA-256 must match frozen digest',
    );
  }
  const chunkCount = Math.ceil(payload.bytes.byteLength / chunkBytes);
  const chunks = Array.from({ length: chunkCount }, (_, i) =>
    payload.bytes.subarray(
      i * chunkBytes,
      Math.min(payload.bytes.byteLength, (i + 1) * chunkBytes),
    ),
  );

  const results = {};
  if (scope === 'ALL') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p02-wire-all-'));
    try {
      for (const [subScope, key] of [
        ['CORE_COMPILE', 'coreCompile'],
        ['WIRE_READY_COMPILE', 'wireReadyCompile'],
        ['R3_COMPAT_STRINGIFY', 'r3CompatExternalStringify'],
      ]) {
        const subOut = path.join(tmpDir, `${subScope}.json`);
        spawnSync(
          process.execPath,
          [
            '--expose-gc',
            __filename,
            `--scope=${subScope}`,
            `--warmup=${warmup}`,
            `--runs=${runs}`,
            `--chunkBytes=${chunkBytes}`,
            `--seed=${seed}`,
            `--gate-ms=${gateThresholdMs}`,
            `--compiler-root=${compilerRoot}`,
            '--skip-loopback=true',
            `--output=${subOut}`,
          ],
          { encoding: 'utf8' },
        );
        const subRep = JSON.parse(fs.readFileSync(subOut, 'utf8'));
        results[key] = subRep.results[key];
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else if (scope === 'CORE_COMPILE') {
    results.coreCompile = runCoreCompileScope({
      createCompilerSession,
      registry,
      chunks,
      warmup,
      runs,
      thresholdMs: gateThresholdMs,
    });
  } else if (scope === 'WIRE_READY_COMPILE') {
    results.wireReadyCompile = runWireReadyCompileScope({
      createCompilerSession,
      registry,
      chunks,
      warmup,
      runs,
      thresholdMs: gateThresholdMs,
    });
  } else if (scope === 'R3_COMPAT_STRINGIFY') {
    results.r3CompatExternalStringify = runR3CompatExternalStringifyReference({
      createCompilerSession,
      registry,
      payloadBytes: payload.bytes,
      warmup,
      runs,
      chunkBytes,
      thresholdMs: gateThresholdMs,
    });
  }

  let actualLoopbackBytes = null;
  if (
    !skipLoopback &&
    typeof startCompilerLoopbackServer === 'function' &&
    typeof runStreamingSseLoopbackClient === 'function'
  ) {
    const server = await startCompilerLoopbackServer({ registry });
    try {
      const lb = await runStreamingSseLoopbackClient({
        server,
        sessionId: 'p_gate_10',
        messageId: 'mp_gate_10',
        chunks,
        pacedChunkAck: false,
      });
      actualLoopbackBytes = {
        corePatchJsonBytes: lb.transportBytes.corePatchJsonBytes,
        sseFramingOverheadBytes: lb.transportBytes.sseFramingOverheadBytes,
        httpBodyReceivedBytes: lb.transportBytes.httpBodyReceivedBytes,
        clientTcpSocketBytesRead: lb.transportBytes.clientTcpSocketBytesRead,
      };
    } finally {
      await server.close();
    }
  }

  const { machine, dependencies } = collectMachineInfo(compilerRoot);
  const headSha = resolveGitHeadAt(compilerRoot);
  const compilerSourceSha256 = computeCompilerDigestAt(compilerRoot);
  const benchmarkSourceSha256 = computeBenchmarkFileSha256(__filename);

  let primaryPassed;
  let failureReason = null;
  if (results.wireReadyCompile) {
    primaryPassed = results.wireReadyCompile.passed;
    failureReason = results.wireReadyCompile.failureReason;
  } else if (results.coreCompile) {
    primaryPassed =
      results.coreCompile.stats.p50 !== null &&
      results.coreCompile.stats.p50 < gateThresholdMs;
    if (!primaryPassed) {
      failureReason = `CORE_COMPILE gate (< ${gateThresholdMs}ms) failed: actual p50=${results.coreCompile.stats.p50}ms`;
    }
  } else if (results.r3CompatExternalStringify) {
    primaryPassed =
      results.r3CompatExternalStringify.stats.p50 !== null &&
      results.r3CompatExternalStringify.stats.p50 < gateThresholdMs;
    if (!primaryPassed) {
      failureReason = `R3_COMPAT_STRINGIFY gate (< ${gateThresholdMs}ms) failed: actual p50=${results.r3CompatExternalStringify.stats.p50}ms`;
    }
  } else {
    primaryPassed = false;
    failureReason = `NO_SCOPE_EXECUTED(${scope})`;
  }

  const report = {
    runId: generatePerfRunId('p02-r4-wire'),
    timestamp: new Date().toISOString(),
    headSha,
    compilerSourceSha256,
    benchmarkSourceSha256,
    nodeVersion: process.version,
    v8Version: process.versions.v8,
    machine,
    dependencies,
    heapLimitBytes: v8.getHeapStatistics().heap_size_limit,
    requestedScope: scope,
    inputDigest: payload.inputDigest,
    parameters: {
      scaleBytes: payload.bytes.byteLength,
      cardCount: payload.cardCount,
      chunkBytes,
      chunkCount: chunks.length,
      warmup,
      runs,
      seed,
      gateThresholdMs,
    },
    actualLoopbackBytes,
    passed: primaryPassed,
    failureReason,
    results,
  };

  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  return report;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    const val =
      eq >= 0
        ? arg.slice(eq + 1)
        : i + 1 < argv.length && !argv[i + 1].startsWith('--')
          ? argv[++i]
          : 'true';
    if (key === 'scope') opts.scope = val;
    else if (key === 'warmup') opts.warmup = Number(val);
    else if (key === 'runs') opts.runs = Number(val);
    else if (key === 'chunkBytes') opts.chunkBytes = Number(val);
    else if (key === 'seed') opts.seed = Number(val);
    else if (key === 'gate-ms') opts.gateThresholdMs = Number(val);
    else if (key === 'output') opts.output = val;
    else if (key === 'compiler-root') opts.compilerRoot = val;
    else if (key === 'skip-loopback') opts.skipLoopback = val === 'true';
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseArgs(process.argv.slice(2));
  const rep = await runWireReadyBenchmarkSuite(opts);
  const summary = {
    runId: rep.runId,
    headSha: rep.headSha,
    requestedScope: rep.requestedScope,
    passed: rep.passed,
    failureReason: rep.failureReason,
    coreCompileP50Ms: rep.results.coreCompile?.stats.p50 ?? null,
    wireReadyCompileP50Ms: rep.results.wireReadyCompile?.stats.p50 ?? null,
    wireReadyDelivered: rep.results.wireReadyCompile?.wireReadyDelivered ?? null,
    r3CompatExternalStringifyP50Ms: rep.results.r3CompatExternalStringify?.stats.p50 ?? null,
    serializedBytes:
      rep.results.wireReadyCompile?.serializedBytes ||
      rep.results.r3CompatExternalStringify?.serializedBytes ||
      rep.results.coreCompile?.serializedBytes ||
      0,
    actualLoopbackTcpBytes: rep.actualLoopbackBytes?.clientTcpSocketBytesRead ?? null,
  };
  if (rep.passed) {
    console.log(JSON.stringify(summary, null, 2));
    process.exit(0);
  } else {
    console.error(JSON.stringify(summary, null, 2));
    process.exit(1);
  }
}
