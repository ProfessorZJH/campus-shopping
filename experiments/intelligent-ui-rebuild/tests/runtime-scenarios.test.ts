import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IncrementalCompilerSession, compileOnce } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { getScenarioById } from '../scenarios/index.ts';
import type { SafePropValue, VNode } from '../shared/protocol.ts';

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

describe('Deterministic Functional Scenarios 1-7 (Golden Calculation Verification)', () => {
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

  it('Scenario 1: Counter increments, decrements, resets, and enforces conditional disables', () => {
    const sc = getScenarioById('counter')!;
    const compiled = compileOnce('sc-1', sc.source);
    const r0 = sandbox.loadProgram(compiled);
    expect(r0.ok).toBe(true);
    if (!r0.ok) return;

    // Initial: count=0, dec & reset disabled, inc enabled
    expect(findByPropId(r0.value.tree, 'counter-value')?.props.value).toBe('0');
    expect(findByPropId(r0.value.tree, 'btn-dec')?.props.disabled).toBe(true);
    expect(findByPropId(r0.value.tree, 'btn-reset')?.props.disabled).toBe(true);
    expect(findByPropId(r0.value.tree, 'btn-inc')?.props.disabled).toBe(false);

    // Click +1 three times -> count=3, double=6
    let cur = r0.value;
    for (let i = 0; i < 3; i++) {
      cur = fire('sc-1', cur.programVersion, cur.tree, 'btn-inc', 'onClick', null);
    }
    expect(findByPropId(cur.tree, 'counter-value')?.props.value).toBe('3');
    expect(findByPropId(cur.tree, 'counter-double')?.props.value).toBe('6');
    expect(findByPropId(cur.tree, 'btn-dec')?.props.disabled).toBe(false);

    // Click -1 once -> count=2
    cur = fire('sc-1', cur.programVersion, cur.tree, 'btn-dec', 'onClick', null);
    expect(findByPropId(cur.tree, 'counter-value')?.props.value).toBe('2');

    // Click +1 eight more times -> count=10 (upper bound disables inc)
    for (let i = 0; i < 8; i++) {
      cur = fire('sc-1', cur.programVersion, cur.tree, 'btn-inc', 'onClick', null);
    }
    expect(findByPropId(cur.tree, 'counter-value')?.props.value).toBe('10');
    expect(findByPropId(cur.tree, 'btn-inc')?.props.disabled).toBe(true);

    // Reset -> count=0
    cur = fire('sc-1', cur.programVersion, cur.tree, 'btn-reset', 'onClick', null);
    expect(findByPropId(cur.tree, 'counter-value')?.props.value).toBe('0');
    expect(findByPropId(cur.tree, 'btn-reset')?.props.disabled).toBe(true);
  });

  it('Scenario 2: Dorm Budget Calculator computes exact total, per-person, remaining, and over-budget alert', () => {
    const sc = getScenarioById('dorm-budget')!;
    const r0 = sandbox.loadProgram(compileOnce('sc-2', sc.source));
    expect(r0.ok).toBe(true);
    if (!r0.ok) return;

    // Initial: 1*69 + 2*24 + 2*18 = 69 + 48 + 36 = 153; people=4 -> 38.25; budget=200 -> remaining=47
    let cur = r0.value;
    expect(findByPropId(cur.tree, 'metric-total')?.props.value).toBe('¥153');
    expect(findByPropId(cur.tree, 'metric-per-person')?.props.value).toBe('¥38.25');
    expect(findByPropId(cur.tree, 'metric-remaining')?.props.value).toBe('¥47');
    expect(findByPropId(cur.tree, 'over-budget-alert')).toBeNull();

    // Change people to 3, budget to 180, add 1 more lamp (+69 -> total=222, perPerson=74.00, remaining=-42)
    cur = fire('sc-2', cur.programVersion, cur.tree, 'slider-people', 'onChange', 3);
    cur = fire('sc-2', cur.programVersion, cur.tree, 'slider-budget', 'onChange', 180);
    cur = fire('sc-2', cur.programVersion, cur.tree, 'lamp-inc', 'onClick', null);

    expect(findByPropId(cur.tree, 'metric-total')?.props.value).toBe('¥222');
    expect(findByPropId(cur.tree, 'metric-per-person')?.props.value).toBe('¥74.00');
    expect(findByPropId(cur.tree, 'metric-remaining')?.props.value).toBe('¥-42');
    expect(findByPropId(cur.tree, 'over-budget-alert')).not.toBeNull();
  });

  it('Scenario 3: Weighted Product Scoring dynamically recalculates & re-sorts fixture items', () => {
    const sc = getScenarioById('product-scoring')!;
    const r0 = sandbox.loadProgram(compileOnce('sc-3', sc.source));
    expect(r0.ok).toBe(true);
    if (!r0.ok) return;

    // Default weights (50, 30, 20):
    // A: (92*50 + 76*30 + 80*20)/100 = 84.8
    // B: (68*50 + 98*30 + 84*20)/100 = 80.2
    // C: (78*50 + 82*30 + 96*20)/100 = 82.8
    // Winner = A
    let cur = r0.value;
    expect(String(findByPropId(cur.tree, 'top-choice')?.props.value)).toContain('Fixture A');
    expect(String(findByPropId(cur.tree, 'top-choice')?.props.hint)).toContain('84.8');

    // Shift weights heavily toward Battery (price=0, battery=100, comfort=0) -> Winner = B (98.0)
    cur = fire('sc-3', cur.programVersion, cur.tree, 'w-price', 'onChange', 0);
    cur = fire('sc-3', cur.programVersion, cur.tree, 'w-battery', 'onChange', 100);
    cur = fire('sc-3', cur.programVersion, cur.tree, 'w-comfort', 'onChange', 0);
    expect(String(findByPropId(cur.tree, 'top-choice')?.props.value)).toContain('Fixture B');
    expect(String(findByPropId(cur.tree, 'top-choice')?.props.hint)).toContain('98.0');

    // Shift weights heavily toward Comfort (battery=0, comfort=100) -> Winner = C (96.0)
    cur = fire('sc-3', cur.programVersion, cur.tree, 'w-battery', 'onChange', 0);
    cur = fire('sc-3', cur.programVersion, cur.tree, 'w-comfort', 'onChange', 100);
    expect(String(findByPropId(cur.tree, 'top-choice')?.props.value)).toContain('Fixture C');
    expect(String(findByPropId(cur.tree, 'top-choice')?.props.hint)).toContain('96.0');
  });

  it('Scenario 4: Dynamic Form switches fields & validation rules live', () => {
    const sc = getScenarioById('dynamic-form')!;
    const r0 = sandbox.loadProgram(compileOnce('sc-4', sc.source));
    expect(r0.ok).toBe(true);
    if (!r0.ok) return;

    let cur = r0.value;
    expect(findByPropId(cur.tree, 'input-dorm')).not.toBeNull();
    expect(findByPropId(cur.tree, 'input-seats')).toBeNull();
    expect(findByPropId(cur.tree, 'btn-submit')?.props.disabled).toBe(true);

    // Switch to study-room
    cur = fire('sc-4', cur.programVersion, cur.tree, 'form-type', 'onChange', 'study-room');
    expect(findByPropId(cur.tree, 'input-dorm')).toBeNull();
    expect(findByPropId(cur.tree, 'input-seats')).not.toBeNull();

    // Fill invalid seats=20 -> error remains
    cur = fire('sc-4', cur.programVersion, cur.tree, 'input-seats', 'onChange', '20');
    expect(String(findByPropId(cur.tree, 'form-error')?.props.text)).toContain('2-12');

    // Fix seats=6, fill date, check policy -> submit becomes enabled
    cur = fire('sc-4', cur.programVersion, cur.tree, 'input-seats', 'onChange', '6');
    cur = fire('sc-4', cur.programVersion, cur.tree, 'input-date', 'onChange', '2026-12-25 14:00');
    cur = fire('sc-4', cur.programVersion, cur.tree, 'chk-policy', 'onChange', true);
    expect(findByPropId(cur.tree, 'form-error')).toBeNull();
    expect(findByPropId(cur.tree, 'btn-submit')?.props.disabled).toBe(false);

    cur = fire('sc-4', cur.programVersion, cur.tree, 'btn-submit', 'onClick', null);
    expect(findByPropId(cur.tree, 'form-success')).not.toBeNull();
  });

  it('Scenario 5: Expense Split handles cent rounding, invalid input, add/remove, and zero members', () => {
    const sc = getScenarioById('expense-split')!;
    const r0 = sandbox.loadProgram(compileOnce('sc-5', sc.source));
    expect(r0.ok).toBe(true);
    if (!r0.ok) return;

    // 100 / 3 -> 33.34 + 33.33 + 33.33 = 100.00 (exact cent reconciliation!)
    let cur = r0.value;
    expect(findByPropId(cur.tree, 'split-count')?.props.value).toBe('3');
    expect(findByPropId(cur.tree, 'split-sum-check')?.props.value).toBe('¥100.00');
    expect(findByPropId(cur.tree, 'split-sum-check')?.props.hint).toBe('精确配平');

    // Invalid negative input -> shows error, sum=0.00
    cur = fire('sc-5', cur.programVersion, cur.tree, 'input-total', 'onChange', '-50');
    expect(findByPropId(cur.tree, 'input-total')?.props.error).toBeTruthy();
    expect(findByPropId(cur.tree, 'split-sum-check')?.props.value).toBe('¥0.00');

    // Restore valid 10.01 and add a 4th member -> 2.51 + 2.50 + 2.50 + 2.50 = 10.01
    cur = fire('sc-5', cur.programVersion, cur.tree, 'input-total', 'onChange', '10.01');
    cur = fire('sc-5', cur.programVersion, cur.tree, 'btn-add-member', 'onClick', null);
    expect(findByPropId(cur.tree, 'split-count')?.props.value).toBe('4');
    expect(findByPropId(cur.tree, 'split-sum-check')?.props.value).toBe('¥10.01');

    // Remove all 4 members -> zero-member alert, no NaN/Infinity!
    for (const mid of ['m1', 'm2', 'm3', 'm4']) {
      cur = fire('sc-5', cur.programVersion, cur.tree, `btn-remove-${mid}`, 'onClick', null);
    }
    expect(findByPropId(cur.tree, 'split-count')?.props.value).toBe('0');
    expect(findByPropId(cur.tree, 'zero-member-alert')).not.toBeNull();
    expect(findByPropId(cur.tree, 'split-sum-check')?.props.value).toBe('¥0.00');
  });

  it('Scenario 6: Non-ecommerce converter & Pomodoro planner computes exact physics/time math', () => {
    const sc = getScenarioById('non-ecommerce-converter')!;
    const r0 = sandbox.loadProgram(compileOnce('sc-6', sc.source));
    expect(r0.ok).toBe(true);
    if (!r0.ok) return;

    // 25C = 77.0F = 298.15K; 4 sprints * 25 + 3 * 5 = 115 min (focus=100, break=15, eff=87%)
    let cur = r0.value;
    expect(findByPropId(cur.tree, 'temp-f')?.props.value).toBe('77.0 °F');
    expect(findByPropId(cur.tree, 'temp-k')?.props.value).toBe('298.15 K');
    expect(findByPropId(cur.tree, 'plan-total')?.props.value).toBe('115 分钟');

    // Change celsius to 100 -> 212.0F, 373.15K; sprints to 1 -> break=0, total=25, eff=100%
    cur = fire('sc-6', cur.programVersion, cur.tree, 'slider-celsius', 'onChange', 100);
    cur = fire('sc-6', cur.programVersion, cur.tree, 'slider-sprints', 'onChange', 1);
    expect(findByPropId(cur.tree, 'temp-f')?.props.value).toBe('212.0 °F');
    expect(findByPropId(cur.tree, 'temp-k')?.props.value).toBe('373.15 K');
    expect(findByPropId(cur.tree, 'plan-break')?.props.value).toBe('0 分钟');
    expect(findByPropId(cur.tree, 'plan-total')?.props.value).toBe('25 分钟');
  });

  it('Scenario 7: Streaming state preservation + async resource patch keeps user budget=200 across upgrades', () => {
    const sc = getScenarioById('streaming-state-preservation')!;
    expect(sc.batches).toHaveLength(2);
    const session = new IncrementalCompilerSession('sc-7');

    // 1. Batch 1 arrives -> budget defaults to 100
    const u1 = session.push(sc.batches![0], false);
    expect(u1.programVersion).toBe(1);
    expect(u1.completed).toBe(false);
    const r1 = sandbox.loadProgram(u1);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(findByPropId(r1.value.tree, 'budget-slider')?.props.value).toBe(100);
    expect(findByPropId(r1.value.tree, 'stream-metric-budget')).toBeNull(); // Batch 2 hasn't arrived!

    // 2. BEFORE Batch 2 arrives, user changes slider from 100 -> 200
    const afterUser = fire('sc-7', r1.value.programVersion, r1.value.tree, 'budget-slider', 'onChange', 200);
    expect(findByPropId(afterUser.tree, 'budget-slider')?.props.value).toBe(200);
    expect(findByPropId(afterUser.tree, 'live-budget-text')?.props.text).toBe('当前设定预算：¥200');

    // 3. Batch 2 arrives -> incremental compile reuses Batch 1 blocks & sandbox preserves budget=200!
    const u2 = session.push(sc.batches![1], true);
    expect(u2.programVersion).toBe(2);
    expect(u2.cachedBlocks).toBeGreaterThan(0);
    expect(u2.asyncResources.some((a) => a.resourceId === 'dorm-tip')).toBe(true);

    const r2 = sandbox.loadProgram(u2);
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;

    // Slider MUST NOT snap back to 100; newly arrived stats MUST read 200!
    expect(findByPropId(r2.value.tree, 'budget-slider')?.props.value).toBe(200);
    expect(findByPropId(r2.value.tree, 'stream-metric-budget')?.props.value).toBe('¥200');
    expect(findByPropId(r2.value.tree, 'stream-metric-per-person')?.props.value).toBe('¥50.00');
    expect(findByPropId(r2.value.tree, 'stream-metric-remaining')?.props.value).toBe('¥80');
    expect(findByPropId(r2.value.tree, 'async-dorm-tip')?.props.status).toBe('loading');

    // 4. Async resource patch arrives -> updates AsyncResource WITHOUT losing budget=200!
    const r3 = sandbox.patchAsyncResource({
      messageId: 'sc-7',
      resourceId: 'dorm-tip',
      status: 'ready',
      data: { title: 'Tips', summary: 'Reserve 10%', source: 'fixture' },
    });
    expect(r3.ok).toBe(true);
    if (!r3.ok || !r3.value) return;
    expect(findByPropId(r3.value.tree, 'async-dorm-tip')?.props.status).toBe('ready');
    expect(findByPropId(r3.value.tree, 'budget-slider')?.props.value).toBe(200);
  });
});
