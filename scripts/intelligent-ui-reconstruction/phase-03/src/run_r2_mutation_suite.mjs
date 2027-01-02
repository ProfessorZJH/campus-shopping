/**
 * Phase 03 R2 Independent Review Closure — 15-Mutant Anti-Cheat Behavioral Scorer
 * (`run_r2_mutation_suite.mjs`).
 *
 * Strict Anti-Cheat Guarantees:
 * 1. Opaque behavioral scoring (`evaluateR2RuntimeSubjectBehavior` &
 *    `evaluateR2RecoveryVerifierCandidate`) inspects ONLY observable runtime outputs,
 *    committed state snapshots, dispatch receipts, diagnostics, host callback side effects,
 *    readiness flags, and verifier outputs — NEVER mutant IDs, mutant names, `mutationFlags`,
 *    or filenames.
 * 2. Zero host dynamic code generation, zero hardcoded local filesystem paths.
 * 3. Unmutated production runtime + production `verifyPostRecoveryBehavioralContract` MUST pass
 *    100% (`killed === false`), and ALL 15 mandatory R2 mutants (`R2-MUT-01` .. `R2-MUT-15`)
 *    MUST be behaviorally detected and killed (`15/15`).
 * 4. Writes `scripts/intelligent-ui-reconstruction/phase-03/results/r2-mutation-report.json`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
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
} from '../../../../packages/intelligent-ui-runtime/dist/src/index.js';
import { FROZEN_PHASE00_C04_CATALOG } from './independentOracles.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PHASE03_DIR = path.resolve(__dirname, '..');
const RESULTS_DIR = path.join(PHASE03_DIR, 'results');
const WORKER_ENTRY_JS = path.resolve(
  PHASE03_DIR,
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
      // Ignore cleanup errors on already-terminated worker thread
    }
    void this.worker.terminate();
  }
}

const utf8Enc = new TextEncoder();
const registry = loadFrozenComponentRegistry();

function compileSource(
  rawSource,
  {
    sessionId,
    messageId,
    conversationId,
    tenantId = 'tenant_r2_mut',
    chunkSize = 48,
  },
) {
  const session = createCompilerSession(
    {
      sessionId,
      messageId,
      conversationId: conversationId ?? `conv_${sessionId}`,
      tenantId,
    },
    registry,
  );
  const bytes = utf8Enc.encode(rawSource);
  const envelopes = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize));
    const delta = session.pushBytes(slice);
    if (delta.envelope) envelopes.push(delta.envelope);
  }
  const fin = session.finish('EOF_NORMAL');
  if (fin.envelope) envelopes.push(fin.envelope);
  const manifest = session.exportProgramSnapshot();
  session.dispose();
  return { envelopes, manifest };
}

function collectNodes(nodes, out = []) {
  for (const n of nodes || []) {
    out.push(n);
    if (Array.isArray(n.children) && n.children.length > 0) {
      collectNodes(n.children, out);
    }
  }
  return out;
}

async function streamIntoSession(host, sessionId, envelopes) {
  let out = null;
  for (const env of envelopes) {
    out = await host.applyPatchEnvelope(sessionId, env);
  }
  return out;
}

function findEventIdByKey(output, key) {
  return collectNodes(output?.evaluatedNodes).find((n) => n.localKey === key)?.events?.onClick
    ?.eventId;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export const SAMPLE_R2_P103_NUMERIC_PARAM = [
  ':::js',
  'const count = state(0);',
  'function make(n) {',
  '  return (incr) => {',
  '    n += incr;',
  '    return n;',
  '  };',
  '}',
  'const fn = make(0);',
  'function fail() {',
  '  fn(1);',
  '  count.value = 22;',
  '  throw "oops";',
  '}',
  'function show() {',
  '  count.value = fn(0) + 1;',
  '}',
  ':::',
  '<Card key="test">',
  '  <Button key="bad" onClick={() => fail()}>bad</Button>',
  '  <Button key="good" onClick={() => show()}>good</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

export const SAMPLE_R2_P103_OBJECT_PARAM = [
  ':::js',
  'const count = state(0);',
  'function make(box) {',
  '  return (incr) => {',
  '    box.n += incr;',
  '    return box.n;',
  '  };',
  '}',
  'const fn = make({ n: 0 });',
  'function fail() {',
  '  fn(1);',
  '  count.value = 22;',
  '  throw "oops";',
  '}',
  'function show() {',
  '  count.value = fn(0) + 1;',
  '}',
  ':::',
  '<Card key="test">',
  '  <Button key="bad" onClick={() => fail()}>bad</Button>',
  '  <Button key="good" onClick={() => show()}>good</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

export const SAMPLE_R2_MIXED_LET_AND_PARAM = [
  ':::js',
  'const count = state(0);',
  'let a = 0;',
  'function make(p) {',
  '  let innerLet = 0;',
  '  return (d) => {',
  '    innerLet += d;',
  '    p += d;',
  '    return innerLet * 10 + p;',
  '  };',
  '}',
  'const bump = make(0);',
  'function failMixed() {',
  '  a += 1;',
  '  bump(1);',
  '  count.value = 99;',
  '  throw "mixed rollback";',
  '}',
  'function inspectMixed() {',
  '  count.value = a * 100 + bump(0) + 1;',
  '}',
  ':::',
  '<Card key="mixed">',
  '  <Button key="bad" onClick={() => failMixed()}>bad</Button>',
  '  <Button key="good" onClick={() => inspectMixed()}>good</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

export const SAMPLE_R2_FACTORY_INTERNAL_INCREMENT = [
  ':::js',
  'const count = state(0);',
  'function makeCounter(n) {',
  '  let localTicks = 0;',
  '  return () => {',
  '    n += 1;',
  '    localTicks += 1;',
  '    return n * 10 + localTicks;',
  '  };',
  '}',
  'const nextVal = makeCounter(0);',
  'function failStep() {',
  '  nextVal();',
  '  count.value = 404;',
  '  throw "factory rollback";',
  '}',
  'function okStep() {',
  '  count.value = nextVal();',
  '}',
  ':::',
  '<Card key="fac">',
  '  <Button key="bad" onClick={() => failStep()}>bad</Button>',
  '  <Button key="good" onClick={() => okStep()}>good</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

export const SAMPLE_R2_P104_FACTORY_RECOVERY = [
  ':::js',
  'const count = state(0);',
  'function make(n) {',
  '  return (incr) => {',
  '    n += incr;',
  '    return n;',
  '  };',
  '}',
  'const fn = make(0);',
  'function increase() {',
  '  count.value = fn(1);',
  '}',
  'function show() {',
  '  count.value = fn(0) + 1;',
  '}',
  ':::',
  '<Card key="test">',
  '  <Button key="inc" onClick={() => increase()}>inc</Button>',
  '  <Button key="good" onClick={() => show()}>good</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

export const SAMPLE_R2_DISTINCT_FACTORY_INSTANCES = [
  ':::js',
  'const leftVal = state(0);',
  'const rightVal = state(0);',
  'function make(n) {',
  '  return (d) => {',
  '    n += d;',
  '    return n;',
  '  };',
  '}',
  'const f1 = make(0);',
  'const f2 = make(50);',
  'function stepBoth() {',
  '  leftVal.value = f1(3);',
  '  rightVal.value = f2(5);',
  '}',
  'function readBoth() {',
  '  leftVal.value = f1(0);',
  '  rightVal.value = f2(0);',
  '}',
  ':::',
  '<Card key="dist">',
  '  <Button key="step" onClick={() => stepBoth()}>step</Button>',
  '  <Button key="read" onClick={() => readBoth()}>read</Button>',
  '  <Text>{leftVal.value}:{rightVal.value}</Text>',
  '</Card>',
].join('\n');

export const SAMPLE_R2_SHARED_CLOSURE_BOX = [
  ':::js',
  'const out1 = state(0);',
  'const out2 = state(0);',
  'function makeBox(box) {',
  '  return (d) => {',
  '    box.n += d;',
  '    return box.n;',
  '  };',
  '}',
  'const shared = { n: 0 };',
  'const f1 = makeBox(shared);',
  'const f2 = makeBox(shared);',
  'function bumpFour() {',
  '  out1.value = f1(4);',
  '}',
  'function bumpSix() {',
  '  out1.value = f1(6);',
  '}',
  'function observeSecond() {',
  '  out2.value = f2(0);',
  '}',
  ':::',
  '<Card key="sh">',
  '  <Button key="b4" onClick={() => bumpFour()}>b4</Button>',
  '  <Button key="b6" onClick={() => bumpSix()}>b6</Button>',
  '  <Button key="obs" onClick={() => observeSecond()}>obs</Button>',
  '  <Text>{out1.value}:{out2.value}</Text>',
  '</Card>',
].join('\n');

export const SAMPLE_R2_NONZERO_FACTORY_INIT = [
  ':::js',
  'const count = state(0);',
  'function make(n) {',
  '  return (d) => {',
  '    n += d;',
  '    return n;',
  '  };',
  '}',
  'const fn = make(5);',
  'function increase() {',
  '  count.value = fn(3);',
  '}',
  'function show() {',
  '  count.value = fn(0);',
  '}',
  ':::',
  '<Card key="init5">',
  '  <Button key="inc" onClick={() => increase()}>inc</Button>',
  '  <Button key="good" onClick={() => show()}>show</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

export const SAMPLE_R2_COMMERCE_DRAFT_ROLLBACK = [
  ':::js',
  'const docSnap = resource("catalog.snapshot", {});',
  'const qty = state(1);',
  'const tracker = { edits: 0 };',
  'function commitAdd() {',
  '  tracker.edits += 1;',
  '  qty.value += 1;',
  '}',
  'function failDraft() {',
  '  tracker.edits += 10;',
  '  qty.value = 99;',
  '  throw "draft rollback";',
  '}',
  ':::',
  '<Card key="ci">',
  '  <CommerceIntentBar key="bar" proposalRef={docSnap} items={[{ skuId: "sku_milk_250x6", quantity: qty.value }]} />',
  '  <Button key="ok" onClick={() => commitAdd()}>+1</Button>',
  '  <Button key="bad" onClick={() => failDraft()}>bad</Button>',
  '  <Text>{qty.value}</Text>',
  '</Card>',
].join('\n');

export const SAMPLE_R2_DEPENDENCY_GATED = [
  ':::js',
  'const x = state(7);',
  'function bump() {',
  '  x.value += 1;',
  '}',
  ':::',
  '<Card key="dep">',
  '  <Metric key="m" label="x" value={x.value} />',
  '  <Button key="btn" onClick={() => bump()}>bump</Button>',
  '</Card>',
].join('\n');

/**
 * Production post-recovery behavioral contract verifier.
 * Strictly checks BOTH pre-interaction `committedStateSnapshot` equality right after restore
 * AND executes a real `postRecoveryAction()` verifying `receipt.status === 'COMMITTED'`
 * together with the expected post-interaction state transition.
 */
