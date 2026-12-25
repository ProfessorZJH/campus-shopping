import { afterEach, describe, expect, it } from 'vitest';
import {
  createStateIdentity,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  type VNode,
} from '../protocol/index.ts';
import { compileCompleteSource } from '../compiler/index.ts';
import {
  computeHandlerSignature,
  extractProgramBlockFingerprints,
  findEventDescriptor,
  isContinuousInputEvent,
  parseEventId,
  resolveSafeDiscreteBindEventId,
  resolveSemanticRebindEventId,
} from '../runtime/eventBinding.ts';
import { BlockDeltaAssembler, IncrementalCompilerSession } from '../compiler/index.ts';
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

  it('extracts real // blk-N (kind) markers and computes stable handler signatures', () => {
    const baseSrc = `## Bake sale\n\n:::js\nconst [n, setN] = useState(10);\nconst raised = n * 2;\n:::\n\n<Stack>\n  <Text>{"$" + raised}</Text>\n  <button onClick={() => setN(n + 1)}>Sell A</button>\n</Stack>`;
    const appendedSrc = `${baseSrc}\n\nTrailing markdown paragraph explaining cookies.\n\n:::js\nconst unrelatedLater = 42;\n:::\n\n<Badge tone="info">{"later-" + unrelatedLater}</Badge>`;
    const modifiedHandlerSrc = `## Bake sale\n\n:::js\nconst [n, setN] = useState(10);\nconst raised = n * 2;\n:::\n\n<Stack>\n  <Text>{"$" + raised}</Text>\n  <button onClick={() => setN(n + 5)}>Sell A</button>\n</Stack>`;
    const modifiedPriorJsSrc = `## Bake sale\n\n:::js\nconst [n, setN] = useState(10);\nconst step = 3;\nconst raised = n * 2;\n:::\n\n<Stack>\n  <Text>{"$" + raised}</Text>\n  <button onClick={() => setN(n + 1)}>Sell A</button>\n</Stack>`;

    const { prog: pBase } = compileVersion(baseSrc, 'sig-test', 1);
    const { prog: pAppended } = compileVersion(appendedSrc, 'sig-test', 2);
    const { prog: pModHandler } = compileVersion(modifiedHandlerSrc, 'sig-test', 3);
    const { prog: pModJs } = compileVersion(modifiedPriorJsSrc, 'sig-test', 4);

    const fpBase = extractProgramBlockFingerprints(pBase.code);
    const fpAppended = extractProgramBlockFingerprints(pAppended.code);
    const fpModHandler = extractProgramBlockFingerprints(pModHandler.code);
    const fpModJs = extractProgramBlockFingerprints(pModJs.code);

    expect(fpBase.size).toBeGreaterThanOrEqual(3);
    expect(fpBase.get('blk-1')?.kind).toBe('js');
    expect(fpBase.get('blk-2')?.kind).toBe('jsx');

    const btnNodeId = 'blk-2:Button:1.0';
    const sigBase = computeHandlerSignature(fpBase, btnNodeId);
    const sigAppended = computeHandlerSignature(fpAppended, btnNodeId);
    const sigModHandler = computeHandlerSignature(fpModHandler, btnNodeId);
    const sigModJs = computeHandlerSignature(fpModJs, btnNodeId);

    expect(sigBase).toBeTruthy();
    // Appending markdown/JS/JSX AFTER the button block MUST preserve its handler signature
    expect(sigAppended).toBe(sigBase);
    // Changing the owning JSX handler OR any lexically preceding JS block MUST change the signature
    expect(sigModHandler).not.toBe(sigBase);
    expect(sigModJs).not.toBe(sigBase);
  });

  it('resolveSafeDiscreteBindEventId binds ONLY identical semantic + compiled signature buttons', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const baseSrc = `## Bake sale\n\n:::js\nconst [n, setN] = useState(10);\nconst raised = n * 2;\n:::\n\n<Stack>\n  <Text>{"$" + raised}</Text>\n  <button onClick={() => setN(n + 1)}>Sell A</button>\n</Stack>`;
    const appendedSrc = `${baseSrc}\n\n${'Extra explanation prose. '.repeat(120)}`;
    const handlerChangedSrc = baseSrc.replace('setN(n + 1)', 'setN(n + 5)');
    const relabeledSrc = baseSrc.replace('>Sell A<', '>Buy A<');
    const deletedSrc = `## Bake sale\n\n:::js\nconst [n, setN] = useState(10);\n:::\n\n<Stack>\n  <Text>{"$" + n * 2}</Text>\n</Stack>`;
    const priorJsChangedSrc = baseSrc.replace('const raised = n * 2;', 'const raised = n * 3;');

    const { prog: p1 } = compileVersion(baseSrc, 'disc-safe', 1);
    const { prog: p2 } = compileVersion(appendedSrc, 'disc-safe', 2);
    const { prog: p3 } = compileVersion(handlerChangedSrc, 'disc-safe', 3);
    const { prog: p4 } = compileVersion(relabeledSrc, 'disc-safe', 4);
    const { prog: p5 } = compileVersion(deletedSrc, 'disc-safe', 5);
    const { prog: p6 } = compileVersion(priorJsChangedSrc, 'disc-safe', 6);

    const r1 = host.loadProgram(p1);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const findBtn = (n: VNode): VNode | undefined =>
      n.component === 'Button' ? n : n.children?.map(findBtn).find(Boolean);
    const v1Btn = findBtn(r1.value.tree)!;
    const desc = findEventDescriptor(r1.value.tree, v1Btn.events!.onClick)!;
    const fp1 = extractProgramBlockFingerprints(p1.code);
    const sig1 = computeHandlerSignature(fp1, desc.nodeId)!;
    expect(sig1).toBeTruthy();

    // Appended trailing prose -> SAFE to bind
    const r2 = host.loadProgram(p2);
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    const bound = resolveSafeDiscreteBindEventId(
      r2.value.tree,
      desc,
      sig1,
      extractProgramBlockFingerprints(p2.code),
    );
    expect(bound).toBe(findBtn(r2.value.tree)!.events!.onClick);
    expect(resolveSafeDiscreteBindEventId(r2.value.tree, desc, null, extractProgramBlockFingerprints(p2.code))).toBeNull();

    // Handler logic changed -> REFUSED
    const r3 = host.loadProgram(p3);
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(resolveSafeDiscreteBindEventId(r3.value.tree, desc, sig1, extractProgramBlockFingerprints(p3.code))).toBeNull();

    // Label changed -> REFUSED
    const r4 = host.loadProgram(p4);
    expect(r4.ok).toBe(true);
    if (!r4.ok) return;
    expect(resolveSafeDiscreteBindEventId(r4.value.tree, desc, sig1, extractProgramBlockFingerprints(p4.code))).toBeNull();

    // Button deleted -> REFUSED
    const r5 = host.loadProgram(p5);
    expect(r5.ok).toBe(true);
    if (!r5.ok) return;
    expect(resolveSafeDiscreteBindEventId(r5.value.tree, desc, sig1, extractProgramBlockFingerprints(p5.code))).toBeNull();

    // Preceding JS block changed -> REFUSED
    const r6 = host.loadProgram(p6);
    expect(r6.ok).toBe(true);
    if (!r6.ok) return;
    expect(resolveSafeDiscreteBindEventId(r6.value.tree, desc, sig1, extractProgramBlockFingerprints(p6.code))).toBeNull();
  });

  it('preserves all 24 discrete clicks across real incremental 45-char chunks (+4000 prose) while keeping raw stale events rejected', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const identity = createStateIdentity({
      conversationId: 'bake-stream',
      messageId: 'msg-bake-4000',
      stateNamespace: 'ns-bake-4000',
    });
    const baseSrc = `## Bake sale\n\n:::js\nconst [n, setN] = useState(10);\nconst raised = n * 2;\n:::\n\n<Stack variant="card" padding={14} gap={10}>\n  <Grid columns={2} gap={10}>\n    <Metric label="Cookies (A)" value={String(n)} />\n    <Metric label="Raised (A)" value={"$" + raised} />\n  </Grid>\n  <Row gap={8}>\n    <button onClick={() => setN(n + 1)}>Sell A</button>\n    <Button variant="ghost" size="sm" onClick={() => setN(10)}>Reset A</Button>\n  </Row>\n</Stack>`;
    const tail = Array.from(
      { length: 40 },
      (_, i) => `Paragraph ${i + 1}: Freshly baked cookies are tracked with live interactive state while streaming continues cleanly without interrupting user clicks.`,
    ).join('\n\n');
    const fullSource = `${baseSrc}\n\n${tail}`;
    expect(tail.length).toBeGreaterThanOrEqual(4000);

    const session = new IncrementalCompilerSession(identity);
    const assembler = new BlockDeltaAssembler(identity);
    const findSell = (n: VNode): VNode | undefined => {
      if (n.component === 'Button' && n.props.label === 'Sell A') return n;
      return n.children?.map(findSell).find(Boolean);
    };

    let currentInst: ReturnType<QuickJsSandboxHost['loadProgram']> | null = null;
    let currentFps = new Map<string, ReturnType<typeof extractProgramBlockFingerprints> extends Map<string, infer V> ? V : never>();
    let originDesc: ReturnType<typeof findEventDescriptor> = null;
    let originSig: string | null = null;
    let originEventId: string | null = null;
    let originVersion = 0;
    let clicksExecuted = 0;
    let seq = 0;

    for (let i = 0; i < fullSource.length; i += 45) {
      const chunk = fullSource.slice(i, i + 45);
      const isLast = i + 45 >= fullSource.length;
      const step = session.pushChunk(chunk, isLast);
      if (step.delta.ops.length === 0 && !isLast) continue;
      const assembled = assembler.apply(step.delta);
      if (!assembled.program) continue;

      const loaded = host.loadProgram(assembled.program);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      currentInst = loaded;
      currentFps = extractProgramBlockFingerprints(assembled.program.code);

      const sellBtn = findSell(loaded.value.tree);
      if (sellBtn?.events?.onClick && clicksExecuted < 24) {
        if (!originDesc) {
          originDesc = findEventDescriptor(loaded.value.tree, sellBtn.events.onClick);
          originSig = computeHandlerSignature(currentFps, originDesc!.nodeId);
          originEventId = sellBtn.events.onClick;
          originVersion = loaded.value.programVersion;
        }
        // Verify a raw stale event from originVersion is STILL rejected after upgrade
        if (loaded.value.programVersion > originVersion && clicksExecuted === 1) {
          const rawStale = host.dispatchEvent({
            protocolVersion: PROTOCOL_VERSION_TAG,
            identity,
            programVersion: originVersion,
            eventId: originEventId!,
            eventSequence: ++seq,
            dispatchedAt: Date.now(),
          });
          expect(rawStale.ok).toBe(false);
          if (!rawStale.ok) expect(rawStale.error.errorCode).toBe('REVOKED_EVENT_VERSION');
        }

        const safeId =
          loaded.value.programVersion === originVersion
            ? originEventId!
            : resolveSafeDiscreteBindEventId(loaded.value.tree, originDesc!, originSig, currentFps);
        expect(safeId).toBeTruthy();

        const res = host.dispatchEvent({
          protocolVersion: PROTOCOL_VERSION_TAG,
          identity,
          programVersion: loaded.value.programVersion,
          eventId: safeId!,
          eventSequence: ++seq,
          dispatchedAt: Date.now(),
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          currentInst = res;
          clicksExecuted += 1;
        }
      }
    }

    session.dispose();
    expect(clicksExecuted).toBe(24);
    expect(currentInst && currentInst.ok).toBe(true);
    if (currentInst && currentInst.ok) {
      const dump = textDump(currentInst.value.tree);
      expect(dump).toContain('$68');
      expect(dump).toContain('34');
    }
  });
});
