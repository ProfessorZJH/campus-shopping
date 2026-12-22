/**
 * P1-03: Incremental Compilation & Transmission Capability Boundary Benchmark.
 *
 * Explicitly tests:
 * - Varying character lengths, component counts, and state declaration counts
 * - Three chunking strategies: 1-char slices, deterministic pseudo-random slices, and semantic block slices
 * - Proves final compiled & executed RenderInstruction tree is 100% identical across all chunking modes
 * - Separately reports:
 *   1. Tail-block incremental recompile cost (cachedBlocks vs recompiledBlocks)
 *   2. Cumulative compilation time across all chunks
 *   3. Cumulative transmitted wire bytes (honestly showing current full-program re-assembly/re-transmission overhead!)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IncrementalCompilerSession, compileOnce } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { utf8ByteLength } from '../shared/validator.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const OUT_PATH = path.join(REPO_ROOT, 'var', 'verify', 'genui-rebuild-phase00-1', 'incremental-boundaries.json');

function buildSyntheticProgram(numStates: number, numComponentsPerGroup: number): { source: string; semanticBlocks: string[] } {
  const blocks: string[] = [];
  blocks.push(`## 规模扩展压测程序 (${numStates} 状态 / ${numStates * numComponentsPerGroup} 派生组件)\n\n`);
  for (let i = 0; i < numStates; i++) {
    blocks.push(`:::js\nconst [s${i}, setS${i}] = useState(${(i + 1) * 10});\nconst d${i} = s${i} * 2 + ${i};\n:::\n\n`);
    const children: string[] = [];
    for (let j = 0; j < numComponentsPerGroup; j++) {
      children.push(`  <Metric id="m-${i}-${j}" label="指标 ${i}-${j}" value={String(d${i} + ${j})} />`);
    }
    blocks.push(`<Grid id="g-${i}" columns={${Math.min(4, numComponentsPerGroup)}}>\n${children.join('\n')}\n</Grid>\n\n`);
  }
  return { source: blocks.join(''), semanticBlocks: blocks };
}

function sliceFixedSize(str: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < str.length; i += size) out.push(str.slice(i, i + size));
  return out;
}

function sliceDeterministicRandom(str: string, seed = 20261222): string[] {
  let state = seed >>> 0;
  const nextRand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const out: string[] = [];
  let idx = 0;
  while (idx < str.length) {
    const step = Math.max(1, Math.floor(nextRand() * 48) + 1);
    out.push(str.slice(idx, idx + step));
    idx += step;
  }
  return out;
}

async function runSlicingMode(
  sandbox: QuickJsSandboxHost,
  label: string,
  chunks: string[],
  baselineTreeJson: string,
) {
  const session = new IncrementalCompilerSession(`inc-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  let cumulativeCompileMs = 0;
  let cumulativeTransmittedBytes = 0;
  let totalRecompiledBlocks = 0;
  let lastCachedBlocks = 0;
  let lastRecompiledBlocks = 0;
  let lastUpdate = null;

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const u = session.push(chunks[i], isLast);
    cumulativeCompileMs += u.compileMs;
    cumulativeTransmittedBytes += utf8ByteLength(u.code);
    totalRecompiledBlocks += u.recompiledBlocks;
    lastCachedBlocks = u.cachedBlocks;
    lastRecompiledBlocks = u.recompiledBlocks;
    lastUpdate = u;
  }

  const execRes = sandbox.loadProgram(lastUpdate!);
  sandbox.disposeMessage(session.messageId);
  if (!execRes.ok) {
    throw new Error(`Execution failed for ${label}: ${execRes.error.code} ${execRes.error.message}`);
  }
  const finalTreeJson = JSON.stringify(execRes.value.tree);
  const matchesOneShot = finalTreeJson === baselineTreeJson;
  if (!matchesOneShot) {
    throw new Error(`Final tree mismatch for slicing mode ${label}`);
  }

  return {
    mode: label,
    chunkCount: chunks.length,
    finalProgramBytes: utf8ByteLength(lastUpdate!.code),
    cumulativeTransmittedBytes,
    transmissionAmplificationRatio: Number((cumulativeTransmittedBytes / Math.max(1, utf8ByteLength(lastUpdate!.code))).toFixed(2)),
    cumulativeCompileMs: Number(cumulativeCompileMs.toFixed(3)),
    meanChunkCompileMs: Number((cumulativeCompileMs / Math.max(1, chunks.length)).toFixed(3)),
    lastChunkTailCompileMs: lastUpdate!.compileMs,
    lastChunkCachedBlocks: lastCachedBlocks,
    lastChunkRecompiledBlocks: lastRecompiledBlocks,
    totalBlockCompilations: totalRecompiledBlocks,
    matchesOneShotBehavior: matchesOneShot,
  };
}

async function main() {
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  const sandbox = await QuickJsSandboxHost.create();

  // 1. Equivalence & overhead across 1-char, random, and semantic block slices on medium realistic program
  const medium = buildSyntheticProgram(4, 2);
  const baselineUpdate = compileOnce('inc-baseline-med', medium.source);
  const baselineExec = sandbox.loadProgram(baselineUpdate);
  if (!baselineExec.ok) throw new Error(`Baseline failed: ${baselineExec.error.message}`);
  const baselineTreeJson = JSON.stringify(baselineExec.value.tree);
  sandbox.disposeMessage('inc-baseline-med');

  const slicingComparison = [
    await runSlicingMode(sandbox, 'one_shot_full', [medium.source], baselineTreeJson),
    await runSlicingMode(sandbox, 'semantic_blocks', medium.semanticBlocks, baselineTreeJson),
    await runSlicingMode(sandbox, 'random_slices_1_to_48_chars', sliceDeterministicRandom(medium.source), baselineTreeJson),
    await runSlicingMode(sandbox, 'single_char_slices', sliceFixedSize(medium.source, 1), baselineTreeJson),
  ];

  // 2. Scaling across character lengths, component counts, and state counts (semantic block streaming)
  const scaleConfigs = [
    { states: 2, compsPerState: 2 },
    { states: 5, compsPerState: 2 },
    { states: 10, compsPerState: 3 },
    { states: 20, compsPerState: 3 },
    { states: 30, compsPerState: 4 },
  ];

  const scalingMatrix = [];
  for (const cfg of scaleConfigs) {
    const prog = buildSyntheticProgram(cfg.states, cfg.compsPerState);
    const fullU = compileOnce(`scale-full-${cfg.states}`, prog.source);
    const fullExec = sandbox.loadProgram(fullU);
    if (!fullExec.ok) throw new Error(`Scale full failed: ${fullExec.error.message}`);
    const refJson = JSON.stringify(fullExec.value.tree);
    sandbox.disposeMessage(`scale-full-${cfg.states}`);

    const sem = await runSlicingMode(sandbox, `semantic_${cfg.states}s_${cfg.states * cfg.compsPerState}c`, prog.semanticBlocks, refJson);
    const rand = await runSlicingMode(sandbox, `random_${cfg.states}s`, sliceDeterministicRandom(prog.source), refJson);

    scalingMatrix.push({
      states: cfg.states,
      components: cfg.states * cfg.compsPerState,
      sourceChars: prog.source.length,
      sourceBytes: utf8ByteLength(prog.source),
      fullOneShotCompileMs: fullU.compileMs,
      finalProgramBytes: fullU.code.length,
      semanticStream: {
        chunks: sem.chunkCount,
        tailCompileMs: sem.lastChunkTailCompileMs,
        cumulativeCompileMs: sem.cumulativeCompileMs,
        cumulativeTransmittedBytes: sem.cumulativeTransmittedBytes,
        amplificationRatio: sem.transmissionAmplificationRatio,
        cachedBlocksAtEnd: sem.lastChunkCachedBlocks,
        recompiledBlocksAtEnd: sem.lastChunkRecompiledBlocks,
        exactBehaviorMatch: sem.matchesOneShotBehavior,
      },
      randomStream: {
        chunks: rand.chunkCount,
        cumulativeCompileMs: rand.cumulativeCompileMs,
        cumulativeTransmittedBytes: rand.cumulativeTransmittedBytes,
        amplificationRatio: rand.transmissionAmplificationRatio,
        exactBehaviorMatch: rand.matchesOneShotBehavior,
      },
    });
  }

  sandbox.disposeAll();

  const report = {
    generatedAt: new Date().toISOString(),
    honestArchitectureBoundaries: {
      whatIsIncrementalToday: 'Server compiler caches completed top-level Markdown / :::js::: / JSX blocks (O(delta) tail parsing & Babel AST compilation).',
      whatIsNotEndToEndDeltaToday: [
        'compiler/index.ts still re-concatenates all cached block code strings into a complete ProgramUpdate.code string and transmits the full program on every ProgramUpdate.',
        'runtime/quickjsSandbox.ts evaluates the full ProgramUpdate.code string on every program upgrade (while preserving persistent __state across versions).',
        'shared/reconciler.ts computes minimal PatchOp[] diffs, but client/components/IuiMessageHost.vue currently passes the full validated VNode tree to Vue 3 reactive rendering (relying on Vue keyed patching rather than applying PatchOp[] directly).',
      ],
      whySingleCharAmplificationMatters:
        'Unthrottled 1-char streaming emits O(N) full-program updates => O(N^2) cumulative transmitted wire bytes. Production Phase 02+ must combine server-side frame coalescing (e.g. flush on block completion or 50-100ms window) with delta block-code patching (Phase 02) and PatchOp-driven runtime/renderer execution (Phase 04).',
    },
    slicingComparison,
    scalingMatrix,
  };

  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), 'utf8');
  console.log(`Saved incremental boundary report to ${OUT_PATH}`);
  console.log(JSON.stringify({ slicingComparison, scalingMatrixSummary: scalingMatrix.map((m) => ({ states: m.states, components: m.components, sourceBytes: m.sourceBytes, fullCompileMs: m.fullOneShotCompileMs, semTailMs: m.semanticStream.tailCompileMs, semAmp: m.semanticStream.amplificationRatio, randAmp: m.randomStream.amplificationRatio })) }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
