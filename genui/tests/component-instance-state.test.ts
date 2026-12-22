import { afterEach, describe, expect, it } from 'vitest';
import {
  buildScopedStateKey,
  createStateIdentity,
  diffTrees,
  isScopedStateKey,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  type VNode,
} from '../protocol/index.ts';
import { compileCompleteSource } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';

function compileSrc(source: string, messageId: string, version = 1, completed = true) {
  const identity = createStateIdentity({
    conversationId: 'inst-state',
    messageId,
    stateNamespace: `ns-${messageId}`,
  });
  const res = compileCompleteSource({
    protocolVersion: PROTOCOL_VERSION_TAG,
    identity,
    sourceId: `src-${messageId}`,
    revision: version,
    format: RESPONSE_FORMAT_VERSION,
    content: source,
    completed,
  });
  return {
    identity,
    prog: { ...res.program, programVersion: version, sourceRevision: version, completed },
  };
}

function findNode(root: VNode, predicate: (n: VNode) => boolean): VNode | undefined {
  if (predicate(root)) return root;
  for (const child of root.children ?? []) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return undefined;
}

function collectTexts(root: VNode, out: string[] = []): string[] {
  if (root.component === 'Text' && typeof root.props.text === 'string') {
    out.push(root.props.text);
  }
  root.children?.forEach((c) => collectTexts(c, out));
  return out;
}

