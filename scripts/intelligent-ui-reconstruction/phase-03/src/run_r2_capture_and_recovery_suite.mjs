/**
 * Phase 03 R2 Captured-Parameter Closure Rollback & Worker Restart Behavioral Recovery Suite
 * (`run_r2_capture_and_recovery_suite.mjs`).
 *
 * Covers ALL mandatory R2 closure & disaster-recovery verification gates:
 *   - Part A: Exact External Review P1-03 (Variant 1 `make(0)` numeric parameter `n` &
 *             Variant 2 `make({ n: 0 })` object parameter `box`) and P1-04 exact 8-step Worker
 *             restart sequence in BOTH Node (+ OS Worker) + QuickJS-NG WASM and real Playwright
 *             Chromium + Dedicated Web Worker + QuickJS-NG WASM.
 *   - Part B: All 30 systematic captured-binding behavioral tests (`P103-01`..`P103-30`),
 *             comparing Path A (Healthy Control Path) vs Path B (Failed Transaction Inserted Path)
 *             across `committedStateSnapshot`, `derivedSnapshot`, dynamic props, dynamic JSX
 *             subtrees, subsequent healthy event results, and `draftIntents`.
 *   - Part C: All 15 real Chromium Dedicated Web Worker behavioral recovery differential tests
 *             (`P104-01`..`P104-15`), comparing Instance A (no Worker restart) vs Instance B
 *             (real `simulateWedgedWorkerAndRecover(1000)`) across all observable outputs and
 *             recording `workerDisasterRecoveryMs`, `stageBreakdownMs`, `restoredCounts`,
 *             `failureReason`, and `firstPostRecoveryOpResult`.
 *   - Part D: 1,000-step seeded PRNG (`seed = 20270302`, `mulberry32`) fault-interleaved
 *             behavioral differential test between Reference Instance A and OS-Worker Fault
 *             Instance B (~120 injected failed transactions + 8 forced Watchdog restarts at
 *             steps 100, 225, 350, 475, 600, 725, 850, 950).
 *
 * Every inline IUI program compiles cleanly with 0 diagnostics through the real Phase 02
 * Incremental Compiler (`createCompilerSession`) -> wire-JSON `BlockPatchEnvelope`s -> QuickJS-NG WASM.
 * Zero hardcoded local machine paths; zero dynamic host code generation.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker as NodeWorkerThread } from 'node:worker_threads';

import {
  createCompilerSession,
  loadFrozenComponentRegistry,
  verifyProgramManifestAbi,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import {
  BrowserRuntimeHost,
  InProcessQuickJsWorkerTransport,
} from '../../../../packages/intelligent-ui-runtime/dist/src/index.js';
import { FROZEN_PHASE00_C04_CATALOG } from './independentOracles.mjs';
import {
  PHASE03_SCRIPTS_DIR,
  REPO_ROOT,
  resolveChromiumLaunchOptions,
  startThinBrowserHostServer,
} from './thinBrowserHostServer.mjs';

const runtimeReq = createRequire(
  new URL('../../../../packages/intelligent-ui-runtime/package.json', import.meta.url),
);
const { chromium } = runtimeReq('playwright');

const __filename = fileURLToPath(import.meta.url);
const RESULTS_DIR = path.join(PHASE03_SCRIPTS_DIR, 'results');
const REPORT_PATH = path.join(RESULTS_DIR, 'r2-capture-and-recovery-report.json');
const WORKER_ENTRY_JS = path.join(
  REPO_ROOT,
  'packages',
  'intelligent-ui-runtime',
  'dist',
  'src',
  'worker',
  'runtime.worker.js',
);

const utf8Enc = new TextEncoder();
const registry = loadFrozenComponentRegistry();

// ---------------------------------------------------------------------------
// Exact External Review Samples (Part A)
// ---------------------------------------------------------------------------

export const EXTERNAL_REVIEW_P1_03_NUMERIC_SAMPLE = [
  ':::js',
  'const count = state(0);',
  '',
  'function make(n) {',
  '  return (incr) => {',
  '    n += incr;',
  '    return n;',
  '  };',
  '}',
  '',
  'const fn = make(0);',
  '',
  'function fail() {',
  '  fn(1);',
  '  count.value = 22;',
  '  throw "oops";',
  '}',
  '',
  'function show() {',
  '  count.value = fn(0) + 1;',
  '}',
  ':::',
  '<Card key="test">',
  '  <Button key="bad"',
  '    onClick={() => fail()}>bad</Button>',
  '  <Button key="good"',
  '    onClick={() => show()}>good</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

export const EXTERNAL_REVIEW_P1_03_BOX_SAMPLE = [
  ':::js',
  'const count = state(0);',
  '',
  'function make(box) {',
  '  return (incr) => {',
  '    box.n += incr;',
  '    return box.n;',
  '  };',
  '}',
  '',
  'const fn = make({ n: 0 });',
  '',
  'function fail() {',
  '  fn(1);',
  '  count.value = 22;',
  '  throw "oops";',
  '}',
  '',
  'function show() {',
  '  count.value = fn(0) + 1;',
  '}',
  ':::',
  '<Card key="test">',
  '  <Button key="bad"',
  '    onClick={() => fail()}>bad</Button>',
  '  <Button key="good"',
  '    onClick={() => show()}>good</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

export const EXTERNAL_REVIEW_P1_04_SAMPLE = [
  ':::js',
  'const count = state(0);',
  '',
  'function make(n) {',
  '  return (incr) => {',
  '    n += incr;',
  '    return n;',
  '  };',
  '}',
  '',
  'const fn = make(0);',
  '',
  'function increase() {',
  '  count.value = fn(1);',
  '}',
  '',
  'function show() {',
  '  count.value = fn(0) + 1;',
  '}',
  ':::',
  '<Card key="test">',
  '  <Button key="inc"',
  '    onClick={() => increase()}>inc</Button>',
  '  <Button key="good"',
  '    onClick={() => show()}>good</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

// ---------------------------------------------------------------------------
// Shared Compilation, Snapshot Normalization & Transport Helpers
// ---------------------------------------------------------------------------

export function mulberry32(seed) {
  let t = seed >>> 0;
  return function nextRandom() {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function wireClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function compileEnvelopes(
  rawSource,
  {
    sessionId,
    messageId,
    conversationId = `conv_${sessionId}`,
    tenantId = 'tenant_r2',
    instanceId = 'doc',
    chunkSize = 48,
  },
) {
  const session = createCompilerSession(
    {
      sessionId,
      messageId,
      conversationId,
      tenantId,
      instanceId,
    },
    registry,
  );
  const envelopes = [];
  const bytes = utf8Enc.encode(rawSource);
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const delta = session.pushBytes(bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize)));
    if (delta.envelope) envelopes.push(wireClone(delta.envelope));
  }
  const fin = session.finish('EOF_NORMAL');
  if (fin.envelope) envelopes.push(wireClone(fin.envelope));
  const ast = session.exportAstSnapshot();
  const manifest = wireClone(session.exportProgramSnapshot());
  session.dispose();

  assert.equal(
    ast.diagnostics.length,
    0,
    `Compiler produced unexpected diagnostics for ${sessionId}: ${JSON.stringify(ast.diagnostics)}`,
  );
  assert.equal(ast.completionStatus, 'COMMITTED', `Expected COMMITTED AST for ${sessionId}`);
  assert.equal(ast.executionEligibility, 'ELIGIBLE', `Expected ELIGIBLE AST for ${sessionId}`);
  const abiCheck = verifyProgramManifestAbi(manifest);
  assert.equal(
    abiCheck.valid,
    true,
    `Manifest ABI violation for ${sessionId}: ${JSON.stringify(abiCheck.violations)}`,
  );
  return { envelopes, manifest };
}

function compileTwoPhaseStreamingEnvelopes(
  phase1Source,
  phase2Source,
  {
    sessionId,
    messageId,
    conversationId = `conv_${sessionId}`,
    tenantId = 'tenant_r2',
    chunkSize = 40,
  },
) {
  const session = createCompilerSession(
    {
      sessionId,
      messageId,
      conversationId,
      tenantId,
    },
    registry,
  );
  const phase1Envelopes = [];
  const bytes1 = utf8Enc.encode(phase1Source);
  for (let i = 0; i < bytes1.byteLength; i += chunkSize) {
    const delta = session.pushBytes(
      bytes1.subarray(i, Math.min(bytes1.byteLength, i + chunkSize)),
    );
    if (delta.envelope) phase1Envelopes.push(wireClone(delta.envelope));
  }

  const phase2Envelopes = [];
  const bytes2 = utf8Enc.encode(phase2Source);
  for (let i = 0; i < bytes2.byteLength; i += chunkSize) {
    const delta = session.pushBytes(
      bytes2.subarray(i, Math.min(bytes2.byteLength, i + chunkSize)),
    );
    if (delta.envelope) phase2Envelopes.push(wireClone(delta.envelope));
  }
  const fin = session.finish('EOF_NORMAL');
  if (fin.envelope) phase2Envelopes.push(wireClone(fin.envelope));
  const ast = session.exportAstSnapshot();
  const manifest = wireClone(session.exportProgramSnapshot());
  session.dispose();

  assert.equal(
    ast.diagnostics.length,
    0,
    `Two-phase compiler produced diagnostics for ${sessionId}: ${JSON.stringify(ast.diagnostics)}`,
  );
  assert.equal(ast.completionStatus, 'COMMITTED');
  assert.equal(ast.executionEligibility, 'ELIGIBLE');
  const abiCheck = verifyProgramManifestAbi(manifest);
  assert.equal(abiCheck.valid, true, JSON.stringify(abiCheck.violations));
  return { phase1Envelopes, phase2Envelopes, manifest };
}

function collectNodes(nodes, out = []) {
  for (const n of nodes || []) {
    out.push(n);
    if (Array.isArray(n.children) && n.children.length > 0) collectNodes(n.children, out);
  }
  return out;
}

function findEventId(output, localKey, eventName = 'onClick') {
  const node = collectNodes(output?.evaluatedNodes).find((n) => n.localKey === localKey);
  assert.ok(node, `Node with localKey="${localKey}" not found in evaluatedNodes`);
  const evRef = node.events?.[eventName];
  assert.ok(evRef?.eventId, `Event "${eventName}" not found on node "${localKey}"`);
  return evRef;
}

function normalizeNodesForCompare(nodes) {
  return (nodes || []).map((n) => {
    const events = {};
    for (const [evName, evRef] of Object.entries(n.events || {})) {
      events[evName] = {
        eventName: evRef.eventName,
        deliveryMode: evRef.deliveryMode,
        ready: evRef.ready,
        origin: evRef.origin,
      };
    }
    return {
      nodeKind: n.nodeKind,
      componentType: n.componentType,
      localKey: n.localKey,
      textContent: n.textContent,
      props: wireClone(n.props ?? {}),
      events,
      syntheticAutoClosed: n.syntheticAutoClosed,
      completionStatus: n.completionStatus,
      isolatedErrorCode: n.isolatedDiagnostic?.errorCode ?? null,
      children: normalizeNodesForCompare(n.children),
    };
  });
}

function normalizeDraftIntentsForCompare(intents) {
  return (intents || []).map((d) => ({
    nodeId: d.nodeId,
    authoritativeWriteAllowed: d.authoritativeWriteAllowed,
    requiresUserConfirmation: d.requiresUserConfirmation,
    proposalResourceId: d.proposalResourceId,
    items: (d.items || []).map((it) => ({ skuId: it.skuId, quantity: it.quantity })),
  }));
}

function extractObservableSnapshot(output) {
  return {
    committedStateSnapshot: wireClone(output?.committedStateSnapshot ?? {}),
    derivedSnapshot: wireClone(output?.derivedSnapshot ?? {}),
    evaluatedNodes: normalizeNodesForCompare(output?.evaluatedNodes ?? []),
    draftIntents: normalizeDraftIntentsForCompare(output?.draftIntents ?? []),
  };
}

class NodeOsWorkerTransport {
  constructor() {
    this.worker = new NodeWorkerThread(WORKER_ENTRY_JS);
    this.handler = null;
    this.terminated = false;
    this.worker.on('message', (msg) => {
      if (!this.terminated && this.handler) this.handler(msg);
    });
  }
  postMessage(req) {
    if (!this.terminated) this.worker.postMessage(req);
  }
  onMessage(cb) {
    this.handler = cb;
  }
  onError(cb) {
    this.worker.on('error', cb);
  }
  terminate() {
    this.terminated = true;
    this.handler = null;
    try {
      this.worker.removeAllListeners();
      this.worker.unref();
    } catch {
      // Ignore cleanup errors on already-terminated OS Worker
    }
    void this.worker.terminate();
  }
}

async function applyCompiledSession(host, sessionOpts, rawSource, catalogItems = []) {
  const { envelopes, manifest } = compileEnvelopes(rawSource, sessionOpts);
  await host.createSession({
    sessionId: sessionOpts.sessionId,
    messageId: sessionOpts.messageId,
    conversationId: sessionOpts.conversationId ?? `conv_${sessionOpts.sessionId}`,
    tenantId: sessionOpts.tenantId ?? 'tenant_r2',
    instanceId: sessionOpts.instanceId ?? 'doc',
    catalogItems,
  });
  let lastOut = null;
  const allDiagnostics = [];
  const prefetchRequests = [];
  for (const env of envelopes) {
    lastOut = await host.applyPatchEnvelope(sessionOpts.sessionId, env);
    if (Array.isArray(lastOut?.diagnostics) && lastOut.diagnostics.length > 0) {
      allDiagnostics.push(...lastOut.diagnostics);
    }
    if (Array.isArray(lastOut?.prefetchRequests) && lastOut.prefetchRequests.length > 0) {
      prefetchRequests.push(...lastOut.prefetchRequests);
    }
  }
  return { output: lastOut, allDiagnostics, prefetchRequests, envelopes, manifest };
}

async function runEventSteps(host, sessionId, initialOut, steps) {
  let latestOut = initialOut;
  const receipts = [];
  const snapshots = [];
  for (const step of steps) {
    const evRef = findEventId(latestOut, step.key, step.eventName ?? 'onClick');
    const receipt = await host.dispatchEvent({
      sessionId,
      eventId: evRef.eventId,
      deliveryMode: step.deliveryMode ?? evRef.deliveryMode ?? 'discrete_barrier',
      ...(step.payload !== undefined ? { payload: step.payload } : {}),
    });
    receipts.push(receipt);
    if (receipt.output) {
      latestOut = receipt.output;
    }
    if (step.expectStatus) {
      assert.equal(
        receipt.status,
        step.expectStatus,
        `session=${sessionId} key=${step.key}: expected status=${step.expectStatus}, got ${receipt.status} (${JSON.stringify(receipt.diagnostics)})`,
      );
    }
    if (step.expectErrorCode) {
      assert.ok(
        (receipt.diagnostics || []).some((d) => d.errorCode === step.expectErrorCode),
        `session=${sessionId} key=${step.key}: expected diagnostic ${step.expectErrorCode}, got ${JSON.stringify(receipt.diagnostics)}`,
      );
    }
    snapshots.push(extractObservableSnapshot(latestOut));
  }
  return { latestOut, receipts, snapshots };
}

async function runPathAVsPathB({
  id,
  title,
  rawSource,
  catalogItems = [],
  prefixSteps = [],
  failedSteps = [],
  healthySteps = [],
  useOsWorker = false,
  quotas = { cpuTimeSliceMs: 150, hostWatchdogTimeoutMs: 600 },
  maxRollbackMs = null,
  assertExtra = null,
}) {
  const emittedDraftsA = [];
  const emittedDraftsB = [];
  const makeHost = (draftSink) =>
    new BrowserRuntimeHost({
      quotas,
      transportFactory: useOsWorker
        ? () => new NodeOsWorkerTransport()
        : () => new InProcessQuickJsWorkerTransport(),
      hostCallbacks: {
        onCommerceDraftIntentCommitted: (intents) => {
          draftSink.push(normalizeDraftIntentsForCompare(intents));
        },
      },
    });

  const hostA = makeHost(emittedDraftsA);
  const hostB = makeHost(emittedDraftsB);
  try {
    const sessA = {
      sessionId: `${id}_pathA`,
      messageId: `msg_${id}_pathA`,
      conversationId: `conv_${id}_pathA`,
      tenantId: 'tenant_r2',
    };
    const sessB = {
      sessionId: `${id}_pathB`,
      messageId: `msg_${id}_pathB`,
      conversationId: `conv_${id}_pathB`,
      tenantId: 'tenant_r2',
    };

    const initA = await applyCompiledSession(hostA, sessA, rawSource, catalogItems);
    const initB = await applyCompiledSession(hostB, sessB, rawSource, catalogItems);
    assert.deepStrictEqual(
      extractObservableSnapshot(initB.output),
      extractObservableSnapshot(initA.output),
      `${id}: initial compiled evaluation mismatch`,
    );

    const preA = await runEventSteps(hostA, sessA.sessionId, initA.output, prefixSteps);
    const preB = await runEventSteps(hostB, sessB.sessionId, initB.output, prefixSteps);
    if (prefixSteps.length > 0) {
      assert.deepStrictEqual(
        preB.snapshots,
        preA.snapshots,
        `${id}: prefix step snapshots diverged before failed transaction`,
      );
    }
    const preHealthySnap = extractObservableSnapshot(preA.latestOut);
    const draftsCountBeforeFail = emittedDraftsB.length;

    const failB = await runEventSteps(hostB, sessB.sessionId, preB.latestOut, failedSteps);
    for (const r of failB.receipts) {
      assert.equal(r.status, 'ROLLED_BACK', `${id}: expected failed step to roll back`);
      assert.ok(
        r.rollbackRecoveryMs !== null && r.rollbackRecoveryMs >= 0,
        `${id}: expected non-null rollbackRecoveryMs on ROLLED_BACK`,
      );
      if (maxRollbackMs !== null) {
        assert.ok(
          r.rollbackRecoveryMs < maxRollbackMs,
          `${id}: expected rollbackRecoveryMs < ${maxRollbackMs}ms, got ${r.rollbackRecoveryMs}ms`,
        );
      }
    }
    // Immediate post-rollback output must strictly emit [] draftIntents while preserving state/derived/nodes
    assert.deepStrictEqual(
      failB.latestOut.draftIntents ?? [],
      [],
      `${id}: ROLLED_BACK receipt must never include draftIntents`,
    );
    assert.deepStrictEqual(
      { ...extractObservableSnapshot(failB.latestOut), draftIntents: [] },
      { ...preHealthySnap, draftIntents: [] },
      `${id}: immediate post-rollback observable output leaked uncommitted state/derived/props`,
    );
    assert.equal(
      emittedDraftsB.length,
      draftsCountBeforeFail,
      `${id}: failed transaction must never emit onCommerceDraftIntentCommitted`,
    );

    const postA = await runEventSteps(hostA, sessA.sessionId, preA.latestOut, healthySteps);
    const postB = await runEventSteps(hostB, sessB.sessionId, failB.latestOut, healthySteps);

    assert.deepStrictEqual(
      postB.snapshots,
      postA.snapshots,
      `${id}: Path A vs Path B observable divergence across committedStateSnapshot, derivedSnapshot, evaluatedNodes, or draftIntents`,
    );
    assert.deepStrictEqual(
      emittedDraftsB,
      emittedDraftsA,
      `${id}: Path A vs Path B committed CommerceIntentBar emissions diverged`,
    );

    if (assertExtra) {
      await assertExtra({
        initA,
        initB,
        preA,
        preB,
        failB,
        postA,
        postB,
        emittedDraftsA,
        emittedDraftsB,
      });
    }

    const obsA = await hostA.queryObservability();
    const obsB = await hostB.queryObservability();
    await hostA.disposeSession(sessA.sessionId);
    await hostB.disposeSession(sessB.sessionId);

    const finalSnapA =
      postA.snapshots[postA.snapshots.length - 1] ?? extractObservableSnapshot(preA.latestOut);
    const finalSnapB =
      postB.snapshots[postB.snapshots.length - 1] ?? extractObservableSnapshot(failB.latestOut);

    return {
      id,
      title,
      passed: true,
      deepEqualPathAVsPathB: true,
      failedReceipts: failB.receipts.map((r) => ({
        status: r.status,
        errorCodes: (r.diagnostics || []).map((d) => d.errorCode),
        rollbackRecoveryMs: r.rollbackRecoveryMs,
      })),
      pathAFinalState: finalSnapA.committedStateSnapshot,
      pathBFinalState: finalSnapB.committedStateSnapshot,
      pathAFinalDerived: finalSnapA.derivedSnapshot,
      pathBFinalDerived: finalSnapB.derivedSnapshot,
      pathADraftIntents: finalSnapA.draftIntents,
      pathBDraftIntents: finalSnapB.draftIntents,
      committedDraftEmissionsCount: { A: emittedDraftsA.length, B: emittedDraftsB.length },
      liveHandlesBeforeDispose: { A: obsA.totalLiveHandleCount, B: obsB.totalLiveHandleCount },
    };
  } finally {
    hostA.dispose();
    hostB.dispose();
  }
}

// ---------------------------------------------------------------------------
// Part B — 30 Systematic Captured-Binding Behavioral Specs (`P103-01`..`P103-30`)
// ---------------------------------------------------------------------------

const P103_STANDARD_CASES = [
  {
    id: 'P103-01',
    title: 'Captured numeric parameter (`function make(n)`)',
    rawSource: [
      ':::js',
      'const out = state(0);',
      'const doubled = derived(() => out.value * 2);',
      'function make(n) {',
      '  return (d) => {',
      '    n += d;',
      '    return n;',
      '  };',
      '}',
      'const fn = make(5);',
      'function step(d) { out.value = fn(d); }',
      'function bad() { out.value = fn(100); throw "p103_01_boom"; }',
      ':::',
      '<Card key="c" title={"num:" + out.value}><Metric key="m" label="doubled" value={doubled.value} /><Button key="s2" onClick={() => step(2)}>+2</Button><Button key="s3" onClick={() => step(3)}>+3</Button><Button key="peek" onClick={() => step(0)}>peek</Button><Button key="bad" onClick={() => bad()}>bad</Button></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's2', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [
      { key: 's3', expectStatus: 'COMMITTED' },
      { key: 'peek', expectStatus: 'COMMITTED' },
    ],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: 10,
  },
  {
    id: 'P103-02',
    title: 'Captured string parameter (`function make(prefix)`)',
    rawSource: [
      ':::js',
      'const out = state("tag");',
      'const upperLen = derived(() => out.value.length);',
      'function make(prefix) {',
      '  return (s) => {',
      '    prefix += s;',
      '    return prefix;',
      '  };',
      '}',
      'const fn = make("tag");',
      'function addA() { out.value = fn("-a"); }',
      'function addB() { out.value = fn("-b"); }',
      'function bad() { out.value = fn("-DIRTY"); throw "p103_02_boom"; }',
      ':::',
      '<Card key="c" title={out.value}><Metric key="m" label="len" value={upperLen.value} /><Button key="a" onClick={() => addA()}>a</Button><Button key="b" onClick={() => addB()}>b</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{out.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'a', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'b', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: 'tag-a-b',
  },
  {
    id: 'P103-03',
    title: 'Captured boolean parameter (`function make(flag)`)',
    rawSource: [
      ':::js',
      'const active = state(false);',
      'const label = derived(() => (active.value ? "ON" : "OFF"));',
      'function make(flag) {',
      '  return () => {',
      '    flag = !flag;',
      '    return flag;',
      '  };',
      '}',
      'const toggle = make(false);',
      'function flip() { active.value = toggle(); }',
      'function bad() { active.value = toggle(); throw "p103_03_boom"; }',
      ':::',
      '<Card key="c"><Badge key="b" tone={active.value ? "success" : "neutral"}>{label.value}</Badge><Button key="flip" onClick={() => flip()}>flip</Button><Button key="bad" onClick={() => bad()}>bad</Button></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'flip', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'flip', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::active',
    expectedFinalVal: false,
  },
  {
    id: 'P103-04',
    title: 'Captured plain object parameter (`function make(box)`)',
    rawSource: [
      ':::js',
      'const view = state("init:10");',
      'const summary = derived(() => "box=" + view.value);',
      'function make(box) {',
      '  return (d, tag) => {',
      '    box.n += d;',
      '    box.tag = tag;',
      '    return box.tag + ":" + box.n;',
      '  };',
      '}',
      'const fn = make({ n: 10, tag: "init" });',
      'function ok1() { view.value = fn(5, "s1"); }',
      'function ok2() { view.value = fn(2, "s2"); }',
      'function bad() { view.value = fn(99, "DIRTY"); throw "p103_04_boom"; }',
      ':::',
      '<Card key="c" title={summary.value}><Button key="ok1" onClick={() => ok1()}>ok1</Button><Button key="ok2" onClick={() => ok2()}>ok2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{summary.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'ok1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'ok2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::view',
    expectedFinalVal: 's2:17',
  },
  {
    id: 'P103-05',
    title: 'Captured array parameter (`function make(arr)`)',
    rawSource: [
      ':::js',
      'const csv = state("s0");',
      'const itemCount = derived(() => csv.value.split(",").length);',
      'function make(arr) {',
      '  return (x) => {',
      '    arr.push(x);',
      '    return arr.join(",");',
      '  };',
      '}',
      'const fn = make(["s0"]);',
      'function p1() { csv.value = fn("s1"); }',
      'function p2() { csv.value = fn("s2"); }',
      'function bad() { csv.value = fn("DIRTY"); throw "p103_05_boom"; }',
      ':::',
      '<Card key="c"><Metric key="m" label="items" value={itemCount.value} /><Button key="p1" onClick={() => p1()}>p1</Button><Button key="p2" onClick={() => p2()}>p2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{csv.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'p1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'p2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::csv',
    expectedFinalVal: 's0,s1,s2',
  },
  {
    id: 'P103-06',
    title: 'Captured deep nested object parameter (`cfg.l1.l2.l3 += d`)',
    rawSource: [
      ':::js',
      'const snap = state("1:base");',
      'const decorated = derived(() => "[" + snap.value + "]");',
      'function make(cfg) {',
      '  return (d) => {',
      '    cfg.l1.l2.l3 += d;',
      '    cfg.l1.l2.log.push("v" + cfg.l1.l2.l3);',
      '    return cfg.l1.l2.l3 + ":" + cfg.l1.l2.log.join("|");',
      '  };',
      '}',
      'const fn = make({ l1: { l2: { l3: 1, log: ["base"] } } });',
      'function add4() { snap.value = fn(4); }',
      'function add3() { snap.value = fn(3); }',
      'function bad() { snap.value = fn(90); throw "p103_06_boom"; }',
      ':::',
      '<Card key="c" title={decorated.value}><Button key="add4" onClick={() => add4()}>+4</Button><Button key="add3" onClick={() => add3()}>+3</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{decorated.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'add4', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'add3', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::snap',
    expectedFinalVal: '8:base|v5|v8',
  },
  {
    id: 'P103-07',
    title: 'Captured multiple function parameters (`function make(a, b, c)`)',
    rawSource: [
      ':::js',
      'const out = state("10|p|false");',
      'const dView = derived(() => "multi=" + out.value);',
      'function make(a, b, c) {',
      '  return (da, sb, flip) => {',
      '    a += da;',
      '    b += sb;',
      '    if (flip) { c = !c; }',
      '    return a + "|" + b + "|" + String(c);',
      '  };',
      '}',
      'const fn = make(10, "p", false);',
      'function s1() { out.value = fn(2, "1", true); }',
      'function s2() { out.value = fn(3, "2", false); }',
      'function bad() { out.value = fn(88, "X", true); throw "p103_07_boom"; }',
      ':::',
      '<Card key="c"><Button key="s1" onClick={() => s1()}>s1</Button><Button key="s2" onClick={() => s2()}>s2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{dView.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 's2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: '15|p12|true',
  },
  {
    id: 'P103-08',
    title: 'Default parameters (`function make(a = 10, b = { k: 2 }, c = BASE_A + 5)`)',
    rawSource: [
      ':::js',
      'const out = state("10:2:15");',
      'const dView = derived(() => "def=" + out.value);',
      'const BASE_A = 10;',
      'function make(a = 10, b = { k: 2 }, c = BASE_A + 5) {',
      '  return (d) => {',
      '    a += d;',
      '    b.k += d * 2;',
      '    c += 1;',
      '    return a + ":" + b.k + ":" + c;',
      '  };',
      '}',
      'const fn = make();',
      'function s1() { out.value = fn(3); }',
      'function s2() { out.value = fn(2); }',
      'function bad() { out.value = fn(50); throw "p103_08_boom"; }',
      ':::',
      '<Card key="c" subtitle={dView.value}><Button key="s1" onClick={() => s1()}>s1</Button><Button key="s2" onClick={() => s2()}>s2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{out.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 's2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: '15:12:17',
  },
  {
    id: 'P103-09',
    title: 'Object destructuring parameter (`function make({ base, meta: { step = 3 } })`)',
    rawSource: [
      ':::js',
      'const out = state("20@3");',
      'const dView = derived(() => "obj=" + out.value);',
      'function make({ base, meta: { step = 3 } }) {',
      '  return (mul) => {',
      '    base += step * mul;',
      '    step += 1;',
      '    return base + "@" + step;',
      '  };',
      '}',
      'const fn = make({ base: 20, meta: {} });',
      'function s1() { out.value = fn(2); }',
      'function s2() { out.value = fn(1); }',
      'function bad() { out.value = fn(10); throw "p103_09_boom"; }',
      ':::',
      '<Card key="c"><Button key="s1" onClick={() => s1()}>s1</Button><Button key="s2" onClick={() => s2()}>s2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{dView.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 's2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: '30@5',
  },
  {
    id: 'P103-10',
    title: 'Array destructuring parameter (`function make([head, second = 4, [inner]])`)',
    rawSource: [
      ':::js',
      'const out = state("5:4:100");',
      'const dView = derived(() => "arr=" + out.value);',
      'function make([head, second = 4, [inner]]) {',
      '  return (d) => {',
      '    head += d;',
      '    second += 1;',
      '    inner.v += d;',
      '    return head + ":" + second + ":" + inner.v;',
      '  };',
      '}',
      'const fn = make([5, undefined, [{ v: 100 }]]);',
      'function s1() { out.value = fn(3); }',
      'function s2() { out.value = fn(2); }',
      'function bad() { out.value = fn(40); throw "p103_10_boom"; }',
      ':::',
      '<Card key="c"><Button key="s1" onClick={() => s1()}>s1</Button><Button key="s2" onClick={() => s2()}>s2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{dView.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 's2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: '10:6:105',
  },
  {
    id: 'P103-11',
    title: 'Rest parameter (`function make(first, ...rest)`)',
    rawSource: [
      ':::js',
      'const out = state("h:a,b");',
      'const dView = derived(() => out.value.toUpperCase());',
      'function make(first, ...rest) {',
      '  return (v) => {',
      '    rest.push(v);',
      '    return first + ":" + rest.join(",");',
      '  };',
      '}',
      'const fn = make("h", "a", "b");',
      'function s1() { out.value = fn("c"); }',
      'function s2() { out.value = fn("d"); }',
      'function bad() { out.value = fn("DIRTY"); throw "p103_11_boom"; }',
      ':::',
      '<Card key="c" title={dView.value}><Button key="s1" onClick={() => s1()}>s1</Button><Button key="s2" onClick={() => s2()}>s2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{out.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 's2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: 'h:a,b,c,d',
  },
  {
    id: 'P103-12',
    title: 'Event-internal helper returning a closure interacting with persistent closure before throw vs healthy',
    rawSource: [
      ':::js',
      'const out = state(0);',
      'const dView = derived(() => "tot=" + out.value);',
      'function makeLocal(step) {',
      '  return (x) => {',
      '    step += x;',
      '    return step;',
      '  };',
      '}',
      'function makeOuter(acc) {',
      '  return (delta) => {',
      '    acc += delta;',
      '    return acc;',
      '  };',
      '}',
      'const outerAcc = makeOuter(10);',
      'function handleOk() {',
      '  const step = makeLocal(2);',
      '  const p1 = step(3);',
      '  const p2 = step(4);',
      '  out.value = outerAcc(p1 + p2);',
      '}',
      'function handleFail() {',
      '  const step = makeLocal(5);',
      '  const dirty = step(10) + step(20);',
      '  out.value = outerAcc(dirty);',
      '  throw "p103_12_boom";',
      '}',
      ':::',
      '<Card key="c"><Metric key="m" label="total" value={out.value} /><Button key="ok" onClick={() => handleOk()}>ok</Button><Button key="bad" onClick={() => handleFail()}>bad</Button><Text>{dView.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'ok', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'ok', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: 38,
  },
  {
    id: 'P103-13',
    title: 'Factory function returning a closure (`makeCounter(5)`)',
    rawSource: [
      ':::js',
      'const val = state(5);',
      'const dView = derived(() => val.value + 1000);',
      'function makeCounter(start) {',
      '  let calls = 0;',
      '  return (delta) => {',
      '    calls += 1;',
      '    start += delta;',
      '    return start * 10 + calls;',
      '  };',
      '}',
      'const counter = makeCounter(5);',
      'function inc3() { val.value = counter(3); }',
      'function inc4() { val.value = counter(4); }',
      'function bad() { val.value = counter(50); throw "p103_13_boom"; }',
      ':::',
      '<Card key="c"><Metric key="m" label="derived" value={dView.value} /><Button key="i3" onClick={() => inc3()}>i3</Button><Button key="i4" onClick={() => inc4()}>i4</Button><Button key="bad" onClick={() => bad()}>bad</Button></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'i3', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'i4', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::val',
    expectedFinalVal: 122,
  },
  {
    id: 'P103-14',
    title: 'Factory function returning an object with multiple methods (`{ inc, dec, addObj, summary }`)',
    rawSource: [
      ':::js',
      'const view = state("10:init");',
      'const badgeTone = derived(() => (view.value.includes("DIRTY") ? "danger" : "brand"));',
      'function makeStore(n, meta) {',
      '  return {',
      '    inc: (d) => { n += d; return n; },',
      '    dec: (d) => { n -= d; return n; },',
      '    addObj: (k) => { meta.tags.push(k); return meta.tags.length; },',
      '    summary: () => n + ":" + meta.tags.join("+"),',
      '  };',
      '}',
      'const store = makeStore(10, { tags: ["init"] });',
      'function step1() { store.inc(5); store.addObj("p1"); view.value = store.summary(); }',
      'function step2() { store.dec(2); store.addObj("p2"); view.value = store.summary(); }',
      'function bad() { store.inc(99); store.addObj("DIRTY"); view.value = store.summary(); throw "p103_14_boom"; }',
      ':::',
      '<Card key="c"><Badge key="b" tone={badgeTone.value}>{view.value}</Badge><Button key="s1" onClick={() => step1()}>s1</Button><Button key="s2" onClick={() => step2()}>s2</Button><Button key="bad" onClick={() => bad()}>bad</Button></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 's2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::view',
    expectedFinalVal: '13:init+p1+p2',
  },
  {
    id: 'P103-15',
    title: 'Multiple closures sharing the same counter variable (`{ up: () => ++n, down: () => --n, peek: () => n }`)',
    rawSource: [
      ':::js',
      'const cur = state(10);',
      'const parity = derived(() => (cur.value % 2 === 0 ? "even" : "odd"));',
      'function makePair(n) {',
      '  return {',
      '    up: () => ++n,',
      '    down: () => --n,',
      '    peek: () => n,',
      '  };',
      '}',
      'const pair = makePair(10);',
      'function goUp() { cur.value = pair.up(); }',
      'function goDown() { cur.value = pair.down(); }',
      'function showPeek() { cur.value = pair.peek(); }',
      'function bad() { pair.up(); pair.up(); pair.up(); cur.value = pair.peek(); throw "p103_15_boom"; }',
      ':::',
      '<Card key="c" title={parity.value}><Metric key="m" label="n" value={cur.value} /><Button key="up" onClick={() => goUp()}>up</Button><Button key="down" onClick={() => goDown()}>down</Button><Button key="peek" onClick={() => showPeek()}>peek</Button><Button key="bad" onClick={() => bad()}>bad</Button></Card>',
    ].join('\n'),
    prefixSteps: [
      { key: 'up', expectStatus: 'COMMITTED' },
      { key: 'up', expectStatus: 'COMMITTED' },
    ],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [
      { key: 'down', expectStatus: 'COMMITTED' },
      { key: 'peek', expectStatus: 'COMMITTED' },
    ],
    expectedStateKey: 'state::block:ui-1::cur',
    expectedFinalVal: 11,
  },
  {
    id: 'P103-16',
    title: 'Multiple closures sharing the same plain object (`f1 = bind(shared); f2 = bind(shared)`)',
    rawSource: [
      ':::js',
      'const view = state("0:");',
      'const dView = derived(() => "shared=" + view.value);',
      'function bind(box, tag) {',
      '  return (d) => {',
      '    box.count += d;',
      '    box.tags.push(tag + box.count);',
      '    return box.count + ":" + box.tags.join(",");',
      '  };',
      '}',
      'const shared = { count: 0, tags: [] };',
      'const f1 = bind(shared, "A");',
      'const f2 = bind(shared, "B");',
      'function run1() { view.value = f1(3); }',
      'function run2() { view.value = f2(4); }',
      'function bad() { f1(50); view.value = f2(60); throw "p103_16_boom"; }',
      ':::',
      '<Card key="c"><Button key="r1" onClick={() => run1()}>r1</Button><Button key="r2" onClick={() => run2()}>r2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{dView.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'r1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'r2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::view',
    expectedFinalVal: '7:A3,B7',
  },
  {
    id: 'P103-17',
    title: 'Different instances created by the same factory remain isolated (`a = make(0); b = make(100)`)',
    rawSource: [
      ':::js',
      'const pairView = state("0|100");',
      'const sumDerived = derived(() => pairView.value);',
      'function make(n) {',
      '  return (d) => {',
      '    n += d;',
      '    return n;',
      '  };',
      '}',
      'const a = make(0);',
      'const b = make(100);',
      'function bumpA() { pairView.value = a(5) + "|" + b(0); }',
      'function bumpB() { pairView.value = a(0) + "|" + b(20); }',
      'function failAOnly() { a(77); pairView.value = "DIRTY"; throw "p103_17_boom"; }',
      ':::',
      '<Card key="c"><Button key="ba" onClick={() => bumpA()}>ba</Button><Button key="bb" onClick={() => bumpB()}>bb</Button><Button key="badA" onClick={() => failAOnly()}>badA</Button><Text>{sumDerived.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [
      { key: 'ba', expectStatus: 'COMMITTED' },
      { key: 'bb', expectStatus: 'COMMITTED' },
    ],
    failedSteps: [{ key: 'badA', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [
      { key: 'ba', expectStatus: 'COMMITTED' },
      { key: 'bb', expectStatus: 'COMMITTED' },
    ],
    expectedStateKey: 'state::block:ui-1::pairView',
    expectedFinalVal: '10|140',
  },
  {
    id: 'P103-18',
    title: 'Multi-level nested closures (`makeL1(a) -> makeL2(b) -> (c) => ...`)',
    rawSource: [
      ':::js',
      'const out = state("10:20");',
      'const dView = derived(() => "nested=" + out.value);',
      'function makeL1(a) {',
      '  return function makeL2(b) {',
      '    return (c) => {',
      '      a += 1;',
      '      b.v += c;',
      '      return a + ":" + b.v;',
      '    };',
      '  };',
      '}',
      'const fn = makeL1(10)({ v: 20 });',
      'function s1() { out.value = fn(5); }',
      'function s2() { out.value = fn(3); }',
      'function bad() { out.value = fn(100); throw "p103_18_boom"; }',
      ':::',
      '<Card key="c"><Button key="s1" onClick={() => s1()}>s1</Button><Button key="s2" onClick={() => s2()}>s2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{dView.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 's2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: '12:28',
  },
  {
    id: 'P103-19',
    title: 'Variable reassignment inside closure (`let cur = initParam; cur = nextObj`)',
    rawSource: [
      ':::js',
      'const out = state("v0:1");',
      'const dView = derived(() => "cur=" + out.value);',
      'function makeSwapper(initParam) {',
      '  let cur = initParam;',
      '  return (nextLabel, delta, replace) => {',
      '    if (replace) {',
      '      cur = { label: nextLabel, v: delta };',
      '      initParam = cur;',
      '    } else {',
      '      cur.v += delta;',
      '    }',
      '    return cur.label + ":" + cur.v;',
      '  };',
      '}',
      'const swap = makeSwapper({ label: "v0", v: 1 });',
      'function s1() { out.value = swap("v1", 10, true); }',
      'function s2() { out.value = swap("keep", 5, false); }',
      'function bad() { out.value = swap("DIRTY", 999, true); throw "p103_19_boom"; }',
      ':::',
      '<Card key="c"><Button key="s1" onClick={() => s1()}>s1</Button><Button key="s2" onClick={() => s2()}>s2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{dView.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 's2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: 'v1:15',
  },
  {
    id: 'P103-20',
    title: 'Array higher-order callbacks (`forEach` / `map`) mutating captured factory parameter before throw',
    rawSource: [
      ':::js',
      'const out = state("1|s");',
      'const dView = derived(() => out.value);',
      'function makeProcessor(acc, list) {',
      '  return (items, shouldFail) => {',
      '    items.forEach((x) => {',
      '      acc += x;',
      '      list.push("n" + acc);',
      '    });',
      '    const scaled = items.map((x) => x + acc);',
      '    if (shouldFail) { throw "p103_20_boom"; }',
      '    return acc + "|" + list.join(",") + "|" + scaled.join(",");',
      '  };',
      '}',
      'const proc = makeProcessor(1, ["s"]);',
      'function s1() { out.value = proc([2, 3], false); }',
      'function s2() { out.value = proc([4], false); }',
      'function bad() { out.value = proc([10, 20], true); }',
      ':::',
      '<Card key="c"><Button key="s1" onClick={() => s1()}>s1</Button><Button key="s2" onClick={() => s2()}>s2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{dView.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 's2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: '10|s,n3,n6,n10|14',
  },
  {
    id: 'P103-21',
    title: 'Closure calling another closure (`c1 = make(1); c2 = makeWrap(c1, 2)`)',
    rawSource: [
      ':::js',
      'const res = state(0);',
      'const dRes = derived(() => res.value + 1);',
      'function make(n) {',
      '  return (d) => {',
      '    n += d;',
      '    return n;',
      '  };',
      '}',
      'function makeWrap(inner, mult) {',
      '  return (x) => {',
      '    mult += 1;',
      '    return inner(x) * mult;',
      '  };',
      '}',
      'const c1 = make(1);',
      'const c2 = makeWrap(c1, 2);',
      'function s1() { res.value = c2(3); }',
      'function s2() { res.value = c2(2); }',
      'function bad() { res.value = c2(50); throw "p103_21_boom"; }',
      ':::',
      '<Card key="c"><Metric key="m" label="dRes" value={dRes.value} /><Button key="s1" onClick={() => s1()}>s1</Button><Button key="s2" onClick={() => s2()}>s2</Button><Button key="bad" onClick={() => bad()}>bad</Button></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 's2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::res',
    expectedFinalVal: 24,
  },
  {
    id: 'P103-22',
    title: 'Dynamic JSX event capturing function parameters (`(label, box) => <Row><Button onClick={...} /></Row>`)',
    rawSource: [
      ':::js',
      'const view = state("init");',
      'const dView = derived(() => "btn=" + view.value);',
      'const trackBox = { hits: 0 };',
      ':::',
      '<Card key="c" title={dView.value}>{((label, box) => { return (<Row key="r"><Button key="dynOk1" onClick={() => { box.hits += 2; view.value = label + "1:" + box.hits; }}>OK1</Button><Button key="dynOk2" onClick={() => { box.hits += 3; view.value = label + "2:" + box.hits; }}>OK2</Button><Button key="dynBad" onClick={() => { box.hits += 99; view.value = "DIRTY"; throw "p103_22_boom"; }}>BAD</Button></Row>); })("OK", trackBox)}<Text>{dView.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'dynOk1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'dynBad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'dynOk2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::view',
    expectedFinalVal: 'OK2:5',
  },
  {
    id: 'P103-23',
    title: '`.map()` callback producing event handlers capturing `(row, idx)` parameters + mutable row closure counter',
    rawSource: [
      ':::js',
      'const rows = state([{ id: "r1", weight: 2 }, { id: "r2", weight: 5 }]);',
      'const report = state("none");',
      'const dReport = derived(() => "row=" + report.value);',
      'function makeRowCounter(seed) {',
      '  return (delta) => {',
      '    seed += delta;',
      '    return seed;',
      '  };',
      '}',
      'const rowCounters = { r1: makeRowCounter(10), r2: makeRowCounter(20) };',
      ':::',
      '<Card key="c">{rows.value.map((row, idx) => (<Row key={row.id}><Button key={row.id + "-ok"} onClick={() => { const next = rowCounters[row.id](row.weight + idx); report.value = row.id + ":" + next; }}>{row.id}</Button><Button key={row.id + "-bad"} onClick={() => { rowCounters[row.id](99 + idx); report.value = "DIRTY"; throw "p103_23_boom"; }}>bad</Button></Row>))}<Text>{dReport.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [
      { key: 'r1-ok', expectStatus: 'COMMITTED' },
      { key: 'r2-ok', expectStatus: 'COMMITTED' },
    ],
    failedSteps: [{ key: 'r1-bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [
      { key: 'r1-ok', expectStatus: 'COMMITTED' },
      { key: 'r2-ok', expectStatus: 'COMMITTED' },
    ],
    expectedStateKey: 'state::block:ui-1::report',
    expectedFinalVal: 'r2:32',
  },
  {
    id: 'P103-24',
    title: 'Three committed transactions before failed 4th transaction roll back ONLY the 4th attempt',
    rawSource: [
      ':::js',
      'const snap = state("0:init");',
      'const dSnap = derived(() => "seq=" + snap.value);',
      'function make(n, box) {',
      '  return (d, tag) => {',
      '    n += d;',
      '    box.log.push(tag + n);',
      '    return n + ":" + box.log.join(",");',
      '  };',
      '}',
      'const fn = make(0, { log: ["init"] });',
      'function c1() { snap.value = fn(2, "a"); }',
      'function c2() { snap.value = fn(3, "b"); }',
      'function c3() { snap.value = fn(4, "c"); }',
      'function c4Bad() { snap.value = fn(100, "DIRTY"); throw "p103_24_boom"; }',
      'function c5() { snap.value = fn(5, "d"); }',
      'function c6() { snap.value = fn(1, "e"); }',
      ':::',
      '<Card key="c"><Button key="c1" onClick={() => c1()}>1</Button><Button key="c2" onClick={() => c2()}>2</Button><Button key="c3" onClick={() => c3()}>3</Button><Button key="c4Bad" onClick={() => c4Bad()}>4bad</Button><Button key="c5" onClick={() => c5()}>5</Button><Button key="c6" onClick={() => c6()}>6</Button><Text>{dSnap.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [
      { key: 'c1', expectStatus: 'COMMITTED' },
      { key: 'c2', expectStatus: 'COMMITTED' },
      { key: 'c3', expectStatus: 'COMMITTED' },
    ],
    failedSteps: [{ key: 'c4Bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [
      { key: 'c5', expectStatus: 'COMMITTED' },
      { key: 'c6', expectStatus: 'COMMITTED' },
    ],
    expectedStateKey: 'state::block:ui-1::snap',
    expectedFinalVal: '15:init,a2,b5,c9,d14,e15',
  },
  {
    id: 'P103-25',
    title: 'Captured parameter mutation followed by 150ms CPU timeout (`while (true) {}` -> `IUI-RT-CPU-008`)',
    rawSource: [
      ':::js',
      'const snap = state("0:s");',
      'const dSnap = derived(() => "cpu=" + snap.value);',
      'function make(n, bag) {',
      '  return (d) => {',
      '    n += d;',
      '    bag.steps.push("p" + n);',
      '    return n + ":" + bag.steps.join(",");',
      '  };',
      '}',
      'const fn = make(0, { steps: ["s"] });',
      'function ok1() { snap.value = fn(4); }',
      'function ok2() { snap.value = fn(6); }',
      'function hang() { snap.value = fn(99); while (true) {} }',
      ':::',
      '<Card key="c"><Button key="ok1" onClick={() => ok1()}>ok1</Button><Button key="ok2" onClick={() => ok2()}>ok2</Button><Button key="hang" onClick={() => hang()}>hang</Button><Text>{dSnap.value}</Text></Card>',
    ].join('\n'),
    quotas: { cpuTimeSliceMs: 150, hostWatchdogTimeoutMs: 600 },
    prefixSteps: [{ key: 'ok1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'hang', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-CPU-008' }],
    healthySteps: [{ key: 'ok2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::snap',
    expectedFinalVal: '10:s,p4,p10',
  },
  {
    id: 'P103-26',
    title: 'Captured parameter mutation followed by dynamic prop validation failure (`<Slider min={50} max={maxState.value} />` -> `IUI-RT-VAL-005`)',
    rawSource: [
      ':::js',
      'const maxState = state(100);',
      'const score = state(0);',
      'const dInfo = derived(() => score.value + "/" + maxState.value);',
      'function make(n, box) {',
      '  return (d) => {',
      '    n += d;',
      '    box.edits += 1;',
      '    return n * 10 + box.edits;',
      '  };',
      '}',
      'const fn = make(0, { edits: 0 });',
      'function ok1() { score.value = fn(3); maxState.value = 120; }',
      'function badProp() { score.value = fn(80); maxState.value = 10; }',
      'function ok2() { score.value = fn(2); maxState.value = 140; }',
      ':::',
      '<Card key="c"><Slider key="sl" label="range" min={50} max={maxState.value} step={1} value={60} /><Button key="ok1" onClick={() => ok1()}>ok1</Button><Button key="badProp" onClick={() => badProp()}>badProp</Button><Button key="ok2" onClick={() => ok2()}>ok2</Button><Text>{dInfo.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'ok1', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'badProp', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-VAL-005' }],
    healthySteps: [{ key: 'ok2', expectStatus: 'COMMITTED' }],
    expectedStateKey: 'state::block:ui-1::score',
    expectedFinalVal: 52,
  },
  {
    id: 'P103-27',
    title: 'Captured parameter mutation + thrown exception + `<CommerceIntentBar>` draft intent (zero leaked draftIntents)',
    rawSource: [
      ':::js',
      'const docSnap = resource("catalog.snapshot", {});',
      'const qty = state(1);',
      'const summary = state("1:1");',
      'const dSummary = derived(() => "intent=" + summary.value);',
      'function makeQtyAcc(n, box) {',
      '  return (d) => {',
      '    n += d;',
      '    box.commits += 1;',
      '    return { nextQty: n, text: box.commits + ":" + n };',
      '  };',
      '}',
      'const stepQty = makeQtyAcc(1, { commits: 1 });',
      'function inc() { const r = stepQty(1); qty.value = r.nextQty; summary.value = r.text; }',
      'function bad() { const r = stepQty(80); qty.value = r.nextQty; summary.value = "DIRTY"; throw "p103_27_boom"; }',
      ':::',
      '<Card key="c"><CommerceIntentBar key="bar" proposalRef={docSnap} items={[{ skuId: "sku_milk_250x6", quantity: qty.value }]} /><Button key="inc" onClick={() => inc()}>+1</Button><Button key="bad" onClick={() => bad()}>bad</Button><Text>{dSummary.value}</Text></Card>',
    ].join('\n'),
    catalogItems: FROZEN_PHASE00_C04_CATALOG,
    prefixSteps: [{ key: 'inc', expectStatus: 'COMMITTED' }],
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [
      { key: 'inc', expectStatus: 'COMMITTED' },
      { key: 'inc', expectStatus: 'COMMITTED' },
    ],
    expectedStateKey: 'state::block:ui-1::summary',
    expectedFinalVal: '4:4',
  },
  {
    id: 'P103-29',
    title: 'Two consecutive failed transactions (thrown error + dynamic prop validation failure) followed by multi-step interaction',
    rawSource: [
      ':::js',
      'const cap = state(100);',
      'const out = state("0:s0");',
      'const dOut = derived(() => out.value + "|cap=" + cap.value);',
      'function make(n, arr) {',
      '  return (d, tag) => {',
      '    n += d;',
      '    arr.push(tag + n);',
      '    return n + ":" + arr.join(",");',
      '  };',
      '}',
      'const fn = make(0, ["s0"]);',
      'function stepA() { out.value = fn(3, "a"); }',
      'function failThrow() { out.value = fn(50, "ERR1"); throw "p103_29_throw"; }',
      'function failProp() { out.value = fn(70, "ERR2"); cap.value = 10; }',
      'function stepB() { out.value = fn(4, "b"); cap.value = 120; }',
      'function stepC() { out.value = fn(5, "c"); }',
      ':::',
      '<Card key="c"><Slider key="sl" min={40} max={cap.value} value={50} /><Button key="sa" onClick={() => stepA()}>sa</Button><Button key="f1" onClick={() => failThrow()}>f1</Button><Button key="f2" onClick={() => failProp()}>f2</Button><Button key="sb" onClick={() => stepB()}>sb</Button><Button key="sc" onClick={() => stepC()}>sc</Button><Text>{dOut.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'sa', expectStatus: 'COMMITTED' }],
    failedSteps: [
      { key: 'f1', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' },
      { key: 'f2', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-VAL-005' },
    ],
    healthySteps: [
      { key: 'sb', expectStatus: 'COMMITTED' },
      { key: 'sc', expectStatus: 'COMMITTED' },
    ],
    expectedStateKey: 'state::block:ui-1::out',
    expectedFinalVal: '12:s0,a3,b7,c12',
  },
];

const P103_28_PURE_BARRIER_VARIANTS = [
  {
    subId: 'PURE_DERIVED',
    rawSource: [
      ':::js',
      'const count = state(0);',
      'function make(n) { return (d) => { n += d; return n; }; }',
      'const fn = make(0);',
      'const badDerived = derived(() => fn(1));',
      'function show() { count.value = fn(0) + 100; }',
      'function inc5() { count.value = fn(5); }',
      ':::',
      '<Card key="c"><Text key="dv">{String(badDerived.value)}</Text><Button key="show" onClick={() => show()}>show</Button><Button key="inc5" onClick={() => inc5()}>inc5</Button><Text key="cv">{count.value}</Text></Card>',
    ].join('\n'),
  },
  {
    subId: 'PURE_RENDER',
    rawSource: [
      ':::js',
      'const count = state(0);',
      'function make(n) { return (d) => { n += d; return n; }; }',
      'const fn = make(0);',
      'function show() { count.value = fn(0) + 100; }',
      'function inc5() { count.value = fn(5); }',
      ':::',
      '<Card key="c"><Text key="tx">{String(fn(1))}</Text><Button key="show" onClick={() => show()}>show</Button><Button key="inc5" onClick={() => inc5()}>inc5</Button><Text key="cv">{count.value}</Text></Card>',
    ].join('\n'),
  },
  {
    subId: 'PURE_PROP',
    rawSource: [
      ':::js',
      'const count = state(0);',
      'function make(n) { return (d) => { n += d; return n; }; }',
      'const fn = make(0);',
      'function show() { count.value = fn(0) + 100; }',
      'function inc5() { count.value = fn(5); }',
      ':::',
      '<Card key="c" title={"t:" + String(fn(1))}><Button key="show" onClick={() => show()}>show</Button><Button key="inc5" onClick={() => inc5()}>inc5</Button><Text key="cv">{count.value}</Text></Card>',
    ].join('\n'),
  },
];

const P103_30_PARALLEL_SESSION_SOURCE = [
  ':::js',
  'const count = state(0);',
  'const summary = derived(() => "v=" + count.value);',
  'function make(n, box) {',
  '  return (d) => {',
  '    n += d;',
  '    box.ops += 1;',
  '    return n * 10 + box.ops;',
  '  };',
  '}',
  'const fn = make(0, { ops: 0 });',
  'function add3() { count.value = fn(3); }',
  'function add4() { count.value = fn(4); }',
  'function add5() { count.value = fn(5); }',
  'function add10() { count.value = fn(10); }',
  'function bad() { count.value = fn(999); throw "p103_30_boom"; }',
  ':::',
  '<Card key="c" title={summary.value}><Metric key="m" label="count" value={count.value} /><Button key="a3" onClick={() => add3()}>3</Button><Button key="a4" onClick={() => add4()}>4</Button><Button key="a5" onClick={() => add5()}>5</Button><Button key="a10" onClick={() => add10()}>10</Button><Button key="bad" onClick={() => bad()}>bad</Button></Card>',
].join('\n');

// ---------------------------------------------------------------------------
// Part C — 15 Real Chromium Dedicated Web Worker Recovery Specs (`P104-01`..`P104-15`)
// ---------------------------------------------------------------------------

const P104_CHROMIUM_CASES = [
  {
    id: 'P104-01',
    title: 'Factory counter (`make(0)`) survives real Chromium Dedicated Worker restart',
    rawSource: [
      ':::js',
      'const count = state(0);',
      'const dDouble = derived(() => count.value * 2);',
      'function make(n) { return (d) => { n += d; return n; }; }',
      'const fn = make(0);',
      'function add3() { count.value = fn(3); }',
      'function add4() { count.value = fn(4); }',
      'function add5() { count.value = fn(5); }',
      'function peek() { count.value = fn(0); }',
      ':::',
      '<Card key="c"><Metric key="m" label="double" value={dDouble.value} /><Button key="a3" onClick={() => add3()}>+3</Button><Button key="a4" onClick={() => add4()}>+4</Button><Button key="a5" onClick={() => add5()}>+5</Button><Button key="peek" onClick={() => peek()}>peek</Button></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'a3' }, { key: 'a4' }],
    postSteps: [{ key: 'peek' }, { key: 'a5' }, { key: 'a3' }],
    expectedStateKey: 'state::block:ui-1::count',
    expectedFinalVal: 15,
  },
  {
    id: 'P104-02',
    title: 'Object-parameter factory (`make({ n: 0, tag: "init" })`) + `<CommerceIntentBar>` (zero duplicate draft emission)',
    rawSource: [
      ':::js',
      'const docSnap = resource("catalog.snapshot", {});',
      'const qty = state(1);',
      'const view = state("init:1");',
      'const dView = derived(() => "box=" + view.value);',
      'function make(box) {',
      '  return (d, tag) => {',
      '    box.n += d;',
      '    box.tag = tag;',
      '    return { n: box.n, text: box.tag + ":" + box.n };',
      '  };',
      '}',
      'const fn = make({ n: 1, tag: "init" });',
      'function s1() { const r = fn(2, "p1"); qty.value = r.n; view.value = r.text; }',
      'function s2() { const r = fn(1, "p2"); qty.value = r.n; view.value = r.text; }',
      'function s3() { const r = fn(3, "p3"); qty.value = r.n; view.value = r.text; }',
      ':::',
      '<Card key="c" title={dView.value}><CommerceIntentBar key="bar" proposalRef={docSnap} items={[{ skuId: "sku_milk_250x6", quantity: qty.value }]} /><Button key="s1" onClick={() => s1()}>s1</Button><Button key="s2" onClick={() => s2()}>s2</Button><Button key="s3" onClick={() => s3()}>s3</Button><Text>{dView.value}</Text></Card>',
    ].join('\n'),
    useCatalog: true,
    prefixSteps: [{ key: 's1' }, { key: 's2' }],
    postSteps: [{ key: 's3' }, { key: 's2' }],
    expectedStateKey: 'state::block:ui-1::view',
    expectedFinalVal: 'p2:8',
  },
  {
    id: 'P104-03',
    title: 'Array-parameter factory (`make(["a", "b"])`) survives Worker restart',
    rawSource: [
      ':::js',
      'const joined = state("a|b");',
      'const countD = derived(() => joined.value.split("|").length);',
      'function make(arr) { return (v) => { arr.push(v); return arr.join("|"); }; }',
      'const fn = make(["a", "b"]);',
      'function pushC() { joined.value = fn("c"); }',
      'function pushD() { joined.value = fn("d"); }',
      'function pushE() { joined.value = fn("e"); }',
      'function pushF() { joined.value = fn("f"); }',
      ':::',
      '<Card key="c"><Metric key="m" label="len" value={countD.value} /><Button key="pc" onClick={() => pushC()}>c</Button><Button key="pd" onClick={() => pushD()}>d</Button><Button key="pe" onClick={() => pushE()}>e</Button><Button key="pf" onClick={() => pushF()}>f</Button><Text>{joined.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'pc' }, { key: 'pd' }],
    postSteps: [{ key: 'pe' }, { key: 'pf' }],
    expectedStateKey: 'state::block:ui-1::joined',
    expectedFinalVal: 'a|b|c|d|e|f',
  },
  {
    id: 'P104-04',
    title: 'Counter factory returning object with multiple methods (`{ inc, dec, reset, peek }`)',
    rawSource: [
      ':::js',
      'const cur = state(10);',
      'const dTag = derived(() => "ctrl:" + cur.value);',
      'function makeCtrl(n) {',
      '  const base = n;',
      '  return {',
      '    inc: (d) => { n += d; return n; },',
      '    dec: (d) => { n -= d; return n; },',
      '    reset: () => { n = base; return n; },',
      '    peek: () => n,',
      '  };',
      '}',
      'const ctrl = makeCtrl(10);',
      'function doInc5() { cur.value = ctrl.inc(5); }',
      'function doInc3() { cur.value = ctrl.inc(3); }',
      'function doDec4() { cur.value = ctrl.dec(4); }',
      'function doReset() { cur.value = ctrl.reset(); }',
      'function doPeek() { cur.value = ctrl.peek(); }',
      ':::',
      '<Card key="c" title={dTag.value}><Button key="i5" onClick={() => doInc5()}>+5</Button><Button key="i3" onClick={() => doInc3()}>+3</Button><Button key="d4" onClick={() => doDec4()}>-4</Button><Button key="rst" onClick={() => doReset()}>reset</Button><Button key="pk" onClick={() => doPeek()}>peek</Button><Text>{dTag.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'i5' }, { key: 'i3' }],
    postSteps: [{ key: 'pk' }, { key: 'd4' }, { key: 'rst' }, { key: 'i3' }],
    expectedStateKey: 'state::block:ui-1::cur',
    expectedFinalVal: 13,
  },
  {
    id: 'P104-05',
    title: 'Multiple instances of same factory (`c1 = make(0)`, `c2 = make(50)`) remain distinct after restart',
    rawSource: [
      ':::js',
      'const pair = state("0|50");',
      'const dPair = derived(() => "p=" + pair.value);',
      'function make(n) { return (d) => { n += d; return n; }; }',
      'const c1 = make(0);',
      'const c2 = make(50);',
      'function b1() { pair.value = c1(3) + "|" + c2(0); }',
      'function b2() { pair.value = c1(0) + "|" + c2(10); }',
      ':::',
      '<Card key="c"><Button key="b1" onClick={() => b1()}>b1</Button><Button key="b2" onClick={() => b2()}>b2</Button><Text>{dPair.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'b1' }, { key: 'b2' }, { key: 'b1' }],
    postSteps: [{ key: 'b1' }, { key: 'b2' }],
    expectedStateKey: 'state::block:ui-1::pair',
    expectedFinalVal: '9|70',
  },
  {
    id: 'P104-06',
    title: 'Multiple closures sharing same plain object (`f1`, `f2`) preserve shared aliasing across Worker restart',
    rawSource: [
      ':::js',
      'const val = state(0);',
      'const histText = state("init");',
      'const dSummary = derived(() => val.value + ":" + histText.value);',
      'function bind(obj, step, tag) {',
      '  return () => {',
      '    obj.v += step;',
      '    obj.log.push(tag + obj.v);',
      '    return { v: obj.v, log: obj.log.join(",") };',
      '  };',
      '}',
      'const shared = { v: 0, log: [] };',
      'const f1 = bind(shared, 3, "A");',
      'const f2 = bind(shared, 10, "B");',
      'function call1() { const r = f1(); val.value = r.v; histText.value = r.log; }',
      'function call2() { const r = f2(); val.value = r.v; histText.value = r.log; }',
      ':::',
      '<Card key="c"><Metric key="m" label="v" value={val.value} /><Button key="c1" onClick={() => call1()}>f1</Button><Button key="c2" onClick={() => call2()}>f2</Button><Text>{dSummary.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'c1' }, { key: 'c2' }],
    postSteps: [{ key: 'c1' }, { key: 'c2' }],
    expectedStateKey: 'state::block:ui-1::histText',
    expectedFinalVal: 'A3,B13,A16,B26',
  },
  {
    id: 'P104-07',
    title: 'Multi-level nested closures (`makeOuter(2)(3)`) preserve all lexical tiers across Worker restart',
    rawSource: [
      ':::js',
      'const score = state(0);',
      'const dScore = derived(() => score.value + 1);',
      'function makeOuter(a) {',
      '  return function makeInner(b) {',
      '    return (c) => {',
      '      a += 1;',
      '      b += c;',
      '      return a * 100 + b;',
      '    };',
      '  };',
      '}',
      'const fn = makeOuter(2)(3);',
      'function step4() { score.value = fn(4); }',
      'function step5() { score.value = fn(5); }',
      'function step0() { score.value = fn(0); }',
      'function step6() { score.value = fn(6); }',
      ':::',
      '<Card key="c"><Metric key="m" label="score" value={dScore.value} /><Button key="s4" onClick={() => step4()}>4</Button><Button key="s5" onClick={() => step5()}>5</Button><Button key="s0" onClick={() => step0()}>0</Button><Button key="s6" onClick={() => step6()}>6</Button></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 's4' }, { key: 's5' }],
    postSteps: [{ key: 's0' }, { key: 's6' }],
    expectedStateKey: 'state::block:ui-1::score',
    expectedFinalVal: 618,
  },
  {
    id: 'P104-08',
    title: 'Dynamic `.map()` list events (add item -> restart Worker -> click newly rendered dynamic button & delete item)',
    rawSource: [
      ':::js',
      'const items = state([{ id: "i1", label: "One" }]);',
      'const log = state("ready");',
      'const dCount = derived(() => items.value.length);',
      'function makeSeq(n) { return () => { n += 1; return "i" + n; }; }',
      'function makeHitStore(mapObj) {',
      '  return (id) => {',
      '    const prev = mapObj[id] || 0;',
      '    mapObj[id] = prev + 1;',
      '    return id + "#" + mapObj[id];',
      '  };',
      '}',
      'const nextId = makeSeq(1);',
      'const hitItem = makeHitStore({});',
      'function addItem() {',
      '  const id = nextId();',
      '  items.value = [...items.value, { id, label: "Item-" + id }];',
      '  log.value = "added:" + id;',
      '}',
      'function removeItem(targetId) {',
      '  items.value = items.value.filter((it) => it.id !== targetId);',
      '  log.value = "removed:" + targetId;',
      '}',
      ':::',
      '<Card key="c"><Metric key="m" label="rows" value={dCount.value} /><Button key="addBtn" onClick={() => addItem()}>add</Button>{items.value.map((it) => (<Row key={it.id}><Button key={"hit-" + it.id} onClick={() => { log.value = hitItem(it.id); }}>{it.label}</Button><Button key={"del-" + it.id} onClick={() => removeItem(it.id)}>del</Button></Row>))}<Text>{log.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'addBtn' }, { key: 'hit-i2' }],
    postSteps: [{ key: 'hit-i2' }, { key: 'del-i1' }, { key: 'addBtn' }, { key: 'hit-i3' }],
    expectedStateKey: 'state::block:ui-1::log',
    expectedFinalVal: 'i3#1',
  },
  {
    id: 'P104-09',
    title: 'Undo/redo history stack inside factory closure (`past`/`future` arrays inside `makeHistory({ text: "v0" })`)',
    rawSource: [
      ':::js',
      'const view = state("v0|p0|f0");',
      'const dView = derived(() => "hist=" + view.value);',
      'function makeHistory(initObj) {',
      '  let cur = { text: initObj.text };',
      '  let past = [];',
      '  let future = [];',
      '  const fmt = () => cur.text + "|p" + past.length + "|f" + future.length;',
      '  return {',
      '    edit: (nextText) => {',
      '      past.push({ text: cur.text });',
      '      cur = { text: nextText };',
      '      future = [];',
      '      return fmt();',
      '    },',
      '    undo: () => {',
      '      if (past.length === 0) return fmt();',
      '      future.unshift({ text: cur.text });',
      '      cur = past.pop();',
      '      return fmt();',
      '    },',
      '    redo: () => {',
      '      if (future.length === 0) return fmt();',
      '      past.push({ text: cur.text });',
      '      cur = future.shift();',
      '      return fmt();',
      '    },',
      '  };',
      '}',
      'const hist = makeHistory({ text: "v0" });',
      'function e1() { view.value = hist.edit("v1"); }',
      'function e2() { view.value = hist.edit("v2"); }',
      'function e3() { view.value = hist.edit("v3"); }',
      'function doUndo() { view.value = hist.undo(); }',
      'function doRedo() { view.value = hist.redo(); }',
      ':::',
      '<Card key="c" title={dView.value}><Button key="e1" onClick={() => e1()}>v1</Button><Button key="e2" onClick={() => e2()}>v2</Button><Button key="e3" onClick={() => e3()}>v3</Button><Button key="undo" onClick={() => doUndo()}>undo</Button><Button key="redo" onClick={() => doRedo()}>redo</Button><Text>{dView.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'e1' }, { key: 'e2' }, { key: 'undo' }],
    postSteps: [{ key: 'redo' }, { key: 'undo' }, { key: 'e3' }, { key: 'redo' }, { key: 'undo' }],
    expectedStateKey: 'state::block:ui-1::view',
    expectedFinalVal: 'v1|p1|f1',
  },
  {
    id: 'P104-10',
    title: 'Committed ops -> failed throwing op (`ROLLED_BACK`) -> forced Worker restart -> subsequent healthy ops',
    rawSource: [
      ':::js',
      'const snap = state("0:s");',
      'const dSnap = derived(() => "clean=" + snap.value);',
      'function make(n, box) {',
      '  return (d, tag) => {',
      '    n += d;',
      '    box.tags.push(tag + n);',
      '    return n + ":" + box.tags.join(",");',
      '  };',
      '}',
      'const fn = make(0, { tags: ["s"] });',
      'function ok1() { snap.value = fn(3, "a"); }',
      'function ok2() { snap.value = fn(4, "b"); }',
      'function bad() { snap.value = fn(99, "DIRTY"); throw "p104_10_boom"; }',
      'function ok3() { snap.value = fn(5, "c"); }',
      ':::',
      '<Card key="c"><Button key="ok1" onClick={() => ok1()}>ok1</Button><Button key="ok2" onClick={() => ok2()}>ok2</Button><Button key="bad" onClick={() => bad()}>bad</Button><Button key="ok3" onClick={() => ok3()}>ok3</Button><Text>{dSnap.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'ok1' }, { key: 'ok2' }],
    injectFailedBeforeRestartOnB: { key: 'bad', expectErrorCode: 'IUI-RT-EXEC-004' },
    postSteps: [{ key: 'ok3' }, { key: 'ok1' }],
    expectedStateKey: 'state::block:ui-1::snap',
    expectedFinalVal: '15:s,a3,b7,c12,a15',
  },
  {
    id: 'P104-13',
    title: 'Stateful factory initializer (`let initRuns = 0` / `make(0)` mutated to `7`) NEVER resets closure state to `0` on Worker restart',
    rawSource: [
      ':::js',
      'const view = state("0@runs=1");',
      'const dView = derived(() => view.value);',
      'let initRuns = 0;',
      'function bootCounter(seed) {',
      '  initRuns += 1;',
      '  let acc = seed;',
      '  return (d) => {',
      '    acc += d;',
      '    return acc + "@runs=" + initRuns;',
      '  };',
      '}',
      'const fn = bootCounter(0);',
      'function add3() { view.value = fn(3); }',
      'function add4() { view.value = fn(4); }',
      'function peek() { view.value = fn(0); }',
      'function add5() { view.value = fn(5); }',
      ':::',
      '<Card key="c"><Button key="a3" onClick={() => add3()}>+3</Button><Button key="a4" onClick={() => add4()}>+4</Button><Button key="pk" onClick={() => peek()}>peek</Button><Button key="a5" onClick={() => add5()}>+5</Button><Text>{dView.value}</Text></Card>',
    ].join('\n'),
    prefixSteps: [{ key: 'a3' }, { key: 'a4' }],
    postSteps: [{ key: 'pk' }, { key: 'a5' }],
    expectedStateKey: 'state::block:ui-1::view',
    expectedFinalVal: '12@runs=1',
  },
  {
    id: 'P104-15',
    title: 'Stream reaches `EOF_NORMAL` (+ ready `ResourceView`) -> interact -> forced Worker restart -> continues closure mutations',
    rawSource: [
      ':::js',
      'const skuRes = resource("catalog.sku", { skuId: "sku_water_550" });',
      'const docSnap = resource("catalog.snapshot", {});',
      'const qty = state(1);',
      'const note = state("init:1");',
      'const dNote = derived(() => "eof=" + note.value);',
      'function make(n) {',
      '  return (d) => {',
      '    n += d;',
      '    return n;',
      '  };',
      '}',
      'const fn = make(1);',
      'function inc() { const v = fn(2); qty.value = v; note.value = "q:" + v; }',
      'function peek() { const v = fn(0); note.value = "pk:" + v; }',
      ':::',
      '<Card key="c" title={dNote.value}><ResourceView key="rv" resource={skuRes} /><CommerceIntentBar key="bar" proposalRef={docSnap} items={[{ skuId: "sku_water_550", quantity: qty.value }]} /><Button key="inc" onClick={() => inc()}>inc</Button><Button key="pk" onClick={() => peek()}>peek</Button><Text>{dNote.value}</Text></Card>',
    ].join('\n'),
    useCatalog: true,
    injectReadySkuResource: true,
    prefixSteps: [{ key: 'inc' }, { key: 'inc' }],
    postSteps: [{ key: 'pk' }, { key: 'inc' }],
    expectedStateKey: 'state::block:ui-1::note',
    expectedFinalVal: 'q:7',
  },
];

const P104_11_THREE_RESTARTS_SOURCE = [
  ':::js',
  'const view = state("0:init");',
  'const dView = derived(() => "r3=" + view.value);',
  'function make(n, box) {',
  '  return (d, tag) => {',
  '    n += d;',
  '    box.tags.push(tag + n);',
  '    return n + ":" + box.tags.join(",");',
  '  };',
  '}',
  'const fn = make(0, { tags: ["init"] });',
  'function pre() { view.value = fn(2, "p"); }',
  'function r1() { view.value = fn(3, "a"); }',
  'function r2() { view.value = fn(4, "b"); }',
  'function r3() { view.value = fn(5, "c"); }',
  ':::',
  '<Card key="c" title={dView.value}><Button key="pre" onClick={() => pre()}>pre</Button><Button key="r1" onClick={() => r1()}>r1</Button><Button key="r2" onClick={() => r2()}>r2</Button><Button key="r3" onClick={() => r3()}>r3</Button><Text>{dView.value}</Text></Card>',
].join('\n');

const P104_12_CONCURRENT_SESSIONS_SOURCE = [
  ':::js',
  'const total = state(0);',
  'const dTotal = derived(() => "tot=" + total.value);',
  'function make(n, box) {',
  '  return (d) => {',
  '    n += d;',
  '    box.steps += 1;',
  '    return n * 10 + box.steps;',
  '  };',
  '}',
  'const fn = make(0, { steps: 0 });',
  'function addSmall() { total.value = fn(3); }',
  'function addLarge() { total.value = fn(10); }',
  'function peek() { total.value = fn(0); }',
  ':::',
  '<Card key="c"><Metric key="m" label="total" value={total.value} /><Button key="sm" onClick={() => addSmall()}>sm</Button><Button key="lg" onClick={() => addLarge()}>lg</Button><Button key="pk" onClick={() => peek()}>pk</Button><Text>{dTotal.value}</Text></Card>',
].join('\n');

const P104_14_PHASE1_SOURCE = [
  ':::js',
  'const count1 = state(0);',
  'const dCount1 = derived(() => count1.value * 10);',
  'function make1(n) { return (d) => { n += d; return n; }; }',
  'const fn1 = make1(0);',
  'function bump1() { count1.value = fn1(3); }',
  ':::',
  '<Card key="card1"><Metric key="m1" label="c1" value={dCount1.value} /><Button key="b1Inc" onClick={() => bump1()}>+3</Button><Text>{count1.value}</Text></Card>',
  '',
  '---',
  '',
].join('\n');

const P104_14_PHASE2_SOURCE = [
  ':::js',
  'const count2 = state(100);',
  'const dCount2 = derived(() => count2.value + 5);',
  'function make2(box) { return (d) => { box.v += d; return box.v; }; }',
  'const fn2 = make2({ v: 100 });',
  'function bump2() { count2.value = fn2(10); }',
  ':::',
  '<Card key="card2"><Metric key="m2" label="c2" value={dCount2.value} /><Button key="b2Inc" onClick={() => bump2()}>+10</Button><Text>{count2.value}</Text></Card>',
].join('\n');

// ---------------------------------------------------------------------------
// Part D — 1,000-Step Seeded PRNG Rich Program (`seed = 20270302`)
// ---------------------------------------------------------------------------

export const PART_D_PRNG_SEED = 20270302;
export const PART_D_FORCED_RESTART_STEPS = Object.freeze([
  100, 225, 350, 475, 600, 725, 850, 950,
]);

export const PART_D_RICH_PROGRAM_SOURCE = [
  ':::js',
  'const docSnap = resource("catalog.snapshot", {});',
  'const numView = state(0);',
  'const boxView = state("10:1");',
  'const sharedView = state("0:init");',
  'const histView = state("h0|0|0");',
  'const rows = state([{ id: "r1", v: 1 }, { id: "r2", v: 2 }]);',
  'const rowLog = state("r0");',
  'const limit = state(100);',
  'const sliderVal = state(10);',
  'const qty = state(1);',
  '',
  'const summary = derived(() =>',
  '  numView.value + "|" + boxView.value + "|" + sharedView.value + "|" + histView.value + "|" + rowLog.value + "|L" + limit.value + "|S" + sliderVal.value + "|Q" + qty.value',
  ');',
  '',
  'function make(n) {',
  '  return (d) => {',
  '    n += d;',
  '    return n;',
  '  };',
  '}',
  'const numFn = make(0);',
  '',
  'function makeBox(box) {',
  '  return (d) => {',
  '    box.score += d;',
  '    if (box.items.length >= 10) {',
  '      box.items.shift();',
  '    }',
  '    box.items.push(box.score);',
  '    return box.score + ":" + box.items.join(",");',
  '  };',
  '}',
  'const boxFn = makeBox({ score: 10, items: [1] });',
  '',
  'function bindShared(target, tag) {',
  '  return (d) => {',
  '    target.total += d;',
  '    if (target.trail.length >= 8) {',
  '      target.trail.shift();',
  '    }',
  '    target.trail.push(tag + target.total);',
  '    return target.total + ":" + target.trail.join(",");',
  '  };',
  '}',
  'const sharedBag = { total: 0, trail: ["init"] };',
  'const fA = bindShared(sharedBag, "A");',
  'const fB = bindShared(sharedBag, "B");',
  '',
  'function makeHistory(seedObj) {',
  '  let cur = { tag: seedObj.tag };',
  '  let past = [];',
  '  let future = [];',
  '  const fmt = () => cur.tag + "|" + past.length + "|" + future.length;',
  '  return {',
  '    edit: (nextTag) => {',
  '      if (past.length >= 12) {',
  '        past.shift();',
  '      }',
  '      past.push({ tag: cur.tag });',
  '      cur = { tag: nextTag };',
  '      future = [];',
  '      return fmt();',
  '    },',
  '    undo: () => {',
  '      if (past.length === 0) return fmt();',
  '      if (future.length >= 12) {',
  '        future.pop();',
  '      }',
  '      future.unshift({ tag: cur.tag });',
  '      cur = past.pop();',
  '      return fmt();',
  '    },',
  '    redo: () => {',
  '      if (future.length === 0) return fmt();',
  '      if (past.length >= 12) {',
  '        past.shift();',
  '      }',
  '      past.push({ tag: cur.tag });',
  '      cur = future.shift();',
  '      return fmt();',
  '    },',
  '  };',
  '}',
  'const hist = makeHistory({ tag: "h0" });',
  '',
  'function makeRowAcc(seq) {',
  '  const hits = {};',
  '  return {',
  '    nextRowId: () => { seq += 1; return "r" + seq; },',
  '    bumpRow: (id, delta) => {',
  '      hits[id] = (hits[id] || 0) + delta;',
  '      return id + "=" + hits[id];',
  '    },',
  '  };',
  '}',
  'const rowCtrl = makeRowAcc(2);',
  '',
  'function opNumPlus() { numView.value = numFn(3); }',
  'function opNumMinus() { numView.value = numFn(-1); }',
  'function opBoxBump() { boxView.value = boxFn(4); }',
  'function opSharedA() { sharedView.value = fA(2); }',
  'function opSharedB() { sharedView.value = fB(5); }',
  'function opHistEdit() {',
  '  const nextVal = numFn(1);',
  '  numView.value = nextVal;',
  '  histView.value = hist.edit("h" + nextVal);',
  '}',
  'function opHistUndo() { histView.value = hist.undo(); }',
  'function opHistRedo() { histView.value = hist.redo(); }',
  'function opCycleRow() {',
  '  const id = rowCtrl.nextRowId();',
  '  const trimmed = rows.value.length >= 4 ? rows.value.slice(1) : rows.value;',
  '  rows.value = [...trimmed, { id, v: trimmed.length + 1 }];',
  '  rowLog.value = "add:" + id;',
  '}',
  'function opSlide(raw) {',
  '  const clean = Math.max(0, Math.min(40, Math.round(raw)));',
  '  sliderVal.value = clean;',
  '  limit.value = 60 + clean * 2;',
  '  qty.value = (clean % 9) + 1;',
  '}',
  '',
  'function faultThrow() {',
  '  numView.value = numFn(91);',
  '  boxView.value = boxFn(82);',
  '  sharedView.value = fA(73);',
  '  histView.value = hist.edit("DIRTY_THROW");',
  '  qty.value = 99;',
  '  throw "part_d_injected_throw";',
  '}',
  'function faultPropVal() {',
  '  numView.value = numFn(41);',
  '  boxView.value = boxFn(52);',
  '  sharedView.value = fB(63);',
  '  histView.value = hist.edit("DIRTY_PROP");',
  '  limit.value = -5;',
  '}',
  'function faultCpuHang() {',
  '  numView.value = numFn(33);',
  '  boxView.value = boxFn(44);',
  '  sharedView.value = fA(55);',
  '  qty.value = 77;',
  '  while (true) {}',
  '}',
  ':::',
  '<Card key="prng" title={summary.value}>',
  '  <Metric key="mNum" label="num" value={numView.value} />',
  '  <Slider key="sl" label="cap" min={0} max={limit.value} step={1} value={sliderVal.value} onChange={(v) => opSlide(v)} />',
  '  <CommerceIntentBar key="bar" proposalRef={docSnap} items={[{ skuId: "sku_milk_250x6", quantity: qty.value }]} />',
  '  <Row key="ops">',
  '    <Button key="opNumPlus" onClick={() => opNumPlus()}>+3</Button>',
  '    <Button key="opNumMinus" onClick={() => opNumMinus()}>-1</Button>',
  '    <Button key="opBoxBump" onClick={() => opBoxBump()}>box</Button>',
  '    <Button key="opSharedA" onClick={() => opSharedA()}>fA</Button>',
  '    <Button key="opSharedB" onClick={() => opSharedB()}>fB</Button>',
  '    <Button key="opHistEdit" onClick={() => opHistEdit()}>edit</Button>',
  '    <Button key="opHistUndo" onClick={() => opHistUndo()}>undo</Button>',
  '    <Button key="opHistRedo" onClick={() => opHistRedo()}>redo</Button>',
  '    <Button key="opCycleRow" onClick={() => opCycleRow()}>row+</Button>',
  '    <Button key="faultThrow" onClick={() => faultThrow()}>fThrow</Button>',
  '    <Button key="faultPropVal" onClick={() => faultPropVal()}>fProp</Button>',
  '    <Button key="faultCpuHang" onClick={() => faultCpuHang()}>fHang</Button>',
  '  </Row>',
  '  {rows.value.map((r, idx) => (',
  '    <Row key={r.id}>',
  '      <Button key={"row-hit-" + r.id} onClick={() => { rowLog.value = rowCtrl.bumpRow(r.id, r.v + idx); }}>{r.id}</Button>',
  '    </Row>',
  '  ))}',
  '  <Text key="sum">{summary.value}</Text>',
  '</Card>',
].join('\n');

// ---------------------------------------------------------------------------
// Compiler Source Validation Gate (0 diagnostics across all 50+ inline IUI programs)
// ---------------------------------------------------------------------------

export function validateAllR2InlineIuiPrograms() {
  const entries = [
    { id: 'PART-A-P103-V1-NUMERIC', rawSource: EXTERNAL_REVIEW_P1_03_NUMERIC_SAMPLE },
    { id: 'PART-A-P103-V2-BOX', rawSource: EXTERNAL_REVIEW_P1_03_BOX_SAMPLE },
    { id: 'PART-A-P104-RESTART', rawSource: EXTERNAL_REVIEW_P1_04_SAMPLE },
    ...P103_STANDARD_CASES.map((c) => ({ id: c.id, rawSource: c.rawSource })),
    ...P103_28_PURE_BARRIER_VARIANTS.map((v) => ({
      id: `P103-28-${v.subId}`,
      rawSource: v.rawSource,
    })),
    { id: 'P103-30', rawSource: P103_30_PARALLEL_SESSION_SOURCE },
    ...P104_CHROMIUM_CASES.map((c) => ({ id: c.id, rawSource: c.rawSource })),
    { id: 'P104-11', rawSource: P104_11_THREE_RESTARTS_SOURCE },
    { id: 'P104-12', rawSource: P104_12_CONCURRENT_SESSIONS_SOURCE },
    { id: 'PART-D-1000-STEP-PRNG', rawSource: PART_D_RICH_PROGRAM_SOURCE },
  ];

  const failures = [];
  for (const item of entries) {
    try {
      compileEnvelopes(item.rawSource, {
        sessionId: `validate_${item.id}`,
        messageId: `msg_validate_${item.id}`,
      });
    } catch (err) {
      failures.push({ id: item.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  try {
    const twoPhase = compileTwoPhaseStreamingEnvelopes(
      P104_14_PHASE1_SOURCE,
      P104_14_PHASE2_SOURCE,
      {
        sessionId: 'validate_P104-14',
        messageId: 'msg_validate_P104-14',
      },
    );
    assert.ok(twoPhase.phase1Envelopes.length > 0);
    assert.ok(twoPhase.phase2Envelopes.length > 0);
  } catch (err) {
    failures.push({ id: 'P104-14', error: err instanceof Error ? err.message : String(err) });
  }

  assert.equal(
    failures.length,
    0,
    `Inline IUI program compilation failures (${failures.length}):\n${JSON.stringify(failures, null, 2)}`,
  );

  return {
    validatedCount: entries.length + 1,
    zeroDiagnostics: true,
    programIds: [...entries.map((e) => e.id), 'P104-14'],
  };
}

// ---------------------------------------------------------------------------
// Part A (Node + Node OS Worker Execution)
// ---------------------------------------------------------------------------

async function runPartANode() {
  const variant1Node = await runPathAVsPathB({
    id: 'PART-A-NODE-P103-V1',
    title: 'Exact External Review P1-03 Variant 1 (`make(0)` numeric parameter `n`, Node + QuickJS-NG WASM)',
    rawSource: EXTERNAL_REVIEW_P1_03_NUMERIC_SAMPLE,
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
    maxRollbackMs: 15,
    assertExtra: ({ failB, postA, postB }) => {
      assert.equal(failB.latestOut.committedStateSnapshot['state::block:ui-1::count'], 0);
      assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::count'], 1);
      assert.equal(postB.latestOut.committedStateSnapshot['state::block:ui-1::count'], 1);
    },
  });

  const variant2Node = await runPathAVsPathB({
    id: 'PART-A-NODE-P103-V2',
    title: 'Exact External Review P1-03 Variant 2 (`make({ n: 0 })` object parameter `box`, Node + QuickJS-NG WASM)',
    rawSource: EXTERNAL_REVIEW_P1_03_BOX_SAMPLE,
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
    maxRollbackMs: 15,
    assertExtra: ({ failB, postA, postB }) => {
      assert.equal(failB.latestOut.committedStateSnapshot['state::block:ui-1::count'], 0);
      assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::count'], 1);
      assert.equal(postB.latestOut.committedStateSnapshot['state::block:ui-1::count'], 1);
    },
  });

  // P1-04 Exact 8-Step Worker Restart Sequence on real Node OS Worker + QuickJS-NG WASM
  const host = new BrowserRuntimeHost({
    quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 260 },
    transportFactory: () => new NodeOsWorkerTransport(),
  });
  let p104Node;
  try {
    const init = await applyCompiledSession(
      host,
      { sessionId: 'p104_node_8step', messageId: 'msg_p104_node_8step' },
      EXTERNAL_REVIEW_P1_04_SAMPLE,
    );
    const incEv = findEventId(init.output, 'inc').eventId;
    const goodEv = findEventId(init.output, 'good').eventId;

    const step3 = await host.dispatchEvent({
      sessionId: 'p104_node_8step',
      eventId: incEv,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(step3.status, 'COMMITTED');
    assert.equal(step3.output.committedStateSnapshot['state::block:ui-1::count'], 1);

    const step4 = await host.dispatchEvent({
      sessionId: 'p104_node_8step',
      eventId: goodEv,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(step4.status, 'COMMITTED');
    assert.equal(step4.output.committedStateSnapshot['state::block:ui-1::count'], 2);

    const step5 = await host.simulateWedgedWorkerAndRecover(1000);
    assert.ok(step5.restoredSessionIds.includes('p104_node_8step'));
    assert.equal(step5.failureReason ?? null, null);

    const step6 = await host.dispatchEvent({
      sessionId: 'p104_node_8step',
      eventId: goodEv,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(step6.status, 'COMMITTED');
    assert.equal(
      (step6.diagnostics || []).some((d) => String(d.message || '').includes('not a function')),
      false,
    );
    assert.equal(step6.output.committedStateSnapshot['state::block:ui-1::count'], 2);

    const step7 = await host.dispatchEvent({
      sessionId: 'p104_node_8step',
      eventId: incEv,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(step7.status, 'COMMITTED');
    assert.equal(step7.output.committedStateSnapshot['state::block:ui-1::count'], 2);

    const step8 = await host.dispatchEvent({
      sessionId: 'p104_node_8step',
      eventId: goodEv,
      deliveryMode: 'discrete_barrier',
    });
    assert.equal(step8.status, 'COMMITTED');
    assert.equal(step8.output.committedStateSnapshot['state::block:ui-1::count'], 3);

    await host.disposeSession('p104_node_8step');
    p104Node = {
      id: 'PART-A-NODE-P104-8STEP',
      environment: 'Node OS Worker + QuickJS-NG 0.12.1 WASM',
      passed: true,
      step3_inc: { status: step3.status, count: 1 },
      step4_show: { status: step4.status, count: 2 },
      step5_recovery: {
        workerDisasterRecoveryMs: step5.workerDisasterRecoveryMs,
        restoredSessionIds: step5.restoredSessionIds,
        stageBreakdownMs: step5.stageBreakdownMs ?? null,
        restoredCounts: step5.restoredCounts ?? null,
        failureReason: step5.failureReason ?? null,
      },
      step6_showAfterRestart: { status: step6.status, count: 2 },
      step7_incAfterRestart: { status: step7.status, count: 2 },
      step8_showFinal: { status: step8.status, count: 3 },
    };
  } finally {
    host.dispose();
  }

  return {
    p103Variant1Node: variant1Node,
    p103Variant2Node: variant2Node,
    p104NodeOsWorker: p104Node,
  };
}

// ---------------------------------------------------------------------------
// Part B — Execute All 30 Captured-Binding Behavioral Tests (`P103-01`..`P103-30`)
// ---------------------------------------------------------------------------

async function runPartBAll30P103Tests() {
  const resultsById = new Map();

  for (const spec of P103_STANDARD_CASES) {
    const res = await runPathAVsPathB({
      id: spec.id,
      title: spec.title,
      rawSource: spec.rawSource,
      catalogItems: spec.catalogItems ?? [],
      quotas: spec.quotas ?? { cpuTimeSliceMs: 150, hostWatchdogTimeoutMs: 600 },
      prefixSteps: spec.prefixSteps,
      failedSteps: spec.failedSteps,
      healthySteps: spec.healthySteps,
      assertExtra: ({ postA, postB }) => {
        assert.deepStrictEqual(
          postA.latestOut.committedStateSnapshot[spec.expectedStateKey],
          spec.expectedFinalVal,
          `${spec.id}: unexpected Path A final state for ${spec.expectedStateKey}`,
        );
        assert.deepStrictEqual(
          postB.latestOut.committedStateSnapshot[spec.expectedStateKey],
          spec.expectedFinalVal,
          `${spec.id}: unexpected Path B final state for ${spec.expectedStateKey}`,
        );
      },
    });
    resultsById.set(spec.id, res);
  }

  // P103-28: Pure evaluation contexts (`PURE_DERIVED`, `PURE_RENDER`, `PURE_PROP`) attempting persistent closure parameter mutation
  {
    const subResults = [];
    for (const variant of P103_28_PURE_BARRIER_VARIANTS) {
      const host = new BrowserRuntimeHost({
        transportFactory: () => new InProcessQuickJsWorkerTransport(),
      });
      try {
        const sid = `P103-28_${variant.subId}`;
        const init = await applyCompiledSession(
          host,
          { sessionId: sid, messageId: `msg_${sid}` },
          variant.rawSource,
        );
        const sawBarrier = (init.allDiagnostics || []).some(
          (d) => d.errorCode === 'IUI-RT-BARRIER-006',
        );
        assert.ok(
          sawBarrier,
          `P103-28 (${variant.subId}): expected IUI-RT-BARRIER-006, got ${JSON.stringify(init.allDiagnostics)}`,
        );

        const steps = await runEventSteps(host, sid, init.output, [
          { key: 'show', expectStatus: 'COMMITTED' },
          { key: 'inc5', expectStatus: 'COMMITTED' },
        ]);
        assert.equal(
          steps.snapshots[0].committedStateSnapshot['state::block:ui-1::count'],
          100,
          `P103-28 (${variant.subId}): expected fn(0) to remain 0 (count=100)`,
        );
        assert.equal(
          steps.snapshots[1].committedStateSnapshot['state::block:ui-1::count'],
          5,
          `P103-28 (${variant.subId}): expected fn(5) to become 5`,
        );
        await host.disposeSession(sid);
        subResults.push({
          context: variant.subId,
          barrierErrorCode: 'IUI-RT-BARRIER-006',
          countAfterShow: 100,
          countAfterInc5: 5,
        });
      } finally {
        host.dispose();
      }
    }
    resultsById.set('P103-28', {
      id: 'P103-28',
      title:
        'Pure evaluation contexts (`PURE_DERIVED`, `PURE_RENDER`, `PURE_PROP`) attempting persistent closure parameter mutation rejected with `IUI-RT-BARRIER-006`',
      passed: true,
      pureContextsVerified: subResults,
    });
  }

  // P103-30: Multi-instance parallel sessions (`sess_1`, `sess_2`) with identical program & variable names interleaving commits and rollbacks
  {
    const hostShared = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    const hostCtrl1 = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    const hostCtrl2 = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      const initS1 = await applyCompiledSession(
        hostShared,
        { sessionId: 'sess_1', messageId: 'msg_sess_1' },
        P103_30_PARALLEL_SESSION_SOURCE,
      );
      const initS2 = await applyCompiledSession(
        hostShared,
        { sessionId: 'sess_2', messageId: 'msg_sess_2' },
        P103_30_PARALLEL_SESSION_SOURCE,
      );
      const initC1 = await applyCompiledSession(
        hostCtrl1,
        { sessionId: 'ctrl_1', messageId: 'msg_ctrl_1' },
        P103_30_PARALLEL_SESSION_SOURCE,
      );
      const initC2 = await applyCompiledSession(
        hostCtrl2,
        { sessionId: 'ctrl_2', messageId: 'msg_ctrl_2' },
        P103_30_PARALLEL_SESSION_SOURCE,
      );

      // Interleave commits and rollbacks across sess_1 and sess_2 on the shared host
      const s1Step1 = await runEventSteps(hostShared, 'sess_1', initS1.output, [
        { key: 'a10', expectStatus: 'COMMITTED' },
      ]);
      const s2Step1 = await runEventSteps(hostShared, 'sess_2', initS2.output, [
        { key: 'a3', expectStatus: 'COMMITTED' },
      ]);
      const s1Fail = await runEventSteps(hostShared, 'sess_1', s1Step1.latestOut, [
        { key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' },
      ]);
      const s2Step2 = await runEventSteps(hostShared, 'sess_2', s2Step1.latestOut, [
        { key: 'a4', expectStatus: 'COMMITTED' },
      ]);
      const s2Fail = await runEventSteps(hostShared, 'sess_2', s2Step2.latestOut, [
        { key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' },
      ]);
      const s1Step2 = await runEventSteps(hostShared, 'sess_1', s1Fail.latestOut, [
        { key: 'a5', expectStatus: 'COMMITTED' },
      ]);
      const s2Step3 = await runEventSteps(hostShared, 'sess_2', s2Fail.latestOut, [
        { key: 'a3', expectStatus: 'COMMITTED' },
      ]);

      // Clean isolated reference runs
      const ctrl1Run = await runEventSteps(hostCtrl1, 'ctrl_1', initC1.output, [
        { key: 'a10', expectStatus: 'COMMITTED' },
        { key: 'a5', expectStatus: 'COMMITTED' },
      ]);
      const ctrl2Run = await runEventSteps(hostCtrl2, 'ctrl_2', initC2.output, [
        { key: 'a3', expectStatus: 'COMMITTED' },
        { key: 'a4', expectStatus: 'COMMITTED' },
        { key: 'a3', expectStatus: 'COMMITTED' },
      ]);

      assert.deepStrictEqual(
        extractObservableSnapshot(s1Step2.latestOut),
        extractObservableSnapshot(ctrl1Run.latestOut),
        'P103-30: sess_1 diverged from isolated ctrl_1',
      );
      assert.deepStrictEqual(
        extractObservableSnapshot(s2Step3.latestOut),
        extractObservableSnapshot(ctrl2Run.latestOut),
        'P103-30: sess_2 diverged from isolated ctrl_2',
      );
      assert.equal(s1Step2.latestOut.committedStateSnapshot['state::block:ui-1::count'], 152);
      assert.equal(s2Step3.latestOut.committedStateSnapshot['state::block:ui-1::count'], 103);

      await hostShared.disposeSession('sess_1');
      await hostShared.disposeSession('sess_2');
      await hostCtrl1.disposeSession('ctrl_1');
      await hostCtrl2.disposeSession('ctrl_2');

      resultsById.set('P103-30', {
        id: 'P103-30',
        title:
          'Multi-instance parallel sessions (`sess_1`, `sess_2`) with identical program & variable names interleave commits & rollbacks with zero cross-session closure bleed',
        passed: true,
        deepEqualPathAVsPathB: true,
        sess1FinalCount: 152,
        sess2FinalCount: 103,
      });
    } finally {
      hostShared.dispose();
      hostCtrl1.dispose();
      hostCtrl2.dispose();
    }
  }

  const ordered = [];
  for (let i = 1; i <= 30; i += 1) {
    const id = `P103-${String(i).padStart(2, '0')}`;
    const entry = resultsById.get(id);
    assert.ok(entry?.passed, `Missing or failed Part B test ${id}`);
    ordered.push(entry);
  }
  assert.equal(ordered.length, 30);
  return ordered;
}

// ---------------------------------------------------------------------------
// Part A (Chromium) + Part C (15 Real Chromium Dedicated Web Worker Differential Tests)
// ---------------------------------------------------------------------------

async function runChromiumPartAAndPartC() {
  // Pre-compile two-phase streaming envelopes for P104-14 via real Phase 02 createCompilerSession
  const p10414TwoPhase = compileTwoPhaseStreamingEnvelopes(
    P104_14_PHASE1_SOURCE,
    P104_14_PHASE2_SOURCE,
    {
      sessionId: 'P104-14_stream',
      messageId: 'msg_P104-14_stream',
      conversationId: 'conv_P104-14_stream',
      tenantId: 'tenant_r2_chr',
    },
  );

  const server = await startThinBrowserHostServer(0);
  let browser = null;
  try {
    browser = await chromium.launch(resolveChromiumLaunchOptions(chromium));
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto(`${server.baseUrl}/harness/index.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#iui-engine-badge[data-ready="true"]', { timeout: 15000 });

    const runChromiumP103Variant = async (rawSource, prefix, title) => {
      await page.evaluate(
        ({ sid, mid, src }) =>
          window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
            sessionId: sid,
            messageId: mid,
            rawSource: src,
            chunkSize: 40,
          }),
        { sid: `${prefix}_ctrl`, mid: `msg_${prefix}_ctrl`, src: rawSource },
      );
      await page.locator('[data-key="good"]').click();
      await page.evaluate(() => window.__iuiBrowserHarness.waitForIdle());
      const ctrlOut = await page.evaluate(() => window.__iuiBrowserHarness.getLastOutput());
      const ctrlSnap = extractObservableSnapshot(ctrlOut);
      await page.evaluate(
        (sid) => window.__iuiBrowserHarness.disposeSession(sid),
        `${prefix}_ctrl`,
      );

      await page.evaluate(
        ({ sid, mid, src }) =>
          window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
            sessionId: sid,
            messageId: mid,
            rawSource: src,
            chunkSize: 40,
          }),
        { sid: `${prefix}_exp`, mid: `msg_${prefix}_exp`, src: rawSource },
      );
      await page.locator('[data-key="bad"]').click();
      await page.evaluate(() => window.__iuiBrowserHarness.waitForIdle());
      const badRec = await page.evaluate(() => window.__iuiBrowserHarness.getLastReceipt());
      const countAfterBad = badRec.output?.committedStateSnapshot['state::block:ui-1::count'];

      await page.locator('[data-key="good"]').click();
      await page.evaluate(() => window.__iuiBrowserHarness.waitForIdle());
      const expOut = await page.evaluate(() => window.__iuiBrowserHarness.getLastOutput());
      const expSnap = extractObservableSnapshot(expOut);
      await page.evaluate((sid) => window.__iuiBrowserHarness.disposeSession(sid), `${prefix}_exp`);

      assert.equal(badRec.status, 'ROLLED_BACK');
      assert.ok(
        badRec.rollbackRecoveryMs !== null && badRec.rollbackRecoveryMs < 15,
        `${prefix}: expected rollback < 15ms in Chromium, got ${badRec.rollbackRecoveryMs}ms`,
      );
      assert.equal(countAfterBad, 0);
      assert.equal(ctrlSnap.committedStateSnapshot['state::block:ui-1::count'], 1);
      assert.equal(expSnap.committedStateSnapshot['state::block:ui-1::count'], 1);
      assert.deepStrictEqual(expSnap, ctrlSnap);

      return {
        id: prefix,
        title,
        passed: true,
        browserVersion: `Chromium ${browser.version()}`,
        controlGoodCount: 1,
        experimentBadStatus: badRec.status,
        experimentBadRollbackMs: badRec.rollbackRecoveryMs,
        experimentCountAfterBad: countAfterBad,
        experimentGoodCount: 1,
        deepEqualControlVsExperiment: true,
      };
    };

    const p103Variant1Chromium = await runChromiumP103Variant(
      EXTERNAL_REVIEW_P1_03_NUMERIC_SAMPLE,
      'PART-A-CHROMIUM-P103-V1',
      'Exact External Review P1-03 Variant 1 (`make(0)` numeric parameter `n`, Chromium + Dedicated Web Worker + QuickJS-NG WASM)',
    );
    const p103Variant2Chromium = await runChromiumP103Variant(
      EXTERNAL_REVIEW_P1_03_BOX_SAMPLE,
      'PART-A-CHROMIUM-P103-V2',
      'Exact External Review P1-03 Variant 2 (`make({ n: 0 })` object parameter `box`, Chromium + Dedicated Web Worker + QuickJS-NG WASM)',
    );

    // Part A P1-04 Exact 8-Step Worker Restart Sequence inside Real Chromium Dedicated Web Worker
    const p104Chromium = await page.evaluate(async (p104Source) => {
      const { BrowserRuntimeHost } = await import('/dist/browser/browserRuntimeHost.js');
      const collect = (nodes, out = []) => {
        for (const n of nodes || []) {
          out.push(n);
          if (Array.isArray(n.children) && n.children.length > 0) collect(n.children, out);
        }
        return out;
      };
      const host = new BrowserRuntimeHost({
        workerScriptUrl: '/dist/browser/runtime.worker.js',
        wasmUrl: '/dist/browser/emscripten-module.wasm',
        quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 260 },
      });
      try {
        await host.ensureReady();
        const compileResp = await fetch('/api/compile-envelopes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'chr_p104_8step',
            messageId: 'msg_chr_p104_8step',
            conversationId: 'conv_chr_p104_8step',
            tenantId: 'tenant_r2_chr',
            rawSource: p104Source,
            chunkSize: 40,
          }),
        });
        const { envelopes } = await compileResp.json();
        await host.createSession({
          sessionId: 'chr_p104_8step',
          messageId: 'msg_chr_p104_8step',
          conversationId: 'conv_chr_p104_8step',
          tenantId: 'tenant_r2_chr',
        });
        let out0 = null;
        for (const env of envelopes) out0 = await host.applyPatchEnvelope('chr_p104_8step', env);
        const allNodes = collect(out0.evaluatedNodes);
        const incEvId = allNodes.find((n) => n.localKey === 'inc').events.onClick.eventId;
        const goodEvId = allNodes.find((n) => n.localKey === 'good').events.onClick.eventId;

        const s3 = await host.dispatchEvent({
          sessionId: 'chr_p104_8step',
          eventId: incEvId,
          deliveryMode: 'discrete_barrier',
        });
        const s4 = await host.dispatchEvent({
          sessionId: 'chr_p104_8step',
          eventId: goodEvId,
          deliveryMode: 'discrete_barrier',
        });
        const s5 = await host.simulateWedgedWorkerAndRecover(1000);
        const s6 = await host.dispatchEvent({
          sessionId: 'chr_p104_8step',
          eventId: goodEvId,
          deliveryMode: 'discrete_barrier',
        });
        const s7 = await host.dispatchEvent({
          sessionId: 'chr_p104_8step',
          eventId: incEvId,
          deliveryMode: 'discrete_barrier',
        });
        const s8 = await host.dispatchEvent({
          sessionId: 'chr_p104_8step',
          eventId: goodEvId,
          deliveryMode: 'discrete_barrier',
        });
        await host.disposeSession('chr_p104_8step');
        return {
          s3: {
            status: s3.status,
            count: s3.output?.committedStateSnapshot['state::block:ui-1::count'],
          },
          s4: {
            status: s4.status,
            count: s4.output?.committedStateSnapshot['state::block:ui-1::count'],
          },
          s5: {
            workerDisasterRecoveryMs: s5.workerDisasterRecoveryMs,
            restoredSessionIds: s5.restoredSessionIds,
            stageBreakdownMs: s5.stageBreakdownMs ?? null,
            restoredCounts: s5.restoredCounts ?? null,
            failureReason: s5.failureReason ?? null,
          },
          s6: {
            status: s6.status,
            diagnostics: s6.diagnostics || [],
            count: s6.output?.committedStateSnapshot['state::block:ui-1::count'],
          },
          s7: {
            status: s7.status,
            count: s7.output?.committedStateSnapshot['state::block:ui-1::count'],
          },
          s8: {
            status: s8.status,
            count: s8.output?.committedStateSnapshot['state::block:ui-1::count'],
          },
        };
      } finally {
        host.dispose();
      }
    }, EXTERNAL_REVIEW_P1_04_SAMPLE);

    assert.equal(p104Chromium.s3.status, 'COMMITTED');
    assert.equal(p104Chromium.s3.count, 1);
    assert.equal(p104Chromium.s4.status, 'COMMITTED');
    assert.equal(p104Chromium.s4.count, 2);
    assert.ok(p104Chromium.s5.restoredSessionIds.includes('chr_p104_8step'));
    assert.equal(p104Chromium.s5.failureReason, null);
    assert.equal(p104Chromium.s6.status, 'COMMITTED');
    assert.equal(
      p104Chromium.s6.diagnostics.some((d) => String(d.message || '').includes('not a function')),
      false,
    );
    assert.equal(p104Chromium.s6.count, 2);
    assert.equal(p104Chromium.s7.status, 'COMMITTED');
    assert.equal(p104Chromium.s7.count, 2);
    assert.equal(p104Chromium.s8.status, 'COMMITTED');
    assert.equal(p104Chromium.s8.count, 3);

    // Part C: All 15 Real Chromium Dedicated Web Worker Differential Recovery Tests (`P104-01`..`P104-15`)
    const partCPayload = await page.evaluate(
      async ({ standardCases, catalog, s11Source, s12Source, s14TwoPhase }) => {
        const { BrowserRuntimeHost } = await import('/dist/browser/browserRuntimeHost.js');

        const clone = (v) => JSON.parse(JSON.stringify(v));
        const collect = (nodes, out = []) => {
          for (const n of nodes || []) {
            out.push(n);
            if (Array.isArray(n.children) && n.children.length > 0) collect(n.children, out);
          }
          return out;
        };
        const findEv = (out, key, evName = 'onClick') => {
          const node = collect(out?.evaluatedNodes).find((n) => n.localKey === key);
          if (!node || !node.events?.[evName]?.eventId) {
            throw new Error(`Missing event ${evName} on key=${key}`);
          }
          return node.events[evName];
        };
        const normNodes = (nodes) =>
          (nodes || []).map((n) => {
            const events = {};
            for (const [k, v] of Object.entries(n.events || {})) {
              events[k] = {
                eventName: v.eventName,
                deliveryMode: v.deliveryMode,
                ready: v.ready,
                origin: v.origin,
              };
            }
            return {
              nodeKind: n.nodeKind,
              componentType: n.componentType,
              localKey: n.localKey,
              textContent: n.textContent,
              props: clone(n.props ?? {}),
              events,
              syntheticAutoClosed: n.syntheticAutoClosed,
              completionStatus: n.completionStatus,
              isolatedErrorCode: n.isolatedDiagnostic?.errorCode ?? null,
              children: normNodes(n.children),
            };
          });
        const normDrafts = (intents) =>
          (intents || []).map((d) => ({
            nodeId: d.nodeId,
            authoritativeWriteAllowed: d.authoritativeWriteAllowed,
            requiresUserConfirmation: d.requiresUserConfirmation,
            proposalResourceId: d.proposalResourceId,
            items: (d.items || []).map((it) => ({ skuId: it.skuId, quantity: it.quantity })),
          }));
        const snapOf = (out) => ({
          committedStateSnapshot: clone(out?.committedStateSnapshot ?? {}),
          derivedSnapshot: clone(out?.derivedSnapshot ?? {}),
          evaluatedNodes: normNodes(out?.evaluatedNodes ?? []),
          draftIntents: normDrafts(out?.draftIntents ?? []),
        });
        const formatRec = (rec, firstOpReceipt) => ({
          workerDisasterRecoveryMs: rec.workerDisasterRecoveryMs,
          restoredSessionIds: rec.restoredSessionIds,
          stageBreakdownMs: rec.stageBreakdownMs ?? null,
          restoredCounts: rec.restoredCounts ?? null,
          failureReason: rec.failureReason ?? null,
          firstPostRecoveryOpResult: firstOpReceipt
            ? {
                status: firstOpReceipt.status,
                committedStateSnapshot: clone(firstOpReceipt.output?.committedStateSnapshot ?? {}),
                derivedSnapshot: clone(firstOpReceipt.output?.derivedSnapshot ?? {}),
              }
            : null,
        });

        const createWorkerHost = (draftSink) =>
          new BrowserRuntimeHost({
            workerScriptUrl: '/dist/browser/runtime.worker.js',
            wasmUrl: '/dist/browser/emscripten-module.wasm',
            quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 260 },
            hostCallbacks: {
              onCommerceDraftIntentCommitted: (intents) => {
                draftSink.push(normDrafts(intents));
              },
            },
          });

        const compileViaServer = async (sid, mid, rawSource) => {
          const resp = await fetch('/api/compile-envelopes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId: sid,
              messageId: mid,
              conversationId: `conv_${sid}`,
              tenantId: 'tenant_r2_chr',
              rawSource,
              chunkSize: 44,
            }),
          });
          return resp.json();
        };

        const outMap = {};

        for (const c of standardCases) {
          const draftsA = [];
          const draftsB = [];
          const hostA = createWorkerHost(draftsA);
          const hostB = createWorkerHost(draftsB);
          try {
            await Promise.all([hostA.ensureReady(), hostB.ensureReady()]);
            const sid = `${c.id}_sess`;
            const mid = `msg_${c.id}`;
            const { envelopes } = await compileViaServer(sid, mid, c.rawSource);
            const cat = c.useCatalog ? catalog : [];
            await hostA.createSession({
              sessionId: sid,
              messageId: mid,
              conversationId: `conv_${sid}`,
              tenantId: 'tenant_r2_chr',
              catalogItems: cat,
            });
            await hostB.createSession({
              sessionId: sid,
              messageId: mid,
              conversationId: `conv_${sid}`,
              tenantId: 'tenant_r2_chr',
              catalogItems: cat,
            });

            let outA = null;
            let outB = null;
            const prefetches = [];
            for (const env of envelopes) {
              outA = await hostA.applyPatchEnvelope(sid, env);
              outB = await hostB.applyPatchEnvelope(sid, env);
              if (outA?.prefetchRequests?.length) prefetches.push(...outA.prefetchRequests);
            }

            if (c.injectReadySkuResource) {
              const skuReq = prefetches.find((p) => p.kind === 'catalog.sku');
              if (!skuReq) throw new Error(`${c.id}: missing catalog.sku prefetchRequest`);
              const resPayload = {
                sessionId: sid,
                messageId: mid,
                resourceId: skuReq.resourceId,
                resourceVersion: 1,
                status: 'ready',
                data: {
                  skuId: 'sku_water_550',
                  title: '农夫山泉天然水 550ml',
                  priceYuan: 2.0,
                  stock: 88,
                },
              };
              const injA = await hostA.injectResourceResponse(resPayload);
              const injB = await hostB.injectResourceResponse(resPayload);
              outA = injA.output ?? outA;
              outB = injB.output ?? outB;
            }

            for (const step of c.prefixSteps) {
              const evA = findEv(outA, step.key, step.eventName);
              const evB = findEv(outB, step.key, step.eventName);
              const rA = await hostA.dispatchEvent({
                sessionId: sid,
                eventId: evA.eventId,
                deliveryMode: evA.deliveryMode,
              });
              const rB = await hostB.dispatchEvent({
                sessionId: sid,
                eventId: evB.eventId,
                deliveryMode: evB.deliveryMode,
              });
              if (rA.status !== 'COMMITTED' || rB.status !== 'COMMITTED') {
                throw new Error(`${c.id}: prefix step ${step.key} failed`);
              }
              outA = rA.output;
              outB = rB.output;
            }

            let failedBeforeRestartReceipt = null;
            if (c.injectFailedBeforeRestartOnB) {
              const fEv = findEv(outB, c.injectFailedBeforeRestartOnB.key);
              const fRec = await hostB.dispatchEvent({
                sessionId: sid,
                eventId: fEv.eventId,
                deliveryMode: fEv.deliveryMode,
              });
              failedBeforeRestartReceipt = {
                status: fRec.status,
                errorCodes: (fRec.diagnostics || []).map((d) => d.errorCode),
                rollbackRecoveryMs: fRec.rollbackRecoveryMs,
              };
              if (fRec.output) outB = fRec.output;
            }

            const draftsBeforeRestartB = draftsB.length;
            const rec = await hostB.simulateWedgedWorkerAndRecover(1000);
            const draftsImmediatelyAfterRestartB = draftsB.length;

            const postSnapsA = [];
            const postSnapsB = [];
            let firstPostReceiptB = null;
            for (const step of c.postSteps) {
              const evA = findEv(outA, step.key, step.eventName);
              const evB = findEv(outB, step.key, step.eventName);
              const rA = await hostA.dispatchEvent({
                sessionId: sid,
                eventId: evA.eventId,
                deliveryMode: evA.deliveryMode,
              });
              const rB = await hostB.dispatchEvent({
                sessionId: sid,
                eventId: evB.eventId,
                deliveryMode: evB.deliveryMode,
              });
              if (!firstPostReceiptB) firstPostReceiptB = rB;
              if (rA.status !== 'COMMITTED' || rB.status !== 'COMMITTED') {
                throw new Error(
                  `${c.id}: post-recovery step ${step.key} failed (A=${rA.status}, B=${rB.status}: ${JSON.stringify(rB.diagnostics)})`,
                );
              }
              outA = rA.output;
              outB = rB.output;
              postSnapsA.push(snapOf(outA));
              postSnapsB.push(snapOf(outB));
            }

            await hostA.disposeSession(sid);
            await hostB.disposeSession(sid);

            outMap[c.id] = {
              id: c.id,
              title: c.title,
              streamTerminationB: outB.streamTermination,
              failedBeforeRestartReceipt,
              draftCountBeforeRestartB: draftsBeforeRestartB,
              draftCountImmediatelyAfterRestartB: draftsImmediatelyAfterRestartB,
              draftsA,
              draftsB,
              postSnapsA,
              postSnapsB,
              expectedStateKey: c.expectedStateKey,
              expectedFinalVal: c.expectedFinalVal,
              recovery: formatRec(rec, firstPostReceiptB),
            };
          } finally {
            hostA.dispose();
            hostB.dispose();
          }
        }

        // P104-11: Three consecutive forced Worker restarts (`restart #1 -> interact -> restart #2 -> interact -> restart #3 -> interact`)
        {
          const draftsA = [];
          const draftsB = [];
          const hostA = createWorkerHost(draftsA);
          const hostB = createWorkerHost(draftsB);
          try {
            await Promise.all([hostA.ensureReady(), hostB.ensureReady()]);
            const sid = 'P104-11_sess';
            const mid = 'msg_P104-11';
            const { envelopes } = await compileViaServer(sid, mid, s11Source);
            await hostA.createSession({
              sessionId: sid,
              messageId: mid,
              conversationId: `conv_${sid}`,
              tenantId: 'tenant_r2_chr',
            });
            await hostB.createSession({
              sessionId: sid,
              messageId: mid,
              conversationId: `conv_${sid}`,
              tenantId: 'tenant_r2_chr',
            });
            let outA = null;
            let outB = null;
            for (const env of envelopes) {
              outA = await hostA.applyPatchEnvelope(sid, env);
              outB = await hostB.applyPatchEnvelope(sid, env);
            }
            const preA = await hostA.dispatchEvent({
              sessionId: sid,
              eventId: findEv(outA, 'pre').eventId,
              deliveryMode: 'discrete_barrier',
            });
            const preB = await hostB.dispatchEvent({
              sessionId: sid,
              eventId: findEv(outB, 'pre').eventId,
              deliveryMode: 'discrete_barrier',
            });
            outA = preA.output;
            outB = preB.output;

            const recoveries = [];
            const postSnapsA = [];
            const postSnapsB = [];
            for (const key of ['r1', 'r2', 'r3']) {
              const rec = await hostB.simulateWedgedWorkerAndRecover(1000);
              const rA = await hostA.dispatchEvent({
                sessionId: sid,
                eventId: findEv(outA, key).eventId,
                deliveryMode: 'discrete_barrier',
              });
              const rB = await hostB.dispatchEvent({
                sessionId: sid,
                eventId: findEv(outB, key).eventId,
                deliveryMode: 'discrete_barrier',
              });
              outA = rA.output;
              outB = rB.output;
              postSnapsA.push(snapOf(outA));
              postSnapsB.push(snapOf(outB));
              recoveries.push(formatRec(rec, rB));
            }
            await hostA.disposeSession(sid);
            await hostB.disposeSession(sid);
            outMap['P104-11'] = {
              id: 'P104-11',
              title:
                'Three consecutive forced Worker restarts (`restart #1 -> interact -> restart #2 -> interact -> restart #3 -> interact`)',
              draftCountBeforeRestartB: 0,
              draftCountImmediatelyAfterRestartB: 0,
              draftsA,
              draftsB,
              postSnapsA,
              postSnapsB,
              expectedStateKey: 'state::block:ui-1::view',
              expectedFinalVal: '14:init,p2,a5,b9,c14',
              recovery: recoveries[0],
              allRecoveries: recoveries,
            };
          } finally {
            hostA.dispose();
            hostB.dispose();
          }
        }

        // P104-12: Two concurrent sessions (`sess_alpha`, `sess_beta`) on SAME BrowserRuntimeHost
        {
          const draftsA = [];
          const draftsB = [];
          const hostA = createWorkerHost(draftsA);
          const hostB = createWorkerHost(draftsB);
          try {
            await Promise.all([hostA.ensureReady(), hostB.ensureReady()]);
            const envAlpha = (await compileViaServer('sess_alpha', 'msg_alpha', s12Source))
              .envelopes;
            const envBeta = (await compileViaServer('sess_beta', 'msg_beta', s12Source)).envelopes;
            for (const h of [hostA, hostB]) {
              await h.createSession({
                sessionId: 'sess_alpha',
                messageId: 'msg_alpha',
                conversationId: 'conv_sess_alpha',
                tenantId: 'tenant_r2_chr',
              });
              await h.createSession({
                sessionId: 'sess_beta',
                messageId: 'msg_beta',
                conversationId: 'conv_sess_beta',
                tenantId: 'tenant_r2_chr',
              });
            }
            let outAlphaA = null;
            let outAlphaB = null;
            for (const env of envAlpha) {
              outAlphaA = await hostA.applyPatchEnvelope('sess_alpha', env);
              outAlphaB = await hostB.applyPatchEnvelope('sess_alpha', env);
            }
            let outBetaA = null;
            let outBetaB = null;
            for (const env of envBeta) {
              outBetaA = await hostA.applyPatchEnvelope('sess_beta', env);
              outBetaB = await hostB.applyPatchEnvelope('sess_beta', env);
            }

            const runBoth = async (sid, curA, curB, key) => {
              const rA = await hostA.dispatchEvent({
                sessionId: sid,
                eventId: findEv(curA, key).eventId,
                deliveryMode: 'discrete_barrier',
              });
              const rB = await hostB.dispatchEvent({
                sessionId: sid,
                eventId: findEv(curB, key).eventId,
                deliveryMode: 'discrete_barrier',
              });
              return { rA, rB };
            };

            let stepRes = await runBoth('sess_alpha', outAlphaA, outAlphaB, 'sm');
            outAlphaA = stepRes.rA.output;
            outAlphaB = stepRes.rB.output;
            stepRes = await runBoth('sess_beta', outBetaA, outBetaB, 'lg');
            outBetaA = stepRes.rA.output;
            outBetaB = stepRes.rB.output;
            stepRes = await runBoth('sess_alpha', outAlphaA, outAlphaB, 'sm');
            outAlphaA = stepRes.rA.output;
            outAlphaB = stepRes.rB.output;

            const rec = await hostB.simulateWedgedWorkerAndRecover(1000);

            const postSnapsA = [];
            const postSnapsB = [];
            const firstPost = await runBoth('sess_beta', outBetaA, outBetaB, 'lg');
            outBetaA = firstPost.rA.output;
            outBetaB = firstPost.rB.output;
            postSnapsA.push(snapOf(outBetaA));
            postSnapsB.push(snapOf(outBetaB));

            stepRes = await runBoth('sess_alpha', outAlphaA, outAlphaB, 'sm');
            outAlphaA = stepRes.rA.output;
            outAlphaB = stepRes.rB.output;
            postSnapsA.push(snapOf(outAlphaA));
            postSnapsB.push(snapOf(outAlphaB));

            stepRes = await runBoth('sess_beta', outBetaA, outBetaB, 'pk');
            outBetaA = stepRes.rA.output;
            outBetaB = stepRes.rB.output;
            postSnapsA.push(snapOf(outBetaA));
            postSnapsB.push(snapOf(outBetaB));

            stepRes = await runBoth('sess_alpha', outAlphaA, outAlphaB, 'pk');
            outAlphaA = stepRes.rA.output;
            outAlphaB = stepRes.rB.output;
            postSnapsA.push(snapOf(outAlphaA));
            postSnapsB.push(snapOf(outAlphaB));

            await hostA.disposeSession('sess_alpha');
            await hostA.disposeSession('sess_beta');
            await hostB.disposeSession('sess_alpha');
            await hostB.disposeSession('sess_beta');

            outMap['P104-12'] = {
              id: 'P104-12',
              title:
                'Two concurrent sessions (`sess_alpha`, `sess_beta`) on SAME BrowserRuntimeHost restored accurately after single forced Worker restart',
              draftCountBeforeRestartB: 0,
              draftCountImmediatelyAfterRestartB: 0,
              draftsA,
              draftsB,
              postSnapsA,
              postSnapsB,
              expectedStateKey: 'state::block:ui-1::total',
              expectedFinalVal: 94,
              alphaFinalTotal: outAlphaB.committedStateSnapshot['state::block:ui-1::total'],
              betaFinalTotal: outBetaB.committedStateSnapshot['state::block:ui-1::total'],
              recovery: formatRec(rec, firstPost.rB),
            };
          } finally {
            hostA.dispose();
            hostB.dispose();
          }
        }

        // P104-14: Mid-stream Worker restart followed by continuing streaming BlockPatchEnvelopes (`programDelta` adding second <Card>)
        {
          const draftsA = [];
          const draftsB = [];
          const hostA = createWorkerHost(draftsA);
          const hostB = createWorkerHost(draftsB);
          try {
            await Promise.all([hostA.ensureReady(), hostB.ensureReady()]);
            const sid = 'P104-14_stream';
            const mid = 'msg_P104-14_stream';
            for (const h of [hostA, hostB]) {
              await h.createSession({
                sessionId: sid,
                messageId: mid,
                conversationId: 'conv_P104-14_stream',
                tenantId: 'tenant_r2_chr',
              });
            }
            let outA = null;
            let outB = null;
            for (const env of s14TwoPhase.phase1Envelopes) {
              outA = await hostA.applyPatchEnvelope(sid, env);
              outB = await hostB.applyPatchEnvelope(sid, env);
            }
            for (let k = 0; k < 2; k += 1) {
              const rA = await hostA.dispatchEvent({
                sessionId: sid,
                eventId: findEv(outA, 'b1Inc').eventId,
                deliveryMode: 'discrete_barrier',
              });
              const rB = await hostB.dispatchEvent({
                sessionId: sid,
                eventId: findEv(outB, 'b1Inc').eventId,
                deliveryMode: 'discrete_barrier',
              });
              outA = rA.output;
              outB = rB.output;
            }

            // Forced Worker restart on hostB WHILE stream is still mid-stream!
            const rec = await hostB.simulateWedgedWorkerAndRecover(1000);

            // Continue streaming remaining BlockPatchEnvelopes adding second <Card> block
            for (const env of s14TwoPhase.phase2Envelopes) {
              outA = await hostA.applyPatchEnvelope(sid, env);
              outB = await hostB.applyPatchEnvelope(sid, env);
            }

            const postSnapsA = [snapOf(outA)];
            const postSnapsB = [snapOf(outB)];
            let firstPostReceiptB = null;
            for (const key of ['b1Inc', 'b2Inc', 'b1Inc']) {
              const rA = await hostA.dispatchEvent({
                sessionId: sid,
                eventId: findEv(outA, key).eventId,
                deliveryMode: 'discrete_barrier',
              });
              const rB = await hostB.dispatchEvent({
                sessionId: sid,
                eventId: findEv(outB, key).eventId,
                deliveryMode: 'discrete_barrier',
              });
              if (!firstPostReceiptB) firstPostReceiptB = rB;
              outA = rA.output;
              outB = rB.output;
              postSnapsA.push(snapOf(outA));
              postSnapsB.push(snapOf(outB));
            }

            await hostA.disposeSession(sid);
            await hostB.disposeSession(sid);
            outMap['P104-14'] = {
              id: 'P104-14',
              title:
                'After Worker restart, session continues accepting streaming `BlockPatchEnvelope`s (`programDelta` adding second `<Card>` while preserving Block 1 closure state)',
              streamTerminationB: outB.streamTermination,
              draftCountBeforeRestartB: 0,
              draftCountImmediatelyAfterRestartB: 0,
              draftsA,
              draftsB,
              postSnapsA,
              postSnapsB,
              expectedStateKey: 'state::block:ui-1::count1',
              expectedFinalVal: 12,
              block2FinalVal: outB.committedStateSnapshot['state::block:ui-2::count2'],
              recovery: formatRec(rec, firstPostReceiptB),
            };
          } finally {
            hostA.dispose();
            hostB.dispose();
          }
        }

        return outMap;
      },
      {
        standardCases: P104_CHROMIUM_CASES,
        catalog: FROZEN_PHASE00_C04_CATALOG,
        s11Source: P104_11_THREE_RESTARTS_SOURCE,
        s12Source: P104_12_CONCURRENT_SESSIONS_SOURCE,
        s14TwoPhase: {
          phase1Envelopes: p10414TwoPhase.phase1Envelopes,
          phase2Envelopes: p10414TwoPhase.phase2Envelopes,
        },
      },
    );

    const orderedPartC = [];
    for (let i = 1; i <= 15; i += 1) {
      const id = `P104-${String(i).padStart(2, '0')}`;
      const item = partCPayload[id];
      assert.ok(item, `Missing Part C result for ${id}`);
      assert.equal(
        item.draftCountImmediatelyAfterRestartB,
        item.draftCountBeforeRestartB,
        `${id}: Worker restart emitted duplicate CommerceIntentBar draft intent!`,
      );
      assert.deepStrictEqual(
        item.draftsB,
        item.draftsA,
        `${id}: Instance A vs Instance B committed draftIntents diverged`,
      );
      assert.deepStrictEqual(
        item.postSnapsB,
        item.postSnapsA,
        `${id}: Instance A vs Instance B post-recovery snapshots diverged`,
      );
      const lastSnapB = item.postSnapsB[item.postSnapsB.length - 1];
      assert.deepStrictEqual(
        lastSnapB.committedStateSnapshot[item.expectedStateKey],
        item.expectedFinalVal,
        `${id}: unexpected final value for ${item.expectedStateKey}`,
      );

      const recList = item.allRecoveries || [item.recovery];
      for (const rec of recList) {
        assert.ok(
          typeof rec.workerDisasterRecoveryMs === 'number' && rec.workerDisasterRecoveryMs >= 0,
          `${id}: invalid workerDisasterRecoveryMs`,
        );
        assert.ok(
          rec.stageBreakdownMs && typeof rec.stageBreakdownMs === 'object',
          `${id}: expected rec.stageBreakdownMs object`,
        );
        assert.ok(
          rec.restoredCounts && typeof rec.restoredCounts === 'object',
          `${id}: expected rec.restoredCounts object`,
        );
        assert.equal(rec.failureReason, null, `${id}: expected null failureReason`);
        assert.equal(
          rec.firstPostRecoveryOpResult?.status,
          'COMMITTED',
          `${id}: expected COMMITTED firstPostRecoveryOpResult`,
        );
      }

      if (id === 'P104-10') {
        assert.equal(item.failedBeforeRestartReceipt?.status, 'ROLLED_BACK');
      }
      if (id === 'P104-12') {
        assert.ok(item.recovery.restoredSessionIds.includes('sess_alpha'));
        assert.ok(item.recovery.restoredSessionIds.includes('sess_beta'));
        assert.equal(item.alphaFinalTotal, 94);
        assert.equal(item.betaFinalTotal, 203);
      }
      if (id === 'P104-14') {
        assert.equal(item.streamTerminationB, 'EOF_NORMAL');
        assert.equal(item.block2FinalVal, 110);
      }
      if (id === 'P104-15') {
        assert.equal(item.streamTerminationB, 'EOF_NORMAL');
      }

      orderedPartC.push({
        id: item.id,
        title: item.title,
        passed: true,
        parity100Percent: true,
        zeroDuplicateDraftEmission: true,
        workerDisasterRecoveryMs: item.recovery.workerDisasterRecoveryMs,
        stageBreakdownMs: item.recovery.stageBreakdownMs,
        restoredCounts: item.recovery.restoredCounts,
        failureReason: item.recovery.failureReason,
        firstPostRecoveryOpResult: item.recovery.firstPostRecoveryOpResult,
        ...(item.allRecoveries ? { allRecoveries: item.allRecoveries } : {}),
        finalCommittedState: lastSnapB.committedStateSnapshot,
        finalDerivedState: lastSnapB.derivedSnapshot,
        committedDraftEmissionsCount: { A: item.draftsA.length, B: item.draftsB.length },
      });
    }

    assert.equal(orderedPartC.length, 15);
    assert.equal(pageErrors.length, 0, `Chromium page errors: ${pageErrors.join('; ')}`);
    assert.equal(consoleErrors.length, 0, `Chromium console errors: ${consoleErrors.join('; ')}`);

    return {
      browserVersion: `Chromium ${browser.version()}`,
      totalPageErrors: pageErrors.length,
      totalConsoleErrors: consoleErrors.length,
      partAChromium: {
        p103Variant1Chromium,
        p103Variant2Chromium,
        p104Chromium: {
          id: 'PART-A-CHROMIUM-P104-8STEP',
          environment: `Chromium ${browser.version()} + Dedicated Web Worker + QuickJS-NG 0.12.1 WASM`,
          passed: true,
          step3_inc: p104Chromium.s3,
          step4_show: p104Chromium.s4,
          step5_recovery: p104Chromium.s5,
          step6_showAfterRestart: {
            status: p104Chromium.s6.status,
            count: p104Chromium.s6.count,
          },
          step7_incAfterRestart: p104Chromium.s7,
          step8_showFinal: p104Chromium.s8,
        },
      },
      partCP104Chromium: orderedPartC,
    };
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

// ---------------------------------------------------------------------------
// Part D — 1,000-Step Seeded PRNG Fault-Interleaved Behavioral Differential Test
// ---------------------------------------------------------------------------

async function runPartD1000StepSeededPrngDifferential() {
  const rng = mulberry32(PART_D_PRNG_SEED);
  const restartSet = new Set(PART_D_FORCED_RESTART_STEPS);

  let committedDraftCountA = 0;
  let committedDraftCountB = 0;

  const hostA = new BrowserRuntimeHost({
    quotas: { cpuTimeSliceMs: 60, hostWatchdogTimeoutMs: 240 },
    transportFactory: () => new InProcessQuickJsWorkerTransport(),
    hostCallbacks: {
      onCommerceDraftIntentCommitted: () => {
        committedDraftCountA += 1;
      },
    },
  });
  const hostB = new BrowserRuntimeHost({
    quotas: { cpuTimeSliceMs: 60, hostWatchdogTimeoutMs: 240 },
    transportFactory: () => new NodeOsWorkerTransport(),
    hostCallbacks: {
      onCommerceDraftIntentCommitted: () => {
        committedDraftCountB += 1;
      },
    },
  });

  try {
    const sid = 'part_d_1000_prng';
    const mid = 'msg_part_d_1000_prng';
    const { envelopes } = compileEnvelopes(PART_D_RICH_PROGRAM_SOURCE, {
      sessionId: sid,
      messageId: mid,
      conversationId: 'conv_part_d_1000',
      tenantId: 'tenant_r2_prng',
    });

    await hostA.createSession({
      sessionId: sid,
      messageId: mid,
      conversationId: 'conv_part_d_1000',
      tenantId: 'tenant_r2_prng',
      catalogItems: FROZEN_PHASE00_C04_CATALOG,
    });
    await hostB.createSession({
      sessionId: sid,
      messageId: mid,
      conversationId: 'conv_part_d_1000',
      tenantId: 'tenant_r2_prng',
      catalogItems: FROZEN_PHASE00_C04_CATALOG,
    });

    let outA = null;
    let outB = null;
    for (const env of envelopes) {
      outA = await hostA.applyPatchEnvelope(sid, env);
      outB = await hostB.applyPatchEnvelope(sid, env);
    }
    assert.deepStrictEqual(extractObservableSnapshot(outB), extractObservableSnapshot(outA));
    assert.equal(committedDraftCountB, committedDraftCountA);

    const staticHealthyKeys = [
      'opNumPlus',
      'opNumMinus',
      'opBoxBump',
      'opSharedA',
      'opSharedB',
      'opHistEdit',
      'opHistUndo',
      'opHistRedo',
      'opCycleRow',
    ];

    let injectedThrowCount = 0;
    let injectedPropValCount = 0;
    let injectedCpuTimeoutCount = 0;
    const forcedRestartRecords = [];

    for (let step = 1; step <= 1000; step += 1) {
      const faultGateRoll = rng();
      const faultKindRoll = rng();
      const opKindRoll = rng();
      const opArgRoll = rng();

      if (restartSet.has(step)) {
        const draftsBefore = committedDraftCountB;
        const rec = await hostB.simulateWedgedWorkerAndRecover(1000);
        assert.ok(rec.restoredSessionIds.includes(sid), `Step ${step}: session not restored`);
        assert.equal(rec.failureReason ?? null, null, `Step ${step}: recovery failureReason`);
        assert.equal(
          committedDraftCountB,
          draftsBefore,
          `Step ${step}: duplicate draft emitted during forced Worker restart`,
        );
        forcedRestartRecords.push({
          step,
          workerDisasterRecoveryMs: rec.workerDisasterRecoveryMs,
          stageBreakdownMs: rec.stageBreakdownMs ?? null,
          restoredCounts: rec.restoredCounts ?? null,
          failureReason: rec.failureReason ?? null,
        });
      }

      if (faultGateRoll < 0.12) {
        let faultKey;
        let expectedCode;
        if (faultKindRoll < 0.48) {
          faultKey = 'faultThrow';
          expectedCode = 'IUI-RT-EXEC-004';
          injectedThrowCount += 1;
        } else if (faultKindRoll < 0.88) {
          faultKey = 'faultPropVal';
          expectedCode = 'IUI-RT-VAL-005';
          injectedPropValCount += 1;
        } else {
          faultKey = 'faultCpuHang';
          expectedCode = 'IUI-RT-CPU-008';
          injectedCpuTimeoutCount += 1;
        }

        const fEv = findEventId(outB, faultKey);
        const fRec = await hostB.dispatchEvent({
          sessionId: sid,
          eventId: fEv.eventId,
          deliveryMode: fEv.deliveryMode,
        });
        assert.equal(fRec.status, 'ROLLED_BACK', `Step ${step} (${faultKey}) did not roll back`);
        assert.ok(
          (fRec.diagnostics || []).some((d) => d.errorCode === expectedCode),
          `Step ${step} (${faultKey}): expected ${expectedCode}, got ${JSON.stringify(fRec.diagnostics)}`,
        );
        outB = fRec.output ?? outB;
        assert.deepStrictEqual(
          fRec.output?.draftIntents ?? [],
          [],
          `Step ${step}: ROLLED_BACK receipt must never include draftIntents`,
        );
        assert.deepStrictEqual(
          { ...extractObservableSnapshot(outB), draftIntents: [] },
          { ...extractObservableSnapshot(outA), draftIntents: [] },
          `Step ${step}: immediate post-fault rollback diverged from Reference Instance A`,
        );
        assert.equal(
          committedDraftCountB,
          committedDraftCountA,
          `Step ${step}: failed transaction emitted draft intent`,
        );
      }

      // Healthy deterministic step executed on BOTH Instance A and Instance B
      let recA;
      let recB;
      if (opKindRoll < 0.72) {
        const idx = Math.floor(opArgRoll * staticHealthyKeys.length) % staticHealthyKeys.length;
        const key = staticHealthyKeys[idx];
        const evA = findEventId(outA, key);
        const evB = findEventId(outB, key);
        recA = await hostA.dispatchEvent({
          sessionId: sid,
          eventId: evA.eventId,
          deliveryMode: evA.deliveryMode,
        });
        recB = await hostB.dispatchEvent({
          sessionId: sid,
          eventId: evB.eventId,
          deliveryMode: evB.deliveryMode,
        });
      } else if (opKindRoll < 0.86) {
        const currentRows = outA.committedStateSnapshot['state::block:ui-1::rows'];
        const rowIdx = Math.floor(opArgRoll * currentRows.length) % currentRows.length;
        const rowKey = `row-hit-${currentRows[rowIdx].id}`;
        const evA = findEventId(outA, rowKey);
        const evB = findEventId(outB, rowKey);
        recA = await hostA.dispatchEvent({
          sessionId: sid,
          eventId: evA.eventId,
          deliveryMode: evA.deliveryMode,
        });
        recB = await hostB.dispatchEvent({
          sessionId: sid,
          eventId: evB.eventId,
          deliveryMode: evB.deliveryMode,
        });
      } else {
        const sliderPayload = Math.floor(opArgRoll * 41);
        const evA = findEventId(outA, 'sl', 'onChange');
        const evB = findEventId(outB, 'sl', 'onChange');
        recA = await hostA.dispatchEvent({
          sessionId: sid,
          eventId: evA.eventId,
          deliveryMode: 'continuous_coalesceable',
          payload: sliderPayload,
        });
        recB = await hostB.dispatchEvent({
          sessionId: sid,
          eventId: evB.eventId,
          deliveryMode: 'continuous_coalesceable',
          payload: sliderPayload,
        });
      }

      assert.equal(recA.status, 'COMMITTED', `Step ${step}: Instance A healthy op did not commit`);
      assert.equal(
        recB.status,
        'COMMITTED',
        `Step ${step}: Instance B healthy op did not commit (${JSON.stringify(recB.diagnostics)})`,
      );
      outA = recA.output;
      outB = recB.output;

      assert.deepStrictEqual(
        extractObservableSnapshot(outB),
        extractObservableSnapshot(outA),
        `Step ${step}: observable output diverged between Instance A and Instance B`,
      );
      assert.equal(
        committedDraftCountB,
        committedDraftCountA,
        `Step ${step}: cumulative committed draftIntents count diverged`,
      );
    }

    const totalInjectedFaults =
      injectedThrowCount + injectedPropValCount + injectedCpuTimeoutCount;
    assert.equal(forcedRestartRecords.length, 8);
    assert.ok(
      totalInjectedFaults >= 90,
      `Expected ~120 injected failed transactions, got ${totalInjectedFaults}`,
    );

    const finalSnapA = extractObservableSnapshot(outA);
    await hostA.disposeSession(sid);
    await hostB.disposeSession(sid);

    return {
      id: 'PART-D-1000-STEP-PRNG-DIFFERENTIAL',
      passed: true,
      seed: PART_D_PRNG_SEED,
      prngAlgorithm: 'mulberry32',
      totalHealthySteps: 1000,
      stepByStepParityVerifiedSteps: 1000,
      totalInjectedFailedTransactions: totalInjectedFaults,
      injectedFaultBreakdown: {
        thrownErrors: injectedThrowCount,
        propValidationFailures: injectedPropValCount,
        cpuTimeouts: injectedCpuTimeoutCount,
      },
      forcedWatchdogRestartSteps: [...PART_D_FORCED_RESTART_STEPS],
      forcedWatchdogRestartCount: forcedRestartRecords.length,
      forcedWatchdogRecoveries: forcedRestartRecords,
      cumulativeCommittedDraftEmissions: {
        instanceA: committedDraftCountA,
        instanceB: committedDraftCountB,
      },
      finalCommittedState: finalSnapA.committedStateSnapshot,
      finalDerivedState: finalSnapA.derivedSnapshot,
    };
  } finally {
    hostA.dispose();
    hostB.dispose();
  }
}

// ---------------------------------------------------------------------------
// Public Suite Runner & CLI Entrypoint
// ---------------------------------------------------------------------------

export async function runR2CaptureAndRecoverySuite({ writeReport = true } = {}) {
  const startedAt = new Date().toISOString();

  const compilerSourceGate = validateAllR2InlineIuiPrograms();
  const partANode = await runPartANode();
  const partBP103 = await runPartBAll30P103Tests();
  const chromiumResults = await runChromiumPartAAndPartC();
  const partDPrng = await runPartD1000StepSeededPrngDifferential();

  const report = {
    suite: 'phase-03-r2-capture-and-recovery-suite',
    startedAt,
    completedAt: new Date().toISOString(),
    browserVersion: chromiumResults.browserVersion,
    allPassed: true,
    compilerSourceValidation: compilerSourceGate,
    summary: {
      partAP103Variant1Passed:
        partANode.p103Variant1Node.passed &&
        chromiumResults.partAChromium.p103Variant1Chromium.passed,
      partAP103Variant2Passed:
        partANode.p103Variant2Node.passed &&
        chromiumResults.partAChromium.p103Variant2Chromium.passed,
      partAP104EightStepPassed:
        partANode.p104NodeOsWorker.passed && chromiumResults.partAChromium.p104Chromium.passed,
      partBP103Passed: `${partBP103.filter((x) => x.passed).length}/${partBP103.length}`,
      partCP104ChromiumPassed: `${chromiumResults.partCP104Chromium.filter((x) => x.passed).length}/${chromiumResults.partCP104Chromium.length}`,
      partD1000StepPrngPassed: partDPrng.passed,
      partDInjectedFaults: partDPrng.totalInjectedFailedTransactions,
      partDForcedRestarts: partDPrng.forcedWatchdogRestartCount,
      chromiumPageErrors: chromiumResults.totalPageErrors,
      chromiumConsoleErrors: chromiumResults.totalConsoleErrors,
    },
    partA: {
      p1_03_variant1_numeric_make_0: {
        nodeQuickJsWasm: partANode.p103Variant1Node,
        chromiumDedicatedWorker: chromiumResults.partAChromium.p103Variant1Chromium,
      },
      p1_03_variant2_object_make_box: {
        nodeQuickJsWasm: partANode.p103Variant2Node,
        chromiumDedicatedWorker: chromiumResults.partAChromium.p103Variant2Chromium,
      },
      p1_04_exact_8step_worker_restart: {
        nodeOsWorkerQuickJsWasm: partANode.p104NodeOsWorker,
        chromiumDedicatedWorker: chromiumResults.partAChromium.p104Chromium,
      },
    },
    partB_P103_CapturedBindingTests: partBP103,
    partC_P104_ChromiumDedicatedWorkerRecoveryTests: chromiumResults.partCP104Chromium,
    partD_1000StepSeededPrngDifferential: partDPrng,
  };

  if (writeReport) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  if (process.argv.includes('--validate-sources-only')) {
    const check = validateAllR2InlineIuiPrograms();
    console.log(
      `[phase-03 R2 source gate] VALIDATED ${check.validatedCount} inline IUI programs with 0 compiler diagnostics`,
    );
  } else {
    const report = await runR2CaptureAndRecoverySuite({ writeReport: true });
    console.log(
      `[phase-03 R2 capture & recovery] PASSED | PartA=6/6 | P103=${report.summary.partBP103Passed} | P104=${report.summary.partCP104ChromiumPassed} | PartD=1000/1000 (faults:${report.summary.partDInjectedFaults}, restarts:${report.summary.partDForcedRestarts}) | errors=(page:${report.summary.chromiumPageErrors}, console:${report.summary.chromiumConsoleErrors})`,
    );
  }
}
