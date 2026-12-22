import { afterEach, describe, expect, it } from 'vitest';
import {
  createStateIdentity,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  type VNode,
} from '../protocol/index.ts';
import { compileCompleteSource } from '../compiler/index.ts';
import {
  findEventDescriptor,
  isContinuousInputEvent,
  parseEventId,
  resolveSemanticRebindEventId,
} from '../runtime/eventBinding.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { SandboxWorkerClient } from '../runtime/scheduler.ts';

function compileVersion(source: string, messageId: string, version: number) {
  const identity = createStateIdentity({ conversationId: 'race', messageId, stateNamespace: 'ns-race' });
  const res = compileCompleteSource({
    protocolVersion: PROTOCOL_VERSION_TAG,
    identity,
    sourceId: `src-${messageId}`,
    revision: version,
    format: RESPONSE_FORMAT_VERSION,
    content: source,
    completed: version >= 2,
  });
  return { identity, prog: { ...res.program, programVersion: version, sourceRevision: version } };
}

function textDump(root: VNode): string {
  const out: string[] = [];
  const walk = (n: VNode) => {
    for (const k of ['text', 'label', 'value', 'title'] as const) {
      if (n.props[k] !== undefined) out.push(String(n.props[k]));
    }
    n.children?.forEach(walk);
  };
  walk(root);
  return out.join(' | ');
}

