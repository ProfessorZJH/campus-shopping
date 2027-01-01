#!/usr/bin/env node
/**
 * Phase 02 R4 Five-Round Consecutive Independent Process Gate Runner.
 *
 * Strictly satisfies R4 Section 4:
 * - Spawns 5 consecutive independent OS Node processes for `WIRE_READY_COMPILE`
 *   and 5 consecutive independent OS Node processes for `CORE_COMPILE`.
 * - Retains ALL 5 rounds (zero cherry-picking or dropping slow rounds).
 * - Verifies every `WIRE_READY_COMPILE` round has `P50 < 60ms` and passes the real
 *   `validatePerformanceReportFreshness` acceptance gate (`usableAsPass === true`).
 * - Persists all 175 raw samples per scope, P50/P95/P99/max, >=60ms counts, full JSON bytes,
 *   actual TCP socket bytes, Node/V8 version, CPU, OS, `compilerSourceSha256`, and `benchmarkSourceSha256`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FROZEN_GATE_P50_MS,
  FROZEN_PRIMARY_INPUT_DIGEST,
  PHASE02_DIR,
  REPO_ROOT,
  quantile,
  validatePerformanceReportFreshness,
} from './benchmark_phase02_gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const BENCH_GATE_PATH = path.join(PHASE02_DIR, 'benchmark_phase02_gate.mjs');
const RESULTS_DIR = path.join(PHASE02_DIR, 'results');
const ROUNDS_TMP_DIR = path.join(REPO_ROOT, 'var', 'verify', 'phase-02-r4-five-rounds');

fs.mkdirSync(RESULTS_DIR, { recursive: true });
fs.mkdirSync(ROUNDS_TMP_DIR, { recursive: true });

function executeFiveConsecutiveProcesses(scope, rounds = 5) {
  const roundReports = [];
  const allSamples = [];

  for (let roundIdx = 1; roundIdx <= rounds; roundIdx += 1) {
    const roundOutPath = path.join(ROUNDS_TMP_DIR, `${scope.toLowerCase()}_round_${roundIdx}.json`);
    execFileSync(
      process.execPath,
      [
        '--expose-gc',
        BENCH_GATE_PATH,
        `--scope=${scope}`,
        '--warmup=10',
        '--runs=35',
        '--chunkBytes=1024',
        '--seed=0',
        `--output=${roundOutPath}`,
        `--skip-loopback=${roundIdx === 1 ? 'false' : 'true'}`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const rep = JSON.parse(fs.readFileSync(roundOutPath, 'utf8'));
    const validation = validatePerformanceReportFreshness(rep, {
      expectedMeasurementScope: scope,
    });
    assert.equal(
      validation.usableAsPass,
      true,
      `[${scope} Round ${roundIdx}] failed strict report validator: ${JSON.stringify(validation.reasons)}`,
    );
    assert.equal(rep.inputDigest, FROZEN_PRIMARY_INPUT_DIGEST);

    allSamples.push(...rep.rawSamples);
    roundReports.push({
      round: roundIdx,
      runId: rep.runId,
      reportKind: rep.reportKind,
      measurementScope: rep.measurementScope,
      timestamp: rep.timestamp,
      p50Ms: rep.wallTimeMs.p50,
      p75Ms: rep.wallTimeMs.p75,
      p90Ms: rep.wallTimeMs.p90,
      p95Ms: rep.wallTimeMs.p95,
      p99Ms: rep.wallTimeMs.p99,
      minMs: rep.wallTimeMs.min,
      maxMs: rep.wallTimeMs.max,
      meanMs: rep.wallTimeMs.mean,
      countGe60Ms: rep.countGe60Ms,
      cpuMeanPerRunMs: rep.cpuTimeMs.meanPerRunMs,
      gcTotalMs: rep.memoryAndGc.gcTimeMs.totalAcrossMeasuredRunsMs,
      gcEventCount: rep.memoryAndGc.gcTimeMs.eventCount,
      serializedBytes: rep.operationalMetrics.serializedBytes,
      actualLoopbackBytes: rep.operationalMetrics.actualLoopbackBytes,
      validatorUsableAsPass: validation.usableAsPass,
      rawSamplesMs: rep.rawSamples,
      fullReportRef: rep,
    });
  }

  const sortedAll = [...allSamples].sort((a, b) => a - b);
  const overallMean = Number(
    (allSamples.reduce((a, b) => a + b, 0) / allSamples.length).toFixed(4),
  );
  const overallCountGe60 = allSamples.filter((v) => v >= FROZEN_GATE_P50_MS).length;
  const everyRoundP50Lt60 = roundReports.every((r) => r.p50Ms < FROZEN_GATE_P50_MS);
  assert.equal(everyRoundP50Lt60, true, `${scope} had one or more rounds with P50 >= 60ms`);

  const firstFull = roundReports[0].fullReportRef;
  const lastFull = roundReports[roundReports.length - 1].fullReportRef;

  return {
    scope,
    consecutiveIndependentProcesses: rounds,
    totalWarmupRuns: rounds * 10,
    totalMeasuredSamples: allSamples.length,
    everyRoundP50Lt60Ms: everyRoundP50Lt60,
    roundP50ListMs: roundReports.map((r) => r.p50Ms),
    overall175SamplesStatsMs: {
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
    },
    serializedJsonUtf8Bytes: firstFull.operationalMetrics.serializedBytes,
    actualTcpLoopbackBytes: firstFull.operationalMetrics.actualLoopbackBytes,
    rounds: roundReports.map(({ fullReportRef: _omit, ...rest }) => rest),
    latestOfficialReport: lastFull,
  };
}

const wireReadyFiveRounds = executeFiveConsecutiveProcesses('WIRE_READY_COMPILE', 5);
const coreCompileFiveRounds = executeFiveConsecutiveProcesses('CORE_COMPILE', 5);

// Persist the latest official WIRE_READY_COMPILE single-round gate report to performance-r3-report.json
// (with TCP loopback bytes populated from round 1 if skipped on round 5, or run round 1 with loopback)
const primaryOfficialReportPath = path.join(RESULTS_DIR, 'performance-r3-report.json');
execFileSync(
  process.execPath,
  [
    '--expose-gc',
    BENCH_GATE_PATH,
    '--scope=WIRE_READY_COMPILE',
    '--warmup=10',
    '--runs=35',
    '--chunkBytes=1024',
    '--seed=0',
    `--output=${primaryOfficialReportPath}`,
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
const primaryOfficialReport = JSON.parse(fs.readFileSync(primaryOfficialReportPath, 'utf8'));
const primaryCheck = validatePerformanceReportFreshness(primaryOfficialReport);
assert.equal(primaryCheck.usableAsPass, true, JSON.stringify(primaryCheck.reasons));

const combinedReport = {
  generatedAt: new Date().toISOString(),
  reportKind: 'Phase02_R4_Five_Consecutive_Independent_Process_Official_Gate_Report',
  headSha: primaryOfficialReport.headSha,
  compilerSourceSha256: primaryOfficialReport.compilerSourceSha256,
  benchmarkSourceSha256: primaryOfficialReport.benchmarkSourceSha256,
  nodeVersion: primaryOfficialReport.nodeVersion,
  v8Version: primaryOfficialReport.v8Version,
  machine: primaryOfficialReport.machine,
  inputDigest: primaryOfficialReport.inputDigest,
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
  scopeRelationshipDisclosure:
    'Both CORE_COMPILE and WIRE_READY_COMPILE execute the exact same single production CompilerSession pipeline (zero mode switches or special flags). PatchEnvelopeEmitter.buildWireReadyEnvelope constructs both BlockPatchEnvelope and SerializedEnvelope ({ json, utf8Bytes }) from the single-pass field JSON fragments. WIRE_READY_COMPILE additionally accesses every delta.serializedEnvelope.json and verifies Buffer.byteLength(json, "utf8") === utf8Bytes inside the timed loop (materializing the contiguous wire JSON string inside the timer with zero second JSON.stringify).',
  wireReadyCompileFiveRounds: {
    scope: wireReadyFiveRounds.scope,
    consecutiveIndependentProcesses: wireReadyFiveRounds.consecutiveIndependentProcesses,
    totalWarmupRuns: wireReadyFiveRounds.totalWarmupRuns,
    totalMeasuredSamples: wireReadyFiveRounds.totalMeasuredSamples,
    everyRoundP50Lt60Ms: wireReadyFiveRounds.everyRoundP50Lt60Ms,
    roundP50ListMs: wireReadyFiveRounds.roundP50ListMs,
    overall175SamplesStatsMs: wireReadyFiveRounds.overall175SamplesStatsMs,
    serializedJsonUtf8Bytes: wireReadyFiveRounds.serializedJsonUtf8Bytes,
    actualTcpLoopbackBytes: wireReadyFiveRounds.actualTcpLoopbackBytes,
    rounds: wireReadyFiveRounds.rounds,
  },
  coreCompileFiveRounds: {
    scope: coreCompileFiveRounds.scope,
    consecutiveIndependentProcesses: coreCompileFiveRounds.consecutiveIndependentProcesses,
    totalWarmupRuns: coreCompileFiveRounds.totalWarmupRuns,
    totalMeasuredSamples: coreCompileFiveRounds.totalMeasuredSamples,
    everyRoundP50Lt60Ms: coreCompileFiveRounds.everyRoundP50Lt60Ms,
    roundP50ListMs: coreCompileFiveRounds.roundP50ListMs,
    overall175SamplesStatsMs: coreCompileFiveRounds.overall175SamplesStatsMs,
    serializedJsonUtf8Bytes: coreCompileFiveRounds.serializedJsonUtf8Bytes,
    actualTcpLoopbackBytes: coreCompileFiveRounds.actualTcpLoopbackBytes,
    rounds: coreCompileFiveRounds.rounds,
  },
  allPassed:
    wireReadyFiveRounds.everyRoundP50Lt60Ms &&
    coreCompileFiveRounds.everyRoundP50Lt60Ms &&
    primaryCheck.usableAsPass,
};

const fiveRoundsOutPath = path.join(RESULTS_DIR, 'performance-r4-five-rounds-report.json');
fs.writeFileSync(fiveRoundsOutPath, JSON.stringify(combinedReport, null, 2) + '\n', 'utf8');

console.log(
  JSON.stringify(
    {
      outPath: fiveRoundsOutPath,
      headSha: combinedReport.headSha,
      compilerSourceSha256: combinedReport.compilerSourceSha256,
      benchmarkSourceSha256: combinedReport.benchmarkSourceSha256,
      wireReadyRoundP50sMs: wireReadyFiveRounds.roundP50ListMs,
      wireReadyOverall175P50Ms: wireReadyFiveRounds.overall175SamplesStatsMs.p50,
      wireReadyOverall175P95Ms: wireReadyFiveRounds.overall175SamplesStatsMs.p95,
      wireReadyCountGe60Ms: wireReadyFiveRounds.overall175SamplesStatsMs.countGe60Ms,
      coreCompileRoundP50sMs: coreCompileFiveRounds.roundP50ListMs,
      coreCompileOverall175P50Ms: coreCompileFiveRounds.overall175SamplesStatsMs.p50,
      serializedJsonUtf8Bytes: wireReadyFiveRounds.serializedJsonUtf8Bytes,
      actualTcpSocketBytesRead:
        wireReadyFiveRounds.actualTcpLoopbackBytes?.clientTcpSocketBytesRead ?? null,
      allPassed: combinedReport.allPassed,
    },
    null,
    2,
  ),
);
