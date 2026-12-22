import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { IncrementalCompilerSession, compileOnce } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { getScenarioById } from '../scenarios/index.ts';
import {
  runRouteAOneShot,
  runRouteBReactiveCycle,
  runRouteBStreamingParseOnly,
} from '../comparison/openuiControl.ts';
import { createRouteBSession } from '../comparison/openuiRuntimeAdapter.ts';
import {
  OPENUI_COMPARISON_TASKS,
  OPENUI_COUNTER_SOURCE,
  OPENUI_DORM_BUDGET_SOURCE,
  OPENUI_STREAMING_BUDGET_BATCHES,
  OPENUI_WEIGHTED_SCORING_SOURCE,
} from '../comparison/scenarios-openui.ts';
import type { VNode } from '../shared/protocol.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(EXP_ROOT, '../..');
// Phase 00.2 writes to its own directory so Phase 00 & Phase 00.1 historical evidence stay untouched!
const OUT_DIR = path.join(REPO_ROOT, 'var', 'verify', 'genui-rebuild-phase00-2');

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

function summarize(samples: number[], failures = 0) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, x) => acc + x, 0);
  return {
    n: samples.length,
    failures,
    min: sorted.length ? Number(sorted[0].toFixed(3)) : 0,
    mean: sorted.length ? Number((sum / sorted.length).toFixed(3)) : 0,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: samples.length >= 100 ? percentile(sorted, 99) : null,
    max: sorted.length ? Number(sorted[sorted.length - 1].toFixed(3)) : 0,
    rawSamples: samples.map((x) => Number(x.toFixed(3))),
  };
}

function findEventId(node: VNode, propId: string, eventName: string): string | null {
  if (node.props.id === propId && node.events?.[eventName]) return node.events[eventName];
  if (node.children) {
    for (const c of node.children) {
      const hit = findEventId(c, propId, eventName);
      if (hit) return hit;
    }
  }
  return null;
}

function estimateTokensApprox(text: string): number {
  return Math.ceil(text.length / 3.2);
}

