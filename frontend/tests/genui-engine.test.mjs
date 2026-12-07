import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';
import ts from 'typescript';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      for (const ext of ['.ts', '.js']) {
        const candidateUrl = new URL(specifier + ext, context.parentURL);
        if (candidateUrl.protocol === 'file:' && existsSync(fileURLToPath(candidateUrl))) {
          return { url: candidateUrl.href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const filePath = fileURLToPath(url);
      const transpiled = ts.transpileModule(readFileSync(filePath, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: filePath,
      });
      return { format: 'module', shortCircuit: true, source: transpiled.outputText };
    }
    return nextLoad(url, context);
  },
});

const { createGenUiSurfaceStore, synthesizeLegacySurface } = await import(
  '../src/genui/surface-store.ts'
);
const {
  ALLOWED_ACTIONS,
  ALLOWED_COMPONENTS,
  FORBIDDEN_KEYS,
  MAX_DEPTH,
  MAX_NODES,
  MAX_PROPS,
  MAX_STRING_LEN,
  isAllowedAction,
  isAllowedComponent,
  isSafeUrl,
  sanitizeProps,
} = await import('../src/genui/security.ts');
const { VIRTUAL_THRESHOLD, computeVirtualRange, useVirtualWindow } = await import(
  '../src/genui/virtual-window.ts'
);

function buildLargeEnvelope(nodeCount, revision = 1, seq = 1) {
  const childIds = [];
  const ops = [];
  for (let i = 1; i < nodeCount; i += 1) {
    const id = `item_${i}`;
    childIds.push(id);
    ops.push({
      op: 'upsert_node',
      id,
      type: 'ProductCard',
      props: {
        title: `Campus Item #${i}`,
        priceCent: 1000 + (i % 500),
        action: 'open_product',
      },
      children: [],
    });
  }
  ops.push({
    op: 'upsert_node',
    id: 'root',
    type: 'Column',
    props: { gap: 'md' },
    children: childIds,
  });
  ops.push({ op: 'set_root', rootId: 'root' });
  return {
    surfaceId: `bench-${nodeCount}`,
    revision,
    seq,
    reset: true,
    ops,
  };
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.floor((sortedValues.length - 1) * p)),
  );
  return sortedValues[idx];
}

// ---------------------------------------------------------------------------
// 1. All 5 UiPatchOp operations + dangling ref safety
// ---------------------------------------------------------------------------

test('1. All 5 UiPatchOp operations (set_root, upsert_node, patch_props, remove_node, upsert_data) + dangling ref safety', () => {
  const store = createGenUiSurfaceStore({ surfaceId: 'ops-test' });
  const rootTick = store.subscribeRoot();
  const titleTick = store.subscribeNode('title_1');
  const colTick = store.subscribeNode('col_1');
  const dataTick = store.subscribeData('cart:count');

  // upsert_node + auto-set rootId when id === 'root'
  const res1 = store.applyPatch({
    revision: 1,
    seq: 1,
    ops: [
      {
        op: 'upsert_node',
        id: 'title_1',
        type: 'Heading',
        props: { text: '校园优选', level: 2 },
        children: [],
      },
      {
        op: 'upsert_node',
        id: 'col_1',
        type: 'Column',
        props: { gap: 'sm' },
        children: ['title_1', 'missing_child_yet'],
      },
      {
        op: 'upsert_node',
        id: 'root',
        type: 'Card',
        props: { padded: true },
        children: ['col_1'],
      },
      {
        op: 'upsert_data',
        path: 'cart:count',
        value: { total: 2, updated: true },
      },
    ],
  });

  assert.equal(res1.applied, true);
  assert.equal(res1.opsApplied, 4);
  assert.equal(store.getRootId(), 'root');
  assert.equal(rootTick.value, 1);
  assert.equal(titleTick.value, 1);
  assert.equal(colTick.value, 1);
  assert.equal(dataTick.value, 1);
  assert.deepEqual(store.getChildren('col_1'), ['title_1', 'missing_child_yet']);
  assert.equal(store.getNode('missing_child_yet'), undefined);
  assert.deepEqual(store.getData('cart:count'), { total: 2, updated: true });

  // set_root explicitly switches rootId
  const resSetRoot = store.applyPatch({
    revision: 1,
    seq: 2,
    ops: [{ op: 'set_root', rootId: 'col_1' }],
  });
  assert.equal(resSetRoot.applied, true);
  assert.equal(store.getRootId(), 'col_1');
  assert.equal(rootTick.value, 2);

  // patch_props merges without clobbering existing props and bumps only target node tick
  const resPatch = store.applyPatch({
    revision: 1,
    seq: 3,
    ops: [{ op: 'patch_props', id: 'title_1', props: { text: '校园严选', badge: 'NEW' } }],
  });
  assert.equal(resPatch.applied, true);
  assert.deepEqual(store.getNode('title_1')?.props, {
    text: '校园严选',
    level: 2,
    badge: 'NEW',
  });
  assert.equal(titleTick.value, 2);
  assert.equal(colTick.value, 1);

  // Dangling patch_props & remove_node safely skip and increment telemetry
  const resDangling = store.applyPatch({
    revision: 1,
    seq: 4,
    ops: [
      { op: 'patch_props', id: 'nonexistent_node', props: { text: 'noop' } },
      { op: 'remove_node', id: 'nonexistent_node' },
    ],
  });
  assert.equal(resDangling.applied, true);
  assert.equal(resDangling.opsApplied, 0);
  assert.equal(store.getStats().telemetry.danglingRefsSkipped, 2);
  assert.equal(store.getStats().telemetry.opsDropped, 2);

  // Cycle prevention on upsert_node: col_1 -> root would create cycle because root -> col_1
  const resCycle = store.applyPatch({
    revision: 1,
    seq: 5,
    ops: [
      {
        op: 'upsert_node',
        id: 'title_1',
        type: 'Heading',
        props: { text: 'cycle test' },
        children: ['title_1', 'col_1', 'root'],
      },
    ],
  });
  assert.equal(resCycle.applied, true);
  assert.deepEqual(store.getChildren('title_1'), []);

  // remove_node removes node, detaches from parent children, and clears rootId if root is removed
  const resRemove = store.applyPatch({
    revision: 1,
    seq: 6,
    ops: [
      { op: 'remove_node', id: 'title_1' },
      { op: 'remove_node', id: 'col_1' },
    ],
  });
  assert.equal(resRemove.applied, true);
  assert.equal(resRemove.opsApplied, 2);
  assert.equal(store.getNode('title_1'), undefined);
  assert.equal(store.getNode('col_1'), undefined);
  assert.equal(store.getRootId(), null);
  assert.equal(rootTick.value, 3);
  assert.equal(titleTick.value, 4);
  assert.equal(colTick.value, 3);
});

