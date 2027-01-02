/**
 * Phase 03 R1 Pre-Fix Baseline Failure Reproduction Script (`reproduce_r1_baseline.mjs`).
 *
 * Captures and permanently records empirical failure evidence on the independent review base
 * (`5eebd1d3fe5b8b1da4f97af7f55e2a44f9cd329a`) BEFORE applying R1 fixes:
 *   1. P1-01: Plain mutable closure (`const tmp = { n: 0 }`) leaks `tmp.n += 1` after a failed
 *      event transaction (`ROLLED_BACK`) in BOTH Node + QuickJS-NG WASM and Chromium +
 *      Dedicated Web Worker + QuickJS-NG WASM (`Control good = 1` vs `After failed bad -> good = 2`).
 *   2. P1-02: Disposed `sessionId = "dead"` is erroneously resurrected after an external Host
 *      Watchdog forced Worker restart in Chromium + Dedicated Web Worker, and then skipped on
 *      a second Worker restart (state split between Host and Worker `disposedSessionIds`).
 *   3. P2-01: Pre-R1 benchmark logic `(r.rollbackRecoveryMs ?? 0)` silently coerced missing
 *      `rollbackRecoveryMs: null` (e.g. `REJECTED_REVOKED`) into `0` ms with `failureCount = 0`.
 *
 * NOTE: The output file `results/r1-pre-fix-reproduction-report.json` MUST NEVER BE DELETED
 * (Section 11 mandatory evidence retention).
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  resolveChromiumLaunchOptions,
  startThinBrowserHostServer,
} from './thinBrowserHostServer.mjs';

const runtimeReq = createRequire(
  new URL('../../../../packages/intelligent-ui-runtime/package.json', import.meta.url),
);
const { chromium } = runtimeReq('playwright');

const __filename = fileURLToPath(import.meta.url);
const RESULTS_DIR = path.join(PHASE03_SCRIPTS_DIR, 'results');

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
  '  <Button key="bad"',
  '    onClick={() => fail()}>bad</Button>',
  '  <Button key="good"',
  '    onClick={() => show()}>ok</Button>',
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
      tenantId: 'tenant_r1_repro',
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

async function reproduceP101InNodeQuickJs() {
  const host = new BrowserRuntimeHost({
    transportFactory: () => new InProcessQuickJsWorkerTransport(),
  });
  try {
    // Control Group A: click `good` directly
    const envA = compileSample(EXTERNAL_REVIEW_P1_01_SAMPLE, 'p101_ctrl', 'msg_ctrl');
    await host.createSession({
      sessionId: 'p101_ctrl',
      messageId: 'msg_ctrl',
      conversationId: 'conv_p101_ctrl',
      tenantId: 'tenant_r1_repro',
    });
    let outA = null;
    for (const env of envA) outA = await host.applyPatchEnvelope('p101_ctrl', env);
    const goodEvA = collectNodes(outA.evaluatedNodes).find((n) => n.localKey === 'good').events.onClick.eventId;
    const recGoodA = await host.dispatchEvent({
      sessionId: 'p101_ctrl',
      eventId: goodEvA,
      deliveryMode: 'discrete_barrier',
    });
    const controlGoodCount = recGoodA.output?.committedStateSnapshot['state::block:ui-1::count'];

    // Experiment Group B: click `bad` (ROLLED_BACK), then click `good`
    const envB = compileSample(EXTERNAL_REVIEW_P1_01_SAMPLE, 'p101_exp', 'msg_exp');
    await host.createSession({
      sessionId: 'p101_exp',
      messageId: 'msg_exp',
      conversationId: 'conv_p101_exp',
      tenantId: 'tenant_r1_repro',
    });
    let outB = null;
    for (const env of envB) outB = await host.applyPatchEnvelope('p101_exp', env);
    const nodesB = collectNodes(outB.evaluatedNodes);
    const badEvB = nodesB.find((n) => n.localKey === 'bad').events.onClick.eventId;
    const goodEvB = nodesB.find((n) => n.localKey === 'good').events.onClick.eventId;

    const recBadB = await host.dispatchEvent({
      sessionId: 'p101_exp',
      eventId: badEvB,
      deliveryMode: 'discrete_barrier',
    });
    const countAfterBadRollback = recBadB.output?.committedStateSnapshot['state::block:ui-1::count'];

    const recGoodB = await host.dispatchEvent({
      sessionId: 'p101_exp',
      eventId: goodEvB,
      deliveryMode: 'discrete_barrier',
    });
    const experimentGoodCount = recGoodB.output?.committedStateSnapshot['state::block:ui-1::count'];

    return {
      environment: 'Node + QuickJS-NG 0.12.1 WASM',
      controlGroupDirectGoodCount: controlGoodCount,
      experimentBadStatus: recBadB.status,
      experimentCountImmediatelyAfterBad: countAfterBadRollback,
      experimentGoodCountAfterFailedBad: experimentGoodCount,
      closureMutationLeaked: controlGoodCount !== experimentGoodCount,
    };
  } finally {
    host.dispose();
  }
}

async function reproduceInRealChromiumWorker() {
  const server = await startThinBrowserHostServer(0);
  let browser = null;
  try {
    browser = await chromium.launch(resolveChromiumLaunchOptions(chromium));
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${server.baseUrl}/harness/index.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#iui-engine-badge[data-ready="true"]', { timeout: 15000 });

    // 1. Reproduce P1-01 in real Chromium + Dedicated Web Worker + QuickJS-NG WASM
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
    const chrControlOut = await page.evaluate(() => window.__iuiBrowserHarness.getLastOutput());
    const chrControlCount = chrControlOut.committedStateSnapshot['state::block:ui-1::count'];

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
    const chrBadReceipt = await page.evaluate(() => window.__iuiBrowserHarness.getLastReceipt());
    const chrCountAfterBad = chrBadReceipt.output?.committedStateSnapshot['state::block:ui-1::count'];

    await page.locator('[data-key="good"]').click();
    await page.evaluate(() => window.__iuiBrowserHarness.waitForIdle());
    const chrExpOut = await page.evaluate(() => window.__iuiBrowserHarness.getLastOutput());
    const chrExpCount = chrExpOut.committedStateSnapshot['state::block:ui-1::count'];

    // 2. Reproduce P1-02 exact 10-step Chromium + Dedicated Web Worker sequence
    const p102Trace = await page.evaluate(async () => {
      const { BrowserRuntimeHost } = await import('/dist/browser/browserRuntimeHost.js');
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
        conversationId: 'conv_p102',
        tenantId: 'tenant_p102',
      });
      await host.disposeSession('dead');

      // Step 3 & 4: recreate "dead" before Worker restart -> rejected
      let recreateBeforeRestartRejected = false;
      let recreateBeforeError = '';
      try {
        await host.createSession({
          sessionId: 'dead',
          messageId: 'msg_dead_2',
          conversationId: 'conv_p102',
          tenantId: 'tenant_p102',
        });
      } catch (err) {
        recreateBeforeRestartRejected = true;
        recreateBeforeError = String(err);
      }

      // Step 5: create healthy session "healthy_peer"
      await host.createSession({
        sessionId: 'healthy_peer',
        messageId: 'msg_healthy',
        conversationId: 'conv_p102',
        tenantId: 'tenant_p102',
      });

      // Step 6: trigger external watchdog forced Worker restart #1
      const rec1 = await host.simulateWedgedWorkerAndRecover(1200);

      // Step 7 & 8: recreate "dead" after Worker restart #1
      let recreateAfterRestartSucceeded = false;
      let recreateAfterError = '';
      try {
        await host.createSession({
          sessionId: 'dead',
          messageId: 'msg_dead_resurrected',
          conversationId: 'conv_p102',
          tenantId: 'tenant_p102',
        });
        recreateAfterRestartSucceeded = true;
      } catch (err) {
        recreateAfterRestartSucceeded = false;
        recreateAfterError = String(err);
      }

      // Step 9 & 10: trigger external watchdog forced Worker restart #2 -> check if "dead" was skipped
      const rec2 = await host.simulateWedgedWorkerAndRecover(1200);
      const obsAfterRec2 = await host.queryObservability();
      host.dispose();

      return {
        step1_2_createdAndDisposedDead: true,
        step3_4_recreateBeforeRestartRejected: recreateBeforeRestartRejected,
        step3_4_error: recreateBeforeError,
        step6_firstWatchdogRestoredSessions: rec1.restoredSessionIds,
        step7_8_recreateAfterRestartErroneouslySucceeded: recreateAfterRestartSucceeded,
        step7_8_errorIfRejected: recreateAfterError,
        step9_10_secondWatchdogRestoredSessions: rec2.restoredSessionIds,
        step10_activeSessionsInWorkerAfterSecondRestart: obsAfterRec2.activeSessionIds,
        splitBrainReproduced:
          recreateAfterRestartSucceeded && !rec2.restoredSessionIds.includes('dead'),
      };
    });

    // 3. Reproduce P2-01 pre-fix `(r.rollbackRecoveryMs ?? 0)` coercion flaw on Benchmark source
    const benchSrc = fs.readFileSync(
      path.join(PHASE03_SCRIPTS_DIR, 'src', 'run_browser_performance_benchmark.mjs'),
      'utf8',
    );
    const hasNullishZeroCoercionInSource = benchSrc.includes('r.rollbackRecoveryMs ?? 0');
    const syntheticInvalidReceipt = {
      status: 'REJECTED_REVOKED',
      rollbackRecoveryMs: null,
      diagnostics: [],
    };
    const legacyCoercedSampleValueMs = Number(
      (syntheticInvalidReceipt.rollbackRecoveryMs ?? 0).toFixed(4),
    );

    return {
      browserVersion: `Chromium ${browser.version()}`,
      p101Chromium: {
        environment: `Chromium ${browser.version()} + Dedicated Web Worker + QuickJS-NG 0.12.1 WASM`,
        controlGroupDirectGoodCount: chrControlCount,
        experimentBadStatus: chrBadReceipt.status,
        experimentCountImmediatelyAfterBad: chrCountAfterBad,
        experimentGoodCountAfterFailedBad: chrExpCount,
        closureMutationLeaked: chrControlCount !== chrExpCount,
      },
      p102Chromium: p102Trace,
      p201BenchmarkAudit: {
        hasNullishZeroCoercionInSource,
        syntheticInvalidReceipt,
        legacyCoercedSampleValueMs,
        falselyTreatedNullAsZeroMs:
          hasNullishZeroCoercionInSource && legacyCoercedSampleValueMs === 0,
      },
    };
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

const nodeP101 = await reproduceP101InNodeQuickJs();
const chrResults = await reproduceInRealChromiumWorker();

const report = {
  reportKind: 'phase-03-r1-pre-fix-failure-reproduction',
  capturedOnBaseCommit: '5eebd1d3fe5b8b1da4f97af7f55e2a44f9cd329a',
  capturedAt: new Date().toISOString(),
  note: 'Captured BEFORE applying R1 runtime/lifecycle/benchmark fixes. Preserved permanently per Section 11.',
  P1_01_plainClosureRollbackLeak: {
    nodeQuickJsWasm: nodeP101,
    chromiumDedicatedWorkerQuickJsWasm: chrResults.p101Chromium,
  },
  P1_02_disposedSessionResurrectionAfterWorkerRestart: chrResults.p102Chromium,
  P2_01_missingRollbackTimeCoercedToZero: chrResults.p201BenchmarkAudit,
};

const outPath = path.join(RESULTS_DIR, 'r1-pre-fix-reproduction-report.json');
fs.mkdirSync(RESULTS_DIR, { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify(report, null, 2));
