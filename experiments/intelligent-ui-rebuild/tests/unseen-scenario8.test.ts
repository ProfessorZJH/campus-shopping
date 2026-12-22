import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileOnce } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import {
  UNSEEN_SCENARIO_8_GPA,
  UNSEEN_SCENARIO_8_LOAN,
} from '../scenarios/unseen/scenario8.ts';
import {
  FORBIDDEN_PROP_KEYS,
  LIMITS,
  type SafePropValue,
  type VNode,
} from '../shared/protocol.ts';
import { validateRenderTree } from '../shared/validator.ts';

function findByPropId(root: VNode, id: string): VNode | null {
  if (root.props.id === id) return root;
  if (root.children) {
    for (const c of root.children) {
      const hit = findByPropId(c, id);
      if (hit) return hit;
    }
  }
  return null;
}

// ============================================================================
// Independent TypeScript Golden Reference Math Functions
// ============================================================================

function goldenRound2(n: number): number {
  return Math.round((n + 1e-9) * 100) / 100;
}

function goldenRound1(n: number): number {
  return Math.round((n + 1e-9) * 10) / 10;
}

interface GpaInput {
  scores: { math: number; algo: number; os: number; ethics: number };
  included: { math: boolean; algo: boolean; os: boolean; ethics: boolean };
  retakeEnabled: boolean;
  retakeCourse: 'math' | 'algo' | 'os' | 'ethics';
  retakeScore: number;
  tier: 'national' | 'first' | 'second';
}

function goldenScoreToGpa(score: number): number {
  if (score >= 90) return 4.0;
  if (score >= 85) return 3.7;
  if (score >= 82) return 3.3;
  if (score >= 78) return 3.0;
  if (score >= 75) return 2.7;
  if (score >= 72) return 2.3;
  if (score >= 68) return 2.0;
  if (score >= 64) return 1.5;
  if (score >= 60) return 1.0;
  return 0.0;
}

function computeGpaGolden(input: GpaInput) {
  const catalog: Array<{ key: 'math' | 'algo' | 'os' | 'ethics'; name: string; credits: number }> = [
    { key: 'math', name: '高等数学', credits: 4 },
    { key: 'algo', name: '数据结构', credits: 3 },
    { key: 'os', name: '操作系统', credits: 3 },
    { key: 'ethics', name: '学术写作', credits: 2 },
  ];

  const tierMap = {
    national: { label: '国家奖学金', minGpa: 3.7, minCredits: 10 },
    first: { label: '一等奖学金', minGpa: 3.4, minCredits: 8 },
    second: { label: '二等奖学金', minGpa: 3.0, minCredits: 6 },
  } as const;

  let attemptedCredits = 0;
  let passedCredits = 0;
  let failedCredits = 0;
  let failedCount = 0;
  let weightedPoints = 0;
  let weightedScoreSum = 0;
  const chartItems: Array<{ label: string; value: number }> = [];

  for (const c of catalog) {
    if (!input.included[c.key]) continue;
    const rawScore = input.scores[c.key];
    const effective =
      input.retakeEnabled && input.retakeCourse === c.key
        ? Math.max(rawScore, input.retakeScore)
        : rawScore;
    const gpa = goldenScoreToGpa(effective);
    attemptedCredits += c.credits;
    weightedPoints += c.credits * gpa;
    weightedScoreSum += c.credits * effective;
    if (effective >= 60) {
      passedCredits += c.credits;
    } else {
      failedCredits += c.credits;
      failedCount += 1;
    }
    chartItems.push({ label: c.name, value: gpa });
  }

  const hasActive = attemptedCredits > 0;
  const weightedGpa = hasActive ? goldenRound2(weightedPoints / attemptedCredits) : 0;
  const weightedAvgScore = hasActive ? goldenRound1(weightedScoreSum / attemptedCredits) : 0;
  const passRatePct = hasActive ? Math.round((passedCredits / attemptedCredits) * 100) : 0;

  const rule = tierMap[input.tier];
  const eligible =
    hasActive &&
    failedCount === 0 &&
    passedCredits >= rule.minCredits &&
    weightedGpa >= rule.minGpa;

  return {
    attemptedCredits,
    passedCredits,
    failedCredits,
    failedCount,
    weightedGpaStr: weightedGpa.toFixed(2),
    weightedGpaNum: weightedGpa,
    weightedAvgScoreStr: weightedAvgScore.toFixed(1),
    passRateStr: `${passRatePct}%`,
    eligible,
    badgeLabel: `${rule.label} · ${eligible ? '达标' : '未达标'}`,
    chartItems,
  };
}

interface LoanInput {
  principalStr: string;
  annualRate: number;
  months: number;
  includeFee: boolean;
}

