/**
 * Phase 04 Sections 7, 11, 17 & 18 — `iui-ui-patch/1.0` Protocol Validation, Atomic Rollback,
 * Offline Replay, Security Boundaries, All 15 Model Free-Generation Regressions & 4 R2 Closure Cases.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker as NodeWorkerThread } from 'node:worker_threads';

import { createCompilerSession } from '@campus-shopping/intelligent-ui-compiler';
import {
  BrowserRuntimeHost,
  InProcessQuickJsWorkerTransport,
  type RuntimeWorkerTransport,
  type WorkerRpcRequest,
  type WorkerRpcResponse,
} from '@campus-shopping/intelligent-ui-runtime';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

import {
  ReconcilerSessionManager,
  ReferencePatchConsumer,
  UiPatchReplayer,
  serializeUiPatchBatchDeterministic,
  validateUiPatchBatch,
  type NodeEntry,
  type UiPatchBatch,
} from '../src/index.js';

async function compileAndMountProgram(params: {
  readonly sessionId: string;
  readonly mdxSource: string;
  readonly useRealOsWorkerThread?: boolean;
  readonly catalogItems?: readonly {
    readonly skuId: string;
    readonly title: string;
    readonly priceCent: number;
    readonly stock: number;
    readonly quoteVersion?: number;
  }[];
}) {
  const compiler = createCompilerSession({
    sessionId: params.sessionId,
    conversationId: `conv-${params.sessionId}`,
    messageId: `msg-${params.sessionId}`,
    tenantId: 'tenant-campus',
    instanceId: 'doc',
  });
  const envelopes = [];
  const dPush = compiler.pushBytes(new TextEncoder().encode(params.mdxSource));
  if (dPush.envelope) envelopes.push(dPush.envelope);
  const dFin = compiler.finish('EOF_NORMAL');
  if (dFin.envelope) envelopes.push(dFin.envelope);
  compiler.dispose();

  const workerJs = path.resolve(
    __dirname,
    '../../../intelligent-ui-runtime/dist/src/worker/runtime.worker.js',
  );
  const host = new BrowserRuntimeHost({
    quotas: params.useRealOsWorkerThread ? { hostWatchdogTimeoutMs: 220 } : undefined,
    transportFactory: () =>
      params.useRealOsWorkerThread
        ? new NodeWorkerThreadTransport(workerJs)
        : new InProcessQuickJsWorkerTransport(),
  });
  await host.createSession({
    sessionId: params.sessionId,
    conversationId: `conv-${params.sessionId}`,
    messageId: `msg-${params.sessionId}`,
    tenantId: 'tenant-campus',
    instanceId: 'doc',
    catalogItems: params.catalogItems,
  });

  const mgr = new ReconcilerSessionManager();
  const sess = mgr.createSession({
    sessionId: params.sessionId,
    conversationId: `conv-${params.sessionId}`,
    messageId: `msg-${params.sessionId}`,
    tenantId: 'tenant-campus',
    instanceId: 'doc',
  });
  const consumer = new ReferencePatchConsumer({
    sessionId: params.sessionId,
    stateIdentity: sess.stateIdentity,
  });
  const recordedBatches: UiPatchBatch[] = [];

  for (const env of envelopes) {
    const out = await host.applyPatchEnvelope(params.sessionId, env);
    const r = mgr.reconcileRuntimeOutput(out);
    assert.equal(r.accepted, true);
    if (!r.accepted) throw new Error('Initial reconcile rejected');
    recordedBatches.push(r.batch);
    assert.equal(consumer.applyBatch(r.batch).status, 'APPLIED');
  }

  const triggerByKey = async (
    key: string,
    eventName = 'onClick',
    payload?: string | number | boolean | Record<string, string>,
  ) => {
    const entry = [...mgr.getNodeIndexMap(params.sessionId).values()].find(
      (e): e is NodeEntry => e.localKey.kind !== 'none' && String(e.localKey.rawValue) === key,
    );
    assert.ok(entry, `Missing node with key="${key}"`);
    const evRef = entry.events[eventName];
    assert.ok(evRef, `Missing event "${eventName}" on key="${key}"`);
    const prep = mgr.prepareUiEventDispatch({
      sessionId: params.sessionId,
      scopedNodeId: entry.scopedNodeId,
      rendererInstanceId: entry.rendererInstanceId,
      mountedGeneration: entry.mountedGeneration,
      eventName,
      eventId: evRef.eventId,
      payload,
    });
    assert.equal(prep.valid, true);
    if (!prep.valid) throw new Error('Event target rejected');
    const receipt = await host.dispatchEvent({
      sessionId: params.sessionId,
      eventId: prep.dispatchPlans[0].eventId,
      deliveryMode: prep.dispatchPlans[0].deliveryMode,
      payload: prep.dispatchPlans[0].payload,
    });
    const batch = mgr.completeUiEventDispatch({
      sessionId: params.sessionId,
      localDispatchSeq: prep.dispatchPlans[0].dispatchSeq,
      receipt,
    });
    if (batch) {
      recordedBatches.push(batch);
      assert.equal(consumer.applyBatch(batch).status, 'APPLIED');
    }
    return { receipt, batch };
  };

  const collectText = (): string => {
    const texts: string[] = [];
    const walk = (n: { textContent?: string; props: Record<string, unknown>; children: readonly unknown[] }) => {
      if (typeof n.textContent === 'string') texts.push(n.textContent);
      if (typeof n.props.title === 'string') texts.push(n.props.title);
      if (n.props.value !== undefined) texts.push(`${String(n.props.label ?? '')}=${String(n.props.value)}`);
      for (const ch of n.children as Array<typeof n>) walk(ch);
    };
    for (const root of consumer.exportSnapshot().roots) {
      walk(root as unknown as Parameters<typeof walk>[0]);
    }
    return texts.join(' | ');
  };

  return { host, mgr, sess, consumer, recordedBatches, triggerByKey, collectText };
}

test('Section 7 & Section 17 — UI Patch Protocol serialization, duplicate/stale/gap/cross-session, atomic rollback & security guard', async () => {
  const ctx = await compileAndMountProgram({
    sessionId: 'sess-proto',
    mdxSource: [
      ':::js',
      'const n = state(10);',
      'const items = state(["a", "b", "c"]);',
      'function step1() { n.value = 20; items.value = ["b", "c", "d"]; }',
      'function step2() { n.value = 30; items.value = ["d", "b", "e"]; }',
      ':::',
      '<Stack>',
      '  <Button key="b1" onClick={step1}>S1</Button>',
      '  <Button key="b2" onClick={step2}>S2</Button>',
      '  <Metric key="m" label="N" value={n.value} />',
      '  {items.value.map((k) => <Badge key={k}>{k}</Badge>)}',
      '</Stack>',
    ].join('\n'),
  });

  try {
    await ctx.triggerByKey('b1');
    await ctx.triggerByKey('b2');
    const initialCount = ctx.recordedBatches.length;
    assert.ok(initialCount >= 3);

    // 1. Offline JSONL + structuredClone replay produces bit-identical tree
    const jsonl = UiPatchReplayer.serializeLogJsonl(ctx.recordedBatches);
    const replay = UiPatchReplayer.replayJsonl({
      sessionId: 'sess-proto',
      stateIdentity: ctx.sess.stateIdentity,
      jsonl,
      useStructuredCloneSimulation: true,
    });
    assert.equal(replay.appliedCount, initialCount);
    assert.equal(replay.finalRevision, initialCount);
    assert.deepEqual(replay.finalSnapshot, ctx.consumer.exportSnapshot());

    // 2. Duplicate batch ignored
    const lastBatch = ctx.recordedBatches[initialCount - 1];
    assert.equal(ctx.consumer.applyBatch(lastBatch).status, 'IGNORED_DUPLICATE_BATCH');

    // 3. Stale batch rejected
    const prevBatch = ctx.recordedBatches[initialCount - 2];
    const forgedStale = JSON.parse(serializeUiPatchBatchDeterministic(prevBatch)) as Record<
      string,
      unknown
    >;
    assert.equal(ctx.consumer.applyBatch(forgedStale).status, 'IGNORED_DUPLICATE_BATCH');

    // 4. Cross-session & cross-identity batch rejected
    const otherConsumer = new ReferencePatchConsumer({
      sessionId: 'other-sess',
      stateIdentity: ctx.sess.stateIdentity,
    });
    assert.equal(
      otherConsumer.applyBatch(ctx.recordedBatches[0]).status,
      'REJECTED_IDENTITY_MISMATCH',
    );

    // 5. Revision gap detection + FULL_SNAPSHOT_RECOVERY resync
    const gapConsumer = new ReferencePatchConsumer({
      sessionId: 'sess-proto',
      stateIdentity: ctx.sess.stateIdentity,
    });
    assert.equal(gapConsumer.applyBatch(ctx.recordedBatches[0]).status, 'APPLIED');
    // Skip intermediate batch(es) and feed lastBatch directly -> gap detected!
    const gapReceipt = gapConsumer.applyBatch(lastBatch);
    assert.equal(gapReceipt.status, 'REJECTED_REVISION_GAP_NEEDS_SNAPSHOT');
    assert.equal(gapConsumer.requiresSnapshotResync, true);

    const recoveryBatch = ctx.mgr.createFullSnapshotRecoveryBatch('sess-proto');
    const healReceipt = gapConsumer.applyBatch(recoveryBatch);
    assert.equal(healReceipt.status, 'APPLIED_SNAPSHOT_RECOVERY');
    assert.equal(gapConsumer.requiresSnapshotResync, false);
    assert.deepEqual(gapConsumer.exportSnapshot(), ctx.consumer.exportSnapshot());

    // 6. Mid-batch failure atomic rollback (0 partial mutation!)
    const atomicConsumer = new ReferencePatchConsumer({
      sessionId: 'sess-proto',
      stateIdentity: ctx.sess.stateIdentity,
    });
    const multiOpIdx = ctx.recordedBatches.findIndex((b, idx) => idx > 0 && b.operations.length >= 2);
    assert.ok(multiOpIdx >= 1);
    for (let i = 0; i < multiOpIdx; i += 1) {
      assert.equal(atomicConsumer.applyBatch(ctx.recordedBatches[i]).status, 'APPLIED');
    }
    const preFailRev = atomicConsumer.revision;
    const preFailSnap = JSON.stringify(atomicConsumer.exportSnapshot());
    atomicConsumer.setSimulatedFailureAtOperationIndex(1); // Fail AFTER op 0 already ran on staging clone!
    const failReceipt = atomicConsumer.applyBatch(ctx.recordedBatches[multiOpIdx]);
    assert.equal(failReceipt.status, 'ROLLED_BACK_ATOMIC');
    assert.equal(atomicConsumer.revision, preFailRev);
    assert.equal(JSON.stringify(atomicConsumer.exportSnapshot()), preFailSnap);

    // 7. Forbidden non-JSON / framework / security / commerce-authority payloads rejected
    const baseRaw = JSON.parse(serializeUiPatchBatchDeterministic(ctx.recordedBatches[0]));
    class FakeDomNode {}
    assert.equal(validateUiPatchBatch({ ...baseRaw, domLeak: new FakeDomNode() }).valid, false);
    assert.equal(validateUiPatchBatch({ ...baseRaw, fnLeak: () => 1 }).valid, false);
    assert.equal(
      validateUiPatchBatch({ ...baseRaw, vueLeak: { __v_isVNode: true } }).valid,
      false,
    );
    assert.equal(
      validateUiPatchBatch({ ...baseRaw, reactLeak: { $$typeof: 'react.element' } }).valid,
      false,
    );
    const cyclic: Record<string, unknown> = { ...baseRaw };
    cyclic.self = cyclic;
    assert.equal(validateUiPatchBatch(cyclic).valid, false);

    // Forbidden HTML injection prop & Commerce write-authority escalation rejected
    const htmlInjected = structuredClone(baseRaw);
    htmlInjected.operations[0].node.props = { innerHTML: '<img onerror=alert(1)>' };
    assert.equal(validateUiPatchBatch(htmlInjected).valid, false);

    const unauthorizedCommerce = structuredClone(baseRaw);
    unauthorizedCommerce.draftIntents = [
      {
        intentId: 'int-1',
        nodeId: 'n1',
        messageId: 'msg-sess-proto',
        runtimeRevision: 1,
        authoritativeWriteAllowed: true,
        requiresUserConfirmation: true,
        proposalResourceId: null,
        items: [],
      },
    ];
    assert.equal(validateUiPatchBatch(unauthorizedCommerce).valid, false);
  } finally {
    await ctx.host.dispose();
  }
});

test('Section 11 — All 15 Model Free-Generation Regressions + Section 18 Four R2 Closure Recovery Cases', async () => {
  // Scenarios 1, 2, 3, 4: Proportional 3-slider lock + Non-linear tiered discount + Custom Undo/Redo + Qty-Budget linkage
  const s1to4 = await compileAndMountProgram({
    sessionId: 'sess-gen-1-4',
    mdxSource: [
      ':::js',
      'const sA = state(80);',
      'const sB = state(70);',
      'const sC = state(50);',
      'const qty = state(2);',
      'const unitPrice = 35;',
      'const undoStack = { past: [], future: [] };',
      'function setProportionalA(nextA) {',
      '  undoStack.past.push([sA.value, sB.value, sC.value]);',
      '  undoStack.future = [];',
      '  const clamped = Math.max(0, Math.min(200, nextA));',
      '  const rem = 200 - clamped;',
      '  const oldOther = sB.value + sC.value;',
      '  const nextB = oldOther > 0 ? Math.round((rem * sB.value) / oldOther) : Math.floor(rem / 2);',
      '  batch(() => { sA.value = clamped; sB.value = nextB; sC.value = rem - nextB; });',
      '}',
      'function undo() {',
      '  if (undoStack.past.length === 0) return;',
      '  const prev = undoStack.past.pop();',
      '  undoStack.future.push([sA.value, sB.value, sC.value]);',
      '  batch(() => { sA.value = prev[0]; sB.value = prev[1]; sC.value = prev[2]; });',
      '}',
      'function redo() {',
      '  if (undoStack.future.length === 0) return;',
      '  const nxt = undoStack.future.pop();',
      '  undoStack.past.push([sA.value, sB.value, sC.value]);',
      '  batch(() => { sA.value = nxt[0]; sB.value = nxt[1]; sC.value = nxt[2]; });',
      '}',
      'function addQty() { qty.value += 1; }',
      'const finalPay = derived(() => {',
      '  const raw = qty.value * unitPrice;',
      '  const tierOff = raw >= 100 ? 15 : 0;',
      '  const vipRate = raw >= 100 ? 0.9 : 1;',
      '  return Math.round((raw - tierOff) * vipRate);',
      '});',
      'const remainBudget = derived(() => sA.value - finalPay.value);',
      ':::',
      '<Stack>',
      '  <Slider key="slA" label="A" min={0} max={200} value={sA.value} onChange={setProportionalA} />',
      '  <Metric key="sum" label="Sum" value={sA.value + sB.value + sC.value} />',
      '  <Metric key="pay" label="Pay" value={finalPay.value} />',
      '  <Metric key="rem" label="Rem" value={remainBudget.value} />',
      '  <Button key="incQty" onClick={addQty}>+Qty</Button>',
      '  <Button key="undo" onClick={undo}>Undo</Button>',
      '  <Button key="redo" onClick={redo}>Redo</Button>',
      '</Stack>',
    ].join('\n'),
  });
  try {
    await s1to4.triggerByKey('slA', 'onChange', 110);
    assert.match(s1to4.collectText(), /Sum=200/);
    assert.match(s1to4.collectText(), /A=110/);
    await s1to4.triggerByKey('undo');
    assert.match(s1to4.collectText(), /A=80/);
    await s1to4.triggerByKey('redo');
    assert.match(s1to4.collectText(), /A=110/);
    await s1to4.triggerByKey('incQty'); // qty=3 -> raw=105 -> (105-15)*0.9 = 81 -> rem = 110 - 81 = 29
    assert.match(s1to4.collectText(), /Pay=81/);
    assert.match(s1to4.collectText(), /Rem=29/);
  } finally {
    await s1to4.host.dispose();
  }

  // Scenarios 5, 6, 7, 8, 9, 10: Dynamic CRUD list + Filter/Sort + Custom stats + Dynamic Table + Multi-step compare + Editable plan
  const s5to10 = await compileAndMountProgram({
    sessionId: 'sess-gen-5-10',
    mdxSource: [
      ':::js',
      'const rows = state([',
      '  { id: "r1", name: "DeskLamp", cat: "study", price: 45 },',
      '  { id: "r2", name: "Kettle", cat: "living", price: 80 },',
      '  { id: "r3", name: "Notebook", cat: "study", price: 15 }',
      ']);',
      'const filterCat = state("all");',
      'const sortAsc = state(true);',
      'const stepIdx = state(1);',
      'const planTitle = state("DormPlan-v1");',
      'function addItem() {',
      '  rows.value = [...rows.value, { id: "r4", name: "ChairPad", cat: "living", price: 30 }];',
      '}',
      'function removeFirst() {',
      '  rows.value = rows.value.slice(1);',
      '}',
      'function filterStudy() { filterCat.value = "study"; }',
      'function flipSort() { sortAsc.value = !sortAsc.value; }',
      'function nextStep() { stepIdx.value += 1; }',
      'const visibleRows = derived(() => {',
      '  const f = rows.value.filter((r) => filterCat.value === "all" || r.cat === filterCat.value);',
      '  return [...f].sort((a, b) => sortAsc.value ? a.price - b.price : b.price - a.price);',
      '});',
      'const avgPrice = derived(() => {',
      '  const list = visibleRows.value;',
      '  if (list.length === 0) return 0;',
      '  return Math.round(list.reduce((s, r) => s + r.price, 0) / list.length);',
      '});',
      ':::',
      '<Stack>',
      '  <Input key="plan" label="Plan" bind={planTitle} />',
      '  <Button key="add" onClick={addItem}>Add</Button>',
      '  <Button key="del" onClick={removeFirst}>Del</Button>',
      '  <Button key="flt" onClick={filterStudy}>StudyOnly</Button>',
      '  <Button key="srt" onClick={flipSort}>FlipSort</Button>',
      '  <Button key="stp" onClick={nextStep}>NextStep</Button>',
      '  <Metric key="avg" label="Avg" value={avgPrice.value} />',
      '  <Metric key="step" label="Step" value={stepIdx.value} />',
      '  <Table key="tbl" columns={[{ key: "name", label: "Name" }, { key: "price", label: "Price" }]} rows={visibleRows.value} />',
      '  {visibleRows.value.map((r) => <Row key={r.id}><Text>{r.name + ":" + r.price}</Text></Row>)}',
      '</Stack>',
    ].join('\n'),
  });
  try {
    await s5to10.triggerByKey('plan', 'onChange', 'DormPlan-Custom');
    await s5to10.triggerByKey('add'); // r1(45), r2(80), r3(15), r4(30) -> avg = 43
    assert.match(s5to10.collectText(), /Avg=43/);
    assert.match(s5to10.collectText(), /Plan=DormPlan-Custom/);
    await s5to10.triggerByKey('flt'); // study: r3(15), r1(45) -> avg = 30
    assert.match(s5to10.collectText(), /Avg=30/);
    await s5to10.triggerByKey('srt'); // desc: r1(45), r3(15)
    await s5to10.triggerByKey('stp');
    assert.match(s5to10.collectText(), /Step=2/);
    await s5to10.triggerByKey('del');
  } finally {
    await s5to10.host.dispose();
  }

  //Scenario 12: Pure Markdown answer (zero JSX/JS blocks)
  const s12 = await compileAndMountProgram({
    sessionId: 'sess-gen-12',
    mdxSource: '# 校园自提指南\n\n北门快递柜 08:00-22:00 开放，支持扫码免排队取件。',
  });
  try {
    assert.equal(s12.consumer.nodeCount, 1);
    assert.match(s12.collectText(), /校园自提指南/);
  } finally {
    await s12.host.dispose();
  }

  // Scenarios 11, 13, 14: Multi-UI blocks interleaved with Markdown + Two independent counters sharing variable name `count`
  const s11to14 = await compileAndMountProgram({
    sessionId: 'sess-gen-11-14',
    mdxSource: [
      '第一段导购说明文字。',
      '',
      ':::js',
      'const count = state(1);',
      'function inc() { count.value += 1; }',
      ':::',
      '<Card key="c1"><Metric key="m1" label="C1" value={count.value} /><Button key="b1" onClick={inc}>+1</Button></Card>',
      '',
      '第二段穿插对比说明文字。',
      '',
      ':::js',
      'const count = state(100);',
      'function inc() { count.value += 10; }',
      ':::',
      '<Card key="c2"><Metric key="m2" label="C2" value={count.value} /><Button key="b2" onClick={inc}>+10</Button></Card>',
    ].join('\n'),
  });
  try {
    await s11to14.triggerByKey('b1');
    await s11to14.triggerByKey('b2');
    const txt = s11to14.collectText();
    assert.match(txt, /第一段导购说明文字/);
    assert.match(txt, /第二段穿插对比说明文字/);
    assert.match(txt, /C1=2/);
    assert.match(txt, /C2=110/);
  } finally {
    await s11to14.host.dispose();
  }

  // Scenario 15 + Section 18 All 4 R2 Closure Recovery Cases across Worker Watchdog Crash & Restart!
  // (1) Multi-instance shared closure var per instance; (2) Two params referencing same object;
  // (3) Closure capturing another closure; (4) Runtime dynamic replacement of function instance.
  const s15r2 = await compileAndMountProgram({
    sessionId: 'sess-gen-15-r2',
    useRealOsWorkerThread: true,
    mdxSource: [
      ':::js',
      'const outA = state(0);',
      'const outB = state(0);',
      'const outShared = state(0);',
      'const outChain = state(0);',
      'const outDynFn = state(0);',
      '',
      '// (1) Multi-instance factory with shared internal lexical cell per instance',
      'function makePair(seed) {',
      '  let v = seed;',
      '  return { inc: () => { v += 1; return v; }, read: () => v };',
      '}',
      'const instA = makePair(10);',
      'const instB = makePair(50);',
      '',
      '// (2) Two parameters referencing the exact same mutable object',
      'function bindTwoAliases(left, right) {',
      '  return () => { left.n += 3; return right.n; };',
      '}',
      'const sharedBox = { n: 1 };',
      'const stepAlias = bindTwoAliases(sharedBox, sharedBox);',
      '',
      '// (3) Closure capturing another closure',
      'function makeBase(step) { let acc = 0; return () => { acc += step; return acc; }; }',
      'function wrapHigher(innerFn) { return () => innerFn() * 2; }',
      'const base3 = makeBase(3);',
      'const chained = wrapHigher(base3);',
      '',
      '// (4) Dynamic runtime replacement of function instance inside mutable lexical binding',
      'function makeStrategy(mult) { return (x) => x * mult; }',
      'let activeStrategy = makeStrategy(2);',
      'function switchStrategyTo5() { activeStrategy = makeStrategy(5); outDynFn.value = activeStrategy(4); }',
      'function applyStrategy() { outDynFn.value = activeStrategy(4); }',
      '',
      'function stepAll() {',
      '  outA.value = instA.inc();',
      '  outB.value = instB.read();',
      '  outShared.value = stepAlias();',
      '  outChain.value = chained();',
      '}',
      ':::',
      '<Stack>',
      '  <Button key="step" onClick={stepAll}>Step</Button>',
      '  <Button key="sw5" onClick={switchStrategyTo5}>Sw5</Button>',
      '  <Button key="app" onClick={applyStrategy}>Apply</Button>',
      '  <Metric key="mA" label="A" value={outA.value} />',
      '  <Metric key="mB" label="B" value={outB.value} />',
      '  <Metric key="mS" label="S" value={outShared.value} />',
      '  <Metric key="mC" label="C" value={outChain.value} />',
      '  <Metric key="mD" label="D" value={outDynFn.value} />',
      '</Stack>',
    ].join('\n'),
  });
  try {
    await s15r2.triggerByKey('step'); // A=11, B=50, S=4, C=6
    await s15r2.triggerByKey('sw5'); // activeStrategy replaced with mult=5 -> D=20
    assert.match(s15r2.collectText(), /A=11/);
    assert.match(s15r2.collectText(), /B=50/);
    assert.match(s15r2.collectText(), /S=4/);
    assert.match(s15r2.collectText(), /C=6/);
    assert.match(s15r2.collectText(), /D=20/);

    // Force Worker crash & checkpoint restoration, synchronize Reconciler workerGeneration, and continue!
    const metricABeforeRestart = [...s15r2.mgr.getNodeIndexMap('sess-gen-15-r2').values()].find(
      (e) => e.localKey.rawValue === 'mA',
    )!;

    await s15r2.host.simulateWedgedWorkerAndRecover(1500);
    const recov = s15r2.mgr.handleWorkerRestarted('WORKER_RESTART_IN_MEMORY_DOM');
    assert.deepEqual(recov.restorableSessionIds, ['sess-gen-15-r2']);

    // Post-recovery interactions MUST preserve all 4 closure capabilities & keep existing mounted NodeEntries!
    await s15r2.triggerByKey('step'); // A=12, B=50, S=7, C=12
    await s15r2.triggerByKey('app'); // D remains 20 (strategy mult=5 survived Worker restart!)
    const txtAfter = s15r2.collectText();
    assert.match(txtAfter, /A=12/);
    assert.match(txtAfter, /B=50/);
    assert.match(txtAfter, /S=7/);
    assert.match(txtAfter, /C=12/);
    assert.match(txtAfter, /D=20/);

    const metricAAfterRestart = s15r2.mgr
      .getNodeIndexMap('sess-gen-15-r2')
      .get(metricABeforeRestart.scopedNodeId)!;
    assert.equal(metricAAfterRestart.rendererInstanceId, metricABeforeRestart.rendererInstanceId);
  } finally {
    await s15r2.host.dispose();
  }
});
