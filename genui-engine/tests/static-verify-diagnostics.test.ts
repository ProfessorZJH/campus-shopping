import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ALLOWED_COMPONENTS,
  COMPONENT_ALLOWED_EVENTS,
  COMPONENT_ALLOWED_PROPS,
  createStateIdentity,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  validateRenderTree,
} from '../protocol/index.ts';
import { compileCompleteSource } from '../compiler/index.ts';
import { staticVerifyCompiledProgram } from '../compiler/staticVerify.ts';
import { SandboxWorkerClient } from '../runtime/scheduler.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';

function wrapProgram(body: string): string {
  return `function __render(__h, __push, useState, __CATALOG__) {\n${body}\n}`;
}

describe('staticVerify AST precision diagnostics, chart catalog props & scheduler warmup', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('never executes model-authored JS (executesModelJs === false) even on side-effecting payloads', () => {
    const marker = '__TRACK3_STATIC_VERIFY_EXECUTED__';
    (globalThis as Record<string, unknown>)[marker] = false;
    const code = wrapProgram(
      `  const boom = (() => { throw new Error("MUST_NOT_RUN"); })();\n  __push(__h("Text", "t1", { text: String(boom) }));`,
    );
    const res = staticVerifyCompiledProgram(code);
    expect(res.executesModelJs).toBe(false);
    expect(res.ok).toBe(true);
    expect((globalThis as Record<string, unknown>)[marker]).toBe(false);
    delete (globalThis as Record<string, unknown>)[marker];
  });

  it('extracts exact 1-based line/column and 1-line code excerpt on Babel SYNTAX_ERROR', () => {
    const broken = [
      'function __render(__h, __push) {',
      '  const items = [1, 2, ];',
      '  const brokenToken = (1 + * 2);',
      '  __push(__h("Text", "t1", { text: String(brokenToken) }));',
      '}',
    ].join('\n');

    const res = staticVerifyCompiledProgram(broken);
    expect(res.ok).toBe(false);
    expect(res.executesModelJs).toBe(false);
    expect(res.errorCode).toBe('SYNTAX_ERROR');
    expect(res.issues).toHaveLength(1);
    expect(res.issues[0].line).toBe(3);
    expect(res.issues[0].column).toBe(28);
    expect(res.issues[0].message).toContain('const brokenToken = (1 + * 2);');
    expect(res.issues[0].suggestion).toBeTruthy();
    expect(res.message).toMatch(/^\[L3:C28\] /);
    expect(res.message).toContain('Excerpt: const brokenToken = (1 + * 2);');
    expect(res.message).toContain('Hint:');
  });

  it('reports exact line/column and closest lexical or sandbox global identifier match', () => {
    const code = [
      'function __render(__h, __push, useState, __CATALOG__) {',
      '  const [budgetCent, setBudgetCent] = useState(2500);',
      '  const label = formatCNY(budgtCent);',
      '  const list = __catalog__.items;',
      '  __push(__h("Text", "t1", { text: label + list.length }));',
      '}',
    ].join('\n');

    const res = staticVerifyCompiledProgram(code);
    expect(res.ok).toBe(false);
    expect(res.executesModelJs).toBe(false);
    expect(res.errorCode).toBe('UNDECLARED_IDENTIFIER');
    expect(res.issues).toHaveLength(3);

    const [fnIssue, varIssue, catIssue] = res.issues;
    expect(fnIssue.line).toBe(3);
    expect(fnIssue.column).toBe(17);
    expect(fnIssue.suggestion).toContain('Did you mean "formatCny"?');

    expect(varIssue.line).toBe(3);
    expect(varIssue.column).toBe(27);
    expect(varIssue.suggestion).toContain('Did you mean "budgetCent"?');

    expect(catIssue.line).toBe(4);
    expect(catIssue.column).toBe(16);
    expect(catIssue.suggestion).toContain('Did you mean "__CATALOG__"?');
  });

  it('provides targeted React hook guidance for useEffect/useMemo/useRef/useCallback and invalid useState patterns', () => {
    const hookCode = wrapProgram(
      [
        '  useEffect(() => {}, []);',
        '  const memoVal = useMemo(() => 42, []);',
        '  const refObj = useRef(null);',
        '  const cb = useCallback(() => {}, []);',
        '  __push(__h("Text", "t1", { text: String(memoVal) + String( Boolean(refObj && cb) ) }));',
      ].join('\n'),
    );

    const res = staticVerifyCompiledProgram(hookCode);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('UNDECLARED_IDENTIFIER');
    expect(res.issues).toHaveLength(4);
    for (const issue of res.issues) {
      expect(issue.suggestion).toContain(
        'React hooks like useEffect/useMemo/useRef are not available; compute derived values directly in :::js and use useState(initialValue) for state.',
      );
    }

    // Invalid non-array useState destructuring is caught with hook guidance
    const badUseState = wrapProgram(
      '  const stateObj = useState(0);\n  __push(__h("Text", "t1", { text: String(stateObj) }));',
    );
    const badStateRes = staticVerifyCompiledProgram(badUseState);
    expect(badStateRes.ok).toBe(false);
    expect(badStateRes.errorCode).toBe('UNDECLARED_IDENTIFIER');
    expect(badStateRes.issues[0].suggestion).toContain('useState(initialValue)');
  });

  it('suggests closest allowed primitives on DISALLOWED_COMPONENT and closest props + allowed prop list on DISALLOWED_PROP', () => {
    const compChecks: Array<[string, string]> = [
      ['div', '<Box>'],
      ['Card', '<Box'],
      ['span', '<Text'],
      ['Image', '<Media skuId={...} />'],
      ['ScatterChart', '<LineChart mode="quadrant"'],
      ['QuadrantChart', '<LineChart mode="quadrant"'],
      ['Barchart', 'Did you mean <BarChart>?'],
    ];

    for (const [badComp, expectedHint] of compChecks) {
      const r = staticVerifyCompiledProgram(wrapProgram(`  __push(__h("${badComp}", "n1", {}));`));
      expect(r.ok).toBe(false);
      expect(r.errorCode).toBe('DISALLOWED_COMPONENT');
      expect(r.issues[0].line).toBe(2);
      expect(r.issues[0].column).toBeGreaterThan(1);
      expect(r.issues[0].suggestion).toContain(expectedHint);
    }

    // Prop diagnostics: className on Box, data on LineChart, onClick on Slider, typo prop on Button
    const boxStyleRes = staticVerifyCompiledProgram(
      wrapProgram('  __push(__h("Box", "b1", { className: "card" }));'),
    );
    expect(boxStyleRes.ok).toBe(false);
    expect(boxStyleRes.errorCode).toBe('DISALLOWED_PROP');
    expect(boxStyleRes.issues[0].suggestion).toContain('<Box> layout props');
    expect(boxStyleRes.issues[0].suggestion).toContain('Allowed props on <Box>:');

    const chartDataRes = staticVerifyCompiledProgram(
      wrapProgram('  __push(__h("LineChart", "lc1", { data: [] }));'),
    );
    expect(chartDataRes.ok).toBe(false);
    expect(chartDataRes.errorCode).toBe('DISALLOWED_PROP');
    expect(chartDataRes.issues[0].suggestion).toContain('points');
    expect(chartDataRes.issues[0].suggestion).toContain('Allowed props on <LineChart>:');

    const sliderEvtRes = staticVerifyCompiledProgram(
      wrapProgram('  __push(__h("Slider", "s1", { onClick: "evt" }));'),
    );
    expect(sliderEvtRes.ok).toBe(false);
    expect(sliderEvtRes.errorCode).toBe('DISALLOWED_PROP');
    expect(sliderEvtRes.issues[0].suggestion).toContain('"onChange"');
    expect(sliderEvtRes.issues[0].suggestion).toContain('Allowed props on <Slider>:');

    const btnEvtRes = staticVerifyCompiledProgram(
      wrapProgram('  __push(__h("Button", "btn1", { onSelect: "evt", lable: "Buy" }));'),
    );
    expect(btnEvtRes.ok).toBe(false);
    expect(btnEvtRes.errorCode).toBe('DISALLOWED_PROP');
    expect(btnEvtRes.issues[0].suggestion).toContain('"onClick"');
    expect(btnEvtRes.issues[1].suggestion).toContain('Did you mean "label"?');
    expect(btnEvtRes.issues[1].suggestion).toContain('Allowed props on <Button>:');
  });

  it('formats multi-error StaticVerifyResult.message with [L:C], Hint, and up to 3 errors via "; Also:"', () => {
    const multiErrCode = [
      'function __render(__h, __push) {',
      '  const a = fetch("/evil");',
      '  __push(__h("ScatterChart", "c1", {}));',
      '  __push(__h("Box", "b1", { style: "color:red" }));',
      '  __push(__h("Text", "t1", { text: String(a) + unknownExtra }));',
      '}',
    ].join('\n');

    const res = staticVerifyCompiledProgram(multiErrCode);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('FORBIDDEN_GLOBAL');
    expect(res.issues.filter((i) => i.severity === 'error')).toHaveLength(4);
    expect(res.message).toMatch(/^\[L2:C13\] Forbidden global "fetch"/);
    expect(res.message).toContain('Hint:');
    expect(res.message).toContain('; Also: [L3:');
    expect(res.message).toContain('Component <ScatterChart>');
    expect(res.message).toContain('; Also: [L4:');
    expect(res.message).toContain('Prop "style" is not allowed on <Box>.');
    expect(res.message).toContain('(+1 more)');
  });

  it('extends LineChart quadrant props, BarChart/DonutChart convenience props, and chart onSelect/onClick events without altering ALLOWED_COMPONENTS', async () => {
    expect(ALLOWED_COMPONENTS).toHaveLength(40);

    const lineQuadrantProps = [
      'mode',
      'variant',
      'points',
      'xLabel',
      'yLabel',
      'xThreshold',
      'yThreshold',
      'xMin',
      'xMax',
      'yMin',
      'yMax',
      'quadrantLabels',
    ];
    for (const p of lineQuadrantProps) {
      expect(COMPONENT_ALLOWED_PROPS.LineChart.has(p), `LineChart prop ${p}`).toBe(true);
    }
    for (const p of ['subtitle', 'prefix', 'height']) {
      expect(COMPONENT_ALLOWED_PROPS.BarChart.has(p), `BarChart prop ${p}`).toBe(true);
    }
    for (const p of ['subtitle', 'height', 'selectedLabel']) {
      expect(COMPONENT_ALLOWED_PROPS.DonutChart.has(p), `DonutChart prop ${p}`).toBe(true);
    }
    for (const chart of ['BarChart', 'LineChart', 'DonutChart'] as const) {
      expect(COMPONENT_ALLOWED_EVENTS[chart].has('onSelect'), `${chart} onSelect`).toBe(true);
      expect(COMPONENT_ALLOWED_EVENTS[chart].has('onClick'), `${chart} onClick`).toBe(true);
    }

    const identity = createStateIdentity({
      conversationId: 'c-chart-quad',
      messageId: 'm-chart-quad',
      instanceId: 'i-1',
    });
    const source = `
:::js
const [picked, setPicked] = useState("sku-1");
const pts = [
  { id: "sku-1", label: "无糖乌龙", x: 5.5, y: 92 },
  { id: "sku-2", label: "气泡水", x: 4.0, y: 85 },
];
:::
<Stack gap={12}>
  <LineChart
    title="性价比象限"
    subtitle="价格 vs 好评"
    mode="quadrant"
    variant="scatter"
    points={pts}
    xLabel="价格(元)"
    yLabel="评分"
    xThreshold={5}
    yThreshold={88}
    xMin={0}
    xMax={10}
    yMin={60}
    yMax={100}
    quadrantLabels={["高分低价", "高分高价", "低分低价", "低分高价"]}
    height={220}
    onSelect={(p) => setPicked(String(p))}
  />
  <BarChart
    title="销量对比"
    subtitle="近7日"
    prefix="¥"
    height={160}
    items={[{ label: "乌龙", value: 120 }]}
    onClick={(p) => setPicked(String(p))}
  />
  <DonutChart
    title="预算占比"
    subtitle="按品类"
    height={180}
    selectedLabel={picked}
    items={[{ label: "饮品", value: 60 }]}
    onSelect={(p) => setPicked(String(p))}
  />
</Stack>
`;
    const compiled = compileCompleteSource({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      sourceId: 'src-quad',
      revision: 1,
      format: RESPONSE_FORMAT_VERSION,
      content: source,
      completed: true,
    });
    const verified = staticVerifyCompiledProgram(compiled.program.code);
    expect(verified.ok).toBe(true);
    expect(verified.issues).toEqual([]);
    expect(verified.executesModelJs).toBe(false);

    const host = await QuickJsSandboxHost.create();
    try {
      const loaded = host.loadProgram(compiled.program);
      expect(loaded.ok).toBe(true);
      if (loaded.ok) {
        expect(validateRenderTree(loaded.value.tree).ok).toBe(true);
        expect(loaded.value.activeEventIds).toHaveLength(3);
      }
    } finally {
      host.disposeAll();
    }
  });

  it('SandboxWorkerClient.warmup() safely no-ops without Worker and idempotently pre-boots lanes when Worker exists', async () => {
    // 1. Node environment without global Worker -> safe immediate no-op
    expect(typeof Worker).toBe('undefined');
    const nodeClient = new SandboxWorkerClient({ maxWorkers: 2 });
    await expect(nodeClient.warmup()).resolves.toBeUndefined();
    expect(nodeClient.getTelemetry().activeWorkers).toBe(0);
    nodeClient.terminate();

    // 2. Browser environment with mock Worker -> initializes both interactive & streaming lanes idempotently
    let constructedWorkers = 0;
    let initRequests = 0;
    class MockWorker {
      private messageListeners: Array<(ev: MessageEvent) => void> = [];

      constructor(_url: string | URL, _opts?: WorkerOptions) {
        constructedWorkers += 1;
      }

      addEventListener(type: string, listener: (ev: MessageEvent) => void): void {
        if (type === 'message') {
          this.messageListeners.push(listener);
        }
      }

      postMessage(msg: { id: number; type: string }): void {
        if (msg.type === 'init') {
          initRequests += 1;
        }
        queueMicrotask(() => {
          for (const fn of this.messageListeners) {
            fn({
              data: {
                id: msg.id,
                ok: true,
                data: { ready: true },
                workerStats: { activeIsolates: 0, cumulativeIsolates: 0 },
              },
            } as MessageEvent);
          }
        });
      }

      terminate(): void {}
    }

    vi.stubGlobal('Worker', MockWorker);

    const dualClient = new SandboxWorkerClient({ maxWorkers: 2 });
    await Promise.all([dualClient.warmup(), dualClient.warmup()]);
    expect(constructedWorkers).toBe(2);
    expect(initRequests).toBe(2);
    expect(dualClient.getTelemetry().activeWorkers).toBe(2);

    // Calling warmup() again when workers are already active is a zero-IPC no-op
    await dualClient.warmup();
    expect(constructedWorkers).toBe(2);
    expect(initRequests).toBe(2);
    dualClient.terminate();

    // Single-worker configuration warms only the interactive lane
    constructedWorkers = 0;
    initRequests = 0;
    const singleClient = new SandboxWorkerClient({ maxWorkers: 1 });
    await singleClient.warmup();
    expect(constructedWorkers).toBe(1);
    expect(initRequests).toBe(1);
    expect(singleClient.getTelemetry().activeWorkers).toBe(1);
    singleClient.terminate();
  });
});
