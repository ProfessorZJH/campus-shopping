import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const PHASE03_SRC = path.join(
  REPO_ROOT,
  'scripts',
  'intelligent-ui-reconstruction',
  'phase-03',
  'src',
);

test('Security Boundary & Fault-Injection Behavioral Gate (Sections 10, 12, 18, 22)', async () => {
  const secMod = (await import(
    pathToFileURL(path.join(PHASE03_SRC, 'run_security_and_fault_injection.mjs')).href
  )) as {
    runSecurityAndFaultInjectionSuite: (opts?: { writeReport?: boolean }) => Promise<{
      totalCases: number;
      passedCases: number;
      failedCases: number;
      anyUnauthorizedSideEffect: boolean;
    }>;
  };
  const report = await secMod.runSecurityAndFaultInjectionSuite({ writeReport: true });
  assert.equal(report.failedCases, 0);
  assert.equal(report.anyUnauthorizedSideEffect, false);
  assert.ok(report.passedCases >= 16);
});

test('Anti-Cheat 20-Mutant Behavioral Scorer Gate (Section 23 #1-#20)', async () => {
  const mutMod = (await import(
    pathToFileURL(path.join(PHASE03_SRC, 'run_mutation_suite.mjs')).href
  )) as {
    runMutationAntiCheatSuite: (opts?: { writeReport?: boolean }) => Promise<{
      productionBaselinePassed: boolean;
      totalMutants: number;
      killedMutants: number;
      survivedMutants: number;
      mutationScorePercent: number;
    }>;
  };
  const report = await mutMod.runMutationAntiCheatSuite({ writeReport: true });
  assert.equal(report.productionBaselinePassed, true);
  assert.equal(report.totalMutants, 20);
  assert.equal(report.killedMutants, 20);
  assert.equal(report.survivedMutants, 0);
  assert.equal(report.mutationScorePercent, 100);
});

test('Anti-Cheat R1 15-Mutant Behavioral & Rollback Validator Scorer Gate (R1 Section 8 #01-#15)', async () => {
  const r1MutMod = (await import(
    pathToFileURL(path.join(PHASE03_SRC, 'run_r1_mutation_suite.mjs')).href
  )) as {
    runR1MutationAntiCheatSuite: (opts?: { writeReport?: boolean }) => Promise<{
      productionRuntimeBaselinePassed: boolean;
      productionValidatorBaselinePassed: boolean;
      totalMutants: number;
      killedMutants: number;
      survivedMutants: number;
      mutationScorePercent: number;
    }>;
  };
  const report = await r1MutMod.runR1MutationAntiCheatSuite({ writeReport: true });
  assert.equal(report.productionRuntimeBaselinePassed, true);
  assert.equal(report.productionValidatorBaselinePassed, true);
  assert.equal(report.totalMutants, 15);
  assert.equal(report.killedMutants, 15);
  assert.equal(report.survivedMutants, 0);
  assert.equal(report.mutationScorePercent, 100);
});

test('Anti-Cheat R2 15-Mutant Captured-Param & Behavioral Recovery Scorer Gate (R2 Section 8 #01-#15)', async () => {
  const r2MutMod = (await import(
    pathToFileURL(path.join(PHASE03_SRC, 'run_r2_mutation_suite.mjs')).href
  )) as {
    runR2MutationAntiCheatSuite: (opts?: { writeReport?: boolean }) => Promise<{
      productionRuntimeBaselinePassed: boolean;
      productionVerifierBaselinePassed: boolean;
      totalMutants: number;
      killedMutants: number;
      survivedMutants: number;
      mutationScorePercent: number;
    }>;
  };
  const report = await r2MutMod.runR2MutationAntiCheatSuite({ writeReport: true });
  assert.equal(report.productionRuntimeBaselinePassed, true);
  assert.equal(report.productionVerifierBaselinePassed, true);
  assert.equal(report.totalMutants, 15);
  assert.equal(report.killedMutants, 15);
  assert.equal(report.survivedMutants, 0);
  assert.equal(report.mutationScorePercent, 100);
});
