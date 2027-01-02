import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker as NodeWorkerThread } from 'node:worker_threads';

import {
  createCompilerSession,
  loadFrozenComponentRegistry,
  type BlockPatchEnvelope,
  type ProgramManifest,
} from '@campus-shopping/intelligent-ui-compiler';

import {
  BrowserRuntimeHost,
  InProcessQuickJsWorkerTransport,
  QuickJsWasmEngine,
  RuntimeSessionEngine,
  type EvaluatedUiNode,
  type RuntimeWorkerTransport,
  type WorkerRpcRequest,
  type WorkerRpcResponse,
} from '../src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const HANDOVER_DIR = path.join(
  REPO_ROOT,
  'docs',
  'architecture',
  'intelligent-ui-reconstruction',
  'phase-02',
  'handover-samples',
);

const utf8Enc = new TextEncoder();
const registry = loadFrozenComponentRegistry();

function compileToEnvelopesAndManifest(
  source: string,
  opts: {
    sessionId: string;
    messageId: string;
    conversationId?: string;
    tenantId?: string | null;
    chunkSize?: number;
  },
): {
  readonly envelopes: BlockPatchEnvelope[];
  readonly manifest: ProgramManifest;
} {
  const session = createCompilerSession(
    {
      sessionId: opts.sessionId,
      messageId: opts.messageId,
      conversationId: opts.conversationId ?? `conv_${opts.messageId}`,
      tenantId: opts.tenantId ?? null,
    },
    registry,
  );
  const bytes = utf8Enc.encode(source);
  const step = opts.chunkSize ?? bytes.byteLength;
  const envelopes: BlockPatchEnvelope[] = [];
  for (let i = 0; i < bytes.byteLength; i += Math.max(1, step)) {
    const chunk = bytes.subarray(i, Math.min(bytes.byteLength, i + Math.max(1, step)));
    const delta = session.pushBytes(chunk);
    if (delta.envelope) envelopes.push(delta.envelope);
  }
  const fin = session.finish('EOF_NORMAL');
  if (fin.envelope) envelopes.push(fin.envelope);
  const manifest = session.exportProgramSnapshot();
  session.dispose();
  return { envelopes, manifest };
}

function collectAllNodes(roots: readonly EvaluatedUiNode[]): EvaluatedUiNode[] {
  const all: EvaluatedUiNode[] = [];
  const walk = (n: EvaluatedUiNode): void => {
    all.push(n);
    for (const c of n.children) walk(c);
  };
  for (const r of roots) walk(r);
  return all;
}

function collectRenderedText(roots: readonly EvaluatedUiNode[]): string {
  const parts: string[] = [];
  const walk = (n: EvaluatedUiNode): void => {
    if (n.textContent) parts.push(n.textContent);
    if (n.props.value !== undefined && typeof n.props.value !== 'object') {
      parts.push(String(n.props.value));
    }
    for (const c of n.children) walk(c);
  };
  for (const r of roots) walk(r);
  return parts.join(' ');
}

class NodeWorkerThreadTransport implements RuntimeWorkerTransport {
  private readonly worker: NodeWorkerThread;

  constructor(workerEntryJsPath: string) {
    this.worker = new NodeWorkerThread(workerEntryJsPath);
  }

  postMessage(request: WorkerRpcRequest): void {
    this.worker.postMessage(request);
  }

  onMessage(handler: (response: WorkerRpcResponse) => void): void {
    this.worker.on('message', (msg: WorkerRpcResponse) => handler(msg));
  }

  onError(handler: (err: Error) => void): void {
    this.worker.on('error', (err) => handler(err));
  }

  terminate(): void {
    void this.worker.terminate();
  }
}

