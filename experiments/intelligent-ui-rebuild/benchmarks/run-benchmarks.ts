import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { IncrementalCompilerSession, compileOnce } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { getScenarioById } from '../scenarios/index.ts';
import { runRouteAOneShot, runRouteBStreaming } from '../comparison/openuiControl.ts';
import {
  OPENUI_COUNTER_SOURCE,
  OPENUI_DORM_BUDGET_SOURCE,
  OPENUI_STREAMING_BUDGET_BATCHES,
} from '../comparison/scenarios-openui.ts';
import type { VNode } from '../shared/protocol.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(EXP_ROOT, '../..');
const OUT_DIR = path.join(REPO_ROOT, 'var', 'verify', 'genui-rebuild-phase00');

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
  // Explicitly labeled heuristic approximation (~3.2 chars/token for mixed Chinese+JS/JSX)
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
  const initialCss = files.filter((f) => f.name.endsWith('.css'));
  const workerJs = files.filter((f) => f.name.endsWith('.js') && !initialJs.includes(f));
  const wasmFiles = files.filter((f) => f.name.endsWith('.wasm'));
  const sumGz = (arr: typeof files) => Number(arr.reduce((a, f) => a + f.gzipKB, 0).toFixed(2));
  return {
    built: true,
    initialBundleGzipKB: Number((sumGz(initialJs) + sumGz(initialCss)).toFixed(2)),
    asyncWorkerJsGzipKB: sumGz(workerJs),
    asyncWasmMinSingleGzipKB: wasmFiles.length ? Math.min(...wasmFiles.map((w) => w.gzipKB)) : 0,
    asyncWasmCount: wasmFiles.length,
    files,
  };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const scCounter = getScenarioById('counter')!;
  const scBudget = getScenarioById('dorm-budget')!;
  const scStream = getScenarioById('streaming-state-preservation')!;

  // 1. Cold sandbox init (first creation of QuickJS-NG WASM module + isolate)
  const coldInit0 = performance.now();
  const sandbox = await QuickJsSandboxHost.create();
  const firstIsolate = sandbox.loadProgram(compileOnce('cold-probe', scCounter.source));
  const coldSandboxInitMs = Number((performance.now() - coldInit0).toFixed(3));
  sandbox.disposeMessage('cold-probe');

  // Warm isolate creation (30 samples)
  const warmIsolateSamples: number[] = [];
  let warmIsolateFails = 0;
  const compiledCounterOnce = compileOnce('warm-tpl', scCounter.source);
  for (let i = 0; i < 30; i++) {
    const id = `warm-iso-${i}`;
    const t0 = performance.now();
    const res = sandbox.loadProgram({ ...compiledCounterOnce, messageId: id });
    const dt = performance.now() - t0;
    if (res.ok) warmIsolateSamples.push(dt);
    else warmIsolateFails += 1;
    sandbox.disposeMessage(id);
  }

  // 2. Route C compile latency (30 warm samples) — Counter & Dorm Budget
  const routeCCompileCounter: number[] = [];
  const routeCCompileBudget: number[] = [];
  for (let i = 0; i < 30; i++) {
    const u1 = compileOnce(`rc-c-${i}`, scCounter.source);
    routeCCompileCounter.push(u1.compileMs);
    const u2 = compileOnce(`rc-b-${i}`, scBudget.source);
    routeCCompileBudget.push(u2.compileMs);
  }

  // 3. Route A (#144 one-shot OpenUI) vs Route B (OpenUI streaming) vs Route C (Incremental) — 30 samples each
  const routeACounter: number[] = [];
  const routeABudget: number[] = [];
  const routeBStreamTotal: number[] = [];
  const routeCStreamTotal: number[] = [];
  const routeCProgramUpgrade: number[] = [];
  let routeCUpgradeFails = 0;

  for (let i = 0; i < 30; i++) {
    routeACounter.push(runRouteAOneShot(OPENUI_COUNTER_SOURCE).parseMs);
    routeABudget.push(runRouteAOneShot(OPENUI_DORM_BUDGET_SOURCE).parseMs);
    routeBStreamTotal.push(runRouteBStreaming(OPENUI_STREAMING_BUDGET_BATCHES).totalMs);

    const sess = new IncrementalCompilerSession(`rc-stream-${i}`);
    const s0 = performance.now();
    const b1 = sess.push(scStream.batches![0], false);
    const r1 = sandbox.loadProgram(b1);
    const u0 = performance.now();
    const b2 = sess.push(scStream.batches![1], true);
    const r2 = sandbox.loadProgram(b2);
    const upgradeDt = performance.now() - u0;
    const totalDt = performance.now() - s0;
    if (r1.ok && r2.ok) {
      routeCStreamTotal.push(totalDt);
      routeCProgramUpgrade.push(upgradeDt);
    } else {
      routeCUpgradeFails += 1;
    }
    sandbox.disposeMessage(`rc-stream-${i}`);
  }

  // 4. High-frequency local interaction latency (120 samples in QuickJS-NG WASM, zero LLM calls!)
  const interactionSamples: number[] = [];
  let interactionFails = 0;
  const loadedBudget = sandbox.loadProgram(compileOnce('hf-budget', scBudget.source));
  if (!loadedBudget.ok) throw new Error('Failed to load dorm-budget for interaction benchmark');
  let curTree = loadedBudget.value.tree;
  const sliderEvent = findEventId(curTree, 'slider-budget', 'onChange')!;
  for (let i = 0; i < 120; i++) {
    const val = 100 + (i % 35) * 10;
    const t0 = performance.now();
    const res = sandbox.dispatchEvent({
      messageId: 'hf-budget',
      programVersion: 1,
      eventId: sliderEvent,
      payload: val,
    });
    const dt = performance.now() - t0;
    if (res.ok) {
      interactionSamples.push(dt);
      curTree = res.value.tree;
    } else {
      interactionFails += 1;
    }
  }
  sandbox.disposeMessage('hf-budget');

  // 5. Scaling trend: Incremental compile vs Full one-shot recompile as block count grows (5, 10, 20, 40 blocks)
  const scalingTrend: Array<{
    blocks: number;
    sourceBytes: number;
    incrementalTailMs: number;
    fullRecompileMs: number;
    cachedBlocks: number;
    recompiledBlocks: number;
  }> = [];

  for (const nBlocks of [5, 10, 20, 40]) {
    const chunks: string[] = [];
    for (let k = 0; k < nBlocks; k++) {
      chunks.push(
        `:::js\nconst [v${k}, setV${k}] = useState(${k});\n:::\n\n<Metric id="m-${k}" label="Metric ${k}" value={String(v${k} * 2)} />\n\n`,
      );
    }
    const sess = new IncrementalCompilerSession(`scale-${nBlocks}`);
    let lastIncMs = 0;
    let lastCached = 0;
    let lastRecompiled = 0;
    for (let k = 0; k < chunks.length; k++) {
      const u = sess.push(chunks[k], k === chunks.length - 1);
      lastIncMs = u.compileMs;
      lastCached = u.cachedBlocks;
      lastRecompiled = u.recompiledBlocks;
    }
    const fullSource = chunks.join('');
    const fullU = compileOnce(`scale-full-${nBlocks}`, fullSource);
    scalingTrend.push({
      blocks: nBlocks * 2,
      sourceBytes: fullU.sourceBytes,
      incrementalTailMs: lastIncMs,
      fullRecompileMs: fullU.compileMs,
      cachedBlocks: lastCached,
      recompiledBlocks: lastRecompiled,
    });
  }

  // 6. Memory reclamation check (RSS / heapUsed before & after 40 isolate create+dispose cycles)
  const memBefore = process.memoryUsage();
  for (let i = 0; i < 40; i++) {
    const id = `mem-cycle-${i}`;
    sandbox.loadProgram(compileOnce(id, scBudget.source));
    sandbox.disposeMessage(id);
  }
  const memAfter = process.memoryUsage();

  const bundleStats = measureDistBundles();
  sandbox.disposeAll();

  const report = {
    generatedAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      scope: 'DETERMINISTIC_LOCAL_REPLAY_ONLY_NO_EXTERNAL_LLM',
    },
    coldStart: {
      sandboxColdInitAndFirstRenderMs: coldSandboxInitMs,
      firstRenderOk: firstIsolate.ok,
    },
    metrics: {
      warmIsolateCreateAndRenderMs: summarize(warmIsolateSamples, warmIsolateFails),
      routeC_compileCounterMs: summarize(routeCCompileCounter),
      routeC_compileDormBudgetMs: summarize(routeCCompileBudget),
      routeA_openuiOneShotCounterMs: summarize(routeACounter),
      routeA_openuiOneShotBudgetMs: summarize(routeABudget),
      routeB_openuiStreaming2BatchMs: summarize(routeBStreamTotal),
      routeC_incrementalStreamAndExec2BatchMs: summarize(routeCStreamTotal, routeCUpgradeFails),
      routeC_programUpgradeBatch2Ms: summarize(routeCProgramUpgrade, routeCUpgradeFails),
      routeC_localInteractionMs_120samples: summarize(interactionSamples, interactionFails),
    },
    scalingTrend,
    tokenComparisonApprox: {
      note: 'Heuristic estimate (~3.2 chars/token), NOT billed API usage',
      counter: {
        openuiChars: OPENUI_COUNTER_SOURCE.length,
        openuiEstTokens: estimateTokensApprox(OPENUI_COUNTER_SOURCE),
        iuiMdxChars: scCounter.source.length,
        iuiMdxEstTokens: estimateTokensApprox(scCounter.source),
      },
      dormBudget: {
        openuiChars: OPENUI_DORM_BUDGET_SOURCE.length,
        openuiEstTokens: estimateTokensApprox(OPENUI_DORM_BUDGET_SOURCE),
        iuiMdxChars: scBudget.source.length,
        iuiMdxEstTokens: estimateTokensApprox(scBudget.source),
      },
    },
    memoryReclamation40Cycles: {
      heapUsedBeforeMB: Number((memBefore.heapUsed / 1024 / 1024).toFixed(2)),
      heapUsedAfterMB: Number((memAfter.heapUsed / 1024 / 1024).toFixed(2)),
      rssBeforeMB: Number((memBefore.rss / 1024 / 1024).toFixed(2)),
      rssAfterMB: Number((memAfter.rss / 1024 / 1024).toFixed(2)),
      activeIsolatesAfter: sandbox.listActiveMessages().length,
    },
    bundleStats,
  };

  const outPath = path.join(OUT_DIR, 'benchmarks-raw.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(`Saved benchmark raw data to ${outPath}`);
  console.log(
    JSON.stringify(
      {
        coldSandboxInitMs,
        routeC_compileDormBudget_p50_p95: [report.metrics.routeC_compileDormBudgetMs.p50, report.metrics.routeC_compileDormBudgetMs.p95],
        routeA_openuiBudget_p50_p95: [report.metrics.routeA_openuiOneShotBudgetMs.p50, report.metrics.routeA_openuiOneShotBudgetMs.p95],
        routeB_openuiStream_p50_p95: [report.metrics.routeB_openuiStreaming2BatchMs.p50, report.metrics.routeB_openuiStreaming2BatchMs.p95],
        routeC_streamAndExec_p50_p95: [report.metrics.routeC_incrementalStreamAndExec2BatchMs.p50, report.metrics.routeC_incrementalStreamAndExec2BatchMs.p95],
        routeC_localInteraction_p50_p95_max: [
          report.metrics.routeC_localInteractionMs_120samples.p50,
          report.metrics.routeC_localInteractionMs_120samples.p95,
          report.metrics.routeC_localInteractionMs_120samples.max,
        ],
        scalingTrend,
        bundleStats: {
          initialBundleGzipKB: bundleStats.initialBundleGzipKB,
          asyncWorkerJsGzipKB: bundleStats.asyncWorkerJsGzipKB,
          asyncWasmMinSingleGzipKB: bundleStats.asyncWasmMinSingleGzipKB,
          asyncWasmCount: bundleStats.asyncWasmCount,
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
