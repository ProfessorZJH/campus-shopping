import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Compiled test runs from packages/intelligent-ui-compiler/dist/tests/
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const R5_TEST_SCRIPT = path.join(
  REPO_ROOT,
  'scripts',
  'intelligent-ui-reconstruction',
  'phase-02',
  'src',
  'run_r5_runner_and_validator_tests.mjs',
);

describe('Phase 02 R5 Five-Round Runner Resilience & Validator Benchmark Decoupling', () => {
  it('R5-01: five-round gate runner collects all 10 subprocesses, preserves failed/crashed round reports, aggregates 175 samples, and exits non-zero on Round 1 / Round 3 / Round 5 failures and subprocess crashes', async () => {
    const mod = (await import(pathToFileURL(R5_TEST_SCRIPT).href)) as {
      runRunnerFailureInjectionTests: () => {
        allPassed: boolean;
        totalScenarios: number;
        passedScenarios: number;
        scenarios: Array<{
          id: string;
          runnerExitCode: number;
          subprocessesSpawned: number;
          retriesExecuted: number;
          wireSamplesAggregated: number;
          coreSamplesAggregated: number;
        }>;
      };
    };
    const report = mod.runRunnerFailureInjectionTests();
    assert.equal(report.allPassed, true);
    assert.equal(report.totalScenarios, 5);
    assert.equal(report.passedScenarios, 5);
    for (const sc of report.scenarios) {
      assert.equal(sc.subprocessesSpawned, 10, `${sc.id} must execute all 10 subprocesses`);
      assert.equal(sc.retriesExecuted, 0, `${sc.id} must perform 0 retries`);
    }
  });

  it('R5-02: report validator 29-case functional suite runs with 0 live benchmarks (even when host P50=100ms) while synthetic fixtures are strictly rejected as official performance evidence', async () => {
    const mod = (await import(pathToFileURL(R5_TEST_SCRIPT).href)) as {
      runValidatorIsolationAndFixtureGuardTests: () => Promise<{
        allPassed: boolean;
        validatorSuiteUnderSimulated100MsHost: {
          liveBenchmarkProcessesSpawned: number;
          totalCases: number;
          passedCases: number;
          cliExitCode: number;
        };
        syntheticFixtureAntiMisuseProofs: {
          directValidatorUsableAsPass: boolean;
          officialCheckReportCliExitCode: number;
          fiveRoundOfficialRunnerExitCodeOnFixture: number;
        };
      }>;
    };
    const report = await mod.runValidatorIsolationAndFixtureGuardTests();
    assert.equal(report.allPassed, true);
    assert.equal(report.validatorSuiteUnderSimulated100MsHost.liveBenchmarkProcessesSpawned, 0);
    assert.equal(report.validatorSuiteUnderSimulated100MsHost.totalCases, 29);
    assert.equal(report.validatorSuiteUnderSimulated100MsHost.passedCases, 29);
    assert.equal(report.validatorSuiteUnderSimulated100MsHost.cliExitCode, 0);
    assert.equal(report.syntheticFixtureAntiMisuseProofs.directValidatorUsableAsPass, false);
    assert.equal(report.syntheticFixtureAntiMisuseProofs.officialCheckReportCliExitCode, 1);
    assert.equal(
      report.syntheticFixtureAntiMisuseProofs.fiveRoundOfficialRunnerExitCodeOnFixture,
      1,
    );
  });
});