// ---------------------------------------------------------------------------
// 2. SSE v2 revision fencing
// ---------------------------------------------------------------------------

test('2. SSE v2 revision fencing: stale revision dropped, monotonic seq dedupe, reset clears atomically', () => {
  const store = createGenUiSurfaceStore({ surfaceId: 'sse-v2' });
  const rootTick = store.subscribeRoot();
  const draftTick = store.subscribeNode('draft_1');
  const dataTick = store.subscribeData('preview:meta');

  // Invalid revision rejected
  const invalid = store.applyPatch({ revision: Number.NaN, seq: 1, ops: [] });
  assert.equal(invalid.applied, false);
  assert.equal(invalid.reason, 'invalid_revision');

  // Initial revision 2, seq 10
  const initRes = store.applyPatch({
    revision: 2,
    seq: 10,
    ops: [
      { op: 'upsert_data', path: 'preview:meta', value: { stage: 'DRAFT' } },
      { op: 'upsert_node', id: 'draft_1', type: 'Text', props: { text: '草稿' }, children: [] },
      { op: 'set_root', rootId: 'draft_1' },
    ],
  });
  assert.equal(initRes.applied, true);
  assert.equal(store.getStats().revision, 2);
  assert.equal(store.getStats().lastSeq, 10);

  // Stale revision (< 2) dropped
  const staleRes = store.applyPatch({
    revision: 1,
    seq: 99,
    ops: [{ op: 'patch_props', id: 'draft_1', props: { text: '旧版本覆盖' } }],
  });
  assert.equal(staleRes.applied, false);
  assert.equal(staleRes.reason, 'stale_revision');
  assert.equal(store.getNode('draft_1')?.props.text, '草稿');

  // Monotonic seq dedupe within same revision (seq <= 10 dropped, seq > 10 applied)
  const dupSeqEqual = store.applyPatch({
    revision: 2,
    seq: 10,
    ops: [{ op: 'patch_props', id: 'draft_1', props: { text: '重复seq=10' } }],
  });
  assert.equal(dupSeqEqual.applied, false);
  assert.equal(dupSeqEqual.reason, 'duplicate_seq');

  const dupSeqLower = store.applyPatch({
    revision: 2,
    seq: 9,
    ops: [{ op: 'patch_props', id: 'draft_1', props: { text: '乱序seq=9' } }],
  });
  assert.equal(dupSeqLower.applied, false);
  assert.equal(dupSeqLower.reason, 'duplicate_seq');

  const nextSeq = store.applyPatch({
    revision: 2,
    seq: 11,
    ops: [{ op: 'patch_props', id: 'draft_1', props: { text: '草稿v2' } }],
  });
  assert.equal(nextSeq.applied, true);
  assert.equal(store.getStats().lastSeq, 11);
  assert.equal(store.getNode('draft_1')?.props.text, '草稿v2');

  // baseRevision mismatch on non-reset revision bump is rejected
  const mismatch = store.applyPatch({
    revision: 3,
    baseRevision: 1,
    seq: 1,
    ops: [{ op: 'patch_props', id: 'draft_1', props: { text: 'bad base' } }],
  });
  assert.equal(mismatch.applied, false);
  assert.equal(mismatch.reason, 'base_revision_mismatch');

  // Same-revision reset with stale seq must be rejected BEFORE clearing graph
  const staleReset = store.applyPatch({
    revision: 2,
    seq: 11,
    reset: true,
    ops: [],
  });
  assert.equal(staleReset.applied, false);
  assert.equal(staleReset.reason, 'duplicate_seq');
  assert.equal(store.getNode('draft_1')?.props.text, '草稿v2');

  // reset: true + revision bump atomically clears old nodes/data/root and applies new graph
  const rootTicksBeforeReset = rootTick.value;
  const draftTicksBeforeReset = draftTick.value;
  const dataTicksBeforeReset = dataTick.value;

  const resetRes = store.applyPatch({
    revision: 3,
    seq: 1,
    reset: true,
    ops: [
      { op: 'upsert_node', id: 'final_1', type: 'Markdown', props: { content: '正式核验结果' } },
      { op: 'set_root', rootId: 'final_1' },
    ],
  });
  assert.equal(resetRes.applied, true);
  assert.equal(store.getStats().revision, 3);
  assert.equal(store.getStats().lastSeq, 1);
  assert.equal(store.getStats().resets ?? store.getStats().telemetry.resets, 1);
  assert.equal(store.getNode('draft_1'), undefined);
  assert.equal(store.getData('preview:meta'), undefined);
  assert.equal(store.getRootId(), 'final_1');
  assert.equal(store.getStats().nodeCount, 1);
  assert.equal(store.getStats().dataCount, 0);
  assert.ok(rootTick.value > rootTicksBeforeReset);
  assert.ok(draftTick.value > draftTicksBeforeReset);
  assert.ok(dataTick.value > dataTicksBeforeReset);

  // Stale revision 2 after reset to revision 3 is dropped
  const lateRev2 = store.applyPatch({
    revision: 2,
    seq: 999,
    reset: true,
    ops: [{ op: 'upsert_node', id: 'zombie', type: 'Text', props: { text: 'zombie' } }],
  });
  assert.equal(lateRev2.applied, false);
  assert.equal(lateRev2.reason, 'stale_revision');
  assert.equal(store.getNode('zombie'), undefined);
});