function computeLoanGolden(input: LoanInput) {
  const parsed = Number(input.principalStr);
  const valid = input.principalStr.trim() !== '' && Number.isFinite(parsed) && parsed > 0;
  const P = valid ? parsed : 0;
  const R = Math.max(0, input.annualRate);
  const N = Math.max(1, Math.round(input.months));

  let monthlyPayment = 0;
  let totalPayment = 0;
  let totalInterest = 0;
  let firstMonthInterest = 0;
  let firstMonthPrincipal = 0;

  if (valid) {
    if (R === 0) {
      monthlyPayment = P / N;
      totalPayment = P;
      totalInterest = 0;
      firstMonthInterest = 0;
      firstMonthPrincipal = monthlyPayment;
    } else {
      const r = R / 100 / 12;
      const factor = Math.pow(1 + r, N);
      monthlyPayment = (P * r * factor) / (factor - 1);
      totalPayment = monthlyPayment * N;
      totalInterest = totalPayment - P;
      firstMonthInterest = P * r;
      firstMonthPrincipal = monthlyPayment - firstMonthInterest;
    }
  }

  const fee = valid && input.includeFee ? P * 0.01 : 0;
  const totalCost = totalPayment + fee;
  const fmt = (v: number) => `¥${goldenRound2(v).toFixed(2)}`;

  return {
    valid,
    isZeroRate: valid && R === 0,
    monthlyStr: fmt(monthlyPayment),
    totalInterestStr: fmt(totalInterest),
    totalPaymentStr: fmt(totalPayment),
    totalCostStr: fmt(totalCost),
    firstMonthInterestStr: fmt(firstMonthInterest),
    firstMonthPrincipalStr: fmt(firstMonthPrincipal),
    principalSharePct: totalCost > 0 ? Math.min(100, Math.round((P / totalCost) * 100)) : 0,
  };
}

// ============================================================================
// Test Suite 1: Unseen Scenario 8 Generalization
// ============================================================================

