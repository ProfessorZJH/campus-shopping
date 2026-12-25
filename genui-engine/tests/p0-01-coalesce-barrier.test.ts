import { afterEach, describe, expect, it } from 'vitest';
import {
  createStateIdentity,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  type VNode,
} from '../protocol/index.ts';
import { compileCompleteSource } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { SandboxWorkerClient } from '../runtime/scheduler.ts';
import { MessageCausalQueue } from '../runtime/eventQueue.ts';
import {
  computeHandlerSignature,
  extractProgramBlockFingerprints,
  findEventDescriptor,
  resolveSafeDiscreteBindEventId,
  resolveSemanticRebindEventId,
} from '../runtime/eventBinding.ts';

function compileBudget(source: string, messageId: string, version: number) {
  const identity = createStateIdentity({ conversationId: 'p0-01', messageId, stateNamespace: `ns-${messageId}` });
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

function findNode(root: VNode, predicate: (n: VNode) => boolean): VNode | undefined {
  if (predicate(root)) return root;
  for (const child of root.children ?? []) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return undefined;
}

function metricValue(root: VNode, label: string): string | undefined {
  return findNode(root, (n) => n.component === 'Metric' && n.props.label === label)?.props.value as string | undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const BUDGET_CONFIRM_SRC = `## Budget Confirm Guard

:::js
const [budget, setBudget] = useState(100);
const [confirmed, setConfirmed] = useState(0);
:::

<Stack variant="card" padding={12} gap={8}>
  <Slider label="Budget" min={50} max={500} step={10} value={budget} onChange={(v) => setBudget(v)} />
  <Button label="Confirm Budget" onClick={() => setConfirmed(budget)} />
  <Metric label="Current Budget" value={String(budget)} />
  <Metric label="Confirmed Budget" value={String(confirmed)} />
</Stack>`;

describe('P0-01: Cross-discrete-event coalescing barrier', () => {
  const hosts: QuickJsSandboxHost[] = [];
  afterEach(() => {
    for (const h of hosts) h.disposeAll();
    hosts.length = 0;
  });

  it('MessageCausalQueue never merges continuous inputs across a discrete barrier', async () => {
    const q = new MessageCausalQueue<number>();
    const executed: string[] = [];

    // Gate first task so subsequent enqueues pile up synchronously behind it
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const p0 = q.enqueueBarrier(async () => {
      await gate;
      executed.push('init');
    });

    // Exact P0-01 sequence: 100 -> 180 -> click -> 300 -> 420
    const p1 = q.enqueueContinuous('slider:onChange', 1, 100, async (v) => {
      executed.push(`slider:${v}`);
    });
    const p2 = q.enqueueContinuous('slider:onChange', 1, 180, async (v) => {
      executed.push(`slider:${v}`);
    });
    const p3 = q.enqueueBarrier(async () => {
      executed.push('click:confirm');
    });
    const p4 = q.enqueueContinuous('slider:onChange', 1, 300, async (v) => {
      executed.push(`slider:${v}`);
    });
    const p5 = q.enqueueContinuous('slider:onChange', 1, 420, async (v) => {
      executed.push(`slider:${v}`);
    });

    expect(p1.coalesced).toBe(false);
    expect(p2.coalesced).toBe(true); // 100 -> 180 safely merged before click
    expect(p4.coalesced).toBe(false); // MUST NOT merge back across click!
    expect(p5.coalesced).toBe(true); // 300 -> 420 safely merged after click

    releaseGate();
    await Promise.all([p0, p1.promise, p2.promise, p3, p4.promise, p5.promise]);

    expect(executed).toEqual(['init', 'slider:180', 'click:confirm', 'slider:420']);
    expect(q.getStats().coalesced).toBe(2);
  });

  it('MessageCausalQueue never reorders one continuous control across another continuous control', async () => {
    const q = new MessageCausalQueue<number>();
    const executed: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const p0 = q.enqueueBarrier(async () => {
      await gate;
    });
    const a1 = q.enqueueContinuous('sliderA:onChange', 1, 10, async (v) => { executed.push(`A:${v}`); });
    const b1 = q.enqueueContinuous('sliderB:onChange', 1, 20, async (v) => { executed.push(`B:${v}`); });
    const a2 = q.enqueueContinuous('sliderA:onChange', 1, 30, async (v) => { executed.push(`A:${v}`); });
    const c1 = q.enqueueBarrier(async () => { executed.push('click'); });

    expect(a1.coalesced).toBe(false);
    expect(b1.coalesced).toBe(false);
    expect(a2.coalesced).toBe(false); // must NOT coalesce past sliderB!

    release();
    await Promise.all([p0, a1.promise, b1.promise, a2.promise, c1]);
    expect(executed).toEqual(['A:10', 'B:20', 'A:30', 'click']);
  });

  it('SandboxWorkerClient queue preserves [180, click, 420] order and never coalesces across discrete events', async () => {
    const client = new SandboxWorkerClient({ maxWorkers: 1 });
    const id = createStateIdentity({ conversationId: 'p0-01', messageId: 'm-sched', stateNamespace: 'ns-sched' });
    const internal = client as unknown as {
      slots: {
        interactive: {
          inFlight: unknown;
          queue: Array<{
            orderSeq: number;
            coalesceKey?: string;
            payload: { type: string; dispatch?: { eventId: string; payload?: unknown } };
          }>;
        };
      };
      pumpSlot: () => void;
    };
    internal.slots.interactive.inFlight = { task: {}, timer: setTimeout(() => {}, 10000) };
    internal.pumpSlot = () => {};

    const pending = [
      client.dispatchEvent(
        { protocolVersion: PROTOCOL_VERSION_TAG, identity: id, programVersion: 1, eventId: 'v1:s1:onChange', eventSequence: 1, dispatchedAt: 1, payload: 100 },
        { coalesceKey: 's1:onChange' },
      ),
      client.dispatchEvent(
        { protocolVersion: PROTOCOL_VERSION_TAG, identity: id, programVersion: 1, eventId: 'v1:s1:onChange', eventSequence: 2, dispatchedAt: 2, payload: 180 },
        { coalesceKey: 's1:onChange' },
      ),
      // Hard discrete barrier
      client.dispatchEvent({ protocolVersion: PROTOCOL_VERSION_TAG, identity: id, programVersion: 1, eventId: 'v1:b1:onClick', eventSequence: 3, dispatchedAt: 3 }),
      // Must start a NEW tail after click!
      client.dispatchEvent(
        { protocolVersion: PROTOCOL_VERSION_TAG, identity: id, programVersion: 1, eventId: 'v1:s1:onChange', eventSequence: 4, dispatchedAt: 4, payload: 300 },
        { coalesceKey: 's1:onChange' },
      ),
      client.dispatchEvent(
        { protocolVersion: PROTOCOL_VERSION_TAG, identity: id, programVersion: 1, eventId: 'v1:s1:onChange', eventSequence: 5, dispatchedAt: 5, payload: 420 },
        { coalesceKey: 's1:onChange' },
      ),
    ];

    const queue = internal.slots.interactive.queue;
    expect(queue.length).toBe(3);
    expect(queue[0].payload.dispatch?.eventId).toBe('v1:s1:onChange');
    expect(queue[0].payload.dispatch?.payload).toBe(180);
    expect(queue[1].payload.dispatch?.eventId).toBe('v1:b1:onClick');
    expect(queue[2].payload.dispatch?.eventId).toBe('v1:s1:onChange');
    expect(queue[2].payload.dispatch?.payload).toBe(420);
    expect(queue[0].orderSeq).toBeLessThan(queue[1].orderSeq);
    expect(queue[1].orderSeq).toBeLessThan(queue[2].orderSeq);
    expect(client.getTelemetry().coalescedUpdates).toBe(2);

    client.terminate();
    await Promise.allSettled(pending);
  });

  it('SandboxWorkerClient allows same-message coalescing across an unrelated message without crossing same-message click', async () => {
    const client = new SandboxWorkerClient({ maxWorkers: 1 });
    const m1 = createStateIdentity({ conversationId: 'p0-01', messageId: 'm-1', stateNamespace: 'ns-1' });
    const m2 = createStateIdentity({ conversationId: 'p0-01', messageId: 'm-2', stateNamespace: 'ns-2' });
    const internal = client as unknown as {
      slots: {
        interactive: {
          inFlight: unknown;
          queue: Array<{
            identityKey: string;
            orderSeq: number;
            payload: { type: string; dispatch?: { eventId: string; payload?: unknown } };
          }>;
        };
      };
      pumpSlot: () => void;
    };
    internal.slots.interactive.inFlight = { task: {}, timer: setTimeout(() => {}, 10000) };
    internal.pumpSlot = () => {};

    const pending = [
      client.dispatchEvent(
        { protocolVersion: PROTOCOL_VERSION_TAG, identity: m1, programVersion: 1, eventId: 'v1:s1:onChange', eventSequence: 1, dispatchedAt: 1, payload: 100 },
        { coalesceKey: 's1:onChange' },
      ),
      client.dispatchEvent({ protocolVersion: PROTOCOL_VERSION_TAG, identity: m2, programVersion: 1, eventId: 'v1:b2:onClick', eventSequence: 1, dispatchedAt: 2 }),
      client.dispatchEvent(
        { protocolVersion: PROTOCOL_VERSION_TAG, identity: m1, programVersion: 1, eventId: 'v1:s1:onChange', eventSequence: 2, dispatchedAt: 3, payload: 180 },
        { coalesceKey: 's1:onChange' },
      ),
      client.dispatchEvent({ protocolVersion: PROTOCOL_VERSION_TAG, identity: m1, programVersion: 1, eventId: 'v1:b1:onClick', eventSequence: 3, dispatchedAt: 4 }),
      client.dispatchEvent(
        { protocolVersion: PROTOCOL_VERSION_TAG, identity: m1, programVersion: 1, eventId: 'v1:s1:onChange', eventSequence: 4, dispatchedAt: 5, payload: 420 },
        { coalesceKey: 's1:onChange' },
      ),
    ];

    const queue = internal.slots.interactive.queue;
    expect(queue.length).toBe(4);
    expect(queue[0].payload.dispatch?.payload).toBe(180);
    expect(queue[1].payload.dispatch?.eventId).toBe('v1:b2:onClick');
    expect(queue[2].payload.dispatch?.eventId).toBe('v1:b1:onClick');
    expect(queue[3].payload.dispatch?.payload).toBe(420);

    client.terminate();
    await Promise.allSettled(pending);
  });

  it('end-to-end QuickJS + MessageCausalQueue yields confirmedBudget=180 and currentBudget=420 under Worker delay and version upgrade', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const { identity, prog: p1 } = compileBudget(BUDGET_CONFIRM_SRC, 'budget-e2e', 1);
    const { prog: p2 } = compileBudget(`${BUDGET_CONFIRM_SRC}\n\nTrailing guidance paragraph added mid-interaction.`, 'budget-e2e', 2);

    const initial = host.loadProgram(p1);
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;

    let currentInst = initial.value;
    let currentFps = extractProgramBlockFingerprints(p1.code);
    let seq = 0;
    const queue = new MessageCausalQueue<number>();

    const sliderNode = findNode(currentInst.tree, (n) => n.component === 'Slider')!;
    const btnNode = findNode(currentInst.tree, (n) => n.component === 'Button')!;
    const sliderDesc = findEventDescriptor(currentInst.tree, sliderNode.events!.onChange)!;
    const btnDesc = findEventDescriptor(currentInst.tree, btnNode.events!.onClick)!;
    const btnSig = computeHandlerSignature(currentFps, btnDesc.nodeId);

    // Simulate slow Worker latency while user rapidly drags 180 -> clicks Confirm -> upgrades to v2 -> drags 420
    const s1 = queue.enqueueContinuous('slider:onChange', 1, 180, async (val) => {
      await delay(15);
      const evtId =
        currentInst.programVersion === 1
          ? sliderNode.events!.onChange
          : resolveSemanticRebindEventId(currentInst.tree, sliderDesc)!;
      const r = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: currentInst.programVersion,
        eventId: evtId,
        eventSequence: ++seq,
        dispatchedAt: Date.now(),
        payload: val,
      });
      if (!r.ok) throw new Error(r.error.message);
      currentInst = r.value;
    });

    const c1 = queue.enqueueBarrier(async () => {
      await delay(15);
      const evtId =
        currentInst.programVersion === 1
          ? btnNode.events!.onClick
          : resolveSafeDiscreteBindEventId(currentInst.tree, btnDesc, btnSig, currentFps)!;
      const r = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: currentInst.programVersion,
        eventId: evtId,
        eventSequence: ++seq,
        dispatchedAt: Date.now(),
      });
      if (!r.ok) throw new Error(r.error.message);
      currentInst = r.value;
    });

    const u2 = queue.enqueueBarrier(async () => {
      await delay(10);
      const r = host.loadProgram(p2);
      if (!r.ok) throw new Error(r.error.message);
      currentInst = r.value;
      currentFps = extractProgramBlockFingerprints(p2.code);
    });

    const s2 = queue.enqueueContinuous('slider:onChange', 1, 420, async (val) => {
      await delay(10);
      const evtId =
        currentInst.programVersion === 1
          ? sliderNode.events!.onChange
          : resolveSemanticRebindEventId(currentInst.tree, sliderDesc)!;
      const r = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: currentInst.programVersion,
        eventId: evtId,
        eventSequence: ++seq,
        dispatchedAt: Date.now(),
        payload: val,
      });
      if (!r.ok) throw new Error(r.error.message);
      currentInst = r.value;
    });

    await Promise.all([s1.promise, c1, u2, s2.promise]);

    expect(currentInst.programVersion).toBe(2);
    expect(metricValue(currentInst.tree, 'Confirmed Budget')).toBe('180');
    expect(metricValue(currentInst.tree, 'Current Budget')).toBe('420');
  });
});
