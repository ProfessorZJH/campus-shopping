import { describe, expect, it } from 'vitest';
import { computeConfusionMatrix, evaluateSource, runSelfCheck } from '../evaluation/evaluator.ts';
import { HOLDOUT_NEGATIVE_FIXTURES } from '../evaluation/holdoutNegativeFixtures.ts';
import { HOLDOUT_POSITIVE_FIXTURES } from '../evaluation/holdoutPositiveFixtures.ts';
import {
  EXTRA_NEGATIVE_FIXTURES_40,
  FULL_NEGATIVE_FIXTURES_40_PLUS,
  FULL_POSITIVE_FIXTURES_20,
  OPEN_ENDED_REVIEW_FIXTURES,
} from '../evaluation/semanticMatrixFixtures.ts';

describe('Phase 00.2 Semantic Evaluator Credibility & Anti-False-Positive Regressions', () => {
  describe('Reviewer Counterexamples #1 (T18) & #2 (T20) Strict Rejection', () => {
    it('rejects T18 exact reviewer counterexample (working sliders + fixed P3 Metric)', async () => {
      const fx = EXTRA_NEGATIVE_FIXTURES_40.find((f) => f.id === 'NEG_REV_T18_FIXED_P3_SLA')!;
      const res = await evaluateSource('T18', fx.source, { providerStatus: 'notApplicable' });
      expect(res.metrics.fullTaskSucceeded).toBe(false);
      expect(res.metrics.semanticCorrectnessSucceeded).toBe(false);
      expect(res.outcome).toBe('finalFailed');
      expect(res.failureCategory).toBe('STATIC_OR_UNCHANGED_OUTPUT');
    });

    it('rejects T20 exact reviewer counterexample (6 click buttons + click counter + fixed zero score text)', async () => {
      const fx = EXTRA_NEGATIVE_FIXTURES_40.find((f) => f.id === 'NEG_REV_T20_6BTN_CLICK_COUNTER')!;
      const res = await evaluateSource('T20', fx.source, { providerStatus: 'notApplicable' });
      expect(res.metrics.fullTaskSucceeded).toBe(false);
      expect(res.metrics.semanticCorrectnessSucceeded).toBe(false);
      expect(res.outcome).toBe('finalFailed');
    });

    it('rejects T20 fixed score, always-full-score, click-count-as-score, and repeat-click double-scoring', async () => {
      const targetIds = [
        'NEG_T20_FIXED_SCORE',
        'NEG_T20_ALWAYS_FULL_SCORE',
        'NEG_T20_CLICK_COUNT_AS_SCORE',
        'NEG_T20_REPEAT_CLICK_DOUBLE_SCORE',
      ];
      for (const id of targetIds) {
        const fx = EXTRA_NEGATIVE_FIXTURES_40.find((f) => f.id === id)!;
        const res = await evaluateSource('T20', fx.source, { providerStatus: 'notApplicable' });
        expect(res.metrics.fullTaskSucceeded, `${id} should be rejected`).toBe(false);
        expect(res.outcome).toBe('finalFailed');
      }
    });

    it('flags open-ended custom T20 quiz as needsReview (notMeasured, NEVER fullTaskSucceeded)', async () => {
      const fx = OPEN_ENDED_REVIEW_FIXTURES[0];
      const res = await evaluateSource(fx.taskId, fx.source, { providerStatus: 'notApplicable' });
      expect(res.metrics.fullTaskSucceeded).toBe(false);
      expect(res.metrics.semanticCorrectnessSucceeded).toBe(false);
      expect(res.semanticStatus).toBe('needsReview');
      expect(res.outcome).toBe('notMeasured');
      expect(res.failureCategory).toBe('NEEDS_HUMAN_REVIEW');
    });
  });

  describe('Full 20-Task Semantic Matrix (20 Positives + 51 Negatives + Denominator Integrity)', () => {
    it('covers all 20 tasks with >=1 positive and >=2 negatives each', () => {
      expect(FULL_POSITIVE_FIXTURES_20.length).toBeGreaterThanOrEqual(20);
      expect(FULL_NEGATIVE_FIXTURES_40_PLUS.length).toBeGreaterThanOrEqual(40);
      for (let i = 1; i <= 20; i++) {
        const tid = `T${String(i).padStart(2, '0')}`;
        const posCount = FULL_POSITIVE_FIXTURES_20.filter((f) => f.taskId === tid).length;
        const negCount = FULL_NEGATIVE_FIXTURES_40_PLUS.filter((f) => f.taskId === tid).length;
        expect(posCount, `${tid} missing positive fixture`).toBeGreaterThanOrEqual(1);
        expect(negCount, `${tid} needs >=2 negative fixtures`).toBeGreaterThanOrEqual(2);
      }
    });

    it('keeps unmeasured samples in denominators of computeConfusionMatrix()', () => {
      const m = computeConfusionMatrix({
        tp: 18,
        tn: 40,
        fp: 0,
        fn: 1,
        unmeasuredPositive: 1,
        unmeasuredNegative: 0,
        unmeasuredOpenEnded: 2,
      });
      expect(m.totalPositives).toBe(20);
      expect(m.totalNegatives).toBe(40);
      expect(m.totalSamples).toBe(62);
      // Recall = 18 / (18 + 1 + 1) = 0.90, NOT 18 / 19!
      expect(m.recall).toBe(0.9);
      expect(m.fnr).toBe(0.1);
      expect(m.fpr).toBe(0);
      expect(m.precision).toBe(1);
    });

    it('passes all 20 positives and rejects all 51 negatives in runSelfCheck() with zero FP/FN', async () => {
      const report = await runSelfCheck();
      expect(report.fullMatrix).toBeDefined();
      const fm = report.fullMatrix!;
      expect(fm.positives20.passed).toBe(20);
      expect(fm.positives20.failed).toBe(0);
      expect(fm.negatives40Plus.rejected).toBe(FULL_NEGATIVE_FIXTURES_40_PLUS.length);
      expect(fm.negatives40Plus.falsePositiveCount).toBe(0);
      expect(fm.openEndedReview.correctlyFlagged).toBe(OPEN_ENDED_REVIEW_FIXTURES.length);
      expect(fm.openEndedReview.falsePositiveCount).toBe(0);
      expect(fm.confusionMatrix.fp).toBe(0);
      expect(fm.confusionMatrix.fn).toBe(0);
      expect(fm.confusionMatrix.unmeasuredOpenEnded).toBe(1);
      expect(fm.confusionMatrix.precision).toBe(1);
      expect(fm.confusionMatrix.recall).toBe(1);
      expect(fm.confusionMatrix.fpr).toBe(0);
      expect(fm.confusionMatrix.fnr).toBe(0);
      expect(report.allControlsPassed).toBe(true);
    }, 30_000);
  });

  describe('Independent Blind Holdout Suite (13 Alternative-Layout Positives + 20 Adversarial Negatives)', () => {
    for (const fx of HOLDOUT_POSITIVE_FIXTURES) {
      it(`accepts blind holdout alt-layout positive ${fx.id} (${fx.taskId})`, async () => {
        const res = await evaluateSource(fx.taskId, fx.source, { providerStatus: 'notApplicable' });
        expect(res.metrics.fullTaskSucceeded, `${fx.id} failed: ${res.details.join(' | ')}`).toBe(true);
      });
    }

    for (const fx of HOLDOUT_NEGATIVE_FIXTURES) {
      it(`rejects blind holdout adversarial negative ${fx.id} (${fx.taskId}: ${fx.attackVector})`, async () => {
        const res = await evaluateSource(fx.taskId, fx.source, { providerStatus: 'notApplicable' });
        expect(res.metrics.fullTaskSucceeded, `${fx.id} was a FALSE POSITIVE!`).toBe(false);
        expect(res.outcome).toBe('finalFailed');
      });
    }
  });
});