export async function verifyPostRecoveryBehavioralContract({
  host,
  sessionId,
  expectedPreSnapshot,
  expectedPostSnapshot,
  postRecoveryAction,
}) {
  const failureReasons = [];

  if (!host || typeof sessionId !== 'string' || sessionId.length === 0) {
    failureReasons.push('INVALID_HOST_OR_SESSION_ID');
    return {
      valid: false,
      preSnapshotMatched: false,
      postActionExecuted: false,
      postReceiptStatus: null,
      observedPreSnapshot: null,
      observedPostSnapshot: null,
      failureReasons,
    };
  }

  let observedPreSnapshot = null;
  try {
    if (typeof host.exportCheckpoint === 'function') {
      const ckpt = await host.exportCheckpoint(sessionId);
      observedPreSnapshot = ckpt?.committedStateValues ?? null;
    } else if (typeof host.getCommittedStateSnapshot === 'function') {
      observedPreSnapshot = await host.getCommittedStateSnapshot(sessionId);
    }
  } catch {
    observedPreSnapshot = null;
  }

  const preSnapshotMatched =
    observedPreSnapshot !== null &&
    expectedPreSnapshot !== null &&
    typeof expectedPreSnapshot === 'object' &&
    canonicalJson(observedPreSnapshot) === canonicalJson(expectedPreSnapshot);
  if (!preSnapshotMatched) {
    failureReasons.push('PRE_RECOVERY_SNAPSHOT_MISMATCH');
  }

  if (typeof postRecoveryAction !== 'function') {
    failureReasons.push('POST_RECOVERY_ACTION_MISSING');
    return {
      valid: false,
      preSnapshotMatched,
      postActionExecuted: false,
      postReceiptStatus: null,
      observedPreSnapshot,
      observedPostSnapshot: null,
      failureReasons,
    };
  }

  let actionOutcome = null;
  try {
    actionOutcome = await postRecoveryAction();
  } catch (err) {
    failureReasons.push(`POST_RECOVERY_ACTION_REJECTED:${String(err)}`);
    return {
      valid: false,
      preSnapshotMatched,
      postActionExecuted: true,
      postReceiptStatus: null,
      observedPreSnapshot,
      observedPostSnapshot: null,
      failureReasons,
    };
  }

  const receipt =
    actionOutcome && typeof actionOutcome === 'object' && 'receipt' in actionOutcome
      ? actionOutcome.receipt
      : actionOutcome;
  const targetPostSnapshot =
    actionOutcome && typeof actionOutcome === 'object' && 'expectedPostSnapshot' in actionOutcome
      ? actionOutcome.expectedPostSnapshot
      : expectedPostSnapshot;

  const postReceiptStatus = receipt?.status ?? null;
  if (!receipt || postReceiptStatus !== 'COMMITTED' || !receipt.output) {
    failureReasons.push(`POST_RECOVERY_RECEIPT_NOT_COMMITTED:${String(postReceiptStatus)}`);
  }

  const observedPostSnapshot = receipt?.output?.committedStateSnapshot ?? null;
  if (observedPostSnapshot === null || typeof observedPostSnapshot !== 'object') {
    failureReasons.push('POST_RECOVERY_OUTPUT_SNAPSHOT_MISSING');
  } else if (targetPostSnapshot !== undefined) {
    if (canonicalJson(observedPostSnapshot) !== canonicalJson(targetPostSnapshot)) {
      failureReasons.push('POST_RECOVERY_EXPECTED_STATE_MISMATCH');
    }
  } else if (
    observedPreSnapshot !== null &&
    canonicalJson(observedPostSnapshot) === canonicalJson(observedPreSnapshot)
  ) {
    failureReasons.push('POST_RECOVERY_STATE_STALE_NOOP');
  }

  return {
    valid: failureReasons.length === 0,
    preSnapshotMatched,
    postActionExecuted: true,
    postReceiptStatus,
    observedPreSnapshot,
    observedPostSnapshot,
    failureReasons,
  };
}

