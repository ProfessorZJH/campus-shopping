#!/usr/bin/env node
/**
 * Standalone Minimal Primary Gate Benchmark for Campus Shopping Intelligent UI Reconstruction — Phase 02.
 *
 * Runs ONLY the frozen 256KiB (262,144 UTF-8 bytes) 350-Card valid `<Stack>` streaming benchmark
 * with ZERO dependency on full documentation suites, historical Git worktrees, Phase 01 test harnesses,
 * Ajv schema compilers, or external/paid APIs.
 *
 * CLI Options (defaults strictly match frozen Phase 02 primary gate):
 *   --warmup=10          Number of warmup sessions before measurement
 *   --runs=35            Number of measured sessions (zero slow samples dropped)
 *   --chunkBytes=1024    Fixed UTF-8 streaming chunk byte size
 *   --seed=0             0 = frozen canonical payload; non-zero = deterministic seeded ASCII card text
 *   --output=<path>      Output JSON report path (always persisted BEFORE gate pass/fail exit!)
 *   --history-dir=<dir>  Append-only per-runId archive directory (default: var/verify/phase-02-perf-history)
 *   --compiler-root=<p>  Optional path to packages/intelligent-ui-compiler (for isolated A/B/C worktrees)
 *   --gate-ms=60         Frozen p50 gate threshold in ms (default: 60.0)
 *   --check-report=<p>   Validate freshness & pass status of an existing report file against current source
 */

import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import v8 from 'node:v8';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PHASE02_DIR = __dirname;
export const REPO_ROOT = path.resolve(PHASE02_DIR, '..', '..', '..');
const DEFAULT_COMPILER_ROOT = path.join(REPO_ROOT, 'packages', 'intelligent-ui-compiler');
const DEFAULT_OUTPUT_PATH = path.join(PHASE02_DIR, 'results', 'performance-r3-report.json');
const DEFAULT_HISTORY_DIR = path.join(REPO_ROOT, 'var', 'verify', 'phase-02-perf-history');

const FROZEN_SCALE_BYTES = 262144;
const FROZEN_GATE_P50_MS = 60.0;
const CHALLENGE_TARGET_P50_MS = 30.0;

const utf8Enc = new TextEncoder();

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function quantile(sorted, q) {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[Math.min(sorted.length - 1, base + 1)];
  return Number((sorted[base] + rest * (next - sorted[base])).toFixed(4));
}

export function sliceFixedBytes(bytes, chunkBytes) {
  const out = [];
  for (let i = 0; i < bytes.byteLength; i += chunkBytes) {
    out.push(bytes.subarray(i, Math.min(bytes.byteLength, i + chunkBytes)));
  }
  return out;
}

/**
 * Builds the exact 262,144-byte 350-Card valid `<Stack gap="md">...</Stack>` primary gate workload.
 * When `seed === 0`, byte-for-byte identical to the frozen Phase 02 `buildValidUnclosedStackPayload(262144)`.
 */