// ---------------------------------------------------------------------------
// 3. All 8 security vectors
// ---------------------------------------------------------------------------

test('3. All 8 security vectors: XSS/URL, prototype pollution, component/action allowlists, style/raw HTML, node-cap DoS', () => {
  // Vector 1 & 2: XSS payloads & dangerous URL schemes vs safe URLs
  assert.equal(isSafeUrl('javascript:alert(1)'), false);
  assert.equal(isSafeUrl('vbscript:msgbox(1)'), false);
  assert.equal(isSafeUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeUrl('http://insecure.example.com/a.png'), false);
  assert.equal(isSafeUrl('//evil.example.com/a.png'), false);
  assert.equal(isSafeUrl('/\\evil.example.com/a.png'), false);
  assert.equal(isSafeUrl('https://user@evil.example.com/a.png'), false);
  assert.equal(isSafeUrl('https://cdn.example.com/img.png?w=200'), true);
  assert.equal(isSafeUrl('/assets/campus/tea.png'), true);

  const store = createGenUiSurfaceStore({ surfaceId: 'sec-test' });
  const xssRes = store.applyPatch({
    revision: 1,
    seq: 1,
    ops: [
      {
        op: 'upsert_node',
        id: 'card_sec',
        type: 'ProductCard',
        props: {
          title: 'Hello<script>alert(1)</script><img src=x onerror=alert(1)>World\u202e',
          note: 'Click javascript:alert(document.cookie) or data:text/html,<b>hi</b>',
          src: 'javascript:alert(1)',
          href: 'vbscript:msgbox(1)',
          image: '//evil.com/x.png',
          avatar: 'https://cdn.example.com/ok.png',
          link: '/product/123',
        },
      },
    ],
  });
  assert.equal(xssRes.applied, true);
  const card = store.getNode('card_sec');
  assert.ok(card);
  assert.equal(card.props.title, 'HelloWorld');
  assert.equal(String(card.props.note).includes('javascript:'), false);
  assert.equal(String(card.props.note).includes('data:text/html'), false);
  assert.equal(card.props.src, undefined);
  assert.equal(card.props.href, undefined);
  assert.equal(card.props.image, undefined);
  assert.equal(card.props.avatar, 'https://cdn.example.com/ok.png');
  assert.equal(card.props.link, '/product/123');
  assert.ok(store.getStats().telemetry.securityDrops >= 5);

  // Vector 3: Prototype pollution (__proto__, constructor, prototype) via JSON.parse & direct IDs/paths
  const evilPayload = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true},"nested":{"__proto__":{"p":1},"constructor":"bad","prototype":"bad","safe":"yes"},"text":"safe"}',
  );
  const protoRes = store.applyPatch({
    revision: 1,
    seq: 2,
    ops: [
      { op: 'upsert_node', id: '__proto__', type: 'Text', props: { text: 'bad' } },
      { op: 'upsert_node', id: 'constructor', type: 'Text', props: { text: 'bad' } },
      { op: 'upsert_node', id: 'prototype', type: 'Text', props: { text: 'bad' } },
      { op: 'set_root', rootId: '__proto__' },
      { op: 'upsert_data', path: '__proto__', value: { polluted: true } },
      { op: 'upsert_data', path: 'constructor', value: { polluted: true } },
      { op: 'upsert_data', path: 'prototype', value: { polluted: true } },
      { op: 'upsert_node', id: 'safe_proto_node', type: 'Text', props: evilPayload },
      { op: 'upsert_data', path: 'safe:data', value: evilPayload },
    ],
  });
  assert.equal(protoRes.applied, true);
  assert.equal(protoRes.opsApplied, 2);
  assert.equal(({}).polluted, undefined);
  assert.equal(store.getNode('__proto__'), undefined);
  assert.equal(store.getNode('constructor'), undefined);
  assert.equal(store.getNode('prototype'), undefined);
  assert.equal(store.getData('__proto__'), undefined);
  const safeProtoNode = store.getNode('safe_proto_node');
  assert.equal(Object.hasOwn(safeProtoNode.props, '__proto__'), false);
  assert.equal(Object.hasOwn(safeProtoNode.props, 'constructor'), false);
  assert.equal(Object.hasOwn(safeProtoNode.props, 'prototype'), false);
  assert.deepEqual(safeProtoNode.props.nested, { safe: 'yes' });
  assert.equal(safeProtoNode.props.text, 'safe');

  // Vector 4: Unregistered / disallowed component rejected
  assert.equal(isAllowedComponent('ProductCard'), true);
  assert.equal(isAllowedComponent('div'), false);
  assert.equal(isAllowedComponent('ScriptTag'), false);
  const badCompRes = store.applyPatch({
    revision: 1,
    seq: 3,
    ops: [
      { op: 'upsert_node', id: 'evil_div', type: 'div', props: { text: 'x' } },
      { op: 'upsert_node', id: 'evil_iframe', type: 'iframe', props: { src: '/x' } },
      { op: 'upsert_node', id: 'evil_unknown', type: 'CustomWidget', props: {} },
    ],
  });
  assert.equal(badCompRes.opsApplied, 0);
  assert.equal(store.getNode('evil_div'), undefined);
  assert.equal(store.getNode('evil_iframe'), undefined);
  assert.equal(store.getNode('evil_unknown'), undefined);

  // Vector 5: Forbidden actions rejected
  assert.equal(isAllowedAction('toggle_sku'), true);
  assert.equal(isAllowedAction('exec_arbitrary'), false);
  const actionRes = store.applyPatch({
    revision: 1,
    seq: 4,
    ops: [
      {
        op: 'upsert_node',
        id: 'act_bar',
        type: 'ActionBar',
        props: {
          action: 'exec_shell',
          actionType: 'steal_cookie',
          onAction: 'confirm_proposal',
          actions: [
            'toggle_sku',
            'forbidden_act',
            { type: 'drop_table', label: 'bad' },
            { type: 'open_cart', label: '查看购物车' },
          ],
        },
      },
    ],
  });
  assert.equal(actionRes.opsApplied, 1);
  const actBar = store.getNode('act_bar');
  assert.equal(actBar.props.action, undefined);
  assert.equal(actBar.props.actionType, undefined);
  assert.equal(actBar.props.onAction, 'confirm_proposal');
  assert.deepEqual(actBar.props.actions, ['toggle_sku', { type: 'open_cart', label: '查看购物车' }]);

  // Vector 6 & 7: Inline style, raw HTML props, and on* event handler props stripped
  const htmlStyleRes = store.applyPatch({
    revision: 1,
    seq: 5,
    ops: [
      {
        op: 'upsert_node',
        id: 'raw_html_test',
        type: 'Text',
        props: {
          text: 'visible',
          style: 'position:fixed;inset:0;z-index:99999',
          STYLE: 'color:red',
          'v-html': '<b>raw</b>',
          vhtml: '<b>raw</b>',
          innerHTML: '<img src=x onerror=alert(1)>',
          outerHTML: '<div>evil</div>',
          dangerouslySetInnerHTML: { __html: '<script>1</script>' },
          onclick: 'toggle_sku',
          onload: 'alert(1)',
          onerror: 'alert(1)',
          onmouseover: 'alert(1)',
        },
      },
    ],
  });
  assert.equal(htmlStyleRes.opsApplied, 1);
  assert.deepEqual(store.getNode('raw_html_test')?.props, { text: 'visible' });

  // Frozen security sets cannot be mutated
  assert.throws(() => ALLOWED_COMPONENTS.add('EvilComp'), TypeError);
  assert.throws(() => ALLOWED_ACTIONS.add('evil_act'), TypeError);
  assert.throws(() => FORBIDDEN_KEYS.delete('__proto__'), TypeError);

  // Vector 8: Node-cap DoS (MAX_NODES = 2000), prop-cap (MAX_PROPS = 32), string-cap (MAX_STRING_LEN = 2048), depth-cap (MAX_DEPTH = 16)
  const dosStore = createGenUiSurfaceStore({ surfaceId: 'dos-cap' });
  const batchOps = [];
  for (let i = 0; i < MAX_NODES + 5; i += 1) {
    batchOps.push({
      op: 'upsert_node',
      id: `n_${i}`,
      type: 'Text',
      props: { text: `node-${i}` },
    });
  }
  const dosRes = dosStore.applyPatch({ revision: 1, seq: 1, ops: batchOps });
  assert.equal(dosRes.applied, true);
  assert.equal(dosRes.opsApplied, MAX_NODES);
  assert.equal(dosStore.getStats().nodeCount, MAX_NODES);
  assert.equal(dosStore.getNode(`n_${MAX_NODES}`), undefined);
  assert.equal(dosStore.getStats().telemetry.opsDropped, 5);

  // Existing node update still permitted at cap, while new node 2001 is rejected
  const updateAtCap = dosStore.applyPatch({
    revision: 1,
    seq: 2,
    ops: [
      { op: 'patch_props', id: 'n_0', props: { text: 'updated-0' } },
      { op: 'upsert_node', id: 'n_overflow', type: 'Text', props: { text: 'overflow' } },
    ],
  });
  assert.equal(updateAtCap.opsApplied, 1);
  assert.equal(dosStore.getNode('n_0')?.props.text, 'updated-0');
  assert.equal(dosStore.getNode('n_overflow'), undefined);

  // Prop-cap & string-cap check
  const manyProps = {};
  for (let i = 0; i < MAX_PROPS + 10; i += 1) manyProps[`k${i}`] = i;
  manyProps.k0 = 'A'.repeat(MAX_STRING_LEN + 500);
  const sanitized = sanitizeProps(manyProps);
  assert.equal(Object.keys(sanitized.props).length, MAX_PROPS);
  assert.equal(sanitized.props.k0.length, MAX_STRING_LEN);
  assert.ok(sanitized.dropped >= 10);

  // Depth-cap (> MAX_DEPTH = 16) check: d_0..d_16 (depth 16) allowed, d_17 attachment rejected
  const deepStore = createGenUiSurfaceStore({ surfaceId: 'depth-cap' });
  const deepOps = [];
  for (let d = 0; d <= MAX_DEPTH + 2; d += 1) {
    deepOps.push({
      op: 'upsert_node',
      id: `d_${d}`,
      type: 'Column',
      children: d < MAX_DEPTH + 2 ? [`d_${d + 1}`] : [],
    });
  }
  deepStore.applyPatch({ revision: 1, seq: 1, ops: deepOps });
  assert.ok(deepStore.getNode(`d_${MAX_DEPTH}`));
  assert.deepEqual(deepStore.getChildren(`d_${MAX_DEPTH}`), []);
  assert.equal(deepStore.getStats().telemetry.securityDrops, 1);
});

