import assert from 'node:assert/strict';
import test from 'node:test';
import { createGuideConversationTransport } from '../src/services/guide-conversation.js';

test('streamTurn relays ui_patch before completed, records firstUiPatchMs <= completedMs, and drops stale revisions', async () => {
  const receivedPatches = [];
  let resetSeen = null;
  let completedMeta = null;

  const transport = createGuideConversationTransport({
    request: async () => ({}),
    streamRequest: async (_path, { onEvent }) => {
      await onEvent('started', { schemaVersion: 2, seq: 1, revision: 1, conversationId: 'conv-genui-1' });
      await onEvent('ui_patch', {
        schemaVersion: 2,
        seq: 2,
        revision: 1,
        conversationId: 'conv-genui-1',
        data: {
          surfaceId: 's1',
          revision: 1,
          seq: 2,
          reset: false,
          ops: [
            { op: 'upsert_node', id: 'root', type: 'Stack', props: { gap: 'md' }, children: ['c1'] },
            { op: 'set_root', rootId: 'root' },
          ],
        },
      });
      await onEvent('delta', { schemaVersion: 2, seq: 3, revision: 1, data: { text: '正在推荐无糖饮料' } });
      await onEvent('reset', {
        schemaVersion: 2,
        seq: 4,
        revision: 2,
        data: { reason: 'STREAM_RECONCILED', clearPreview: true, replacementText: '安全校验后的最终推荐' },
      });
      // Stale revision=1 ui_patch MUST be dropped after revision=2 reset!
      await onEvent('ui_patch', {
        schemaVersion: 2,
        seq: 5,
        revision: 1,
        data: { surfaceId: 's1', revision: 1, seq: 5, ops: [{ op: 'remove_node', id: 'root' }] },
      });
      // Fresh revision=2 ui_patch MUST pass through!
      await onEvent('ui_patch', {
        schemaVersion: 2,
        seq: 6,
        revision: 2,
        data: {
          surfaceId: 's1',
          revision: 2,
          seq: 6,
          reset: true,
          final: true,
          ops: [{ op: 'set_root', rootId: 'root_v2' }],
        },
      });
      await onEvent('completed', {
        schemaVersion: 2,
        seq: 7,
        revision: 2,
        data: {
          conversationId: 'conv-genui-1',
          answer: '安全校验后的最终推荐',
          mode: 'LLM',
          retrievalMode: 'BM25_DEGRADED',
          citations: [],
          latencyMs: 120,
        },
      });
    },
  });

  const result = await transport.streamTurn({
    question: '推荐20元无糖饮料',
    onUiPatch: (patch) => receivedPatches.push(patch),
    onReset: (evt) => {
      resetSeen = evt;
    },
    onCompleted: (_payload, meta) => {
      completedMeta = meta;
    },
  });

  assert.equal(result.completed, true);
  assert.equal(receivedPatches.length, 2, 'stale revision=1 ui_patch must be dropped');
  assert.equal(receivedPatches[0].revision, 1);
  assert.equal(receivedPatches[1].revision, 2);
  assert.equal(receivedPatches[1].final, true);
  assert.equal(resetSeen?.revision, 2);
  assert.equal(result.telemetry.uiPatchCount, 2);
  assert.ok(result.telemetry.firstUiPatchMs !== null, 'firstUiPatchMs must be recorded');
  assert.ok(result.telemetry.completedMs !== null, 'completedMs must be recorded');
  assert.ok(
    result.telemetry.firstUiPatchMs <= result.telemetry.completedMs,
    'first UI patch must arrive no later than completion',
  );
  assert.equal(completedMeta?.telemetry?.uiPatchCount, 2);
});