describe('Component Instance State Isolation & Lifecycle', () => {
  const hosts: QuickJsSandboxHost[] = [];
  afterEach(() => {
    for (const h of hosts) h.disposeAll();
    hosts.length = 0;
  });

  it('builds collision-proof scoped state keys preserving legacy top-level keys', () => {
    const k1 = buildScopedStateKey('blk-2:ItemCard:A@0.0', 'var:qty');
    const k2 = buildScopedStateKey('blk-2:ItemCard:B@0.0', 'var:qty');
    const kWeird1 = buildScopedStateKey('a::b', 'var:c');
    const kWeird2 = buildScopedStateKey('a', 'b::var:c');
    expect(isScopedStateKey(k1)).toBe(true);
    expect(isScopedStateKey('var:qty')).toBe(false);
    expect(k1).not.toBe(k2);
    expect(kWeird1).not.toBe(kWeird2);
  });

  it('isolates independent Review Repro: ItemCard A and B (Add A -> A=1, B=0)', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const src = `:::js
function ItemCard({ title }) {
  const [qty, setQty] = useState(0);
  return (
    <Row>
      <Text>{title + "=" + qty}</Text>
      <Button onClick={() => setQty(qty + 1)}>
        Add {title}
      </Button>
    </Row>
  );
}
:::

<Stack>
  {["A", "B"].map((name) =>
    <ItemCard key={name} title={name} />
  )}
</Stack>`;

    const { identity, prog } = compileSrc(src, 'repro-ab');
    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(collectTexts(r1.value.tree)).toContain('A=0');
    expect(collectTexts(r1.value.tree)).toContain('B=0');

    // Click Add A
    const addA = findNode(r1.value.tree, (n) => n.component === 'Button' && n.props.label === 'Add A')!;
    const r2 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: addA.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(collectTexts(r2.value.tree)).toContain('A=1');
    expect(collectTexts(r2.value.tree)).toContain('B=0');

    // Click Add B twice
    let cur = r2.value;
    for (let i = 0; i < 2; i++) {
      const addB = findNode(cur.tree, (n) => n.component === 'Button' && n.props.label === 'Add B')!;
      const next = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: 1,
        eventId: addB.events!.onClick,
        eventSequence: 2 + i,
        dispatchedAt: Date.now(),
      });
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      cur = next.value;
    }
    expect(collectTexts(cur.tree)).toContain('A=1');
    expect(collectTexts(cur.tree)).toContain('B=2');
  });

  it('isolates 100 ItemCard instances; mutating #37 leaves all 99 others unchanged with minimal patch', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const src = `:::js
function ItemCard({ id }) {
  const [qty, setQty] = useState(0);
  return (
    <Row>
      <Text>{id + "=" + qty}</Text>
      <Button onClick={() => setQty(qty + 1)}>{"Add " + id}</Button>
    </Row>
  );
}
const items = Array.from({ length: 100 }, (_, i) => "item-" + i);
:::

<Stack>
  {items.map((id) => <ItemCard key={id} id={id} />)}
</Stack>`;

    const { identity, prog } = compileSrc(src, 'inst-100');
    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    const add37 = findNode(r1.value.tree, (n) => n.component === 'Button' && n.props.label === 'Add item-37')!;
    const r2 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: add37.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;

    const texts = collectTexts(r2.value.tree);
    expect(texts).toContain('item-37=1');
    const nonZero = texts.filter((t) => /^item-\d+=\d+$/.test(t) && !t.endsWith('=0'));
    expect(nonZero).toEqual(['item-37=1']);
    expect(r2.value.patches.length).toBe(1);
    expect(r2.value.patches[0].op).toBe('UPDATE_PROPS');

    const state = host.getStateSnapshot(identity);
    expect(Object.keys(state).filter(isScopedStateKey).length).toBe(100);
  });

  it('preserves entity-bound state across keyed list reordering', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const src = `:::js
const [order, setOrder] = useState("abc");
function ItemCard({ id }) {
  const [qty, setQty] = useState(0);
  return (
    <Row>
      <Text>{id + "=" + qty}</Text>
      <Button onClick={() => setQty(qty + 1)}>{"Add " + id}</Button>
    </Row>
  );
}
const list = order === "abc" ? ["A", "B", "C"] : ["C", "A", "B"];
:::

<Stack>
  <Button onClick={() => setOrder(order === "abc" ? "cab" : "abc")}>Reorder</Button>
  <Stack>
    {list.map((id) => <ItemCard key={id} id={id} />)}
  </Stack>
</Stack>`;

    const { identity, prog } = compileSrc(src, 'inst-reorder');
    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    let cur = r1.value;
    let seq = 0;
    const click = (label: string) => {
      const btn = findNode(cur.tree, (n) => n.component === 'Button' && n.props.label === label)!;
      const res = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: 1,
        eventId: btn.events!.onClick,
        eventSequence: ++seq,
        dispatchedAt: Date.now(),
      });
      expect(res.ok).toBe(true);
      if (res.ok) cur = res.value;
    };

    click('Add A');
    click('Add A');
    click('Add C');
    click('Reorder');

    const texts = collectTexts(cur.tree).filter((t) => /^[ABC]=\d+$/.test(t));
    expect(texts).toEqual(['C=1', 'A=2', 'B=0']);
    // Top-level shared state key stays un-prefixed
    const snap = host.getStateSnapshot(identity);
    expect(snap['var:order']).toBe('cab');
  });

  it('isolates nested local components with the same state variable name and top-level shared state', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const src = `:::js
const [count, setCount] = useState(100);
function Inner({ label }) {
  const [count, setCount] = useState(0);
  return <Button onClick={() => setCount(count + 1)}>{label + ":" + count}</Button>;
}
function Outer({ id }) {
  const [count, setCount] = useState(10);
  return (
    <Row>
      <Text>{id + "-outer:" + count}</Text>
      <Button onClick={() => setCount(count + 1)}>{"Inc " + id + " outer"}</Button>
      <Inner key="x" label={id + "-x"} />
      <Inner key="y" label={id + "-y"} />
    </Row>
  );
}
:::

<Stack>
  <Text>{"top:" + count}</Text>
  <Button onClick={() => setCount(count + 1)}>Inc top</Button>
  <Outer key="o1" id="o1" />
  <Outer key="o2" id="o2" />
</Stack>`;

    const { identity, prog } = compileSrc(src, 'inst-nested');
    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    let cur = r1.value;
    let seq = 0;
    const clickMatch = (labelOrPrefix: string) => {
      const btn = findNode(
        cur.tree,
        (n) => n.component === 'Button' && typeof n.props.label === 'string' && n.props.label.startsWith(labelOrPrefix),
      )!;
      const res = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: 1,
        eventId: btn.events!.onClick,
        eventSequence: ++seq,
        dispatchedAt: Date.now(),
      });
      expect(res.ok).toBe(true);
      if (res.ok) cur = res.value;
    };

    clickMatch('Inc top');
    clickMatch('Inc o1 outer');
    clickMatch('o1-x:');
    clickMatch('o1-x:');
    clickMatch('o2-y:');

    const texts = collectTexts(cur.tree);
    expect(texts).toContain('top:101');
    expect(texts).toContain('o1-outer:11');
    expect(texts).toContain('o2-outer:10');
    const labels: string[] = [];
    const walkBtns = (n: VNode) => {
      if (n.component === 'Button' && typeof n.props.label === 'string') labels.push(n.props.label);
      n.children?.forEach(walkBtns);
    };
    walkBtns(cur.tree);
    expect(labels).toContain('o1-x:2');
    expect(labels).toContain('o1-y:0');
    expect(labels).toContain('o2-x:0');
    expect(labels).toContain('o2-y:1');
  });

  it('prunes scoped state on genuine unmount and starts fresh on remount, while preserving top-level state', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const src = `:::js
const [showA, setShowA] = useState(true);
const [topClicks, setTopClicks] = useState(0);
function ItemCard({ title }) {
  const [qty, setQty] = useState(0);
  return (
    <Row>
      <Text>{title + "=" + qty}</Text>
      <Button onClick={() => setQty(qty + 1)}>{"Add " + title}</Button>
    </Row>
  );
}
:::

<Stack>
  <Text>{"top=" + topClicks}</Text>
  <Button onClick={() => { setShowA(!showA); setTopClicks(topClicks + 1); }}>Toggle A</Button>
  {showA ? <ItemCard key="A" title="A" /> : null}
  <ItemCard key="B" title="B" />
</Stack>`;

    const { identity, prog } = compileSrc(src, 'inst-unmount');
    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    let cur = r1.value;
    let seq = 0;
    const click = (label: string) => {
      const btn = findNode(cur.tree, (n) => n.component === 'Button' && n.props.label === label)!;
      const res = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: 1,
        eventId: btn.events!.onClick,
        eventSequence: ++seq,
        dispatchedAt: Date.now(),
      });
      expect(res.ok).toBe(true);
      if (res.ok) cur = res.value;
    };

    click('Add A');
    click('Add A');
    click('Add B');
    expect(collectTexts(cur.tree)).toContain('A=2');
    expect(collectTexts(cur.tree)).toContain('B=1');
    expect(Object.keys(host.getStateSnapshot(identity)).filter(isScopedStateKey).length).toBe(2);

    // Unmount A -> A's scoped state key MUST be cleaned up; B & top state stay intact!
    click('Toggle A');
    const afterUnmount = host.getStateSnapshot(identity);
    expect(Object.keys(afterUnmount).filter(isScopedStateKey).length).toBe(1);
    expect(afterUnmount['var:topClicks']).toBe(1);
    expect(collectTexts(cur.tree)).toContain('B=1');

    // Remount A -> MUST start fresh at A=0 (no stale qty=2 leak!)
    click('Toggle A');
    expect(collectTexts(cur.tree)).toContain('A=0');
    expect(collectTexts(cur.tree)).toContain('B=1');
    expect(collectTexts(cur.tree)).toContain('top=2');
  });

  it('distinguishes incomplete streaming frames (no pruning) from complete program commits (pruning)', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const baseDef = `:::js
function ItemCard({ title }) {
  const [qty, setQty] = useState(0);
  return (
    <Row>
      <Text>{title + "=" + qty}</Text>
      <Button onClick={() => setQty(qty + 1)}>{"Add " + title}</Button>
    </Row>
  );
}
:::`;
    const v1Src = `${baseDef}\n<Stack>\n  <ItemCard key="A" title="A" />\n  <ItemCard key="B" title="B" />\n</Stack>`;
    const v2TransientDrop = `${baseDef}\n<Stack>\n  <ItemCard key="B" title="B" />\n</Stack>`;
    const v3RestoredComplete = `${baseDef}\n<Stack>\n  <ItemCard key="A" title="A" />\n  <ItemCard key="B" title="B" />\n</Stack>`;
    const v4RealDeleteComplete = `${baseDef}\n<Stack>\n  <ItemCard key="B" title="B" />\n</Stack>`;

    const { identity, prog: p1 } = compileSrc(v1Src, 'inst-stream', 1, false);
    const { prog: p2 } = compileSrc(v2TransientDrop, 'inst-stream', 2, false);
    const { prog: p3 } = compileSrc(v3RestoredComplete, 'inst-stream', 3, true);
    const { prog: p4 } = compileSrc(v4RealDeleteComplete, 'inst-stream', 4, true);

    const r1 = host.loadProgram(p1);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const addA = findNode(r1.value.tree, (n) => n.component === 'Button' && n.props.label === 'Add A')!;
    const e1 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: addA.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(e1.ok).toBe(true);

    // Mid-stream incomplete frame drops A temporarily -> state MUST NOT be pruned!
    const r2 = host.loadProgram(p2);
    expect(r2.ok).toBe(true);
    expect(Object.keys(host.getStateSnapshot(identity)).filter(isScopedStateKey).length).toBe(2);

    // Final complete stream restores A -> qty=1 MUST still be preserved!
    const r3 = host.loadProgram(p3);
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(collectTexts(r3.value.tree)).toContain('A=1');
    expect(collectTexts(r3.value.tree)).toContain('B=0');

    // Genuine removal in a COMPLETE program -> A's state IS pruned!
    const r4 = host.loadProgram(p4);
    expect(r4.ok).toBe(true);
    expect(Object.keys(host.getStateSnapshot(identity)).filter(isScopedStateKey).length).toBe(1);
  });

  it('preserves scoped instance states across checkpoint export, hibernation, crash recovery, and error rollback', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const src = `:::js
function ItemCard({ title }) {
  const [qty, setQty] = useState(0);
  return (
    <Row>
      <Text>{title + "=" + qty}</Text>
      <Button onClick={() => setQty(qty + 1)}>{"Add " + title}</Button>
      <Button onClick={() => { setQty(qty + 99); throw new Error("boom"); }}>{"Boom " + title}</Button>
    </Row>
  );
}
:::

<Stack>
  {["A", "B"].map((name) => <ItemCard key={name} title={name} />)}
</Stack>`;

    const { identity, prog } = compileSrc(src, 'inst-recover');
    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    const addA = findNode(r1.value.tree, (n) => n.component === 'Button' && n.props.label === 'Add A')!;
    const r2 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: addA.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;

    // Trigger error rollback on A -> A MUST stay 1, B MUST stay 0
    const boomA = findNode(r2.value.tree, (n) => n.component === 'Button' && n.props.label === 'Boom A')!;
    const rBoom = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: boomA.events!.onClick,
      eventSequence: 2,
      dispatchedAt: Date.now(),
    });
    expect(rBoom.ok).toBe(false);

    // Hibernate + restore onto a brand new QuickJS host (simulating crash recovery)
    const cp = host.hibernate(identity)!;
    expect(cp).toBeTruthy();
    host.disposeAll();

    const freshHost = await QuickJsSandboxHost.create();
    hosts.push(freshHost);
    const restored = freshHost.restoreFromCheckpoint(cp, prog, undefined, { minRenderSequence: r2.value.renderSequence });
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(collectTexts(restored.value.tree)).toContain('A=1');
    expect(collectTexts(restored.value.tree)).toContain('B=0');

    // Interact after recovery -> A becomes 2, B remains 0
    const addAAfter = findNode(restored.value.tree, (n) => n.component === 'Button' && n.props.label === 'Add A')!;
    const r3 = freshHost.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: addAAfter.events!.onClick,
      eventSequence: 3,
      dispatchedAt: Date.now(),
    });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(collectTexts(r3.value.tree)).toContain('A=2');
    expect(collectTexts(r3.value.tree)).toContain('B=0');
  });

  it('isolates identical ItemCard keys across different messages (StateIdentity isolation)', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const src = `:::js
function ItemCard({ title }) {
  const [qty, setQty] = useState(0);
  return (
    <Row>
      <Text>{title + "=" + qty}</Text>
      <Button onClick={() => setQty(qty + 1)}>{"Add " + title}</Button>
    </Row>
  );
}
:::
<Stack><ItemCard key="A" title="A" /></Stack>`;

    const m1 = compileSrc(src, 'iso-m1');
    const m2 = compileSrc(src, 'iso-m2');
    const r1 = host.loadProgram(m1.prog);
    const r2 = host.loadProgram(m2.prog);
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    const btn1 = findNode(r1.value.tree, (n) => n.component === 'Button')!;
    const res1 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: m1.identity,
      programVersion: 1,
      eventId: btn1.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;
    expect(collectTexts(res1.value.tree)).toContain('A=1');
    expect(collectTexts(host.getStateSnapshot(m2.identity) ? r2.value.tree : r2.value.tree)).toContain('A=0');
    const m2State = host.getStateSnapshot(m2.identity);
    expect(Object.values(m2State)).toEqual([0]);
  });

  it('Round-2 Repro: isolates identical key="sku1" across different native parent containers when first parent toggles off', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const src = `:::js
const [show, setShow] = useState(true);
function ItemCard({ title }) {
  const [qty, setQty] = useState(0);
  return (
    <Row>
      <Text>{title + "=" + qty}</Text>
      <Button onClick={() => setQty(qty + 1)}>
        Add {title}
      </Button>
    </Row>
  );
}
:::

<Stack>
  <Stack>
    {show ? <ItemCard key="sku1" title="A" /> : null}
  </Stack>
  <Stack>
    <ItemCard key="sku1" title="B" />
  </Stack>
  <Button onClick={() => setShow(!show)}>Toggle</Button>
</Stack>`;

    const { identity, prog } = compileSrc(src, 'r2-repro-diff-parents');
    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(collectTexts(r1.value.tree)).toContain('A=0');
    expect(collectTexts(r1.value.tree)).toContain('B=0');

    // No #1 duplicate-occurrence suffix should be used for distinct parents!
    const scopedKeysBefore = Object.keys(host.getStateSnapshot(identity)).filter(isScopedStateKey);
    expect(scopedKeysBefore.length).toBe(2);
    expect(scopedKeysBefore.some((k) => k.includes('#1'))).toBe(false);

    // Click Add A -> A=1, B=0
    const addA = findNode(r1.value.tree, (n) => n.component === 'Button' && n.props.label === 'Add A')!;
    const r2 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: addA.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(collectTexts(r2.value.tree)).toContain('A=1');
    expect(collectTexts(r2.value.tree)).toContain('B=0');

    // Click Toggle (remove A) -> B MUST stay 0, A's scoped state pruned!
    const toggle1 = findNode(r2.value.tree, (n) => n.component === 'Button' && n.props.label === 'Toggle')!;
    const r3 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: toggle1.events!.onClick,
      eventSequence: 2,
      dispatchedAt: Date.now(),
    });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(collectTexts(r3.value.tree)).not.toContain('A=1');
    expect(collectTexts(r3.value.tree)).toContain('B=0');
    expect(Object.keys(host.getStateSnapshot(identity)).filter(isScopedStateKey).length).toBe(1);

    // Remount A -> A starts fresh at 0, B stays 0!
    const toggle2 = findNode(r3.value.tree, (n) => n.component === 'Button' && n.props.label === 'Toggle')!;
    const r4 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: toggle2.events!.onClick,
      eventSequence: 3,
      dispatchedAt: Date.now(),
    });
    expect(r4.ok).toBe(true);
    if (!r4.ok) return;
    expect(collectTexts(r4.value.tree)).toContain('A=0');
    expect(collectTexts(r4.value.tree)).toContain('B=0');
  });

  it('isolates same SKU keys across nested lists, parent reorder, child reorder, and parent conditional deletion', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const src = `:::js
const [groupsOrder, setGroupsOrder] = useState(["g1", "g2"]);
const [showG1, setShowG1] = useState(true);
const [reverseItems, setReverseItems] = useState(false);
function ItemCard({ label }) {
  const [qty, setQty] = useState(0);
  return (
    <Row>
      <Text>{label + "=" + qty}</Text>
      <Button onClick={() => setQty(qty + 1)}>{"Inc " + label}</Button>
    </Row>
  );
}
const items = reverseItems ? ["sku2", "sku1"] : ["sku1", "sku2"];
const visibleGroups = groupsOrder.filter((g) => g !== "g1" || showG1);
:::

<Stack>
  <Row>
    <Button onClick={() => setGroupsOrder(groupsOrder[0] === "g1" ? ["g2", "g1"] : ["g1", "g2"])}>Swap Groups</Button>
    <Button onClick={() => setReverseItems(!reverseItems)}>Reverse Items</Button>
    <Button onClick={() => setShowG1(!showG1)}>Toggle G1</Button>
  </Row>
  <Stack>
    {visibleGroups.map((gid) => (
      <Stack key={gid}>
        {items.map((sku) => (
          <ItemCard key={sku} label={gid + ":" + sku} />
        ))}
      </Stack>
    ))}
  </Stack>
</Stack>`;

    const { identity, prog } = compileSrc(src, 'r2-nested-lists');
    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    let cur = r1.value;
    let seq = 0;
    const click = (label: string) => {
      const btn = findNode(cur.tree, (n) => n.component === 'Button' && n.props.label === label)!;
      const res = host.dispatchEvent({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        programVersion: 1,
        eventId: btn.events!.onClick,
        eventSequence: ++seq,
        dispatchedAt: Date.now(),
      });
      expect(res.ok).toBe(true);
      if (res.ok) cur = res.value;
    };

    click('Inc g1:sku1');
    click('Inc g1:sku1');
    click('Inc g2:sku1');
    click('Inc g2:sku2');

    // Swap parent groups + reverse inner items -> every entity keeps its exact qty!
    click('Swap Groups');
    click('Reverse Items');
    let texts = collectTexts(cur.tree);
    expect(texts).toContain('g1:sku1=2');
    expect(texts).toContain('g1:sku2=0');
    expect(texts).toContain('g2:sku1=1');
    expect(texts).toContain('g2:sku2=1');

    // Delete parent group g1 -> g1 keys pruned, g2 keys completely untouched!
    click('Toggle G1');
    texts = collectTexts(cur.tree);
    expect(texts).not.toContain('g1:sku1=2');
    expect(texts).toContain('g2:sku1=1');
    expect(texts).toContain('g2:sku2=1');
    expect(Object.keys(host.getStateSnapshot(identity)).filter(isScopedStateKey).length).toBe(2);

    // Remount g1 -> fresh 0s while g2 keeps 1s!
    click('Toggle G1');
    texts = collectTexts(cur.tree);
    expect(texts).toContain('g1:sku1=0');
    expect(texts).toContain('g1:sku2=0');
    expect(texts).toContain('g2:sku1=1');
    expect(texts).toContain('g2:sku2=1');
  });

  it('isolates same key returned by a shared helper rendered inside two different native containers', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const src = `:::js
const [showTop, setShowTop] = useState(true);
function ItemCard({ tag }) {
  const [qty, setQty] = useState(0);
  return (
    <Row>
      <Text>{tag + "=" + qty}</Text>
      <Button onClick={() => setQty(qty + 1)}>{"Add " + tag}</Button>
    </Row>
  );
}
function renderSku(tag) {
  return <ItemCard key="same-sku" tag={tag} />;
}
:::

<Stack>
  {showTop ? <Stack>{renderSku("Rec")}</Stack> : null}
  <Stack>{renderSku("Cart")}</Stack>
  <Button onClick={() => setShowTop(!showTop)}>Toggle Top</Button>
</Stack>`;

    const { identity, prog } = compileSrc(src, 'r2-shared-helper');
    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    const addRec = findNode(r1.value.tree, (n) => n.component === 'Button' && n.props.label === 'Add Rec')!;
    const r2 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: addRec.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(collectTexts(r2.value.tree)).toContain('Rec=1');
    expect(collectTexts(r2.value.tree)).toContain('Cart=0');

    const toggle = findNode(r2.value.tree, (n) => n.component === 'Button' && n.props.label === 'Toggle Top')!;
    const r3 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: toggle.events!.onClick,
      eventSequence: 2,
      dispatchedAt: Date.now(),
    });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(collectTexts(r3.value.tree)).toContain('Cart=0');
  });
});