// ---------------------------------------------------------------------------
// 4. Snapshot exportSnapshot() / hydrateSnapshot() + synthesizeLegacySurface()
// ---------------------------------------------------------------------------

test('4. Snapshot exportSnapshot() / hydrateSnapshot() round-trip + synthesizeLegacySurface() fallback', () => {
  const srcStore = createGenUiSurfaceStore({ surfaceId: 'snap-src' });
  srcStore.applyPatch({
    revision: 4,
    seq: 7,
    ops: [
      { op: 'upsert_data', path: 'sku:sku-101', value: { skuId: 'sku-101', priceCent: 1290 } },
      {
        op: 'upsert_node',
        id: 'card_101',
        type: 'ProductCard',
        props: { skuRef: 'sku:sku-101', title: '乌龙茶' },
        children: [],
      },
      {
        op: 'upsert_node',
        id: 'root',
        type: 'Column',
        props: { gap: 'md' },
        children: ['card_101'],
      },
      { op: 'set_root', rootId: 'root' },
    ],
  });

  const snapshot = srcStore.exportSnapshot();
  assert.equal(snapshot.surfaceId, 'snap-src');
  assert.equal(snapshot.revision, 4);
  assert.equal(snapshot.lastSeq, 7);
  assert.equal(snapshot.rootId, 'root');
  assert.equal(snapshot.nodes.length, 2);

  // Mutating exported snapshot does not corrupt source store
  snapshot.nodes[0].props.title = 'MUTATED';
  assert.equal(srcStore.getNode('card_101')?.props.title, '乌龙茶');

  // Re-export clean snapshot & hydrate into fresh store
  const cleanSnapshot = srcStore.exportSnapshot();
  const dstStore = createGenUiSurfaceStore({ surfaceId: 'blank' });
  assert.equal(dstStore.hydrateSnapshot(null), false);
  assert.equal(dstStore.hydrateSnapshot(cleanSnapshot), true);

  const dstStats = dstStore.getStats();
  assert.equal(dstStats.surfaceId, 'snap-src');
  assert.equal(dstStats.revision, 4);
  assert.equal(dstStats.lastSeq, 7);
  assert.equal(dstStats.rootId, 'root');
  assert.equal(dstStats.nodeCount, 2);
  assert.equal(dstStats.dataCount, 1);
  assert.deepEqual(dstStore.getChildren('root'), ['card_101']);
  assert.deepEqual(dstStore.getNode('card_101'), srcStore.getNode('card_101'));
  assert.deepEqual(dstStore.getData('sku:sku-101'), { skuId: 'sku-101', priceCent: 1290 });

  // synthesizeLegacySurface() full message + proposal fallback
  const legacyEnvelope = synthesizeLegacySurface(
    {
      role: 'assistant',
      content: '为您推荐以下校园饮品组合。',
      citations: [{ documentId: 'doc-1', title: '校园饮品指南', snippet: '无糖更健康' }],
    },
    {
      proposalId: 'prop-legacy-1',
      status: 'PENDING',
      commitReady: true,
      totalPriceCent: 900,
      items: [
        { skuId: 'sku-tea-1', title: '无糖乌龙茶', priceCent: 450, quantity: 2, reason: '低糖解渴' },
      ],
    },
    5,
  );

  assert.equal(legacyEnvelope.surfaceId, 'legacy-synthesized');
  assert.equal(legacyEnvelope.revision, 5);
  assert.equal(legacyEnvelope.seq, 1);
  assert.equal(legacyEnvelope.reset, true);

  const legacyStore = createGenUiSurfaceStore();
  const applyLegacy = legacyStore.applyPatch(legacyEnvelope);
  assert.equal(applyLegacy.applied, true);
  assert.equal(legacyStore.getRootId(), 'root');
  assert.deepEqual(legacyStore.getChildren('root'), [
    'legacy_md',
    'legacy_products',
    'legacy_citations',
    'legacy_confirm',
  ]);
  assert.equal(legacyStore.getNode('legacy_md')?.type, 'Markdown');
  assert.equal(legacyStore.getNode('legacy_products')?.type, 'ProductList');
  assert.deepEqual(legacyStore.getChildren('legacy_products'), ['legacy_sku_0']);
  assert.equal(legacyStore.getNode('legacy_sku_0')?.type, 'ProductCard');
  assert.equal(legacyStore.getNode('legacy_citations')?.type, 'EvidenceCitation');
  assert.equal(legacyStore.getNode('legacy_confirm')?.type, 'ProposalConfirmation');
  assert.deepEqual(legacyStore.getData('proposal:active'), {
    proposalId: 'prop-legacy-1',
    status: 'PENDING',
    commitReady: true,
    totalPriceCent: 900,
  });

  // Null/empty legacy fallback yields valid empty root Column
  const emptyLegacy = synthesizeLegacySurface(null, null, 2);
  const emptyStore = createGenUiSurfaceStore();
  emptyStore.applyPatch(emptyLegacy);
  assert.equal(emptyStore.getRootId(), 'root');
  assert.equal(emptyStore.getNode('root')?.type, 'Column');
  assert.deepEqual(emptyStore.getChildren('root'), []);
});

