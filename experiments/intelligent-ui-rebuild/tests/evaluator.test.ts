import { describe, expect, it } from 'vitest';
import {
  auditProcessEnv,
  buildSanitizedChildEnv,
  evaluateInIsolatedChild,
  evaluateSource,
  runSelfCheck,
} from '../evaluation/evaluator.ts';
import { handleWorkerRequest } from '../evaluation/isolatedEvalWorker.ts';
import { NEGATIVE_FIXTURES, POSITIVE_FIXTURES } from '../evaluation/negativeFixtures.ts';
import { TASK_CONTRACTS_20, getTaskContract } from '../evaluation/taskContracts20.ts';
import type { FailureCategory, LayeredEvalMetrics } from '../evaluation/types.ts';

describe('GenUI Phase 00.1 Rebuilt Evaluator Harness', () => {
  it('defines all 20 executable task contracts (T01..T20) with prompts and requiredControls', () => {
    expect(TASK_CONTRACTS_20).toHaveLength(20);
    for (let i = 1; i <= 20; i++) {
      const id = `T${String(i).padStart(2, '0')}`;
      const contract = getTaskContract(id);
      expect(contract, `Missing contract ${id}`).toBeDefined();
      expect(contract!.prompt.length).toBeGreaterThan(10);
      expect(contract!.requiredControls.length).toBeGreaterThan(0);
      expect(typeof contract!.executeAndVerify).toBe('function');
    }
  });

  describe('10 Deterministic Negative Controls (Zero False Positives)', () => {
    it('contains all 10 required negative control fixtures', () => {
      expect(NEGATIVE_FIXTURES).toHaveLength(10);
      const expectedCategories: FailureCategory[] = [
        'EMPTY_RESPONSE',
        'PLAIN_TEXT_ONLY',
        'NO_CALLBACK_OR_STATIC',
        'NO_CALLBACK_OR_STATIC',
        'STATE_UNCHANGED_ON_INTERACTION',
        'WRONG_FORMULA',
        'WRONG_CONDITIONAL_LOGIC',
        'IGNORED_USER_CONSTRAINT',
        'UNRELATED_APP',
        'PARTIAL_COMPILE_ERROR_ALERT',
      ];
      expect(NEGATIVE_FIXTURES.map((f) => f.expectedFailureCategory)).toEqual(expectedCategories);
    });

    for (const fixture of NEGATIVE_FIXTURES) {
      it(`rejects ${fixture.id} with failureCategory=${fixture.expectedFailureCategory}`, async () => {
        const res = await evaluateSource(fixture.taskId, fixture.source, {
          providerStatus: 'notApplicable',
        });

        expect(res.metrics.fullTaskSucceeded).toBe(false);
        expect(res.outcome).toBe('finalFailed');
        expect(res.failureCategory).toBe(fixture.expectedFailureCategory);
      });
    }

    it('accurately differentiates layer pass/fail boundaries across negative controls', async () => {
      // NEG_04: Buttons present, NO onClick -> Layer 6 true, Layer 7 false
      const neg04 = NEGATIVE_FIXTURES.find((f) => f.id === 'NEG_04_BUTTONS_NO_CALLBACKS')!;
      const r04 = await evaluateSource(neg04.taskId, neg04.source);
      expect(r04.metrics.sourceFormatSucceeded).toBe(true);
      expect(r04.metrics.compilationSucceeded).toBe(true);
      expect(r04.metrics.sandboxExecutionSucceeded).toBe(true);
      expect(r04.metrics.renderTreeValid).toBe(true);
      expect(r04.metrics.requiredControlsPresent).toBe(true);
      expect(r04.metrics.interactionSucceeded).toBe(false);
      expect(r04.metrics.semanticCorrectnessSucceeded).toBe(false);
      expect(r04.metrics.fullTaskSucceeded).toBe(false);

      // NEG_05: No-op onClick -> activeEventCount > 0, Layer 6 true, Layer 7 false (STATE_UNCHANGED_ON_INTERACTION)
      const neg05 = NEGATIVE_FIXTURES.find((f) => f.id === 'NEG_05_NOOP_CALLBACKS')!;
      const r05 = await evaluateSource(neg05.taskId, neg05.source);
      expect(r05.activeEventCount).toBeGreaterThan(0);
      expect(r05.metrics.requiredControlsPresent).toBe(true);
      expect(r05.metrics.interactionSucceeded).toBe(false);
      expect(r05.stateMutationsObserved).toBe(0);
      expect(r05.failureCategory).toBe('STATE_UNCHANGED_ON_INTERACTION');

      // NEG_06: Wrong formula -> Layers 2..7 pass, Layer 8 fails
      const neg06 = NEGATIVE_FIXTURES.find((f) => f.id === 'NEG_06_WRONG_FORMULA')!;
      const r06 = await evaluateSource(neg06.taskId, neg06.source);
      expect(r06.metrics.interactionSucceeded).toBe(true);
      expect(r06.metrics.semanticCorrectnessSucceeded).toBe(false);
      expect(r06.failureCategory).toBe('WRONG_FORMULA');

      // NEG_10: Partial compile error downgraded to Alert -> compilationSucceeded=false & renderTreeValid=false
      const neg10 = NEGATIVE_FIXTURES.find((f) => f.id === 'NEG_10_PARTIAL_COMPILE_ERROR_ALERT')!;
      const r10 = await evaluateSource(neg10.taskId, neg10.source);
      expect(r10.metrics.compilationSucceeded).toBe(false);
      expect(r10.metrics.renderTreeValid).toBe(false);
      expect(r10.metrics.fullTaskSucceeded).toBe(false);
      expect(r10.failureCategory).toBe('PARTIAL_COMPILE_ERROR_ALERT');
    });
  });

  describe('Deterministic Positive Controls (Scenarios 1-6 & Unseen 8A/8B)', () => {
    for (const fixture of POSITIVE_FIXTURES) {
      it(`passes ${fixture.id} (${fixture.scenarioId} -> ${fixture.taskId}) across all applicable layers`, async () => {
        const res = await evaluateSource(fixture.taskId, fixture.source, {
          providerStatus: 'notApplicable',
        });

        expect(res.failureCategory, `Unexpected failure details: ${res.details.join(' | ')}`).toBeNull();
        expect(res.metrics.sourceFormatSucceeded).toBe(true);
        expect(res.metrics.compilationSucceeded).toBe(true);
        expect(res.metrics.sandboxExecutionSucceeded).toBe(true);
        expect(res.metrics.renderTreeValid).toBe(true);
        expect(res.metrics.requiredControlsPresent).toBe(true);
        expect(res.metrics.interactionSucceeded).toBe(true);
        expect(res.metrics.semanticCorrectnessSucceeded).toBe(true);
        expect(res.metrics.fullTaskSucceeded).toBe(true);
        expect(res.outcome).toBe('firstPassSucceeded');
        expect(res.dispatchedEvents).toBeGreaterThan(0);
        expect(res.stateMutationsObserved).toBeGreaterThan(0);
      });
    }

    it('discovers controls semantically even with zero custom IDs and English labels', async () => {
      const llmStyleCounter = `## Simple Bounded Counter

:::js
const [val, setVal] = useState(0);
:::

<Stack variant="card" gap={10}>
  <Metric label="Count" value={String(val)} />
  <Row gap={8}>
    <Button disabled={val <= 0} onClick={() => setVal(val - 1)}>Decrement</Button>
    <Button disabled={val >= 10} onClick={() => setVal(val + 1)}>Increment</Button>
    <Button disabled={val <= 0} onClick={() => setVal(0)}>Reset</Button>
  </Row>
</Stack>`;

      const res = await evaluateSource('T01', llmStyleCounter, {
        providerStatus: 'succeeded',
        attempt: 'repaired',
      });
      const m: LayeredEvalMetrics = res.metrics;
      expect(m.providerSucceeded).toBe(true);
      expect(m.fullTaskSucceeded).toBe(true);
      expect(res.outcome).toBe('repairedSucceeded');
      expect(res.failureCategory).toBeNull();
    });
  });

  describe('Additional Executable Contracts (T11, T14, T15, T19, T20)', () => {
    it('verifies T11 BMI & Water Target contract on valid vs broken formulas', async () => {
      const validBmi = `## BMI 与每日饮水估算
:::js
const [heightCm, setHeightCm] = useState(175);
const [weightKg, setWeightKg] = useState(70);
const hm = heightCm / 100;
const bmi = Math.round((weightKg / (hm * hm)) * 100) / 100;
const status = bmi < 18.5 ? "偏瘦" : bmi < 24 ? "正常" : bmi < 28 ? "超重" : "肥胖";
const waterMl = weightKg * 35;
:::
<Stack variant="card" gap={10}>
  <Slider label="身高 (cm)" min={100} max={220} step={1} value={heightCm} onChange={(v) => setHeightCm(v)} />
  <Slider label="体重 (kg)" min={30} max={150} step={1} value={weightKg} onChange={(v) => setWeightKg(v)} />
  <Metric label="BMI 指数" value={bmi.toFixed(2)} hint={status} />
  <Metric label="每日饮水目标" value={waterMl + " ml"} />
</Stack>`;

      const brokenBmi = validBmi.replace('weightKg / (hm * hm)', 'weightKg + heightCm');
      const okRes = await evaluateSource('T11', validBmi);
      expect(okRes.metrics.fullTaskSucceeded, okRes.details.join(' | ')).toBe(true);

      const badRes = await evaluateSource('T11', brokenBmi);
      expect(badRes.metrics.fullTaskSucceeded).toBe(false);
      expect(badRes.failureCategory).toBe('WRONG_FORMULA');
    });

    it('verifies T14 Bagel Recipe Scaler linear scaling contract', async () => {
      const validBagel = `## 贝果食谱缩放器
:::js
const [count, setCount] = useState(3);
const flour = Math.round((250 / 3) * count * 10) / 10;
const water = Math.round((145 / 3) * count * 10) / 10;
const salt = Math.round((5 / 3) * count * 10) / 10;
:::
<Stack variant="card" gap={10}>
  <Slider label="贝果数量" min={1} max={24} step={1} value={count} onChange={(v) => setCount(v)} />
  <Metric label="高筋面粉" value={flour + " g"} />
  <Metric label="饮用水" value={water + " g"} />
  <Metric label="食盐" value={salt + " g"} />
</Stack>`;

      const res = await evaluateSource('T14', validBagel);
      expect(res.metrics.fullTaskSucceeded, res.details.join(' | ')).toBe(true);
    });

    it('verifies T19 Quadratic Discriminant & Roots including a=0 boundary', async () => {
      const validQuad = `## 二次方程求根器
:::js
const [a, setA] = useState(1);
const [b, setB] = useState(-5);
const [c, setC] = useState(6);
const delta = b * b - 4 * a * c;
let desc = "";
if (a === 0) {
  desc = b === 0 ? "常数方程" : "退化线性方程 x = " + (-c / b).toFixed(2);
} else if (delta > 0) {
  const r1 = (-b - Math.sqrt(delta)) / (2 * a);
  const r2 = (-b + Math.sqrt(delta)) / (2 * a);
  desc = "两不等实根: x1=" + r1.toFixed(2) + ", x2=" + r2.toFixed(2);
} else if (delta === 0) {
  desc = "重根: x=" + (-b / (2 * a)).toFixed(2);
} else {
  desc = "无实根";
}
:::
<Stack variant="card" gap={10}>
  <Slider label="系数 a" min={-10} max={10} step={1} value={a} onChange={(v) => setA(v)} />
  <Slider label="系数 b" min={-10} max={10} step={1} value={b} onChange={(v) => setB(v)} />
  <Slider label="系数 c" min={-10} max={10} step={1} value={c} onChange={(v) => setC(v)} />
  <Metric label="判别式 Δ" value={String(delta)} />
  <Text text={desc} />
</Stack>`;

      const res = await evaluateSource('T19', validQuad);
      expect(res.metrics.fullTaskSucceeded, res.details.join(' | ')).toBe(true);
    });
  });

  describe('Provider Status & Self-Check Aggregation', () => {
    it('classifies provider failures and NOT_RUN cleanly', async () => {
      const failed = await evaluateSource('T01', '', {
        providerStatus: 'failed',
        providerError: 'HTTP 429 rate limit',
      });
      expect(failed.metrics.providerSucceeded).toBe(false);
      expect(failed.metrics.providerStatus).toBe('failed');
      expect(failed.metrics.fullTaskSucceeded).toBe(false);
      expect(failed.failureCategory).toBe('PROVIDER_ERROR');
      expect(failed.outcome).toBe('finalFailed');

      const notRun = await evaluateSource('T01', '', { providerStatus: 'NOT_RUN' });
      expect(notRun.metrics.providerStatus).toBe('NOT_RUN');
      expect(notRun.outcome).toBe('NOT_RUN');
      expect(notRun.failureCategory).toBeNull();
    });

    it('passes runSelfCheck() with 10/10 negative controls rejected (0 false positives) and 9/9 positive controls passed', async () => {
      const report = await runSelfCheck();
      expect(report.negativeControls.total).toBe(10);
      expect(report.negativeControls.rejected).toBe(10);
      expect(report.negativeControls.falsePositiveCount).toBe(0);
      expect(report.negativeControls.categoryMatched).toBe(10);
      expect(report.positiveControls.total).toBe(9);
      expect(report.positiveControls.passed).toBe(9);
      expect(report.positiveControls.failed).toBe(0);
      expect(report.allControlsPassed).toBe(true);
    });

    it('handles isolatedEvalWorker list-tasks request cleanly', async () => {
      const resp = await handleWorkerRequest({ mode: 'list-tasks' });
      expect(resp.ok).toBe(true);
      if (resp.ok && resp.mode === 'list-tasks') {
        expect(resp.tasks).toHaveLength(20);
      }
    });
  });

  describe('Credential-Stripped Child-Process Isolation', () => {
    it('strips all secret/token/key env vars in buildSanitizedChildEnv', () => {
      const sanitized = buildSanitizedChildEnv({
        PATH: '/usr/bin',
        NODE_ENV: 'test',
        OPENAI_API_KEY: 'TEST_SECRET_DO_NOT_LEAK',
        DEEPSEEK_API_KEY: 'DS_SECRET',
        GEMINI_API_KEY: 'GM_SECRET',
        ANTHROPIC_API_KEY: 'ANT_SECRET',
        AI_API_KEY: 'AI_SECRET',
        MY_CUSTOM_TOKEN: 'TOK_123',
        DB_SECRET_VALUE: 'SEC_456',
      });
      expect(sanitized.OPENAI_API_KEY).toBeUndefined();
      expect(sanitized.DEEPSEEK_API_KEY).toBeUndefined();
      expect(sanitized.GEMINI_API_KEY).toBeUndefined();
      expect(sanitized.ANTHROPIC_API_KEY).toBeUndefined();
      expect(sanitized.AI_API_KEY).toBeUndefined();
      expect(sanitized.MY_CUSTOM_TOKEN).toBeUndefined();
      expect(sanitized.DB_SECRET_VALUE).toBeUndefined();
      expect(auditProcessEnv(sanitized).strippedVerified).toBe(true);
      expect(auditProcessEnv(sanitized).leakedKeys).toEqual([]);
    });

    it('proves evaluateInIsolatedChild never receives OPENAI_API_KEY or other secrets from parent process', async () => {
      const injectedKeys: Record<string, string> = {
        OPENAI_API_KEY: 'TEST_SECRET_DO_NOT_LEAK',
        DEEPSEEK_API_KEY: 'DEEPSEEK_TEST_SECRET',
        GEMINI_API_KEY: 'GEMINI_TEST_SECRET',
        ANTHROPIC_API_KEY: 'ANTHROPIC_TEST_SECRET',
        AI_API_KEY: 'AI_TEST_SECRET',
        EXTRA_API_TOKEN: 'TOKEN_TEST_SECRET',
      };
      const prevValues = new Map<string, string | undefined>();
      for (const [k, v] of Object.entries(injectedKeys)) {
        prevValues.set(k, process.env[k]);
        process.env[k] = v;
      }

      try {
        // Confirm parent actually has the secret set before spawning
        expect(process.env.OPENAI_API_KEY).toBe('TEST_SECRET_DO_NOT_LEAK');
        expect(auditProcessEnv(process.env).strippedVerified).toBe(false);

        const posRes = await evaluateInIsolatedChild('T01', POSITIVE_FIXTURES[0].source, {
          providerStatus: 'notApplicable',
        });
        expect(posRes.isolatedChild).toBe(true);
        expect(posRes.envAudit).toBeDefined();
        expect(posRes.envAudit!.strippedVerified).toBe(true);
        expect(posRes.envAudit!.leakedKeys).toEqual([]);
        expect(posRes.metrics.fullTaskSucceeded).toBe(true);

        const negRes = await evaluateInIsolatedChild('T01', NEGATIVE_FIXTURES[4].source, {
          providerStatus: 'notApplicable',
        });
        expect(negRes.isolatedChild).toBe(true);
        expect(negRes.envAudit!.strippedVerified).toBe(true);
        expect(negRes.envAudit!.leakedKeys).toEqual([]);
        expect(negRes.metrics.fullTaskSucceeded).toBe(false);
        expect(negRes.failureCategory).toBe('STATE_UNCHANGED_ON_INTERACTION');
      } finally {
        for (const [k, prev] of prevValues.entries()) {
          if (prev === undefined) delete process.env[k];
          else process.env[k] = prev;
        }
      }
    }, 30_000);
  });
});
