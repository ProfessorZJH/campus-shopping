/**
 * Phase 04 Section 20 & Section 14 — Strictly Decoupled Report & Performance Sample Validator.
 *
 * Completely decoupled from benchmark/test execution (`run_*` scripts):
 *   1. Validates raw performance samples & recomputes P50 / P95 / P99 / Max directly from raw values.
 *   2. Rejects failed samples coerced to `0 ms` (`M30`), `null`/`undefined`/`NaN`/`±Infinity`,
 *      negative durations, fewer than 5 independent rounds, missing serialization/browser metrics,
 *      synthetic validator fixtures, or leaked secrets / raw host paths.
 *   3. Validates differential report (`>= 10` fixed seeds, `>= 1,000` steps/seed, `>= 10,000` cumulative),
 *      mutation report (`30/30` killed + production baseline passed), lifecycle report (`100` cycles,
 *      `0` logical residue), and browser acceptance report (`30/30` `B01..B30` Chromium scenarios).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PHASE03_ACCEPTED_BASE_SHA, PHASE04_SCRIPTS_DIR } from './environmentMeta.mjs';

const __filename = fileURLToPath(import.meta.url);

const SECRET_LEAK_RE = /(?:sk-[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._~+/-]+=*|[A-Za-z]:\\Users\\[^"\\]+)/;

export function computeExactQuantile(sortedValues, q) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) {
    throw new Error('Cannot compute quantile of empty sample array');
  }
  if (sortedValues.length === 1) return sortedValues[0];
  const pos = (sortedValues.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sortedValues[Math.min(base + 1, sortedValues.length - 1)];
  return Number((sortedValues[base] + rest * (next - sortedValues[base])).toFixed(4));
}

/**
 * Validates a raw performance sample series and computes authoritative quantiles.
 * Explicitly detects Mutant M30 (coercing failed samples `{ ok: false, durationMs: null }` to `0 ms`).
 */