function measureDistBundles() {
  const distAssets = path.join(EXP_ROOT, 'dist', 'assets');
  if (!fs.existsSync(distAssets)) return { built: false, files: [] };
  const files = fs.readdirSync(distAssets).map((name) => {
    const full = path.join(distAssets, name);
    const buf = fs.readFileSync(full);
    const gz = zlib.gzipSync(buf, { level: 9 });
    return {
      name,
      rawBytes: buf.byteLength,
      gzipBytes: gz.byteLength,
      rawKB: Number((buf.byteLength / 1024).toFixed(2)),
      gzipKB: Number((gz.byteLength / 1024).toFixed(2)),
    };
  });
  const initialJs = files.filter((f) => f.name.endsWith('.js') && (f.name.startsWith('index-') || f.name.startsWith('vue-vendor-')));
  const openuiChunk = files.filter((f) => f.name.startsWith('openui-control-'));
  const initialCss = files.filter((f) => f.name.endsWith('.css'));
  const workerJs = files.filter((f) => f.name.endsWith('.js') && !initialJs.includes(f) && !openuiChunk.includes(f));
  const wasmFiles = files.filter((f) => f.name.endsWith('.wasm'));
  const sumGz = (arr: typeof files) => Number(arr.reduce((a, f) => a + f.gzipKB, 0).toFixed(2));
  return {
    built: true,
    initialBundleGzipKB: Number((sumGz(initialJs) + sumGz(initialCss)).toFixed(2)),
    routeBOpenUiChunkGzipKB: sumGz(openuiChunk),
    routeCAsyncWorkerJsGzipKB: sumGz(workerJs),
    routeCAsyncWasmGzipKB: wasmFiles.length ? Math.min(...wasmFiles.map((w) => w.gzipKB)) : 0,
    asyncWasmCount: wasmFiles.length,
    files,
  };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const scCounter = getScenarioById('counter')!;
  const scBudget = getScenarioById('dorm-budget')!;
  const scScoring = getScenarioById('product-scoring')!;
  const scStream = getScenarioById('streaming-state-preservation')!;

  // 1. Cold start comparison: Route B vs Route C
  const coldB0 = performance.now();
  const coldBSess = createRouteBSession();
  const coldBRender = coldBSess.render(OPENUI_COUNTER_SOURCE, false);
  const routeBColdInitAndFirstRenderMs = Number((performance.now() - coldB0).toFixed(3));
  coldBSess.dispose();

  const coldC0 = performance.now();
  const sandbox = await QuickJsSandboxHost.create();
  const coldCRender = sandbox.loadProgram(compileOnce('cold-c-probe', scCounter.source));
  const routeCColdInitAndFirstRenderMs = Number((performance.now() - coldC0).toFixed(3));
  sandbox.disposeMessage('cold-c-probe');

  // 2. Fair 30-sample apples-to-apples benchmarks on SHARED tasks (Counter, Dorm Budget, Weighted Scoring, Streaming)
  const routeACounterParse: number[] = [];
  const routeABudgetParse: number[] = [];

  const routeBCounterInit: number[] = [];
  const routeBCounterRender: number[] = [];
  const routeBBudgetRender: number[] = [];
  const routeBScoringRender: number[] = [];
  const routeBStreamParse: number[] = [];
  const routeBStreamFullPreserve: number[] = [];
  let routeBFailures = 0;

  const routeCCounterCompile: number[] = [];
  const routeCCounterExec: number[] = [];
  const routeCBudgetCompile: number[] = [];
  const routeCBudgetExec: number[] = [];
  const routeCScoringCompile: number[] = [];
  const routeCStreamFullPreserve: number[] = [];
  const routeCProgramUpgrade: number[] = [];
  let routeCFailures = 0;

  for (let i = 0; i < 30; i++) {
    // Route A parse-only baseline
    routeACounterParse.push(runRouteAOneShot(OPENUI_COUNTER_SOURCE).parseMs);
    routeABudgetParse.push(runRouteAOneShot(OPENUI_DORM_BUDGET_SOURCE).parseMs);

    // Route B full reactive runtime (Counter, Budget, Scoring)
    const rbC = await runRouteBReactiveCycle(OPENUI_COUNTER_SOURCE, [
      { kind: 'action', propId: 'btn-inc' },
      { kind: 'action', propId: 'btn-inc' },
      { kind: 'action', propId: 'btn-dec' },
    ]);
    if (rbC.ok && rbC.finalState['$count'] === 1) {
      routeBCounterInit.push(rbC.initMs);
      routeBCounterRender.push(rbC.firstRenderMs);
    } else {
      routeBFailures += 1;
    }

    const rbB = await runRouteBReactiveCycle(OPENUI_DORM_BUDGET_SOURCE, [
      { kind: 'set', target: '$people', value: 3 },
      { kind: 'set', target: '$budget', value: 180 },
      { kind: 'action', propId: 'lamp-inc' },
    ]);
    if (rbB.ok) routeBBudgetRender.push(rbB.firstRenderMs);
    else routeBFailures += 1;

    const rbS = await runRouteBReactiveCycle(OPENUI_WEIGHTED_SCORING_SOURCE, [
      { kind: 'set', target: '$wPrice', value: 0 },
      { kind: 'set', target: '$wBattery', value: 100 },
    ]);
    if (rbS.ok) routeBScoringRender.push(rbS.firstRenderMs);
    else routeBFailures += 1;

    routeBStreamParse.push(runRouteBStreamingParseOnly(OPENUI_STREAMING_BUDGET_BATCHES).totalMs);

    // Route B 2-batch streaming + user setBinding(200) + Batch 2 preserve check
    const rbSt0 = performance.now();
    const sB = createRouteBSession();
    sB.render(OPENUI_STREAMING_BUDGET_BATCHES[0], true);
    sB.setBinding('$budget', 200);
    sB.render(OPENUI_STREAMING_BUDGET_BATCHES.join(''), false);
    const rbStDt = performance.now() - rbSt0;
    if (sB.findByPropId('stream-metric-budget')?.props.value === 200) {
      routeBStreamFullPreserve.push(rbStDt);
    } else {
      routeBFailures += 1;
    }
    sB.dispose();

    // Route C equivalent measurements
    const cId = `rc-c-${i}`;
    const uC = compileOnce(cId, scCounter.source);
    routeCCounterCompile.push(uC.compileMs);
    const rC = sandbox.loadProgram(uC);
    if (rC.ok) routeCCounterExec.push(rC.value.executionMs);
    else routeCFailures += 1;
    sandbox.disposeMessage(cId);

    const bId = `rc-b-${i}`;
    const uB = compileOnce(bId, scBudget.source);
    routeCBudgetCompile.push(uB.compileMs);
    const rB = sandbox.loadProgram(uB);
    if (rB.ok) routeCBudgetExec.push(rB.value.executionMs);
    else routeCFailures += 1;
    sandbox.disposeMessage(bId);

    const sId = `rc-s-${i}`;
    const uS = compileOnce(sId, scScoring.source);
    routeCScoringCompile.push(uS.compileMs);
    sandbox.disposeMessage(sId);

    const stId = `rc-st-${i}`;
    const sess = new IncrementalCompilerSession(stId);
    const st0 = performance.now();
    const b1 = sess.push(scStream.batches![0], false);
    const lr1 = sandbox.loadProgram(b1);
    if (lr1.ok) {
      const evt = findEventId(lr1.value.tree, 'budget-slider', 'onChange')!;
      sandbox.dispatchEvent({ messageId: stId, programVersion: 1, eventId: evt, payload: 200 });
    }
    const up0 = performance.now();
    const b2 = sess.push(scStream.batches![1], true);
    const lr2 = sandbox.loadProgram(b2);
    const upDt = performance.now() - up0;
    const stDt = performance.now() - st0;
    if (lr1.ok && lr2.ok && sandbox.getMessageState(stId)?.['var:budget'] === 200) {
      routeCStreamFullPreserve.push(stDt);
      routeCProgramUpgrade.push(upDt);
    } else {
      routeCFailures += 1;
    }
    sandbox.disposeMessage(stId);
  }

  // 3. Fair 120-sample high-frequency local interaction latency on Dorm Budget slider (Route B vs Route C)
  const routeBInteractSamples: number[] = [];
  let routeBInteractFails = 0;
  const sBInteract = createRouteBSession();
  sBInteract.render(OPENUI_DORM_BUDGET_SOURCE, false);
  for (let i = 0; i < 120; i++) {
    const val = 100 + (i % 35) * 10;
    const t0 = performance.now();
    sBInteract.setBinding('$budget', val);
    const dt = performance.now() - t0;
    const expectedRem = val - 153;
    if (sBInteract.findByPropId('metric-remaining')?.props.value === expectedRem) {
      routeBInteractSamples.push(dt);
    } else {
      routeBInteractFails += 1;
    }
  }
  sBInteract.dispose();

  const routeCInteractSamples: number[] = [];
  let routeCInteractFails = 0;
  const loadedC = sandbox.loadProgram(compileOnce('hf-c-budget', scBudget.source));
  if (!loadedC.ok) throw new Error('Route C dorm-budget load failed');
  let curTree = loadedC.value.tree;
  const sliderEvt = findEventId(curTree, 'slider-budget', 'onChange')!;
  for (let i = 0; i < 120; i++) {
    const val = 100 + (i % 35) * 10;
    const t0 = performance.now();
    const res = sandbox.dispatchEvent({
      messageId: 'hf-c-budget',
      programVersion: 1,
      eventId: sliderEvt,
      payload: val,
    });
    const dt = performance.now() - t0;
    if (res.ok) {
      routeCInteractSamples.push(dt);
      curTree = res.value.tree;
    } else {
      routeCInteractFails += 1;
    }
  }
  sandbox.disposeMessage('hf-c-budget');

  // 4. Token & length comparison across ALL 6 shared tasks
  const taskTokenComparison = OPENUI_COMPARISON_TASKS.map((t) => {
    const rc = getScenarioById(t.routeCEquivalentId);
    const rcSrc = rc?.source ?? '';
    return {
      taskId: t.id,
      title: t.title,
      routeBStatus: t.routeBStatus,
      routeCStatus: 'SUPPORTED',
      routeBChars: t.source.length,
      routeBEstTokens: estimateTokensApprox(t.source),
      routeCChars: rcSrc.length,
      routeCEstTokens: estimateTokensApprox(rcSrc),
      evidenceNote: t.evidenceNote,
    };
  });

  const bundleStats = measureDistBundles();
  sandbox.disposeAll();

  const report = {
    generatedAt: new Date().toISOString(),
    phase: 'Phase 00.2 (Fair Route B vs Route C Comparison)',
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      scope: 'DETERMINISTIC_LOCAL_REPLAY_ONLY_NO_EXTERNAL_LLM',
    },
    coldStart: {
      routeBColdInitAndFirstRenderMs,
      routeBColdOk: coldBRender.errors.length === 0,
      routeCColdInitAndFirstRenderMs,
      routeCColdOk: coldCRender.ok,
    },
    metrics: {
      routeA_openuiOneShotCounterParseMs: summarize(routeACounterParse),
      routeA_openuiOneShotBudgetParseMs: summarize(routeABudgetParse),
      routeB_counterRuntimeInitMs: summarize(routeBCounterInit, routeBFailures),
      routeB_counterFirstRenderMs: summarize(routeBCounterRender, routeBFailures),
      routeB_budgetFirstRenderMs: summarize(routeBBudgetRender, routeBFailures),
      routeB_scoringFirstRenderMs: summarize(routeBScoringRender, routeBFailures),
      routeB_streamingParse2BatchMs: summarize(routeBStreamParse),
      routeB_streamingFullWithStatePreserveMs: summarize(routeBStreamFullPreserve, routeBFailures),
      routeB_localInteractionMs_120samples: summarize(routeBInteractSamples, routeBInteractFails),
      routeC_counterCompileMs: summarize(routeCCounterCompile, routeCFailures),
      routeC_counterSandboxExecMs: summarize(routeCCounterExec, routeCFailures),
      routeC_budgetCompileMs: summarize(routeCBudgetCompile, routeCFailures),
      routeC_budgetSandboxExecMs: summarize(routeCBudgetExec, routeCFailures),
      routeC_scoringCompileMs: summarize(routeCScoringCompile),
      routeC_streamingFullWithStatePreserveMs: summarize(routeCStreamFullPreserve, routeCFailures),
      routeC_programUpgradeBatch2Ms: summarize(routeCProgramUpgrade, routeCFailures),
      routeC_localInteractionMs_120samples: summarize(routeCInteractSamples, routeCInteractFails),
    },
    taskCapabilityMatrix: taskTokenComparison,
    bundleStats,
  };

  const outPath = path.join(OUT_DIR, 'benchmarks-phase00-2.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(`Saved Phase 00.2 benchmark raw data to ${outPath}`);
  console.log(
    JSON.stringify(
      {
        coldStart: report.coldStart,
        routeB_vs_routeC_interaction120_p50_p95_p99: {
          routeB: [
            report.metrics.routeB_localInteractionMs_120samples.p50,
            report.metrics.routeB_localInteractionMs_120samples.p95,
            report.metrics.routeB_localInteractionMs_120samples.p99,
          ],
          routeC: [
            report.metrics.routeC_localInteractionMs_120samples.p50,
            report.metrics.routeC_localInteractionMs_120samples.p95,
            report.metrics.routeC_localInteractionMs_120samples.p99,
          ],
        },
        routeB_vs_routeC_streamPreserve_p50_p95: {
          routeB: [
            report.metrics.routeB_streamingFullWithStatePreserveMs.p50,
            report.metrics.routeB_streamingFullWithStatePreserveMs.p95,
          ],
          routeC: [
            report.metrics.routeC_streamingFullWithStatePreserveMs.p50,
            report.metrics.routeC_streamingFullWithStatePreserveMs.p95,
          ],
        },
        bundleStats: {
          initialBundleGzipKB: bundleStats.initialBundleGzipKB,
          routeBOpenUiChunkGzipKB: bundleStats.routeBOpenUiChunkGzipKB,
          routeCAsyncWorkerJsGzipKB: bundleStats.routeCAsyncWorkerJsGzipKB,
          routeCAsyncWasmGzipKB: bundleStats.routeCAsyncWasmGzipKB,
        },
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
