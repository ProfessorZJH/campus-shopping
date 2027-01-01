#!/usr/bin/env node
/**
 * Phase 02 R4 / R5 Five-Round Consecutive Independent Process Gate Runner.
 *
 * Guarantees:
 * - Spawns 5 consecutive independent OS Node processes for `WIRE_READY_COMPILE`
 *   and 5 consecutive independent OS Node processes for `CORE_COMPILE` (10 subprocesses total)
 *   using `spawnSync` per-round collection (NEVER `execFileSync` early abort).
 * - If any round has `P50 >= 60ms`, fails validation, or crashes:
 *   * Preserves the failed round report (or crash diagnostic record) on disk.
 *   * Continues executing all remaining rounds and the second scope without interruption.
 *   * NEVER retries or replaces a slow/failed/crashed round.
 * - Aggregates all collected samples (175 raw samples across 5 completed rounds per scope).
 * - Persists the full combined 5-round report BEFORE evaluating the unified non-zero exit code.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
   collectMachineInfo,
  computeBenchmarkSourceSha256,
  computeCompilerDigestAt,
  FROZEN_GATE_P50_MS,
  FROZEN_MEASURED_RUNS,
  FROZEN_PRIMARY_INPUT_DIGEST,
  FROZEN_WARMUP_RUNS,
  PHASE02_DIR,
  REPO_ROOT,
  quantile,
  resolveGitHeadAt,
  validatePerformanceReportFreshness,
} from './benchmark_phase02_gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_BENCH_GATE_PATH = path.join(PHASE02_DIR, 'benchmark_phase02_gate.mjs');
const DEFAULT_RESULTS_DIR = path.join(PHASE02_DIR, 'results');
const DEFAULT_ROUNDS_TMP_DIR = path.join(REPO_ROOT, 'var', 'verify', 'phase-02-r4-five-rounds');
const DEFAULT_FIVE_ROUNDS_OUTPUT = path.join(
  DEFAULT_RESULTS_DIR,
  'performance-r4-five-rounds-report.json',
);
const DEFAULT_PRIMARY_OUTPUT = path.join(DEFAULT_RESULTS_DIR, 'performance-r3-report.json');

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function summarizeCollectedSamples(allSamples) {
  if (allSamples.length === 0) {
    return {
      p50: null,
      p75: null,
      p90: null,
      p95: null,
      p99: null,
      min: null,
      max: null,
      mean: null,
      countGe60Ms: 0,
      allRawSamplesChronologicalMs: [],
    };
  }
  const sortedAll = [...allSamples].sort((a, b) => a - b);
  const overallMean = Number(
    (allSamples.reduce((a, b) => a + b, 0) / allSamples.length).toFixed(4),
  );
  const overallCountGe60 = allSamples.filter((v) => v >= FROZEN_GATE_P50_MS).length;
  return {
    p50: quantile(sortedAll, 0.5),
    p75: quantile(sortedAll, 0.75),
    p90: quantile(sortedAll, 0.9),
    p95: quantile(sortedAll, 0.95),
    p99: quantile(sortedAll, 0.99),
    min: sortedAll[0],
    max: sortedAll[sortedAll.length - 1],
    mean: overallMean,
    countGe60Ms: overallCountGe60,
    allRawSamplesChronologicalMs: allSamples,
  };
}

export function executeFiveConsecutiveProcesses(scope, rounds = 5, options = {}) {
  const childScriptPath = path.resolve(options.childScriptPath ?? DEFAULT_BENCH_GATE_PATH);
  const roundsTmpDir = path.resolve(options.roundsDir ?? DEFAULT_ROUNDS_TMP_DIR);
  const execPath = options.execPath ?? process.execPath;
  const childEnv = options.childEnv ?? process.env;
  const validatorOptions = options.validatorOptions ?? {};

  fs.mkdirSync(roundsTmpDir, { recursive: true });

  const roundReports = [];
  const allSamples = [];
  let subprocessesSpawned = 0;

  for (let roundIdx = 1; roundIdx <= rounds; roundIdx += 1) {
    const roundOutPath = path.join(roundsTmpDir, `${scope.toLowerCase()}_round_${roundIdx}.json`);
    const crashOutPath = path.join(
      roundsTmpDir,
      `${scope.toLowerCase()}_round_${roundIdx}_crash.json`,
    );

    // Clear stale artifacts from any PRIOR invocation before spawning this round;
    // whatever THIS round writes (passing report, >=60ms failing report, or crash record) is preserved.
    fs.rmSync(roundOutPath, { force: true });
    fs.rmSync(crashOutPath, { force: true });

    subprocessesSpawned += 1;
    const child = spawnSync(
      execPath,
      [
        '--expose-gc',
        childScriptPath,
        `--scope=${scope}`,
        `--warmup=${FROZEN_WARMUP_RUNS}`,
        `--runs=${FROZEN_MEASURED_RUNS}`,
        '--chunkBytes=1024',
        '--seed=0',
        `--output=${roundOutPath}`,
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
      },
    );

    let parsedReport = null;
    let reportParseError = null;
    if (fs.existsSync(roundOutPath)) {
      try {
        const rawText = fs.readFileSync(roundOutPath, 'utf8').replace(/^\uFEFF/, '');
        const candidate = JSON.parse(rawText);
        if (isPlainObject(candidate)) {
          parsedReport = candidate;
        } else {
          reportParseError = 'ROUND_OUTPUT_JSON_NOT_PLAIN_OBJECT';
        }
      } catch (err) {
        reportParseError = `ROUND_OUTPUT_JSON_PARSE_ERROR: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    if (parsedReport === null) {
      const crashRecord = {
        scope,
        round: roundIdx,
        status: 'CRASHED',
        timestamp: new Date().toISOString(),
        exitCode: child.status ?? null,
        signal: child.signal ?? null,
        spawnError: child.error ? String(child.error) : null,
        reportParseError,
        stdoutTail: typeof child.stdout === 'string' ? child.stdout.slice(-2000) : '',
        stderrTail: typeof child.stderr === 'string' ? child.stderr.slice(-2000) : '',
      };
      fs.writeFileSync(crashOutPath, JSON.stringify(crashRecord, null, 2) + '\n', 'utf8');

      roundReports.push({
        round: roundIdx,
        status: 'CRASHED',
        roundPassed: false,
        crashed: true,
        retried: false,
        exitCode: child.status ?? -1,
        signal: child.signal ?? null,
        preservedReportPath: crashOutPath,
        runId: null,
        reportKind: null,
        measurementScope: scope,
        timestamp: crashRecord.timestamp,
        p50Ms: null,
        p75Ms: null,
        p90Ms: null,
        p95Ms: null,
        p99Ms: null,
        minMs: null,
        maxMs: null,
        meanMs: null,
        countGe60Ms: null,
        cpuMeanPerRunMs: null,
        gcTotalMs: null,
        gcEventCount: null,
        serializedBytes: null,
        actualLoopbackBytes: null,
        validatorUsableAsPass: false,
        validatorReasons: [
          reportParseError ?? 'SUBPROCESS_CRASHED_BEFORE_WRITING_REPORT',
        ],
        failureReason:
          reportParseError ??
          `Subprocess crashed before writing report (exitCode=${String(child.status)}, signal=${String(child.signal)})`,
        rawSamplesMs: [],
        fullReportRef: null,
      });
      continue;
    }

    const rep = parsedReport;
    const validation = validatePerformanceReportFreshness(rep, {
      ...validatorOptions,
      expectedMeasurementScope: scope,
    });
    const inputDigestMatches = rep.inputDigest === FROZEN_PRIMARY_INPUT_DIGEST;
    const rawSamples = Array.isArray(rep.rawSamples)
      ? rep.rawSamples.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
      : [];

    // Aggregate all valid numeric samples from this round even when P50 >= 60ms
    allSamples.push(...rawSamples);

    const p50Ms =
      typeof rep.wallTimeMs?.p50 === 'number' && Number.isFinite(rep.wallTimeMs.p50)
        ? rep.wallTimeMs.p50
        : typeof rep.actualP50 === 'number' && Number.isFinite(rep.actualP50)
          ? rep.actualP50
          : null;
    const roundP50Lt60 =
      typeof p50Ms === 'number' && Number.isFinite(p50Ms) && p50Ms < FROZEN_GATE_P50_MS;
    const processExitedZero = child.status === 0 && !child.signal && !child.error;
    const roundPassed =
      processExitedZero &&
      roundP50Lt60 &&
      validation.usableAsPass === true &&
      inputDigestMatches &&
      rawSamples.length === FROZEN_MEASURED_RUNS;

    const roundFailureReasons = [];
    if (!processExitedZero) {
      roundFailureReasons.push(
        `SUBPROCESS_NON_ZERO_EXIT(code=${String(child.status)},signal=${String(child.signal)})`,
      );
    }
    if (!roundP50Lt60) {
      roundFailureReasons.push(
        `ROUND_P50_GE_60MS(p50=${String(p50Ms)},threshold=${FROZEN_GATE_P50_MS})`,
      );
    }
    if (!inputDigestMatches) {
      roundFailureReasons.push(`INPUT_DIGEST_MISMATCH(${String(rep.inputDigest)})`);
    }
    if (validation.usableAsPass !== true) {
      roundFailureReasons.push(...validation.reasons);
    }
    if (rep.failureReason) {
      roundFailureReasons.push(String(rep.failureReason));
    }

    roundReports.push({
      round: roundIdx,
      status: roundPassed ? 'PASSED' : 'FAILED',
      roundPassed,
      crashed: false,
      retried: false,
      exitCode: child.status ?? 0,
      signal: child.signal ?? null,
      preservedReportPath: roundOutPath,
      runId: rep.runId ?? null,
      reportKind: rep.reportKind ?? null,
      measurementScope: rep.measurementScope ?? scope,
      timestamp: rep.timestamp ?? new Date().toISOString(),
      p50Ms,
      p75Ms: rep.wallTimeMs?.p75 ?? null,
      p90Ms: rep.wallTimeMs?.p90 ?? null,
      p95Ms: rep.wallTimeMs?.p95 ?? null,
      p99Ms: rep.wallTimeMs?.p99 ?? null,
      minMs: rep.wallTimeMs?.min ?? null,
      maxMs: rep.wallTimeMs?.max ?? null,
      meanMs: rep.wallTimeMs?.mean ?? null,
      countGe60Ms: rep.countGe60Ms ?? null,
      cpuMeanPerRunMs: rep.cpuTimeMs?.meanPerRunMs ?? null,
      gcTotalMs: rep.memoryAndGc?.gcTimeMs?.totalAcrossMeasuredRunsMs ?? null,
      gcEventCount: rep.memoryAndGc?.gcTimeMs?.eventCount ?? null,
      serializedBytes: rep.operationalMetrics?.serializedBytes ?? null,
      actualLoopbackBytes: rep.operationalMetrics?.actualLoopbackBytes ?? null,
      validatorUsableAsPass: validation.usableAsPass,
      validatorReasons: validation.reasons,
      failureReason: roundPassed ? null : roundFailureReasons.join('; '),
      rawSamplesMs: rawSamples,
      fullReportRef: rep,
    });
  }

  const expectedSamples = rounds * FROZEN_MEASURED_RUNS;
  const completedReports = roundReports.filter((r) => r.fullReportRef !== null);
  const everyRoundCompletedWithoutCrash = roundReports.every((r) => !r.crashed);
  const everyRoundP50Lt60 =
    roundReports.length === rounds &&
    roundReports.every(
      (r) => !r.crashed && typeof r.p50Ms === 'number' && r.p50Ms < FROZEN_GATE_P50_MS,
    );
  const everyRoundValidatorUsableAsPass =
    roundReports.length === rounds && roundReports.every((r) => r.validatorUsableAsPass === true);
  const allExpectedSamplesCollected = allSamples.length === expectedSamples;
  const scopePassed =
    subprocessesSpawned === rounds &&
    everyRoundCompletedWithoutCrash &&
    everyRoundP50Lt60 &&
    everyRoundValidatorUsableAsPass &&
    allExpectedSamplesCollected &&
    roundReports.every((r) => r.roundPassed === true);

  const firstFull = completedReports[0]?.fullReportRef ?? null;
  const lastFull = completedReports[completedReports.length - 1]?.fullReportRef ?? null;

  return {
    scope,
    consecutiveIndependentProcesses: rounds,
    subprocessesSpawned,
    retriedProcesses: 0,
    totalWarmupRuns: rounds * FROZEN_WARMUP_RUNS,
    expectedMeasuredSamples: expectedSamples,
    totalMeasuredSamples: allSamples.length,
    all175SamplesCollected: allExpectedSamplesCollected,
    everyRoundCompletedWithoutCrash,
    everyRoundP50Lt60Ms: everyRoundP50Lt60,
    everyRoundValidatorUsableAsPass,
    scopePassed,
    passedRoundsCount: roundReports.filter((r) => r.roundPassed).length,
    failedRoundsCount: roundReports.filter((r) => !r.roundPassed && !r.crashed).length,
    crashedRoundsCount: roundReports.filter((r) => r.crashed).length,
    failedRoundNumbers: roundReports.filter((r) => !r.roundPassed && !r.crashed).map((r) => r.round),
    crashedRoundNumbers: roundReports.filter((r) => r.crashed).map((r) => r.round),
    roundP50ListMs: roundReports.map((r) => r.p50Ms),
    overall175SamplesStatsMs: summarizeCollectedSamples(allSamples),
    serializedJsonUtf8Bytes: firstFull?.operationalMetrics?.serializedBytes ?? null,
    actualTcpLoopbackBytes: firstFull?.operationalMetrics?.actualLoopbackBytes ?? null,
    rounds: roundReports.map(({ fullReportRef: _omit, ...rest }) => rest),
    latestOfficialReport: lastFull,
  };
}

export function runFiveRoundGate(options = {}) {
  const rounds = options.rounds ?? 5;
  const fiveRoundsOutPath = path.resolve(options.outputPath ?? DEFAULT_FIVE_ROUNDS_OUTPUT);
  const primaryOutputOpt =
    options.primaryOutputPath === undefined ? DEFAULT_PRIMARY_OUTPUT : options.primaryOutputPath;
  const primaryOfficialReportPath =
    primaryOutputOpt === null || primaryOutputOpt === 'none'
      ? null
      : path.resolve(primaryOutputOpt);
  const reportKind =
    options.reportKind ??
    'Phase02_R4_Five_Consecutive_Independent_Process_Official_Gate_Report';

  fs.mkdirSync(path.dirname(fiveRoundsOutPath), { recursive: true });

  // Execute BOTH scopes (5 + 5 = 10 independent OS processes) unconditionally with zero early exit
  const wireReadyFiveRounds = executeFiveConsecutiveProcesses('WIRE_READY_COMPILE', rounds, options);
  const coreCompileFiveRounds = executeFiveConsecutiveProcesses('CORE_COMPILE', rounds, options);

  const totalSubprocessesSpawned =
    wireReadyFiveRounds.subprocessesSpawned + coreCompileFiveRounds.subprocessesSpawned;

  const fallbackMetaReport =
    wireReadyFiveRounds.latestOfficialReport ?? coreCompileFiveRounds.latestOfficialReport;

  let primaryCheck = null;
  if (primaryOfficialReportPath !== null && wireReadyFiveRounds.latestOfficialReport !== null) {
    fs.mkdirSync(path.dirname(primaryOfficialReportPath), { recursive: true });
    fs.writeFileSync(
      primaryOfficialReportPath,
      JSON.stringify(wireReadyFiveRounds.latestOfficialReport, null, 2) + '\n',
      'utf8',
    );
    primaryCheck = validatePerformanceReportFreshness(
      wireReadyFiveRounds.latestOfficialReport,
      options.validatorOptions ?? {},
    );
  }

  const fallbackMachine = collectMachineInfo().machine;
  const headSha = fallbackMetaReport?.headSha ?? resolveGitHeadAt(REPO_ROOT);
  const compilerSourceSha256 =
    fallbackMetaReport?.compilerSourceSha256 ?? computeCompilerDigestAt();
  const benchmarkSourceSha256 =
    fallbackMetaReport?.benchmarkSourceSha256 ??
    computeBenchmarkSourceSha256(DEFAULT_BENCH_GATE_PATH);

  const stripRoundRefs = (scopeRes) => {
    const { latestOfficialReport: _omit, ...publicFields } = scopeRes;
    return publicFields;
  };

  const allPassed =
    totalSubprocessesSpawned === rounds * 2 &&
    wireReadyFiveRounds.scopePassed &&
    coreCompileFiveRounds.scopePassed &&
    (primaryCheck === null ? true : primaryCheck.usableAsPass === true);

  const combinedReport = {
    generatedAt: new Date().toISOString(),
    reportKind,
    headSha,
    compilerSourceSha256,
    benchmarkSourceSha256,
    nodeVersion: fallbackMetaReport?.nodeVersion ?? process.version,
    v8Version: fallbackMetaReport?.v8Version ?? process.versions.v8,
    machine: fallbackMetaReport?.machine ?? fallbackMachine,
    inputDigest: fallbackMetaReport?.inputDigest ?? FROZEN_PRIMARY_INPUT_DIGEST,
    frozenParameters: {
      scaleBytes: 262144,
      cardCount: 350,
      chunkBytes: 1024,
      chunkCount: 256,
      warmup: 10,
      runs: 35,
      seed: 0,
      thresholdMs: 60,
    },
    executionAccounting: {
      expectedTotalSubprocesses: rounds * 2,
      actualTotalSubprocessesSpawned: totalSubprocessesSpawned,
      totalRetriesExecuted: 0,
      earlyExitTriggered: false,
      wireReadyFailedRounds: wireReadyFiveRounds.failedRoundNumbers,
      wireReadyCrashedRounds: wireReadyFiveRounds.crashedRoundNumbers,
      coreCompileFailedRounds: coreCompileFiveRounds.failedRoundNumbers,
      coreCompileCrashedRounds: coreCompileFiveRounds.crashedRoundNumbers,
    },
    scopeRelationshipDisclosure:
      'Both CORE_COMPILE and WIRE_READY_COMPILE execute the exact same single production CompilerSession pipeline (zero mode switches or special flags). PatchEnvelopeEmitter.buildWireReadyEnvelope constructs both BlockPatchEnvelope and SerializedEnvelope ({ json, utf8Bytes }) from the single-pass field JSON fragments. WIRE_READY_COMPILE additionally accesses every delta.serializedEnvelope.json and verifies Buffer.byteLength(json, "utf8") === utf8Bytes inside the timed loop (materializing the contiguous wire JSON string inside the timer with zero second JSON.stringify).',
    wireReadyCompileFiveRounds: stripRoundRefs(wireReadyFiveRounds),
    coreCompileFiveRounds: stripRoundRefs(coreCompileFiveRounds),
    allPassed,
  };

  // ALWAYS persist combined 10-process report BEFORE unified exit status decision!
  fs.writeFileSync(fiveRoundsOutPath, JSON.stringify(combinedReport, null, 2) + '\n', 'utf8');

  return {
    outPath: fiveRoundsOutPath,
    report: combinedReport,
    allPassed,
  };
}

export function parseFiveRoundCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    const key = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
    const val =
      eqIdx >= 0
        ? arg.slice(eqIdx + 1)
        : i + 1 < argv.length && !argv[i + 1].startsWith('--')
          ? argv[++i]
          : 'true';
    if (key === 'output') opts.outputPath = val;
    else if (key === 'primary-output') opts.primaryOutputPath = val;
    else if (key === 'rounds-dir') opts.roundsDir = val;
    else if (key === 'rounds') opts.rounds = Number(val);
    else if (key === 'child-script') opts.childScriptPath = val;
    else if (key === 'report-kind') opts.reportKind = val;
  }
  return opts;
}

export function runFiveRoundCli(argv = process.argv.slice(2)) {
  const opts = parseFiveRoundCliArgs(argv);
  const { outPath, report, allPassed } = runFiveRoundGate(opts);
  const wireReady = report.wireReadyCompileFiveRounds;
  const coreCompile = report.coreCompileFiveRounds;
  const summary = {
    outPath,
    headSha: report.headSha,
    nodeVersion: report.nodeVersion,
    v8Version: report.v8Version,
    osPlatform: report.machine?.osPlatform ?? process.platform,
    compilerSourceSha256: report.compilerSourceSha256,
    benchmarkSourceSha256: report.benchmarkSourceSha256,
    totalSubprocessesSpawned: report.executionAccounting.actualTotalSubprocessesSpawned,
    wireReadyRoundP50sMs: wireReady.roundP50ListMs,
    wireReadyOverall175P50Ms: wireReady.overall175SamplesStatsMs.p50,
    wireReadyOverall175P95Ms: wireReady.overall175SamplesStatsMs.p95,
    wireReadyCountGe60Ms: wireReady.overall175SamplesStatsMs.countGe60Ms,
    wireReadyFailedRounds: wireReady.failedRoundNumbers,
    wireReadyCrashedRounds: wireReady.crashedRoundNumbers,
    coreCompileRoundP50sMs: coreCompile.roundP50ListMs,
    coreCompileOverall175P50Ms: coreCompile.overall175SamplesStatsMs.p50,
    coreCompileOverall175P95Ms: coreCompile.overall175SamplesStatsMs.p95,
    coreCompileCountGe60Ms: coreCompile.overall175SamplesStatsMs.countGe60Ms,
    coreCompileFailedRounds: coreCompile.failedRoundNumbers,
    coreCompileCrashedRounds: coreCompile.crashedRoundNumbers,
    serializedJsonUtf8Bytes: wireReady.serializedJsonUtf8Bytes,
    actualTcpSocketBytesRead: wireReady.actualTcpLoopbackBytes?.clientTcpSocketBytesRead ?? null,
    allPassed,
  };

  if (allPassed) {
    console.log(JSON.stringify(summary, null, 2));
    process.exit(0);
  } else {
    console.error(JSON.stringify(summary, null, 2));
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runFiveRoundCli();
}
