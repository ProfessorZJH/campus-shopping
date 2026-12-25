import { afterEach, describe, expect, it } from 'vitest';
import {
  applyPatches,
  buildPatchEnvelope,
  computeTreeHash,
  createStateIdentity,
  diffTrees,
  HostReconciler,
  PROTOCOL_LIMITS,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  treesSemanticallyEqual,
  validateRenderTree,
  type AllowedComponentName,
  type PatchOp,
  type RenderPatchEnvelope,
  type SafePropValue,
  type VNode,
} from '../protocol/index.ts';
import { compileCompleteSource } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeProductListTree(count: number, overrideIdx?: number, overrideQty?: number): VNode {
  const children: VNode[] = [];
  for (let i = 0; i < count; i++) {
    const qty = i === overrideIdx && overrideQty !== undefined ? overrideQty : 1;
    children.push({
      id: `item-${i}`,
      component: 'Row',
      props: { gap: 8, align: 'center' },
      children: [
        { id: `item-${i}-name`, component: 'Text', props: { text: `Campus Item #${i}` } },
        { id: `item-${i}-qty`, component: 'Metric', props: { label: 'Qty', value: String(qty) } },
        {
          id: `item-${i}-inc`,
          component: 'Button',
          props: { label: '+' },
          events: { onClick: `v1:item-${i}-inc:onClick` },
        },
      ],
    });
  }
  return {
    id: 'root',
    component: 'Stack',
    props: { gap: 8 },
    children,
  };
}

function makeFlatItemList(count: number, overrideIdx?: number, overrideQty?: number): VNode {
  const children: VNode[] = [];
  for (let i = 0; i < count; i++) {
    const qty = i === overrideIdx && overrideQty !== undefined ? overrideQty : 1;
    children.push({
      id: `prod-${i}`,
      component: 'Metric',
      props: { label: `Product ${i}`, value: String(qty) },
    });
  }
  return { id: 'root', component: 'Stack', props: { gap: 6 }, children };
}

function collectEventIds(node: VNode, out = new Set<string>()): Set<string> {
  if (node.events) {
    for (const id of Object.values(node.events)) out.add(id);
  }
  node.children?.forEach((c) => collectEventIds(c, out));
  return out;
}

const LEAF_COMPS: AllowedComponentName[] = ['Text', 'Badge', 'Metric', 'Button', 'Slider', 'Input'];

function randomProps(comp: AllowedComponentName, rng: () => number): { props: Record<string, SafePropValue>; events?: Record<string, string> } {
  const n = Math.floor(rng() * 100);
  switch (comp) {
    case 'Text':
      return rng() > 0.4
        ? { props: { text: `t-${n}`, tone: rng() > 0.5 ? 'muted' : 'default' } }
        : { props: { text: `t-${n}` } }; // exercises prop deletion (`tone` removed)
    case 'Badge':
      return { props: { label: `b-${n}`, tone: 'info' } };
    case 'Metric':
      return rng() > 0.5
        ? { props: { label: `m-${n}`, value: String(n), hint: 'ok' } }
        : { props: { label: `m-${n}`, value: String(n) } };
    case 'Button':
      return rng() > 0.25
        ? { props: { label: `btn-${n}` }, events: { onClick: `v1:evt-${n}:onClick` } }
        : { props: { label: `btn-${n}`, disabled: true } }; // exercises event deletion!
    case 'Slider':
      return { props: { label: `s-${n}`, min: 0, max: 100, value: n }, events: { onChange: `v1:evt-${n}:onChange` } };
    case 'Input':
      return { props: { label: `in-${n}`, value: `v-${n}` }, events: { onInput: `v1:evt-${n}:onInput` } };
    default:
      return { props: { gap: n % 12 } };
  }
}