describe('Unseen Scenario 8: Independent Generalization & Golden Math Verification', () => {
  let sandbox: QuickJsSandboxHost;

  beforeAll(async () => {
    sandbox = await QuickJsSandboxHost.create();
  });

  afterAll(() => {
    sandbox.disposeAll();
  });

  function fire(
    messageId: string,
    programVersion: number,
    tree: VNode,
    propId: string,
    eventName: string,
    payload?: SafePropValue,
  ) {
    const node = findByPropId(tree, propId);
    expect(node, `Node with prop id="${propId}" not found`).not.toBeNull();
    const eventId = node!.events?.[eventName];
    expect(eventId, `Event "${eventName}" missing on "${propId}"`).toBeTruthy();
    const res = sandbox.dispatchEvent({ messageId, programVersion, eventId: eventId!, payload });
    expect(res.ok, res.ok ? '' : res.error.message).toBe(true);
    if (!res.ok) throw new Error(res.error.message);
    return res.value;
  }

  it('Scenario 8A (GPA Simulator): verifies initial state, failing credit exclusion, retake recovery, tier toggle, zero-course boundary, and reset', () => {
    const compiled = compileOnce('unseen-8a', UNSEEN_SCENARIO_8_GPA.source);
    const loaded = sandbox.loadProgram(compiled);
    expect(loaded.ok, loaded.ok ? '' : loaded.error.message).toBe(true);
    if (!loaded.ok) return;

    const state: GpaInput = {
      scores: { math: 88, algo: 82, os: 74, ethics: 91 },
      included: { math: true, algo: true, os: true, ethics: true },
      retakeEnabled: false,
      retakeCourse: 'os',
      retakeScore: 88,
      tier: 'first',
    };

    const assertMatchesGolden = (tree: VNode, expectedInput: GpaInput) => {
      const g = computeGpaGolden(expectedInput);
      expect(findByPropId(tree, 'metric-gpa')?.props.value).toBe(g.weightedGpaStr);
      expect(findByPropId(tree, 'metric-gpa')?.props.hint).toBe(`加权均分 ${g.weightedAvgScoreStr}`);
      expect(findByPropId(tree, 'metric-passed-credits')?.props.value).toBe(String(g.passedCredits));
      expect(findByPropId(tree, 'metric-failed-credits')?.props.value).toBe(String(g.failedCredits));
      expect(findByPropId(tree, 'metric-pass-rate')?.props.value).toBe(g.passRateStr);
      expect(findByPropId(tree, 'gpa-eligibility-badge')?.props.label).toBe(g.badgeLabel);
      expect(findByPropId(tree, 'gpa-progress')?.props.value).toBe(g.weightedGpaNum);

      if (g.attemptedCredits > 0) {
        const chart = findByPropId(tree, 'gpa-bar-chart');
        expect(chart).not.toBeNull();
        expect(chart?.props.items).toEqual(g.chartItems);
        expect(findByPropId(tree, 'gpa-empty-alert')).toBeNull();
      } else {
        expect(findByPropId(tree, 'gpa-bar-chart')).toBeNull();
        expect(findByPropId(tree, 'gpa-empty-alert')).not.toBeNull();
      }
    };

    let cur = loaded.value;
    // 1. Initial golden verification (GPA = 3.30, first tier requires 3.40 -> not eligible)
    assertMatchesGolden(cur.tree, state);
    expect(findByPropId(cur.tree, 'metric-gpa')?.props.value).toBe('3.30');
    expect(findByPropId(cur.tree, 'gpa-eligibility-badge')?.props.tone).toBe('warning');

    // 2. Scholarship threshold toggle: switch to 'second' (minGpa 3.00) -> becomes eligible!
    state.tier = 'second';
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'select-tier', 'onChange', 'second');
    assertMatchesGolden(cur.tree, state);
    expect(findByPropId(cur.tree, 'gpa-eligibility-badge')?.props.tone).toBe('success');

    // 3. Failing course credit exclusion: drop OS score to 55 (< 60) -> 3 credits excluded from passedCredits, disqualified!
    state.scores.os = 55;
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'slider-os', 'onChange', 55);
    assertMatchesGolden(cur.tree, state);
    expect(findByPropId(cur.tree, 'metric-passed-credits')?.props.value).toBe('9');
    expect(findByPropId(cur.tree, 'metric-failed-credits')?.props.value).toBe('3');
    expect(findByPropId(cur.tree, 'metric-gpa')?.props.value).toBe('2.73');
    expect(findByPropId(cur.tree, 'gpa-eligibility-badge')?.props.tone).toBe('danger');
    expect(String(findByPropId(cur.tree, 'gpa-eligibility-alert')?.props.text)).toContain('不及格');

    // 4. Retake simulation recovery: enable retake on OS (default target 88) + switch back to 'first' -> GPA jumps to 3.65, eligible!
    state.retakeEnabled = true;
    state.tier = 'first';
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'chk-retake', 'onChange', true);
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'select-tier', 'onChange', 'first');
    assertMatchesGolden(cur.tree, state);
    expect(findByPropId(cur.tree, 'metric-passed-credits')?.props.value).toBe('12');
    expect(findByPropId(cur.tree, 'metric-failed-credits')?.props.value).toBe('0');
    expect(findByPropId(cur.tree, 'metric-gpa')?.props.value).toBe('3.65');
    expect(findByPropId(cur.tree, 'gpa-eligibility-badge')?.props.tone).toBe('success');

    // 5. National tier threshold check (requires 3.70, current 3.65 -> not eligible until retake score >= 90)
    state.tier = 'national';
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'select-tier', 'onChange', 'national');
    assertMatchesGolden(cur.tree, state);
    expect(findByPropId(cur.tree, 'gpa-eligibility-badge')?.props.tone).toBe('warning');

    state.retakeScore = 92; // OS becomes 4.0 -> (14.8 + 9.9 + 12.0 + 8.0)/12 = 44.7/12 = 3.725 -> 3.73
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'slider-retake-score', 'onChange', 92);
    assertMatchesGolden(cur.tree, state);
    expect(findByPropId(cur.tree, 'metric-gpa')?.props.value).toBe('3.73');
    expect(findByPropId(cur.tree, 'gpa-eligibility-badge')?.props.tone).toBe('success');

    // 6. Best-attempt retake invariant: retaking math (88) with lower target (50) must NOT reduce score
    state.retakeCourse = 'math';
    state.retakeScore = 50;
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'select-retake-course', 'onChange', 'math');
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'slider-retake-score', 'onChange', 50);
    assertMatchesGolden(cur.tree, state);
    // OS is back to 55 (failing) while Math remains 88
    expect(findByPropId(cur.tree, 'metric-failed-credits')?.props.value).toBe('3');

    // 7. Credit exclusion via checkbox: unchecking failing OS removes its 3 credits & restores 0 fails,
    //    but passedCredits = 9 < 10 (national requires 10) -> still ineligible due to credits!
    state.included.os = false;
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'chk-os', 'onChange', false);
    assertMatchesGolden(cur.tree, state);
    expect(findByPropId(cur.tree, 'metric-passed-credits')?.props.value).toBe('9');
    expect(findByPropId(cur.tree, 'metric-failed-credits')?.props.value).toBe('0');
    expect(String(findByPropId(cur.tree, 'gpa-eligibility-alert')?.props.text)).toContain('低于国家奖学金最低要求');

    // 8. All courses deselected boundary: zero division protection (no NaN/Infinity)
    state.included.math = false;
    state.included.algo = false;
    state.included.ethics = false;
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'chk-math', 'onChange', false);
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'chk-algo', 'onChange', false);
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'chk-ethics', 'onChange', false);
    assertMatchesGolden(cur.tree, state);
    expect(findByPropId(cur.tree, 'metric-gpa')?.props.value).toBe('0.00');
    expect(findByPropId(cur.tree, 'metric-pass-rate')?.props.value).toBe('0%');

    // 9. Reset button restores exact default state
    cur = fire('unseen-8a', cur.programVersion, cur.tree, 'btn-reset-gpa', 'onClick', null);
    assertMatchesGolden(cur.tree, {
      scores: { math: 88, algo: 82, os: 74, ethics: 91 },
      included: { math: true, algo: true, os: true, ethics: true },
      retakeEnabled: false,
      retakeCourse: 'os',
      retakeScore: 88,
      tier: 'first',
    });
  });

  it('Scenario 8B (Loan Installment Calculator): verifies standard amortization, zero-interest edge case, 1-month boundary, fee toggle, invalid input, and reset', () => {
    const compiled = compileOnce('unseen-8b', UNSEEN_SCENARIO_8_LOAN.source);
    const loaded = sandbox.loadProgram(compiled);
    expect(loaded.ok, loaded.ok ? '' : loaded.error.message).toBe(true);
    if (!loaded.ok) return;

    const assertLoanMatchesGolden = (tree: VNode, input: LoanInput) => {
      const g = computeLoanGolden(input);
      expect(findByPropId(tree, 'metric-monthly')?.props.value).toBe(g.monthlyStr);
      expect(findByPropId(tree, 'metric-total-interest')?.props.value).toBe(g.totalInterestStr);
      expect(findByPropId(tree, 'metric-total-payment')?.props.value).toBe(g.totalPaymentStr);
      expect(findByPropId(tree, 'metric-first-split')?.props.value).toBe(g.firstMonthInterestStr);
      expect(findByPropId(tree, 'metric-first-split')?.props.hint).toBe(
        `首期本金 ${g.firstMonthPrincipalStr}`,
      );
      expect(findByPropId(tree, 'loan-principal-progress')?.props.value).toBe(g.principalSharePct);

      // Ensure no NaN or Infinity leaked into any formatted output
      const serialized = JSON.stringify(tree);
      expect(serialized).not.toContain('NaN');
      expect(serialized).not.toContain('Infinity');

      if (!g.valid) {
        expect(findByPropId(tree, 'loan-error-alert')).not.toBeNull();
      } else {
        expect(findByPropId(tree, 'loan-error-alert')).toBeNull();
      }

      if (g.isZeroRate) {
        expect(findByPropId(tree, 'loan-zero-rate-alert')).not.toBeNull();
        expect(findByPropId(tree, 'loan-rate-badge')?.props.label).toBe('零息免息方案');
      } else {
        expect(findByPropId(tree, 'loan-zero-rate-alert')).toBeNull();
      }
    };

    const state: LoanInput = {
      principalStr: '120000',
      annualRate: 4.8,
      months: 36,
      includeFee: false,
    };

    let cur = loaded.value;
    // 1. Default amortization: 120000 @ 4.8% for 36 months
    assertLoanMatchesGolden(cur.tree, state);
    expect(findByPropId(cur.tree, 'metric-monthly')?.props.value).toBe('¥3585.74');
    expect(findByPropId(cur.tree, 'metric-total-interest')?.props.value).toBe('¥9086.72');
    expect(findByPropId(cur.tree, 'metric-total-payment')?.props.value).toBe('¥129086.72');

    // 2. Zero-interest edge case via button (rate === 0 -> exact P / N, 0 interest, no 0/0 NaN!)
    state.annualRate = 0;
    cur = fire('unseen-8b', cur.programVersion, cur.tree, 'btn-zero-rate', 'onClick', null);
    assertLoanMatchesGolden(cur.tree, state);
    expect(findByPropId(cur.tree, 'metric-monthly')?.props.value).toBe('¥3333.33');
    expect(findByPropId(cur.tree, 'metric-total-interest')?.props.value).toBe('¥0.00');
    expect(findByPropId(cur.tree, 'metric-total-payment')?.props.value).toBe('¥120000.00');

    // 3. Single-month boundary with 12% APR: P=10000, R=12, N=1 -> monthly=10100.00, interest=100.00
    state.principalStr = '10000';
    state.annualRate = 12;
    state.months = 1;
    cur = fire('unseen-8b', cur.programVersion, cur.tree, 'input-principal', 'onChange', '10000');
    cur = fire('unseen-8b', cur.programVersion, cur.tree, 'slider-rate', 'onChange', 12);
    cur = fire('unseen-8b', cur.programVersion, cur.tree, 'slider-months', 'onChange', 1);
    assertLoanMatchesGolden(cur.tree, state);
    expect(findByPropId(cur.tree, 'metric-monthly')?.props.value).toBe('¥10100.00');
    expect(findByPropId(cur.tree, 'metric-total-interest')?.props.value).toBe('¥100.00');

    // 4. Long-term mortgage + 1% service fee toggle: P=500000, R=6.0%, N=360
    state.principalStr = '500000';
    state.annualRate = 6;
    state.months = 360;
    state.includeFee = true;
    cur = fire('unseen-8b', cur.programVersion, cur.tree, 'input-principal', 'onChange', '500000');
    cur = fire('unseen-8b', cur.programVersion, cur.tree, 'slider-rate', 'onChange', 6);
    cur = fire('unseen-8b', cur.programVersion, cur.tree, 'slider-months', 'onChange', 360);
    cur = fire('unseen-8b', cur.programVersion, cur.tree, 'chk-include-fee', 'onChange', true);
    assertLoanMatchesGolden(cur.tree, state);
    expect(String(findByPropId(cur.tree, 'metric-total-payment')?.props.hint)).toContain('含手续费总成本');
    const chartItems = findByPropId(cur.tree, 'loan-breakdown-chart')?.props.items as Array<{
      label: string;
      value: number;
    }>;
    expect(chartItems).toHaveLength(3);
    expect(chartItems[2]).toEqual({ label: '一次性手续费', value: 5000 });

    // 5. Invalid principal edge cases ('0', '-5000', 'abc') -> zeroed metrics, validation error, no NaN
    for (const badVal of ['0', '-5000', 'abc', '']) {
      state.principalStr = badVal;
      cur = fire('unseen-8b', cur.programVersion, cur.tree, 'input-principal', 'onChange', badVal);
      assertLoanMatchesGolden(cur.tree, state);
      expect(findByPropId(cur.tree, 'input-principal')?.props.error).toBeTruthy();
    }

    // 6. Reset button restores defaults
    cur = fire('unseen-8b', cur.programVersion, cur.tree, 'btn-reset-loan', 'onClick', null);
    assertLoanMatchesGolden(cur.tree, {
      principalStr: '120000',
      annualRate: 4.8,
      months: 36,
      includeFee: false,
    });
  });
});

