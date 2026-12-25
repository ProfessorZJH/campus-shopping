import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as VueRuntime from 'vue';
import { createSSRApp, h } from 'vue';
import { compileScript, parse as parseSfc } from 'vue/compiler-sfc';
import { renderToString } from 'vue/server-renderer';
import ts from 'typescript';
import {
  buildPatchEnvelope,
  createStateIdentity,
  CURRENT_PROTOCOL_VERSION,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  validateRenderInstruction,
  validateRenderPatchEnvelope,
} from '../protocol/index.ts';
import { compileResponseSource } from '../reference/compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import IuiProgress from '../../frontend/src/genui/iui/renderer/primitives/IuiProgress.vue';

function buildAuthority() {
  return {
    itemsBySku: {
      'sku-1': {
        skuId: 'sku-1',
        title: '东方树叶无糖乌龙茶',
        priceCent: 550,
        priceLabel: '¥5.50',
        available: 12,
        tradable: true,
      },
      'sku-2': {
        skuId: 'sku-2',
        title: '红烧牛肉面',
        priceCent: 650,
        priceLabel: '¥6.50',
        available: 8,
        tradable: true,
      },
    },
    items: [],
    citationsByDocId: {},
    defaultSkuIds: ['sku-1'],
    selectableSkuIds: ['sku-1', 'sku-2'],
    proposalQuantities: { 'sku-1': 1 },
    budgetMaxCent: 3000,
    headcount: 1,
    proposalId: 'prop-1',
    proposalStatus: 'PENDING',
  };
}