function mutateTreeRandomly(prev: VNode, rng: () => number, idSeq: { n: number }): VNode {
  if (rng() < 0.04) {
    // Full REPLACE_ROOT
    return {
      id: `root-${idSeq.n++}`,
      component: 'Stack',
      props: { gap: Math.floor(rng() * 16) },
      children: [
        { id: `n-${idSeq.n++}`, component: 'Text', props: { text: 'Fresh root' } },
      ],
    };
  }

  function mutateNode(node: VNode, depth: number): VNode {
    let props = node.props;
    let events = node.events;
    if (rng() < 0.35) {
      const nextPE = randomProps(node.component, rng);
      props = nextPE.props;
      events = nextPE.events;
    }

    let children = node.children ? node.children.slice() : undefined;
    const isContainer = node.component === 'Stack' || node.component === 'Row' || node.component === 'Grid';
    if (isContainer) {
      const list = children ? children.slice() : [];
      // Remove random child
      if (list.length > 0 && rng() < 0.4) {
        list.splice(Math.floor(rng() * list.length), 1);
      }
      // Replace component type at same id (exercises REPLACE_NODE!)
      if (list.length > 0 && rng() < 0.35) {
        const idx = Math.floor(rng() * list.length);
        const cur = list[idx];
        const nextComp = LEAF_COMPS[Math.floor(rng() * LEAF_COMPS.length)];
        const pe = randomProps(nextComp, rng);
        list[idx] = { id: cur.id, component: nextComp, props: pe.props, ...(pe.events ? { events: pe.events } : {}) };
      }
      // Mutate surviving children recursively
      for (let i = 0; i < list.length; i++) {
        if (rng() < 0.5) list[i] = mutateNode(list[i], depth + 1);
      }
      // Insert new child (leaf or nested container)
      if (list.length < 10 && rng() < 0.55) {
        const insertIdx = Math.floor(rng() * (list.length + 1));
        if (depth < 3 && rng() < 0.25) {
          const cid = `grp-${idSeq.n++}`;
          list.splice(insertIdx, 0, {
            id: cid,
            component: rng() > 0.5 ? 'Row' : 'Stack',
            props: { gap: 4 },
            children: [{ id: `n-${idSeq.n++}`, component: 'Text', props: { text: 'nested' } }],
          });
        } else {
          const comp = LEAF_COMPS[Math.floor(rng() * LEAF_COMPS.length)];
          const pe = randomProps(comp, rng);
          list.splice(insertIdx, 0, {
            id: `n-${idSeq.n++}`,
            component: comp,
            props: pe.props,
            ...(pe.events ? { events: pe.events } : {}),
          });
        }
      }
      // Shuffle (exercises REORDER_CHILDREN!)
      if (list.length > 1 && rng() < 0.5) {
        for (let i = list.length - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1));
          [list[i], list[j]] = [list[j], list[i]];
        }
      }
      children = list.length > 0 ? list : undefined;
    }

    const out: VNode = { id: node.id, component: node.component, props };
    if (events) out.events = events;
    if (children) out.children = children;
    return out;
  }

  return mutateNode(prev, 0);
}