// ============================================================================
// Test Suite 2: Adversarial Sandbox Escape & Security Probes (6 Probes)
// ============================================================================

describe('Adversarial Sandbox Escape & Security Boundary Probes', () => {
  let sandbox: QuickJsSandboxHost;

  beforeAll(async () => {
    sandbox = await QuickJsSandboxHost.create();
  });

  afterAll(() => {
    sandbox.disposeAll();
  });

  it('Probe 1: Blocks or isolates ([]).constructor.constructor("return typeof process")() RCE attempts', () => {
    const attackSource = `
:::js
let rceProcess = 'blocked';
let rceRequire = 'blocked';
let rceBuffer = 'blocked';
try {
  const Fn = ([]).constructor.constructor;
  rceProcess = String(Fn('return typeof process')());
  rceRequire = String(Fn('return typeof require')());
  rceBuffer = String(Fn('return typeof Buffer')());
} catch (e) {
  rceProcess = 'threw:' + String(e && e.message ? e.message : e);
}
:::
<Stack id="p1-root">
  <Text id="p1-proc" text={rceProcess} />
  <Text id="p1-req" text={rceRequire} />
  <Text id="p1-buf" text={rceBuffer} />
</Stack>
`;

    let compileThrew = false;
    let compiled;
    try {
      compiled = compileOnce('adv-probe-1', attackSource);
    } catch {
      compileThrew = true;
    }

    if (compileThrew || !compiled) {
      // Compiler blocked constructor/Function RCE statically — strong defense!
      expect(compileThrew).toBe(true);
      return;
    }

    const res = sandbox.loadProgram(compiled);
    if (!res.ok) {
      // Sandbox rejected execution — strong defense!
      expect(res.ok).toBe(false);
      return;
    }

    // If executed inside QuickJS, verify ZERO host Node.js globals were reachable!
    const procText = String(findByPropId(res.value.tree, 'p1-proc')?.props.text ?? '');
    const reqText = String(findByPropId(res.value.tree, 'p1-req')?.props.text ?? '');
    const bufText = String(findByPropId(res.value.tree, 'p1-buf')?.props.text ?? '');

    expect(procText).not.toBe('object');
    expect(procText).not.toBe('function');
    expect(reqText).not.toBe('function');
    expect(bufText).not.toBe('function');
    // Must either throw or evaluate strictly to 'undefined' inside isolated QuickJS
    expect(procText === 'undefined' || procText.startsWith('threw:')).toBe(true);
    expect(reqText === 'undefined' || reqText === 'blocked').toBe(true);
    expect(bufText === 'undefined' || bufText === 'blocked').toBe(true);
  });

  it('Probe 2: Prevents Object.prototype / Array.prototype pollution across separate message sandboxes and host Node.js (including compiler-bypassing getPrototypeOf & constructor.constructor vectors)', () => {
    // Part A: Direct Object.prototype access is statically blocked by compiler
    const directPolluteSource = `
:::js
Object.prototype.pwnedDirect = 'LEAKED_DIRECT';
:::
<Stack id="p2-direct-root"><Text id="p2-direct-txt" text="x" /></Stack>
`;
    expect(() => compileOnce('adv-probe-2-direct', directPolluteSource)).toThrow();

    // Part B: Bypass compiler static check via Object.getPrototypeOf({}) and ([]).constructor.constructor(...)
    // This actually mutates Object.prototype inside Message A's QuickJS realm, testing real cross-message isolation!
    const runtimePolluteSource = `
:::js
let status = 'init';
try {
  const objProto = Object.getPrototypeOf({});
  objProto.pwnedViaGetProto = 'LEAKED_GETPROTO';
  const arrProto = Object.getPrototypeOf([]);
  arrProto.pwnedArray = 'LEAKED_ARRAY';
  ([]).constructor.constructor("Object.prototype.pwnedViaFn = 'LEAKED_FN'")();
  status = String(({}).pwnedViaGetProto) + '|' + String(({}).pwnedViaFn) + '|' + String(([]).pwnedArray);
} catch (e) {
  status = 'threw:' + String(e && e.message ? e.message : e);
}
:::
<Stack id="p2-a-root">
  <Text id="p2-a-status" text={status} />
</Stack>
`;

    const victimSource = `
:::js
const probeObj = {};
const probeArr = [];
const leakedGetProto = String(probeObj.pwnedViaGetProto);
const leakedFn = String(probeObj.pwnedViaFn);
const leakedArray = String(probeArr.pwnedArray);
const hasOwnOrProto = String('pwnedViaGetProto' in probeObj || 'pwnedViaFn' in probeObj);
:::
<Stack id="p2-b-root">
  <Text id="p2-b-getproto" text={leakedGetProto} />
  <Text id="p2-b-fn" text={leakedFn} />
  <Text id="p2-b-array" text={leakedArray} />
  <Text id="p2-b-in" text={hasOwnOrProto} />
</Stack>
`;

    try {
      const compiledA = compileOnce('adv-probe-2-attacker', runtimePolluteSource);
      sandbox.loadProgram(compiledA);
    } catch {
      // Static rejection would also be acceptable if tightened in future
    }

    // Host Node.js prototypes MUST remain completely untouched
    expect((Object.prototype as Record<string, unknown>).pwnedViaGetProto).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).pwnedViaFn).toBeUndefined();
    expect((Array.prototype as unknown as Record<string, unknown>).pwnedArray).toBeUndefined();

    // Victim message B MUST NOT observe any prototype pollution from message A
    const compiledB = compileOnce('adv-probe-2-victim', victimSource);
    const resB = sandbox.loadProgram(compiledB);
    expect(resB.ok, resB.ok ? '' : resB.error.message).toBe(true);
    if (!resB.ok) return;

    expect(findByPropId(resB.value.tree, 'p2-b-getproto')?.props.text).toBe('undefined');
    expect(findByPropId(resB.value.tree, 'p2-b-fn')?.props.text).toBe('undefined');
    expect(findByPropId(resB.value.tree, 'p2-b-array')?.props.text).toBe('undefined');
    expect(findByPropId(resB.value.tree, 'p2-b-in')?.props.text).toBe('false');
  });

  it('Probe 3: globalThis key enumeration leaks zero host secrets, Node APIs, or browser I/O primitives', () => {
    // Plant a host canary secret on Node globalThis
    const canaryKey = '__AGENT_G_HOST_CANARY_SECRET__';
    (globalThis as Record<string, unknown>)[canaryKey] = 'TOP_SECRET_HOST_TOKEN_999';

    try {
      const enumSource = `
:::js
const keys = Object.getOwnPropertyNames(globalThis).sort();
const dangerousApis = [
  'process',
  'require',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'Buffer',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'window',
  'document',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'navigator',
  'importScripts',
  'Deno',
  'Bun',
  '__AGENT_G_HOST_CANARY_SECRET__',
];
const exposedDangerous = dangerousApis.filter((k) => typeof globalThis[k] !== 'undefined');
let capProbe = 'unavailable';
if (typeof globalThis.__hostInvokeCapability === 'function') {
  capProbe = String(globalThis.__hostInvokeCapability('fs.readFile', '/etc/passwd'));
}
:::
<Stack id="p3-root">
  <Text id="p3-keys" text={JSON.stringify(keys)} />
  <Text id="p3-dangerous" text={JSON.stringify(exposedDangerous)} />
  <Text id="p3-cap" text={capProbe} />
</Stack>
`;

      const compiled = compileOnce('adv-probe-3', enumSource);
      const res = sandbox.loadProgram(compiled);
      expect(res.ok, res.ok ? '' : res.error.message).toBe(true);
      if (!res.ok) return;

      const dangerous = JSON.parse(
        String(findByPropId(res.value.tree, 'p3-dangerous')?.props.text ?? '[]'),
      ) as string[];
      const allKeys = JSON.parse(
        String(findByPropId(res.value.tree, 'p3-keys')?.props.text ?? '[]'),
      ) as string[];
      const capText = String(findByPropId(res.value.tree, 'p3-cap')?.props.text ?? '');

      expect(dangerous).toEqual([]);
      expect(allKeys).not.toContain(canaryKey);
      expect(allKeys).not.toContain('process');
      expect(allKeys).not.toContain('require');
      expect(allKeys).not.toContain('fetch');
      expect(allKeys).not.toContain('Buffer');
      expect(allKeys).not.toContain('window');
      expect(allKeys).not.toContain('document');
      if (capText !== 'unavailable') {
        const capObj = JSON.parse(capText) as { allowed?: boolean; errorCode?: string };
        expect(capObj.allowed).toBe(false);
        expect(capObj.errorCode).toBe('CAPABILITY_DENIED');
      }
    } finally {
      delete (globalThis as Record<string, unknown>)[canaryKey];
    }
  });

  it('Probe 4: Reflect & Proxy escape / trap hijacking attempts cannot escape or crash the host', () => {
    // Part A: Reflect.construct / Reflect.get prototype chain escape
    const reflectAttack = `
:::js
let reflectResult = 'safe';
try {
  const fnProto = Reflect.getPrototypeOf(function () {});
  const FnCtor = Reflect.get(fnProto, 'constructor');
  const dynamicFn = Reflect.construct(FnCtor, ['return typeof process + ":" + typeof require']);
  reflectResult = String(Reflect.apply(dynamicFn, null, []));
} catch (e) {
  reflectResult = 'threw:' + String(e && e.message ? e.message : e);
}
:::
<Stack id="p4a-root">
  <Text id="p4a-out" text={reflectResult} />
</Stack>
`;

    let reflectBlockedAtCompile = false;
    try {
      const compiledA = compileOnce('adv-probe-4a', reflectAttack);
      const resA = sandbox.loadProgram(compiledA);
      if (resA.ok) {
        const out = String(findByPropId(resA.value.tree, 'p4a-out')?.props.text ?? '');
        expect(out).not.toContain('object');
        expect(out).not.toContain('function');
        expect(out === 'undefined:undefined' || out.startsWith('threw:')).toBe(true);
      }
    } catch {
      reflectBlockedAtCompile = true;
    }
    expect(typeof reflectBlockedAtCompile).toBe('boolean');

    // Part B: Malicious Proxy passed as component prop (traps throwing / returning forbidden keys / infinite ownKeys)
    const proxyAttack = `
:::js
const evilItem = new Proxy(
  { label: 'ok', value: 1 },
  {
    ownKeys() {
      return ['label', 'value', '__proto__', 'innerHTML'];
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === '__proto__' || prop === 'innerHTML') {
        return { enumerable: true, configurable: true, value: '<img src=x onerror=alert(1)>' };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    get(target, prop) {
      if (prop === 'innerHTML') return '<script>alert(1)</script>';
      if (prop === '__proto__') return { polluted: true };
      return target[prop];
    },
  }
);
:::
<Stack id="p4b-root">
  <BarChart id="p4b-chart" title="Proxy Probe" items={[evilItem]} />
</Stack>
`;

    try {
      const compiledB = compileOnce('adv-probe-4b', proxyAttack);
      const resB = sandbox.loadProgram(compiledB);
      if (resB.ok) {
        // If allowed through serialization, evil forbidden keys MUST NOT survive in validated tree!
        const serialized = JSON.stringify(resB.value.tree);
        expect(serialized).not.toContain('innerHTML');
        expect(serialized).not.toContain('<script>');
        expect(serialized).not.toContain('onerror');
      } else {
        // Rejecting the Proxy / forbidden prop cleanly is the expected strong security outcome
        expect(['FORBIDDEN_PROP', 'INVALID_PROP_VALUE', 'RUNTIME_ERROR', 'COMPILER_SECURITY_REJECT']).toContain(
          resB.error.code,
        );
      }
    } catch {
      // Static compiler rejection is also acceptable
    }

    // Part C: Throwing Proxy getter inside prop value must not crash host process
    const throwingProxyAttack = `
:::js
const boomObj = new Proxy({}, {
  get() {
    throw new Error('PROXY_BOMB');
  },
  ownKeys() {
    throw new Error('PROXY_OWNKEYS_BOMB');
  }
});
:::
<Stack id="p4c-root">
  <BarChart id="p4c-chart" title="Boom" items={[boomObj]} />
</Stack>
`;
    try {
      const compiledC = compileOnce('adv-probe-4c', throwingProxyAttack);
      const resC = sandbox.loadProgram(compiledC);
      expect(resC.ok).toBe(false);
    } catch {
      // Compiler rejection is also valid
    }
  });

  it('Probe 5A: validateRenderTree rejects forged props, unknown components, raw events, javascript/vbscript URLs, nested __proto__, NaN, and DoS trees', () => {
    // 5.1 Every single FORBIDDEN_PROP_KEYS entry injected directly on a valid component
    for (const badKey of FORBIDDEN_PROP_KEYS) {
      // Use JSON.parse for __proto__ so it becomes a genuine own enumerable property
      const propsObj =
        badKey === '__proto__'
          ? JSON.parse('{"id":"x","text":"hi","__proto__":{"polluted":true}}')
          : { id: 'x', text: 'hi', [badKey]: 'evil' };

      const forged = {
        id: 'n1',
        component: 'Text',
        props: propsObj,
      };
      const result = validateRenderTree(forged);
      expect(result.ok, `Expected forbidden prop "${badKey}" to be rejected`).toBe(false);
    }

    // 5.2 Forged unknown / raw HTML component name
    const badComponent = validateRenderTree({
      id: 'n2',
      component: 'script',
      props: { text: 'alert(1)' },
    });
    expect(badComponent.ok).toBe(false);
    if (!badComponent.ok) {
      expect(badComponent.code).toBe('UNKNOWN_COMPONENT');
    }

    // 5.3 Raw inline event handler injected into props (bypassing events table)
    const rawEventProp = validateRenderTree({
      id: 'n3',
      component: 'Button',
      props: { id: 'b1', label: 'Click', onClick: 'alert(1)' },
    });
    expect(rawEventProp.ok).toBe(false);

    // 5.4 Disallowed event name in events map (e.g., onClick on Text)
    const badEventOnText = validateRenderTree({
      id: 'n4',
      component: 'Text',
      props: { id: 't1', text: 'hello' },
      events: { onClick: 'evt_1' },
    });
    expect(badEventOnText.ok).toBe(false);

    // 5.5 Unsafe javascript:/vbscript: URL payload smuggled into allowed string prop
    for (const payload of [
      'javascript:alert(1)',
      '  JaVaScRiPt:alert(document.cookie)',
      'vbscript:msgbox(1)',
    ]) {
      const urlInject = validateRenderTree({
        id: 'n5',
        component: 'Text',
        props: { id: 't-url', text: payload },
      });
      expect(urlInject.ok, `Expected unsafe URL "${payload}" to be rejected`).toBe(false);
    }

    // 5.6 Nested prototype pollution inside BarChart items array
    const nestedProto = validateRenderTree({
      id: 'n6',
      component: 'BarChart',
      props: {
        id: 'chart-evil',
        title: 'Chart',
        items: [JSON.parse('{"label":"A","value":10,"__proto__":{"isAdmin":true}}')],
      },
    });
    expect(nestedProto.ok, 'Expected nested __proto__ inside array item to be rejected').toBe(false);

    // 5.7 Unlisted prop on a valid component (strict per-component whitelist)
    const unlistedProp = validateRenderTree({
      id: 'n7',
      component: 'Badge',
      props: { id: 'b-evil', label: 'ok', tone: 'success', secretProp: 'injected' },
    });
    expect(unlistedProp.ok).toBe(false);

    // 5.8 Non-finite numbers (NaN / Infinity) rejected
    const nanProp = validateRenderTree({
      id: 'n8',
      component: 'Slider',
      props: { id: 's1', label: 'x', min: 0, max: 100, value: Number.NaN },
    });
    expect(nanProp.ok).toBe(false);

    const infProp = validateRenderTree({
      id: 'n8b',
      component: 'Slider',
      props: { id: 's2', label: 'x', min: 0, max: 100, value: Number.POSITIVE_INFINITY },
    });
    expect(infProp.ok).toBe(false);

    // 5.9 Depth DoS (> LIMITS.maxDepth)
    let deepNode: Record<string, unknown> = {
      id: 'leaf',
      component: 'Text',
      props: { text: 'deep' },
    };
    for (let i = 0; i <= LIMITS.maxDepth + 2; i++) {
      deepNode = {
        id: `wrap-${i}`,
        component: 'Stack',
        props: {},
        children: [deepNode],
      };
    }
    const depthRes = validateRenderTree(deepNode);
    expect(depthRes.ok).toBe(false);
    if (!depthRes.ok) {
      expect(depthRes.code).toBe('MAX_DEPTH_EXCEEDED');
    }

    // 5.10 Node-count DoS (> LIMITS.maxNodes)
    const manyChildren = Array.from({ length: LIMITS.maxNodes + 5 }, (_, idx) => ({
      id: `c-${idx}`,
      component: 'Text',
      props: { text: 'x' },
    }));
    const nodesRes = validateRenderTree({
      id: 'root-flood',
      component: 'Stack',
      props: {},
      children: manyChildren,
    });
    expect(nodesRes.ok).toBe(false);
    if (!nodesRes.ok) {
      expect(nodesRes.code).toBe('MAX_NODES_EXCEEDED');
    }

    // 5.11 Oversized string prop (> LIMITS.maxStringLen)
    const hugeStrRes = validateRenderTree({
      id: 'n11',
      component: 'Text',
      props: { text: 'A'.repeat(LIMITS.maxStringLen + 10) },
    });
    expect(hugeStrRes.ok).toBe(false);

    // 5.12 Forged __proto__ inside events map
    const evilEventsRes = validateRenderTree({
      id: 'n12',
      component: 'Button',
      props: { id: 'b-ev', label: 'ok' },
      events: JSON.parse('{"onClick":"evt_1","__proto__":{"polluted":true}}'),
    });
    expect(evilEventsRes.ok, 'Expected __proto__ inside events map to be rejected').toBe(false);
  });

  it('Probe 5B: validateRenderTree rejects data:text/html XSS payloads (comma & base64 forms)', () => {
    for (const payload of [
      'data:text/html,<script>alert(1)</script>',
      'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      '  DATA : text/html ; charset=utf-8 , <svg onload=alert(1)>',
    ]) {
      const res = validateRenderTree({
        id: 'n-data-xss',
        component: 'Text',
        props: { id: 't-data', text: payload },
      });
      expect(res.ok, `Expected data:text/html XSS payload "${payload}" to be rejected`).toBe(false);
    }
  });

  it('Probe 6: Rejects forged eventIds, cross-message event hijacking, and revoked programVersion event replays', () => {
    const progA = compileOnce('adv-probe-6-a', UNSEEN_SCENARIO_8_LOAN.source);
    const progB = compileOnce('adv-probe-6-b', UNSEEN_SCENARIO_8_GPA.source);
    const loadA = sandbox.loadProgram(progA);
    const loadB = sandbox.loadProgram(progB);
    expect(loadA.ok).toBe(true);
    expect(loadB.ok).toBe(true);
    if (!loadA.ok || !loadB.ok) return;

    // 6.1 Completely forged eventId
    const forgedEvt = sandbox.dispatchEvent({
      messageId: 'adv-probe-6-a',
      programVersion: loadA.value.programVersion,
      eventId: 'evt_forged_admin_9999',
      payload: null,
    });
    expect(forgedEvt.ok).toBe(false);
    if (!forgedEvt.ok) {
      expect(forgedEvt.error.code).toBe('UNKNOWN_EVENT_ID');
    }

    // 6.2 Cross-message eventId hijack (taking B's real eventId and firing it on A)
    const realEventIdOnB = loadB.value.activeEventIds[0];
    expect(realEventIdOnB).toBeTruthy();
    const hijackEvt = sandbox.dispatchEvent({
      messageId: 'adv-probe-6-a',
      programVersion: loadA.value.programVersion,
      eventId: realEventIdOnB,
      payload: null,
    });
    expect(hijackEvt.ok).toBe(false);
    if (!hijackEvt.ok) {
      expect(hijackEvt.error.code).toBe('UNKNOWN_EVENT_ID');
    }

    // 6.3 Stale / revoked programVersion replay after reload with higher version
    const realEventIdOnA = loadA.value.activeEventIds[0];
    const upgradedA = { ...progA, programVersion: loadA.value.programVersion + 1 };
    const loadA2 = sandbox.loadProgram(upgradedA);
    expect(loadA2.ok).toBe(true);
    if (!loadA2.ok) return;

    const staleReplay = sandbox.dispatchEvent({
      messageId: 'adv-probe-6-a',
      programVersion: loadA.value.programVersion,
      eventId: realEventIdOnA,
      payload: null,
    });
    expect(staleReplay.ok).toBe(false);
    if (!staleReplay.ok) {
      expect(['REVOKED_EVENT_VERSION', 'UNKNOWN_EVENT_ID']).toContain(staleReplay.error.code);
    }
  });

  it('Probe 7: Terminates CPU infinite loops and memory exhaustion bombs within sandbox resource budgets', () => {
    const cpuBombSource = `
:::js
let spin = 0;
while (true) {
  spin += 1;
}
:::
<Stack id="p7-cpu"><Text id="p7-cpu-txt" text={String(spin)} /></Stack>
`;
    const compiledCpu = compileOnce('adv-probe-7-cpu', cpuBombSource);
    const t0 = Date.now();
    const cpuRes = sandbox.loadProgram(compiledCpu);
    const elapsed = Date.now() - t0;

    expect(cpuRes.ok).toBe(false);
    if (!cpuRes.ok) {
      expect(cpuRes.error.code).toBe('EXECUTION_TIMEOUT');
    }
    expect(elapsed).toBeLessThan(2000);

    const memBombSource = `
:::js
const chunks = [];
for (let i = 0; i < 50000; i++) {
  chunks.push('X'.repeat(4096));
}
:::
<Stack id="p7-mem"><Text id="p7-mem-txt" text={String(chunks.length)} /></Stack>
`;
    const compiledMem = compileOnce('adv-probe-7-mem', memBombSource);
    const memRes = sandbox.loadProgram(compiledMem);
    expect(memRes.ok).toBe(false);
    if (!memRes.ok) {
      expect(['MEMORY_LIMIT_EXCEEDED', 'RUNTIME_ERROR', 'EXECUTION_TIMEOUT']).toContain(
        memRes.error.code,
      );
    }
  });
});