export function buildPrimary256KiBStackPayload(targetBytes = FROZEN_SCALE_BYTES, seed = 0) {
  const openRoot = '<Stack gap="md">';
  const closeRoot = '</Stack>';
  const overhead = Buffer.byteLength(openRoot + closeRoot, 'utf8');
  const available = targetBytes - overhead;
  if (available <= 40) {
    throw new RangeError(`targetBytes=${targetBytes} too small`);
  }

  const rng = seed !== 0 ? mulberry32(seed) : null;
  const desiredCards = Math.min(350, Math.max(2, Math.floor(available / 96)));
  const cards = [];
  let usedBytes = 0;

  for (let idx = 0; idx < desiredCards; idx += 1) {
    const isLast = idx === desiredCards - 1;
    const prefix = `<Card key="c${idx}" title="项${idx}"><Text>`;
    const suffix = '</Text></Card>';
    const shellBytes = Buffer.byteLength(prefix + suffix, 'utf8');
    const remainingForAll = available - usedBytes;
    const targetCardBytes = isLast
      ? remainingForAll
      : Math.max(shellBytes + 8, Math.floor(remainingForAll / (desiredCards - idx)));
    const bodyBytes = Math.max(1, targetCardBytes - shellBytes);
    let body;
    if (!rng) {
      body = 'a'.repeat(bodyBytes);
    } else {
      const chars = new Array(bodyBytes);
      for (let j = 0; j < bodyBytes; j += 1) {
        chars[j] = String.fromCharCode(97 + Math.floor(rng() * 26));
      }
      body = chars.join('');
    }
    const cardStr = `${prefix}${body}${suffix}`;
    usedBytes += Buffer.byteLength(cardStr, 'utf8');
    cards.push(cardStr);
  }

  const raw = utf8Enc.encode(`${openRoot}${cards.join('')}${closeRoot}`);
  if (raw.byteLength !== targetBytes) {
    const diff = targetBytes - raw.byteLength;
    const lastIdx = cards.length - 1;
    if (diff > 0) {
      const padChar = rng ? String.fromCharCode(97 + Math.floor(rng() * 26)) : 'b';
      cards[lastIdx] = cards[lastIdx].replace('</Text></Card>', `${padChar.repeat(diff)}</Text></Card>`);
    } else if (diff < 0) {
      cards[lastIdx] = cards[lastIdx].slice(0, cards[lastIdx].length - 14 + diff) + '</Text></Card>';
    }
  }

  const finalStr = `${openRoot}${cards.join('')}${closeRoot}`;
  const finalBytes = utf8Enc.encode(finalStr);
  if (finalBytes.byteLength !== targetBytes) {
    throw new Error(`Payload byte size mismatch: expected ${targetBytes}, got ${finalBytes.byteLength}`);
  }
  const inputDigest = `sha256:${crypto.createHash('sha256').update(finalBytes).digest('hex')}`;
  return {
    source: finalStr,
    bytes: finalBytes,
    cardCount: cards.length,
    inputDigest,
  };
}

export function computeCompilerDigestAt(compilerRoot = DEFAULT_COMPILER_ROOT) {
  const hash = crypto.createHash('sha256');
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (
        ent.isFile() &&
        (ent.name.endsWith('.ts') || ent.name.endsWith('.json') || ent.name.endsWith('.js'))
      ) {
        const rel = path.relative(compilerRoot, full).replace(/\\/g, '/');
        hash.update(`${rel}\0`);
        hash.update(fs.readFileSync(full));
        hash.update('\0');
      }
    }
  };
  const srcDir = path.join(compilerRoot, 'src');
  if (fs.existsSync(srcDir)) {
    const tsOnlyWalk = (dir) => {
      const entries = fs
        .readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) tsOnlyWalk(full);
        else if (ent.isFile() && (ent.name.endsWith('.ts') || ent.name.endsWith('.json'))) {
          const rel = path.relative(compilerRoot, full).replace(/\\/g, '/');
          hash.update(`${rel}\0`);
          hash.update(fs.readFileSync(full));
          hash.update('\0');
        }
      }
    };
    tsOnlyWalk(srcDir);
    tsOnlyWalk(path.join(compilerRoot, 'schemas'));
  } else {
    walk(path.join(compilerRoot, 'dist'));
  }
  return hash.digest('hex');
}

