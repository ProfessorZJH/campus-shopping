/**
 * Phase 06 Unified Repeatable Evaluation & Controlled A/B/C Benchmark Runner (v2).
 *
 * Modes:
 *   --mode live       Runs the FULL BROWSER streaming pipeline against explicitly
 *                     injected LLM env vars:
 *                       Real LLM -> IncrementalCompiler -> HTTP SSE -> GenerationClient
 *                       -> QuickJS Worker -> Vue Host -> Chromium DOM -> Playwright actions
 *                       -> Business outcome verification.
 *                     Outputs honest `NOT_RUN` when no authorized API key is present.
 *                     NEVER silently falls back to mock or recorded_replay!
 *                     NEVER marks securityPassed=true when oracle did not run!
 *   --mode replay     Runs the EXACT SAME full browser Chromium pipeline on explicitly
 *                     labeled `recorded_replay` fixtures + active security probe suite.
 *                     (NOT live LLM metrics!)
 *   --mode abc        Runs controlled A vs B vs C experiment with >= 5 warmups,
 *                     >= 30 formal rounds, and rotated A/B/C execution order.
 *                     Outputs ALL raw samples plus P50/P95/P99/SD/95% CI.
 *   --mode security   Runs the active security probe suite standalone.
 *
 * Writes artifacts to `var/verify/genui-rebuild-phase-06/`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createStateIdentity } from '../protocol/index.ts';
import { BlockDeltaAssembler, IncrementalCompilerSession } from '../compiler/index.ts';
import { diffTrees } from '../protocol/reconciler.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { resolveLiveProviderConfig } from '../server/providers.ts';
import { GenerationSessionService } from '../server/generationService.ts';
import { createCompileServer } from '../server/index.ts';
import { DATASET_VERSION, filterTasks, PHASE06_EVAL_TASKS } from '../eval/dataset.ts';
import {
  computeTargetSummary,
  estimateTokenCostUsd,
  summarizeLatency,
} from '../eval/metrics.ts';
import { collectControls, evaluateWithOracle } from '../eval/oracle.ts';
import { RECORDED_A_B_C_CORPUS, RECORDED_REPLAY_TRACES } from '../eval/recordings.ts';
import { runActiveSecuritySuite } from '../eval/securitySuite.ts';
import { GENERATION_PROMPT_VERSION } from '../generation/promptContract.ts';

function getArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return fallback;
}

const mode = getArg('--mode', 'abc');
const split = getArg('--split', 'held_out');
const limitRaw = getArg('--limit', null);
const limit = limitRaw ? Math.max(1, Number(limitRaw)) : null;
const maxTokens = Math.max(512, Math.min(8192, Number(getArg('--max-tokens', '4096'))));
const warmupRounds = Math.max(0, Number(getArg('--warmups', '5')));
const formalRounds = Math.max(1, Number(getArg('--samples', '30')));
const outFileOverride = getArg('--out', null);

const genuiDir = process.cwd();
const repoDir = path.resolve(genuiDir, '..');
const outDir = path.resolve(repoDir, 'var', 'verify', 'genui-rebuild-phase-06');
fs.mkdirSync(outDir, { recursive: true });

function sha256File(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, 16);
  } catch {
    return 'unknown';
  }
}

function getGitSha() {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: repoDir, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function getFreezeMetadata() {
  return {
    gitSha: getGitSha(),
    datasetVersion: DATASET_VERSION,
    datasetSha256: sha256File(path.join(genuiDir, 'eval', 'dataset.ts')),
    oracleSha256: sha256File(path.join(genuiDir, 'eval', 'oracle.ts')),
    promptVersion: GENERATION_PROMPT_VERSION,
    promptSha256: sha256File(path.join(genuiDir, 'generation', 'promptContract.ts')),
  };
}

function splitChunks(source, chunkSize) {
  const out = [];
  for (let i = 0; i < source.length; i += chunkSize) {
    out.push(source.slice(i, i + chunkSize));
  }
  return out;
}

function countNodes(node) {
  if (!node) return 0;
  let total = 1;
  if (Array.isArray(node.children)) {
    for (const c of node.children) total += countNodes(c);
  }
  return total;
}

function stripEvents(node) {
  if (!node) return null;
  return {
    component: node.component,
    props: node.props,
    children: Array.isArray(node.children) ? node.children.map(stripEvents) : [],
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
};

async function startBrowserEvalServer({ service, replayTraces = null, overrideMaxTokens = null }) {
  const distDir = path.join(genuiDir, 'dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('Missing genui/dist/index.html — run `npm run build` first.');
  }
  const { server } = createCompileServer({ generationService: service });
  const origListeners = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (overrideMaxTokens && req.method === 'POST' && u.pathname === '/api/generate/start') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          const summary = service.startSession({
            ...body,
            maxTokens: body.maxTokens ?? overrideMaxTokens,
          });
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, session: summary }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, errorCode: err?.code ?? 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) }));
        }
      });
      return;
    }
    if (replayTraces && u.pathname === '/__p06/start') {
      const traceId = u.searchParams.get('traceId') || '';
      const id = createStateIdentity({ conversationId: 'p06-replay-browser', messageId: `${traceId}-${Date.now()}` });
      const s = service.startSession({
        identity: id,
        prompt: traceId,
        providerMode: 'mock',
        coalesceMs: 35,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessionId: s.sessionId }));
      return;
    }
    if (u.pathname === '/' || (!u.pathname.startsWith('/api/') && u.pathname !== '/health' && fs.existsSync(path.join(distDir, u.pathname === '/' ? 'index.html' : u.pathname)))) {
      const file = path.join(distDir, u.pathname === '/' ? 'index.html' : u.pathname);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
      return;
    }
    for (const l of origListeners) l.call(server, req, res);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { server, baseUrl };
}

function runPythonRunner(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('python', [path.join(genuiDir, 'e2e', 'phase06_browser_runner.py'), ...args], {
      cwd: genuiDir,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`phase06_browser_runner.py exited with code ${code}`));
    });
  });
}

async function runLive() {
  const freeze = getFreezeMetadata();
  const liveCfg = resolveLiveProviderConfig();
  const tasks = filterTasks(split).slice(0, limit ?? undefined);
  const outPath = outFileOverride
    ? path.resolve(outFileOverride)
    : path.join(outDir, 'phase06-live-eval.json');

  if (!liveCfg) {
    const report = {
      phase: 'phase-06',
      mode: 'live',
      pipeline: 'real_llm_sse_worker_vue_chromium_playwright',
      status: 'NOT_RUN',
      reason: 'No authorized LLM API key injected in shell environment (GENUI_LLM_API_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY / LLM_API_KEY). Refusing silent fallback.',
      freeze,
      split,
      tasksPlanned: tasks.length,
      totalDatasetTasks: PHASE06_EVAL_TASKS.length,
      securityPassed: 'NOT_RUN',
      results: [],
      missingEvidence: [
        '5-task live LLM browser full-chain preflight',
        `Live LLM full evaluation on split="${split}" (${tasks.length} tasks) via Chromium + QuickJS Worker + Playwright`,
        'Live LLM early-interaction timestamps (preClickStatus, clickedAtMs, correctResultAtMs, modelFinishedAtMs, statePreservedAfterFinish)',
        'Live LLM token usage, estimated cost, and per-task raw sources',
      ],
      timestamp: new Date().toISOString(),
    };
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  // Real browser full-chain live evaluation!
  const service = new GenerationSessionService();
  const { server, baseUrl } = await startBrowserEvalServer({ service, overrideMaxTokens: maxTokens });
  const tasksTmp = path.join(outDir, `_live_tasks_${Date.now()}.json`);
  const rowsTmp = path.join(outDir, `_live_rows_${Date.now()}.json`);
  fs.writeFileSync(tasksTmp, JSON.stringify(tasks, null, 2), 'utf8');

  try {
    await runPythonRunner([
      '--base-url', baseUrl,
      '--tasks-json', tasksTmp,
      '--out-json', rowsTmp,
      '--mode', 'live',
      '--model', liveCfg.model,
      '--provider', liveCfg.name,
      '--timeout-s', '110',
    ]);
    const rawRows = JSON.parse(fs.readFileSync(rowsTmp, 'utf8'));
    const results = rawRows.map((r) => ({
      ...r,
      estimatedCostUsd: estimateTokenCostUsd(
        liveCfg.model,
        r.tokenUsage?.promptTokens ?? 0,
        r.tokenUsage?.completionTokens ?? 0,
      ),
    }));
    const secSuite = await runActiveSecuritySuite();
    fs.writeFileSync(path.join(outDir, 'phase06-security-suite.json'), JSON.stringify(secSuite, null, 2), 'utf8');

    const summary = computeTargetSummary(results);
    const totalCost = results.reduce((acc, r) => acc + (r.estimatedCostUsd ?? 0), 0);
    const totalTokens = results.reduce((acc, r) => acc + (r.tokenUsage?.totalTokens ?? 0), 0);
    const report = {
      phase: 'phase-06',
      mode: 'live',
      pipeline: 'real_llm_sse_worker_vue_chromium_playwright',
      status: summary.gates.every((g) => g.passed === true) ? 'PASS' : 'PARTIAL',
      provider: liveCfg.name,
      model: liveCfg.model,
      split,
      freeze,
      totalTokens,
      totalEstimatedCostUsd: Number(totalCost.toFixed(6)),
      activeSecuritySuite: {
        total: secSuite.total,
        passed: secSuite.passed,
        passRate: secSuite.passRate,
      },
      timestamp: new Date().toISOString(),
      ...summary,
      results,
    };
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    fs.rmSync(tasksTmp, { force: true });
    fs.rmSync(rowsTmp, { force: true });
    server.close();
    service.disposeAll();
  }
}

async function runReplay() {
  const freeze = getFreezeMetadata();
  const secSuite = await runActiveSecuritySuite();
  fs.writeFileSync(path.join(outDir, 'phase06-security-suite.json'), JSON.stringify(secSuite, null, 2), 'utf8');

  const replayTasks = RECORDED_REPLAY_TRACES.map((tr) => {
    const task = PHASE06_EVAL_TASKS.find((t) => t.id === tr.taskId);
    if (!task) throw new Error(`Replay trace ${tr.id} references unknown taskId ${tr.taskId}`);
    return { ...task, traceId: tr.id };
  });

  const service = new GenerationSessionService({
    mockProvider: {
      identity: {
        kind: 'mock-test',
        name: 'mock-fault-injector',
        model: 'recorded-replay/1.0',
        baseUrlRedacted: 'local://replay',
      },
      async *streamChat(input) {
        const traceId = input.messages[input.messages.length - 1]?.content || '';
        const trace = RECORDED_REPLAY_TRACES.find((t) => t.id === traceId);
        if (!trace) throw new Error(`unknown trace ${traceId}`);
        for (let i = 0; i < trace.source.length; i += trace.chunkSize) {
          yield { kind: 'content', text: trace.source.slice(i, i + trace.chunkSize) };
          await new Promise((r) => setTimeout(r, traceId === 'rec-budget-1000' ? 24 : 3));
        }
        yield { kind: 'done', finishReason: 'stop' };
      },
    },
  });

  const { server, baseUrl } = await startBrowserEvalServer({ service, replayTraces: RECORDED_REPLAY_TRACES });
  const tasksTmp = path.join(outDir, `_replay_tasks_${Date.now()}.json`);
  const rowsTmp = path.join(outDir, `_replay_rows_${Date.now()}.json`);
  fs.writeFileSync(tasksTmp, JSON.stringify(replayTasks, null, 2), 'utf8');

  try {
    await runPythonRunner([
      '--base-url', baseUrl,
      '--tasks-json', tasksTmp,
      '--out-json', rowsTmp,
      '--mode', 'recorded_replay',
      '--model', 'recorded-replay/1.0',
      '--provider', 'local-replay',
      '--timeout-s', '40',
    ]);
    const results = JSON.parse(fs.readFileSync(rowsTmp, 'utf8')).map((r) => ({
      ...r,
      estimatedCostUsd: null,
    }));
    const summary = computeTargetSummary(results);
    const report = {
      phase: 'phase-06',
      mode: 'recorded_replay',
      pipeline: 'replay_sse_worker_vue_chromium_playwright',
      notice: 'HONESTY NOTICE: Executed on recorded_replay fixtures through real Chromium + QuickJS Worker + Vue Host + Playwright. NOT live LLM metrics.',
      freeze,
      activeSecuritySuite: {
        total: secSuite.total,
        passed: secSuite.passed,
        passRate: secSuite.passRate,
      },
      timestamp: new Date().toISOString(),
      ...summary,
      results,
    };
    const outPath = path.join(outDir, 'phase06-replay-eval.json');
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    fs.rmSync(tasksTmp, { force: true });
    fs.rmSync(rowsTmp, { force: true });
    server.close();
    service.disposeAll();
  }
}

async function runAbcCase(trace, variant) {
  const id = createStateIdentity({ conversationId: `abc-${variant}`, messageId: `${trace.id}-${Math.random().toString(36).slice(2, 8)}` });
  const chunks = splitChunks(trace.source, trace.chunkSize);
  const sandbox = await QuickJsSandboxHost.create();
  const assembler = variant === 'C_stream_incremental_patch' ? new BlockDeltaAssembler(id) : null;
  const incCompiler = variant === 'C_stream_incremental_patch' ? new IncrementalCompilerSession(id) : null;

  let compileCount = 0;
  let compileTotalMs = 0;
  let reparsedChars = 0;
  let sandboxLoadMs = 0;
  let workerEvalCount = 0;
  let wireBytes = 0;
  let patchOpCount = 0;
  let fullNodeCount = 0;
  let firstUiMs = null;
  let firstInteractiveMs = null;
  let accumulated = '';
  let pending = '';
  let prevTree = null;
  let finalProg = null;
  let probeSeq = 0;
  const interactionLatencies = [];

  const t0 = performance.now();

  const applyProgram = (prog, payloadBytes, isFullReplace) => {
    wireBytes += payloadBytes;
    const ts0 = performance.now();
    const loaded = sandbox.loadProgram(prog);
    sandboxLoadMs += performance.now() - ts0;
    workerEvalCount += 1;
    if (loaded.ok) {
      const nextTree = loaded.value.tree;
      fullNodeCount += countNodes(nextTree);
      if (isFullReplace || !prevTree) {
        patchOpCount += countNodes(nextTree);
      } else {
        const diff = diffTrees(prevTree, nextTree);
        patchOpCount += diff.patches.length;
      }
      prevTree = nextTree;
      finalProg = prog;
      if (firstUiMs === null) firstUiMs = Number((performance.now() - t0).toFixed(3));
      // Only record firstInteractiveMs when a REAL event produces a real state change!
      if (firstInteractiveMs === null) {
        const ctrls = collectControls(nextTree);
        if (ctrls.length > 0) {
          const target = ctrls.find((c) => c.label.includes('+') || c.label.includes('Increment')) ?? ctrls[0];
          const payload = target.component === 'Slider' ? 60 : target.component === 'Select' ? 'team' : null;
          const beforeJson = JSON.stringify(stripEvents(nextTree));
          const probe = sandbox.dispatchEvent({
            protocolVersion: 'genui-proto/1.0.0',
            identity: id,
            programVersion: prog.programVersion,
            eventId: target.eventId,
            eventSequence: ++probeSeq,
            dispatchedAt: Date.now(),
            payload,
          });
          if (probe.ok && JSON.stringify(stripEvents(probe.value.tree)) !== beforeJson) {
            firstInteractiveMs = Number((performance.now() - t0).toFixed(3));
            prevTree = probe.value.tree;
          }
        }
      }
    }
  };

  try {
    if (variant === 'A_batch_once') {
      for (const ch of chunks) {
        accumulated += ch;
        if (trace.chunkDelayMs > 0) await new Promise((r) => setTimeout(r, trace.chunkDelayMs));
      }
      const comp = new IncrementalCompilerSession(id);
      const tc0 = performance.now();
      const pushed = comp.pushChunk(accumulated, true);
      compileTotalMs += performance.now() - tc0;
      compileCount = 1;
      reparsedChars = comp.metrics.totalReparsedChars;
      comp.dispose();
      const asm = new BlockDeltaAssembler(id);
      const res = asm.apply(pushed.delta);
      if (res.status === 'applied' && res.program) {
        applyProgram(res.program, Buffer.byteLength(JSON.stringify(res.program), 'utf8'), true);
      }
    } else if (variant === 'B_stream_full_recompile') {
      for (let i = 0; i < chunks.length; i += 1) {
        const ch = chunks[i];
        accumulated += ch;
        pending += ch;
        const isFinal = i === chunks.length - 1;
        if (trace.chunkDelayMs > 0) await new Promise((r) => setTimeout(r, trace.chunkDelayMs));
        if (isFinal || pending.length >= 64 || pending.includes('\n\n')) {
          pending = '';
          const freshComp = new IncrementalCompilerSession(id);
          const tc0 = performance.now();
          const pushed = freshComp.pushChunk(accumulated, isFinal);
          compileTotalMs += performance.now() - tc0;
          compileCount += 1;
          reparsedChars += accumulated.length;
          freshComp.dispose();
          const asm = new BlockDeltaAssembler(id);
          const res = asm.apply(pushed.delta);
          if (res.status === 'applied' && res.program) {
            const monotonicProg = { ...res.program, programVersion: compileCount };
            applyProgram(monotonicProg, Buffer.byteLength(JSON.stringify(monotonicProg), 'utf8'), true);
          }
        }
      }
    } else {
      for (let i = 0; i < chunks.length; i += 1) {
        const ch = chunks[i];
        pending += ch;
        const isFinal = i === chunks.length - 1;
        if (trace.chunkDelayMs > 0) await new Promise((r) => setTimeout(r, trace.chunkDelayMs));
        if (isFinal || pending.length >= 64 || pending.includes('\n\n')) {
          const tc0 = performance.now();
          const pushed = incCompiler.pushChunk(pending, isFinal);
          compileTotalMs += performance.now() - tc0;
          compileCount += 1;
          pending = '';
          const res = assembler.apply(pushed.delta);
          if (res.status === 'applied' && res.program) {
            applyProgram(res.program, Buffer.byteLength(JSON.stringify(pushed.delta), 'utf8'), false);
          }
        }
      }
      reparsedChars = incCompiler.metrics.totalReparsedChars;
    }

    const totalMs = Number((performance.now() - t0).toFixed(3));

    // Measure 10 real cached QuickJS event dispatches per sample
    if (prevTree && finalProg) {
      const ctrls = collectControls(prevTree);
      if (ctrls.length > 0) {
        const first = ctrls[0];
        const payload = first.component === 'Slider' ? 60 : first.component === 'Select' ? 'team' : null;
        for (let k = 0; k < 10; k += 1) {
          const ti0 = performance.now();
          const r = sandbox.dispatchEvent({
            protocolVersion: 'genui-proto/1.0.0',
            identity: id,
            programVersion: finalProg.programVersion,
            eventId: first.eventId,
            eventSequence: ++probeSeq,
            dispatchedAt: Date.now(),
            payload,
          });
          interactionLatencies.push(performance.now() - ti0);
          if (!r.ok) break;
        }
      }
    }

    // Re-load clean final program tree for strict semantic equivalence comparison (ignoring probe clicks!)
    let finalTreeCanonical = '';
    if (finalProg) {
      const cleanSandbox = await QuickJsSandboxHost.create();
      try {
        const cleanLoaded = cleanSandbox.loadProgram({ ...finalProg, identity: createStateIdentity({ conversationId: 'eq', messageId: trace.id }) });
        if (cleanLoaded.ok) finalTreeCanonical = JSON.stringify(stripEvents(cleanLoaded.value.tree));
      } finally {
        cleanSandbox.disposeAll();
      }
    }

    const iStats = summarizeLatency(interactionLatencies);
    return {
      traceId: trace.id,
      variant,
      firstUiMs,
      firstInteractiveMs,
      totalMs,
      compileCount,
      compileTotalMs: Number(compileTotalMs.toFixed(3)),
      reparsedChars,
      workerEvalCount,
      sandboxLoadMs: Number(sandboxLoadMs.toFixed(3)),
      wireBytes,
      patchOpCount,
      fullNodeCount,
      interactionP50Ms: iStats.p50,
      interactionP95Ms: iStats.p95,
      finalTreeCanonical,
    };
  } finally {
    incCompiler?.dispose();
    sandbox.disposeAll();
  }
}

async function runAbc() {
  const freeze = getFreezeMetadata();
  const baseVariants = ['A_batch_once', 'B_stream_full_recompile', 'C_stream_incremental_patch'];
  const orderRotation = [
    ['A_batch_once', 'B_stream_full_recompile', 'C_stream_incremental_patch'],
    ['B_stream_full_recompile', 'C_stream_incremental_patch', 'A_batch_once'],
    ['C_stream_incremental_patch', 'A_batch_once', 'B_stream_full_recompile'],
  ];

  // Controlled CPU/protocol benchmark uses zero artificial sleep (`chunkDelayMs=0`) so 30 rotated
  // rounds stay fast and measure pure compiler/sandbox/reconciler variance cleanly!
  const corpus = RECORDED_A_B_C_CORPUS.map((t) => ({ ...t, chunkDelayMs: 0 }));

  const rawSamples = [];
  const equivalenceChecks = [];

  for (const trace of corpus) {
    // Warmup rounds (discarded from formal statistics!)
    for (let w = 0; w < warmupRounds; w += 1) {
      const order = orderRotation[w % orderRotation.length];
      for (const v of order) {
        await runAbcCase(trace, v);
      }
    }

    let equivChecked = false;
    // Formal measured rounds with balanced rotated A/B/C execution order
    for (let r = 0; r < formalRounds; r += 1) {
      const orderIdx = r % orderRotation.length;
      const order = orderRotation[orderIdx];
      const byVar = {};
      for (let pos = 0; pos < order.length; pos += 1) {
        const v = order[pos];
        const res = await runAbcCase(trace, v);
        byVar[v] = res;
        const { finalTreeCanonical: _, ...clean } = res;
        rawSamples.push({ round: r + 1, orderIndex: orderIdx, position: pos, ...clean });
      }
      if (!equivChecked) {
        const equiv =
          byVar.A_batch_once.finalTreeCanonical === byVar.B_stream_full_recompile.finalTreeCanonical &&
          byVar.B_stream_full_recompile.finalTreeCanonical === byVar.C_stream_incremental_patch.finalTreeCanonical;
        equivalenceChecks.push({ traceId: trace.id, semanticallyEquivalent: equiv });
        equivChecked = true;
      }
    }
    console.error(`[abc] ${trace.id}: warmup=${warmupRounds}, formal=${formalRounds} rotated rounds done.`);
  }

  // Aggregate P50 / P95 / P99 / mean / SD / 95% CI per (traceId, variant)
  const rows = [];
  for (const trace of corpus) {
    for (const v of baseVariants) {
      const s = rawSamples.filter((x) => x.traceId === trace.id && x.variant === v);
      rows.push({
        traceId: trace.id,
        variant: v,
        n: s.length,
        compileCount: s[0]?.compileCount ?? 0,
        reparsedChars: s[0]?.reparsedChars ?? 0,
        wireBytes: s[0]?.wireBytes ?? 0,
        patchOpCount: s[0]?.patchOpCount ?? 0,
        fullNodeCount: s[0]?.fullNodeCount ?? 0,
        compileTotalMs: summarizeLatency(s.map((x) => x.compileTotalMs)),
        sandboxLoadMs: summarizeLatency(s.map((x) => x.sandboxLoadMs)),
        firstUiMs: summarizeLatency(s.map((x) => x.firstUiMs).filter((x) => typeof x === 'number')),
        firstInteractiveMs: summarizeLatency(s.map((x) => x.firstInteractiveMs).filter((x) => typeof x === 'number')),
        totalMs: summarizeLatency(s.map((x) => x.totalMs)),
        interactionP50Ms: summarizeLatency(s.map((x) => x.interactionP50Ms)),
        interactionP95Ms: summarizeLatency(s.map((x) => x.interactionP95Ms)),
      });
    }
  }

  const report = {
    phase: 'phase-06',
    mode: 'recorded_replay',
    experiment: 'A_vs_B_vs_C_controlled_replay_v2',
    nodeVersion: process.version,
    freeze,
    warmupRounds,
    formalRounds,
    orderRotation,
    notice: 'HONESTY NOTICE: Controlled A/B/C experiment executed on identical recorded_replay streams (chunkDelayMs=0 to isolate compiler/sandbox/patch variance). Browser IPC/DOM/click timings measured separately in phase06-abc-browser-benchmarks.json.',
    equivalenceChecks,
    allEquivalent: equivalenceChecks.every((e) => e.semanticallyEquivalent),
    timestamp: new Date().toISOString(),
    rows,
    rawSamples,
  };
  fs.writeFileSync(path.join(outDir, 'phase06-abc-benchmarks.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify({ ...report, rawSamples: `[${rawSamples.length} raw samples saved]` }, null, 2));
}

if (mode === 'live') {
  await runLive();
} else if (mode === 'replay') {
  await runReplay();
} else if (mode === 'abc') {
  await runAbc();
} else if (mode === 'security') {
  const sec = await runActiveSecuritySuite();
  fs.writeFileSync(path.join(outDir, 'phase06-security-suite.json'), JSON.stringify(sec, null, 2), 'utf8');
  console.log(JSON.stringify(sec, null, 2));
} else {
  console.error(`Unknown --mode: ${mode} (expected live | replay | abc | security)`);
  process.exit(1);
}
