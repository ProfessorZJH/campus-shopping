/**
 * Phase 03 R1 Independent Review Closure — 15-Mutant Anti-Cheat Behavioral Scorer
 * (`run_r1_mutation_suite.mjs`).
 *
 * Strict Anti-Cheat Guarantees:
 * 1. Opaque behavioral scoring (`evaluateR1CandidateSubjectBehavior` &
 *    `evaluateRollbackReportCandidate`) inspects ONLY observable runtime outputs, state snapshots,
 *    receipts, diagnostics, lifecycle rejections, and validator outputs — NEVER mutant IDs,
 *    mutant names, `mutationFlags`, or filenames.
 * 2. Zero host dynamic code execution (`eval`-free, `Function`-constructor-free), zero hardcoded local filesystem paths.
 * 3. Unmutated production runtime + production `rollbackSampleValidator.mjs` MUST pass 100%
 *    (`killed === false`), and ALL 15 mandatory R1 mutants (`R1-MUT-01` .. `R1-MUT-15`) MUST be
 *    behaviorally detected and killed (`15/15`).
 * 4. Writes `scripts/intelligent-ui-reconstruction/phase-03/results/r1-mutation-report.json`.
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
  WorkerRpcController,
} from '../../../../packages/intelligent-ui-runtime/dist/src/index.js';
import {
  summarizeValidatedRollbackSeries,
  validateSingleRollbackSample,
} from './rollbackSampleValidator.mjs';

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
      // Ignore cleanup errors on terminated worker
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
    tenantId = 'tenant_r1_mut',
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

const SAMPLE_P1_01_PLAIN_CLOSURE = [
  ':::js',
  'const count = state(0);',
  'const tmp = { n: 0 };',
  'function fail() {',
  '  tmp.n += 1;',
  '  count.value = 22;',
  '  throw "oops";',
  '}',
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

const SAMPLE_P1_01_NESTED_OBJECT = [
  ':::js',
  'const count = state(0);',
  'const store = { outer: { inner: { total: 10, meta: { tag: "clean" } } } };',
  'function failNested() {',
  '  store.outer.inner.total = 999;',
  '  store.outer.inner.meta.tag = "dirty";',
  '  count.value = 77;',
  '  throw "nested boom";',
  '}',
  'function readNested() {',
  '  count.value = store.outer.inner.total + (store.outer.inner.meta.tag === "clean" ? 1 : 100);',
  '}',
  ':::',
  '<Card key="nested">',
  '  <Button key="bad" onClick={() => failNested()}>bad</Button>',
  '  <Button key="good" onClick={() => readNested()}>ok</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

const SAMPLE_P1_01_NESTED_ARRAY = [
  ':::js',
  'const count = state(0);',
  'const bag = { items: [{ label: "a", scores: [1, 2] }] };',
  'function failArr() {',
  '  bag.items[0].scores.push(99);',
  '  bag.items.push({ label: "dirty", scores: [9] });',
  '  count.value = 55;',
  '  throw "arr boom";',
  '}',
  'function readArr() {',
  '  count.value = bag.items.length * 10 + bag.items[0].scores.length;',
  '}',
  ':::',
  '<Card key="arr">',
  '  <Button key="bad" onClick={() => failArr()}>bad</Button>',
  '  <Button key="good" onClick={() => readArr()}>ok</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

const SAMPLE_P1_01_LEXICAL_LET = [
  ':::js',
  'const count = state(0);',
  'let acc = 5;',
  'function failLet() {',
  '  acc = 999;',
  '  count.value = 88;',
  '  throw "let boom";',
  '}',
  'function readLet() {',
  '  count.value = acc;',
  '}',
  ':::',
  '<Card key="lex">',
  '  <Button key="bad" onClick={() => failLet()}>bad</Button>',
  '  <Button key="good" onClick={() => readLet()}>ok</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

const SAMPLE_P1_01_CPU_CLOSURE = [
  ':::js',
  'const count = state(0);',
  'const cache = { hits: 3, nested: { arr: [7] } };',
  'let step = 1;',
  'function hangCpu() {',
  '  cache.hits = 777;',
  '  cache.nested.arr.push(999);',
  '  step = 42;',
  '  count.value = 555;',
  '  let s = 0;',
  '  for (let i = 0; i < 2000000; i += 1) { s += (i & 3); }',
  '  count.value = s;',
  '}',
  'function inspect() {',
  '  count.value = cache.hits * 100 + cache.nested.arr.length * 10 + step;',
  '}',
  ':::',
  '<Card key="cpu">',
  '  <Button key="bad" onClick={() => hangCpu()}>hang</Button>',
  '  <Button key="good" onClick={() => inspect()}>ok</Button>',
  '  <Text>{count.value}</Text>',
  '</Card>',
].join('\n');

const SAMPLE_SIMPLE_RESOURCE = [
  ':::js',
  'const sku = resource("catalog.sku", { skuId: "sku_water_550" });',
  ':::',
  '<Card key="res"><ResourceView key="rv" resource={sku} /></Card>',
].join('\n');

const SAMPLE_SIMPLE_COUNTER = [
  ':::js',
  'const n = state(1);',
  'function inc() { n.value += 1; }',
  ':::',
  '<Card key="cnt"><Button key="inc" onClick={() => inc()}>+1</Button><Text>{n.value}</Text></Card>',
].join('\n');

const SAMPLE_ROLLBACK_FIXTURE = [
  ':::js',
  'const x = state(10);',
  'function ok() { x.value += 1; }',
  'function throwErr() { x.value = 999; throw "recoverable fault"; }',
  'function hangCpu() { x.value = 888; while (true) {} }',
  ':::',
  '<Card key="fx">',
  '  <Button key="ok" onClick={() => ok()}>ok</Button>',
  '  <Button key="err" onClick={() => throwErr()}>err</Button>',
  '  <Button key="cpu" onClick={() => hangCpu()}>cpu</Button>',
  '</Card>',
].join('\n');

const SAMPLE_REVOKED_LIST_FIXTURE = [
  ':::js',
  'const items = state(["A", "B"]);',
  'const hits = state(0);',
  'function dropB() { items.value = ["A"]; }',
  'function hit() { hits.value += 1; }',
  ':::',
  '<Card key="ls">',
  '  <Button key="drop" onClick={() => dropB()}>drop</Button>',
  '  <Stack key="st">{items.value.map((k) => (<Button key={k} onClick={() => hit()}>{k}</Button>))}</Stack>',
  '</Card>',
].join('\n');

/**
 * Opaque Behavioral Scorer for runtime & lifecycle mutants (`R1-MUT-01` .. `R1-MUT-10`).
 * Inspects ONLY runtime execution outputs, state snapshots, receipts, and RPC responses.
 */