describe('syncProposalDraft optional budgetCent protocol & QuickJS sandbox', () => {
  it('stays 100% backwards-compatible when 2nd opts argument is omitted', async () => {
    const src = `
:::js
syncProposalDraft([{ skuId: "sku-1", quantity: 2 }]);
:::
<Stack variant="card">
  <Text text="ok" />
</Stack>
`;
    const identity = createStateIdentity({
      conversationId: 'c-budget-legacy',
      messageId: 'm-budget-legacy',
      instanceId: 'i-1',
    });
    const program = compileResponseSource({
      protocolVersion: CURRENT_PROTOCOL_VERSION.tag as typeof PROTOCOL_VERSION_TAG,
      identity,
      sourceId: 'src-budget-legacy',
      revision: 1,
      format: RESPONSE_FORMAT_VERSION,
      content: src,
      completed: true,
    });
    program.authority = buildAuthority();

    const host = await QuickJsSandboxHost.create();
    try {
      const res = host.loadProgram(program);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.proposalDraft).toEqual([{ skuId: 'sku-1', quantity: 2 }]);
      expect(res.value.proposalBudgetCent).toBeUndefined();
      expect(validateRenderInstruction(res.value).ok).toBe(true);

      const env = buildPatchEnvelope(res.value);
      expect(env.proposalDraft).toEqual([{ skuId: 'sku-1', quantity: 2 }]);
      expect(env.proposalBudgetCent).toBeUndefined();
      expect(validateRenderPatchEnvelope(env).ok).toBe(true);
    } finally {
      host.disposeAll();
    }
  });

  it('carries finite positive integer opts.budgetCent on RenderInstruction and RenderPatchEnvelope, and supports null clear', async () => {
    const src = `
:::js
const [budget, setBudget] = useState(4500);
syncProposalDraft([{ skuId: "sku-1", quantity: 2 }], { budgetCent: budget });
:::
<Stack variant="card">
  <Button label="下调预算" onClick={() => setBudget(2500)} />
  <Button label="清空预算" onClick={() => setBudget(null)} />
</Stack>
`;
    const identity = createStateIdentity({
      conversationId: 'c-budget-opt',
      messageId: 'm-budget-opt',
      instanceId: 'i-1',
    });
    const program = compileResponseSource({
      protocolVersion: CURRENT_PROTOCOL_VERSION.tag as typeof PROTOCOL_VERSION_TAG,
      identity,
      sourceId: 'src-budget-opt',
      revision: 1,
      format: RESPONSE_FORMAT_VERSION,
      content: src,
      completed: true,
    });
    program.authority = buildAuthority();

    const host = await QuickJsSandboxHost.create();
    try {
      const r0 = host.loadProgram(program);
      expect(r0.ok).toBe(true);
      if (!r0.ok) return;
      expect(r0.value.proposalBudgetCent).toBe(4500);
      expect(validateRenderInstruction(r0.value).ok).toBe(true);

      const env0 = buildPatchEnvelope(r0.value);
      expect(env0.proposalBudgetCent).toBe(4500);
      expect(validateRenderPatchEnvelope(env0).ok).toBe(true);

      // Click first button -> budget becomes 2500
      const evt1Id = r0.value.activeEventIds[0];
      const r1 = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: r0.value.programVersion,
        eventId: evt1Id,
        eventSequence: 1,
        dispatchedAt: Date.now(),
      });
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      expect(r1.value.proposalBudgetCent).toBe(2500);
      const env1 = buildPatchEnvelope(r1.value);
      expect(env1.proposalBudgetCent).toBe(2500);
      expect(validateRenderPatchEnvelope(env1).ok).toBe(true);

      // Click second button -> budget explicitly cleared to null
      const evt2Id = r1.value.activeEventIds[1];
      const r2 = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: r1.value.programVersion,
        eventId: evt2Id,
        eventSequence: 2,
        dispatchedAt: Date.now(),
      });
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      expect(r2.value.proposalBudgetCent).toBeNull();
      expect(validateRenderInstruction(r2.value).ok).toBe(true);
    } finally {
      host.disposeAll();
    }
  });

  it('rejects non-positive or non-integer proposalBudgetCent in validators', async () => {
    const src = `<Stack variant="card"><Text text="x" /></Stack>`;
    const identity = createStateIdentity({
      conversationId: 'c-budget-val',
      messageId: 'm-budget-val',
      instanceId: 'i-1',
    });
    const program = compileResponseSource({
      protocolVersion: CURRENT_PROTOCOL_VERSION.tag as typeof PROTOCOL_VERSION_TAG,
      identity,
      sourceId: 'src-budget-val',
      revision: 1,
      format: RESPONSE_FORMAT_VERSION,
      content: src,
      completed: true,
    });
    const host = await QuickJsSandboxHost.create();
    try {
      const r0 = host.loadProgram(program);
      expect(r0.ok).toBe(true);
      if (!r0.ok) return;

      for (const bad of [0, -100, 12.5, Number.NaN, '4500']) {
        const badInst = { ...r0.value, proposalBudgetCent: bad as unknown as number };
        expect(validateRenderInstruction(badInst).ok).toBe(false);

        const badEnv = { ...buildPatchEnvelope(r0.value), proposalBudgetCent: bad as unknown as number };
        expect(validateRenderPatchEnvelope(badEnv).ok).toBe(false);
      }
    } finally {
      host.disposeAll();
    }
  });
});

describe('IuiProgress honest >100% display', () => {
  it('displays uncapped percentage with 已超支, caps fill width at 100%, and forces danger tone when value > max', async () => {
    const app = createSSRApp({
      render: () =>
        h(IuiProgress, {
          id: 'budget-prog',
          label: '预算使用率',
          value: 102.2,
          max: 45,
          tone: 'success',
          showPercent: true,
        }),
    });
    const html = await renderToString(app);
    expect(html).toContain('227%');
    expect(html).toContain('已超支');
    expect(html).toContain('is-over');
    expect(html).toContain('iui-progress__pct');
    expect(html).toContain('iui-progress__fill--danger');
    expect(html).toContain('width:100%');
    expect(html).not.toContain('iui-progress__fill--success');
  });

  it('preserves caller tone and omits 已超支 when <= 100%', async () => {
    const app = createSSRApp({
      render: () =>
        h(IuiProgress, {
          id: 'budget-ok',
          label: '预算使用率',
          value: 30,
          max: 50,
          tone: 'success',
          showPercent: true,
        }),
    });
    const html = await renderToString(app);
    expect(html).toContain('60%');
    expect(html).not.toContain('已超支');
    expect(html).not.toContain('is-over');
    expect(html).toContain('iui-progress__fill--success');
    expect(html).toContain('width:60%');
  });
});