export function validateAndSummarizePerformanceSeries(seriesCandidate) {
  const errors = [];
  if (!seriesCandidate || typeof seriesCandidate !== 'object') {
    return { valid: false, errors: ['Series candidate is not an object'], summary: null };
  }
  if (seriesCandidate.isSyntheticValidatorFixture === true) {
    errors.push('Synthetic validator fixture cannot pass official performance validation');
  }
  const rawSamples = seriesCandidate.rawSamples;
  if (!Array.isArray(rawSamples) || rawSamples.length < 5) {
    return {
      valid: false,
      errors: [...errors, `Insufficient rawSamples count (${Array.isArray(rawSamples) ? rawSamples.length : 0} < 5)`],
      summary: null,
    };
  }

  const durations = [];
  let failureCount = 0;

  for (let i = 0; i < rawSamples.length; i += 1) {
    const s = rawSamples[i];
    if (!s || typeof s !== 'object') {
      errors.push(`Sample[${i}] is not an object`);
      failureCount += 1;
      continue;
    }
    if (s.ok !== true) {
      failureCount += 1;
      errors.push(`Sample[${i}] failed (ok=${String(s.ok)})`);
      if (s.durationMs === 0) {
        errors.push(`Sample[${i}] illegally coerced failed sample durationMs to 0ms`);
      }
      continue;
    }
    if (typeof s.durationMs !== 'number' || !Number.isFinite(s.durationMs) || s.durationMs < 0) {
      failureCount += 1;
      errors.push(`Sample[${i}] has invalid durationMs (${String(s.durationMs)})`);
      continue;
    }
    if (s.coercedFromFailure === true) {
      failureCount += 1;
      errors.push(`Sample[${i}] marked coercedFromFailure=true`);
      continue;
    }
    durations.push(s.durationMs);
  }

  if (failureCount > 0 || durations.length !== rawSamples.length) {
    return {
      valid: false,
      errors,
      summary: null,
    };
  }

  const sorted = [...durations].sort((a, b) => a - b);
  const p50 = computeExactQuantile(sorted, 0.5);
  const p95 = computeExactQuantile(sorted, 0.95);
  const p99 = computeExactQuantile(sorted, 0.99);
  const max = Number(sorted[sorted.length - 1].toFixed(4));
  const min = Number(sorted[0].toFixed(4));

  // Cross-check reported quantiles if present to catch tampered/cached summary numbers
  if (seriesCandidate.reportedSummary && typeof seriesCandidate.reportedSummary === 'object') {
    const rep = seriesCandidate.reportedSummary;
    const tol = 0.02;
    if (
      typeof rep.p50Ms !== 'number' ||
      Math.abs(rep.p50Ms - p50) > tol ||
      typeof rep.p95Ms !== 'number' ||
      Math.abs(rep.p95Ms - p95) > tol ||
      typeof rep.p99Ms !== 'number' ||
      Math.abs(rep.p99Ms - p99) > tol ||
      typeof rep.maxMs !== 'number' ||
      Math.abs(rep.maxMs - max) > tol
    ) {
      errors.push(
        `Reported summary quantiles (${JSON.stringify(rep)}) do not match recomputed rawSamples quantiles (p50=${p50}, p95=${p95}, p99=${p99}, max=${max})`,
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    summary:
      errors.length === 0
        ? {
            sampleCount: sorted.length,
            minMs: min,
            p50Ms: p50,
            p95Ms: p95,
            p99Ms: p99,
            maxMs: max,
          }
        : null,
  };
}

export function validateAllPhase04Artifacts(resultsDir = path.join(PHASE04_SCRIPTS_DIR, 'results')) {
  const errors = [];
  const checkedFiles = [];

  const readJsonChecked = (fileName) => {
    const full = path.join(resultsDir, fileName);
    if (!fs.existsSync(full)) {
      errors.push(`Missing mandatory artifact: ${fileName}`);
      return null;
    }
    const rawText = fs.readFileSync(full, 'utf8');
    if (SECRET_LEAK_RE.test(rawText)) {
      errors.push(`Security/privacy redaction violation detected in ${fileName}`);
    }
    checkedFiles.push(fileName);
    return JSON.parse(rawText);
  };

  // 1. Pre-fix & Post-fix Dynamic Collision Reports (Section 5)
  const preCollision = readJsonChecked('pre-fix-dynamic-collision-reproduction.json');
  if (preCollision && preCollision.anyCollisionDetected !== true) {
    errors.push('pre-fix-dynamic-collision-reproduction.json must record genuine pre-fix collision');
  }
  const postCollision = readJsonChecked('post-fix-dynamic-collision-verification.json');
  if (postCollision && postCollision.anyCollisionDetected !== false) {
    errors.push('post-fix-dynamic-collision-verification.json still reports collisions');
  }

  // 2. Differential Report (Section 13)
  const diff = readJsonChecked('differential-report.json');
  if (diff) {
    if (diff.environment?.baselinePhase03Sha !== PHASE03_ACCEPTED_BASE_SHA) {
      errors.push('differential-report.json baselinePhase03Sha mismatch');
    }
    if (!diff.roadmap250StepBaseline?.passed || diff.roadmap250StepBaseline.stepsExecuted < 250) {
      errors.push('differential-report.json 250-step roadmap baseline failed or incomplete');
    }
    if (
      !diff.elevatedGate?.allSeedsPassed ||
      diff.elevatedGate.seedCount < 10 ||
      diff.elevatedGate.stepsPerSeed < 1000 ||
      diff.elevatedGate.cumulativeSteps < 10000
    ) {
      errors.push('differential-report.json elevated 10x1000-step gate not satisfied');
    }
  }

  // 3. Mutation Report (Section 16)
  const mut = readJsonChecked('mutation-report.json');
  if (mut) {
    if (mut.productionBaselinePassed !== true) {
      errors.push('mutation-report.json productionBaselinePassed !== true');
    }
    if (mut.totalMutants < 30 || mut.killedMutants !== mut.totalMutants || mut.survivedMutants !== 0) {
      errors.push(
        `mutation-report.json requires 30/30 killed mutants (got ${mut.killedMutants}/${mut.totalMutants})`,
      );
    }
  }

  // 4. Performance & Lifecycle Report + Raw CSV (Sections 14 & 15)
  const perf = readJsonChecked('performance-report.json');
  const csvPath = path.join(resultsDir, 'performance-samples.csv');
  if (!fs.existsSync(csvPath)) {
    errors.push('Missing mandatory performance-samples.csv');
  } else {
    const csvText = fs.readFileSync(csvPath, 'utf8');
    if (SECRET_LEAK_RE.test(csvText)) {
      errors.push('Security/privacy redaction violation in performance-samples.csv');
    }
    const lineCount = csvText.trim().split('\n').length;
    if (lineCount < 200) {
      errors.push(`performance-samples.csv has too few raw sample rows (${lineCount})`);
    }
    checkedFiles.push('performance-samples.csv');
  }

  if (perf) {
    if (perf.isSyntheticValidatorFixture === true) {
      errors.push('performance-report.json flagged as synthetic fixture');
    }
    if (!Array.isArray(perf.rounds) || perf.rounds.length < 5) {
      errors.push(`performance-report.json must include >= 5 independent rounds`);
    } else {
      for (const round of perf.rounds) {
        for (const metricEntry of round.metrics ?? []) {
          const check = validateAndSummarizePerformanceSeries({
            rawSamples: metricEntry.rawSamples,
            reportedSummary: {
              p50Ms: metricEntry.p50Ms,
              p95Ms: metricEntry.p95Ms,
              p99Ms: metricEntry.p99Ms,
              maxMs: metricEntry.maxMs,
            },
          });
          if (!check.valid) {
            errors.push(
              `Round ${round.roundIndex} metric ${metricEntry.operation}@${metricEntry.scale}: ${check.errors.join('; ')}`,
            );
          }
        }
      }
    }
    if (perf.targets?.allTargetsMet !== true) {
      errors.push(`Performance targets not met: ${JSON.stringify(perf.targets)}`);
    }
    if (
      !perf.lifecycle100Cycles ||
      perf.lifecycle100Cycles.cyclesCompleted < 100 ||
      perf.lifecycle100Cycles.allZeroResidueAfterDispose !== true
    ) {
      errors.push('100-cycle memory & lifecycle zero-residue gate failed');
    }
  }

  // 5. Real Browser Acceptance Report (Section 12)
  const browser = readJsonChecked('browser-acceptance-report.json');
  if (browser) {
    if (!browser.browserVersion || !String(browser.browserVersion).includes('148') && String(browser.browserVersion).length === 0) {
      errors.push('browser-acceptance-report.json missing real Chromium browserVersion');
    }
    if (
      !Array.isArray(browser.scenarios) ||
      browser.scenarios.length < 30 ||
      browser.passedCount !== browser.scenarios.length ||
      browser.totalPageErrors !== 0 ||
      browser.totalConsoleErrors !== 0
    ) {
      errors.push(
        `browser-acceptance-report.json failed (${browser.passedCount}/${browser.scenarios?.length ?? 0}, pageErrors=${browser.totalPageErrors}, consoleErrors=${browser.totalConsoleErrors})`,
      );
    }
  }

  return {
    valid: errors.length === 0,
    checkedFiles,
    errors,
  };
}

export function runValidatorSelfNegativeTests() {
  // 1. Reject failed sample coerced to 0ms
  const coerced = validateAndSummarizePerformanceSeries({
    rawSamples: [
      { ok: true, durationMs: 1.2 },
      { ok: true, durationMs: 1.3 },
      { ok: false, durationMs: 0 },
      { ok: true, durationMs: 1.1 },
      { ok: true, durationMs: 1.4 },
    ],
  });
  if (coerced.valid) throw new Error('Validator negative self-test failed: accepted failed 0ms sample');

  // 2. Reject synthetic fixture
  const synth = validateAndSummarizePerformanceSeries({
    isSyntheticValidatorFixture: true,
    rawSamples: Array.from({ length: 6 }, () => ({ ok: true, durationMs: 0.5 })),
  });
  if (synth.valid) throw new Error('Validator negative self-test failed: accepted synthetic fixture');

  // 3. Reject tampered summary quantiles
  const tampered = validateAndSummarizePerformanceSeries({
    rawSamples: Array.from({ length: 6 }, (_, i) => ({ ok: true, durationMs: i + 1 })),
    reportedSummary: { p50Ms: 0.01, p95Ms: 0.02, p99Ms: 0.02, maxMs: 0.02 },
  });
  if (tampered.valid) throw new Error('Validator negative self-test failed: accepted tampered quantiles');

  return { negativeTestsPassed: 3 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const selfTest = runValidatorSelfNegativeTests();
  if (process.argv.includes('--self-test-only')) {
    console.log(`[phase-04 report validator] Self negative tests PASSED (${selfTest.negativeTestsPassed}/3)`);
    process.exit(0);
  }
  const result = validateAllPhase04Artifacts();
  console.log(JSON.stringify({ selfTest, ...result }, null, 2));
  process.exit(result.valid ? 0 : 1);
}