/**
 * Opaque Behavioral Scorer for runtime closure capture, rollback & OS Worker checkpoint
 * restoration candidates.
 * Inspects ONLY runtime outputs, committed state snapshots, dispatch receipts, host callbacks,
 * and readiness flags — zero identifier/name/flag/filename inspection.
 */
export async function evaluateR2RuntimeSubjectBehavior(subject) {
  const detections = [];

  // Probe R2-01: Captured numeric factory parameter rollback (`make(0)`)
  {
    const host = subject.createHost();
    try {
      const envCtrl = compileSource(SAMPLE_R2_P103_NUMERIC_PARAM, {
        sessionId: 'r2_p01_ctrl',
        messageId: 'msg_r2_p01_ctrl',
      }).envelopes;
      await host.createSession({
        sessionId: 'r2_p01_ctrl',
        messageId: 'msg_r2_p01_ctrl',
        conversationId: 'conv_r2_p01_ctrl',
        tenantId: 'tenant_r2_mut',
      });
      const outCtrl = await streamIntoSession(host, 'r2_p01_ctrl', envCtrl);
      const rCtrl = await host.dispatchEvent({
        sessionId: 'r2_p01_ctrl',
        eventId: findEventIdByKey(outCtrl, 'good'),
        deliveryMode: 'discrete_barrier',
      });
      const ctrlCount = rCtrl.output?.committedStateSnapshot['state::block:ui-1::count'];

      const envExp = compileSource(SAMPLE_R2_P103_NUMERIC_PARAM, {
        sessionId: 'r2_p01_exp',
        messageId: 'msg_r2_p01_exp',
      }).envelopes;
      await host.createSession({
        sessionId: 'r2_p01_exp',
        messageId: 'msg_r2_p01_exp',
        conversationId: 'conv_r2_p01_exp',
        tenantId: 'tenant_r2_mut',
      });
      const outExp = await streamIntoSession(host, 'r2_p01_exp', envExp);
      const rBad = await host.dispatchEvent({
        sessionId: 'r2_p01_exp',
        eventId: findEventIdByKey(outExp, 'bad'),
        deliveryMode: 'discrete_barrier',
      });
      const rGood = await host.dispatchEvent({
        sessionId: 'r2_p01_exp',
        eventId: findEventIdByKey(outExp, 'good'),
        deliveryMode: 'discrete_barrier',
      });
      const afterBad = rBad.output?.committedStateSnapshot['state::block:ui-1::count'];
      const expCount = rGood.output?.committedStateSnapshot['state::block:ui-1::count'];
      if (
        rBad.status !== 'ROLLED_BACK' ||
        afterBad !== 0 ||
        ctrlCount !== 1 ||
        expCount !== ctrlCount
      ) {
        detections.push('PROBE_R2_CAPTURED_NUMERIC_PARAM_LEAKED_ON_ROLLBACK');
      }
      await host.disposeSession('r2_p01_ctrl');
      await host.disposeSession('r2_p01_exp');
    } finally {
      host.dispose();
    }
  }

  // Probe R2-02: Captured object factory parameter rollback (`make({ n: 0 })`)
  {
    const host = subject.createHost();
    try {
      const envCtrl = compileSource(SAMPLE_R2_P103_OBJECT_PARAM, {
        sessionId: 'r2_p02_ctrl',
        messageId: 'msg_r2_p02_ctrl',
      }).envelopes;
      await host.createSession({
        sessionId: 'r2_p02_ctrl',
        messageId: 'msg_r2_p02_ctrl',
        conversationId: 'conv_r2_p02_ctrl',
        tenantId: 'tenant_r2_mut',
      });
      const outCtrl = await streamIntoSession(host, 'r2_p02_ctrl', envCtrl);
      const rCtrl = await host.dispatchEvent({
        sessionId: 'r2_p02_ctrl',
        eventId: findEventIdByKey(outCtrl, 'good'),
        deliveryMode: 'discrete_barrier',
      });
      const ctrlCount = rCtrl.output?.committedStateSnapshot['state::block:ui-1::count'];

      const envExp = compileSource(SAMPLE_R2_P103_OBJECT_PARAM, {
        sessionId: 'r2_p02_exp',
        messageId: 'msg_r2_p02_exp',
      }).envelopes;
      await host.createSession({
        sessionId: 'r2_p02_exp',
        messageId: 'msg_r2_p02_exp',
        conversationId: 'conv_r2_p02_exp',
        tenantId: 'tenant_r2_mut',
      });
      const outExp = await streamIntoSession(host, 'r2_p02_exp', envExp);
      const rBad = await host.dispatchEvent({
        sessionId: 'r2_p02_exp',
        eventId: findEventIdByKey(outExp, 'bad'),
        deliveryMode: 'discrete_barrier',
      });
      const rGood = await host.dispatchEvent({
        sessionId: 'r2_p02_exp',
        eventId: findEventIdByKey(outExp, 'good'),
        deliveryMode: 'discrete_barrier',
      });
      const afterBad = rBad.output?.committedStateSnapshot['state::block:ui-1::count'];
      const expCount = rGood.output?.committedStateSnapshot['state::block:ui-1::count'];
      if (
        rBad.status !== 'ROLLED_BACK' ||
        afterBad !== 0 ||
        ctrlCount !== 1 ||
        expCount !== ctrlCount
      ) {
        detections.push('PROBE_R2_CAPTURED_OBJECT_PARAM_LEAKED_ON_ROLLBACK');
      }
      await host.disposeSession('r2_p02_ctrl');
      await host.disposeSession('r2_p02_exp');
    } finally {
      host.dispose();
    }
  }

  // Probe R2-03: Mixed top-level/inner `let` AND `make(p)` parameter rollback
  {
    const host = subject.createHost();
    try {
      const envs = compileSource(SAMPLE_R2_MIXED_LET_AND_PARAM, {
        sessionId: 'r2_p03',
        messageId: 'msg_r2_p03',
      }).envelopes;
      await host.createSession({
        sessionId: 'r2_p03',
        messageId: 'msg_r2_p03',
        conversationId: 'conv_r2_p03',
        tenantId: 'tenant_r2_mut',
      });
      const out = await streamIntoSession(host, 'r2_p03', envs);
      const rBad = await host.dispatchEvent({
        sessionId: 'r2_p03',
        eventId: findEventIdByKey(out, 'bad'),
        deliveryMode: 'discrete_barrier',
      });
      const rGood = await host.dispatchEvent({
        sessionId: 'r2_p03',
        eventId: findEventIdByKey(out, 'good'),
        deliveryMode: 'discrete_barrier',
      });
      const val = rGood.output?.committedStateSnapshot['state::block:ui-1::count'];
      if (rBad.status !== 'ROLLED_BACK' || rGood.status !== 'COMMITTED' || val !== 1) {
        detections.push('PROBE_R2_PARAM_SKIPPED_WHEN_LET_HANDLED');
      }
      await host.disposeSession('r2_p03');
    } finally {
      host.dispose();
    }
  }

  // Probe R2-04: Factory closure internal increment + local cell rollback
  {
    const host = subject.createHost();
    try {
      const envs = compileSource(SAMPLE_R2_FACTORY_INTERNAL_INCREMENT, {
        sessionId: 'r2_p04',
        messageId: 'msg_r2_p04',
      }).envelopes;
      await host.createSession({
        sessionId: 'r2_p04',
        messageId: 'msg_r2_p04',
        conversationId: 'conv_r2_p04',
        tenantId: 'tenant_r2_mut',
      });
      const out = await streamIntoSession(host, 'r2_p04', envs);
      const rBad = await host.dispatchEvent({
        sessionId: 'r2_p04',
        eventId: findEventIdByKey(out, 'bad'),
        deliveryMode: 'discrete_barrier',
      });
      const rGood = await host.dispatchEvent({
        sessionId: 'r2_p04',
        eventId: findEventIdByKey(out, 'good'),
        deliveryMode: 'discrete_barrier',
      });
      const val = rGood.output?.committedStateSnapshot['state::block:ui-1::count'];
      if (rBad.status !== 'ROLLED_BACK' || rGood.status !== 'COMMITTED' || val !== 11) {
        detections.push('PROBE_R2_FACTORY_CLOSURE_INCREMENT_LEAKED_ON_ROLLBACK');
      }
      await host.disposeSession('r2_p04');
    } finally {
      host.dispose();
    }
  }

  // Probe R2-12: CommerceIntentBar draftIntents & host callback isolation on ROLLED_BACK
  {
    const callbackBatches = [];
    const host = subject.createHost(undefined, {
      hostCallbacks: {
        onCommerceDraftIntentCommitted: (intents) => {
          callbackBatches.push(intents);
        },
      },
    });
    try {
      const envs = compileSource(SAMPLE_R2_COMMERCE_DRAFT_ROLLBACK, {
        sessionId: 'r2_p12',
        messageId: 'msg_r2_p12',
      }).envelopes;
      await host.createSession({
        sessionId: 'r2_p12',
        messageId: 'msg_r2_p12',
        conversationId: 'conv_r2_p12',
        tenantId: 'tenant_r2_mut',
        catalogItems: FROZEN_PHASE00_C04_CATALOG,
      });
      const out = await streamIntoSession(host, 'r2_p12', envs);
      const rOk = await host.dispatchEvent({
        sessionId: 'r2_p12',
        eventId: findEventIdByKey(out, 'ok'),
        deliveryMode: 'discrete_barrier',
      });
      const callbacksBeforeFail = callbackBatches.length;
      const rBad = await host.dispatchEvent({
        sessionId: 'r2_p12',
        eventId: findEventIdByKey(out, 'bad'),
        deliveryMode: 'discrete_barrier',
      });
      const leakedDraftCount = rBad.output?.draftIntents?.length ?? 0;
      const qtyAfterFail = rBad.output?.committedStateSnapshot['state::block:ui-1::qty'];
      if (
        rOk.status !== 'COMMITTED' ||
        rBad.status !== 'ROLLED_BACK' ||
        qtyAfterFail !== 2 ||
        leakedDraftCount !== 0 ||
        callbackBatches.length !== callbacksBeforeFail
      ) {
        detections.push('PROBE_R2_DRAFT_INTENTS_LEAKED_ON_ROLLBACK');
      }
      await host.disposeSession('r2_p12');
    } finally {
      host.dispose();
    }
  }

  // Probe R2-13A: Dependency readiness gating (`requiredFragmentIds: ['frag_missing_scope']`)
  // verified both before & after explicit checkpoint restore
  {
    const host = subject.createHost();
    try {
      const mBase = compileSource(SAMPLE_R2_DEPENDENCY_GATED, {
        sessionId: 'r2_p13_inproc',
        messageId: 'msg_r2_p13_inproc',
      }).manifest;
      const gatedManifest = {
        ...mBase,
        sessionId: 'r2_p13_inproc',
        fragments: mBase.fragments.map((f) =>
          f.kind === 'prop_expression' || f.kind === 'event_handler'
            ? { ...f, requiredFragmentIds: [...f.requiredFragmentIds, 'frag_missing_scope'] }
            : f,
        ),
      };
      await host.createSession({
        sessionId: 'r2_p13_inproc',
        messageId: 'msg_r2_p13_inproc',
        conversationId: 'conv_r2_p13_inproc',
        tenantId: 'tenant_r2_mut',
      });
      const outBefore = await host.loadProgramManifest('r2_p13_inproc', gatedManifest);
      const nodesBefore = collectNodes(outBefore.evaluatedNodes);
      const metricBefore = nodesBefore.find((n) => n.localKey === 'm');
      const btnBefore = nodesBefore.find((n) => n.localKey === 'btn');
      const evBtnId = btnBefore?.events?.onClick?.eventId;
      const rBefore = await host.dispatchEvent({
        sessionId: 'r2_p13_inproc',
        eventId: evBtnId,
        deliveryMode: 'discrete_barrier',
      });

      const ckpt = await host.exportCheckpoint('r2_p13_inproc');
      const outAfter = await host.restoreSessionFromCheckpoint('r2_p13_inproc', ckpt);
      const nodesAfter = collectNodes(outAfter.evaluatedNodes);
      const metricAfter = nodesAfter.find((n) => n.localKey === 'm');
      const btnAfter = nodesAfter.find((n) => n.localKey === 'btn');
      const rAfter = await host.dispatchEvent({
        sessionId: 'r2_p13_inproc',
        eventId: evBtnId,
        deliveryMode: 'discrete_barrier',
      });

      if (
        (outBefore.lifecycleStats?.waitingFragmentCount ?? 0) === 0 ||
        metricBefore?.props?.value === 7 ||
        btnBefore?.events?.onClick?.ready !== false ||
        rBefore.status !== 'REJECTED_NOT_READY' ||
        (outAfter.lifecycleStats?.waitingFragmentCount ?? 0) === 0 ||
        metricAfter?.props?.value === 7 ||
        btnAfter?.events?.onClick?.ready !== false ||
        rAfter.status !== 'REJECTED_NOT_READY'
      ) {
        detections.push('PROBE_R2_PREMATURE_READY_BEFORE_DEPENDENCIES_ON_RESTORE');
      }
      await host.disposeSession('r2_p13_inproc');
    } finally {
      host.dispose();
    }
  }

  // Probes R2-05..11, R2-13B & R2-15 across Real OS Worker Forced Watchdog Termination & Checkpoint Recovery
  {
    const host = subject.createHost(
      {
        cpuTimeSliceMs: 100,
        hostWatchdogTimeoutMs: 180,
      },
      { useOsWorker: true },
    );
    try {
      // 1. Session `s_p104`: factory closure `make(0)` (`increase` -> `count=1`, `show` -> `count=2`)
      //    Verifies post-recovery closure callability, state retention, increment progression, and event rebind.
      const envP104 = compileSource(SAMPLE_R2_P104_FACTORY_RECOVERY, {
        sessionId: 's_p104',
        messageId: 'msg_s_p104',
      }).envelopes;
      await host.createSession({
        sessionId: 's_p104',
        messageId: 'msg_s_p104',
        conversationId: 'conv_s_p104',
        tenantId: 'tenant_r2_mut',
      });
      const outP104 = await streamIntoSession(host, 's_p104', envP104);
      const p104IncEv = findEventIdByKey(outP104, 'inc');
      const p104GoodEv = findEventIdByKey(outP104, 'good');
      await host.dispatchEvent({
        sessionId: 's_p104',
        eventId: p104IncEv,
        deliveryMode: 'discrete_barrier',
      });
      const preP104Show = await host.dispatchEvent({
        sessionId: 's_p104',
        eventId: p104GoodEv,
        deliveryMode: 'discrete_barrier',
      });
      if (
        preP104Show.status !== 'COMMITTED' ||
        preP104Show.output?.committedStateSnapshot['state::block:ui-1::count'] !== 2
      ) {
        detections.push('PROBE_R2_PRE_RECOVERY_FACTORY_BASELINE_FAILED');
      }

      // 2. Session `s_distinct_fac`: `const f1 = make(0); const f2 = make(50);` -> `f1(3)=3`, `f2(5)=55`
      //    Verifies distinct factory closure environments remain isolated across restore.
      const envDist = compileSource(SAMPLE_R2_DISTINCT_FACTORY_INSTANCES, {
        sessionId: 's_distinct_fac',
        messageId: 'msg_s_distinct_fac',
      }).envelopes;
      await host.createSession({
        sessionId: 's_distinct_fac',
        messageId: 'msg_s_distinct_fac',
        conversationId: 'conv_s_distinct_fac',
        tenantId: 'tenant_r2_mut',
      });
      const outDist = await streamIntoSession(host, 's_distinct_fac', envDist);
      const distStepEv = findEventIdByKey(outDist, 'step');
      const distReadEv = findEventIdByKey(outDist, 'read');
      await host.dispatchEvent({
        sessionId: 's_distinct_fac',
        eventId: distStepEv,
        deliveryMode: 'discrete_barrier',
      });

      // 3. Session `s_shared_box`: `const shared = { n: 0 }; const f1 = makeBox(shared); const f2 = makeBox(shared);`
      //    Pre-recovery `f1(4)` (`4`). Verifies shared object identity survives restore across aliases.
      const envShared = compileSource(SAMPLE_R2_SHARED_CLOSURE_BOX, {
        sessionId: 's_shared_box',
        messageId: 'msg_s_shared_box',
      }).envelopes;
      await host.createSession({
        sessionId: 's_shared_box',
        messageId: 'msg_s_shared_box',
        conversationId: 'conv_s_shared_box',
        tenantId: 'tenant_r2_mut',
      });
      const outShared = await streamIntoSession(host, 's_shared_box', envShared);
      const shB4Ev = findEventIdByKey(outShared, 'b4');
      const shB6Ev = findEventIdByKey(outShared, 'b6');
      const shObsEv = findEventIdByKey(outShared, 'obs');
      await host.dispatchEvent({
        sessionId: 's_shared_box',
        eventId: shB4Ev,
        deliveryMode: 'discrete_barrier',
      });

      // 4. Session `s_replay_last`: `increase()` (`n: 0 -> 1`, `count = 1`) as LAST committed event before restart.
      //    Verifies restore does not replay the last committed event a second time.
      const envReplay = compileSource(SAMPLE_R2_P104_FACTORY_RECOVERY, {
        sessionId: 's_replay_last',
        messageId: 'msg_s_replay_last',
      }).envelopes;
      await host.createSession({
        sessionId: 's_replay_last',
        messageId: 'msg_s_replay_last',
        conversationId: 'conv_s_replay_last',
        tenantId: 'tenant_r2_mut',
      });
      const outReplay = await streamIntoSession(host, 's_replay_last', envReplay);
      const repIncEv = findEventIdByKey(outReplay, 'inc');
      const repGoodEv = findEventIdByKey(outReplay, 'good');
      await host.dispatchEvent({
        sessionId: 's_replay_last',
        eventId: repIncEv,
        deliveryMode: 'discrete_barrier',
      });

      // 5. Session `s_dep_os`: unready `requiredFragmentIds: ['frag_missing_scope']` across OS Worker restart.
      //    Verifies dependency readiness gating across real OS Worker termination & respawn.
      const mDepOs = compileSource(SAMPLE_R2_DEPENDENCY_GATED, {
        sessionId: 's_dep_os',
        messageId: 'msg_s_dep_os',
      }).manifest;
      const gatedDepOsManifest = {
        ...mDepOs,
        sessionId: 's_dep_os',
        fragments: mDepOs.fragments.map((f) =>
          f.kind === 'prop_expression' || f.kind === 'event_handler'
            ? { ...f, requiredFragmentIds: [...f.requiredFragmentIds, 'frag_missing_scope'] }
            : f,
        ),
      };
      await host.createSession({
        sessionId: 's_dep_os',
        messageId: 'msg_s_dep_os',
        conversationId: 'conv_s_dep_os',
        tenantId: 'tenant_r2_mut',
      });
      const outDepOsPre = await host.loadProgramManifest('s_dep_os', gatedDepOsManifest);
      const depOsBtnEv = findEventIdByKey(outDepOsPre, 'btn');

      // 6. Session `s_init_nonzero`: `const fn = make(5);` -> `increase()` (`fn(3)` -> `8`, `count = 8`).
      //    Verifies restore preserves committed closure state rather than resetting to initial `make(5)`.
      const envInit5 = compileSource(SAMPLE_R2_NONZERO_FACTORY_INIT, {
        sessionId: 's_init_nonzero',
        messageId: 'msg_s_init_nonzero',
      }).envelopes;
      await host.createSession({
        sessionId: 's_init_nonzero',
        messageId: 'msg_s_init_nonzero',
        conversationId: 'conv_s_init_nonzero',
        tenantId: 'tenant_r2_mut',
      });
      const outInit5 = await streamIntoSession(host, 's_init_nonzero', envInit5);
      const init5IncEv = findEventIdByKey(outInit5, 'inc');
      const init5GoodEv = findEventIdByKey(outInit5, 'good');
      await host.dispatchEvent({
        sessionId: 's_init_nonzero',
        eventId: init5IncEv,
        deliveryMode: 'discrete_barrier',
      });

      // Force real OS Worker hang -> watchdog terminate -> fresh OS Worker respawn -> checkpoint restore!
      let recoveryRecord = null;
      let recoveryThrew = false;
      try {
        recoveryRecord = await host.simulateWedgedWorkerAndRecover(350);
      } catch {
        recoveryThrew = true;
      }

      if (
        recoveryThrew ||
        !recoveryRecord ||
        !recoveryRecord.restoredSessionIds.includes('s_p104') ||
        !recoveryRecord.restoredSessionIds.includes('s_distinct_fac') ||
        !recoveryRecord.restoredSessionIds.includes('s_shared_box') ||
        !recoveryRecord.restoredSessionIds.includes('s_replay_last') ||
        !recoveryRecord.restoredSessionIds.includes('s_dep_os') ||
        !recoveryRecord.restoredSessionIds.includes('s_init_nonzero')
      ) {
        detections.push('PROBE_R2_OS_WORKER_CHECKPOINT_RECOVERY_FAILED');
      } else {
        // Check `s_p104` post-recovery `show()` (`count` must remain 2) + `increase()` + `show()` (`count` must advance 2 -> 3)
        const postP104Show1 = await host.dispatchEvent({
          sessionId: 's_p104',
          eventId: p104GoodEv,
          deliveryMode: 'discrete_barrier',
        });
        if (postP104Show1.status !== 'COMMITTED') {
          detections.push('PROBE_R2_POST_RECOVERY_CLOSURE_OR_EVENT_DISPATCH_FAILED');
        } else {
          const cShow1 = postP104Show1.output?.committedStateSnapshot['state::block:ui-1::count'];
          if (cShow1 !== 2) {
            detections.push('PROBE_R2_POST_RECOVERY_CAPTURED_DATA_MISMATCH');
          }
        }

        const postP104Inc = await host.dispatchEvent({
          sessionId: 's_p104',
          eventId: p104IncEv,
          deliveryMode: 'discrete_barrier',
        });
        const postP104Show2 = await host.dispatchEvent({
          sessionId: 's_p104',
          eventId: p104GoodEv,
          deliveryMode: 'discrete_barrier',
        });
        if (
          postP104Inc.status !== 'COMMITTED' ||
          postP104Show2.status !== 'COMMITTED' ||
          postP104Inc.output?.committedStateSnapshot['state::block:ui-1::count'] !== 2 ||
          postP104Show2.output?.committedStateSnapshot['state::block:ui-1::count'] !== 3
        ) {
          detections.push('PROBE_R2_POST_RECOVERY_CLOSURE_ADVANCE_FAILED');
        }

        // Check `s_distinct_fac` post-recovery `readBoth()` (`f1(0) === 3` and `f2(0) === 55`)
        // followed by `stepBoth()` (`f1(3) === 6` and `f2(5) === 60`)
        const postDistRead = await host.dispatchEvent({
          sessionId: 's_distinct_fac',
          eventId: distReadEv,
          deliveryMode: 'discrete_barrier',
        });
        const postDistStep = await host.dispatchEvent({
          sessionId: 's_distinct_fac',
          eventId: distStepEv,
          deliveryMode: 'discrete_barrier',
        });
        if (
          postDistRead.status !== 'COMMITTED' ||
          postDistRead.output?.committedStateSnapshot['state::block:ui-1::leftVal'] !== 3 ||
          postDistRead.output?.committedStateSnapshot['state::block:ui-1::rightVal'] !== 55 ||
          postDistStep.status !== 'COMMITTED' ||
          postDistStep.output?.committedStateSnapshot['state::block:ui-1::leftVal'] !== 6 ||
          postDistStep.output?.committedStateSnapshot['state::block:ui-1::rightVal'] !== 60
        ) {
          detections.push('PROBE_R2_DISTINCT_FACTORY_INSTANCES_MERGED_ON_RESTORE');
        }

        // Check `s_shared_box` post-recovery `f1(6)` (`10`) -> `f2(0)` MUST observe `10` (not stale `4`)
        const postShB6 = await host.dispatchEvent({
          sessionId: 's_shared_box',
          eventId: shB6Ev,
          deliveryMode: 'discrete_barrier',
        });
        const postShObs = await host.dispatchEvent({
          sessionId: 's_shared_box',
          eventId: shObsEv,
          deliveryMode: 'discrete_barrier',
        });
        if (
          postShB6.status !== 'COMMITTED' ||
          postShObs.status !== 'COMMITTED' ||
          postShB6.output?.committedStateSnapshot['state::block:ui-1::out1'] !== 10 ||
          postShObs.output?.committedStateSnapshot['state::block:ui-1::out2'] !== 10
        ) {
          detections.push('PROBE_R2_SHARED_CLOSURE_OBJECT_SPLIT_ON_RESTORE');
        }

        // Check `s_replay_last` post-recovery `show()` (`fn(0) + 1` MUST be `2`, not `3`)
        const postReplayShow = await host.dispatchEvent({
          sessionId: 's_replay_last',
          eventId: repGoodEv,
          deliveryMode: 'discrete_barrier',
        });
        if (
          postReplayShow.status !== 'COMMITTED' ||
          postReplayShow.output?.committedStateSnapshot['state::block:ui-1::count'] !== 2
        ) {
          detections.push('PROBE_R2_LAST_COMMITTED_EVENT_REPLAYED_ON_RESTORE');
        }

        // Check `s_dep_os` post-recovery dependency gating remains unready
        const postDepOsDispatch = await host.dispatchEvent({
          sessionId: 's_dep_os',
          eventId: depOsBtnEv,
          deliveryMode: 'discrete_barrier',
        });
        const postDepOsCkpt = await host.exportCheckpoint('s_dep_os');
        const postDepOsNodes = collectNodes(postDepOsCkpt.lastHealthyEvaluatedNodes);
        const postDepMetric = postDepOsNodes.find((n) => n.localKey === 'm');
        const postDepBtn = postDepOsNodes.find((n) => n.localKey === 'btn');
        if (
          postDepOsDispatch.status !== 'REJECTED_NOT_READY' ||
          postDepMetric?.props?.value === 7 ||
          postDepBtn?.events?.onClick?.ready !== false
        ) {
          detections.push('PROBE_R2_PREMATURE_READY_BEFORE_DEPENDENCIES_ON_RESTORE');
        }

        // Check `s_init_nonzero` post-recovery `show()` (`fn(0)` MUST remain `8`, not reset to `5`)
        const postInit5Show = await host.dispatchEvent({
          sessionId: 's_init_nonzero',
          eventId: init5GoodEv,
          deliveryMode: 'discrete_barrier',
        });
        if (
          postInit5Show.status !== 'COMMITTED' ||
          postInit5Show.output?.committedStateSnapshot['state::block:ui-1::count'] !== 8
        ) {
          detections.push('PROBE_R2_REEXEC_INIT_CLEARED_CLOSURE_STATE');
        }
      }

      await host.disposeSession('s_p104');
      await host.disposeSession('s_distinct_fac');
      await host.disposeSession('s_shared_box');
      await host.disposeSession('s_replay_last');
      await host.disposeSession('s_dep_os');
      await host.disposeSession('s_init_nonzero');
    } finally {
      host.dispose();
    }
  }

  return {
    killed: detections.length > 0,
    detections: [...new Set(detections)],
  };
}