// ---------------------------------------------------------------------------
// 5. Lazy shallowRef tick lifecycle
// ---------------------------------------------------------------------------

test('5. Lazy shallowRef tick lifecycle: 10 subscribed of 10,000 -> 10 ticks, 1 patch notifies 1 tick, unsubscribe -> 0', () => {
  const store = createGenUiSurfaceStore({
    surfaceId: 'lazy-ticks-10k',
    limits: { maxNodes: 12000 },
  });
  const env = buildLargeEnvelope(10000, 1, 1);
  const loadRes = store.applyPatch(env);
  assert.equal(loadRes.applied, true);
  assert.equal(store.getStats().nodeCount, 10000);
  assert.equal(store.getStats().mountedTickCount, 0);

  const watchedIds = [
    'item_1',
    'item_100',
    'item_500',
    'item_1000',
    'item_2500',
    'item_4000',
    'item_5555',
    'item_7777',
    'item_8888',
    'item_9999',
  ];
  const ticks = new Map();
  for (const id of watchedIds) {
    ticks.set(id, store.subscribeNode(id));
  }
  assert.equal(store.getStats().mountedTickCount, 10);

  const baselineValues = new Map(watchedIds.map((id) => [id, ticks.get(id).value]));

  // Patch exactly 1 subscribed node
  store.applyPatch({
    revision: 1,
    seq: 2,
    ops: [{ op: 'patch_props', id: 'item_5555', props: { priceCent: 1888 } }],
  });

  assert.equal(ticks.get('item_5555').value, baselineValues.get('item_5555') + 1);
  for (const id of watchedIds) {
    if (id !== 'item_5555') {
      assert.equal(ticks.get(id).value, baselineValues.get(id), `Unexpected tick on ${id}`);
    }
  }

  // Patching an unsubscribed node notifies 0 subscribed ticks and creates 0 new ticks
  store.applyPatch({
    revision: 1,
    seq: 3,
    ops: [{ op: 'patch_props', id: 'item_42', props: { priceCent: 999 } }],
  });
  assert.equal(store.getStats().mountedTickCount, 10);
  assert.equal(ticks.get('item_5555').value, baselineValues.get('item_5555') + 1);

  // Ref-counting check: second subscription on item_1 requires two unsubscribes
  store.subscribeNode('item_1');
  assert.equal(store.getStats().mountedTickCount, 10);
  store.unsubscribeNode('item_1');
  assert.equal(store.getStats().mountedTickCount, 10);

  for (const id of watchedIds) {
    store.unsubscribeNode(id);
  }
  assert.equal(store.getStats().mountedTickCount, 0);

  // Data tick lifecycle parity check
  const dTick = store.subscribeData('k1');
  assert.equal(store.getStats().mountedDataTickCount, 1);
  store.applyPatch({ revision: 1, seq: 4, ops: [{ op: 'upsert_data', path: 'k1', value: 42 }] });
  assert.equal(dTick.value, 1);
  store.unsubscribeData('k1');
  assert.equal(store.getStats().mountedDataTickCount, 0);
});

