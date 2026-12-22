import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRouteBSession } from '../comparison/openuiRuntimeAdapter.ts';
import {
  OPENUI_CONDITIONAL_FORM_SOURCE,
  OPENUI_COUNTER_SOURCE,
  OPENUI_DORM_BUDGET_SOURCE,
  OPENUI_EXPENSE_SPLIT_SOURCE,
  OPENUI_STREAMING_BUDGET_BATCHES,
  OPENUI_WEIGHTED_SCORING_SOURCE,
} from '../comparison/scenarios-openui.ts';

describe('P1-01 — Fair Empirical Verification of Route B (@openuidev/lang-core@1.3.1/runtime)', () => {
  it('Task 1 (Counter): SUPPORTED — Action([Set/Reset]) + conditional disable + derived double', async () => {
    const s = createRouteBSession();
    try {
      const r0 = s.render(OPENUI_COUNTER_SOURCE, false);
      expect(r0.errors).toEqual([]);
      expect(s.findByPropId('counter-value')?.props.value).toBe(0);
      expect(s.findByPropId('btn-dec')?.props.disabled).toBe(true);
      expect(s.findByPropId('btn-inc')?.props.disabled).toBe(false);

      // Click +1 three times via real OpenUI ActionPlan
      for (let i = 0; i < 3; i++) {
        await s.triggerNodeAction(s.findByPropId('btn-inc')!);
      }
      expect(s.findByPropId('counter-value')?.props.value).toBe(3);
      expect(s.findByPropId('counter-double')?.props.value).toBe(6);
      expect(s.findByPropId('btn-dec')?.props.disabled).toBe(false);

      // Click -1 once -> 2
      await s.triggerNodeAction(s.findByPropId('btn-dec')!);
      expect(s.findByPropId('counter-value')?.props.value).toBe(2);

      // Click Reset -> 0
      await s.triggerNodeAction(s.findByPropId('btn-reset')!);
      expect(s.findByPropId('counter-value')?.props.value).toBe(0);
    } finally {
      s.dispose();
    }
  });

  it('Task 2 (Dorm Budget): SUPPORTED — reactive sliders + ActionPlan stepper + @Round + over-budget alert', async () => {
    const s = createRouteBSession();
    try {
      const r0 = s.render(OPENUI_DORM_BUDGET_SOURCE, false);
      expect(r0.errors).toEqual([]);
      // Initial: 1*69 + 2*24 + 2*18 = 153, perPerson=38.25, remaining=47
      expect(s.findByPropId('metric-total')?.props.value).toBe(153);
      expect(s.findByPropId('metric-per-person')?.props.value).toBe(38.25);
      expect(s.findByPropId('metric-remaining')?.props.value).toBe(47);
      expect(s.findByPropId('over-budget-alert')).toBeNull();

      // Match exact Route C Scenario 2 inputs: people=3, budget=180, lampQty +1 (->2)
      s.setBinding('$people', 3);
      s.setBinding('$budget', 180);
      await s.triggerNodeAction(s.findByPropId('lamp-inc')!);

      expect(s.findByPropId('metric-total')?.props.value).toBe(222);
      expect(s.findByPropId('metric-per-person')?.props.value).toBe(74);
      expect(s.findByPropId('metric-remaining')?.props.value).toBe(-42);
      expect(s.findByPropId('over-budget-alert')).not.toBeNull();
    } finally {
      s.dispose();
    }
  });

  it('Task 3 (Weighted Scoring): SUPPORTED — dynamic object array + @Round + @Sort desc + @First + @Each', () => {
    const s = createRouteBSession();
    try {
      const r0 = s.render(OPENUI_WEIGHTED_SCORING_SOURCE, false);
      expect(r0.errors).toEqual([]);
      expect(String(s.findByPropId('top-choice')?.props.value)).toContain('Fixture A');

      // Shift weights to battery=100 -> Fixture B wins
      s.setBinding('$wPrice', 0);
      s.setBinding('$wBattery', 100);
      s.setBinding('$wComfort', 0);
      expect(String(s.findByPropId('top-choice')?.props.value)).toContain('Fixture B');

      // Shift weights to comfort=100 -> Fixture C wins
      s.setBinding('$wBattery', 0);
      s.setBinding('$wComfort', 100);
      expect(String(s.findByPropId('top-choice')?.props.value)).toContain('Fixture C');
    } finally {
      s.dispose();
    }
  });

  it('Task 4 (Conditional Form): PARTIALLY_SUPPORTED — ternary field switch & submit work, but lacks string trim/length', async () => {
    const s = createRouteBSession();
    try {
      const r0 = s.render(OPENUI_CONDITIONAL_FORM_SOURCE, false);
      expect(r0.errors).toEqual([]);
      expect(s.findByPropId('input-dorm')).not.toBeNull();
      expect(s.findByPropId('input-seats')).toBeNull();
      expect(s.findByPropId('btn-submit')?.props.disabled).toBe(true);

      // Switch to study-room
      s.setBinding('$formType', 'study-room');
      expect(s.findByPropId('input-dorm')).toBeNull();
      expect(s.findByPropId('input-seats')).not.toBeNull();

      // Fill required fields and check policy -> submit unlocks
      s.setBinding('$studyDate', '2026-12-25 14:00');
      s.setBinding('$agreePolicy', true);
      expect(s.findByPropId('btn-submit')?.props.disabled).toBe(false);

      await s.triggerNodeAction(s.findByPropId('btn-submit')!);
      expect(s.findByPropId('form-success')).not.toBeNull();

      // Empirical evidence of partial limitation: whitespace-only "   " is treated as non-empty (no .trim() builtin)
      s.setBinding('$formType', 'repair');
      s.setBinding('$dormRoom', '   ');
      s.setBinding('$issueDesc', 'a'); // < 4 chars cannot be rejected natively without custom defineFunction
      expect(s.findByPropId('btn-submit')?.props.disabled).toBe(false);
    } finally {
      s.dispose();
    }
  });

  it('Task 5 (Expense Split): PARTIALLY_SUPPORTED — @Count/@Filter delete works, but 100/3 lacks exact cent remainder sum', async () => {
    const s = createRouteBSession();
    try {
      const r0 = s.render(OPENUI_EXPENSE_SPLIT_SOURCE, false);
      expect(r0.errors).toEqual([]);
      expect(s.findByPropId('split-count')?.props.value).toBe(3);
      // 33.33 * 3 = 99.99 != 100.00 (cannot distribute +0.01 remainder by index in @Each)
      const even = Number(s.findByPropId('split-even')?.props.value);
      expect(even).toBe(33.33);
      expect(Number((even * 3).toFixed(2))).toBe(99.99);

      // Can remove all existing members via @Filter -> zero-member protection works
      s.setBinding('$members', []);
      expect(s.findByPropId('split-count')?.props.value).toBe(0);
      expect(s.findByPropId('zero-member-alert')).not.toBeNull();
    } finally {
      s.dispose();
    }
  });

  it('Task 6 (Streaming State Preservation): PARTIALLY_SUPPORTED — view.isStreaming=true per official contract, yet non-pristine store.set preserves 200 across Batch 2', async () => {
    const s = createRouteBSession();
    try {
      // Batch 1 arrives with isStreaming=true
      const b1 = s.render(OPENUI_STREAMING_BUDGET_BATCHES[0], true);
      expect(b1.view.isStreaming).toBe(true); // official RendererView contract tells components to disable interactions
      expect(s.findByPropId('budget-slider')).not.toBeNull();
      expect(s.findByPropId('stream-metric-budget')).toBeNull();
      expect(s.getStateSnapshot()['$budget']).toBe(100);

      // When a custom Vue slider writes non-pristine store.set('$budget', 200) mid-stream:
      s.setBinding('$budget', 200);
      expect(s.getStateSnapshot()['$budget']).toBe(200);
      expect(s.findByPropId('live-budget-text')?.props.text).toBe(200);

      // Batch 2 arrives (stream completes) -> Store preserves non-pristine user value 200!
      const fullSource = OPENUI_STREAMING_BUDGET_BATCHES.join('');
      const b2 = s.render(fullSource, false);
      expect(b2.view.isStreaming).toBe(false);
      expect(s.getStateSnapshot()['$budget']).toBe(200);
      expect(s.findByPropId('stream-metric-budget')?.props.value).toBe(200);
      expect(s.findByPropId('stream-metric-per-person')?.props.value).toBe(50);
      expect(s.findByPropId('stream-metric-remaining')?.props.value).toBe(80);
    } finally {
      s.dispose();
    }
  });
});