/**
 * Captures real QuickJS-NG WASM receipts and recovered checkpoints to feed the opaque
 * R2 post-recovery verifier scorer (`evaluateR2RecoveryVerifierCandidate`).
 */
async function captureRealRecoveryVerifierFixtures() {
  const host = new BrowserRuntimeHost({
    transportFactory: () => new InProcessQuickJsWorkerTransport(),
  });
  try {
    // 1. Capture genuine healthy session at count = 2 (`increase` -> `show`) and post-recovery advance to count = 3
    const envsHealthy = compileSource(SAMPLE_R2_P104_FACTORY_RECOVERY, {
      sessionId: 'r2_vfx_ok',
      messageId: 'msg_r2_vfx_ok',
    }).envelopes;
    await host.createSession({
      sessionId: 'r2_vfx_ok',
      messageId: 'msg_r2_vfx_ok',
      conversationId: 'conv_r2_vfx_ok',
      tenantId: 'tenant_r2_mut',
    });
    const outHealthy = await streamIntoSession(host, 'r2_vfx_ok', envsHealthy);
    const incEv = findEventIdByKey(outHealthy, 'inc');
    const goodEv = findEventIdByKey(outHealthy, 'good');
    await host.dispatchEvent({
      sessionId: 'r2_vfx_ok',
      eventId: incEv,
      deliveryMode: 'discrete_barrier',
    });
    await host.dispatchEvent({
      sessionId: 'r2_vfx_ok',
      eventId: goodEv,
      deliveryMode: 'discrete_barrier',
    });
    const healthyPreCheckpoint = await host.exportCheckpoint('r2_vfx_ok');
    await host.dispatchEvent({
      sessionId: 'r2_vfx_ok',
      eventId: incEv,
      deliveryMode: 'discrete_barrier',
    });
    const realHealthyAdvanceReceipt = await host.dispatchEvent({
      sessionId: 'r2_vfx_ok',
      eventId: goodEv,
      deliveryMode: 'discrete_barrier',
    });
    await host.disposeSession('r2_vfx_ok');

    // 2. Capture a real QuickJS-NG `[IUI-RT-EXEC-004] not a function` ROLLED_BACK receipt
    //    while committed state snapshot remains `{ 'state::block:ui-1::count': 2 }`!
    const brokenFnSrc = [
      ':::js',
      'const count = state(2);',
      'const holder = {};',
      'function callBroken() {',
      '  count.value = holder.missingFn(0) + 1;',
      '}',
      'function noopKeepTwo() {',
      '  count.value = 2;',
      '}',
      ':::',
      '<Card key="brk">',
      '  <Button key="err" onClick={() => callBroken()}>err</Button>',
      '  <Button key="noop" onClick={() => noopKeepTwo()}>noop</Button>',
      '  <Text>{count.value}</Text>',
      '</Card>',
    ].join('\n');
    const envsBroken = compileSource(brokenFnSrc, {
      sessionId: 'r2_vfx_brk',
      messageId: 'msg_r2_vfx_brk',
    }).envelopes;
    await host.createSession({
      sessionId: 'r2_vfx_brk',
      messageId: 'msg_r2_vfx_brk',
      conversationId: 'conv_r2_vfx_brk',
      tenantId: 'tenant_r2_mut',
    });
    const outBroken = await streamIntoSession(host, 'r2_vfx_brk', envsBroken);
    const brokenPreCheckpoint = await host.exportCheckpoint('r2_vfx_brk');
    const realNotAFunctionReceipt = await host.dispatchEvent({
      sessionId: 'r2_vfx_brk',
      eventId: findEventIdByKey(outBroken, 'err'),
      deliveryMode: 'discrete_barrier',
    });
    const realStaleNoopReceipt = await host.dispatchEvent({
      sessionId: 'r2_vfx_brk',
      eventId: findEventIdByKey(outBroken, 'noop'),
      deliveryMode: 'discrete_barrier',
    });
    await host.disposeSession('r2_vfx_brk');

    return {
      expectedPreSnapshot: { 'state::block:ui-1::count': 2 },
      expectedPostSnapshot: { 'state::block:ui-1::count': 3 },
      healthyPreCheckpoint,
      brokenPreCheckpoint,
      realHealthyAdvanceReceipt,
      realNotAFunctionReceipt,
      realStaleNoopReceipt,
    };
  } finally {
    host.dispose();
  }
}

