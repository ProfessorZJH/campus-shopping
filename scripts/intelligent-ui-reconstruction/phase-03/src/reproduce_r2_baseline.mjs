/**
 * Phase 03 R2 Pre-Fix Baseline Failure Reproduction Script (`reproduce_r2_baseline.mjs`).
 *
 * Captures and permanently records empirical failure evidence on the independent review base
 * (`58e8508769ccd38c813e2ce7bf52e784feb6a369`) BEFORE applying R2 fixes:
 *   1. P1-03 Variant 1 (`make(0)` captured numeric parameter `n`):
 *      - Control Group A: direct `good` -> `count = 1`.
 *      - Experiment Group B: `bad` (`ROLLED_BACK`, `count = 0`) -> `good` -> erroneously `count = 2`
 *        in BOTH Node + QuickJS-NG WASM and Chromium + Dedicated Web Worker + QuickJS-NG WASM.
 *   2. P1-03 Variant 2 (`make({ n: 0 })` captured object parameter `box`):
 *      - Control Group A: direct `good` -> `count = 1`.
 *      - Experiment Group B: `bad` (`ROLLED_BACK`, `count = 0`) -> `good` -> erroneously `count = 2`
 *        in BOTH Node + QuickJS-NG WASM and Chromium + Dedicated Web Worker + QuickJS-NG WASM.
 *   3. P1-04 (`const fn = make(0)` after forced Worker restart):
 *      - Step 3: `increase` -> `count = 1`.
 *      - Step 4: `show` -> `count = 2`.
 *      - Step 5: `simulateWedgedWorkerAndRecover` forces Worker termination and respawn.
 *      - Step 6: `show` -> erroneously `status = ROLLED_BACK` with `[IUI-RT-EXEC-004] not a function`
 *        in BOTH Node OS Worker + QuickJS-NG WASM and Chromium + Dedicated Web Worker + QuickJS-NG WASM.
 *
 * NOTE: `results/r2-pre-fix-reproduction-report.json` MUST NEVER BE DELETED (Section 2, 5, 11).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Worker as NodeWorkerThread } from 'node:worker_threads';

import {
  createCompilerSession,
  loadFrozenComponentRegistry,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import {
  BrowserRuntimeHost,
  InProcessQuickJsWorkerTransport,
} from '../../../../packages/intelligent-ui-runtime/dist/src/index.js';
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

const RESULTS_DIR = path.join(PHASE03_SCRIPTS_DIR, 'results');
const WORKER_ENTRY_JS = path.join(
  REPO_ROOT,
  'packages',
  'intelligent-ui-runtime',
  'dist',
  'src',
  'worker',
  'runtime.worker.js',
);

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

const utf8Enc = new TextEncoder();
const registry = loadFrozenComponentRegistry();

function compileSample(rawSource, sessionId, messageId) {
  const session = createCompilerSession(
    {
      sessionId,
      messageId,
      conversationId: `conv_${sessionId}`,
      tenantId: 'tenant_r2_repro',
    },
    registry,
  );
  const envelopes = [];
  const bytes = utf8Enc.encode(rawSource);
  for (let i = 0; i < bytes.byteLength; i += 40) {
    const delta = session.pushBytes(bytes.subarray(i, Math.min(bytes.byteLength, i + 40)));
    if (delta.envelope) envelopes.push(delta.envelope);
  }
  const fin = session.finish('EOF_NORMAL');
  if (fin.envelope) envelopes.push(fin.envelope);
  session.dispose();
  return envelopes;
}

function collectNodes(nodes, out = []) {
  for (const n of nodes || []) {
    out.push(n);
    if (Array.isArray(n.children) && n.children.length > 0) collectNodes(n.children, out);
  }
  return out;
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
      // Ignore cleanup errors
    }
    void this.worker.terminate();
  }
}

async function runP103InNodeQuickJs(rawSource, tag) {
  const host = new BrowserRuntimeHost({
    transportFactory: () => new InProcessQuickJsWorkerTransport(),
  });
  try {
    const envA = compileSample(rawSource, `${tag}_ctrl`, `msg_${tag}_ctrl`);
    await host.createSession({
      sessionId: `${tag}_ctrl`,
      messageId: `msg_${tag}_ctrl`,
      conversationId: `conv_${tag}_ctrl`,
      tenantId: 'tenant_r2_repro',
    });
    let outA = null;
    for (const env of envA) outA = await host.applyPatchEnvelope(`${tag}_ctrl`, env);
    const goodEvA = collectNodes(outA.evaluatedNodes).find((n) => n.localKey === 'good').events.onClick.eventId;
    const recGoodA = await host.dispatchEvent({
      sessionId: `${tag}_ctrl`,
      eventId: goodEvA,
      deliveryMode: 'discrete_barrier',
    });
    const controlGoodCount = recGoodA.output?.committedStateSnapshot['state::block:ui-1::count'];

    const envB = compileSample(rawSource, `${tag}_exp`, `msg_${tag}_exp`);
    await host.createSession({
      sessionId: `${tag}_exp`,
      messageId: `msg_${tag}_exp`,
      conversationId: `conv_${tag}_exp`,
      tenantId: 'tenant_r2_repro',
    });
    let outB = null;
    for (const env of envB) outB = await host.applyPatchEnvelope(`${tag}_exp`, env);
    const nodesB = collectNodes(outB.evaluatedNodes);
    const badEvB = nodesB.find((n) => n.localKey === 'bad').events.onClick.eventId;
    const goodEvB = nodesB.find((n) => n.localKey === 'good').events.onClick.eventId;

    const recBadB = await host.dispatchEvent({
      sessionId: `${tag}_exp`,
      eventId: badEvB,
      deliveryMode: 'discrete_barrier',
    });
    const countAfterBad = recBadB.output?.committedStateSnapshot['state::block:ui-1::count'];

    const recGoodB = await host.dispatchEvent({
      sessionId: `${tag}_exp`,
      eventId: goodEvB,
      deliveryMode: 'discrete_barrier',
    });
    const experimentGoodCount = recGoodB.output?.committedStateSnapshot['state::block:ui-1::count'];

    return {
      environment: 'Node + QuickJS-NG 0.12.1 WASM',
      controlGroupDirectGoodCount: controlGoodCount,
      experimentBadStatus: recBadB.status,
      experimentCountImmediatelyAfterBad: countAfterBad,
      experimentGoodCountAfterFailedBad: experimentGoodCount,
      capturedParameterMutationLeaked: controlGoodCount !== experimentGoodCount,
    };
  } finally {
    host.dispose();
  }
}

async function runP104InNodeOsWorker() {
  const host = new BrowserRuntimeHost({
    quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 260 },
    transportFactory: () => new NodeOsWorkerTransport(),
  });
  try {
    const envs = compileSample(EXTERNAL_REVIEW_P1_04_SAMPLE, 'p104_node', 'msg_p104_node');
    await host.createSession({
      sessionId: 'p104_node',
      messageId: 'msg_p104_node',
      conversationId: 'conv_p104_node',
      tenantId: 'tenant_r2_repro',
    });
    let out0 = null;
    for (const env of envs) out0 = await host.applyPatchEnvelope('p104_node', env);
    const nodes0 = collectNodes(out0.evaluatedNodes);
    const incEv = nodes0.find((n) => n.localKey === 'inc').events.onClick.eventId;
    const goodEv = nodes0.find((n) => n.localKey === 'good').events.onClick.eventId;

    const step3Inc = await host.dispatchEvent({
      sessionId: 'p104_node',
      eventId: incEv,
      deliveryMode: 'discrete_barrier',
    });
    const step4Show = await host.dispatchEvent({
      sessionId: 'p104_node',
      eventId: goodEv,
      deliveryMode: 'discrete_barrier',
    });
    const step5Recovery = await host.simulateWedgedWorkerAndRecover(1000);
    const step6ShowAfterRestart = await host.dispatchEvent({
      sessionId: 'p104_node',
      eventId: goodEv,
      deliveryMode: 'discrete_barrier',
    });

    return {
      environment: 'Node OS Worker + QuickJS-NG 0.12.1 WASM',
      step3_increaseCount: step3Inc.output?.committedStateSnapshot['state::block:ui-1::count'],
      step4_showBeforeRestartCount: step4Show.output?.committedStateSnapshot['state::block:ui-1::count'],
      step5_restoredSessionIds: step5Recovery.restoredSessionIds,
      step6_showAfterRestartStatus: step6ShowAfterRestart.status,
      step6_showAfterRestartErrorCode: step6ShowAfterRestart.diagnostics?.[0]?.errorCode ?? null,
      step6_showAfterRestartDiagnosticMessage: step6ShowAfterRestart.diagnostics?.[0]?.message ?? null,
      step6_showAfterRestartCount:
        step6ShowAfterRestart.output?.committedStateSnapshot['state::block:ui-1::count'] ?? null,
      notAFunctionFailureReproduced:
        step6ShowAfterRestart.status === 'ROLLED_BACK' &&
        String(step6ShowAfterRestart.diagnostics?.[0]?.message ?? '').includes('not a function'),
    };
  } finally {
    host.dispose();
  }
}

async function runAllInRealChromiumWorker() {
  const server = await startThinBrowserHostServer(0);
  let browser = null;
  try {
    browser = await chromium.launch(resolveChromiumLaunchOptions(chromium));
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${server.baseUrl}/harness/index.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#iui-engine-badge[data-ready="true"]', { timeout: 15000 });

    const runChromiumP103Variant = async (rawSource, prefix) => {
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
      const ctrlCount = ctrlOut.committedStateSnapshot['state::block:ui-1::count'];
      await page.evaluate((sid) => window.__iuiBrowserHarness.disposeSession(sid), `${prefix}_ctrl`);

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
      const expCount = expOut.committedStateSnapshot['state::block:ui-1::count'];
      await page.evaluate((sid) => window.__iuiBrowserHarness.disposeSession(sid), `${prefix}_exp`);

      return {
        environment: `Chromium ${browser.version()} + Dedicated Web Worker + QuickJS-NG 0.12.1 WASM`,
        controlGroupDirectGoodCount: ctrlCount,
        experimentBadStatus: badRec.status,
        experimentCountImmediatelyAfterBad: countAfterBad,
        experimentGoodCountAfterFailedBad: expCount,
        capturedParameterMutationLeaked: ctrlCount !== expCount,
      };
    };

    const p103NumericChromium = await runChromiumP103Variant(
      EXTERNAL_REVIEW_P1_03_NUMERIC_SAMPLE,
      'chr_p103_num',
    );
    const p103BoxChromium = await runChromiumP103Variant(
      EXTERNAL_REVIEW_P1_03_BOX_SAMPLE,
      'chr_p103_box',
    );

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
      await host.ensureReady();

      const compileResp = await fetch('/api/compile-envelopes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: 'chr_p104',
          messageId: 'msg_chr_p104',
          conversationId: 'conv_chr_p104',
          tenantId: 'tenant_r2_repro',
          rawSource: p104Source,
          chunkSize: 40,
        }),
      });
      const { envelopes } = await compileResp.json();
      await host.createSession({
        sessionId: 'chr_p104',
        messageId: 'msg_chr_p104',
        conversationId: 'conv_chr_p104',
        tenantId: 'tenant_r2_repro',
      });
      let out0 = null;
      for (const env of envelopes) out0 = await host.applyPatchEnvelope('chr_p104', env);
      const allNodes = collect(out0.evaluatedNodes);
      const incEvId = allNodes.find((n) => n.localKey === 'inc').events.onClick.eventId;
      const goodEvId = allNodes.find((n) => n.localKey === 'good').events.onClick.eventId;

      const s3 = await host.dispatchEvent({
        sessionId: 'chr_p104',
        eventId: incEvId,
        deliveryMode: 'discrete_barrier',
      });
      const s4 = await host.dispatchEvent({
        sessionId: 'chr_p104',
        eventId: goodEvId,
        deliveryMode: 'discrete_barrier',
      });
      const s5 = await host.simulateWedgedWorkerAndRecover(1000);
      const s6 = await host.dispatchEvent({
        sessionId: 'chr_p104',
        eventId: goodEvId,
        deliveryMode: 'discrete_barrier',
      });

      host.dispose();
      return {
        step3_increaseCount: s3.output?.committedStateSnapshot['state::block:ui-1::count'],
        step4_showBeforeRestartCount: s4.output?.committedStateSnapshot['state::block:ui-1::count'],
        step5_restoredSessionIds: s5.restoredSessionIds,
        step5_workerDisasterRecoveryMs: s5.workerDisasterRecoveryMs,
        step6_showAfterRestartStatus: s6.status,
        step6_showAfterRestartErrorCode: s6.diagnostics?.[0]?.errorCode ?? null,
        step6_showAfterRestartDiagnosticMessage: s6.diagnostics?.[0]?.message ?? null,
        step6_showAfterRestartCount:
          s6.output?.committedStateSnapshot['state::block:ui-1::count'] ?? null,
      };
    }, EXTERNAL_REVIEW_P1_04_SAMPLE);

    return {
      browserVersion: `Chromium ${browser.version()}`,
      p103NumericChromium,
      p103BoxChromium,
      p104Chromium: {
        environment: `Chromium ${browser.version()} + Dedicated Web Worker + QuickJS-NG 0.12.1 WASM`,
        ...p104Chromium,
        notAFunctionFailureReproduced:
          p104Chromium.step6_showAfterRestartStatus === 'ROLLED_BACK' &&
          String(p104Chromium.step6_showAfterRestartDiagnosticMessage ?? '').includes('not a function'),
      },
    };
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

async function main() {
  const p103NumericNode = await runP103InNodeQuickJs(
    EXTERNAL_REVIEW_P1_03_NUMERIC_SAMPLE,
    'p103_num',
  );
  const p103BoxNode = await runP103InNodeQuickJs(EXTERNAL_REVIEW_P1_03_BOX_SAMPLE, 'p103_box');
  const p104Node = await runP104InNodeOsWorker();
  const chr = await runAllInRealChromiumWorker();

  assert.equal(p103NumericNode.controlGroupDirectGoodCount, 1);
  assert.equal(p103NumericNode.experimentGoodCountAfterFailedBad, 2);
  assert.equal(p103BoxNode.controlGroupDirectGoodCount, 1);
  assert.equal(p103BoxNode.experimentGoodCountAfterFailedBad, 2);
  assert.equal(chr.p103NumericChromium.controlGroupDirectGoodCount, 1);
  assert.equal(chr.p103NumericChromium.experimentGoodCountAfterFailedBad, 2);
  assert.equal(chr.p103BoxChromium.controlGroupDirectGoodCount, 1);
  assert.equal(chr.p103BoxChromium.experimentGoodCountAfterFailedBad, 2);
  assert.equal(p104Node.notAFunctionFailureReproduced, true);
  assert.equal(chr.p104Chromium.notAFunctionFailureReproduced, true);

  const report = {
    reportKind: 'PHASE_03_R2_PRE_FIX_BASELINE_FAILURE_EVIDENCE',
    baseHeadSha: '58e8508769ccd38c813e2ce7bf52e784feb6a369',
    capturedAt: new Date().toISOString(),
    p1_03_captured_parameter_mutation_leak: {
      variant1_numeric_param_make_0: {
        nodeQuickJsWasm: p103NumericNode,
        chromiumDedicatedWorker: chr.p103NumericChromium,
      },
      variant2_object_param_make_box: {
        nodeQuickJsWasm: p103BoxNode,
        chromiumDedicatedWorker: chr.p103BoxChromium,
      },
    },
    p1_04_worker_restart_closure_not_a_function: {
      nodeOsWorkerQuickJsWasm: p104Node,
      chromiumDedicatedWorker: chr.p104Chromium,
    },
  };

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const outPath = path.join(RESULTS_DIR, 'r2-pre-fix-reproduction-report.json');
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