describe('Phase 04 Custom Reconciler & Differential Equivalence', () => {
  const hosts: QuickJsSandboxHost[] = [];
  afterEach(() => {
    for (const h of hosts) h.disposeAll();
    hosts.length = 0;
  });

  it('handles REPLACE_NODE + INSERT_CHILD + REORDER_CHILDREN together without index corruption', () => {
    const prev: VNode = {
      id: 'root',
      component: 'Stack',
      props: {},
      children: [
        { id: 'A', component: 'Text', props: { text: 'old-A' } },
        { id: 'B', component: 'Text', props: { text: 'keep-B' } },
      ],
    };
    const next: VNode = {
      id: 'root',
      component: 'Stack',
      props: {},
      children: [
        { id: 'B', component: 'Text', props: { text: 'keep-B' } },
        { id: 'X', component: 'Badge', props: { label: 'new-X' } },
        { id: 'A', component: 'Button', props: { label: 'btn-A' }, events: { onClick: 'v1:A:onClick' } },
      ],
    };

    const { patches } = diffTrees(prev, next);
    expect(patches.some((p) => p.op === 'REPLACE_NODE')).toBe(true);
    expect(patches.some((p) => p.op === 'INSERT_CHILD')).toBe(true);
    expect(patches.some((p) => p.op === 'REORDER_CHILDREN')).toBe(true);

    const applied = applyPatches(prev, patches);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(treesSemanticallyEqual(applied.tree, next)).toBe(true);
    expect(computeTreeHash(applied.tree)).toBe(computeTreeHash(next));
  });

  it('supports UPDATE_PROPS deletion of props and events', () => {
    const prev: VNode = {
      id: 'root',
      component: 'Stack',
      props: { gap: 8, title: 'Header' },
      children: [
        { id: 'b1', component: 'Button', props: { label: 'Go', variant: 'primary' }, events: { onClick: 'v1:b1:onClick' } },
      ],
    };
    const next: VNode = {
      id: 'root',
      component: 'Stack',
      props: { gap: 8 },
      children: [
        { id: 'b1', component: 'Button', props: { label: 'Go' } },
      ],
    };
    const { patches } = diffTrees(prev, next);
    const applied = applyPatches(prev, patches);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.tree.props.title).toBeUndefined();
    expect(applied.tree.children![0].props.variant).toBeUndefined();
    expect(applied.tree.children![0].events).toBeUndefined();
    expect(treesSemanticallyEqual(applied.tree, next)).toBe(true);
  });

  it('supports cross-parent node reparenting cleanly via two-pass patch ordering', () => {
    const prev: VNode = {
      id: 'root',
      component: 'Stack',
      props: {},
      children: [
        { id: 'A', component: 'Row', props: {}, children: [{ id: 'X', component: 'Text', props: { text: 'moved' } }] },
        { id: 'B', component: 'Row', props: {} },
      ],
    };
    const next: VNode = {
      id: 'root',
      component: 'Stack',
      props: {},
      children: [
        { id: 'A', component: 'Row', props: {} },
        { id: 'B', component: 'Row', props: {}, children: [{ id: 'X', component: 'Text', props: { text: 'moved' } }] },
      ],
    };
    const { patches } = diffTrees(prev, next);
    const applied = applyPatches(prev, patches);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(treesSemanticallyEqual(applied.tree, next)).toBe(true);
  });

  it('falls back safely to REPLACE_ROOT on duplicate node IDs to guarantee equivalence', () => {
    const prev: VNode = {
      id: 'root',
      component: 'Stack',
      props: {},
      children: [
        { id: 'dup', component: 'Text', props: { text: '1' } },
        { id: 'dup', component: 'Text', props: { text: '2' } },
      ],
    };
    const next: VNode = {
      id: 'root',
      component: 'Stack',
      props: {},
      children: [
        { id: 'dup', component: 'Text', props: { text: '2-new' } },
      ],
    };
    const { patches } = diffTrees(prev, next);
    expect(patches[0].op).toBe('REPLACE_ROOT');
    const applied = applyPatches(prev, patches, { validateTree: false });
    expect(applied.ok).toBe(true);
    if (applied.ok) expect(treesSemanticallyEqual(applied.tree, next)).toBe(true);
  });

  it('preserves copy-on-write object identity for untouched siblings (99/100 reused)', () => {
    const prev = makeProductListTree(100);
    const next = makeProductListTree(100, 37, 9);

    const { patches, stats } = diffTrees(prev, next);
    expect(patches.length).toBe(1);
    expect(patches[0].op).toBe('UPDATE_PROPS');
    expect(stats.patchedNodes).toBe(1);

    const applied = applyPatches(prev, patches, { validateTree: true });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;

    // Original tree MUST be untouched
    expect(prev.children![37].children![1].props.value).toBe('1');
    expect(applied.tree.children![37].children![1].props.value).toBe('9');

    let sameRefs = 0;
    for (let i = 0; i < 100; i++) {
      if (i === 37) {
        expect(applied.tree.children![i]).not.toBe(prev.children![i]);
      } else {
        expect(applied.tree.children![i]).toBe(prev.children![i]);
        sameRefs += 1;
      }
    }
    expect(sameRefs).toBe(99);
    expect(treesSemanticallyEqual(applied.tree, next)).toBe(true);
  });

  it('rejects malformed patches atomically without mutating last valid tree', () => {
    const prev = makeFlatItemList(5);
    const beforeHash = computeTreeHash(prev);

    const invalidBatches: Array<{ label: string; patches: PatchOp[]; expectedCode: string }> = [
      {
        label: 'unknown op after valid op',
        patches: [
          { op: 'UPDATE_PROPS', nodeId: 'prod-0', props: { label: 'Product 0', value: '999' } },
          { op: 'EXPLODE' } as unknown as PatchOp,
        ],
        expectedCode: 'INVALID_PATCH_OP',
      },
      {
        label: 'missing target node',
        patches: [{ op: 'UPDATE_PROPS', nodeId: 'ghost', props: { text: 'x' } }],
        expectedCode: 'MISSING_TARGET_NODE',
      },
      {
        label: 'missing parent node',
        patches: [{ op: 'INSERT_CHILD', parentId: 'ghost-parent', index: 0, node: { id: 'x', component: 'Text', props: { text: 'x' } } }],
        expectedCode: 'MISSING_PARENT_NODE',
      },
      {
        label: 'duplicate sibling id on insert',
        patches: [{ op: 'INSERT_CHILD', parentId: 'root', index: 0, node: { id: 'prod-1', component: 'Text', props: { text: 'dup' } } }],
        expectedCode: 'DUPLICATE_NODE_ID',
      },
      {
        label: 'bad reorder permutation',
        patches: [{ op: 'REORDER_CHILDREN', parentId: 'root', order: ['prod-0', 'prod-0', 'prod-2', 'prod-3', 'prod-4'] }],
        expectedCode: 'INVALID_REORDER_PERMUTATION',
      },
      {
        label: 'forbidden prop in UPDATE_PROPS',
        patches: [{ op: 'UPDATE_PROPS', nodeId: 'prod-0', props: { label: 'P', value: '1', innerHTML: '<script>1</script>' } }],
        expectedCode: 'TREE_VALIDATION_FAILED',
      },
      {
        label: 'out-of-bounds index in REPLACE_NODE',
        patches: [{ op: 'REPLACE_NODE', parentId: 'root', index: 99, node: { id: 'z', component: 'Text', props: { text: 'z' } } }],
        expectedCode: 'INVALID_CHILD_INDEX',
      },
    ];

    for (const tc of invalidBatches) {
      const res = applyPatches(prev, tc.patches);
      expect(res.ok, tc.label).toBe(false);
      if (!res.ok) expect(res.code, tc.label).toBe(tc.expectedCode);
      expect(computeTreeHash(prev), tc.label).toBe(beforeHash);
    }
  });

  it('passes 250 randomized differential tree mutations (exact equivalence with full re-render)', () => {
    const rng = mulberry32(20261222);
    const idSeq = { n: 100 };
    let current: VNode = {
      id: 'root',
      component: 'Stack',
      props: { gap: 8 },
      children: [
        { id: 'n-1', component: 'Text', props: { text: 'start' } },
        { id: 'n-2', component: 'Button', props: { label: 'click' }, events: { onClick: 'v1:n-2:onClick' } },
      ],
    };

    for (let step = 0; step < 250; step++) {
      const next = mutateTreeRandomly(current, rng, idSeq);
      const { patches } = diffTrees(current, next);
      const applied = applyPatches(current, patches, { validateTree: true });
      expect(applied.ok, `step ${step} failed: ${!applied.ok ? applied.reason : ''}`).toBe(true);
      if (!applied.ok) return;
      expect(treesSemanticallyEqual(applied.tree, next), `step ${step} tree mismatch`).toBe(true);
      expect(computeTreeHash(applied.tree), `step ${step} hash mismatch`).toBe(computeTreeHash(next));
      current = applied.tree;
    }
  });

  it('enforces HostReconciler identity, sequence monotonicity, idempotency, gap detection, hash check, and dead-event revocation', () => {
    const id = createStateIdentity({ tenantId: 't1', conversationId: 'c1', messageId: 'm1', instanceId: 'i1' });
    const otherId = createStateIdentity({ tenantId: 't2', conversationId: 'c1', messageId: 'm1', instanceId: 'i1' });
    const rec = new HostReconciler(id);

    const t1: VNode = {
      id: 'root',
      component: 'Stack',
      props: { gap: 8 },
      children: [
        { id: 'b1', component: 'Button', props: { label: 'Keep' }, events: { onClick: 'v1:b1:onClick' } },
        { id: 'b2', component: 'Button', props: { label: 'DeleteMe' }, events: { onClick: 'v1:b2:onClick' } },
      ],
    };
    const h1 = computeTreeHash(t1);
    const snap1: RenderPatchEnvelope = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: id,
      kind: 'snapshot',
      programVersion: 1,
      baseRenderSequence: 0,
      renderSequence: 1,
      baseTreeHash: null,
      treeHash: h1,
      tree: t1,
      patches: [{ op: 'REPLACE_ROOT', node: t1 }],
      activeEventIds: Array.from(collectEventIds(t1)),
      reconcileStats: { totalNodes: 3, reusedNodes: 0, patchedNodes: 0, insertedNodes: 3, removedNodes: 0 },
      executionMs: 0.5,
      stateKeys: [],
      warnings: [],
    };

    // Patch before baseline -> MISSING_BASE_SNAPSHOT
    const earlyPatch = rec.applyEnvelope({
      ...snap1,
      kind: 'patch',
      baseRenderSequence: 1,
      renderSequence: 2,
      baseTreeHash: h1,
      tree: undefined,
      patches: [],
    });
    expect(earlyPatch.ok).toBe(false);
    if (!earlyPatch.ok) {
      expect(earlyPatch.code).toBe('MISSING_BASE_SNAPSHOT');
      expect(earlyPatch.requiresSnapshot).toBe(true);
    }

    // Wrong tenantId -> MESSAGE_ISOLATION_VIOLATION
    const wrongTenant = rec.applyEnvelope({ ...snap1, identity: otherId });
    expect(wrongTenant.ok).toBe(false);
    if (!wrongTenant.ok) expect(wrongTenant.code).toBe('MESSAGE_ISOLATION_VIOLATION');

    // Valid baseline snapshot
    const r1 = rec.applyEnvelope(snap1);
    expect(r1.ok).toBe(true);
    expect(rec.isEventLive('v1:b2:onClick')).toBe(true);

    // Duplicate replay -> idempotent_noop
    const dup = rec.applyEnvelope(snap1);
    expect(dup.ok).toBe(true);
    if (dup.ok) expect(dup.status).toBe('idempotent_noop');

    // Conflict at same sequence -> SEQUENCE_CONTENT_CONFLICT
    const conflict = rec.applyEnvelope({ ...snap1, treeHash: 'deadbeef:1' });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('SEQUENCE_CONTENT_CONFLICT');

    // Missing patch gap -> BASE_SEQUENCE_MISMATCH
    const gap = rec.applyEnvelope({
      ...snap1,
      kind: 'patch',
      baseRenderSequence: 2,
      renderSequence: 3,
      baseTreeHash: h1,
      tree: undefined,
      patches: [],
    });
    expect(gap.ok).toBe(false);
    if (!gap.ok) {
      expect(gap.code).toBe('BASE_SEQUENCE_MISMATCH');
      expect(gap.requiresSnapshot).toBe(true);
    }

    // Remove b2 via incremental patch (NO full tree in envelope!)
    const t2: VNode = {
      id: 'root',
      component: 'Stack',
      props: { gap: 8 },
      children: [{ id: 'b1', component: 'Button', props: { label: 'Keep' }, events: { onClick: 'v1:b1:onClick' } }],
    };
    const h2 = computeTreeHash(t2);
    const { patches: p2, stats: s2 } = diffTrees(t1, t2);
    const badPostHash = rec.applyEnvelope({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: id,
      kind: 'patch',
      programVersion: 1,
      baseRenderSequence: 1,
      renderSequence: 2,
      baseTreeHash: h1,
      treeHash: 'wronghash:0',
      patches: p2,
      activeEventIds: Array.from(collectEventIds(t2)),
      reconcileStats: s2,
      executionMs: 0.2,
      stateKeys: [],
      warnings: [],
    });
    expect(badPostHash.ok).toBe(false);
    if (!badPostHash.ok) {
      expect(badPostHash.code).toBe('POST_HASH_MISMATCH');
      expect(badPostHash.preservedLastValid).toBe(true);
    }
    // Last valid tree MUST still be intact!
    expect(rec.currentSequence).toBe(1);
    expect(rec.isEventLive('v1:b2:onClick')).toBe(true);

    const r2 = rec.applyEnvelope({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: id,
      kind: 'patch',
      programVersion: 1,
      baseRenderSequence: 1,
      renderSequence: 2,
      baseTreeHash: h1,
      treeHash: h2,
      patches: p2,
      activeEventIds: Array.from(collectEventIds(t2)),
      reconcileStats: s2,
      executionMs: 0.2,
      stateKeys: [],
      warnings: [],
    });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.status).toBe('patch_applied');
      expect(r2.removedNodeIds).toContain('b2');
    }
    // Deleted node event MUST be revoked immediately!
    expect(rec.isEventLive('v1:b2:onClick')).toBe(false);
    expect(rec.isEventLive('v1:b1:onClick')).toBe(true);

    // Sequence regression rejected
    const reg = rec.applyEnvelope(snap1);
    expect(reg.ok).toBe(false);
    if (!reg.ok) expect(reg.code).toBe('SEQUENCE_REGRESSION');
  });

  it('honestly enforces PROTOCOL_LIMITS.maxNodes=512 while pure reconciler scales to 1000 nodes', () => {
    const t500Prev = makeFlatItemList(499); // 500 total including root
    const t500Next = makeFlatItemList(499, 250, 77);
    expect(validateRenderTree(t500Prev).ok).toBe(true);
    const { patches: p500 } = diffTrees(t500Prev, t500Next);
    const a500 = applyPatches(t500Prev, p500);
    expect(a500.ok).toBe(true);
    if (a500.ok) expect(treesSemanticallyEqual(a500.tree, t500Next)).toBe(true);

    const t1000Prev = makeFlatItemList(999); // 1000 total including root > maxNodes(512)
    const t1000Next = makeFlatItemList(999, 500, 88);
    const sandboxCheck = validateRenderTree(t1000Prev);
    expect(sandboxCheck.ok).toBe(false);
    if (!sandboxCheck.ok) {
      expect(sandboxCheck.code).toBe('MAX_NODES_EXCEEDED');
      expect(PROTOCOL_LIMITS.maxNodes).toBe(512);
    }

    const { patches: p1000 } = diffTrees(t1000Prev, t1000Next);
    const a1000 = applyPatches(t1000Prev, p1000, { skipSizeLimits: true });
    expect(a1000.ok).toBe(true);
    if (a1000.ok) expect(treesSemanticallyEqual(a1000.tree, t1000Next)).toBe(true);
  });

  it('integrates QuickJS runtime + buildPatchEnvelope + HostReconciler + monotonic crash recovery sequence', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);

    const identity = createStateIdentity({ conversationId: 'p04-rt', messageId: 'm-patch', stateNamespace: 'ns-p04' });
    const src = `:::js\nconst [n, setN] = useState(1);\n:::\n<Stack>\n  <Metric label="Count" value={String(n)} />\n  <Button label="Inc" onClick={() => setN(n + 1)} />\n</Stack>`;
    const prog = compileCompleteSource({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      sourceId: 'src-p04',
      revision: 1,
      format: RESPONSE_FORMAT_VERSION,
      content: src,
      completed: true,
    }).program;

    const rec = new HostReconciler(identity);
    const loadRes = host.loadProgram(prog);
    expect(loadRes.ok).toBe(true);
    if (!loadRes.ok) return;

    const env1 = buildPatchEnvelope(loadRes.value);
    expect(env1.kind).toBe('snapshot');
    expect(env1.tree).toBeDefined();
    expect(rec.applyEnvelope(env1).ok).toBe(true);

    // Event -> incremental patch WITHOUT full tree!
    const btnEvt = loadRes.value.activeEventIds[0];
    const evtRes = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: btnEvt,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(evtRes.ok).toBe(true);
    if (!evtRes.ok) return;
    const env2 = buildPatchEnvelope(evtRes.value);
    expect(env2.kind).toBe('patch');
    expect(env2.tree).toBeUndefined();
    expect(env2.baseRenderSequence).toBe(1);
    expect(env2.renderSequence).toBe(2);

    const applied2 = rec.applyEnvelope(env2);
    expect(applied2.ok).toBe(true);
    if (applied2.ok) {
      expect(applied2.status).toBe('patch_applied');
      expect(computeTreeHash(applied2.tree)).toBe(computeTreeHash(evtRes.value.tree));
    }

    // Simulate Worker crash + checkpoint restore with minRenderSequence=2 -> monotonic sequence 3!
    const cp = host.exportCheckpoint(identity)!;
    host.disposeAll();
    const freshHost = await QuickJsSandboxHost.create();
    hosts.push(freshHost);
    const restored = freshHost.restoreFromCheckpoint(cp, prog, undefined, { minRenderSequence: rec.currentSequence });
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.renderSequence).toBe(3);

    const snap3 = buildPatchEnvelope(restored.value, { forceSnapshot: true });
    const r3 = rec.applyEnvelope(snap3);
    expect(r3.ok).toBe(true);
    const findMetric = (n: VNode): VNode | undefined =>
      n.component === 'Metric' ? n : n.children?.map(findMetric).find(Boolean);
    if (r3.ok) {
      expect(r3.status).toBe('snapshot_applied');
      expect(r3.renderSequence).toBe(3);
      expect(findMetric(r3.tree)?.props.value).toBe('2');
    }
  });

  it('prevents node.id and eventId collisions among sibling controls inside a keyed parent row', async () => {
    const host = await QuickJsSandboxHost.create();
    hosts.push(host);
    const identity = createStateIdentity({ conversationId: 'p04-key', messageId: 'm-key-siblings', stateNamespace: 'ns-ks' });
    const src = `:::js
const [rows, setRows] = useState(["fieldA", "fieldB"]);
const [counts, setCounts] = useState({ fieldA: 0, fieldB: 0 });
function ping(id) { const next = Object.assign({}, counts); next[id] = (next[id] || 0) + 1; setCounts(next); }
function del(id) { setRows(rows.filter((x) => x !== id)); }
:::
<Stack>
  {rows.map((fid) => (
    <Row key={fid} gap={6}>
      <Text>{fid + "=" + (counts[fid] || 0)}</Text>
      <Row gap={4}>
        <Button onClick={() => ping(fid)}>{"Ping " + fid}</Button>
        <Button onClick={() => del(fid)}>{"Delete " + fid}</Button>
      </Row>
    </Row>
  ))}
</Stack>`;
    const prog = compileCompleteSource({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      sourceId: 'src-ks',
      revision: 1,
      format: RESPONSE_FORMAT_VERSION,
      content: src,
      completed: true,
    }).program;
    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    // 2 rows x 2 buttons = 4 DISTINCT eventIds (previously collided to 2!)
    expect(r1.value.activeEventIds.length).toBe(4);
    expect(new Set(r1.value.activeEventIds).size).toBe(4);

    const findBtn = (n: VNode, label: string): VNode | undefined =>
      n.component === 'Button' && n.props.label === label
        ? n
        : n.children?.map((c) => findBtn(c, label)).find(Boolean);

    const pingB = findBtn(r1.value.tree, 'Ping fieldB')!;
    const r2 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: pingB.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    // Must produce incremental UPDATE_PROPS patch (NOT REPLACE_ROOT fallback!)
    expect(r2.value.patches.every((p) => p.op === 'UPDATE_PROPS')).toBe(true);
    // fieldB must still exist with count=1
    expect(findBtn(r2.value.tree, 'Delete fieldB')).toBeDefined();

    // Now delete fieldB -> its events disappear immediately
    const delB = findBtn(r2.value.tree, 'Delete fieldB')!;
    const r3 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: delB.events!.onClick,
      eventSequence: 2,
      dispatchedAt: Date.now(),
    });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.value.patches.some((p) => p.op === 'REMOVE_CHILD')).toBe(true);
    expect(findBtn(r3.value.tree, 'Ping fieldB')).toBeUndefined();
    expect(r3.value.activeEventIds).not.toContain(pingB.events!.onClick);
  });
});