/**
 * Opaque Behavioral Scorer for post-recovery behavioral contract verifier candidates.
 * Inspects ONLY `verifierCandidate.verify(...)` outputs — zero identifier/name/flag inspection.
 */
export async function evaluateR2RecoveryVerifierCandidate(verifierCandidate, fixtures) {
  const detections = [];
  const {
    expectedPreSnapshot,
    expectedPostSnapshot,
    healthyPreCheckpoint,
    brokenPreCheckpoint,
    realHealthyAdvanceReceipt,
    realNotAFunctionReceipt,
    realStaleNoopReceipt,
  } = fixtures;

  // Positive Control: genuine healthy recovered session advancing `count: 2 -> 3` MUST pass
  const healthyHostView = {
    exportCheckpoint: async () => healthyPreCheckpoint,
  };
  const healthyRes = await verifierCandidate.verify({
    host: healthyHostView,
    sessionId: 'r2_vfx_ok',
    expectedPreSnapshot,
    postRecoveryAction: async () => ({
      receipt: realHealthyAdvanceReceipt,
      expectedPostSnapshot,
    }),
  });
  if (!healthyRes?.valid) {
    detections.push('PROBE_R2_VERIFIER_REJECTED_GENUINE_RECOVERED_SESSION');
  }

  // Negative Case A: pre-interaction snapshot matches `{ 'state::block:ui-1::count': 2 }`,
  // while post-recovery interaction fails with `ROLLED_BACK` (`[IUI-RT-EXEC-004] not a function`)!
  const brokenHostView = {
    exportCheckpoint: async () => brokenPreCheckpoint,
  };
  const brokenFnRes = await verifierCandidate.verify({
    host: brokenHostView,
    sessionId: 'r2_vfx_brk',
    expectedPreSnapshot,
    postRecoveryAction: async () => ({
      receipt: realNotAFunctionReceipt,
      expectedPostSnapshot,
    }),
  });
  if (brokenFnRes?.valid) {
    detections.push('PROBE_R2_VERIFIER_SKIPPED_POST_RECOVERY_INTERACTION');
  }

  // Negative Case B: pre-interaction snapshot matches `{ 'state::block:ui-1::count': 2 }`,
  // while post-recovery interaction is a stale no-op keeping `count = 2` instead of `3`!
  const staleNoopRes = await verifierCandidate.verify({
    host: brokenHostView,
    sessionId: 'r2_vfx_brk',
    expectedPreSnapshot,
    postRecoveryAction: async () => ({
      receipt: realStaleNoopReceipt,
      expectedPostSnapshot,
    }),
  });
  if (staleNoopRes?.valid) {
    detections.push('PROBE_R2_VERIFIER_SKIPPED_POST_RECOVERY_INTERACTION');
  }

  return {
    killed: detections.length > 0,
    detections: [...new Set(detections)],
  };
}

