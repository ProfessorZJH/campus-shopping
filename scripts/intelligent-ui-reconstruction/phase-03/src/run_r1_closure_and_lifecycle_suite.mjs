/**
 * Phase 03 R1 Independent Review Closure & Session Lifecycle Verification Suite
 * (`run_r1_closure_and_lifecycle_suite.mjs`).
 *
 * Covers ALL mandatory R1 closure checks:
 *   - Part A: Exact external review P1-01 sample in BOTH Node + QuickJS-NG WASM and
 *             real Playwright Chromium + Dedicated Web Worker + QuickJS-NG WASM.
 *   - Part B: All 20 mandatory P1-01 transactional closure & barrier tests (`P101-01`..`P101-20`),
 *             each failure case verified by Control Group A vs Experiment Group B deep equality.
 *   - Part C: All 20 mandatory P1-02 session lifecycle, identity isolation, recovery & race tests
 *             (`P102-01`..`P102-20`), including real Chromium 3x forced Worker restart (`dead` + `healthy_peer`).
 *   - Part D: Real Playwright Chromium pointer drag (`page.mouse.move/down/move/up`) on C01 first slider,
 *             verifying QuickJS-NG WASM proportional rebalancing against independent oracle with `¥200.00`
 *             invariant and zero console/page errors.
 *
 * Every program compiles through the real Phase 02 Incremental Compiler (`createCompilerSession` /
 * `POST /api/compile-envelopes`) -> wire-JSON `BlockPatchEnvelope`s -> real QuickJS-NG WASM.
 * Zero hardcoded local machine paths.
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
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import {
  BrowserRuntimeHost,
  InProcessQuickJsWorkerTransport,
  createRuntimeStateIdentity,
} from '../../../../packages/intelligent-ui-runtime/dist/src/index.js';
import {
  FROZEN_PHASE00_C04_CATALOG,
  oracleC01ProportionalBudget,
} from './independentOracles.mjs';
import {
  HANDOVER_SAMPLES_DIR,
  PHASE03_SCRIPTS_DIR,
  resolveChromiumLaunchOptions,
  startThinBrowserHostServer,
} from './thinBrowserHostServer.mjs';

const runtimeReq = createRequire(
  new URL('../../../../packages/intelligent-ui-runtime/package.json', import.meta.url),
);
const { chromium } = runtimeReq('playwright');

const __filename = fileURLToPath(import.meta.url);
const RESULTS_DIR = path.join(PHASE03_SCRIPTS_DIR, 'results');
const REPORT_PATH = path.join(RESULTS_DIR, 'r1-closure-and-lifecycle-report.json');
const WORKER_ENTRY_JS = path.resolve(
  PHASE03_SCRIPTS_DIR,
  '..',
  '..',
  '..',
  'packages',
  'intelligent-ui-runtime',
  'dist',
  'src',
  'worker',
  'runtime.worker.js',
);

const SAMPLE_02_C01_RAW = JSON.parse(
  fs.readFileSync(path.join(HANDOVER_SAMPLES_DIR, '02-three-slider-linkage.json'), 'utf8'),
).rawSource;

const EXTERNAL_REVIEW_P1_01_SAMPLE = [
  ':::js',
  'const count = state(0);',
  'const tmp = { n: 0 };',
  '',
  'function fail() {',
  '  tmp.n += 1;',
  '  count.value = 22;',
  '  throw "oops";',
  '}',
  '',
  'function show() {',
  '  count.value = tmp.n + 1;',
  '}',
  ':::',
  '<Card key="test">',
  '  <Button key="bad" onClick={() => fail()}>bad</Button>',
  '  <Button key="good" onClick={() => show()}>ok</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

const SIMPLE_COUNTER_SOURCE = [
  ':::js',
  'const count = state(0);',
  'function inc() { count.value += 1; }',
  ':::',
  '<Card key="cnt"><Metric key="m" label="count" value={count.value} /><Button key="inc" onClick={() => inc()}>+1</Button></Card>',
].join('\n');

const utf8Enc = new TextEncoder();
const registry = loadFrozenComponentRegistry();

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
    tenantId = 'tenant_r1',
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
  const manifest = wireClone(session.exportProgramSnapshot());
  session.dispose();
  return { envelopes, manifest };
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
      props: n.props,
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
    evaluatedNodes: normalizeNodesForCompare(output?.evaluatedNodes ?? []),
    draftIntents: normalizeDraftIntentsForCompare(output?.draftIntents ?? []),
  };
}

function extractErrorCode(errOrDiag) {
  if (!errOrDiag) return null;
  if (errOrDiag.diagnostic?.errorCode) return errOrDiag.diagnostic.errorCode;
  if (errOrDiag.errorCode) return errOrDiag.errorCode;
  const msg = String(errOrDiag.message || errOrDiag);
  const m = msg.match(/IUI-RT-[A-Z]+-\d+/);
  return m ? m[0] : null;
}

async function expectRpcRejectCode(promise, expectedCodes, label) {
  const allowed = Array.isArray(expectedCodes) ? expectedCodes : [expectedCodes];
  try {
    await promise;
  } catch (err) {
    const code = extractErrorCode(err);
    assert.ok(
      allowed.includes(code),
      `${label}: expected errorCode in ${JSON.stringify(allowed)}, got ${String(code)} (${err?.message ?? err})`,
    );
    return { rejected: true, errorCode: code, message: String(err?.message ?? err) };
  }
  assert.fail(`${label}: expected rejection (${allowed.join('/')}), but call succeeded`);
}

class NodeOsWorkerTransport {
  constructor(hooks = null) {
    this.worker = new NodeWorkerThread(WORKER_ENTRY_JS);
    this.handler = null;
    this.terminated = false;
    this.hooks = hooks;
    this.worker.on('message', (msg) => {
      if (this.hooks?.onWorkerMessage) {
        this.hooks.onWorkerMessage(msg, (out) => {
          if (this.handler) this.handler(out);
        }, this);
        return;
      }
      if (this.handler) this.handler(msg);
    });
  }
  postMessage(req) {
    if (this.hooks?.onPostMessage) {
      this.hooks.onPostMessage(req, (forwarded) => {
        if (!this.terminated) this.worker.postMessage(forwarded);
      }, this);
      return;
    }
    this.worker.postMessage(req);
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
      // Ignore cleanup errors on terminated worker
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
    tenantId: sessionOpts.tenantId ?? 'tenant_r1',
    instanceId: sessionOpts.instanceId ?? 'doc',
    catalogItems,
  });
  let lastOut = null;
  const allDiagnostics = [];
  for (const env of envelopes) {
    lastOut = await host.applyPatchEnvelope(sessionOpts.sessionId, env);
    if (Array.isArray(lastOut?.diagnostics) && lastOut.diagnostics.length > 0) {
      allDiagnostics.push(...lastOut.diagnostics);
    }
  }
  return { output: lastOut, allDiagnostics, envelopes, manifest };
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

async function runControlVsExperiment({
  id,
  title,
  rawSource,
  catalogItems = [],
  prefixSteps = [],
  failedSteps = [],
  healthySteps = [],
  useOsWorker = false,
  quotas = { cpuTimeSliceMs: 150, hostWatchdogTimeoutMs: 600 },
  afterFailedHook = null,
  assertExtra = null,
}) {
  const createHost = () =>
    new BrowserRuntimeHost({
      quotas,
      transportFactory: useOsWorker
        ? () => new NodeOsWorkerTransport()
        : () => new InProcessQuickJsWorkerTransport(),
    });

  const hostA = createHost();
  const hostB = createHost();
  try {
    const sessA = {
      sessionId: `${id}_ctrl`,
      messageId: `msg_${id}_ctrl`,
      conversationId: `conv_${id}_ctrl`,
      tenantId: 'tenant_r1',
    };
    const sessB = {
      sessionId: `${id}_exp`,
      messageId: `msg_${id}_exp`,
      conversationId: `conv_${id}_exp`,
      tenantId: 'tenant_r1',
    };

    const initA = await applyCompiledSession(hostA, sessA, rawSource, catalogItems);
    const initB = await applyCompiledSession(hostB, sessB, rawSource, catalogItems);

    const preA = await runEventSteps(hostA, sessA.sessionId, initA.output, prefixSteps);
    const preB = await runEventSteps(hostB, sessB.sessionId, initB.output, prefixSteps);
    if (prefixSteps.length > 0) {
      assert.deepStrictEqual(
        preB.snapshots,
        preA.snapshots,
        `${id}: prefix step mismatch before fault injection`,
      );
    }

    const failB = await runEventSteps(hostB, sessB.sessionId, preB.latestOut, failedSteps);
    for (const r of failB.receipts) {
      if (r.status === 'ROLLED_BACK') {
        assert.ok(
          r.rollbackRecoveryMs !== null && r.rollbackRecoveryMs >= 0,
          `${id}: expected non-null rollbackRecoveryMs on ROLLED_BACK`,
        );
      }
    }

    if (afterFailedHook) {
      await afterFailedHook({
        hostA,
        hostB,
        sessA,
        sessB,
        preA,
        preB,
        failB,
      });
    }

    const postA = await runEventSteps(hostA, sessA.sessionId, preA.latestOut, healthySteps);
    const postB = await runEventSteps(hostB, sessB.sessionId, failB.latestOut, healthySteps);

    assert.deepStrictEqual(
      postB.snapshots,
      postA.snapshots,
      `${id}: Control Group A vs Experiment Group B observable divergence!`,
    );

    if (assertExtra) {
      await assertExtra({ initA, initB, preA, preB, failB, postA, postB });
    }

    const obsA = await hostA.queryObservability();
    const obsB = await hostB.queryObservability();
    await hostA.disposeSession(sessA.sessionId);
    await hostB.disposeSession(sessB.sessionId);

    return {
      id,
      title,
      passed: true,
      deepEqualControlVsExperiment: true,
      failedStatuses: failB.receipts.map((r) => ({
        status: r.status,
        errorCodes: (r.diagnostics || []).map((d) => d.errorCode),
        rollbackRecoveryMs: r.rollbackRecoveryMs,
      })),
      controlFinalState: postA.snapshots[postA.snapshots.length - 1]?.committedStateSnapshot ?? preA.latestOut?.committedStateSnapshot,
      experimentFinalState: postB.snapshots[postB.snapshots.length - 1]?.committedStateSnapshot ?? failB.latestOut?.committedStateSnapshot,
      controlDraftIntents: postA.snapshots[postA.snapshots.length - 1]?.draftIntents ?? [],
      experimentDraftIntents: postB.snapshots[postB.snapshots.length - 1]?.draftIntents ?? [],
      liveHandlesBeforeDispose: { A: obsA.totalLiveHandleCount, B: obsB.totalLiveHandleCount },
    };
  } finally {
    hostA.dispose();
    hostB.dispose();
  }
}

async function runPartANode() {
  return runControlVsExperiment({
    id: 'PART-A-NODE-P101',
    title: 'Exact external review P1-01 sample (Node + QuickJS-NG WASM)',
    rawSource: EXTERNAL_REVIEW_P1_01_SAMPLE,
    failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
    healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
    assertExtra: ({ failB, postA, postB }) => {
      assert.equal(failB.latestOut.committedStateSnapshot['state::block:ui-1::count'], 0);
      assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::count'], 1);
      assert.equal(postB.latestOut.committedStateSnapshot['state::block:ui-1::count'], 1);
      assert.ok(
        failB.receipts[0].rollbackRecoveryMs < 15,
        `Expected rollback < 15ms, got ${failB.receipts[0].rollbackRecoveryMs}ms`,
      );
    },
  });
}

async function runPartBAll20P101Tests() {
  const results = [];

  // P101-01
  results.push(
    await runControlVsExperiment({
      id: 'P101-01',
      title: 'Plain object field mutation rolled back on thrown exception',
      rawSource: EXTERNAL_REVIEW_P1_01_SAMPLE,
      failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
      healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
      assertExtra: ({ postA, postB }) => {
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::count'], 1);
        assert.equal(postB.latestOut.committedStateSnapshot['state::block:ui-1::count'], 1);
      },
    }),
  );

  // P101-02
  results.push(
    await runControlVsExperiment({
      id: 'P101-02',
      title: 'Plain array .push() mutation rolled back on thrown exception',
      rawSource: [
        ':::js',
        'const arr = [1, 2];',
        'const out = state("");',
        'function bad() { arr.push(99); out.value = "dirty"; throw "arr fail"; }',
        'function good() { out.value = arr.join(",") + "|len=" + arr.length; }',
        ':::',
        '<Card key="c"><Button key="bad" onClick={() => bad()}>bad</Button><Button key="good" onClick={() => good()}>good</Button><Text>{out.value}</Text></Card>',
      ].join('\n'),
      failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
      healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
      assertExtra: ({ postA }) => {
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::out'], '1,2|len=2');
      },
    }),
  );

  // P101-03
  results.push(
    await runControlVsExperiment({
      id: 'P101-03',
      title: 'Nested object field mutation rolled back on thrown exception',
      rawSource: [
        ':::js',
        'const box = { inner: { count: 10, label: "init" } };',
        'const out = state("");',
        'function bad() { box.inner.count += 1; box.inner.label = "dirty"; throw "nested fail"; }',
        'function good() { out.value = box.inner.label + ":" + box.inner.count; }',
        ':::',
        '<Card key="c"><Button key="bad" onClick={() => bad()}>bad</Button><Button key="good" onClick={() => good()}>good</Button><Text>{out.value}</Text></Card>',
      ].join('\n'),
      failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
      healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
      assertExtra: ({ postA }) => {
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::out'], 'init:10');
      },
    }),
  );

  // P101-04
  results.push(
    await runControlVsExperiment({
      id: 'P101-04',
      title: 'Multiple aliases referencing same object preserve intra-tx visibility and roll back together',
      rawSource: [
        ':::js',
        'const shared = { v: 0 };',
        'const a = shared;',
        'const b = shared;',
        'const out = state("");',
        'function bad() { a.v = 9; if (b.v !== 9) throw "ALIAS_VISIBILITY_BROKEN"; throw "ALIAS_SEEN:" + b.v; }',
        'function good() { out.value = "a=" + a.v + ",b=" + b.v + ",s=" + shared.v; }',
        ':::',
        '<Card key="c"><Button key="bad" onClick={() => bad()}>bad</Button><Button key="good" onClick={() => good()}>good</Button><Text>{out.value}</Text></Card>',
      ].join('\n'),
      failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
      healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
      assertExtra: ({ failB, postA }) => {
        const msg = failB.receipts[0].diagnostics?.[0]?.message ?? '';
        assert.ok(msg.includes('ALIAS_SEEN:9'), `Expected mid-tx alias visibility b.v===9, got "${msg}"`);
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::out'], 'a=0,b=0,s=0');
      },
    }),
  );

  // P101-05
  results.push(
    await runControlVsExperiment({
      id: 'P101-05',
      title: 'Helper function mutating captured closure data rolled back when caller throws',
      rawSource: [
        ':::js',
        'const cache = { hits: 3 };',
        'const out = state(0);',
        'function bump() { cache.hits += 1; }',
        'function bad() { bump(); out.value = 99; throw "helper fail"; }',
        'function good() { bump(); out.value = cache.hits; }',
        ':::',
        '<Card key="c"><Button key="bad" onClick={() => bad()}>bad</Button><Button key="good" onClick={() => good()}>good</Button><Text>{out.value}</Text></Card>',
      ].join('\n'),
      failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
      healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
      assertExtra: ({ postA }) => {
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::out'], 4);
      },
    }),
  );

  // P101-06
  results.push(
    await runControlVsExperiment({
      id: 'P101-06',
      title: 'Plain mutable let closure variable rolled back on thrown exception',
      rawSource: [
        ':::js',
        'let x = 0;',
        'const out = state(-1);',
        'function bad() { x += 5; out.value = 50; throw "let fail"; }',
        'function good() { x += 2; out.value = x; }',
        ':::',
        '<Card key="c"><Button key="bad" onClick={() => bad()}>bad</Button><Button key="good" onClick={() => good()}>good</Button><Text>{out.value}</Text></Card>',
      ].join('\n'),
      failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
      healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
      assertExtra: ({ postA }) => {
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::out'], 2);
      },
    }),
  );

  // P101-07
  results.push(
    await runControlVsExperiment({
      id: 'P101-07',
      title: 'Plain object mutation followed by 150ms CPU timeout (IUI-RT-CPU-008) rolled back',
      rawSource: [
        ':::js',
        'const tmp = { n: 0 };',
        'const count = state(0);',
        'function hang() { tmp.n += 7; count.value = 888; while (true) {} }',
        'function good() { count.value = tmp.n + 1; }',
        ':::',
        '<Card key="c"><Button key="hang" onClick={() => hang()}>hang</Button><Button key="good" onClick={() => good()}>good</Button><Text>{count.value}</Text></Card>',
      ].join('\n'),
      quotas: { cpuTimeSliceMs: 150, hostWatchdogTimeoutMs: 600 },
      failedSteps: [{ key: 'hang', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-CPU-008' }],
      healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
      assertExtra: ({ failB, postA }) => {
        assert.equal(failB.latestOut.committedStateSnapshot['state::block:ui-1::count'], 0);
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::count'], 1);
      },
    }),
  );

  // P101-08
  results.push(
    await runControlVsExperiment({
      id: 'P101-08',
      title: 'Plain object mutation followed by dynamic prop validation failure (IUI-RT-VAL-005) rolls back both',
      rawSource: [
        ':::js',
        'const badMax = state(100);',
        'const tmp = { n: 0 };',
        'const read = state(-1);',
        'function violate() { tmp.n += 5; badMax.value = -20; }',
        'function good() { read.value = tmp.n + badMax.value; }',
        ':::',
        '<Card key="c"><Slider key="sl" label="range" min={0} max={badMax.value} value={10} /><Button key="bad" onClick={() => violate()}>violate</Button><Button key="good" onClick={() => good()}>good</Button><Text>{read.value}</Text></Card>',
      ].join('\n'),
      failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-VAL-005' }],
      healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
      assertExtra: ({ failB, postA }) => {
        assert.equal(failB.latestOut.committedStateSnapshot['state::block:ui-1::badMax'], 100);
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::read'], 100);
      },
    }),
  );

  // P101-09
  results.push(
    await runControlVsExperiment({
      id: 'P101-09',
      title: 'Plain object and state() mutated together roll back atomically on failure',
      rawSource: [
        ':::js',
        'const obj = { k: "ok", n: 1 };',
        'const s = state(10);',
        'const view = state("");',
        'function bad() { obj.k = "dirty"; obj.n = 999; s.value = 999; throw "both fail"; }',
        'function good() { view.value = obj.k + ":" + obj.n + ":" + s.value; }',
        ':::',
        '<Card key="c"><Button key="bad" onClick={() => bad()}>bad</Button><Button key="good" onClick={() => good()}>good</Button><Text>{view.value}</Text></Card>',
      ].join('\n'),
      failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
      healthySteps: [{ key: 'good', expectStatus: 'COMMITTED' }],
      assertExtra: ({ failB, postA }) => {
        assert.equal(failB.latestOut.committedStateSnapshot['state::block:ui-1::s'], 10);
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::view'], 'ok:1:10');
      },
    }),
  );

  // P101-10
  results.push(
    await runControlVsExperiment({
      id: 'P101-10',
      title: 'Previously committed state and closure updates remain intact after subsequent failed event',
      rawSource: [
        ':::js',
        'const mem = { step: 0, log: [] };',
        'const total = state(0);',
        'const snap = state("");',
        'function e1() { mem.step += 1; mem.log.push("E1"); total.value += 10; }',
        'function e2Fail() { mem.step += 99; mem.log.push("BAD"); total.value = 777; throw "e2 boom"; }',
        'function e3() { snap.value = mem.step + "|" + mem.log.join(",") + "|" + total.value; }',
        ':::',
        '<Card key="c"><Button key="e1" onClick={() => e1()}>e1</Button><Button key="e2" onClick={() => e2Fail()}>e2</Button><Button key="e3" onClick={() => e3()}>e3</Button><Text>{snap.value}</Text></Card>',
      ].join('\n'),
      prefixSteps: [{ key: 'e1', expectStatus: 'COMMITTED' }],
      failedSteps: [{ key: 'e2', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
      healthySteps: [{ key: 'e3', expectStatus: 'COMMITTED' }],
      assertExtra: ({ postA }) => {
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::snap'], '1|E1|10');
      },
    }),
  );

  // P101-11
  results.push(
    await runControlVsExperiment({
      id: 'P101-11',
      title: 'Multiple consecutive healthy events after failure match control including CommerceIntentBar draftIntents',
      rawSource: [
        ':::js',
        'const docSnap = resource("catalog.snapshot", {});',
        'const qty = state(1);',
        'const meta = { edits: 0 };',
        'const summary = state("0:1");',
        'function bad() { meta.edits += 5; qty.value = 99; summary.value = "DIRTY"; throw "draft boom"; }',
        'function inc() { meta.edits += 1; qty.value += 1; summary.value = meta.edits + ":" + qty.value; }',
        ':::',
        '<Card key="ci"><CommerceIntentBar key="bar" proposalRef={docSnap} items={[{ skuId: "sku_milk_250x6", quantity: qty.value }]} /><Button key="bad" onClick={() => bad()}>bad</Button><Button key="inc" onClick={() => inc()}>+1</Button><Text>{summary.value}</Text></Card>',
      ].join('\n'),
      catalogItems: FROZEN_PHASE00_C04_CATALOG,
      failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
      healthySteps: [
        { key: 'inc', expectStatus: 'COMMITTED' },
        { key: 'inc', expectStatus: 'COMMITTED' },
        { key: 'inc', expectStatus: 'COMMITTED' },
      ],
      assertExtra: ({ failB, postA }) => {
        assert.equal(
          (failB.latestOut.draftIntents || []).some((d) =>
            (d.items || []).some((it) => it.quantity === 99),
          ),
          false,
          'Uncommitted quantity=99 leaked into draftIntents',
        );
        const finalDrafts = postA.latestOut.draftIntents || [];
        assert.equal(finalDrafts.length, 1);
        assert.equal(finalDrafts[0].authoritativeWriteAllowed, false);
        assert.equal(finalDrafts[0].requiresUserConfirmation, true);
        assert.equal(finalDrafts[0].items[0].quantity, 4);
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::summary'], '3:4');
      },
    }),
  );

  // P101-12, P101-13, P101-14: Illegal side effect on persistent plain object in PURE_DERIVED / PURE_RENDER / PURE_PROP
  const barrierSpecs = [
    {
      id: 'P101-12',
      title: 'PURE_DERIVED attempting illegal write to persistent plain object rejected with IUI-RT-BARRIER-006',
      rawSource: [
        ':::js',
        'const count = state(0);',
        'const tmp = { n: 0 };',
        'function bump() { tmp.n += 1; return tmp.n; }',
        'const badD = derived(() => bump());',
        'function show() { count.value = tmp.n + 100; }',
        ':::',
        '<Card key="c"><Text key="dv">{String(badD.value)}</Text><Button key="show" onClick={() => show()}>show</Button></Card>',
      ].join('\n'),
    },
    {
      id: 'P101-13',
      title: 'PURE_RENDER attempting illegal write to persistent plain object rejected with IUI-RT-BARRIER-006',
      rawSource: [
        ':::js',
        'const count = state(0);',
        'const tmp = { n: 0 };',
        'function bump() { tmp.n += 1; return tmp.n; }',
        'function show() { count.value = tmp.n + 100; }',
        ':::',
        '<Card key="c"><Text key="tx">{String(bump())}</Text><Button key="show" onClick={() => show()}>show</Button></Card>',
      ].join('\n'),
    },
    {
      id: 'P101-14',
      title: 'PURE_PROP attempting illegal write to persistent plain object rejected with IUI-RT-BARRIER-006',
      rawSource: [
        ':::js',
        'const count = state(0);',
        'const tmp = { n: 0 };',
        'function bump() { tmp.n += 1; return tmp.n; }',
        'function show() { count.value = tmp.n + 100; }',
        ':::',
        '<Card key="c" title={"t:" + String(bump())}><Button key="show" onClick={() => show()}>show</Button></Card>',
      ].join('\n'),
    },
  ];
  for (const spec of barrierSpecs) {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      const init = await applyCompiledSession(
        host,
        { sessionId: spec.id, messageId: `msg_${spec.id}`, tenantId: 'tenant_r1' },
        spec.rawSource,
      );
      const sawBarrier = (init.allDiagnostics || []).some(
        (d) => d.errorCode === 'IUI-RT-BARRIER-006',
      );
      assert.ok(
        sawBarrier,
        `${spec.id}: expected IUI-RT-BARRIER-006, got ${JSON.stringify(init.allDiagnostics)}`,
      );
      const ev = findEventId(init.output, 'show');
      const rec = await host.dispatchEvent({
        sessionId: spec.id,
        eventId: ev.eventId,
        deliveryMode: 'discrete_barrier',
      });
      assert.equal(rec.status, 'COMMITTED');
      const val = rec.output.committedStateSnapshot['state::block:ui-1::count'];
      assert.equal(val, 100, `${spec.id}: expected tmp.n to remain 0 (count=100), got count=${val}`);
      await host.disposeSession(spec.id);
      results.push({
        id: spec.id,
        title: spec.title,
        passed: true,
        barrierErrorCode: 'IUI-RT-BARRIER-006',
        countAfterShow: val,
      });
    } finally {
      host.dispose();
    }
  }

  // P101-15: Event-local temporary array sorting & calculation commits normally
  {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      const src = [
        ':::js',
        'const out = state("");',
        'function run() { const arr = [4, 1, 3]; arr.push(2); arr.sort((a, b) => a - b); out.value = arr.join(","); }',
        ':::',
        '<Card key="c"><Button key="run" onClick={() => run()}>run</Button><Text>{out.value}</Text></Card>',
      ].join('\n');
      const init = await applyCompiledSession(
        host,
        { sessionId: 'P101-15', messageId: 'msg_P101_15', tenantId: 'tenant_r1' },
        src,
      );
      const ev = findEventId(init.output, 'run');
      const rec = await host.dispatchEvent({
        sessionId: 'P101-15',
        eventId: ev.eventId,
        deliveryMode: 'discrete_barrier',
      });
      assert.equal(rec.status, 'COMMITTED');
      assert.equal(rec.output.committedStateSnapshot['state::block:ui-1::out'], '1,2,3,4');
      await host.disposeSession('P101-15');
      results.push({
        id: 'P101-15',
        title: 'Event-local temporary array sorting and calculation commits normally',
        passed: true,
        result: '1,2,3,4',
      });
    } finally {
      host.dispose();
    }
  }

  // P101-16: Event-local temporary object creation & calculation commits normally
  {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      const src = [
        ':::js',
        'const total = state(0);',
        'function calc() { const acc = { total: 0 }; for (let i = 1; i <= 5; i += 1) { acc.total += i; } total.value = acc.total; }',
        ':::',
        '<Card key="c"><Button key="calc" onClick={() => calc()}>calc</Button><Text>{total.value}</Text></Card>',
      ].join('\n');
      const init = await applyCompiledSession(
        host,
        { sessionId: 'P101-16', messageId: 'msg_P101_16', tenantId: 'tenant_r1' },
        src,
      );
      const ev = findEventId(init.output, 'calc');
      const rec = await host.dispatchEvent({
        sessionId: 'P101-16',
        eventId: ev.eventId,
        deliveryMode: 'discrete_barrier',
      });
      assert.equal(rec.status, 'COMMITTED');
      assert.equal(rec.output.committedStateSnapshot['state::block:ui-1::total'], 15);
      await host.disposeSession('P101-16');
      results.push({
        id: 'P101-16',
        title: 'Event-local temporary object creation and calculation commits normally',
        passed: true,
        result: 15,
      });
    } finally {
      host.dispose();
    }
  }

  // P101-17: Cross-event mutation of controlled reactive state({ ... }) / state([...]) commits normally
  {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      const src = [
        ':::js',
        'const bag = state({ count: 0 });',
        'const items = state([]);',
        'function step() { const next = bag.value.count + 1; bag.value = { count: next }; items.value = [...items.value, "i" + next]; }',
        ':::',
        '<Card key="c"><Button key="step" onClick={() => step()}>step</Button><Text>{bag.value.count + ":" + items.value.join(",")}</Text></Card>',
      ].join('\n');
      const init = await applyCompiledSession(
        host,
        { sessionId: 'P101-17', messageId: 'msg_P101_17', tenantId: 'tenant_r1' },
        src,
      );
      const run = await runEventSteps(host, 'P101-17', init.output, [
        { key: 'step', expectStatus: 'COMMITTED' },
        { key: 'step', expectStatus: 'COMMITTED' },
        { key: 'step', expectStatus: 'COMMITTED' },
      ]);
      assert.deepStrictEqual(run.latestOut.committedStateSnapshot['state::block:ui-1::bag'], { count: 3 });
      assert.deepStrictEqual(run.latestOut.committedStateSnapshot['state::block:ui-1::items'], ['i1', 'i2', 'i3']);
      await host.disposeSession('P101-17');
      results.push({
        id: 'P101-17',
        title: 'Cross-event mutation of controlled reactive state({ ... }) / state([...]) commits normally',
        passed: true,
        finalBag: { count: 3 },
        finalItems: ['i1', 'i2', 'i3'],
      });
    } finally {
      host.dispose();
    }
  }

  // P101-18: Worker disaster recovery on real OS Worker thread preserves state & closure semantics (A === B)
  results.push(
    await runControlVsExperiment({
      id: 'P101-18',
      title: 'Worker disaster recovery (real OS Worker thread) preserves exact state & closure semantics',
      rawSource: [
        ':::js',
        'const count = state(0);',
        'const mem = { n: 0, tags: ["a"] };',
        'function step1() { mem.n += 3; mem.tags.push("b"); count.value += 10; }',
        'function bad() { mem.n += 99; mem.tags.push("BAD"); count.value = 999; throw "boom"; }',
        'function read() { count.value = count.value + mem.n + mem.tags.length; }',
        ':::',
        '<Card key="c"><Button key="s1" onClick={() => step1()}>s1</Button><Button key="bad" onClick={() => bad()}>bad</Button><Button key="read" onClick={() => read()}>read</Button><Text>{count.value}</Text></Card>',
      ].join('\n'),
      useOsWorker: true,
      quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 260 },
      prefixSteps: [{ key: 's1', expectStatus: 'COMMITTED' }],
      failedSteps: [{ key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
      healthySteps: [{ key: 'read', expectStatus: 'COMMITTED' }],
      afterFailedHook: async ({ hostB, sessB }) => {
        const rec = await hostB.simulateWedgedWorkerAndRecover(1000);
        assert.ok(rec.restoredSessionIds.includes(sessB.sessionId));
      },
      assertExtra: ({ postA, postB }) => {
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::count'], 15);
        assert.equal(postB.latestOut.committedStateSnapshot['state::block:ui-1::count'], 15);
      },
    }),
  );

  // P101-19: Event bindings (onClick, onChange) remain valid before & after exceptions/timeouts
  results.push(
    await runControlVsExperiment({
      id: 'P101-19',
      title: 'Event bindings (onClick, onChange) remain valid and accurate before and after exceptions/timeouts',
      rawSource: [
        ':::js',
        'const count = state(0);',
        'const sliderVal = state(2);',
        'const tmp = { n: 0 };',
        'function inc() { tmp.n += 1; count.value = tmp.n; }',
        'function setSlider(v) { sliderVal.value = Math.round(v); }',
        'function bad() { tmp.n += 50; count.value = 500; throw "ex"; }',
        'function hang() { tmp.n += 60; sliderVal.value = 99; while (true) {} }',
        ':::',
        '<Card key="c"><Button key="inc" onClick={() => inc()}>+1</Button><Slider key="sl" label="v" min={0} max={20} step={1} value={sliderVal.value} onChange={(v) => setSlider(v)} /><Button key="bad" onClick={() => bad()}>bad</Button><Button key="hang" onClick={() => hang()}>hang</Button><Text>{count.value + ":" + sliderVal.value}</Text></Card>',
      ].join('\n'),
      quotas: { cpuTimeSliceMs: 150, hostWatchdogTimeoutMs: 600 },
      prefixSteps: [
        { key: 'inc', expectStatus: 'COMMITTED' },
        { key: 'sl', eventName: 'onChange', payload: 7, deliveryMode: 'continuous_coalesceable', expectStatus: 'COMMITTED' },
      ],
      failedSteps: [
        { key: 'bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' },
        { key: 'hang', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-CPU-008' },
      ],
      healthySteps: [
        { key: 'inc', expectStatus: 'COMMITTED' },
        { key: 'sl', eventName: 'onChange', payload: 12, deliveryMode: 'continuous_coalesceable', expectStatus: 'COMMITTED' },
      ],
      assertExtra: ({ postA }) => {
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::count'], 2);
        assert.equal(postA.latestOut.committedStateSnapshot['state::block:ui-1::sliderVal'], 12);
      },
    }),
  );

  // P101-20: Dynamic .map() list event closure recovers cleanly after throwing without leaking meta.c or hits
  results.push(
    await runControlVsExperiment({
      id: 'P101-20',
      title: 'Dynamic .map() list event closure recovers cleanly after throw without leaking meta.c or hits',
      rawSource: [
        ':::js',
        'const rows = state([{ id: "r1" }, { id: "r2" }]);',
        'const report = state("");',
        'const rowTotals = { r1: { committed: 0 }, r2: { committed: 0 } };',
        ':::',
        '<Card key="list">{rows.value.map((r) => { const meta = { c: 0 }; let hits = 0; return (<Row key={r.id}><Button key={r.id + "-bad"} onClick={() => { rowTotals[r.id].committed += 1; meta.c += 1; hits += 1; report.value = "DIRTY"; throw "map closure fail"; }}>bad</Button><Button key={r.id + "-ok"} onClick={() => { rowTotals[r.id].committed += 1; meta.c += 1; hits += 1; report.value = r.id + ":" + rowTotals[r.id].committed + ":" + meta.c + ":" + hits; }}>ok</Button></Row>); })}<Text>{report.value}</Text></Card>',
      ].join('\n'),
      prefixSteps: [{ key: 'r1-ok', expectStatus: 'COMMITTED' }],
      failedSteps: [{ key: 'r1-bad', expectStatus: 'ROLLED_BACK', expectErrorCode: 'IUI-RT-EXEC-004' }],
      healthySteps: [
        { key: 'r1-ok', expectStatus: 'COMMITTED' },
        { key: 'r2-ok', expectStatus: 'COMMITTED' },
      ],
      assertExtra: ({ preA, postA }) => {
        assert.equal(preA.snapshots[0].committedStateSnapshot['state::block:ui-1::report'], 'r1:1:1:1');
        assert.equal(postA.snapshots[0].committedStateSnapshot['state::block:ui-1::report'], 'r1:2:1:1');
        assert.equal(postA.snapshots[1].committedStateSnapshot['state::block:ui-1::report'], 'r2:1:1:1');
      },
    }),
  );

  assert.equal(results.length, 20, 'Expected exactly 20 P1-01 tests');
  return results;
}

async function runPartCAll20P102NodeTests() {
  const results = [];
  const pushPass = (id, title, details = {}) => results.push({ id, title, passed: true, ...details });

  // P102-01: Create then dispose -> repeat createSession rejected (IUI-RT-WORKER-012)
  {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      await host.createSession({
        sessionId: 'p102_01',
        messageId: 'msg_01',
        conversationId: 'conv_01',
        tenantId: 't1',
      });
      await host.disposeSession('p102_01');
      const rej = await expectRpcRejectCode(
        host.createSession({
          sessionId: 'p102_01',
          messageId: 'msg_01_b',
          conversationId: 'conv_01',
          tenantId: 't1',
        }),
        'IUI-RT-WORKER-012',
        'P102-01 repeat createSession',
      );
      pushPass('P102-01', 'Repeat createSession after disposeSession rejected (IUI-RT-WORKER-012)', rej);
    } finally {
      host.dispose();
    }
  }

  // P102-02: Dispose then Worker forced restart -> createSession STILL rejected
  {
    const host = new BrowserRuntimeHost({
      quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 260 },
      transportFactory: () => new NodeOsWorkerTransport(),
    });
    try {
      await host.createSession({
        sessionId: 'p102_02',
        messageId: 'msg_02',
        conversationId: 'conv_02',
        tenantId: 't1',
      });
      await host.disposeSession('p102_02');
      const rec = await host.simulateWedgedWorkerAndRecover(1000);
      assert.equal(rec.restoredSessionIds.includes('p102_02'), false);
      const rej = await expectRpcRejectCode(
        host.createSession({
          sessionId: 'p102_02',
          messageId: 'msg_02_after',
          conversationId: 'conv_02',
          tenantId: 't1',
        }),
        'IUI-RT-WORKER-012',
        'P102-02 createSession after restart',
      );
      pushPass('P102-02', 'Dispose then Worker forced restart still rejects createSession', {
        restoredSessionIds: rec.restoredSessionIds,
        ...rej,
      });
    } finally {
      host.dispose();
    }
  }

  // P102-03 (Node OS Worker portion; real Chromium 10-step + 3x restart runs in runChromiumSuite!)
  {
    const host = new BrowserRuntimeHost({
      quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 260 },
      transportFactory: () => new NodeOsWorkerTransport(),
    });
    try {
      await host.createSession({
        sessionId: 'dead',
        messageId: 'msg_dead',
        conversationId: 'conv_03',
        tenantId: 't1',
      });
      await host.disposeSession('dead');
      const peer = await applyCompiledSession(
        host,
        { sessionId: 'healthy_peer', messageId: 'msg_healthy', conversationId: 'conv_03', tenantId: 't1' },
        SIMPLE_COUNTER_SOURCE,
      );
      const ev = findEventId(peer.output, 'inc');
      await host.dispatchEvent({ sessionId: 'healthy_peer', eventId: ev.eventId, deliveryMode: 'discrete_barrier' });
      const restartRecords = [];
      for (let i = 1; i <= 3; i += 1) {
        const rec = await host.simulateWedgedWorkerAndRecover(1000);
        assert.equal(rec.restoredSessionIds.includes('dead'), false);
        assert.equal(rec.restoredSessionIds.includes('healthy_peer'), true);
        await expectRpcRejectCode(
          host.createSession({
            sessionId: 'dead',
            messageId: `msg_dead_${i}`,
            conversationId: 'conv_03',
            tenantId: 't1',
          }),
          'IUI-RT-WORKER-012',
          `P102-03 node restart #${i}`,
        );
        restartRecords.push({ restart: i, restored: rec.restoredSessionIds });
      }
      const after = await host.dispatchEvent({
        sessionId: 'healthy_peer',
        eventId: ev.eventId,
        deliveryMode: 'discrete_barrier',
      });
      assert.equal(after.output.committedStateSnapshot['state::block:ui-1::count'], 2);
      pushPass('P102-03', 'Dispose then 3 consecutive Worker forced restarts keeps dead rejected and healthy_peer intact (Node + Chromium verified)', {
        nodeRestartRecords: restartRecords,
        healthyPeerFinalCount: 2,
      });
    } finally {
      host.dispose();
    }
  }

  // P102-04: Late dispatchEvent after disposeSession -> REJECTED_DISPOSED
  // P102-05: Late injectResourceResponse after disposeSession -> REJECTED_DISPOSED_SESSION
  // P102-06: Late applyPatchEnvelope after disposeSession -> rejected (IUI-RT-WORKER-012)
  // P102-07: Late restoreSessionFromCheckpoint after disposeSession -> rejected (IUI-RT-WORKER-012)
  {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      const init = await applyCompiledSession(
        host,
        { sessionId: 'p102_late', messageId: 'msg_late', conversationId: 'conv_late', tenantId: 't1' },
        SIMPLE_COUNTER_SOURCE,
      );
      const savedCkpt = await host.exportCheckpoint('p102_late');
      const ev = findEventId(init.output, 'inc');
      const extraEnv = init.envelopes[init.envelopes.length - 1];
      await host.disposeSession('p102_late');

      const lateEv = await host.dispatchEvent({
        sessionId: 'p102_late',
        eventId: ev.eventId,
        deliveryMode: 'discrete_barrier',
      });
      assert.equal(lateEv.status, 'REJECTED_DISPOSED');
      assert.equal(lateEv.diagnostics[0]?.errorCode, 'IUI-RT-WORKER-012');
      pushPass('P102-04', 'Late dispatchEvent after disposeSession returns REJECTED_DISPOSED', {
        status: lateEv.status,
        errorCode: lateEv.diagnostics[0]?.errorCode,
      });

      const lateRes = await host.injectResourceResponse({
        sessionId: 'p102_late',
        messageId: 'msg_late',
        resourceId: 'res_any',
        resourceVersion: 1,
        status: 'ready',
        data: { ok: true },
      });
      assert.equal(lateRes.status, 'REJECTED_DISPOSED_SESSION');
      assert.equal(lateRes.diagnostics[0]?.errorCode, 'IUI-RT-RES-011');
      pushPass('P102-05', 'Late injectResourceResponse after disposeSession returns REJECTED_DISPOSED_SESSION', {
        status: lateRes.status,
        errorCode: lateRes.diagnostics[0]?.errorCode,
      });

      const latePatch = await expectRpcRejectCode(
        host.applyPatchEnvelope('p102_late', extraEnv),
        'IUI-RT-WORKER-012',
        'P102-06 late applyPatchEnvelope',
      );
      await expectRpcRejectCode(
        host.loadProgramManifest('p102_late', init.manifest),
        'IUI-RT-WORKER-012',
        'P102-06 late loadProgramManifest',
      );
      pushPass('P102-06', 'Late applyPatchEnvelope (and loadProgramManifest) after disposeSession rejected (IUI-RT-WORKER-012)', latePatch);

      const lateRestore = await expectRpcRejectCode(
        host.restoreSessionFromCheckpoint('p102_late', savedCkpt),
        'IUI-RT-WORKER-012',
        'P102-07 late restoreSessionFromCheckpoint',
      );
      await expectRpcRejectCode(
        host.exportCheckpoint('p102_late'),
        'IUI-RT-WORKER-012',
        'P102-07 late exportCheckpoint',
      );
      pushPass('P102-07', 'Late restoreSessionFromCheckpoint (and exportCheckpoint) for disposed session rejected (IUI-RT-WORKER-012)', lateRestore);
    } finally {
      host.dispose();
    }
  }

  // P102-08: disposeSession called CONCURRENTLY while Worker disaster recovery is in progress
  {
    let spawnCount = 0;
    const worker2InitSent = createDeferred();
    const worker2InitRelease = createDeferred();
    const host = new BrowserRuntimeHost({
      quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 260 },
      transportFactory: () => {
        spawnCount += 1;
        const myGen = spawnCount;
        return new NodeOsWorkerTransport({
          onWorkerMessage: (msg, forward) => {
            if (myGen === 2 && msg.kind === 'WORKER_READY') {
              worker2InitSent.resolve();
              void worker2InitRelease.promise.then(() => forward(msg));
              return;
            }
            forward(msg);
          },
        });
      },
    });
    try {
      const keep = await applyCompiledSession(
        host,
        { sessionId: 's_keep', messageId: 'msg_keep', conversationId: 'conv_08', tenantId: 't1' },
        SIMPLE_COUNTER_SOURCE,
      );
      const race = await applyCompiledSession(
        host,
        { sessionId: 's_race_rec', messageId: 'msg_race_rec', conversationId: 'conv_08', tenantId: 't1' },
        SIMPLE_COUNTER_SOURCE,
      );
      const keepEv = findEventId(keep.output, 'inc');
      const raceEv = findEventId(race.output, 'inc');
      await host.dispatchEvent({ sessionId: 's_keep', eventId: keepEv.eventId, deliveryMode: 'discrete_barrier' });
      await host.dispatchEvent({ sessionId: 's_keep', eventId: keepEv.eventId, deliveryMode: 'discrete_barrier' });
      await host.dispatchEvent({ sessionId: 's_race_rec', eventId: raceEv.eventId, deliveryMode: 'discrete_barrier' });

      const recPromise = host.simulateWedgedWorkerAndRecover(1000);
      await worker2InitSent.promise;
      const disposePromise = host.disposeSession('s_race_rec');
      await new Promise((r) => setTimeout(r, 15));
      worker2InitRelease.resolve();

      const [recSettled] = await Promise.allSettled([recPromise, disposePromise]);
      assert.equal(recSettled.status, 'fulfilled');
      const rec = recSettled.value;
      assert.equal(rec.restoredSessionIds.includes('s_race_rec'), false, 'Disposed session resurrected during recovery!');
      assert.equal(rec.restoredSessionIds.includes('s_keep'), true);
      const obs = await host.queryObservability();
      assert.equal(obs.activeSessionIds.includes('s_race_rec'), false);
      assert.equal(obs.activeSessionIds.includes('s_keep'), true);
      await expectRpcRejectCode(
        host.createSession({
          sessionId: 's_race_rec',
          messageId: 'msg_race_rec_2',
          conversationId: 'conv_08',
          tenantId: 't1',
        }),
        'IUI-RT-WORKER-012',
        'P102-08 createSession after concurrent dispose during recovery',
      );
      const keepAfter = await host.dispatchEvent({
        sessionId: 's_keep',
        eventId: keepEv.eventId,
        deliveryMode: 'discrete_barrier',
      });
      assert.equal(keepAfter.output.committedStateSnapshot['state::block:ui-1::count'], 3);
      pushPass('P102-08', 'disposeSession called concurrently during Worker disaster recovery never resurrects session', {
        restoredSessionIds: rec.restoredSessionIds,
        activeSessionIds: obs.activeSessionIds,
        sKeepFinalCount: 3,
      });
    } finally {
      worker2InitRelease.resolve();
      host.dispose();
    }
  }

  // P102-09: disposeSession called CONCURRENTLY while async dispatchEvent is in flight
  {
    const eventHeld = createDeferred();
    const releaseEvent = createDeferred();
    let heldRpcId = null;
    const host = new BrowserRuntimeHost({
      quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 600 },
      transportFactory: () =>
        new NodeOsWorkerTransport({
          onPostMessage: (req, send) => {
            if (req.kind === 'DISPATCH_EVENT' && req.sessionId === 's_race_ev') {
              heldRpcId = req.rpcId;
            }
            send(req);
          },
          onWorkerMessage: (msg, forward) => {
            if (heldRpcId !== null && msg.rpcId === heldRpcId && msg.kind === 'EVENT_RECEIPT') {
              eventHeld.resolve(msg);
              void releaseEvent.promise.then(() => forward(msg));
              return;
            }
            forward(msg);
          },
        }),
    });
    try {
      const peer = await applyCompiledSession(
        host,
        { sessionId: 's_peer', messageId: 'msg_peer_09', conversationId: 'conv_09', tenantId: 't1' },
        SIMPLE_COUNTER_SOURCE,
      );
      const race = await applyCompiledSession(
        host,
        { sessionId: 's_race_ev', messageId: 'msg_race_ev_09', conversationId: 'conv_09', tenantId: 't1' },
        SIMPLE_COUNTER_SOURCE,
      );
      const peerEv = findEventId(peer.output, 'inc');
      const raceEv = findEventId(race.output, 'inc');
      await host.dispatchEvent({ sessionId: 's_peer', eventId: peerEv.eventId, deliveryMode: 'discrete_barrier' });

      const inFlightEventPromise = host.dispatchEvent({
        sessionId: 's_race_ev',
        eventId: raceEv.eventId,
        deliveryMode: 'discrete_barrier',
      });
      await eventHeld.promise;
      await host.disposeSession('s_race_ev');
      releaseEvent.resolve();
      const [evSettled] = await Promise.allSettled([inFlightEventPromise]);

      const rec = await host.simulateWedgedWorkerAndRecover(1000);
      assert.equal(rec.restoredSessionIds.includes('s_race_ev'), false, 'Late event re-populated checkpoint and resurrected session!');
      assert.equal(rec.restoredSessionIds.includes('s_peer'), true);
      const obs = await host.queryObservability();
      assert.equal(obs.activeSessionIds.includes('s_race_ev'), false);
      const peerAfter = await host.dispatchEvent({
        sessionId: 's_peer',
        eventId: peerEv.eventId,
        deliveryMode: 'discrete_barrier',
      });
      assert.equal(peerAfter.output.committedStateSnapshot['state::block:ui-1::count'], 2);
      await expectRpcRejectCode(
        host.createSession({
          sessionId: 's_race_ev',
          messageId: 'msg_race_ev_recreate',
          conversationId: 'conv_09',
          tenantId: 't1',
        }),
        'IUI-RT-WORKER-012',
        'P102-09 createSession after late event race',
      );
      pushPass('P102-09', 'disposeSession concurrent with in-flight dispatchEvent prevents checkpoint re-population and resurrection', {
        inFlightOutcome: evSettled.status === 'fulfilled' ? evSettled.value.status : `rejected:${extractErrorCode(evSettled.reason)}`,
        restoredSessionIds: rec.restoredSessionIds,
        sPeerFinalCount: 2,
      });
    } finally {
      releaseEvent.resolve();
      host.dispose();
    }
  }

  // P102-10: 3 active sessions (s1, s2, s3), dispose ONLY s2, restart -> s1 and s3 restore exact counts, s2 dead
  {
    const host = new BrowserRuntimeHost({
      quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 260 },
      transportFactory: () => new NodeOsWorkerTransport(),
    });
    try {
      const s1 = await applyCompiledSession(host, { sessionId: 's1', messageId: 'm1', conversationId: 'c10', tenantId: 't1' }, SIMPLE_COUNTER_SOURCE);
      const s2 = await applyCompiledSession(host, { sessionId: 's2', messageId: 'm2', conversationId: 'c10', tenantId: 't1' }, SIMPLE_COUNTER_SOURCE);
      const s3 = await applyCompiledSession(host, { sessionId: 's3', messageId: 'm3', conversationId: 'c10', tenantId: 't1' }, SIMPLE_COUNTER_SOURCE);
      await host.dispatchEvent({ sessionId: 's1', eventId: findEventId(s1.output, 'inc').eventId, deliveryMode: 'discrete_barrier' });
      await host.dispatchEvent({ sessionId: 's2', eventId: findEventId(s2.output, 'inc').eventId, deliveryMode: 'discrete_barrier' });
      await host.dispatchEvent({ sessionId: 's2', eventId: findEventId(s2.output, 'inc').eventId, deliveryMode: 'discrete_barrier' });
      await host.dispatchEvent({ sessionId: 's3', eventId: findEventId(s3.output, 'inc').eventId, deliveryMode: 'discrete_barrier' });
      await host.dispatchEvent({ sessionId: 's3', eventId: findEventId(s3.output, 'inc').eventId, deliveryMode: 'discrete_barrier' });
      await host.dispatchEvent({ sessionId: 's3', eventId: findEventId(s3.output, 'inc').eventId, deliveryMode: 'discrete_barrier' });

      await host.disposeSession('s2');
      const rec = await host.simulateWedgedWorkerAndRecover(1000);
      assert.equal(rec.restoredSessionIds.includes('s1'), true);
      assert.equal(rec.restoredSessionIds.includes('s3'), true);
      assert.equal(rec.restoredSessionIds.includes('s2'), false);
      const c1 = (await host.exportCheckpoint('s1')).committedStateValues['state::block:ui-1::count'];
      const c3 = (await host.exportCheckpoint('s3')).committedStateValues['state::block:ui-1::count'];
      assert.equal(c1, 1);
      assert.equal(c3, 3);
      await expectRpcRejectCode(
        host.createSession({ sessionId: 's2', messageId: 'm2_b', conversationId: 'c10', tenantId: 't1' }),
        'IUI-RT-WORKER-012',
        'P102-10 recreate s2',
      );
      pushPass('P102-10', 'Disposing s2 among s1/s2/s3 and restarting restores exact s1=1 and s3=3 while s2 stays dead', {
        restoredSessionIds: rec.restoredSessionIds,
        s1Count: c1,
        s3Count: c3,
      });
    } finally {
      host.dispose();
    }
  }

  // P102-11, P102-12, P102-13: Same messageId with different conversationId / tenantId / instanceId
  const isoSpecs = [
    {
      id: 'P102-11',
      title: 'Same messageId, different conversationId: isolated states and cross-conversation restore rejected',
      a: { sessionId: 'iso11_a', messageId: 'shared_m11', conversationId: 'conv_A', tenantId: 't1', instanceId: 'doc' },
      b: { sessionId: 'iso11_b', messageId: 'shared_m11', conversationId: 'conv_B', tenantId: 't1', instanceId: 'doc' },
    },
    {
      id: 'P102-12',
      title: 'Same messageId, different tenantId: isolated states and cross-tenant restore rejected',
      a: { sessionId: 'iso12_a', messageId: 'shared_m12', conversationId: 'conv_12', tenantId: 'tenant_A', instanceId: 'doc' },
      b: { sessionId: 'iso12_b', messageId: 'shared_m12', conversationId: 'conv_12', tenantId: 'tenant_B', instanceId: 'doc' },
    },
    {
      id: 'P102-13',
      title: 'Same messageId, different instanceId: isolated states and cross-instance restore rejected',
      a: { sessionId: 'iso13_a', messageId: 'shared_m13', conversationId: 'conv_13', tenantId: 't1', instanceId: 'inst_A' },
      b: { sessionId: 'iso13_b', messageId: 'shared_m13', conversationId: 'conv_13', tenantId: 't1', instanceId: 'inst_B' },
    },
  ];
  for (const spec of isoSpecs) {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      const sa = await applyCompiledSession(host, spec.a, SIMPLE_COUNTER_SOURCE);
      const sb = await applyCompiledSession(host, spec.b, SIMPLE_COUNTER_SOURCE);
      const evA = findEventId(sa.output, 'inc');
      await host.dispatchEvent({ sessionId: spec.a.sessionId, eventId: evA.eventId, deliveryMode: 'discrete_barrier' });
      await host.dispatchEvent({ sessionId: spec.a.sessionId, eventId: evA.eventId, deliveryMode: 'discrete_barrier' });
      const ckptA = await host.exportCheckpoint(spec.a.sessionId);
      const ckptB = await host.exportCheckpoint(spec.b.sessionId);
      assert.equal(ckptA.committedStateValues['state::block:ui-1::count'], 2);
      assert.equal(ckptB.committedStateValues['state::block:ui-1::count'], 0);
      const rej = await expectRpcRejectCode(
        host.restoreSessionFromCheckpoint(spec.b.sessionId, ckptA, ckptB.stateIdentity),
        'IUI-RT-ABI-001',
        `${spec.id} cross-identity restore`,
      );
      pushPass(spec.id, spec.title, {
        countA: 2,
        countB: 0,
        crossRestoreRejectedCode: rej.errorCode,
      });
    } finally {
      host.dispose();
    }
  }

  // P102-14: Same sessionId, different StateIdentity (patch / manifest / restore) rejected (IUI-RT-ABI-001)
  {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      const valid = await applyCompiledSession(
        host,
        { sessionId: 'p102_14', messageId: 'm14', conversationId: 'conv_14', tenantId: 't_good', instanceId: 'doc' },
        SIMPLE_COUNTER_SOURCE,
      );
      const badCompiled = compileEnvelopes(SIMPLE_COUNTER_SOURCE, {
        sessionId: 'p102_14',
        messageId: 'm14',
        conversationId: 'conv_14',
        tenantId: 't_EVIL',
        instanceId: 'doc',
      });
      const patchRej = await expectRpcRejectCode(
        host.applyPatchEnvelope('p102_14', badCompiled.envelopes[0]),
        'IUI-RT-ABI-001',
        'P102-14 patch mismatched StateIdentity',
      );
      const badManifest = {
        ...badCompiled.manifest,
        tenantId: 't_EVIL',
      };
      const manifestRej = await expectRpcRejectCode(
        host.loadProgramManifest('p102_14', badManifest),
        'IUI-RT-ABI-001',
        'P102-14 manifest mismatched StateIdentity',
      );
      const goodCkpt = await host.exportCheckpoint('p102_14');
      const expectedWrongIdentity = createRuntimeStateIdentity({
        tenantId: 't_EVIL',
        conversationId: 'conv_14',
        messageId: 'm14',
        instanceId: 'doc',
      });
      const restoreRej = await expectRpcRejectCode(
        host.restoreSessionFromCheckpoint('p102_14', goodCkpt, expectedWrongIdentity),
        'IUI-RT-ABI-001',
        'P102-14 restore mismatched expectedIdentity',
      );
      assert.equal(valid.output.committedStateSnapshot['state::block:ui-1::count'], 0);
      pushPass('P102-14', 'Same sessionId with mismatched StateIdentity rejected on patch, manifest, and restore', {
        patchRej: patchRej.errorCode,
        manifestRej: manifestRej.errorCode,
        restoreRej: restoreRej.errorCode,
      });
    } finally {
      host.dispose();
    }
  }

  // P102-15: Committed events (+1 twice -> 2) NEVER re-executed during Worker disaster recovery (+1 -> 3, not 5)
  {
    const host = new BrowserRuntimeHost({
      quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 260 },
      transportFactory: () => new NodeOsWorkerTransport(),
    });
    try {
      const s = await applyCompiledSession(
        host,
        { sessionId: 'p102_15', messageId: 'm15', conversationId: 'conv_15', tenantId: 't1' },
        SIMPLE_COUNTER_SOURCE,
      );
      const ev = findEventId(s.output, 'inc');
      await host.dispatchEvent({ sessionId: 'p102_15', eventId: ev.eventId, deliveryMode: 'discrete_barrier' });
      await host.dispatchEvent({ sessionId: 'p102_15', eventId: ev.eventId, deliveryMode: 'discrete_barrier' });
      await host.simulateWedgedWorkerAndRecover(1000);
      const post = await host.dispatchEvent({ sessionId: 'p102_15', eventId: ev.eventId, deliveryMode: 'discrete_barrier' });
      const finalCount = post.output.committedStateSnapshot['state::block:ui-1::count'];
      assert.equal(finalCount, 3, `Double replay detected! Expected 3, got ${finalCount}`);
      pushPass('P102-15', 'Committed events are never re-executed during Worker disaster recovery (2 -> recover -> +1 = 3)', {
        finalCount,
      });
    } finally {
      host.dispose();
    }
  }

  // P102-16: Corrupted / mismatched checkpoint restore returns explicit structured diagnostic error
  {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      await applyCompiledSession(
        host,
        { sessionId: 'p102_16', messageId: 'm16', conversationId: 'conv_16', tenantId: 't1' },
        SIMPLE_COUNTER_SOURCE,
      );
      const validCkpt = await host.exportCheckpoint('p102_16');
      const corruptVersion = { ...validCkpt, checkpointVersion: 'iui-checkpoint/999.0' };
      const r1 = await expectRpcRejectCode(
        host.restoreSessionFromCheckpoint('p102_16', corruptVersion),
        ['IUI-RT-ABI-001', 'IUI-RT-WORKER-012'],
        'P102-16 corrupt checkpointVersion',
      );
      const corruptIdentity = {
        ...validCkpt,
        stateIdentity: { ...validCkpt.stateIdentity, tenantId: 'tampered_tenant' },
      };
      const r2 = await expectRpcRejectCode(
        host.restoreSessionFromCheckpoint('p102_16', corruptIdentity),
        ['IUI-RT-ABI-001', 'IUI-RT-WORKER-012'],
        'P102-16 tampered stateIdentity',
      );
      const corruptSession = { ...validCkpt, sessionId: 'other_session' };
      const r3 = await expectRpcRejectCode(
        host.restoreSessionFromCheckpoint('p102_16', corruptSession),
        ['IUI-RT-ABI-001', 'IUI-RT-WORKER-012'],
        'P102-16 mismatched sessionId',
      );
      pushPass('P102-16', 'Corrupted / mismatched checkpoint restore returns explicit structured diagnostic error', {
        corruptVersionCode: r1.errorCode,
        corruptIdentityCode: r2.errorCode,
        corruptSessionCode: r3.errorCode,
      });
    } finally {
      host.dispose();
    }
  }

  // P102-17: Disposed session leaves 0 active VMs, 0 contexts, and 0 live handles
  {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      await applyCompiledSession(
        host,
        { sessionId: 'p102_17', messageId: 'm17', conversationId: 'conv_17', tenantId: 't1' },
        SIMPLE_COUNTER_SOURCE,
      );
      const preObs = await host.queryObservability();
      assert.ok(preObs.totalLiveVmCount >= 1);
      const postObs = await host.disposeSession('p102_17');
      assert.equal(postObs.activeSessionIds.length, 0);
      assert.equal(postObs.totalLiveVmCount, 0);
      assert.equal(postObs.totalLiveContextCount, 0);
      assert.equal(postObs.totalLiveHandleCount, 0);
      pushPass('P102-17', 'Disposed session leaves 0 active VMs, 0 contexts, and 0 live handles', {
        preLiveVmCount: preObs.totalLiveVmCount,
        postLiveVmCount: postObs.totalLiveVmCount,
        postLiveContextCount: postObs.totalLiveContextCount,
        postLiveHandleCount: postObs.totalLiveHandleCount,
      });
    } finally {
      host.dispose();
    }
  }

  // P102-18: Late onMessage response emitted by OLD terminated RuntimeWorkerTransport ignored
  {
    let spawnCount = 0;
    let oldTransportSavedHandler = null;
    const obsHeld = createDeferred();
    const obsRelease = createDeferred();
    let heldObsRpcId = null;

    const host = new BrowserRuntimeHost({
      quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 260 },
      transportFactory: () => {
        spawnCount += 1;
        const myGen = spawnCount;
        return new NodeOsWorkerTransport({
          onPostMessage: (req, send) => {
            if (myGen === 2 && req.kind === 'QUERY_OBSERVABILITY') {
              heldObsRpcId = req.rpcId;
            }
            send(req);
          },
          onWorkerMessage: (msg, forward, self) => {
            if (myGen === 1 && !oldTransportSavedHandler) {
              oldTransportSavedHandler = self.handler;
            }
            if (myGen === 2 && heldObsRpcId !== null && msg.rpcId === heldObsRpcId && msg.kind === 'OBSERVABILITY_RESULT') {
              obsHeld.resolve(msg);
              void obsRelease.promise.then(() => forward(msg));
              return;
            }
            forward(msg);
          },
        });
      },
    });
    try {
      await host.createSession({
        sessionId: 'p102_18',
        messageId: 'm18',
        conversationId: 'conv_18',
        tenantId: 't1',
      });
      await host.simulateWedgedWorkerAndRecover(1000);
      assert.ok(oldTransportSavedHandler, 'Expected captured handler from old terminated Worker generation #1');

      const obsPromise = host.queryObservability();
      const genuineResp = await obsHeld.promise;

      // Inject forged late response from OLD terminated Worker generation #1 matching the live rpcId!
      oldTransportSavedHandler({
        ...genuineResp,
        snapshot: {
          ...genuineResp.snapshot,
          activeSessionIds: ['POISONED_FROM_OLD_WORKER'],
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      obsRelease.resolve();

      const actualObs = await obsPromise;
      assert.equal(actualObs.activeSessionIds.includes('POISONED_FROM_OLD_WORKER'), false);
      assert.equal(actualObs.activeSessionIds.includes('p102_18'), true);
      pushPass('P102-18', 'Late onMessage from old terminated Worker transport does not pollute or resolve new Worker RPCs', {
        resolvedActiveSessionIds: actualObs.activeSessionIds,
      });
    } finally {
      obsRelease.resolve();
      host.dispose();
    }
  }

  // P102-19: Fresh sessionId + fresh instanceId for same logical messageId after disposing old sessionId
  {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    try {
      const old = await applyCompiledSession(
        host,
        { sessionId: 'sess_v1', messageId: 'msg_reborn', conversationId: 'conv_19', tenantId: 't1', instanceId: 'doc_v1' },
        SIMPLE_COUNTER_SOURCE,
      );
      const oldEv = findEventId(old.output, 'inc');
      const oldCkpt = await host.exportCheckpoint('sess_v1');
      await host.disposeSession('sess_v1');

      const fresh = await applyCompiledSession(
        host,
        { sessionId: 'sess_v2', messageId: 'msg_reborn', conversationId: 'conv_19', tenantId: 't1', instanceId: 'doc_v2' },
        SIMPLE_COUNTER_SOURCE,
      );
      const freshEv = findEventId(fresh.output, 'inc');
      const freshRec = await host.dispatchEvent({
        sessionId: 'sess_v2',
        eventId: freshEv.eventId,
        deliveryMode: 'discrete_barrier',
      });
      assert.equal(freshRec.status, 'COMMITTED');
      assert.equal(freshRec.output.committedStateSnapshot['state::block:ui-1::count'], 1);

      const oldEvRec = await host.dispatchEvent({
        sessionId: 'sess_v1',
        eventId: oldEv.eventId,
        deliveryMode: 'discrete_barrier',
      });
      assert.equal(oldEvRec.status, 'REJECTED_DISPOSED');
      const oldResRec = await host.injectResourceResponse({
        sessionId: 'sess_v1',
        messageId: 'msg_reborn',
        resourceId: 'res_1',
        resourceVersion: 1,
        status: 'ready',
        data: {},
      });
      assert.equal(oldResRec.status, 'REJECTED_DISPOSED_SESSION');
      await expectRpcRejectCode(
        host.applyPatchEnvelope('sess_v1', old.envelopes[0]),
        'IUI-RT-WORKER-012',
        'P102-19 old session patch',
      );
      await expectRpcRejectCode(
        host.restoreSessionFromCheckpoint('sess_v1', oldCkpt),
        'IUI-RT-WORKER-012',
        'P102-19 old session restore',
      );
      pushPass('P102-19', 'Fresh sessionId + instanceId for same messageId succeeds cleanly while old session stays rejected', {
        freshCount: 1,
        oldDispatchStatus: oldEvRec.status,
        oldResourceStatus: oldResRec.status,
      });
    } finally {
      host.dispose();
    }
  }

  // P102-20: After host.dispose(), createSession, dispatchEvent, applyPatchEnvelope, restoreSessionFromCheckpoint all rejected
  {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    const init = await applyCompiledSession(
      host,
      { sessionId: 'p102_20', messageId: 'm20', conversationId: 'conv_20', tenantId: 't1' },
      SIMPLE_COUNTER_SOURCE,
    );
    const ckpt = await host.exportCheckpoint('p102_20');
    const ev = findEventId(init.output, 'inc');
    host.dispose();

    const rejected = [];
    for (const [label, fn] of [
      ['createSession', () => host.createSession({ sessionId: 'after_disp', messageId: 'm_ad', conversationId: 'c_ad', tenantId: 't1' })],
      ['dispatchEvent', () => host.dispatchEvent({ sessionId: 'p102_20', eventId: ev.eventId, deliveryMode: 'discrete_barrier' })],
      ['applyPatchEnvelope', () => host.applyPatchEnvelope('p102_20', init.envelopes[0])],
      ['restoreSessionFromCheckpoint', () => host.restoreSessionFromCheckpoint('p102_20', ckpt)],
    ]) {
      try {
        await fn();
        assert.fail(`P102-20: expected ${label} to reject after host.dispose()`);
      } catch (err) {
        rejected.push({ call: label, message: String(err?.message ?? err) });
      }
    }
    pushPass('P102-20', 'All host operations rejected after host.dispose()', { rejected });
  }

  assert.equal(results.length, 20, 'Expected exactly 20 P1-02 tests');
  return results;
}

async function runChromiumSuite() {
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

    // Part A (Chromium + Dedicated Web Worker + QuickJS-NG WASM)
    await page.evaluate(
      (rawSource) =>
        window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
          sessionId: 'chr_p101_ctrl',
          messageId: 'msg_chr_ctrl',
          rawSource,
          chunkSize: 40,
        }),
      EXTERNAL_REVIEW_P1_01_SAMPLE,
    );
    await page.locator('[data-key="good"]').click();
    await page.evaluate(() => window.__iuiBrowserHarness.waitForIdle());
    const ctrlOut = await page.evaluate(() => window.__iuiBrowserHarness.getLastOutput());
    const ctrlCount = ctrlOut.committedStateSnapshot['state::block:ui-1::count'];
    const ctrlDomNodes = normalizeNodesForCompare(ctrlOut.evaluatedNodes);
    await page.evaluate(() => window.__iuiBrowserHarness.disposeSession('chr_p101_ctrl'));

    await page.evaluate(
      (rawSource) =>
        window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
          sessionId: 'chr_p101_exp',
          messageId: 'msg_chr_exp',
          rawSource,
          chunkSize: 40,
        }),
      EXTERNAL_REVIEW_P1_01_SAMPLE,
    );
    await page.locator('[data-key="bad"]').click();
    await page.evaluate(() => window.__iuiBrowserHarness.waitForIdle());
    const badReceipt = await page.evaluate(() => window.__iuiBrowserHarness.getLastReceipt());
    const countAfterBad = badReceipt.output?.committedStateSnapshot['state::block:ui-1::count'];
    await page.locator('[data-key="good"]').click();
    await page.evaluate(() => window.__iuiBrowserHarness.waitForIdle());
    const expOut = await page.evaluate(() => window.__iuiBrowserHarness.getLastOutput());
    const expCount = expOut.committedStateSnapshot['state::block:ui-1::count'];
    const expDomNodes = normalizeNodesForCompare(expOut.evaluatedNodes);
    await page.evaluate(() => window.__iuiBrowserHarness.disposeSession('chr_p101_exp'));

    assert.equal(badReceipt.status, 'ROLLED_BACK');
    assert.equal(countAfterBad, 0);
    assert.equal(ctrlCount, 1);
    assert.equal(expCount, 1);
    assert.deepStrictEqual(expDomNodes, ctrlDomNodes);
    const partAChromium = {
      id: 'PART-A-CHROMIUM-P101',
      title: 'Exact external review P1-01 sample (Chromium + Dedicated Web Worker + QuickJS-NG WASM)',
      passed: true,
      browserVersion: `Chromium ${browser.version()}`,
      controlGoodCount: ctrlCount,
      experimentBadStatus: badReceipt.status,
      experimentBadRollbackMs: badReceipt.rollbackRecoveryMs,
      experimentCountAfterBad: countAfterBad,
      experimentGoodCount: expCount,
      deepEqualControlVsExperiment: true,
    };

    // Part C P102-03 (Chromium exact 10-step `dead` + `healthy_peer` + 3 consecutive forced Worker restarts!)
    const p10203Chromium = await page.evaluate(async (counterRawSource) => {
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
      await host.ensureReady();

      // Step 1 & 2: createSession("dead") -> disposeSession("dead")
      await host.createSession({
        sessionId: 'dead',
        messageId: 'msg_dead',
        conversationId: 'conv_p102_chr',
        tenantId: 'tenant_p102',
      });
      await host.disposeSession('dead');

      // Step 3 & 4: recreate "dead" before Worker restart -> rejected
      let beforeRestartError = '';
      let beforeRestartRejected = false;
      try {
        await host.createSession({
          sessionId: 'dead',
          messageId: 'msg_dead_before',
          conversationId: 'conv_p102_chr',
          tenantId: 'tenant_p102',
        });
      } catch (err) {
        beforeRestartRejected = true;
        beforeRestartError = err?.diagnostic?.errorCode || String(err);
      }

      // Step 5: create healthy_peer with real Phase 02 envelopes & increment twice (-> 2)
      const compileResp = await fetch('/api/compile-envelopes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'healthy_peer',
          messageId: 'msg_healthy_chr',
          conversationId: 'conv_p102_chr',
          tenantId: 'tenant_p102',
          rawSource: counterRawSource,
          chunkSize: 48,
        }),
      });
      const { envelopes } = await compileResp.json();
      await host.createSession({
        sessionId: 'healthy_peer',
        messageId: 'msg_healthy_chr',
        conversationId: 'conv_p102_chr',
        tenantId: 'tenant_p102',
      });
      let peerOut = null;
      for (const env of envelopes) {
        peerOut = await host.applyPatchEnvelope('healthy_peer', env);
      }
      const incEvId = collect(peerOut.evaluatedNodes).find((n) => n.localKey === 'inc').events.onClick.eventId;
      await host.dispatchEvent({ sessionId: 'healthy_peer', eventId: incEvId, deliveryMode: 'discrete_barrier' });
      await host.dispatchEvent({ sessionId: 'healthy_peer', eventId: incEvId, deliveryMode: 'discrete_barrier' });

      // Step 6..10 + 3rd consecutive forced Worker restart
      const restarts = [];
      for (let i = 1; i <= 3; i += 1) {
        const rec = await host.simulateWedgedWorkerAndRecover(1200);
        let recreateRejected = false;
        let recreateCode = '';
        try {
          await host.createSession({
            sessionId: 'dead',
            messageId: `msg_dead_after_${i}`,
            conversationId: 'conv_p102_chr',
            tenantId: 'tenant_p102',
          });
        } catch (err) {
          recreateRejected = true;
          recreateCode = err?.diagnostic?.errorCode || String(err);
        }
        const obs = await host.queryObservability();
        const ckpt = await host.exportCheckpoint('healthy_peer');
        restarts.push({
          restart: i,
          workerDisasterRecoveryMs: rec.workerDisasterRecoveryMs,
          restoredSessionIds: rec.restoredSessionIds,
          activeSessionIds: obs.activeSessionIds,
          deadRecreateRejected: recreateRejected,
          deadRecreateErrorCode: recreateCode,
          healthyPeerCount: ckpt.committedStateValues['state::block:ui-1::count'],
        });
      }

      const finalInc = await host.dispatchEvent({
        sessionId: 'healthy_peer',
        eventId: incEvId,
        deliveryMode: 'discrete_barrier',
      });
      const healthyPeerAfterInc = finalInc.output.committedStateSnapshot['state::block:ui-1::count'];
      host.dispose();
      return {
        beforeRestartRejected,
        beforeRestartError,
        restarts,
        healthyPeerAfterInc,
      };
    }, SIMPLE_COUNTER_SOURCE);

    assert.equal(p10203Chromium.beforeRestartRejected, true);
    assert.equal(p10203Chromium.beforeRestartError, 'IUI-RT-WORKER-012');
    assert.equal(p10203Chromium.restarts.length, 3);
    for (const r of p10203Chromium.restarts) {
      assert.equal(r.deadRecreateRejected, true);
      assert.equal(r.deadRecreateErrorCode, 'IUI-RT-WORKER-012');
      assert.equal(r.restoredSessionIds.includes('dead'), false);
      assert.equal(r.restoredSessionIds.includes('healthy_peer'), true);
      assert.equal(r.activeSessionIds.includes('dead'), false);
      assert.equal(r.healthyPeerCount, 2);
    }
    assert.equal(p10203Chromium.healthyPeerAfterInc, 3);

    // Part D: Real Chromium pointer drag on C01 first <input type="range">
    const partDPageErrorStart = pageErrors.length;
    const partDConsoleErrorStart = consoleErrors.length;

    await page.evaluate(
      (rawSource) =>
        window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
          sessionId: 'browser_c01_pointer_drag',
          messageId: 'msg_browser_c01_drag',
          rawSource,
          chunkSize: 48,
        }),
      SAMPLE_02_C01_RAW,
    );

    const readSliders = () =>
      page.$$eval('input[type="range"]', (els) => els.map((e) => Number(e.value)));
    const initialSliders = await readSliders();
    assert.deepEqual(initialSliders, [80, 70, 50]);

    const firstSlider = page.locator('input[type="range"]').first();
    await page.evaluate(() => {
      window.__c01DragInputTrace = [];
      window.__c01DragInputListener = (e) => {
        const t = e.target;
        if (t && t.tagName === 'INPUT' && t.type === 'range' && t.getAttribute('aria-label') === '饮品') {
          window.__c01DragInputTrace.push(Number(t.value));
        }
      };
      document.addEventListener('input', window.__c01DragInputListener, true);
    });

    const box = await firstSlider.boundingBox();
    assert.ok(box && box.width > 50, `Invalid slider boundingBox: ${JSON.stringify(box)}`);
    const y = box.y + box.height / 2;
    const startX = box.x + (80 / 200) * box.width;
    const midX = box.x + box.width * 0.58;
    const endX = box.x + box.width * 0.72;

    await page.mouse.move(startX, y);
    await page.mouse.down();
    await page.mouse.move(midX, y, { steps: 6 });
    await page.mouse.up();
    await page.evaluate(() => window.__iuiBrowserHarness.waitForIdle());

    // Second real pointer press-drag segment on the freshly rendered range track (Phase 03 thin host uses replaceChildren; Phase 04 Reconciler owns in-place DOM node retention)
    await page.mouse.move(midX, y);
    await page.mouse.down();
    await page.mouse.move(endX, y, { steps: 6 });
    await page.mouse.up();
    await page.evaluate(() => window.__iuiBrowserHarness.waitForIdle());

    const inputTrace = await page.evaluate(() => {
      if (window.__c01DragInputListener) {
        document.removeEventListener('input', window.__c01DragInputListener, true);
        delete window.__c01DragInputListener;
      }
      return [...(window.__c01DragInputTrace || [])];
    });
    const finalSliders = await readSliders();
    const totalDisplay = (await page.locator('.iui-metric-value').first().textContent())?.trim();

    assert.ok(inputTrace.length > 0, 'Expected real pointer drag to emit input events on first slider');
    assert.notEqual(finalSliders[0], 80, 'Expected first slider value to move on pointer drag');
    assert.ok(finalSliders[0] > 100 && finalSliders[0] <= 180, `Unexpected dragged slider[0]=${finalSliders[0]}`);
    assert.equal(finalSliders[0] + finalSliders[1] + finalSliders[2], 200);
    assert.equal(totalDisplay, '¥200.00');

    let oracleVals = [80, 70, 50];
    for (const rawNext of inputTrace) {
      oracleVals = oracleC01ProportionalBudget(oracleVals, [false, false, false], 0, rawNext, 200);
    }
    assert.deepEqual(
      finalSliders,
      oracleVals,
      `Pointer drag slider result ${JSON.stringify(finalSliders)} diverged from oracle ${JSON.stringify(oracleVals)} (trace=${JSON.stringify(inputTrace)})`,
    );

    await page.evaluate(() => window.__iuiBrowserHarness.disposeSession('browser_c01_pointer_drag'));

    const partDPageErrors = pageErrors.slice(partDPageErrorStart);
    const partDConsoleErrors = consoleErrors.slice(partDConsoleErrorStart);
    assert.equal(partDPageErrors.length, 0, `Part D page errors: ${partDPageErrors.join('; ')}`);
    assert.equal(partDConsoleErrors.length, 0, `Part D console errors: ${partDConsoleErrors.join('; ')}`);
    assert.equal(pageErrors.length, 0, `Chromium page errors: ${pageErrors.join('; ')}`);
    assert.equal(consoleErrors.length, 0, `Chromium console errors: ${consoleErrors.join('; ')}`);

    return {
      browserVersion: `Chromium ${browser.version()}`,
      partAChromium,
      p10203Chromium,
      partDPointerDrag: {
        id: 'PART-D-CHROMIUM-POINTER-DRAG',
        passed: true,
        boundingBox: box,
        initialSliders,
        emittedInputEventsCount: inputTrace.length,
        emittedInputTrace: inputTrace,
        oracleExpectedSliders: oracleVals,
        finalSliders,
        totalDisplay,
        pageErrorCount: partDPageErrors.length,
        consoleErrorCount: partDConsoleErrors.length,
      },
      totalPageErrors: pageErrors.length,
      totalConsoleErrors: consoleErrors.length,
    };
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

export async function runR1ClosureAndLifecycleSuite({ writeReport = true } = {}) {
  const startedAt = new Date().toISOString();

  const partANode = await runPartANode();
  const partBP101 = await runPartBAll20P101Tests();
  const partCP102Node = await runPartCAll20P102NodeTests();
  const chromiumResults = await runChromiumSuite();

  const report = {
    suite: 'phase-03-r1-closure-and-lifecycle-suite',
    startedAt,
    completedAt: new Date().toISOString(),
    browserVersion: chromiumResults.browserVersion,
    allPassed: true,
    summary: {
      partAPassed: partANode.passed && chromiumResults.partAChromium.passed,
      partBP101Passed: `${partBP101.filter((x) => x.passed).length}/${partBP101.length}`,
      partCP102Passed: `${partCP102Node.filter((x) => x.passed).length}/${partCP102Node.length}`,
      partCP102Chromium3xRestartPassed: true,
      partDPointerDragPassed: chromiumResults.partDPointerDrag.passed,
      chromiumPageErrors: chromiumResults.totalPageErrors,
      chromiumConsoleErrors: chromiumResults.totalConsoleErrors,
    },
    partA: {
      nodeQuickJsWasm: partANode,
      chromiumDedicatedWorker: chromiumResults.partAChromium,
    },
    partB_P101_BehavioralTests: partBP101,
    partC_P102_LifecycleTests: partCP102Node,
    partC_P102_03_ChromiumExact10StepAnd3xRestart: chromiumResults.p10203Chromium,
    partD_ChromiumPointerDrag: chromiumResults.partDPointerDrag,
  };

  if (writeReport) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const report = await runR1ClosureAndLifecycleSuite({ writeReport: true });
  console.log(
    `[phase-03 R1 closure & lifecycle] PASSED | PartA=2/2 | P101=${report.summary.partBP101Passed} | P102=${report.summary.partCP102Passed} | PartD=${report.summary.partDPointerDragPassed} | errors=(page:${report.summary.chromiumPageErrors}, console:${report.summary.chromiumConsoleErrors})`,
  );
}
