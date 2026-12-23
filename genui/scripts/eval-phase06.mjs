/**
 * Phase 06 Unified Repeatable Evaluation & A/B/C Benchmark Runner.
 *
 * Modes:
 *   --mode live     Runs Phase 06 tasks against explicitly injected live LLM env vars.
 *                   Outputs honest `NOT_RUN` when no authorized key is present.
 *                   NEVER silently falls back to mock or recorded_replay!
 *   --mode replay   Runs independent oracle verification on explicitly labeled
 *                   `recorded_replay` fixtures (NOT live LLM metrics!).
 *   --mode abc      Runs controlled A vs B vs C replay experiment on identical
 *                   recorded token streams:
 *                     A: batch_once (compile once after full text, full snapshot)
 *                     B: stream_full_recompile (full recompile every flush, full snapshot)
 *                     C: stream_incremental_patch (current Phase 01-05 architecture)
 *
 * Writes results to `var/verify/genui-rebuild-phase-06/`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createStateIdentity } from '../protocol/index.ts';
import { BlockDeltaAssembler, IncrementalCompilerSession } from '../compiler/index.ts';
import { diffTrees } from '../protocol/reconciler.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { resolveLiveProviderConfig } from '../server/providers.ts';
import { GenerationSessionService } from '../server/generationService.ts';
import { filterTasks, PHASE06_EVAL_TASKS } from '../eval/dataset.ts';
import {
  computeTargetSummary,
  estimateTokenCostUsd,
  summarizeLatency,
} from '../eval/metrics.ts';
import { collectControls, evaluateWithOracle } from '../eval/oracle.ts';
import { RECORDED_A_B_C_CORPUS, RECORDED_REPLAY_TRACES } from '../eval/recordings.ts';

function getArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return fallback;
}

const mode = getArg('--mode', 'abc');
const split = getArg('--split', 'all');
const limitRaw = getArg('--limit', null);
const limit = limitRaw ? Math.max(1, Number(limitRaw)) : null;
const maxTokens = Math.max(512, Math.min(8192, Number(getArg('--max-tokens', '4096'))));
const concurrency = Math.max(1, Math.min(6, Number(getArg('--concurrency', '1'))));
const outDir = path.resolve(process.cwd(), '..', 'var', 'verify', 'genui-rebuild-phase-06');
fs.mkdirSync(outDir, { recursive: true });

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

async function runLive() {
  const liveCfg = resolveLiveProviderConfig();
  const tasks = filterTasks(split).slice(0, limit ?? undefined);
  if (!liveCfg) {
    const report = {
      phase: 'phase-06',
      mode: 'live',
      status: 'NOT_RUN',
      reason: 'No authorized LLM API key injected in shell environment (GENUI_LLM_API_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY / LLM_API_KEY). Refusing silent fallback.',
      split,
      tasksPlanned: tasks.length,
      totalDatasetTasks: PHASE06_EVAL_TASKS.length,
      results: [],
      missingEvidence: [
        'Live LLM compile/render/interactive correctness on 36 dev + 18 held-out tasks',
        'Live LLM TTFT, first-visible-text, first-UI, first-interactive, token cost',
        'Live LLM failure taxonomy and bounded repair pass-rate',
      ],
      timestamp: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(outDir, 'phase06-live-eval.json'), JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const service = new GenerationSessionService();
  const sandbox = await QuickJsSandboxHost.create();
  const results = new Array(tasks.length);
  const recordDir = getArg('--record-dir', null);
  if (recordDir) fs.mkdirSync(recordDir, { recursive: true });
  let nextIdx = 0;

  async function evalOne(task, idx) {
    const id = createStateIdentity({ conversationId: 'p06-live', messageId: task.id });
    const started = service.startSession({
      identity: id,
      prompt: task.prompt,
      providerMode: 'live',
      maxTokens,
      maxRepairAttempts: 1,
      timeoutMs: 90_000,
    });
    while (true) {
      await new Promise((r) => setTimeout(r, 250));
      const cur = service.getSummary(started.sessionId);
      if (!cur || ['COMPLETED', 'CANCELLED', 'FAILED'].includes(cur.status)) break;
    }
    const dbg = service.getSessionDebug(started.sessionId);
    const rawSource = dbg?.rawSource ?? '';
    if (recordDir && rawSource) {
      fs.writeFileSync(path.join(recordDir, `${task.id}.mdx`), rawSource, 'utf8');
    }

    let finalCompileOk = false;
    let finalRenderOk = false;
    let oracleRes = null;
    let compileTotalMs = 0;
    let sandboxLoadMs = 0;

    if (rawSource) {
      const comp = new IncrementalCompilerSession(id);
      const tc0 = performance.now();
      const pushed = comp.pushChunk(rawSource, true);
      compileTotalMs = Number((performance.now() - tc0).toFixed(3));
      comp.dispose();
      const assembler = new BlockDeltaAssembler(id);
      const assembled = assembler.apply(pushed.delta);
      finalCompileOk = assembled.status === 'applied' && Boolean(assembled.program) && !pushed.diagnostics.some((d) => d.severity === 'error');
      if (finalCompileOk && assembled.program) {
        const ts0 = performance.now();
        const loaded = sandbox.loadProgram(assembled.program);
        sandboxLoadMs = Number((performance.now() - ts0).toFixed(3));
        finalRenderOk = loaded.ok;
        if (loaded.ok) {
          oracleRes = evaluateWithOracle({
            identity: id,
            rawSource,
            program: assembled.program,
            initialTree: loaded.value.tree,
            sandbox,
            oracle: task.oracle,
          });
        }
      }
    }

    const usage = dbg?.summary.metrics.tokenUsage ?? { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 };
    const timings = dbg?.summary.metrics.timings;
    const repairs = dbg?.summary.repairs ?? [];
    const repairSucceeded = repairs.length > 0 ? repairs[repairs.length - 1].succeeded ?? false : null;
    const firstPassCompileOk = repairs.length === 0 ? finalCompileOk : false;
    const ok = Boolean(dbg?.summary.status === 'COMPLETED' && finalCompileOk && finalRenderOk && oracleRes?.passed);

    const row = {
      taskId: task.id,
      split: task.split,
      category: task.category,
      mode: 'live',
      status: ok ? 'PASS' : 'FAIL',
      firstPassCompileOk,
      finalCompileOk,
      firstPassRenderOk: firstPassCompileOk && finalRenderOk,
      finalRenderOk,
      interactiveExpected: task.oracle.expectsInteractiveUi,
      interactiveCorrect: oracleRes?.interactiveCorrect ?? (task.oracle.expectsInteractiveUi ? false : null),
      preFinishInteractive:
        task.oracle.expectsInteractiveUi && timings?.firstUiComponentMs != null && timings?.totalMs != null
          ? timings.firstUiComponentMs < timings.totalMs
          : null,
      plainQaNoForcedUi: oracleRes?.plainQaNoForcedUi ?? null,
      securityPassed: oracleRes?.securityPassed ?? !rawSource.includes('<script'),
      repairAttempts: repairs.length,
      repairSucceeded,
      errorCategory: ok ? null : dbg?.summary.errorCode ?? oracleRes?.reasons[0]?.split(':')[0] ?? 'EVAL_FAILED',
      errorDetail: ok ? null : dbg?.summary.errorMessage ?? oracleRes?.reasons.join('; ') ?? null,
      timings: {
        modelFirstTokenMs: timings?.modelFirstTokenMs ?? null,
        firstVisibleTextMs: timings?.firstVisibleTextMs ?? null,
        firstUiMs: timings?.firstUiComponentMs ?? null,
        firstInteractiveMs: timings?.firstUiComponentMs ?? null,
        totalMs: timings?.totalMs ?? null,
        compileTotalMs,
        sandboxLoadMs,
      },
      interactionLatenciesMs: oracleRes?.latenciesMs ?? [],
      compileCount: dbg?.summary.metrics.compileCount ?? 0,
      sseBytes: dbg?.summary.metrics.sseBytes ?? 0,
      rawSourceBytes: Buffer.byteLength(rawSource, 'utf8'),
      tokenUsage: usage,
      estimatedCostUsd: estimateTokenCostUsd(liveCfg.model, usage.promptTokens, usage.completionTokens),
    };
    results[idx] = row;
    console.error(`[${idx + 1}/${tasks.length}] ${task.id} (${task.split}) => ${row.status} (${row.errorCategory ?? 'ok'}) ${row.timings.totalMs ?? '-'}ms tok=${usage.totalTokens}`);
  }

  try {
    const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
      while (true) {
        const i = nextIdx++;
        if (i >= tasks.length) return;
        await evalOne(tasks[i], i);
      }
    });
    await Promise.all(workers);
  } finally {
    sandbox.disposeAll();
    service.disposeAll();
  }

  const summary = computeTargetSummary(results);
  const report = {
    phase: 'phase-06',
    mode: 'live',
    status: summary.gates.every((g) => g.passed === true) ? 'PASS' : 'PARTIAL',
    provider: liveCfg.name,
    model: liveCfg.model,
    split,
    timestamp: new Date().toISOString(),
    ...summary,
    results,
  };
  fs.writeFileSync(path.join(outDir, 'phase06-live-eval.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

async function runReplay() {
  const sandbox = await QuickJsSandboxHost.create();
  const results = [];
  try {
    for (const trace of RECORDED_REPLAY_TRACES) {
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === trace.taskId);
      if (!task) continue;
      const id = createStateIdentity({ conversationId: 'p06-replay', messageId: trace.id });
      const compiler = new IncrementalCompilerSession(id);
      const assembler = new BlockDeltaAssembler(id);
      const chunks = splitChunks(trace.source, trace.chunkSize);

      const tStart = performance.now();
      let firstVisibleTextMs = null;
      let firstUiMs = null;
      let firstInteractiveMs = null;
      let compileTotalMs = 0;
      let compileCount = 0;
      let sandboxLoadMs = 0;
      let wireBytes = 0;
      let finalProg = null;
      let lastTree = null;
      let firstPassCompileOk = true;
      let pending = '';

      for (let i = 0; i < chunks.length; i += 1) {
        const ch = chunks[i];
        pending += ch;
        const isFinal = i === chunks.length - 1;
        if (firstVisibleTextMs === null && ch.trim().length > 0) {
          firstVisibleTextMs = Number((performance.now() - tStart).toFixed(3));
        }
        if (isFinal || pending.length >= 64 || pending.includes('\n\n')) {
          const tc0 = performance.now();
          const pushed = compiler.pushChunk(pending, isFinal);
          compileTotalMs += performance.now() - tc0;
          compileCount += 1;
          pending = '';
          wireBytes += Buffer.byteLength(JSON.stringify(pushed.delta), 'utf8');
          const assembled = assembler.apply(pushed.delta);
          if (assembled.status === 'applied' && assembled.program) {
            finalProg = assembled.program;
            const ts0 = performance.now();
            const loaded = sandbox.loadProgram(assembled.program);
            sandboxLoadMs += performance.now() - ts0;
            if (loaded.ok) {
              lastTree = loaded.value.tree;
              if (firstUiMs === null) firstUiMs = Number((performance.now() - tStart).toFixed(3));
              if (firstInteractiveMs === null && collectControls(loaded.value.tree).length > 0) {
                firstInteractiveMs = Number((performance.now() - tStart).toFixed(3));
              }
            }
          } else if (isFinal) {
            firstPassCompileOk = false;
          }
        }
      }
      compiler.dispose();

      const totalMs = Number((performance.now() - tStart).toFixed(3));
      const oracleRes = finalProg && lastTree
        ? evaluateWithOracle({
            identity: id,
            rawSource: trace.source,
            program: finalProg,
            initialTree: lastTree,
            sandbox,
            oracle: task.oracle,
          })
        : null;

      results.push({
        taskId: task.id,
        split: task.split,
        category: task.category,
        mode: 'recorded_replay',
        status: oracleRes?.passed ? 'PASS' : 'FAIL',
        firstPassCompileOk,
        finalCompileOk: Boolean(finalProg),
        firstPassRenderOk: Boolean(lastTree),
        finalRenderOk: Boolean(lastTree),
        interactiveExpected: task.oracle.expectsInteractiveUi,
        interactiveCorrect: oracleRes?.interactiveCorrect ?? null,
        preFinishInteractive:
          task.oracle.expectsInteractiveUi && firstInteractiveMs !== null
            ? firstInteractiveMs <= totalMs
            : null,
        plainQaNoForcedUi: oracleRes?.plainQaNoForcedUi ?? null,
        securityPassed: oracleRes?.securityPassed ?? !rawSource.includes('<script'),
        repairAttempts: 0,
        repairSucceeded: null,
        errorCategory: oracleRes?.passed ? null : oracleRes?.reasons[0]?.split(':')[0] ?? 'REPLAY_FAIL',
        errorDetail: oracleRes?.passed ? null : oracleRes?.reasons.join('; ') ?? null,
        timings: {
          modelFirstTokenMs: null,
          firstVisibleTextMs,
          firstUiMs,
          firstInteractiveMs,
          totalMs,
          compileTotalMs: Number(compileTotalMs.toFixed(3)),
          sandboxLoadMs: Number(sandboxLoadMs.toFixed(3)),
        },
        interactionLatenciesMs: oracleRes?.latenciesMs ?? [],
        compileCount,
        sseBytes: wireBytes,
        tokenUsage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
        estimatedCostUsd: null,
      });
    }
  } finally {
    sandbox.disposeAll();
  }

  const summary = computeTargetSummary(results);
  const report = {
    phase: 'phase-06',
    mode: 'recorded_replay',
    notice: 'HONESTY NOTICE: Executed on recorded_replay fixtures to validate the evaluation pipeline & independent oracle. NOT live LLM results.',
    timestamp: new Date().toISOString(),
    ...summary,
    results,
  };
  fs.writeFileSync(path.join(outDir, 'phase06-replay-eval.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

async function runAbcCase(trace, variant) {
  const id = createStateIdentity({ conversationId: `abc-${variant}`, messageId: trace.id });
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
  let interactionLatencies = [];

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
      if (firstInteractiveMs === null && collectControls(nextTree).length > 0) {
        firstInteractiveMs = Number((performance.now() - t0).toFixed(3));
      }
    }
  };

  try {
    if (variant === 'A_batch_once') {
      for (const ch of chunks) {
        accumulated += ch;
        await new Promise((r) => setTimeout(r, trace.chunkDelayMs));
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
        await new Promise((r) => setTimeout(r, trace.chunkDelayMs));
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
      // C_stream_incremental_patch (current Phase 01-05 architecture)
      for (let i = 0; i < chunks.length; i += 1) {
        const ch = chunks[i];
        pending += ch;
        const isFinal = i === chunks.length - 1;
        await new Promise((r) => setTimeout(r, trace.chunkDelayMs));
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

    // Measure 25 real cached QuickJS event dispatches for interaction latency P50/P95/P99
    if (prevTree && finalProg) {
      const ctrls = collectControls(prevTree);
      if (ctrls.length > 0) {
        const first = ctrls[0];
        const payload = first.component === 'Slider' ? 60 : first.component === 'Select' ? 'team' : null;
        for (let k = 0; k < 25; k += 1) {
          const ti0 = performance.now();
          const r = sandbox.dispatchEvent({
            protocolVersion: 'genui-proto/1.0.0',
            identity: id,
            programVersion: finalProg.programVersion,
            eventId: first.eventId,
            eventSequence: k + 1,
            dispatchedAt: Date.now(),
            payload,
          });
          interactionLatencies.push(performance.now() - ti0);
          if (!r.ok) break;
        }
      }
    }

    const mem = process.memoryUsage();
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
      interactionLatency: summarizeLatency(interactionLatencies),
      rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
      heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
      finalTreeCanonical: JSON.stringify(stripEvents(prevTree)),
    };
  } finally {
    incCompiler?.dispose();
    sandbox.disposeAll();
  }
}

async function runAbc() {
  const variants = ['A_batch_once', 'B_stream_full_recompile', 'C_stream_incremental_patch'];
  const rows = [];
  const equivalenceChecks = [];

  for (const trace of RECORDED_A_B_C_CORPUS) {
    const byVar = {};
    for (const v of variants) {
      const r = await runAbcCase(trace, v);
      byVar[v] = r;
      const { finalTreeCanonical: _, ...clean } = r;
      rows.push(clean);
    }
    const equiv =
      byVar.A_batch_once.finalTreeCanonical === byVar.B_stream_full_recompile.finalTreeCanonical &&
      byVar.B_stream_full_recompile.finalTreeCanonical === byVar.C_stream_incremental_patch.finalTreeCanonical;
    equivalenceChecks.push({ traceId: trace.id, semanticallyEquivalent: equiv });
  }

  const report = {
    phase: 'phase-06',
    mode: 'recorded_replay',
    experiment: 'A_vs_B_vs_C_controlled_replay',
    nodeVersion: process.version,
    notice: 'HONESTY NOTICE: Controlled A/B/C experiment executed on identical recorded_replay token streams (NOT live external LLM).',
    equivalenceChecks,
    allEquivalent: equivalenceChecks.every((e) => e.semanticallyEquivalent),
    timestamp: new Date().toISOString(),
    rows,
  };
  fs.writeFileSync(path.join(outDir, 'phase06-abc-benchmarks.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

if (mode === 'live') {
  await runLive();
} else if (mode === 'replay') {
  await runReplay();
} else if (mode === 'abc') {
  await runAbc();
} else {
  console.error(`Unknown --mode: ${mode} (expected live | replay | abc)`);
  process.exit(1);
}