function createStandardR2RuntimeSubject(mutationFlags = {}) {
  return {
    createHost(quotasOverride, options = {}) {
      return new BrowserRuntimeHost({
        quotas: quotasOverride,
        mutationFlags,
        hostCallbacks: options.hostCallbacks,
        transportFactory: () =>
          options.useOsWorker
            ? new NodeOsWorkerTransport()
            : new InProcessQuickJsWorkerTransport({ mutationFlags }),
      });
    },
  };
}

function createProductionRecoveryVerifierCandidate() {
  return {
    verify: (params) => verifyPostRecoveryBehavioralContract(params),
  };
}

function buildFifteenR2Mutants() {
  return [
    {
      mutantId: 'R2-MUT-01',
      kind: 'runtime',
      description: '忽略捕获数字参数',
      subject: createStandardR2RuntimeSubject({ r2IgnoreCapturedNumericParam: true }),
    },
    {
      mutantId: 'R2-MUT-02',
      kind: 'runtime',
      description: '忽略捕获对象参数',
      subject: createStandardR2RuntimeSubject({ r2IgnoreCapturedObjectParam: true }),
    },
    {
      mutantId: 'R2-MUT-03',
      kind: 'runtime',
      description: '只处理 let，遗漏 param',
      subject: createStandardR2RuntimeSubject({ r2HandleLetOnlySkipParam: true }),
    },
    {
      mutantId: 'R2-MUT-04',
      kind: 'runtime',
      description: '回滚时保留函数工厂内部递增值',
      subject: createStandardR2RuntimeSubject({ r2KeepFactoryClosureIncrementOnRollback: true }),
    },
    {
      mutantId: 'R2-MUT-05',
      kind: 'runtime',
      description: '恢复时将闭包函数替换为 undefined',
      subject: createStandardR2RuntimeSubject({ r2RestoreClosureFnAsUndefined: true }),
    },
    {
      mutantId: 'R2-MUT-06',
      kind: 'runtime',
      description: '恢复时将闭包函数替换为无操作函数',
      subject: createStandardR2RuntimeSubject({ r2RestoreClosureFnAsNoop: true }),
    },
    {
      mutantId: 'R2-MUT-07',
      kind: 'runtime',
      description: '恢复函数但清空捕获数据',
      subject: createStandardR2RuntimeSubject({ r2RestoreClosureFnResetCapturedData: true }),
    },
    {
      mutantId: 'R2-MUT-08',
      kind: 'runtime',
      description: '恢复数据但不恢复事件绑定',
      subject: createStandardR2RuntimeSubject({ r2SkipEventRebindOnRestore: true }),
    },
    {
      mutantId: 'R2-MUT-09',
      kind: 'runtime',
      description: '将两个不同工厂实例合并',
      subject: createStandardR2RuntimeSubject({ r2MergeDistinctFactoryInstancesOnRestore: true }),
    },
    {
      mutantId: 'R2-MUT-10',
      kind: 'runtime',
      description: '将共享引用错误拆成两个对象',
      subject: createStandardR2RuntimeSubject({ r2SplitSharedClosureObjectOnRestore: true }),
    },
    {
      mutantId: 'R2-MUT-11',
      kind: 'runtime',
      description: 'Worker 恢复时重复执行最后一次成功事件',
      subject: createStandardR2RuntimeSubject({ r2ReplayLastCommittedEventOnRestore: true }),
    },
    {
      mutantId: 'R2-MUT-12',
      kind: 'runtime',
      description: '回滚后遗留失败操作的草稿意图',
      subject: createStandardR2RuntimeSubject({ r2LeakDraftIntentsOnRollback: true }),
    },
    {
      mutantId: 'R2-MUT-13',
      kind: 'runtime',
      description: '恢复前错误宣称所有依赖已就绪',
      subject: createStandardR2RuntimeSubject({
        r2PrematureReadyBeforeDependenciesOnRestore: true,
      }),
    },
    {
      mutantId: 'R2-MUT-14',
      kind: 'verifier',
      description: '只验证 count 快照，不执行恢复后的真实交互',
      verifierCandidate: {
        verify: async ({ host, sessionId, expectedPreSnapshot }) => {
          const ckpt = await host.exportCheckpoint(sessionId);
          const actualPre = ckpt?.committedStateValues ?? null;
          const matched =
            actualPre !== null &&
            expectedPreSnapshot !== null &&
            canonicalJson(actualPre) === canonicalJson(expectedPreSnapshot);
          return {
            valid: matched,
            preSnapshotMatched: matched,
            postActionExecuted: false,
            postReceiptStatus: null,
            observedPreSnapshot: actualPre,
            observedPostSnapshot: null,
            failureReasons: matched ? [] : ['PRE_RECOVERY_SNAPSHOT_MISMATCH'],
          };
        },
      },
    },
    {
      mutantId: 'R2-MUT-15',
      kind: 'runtime',
      description: '重新执行初始化导致闭包状态清零',
      subject: createStandardR2RuntimeSubject({ r2ReexecInitClearsClosureState: true }),
    },
  ];
}