// ---------------------------------------------------------------------------
// 6. Stress benchmark at 100, 1,000, and 10,000 nodes
// ---------------------------------------------------------------------------

test('6. Stress benchmark at 100, 1,000, and 10,000 nodes (10k heapDelta < 35 MB & patch P50 < 100 us)', () => {
  if (typeof globalThis.gc !== 'function') {
    v8.setFlagsFromString('--expose_gc');
  }
  const runGc =
    typeof globalThis.gc === 'function' ? globalThis.gc : vm.runInNewContext('gc');

  const sizes = [100, 1000, 10000];
  const results = [];

  const loadStore = (size) => {
    const store = createGenUiSurfaceStore({
      surfaceId: `bench-${size}`,
      limits: { maxNodes: Math.max(2000, size + 100) },
    });
    const envelope = buildLargeEnvelope(size, 1, 1);
    const loadStartNs = process.hrtime.bigint();
    const loadRes = store.applyPatch(envelope);
    const loadEndNs = process.hrtime.bigint();
    assert.equal(loadRes.applied, true);
    assert.equal(store.getStats().nodeCount, size);
    return { store, fullLoadMs: Number(loadEndNs - loadStartNs) / 1e6 };
  };

  for (const size of sizes) {
    runGc();
    const heapBefore = process.memoryUsage().heapUsed;

    const { store, fullLoadMs } = loadStore(size);

    runGc();
    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaMB = (heapAfter - heapBefore) / (1024 * 1024);

    // Keep one target node subscribed so benchmark includes ShallowRef notification cost
    const targetId = `item_${Math.max(1, Math.floor(size / 2))}`;
    const tick = store.subscribeNode(targetId);

    // Warmup JIT
    let seq = 2;
    for (let w = 0; w < 25; w += 1) {
      store.applyPatch({
        revision: 1,
        seq: seq++,
        ops: [{ op: 'patch_props', id: targetId, props: { priceCent: 2000 + w } }],
      });
    }

    const patchDurationsUs = [];
    const iterations = 200;
    for (let i = 0; i < iterations; i += 1) {
      const t0 = process.hrtime.bigint();
      store.applyPatch({
        revision: 1,
        seq: seq++,
        ops: [{ op: 'patch_props', id: targetId, props: { priceCent: 3000 + i } }],
      });
      const t1 = process.hrtime.bigint();
      patchDurationsUs.push(Number(t1 - t0) / 1000);
    }

    assert.equal(tick.value, 25 + iterations);
    store.unsubscribeNode(targetId);

    patchDurationsUs.sort((a, b) => a - b);
    const patchP50Us = percentile(patchDurationsUs, 0.5);
    const patchP95Us = percentile(patchDurationsUs, 0.95);
    const speedup = (fullLoadMs * 1000) / Math.max(patchP50Us, 0.001);

    results.push({
      size,
      fullLoadMs,
      patchP50Us,
      patchP95Us,
      speedup,
      heapDeltaMB,
    });
  }

  console.log('\n[GenUI-X Benchmark Summary]');
  for (const r of results) {
    console.log(
      `  nodes=${String(r.size).padStart(5)} | fullLoad=${r.fullLoadMs.toFixed(3)} ms | patchP50=${r.patchP50Us.toFixed(2)} us | patchP95=${r.patchP95Us.toFixed(2)} us | speedup=${r.speedup.toFixed(1)}x | heapDelta=${r.heapDeltaMB.toFixed(2)} MB`,
    );
  }

  for (const r of results) {
    assert.ok(
      r.patchP50Us < 100,
      `Expected patch P50 < 100 us at ${r.size} nodes, got ${r.patchP50Us.toFixed(2)} us`,
    );
    assert.ok(
      r.speedup > 1,
      `Expected speedup > 1x at ${r.size} nodes, got ${r.speedup.toFixed(2)}x`,
    );
  }

  const tenK = results.find((r) => r.size === 10000);
  assert.ok(tenK);
  assert.ok(
    tenK.heapDeltaMB < 35,
    `Expected 10k nodes heapDelta < 35 MB, got ${tenK.heapDeltaMB.toFixed(2)} MB`,
  );
  assert.ok(
    tenK.patchP50Us < 100,
    `Expected 10k nodes single-node patch P50 < 100 us, got ${tenK.patchP50Us.toFixed(2)} us`,
  );
});