export function resolveGitHeadAt(dirPath) {
  try {
    return execSync('git rev-parse HEAD', {
      cwd: dirPath,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString('utf8')
      .trim();
  } catch {
    return 'unavailable';
  }
}

export function collectMachineInfo(compilerRoot = DEFAULT_COMPILER_ROOT) {
  const cpus = os.cpus();
  let dependencies = {};
  let devDependencies = {};
  const pkgPath = path.join(compilerRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    dependencies = pkg.dependencies ?? {};
    devDependencies = pkg.devDependencies ?? {};
  }
  return {
    machine: {
      cpuModel: cpus[0]?.model?.trim() ?? 'unknown',
      cpuLogicalCores: cpus.length,
      osPlatform: os.platform(),
      osRelease: os.release(),
      osArch: os.arch(),
      endianness: os.endianness(),
      totalMemoryBytes: os.totalmem(),
    },
    dependencies,
    devDependencies,
  };
}

export function generatePerfRunId(prefix = 'p02-gate') {
  const isoCompact = new Date().toISOString().replace(/[-:.]/g, '');
  return `${prefix}-${isoCompact}-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Validates whether a persisted performance report matches current compiler source, Node runtime,
 * and host machine, explicitly flagging stale or failed reports so old green runs are never misused.
 */
export function validatePerformanceReportFreshness(report, options = {}) {
  const compilerRoot = options.compilerRoot ?? DEFAULT_COMPILER_ROOT;
  const expectedDigest = options.expectedDigest ?? computeCompilerDigestAt(compilerRoot);
  const expectedNodeVersion = options.expectedNodeVersion ?? process.version;
  const expectedCpuModel =
    options.expectedCpuModel ?? (os.cpus()[0]?.model?.trim() ?? 'unknown');
  const expectedInputDigest =
    options.expectedInputDigest ??
    buildPrimary256KiBStackPayload(FROZEN_SCALE_BYTES, 0).inputDigest;

  const reasons = [];
  if (!report || typeof report !== 'object') {
    return { fresh: false, stale: true, usableAsPass: false, reasons: ['INVALID_REPORT_JSON'] };
  }
  if (report.stale === true) {
    reasons.push('EXPLICITLY_MARKED_STALE');
  }
  if (report.compilerSourceSha256 !== expectedDigest) {
    reasons.push(
      `STALE_COMPILER_SOURCE_DIGEST(report=${report.compilerSourceSha256 ?? 'missing'},current=${expectedDigest})`,
    );
  }
  const repNode = report.nodeVersion ?? report.environment?.nodeVersion;
  if (repNode !== expectedNodeVersion) {
    reasons.push(`STALE_NODE_VERSION(report=${repNode ?? 'missing'},current=${expectedNodeVersion})`);
  }
  const repCpu = report.machine?.cpuModel ?? report.environment?.cpuModel;
  if (!repCpu || repCpu !== expectedCpuModel) {
    reasons.push(`STALE_MACHINE_CPU(report=${repCpu ?? 'missing'},current=${expectedCpuModel})`);
  }
  const params = report.parameters ?? {};
  const gateMs = Number(report.gateThreshold ?? params.gateThresholdMs);
  if (
    params.scaleBytes !== FROZEN_SCALE_BYTES ||
    params.chunkBytes !== 1024 ||
    (params.seed !== undefined && params.seed !== 0) ||
    Number(params.warmup) < 10 ||
    Number(params.runs) < 35 ||
    !Number.isFinite(gateMs) ||
    gateMs > FROZEN_GATE_P50_MS
  ) {
    reasons.push(
      `NON_CANONICAL_PARAMETERS(scale=${params.scaleBytes},chunk=${params.chunkBytes},warmup=${params.warmup},runs=${params.runs},seed=${params.seed ?? 0},gateMs=${gateMs})`,
    );
  }
  if (!report.inputDigest || report.inputDigest !== expectedInputDigest) {
    reasons.push(
      `MISMATCHED_INPUT_DIGEST(report=${report.inputDigest ?? 'missing'},expected=${expectedInputDigest})`,
    );
  }
  const stale = reasons.length > 0;
  const passed =
    report.passed === true &&
    report.allPassed === true &&
    typeof report.actualP50 === 'number' &&
    report.actualP50 < FROZEN_GATE_P50_MS;
  if (!passed) {
    reasons.push(`REPORT_NOT_PASSED(actualP50=${report.actualP50 ?? 'unknown'})`);
  }
  return {
    fresh: !stale,
    stale,
    passed,
    usableAsPass: !stale && passed,
    reasons,
  };
}

export function persistReportAndHistory(report, outputPath, historyDir = DEFAULT_HISTORY_DIR) {
  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (historyDir) {
    fs.mkdirSync(historyDir, { recursive: true });
    const archivePath = path.join(historyDir, `${report.runId}.json`);
    fs.writeFileSync(archivePath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    return archivePath;
  }
  return null;
}

export async function runPhase02PrimaryGateBenchmark(options = {}) {
  const compilerRoot = path.resolve(options.compilerRoot ?? DEFAULT_COMPILER_ROOT);
  const warmup = Number(options.warmup ?? 10);
  const runs = Number(options.runs ?? 35);
  const chunkBytes = Number(options.chunkBytes ?? 1024);
  const seed = Number(options.seed ?? 0);
  const gateThreshold = Number(options.gateThresholdMs ?? FROZEN_GATE_P50_MS);
  if (typeof options.output === 'string' && options.output.trim().length === 0) {
    throw new RangeError('Invalid empty --output path');
  }
  const outputPath =
    options.output === null ? null : path.resolve(options.output ?? DEFAULT_OUTPUT_PATH);
  const historyDir =
    options.historyDir === null ? null : path.resolve(options.historyDir ?? DEFAULT_HISTORY_DIR);
  const skipLoopbackProbe = Boolean(options.skipLoopbackProbe ?? false);

  if (!Number.isInteger(warmup) || warmup < 0) throw new RangeError(`Invalid warmup=${warmup}`);
  if (!Number.isInteger(runs) || runs < 1) throw new RangeError(`Invalid runs=${runs}`);
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1) {
    throw new RangeError(`Invalid chunkBytes=${chunkBytes}`);
  }
  if (!Number.isInteger(seed)) {
    throw new RangeError(`Invalid seed=${seed}`);
  }
  if (!Number.isFinite(gateThreshold) || gateThreshold <= 0) {
    throw new RangeError(`Invalid gateThreshold=${gateThreshold}`);
  }

  const distEntry = path.join(compilerRoot, 'dist', 'src', 'index.js');
  if (!fs.existsSync(distEntry)) {
    throw new Error(
      `Compiled entrypoint not found at ${distEntry}. Run "npm --prefix packages/intelligent-ui-compiler run build" first.`,
    );
  }

  const compilerMod = await import(pathToFileURL(distEntry).href);
  const {
    BlockPatchConsumer,
    DEFAULT_RESOURCE_LIMITS,
    createCompilerSession,
    loadFrozenComponentRegistry,
    runStreamingSseLoopbackClient,
    startCompilerLoopbackServer,
  } = compilerMod;

  if (DEFAULT_RESOURCE_LIMITS.maxDocumentBytes !== FROZEN_SCALE_BYTES) {
    throw new Error(
      `Frozen maxDocumentBytes invariant violated: expected ${FROZEN_SCALE_BYTES}, got ${DEFAULT_RESOURCE_LIMITS.maxDocumentBytes}`,
    );
  }

  const registry = loadFrozenComponentRegistry();
  const payload = buildPrimary256KiBStackPayload(FROZEN_SCALE_BYTES, seed);
  const chunks = sliceFixedBytes(payload.bytes, chunkBytes);

  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
  }

  // 1. Warmup sessions (strictly isolated sessions, never reused in measured runs)
  for (let w = 0; w < warmup; w += 1) {
    const ws = createCompilerSession(
      { sessionId: `w_gate_${w}`, messageId: `mw_gate_${w}` },
      registry,
    );
    for (let c = 0; c < chunks.length; c += 1) {
      ws.pushBytes(chunks[c]);
    }
    ws.finish('EOF_NORMAL');
    ws.dispose();
  }

  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
  }

  // 2. Measured runs (strictly timed from first pushBytes(chunks[0]) through finish('EOF_NORMAL'))
  let gcTotalMs = 0;
  let gcEventCount = 0;
  const gcEventsByKind = {};
  const gcObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      gcTotalMs += entry.duration;
      gcEventCount += 1;
      const k = String(entry.detail?.kind ?? entry.flags ?? 'gc');
      gcEventsByKind[k] = (gcEventsByKind[k] ?? 0) + 1;
    }
  });
  gcObserver.observe({ entryTypes: ['gc'] });

  const chronologicalRawWallMs = [];
  const cpuMsList = [];
  const finishMsList = [];
  const astSnapshotExportMsList = [];
  const progSnapshotExportMsList = [];
  const heapDeltaList = [];
  let peakHeapUsedBytes = 0;
  let peakRssBytes = 0;
  let representativeMetrics = null;
  let observedDocStatus = null;
  let observedExecEligibility = null;

  for (let r = 0; r < runs; r += 1) {
    const heapBefore = v8.getHeapStatistics().used_heap_size;
    const sess = createCompilerSession(
      { sessionId: `p_gate_${r}`, messageId: `mp_gate_${r}` },
      registry,
    );

    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    for (let c = 0; c < chunks.length; c += 1) {
      sess.pushBytes(chunks[c]);
    }
    const f0 = performance.now();
    const fin = sess.finish('EOF_NORMAL');
    const finElapsed = performance.now() - f0;
    const wallElapsed = performance.now() - t0;
    const cpuElapsed = process.cpuUsage(cpu0);

    const memAfter = process.memoryUsage();
    const heapAfter = v8.getHeapStatistics().used_heap_size;
    if (heapAfter > peakHeapUsedBytes) peakHeapUsedBytes = heapAfter;
    if (memAfter.rss > peakRssBytes) peakRssBytes = memAfter.rss;

    chronologicalRawWallMs.push(Number(wallElapsed.toFixed(4)));
    cpuMsList.push(Number(((cpuElapsed.user + cpuElapsed.system) / 1000).toFixed(4)));
    finishMsList.push(Number(finElapsed.toFixed(4)));
    heapDeltaList.push(heapAfter - heapBefore);

    // Explicit snapshot exports timed OUTSIDE hot streaming interval
    const sa0 = performance.now();
    sess.exportAstSnapshot();
    astSnapshotExportMsList.push(Number((performance.now() - sa0).toFixed(4)));

    if (typeof sess.exportProgramSnapshot === 'function') {
      const sp0 = performance.now();
      sess.exportProgramSnapshot();
      progSnapshotExportMsList.push(Number((performance.now() - sp0).toFixed(4)));
    }

    if (r === Math.floor(runs / 2)) {
      representativeMetrics = sess.getMetrics();
      observedDocStatus = fin.documentStatus;
      observedExecEligibility = fin.executionEligibility;
    }
    sess.dispose();
  }

  // Yield one event-loop turn so Node flushes queued async 'gc' PerformanceEntries before disconnect
  await new Promise((resolve) => setImmediate(resolve));
  if (typeof gcObserver.takeRecords === 'function') {
    for (const entry of gcObserver.takeRecords()) {
      gcTotalMs += entry.duration;
      gcEventCount += 1;
      const k = String(entry.detail?.kind ?? entry.flags ?? 'gc');
      gcEventsByKind[k] = (gcEventsByKind[k] ?? 0) + 1;
    }
  }
  gcObserver.disconnect();

  // 3. Separate verification & wire byte accounting pass (outside timed benchmark loop)
  const auditSession = createCompilerSession(
    { sessionId: 'audit_gate', messageId: 'maudit_gate' },
    registry,
  );
  const consumer = new BlockPatchConsumer({
    expectedSessionId: 'audit_gate',
    expectedMessageId: 'maudit_gate',
  });
  let totalSourceMappingEmissions = 0;
  const sourceMappingSeenKeys = new Set();
  let incrementalSourceMappingSpanUpdates = 0;
  let totalComponentInstructionEmissions = 0;
  const componentInstSeenNodes = new Set();

  for (let c = 0; c < chunks.length; c += 1) {
    const d = auditSession.pushBytes(chunks[c]);
    if (d.envelope) {
      for (const sm of d.envelope.programDelta.sourceMappings) {
        totalSourceMappingEmissions += 1;
        const sk = `${sm.targetKind}::${sm.targetId}`;
        if (sourceMappingSeenKeys.has(sk)) incrementalSourceMappingSpanUpdates += 1;
        else sourceMappingSeenKeys.add(sk);
      }
      for (const ci of d.envelope.programDelta.componentInstructions) {
        totalComponentInstructionEmissions += 1;
        componentInstSeenNodes.add(ci.nodeId);
      }
      consumer.applyEnvelope(d.envelope);
    }
  }
  const auditFin = auditSession.finish('EOF_NORMAL');
  if (auditFin.envelope) {
    for (const sm of auditFin.envelope.programDelta.sourceMappings) {
      totalSourceMappingEmissions += 1;
      const sk = `${sm.targetKind}::${sm.targetId}`;
      if (sourceMappingSeenKeys.has(sk)) incrementalSourceMappingSpanUpdates += 1;
      else sourceMappingSeenKeys.add(sk);
    }
    for (const ci of auditFin.envelope.programDelta.componentInstructions) {
      totalComponentInstructionEmissions += 1;
      componentInstSeenNodes.add(ci.nodeId);
    }
    consumer.applyEnvelope(auditFin.envelope);
  }
  const auditMetrics = auditSession.getMetrics();
  const replayedAst = consumer.exportCanonicalAst();
  auditSession.dispose();

  let actualLoopbackBytes = null;
  if (
    !skipLoopbackProbe &&
    typeof startCompilerLoopbackServer === 'function' &&
    typeof runStreamingSseLoopbackClient === 'function'
  ) {
    const server = await startCompilerLoopbackServer({ registry });
    try {
      const lb = await runStreamingSseLoopbackClient({
        server,
        sessionId: 'lb_gate',
        messageId: 'mlb_gate',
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

  const sortedWall = [...chronologicalRawWallMs].sort((a, b) => a - b);
  const sortedCpu = [...cpuMsList].sort((a, b) => a - b);
  const sortedFin = [...finishMsList].sort((a, b) => a - b);
  const sortedAstSnap = [...astSnapshotExportMsList].sort((a, b) => a - b);
  const sortedProgSnap = [...progSnapshotExportMsList].sort((a, b) => a - b);
  const sortedHeapDelta = [...heapDeltaList].sort((a, b) => a - b);

  const actualP50 = quantile(sortedWall, 0.5);
  const wallMean = Number(
    (chronologicalRawWallMs.reduce((a, b) => a + b, 0) / chronologicalRawWallMs.length).toFixed(4),
  );
  const cpuTotalMs = Number(cpuMsList.reduce((a, b) => a + b, 0).toFixed(4));

  const failureReasons = [];
  if (observedDocStatus !== 'COMMITTED') {
    failureReasons.push(`Expected finalDocumentStatus=COMMITTED, got ${String(observedDocStatus)}`);
  }
  if (replayedAst.completionStatus !== 'COMMITTED') {
    failureReasons.push(
      `Expected consumer replayed completionStatus=COMMITTED, got ${String(replayedAst.completionStatus)}`,
    );
  }
  if (!(actualP50 < gateThreshold)) {
    failureReasons.push(
      `Primary 256KiB frozen gate (< ${gateThreshold}ms) failed: actual p50=${actualP50}ms`,
    );
  }

  const passed = failureReasons.length === 0;
  const failureReason = passed ? null : failureReasons.join('; ');

  const runId = generatePerfRunId('p02-r3-gate');
  const timestamp = new Date().toISOString();
  const headSha = resolveGitHeadAt(compilerRoot);
  const compilerSourceSha256 = computeCompilerDigestAt(compilerRoot);
  const { machine, dependencies, devDependencies } = collectMachineInfo(compilerRoot);

  const report = {
    runId,
    timestamp,
    generatedAt: timestamp,
    headSha,
    gitHeadSha: headSha,
    compilerSourceSha256,
    stale: false,
    nodeVersion: process.version,
    machine,
    dependencies,
    devDependencies,
    inputDigest: payload.inputDigest,
    parameters: {
      scaleBytes: payload.bytes.byteLength,
      cardCount: payload.cardCount,
      chunkBytes,
      chunkCount: chunks.length,
      warmup,
      runs,
      seed,
      gateThresholdMs: gateThreshold,
      localChallengeTargetMs: CHALLENGE_TARGET_P50_MS,
    },
    gateThreshold,
    challengeTargetMs: CHALLENGE_TARGET_P50_MS,
    actualP50,
    challengeTargetMet: actualP50 <= CHALLENGE_TARGET_P50_MS,
    passed,
    allPassed: passed,
    failureReason,
    rawSamples: chronologicalRawWallMs,
    timingIntervalSpecification:
      'Wall & CPU timers start immediately before session.pushBytes(chunks[0]) and stop immediately after session.finish("EOF_NORMAL") returns, covering full UTF-8 decoding, persistent lexing, incremental AST construction, component contract checks, static semantics, ES2022 program generation, SourceMapping & ComponentInstruction delta construction, BlockPatchEnvelope JSON serialization + FNV-1a hashing, and EOF finish. Explicit snapshot exports and TCP loopback byte verification run outside the timed interval. Zero slow samples are dropped.',
    wallTimeMs: {
      p50: actualP50,
      p75: quantile(sortedWall, 0.75),
      p90: quantile(sortedWall, 0.9),
      p95: quantile(sortedWall, 0.95),
      p99: quantile(sortedWall, 0.99),
      min: sortedWall[0],
      max: sortedWall[sortedWall.length - 1],
      mean: wallMean,
      chronologicalRawSamplesMs: chronologicalRawWallMs,
      sortedRawSamplesMs: sortedWall,
    },
    cpuTimeMs: {
      p50: quantile(sortedCpu, 0.5),
      p75: quantile(sortedCpu, 0.75),
      p90: quantile(sortedCpu, 0.9),
      p95: quantile(sortedCpu, 0.95),
      p99: quantile(sortedCpu, 0.99),
      max: sortedCpu[sortedCpu.length - 1],
      meanPerRunMs: Number((cpuTotalMs / runs).toFixed(4)),
      totalAcrossMeasuredRunsMs: cpuTotalMs,
    },
    finishMs: {
      p50: quantile(sortedFin, 0.5),
      p95: quantile(sortedFin, 0.95),
      p99: quantile(sortedFin, 0.99),
      max: sortedFin[sortedFin.length - 1],
    },
    separateExplicitSnapshotExportMs: {
      astSnapshotP50Ms: quantile(sortedAstSnap, 0.5),
      astSnapshotP95Ms: quantile(sortedAstSnap, 0.95),
      programManifestSnapshotP50Ms: quantile(sortedProgSnap, 0.5),
      programManifestSnapshotP95Ms: quantile(sortedProgSnap, 0.95),
    },
    memoryAndGc: {
      heapDeltaBytes: {
        p50: Math.round(quantile(sortedHeapDelta, 0.5)),
        p75: Math.round(quantile(sortedHeapDelta, 0.75)),
        p90: Math.round(quantile(sortedHeapDelta, 0.9)),
        p95: Math.round(quantile(sortedHeapDelta, 0.95)),
        p99: Math.round(quantile(sortedHeapDelta, 0.99)),
        min: sortedHeapDelta[0],
        max: sortedHeapDelta[sortedHeapDelta.length - 1],
        rawBytes: heapDeltaList,
      },
      gcTimeMs: {
        totalAcrossMeasuredRunsMs: Number(gcTotalMs.toFixed(4)),
        meanPerRunMs: Number((gcTotalMs / runs).toFixed(4)),
        eventCount: gcEventCount,
        eventsByKind: gcEventsByKind,
      },
      peakMemoryBytes: {
        peakHeapUsedBytes,
        peakRssBytes,
        compilerEstimatedPeakRetainedBytes: representativeMetrics.peakRetainedBytes,
      },
    },
    operationalMetrics: {
      finalDocumentStatus: observedDocStatus,
      finalExecutionEligibility: observedExecEligibility,
      consumerReplayStatus: replayedAst.completionStatus,
      serializedBytes: auditMetrics.serializedBytes,
      patchCount: auditMetrics.emittedPatchCount,
      sourceMappingUpdates: {
        totalEmissions: totalSourceMappingEmissions,
        uniqueKeys: sourceMappingSeenKeys.size,
        incrementalSpanUpdatesAfterPreview: incrementalSourceMappingSpanUpdates,
      },
      componentInstructions: {
        totalEmissions: totalComponentInstructionEmissions,
        uniqueNodes: componentInstSeenNodes.size,
      },
      astNodesCreated: auditMetrics.astNodesCreated,
      astNodesUpdated: auditMetrics.astNodesUpdated,
      astNodesReused: auditMetrics.astNodesReused,
      actualLoopbackBytes,
      lexicalBytesVisited: auditMetrics.lexicalBytesVisited,
      historicalLexicalBytesRevisited:
        auditMetrics.historicalLexicalBytesRevisited ?? auditMetrics.historicalBytesRevisited,
      sliceTextCalls: auditMetrics.sliceTextCalls,
      sliceTextRequestedBytes: auditMetrics.sliceTextRequestedBytes,
      textMaterializationBytes: auditMetrics.textMaterializationBytes,
      frontierCandidateTextBytes: auditMetrics.frontierCandidateTextBytes,
      reparsedHistoricalBytes: auditMetrics.reparsedHistoricalBytes,
      fullDocumentReparseCount: auditMetrics.fullDocumentReparseCount,
      stageTimingsRepresentativeMs: representativeMetrics.timingsMs,
    },
  };

  // CRITICAL (Section 7): ALWAYS persist current report & history archive BEFORE throwing or exiting non-zero!
  const historyArchivePath = persistReportAndHistory(report, outputPath, historyDir);
  if (historyArchivePath) {
    report.historyArchivePath = path.relative(REPO_ROOT, historyArchivePath).replace(/\\/g, '/');
    if (outputPath) {
      fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
  }

  return report;
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    let key;
    let val;
    if (eqIdx >= 0) {
      key = arg.slice(2, eqIdx);
      val = arg.slice(eqIdx + 1);
    } else {
      key = arg.slice(2);
      val = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    }
    if (key === 'warmup') opts.warmup = Number(val);
    else if (key === 'runs') opts.runs = Number(val);
    else if (key === 'chunkBytes') opts.chunkBytes = Number(val);
    else if (key === 'seed') opts.seed = Number(val);
    else if (key === 'output') opts.output = val;
    else if (key === 'history-dir') opts.historyDir = val;
    else if (key === 'compiler-root') opts.compilerRoot = val;
    else if (key === 'gate-ms') opts.gateThresholdMs = Number(val);
    else if (key === 'skip-loopback') opts.skipLoopbackProbe = val === 'true';
    else if (key === 'check-report') opts.checkReport = val;
    else if (key === 'mark-stale') opts.markStale = val === 'true';
  }
  return opts;
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);

  if (opts.checkReport) {
    const targetPath = path.resolve(opts.checkReport);
    if (!fs.existsSync(targetPath)) {
      console.error(JSON.stringify({ fresh: false, stale: true, error: `File not found: ${targetPath}` }));
      process.exit(1);
    }
    const rawContent = fs.readFileSync(targetPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(rawContent);
    const check = validatePerformanceReportFreshness(parsed, {
      compilerRoot: opts.compilerRoot,
    });
    if (check.stale && opts.markStale && parsed.stale !== true) {
      fs.writeFileSync(
        targetPath,
        JSON.stringify({ ...parsed, stale: true, staleReasons: check.reasons }, null, 2) + '\n',
        'utf8',
      );
    }
    console.log(JSON.stringify({ reportPath: targetPath, ...check }, null, 2));
    process.exit(check.usableAsPass ? 0 : 1);
  }

  const report = await runPhase02PrimaryGateBenchmark(opts);
  const summary = {
    runId: report.runId,
    headSha: report.headSha,
    compilerSourceSha256: report.compilerSourceSha256,
    nodeVersion: report.nodeVersion,
    gateThreshold: report.gateThreshold,
    challengeTargetMs: report.challengeTargetMs,
    actualP50: report.actualP50,
    p95: report.wallTimeMs.p95,
    p99: report.wallTimeMs.p99,
    max: report.wallTimeMs.max,
    serializedBytes: report.operationalMetrics.serializedBytes,
    actualLoopbackTcpBytes:
      report.operationalMetrics.actualLoopbackBytes?.clientTcpSocketBytesRead ?? null,
    challengeTargetMet: report.challengeTargetMet,
    passed: report.passed,
    failureReason: report.failureReason,
    outputPath: opts.output ?? path.relative(REPO_ROOT, DEFAULT_OUTPUT_PATH).replace(/\\/g, '/'),
    historyArchivePath: report.historyArchivePath ?? null,
  };

  if (report.passed) {
    console.log(JSON.stringify(summary, null, 2));
    process.exit(0);
  } else {
    console.error(JSON.stringify(summary, null, 2));
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  await runCli();
}