describe('IuiSlider drag throttling & unmount cleanup', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function loadSliderClientScript(onUnmountCollect: Array<() => void>) {
    const sliderPath = path.resolve(
      process.cwd(),
      '../frontend/src/genui/iui/renderer/primitives/IuiSlider.vue',
    );
    const raw = readFileSync(sliderPath, 'utf8');
    const { descriptor } = parseSfc(raw, { filename: sliderPath });
    const compiled = compileScript(descriptor, { id: 'iui_slider_test', inlineTemplate: false });
    const js = ts.transpileModule(compiled.content, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: sliderPath + '.ts',
    }).outputText;

    const mod = { exports: {} as Record<string, any> };
    const fn = new Function('require', 'module', 'exports', js);
    const vueStub = {
      ...VueRuntime,
      onBeforeUnmount: (cb: () => void) => onUnmountCollect.push(cb),
    };
    fn((spec: string) => {
      if (spec === 'vue') return vueStub;
      throw new Error(`Unexpected require: ${spec}`);
    }, mod, mod.exports);
    return mod.exports.default;
  }

  it('throttles rapid input drags with leading+trailing emits, flushes on change, and cancels timers on unmount', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T10:00:00.000Z'));

    const emitted: Array<[string, unknown]> = [];
    const unmountHooks: Array<() => void> = [];
    const SliderComp = loadSliderClientScript(unmountHooks);

    const state = SliderComp.setup(
      {
        id: 'budget-slider',
        label: '预算上限',
        min: 10,
        max: 100,
        step: 5,
        value: 30,
        unit: '元',
        disabled: false,
        showValue: true,
        inline: false,
        eventId: 'evt-slider',
      },
      {
        emit: (event: string, ...args: unknown[]) => {
          if (event === 'dispatch') {
            emitted.push([String(args[0]), args[1]]);
          }
        },
        expose: () => {},
      },
    );

    // Rapid 120Hz drag: 4 events within 24ms -> only leading edge (35) emits immediately
    state.onInput({ target: { value: '35' } } as unknown as Event);
    vi.advanceTimersByTime(8);
    state.onInput({ target: { value: '40' } } as unknown as Event);
    vi.advanceTimersByTime(8);
    state.onInput({ target: { value: '45' } } as unknown as Event);
    vi.advanceTimersByTime(8);
    state.onInput({ target: { value: '50' } } as unknown as Event);
    expect(emitted).toEqual([['evt-slider', 35]]);

    // Advance past 40ms window -> trailing edge emits latest value (50) once
    vi.advanceTimersByTime(25);
    expect(emitted).toEqual([
      ['evt-slider', 35],
      ['evt-slider', 50],
    ]);

    // Rapid drag followed by immediate @change -> flushes final value (65) without duplicate timer emit
    vi.advanceTimersByTime(50);
    state.onInput({ target: { value: '60' } } as unknown as Event);
    vi.advanceTimersByTime(10);
    state.onInput({ target: { value: '65' } } as unknown as Event);
    expect(emitted).toEqual([
      ['evt-slider', 35],
      ['evt-slider', 50],
      ['evt-slider', 60],
    ]);
    state.onChange({ target: { value: '65' } } as unknown as Event);
    expect(emitted).toEqual([
      ['evt-slider', 35],
      ['evt-slider', 50],
      ['evt-slider', 60],
      ['evt-slider', 65],
    ]);

    // Timer was cleared on change -> advancing time causes zero extra emits
    vi.advanceTimersByTime(200);
    expect(emitted.length).toBe(4);

    // Trigger another throttled drag and unmount before trailing timer fires -> zero stale emits
    state.onInput({ target: { value: '70' } } as unknown as Event);
    vi.advanceTimersByTime(10);
    state.onInput({ target: { value: '75' } } as unknown as Event);
    expect(emitted.length).toBe(5);
    expect(unmountHooks.length).toBe(1);
    unmountHooks[0]();
    vi.advanceTimersByTime(200);
    expect(emitted.length).toBe(5);
  });
});