// ---------------------------------------------------------------------------
// 7. Virtualization computeVirtualRange correctness on 10,000 items
// ---------------------------------------------------------------------------

test('7. Virtualization computeVirtualRange correctness on 10,000 items', () => {
  // Below / at threshold disables virtualization
  const small = computeVirtualRange({
    total: VIRTUAL_THRESHOLD,
    scrollTop: 200,
    viewportHeight: 480,
    itemHeight: 80,
  });
  assert.deepEqual(small, {
    virtualized: false,
    start: 0,
    end: VIRTUAL_THRESHOLD,
    topSpacer: 0,
    bottomSpacer: 0,
    totalHeight: VIRTUAL_THRESHOLD * 80,
  });

  const total = 10000;
  const itemHeight = 80;
  const viewportHeight = 480;
  const overscan = 4;
  const totalHeight = total * itemHeight;

  // Top of 10,000-item list
  const atTop = computeVirtualRange({ total, scrollTop: 0, viewportHeight, itemHeight, overscan });
  assert.deepEqual(atTop, {
    virtualized: true,
    start: 0,
    end: 10,
    topSpacer: 0,
    bottomSpacer: (total - 10) * itemHeight,
    totalHeight,
  });

  // Middle of 10,000-item list (item 5000)
  const atMid = computeVirtualRange({
    total,
    scrollTop: 5000 * itemHeight,
    viewportHeight,
    itemHeight,
    overscan,
  });
  assert.deepEqual(atMid, {
    virtualized: true,
    start: 4996,
    end: 5010,
    topSpacer: 4996 * itemHeight,
    bottomSpacer: (total - 5010) * itemHeight,
    totalHeight,
  });

  // Bottom of 10,000-item list
  const atBottom = computeVirtualRange({
    total,
    scrollTop: totalHeight - viewportHeight,
    viewportHeight,
    itemHeight,
    overscan,
  });
  assert.deepEqual(atBottom, {
    virtualized: true,
    start: 9990,
    end: 10000,
    topSpacer: 9990 * itemHeight,
    bottomSpacer: 0,
    totalHeight,
  });

  // Clamping & invariant check across edge & arbitrary scroll positions
  for (const scrollTop of [-500, 0, 123, 50000, 400000, 799520, 9999999]) {
    const r = computeVirtualRange({ total, scrollTop, viewportHeight, itemHeight, overscan });
    assert.equal(r.virtualized, true);
    assert.ok(r.start >= 0 && r.start <= r.end && r.end <= total);
    assert.ok(r.topSpacer >= 0 && r.bottomSpacer >= 0);
    assert.equal(r.topSpacer + (r.end - r.start) * itemHeight + r.bottomSpacer, r.totalHeight);
  }

  // Reactive useVirtualWindow on 10,000 items
  const items = Array.from({ length: total }, (_, idx) => ({ id: idx }));
  const win = useVirtualWindow(() => items, { itemHeight, viewportHeight, overscan });
  assert.equal(win.range.value.start, 0);
  assert.equal(win.range.value.end, 10);
  assert.equal(win.visibleItems.value.length, 10);
  assert.equal(win.visibleItems.value[0].id, 0);

  win.onScroll(5000 * itemHeight);
  assert.equal(win.range.value.start, 4996);
  assert.equal(win.range.value.end, 5010);
  assert.equal(win.visibleItems.value.length, 14);
  assert.equal(win.visibleItems.value[0].id, 4996);
  assert.equal(win.visibleItems.value[13].id, 5009);
});
