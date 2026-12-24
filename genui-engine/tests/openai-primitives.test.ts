import { describe, expect, it } from 'vitest';
import {
  ALLOWED_COMPONENTS,
  COMPONENT_ALLOWED_EVENTS,
  COMPONENT_ALLOWED_PROPS,
  createStateIdentity,
  CURRENT_PROTOCOL_VERSION,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  validateRenderInstruction,
  type VNode,
} from '../protocol/index.ts';
import { buildCatalogSummary, buildGenerationSystemPrompt } from '../generation/promptContract.ts';
import { compileResponseSource } from '../reference/compiler/index.ts';
import { QuickJsSandboxHost } from '../reference/runtime/quickjsSandbox.ts';

function findComponent(node: VNode | undefined, name: string): VNode | null {
  if (!node) return null;
  if (node.component === name) return node;
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      const hit = findComponent(c, name);
      if (hit) return hit;
    }
  }
  return null;
}

describe('OpenAI-level Strong-Default Primitives (24 components)', () => {
  it('registers all 7 new primitives consistently in catalog and dynamic prompt', () => {
    const added = [
      'LineChart',
      'DonutChart',
      'Table',
      'Tabs',
      'Switch',
      'SegmentedProgress',
      'Timer',
    ] as const;
    for (const name of added) {
      expect(ALLOWED_COMPONENTS).toContain(name);
      expect(COMPONENT_ALLOWED_PROPS[name].size).toBeGreaterThan(0);
    }
    expect(COMPONENT_ALLOWED_EVENTS.Timer.has('onComplete')).toBe(true);
    expect(COMPONENT_ALLOWED_EVENTS.Timer.has('onSkip')).toBe(true);
    expect(COMPONENT_ALLOWED_EVENTS.Tabs.has('onChange')).toBe(true);
    expect(COMPONENT_ALLOWED_EVENTS.Switch.has('onChange')).toBe(true);
    expect(COMPONENT_ALLOWED_PROPS.Metric.has('tone')).toBe(true);

    const prompt = buildGenerationSystemPrompt();
    const summary = buildCatalogSummary();
    expect(summary.length).toBe(ALLOWED_COMPONENTS.length);
    for (const name of added) {
      expect(prompt).toContain(`<${name}>`);
    }
  });

  it('executes Timer, SegmentedProgress, Tabs, Switch, LineChart, DonutChart, and Table in QuickJS with real event transitions', async () => {
    const src = `
:::js
const [mode, setMode] = useState("focus");
const [autoRest, setAutoRest] = useState(true);
const [done, setDone] = useState(0);
const dur = mode === "focus" ? 1500 : 300;
:::

<Stack variant="card">
  <Tabs
    options={[{ label: "专注工作", value: "focus" }, { label: "休息放松", value: "break" }]}
    value={mode}
    onChange={(v) => setMode(v)}
  />
  <Timer
    label={mode === "focus" ? "FOCUS TIME" : "BREAK TIME"}
    durationSec={dur}
    mode={mode}
    resetKey={mode + "-" + done}
    onComplete={() => {
      if (mode === "focus") {
        setDone(done + 1);
        setMode("break");
      } else {
        setMode("focus");
      }
    }}
    onSkip={() => setMode(mode === "focus" ? "break" : "focus")}
  />
  <SegmentedProgress label="本次专注计划" total={4} completed={done} currentProgress={25} unit="轮" />
  <Switch label="自动切换休息" checked={autoRest} onChange={(v) => setAutoRest(v)} />
  <Metric label="已完成" value={done + " 轮"} tone="success" />
  <LineChart title="成长趋势" labels={["Y1", "Y2"]} series={[{ name: "总额", values: [100, 125] }]} />
  <DonutChart title="占比" items={[{ label: "专注", value: 25 }, { label: "休息", value: 5 }]} />
  <Table title="计划表" columns={["轮次", "状态"]} rows={[["第 1 轮", done > 0 ? "已完成" : "进行中"]]} />
</Stack>
`;
    const identity = createStateIdentity({
      conversationId: 'c-prim',
      messageId: 'm-prim',
      instanceId: 'i-prim',
      stateNamespace: 'ns-prim',
    });
    const program = compileResponseSource({
      protocolVersion: CURRENT_PROTOCOL_VERSION.tag as typeof PROTOCOL_VERSION_TAG,
      identity,
      sourceId: 'src-openai-prim',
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
      expect(validateRenderInstruction(r0.value).ok).toBe(true);

      const timerNode = findComponent(r0.value.tree, 'Timer');
      const tabsNode = findComponent(r0.value.tree, 'Tabs');
      const switchNode = findComponent(r0.value.tree, 'Switch');
      expect(timerNode?.props.durationSec).toBe(1500);
      expect(timerNode?.events?.onComplete).toBeTruthy();
      expect(tabsNode?.events?.onChange).toBeTruthy();
      expect(switchNode?.events?.onChange).toBeTruthy();

      // Trigger Timer.onComplete -> done=1, mode="break" (300s)
      const r1 = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: program.programVersion,
        eventId: timerNode!.events!.onComplete,
        eventSequence: 1,
        dispatchedAt: Date.now(),
        payload: { mode: 'focus' },
      });
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      expect(findComponent(r1.value.tree, 'Timer')?.props.durationSec).toBe(300);
      expect(findComponent(r1.value.tree, 'SegmentedProgress')?.props.completed).toBe(1);
      const tableRows = findComponent(r1.value.tree, 'Table')?.props.rows as string[][];
      expect(tableRows[0][1]).toBe('已完成');

      // Trigger Switch.onChange -> false
      const swEvent = findComponent(r1.value.tree, 'Switch')!.events!.onChange;
      const r2 = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: program.programVersion,
        eventId: swEvent,
        eventSequence: 2,
        dispatchedAt: Date.now(),
        payload: false,
      });
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      expect(findComponent(r2.value.tree, 'Switch')?.props.checked).toBe(false);
    } finally {
      host.disposeAll();
    }
  });

  it('still hard-blocks forbidden props on Metric', () => {
    const identity = createStateIdentity({
      conversationId: 'c-sec',
      messageId: 'm-sec',
      instanceId: 'i-sec',
      stateNamespace: 'ns-sec',
    });
    const bad = validateRenderInstruction({
      kind: 'render_instruction',
      protocolVersion: CURRENT_PROTOCOL_VERSION.tag,
      identity,
      programVersion: 1,
      renderSequence: 1,
      executionMs: 1,
      tree: {
        id: 'root',
        component: 'Metric',
        props: { label: 'X', value: '1', dangerouslySetInnerHTML: '<img src=x>' },
      },
    } as any);
    expect(bad.ok).toBe(false);
  });
});