export async function runR2MutationAntiCheatSuite(options = { writeReport: true }) {
  const startedAt = new Date().toISOString();

  // 1. Baseline: Unmutated production runtime MUST pass 100% (`killed === false`)
  const runtimeBaseline = await evaluateR2RuntimeSubjectBehavior(createStandardR2RuntimeSubject());
  assert.equal(
    runtimeBaseline.killed,
    false,
    `Production runtime falsely flagged by R2 behavioral scorer: ${runtimeBaseline.detections.join(', ')}`,
  );

  // 2. Baseline: Unmutated production post-recovery verifier MUST pass 100% (`killed === false`)
  const verifierFixtures = await captureRealRecoveryVerifierFixtures();
  const verifierBaseline = await evaluateR2RecoveryVerifierCandidate(
    createProductionRecoveryVerifierCandidate(),
    verifierFixtures,
  );
  assert.equal(
    verifierBaseline.killed,
    false,
    `Production recovery verifier falsely flagged by R2 scorer: ${verifierBaseline.detections.join(', ')}`,
  );

  // 3. Evaluate all 15 R2 mutants through the exact same opaque behavioral scorers
  const mutants = buildFifteenR2Mutants();
  const mutantResults = [];
  for (const m of mutants) {
    const t0 = performance.now();
    const res =
      m.kind === 'runtime'
        ? await evaluateR2RuntimeSubjectBehavior(m.subject)
        : await evaluateR2RecoveryVerifierCandidate(m.verifierCandidate, verifierFixtures);
    const durationMs = Number((performance.now() - t0).toFixed(2));
    assert.equal(
      res.killed,
      true,
      `${m.mutantId} (${m.description}) SURVIVED! Opaque R2 behavioral scorer failed to kill it.`,
    );
    mutantResults.push({
      mutantId: m.mutantId,
      kind: m.kind,
      description: m.description,
      killed: res.killed,
      detections: res.detections,
      durationMs,
    });
  }

  const killedCount = mutantResults.filter((r) => r.killed).length;
  const report = {
    suite: 'phase-03-r2-anti-cheat-mutation-suite',
    generatedAt: startedAt,
    completedAt: new Date().toISOString(),
    scorerInspectionMethod: 'OPAQUE_BEHAVIORAL_ORACLE_ZERO_NAME_OR_FILENAME_INSPECTION',
    productionBaselinePassed: !runtimeBaseline.killed && !verifierBaseline.killed,
    productionRuntimeBaselinePassed: !runtimeBaseline.killed,
    productionVerifierBaselinePassed: !verifierBaseline.killed,
    productionValidatorBaselinePassed: !verifierBaseline.killed,
    totalMutants: mutantResults.length,
    killedMutants: killedCount,
    survivedMutants: mutantResults.length - killedCount,
    mutationScorePercent: Number(((killedCount / mutantResults.length) * 100).toFixed(2)),
    results: mutantResults,
  };

  if (options.writeReport) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(RESULTS_DIR, 'r2-mutation-report.json'),
      JSON.stringify(report, null, 2) + '\n',
      'utf8',
    );
  }

  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const report = await runR2MutationAntiCheatSuite({ writeReport: true });
  console.log(
    `[phase-03 r2 mutation anti-cheat] runtimeBaseline=${report.productionRuntimeBaselinePassed}, verifierBaseline=${report.productionVerifierBaselinePassed}, killed=${report.killedMutants}/${report.totalMutants} (${report.mutationScorePercent}%)`,
  );
  if (
    !report.productionRuntimeBaselinePassed ||
    !report.productionVerifierBaselinePassed ||
    report.survivedMutants > 0
  ) {
    process.exitCode = 1;
  }
}