test('Red-Team C-1/H-1/M-5/L-1: resetSession enables Turn 2+, diamond DAG blocked O(N), late post-cancel ui_patch ignored, fixed-point XSS stripped', async () => {
  const { readFileSync } = await import('node:fs');
  const { registerHooks } = await import('node:module');
  const { fileURLToPath } = await import('node:url');
  const ts = (await import('typescript')).default;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z0-9]+$/i.test(specifier) && context.parentURL) {
        for (const ext of ['.ts', '.js']) {
          const u = new URL(specifier + ext, context.parentURL);
          try {
            readFileSync(fileURLToPath(u));
            return { url: u.href, shortCircuit: true };
          } catch {}
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.endsWith('.ts')) {
        const fp = fileURLToPath(url);
        const out = ts.transpileModule(readFileSync(fp, 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
          fileName: fp,
        });
        return { format: 'module', shortCircuit: true, source: out.outputText };
      }
      return nextLoad(url, context);
    },
  });

  const { createGenUiSurfaceStore } = await import('../src/genui/surface-store.ts');
  const { isSafeUrl, sanitizeString } = await import('../src/genui/security.ts');

  // C-1: Turn 1 advances to revision=2, seq=9 -> resetSession() -> Turn 2 revision=1, seq=2 MUST apply!
  const store = createGenUiSurfaceStore({ surfaceId: 'multi-turn' });
  store.applyPatch({
    surfaceId: 'multi-turn',
    revision: 2,
    seq: 9,
    reset: true,
    ops: [
      { op: 'upsert_node', id: 'root', type: 'Stack', props: {}, children: [] },
      { op: 'set_root', rootId: 'root' },
    ],
  });
  store.resetSession();
  const turn2 = store.applyPatch({
    surfaceId: 'multi-turn',
    revision: 1,
    seq: 2,
    reset: false,
    ops: [
      { op: 'upsert_node', id: 'root', type: 'Stack', props: {}, children: ['t2_card'] },
      { op: 'upsert_node', id: 't2_card', type: 'Text', props: { text: 'Turn 2 OK' }, children: [] },
      { op: 'set_root', rootId: 'root' },
    ],
  });
  assert.equal(turn2.applied, true, 'Turn 2 revision=1 seq=2 must not be dropped after resetSession');
  assert.equal(store.getNode('t2_card')?.props?.text, 'Turn 2 OK');

  // H-1: 3-way depth-14 Diamond DAG MUST enforce single-parent tree invariant & finish < 50ms
  const dagStore = createGenUiSurfaceStore({ surfaceId: 'dag-dos' });
  const dagOps = [];
  for (let lvl = 0; lvl < 14; lvl += 1) {
    const nextIds = [`n_${lvl + 1}_0`, `n_${lvl + 1}_1`, `n_${lvl + 1}_2`];
    const curIds = lvl === 0 ? ['root'] : [`n_${lvl}_0`, `n_${lvl}_1`, `n_${lvl}_2`];
    for (const cid of curIds) {
      dagOps.push({ op: 'upsert_node', id: cid, type: 'Stack', props: {}, children: nextIds });
    }
  }
  dagOps.push({ op: 'set_root', rootId: 'root' });
  const t0 = performance.now();
  dagStore.applyPatch({ surfaceId: 'dag-dos', revision: 1, seq: 1, reset: true, ops: dagOps });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `Diamond DAG sanitization must stay O(N), took ${elapsedMs}ms`);
  // n_1_0 owned by root -> n_2_0 can ONLY be owned by n_1_0, NOT n_1_1 or n_1_2!
  assert.equal(dagStore.getChildren('n_1_0').includes('n_2_0'), true);
  assert.equal(dagStore.getChildren('n_1_1').includes('n_2_0'), false);
  assert.equal(dagStore.getChildren('n_1_2').includes('n_2_0'), false);

  // L-1: Fixed-point XSS & localhost URL rejection
  assert.equal(isSafeUrl('https://localhost/evil'), false);
  assert.equal(isSafeUrl('https://127.0.0.1/evil'), false);
  assert.equal(isSafeUrl('./images/demo.jpg'), true);
  assert.equal(isSafeUrl('./../secret'), false);
  assert.equal(sanitizeString('<scr<script>ipt>alert(1)</script>').value.toLowerCase().includes('<script'), false);

  // M-5: Late ui_patch after cancelled MUST be ignored
  const patchesAfterCancel = [];
  const cancelTransport = createGuideConversationTransport({
    request: async () => ({}),
    streamRequest: async (_p, { onEvent }) => {
      await onEvent('started', { schemaVersion: 2, seq: 1, revision: 1, conversationId: 'conv-c1' });
      await onEvent('cancelled', { schemaVersion: 2, seq: 2, revision: 1, errorCode: 'CANCELLED' });
      await onEvent('ui_patch', {
        schemaVersion: 2,
        seq: 3,
        revision: 1,
        data: { surfaceId: 's', revision: 1, seq: 3, ops: [{ op: 'set_root', rootId: 'ghost' }] },
      });
    },
  });
  const cRes = await cancelTransport.streamTurn({
    question: '取消测试',
    onUiPatch: (p) => patchesAfterCancel.push(p),
  });
  assert.equal(cRes.cancelled, true);
  assert.equal(patchesAfterCancel.length, 0, 'late ui_patch after cancelled must be ignored');
});