describe('Phase 03 Version-Switch Race & Semantic Event Rebinding', () => {
  const hosts: QuickJsSandboxHost[] = [];
  afterEach(() => {
    for (const h of hosts) h.disposeAll();
    hosts.length = 0;
  });

  it('classifies continuous inputs vs discrete actions strictly', () => {
    expect(isContinuousInputEvent('Slider', 'onChange')).toBe(true);
    expect(isContinuousInputEvent('Input', 'onChange')).toBe(true);
    expect(isContinuousInputEvent('Input', 'onInput')).toBe(true);
    expect(isContinuousInputEvent('Select', 'onChange')).toBe(true);
    expect(isContinuousInputEvent('Checkbox', 'onChange')).toBe(true);

    // Discrete non-repeatable actions MUST NOT coalesce or blindly replay
    expect(isContinuousInputEvent('Button', 'onClick')).toBe(false);
    expect(isContinuousInputEvent('BarChart', 'onSelect')).toBe(false);

    expect(parseEventId('v12:blk-2:Slider:0.0:onChange')).toEqual({
      version: 12,
      nodeId: 'blk-2:Slider:0.0',
      eventName: 'onChange',
    });
  });

  it('rebinds ONLY when id, component, label, and eventName remain identical', () => {
    const oldTree: VNode = {
      id: 'root',
      component: 'Stack',
      props: {},
      children: [
        { id: 's1', component: 'Slider', props: { label: 'Celsius', value: 20 }, events: { onChange: 'v11:s1:onChange' } },
        { id: 'b1', component: 'Button', props: { label: 'Sell' }, events: { onClick: 'v11:b1:onClick' } },
      ],
    };
    const sliderDesc = findEventDescriptor(oldTree, 'v11:s1:onChange')!;
    const btnDesc = findEventDescriptor(oldTree, 'v11:b1:onClick')!;

    // Same semantic slider on v12 -> ALLOWED
    const sameTree: VNode = {
      id: 'root',
      component: 'Stack',
      props: {},
      children: [
        { id: 's1', component: 'Slider', props: { label: 'Celsius', value: 20 }, events: { onChange: 'v12:s1:onChange' } },
        { id: 'b1', component: 'Button', props: { label: 'Sell' }, events: { onClick: 'v12:b1:onClick' } },
      ],
    };
    expect(resolveSemanticRebindEventId(sameTree, sliderDesc)).toBe('v12:s1:onChange');
    // Discrete button click MUST NOT auto-rebind
    expect(resolveSemanticRebindEventId(sameTree, btnDesc)).toBeNull();

    // Deleted slider -> REFUSED
    const deletedTree: VNode = { id: 'root', component: 'Stack', props: {}, children: [] };
    expect(resolveSemanticRebindEventId(deletedTree, sliderDesc)).toBeNull();

    // Replaced component (Slider -> Input) -> REFUSED
    const replacedTree: VNode = {
      id: 'root',
      component: 'Stack',
      props: {},
      children: [
        { id: 's1', component: 'Input', props: { label: 'Celsius', value: '20' }, events: { onChange: 'v12:s1:onChange' } },
      ],
    };
    expect(resolveSemanticRebindEventId(replacedTree, sliderDesc)).toBeNull();

    // Semantic label changed (Celsius -> Volume) -> REFUSED
    const relabeledTree: VNode = {
      id: 'root',
      component: 'Stack',
      props: {},
      children: [
        { id: 's1', component: 'Slider', props: { label: 'Volume', value: 20 }, events: { onChange: 'v12:s1:onChange' } },
      ],
    };
    expect(resolveSemanticRebindEventId(relabeledTree, sliderDesc)).toBeNull();
  });

  it('keeps REVOKED_EVENT_VERSION strictly enforced in QuickJS while semantic rebind preserves Celsius=100', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const v1Src = `:::js\nconst [c, setC] = useState(20);\n:::\n<Stack>\n  <Slider label="Celsius" min={-40} max={120} value={c} onChange={(v) => setC(v)} />\n  <Text>{"C=" + c + " F=" + Math.round((c * 9) / 5 + 32)}</Text>\n</Stack>`;
    const v2Src = `${v1Src}\n<Badge tone="info">streamed-tail</Badge>`;

    const { identity, prog: p1 } = compileVersion(v1Src, 'temp-race', 1);
    const { prog: p2 } = compileVersion(v2Src, 'temp-race', 2);

    const r1 = host.loadProgram(p1);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const findSlider = (n: VNode): VNode | undefined =>
      n.component === 'Slider' ? n : n.children?.map(findSlider).find(Boolean);
    const oldEventId = findSlider(r1.value.tree)!.events!.onChange;
    const desc = findEventDescriptor(r1.value.tree, oldEventId)!;

    // Program advances to v2 while user's v1 slider event is in-flight
    const r2 = host.loadProgram(p2);
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;

    // Raw stale v1 event MUST still be rejected by QuickJS (security check untouched!)
    const rawStale = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: oldEventId,
      eventSequence: 1,
      dispatchedAt: Date.now(),
      payload: 100,
    });
    expect(rawStale.ok).toBe(false);
    if (!rawStale.ok) expect(rawStale.error.errorCode).toBe('REVOKED_EVENT_VERSION');

    // Host semantic rebind maps safely to v2 Slider -> preserves 100 C / 212 F!
    const reboundId = resolveSemanticRebindEventId(r2.value.tree, desc);
    expect(reboundId).toBeTruthy();
    const rApplied = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 2,
      eventId: reboundId!,
      eventSequence: 2,
      dispatchedAt: Date.now(),
      payload: 100,
    });
    expect(rApplied.ok).toBe(true);
    if (rApplied.ok) {
      expect(textDump(rApplied.value.tree)).toContain('C=100 F=212');
    }
  });

  it('coalesces continuous input events in scheduler queue while preserving every discrete click', async () => {
    const client = new SandboxWorkerClient({ maxWorkers: 1 });
    const id = createStateIdentity({ conversationId: 'coal', messageId: 'm-coal', stateNamespace: 'ns-c' });
    const internal = client as unknown as {
      slots: { interactive: { inFlight: unknown; queue: Array<{ coalesceKey?: string; payload: { type: string; dispatch?: { payload?: unknown } } }> } };
      pumpSlot: () => void;
    };
    // Hold slot busy so enqueued tasks stay inspectable in priority queue
    internal.slots.interactive.inFlight = { task: {}, timer: setTimeout(() => {}, 10000) };
    internal.pumpSlot = () => {};

    const pending = [
      client.dispatchEvent(
        { protocolVersion: PROTOCOL_VERSION_TAG, identity: id, programVersion: 1, eventId: 'v1:s1:onChange', eventSequence: 1, dispatchedAt: 1, payload: 20 },
        { coalesceKey: 's1:onChange' },
      ),
      client.dispatchEvent(
        { protocolVersion: PROTOCOL_VERSION_TAG, identity: id, programVersion: 1, eventId: 'v1:s1:onChange', eventSequence: 2, dispatchedAt: 2, payload: 60 },
        { coalesceKey: 's1:onChange' },
      ),
      client.dispatchEvent(
        { protocolVersion: PROTOCOL_VERSION_TAG, identity: id, programVersion: 1, eventId: 'v1:s1:onChange', eventSequence: 3, dispatchedAt: 3, payload: 100 },
        { coalesceKey: 's1:onChange' },
      ),
      // Discrete clicks (NO coalesceKey) MUST remain 3 distinct entries!
      client.dispatchEvent({ protocolVersion: PROTOCOL_VERSION_TAG, identity: id, programVersion: 1, eventId: 'v1:b1:onClick', eventSequence: 4, dispatchedAt: 4 }),
      client.dispatchEvent({ protocolVersion: PROTOCOL_VERSION_TAG, identity: id, programVersion: 1, eventId: 'v1:b1:onClick', eventSequence: 5, dispatchedAt: 5 }),
      client.dispatchEvent({ protocolVersion: PROTOCOL_VERSION_TAG, identity: id, programVersion: 1, eventId: 'v1:b1:onClick', eventSequence: 6, dispatchedAt: 6 }),
    ];

    const queue = internal.slots.interactive.queue;
    expect(queue.length).toBe(4); // 1 coalesced slider (value=100) + 3 discrete clicks
    expect(queue[0].payload.dispatch?.payload).toBe(100);
    expect(client.getTelemetry().coalescedUpdates).toBe(2);
    client.terminate();
    await Promise.allSettled(pending);
  });
});
