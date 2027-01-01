#!/usr/bin/env node
/**
 * Standalone Minimal Primary Gate Benchmark & Strict Official Report Validator
 * for Campus Shopping Intelligent UI Reconstruction — Phase 02 (R3 / R4 Closure).
 *
 * Runs ONLY the frozen 256KiB (262,144 UTF-8 bytes) 350-Card valid `<Stack>` streaming benchmark
 * with ZERO dependency on full documentation suites, historical Git worktrees, Phase 01 test harnesses,
 * Ajv schema compilers, or external/paid APIs.
 *
 * Official Measurement Scopes (--scope):
 *   - WIRE_READY_COMPILE (default official gate): Times full streaming pushBytes + finish('EOF_NORMAL')
 *     INCLUDING obtaining every wire-ready JSON string (`delta.serializedEnvelope.json`) and verifying
 *     its materialized UTF-8 byte length (`Buffer.byteLength(json, 'utf8') === utf8Bytes`) inside the
 *     timed interval without calling a second `JSON.stringify(delta.envelope)`.
 *   - CORE_COMPILE: Times full streaming pushBytes + finish('EOF_NORMAL') on the identical default
 *     production `CompilerSession` without external post-consumption.
 *
 * CLI Options (defaults strictly match frozen Phase 02 primary gate):
 *   --scope=WIRE_READY_COMPILE  Measurement scope: WIRE_READY_COMPILE (default) or CORE_COMPILE
 *   --warmup=10                 Number of warmup sessions before measurement
 *   --runs=35                   Number of measured sessions (zero slow samples dropped)
 *   --chunkBytes=1024           Fixed UTF-8 streaming chunk byte size
 *   --scaleBytes=262144         Payload byte scale (non-262144 automatically marks DIAGNOSTIC_REPORT)
 *   --seed=0                    0 = frozen canonical payload; non-zero = DIAGNOSTIC_REPORT
 *   --gate-ms=60                Gate threshold in ms (non-60 automatically marks DIAGNOSTIC_REPORT)
 *   --diagnostic=false          Explicitly emit DIAGNOSTIC_REPORT (never usable as official gate pass)
 *   --output=<path>             Output JSON report path (always persisted BEFORE gate pass/fail exit!)
 *   --history-dir=<dir>         Append-only per-runId archive directory
 *   --compiler-root=<p>         Optional path to packages/intelligent-ui-compiler
 *   --check-report=<p>          Strictly validate an existing report file against official gate criteria
 *   --expected-scope=<scope>    Expected measurementScope for --check-report (default: WIRE_READY_COMPILE)
 */

import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import v8 from 'node:v8';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PHASE02_DIR = __dirname;
export const REPO_ROOT = path.resolve(PHASE02_DIR, '..', '..', '..');
const DEFAULT_COMPILER_ROOT = path.join(REPO_ROOT, 'packages', 'intelligent-ui-compiler');
const DEFAULT_OUTPUT_PATH = path.join(PHASE02_DIR, 'results', 'performance-r3-report.json');
const DEFAULT_HISTORY_DIR = path.join(REPO_ROOT, 'var', 'verify', 'phase-02-perf-history');

export const FROZEN_SCALE_BYTES = 262144;
export const FROZEN_CARD_COUNT = 350;
export const FROZEN_CHUNK_BYTES = 1024;
export const FROZEN_CHUNK_COUNT = 256;
export const FROZEN_WARMUP_RUNS = 10;
export const FROZEN_MEASURED_RUNS = 35;
export const FROZEN_SEED = 0;
export const FROZEN_GATE_P50_MS = 60;
export const CHALLENGE_TARGET_P50_MS = 30.0;
export const FROZEN_PRIMARY_INPUT_SHA256 =
  '9b831cade0ca90aae2a7b3c21f7547e695463b1f682823408a76ef12dfa711c7';
