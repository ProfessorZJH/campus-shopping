#!/usr/bin/env node
/**
 * Phase 02 R5 Automated Regression Suite for:
 *   1. Five-Round Runner Non-Aborting Collection & Failure/Crash Retention
 *      (`run_r4_five_round_gate.mjs` -> `results/performance-r5-runner-failure-tests.json`):
 *      - Simulated Round 1 failure (>=60ms)
 *      - Simulated Round 3 failure (>=60ms)
 *      - Simulated last round (Round 5) failure (>=60ms)
 *      - Simulated subprocess crash (exit 137 before writing report)
 *      - Control case: all 10 subprocesses pass (<60ms)
 *   2. Report Validator Functional Isolation & Synthetic Fixture Anti-Misuse Guard
 *      (`src/run_r4_review_verification.mjs` -> `results/performance-r5-validator-isolation-tests.json`):
 *      - Standalone CLI entrypoint (`--mode=validator-only`) spawns 0 live benchmarks
 *      - Completes all 29/29 negative & positive validator tests even when host benchmark P50 = 100ms
 *      - Synthetic validator fixture is unconditionally rejected by official `--check-report`,
 *        `validatePerformanceReportFreshness`, and `run_r4_five_round_gate.mjs`
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PHASE02_DIR,
  REPO_ROOT,
  validatePerformanceReportFreshness,
} from '../benchmark_phase02_gate.mjs';
import {
  buildSyntheticValidatorReportFixture,
  runValidatorNegativeTestSuite,
} from './run_r4_review_verification.mjs';

const __filename = fileURLToPath(import.meta.url);
const BENCH_GATE_PATH = path.join(PHASE02_DIR, 'benchmark_phase02_gate.mjs');
const FIVE_ROUND_RUNNER_PATH = path.join(PHASE02_DIR, 'run_r4_five_round_gate.mjs');
const R4_VERIFICATION_PATH = path.join(PHASE02_DIR, 'src', 'run_r4_review_verification.mjs');
const RESULTS_DIR = path.join(PHASE02_DIR, 'results');

function buildMockChildBenchScriptContent() {
  const benchGateImportUrl = new URL('../benchmark_phase02_gate.mjs', import.meta.url).href;
  const r4VerifyImportUrl = new URL('./run_r4_review_verification.mjs', import.meta.url).href;
  return `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { FROZEN_GATE_P50_MS } from ${JSON.stringify(benchGateImportUrl)};
import { buildSyntheticValidatorReportFixture } from ${JSON.stringify(r4VerifyImportUrl)};

let scope = 'WIRE_READY_COMPILE';
let outputPath = null;
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--scope=')) scope = arg.slice('--scope='.length);
  else if (arg.startsWith('--output=')) outputPath = arg.slice('--output='.length);
}

const statePath = process.env.R5_TEST_STATE_PATH;
const scenario = JSON.parse(process.env.R5_TEST_SCENARIO_JSON || '{}');
const state = fs.existsSync(statePath)
  ? JSON.parse(fs.readFileSync(statePath, 'utf8'))
  : { calls: [], countsByScope: {} };

const roundNum = (state.countsByScope[scope] || 0) + 1;
state.countsByScope[scope] = roundNum;
state.calls.push({ scope, round: roundNum, pid: process.pid, outputPath });
fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');

if (scenario.crashScope === scope && scenario.crashRound === roundNum) {
  process.stderr.write('Simulated fatal child crash at ' + scope + ' round ' + roundNum + '\\n');
  process.exit(137);
}

const isSlowFailure = scenario.failScope === scope && scenario.failRound === roundNum;
const baseSample = isSlowFailure
  ? Number(scenario.failP50Ms || 72.5)
  : scope === 'WIRE_READY_COMPILE'
    ? 22.0 + roundNum * 0.25
    : 19.5 + roundNum * 0.25;
const rawSamples = Array.from({ length: 35 }, (_, idx) =>
  Number((baseSample + ((idx % 5) - 2) * 0.1).toFixed(4)),
);

const rep = buildSyntheticValidatorReportFixture({ scope, rawSamples });
// Clear synthetic fixture flags ONLY inside this isolated mock child harness so
// run_r4_five_round_gate.mjs exercises real official-report validation & P50 >= 60ms failure handling!
delete rep.isSyntheticValidatorFixture;
delete rep.syntheticFixtureDisclaimer;
rep.runId = 'r5-mock-' + scope.toLowerCase() + '-r' + roundNum + '-' + process.pid;

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(rep, null, 2) + '\\n', 'utf8');
process.exit(rep.actualP50 < FROZEN_GATE_P50_MS ? 0 : 1);
`;
}

export function runRunnerFailureInjectionTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p02-r5-runner-tests-'));
  try {
    const childHarnessPath = path.join(tmpDir, 'mock_child_bench.mjs');
    fs.writeFileSync(childHarnessPath, buildMockChildBenchScriptContent(), 'utf8');

    const scenarios = [
      {
        id: 'SCENARIO_01_ROUND_1_FAILURE_GE_60MS',
        description: '模拟第 1 轮失败（WIRE_READY_COMPILE Round 1 P50 = 72.5ms >= 60ms）',
        config: { failScope: 'WIRE_READY_COMPILE', failRound: 1, failP50Ms: 72.5 },
        expectExitNonZero: true,
        expectAllPassed: false,
        expectWireSamples: 175,
        expectCoreSamples: 175,
        expectWireFailedRounds: [1],
        expectWireCrashedRounds: [],
        expectCoreFailedRounds: [],
      },
      {
        id: 'SCENARIO_02_ROUND_3_FAILURE_GE_60MS',
        description: '模拟第 3 轮失败（WIRE_READY_COMPILE Round 3 P50 = 68.25ms >= 60ms）',
        config: { failScope: 'WIRE_READY_COMPILE', failRound: 3, failP50Ms: 68.25 },
        expectExitNonZero: true,
        expectAllPassed: false,
        expectWireSamples: 175,
        expectCoreSamples: 175,
        expectWireFailedRounds: [3],
        expectWireCrashedRounds: [],
        expectCoreFailedRounds: [],
      },
      {
        id: 'SCENARIO_03_LAST_ROUND_5_FAILURE_GE_60MS',
        description: '模拟最后一轮（第 5 轮）失败（CORE_COMPILE Round 5 P50 = 65.4ms >= 60ms）',
        config: { failScope: 'CORE_COMPILE', failRound: 5, failP50Ms: 65.4 },
        expectExitNonZero: true,
        expectAllPassed: false,
        expectWireSamples: 175,
        expectCoreSamples: 175,
        expectWireFailedRounds: [],
        expectWireCrashedRounds: [],
        expectCoreFailedRounds: [5],
      },
      {
        id: 'SCENARIO_04_SUBPROCESS_CRASH_ROUND_2',
        description: '模拟子进程崩溃（WIRE_READY_COMPILE Round 2 退出码 137 未生成报告）',
        config: { crashScope: 'WIRE_READY_COMPILE', crashRound: 2 },
        expectExitNonZero: true,
        expectAllPassed: false,
        expectWireSamples: 140,
        expectCoreSamples: 175,
        expectWireFailedRounds: [],
        expectWireCrashedRounds: [2],
        expectCoreFailedRounds: [],
      },
      {
        id: 'SCENARIO_05_ALL_10_ROUNDS_PASS_CONTROL',
        description: '对照场景：两个 scope 全部 10 个独立子进程 < 60ms 通过',
        config: {},
        expectExitNonZero: false,
        expectAllPassed: true,
        expectWireSamples: 175,
        expectCoreSamples: 175,
        expectWireFailedRounds: [],
        expectWireCrashedRounds: [],
        expectCoreFailedRounds: [],
      },
    ];

    const scenarioResults = [];

    for (const sc of scenarios) {
      const scDir = path.join(tmpDir, sc.id);
      const roundsDir = path.join(scDir, 'rounds');
      const outPath = path.join(scDir, 'five_rounds_report.json');
      const statePath = path.join(scDir, 'spawn_state.json');
      fs.mkdirSync(scDir, { recursive: true });

      const run = spawnSync(
        process.execPath,
        [
          FIVE_ROUND_RUNNER_PATH,
          `--child-script=${childHarnessPath}`,
          `--rounds-dir=${roundsDir}`,
          `--output=${outPath}`,
          '--primary-output=none',
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            R5_TEST_STATE_PATH: statePath,
            R5_TEST_SCENARIO_JSON: JSON.stringify(sc.config),
          },
        },
      );

      const exitCode = run.status ?? -1;
      assert.equal(
        exitCode !== 0,
        sc.expectExitNonZero,
        `[${sc.id}] unexpected exitCode=${exitCode}: ${run.stderr || run.stdout}`,
      );
      assert.equal(fs.existsSync(outPath), true, `[${sc.id}] combined report must be persisted`);
      assert.equal(fs.existsSync(statePath), true, `[${sc.id}] child state log missing`);

      const spawnState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const combined = JSON.parse(fs.readFileSync(outPath, 'utf8'));

      // Every scenario MUST execute exactly 5 WIRE_READY + 5 CORE = 10 distinct child PIDs/calls without retry or early abort
      assert.equal(spawnState.calls.length, 10, `[${sc.id}] expected 10 child invocations`);
      assert.deepEqual(
        spawnState.calls.slice(0, 5).map((c) => `${c.scope}:${c.round}`),
        [1, 2, 3, 4, 5].map((n) => `WIRE_READY_COMPILE:${n}`),
      );
      assert.deepEqual(
        spawnState.calls.slice(5, 10).map((c) => `${c.scope}:${c.round}`),
        [1, 2, 3, 4, 5].map((n) => `CORE_COMPILE:${n}`),
      );

      assert.equal(combined.allPassed, sc.expectAllPassed, `[${sc.id}] allPassed mismatch`);
      assert.equal(
        combined.executionAccounting.actualTotalSubprocessesSpawned,
        10,
        `[${sc.id}] actualTotalSubprocessesSpawned != 10`,
      );
      assert.equal(combined.executionAccounting.totalRetriesExecuted, 0);
      assert.equal(
        combined.wireReadyCompileFiveRounds.totalMeasuredSamples,
        sc.expectWireSamples,
        `[${sc.id}] wire sample count mismatch`,
      );
      assert.equal(
        combined.coreCompileFiveRounds.totalMeasuredSamples,
        sc.expectCoreSamples,
        `[${sc.id}] core sample count mismatch`,
      );
      assert.deepEqual(
        combined.wireReadyCompileFiveRounds.failedRoundNumbers,
        sc.expectWireFailedRounds,
      );
      assert.deepEqual(
        combined.wireReadyCompileFiveRounds.crashedRoundNumbers,
        sc.expectWireCrashedRounds,
      );
      assert.deepEqual(
        combined.coreCompileFiveRounds.failedRoundNumbers,
        sc.expectCoreFailedRounds,
      );

      // Verify every single round's artifact (passing report, failed >=60ms report, or crash report) exists on disk
      const preservedFiles = [];
      for (const scopeRes of [
        combined.wireReadyCompileFiveRounds,
        combined.coreCompileFiveRounds,
      ]) {
        assert.equal(scopeRes.rounds.length, 5);
        for (const r of scopeRes.rounds) {
          assert.equal(
            fs.existsSync(r.preservedReportPath),
            true,
            `[${sc.id}] missing preserved file for ${scopeRes.scope} round ${r.round}: ${r.preservedReportPath}`,
          );
          preservedFiles.push(path.basename(r.preservedReportPath));
        }
      }

      scenarioResults.push({
        id: sc.id,
        description: sc.description,
        runnerExitCode: exitCode,
        allPassed: combined.allPassed,
        subprocessesSpawned: spawnState.calls.length,
        retriesExecuted: combined.executionAccounting.totalRetriesExecuted,
        wireSamplesAggregated: combined.wireReadyCompileFiveRounds.totalMeasuredSamples,
        coreSamplesAggregated: combined.coreCompileFiveRounds.totalMeasuredSamples,
        wireRoundStatuses: combined.wireReadyCompileFiveRounds.rounds.map((r) => ({
          round: r.round,
          status: r.status,
          p50Ms: r.p50Ms,
          exitCode: r.exitCode,
        })),
        coreRoundStatuses: combined.coreCompileFiveRounds.rounds.map((r) => ({
          round: r.round,
          status: r.status,
          p50Ms: r.p50Ms,
          exitCode: r.exitCode,
        })),
        preservedRoundArtifactsCount: preservedFiles.length,
        preservedRoundArtifactNames: preservedFiles,
        testPassed: true,
      });
    }

    return {
      generatedAt: new Date().toISOString(),
      reportKind: 'Phase02_R5_Five_Round_Runner_Failure_And_Crash_Retention_Test_Report',
      nodeVersion: process.version,
      v8Version: process.versions.v8,
      osPlatform: process.platform,
      totalScenarios: scenarioResults.length,
      passedScenarios: scenarioResults.filter((s) => s.testPassed).length,
      allPassed: scenarioResults.every((s) => s.testPassed),
      scenarios: scenarioResults,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function runValidatorIsolationAndFixtureGuardTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p02-r5-validator-iso-'));
  try {
    // 1. Simulate a machine where live benchmark P50 = 100.0ms (fails official gate with exit 1)
    const slow100MsSamples = Array.from({ length: 35 }, (_, i) =>
      Number((99.8 + (i % 5) * 0.1).toFixed(4)),
    );
    const simulatedSlowHostReport = buildSyntheticValidatorReportFixture({
      scope: 'WIRE_READY_COMPILE',
      rawSamples: slow100MsSamples,
    });
    delete simulatedSlowHostReport.isSyntheticValidatorFixture;
    delete simulatedSlowHostReport.syntheticFixtureDisclaimer;
    simulatedSlowHostReport.runId = 'simulated-slow-host-100ms-report';

    const slowVerdict = validatePerformanceReportFreshness(simulatedSlowHostReport);
    assert.equal(slowVerdict.usableAsPass, false);
    assert.equal(slowVerdict.recomputedQuantiles?.p50, 100.0);

    // 2. Run the standalone validator CLI entrypoint (`--mode=validator-only`) under simulated slow-host env
    const isolatedOutPath = path.join(tmpDir, 'isolated_validator_29_cases.json');
    const standaloneCli = spawnSync(
      process.execPath,
      [
        R4_VERIFICATION_PATH,
        '--mode=validator-only',
        `--output=${isolatedOutPath}`,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          SIMULATED_HOST_BENCHMARK_P50_MS: '100',
        },
      },
    );
    assert.equal(
      standaloneCli.status,
      0,
      `Standalone --mode=validator-only failed: ${standaloneCli.stderr || standaloneCli.stdout}`,
    );
    const standaloneSummary = JSON.parse(standaloneCli.stdout);
    const persistedValidatorSuite = JSON.parse(fs.readFileSync(isolatedOutPath, 'utf8'));

    assert.equal(standaloneSummary.mode, 'validator-only');
    assert.equal(standaloneSummary.allPassed, true);
    assert.equal(standaloneSummary.liveBenchmarkProcessesSpawned, 0);
    assert.equal(persistedValidatorSuite.totalCases, 29);
    assert.equal(persistedValidatorSuite.passedCases, 29);
    assert.equal(persistedValidatorSuite.decoupledFromLiveBenchmark, true);

    // 3. Programmatic call verification
    const directSuite = await runValidatorNegativeTestSuite();
    assert.equal(directSuite.allPassed, true);
    assert.equal(directSuite.totalCases, 29);
    assert.equal(directSuite.passedCases, 29);
    assert.equal(directSuite.liveBenchmarkProcessesSpawned, 0);

    // 4. Prove synthetic validator fixture CANNOT pass official performance gates
    const rawSyntheticFixture = buildSyntheticValidatorReportFixture({
      scope: 'WIRE_READY_COMPILE',
    });
    const rawFixturePath = path.join(tmpDir, 'synthetic_fixture_attempt_as_evidence.json');
    fs.writeFileSync(rawFixturePath, JSON.stringify(rawSyntheticFixture, null, 2) + '\n', 'utf8');

    const directOfficialCheck = validatePerformanceReportFreshness(rawSyntheticFixture);
    assert.equal(directOfficialCheck.usableAsPass, false);
    assert.equal(
      directOfficialCheck.reasons.includes(
        'SYNTHETIC_VALIDATOR_FIXTURE_FORBIDDEN_AS_OFFICIAL_EVIDENCE',
      ),
      true,
    );

    const cliOfficialCheck = spawnSync(
      process.execPath,
      [BENCH_GATE_PATH, `--check-report=${rawFixturePath}`],
      { encoding: 'utf8' },
    );
    assert.equal(cliOfficialCheck.status, 1);

    // Also prove feeding a synthetic fixture from a child script into run_r4_five_round_gate.mjs is rejected!
    const fixtureEmitterChildPath = path.join(tmpDir, 'fixture_emitter_child.mjs');
    const r4VerifyImportUrl = new URL('./run_r4_review_verification.mjs', import.meta.url).href;
    fs.writeFileSync(
      fixtureEmitterChildPath,
      `import fs from 'node:fs';
import { buildSyntheticValidatorReportFixture } from ${JSON.stringify(r4VerifyImportUrl)};
let scope = 'WIRE_READY_COMPILE';
let out = null;
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--scope=')) scope = a.slice(8);
  if (a.startsWith('--output=')) out = a.slice(9);
}
const fx = buildSyntheticValidatorReportFixture({ scope });
fs.writeFileSync(out, JSON.stringify(fx, null, 2));
process.exit(0);
`,
      'utf8',
    );
    const fiveRoundFixtureRejectRun = spawnSync(
      process.execPath,
      [
        FIVE_ROUND_RUNNER_PATH,
        `--child-script=${fixtureEmitterChildPath}`,
        `--rounds-dir=${path.join(tmpDir, 'fx-rounds')}`,
        `--output=${path.join(tmpDir, 'fx-five-rounds.json')}`,
        '--primary-output=none',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(
      fiveRoundFixtureRejectRun.status,
      1,
      'Five-round official runner must reject synthetic validator fixtures!',
    );

    return {
      generatedAt: new Date().toISOString(),
      reportKind: 'Phase02_R5_Validator_Benchmark_Decoupling_And_Fixture_Guard_Test_Report',
      nodeVersion: process.version,
      v8Version: process.versions.v8,
      osPlatform: process.platform,
      allPassed: true,
      standaloneEntrypointCommand:
        'node scripts/intelligent-ui-reconstruction/phase-02/src/run_r4_review_verification.mjs --mode=validator-only',
      simulatedSlowHostBenchmarkP50Ms: slowVerdict.recomputedQuantiles?.p50,
      simulatedSlowHostOfficialGateRejected: slowVerdict.usableAsPass === false,
      validatorSuiteUnderSimulated100MsHost: {
        liveBenchmarkProcessesSpawned: standaloneSummary.liveBenchmarkProcessesSpawned,
        totalCases: persistedValidatorSuite.totalCases,
        passedCases: persistedValidatorSuite.passedCases,
        cliExitCode: standaloneCli.status,
      },
      syntheticFixtureAntiMisuseProofs: {
        directValidatorUsableAsPass: directOfficialCheck.usableAsPass,
        directValidatorRejectionReasons: directOfficialCheck.reasons,
        officialCheckReportCliExitCode: cliOfficialCheck.status,
        fiveRoundOfficialRunnerExitCodeOnFixture: fiveRoundFixtureRejectRun.status,
      },
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function runR5RunnerAndValidatorVerification(options = {}) {
  const persistToResults = options.persistToResults !== false;
  const runnerReport = runRunnerFailureInjectionTests();
  const validatorReport = await runValidatorIsolationAndFixtureGuardTests();

  if (persistToResults) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(RESULTS_DIR, 'performance-r5-runner-failure-tests.json'),
      JSON.stringify(runnerReport, null, 2) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(RESULTS_DIR, 'performance-r5-validator-isolation-tests.json'),
      JSON.stringify(validatorReport, null, 2) + '\n',
      'utf8',
    );
  }

  return {
    allPassed: runnerReport.allPassed && validatorReport.allPassed,
    runnerScenariosPassed: `${runnerReport.passedScenarios}/${runnerReport.totalScenarios}`,
    validatorCasesPassedUnder100MsHost: `${validatorReport.validatorSuiteUnderSimulated100MsHost.passedCases}/${validatorReport.validatorSuiteUnderSimulated100MsHost.totalCases}`,
    liveBenchmarksSpawnedByValidatorSuite:
      validatorReport.validatorSuiteUnderSimulated100MsHost.liveBenchmarkProcessesSpawned,
    syntheticFixtureBlockedFromOfficialGate:
      validatorReport.syntheticFixtureAntiMisuseProofs.directValidatorUsableAsPass === false &&
      validatorReport.syntheticFixtureAntiMisuseProofs.officialCheckReportCliExitCode === 1 &&
      validatorReport.syntheticFixtureAntiMisuseProofs.fiveRoundOfficialRunnerExitCodeOnFixture ===
        1,
    repoRoot: path.relative(REPO_ROOT, PHASE02_DIR).replace(/\\/g, '/'),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const persist = !process.argv.includes('--no-persist');
  const summary = await runR5RunnerAndValidatorVerification({ persistToResults: persist });
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.allPassed ? 0 : 1);
}