test('Handover Gate A: loads and executes all 8 Phase 02 handover samples in QuickJS-NG WASM & proves incremental patch == manifest parity', async () => {
  const files = fs
    .readdirSync(HANDOVER_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();
  assert.equal(files.length, 8, 'Expected exactly 8 Phase 02 handover samples');

  const engine = await QuickJsWasmEngine.create({ applyWorkerGlobalLockdown: false });
  assert.equal(engine.engineIdentity.engineFamily, 'quickjs-ng');
  assert.equal(engine.engineIdentity.engineVersion, '0.12.1');
  assert.equal(engine.engineIdentity.wasmByteLength, 528551);
  assert.equal(engine.engineIdentity.wasmMagicVerified, true);
  assert.equal(engine.engineIdentity.hostRealmModelCodeExecutions, 0);

  for (const file of files) {
    const raw = JSON.parse(fs.readFileSync(path.join(HANDOVER_DIR, file), 'utf8')) as {
      sampleId: string;
      rawSource: string;
      streamTermination: string;
      programManifest: ProgramManifest;
      canonicalReplayedAst: { children: unknown[] };
    };

    // 1. Load directly from frozen handover ProgramManifest
    const manifestSession = new RuntimeSessionEngine({
      engine,
      createPayload: {
        sessionId: `${raw.programManifest.sessionId}_manifest`,
        messageId: raw.programManifest.messageId,
        conversationId: raw.programManifest.conversationId,
        tenantId: raw.programManifest.tenantId,
      },
    });
    manifestSession.seedStaticTextBuffersFromAstNodes(raw.canonicalReplayedAst);
    const manifestRes = manifestSession.loadProgramManifestNow(raw.programManifest);

    // 2. For EOF_NORMAL samples, also compile rawSource in 19-byte chunks and replay every BlockPatchEnvelope incrementally
    if (raw.streamTermination === 'EOF_NORMAL') {
      const { envelopes } = compileToEnvelopesAndManifest(raw.rawSource, {
        sessionId: `${raw.programManifest.sessionId}_patch`,
        messageId: raw.programManifest.messageId,
        conversationId: raw.programManifest.conversationId,
        tenantId: raw.programManifest.tenantId,
        chunkSize: 19,
      });
      const patchSession = new RuntimeSessionEngine({
        engine,
        createPayload: {
          sessionId: `${raw.programManifest.sessionId}_patch`,
          messageId: raw.programManifest.messageId,
          conversationId: raw.programManifest.conversationId,
          tenantId: raw.programManifest.tenantId,
        },
      });
      let lastPatchOut = null;
      for (const env of envelopes) {
        lastPatchOut = patchSession.applyPatchEnvelopeNow(env).output;
      }
      assert.ok(lastPatchOut);
      assert.deepEqual(
        lastPatchOut.committedStateSnapshot,
        manifestRes.output.committedStateSnapshot,
        `State parity mismatch on ${file}`,
      );
      assert.deepEqual(
        lastPatchOut.derivedSnapshot,
        manifestRes.output.derivedSnapshot,
        `Derived parity mismatch on ${file}`,
      );
      patchSession.dispose();
    }

    // Sample 08 specifically verifies local error isolation: block:ui-1 healthy button still increments!
    if (raw.sampleId === '08-local-failure-recovery') {
      const safeBtn = collectAllNodes(manifestRes.output.evaluatedNodes).find(
        (n) => n.localKey === 'safe-btn',
      );
      assert.ok(safeBtn?.events.onClick?.ready, 'Sample 08 healthy block button must remain ready');
      const receipt = await manifestSession.enqueueUserEvent({
        dispatchSeq: 1,
        eventId: safeBtn.events.onClick.eventId,
        deliveryMode: 'discrete_barrier',
        payload: undefined,
        clientEnqueueTimestampMs: performance.now(),
      });
      assert.equal(receipt.status, 'COMMITTED');
      assert.equal(receipt.output?.committedStateSnapshot['state::block:ui-1::safeCount'], 3);
    }

    manifestSession.dispose();
  }

  assert.equal(engine.handleRegistry.snapshot().liveVmCount, 0);
  assert.equal(engine.handleRegistry.snapshot().liveContextCount, 0);
  assert.equal(engine.handleRegistry.snapshot().liveHandleCount, 0);
});

test('20 Mandatory Generality, State-Protection, Barrier, Transaction & Resource Tests (Section 21 #1-#20)', async () => {
  const host = new BrowserRuntimeHost({
    transportFactory: () => new InProcessQuickJsWorkerTransport(),
  });

  // #1: Simple counter clicked 100 consecutive times + #17: interactive after EOF
  {
    const src = [
      ':::js',
      'const count = state(0);',
      'const doubled = derived(() => count.value * 2);',
      ':::',
      '<Card key="c"><Text>val={count.value}/{doubled.value}</Text><Button key="b" onClick={() => { count.value = count.value + 1; }}>+1</Button></Card>',
    ].join('\n');
    const { envelopes } = compileToEnvelopesAndManifest(src, {
      sessionId: 'gen_01',
      messageId: 'msg_gen_01',
      conversationId: 'conv_gen',
      tenantId: 'tenant_a',
      chunkSize: 25,
    });
    await host.createSession({
      sessionId: 'gen_01',
      messageId: 'msg_gen_01',
      conversationId: 'conv_gen',
      tenantId: 'tenant_a',
    });
    let out = null;
    for (const env of envelopes) {
      out = await host.applyPatchEnvelope('gen_01', env);
    }
    assert.equal(out?.streamTermination, 'EOF_NORMAL');
    const btn = collectAllNodes(out!.evaluatedNodes).find((n) => n.localKey === 'b')!;
    for (let k = 1; k <= 100; k += 1) {
      const r = await host.dispatchEvent({
        sessionId: 'gen_01',
        eventId: btn.events.onClick.eventId,
        deliveryMode: 'discrete_barrier',
      });
      assert.equal(r.status, 'COMMITTED');
      assert.equal(r.output?.committedStateSnapshot['state::block:ui-1::count'], k);
      assert.equal(r.output?.derivedSnapshot['derived::block:ui-1::doubled'], k * 2);
    }
    await host.disposeSession('gen_01');
  }

  // #2 & #12 & #19: Mutate count 0 -> 7 mid-stream before EOF, then stream 105 more patches + duplicate replay; init count stays 1!
  {
    const head =
      ':::js\nconst count = state(0);\n:::\n<Card key="c1"><Slider key="sl" min={0} max={50} step={1} bind={count} /></Card>\n\n';
    const tailParagraphs = Array.from(
      { length: 105 },
      (_, idx) => `段落补充说明第 ${idx + 1} 条。\n\n`,
    ).join('') + ':::js\nconst extra = state(10);\n:::\n<Card key="c2"><Text>{extra.value}</Text></Card>';
    const fullBytes = utf8Enc.encode(head + tailParagraphs);
    const headBytesLen = utf8Enc.encode(head).byteLength;

    const session = createCompilerSession(
      { sessionId: 'gen_02', messageId: 'msg_gen_02', conversationId: 'conv_gen' },
      registry,
    );
    await host.createSession({
      sessionId: 'gen_02',
      messageId: 'msg_gen_02',
      conversationId: 'conv_gen',
      tenantId: null,
    });

    const dHead = session.pushBytes(fullBytes.subarray(0, headBytesLen));
    assert.ok(dHead.envelope);
    const outHead = await host.applyPatchEnvelope('gen_02', dHead.envelope);
    // Duplicate ProgramDelta / envelope replay (#12)
    const dupOut = await host.applyPatchEnvelope('gen_02', dHead.envelope);
    assert.equal(dupOut.timing.stateInitializerCallsBySlot['state::block:ui-1::count'], 1);

    // User changes count from 0 -> 7 mid-stream!
    const slider = collectAllNodes(outHead.evaluatedNodes).find((n) => n.localKey === 'sl')!;
    const set7 = await host.dispatchEvent({
      sessionId: 'gen_02',
      eventId: slider.events.onChange.eventId,
      deliveryMode: 'continuous_coalesceable',
      payload: 7,
    });
    assert.equal(set7.status, 'COMMITTED');
    assert.equal(set7.output?.committedStateSnapshot['state::block:ui-1::count'], 7);

    // Stream >= 100 more incremental patches interleaved with interaction (#19)
    let cursor = headBytesLen;
    let extraPatchCount = 0;
    const stepSize = Math.max(1, Math.floor((fullBytes.byteLength - headBytesLen) / 110));
    let latestOut = set7.output!;
    while (cursor < fullBytes.byteLength) {
      const nextEnd = Math.min(fullBytes.byteLength, cursor + stepSize);
      const d = session.pushBytes(fullBytes.subarray(cursor, nextEnd));
      cursor = nextEnd;
      if (d.envelope) {
        latestOut = await host.applyPatchEnvelope('gen_02', d.envelope);
        extraPatchCount += 1;
        assert.equal(
          latestOut.committedStateSnapshot['state::block:ui-1::count'],
          7,
          `count must remain 7 at patch #${extraPatchCount}`,
        );
      }
    }
    const fin = session.finish('EOF_NORMAL');
    if (fin.envelope) {
      latestOut = await host.applyPatchEnvelope('gen_02', fin.envelope);
      extraPatchCount += 1;
    }
    session.dispose();
    assert.ok(extraPatchCount >= 100, `Expected >= 100 subsequent patches, got ${extraPatchCount}`);
    assert.equal(latestOut.committedStateSnapshot['state::block:ui-1::count'], 7);
    assert.equal(
      latestOut.timing.stateInitializerCallsBySlot['state::block:ui-1::count'],
      1,
      'Original state initializer must execute strictly 1 time across 100+ patches and EOF',
    );
    await host.disposeSession('gen_02');
  }

  // #3, #4, #5: Two UI Blocks holding same-named `count`, document-shared state, and cross-message/tenant isolation
  {
    const multiBlockSrc = [
      ':::js scope="document"',
      'const docShared = state(100);',
      ':::',
      ':::js',
      'const count = state(1);',
      ':::',
      '<Card key="b1"><Button key="inc1" onClick={() => { count.value += 1; docShared.value += 10; }}>{count.value}/{docShared.value}</Button></Card>',
      '',
      '分隔说明段落',
      '',
      ':::js',
      'const count = state(50);',
      ':::',
      '<Card key="b2"><Button key="inc2" onClick={() => { count.value += 5; }}>{count.value}/{docShared.value}</Button></Card>',
    ].join('\n');

    const msgA = compileToEnvelopesAndManifest(multiBlockSrc, {
      sessionId: 'gen_03_a',
      messageId: 'msg_iso_a',
      conversationId: 'conv_1',
      tenantId: 'tenant_1',
    });
    const msgB = compileToEnvelopesAndManifest(multiBlockSrc, {
      sessionId: 'gen_03_b',
      messageId: 'msg_iso_b',
      conversationId: 'conv_2',
      tenantId: 'tenant_2',
    });

    await host.createSession({
      sessionId: 'gen_03_a',
      messageId: 'msg_iso_a',
      conversationId: 'conv_1',
      tenantId: 'tenant_1',
    });
    await host.createSession({
      sessionId: 'gen_03_b',
      messageId: 'msg_iso_b',
      conversationId: 'conv_2',
      tenantId: 'tenant_2',
    });

    const outA0 = await host.loadProgramManifest('gen_03_a', msgA.manifest);
    const outB0 = await host.loadProgramManifest('gen_03_b', msgB.manifest);
    assert.equal(outA0.committedStateSnapshot['state::block:ui-1::count'], 1);
    assert.equal(outA0.committedStateSnapshot['state::block:ui-2::count'], 50);

    const btn1A = collectAllNodes(outA0.evaluatedNodes).find((n) => n.localKey === 'inc1')!;
    const rA = await host.dispatchEvent({
      sessionId: 'gen_03_a',
      eventId: btn1A.events.onClick.eventId,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(rA.output?.committedStateSnapshot['state::block:ui-1::count'], 2);
    assert.equal(rA.output?.committedStateSnapshot['state::block:ui-2::count'], 50);
    assert.equal(rA.output?.committedStateSnapshot['state::doc::docShared'], 110);

    // Message B in tenant_2 must be 100% unaffected (#5)
    const btn2B = collectAllNodes(outB0.evaluatedNodes).find((n) => n.localKey === 'inc2')!;
    const rB = await host.dispatchEvent({
      sessionId: 'gen_03_b',
      eventId: btn2B.events.onClick.eventId,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(rB.output?.committedStateSnapshot['state::block:ui-1::count'], 1);
    assert.equal(rB.output?.committedStateSnapshot['state::block:ui-2::count'], 55);
    assert.equal(rB.output?.committedStateSnapshot['state::doc::docShared'], 100);

    await host.disposeSession('gen_03_a');
    await host.disposeSession('gen_03_b');
  }

  // #6, #7, #8, #10: 3-state write + nested array mutation + throw rolls back ALL 3; 2nd failed tx preserves 1st; multi-level selective derived; helper call
  {
    const txSrc = [
      ':::js',
      'const a = state(10);',
      'const b = state(20);',
      'const c = state([1, 2]);',
      'const unrelated = state(999);',
      'const d1 = derived(() => a.value + b.value);',
      'const d2 = derived(() => d1.value * 2 + c.value.length);',
      'const dUnrelated = derived(() => unrelated.value + 1);',
      'function applyValidStep() {',
      '  batch(() => {',
      '    a.value = a.value + 5;',
      '    b.value = b.value + 5;',
      '    c.value = [...c.value, 3];',
      '  });',
      '}',
      'function applyExplodingStep() {',
      '  a.value = 777;',
      '  b.value = 888;',
      '  c.value.push(999);',
      '  throw "boom after mutating 3 states";',
      '}',
      ':::',
      '<Card key="tx"><Text>{d2.value}/{dUnrelated.value}</Text><Button key="ok" onClick={applyValidStep}>OK</Button><Button key="fail" onClick={applyExplodingStep}>FAIL</Button></Card>',
    ].join('\n');

    const { manifest } = compileToEnvelopesAndManifest(txSrc, {
      sessionId: 'gen_06',
      messageId: 'msg_gen_06',
    });
    await host.createSession({
      sessionId: 'gen_06',
      messageId: 'msg_gen_06',
      conversationId: 'conv_gen',
      tenantId: null,
    });
    const out0 = await host.loadProgramManifest('gen_06', manifest);
    const okBtn = collectAllNodes(out0.evaluatedNodes).find((n) => n.localKey === 'ok')!;
    const failBtn = collectAllNodes(out0.evaluatedNodes).find((n) => n.localKey === 'fail')!;

    // 1st transaction succeeds (#7, #8, #10)
    const r1 = await host.dispatchEvent({
      sessionId: 'gen_06',
      eventId: okBtn.events.onClick.eventId,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(r1.status, 'COMMITTED');
    assert.equal(r1.output?.committedStateSnapshot['state::block:ui-1::a'], 15);
    assert.equal(r1.output?.committedStateSnapshot['state::block:ui-1::b'], 25);
    assert.deepEqual(r1.output?.committedStateSnapshot['state::block:ui-1::c'], [1, 2, 3]);
    assert.equal(r1.output?.derivedSnapshot['derived::block:ui-1::d1'], 40);
    assert.equal(r1.output?.derivedSnapshot['derived::block:ui-1::d2'], 83);
    // Unrelated derived was NOT recomputed (#8)!
    assert.equal(r1.output?.timing.derivedRecomputedCount, 2);
    assert.equal(r1.output?.timing.derivedSkippedCount, 1);

    // 2nd transaction writes all 3 states (including array `.push(999)`) and throws (#6, #7)
    const r2 = await host.dispatchEvent({
      sessionId: 'gen_06',
      eventId: failBtn.events.onClick.eventId,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(r2.status, 'ROLLED_BACK');
    assert.ok(r2.rollbackRecoveryMs !== null && r2.rollbackRecoveryMs < 15);
    assert.equal(r2.output?.committedStateSnapshot['state::block:ui-1::a'], 15);
    assert.equal(r2.output?.committedStateSnapshot['state::block:ui-1::b'], 25);
    assert.deepEqual(r2.output?.committedStateSnapshot['state::block:ui-1::c'], [1, 2, 3]);
    assert.equal(r2.output?.derivedSnapshot['derived::block:ui-1::d2'], 83);

    await host.disposeSession('gen_06');
  }

  // #9 & #11 & #13 & #14 & #20: Dynamic list events, dynamic prop valid->invalid->recover, fragment conflict, retired event blocked, load healthy component after error
  {
    const dynPropSrc = [
      ':::js',
      'const maxVal = state(100);',
      'const rows = state([{ id: "r1", n: 1 }, { id: "r2", n: 2 }]);',
      'function bumpRow(id) {',
      '  rows.value = rows.value.map((r) => (r.id === id ? { ...r, n: r.n + 10 } : r));',
      '}',
      'function removeRow(id) {',
      '  rows.value = rows.value.filter((r) => r.id !== id);',
      '}',
      ':::',
      '<Card key="dp">',
      '  <Slider key="rng" min={50} max={maxVal.value} step={1} value={60} />',
      '  <Button key="makeBad" onClick={() => { maxVal.value = 10; }}>设非法上限(10&lt;50)</Button>',
      '  <Button key="makeGood" onClick={() => { maxVal.value = 150; }}>设合法上限(150)</Button>',
      '  <Stack key="list">{rows.value.map((r) => (<Row key={r.id}><Text>{r.id}:{r.n}</Text><Button key="b" onClick={() => bumpRow(r.id)}>+</Button><Button key="del" onClick={() => removeRow(r.id)}>x</Button></Row>))}</Stack>',
      '</Card>',
    ].join('\n');

    const { manifest } = compileToEnvelopesAndManifest(dynPropSrc, {
      sessionId: 'gen_09',
      messageId: 'msg_gen_09',
    });
    await host.createSession({
      sessionId: 'gen_09',
      messageId: 'msg_gen_09',
      conversationId: 'conv_gen',
      tenantId: null,
    });
    const out0 = await host.loadProgramManifest('gen_09', manifest);
    const nodes0 = collectAllNodes(out0.evaluatedNodes);
    const makeBad = nodes0.find((n) => n.localKey === 'makeBad')!;
    const makeGood = nodes0.find((n) => n.localKey === 'makeGood')!;

    // #11: Attempt invalid dynamic prop (`min=50 > max=10`) -> fails validation, rolls back, then valid (`max=150`) succeeds!
    const badRes = await host.dispatchEvent({
      sessionId: 'gen_09',
      eventId: makeBad.events.onClick.eventId,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(badRes.status, 'ROLLED_BACK');
    assert.equal(badRes.diagnostics[0]?.errorCode, 'IUI-RT-VAL-005');
    assert.equal(badRes.output?.committedStateSnapshot['state::block:ui-1::maxVal'], 100);

    const goodRes = await host.dispatchEvent({
      sessionId: 'gen_09',
      eventId: makeGood.events.onClick.eventId,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(goodRes.status, 'COMMITTED');
    assert.equal(goodRes.output?.committedStateSnapshot['state::block:ui-1::maxVal'], 150);

    // #9 & #14: Click dynamic list item `r1` `+` button, then delete `r1`, then verify `r1`'s old event is REVOKED!
    const r1Row = collectAllNodes(goodRes.output!.evaluatedNodes).find(
      (n) => n.componentType === 'Row' && n.localKey === 'r1',
    )!;
    const r1PlusEventId = r1Row.children[1].events.onClick.eventId;
    const r1DelEventId = r1Row.children[2].events.onClick.eventId;

    const plusRes = await host.dispatchEvent({
      sessionId: 'gen_09',
      eventId: r1PlusEventId,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(plusRes.status, 'COMMITTED');
    assert.match(collectRenderedText(plusRes.output!.evaluatedNodes), /r1\s*:\s*11/);

    const delRes = await host.dispatchEvent({
      sessionId: 'gen_09',
      eventId: r1DelEventId,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(delRes.status, 'COMMITTED');

    // #14: Dispatched deleted/revoked event MUST NOT execute!
    const staleClickRes = await host.dispatchEvent({
      sessionId: 'gen_09',
      eventId: r1PlusEventId,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(staleClickRes.status, 'REJECTED_REVOKED');

    // #13: Same fragmentId with conflicting codeHash is rejected with `IUI-RT-FRAG-002`
    const tamperedManifest: ProgramManifest = {
      ...manifest,
      revision: manifest.revision + 1,
      fragments: [
        {
          ...manifest.fragments[0],
          codeHash: 'fnv1a64:0000000000000000',
        },
      ],
    };
    const conflictOut = await host.loadProgramManifest('gen_09', tamperedManifest);
    assert.ok(
      conflictOut.diagnostics.some((d) => d.errorCode === 'IUI-RT-FRAG-002'),
      'Conflicting codeHash on existing fragmentId must emit IUI-RT-FRAG-002',
    );

    // #20: After runtime error / conflict, loading a new healthy component block into the same session works!
    const appendedSrc =
      dynPropSrc +
      '\n\n分隔段\n\n:::js\nconst extraOk = state(42);\n:::\n<Card key="healthyAfterErr"><Button key="extraBtn" onClick={() => { extraOk.value += 1; }}>{extraOk.value}</Button></Card>';
    const appended = compileToEnvelopesAndManifest(appendedSrc, {
      sessionId: 'gen_09',
      messageId: 'msg_gen_09',
    });
    const afterLoadOut = await host.loadProgramManifest('gen_09', appended.manifest);
    const extraBtn = collectAllNodes(afterLoadOut.evaluatedNodes).find(
      (n) => n.localKey === 'extraBtn',
    )!;
    const extraClick = await host.dispatchEvent({
      sessionId: 'gen_09',
      eventId: extraBtn.events.onClick.eventId,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(extraClick.status, 'COMMITTED');
    assert.equal(extraClick.output?.committedStateSnapshot['state::block:ui-2::extraOk'], 43);
    // And block 1's state (`maxVal = 150`) is STILL intact!
    assert.equal(extraClick.output?.committedStateSnapshot['state::block:ui-1::maxVal'], 150);

    await host.disposeSession('gen_09');

    // #16: After session disposal, late event or resource messages MUST NOT resurrect state!
    const deadClick = await host.dispatchEvent({
      sessionId: 'gen_09',
      eventId: extraBtn.events.onClick.eventId,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(deadClick.status, 'REJECTED_DISPOSED');
  }

  // #15: Out-of-order, early, duplicate, error->recovery, and disposed-session resource responses
  {
    const resSrc = [
      ':::js',
      'const sku = resource("catalog.sku", { skuId: "sku_water_550" });',
      ':::',
      '<Card key="rc"><ResourceView key="rv1" resource={sku} /><ResourceView key="rv2" resource={sku} /></Card>',
    ].join('\n');
    const { envelopes } = compileToEnvelopesAndManifest(resSrc, {
      sessionId: 'gen_15',
      messageId: 'msg_gen_15',
      conversationId: 'conv_gen',
      chunkSize: 30,
    });
    await host.createSession({
      sessionId: 'gen_15',
      messageId: 'msg_gen_15',
      conversationId: 'conv_gen',
      tenantId: null,
    });

    // Inject early resource response (v2) BEFORE streaming patches arrive!
    const earlyRes = await host.injectResourceResponse({
      sessionId: 'gen_15',
      messageId: 'msg_gen_15',
      resourceId: 'resource::block:ui-1::sku',
      resourceVersion: 2,
      status: 'ready',
      data: { skuId: 'sku_water_550', priceCent: 200, label: 'v2-fresh' },
    });
    assert.equal(earlyRes.status, 'APPLIED');

    let prefetchEmitCount = 0;
    for (const env of envelopes) {
      const o = await host.applyPatchEnvelope('gen_15', env);
      prefetchEmitCount += o.prefetchRequests.length;
    }
    assert.equal(prefetchEmitCount, 1, 'Same resource must be prefetched at most once across stream');

    // Out-of-order stale v1 response MUST be rejected and NOT overwrite v2!
    const staleRes = await host.injectResourceResponse({
      sessionId: 'gen_15',
      messageId: 'msg_gen_15',
      resourceId: 'resource::block:ui-1::sku',
      resourceVersion: 1,
      status: 'ready',
      data: { skuId: 'sku_water_550', priceCent: 999, label: 'v1-stale' },
    });
    assert.equal(staleRes.status, 'REJECTED_STALE_VERSION');

    // Duplicate v2 response is idempotent
    const dupRes = await host.injectResourceResponse({
      sessionId: 'gen_15',
      messageId: 'msg_gen_15',
      resourceId: 'resource::block:ui-1::sku',
      resourceVersion: 2,
      status: 'ready',
      data: { skuId: 'sku_water_550', priceCent: 200, label: 'v2-fresh' },
    });
    assert.equal(dupRes.status, 'IGNORED_DUPLICATE_VERSION');

    // Error v3 -> Recovery v4 across both shared ResourceView nodes
    const errRes = await host.injectResourceResponse({
      sessionId: 'gen_15',
      messageId: 'msg_gen_15',
      resourceId: 'resource::block:ui-1::sku',
      resourceVersion: 3,
      status: 'error',
      errorCode: 'UPSTREAM_TIMEOUT',
    });
    assert.equal(errRes.status, 'APPLIED');

    const recRes = await host.injectResourceResponse({
      sessionId: 'gen_15',
      messageId: 'msg_gen_15',
      resourceId: 'resource::block:ui-1::sku',
      resourceVersion: 4,
      status: 'ready',
      data: { skuId: 'sku_water_550', priceCent: 200, label: 'v4-recovered' },
    });
    assert.equal(recRes.status, 'APPLIED');
    const rvNodes = collectAllNodes(recRes.output!.evaluatedNodes).filter(
      (n) => n.componentType === 'ResourceView',
    );
    assert.equal(rvNodes.length, 2);
    assert.equal(
      ((rvNodes[0].props.resource as { data?: { label?: string } })?.data)?.label,
      'v4-recovered',
    );
    assert.equal(
      ((rvNodes[1].props.resource as { data?: { label?: string } })?.data)?.label,
      'v4-recovered',
    );

    await host.disposeSession('gen_15');
    const postDisposeRes = await host.injectResourceResponse({
      sessionId: 'gen_15',
      messageId: 'msg_gen_15',
      resourceId: 'resource::block:ui-1::sku',
      resourceVersion: 5,
      status: 'ready',
      data: { label: 'v5-dead' },
    });
    assert.equal(postDisposeRes.status, 'REJECTED_DISPOSED_SESSION');
  }

  // #18: Continuous slider events coalesce BEFORE a discrete barrier click, NEVER across the discrete barrier!
  {
    const barrierSrc = [
      ':::js',
      'const sliderVal = state(0);',
      'const snapshots = state([]);',
      'function setSlider(v) { sliderVal.value = v; }',
      'function lockSnapshot() { snapshots.value = [...snapshots.value, sliderVal.value]; }',
      ':::',
      '<Card key="bar"><Slider key="sl" min={0} max={100} value={sliderVal.value} onChange={(v) => setSlider(v)} /><Button key="snap" onClick={lockSnapshot}>记录快照</Button></Card>',
    ].join('\n');
    const { manifest } = compileToEnvelopesAndManifest(barrierSrc, {
      sessionId: 'gen_18',
      messageId: 'msg_gen_18',
    });
    await host.createSession({
      sessionId: 'gen_18',
      messageId: 'msg_gen_18',
      conversationId: 'conv_gen',
      tenantId: null,
    });
    const out0 = await host.loadProgramManifest('gen_18', manifest);
    const sl = collectAllNodes(out0.evaluatedNodes).find((n) => n.localKey === 'sl')!;
    const snapBtn = collectAllNodes(out0.evaluatedNodes).find((n) => n.localKey === 'snap')!;

    // Fire burst simultaneously without awaiting in-between:
    // continuous(10), continuous(20), continuous(35), DISCRETE(lockSnapshot), continuous(70), continuous(90), DISCRETE(lockSnapshot)
    const receipts = await Promise.all([
      host.dispatchEvent({
        sessionId: 'gen_18',
        eventId: sl.events.onChange.eventId,
        deliveryMode: 'continuous_coalesceable',
        payload: 10,
      }),
      host.dispatchEvent({
        sessionId: 'gen_18',
        eventId: sl.events.onChange.eventId,
        deliveryMode: 'continuous_coalesceable',
        payload: 20,
      }),
      host.dispatchEvent({
        sessionId: 'gen_18',
        eventId: sl.events.onChange.eventId,
        deliveryMode: 'continuous_coalesceable',
        payload: 35,
      }),
      host.dispatchEvent({
        sessionId: 'gen_18',
        eventId: snapBtn.events.onClick.eventId,
        deliveryMode: 'discrete_barrier',
      }),
      host.dispatchEvent({
        sessionId: 'gen_18',
        eventId: sl.events.onChange.eventId,
        deliveryMode: 'continuous_coalesceable',
        payload: 70,
      }),
      host.dispatchEvent({
        sessionId: 'gen_18',
        eventId: sl.events.onChange.eventId,
        deliveryMode: 'continuous_coalesceable',
        payload: 90,
      }),
      host.dispatchEvent({
        sessionId: 'gen_18',
        eventId: snapBtn.events.onClick.eventId,
        deliveryMode: 'discrete_barrier',
      }),
    ]);

    const lastReceipt = receipts[receipts.length - 1];
    assert.equal(lastReceipt.status, 'COMMITTED');
    // If continuous(90) had illegally merged across the first discrete barrier, snapshots would be `[90, 90]` instead of `[35, 90]`!
    assert.deepEqual(
      lastReceipt.output?.committedStateSnapshot['state::block:ui-1::snapshots'],
      [35, 90],
      'Continuous events must never coalesce across a discrete barrier event!',
    );
    await host.disposeSession('gen_18');
  }

  const finalObs = await host.queryObservability();
  assert.equal(finalObs.totalLiveVmCount, 0);
  assert.equal(finalObs.totalLiveContextCount, 0);
  assert.equal(finalObs.totalLiveHandleCount, 0);
  host.dispose();
});

test('1,000-Step Deterministic Seeded PRNG State Evolution Differential Test (seed=20270102)', async () => {
  const SEED = 20270102;
  let rngState = SEED >>> 0;
  const nextRand = (): number => {
    // xorshift32 deterministic PRNG
    rngState ^= rngState << 13;
    rngState ^= rngState >>> 17;
    rngState ^= rngState << 5;
    return (rngState >>> 0) / 0x100000000;
  };
  const randInt = (min: number, max: number): number =>
    min + Math.floor(nextRand() * (max - min + 1));

  const diffSrc = [
    ':::js',
    'const bal = state(100);',
    'const hist = state([100]);',
    'const future = state([]);',
    'const locked = state(false);',
    'const checksum = derived(() => bal.value * 3 + hist.value.length * 7 - future.value.length * 5);',
    'function applyDelta(d) {',
    '  if (locked.value) return;',
    '  const next = Math.max(0, Math.min(500, bal.value + d));',
    '  if (d === 999) {',
    '    bal.value = 444;',
    '    hist.value.push(444);',
    '    throw "injected transactional fault";',
    '  }',
    '  batch(() => {',
    '    hist.value = [...hist.value.slice(-15), next];',
    '    bal.value = next;',
    '    future.value = [];',
    '  });',
    '}',
    'function toggleLock() { locked.value = !locked.value; }',
    'function undoStep() {',
    '  if (locked.value || hist.value.length <= 1) return;',
    '  const prev = hist.value[hist.value.length - 2];',
    '  batch(() => {',
    '    future.value = [bal.value, ...future.value.slice(0, 15)];',
    '    hist.value = hist.value.slice(0, -1);',
    '    bal.value = prev;',
    '  });',
    '}',
    'function redoStep() {',
    '  if (locked.value || future.value.length === 0) return;',
    '  const nxt = future.value[0];',
    '  batch(() => {',
    '    hist.value = [...hist.value.slice(-15), nxt];',
    '    future.value = future.value.slice(1);',
    '    bal.value = nxt;',
    '  });',
    '}',
    ':::',
    '<Card key="diff">',
    '  <Metric key="m" label="chk" value={checksum.value} />',
    '  <Slider key="delta" min={-50} max={1000} value={0} onChange={(v) => applyDelta(v)} />',
    '  <Button key="lock" onClick={toggleLock}>Lock</Button>',
    '  <Button key="undo" onClick={undoStep}>Undo</Button>',
    '  <Button key="redo" onClick={redoStep}>Redo</Button>',
    '</Card>',
  ].join('\n');

  const { manifest } = compileToEnvelopesAndManifest(diffSrc, {
    sessionId: 'diff_1000',
    messageId: 'msg_diff_1000',
  });
  const engine = await QuickJsWasmEngine.create({ applyWorkerGlobalLockdown: false });
  const session = new RuntimeSessionEngine({
    engine,
    createPayload: {
      sessionId: 'diff_1000',
      messageId: 'msg_diff_1000',
      conversationId: 'conv_diff',
      tenantId: null,
    },
  });
  const out0 = session.loadProgramManifestNow(manifest).output;
  const nodes0 = collectAllNodes(out0.evaluatedNodes);
  const evApply = nodes0.find((n) => n.localKey === 'delta')!.events.onChange.eventId;
  const evLock = nodes0.find((n) => n.localKey === 'lock')!.events.onClick.eventId;
  const evUndo = nodes0.find((n) => n.localKey === 'undo')!.events.onClick.eventId;
  const evRedo = nodes0.find((n) => n.localKey === 'redo')!.events.onClick.eventId;

  // Independent Oracle Reference State Machine
  let refBal = 100;
  let refHist = [100];
  let refFuture: number[] = [];
  let refLocked = false;

  for (let step = 1; step <= 1000; step += 1) {
    const roll = nextRand();
    let receipt;
    if (roll < 0.50) {
      const injectFault = nextRand() < 0.08;
      const d = injectFault ? 999 : randInt(-40, 45);
      receipt = await session.enqueueUserEvent({
        dispatchSeq: step,
        eventId: evApply,
        deliveryMode: 'continuous_coalesceable',
        payload: d,
        clientEnqueueTimestampMs: performance.now(),
      });
      if (!refLocked) {
        if (d === 999) {
          assert.equal(receipt.status, 'ROLLED_BACK');
        } else {
          assert.equal(receipt.status, 'COMMITTED');
          const next = Math.max(0, Math.min(500, refBal + d));
          refHist = [...refHist.slice(-15), next];
          refBal = next;
          refFuture = [];
        }
      } else {
        assert.equal(receipt.status, 'COMMITTED');
      }
    } else if (roll < 0.65) {
      receipt = await session.enqueueUserEvent({
        dispatchSeq: step,
        eventId: evLock,
        deliveryMode: 'discrete_barrier',
        payload: undefined,
        clientEnqueueTimestampMs: performance.now(),
      });
      assert.equal(receipt.status, 'COMMITTED');
      refLocked = !refLocked;
    } else if (roll < 0.85) {
      receipt = await session.enqueueUserEvent({
        dispatchSeq: step,
        eventId: evUndo,
        deliveryMode: 'discrete_barrier',
        payload: undefined,
        clientEnqueueTimestampMs: performance.now(),
      });
      assert.equal(receipt.status, 'COMMITTED');
      if (!refLocked && refHist.length > 1) {
        const prev = refHist[refHist.length - 2];
        refFuture = [refBal, ...refFuture.slice(0, 15)];
        refHist = refHist.slice(0, -1);
        refBal = prev;
      }
    } else {
      receipt = await session.enqueueUserEvent({
        dispatchSeq: step,
        eventId: evRedo,
        deliveryMode: 'discrete_barrier',
        payload: undefined,
        clientEnqueueTimestampMs: performance.now(),
      });
      assert.equal(receipt.status, 'COMMITTED');
      if (!refLocked && refFuture.length > 0) {
        const nxt = refFuture[0];
        refHist = [...refHist.slice(-15), nxt];
        refFuture = refFuture.slice(1);
        refBal = nxt;
      }
    }

    const snap = receipt.output!.committedStateSnapshot;
    const der = receipt.output!.derivedSnapshot;
    const expectedChecksum = refBal * 3 + refHist.length * 7 - refFuture.length * 5;

    assert.equal(snap['state::block:ui-1::bal'], refBal, `Step ${step} bal mismatch`);
    assert.deepEqual(snap['state::block:ui-1::hist'], refHist, `Step ${step} hist mismatch`);
    assert.deepEqual(snap['state::block:ui-1::future'], refFuture, `Step ${step} future mismatch`);
    assert.equal(snap['state::block:ui-1::locked'], refLocked, `Step ${step} locked mismatch`);
    assert.equal(
      der['derived::block:ui-1::checksum'],
      expectedChecksum,
      `Step ${step} checksum mismatch`,
    );
  }

  session.dispose();
  assert.equal(engine.handleRegistry.snapshot().liveHandleCount, 0);
});

test('Quotas, 50-Cycle Handle Zero-Leak Baseline & Real OS Worker-Thread External Watchdog Disaster Recovery', async () => {
  // 1. 50 create/interact/fault/dispose cycles -> 0 leaked handles/VMs/contexts
  const engine = await QuickJsWasmEngine.create({ applyWorkerGlobalLockdown: false });
  const loopSrc = [
    ':::js',
    'const x = state(1);',
    'function ok() { x.value += 1; }',
    'function bad() { x.value += 99; throw "err"; }',
    ':::',
    '<Card><Button key="ok" onClick={ok}>ok</Button><Button key="bad" onClick={bad}>bad</Button></Card>',
  ].join('\n');
  const { manifest: loopManifest } = compileToEnvelopesAndManifest(loopSrc, {
    sessionId: 'leak_check',
    messageId: 'msg_leak',
  });

  const handleTrend: number[] = [];
  for (let cycle = 0; cycle < 50; cycle += 1) {
    const s = new RuntimeSessionEngine({
      engine,
      createPayload: {
        sessionId: `leak_${cycle}`,
        messageId: 'msg_leak',
        conversationId: 'conv_leak',
        tenantId: null,
      },
    });
    const o = s.loadProgramManifestNow({ ...loopManifest, sessionId: `leak_${cycle}` }).output;
    const ns = collectAllNodes(o.evaluatedNodes);
    await s.enqueueUserEvent({
      dispatchSeq: 1,
      eventId: ns.find((n) => n.localKey === 'ok')!.events.onClick.eventId,
      deliveryMode: 'discrete_barrier',
      payload: undefined,
      clientEnqueueTimestampMs: performance.now(),
    });
    await s.enqueueUserEvent({
      dispatchSeq: 2,
      eventId: ns.find((n) => n.localKey === 'bad')!.events.onClick.eventId,
      deliveryMode: 'discrete_barrier',
      payload: undefined,
      clientEnqueueTimestampMs: performance.now(),
    });
    s.dispose();
    handleTrend.push(engine.handleRegistry.snapshot().liveHandleCount);
  }
  assert.ok(handleTrend.every((c) => c === 0), `Expected 0 live handles after every cycle, got ${handleTrend.join(',')}`);
  assert.equal(engine.handleRegistry.snapshot().liveVmCount, 0);
  assert.equal(engine.handleRegistry.snapshot().liveContextCount, 0);

  // 2. Quota enforcement: 16 MiB OOM, 512 KiB Stack Overflow, 150ms CPU Slice + <15ms healthy rollback
  const quotaSrc = [
    ':::js',
    'const safe = state(5);',
    'function incSafe() { safe.value += 1; }',
    'function burnCpu() { safe.value = 999; while (true) {} }',
    'function blowStack() { safe.value = 888; function rec(n) { return rec(n + 1) + n; } return rec(1); }',
    'function blowHeap() { safe.value = 777; const chunks = []; while (true) { chunks.push("x".repeat(1048576)); } }',
    ':::',
    '<Card><Button key="safe" onClick={incSafe}>safe</Button><Button key="cpu" onClick={burnCpu}>cpu</Button><Button key="stk" onClick={blowStack}>stk</Button><Button key="oom" onClick={blowHeap}>oom</Button></Card>',
  ].join('\n');
  const { manifest: qManifest } = compileToEnvelopesAndManifest(quotaSrc, {
    sessionId: 'quota_sess',
    messageId: 'msg_quota',
  });
  const qSession = new RuntimeSessionEngine({
    engine,
    createPayload: {
      sessionId: 'quota_sess',
      messageId: 'msg_quota',
      conversationId: 'conv_q',
      tenantId: null,
    },
    quotas: {
      vmMemoryLimitBytes: 16 * 1024 * 1024,
      vmMaxStackSizeBytes: 512 * 1024,
      cpuTimeSliceMs: 150,
      hostWatchdogTimeoutMs: 450,
    },
  });
  const qOut = qSession.loadProgramManifestNow(qManifest).output;
  const qNodes = collectAllNodes(qOut.evaluatedNodes);
  const idSafe = qNodes.find((n) => n.localKey === 'safe')!.events.onClick.eventId;
  const idCpu = qNodes.find((n) => n.localKey === 'cpu')!.events.onClick.eventId;
  const idStk = qNodes.find((n) => n.localKey === 'stk')!.events.onClick.eventId;
  const idOom = qNodes.find((n) => n.localKey === 'oom')!.events.onClick.eventId;

  const rSafe1 = await qSession.enqueueUserEvent({
    dispatchSeq: 1,
    eventId: idSafe,
    deliveryMode: 'discrete_barrier',
    payload: undefined,
    clientEnqueueTimestampMs: performance.now(),
  });
  assert.equal(rSafe1.output?.committedStateSnapshot['state::block:ui-1::safe'], 6);

  const rCpu = await qSession.enqueueUserEvent({
    dispatchSeq: 2,
    eventId: idCpu,
    deliveryMode: 'discrete_barrier',
    payload: undefined,
    clientEnqueueTimestampMs: performance.now(),
  });
  assert.equal(rCpu.status, 'ROLLED_BACK');
  assert.equal(rCpu.diagnostics[0]?.errorCode, 'IUI-RT-CPU-008');
  assert.ok(rCpu.rollbackRecoveryMs !== null && rCpu.rollbackRecoveryMs < 15);
  assert.equal(rCpu.output?.committedStateSnapshot['state::block:ui-1::safe'], 6);

  const rStk = await qSession.enqueueUserEvent({
    dispatchSeq: 3,
    eventId: idStk,
    deliveryMode: 'discrete_barrier',
    payload: undefined,
    clientEnqueueTimestampMs: performance.now(),
  });
  assert.equal(rStk.status, 'ROLLED_BACK');
  assert.equal(rStk.diagnostics[0]?.errorCode, 'IUI-RT-STACK-010');
  assert.ok(rStk.rollbackRecoveryMs !== null && rStk.rollbackRecoveryMs < 15);
  assert.equal(rStk.output?.committedStateSnapshot['state::block:ui-1::safe'], 6);

  const rOom = await qSession.enqueueUserEvent({
    dispatchSeq: 4,
    eventId: idOom,
    deliveryMode: 'discrete_barrier',
    payload: undefined,
    clientEnqueueTimestampMs: performance.now(),
  });
  assert.equal(rOom.status, 'ROLLED_BACK');
  assert.equal(rOom.diagnostics[0]?.errorCode, 'IUI-RT-MEM-009');
  assert.equal(rOom.output?.committedStateSnapshot['state::block:ui-1::safe'], 6);

  // Immediately after CPU timeout + stack overflow + 16 MiB OOM VM rebuild, healthy button STILL increments 6 -> 7!
  const rSafe2 = await qSession.enqueueUserEvent({
    dispatchSeq: 5,
    eventId: idSafe,
    deliveryMode: 'discrete_barrier',
    payload: undefined,
    clientEnqueueTimestampMs: performance.now(),
  });
  assert.equal(rSafe2.status, 'COMMITTED');
  assert.equal(rSafe2.output?.committedStateSnapshot['state::block:ui-1::safe'], 7);
  assert.equal(
    rSafe2.output?.timing.stateInitializerCallsBySlot['state::block:ui-1::safe'],
    1,
    'Checkpoint VM rebuild must never re-run state initThunk!',
  );
  qSession.dispose();

  // 3. Real OS Worker-Thread External Host Watchdog termination & disaster recovery (zero duplicate +1!)
  const workerEntryJs = path.resolve(__dirname, '..', 'src', 'worker', 'runtime.worker.js');
  const realWorkerHost = new BrowserRuntimeHost({
    quotas: {
      cpuTimeSliceMs: 100,
      hostWatchdogTimeoutMs: 220,
    },
    transportFactory: () => new NodeWorkerThreadTransport(workerEntryJs),
  });
  await realWorkerHost.createSession({
    sessionId: 'wd_sess',
    messageId: 'msg_quota',
    conversationId: 'conv_wd',
    tenantId: null,
  });
  await realWorkerHost.loadProgramManifest('wd_sess', {
    ...qManifest,
    sessionId: 'wd_sess',
  });
  // Increment safe 5 -> 6 -> 7 before wedging the Worker thread
  await realWorkerHost.dispatchEvent({
    sessionId: 'wd_sess',
    eventId: idSafe,
    deliveryMode: 'discrete_barrier',
  });
  const preWedge = await realWorkerHost.dispatchEvent({
    sessionId: 'wd_sess',
    eventId: idSafe,
    deliveryMode: 'discrete_barrier',
  });
  assert.equal(preWedge.output?.committedStateSnapshot['state::block:ui-1::safe'], 7);

  // Wedge the Worker OS thread for 2,000ms (> 220ms watchdog!) so Worker CANNOT self-notify!
  const disasterRec = await realWorkerHost.simulateWedgedWorkerAndRecover(2000);
  assert.equal(disasterRec.diagnostic.errorCode, 'IUI-RT-WORKER-012');
  assert.ok(disasterRec.workerDisasterRecoveryMs > 0);
  assert.deepEqual(disasterRec.restoredSessionIds, ['wd_sess']);

  // Click safe button once after Worker respawn -> must become 8 (NOT reset to 6, NOT double-replayed to 10!)
  const postWedge = await realWorkerHost.dispatchEvent({
    sessionId: 'wd_sess',
    eventId: idSafe,
    deliveryMode: 'discrete_barrier',
  });
  assert.equal(postWedge.status, 'COMMITTED');
  assert.equal(postWedge.output?.committedStateSnapshot['state::block:ui-1::safe'], 8);
  realWorkerHost.dispose();
});