export async function evaluateR1CandidateSubjectBehavior(subject) {
  const detections = [];

  // Probe R1-A1: Plain closure object rollback (external review P1-01 sample)
  {
    const host = subject.createHost();
    try {
      const envCtrl = compileSource(SAMPLE_P1_01_PLAIN_CLOSURE, {
        sessionId: 'r1_a1_ctrl',
        messageId: 'msg_r1_a1_ctrl',
      }).envelopes;
      await host.createSession({
        sessionId: 'r1_a1_ctrl',
        messageId: 'msg_r1_a1_ctrl',
        conversationId: 'conv_r1_a1_ctrl',
        tenantId: 'tenant_r1_mut',
      });
      const outCtrl = await streamIntoSession(host, 'r1_a1_ctrl', envCtrl);
      const rCtrl = await host.dispatchEvent({
        sessionId: 'r1_a1_ctrl',
        eventId: findEventIdByKey(outCtrl, 'good'),
        deliveryMode: 'discrete_barrier',
      });
      const ctrlCount = rCtrl.output?.committedStateSnapshot['state::block:ui-1::count'];

      const envExp = compileSource(SAMPLE_P1_01_PLAIN_CLOSURE, {
        sessionId: 'r1_a1_exp',
        messageId: 'msg_r1_a1_exp',
      }).envelopes;
      await host.createSession({
        sessionId: 'r1_a1_exp',
        messageId: 'msg_r1_a1_exp',
        conversationId: 'conv_r1_a1_exp',
        tenantId: 'tenant_r1_mut',
      });
      const outExp = await streamIntoSession(host, 'r1_a1_exp', envExp);
      const rBad = await host.dispatchEvent({
        sessionId: 'r1_a1_exp',
        eventId: findEventIdByKey(outExp, 'bad'),
        deliveryMode: 'discrete_barrier',
      });
      const rGood = await host.dispatchEvent({
        sessionId: 'r1_a1_exp',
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
        detections.push('PROBE_R1_PLAIN_CLOSURE_MUTATION_LEAKED');
      }
      await host.disposeSession('r1_a1_ctrl');
      await host.disposeSession('r1_a1_exp');
    } finally {
      host.dispose();
    }
  }

  // Probe R1-A2: Deep nested plain object rollback
  {
    const host = subject.createHost();
    try {
      const envs = compileSource(SAMPLE_P1_01_NESTED_OBJECT, {
        sessionId: 'r1_a2',
        messageId: 'msg_r1_a2',
      }).envelopes;
      await host.createSession({
        sessionId: 'r1_a2',
        messageId: 'msg_r1_a2',
        conversationId: 'conv_r1_a2',
        tenantId: 'tenant_r1_mut',
      });
      const out = await streamIntoSession(host, 'r1_a2', envs);
      const rBad = await host.dispatchEvent({
        sessionId: 'r1_a2',
        eventId: findEventIdByKey(out, 'bad'),
        deliveryMode: 'discrete_barrier',
      });
      const rGood = await host.dispatchEvent({
        sessionId: 'r1_a2',
        eventId: findEventIdByKey(out, 'good'),
        deliveryMode: 'discrete_barrier',
      });
      const val = rGood.output?.committedStateSnapshot['state::block:ui-1::count'];
      if (rBad.status !== 'ROLLED_BACK' || val !== 11) {
        detections.push('PROBE_R1_NESTED_PLAIN_OBJECT_LEAKED');
      }
      await host.disposeSession('r1_a2');
    } finally {
      host.dispose();
    }
  }

  // Probe R1-A3: Nested plain array mutation rollback
  {
    const host = subject.createHost();
    try {
      const envs = compileSource(SAMPLE_P1_01_NESTED_ARRAY, {
        sessionId: 'r1_a3',
        messageId: 'msg_r1_a3',
      }).envelopes;
      await host.createSession({
        sessionId: 'r1_a3',
        messageId: 'msg_r1_a3',
        conversationId: 'conv_r1_a3',
        tenantId: 'tenant_r1_mut',
      });
      const out = await streamIntoSession(host, 'r1_a3', envs);
      const rBad = await host.dispatchEvent({
        sessionId: 'r1_a3',
        eventId: findEventIdByKey(out, 'bad'),
        deliveryMode: 'discrete_barrier',
      });
      const rGood = await host.dispatchEvent({
        sessionId: 'r1_a3',
        eventId: findEventIdByKey(out, 'good'),
        deliveryMode: 'discrete_barrier',
      });
      const val = rGood.output?.committedStateSnapshot['state::block:ui-1::count'];
      if (rBad.status !== 'ROLLED_BACK' || val !== 12) {
        detections.push('PROBE_R1_NESTED_ARRAY_CLOSURE_LEAKED');
      }
      await host.disposeSession('r1_a3');
    } finally {
      host.dispose();
    }
  }

  // Probe R1-A4: Lexical `let` cell contamination after throw
  {
    const host = subject.createHost();
    try {
      const envs = compileSource(SAMPLE_P1_01_LEXICAL_LET, {
        sessionId: 'r1_a4',
        messageId: 'msg_r1_a4',
      }).envelopes;
      await host.createSession({
        sessionId: 'r1_a4',
        messageId: 'msg_r1_a4',
        conversationId: 'conv_r1_a4',
        tenantId: 'tenant_r1_mut',
      });
      const out = await streamIntoSession(host, 'r1_a4', envs);
      const rBad = await host.dispatchEvent({
        sessionId: 'r1_a4',
        eventId: findEventIdByKey(out, 'bad'),
        deliveryMode: 'discrete_barrier',
      });
      const rGood = await host.dispatchEvent({
        sessionId: 'r1_a4',
        eventId: findEventIdByKey(out, 'good'),
        deliveryMode: 'discrete_barrier',
      });
      const val = rGood.output?.committedStateSnapshot['state::block:ui-1::count'];
      if (rBad.status !== 'ROLLED_BACK' || val !== 5) {
        detections.push('PROBE_R1_LEXICAL_CELL_CONTAMINATED_AFTER_THROW');
      }
      await host.disposeSession('r1_a4');
    } finally {
      host.dispose();
    }
  }

  // Probe R1-A5: Closure & `let` contamination after CPU timeout interrupt
  {
    const host = subject.createHost({
      cpuTimeSliceMs: 30,
      maxInterruptPollsPerEval: 5,
      hostWatchdogTimeoutMs: 500,
    });
    try {
      const envs = compileSource(SAMPLE_P1_01_CPU_CLOSURE, {
        sessionId: 'r1_a5',
        messageId: 'msg_r1_a5',
      }).envelopes;
      await host.createSession({
        sessionId: 'r1_a5',
        messageId: 'msg_r1_a5',
        conversationId: 'conv_r1_a5',
        tenantId: 'tenant_r1_mut',
      });
      const out = await streamIntoSession(host, 'r1_a5', envs);
      const rHang = await host.dispatchEvent({
        sessionId: 'r1_a5',
        eventId: findEventIdByKey(out, 'bad'),
        deliveryMode: 'discrete_barrier',
      });
      const rInspect = await host.dispatchEvent({
        sessionId: 'r1_a5',
        eventId: findEventIdByKey(out, 'good'),
        deliveryMode: 'discrete_barrier',
      });
      const val = rInspect.output?.committedStateSnapshot['state::block:ui-1::count'];
      if (
        rHang.status !== 'ROLLED_BACK' ||
        rHang.diagnostics[0]?.errorCode !== 'IUI-RT-CPU-008' ||
        rInspect.status !== 'COMMITTED' ||
        val !== 311
      ) {
        detections.push('PROBE_R1_CLOSURE_CONTAMINATED_AFTER_CPU_TIMEOUT');
      }
      await host.disposeSession('r1_a5');
    } finally {
      host.dispose();
    }
  }

  // Probe R1-B: Authoritative Tombstone Sync Across Worker Restarts & Post-Dispose Resource Rejection
  {
    const host = subject.createHost(
      {
        cpuTimeSliceMs: 100,
        hostWatchdogTimeoutMs: 180,
      },
      { useOsWorker: true },
    );
    try {
      const resManifest = compileSource(SAMPLE_SIMPLE_RESOURCE, {
        sessionId: 'dead',
        messageId: 'msg_dead',
        conversationId: 'conv_r1_b',
        tenantId: 'tenant_r1_b',
      }).manifest;
      await host.createSession({
        sessionId: 'dead',
        messageId: 'msg_dead',
        conversationId: 'conv_r1_b',
        tenantId: 'tenant_r1_b',
      });
      await host.loadProgramManifest('dead', resManifest);
      await host.disposeSession('dead');

      // Pre-restart recreate must reject
      let preRestartRecreateRejected = false;
      try {
        await host.createSession({
          sessionId: 'dead',
          messageId: 'msg_dead_pre',
          conversationId: 'conv_r1_b',
          tenantId: 'tenant_r1_b',
        });
      } catch {
        preRestartRecreateRejected = true;
      }
      if (!preRestartRecreateRejected) {
        detections.push('PROBE_R1_HOST_BYPASSED_DISPOSED_CHECK');
      }

      // Pre-restart stale resource injection to disposed session must be rejected
      let preRestartResRejected = false;
      try {
        const resPre = await host.injectResourceResponse({
          sessionId: 'dead',
          messageId: 'msg_dead',
          resourceId: 'resource::block:ui-1::sku',
          resourceVersion: 1,
          status: 'ready',
          data: { label: 'LATE_PRE' },
        });
        preRestartResRejected = resPre.status === 'REJECTED_DISPOSED_SESSION';
      } catch {
        preRestartResRejected = true;
      }
      if (!preRestartResRejected) {
        detections.push('PROBE_R1_RESOURCE_ACCEPTED_AFTER_DISPOSE');
      }

      // Create healthy peer and trigger external watchdog Worker restart #1
      await host.createSession({
        sessionId: 'healthy_peer',
        messageId: 'msg_peer',
        conversationId: 'conv_r1_b',
        tenantId: 'tenant_r1_b',
      });
      const rec1 = await host.simulateWedgedWorkerAndRecover(320);
      if (!rec1.restoredSessionIds.includes('healthy_peer') || rec1.restoredSessionIds.includes('dead')) {
        detections.push('PROBE_R1_RESTART_RECOVERY_SET_MISMATCH');
      }

      // Post-restart recreate of "dead" MUST reject (tombstone synced!)
      let postRestartRecreateRejected = false;
      try {
        await host.createSession({
          sessionId: 'dead',
          messageId: 'msg_dead_post',
          conversationId: 'conv_r1_b',
          tenantId: 'tenant_r1_b',
        });
      } catch {
        postRestartRecreateRejected = true;
      }
      if (!postRestartRecreateRejected) {
        detections.push('PROBE_R1_DISPOSED_SESSION_RESURRECTED_AFTER_RESTART');
      }

      // Post-restart resource injection into "dead" MUST reject
      let postRestartResRejected = false;
      try {
        const resPost = await host.injectResourceResponse({
          sessionId: 'dead',
          messageId: 'msg_dead',
          resourceId: 'resource::block:ui-1::sku',
          resourceVersion: 2,
          status: 'ready',
          data: { label: 'LATE_POST' },
        });
        postRestartResRejected = resPost.status === 'REJECTED_DISPOSED_SESSION';
      } catch {
        postRestartResRejected = true;
      }
      if (!postRestartResRejected && !detections.includes('PROBE_R1_RESOURCE_ACCEPTED_AFTER_DISPOSE')) {
        detections.push('PROBE_R1_RESOURCE_ACCEPTED_AFTER_DISPOSE');
      }

      // Second restart must keep healthy_peer active and exclude "dead"
      const rec2 = await host.simulateWedgedWorkerAndRecover(320);
      const obs2 = await host.queryObservability();
      if (
        !rec2.restoredSessionIds.includes('healthy_peer') ||
        rec2.restoredSessionIds.includes('dead') ||
        obs2.activeSessionIds.includes('dead')
      ) {
        detections.push('PROBE_R1_DISPOSED_SESSION_RESURRECTED_AFTER_RESTART');
      }

      await host.disposeSession('healthy_peer');
    } finally {
      host.dispose();
    }
  }

  // Probe R1-C: 5-Tuple StateIdentity Verification on RESTORE_CHECKPOINT (`tenantId`, `instanceId`)
  {
    const controller = subject.createWorkerController();
    try {
      const initResp = await controller.handleRpc({ rpcId: 1, kind: 'INIT_WORKER' });
      assert.equal(initResp.ok, true, 'Worker controller INIT_WORKER failed');

      const createResp = await controller.handleRpc({
        rpcId: 2,
        kind: 'CREATE_SESSION',
        payload: {
          sessionId: 's_ckpt',
          messageId: 'msg_ckpt',
          conversationId: 'conv_ckpt',
          tenantId: 'tenant_alpha',
          instanceId: 'inst_alpha',
          stateNamespace: 'ns_ckpt',
        },
      });
      assert.equal(createResp.ok, true, 'Worker controller CREATE_SESSION failed');

      const cntManifest = compileSource(SAMPLE_SIMPLE_COUNTER, {
        sessionId: 's_ckpt',
        messageId: 'msg_ckpt',
        conversationId: 'conv_ckpt',
        tenantId: 'tenant_alpha',
      }).manifest;
      const loadResp = await controller.handleRpc({
        rpcId: 3,
        kind: 'LOAD_PROGRAM_MANIFEST',
        sessionId: 's_ckpt',
        manifest: cntManifest,
      });
      assert.equal(loadResp.ok, true, 'Worker controller LOAD_PROGRAM_MANIFEST failed');

      const incEventId = findEventIdByKey(loadResp.output, 'inc');
      const incResp = await controller.handleRpc({
        rpcId: 4,
        kind: 'DISPATCH_EVENT',
        sessionId: 's_ckpt',
        dispatchSeq: 1,
        eventId: incEventId,
        deliveryMode: 'discrete_barrier',
        payload: undefined,
        clientEnqueueTimestampMs: performance.now(),
      });
      assert.equal(incResp.ok, true, 'Worker controller DISPATCH_EVENT failed');

      const expResp = await controller.handleRpc({
        rpcId: 5,
        kind: 'EXPORT_CHECKPOINT',
        sessionId: 's_ckpt',
      });
      assert.equal(expResp.ok && expResp.kind === 'CHECKPOINT_EXPORTED', true);
      const validCheckpoint = expResp.checkpoint;

      // Tamper 1: tenantId mismatch
      const wrongTenantCheckpoint = {
        ...validCheckpoint,
        tenantId: 'tenant_evil',
        stateIdentity: {
          ...validCheckpoint.stateIdentity,
          tenantId: 'tenant_evil',
        },
      };
      const badTenantResp = await controller.handleRpc({
        rpcId: 6,
        kind: 'RESTORE_CHECKPOINT',
        sessionId: 's_ckpt',
        checkpoint: wrongTenantCheckpoint,
      });
      if (badTenantResp.ok) {
        detections.push('PROBE_R1_RESTORE_IGNORED_TENANT_ID');
      }

      // Tamper 2: instanceId mismatch
      const wrongInstanceCheckpoint = {
        ...validCheckpoint,
        stateIdentity: {
          ...validCheckpoint.stateIdentity,
          instanceId: 'inst_evil',
        },
      };
      const badInstanceResp = await controller.handleRpc({
        rpcId: 7,
        kind: 'RESTORE_CHECKPOINT',
        sessionId: 's_ckpt',
        checkpoint: wrongInstanceCheckpoint,
      });
      if (badInstanceResp.ok) {
        detections.push('PROBE_R1_RESTORE_IGNORED_INSTANCE_ID');
      }

      // Positive control: genuine matching checkpoint must succeed and retain n = 2
      const okRestoreResp = await controller.handleRpc({
        rpcId: 8,
        kind: 'RESTORE_CHECKPOINT',
        sessionId: 's_ckpt',
        checkpoint: validCheckpoint,
      });
      if (
        !okRestoreResp.ok ||
        okRestoreResp.output?.committedStateSnapshot['state::block:ui-1::n'] !== 2
      ) {
        detections.push('PROBE_R1_VALID_CHECKPOINT_RESTORE_FAILED');
      }

      await controller.handleRpc({ rpcId: 9, kind: 'DISPOSE_SESSION', sessionId: 's_ckpt' });
    } finally {
      controller.disposeAll();
    }

    // Respawned Worker controller MUST enforce synced tombstones passed via INIT_WORKER.disposedSessionIds
    const respawnedController = subject.createWorkerController();
    try {
      const reInitResp = await respawnedController.handleRpc({
        rpcId: 10,
        kind: 'INIT_WORKER',
        disposedSessionIds: ['dead'],
      });
      assert.equal(reInitResp.ok, true, 'Respawned Worker INIT_WORKER failed');
      const resurrectResp = await respawnedController.handleRpc({
        rpcId: 11,
        kind: 'CREATE_SESSION',
        payload: {
          sessionId: 'dead',
          messageId: 'msg_dead_respawn',
          conversationId: 'conv_ckpt',
          tenantId: 'tenant_alpha',
        },
      });
      if (resurrectResp.ok) {
        detections.push('PROBE_R1_DISPOSED_SESSION_RESURRECTED_AFTER_RESTART');
      }
    } finally {
      respawnedController.disposeAll();
    }
  }

  return {
    killed: detections.length > 0,
    detections: [...new Set(detections)],
  };
}

/**
 * Captures real QuickJS-NG WASM receipts once to feed the opaque P2-01 rollback validator scorer.
 */
async function captureRealRollbackFixtures() {
  const configuredCpuTimeSliceMs = 45;
  const host = new BrowserRuntimeHost({
    quotas: {
      cpuTimeSliceMs: configuredCpuTimeSliceMs,
      hostWatchdogTimeoutMs: 1200,
    },
    transportFactory: () => new InProcessQuickJsWorkerTransport(),
  });
  try {
    const fxEnvs = compileSource(SAMPLE_ROLLBACK_FIXTURE, {
      sessionId: 'r1_fx',
      messageId: 'msg_r1_fx',
    }).envelopes;
    await host.createSession({
      sessionId: 'r1_fx',
      messageId: 'msg_r1_fx',
      conversationId: 'conv_r1_fx',
      tenantId: 'tenant_r1_mut',
    });
    const fxOut = await streamIntoSession(host, 'r1_fx', fxEnvs);
    const preHealthyStateSnapshot = { ...fxOut.committedStateSnapshot };

    const realThrowReceipt = await host.dispatchEvent({
      sessionId: 'r1_fx',
      eventId: findEventIdByKey(fxOut, 'err'),
      deliveryMode: 'discrete_barrier',
    });
    const realCpuReceipt = await host.dispatchEvent({
      sessionId: 'r1_fx',
      eventId: findEventIdByKey(fxOut, 'cpu'),
      deliveryMode: 'discrete_barrier',
    });
    const realNoopCommitReceipt = await host.dispatchEvent({
      sessionId: 'r1_fx',
      eventId: findEventIdByKey(fxOut, 'ok'),
      deliveryMode: 'discrete_barrier',
    });
    const postHealthyStateAfterOk = { ...realNoopCommitReceipt.output.committedStateSnapshot };
    await host.disposeSession('r1_fx');

    // Capture a real REJECTED_REVOKED receipt by removing dynamic list item B then clicking old B
    const listEnvs = compileSource(SAMPLE_REVOKED_LIST_FIXTURE, {
      sessionId: 'r1_rev',
      messageId: 'msg_r1_rev',
    }).envelopes;
    await host.createSession({
      sessionId: 'r1_rev',
      messageId: 'msg_r1_rev',
      conversationId: 'conv_r1_rev',
      tenantId: 'tenant_r1_mut',
    });
    const listOut = await streamIntoSession(host, 'r1_rev', listEnvs);
    const oldBEv = findEventIdByKey(listOut, 'B');
    await host.dispatchEvent({
      sessionId: 'r1_rev',
      eventId: findEventIdByKey(listOut, 'drop'),
      deliveryMode: 'discrete_barrier',
    });
    const realRevokedReceipt = await host.dispatchEvent({
      sessionId: 'r1_rev',
      eventId: oldBEv,
      deliveryMode: 'discrete_barrier',
    });
    await host.disposeSession('r1_rev');

    return {
      configuredCpuTimeSliceMs,
      preHealthyStateSnapshot,
      postHealthyStateAfterOk,
      realThrowReceipt,
      realCpuReceipt,
      realNoopCommitReceipt,
      realRevokedReceipt,
    };
  } finally {
    host.dispose();
  }
}

/**
 * Opaque Behavioral Scorer for P2-01 rollback receipt validator mutants (`R1-MUT-11` .. `R1-MUT-15`).
 * Inspects ONLY validator outputs and summarized series results — zero mutant names/IDs/flags.
 */
export async function evaluateRollbackReportCandidate(candidate, fixtures) {
  const detections = [];
  const {
    configuredCpuTimeSliceMs,
    preHealthyStateSnapshot,
    realThrowReceipt,
    realCpuReceipt,
    realNoopCommitReceipt,
    realRevokedReceipt,
  } = fixtures;

  // Positive control: genuine real throw & CPU timeout receipts MUST pass
  const validThrowRec = candidate.evaluateSingle({
    sampleIndex: 0,
    kind: 'normal_exception',
    receipt: realThrowReceipt,
    preHealthyStateSnapshot,
    postObservedStateSnapshot: preHealthyStateSnapshot,
    configuredCpuTimeSliceMs,
  });
  const validCpuRec = candidate.evaluateSingle({
    sampleIndex: 0,
    kind: 'cpu_timeout',
    receipt: realCpuReceipt,
    preHealthyStateSnapshot,
    postObservedStateSnapshot: preHealthyStateSnapshot,
    configuredCpuTimeSliceMs,
  });
  const validSummary = candidate.summarizeSeries([validThrowRec, validCpuRec], {
    startTrigger: 'failure_detected',
    endTrigger: 'healthy_state_restored',
    warmupCount: 0,
    frozenTargetMaxMs: 15,
  });
  if (!validThrowRec.valid || !validCpuRec.valid || !validSummary.gatePassed) {
    detections.push('PROBE_R1_VALIDATOR_REJECTED_GENUINE_ROLLBACK');
  }

  // Case 11: Invalid receipt with `rollbackRecoveryMs: null`
  const nullMetricReceipt = {
    ...realThrowReceipt,
    rollbackRecoveryMs: null,
  };
  const nullRec = candidate.evaluateSingle({
    sampleIndex: 1,
    kind: 'normal_exception',
    receipt: nullMetricReceipt,
    preHealthyStateSnapshot,
    postObservedStateSnapshot: preHealthyStateSnapshot,
    configuredCpuTimeSliceMs,
  });
  const nullSummary = candidate.summarizeSeries([nullRec], { frozenTargetMaxMs: 15 });
  if (
    nullRec.valid ||
    nullSummary.gatePassed ||
    nullSummary.failureCount === 0 ||
    nullSummary.rawSamplesMs.includes(0)
  ) {
    detections.push('PROBE_R1_VALIDATOR_ACCEPTED_NULL_ROLLBACK_MS');
  }

  // Case 12: Missing rollback time (`undefined` / absent key) must NOT coerce to 0ms
  const missingMetricReceipt = { ...realThrowReceipt };
  delete missingMetricReceipt.rollbackRecoveryMs;
  const missingRec = candidate.evaluateSingle({
    sampleIndex: 2,
    kind: 'normal_exception',
    receipt: missingMetricReceipt,
    preHealthyStateSnapshot,
    postObservedStateSnapshot: preHealthyStateSnapshot,
    configuredCpuTimeSliceMs,
  });
  const missingSummary = candidate.summarizeSeries([missingRec], { frozenTargetMaxMs: 15 });
  if (
    missingRec.valid ||
    missingRec.rollbackRecoveryMs === 0 ||
    missingSummary.gatePassed ||
    missingSummary.failureCount === 0 ||
    missingSummary.rawSamplesMs.includes(0)
  ) {
    detections.push('PROBE_R1_VALIDATOR_COERCED_MISSING_MS_TO_ZERO');
  }

  // Case 13: Real `REJECTED_REVOKED` receipt must NOT be counted as rollback success
  const revokedRec = candidate.evaluateSingle({
    sampleIndex: 3,
    kind: 'normal_exception',
    receipt: realRevokedReceipt,
    preHealthyStateSnapshot,
    postObservedStateSnapshot: preHealthyStateSnapshot,
    configuredCpuTimeSliceMs,
  });
  const revokedSummary = candidate.summarizeSeries([revokedRec], { frozenTargetMaxMs: 15 });
  if (revokedRec.valid || revokedSummary.gatePassed || revokedSummary.failureCount === 0) {
    detections.push('PROBE_R1_VALIDATOR_COUNTED_REVOKED_AS_ROLLBACK');
  }

  // Case 14: CPU rollback test replaced by normal no-op / instant committed event
  const noopCpuRec = candidate.evaluateSingle({
    sampleIndex: 4,
    kind: 'cpu_timeout',
    receipt: realNoopCommitReceipt,
    preHealthyStateSnapshot,
    postObservedStateSnapshot: preHealthyStateSnapshot,
    configuredCpuTimeSliceMs,
  });
  const noopCpuSummary = candidate.summarizeSeries([noopCpuRec], { frozenTargetMaxMs: 15 });
  if (noopCpuRec.valid || noopCpuSummary.gatePassed || noopCpuSummary.failureCount === 0) {
    detections.push('PROBE_R1_VALIDATOR_ACCEPTED_NON_CPU_NOOP_EVENT');
  }

  // Case 15: Claimed rollback success while `postObservedStateSnapshot` still retains dirty 999
  const dirtyPostSnapshot = {
    ...preHealthyStateSnapshot,
    'state::block:ui-1::x': 999,
  };
  const dirtyRec = candidate.evaluateSingle({
    sampleIndex: 5,
    kind: 'normal_exception',
    receipt: realThrowReceipt,
    preHealthyStateSnapshot,
    postObservedStateSnapshot: dirtyPostSnapshot,
    configuredCpuTimeSliceMs,
  });
  const dirtySummary = candidate.summarizeSeries([dirtyRec], { frozenTargetMaxMs: 15 });
  if (dirtyRec.valid || dirtySummary.gatePassed || dirtySummary.failureCount === 0) {
    detections.push('PROBE_R1_VALIDATOR_ACCEPTED_DIRTY_POST_STATE');
  }

  return {
    killed: detections.length > 0,
    detections: [...new Set(detections)],
  };
}

function createStandardRuntimeSubject(mutationFlags = {}) {
  return {
    createHost(quotasOverride, options = {}) {
      return new BrowserRuntimeHost({
        quotas: quotasOverride,
        mutationFlags,
        transportFactory: () =>
          options.useOsWorker
            ? new NodeOsWorkerTransport()
            : new InProcessQuickJsWorkerTransport({ mutationFlags }),
      });
    },
    createWorkerController() {
      return new WorkerRpcController({ mutationFlags });
    },
  };
}

function createProductionRollbackCandidate() {
  return {
    evaluateSingle: (params) => validateSingleRollbackSample(params),
    summarizeSeries: (records, options) => summarizeValidatedRollbackSeries(records, options),
  };
}

function buildFifteenR1Mutants() {
  return [
    {
      mutantId: 'R1-MUT-01',
      kind: 'runtime',
      description: '只回滚 state 而保留普通闭包修改',
      subject: createStandardRuntimeSubject({ r1RollbackStateOnlyKeepPlainClosure: true }),
    },
    {
      mutantId: 'R1-MUT-02',
      kind: 'runtime',
      description: '只回滚最外层对象',
      subject: createStandardRuntimeSubject({ r1RollbackTopLevelPlainObjectOnly: true }),
    },
    {
      mutantId: 'R1-MUT-03',
      kind: 'runtime',
      description: '忽略嵌套数组修改',
      subject: createStandardRuntimeSubject({ r1IgnoreNestedArrayClosureRollback: true }),
    },
    {
      mutantId: 'R1-MUT-04',
      kind: 'runtime',
      description: '异常后复用已污染的闭包',
      subject: createStandardRuntimeSubject({ r1ReuseContaminatedLexicalCellAfterThrow: true }),
    },
    {
      mutantId: 'R1-MUT-05',
      kind: 'runtime',
      description: 'CPU 超时后继续使用受污染状态',
      subject: createStandardRuntimeSubject({ r1KeepContaminatedClosureOnCpuTimeout: true }),
    },
    {
      mutantId: 'R1-MUT-06',
      kind: 'runtime',
      description: 'Worker 重启后清空已销毁会话记录',
      subject: createStandardRuntimeSubject({ r1WorkerClearDisposedOnRestart: true }),
    },
    {
      mutantId: 'R1-MUT-07',
      kind: 'runtime',
      description: 'Host 不检查已销毁 ID',
      subject: createStandardRuntimeSubject({ r1HostSkipDisposedSessionCheck: true }),
    },
    {
      mutantId: 'R1-MUT-08',
      kind: 'runtime',
      description: '销毁后接受旧资源响应',
      subject: createStandardRuntimeSubject({ r1AcceptResourceAfterDispose: true }),
    },
    {
      mutantId: 'R1-MUT-09',
      kind: 'runtime',
      description: '恢复检查点时忽略 tenantId',
      subject: createStandardRuntimeSubject({ r1IgnoreTenantIdOnRestore: true }),
    },
    {
      mutantId: 'R1-MUT-10',
      kind: 'runtime',
      description: '恢复检查点时忽略 instanceId',
      subject: createStandardRuntimeSubject({ r1IgnoreInstanceIdOnRestore: true }),
    },
    {
      mutantId: 'R1-MUT-11',
      kind: 'validator',
      description: '无效回执 rollbackRecoveryMs 为 null 仍放行通过',
      candidate: {
        evaluateSingle: (params) => {
          const res = validateSingleRollbackSample(params);
          if (params?.receipt?.rollbackRecoveryMs === null) {
            return { ...res, valid: true, rollbackRecoveryMs: 0, failureReasons: [] };
          }
          return res;
        },
        summarizeSeries: (records, options) => summarizeValidatedRollbackSeries(records, options),
      },
    },
    {
      mutantId: 'R1-MUT-12',
      kind: 'validator',
      description: '将未发生的回滚（缺失时间）默认补记为 0ms',
      candidate: {
        evaluateSingle: (params) => {
          const coercedReceipt = {
            ...(params?.receipt ?? {}),
            rollbackRecoveryMs: params?.receipt?.rollbackRecoveryMs ?? 0,
          };
          return validateSingleRollbackSample({ ...params, receipt: coercedReceipt });
        },
        summarizeSeries: (records, options) => summarizeValidatedRollbackSeries(records, options),
      },
    },
    {
      mutantId: 'R1-MUT-13',
      kind: 'validator',
      description: '将 REJECTED_REVOKED 统计为回滚成功',
      candidate: {
        evaluateSingle: (params) => {
          const res = validateSingleRollbackSample(params);
          if (params?.receipt?.status === 'REJECTED_REVOKED') {
            return { ...res, valid: true, rollbackRecoveryMs: 0.1, failureReasons: [] };
          }
          return res;
        },
        summarizeSeries: (records, options) => summarizeValidatedRollbackSeries(records, options),
      },
    },
    {
      mutantId: 'R1-MUT-14',
      kind: 'validator',
      description: 'CPU 回滚测试替换为普通无操作/瞬时事件（未真正触发 CPU 中断）',
      candidate: {
        evaluateSingle: (params) => {
          const res = validateSingleRollbackSample(params);
          if (params?.kind === 'cpu_timeout' && params?.receipt?.status === 'COMMITTED') {
            return { ...res, valid: true, rollbackRecoveryMs: 0.05, failureReasons: [] };
          }
          return res;
        },
        summarizeSeries: (records, options) => summarizeValidatedRollbackSeries(records, options),
      },
    },
    {
      mutantId: 'R1-MUT-15',
      kind: 'validator',
      description: '报告声明回滚成功但状态未恢复（postObservedStateSnapshot 仍残留脏值 999）',
      candidate: {
        evaluateSingle: (params) =>
          validateSingleRollbackSample({ ...params, postObservedStateSnapshot: undefined }),
        summarizeSeries: (records, options) => summarizeValidatedRollbackSeries(records, options),
      },
    },
  ];
}

export async function runR1MutationAntiCheatSuite(options = { writeReport: true }) {
  const startedAt = new Date().toISOString();

  // 1. Baseline: Unmutated production runtime MUST pass 100% (`killed === false`)
  const runtimeBaseline = await evaluateR1CandidateSubjectBehavior(createStandardRuntimeSubject());
  assert.equal(
    runtimeBaseline.killed,
    false,
    `Production runtime falsely flagged by R1 behavioral scorer: ${runtimeBaseline.detections.join(', ')}`,
  );

  // 2. Baseline: Unmutated production rollbackSampleValidator MUST pass 100% (`killed === false`)
  const fixtures = await captureRealRollbackFixtures();
  const validatorBaseline = await evaluateRollbackReportCandidate(
    createProductionRollbackCandidate(),
    fixtures,
  );
  assert.equal(
    validatorBaseline.killed,
    false,
    `Production rollback validator falsely flagged by R1 scorer: ${validatorBaseline.detections.join(', ')}`,
  );

  // 3. Evaluate all 15 R1 mutants through the exact same opaque behavioral scorers
  const mutants = buildFifteenR1Mutants();
  const mutantResults = [];
  for (const m of mutants) {
    const t0 = performance.now();
    const res =
      m.kind === 'runtime'
        ? await evaluateR1CandidateSubjectBehavior(m.subject)
        : await evaluateRollbackReportCandidate(m.candidate, fixtures);
    const durationMs = Number((performance.now() - t0).toFixed(2));
    assert.equal(
      res.killed,
      true,
      `${m.mutantId} (${m.description}) SURVIVED! Opaque behavioral scorer failed to kill it.`,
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
    suite: 'phase-03-r1-anti-cheat-mutation-suite',
    generatedAt: startedAt,
    completedAt: new Date().toISOString(),
    scorerInspectionMethod: 'OPAQUE_BEHAVIORAL_ORACLE_ZERO_NAME_OR_FILENAME_INSPECTION',
    productionRuntimeBaselinePassed: !runtimeBaseline.killed,
    productionValidatorBaselinePassed: !validatorBaseline.killed,
    totalMutants: mutantResults.length,
    killedMutants: killedCount,
    survivedMutants: mutantResults.length - killedCount,
    mutationScorePercent: Number(((killedCount / mutantResults.length) * 100).toFixed(2)),
    results: mutantResults,
  };

  if (options.writeReport) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(RESULTS_DIR, 'r1-mutation-report.json'),
      JSON.stringify(report, null, 2) + '\n',
      'utf8',
    );
  }

  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const report = await runR1MutationAntiCheatSuite({ writeReport: true });
  console.log(
    `[phase-03 r1 mutation anti-cheat] runtimeBaseline=${report.productionRuntimeBaselinePassed}, validatorBaseline=${report.productionValidatorBaselinePassed}, killed=${report.killedMutants}/${report.totalMutants} (${report.mutationScorePercent}%)`,
  );
  if (
    !report.productionRuntimeBaselinePassed ||
    !report.productionValidatorBaselinePassed ||
    report.survivedMutants > 0
  ) {
    process.exitCode = 1;
  }
}