export const FROZEN_PRIMARY_INPUT_DIGEST = `sha256:${FROZEN_PRIMARY_INPUT_SHA256}`;
export const QUANTILE_TOLERANCE_MS = 1e-3;
export const VALID_MEASUREMENT_SCOPES = Object.freeze(['WIRE_READY_COMPILE', 'CORE_COMPILE']);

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
 * When `targetBytes === 262144` and `seed === 0`, byte-for-byte identical to frozen Phase 02 payload
 * (`sha256:9b831cade0ca90aae2a7b3c21f7547e695463b1f682823408a76ef12dfa711c7`).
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
      cards[lastIdx] = cards[lastIdx].replace(
        '</Text></Card>',
        `${padChar.repeat(diff)}</Text></Card>`,
      );
    } else if (diff < 0) {
      cards[lastIdx] =
        cards[lastIdx].slice(0, cards[lastIdx].length - 14 + diff) + '</Text></Card>';
    }
  }

  const finalStr = `${openRoot}${cards.join('')}${closeRoot}`;
  const finalBytes = utf8Enc.encode(finalStr);
  if (finalBytes.byteLength !== targetBytes) {
    throw new Error(
      `Payload byte size mismatch: expected ${targetBytes}, got ${finalBytes.byteLength}`,
    );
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

export function computeBenchmarkSourceSha256(benchmarkFilePath = __filename) {
  return crypto.createHash('sha256').update(fs.readFileSync(benchmarkFilePath)).digest('hex');
}

function translateCrossPlatformGitPath(rawPath, baseDir) {
  const trimmed = rawPath.trim();
  if (process.platform === 'linux') {
    const winDrive = /^([A-Za-z]):[\\/](.*)$/.exec(trimmed);
    if (winDrive) {
      return `/mnt/${winDrive[1].toLowerCase()}/${winDrive[2].replace(/\\/g, '/')}`;
    }
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed);
}

function resolveGitHeadFromDotGitFallback(startDir) {
  try {
    let cur = path.resolve(startDir);
    while (true) {
      const dotGit = path.join(cur, '.git');
      if (fs.existsSync(dotGit)) {
        const stat = fs.statSync(dotGit);
        let gitDir = dotGit;
        if (stat.isFile()) {
          const ptr = fs.readFileSync(dotGit, 'utf8').trim();
          if (ptr.startsWith('gitdir:')) {
            gitDir = translateCrossPlatformGitPath(ptr.slice('gitdir:'.length), cur);
          }
        }
        const headFile = path.join(gitDir, 'HEAD');
        if (!fs.existsSync(headFile)) return null;
        const headRaw = fs.readFileSync(headFile, 'utf8').trim();
        if (/^[0-9a-f]{40}$/i.test(headRaw)) return headRaw.toLowerCase();
        if (headRaw.startsWith('ref:')) {
          const refRel = headRaw.slice('ref:'.length).trim();
          const directRef = path.join(gitDir, refRel);
          if (fs.existsSync(directRef)) {
            const sha = fs.readFileSync(directRef, 'utf8').trim();
            if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
          }
          let commonDir = gitDir;
          const commonDirFile = path.join(gitDir, 'commondir');
          if (fs.existsSync(commonDirFile)) {
            commonDir = translateCrossPlatformGitPath(
              fs.readFileSync(commonDirFile, 'utf8'),
              gitDir,
            );
          }
          const commonRef = path.join(commonDir, refRel);
          if (fs.existsSync(commonRef)) {
            const sha = fs.readFileSync(commonRef, 'utf8').trim();
            if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase();
          }
          const packedRefs = path.join(commonDir, 'packed-refs');
          if (fs.existsSync(packedRefs)) {
            const lines = fs.readFileSync(packedRefs, 'utf8').split(/\r?\n/);
            for (const line of lines) {
              if (!line || line.startsWith('#') || line.startsWith('^')) continue;
              const [sha, refName] = line.trim().split(/\s+/);
              if (refName === refRel && /^[0-9a-f]{40}$/i.test(sha)) {
                return sha.toLowerCase();
              }
            }
          }
        }
        return null;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveGitHeadAt(dirPath) {
  try {
    const out = execSync('git rev-parse HEAD', {
      cwd: dirPath,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString('utf8')
      .trim();
    if (/^[0-9a-f]{40}$/i.test(out)) return out.toLowerCase();
  } catch {
    // Fall through to cross-platform .git worktree reader (e.g. WSL2 reading Windows gitdir pointer)
  }
  return resolveGitHeadFromDotGitFallback(dirPath) ?? 'unavailable';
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

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Strict, coercion-free official performance report acceptance validator (R4 P1-02).
 *
 * - NEVER trusts `report.passed`, `report.allPassed`, or `report.actualP50` blindly.
 * - Uses strict `typeof` and `===` equality on all frozen parameters, digests, runtime/CPU fields,
 *   `reportKind === 'OFFICIAL_GATE_REPORT'`, and `measurementScope === expectedMeasurementScope`.
 * - Independently validates all 35 `rawSamples` (`typeof === 'number'`, `Number.isFinite`, `>= 0`)
 *   and recomputes `P50 / P95 / P99 / min / max` using the frozen `quantile` function, checking
 *   consistency with declared fields within `QUANTILE_TOLERANCE_MS` (`1e-3` ms) and `recomputedP50 < 60`.
 */
export function validatePerformanceReportFreshness(report, options = {}) {
  const compilerRoot = options.compilerRoot ?? DEFAULT_COMPILER_ROOT;
  const expectedDigest = options.expectedDigest ?? computeCompilerDigestAt(compilerRoot);
  const expectedBenchmarkDigest =
    options.expectedBenchmarkDigest ?? computeBenchmarkSourceSha256(__filename);
  const expectedNodeVersion = options.expectedNodeVersion ?? process.version;
  const expectedCpuModel =
    options.expectedCpuModel ?? (os.cpus()[0]?.model?.trim() ?? 'unknown');
  const expectedInputDigest = options.expectedInputDigest ?? FROZEN_PRIMARY_INPUT_DIGEST;
  const expectedMeasurementScope = options.expectedMeasurementScope ?? 'WIRE_READY_COMPILE';

  const staleReasons = [];
  const structuralReasons = [];

  if (!isPlainObject(report)) {
    return {
      fresh: false,
      stale: true,
      passed: false,
      usableAsPass: false,
      recomputedQuantiles: null,
      reasons: ['INVALID_REPORT_OBJECT'],
    };
  }

  // 0. Forbid synthetic validator test fixtures from ever being accepted as official performance evidence
  const isSyntheticFixture =
    report.isSyntheticValidatorFixture === true ||
    typeof report.syntheticFixtureDisclaimer === 'string' ||
    (typeof report.runId === 'string' &&
      report.runId.startsWith('SYNTHETIC_VALIDATOR_FIXTURE_'));
  if (isSyntheticFixture && options.allowSyntheticValidatorFixture !== true) {
    structuralReasons.push('SYNTHETIC_VALIDATOR_FIXTURE_FORBIDDEN_AS_OFFICIAL_EVIDENCE');
  }

  // 1. Stale flag & source / runtime / machine freshness checks (no implicit coercion)
  if (report.stale === true) {
    staleReasons.push('EXPLICITLY_MARKED_STALE');
  } else if (report.stale !== false) {
    structuralReasons.push(`INVALID_OR_MISSING_STALE_FLAG(${String(report.stale)})`);
  }

  if (
    typeof report.compilerSourceSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(report.compilerSourceSha256)
  ) {
    structuralReasons.push('MISSING_OR_MALFORMED_COMPILER_SOURCE_DIGEST');
  } else if (report.compilerSourceSha256 !== expectedDigest) {
    staleReasons.push(
      `STALE_COMPILER_SOURCE_DIGEST(report=${report.compilerSourceSha256},current=${expectedDigest})`,
    );
  }

  if (
    typeof report.benchmarkSourceSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(report.benchmarkSourceSha256)
  ) {
    structuralReasons.push('MISSING_OR_MALFORMED_BENCHMARK_SOURCE_DIGEST');
  } else if (report.benchmarkSourceSha256 !== expectedBenchmarkDigest) {
    staleReasons.push(
      `STALE_BENCHMARK_SOURCE_DIGEST(report=${report.benchmarkSourceSha256},current=${expectedBenchmarkDigest})`,
    );
  }

  if (typeof report.nodeVersion !== 'string' || report.nodeVersion.length === 0) {
    structuralReasons.push('MISSING_NODE_VERSION');
  } else if (report.nodeVersion !== expectedNodeVersion) {
    staleReasons.push(
      `STALE_NODE_VERSION(report=${report.nodeVersion},current=${expectedNodeVersion})`,
    );
  }

  if (typeof report.v8Version !== 'string' || report.v8Version.trim().length === 0) {
    structuralReasons.push('MISSING_V8_VERSION');
  }

  if (!isPlainObject(report.machine)) {
    structuralReasons.push('MISSING_MACHINE_OBJECT');
  } else {
    if (
      typeof report.machine.cpuModel !== 'string' ||
      report.machine.cpuModel.trim().length === 0
    ) {
      structuralReasons.push('MISSING_MACHINE_CPU_MODEL');
    } else if (report.machine.cpuModel !== expectedCpuModel) {
      staleReasons.push(
        `STALE_MACHINE_CPU(report=${report.machine.cpuModel},current=${expectedCpuModel})`,
      );
    }
    if (
      typeof report.machine.osPlatform !== 'string' ||
      report.machine.osPlatform.trim().length === 0
    ) {
      structuralReasons.push('MISSING_MACHINE_OS_PLATFORM');
    }
    if (typeof report.machine.osArch !== 'string' || report.machine.osArch.trim().length === 0) {
      structuralReasons.push('MISSING_MACHINE_OS_ARCH');
    }
    if (
      typeof report.machine.osRelease !== 'string' ||
      report.machine.osRelease.trim().length === 0
    ) {
      structuralReasons.push('MISSING_MACHINE_OS_RELEASE');
    }
  }

  // 2. Report kind, measurement scope, and timing specification checks
  if (report.reportKind !== 'OFFICIAL_GATE_REPORT') {
    structuralReasons.push(
      `NON_OFFICIAL_REPORT_KIND(expected=OFFICIAL_GATE_REPORT,actual=${String(report.reportKind)})`,
    );
  }

  if (
    typeof report.measurementScope !== 'string' ||
    !VALID_MEASUREMENT_SCOPES.includes(report.measurementScope)
  ) {
    structuralReasons.push(
      `MISSING_OR_INVALID_MEASUREMENT_SCOPE(${String(report.measurementScope)})`,
    );
  } else if (report.measurementScope !== expectedMeasurementScope) {
    structuralReasons.push(
      `MEASUREMENT_SCOPE_MISMATCH(expected=${expectedMeasurementScope},actual=${report.measurementScope})`,
    );
  }

  if (
    typeof report.timingIntervalSpecification !== 'string' ||
    report.timingIntervalSpecification.trim().length < 20
  ) {
    structuralReasons.push('MISSING_TIMING_INTERVAL_SPECIFICATION');
  }

  // 3. Required header & operational structure fields
  if (typeof report.runId !== 'string' || report.runId.trim().length === 0) {
    structuralReasons.push('MISSING_RUN_ID');
  }
  if (
    typeof report.timestamp !== 'string' ||
    report.timestamp.trim().length === 0 ||
    !Number.isFinite(Date.parse(report.timestamp))
  ) {
    structuralReasons.push('MISSING_OR_INVALID_TIMESTAMP');
  }
  if (typeof report.headSha !== 'string' || report.headSha.trim().length < 7) {
    structuralReasons.push('MISSING_OR_INVALID_HEAD_SHA');
  }

  if (typeof report.inputDigest !== 'string' || report.inputDigest !== expectedInputDigest) {
    structuralReasons.push(
      `MISMATCHED_INPUT_DIGEST(report=${String(report.inputDigest)},expected=${expectedInputDigest})`,
    );
  }

  // 4. Strict parameter equality (NO Number(...), NO ?? fallbacks, strict typeof === 'number' && ===)
  const params = report.parameters;
  if (!isPlainObject(params)) {
    structuralReasons.push('MISSING_PARAMETERS_OBJECT');
  } else {
    if (typeof params.scaleBytes !== 'number' || params.scaleBytes !== FROZEN_SCALE_BYTES) {
      structuralReasons.push(`INVALID_PARAM_SCALE_BYTES(${String(params.scaleBytes)})`);
    }
    if (typeof params.cardCount !== 'number' || params.cardCount !== FROZEN_CARD_COUNT) {
      structuralReasons.push(`INVALID_PARAM_CARD_COUNT(${String(params.cardCount)})`);
    }
    if (typeof params.chunkBytes !== 'number' || params.chunkBytes !== FROZEN_CHUNK_BYTES) {
      structuralReasons.push(`INVALID_PARAM_CHUNK_BYTES(${String(params.chunkBytes)})`);
    }
    if (typeof params.chunkCount !== 'number' || params.chunkCount !== FROZEN_CHUNK_COUNT) {
      structuralReasons.push(`INVALID_PARAM_CHUNK_COUNT(${String(params.chunkCount)})`);
    }
    if (typeof params.warmup !== 'number' || params.warmup !== FROZEN_WARMUP_RUNS) {
      structuralReasons.push(`INVALID_PARAM_WARMUP(${String(params.warmup)})`);
    }
    if (typeof params.runs !== 'number' || params.runs !== FROZEN_MEASURED_RUNS) {
      structuralReasons.push(`INVALID_PARAM_RUNS(${String(params.runs)})`);
    }
    if (typeof params.seed !== 'number' || params.seed !== FROZEN_SEED) {
      structuralReasons.push(`INVALID_PARAM_SEED(${String(params.seed)})`);
    }
    if (
      typeof params.gateThresholdMs !== 'number' ||
      params.gateThresholdMs !== FROZEN_GATE_P50_MS
    ) {
      structuralReasons.push(`INVALID_PARAM_GATE_THRESHOLD_MS(${String(params.gateThresholdMs)})`);
    }
  }

  if (typeof report.gateThreshold !== 'number' || report.gateThreshold !== FROZEN_GATE_P50_MS) {
    structuralReasons.push(`INVALID_GATE_THRESHOLD(${String(report.gateThreshold)})`);
  }

  // 5. Operational metrics & wire-ready proof checks
  if (!isPlainObject(report.operationalMetrics)) {
    structuralReasons.push('MISSING_OPERATIONAL_METRICS');
  } else {
    if (report.operationalMetrics.finalDocumentStatus !== 'COMMITTED') {
      structuralReasons.push(
        `FINAL_DOCUMENT_NOT_COMMITTED(${String(report.operationalMetrics.finalDocumentStatus)})`,
      );
    }
    if (report.operationalMetrics.consumerReplayStatus !== 'COMMITTED') {
      structuralReasons.push(
        `CONSUMER_REPLAY_NOT_COMMITTED(${String(report.operationalMetrics.consumerReplayStatus)})`,
      );
    }
    if (
      typeof report.operationalMetrics.serializedBytes !== 'number' ||
      !Number.isInteger(report.operationalMetrics.serializedBytes) ||
      report.operationalMetrics.serializedBytes <= 0
    ) {
      structuralReasons.push('INVALID_SERIALIZED_BYTES');
    }
    if (
      typeof report.operationalMetrics.patchCount !== 'number' ||
      !Number.isInteger(report.operationalMetrics.patchCount) ||
      report.operationalMetrics.patchCount <= 0
    ) {
      structuralReasons.push('INVALID_PATCH_COUNT');
    }
    if (!isPlainObject(report.operationalMetrics.actualLoopbackBytes)) {
      structuralReasons.push('MISSING_ACTUAL_LOOPBACK_BYTES');
    } else {
      const lb = report.operationalMetrics.actualLoopbackBytes;
      if (
        typeof lb.corePatchJsonBytes !== 'number' ||
        !Number.isInteger(lb.corePatchJsonBytes) ||
        lb.corePatchJsonBytes <= 0
      ) {
        structuralReasons.push('INVALID_LOOPBACK_CORE_PATCH_JSON_BYTES');
      }
      if (
        typeof lb.sseFramingOverheadBytes !== 'number' ||
        !Number.isInteger(lb.sseFramingOverheadBytes) ||
        lb.sseFramingOverheadBytes <= 0
      ) {
        structuralReasons.push('INVALID_LOOPBACK_SSE_FRAMING_BYTES');
      }
      if (
        typeof lb.httpBodyReceivedBytes !== 'number' ||
        !Number.isInteger(lb.httpBodyReceivedBytes) ||
        lb.httpBodyReceivedBytes !== lb.corePatchJsonBytes + lb.sseFramingOverheadBytes
      ) {
        structuralReasons.push('INVALID_LOOPBACK_HTTP_BODY_BYTES');
      }
      if (
        typeof lb.clientTcpSocketBytesRead !== 'number' ||
        !Number.isInteger(lb.clientTcpSocketBytesRead) ||
        lb.clientTcpSocketBytesRead <= lb.httpBodyReceivedBytes
      ) {
        structuralReasons.push('INVALID_LOOPBACK_TCP_SOCKET_BYTES');
      }
    }
  }

  if (expectedMeasurementScope === 'WIRE_READY_COMPILE') {
    if (!isPlainObject(report.wireReadyProof)) {
      structuralReasons.push('MISSING_WIRE_READY_PROOF');
    } else {
      if (report.wireReadyProof.consumedInTimedInterval !== true) {
        structuralReasons.push('WIRE_READY_NOT_CONSUMED_IN_TIMED_INTERVAL');
      }
      if (report.wireReadyProof.secondJsonStringifyExecuted !== false) {
        structuralReasons.push('WIRE_READY_EXECUTED_SECOND_JSON_STRINGIFY');
      }
      if (
        typeof report.wireReadyProof.verifiedEnvelopesPerRun !== 'number' ||
        !Number.isInteger(report.wireReadyProof.verifiedEnvelopesPerRun) ||
        report.wireReadyProof.verifiedEnvelopesPerRun <= 0 ||
        (isPlainObject(report.operationalMetrics) &&
          report.wireReadyProof.verifiedEnvelopesPerRun !== report.operationalMetrics.patchCount)
      ) {
        structuralReasons.push('INVALID_WIRE_READY_ENVELOPE_COUNT');
      }
      if (
        typeof report.wireReadyProof.verifiedUtf8BytesPerRun !== 'number' ||
        !Number.isInteger(report.wireReadyProof.verifiedUtf8BytesPerRun) ||
        report.wireReadyProof.verifiedUtf8BytesPerRun <= 0 ||
        (isPlainObject(report.operationalMetrics) &&
          report.wireReadyProof.verifiedUtf8BytesPerRun !==
            report.operationalMetrics.serializedBytes)
      ) {
        structuralReasons.push('INVALID_WIRE_READY_UTF8_BYTES');
      }
    }
  }

  // 6. Strict rawSamples validation & independent P50 / P95 / P99 / min / max recomputation
  let recomputedQuantiles = null;
  let recomputedGatePass = false;

  if (!Array.isArray(report.rawSamples)) {
    structuralReasons.push('MISSING_OR_NON_ARRAY_RAW_SAMPLES');
  } else if (report.rawSamples.length !== FROZEN_MEASURED_RUNS) {
    structuralReasons.push(
      `INVALID_RAW_SAMPLES_LENGTH(expected=${FROZEN_MEASURED_RUNS},actual=${report.rawSamples.length})`,
    );
  } else {
    let invalidIdx = -1;
    for (let i = 0; i < report.rawSamples.length; i += 1) {
      const v = report.rawSamples[i];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        invalidIdx = i;
        break;
      }
    }
    if (invalidIdx >= 0) {
      structuralReasons.push(
        `INVALID_RAW_SAMPLE_VALUE(index=${invalidIdx},value=${String(report.rawSamples[invalidIdx])})`,
      );
    } else {
      const sorted = [...report.rawSamples].sort((a, b) => a - b);
      const p50 = quantile(sorted, 0.5);
      const p95 = quantile(sorted, 0.95);
      const p99 = quantile(sorted, 0.99);
      const min = sorted[0];
      const max = sorted[sorted.length - 1];
      const countGe60Ms = report.rawSamples.filter((v) => v >= FROZEN_GATE_P50_MS).length;
      recomputedQuantiles = { p50, p95, p99, min, max, countGe60Ms };

      if (
        typeof report.actualP50 !== 'number' ||
        !Number.isFinite(report.actualP50) ||
        Math.abs(report.actualP50 - p50) > QUANTILE_TOLERANCE_MS
      ) {
        structuralReasons.push(
          `DECLARED_ACTUAL_P50_MISMATCH(declared=${String(report.actualP50)},recomputed=${p50})`,
        );
      }

      if (!isPlainObject(report.wallTimeMs)) {
        structuralReasons.push('MISSING_WALL_TIME_MS_OBJECT');
      } else {
        if (
          typeof report.wallTimeMs.p50 !== 'number' ||
          !Number.isFinite(report.wallTimeMs.p50) ||
          Math.abs(report.wallTimeMs.p50 - p50) > QUANTILE_TOLERANCE_MS
        ) {
          structuralReasons.push(
            `DECLARED_WALL_P50_MISMATCH(declared=${String(report.wallTimeMs.p50)},recomputed=${p50})`,
          );
        }
        if (
          typeof report.wallTimeMs.p95 !== 'number' ||
          !Number.isFinite(report.wallTimeMs.p95) ||
          Math.abs(report.wallTimeMs.p95 - p95) > QUANTILE_TOLERANCE_MS
        ) {
          structuralReasons.push(
            `DECLARED_P95_MISMATCH(declared=${String(report.wallTimeMs.p95)},recomputed=${p95})`,
          );
        }
        if (
          typeof report.wallTimeMs.p99 !== 'number' ||
          !Number.isFinite(report.wallTimeMs.p99) ||
          Math.abs(report.wallTimeMs.p99 - p99) > QUANTILE_TOLERANCE_MS
        ) {
          structuralReasons.push(
            `DECLARED_P99_MISMATCH(declared=${String(report.wallTimeMs.p99)},recomputed=${p99})`,
          );
        }
        if (
          typeof report.wallTimeMs.max !== 'number' ||
          !Number.isFinite(report.wallTimeMs.max) ||
          Math.abs(report.wallTimeMs.max - max) > QUANTILE_TOLERANCE_MS
        ) {
          structuralReasons.push(
            `DECLARED_MAX_MISMATCH(declared=${String(report.wallTimeMs.max)},recomputed=${max})`,
          );
        }
        if (
          typeof report.wallTimeMs.min !== 'number' ||
          !Number.isFinite(report.wallTimeMs.min) ||
          Math.abs(report.wallTimeMs.min - min) > QUANTILE_TOLERANCE_MS
        ) {
          structuralReasons.push(
            `DECLARED_MIN_MISMATCH(declared=${String(report.wallTimeMs.min)},recomputed=${min})`,
          );
        }
        if (report.wallTimeMs.chronologicalRawSamplesMs !== undefined) {
          if (
            !Array.isArray(report.wallTimeMs.chronologicalRawSamplesMs) ||
            report.wallTimeMs.chronologicalRawSamplesMs.length !== FROZEN_MEASURED_RUNS
          ) {
            structuralReasons.push('MISMATCHED_CHRONOLOGICAL_RAW_SAMPLES_LENGTH');
          } else {
            for (let i = 0; i < FROZEN_MEASURED_RUNS; i += 1) {
              const cv = report.wallTimeMs.chronologicalRawSamplesMs[i];
              if (
                typeof cv !== 'number' ||
                !Number.isFinite(cv) ||
                Math.abs(cv - report.rawSamples[i]) > QUANTILE_TOLERANCE_MS
              ) {
                structuralReasons.push(`MISMATCHED_CHRONOLOGICAL_RAW_SAMPLE_AT_${i}`);
                break;
              }
            }
          }
        }
      }

      if (
        typeof report.countGe60Ms !== 'number' ||
        !Number.isInteger(report.countGe60Ms) ||
        report.countGe60Ms !== countGe60Ms
      ) {
        structuralReasons.push(
          `MISSING_OR_MISMATCHED_COUNT_GE_60(declared=${String(report.countGe60Ms)},recomputed=${countGe60Ms})`,
        );
      }

      if (!(p50 < FROZEN_GATE_P50_MS)) {
        structuralReasons.push(
          `RECOMPUTED_P50_EXCEEDS_FROZEN_GATE(recomputedP50=${p50},gate=${FROZEN_GATE_P50_MS})`,
        );
      } else {
        recomputedGatePass = true;
      }
    }
  }

  if (report.passed !== true || report.allPassed !== true || report.failureReason !== null) {
    structuralReasons.push(
      `REPORT_DECLARED_FAILURE(passed=${String(report.passed)},allPassed=${String(report.allPassed)})`,
    );
  }

  const stale = staleReasons.length > 0;
  const reasons = [...staleReasons, ...structuralReasons];
  const passed = recomputedGatePass && structuralReasons.length === 0;
  const usableAsPass = reasons.length === 0 && passed;

  return {
    fresh: !stale,
    stale,
    passed,
    usableAsPass,
    recomputedQuantiles,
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
  const measurementScope = String(options.scope ?? 'WIRE_READY_COMPILE').toUpperCase();
  if (!VALID_MEASUREMENT_SCOPES.includes(measurementScope)) {
    throw new RangeError(
      `Invalid measurement scope "${measurementScope}"; expected one of: ${VALID_MEASUREMENT_SCOPES.join(', ')}`,
    );
  }
  const scaleBytes = options.scaleBytes === undefined ? FROZEN_SCALE_BYTES : Number(options.scaleBytes);
  const warmup = options.warmup === undefined ? FROZEN_WARMUP_RUNS : Number(options.warmup);
  const runs = options.runs === undefined ? FROZEN_MEASURED_RUNS : Number(options.runs);
  const chunkBytes = options.chunkBytes === undefined ? FROZEN_CHUNK_BYTES : Number(options.chunkBytes);
  const seed = options.seed === undefined ? FROZEN_SEED : Number(options.seed);
  const gateThreshold =
    options.gateThresholdMs === undefined ? FROZEN_GATE_P50_MS : Number(options.gateThresholdMs);
  const forceDiagnostic = options.diagnostic === true;

  if (typeof options.output === 'string' && options.output.trim().length === 0) {
    throw new RangeError('Invalid empty --output path');
  }
  const outputPath =
    options.output === null ? null : path.resolve(options.output ?? DEFAULT_OUTPUT_PATH);
  const historyDir =
    options.historyDir === null ? null : path.resolve(options.historyDir ?? DEFAULT_HISTORY_DIR);
  const skipLoopbackProbe = Boolean(options.skipLoopbackProbe ?? false);

  if (!Number.isInteger(scaleBytes) || scaleBytes < 128) {
    throw new RangeError(`Invalid scaleBytes=${scaleBytes}`);
  }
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
  const payload = buildPrimary256KiBStackPayload(scaleBytes, seed);
  const chunks = sliceFixedBytes(payload.bytes, chunkBytes);
  const isWireReadyScope = measurementScope === 'WIRE_READY_COMPILE';

  const isOfficialGateParameters =
    !forceDiagnostic &&
    !skipLoopbackProbe &&
    scaleBytes === FROZEN_SCALE_BYTES &&
    payload.cardCount === FROZEN_CARD_COUNT &&
    chunkBytes === FROZEN_CHUNK_BYTES &&
    chunks.length === FROZEN_CHUNK_COUNT &&
    warmup === FROZEN_WARMUP_RUNS &&
    runs === FROZEN_MEASURED_RUNS &&
    seed === FROZEN_SEED &&
    gateThreshold === FROZEN_GATE_P50_MS &&
    payload.inputDigest === FROZEN_PRIMARY_INPUT_DIGEST;

  const reportKind = isOfficialGateParameters ? 'OFFICIAL_GATE_REPORT' : 'DIAGNOSTIC_REPORT';

  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
  }

  // 1. Warmup sessions (strictly isolated sessions, never reused in measured runs)
  for (let w = 0; w < warmup; w += 1) {
    const ws = createCompilerSession(
      { sessionId: `w_gate_${w}`, messageId: `mw_gate_${w}` },
      registry,
    );
    if (isWireReadyScope) {
      let warmBytes = 0;
      for (let c = 0; c < chunks.length; c += 1) {
        const d = ws.pushBytes(chunks[c]);
        if (d.serializedEnvelope) {
          warmBytes += Buffer.byteLength(d.serializedEnvelope.json, 'utf8');
        }
      }
      const fin = ws.finish('EOF_NORMAL');
      if (fin.serializedEnvelope) {
        warmBytes += Buffer.byteLength(fin.serializedEnvelope.json, 'utf8');
      }
      if (warmBytes <= 0) {
        ws.dispose();
        throw new Error('Warmup WIRE_READY_COMPILE produced 0 wire-ready UTF-8 bytes');
      }
    } else {
      for (let c = 0; c < chunks.length; c += 1) {
        ws.pushBytes(chunks[c]);
      }
      ws.finish('EOF_NORMAL');
    }
    ws.dispose();
  }

  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
  }

  // 2. Measured runs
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
  const repRunIndex = Math.floor(runs / 2);
  let representativeMetrics = null;
  let observedDocStatus = null;
  let observedExecEligibility = null;
  let wireReadyFailure = null;
  let representativeWireEnvelopes = 0;
  let representativeWireUtf8Bytes = 0;

  for (let r = 0; r < runs; r += 1) {
    const heapBefore = v8.getHeapStatistics().used_heap_size;
    const sess = createCompilerSession(
      { sessionId: `p_gate_${r}`, messageId: `mp_gate_${r}` },
      registry,
    );

    let runWireUtf8Bytes = 0;
    let runWireEnvelopes = 0;

    const consumeWireDelta = (d) => {
      if (!d.envelope) return;
      const se = d.serializedEnvelope;
      if (
        !se ||
        typeof se.json !== 'string' ||
        se.json.length === 0 ||
        typeof se.utf8Bytes !== 'number'
      ) {
        wireReadyFailure = 'WIRE_READY_ENVELOPE_MISSING_ON_COMPILE_DELTA';
        return;
      }
      const utf8Len = Buffer.byteLength(se.json, 'utf8');
      if (utf8Len !== se.utf8Bytes) {
        wireReadyFailure = `WIRE_READY_UTF8_MISMATCH(computed=${utf8Len},declared=${se.utf8Bytes})`;
        return;
      }
      runWireUtf8Bytes += utf8Len;
      runWireEnvelopes += 1;
    };

    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    let fin;
    let finElapsed;
    if (isWireReadyScope) {
      for (let c = 0; c < chunks.length; c += 1) {
        consumeWireDelta(sess.pushBytes(chunks[c]));
      }
      const f0 = performance.now();
      fin = sess.finish('EOF_NORMAL');
      consumeWireDelta(fin);
      finElapsed = performance.now() - f0;
    } else {
      for (let c = 0; c < chunks.length; c += 1) {
        sess.pushBytes(chunks[c]);
      }
      const f0 = performance.now();
      fin = sess.finish('EOF_NORMAL');
      finElapsed = performance.now() - f0;
    }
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

    if (isWireReadyScope && wireReadyFailure === null) {
      const mBytes = sess.getMetrics().serializedBytes;
      if (mBytes !== runWireUtf8Bytes) {
        wireReadyFailure = `SESSION_METRICS_SERIALIZED_BYTES_MISMATCH(metrics=${mBytes},wire=${runWireUtf8Bytes})`;
      }
    }

    // Explicit snapshot exports timed OUTSIDE hot streaming interval
    const sa0 = performance.now();
    sess.exportAstSnapshot();
    astSnapshotExportMsList.push(Number((performance.now() - sa0).toFixed(4)));

    if (typeof sess.exportProgramSnapshot === 'function') {
      const sp0 = performance.now();
      sess.exportProgramSnapshot();
      progSnapshotExportMsList.push(Number((performance.now() - sp0).toFixed(4)));
    }

    if (r === repRunIndex) {
      representativeMetrics = sess.getMetrics();
      observedDocStatus = fin.documentStatus;
      observedExecEligibility = fin.executionEligibility;
      representativeWireEnvelopes = runWireEnvelopes;
      representativeWireUtf8Bytes = runWireUtf8Bytes;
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

  // 3. Separate verification & wire byte accounting pass (matching representative sessionId length)
  const auditSessionId = `p_gate_${repRunIndex}`;
  const auditMessageId = `mp_gate_${repRunIndex}`;
  const auditSession = createCompilerSession(
    { sessionId: auditSessionId, messageId: auditMessageId },
    registry,
  );
  const consumer = new BlockPatchConsumer({
    expectedSessionId: auditSessionId,
    expectedMessageId: auditMessageId,
  });
  let totalSourceMappingEmissions = 0;
  const sourceMappingSeenKeys = new Set();
  let incrementalSourceMappingSpanUpdates = 0;
  let totalComponentInstructionEmissions = 0;
  const componentInstSeenNodes = new Set();

  const applyAndAuditDelta = (d) => {
    if (!d.envelope) return;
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
    if (d.serializedEnvelope) {
      const parsedFromWire = JSON.parse(d.serializedEnvelope.json);
      if (!isDeepStrictEqual(parsedFromWire, JSON.parse(JSON.stringify(d.envelope)))) {
        wireReadyFailure = `WIRE_JSON_PARSE_MISMATCH_AT_SEQ_${d.envelope.sequence}`;
      }
      consumer.applyEnvelope(parsedFromWire);
    } else {
      consumer.applyEnvelope(d.envelope);
    }
  };

  for (let c = 0; c < chunks.length; c += 1) {
    applyAndAuditDelta(auditSession.pushBytes(chunks[c]));
  }
  applyAndAuditDelta(auditSession.finish('EOF_NORMAL'));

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
        sessionId: auditSessionId,
        messageId: auditMessageId,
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
  const countGe60Ms = chronologicalRawWallMs.filter((v) => v >= FROZEN_GATE_P50_MS).length;
  const cpuTotalMs = Number(cpuMsList.reduce((a, b) => a + b, 0).toFixed(4));

  const failureReasons = [];
  if (wireReadyFailure !== null) {
    failureReasons.push(wireReadyFailure);
  }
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
      `Primary 256KiB frozen gate (${measurementScope} < ${gateThreshold}ms) failed: actual p50=${actualP50}ms`,
    );
  }

  const passed = failureReasons.length === 0;
  const failureReason = passed ? null : failureReasons.join('; ');

  const runId = generatePerfRunId(
    isWireReadyScope ? 'p02-r4-wire-gate' : 'p02-r4-core-gate',
  );
  const timestamp = new Date().toISOString();
  const headSha = resolveGitHeadAt(compilerRoot);
  const compilerSourceSha256 = computeCompilerDigestAt(compilerRoot);
  const benchmarkSourceSha256 = computeBenchmarkSourceSha256(__filename);
  const { machine, dependencies, devDependencies } = collectMachineInfo(compilerRoot);

  const timingIntervalSpecification = isWireReadyScope
    ? 'WIRE_READY_COMPILE: Wall & CPU timers start immediately before session.pushBytes(chunks[0]) and stop ONLY after session.finish("EOF_NORMAL") AND retrieving every emitted delta.serializedEnvelope.json string + verifying its materialized UTF-8 byte length (Buffer.byteLength(json, "utf8") === utf8Bytes) inside the timed loop, with ZERO second JSON.stringify(delta.envelope). Explicit snapshot exports and TCP loopback socket verification run outside the timed interval. Zero slow samples are dropped.'
    : 'CORE_COMPILE: Wall & CPU timers start immediately before session.pushBytes(chunks[0]) and stop immediately after session.finish("EOF_NORMAL") returns on the default production CompilerSession (covering UTF-8 decoding, persistent lexing, incremental AST, static semantics, ES2022 codegen, SourceMapping/ComponentInstruction delta, and single-pass BlockPatchEnvelope serialization + FNV-1a hashing). Explicit snapshot exports and TCP loopback verification run outside the timed interval. Zero slow samples are dropped.';

  const report = {
    runId,
    reportKind,
    measurementScope,
    timestamp,
    generatedAt: timestamp,
    headSha,
    gitHeadSha: headSha,
    compilerSourceSha256,
    benchmarkSourceSha256,
    stale: false,
    nodeVersion: process.version,
    v8Version: process.versions.v8,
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
    countGe60Ms,
    challengeTargetMet: actualP50 <= CHALLENGE_TARGET_P50_MS,
    passed,
    allPassed: passed,
    failureReason,
    wireReadyProof: isWireReadyScope
      ? {
          consumedInTimedInterval: wireReadyFailure === null,
          secondJsonStringifyExecuted: false,
          verifiedEnvelopesPerRun: representativeWireEnvelopes,
          verifiedUtf8BytesPerRun: representativeWireUtf8Bytes,
        }
      : {
          consumedInTimedInterval: false,
          secondJsonStringifyExecuted: false,
          verifiedEnvelopesPerRun: 0,
          verifiedUtf8BytesPerRun: 0,
        },
    rawSamples: chronologicalRawWallMs,
    timingIntervalSpecification,
    wallTimeMs: {
      p50: actualP50,
      p75: quantile(sortedWall, 0.75),
      p90: quantile(sortedWall, 0.9),
      p95: quantile(sortedWall, 0.95),
      p99: quantile(sortedWall, 0.99),
      min: sortedWall[0],
      max: sortedWall[sortedWall.length - 1],
      mean: wallMean,
      countGe60Ms,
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
      serializedBytes: representativeMetrics.serializedBytes,
      patchCount: representativeMetrics.emittedPatchCount,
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

  // CRITICAL: ALWAYS persist current report & history archive BEFORE throwing or exiting non-zero!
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
    if (key === 'scope') opts.scope = val;
    else if (key === 'scaleBytes') opts.scaleBytes = Number(val);
    else if (key === 'warmup') opts.warmup = Number(val);
    else if (key === 'runs') opts.runs = Number(val);
    else if (key === 'chunkBytes') opts.chunkBytes = Number(val);
    else if (key === 'seed') opts.seed = Number(val);
    else if (key === 'diagnostic') opts.diagnostic = val === 'true';
    else if (key === 'output') opts.output = val;
    else if (key === 'history-dir') opts.historyDir = val;
    else if (key === 'compiler-root') opts.compilerRoot = val;
    else if (key === 'gate-ms') opts.gateThresholdMs = Number(val);
    else if (key === 'skip-loopback') opts.skipLoopbackProbe = val === 'true';
    else if (key === 'check-report') opts.checkReport = val;
    else if (key === 'expected-scope') opts.expectedScope = val;
    else if (key === 'mark-stale') opts.markStale = val === 'true';
    else if (key === 'allow-synthetic-validator-fixture') {
      opts.allowSyntheticValidatorFixture = val === 'true';
    }
  }
  return opts;
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);

  if (opts.checkReport) {
    const targetPath = path.resolve(opts.checkReport);
    if (!fs.existsSync(targetPath)) {
      console.error(
        JSON.stringify({
          fresh: false,
          stale: true,
          usableAsPass: false,
          error: `File not found: ${targetPath}`,
        }),
      );
      process.exit(1);
    }
    let parsed;
    try {
      const rawContent = fs.readFileSync(targetPath, 'utf8').replace(/^\uFEFF/, '');
      parsed = JSON.parse(rawContent);
    } catch (err) {
      console.error(
        JSON.stringify({
          fresh: false,
          stale: true,
          usableAsPass: false,
          error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        }),
      );
      process.exit(1);
    }
    const check = validatePerformanceReportFreshness(parsed, {
      compilerRoot: opts.compilerRoot,
      allowSyntheticValidatorFixture: opts.allowSyntheticValidatorFixture === true,
      ...(opts.expectedScope
        ? { expectedMeasurementScope: String(opts.expectedScope).toUpperCase() }
        : {}),
    });
    if (check.stale && opts.markStale && isPlainObject(parsed) && parsed.stale !== true) {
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
    reportKind: report.reportKind,
    measurementScope: report.measurementScope,
    headSha: report.headSha,
    compilerSourceSha256: report.compilerSourceSha256,
    benchmarkSourceSha256: report.benchmarkSourceSha256,
    nodeVersion: report.nodeVersion,
    v8Version: report.v8Version,
    gateThreshold: report.gateThreshold,
    challengeTargetMs: report.challengeTargetMs,
    actualP50: report.actualP50,
    p95: report.wallTimeMs.p95,
    p99: report.wallTimeMs.p99,
    max: report.wallTimeMs.max,
    countGe60Ms: report.countGe60Ms,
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
