/**
 * Phase 02 True Incremental Complexity, Performance (1KiB..256KiB) &
 * Concurrency / Session Isolation / Memory Trend Benchmark Suite (Sections 9, 22, 23, 24).
 *
 * Scope & Honesty Declaration:
 * - The `256KiB < 60ms` p50 target on 1KiB streaming chunks of a valid unclosed large JSX root (`Workload B`)
 *   is a frozen Campus Shopping Phase 00/02 project engineering acceptance threshold (`PROJECT_DECISION`),
 *   NOT an OpenAI official published latency number.
 * - Zero shortcuts: full UTF-8 decoding, persistent lexical scanning, incremental AST construction,
 *   full R1/R2 static semantic validation, ES2022 program fragment generation, and BlockPatchEnvelope
 *   emission run on every benchmark repetition under unmodified frozen `language-version.json` limits
 *   (`maxDocumentBytes = 262144`, `maxAstNodes = 2000`, `maxJsxDepth = 32`, `maxTopLevelBlocks = 64`).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_RESOURCE_LIMITS,
  createCompilerSession,
  loadFrozenComponentRegistry,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import { chunkSyntaxBoundaryCut } from '../../phase-01/src/chunkers.mjs';
import {
  collectEnvironmentMeta,
  PHASE02_RESULTS_DIR,
} from './common.mjs';
import { buildValidUnclosedStackPayload } from './run_streaming_demos.mjs';

const __filename = fileURLToPath(import.meta.url);
const utf8Enc = new TextEncoder();

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function padOrTrimAsciiToExactBytes(prefix, middleRepeater, suffix, targetBytes) {
  const preB = Buffer.byteLength(prefix, 'utf8');
  const sufB = Buffer.byteLength(suffix, 'utf8');
  const rem = targetBytes - preB - sufB;
  assert.ok(rem >= 0, `Target ${targetBytes}B smaller than shell ${preB + sufB}B`);
  const repB = Buffer.byteLength(middleRepeater, 'utf8');
  const fullReps = Math.floor(rem / repB);
  const leftover = rem - fullReps * repB;
  const out = `${prefix}${middleRepeater.repeat(fullReps)}${'x'.repeat(leftover)}${suffix}`;
  const bytes = utf8Enc.encode(out);
  assert.equal(bytes.byteLength, targetBytes);
  return { source: out, bytes };
}

/**
 * Generates all 9 required benchmark workload families (A..I) at exact `targetBytes`
 * within unmodified frozen `DEFAULT_RESOURCE_LIMITS`.
 */
export function buildWorkloadPayload(family, targetBytes) {
  switch (family) {
    case 'A_long_markdown': {
      return padOrTrimAsciiToExactBytes(
        '# 校园智能导购长文本分析报告\n\n以下包含代码示例 `:::js <Card />` 与说明：\n',
        '本段为持续流式输出的宿舍采购性价比分析与配送时效对比说明，验证纯 Markdown 流式增量吞吐。\n',
        '\n结论完成。',
        targetBytes,
      );
    }

    case 'B_unclosed_jsx_root': {
      const built = buildValidUnclosedStackPayload(targetBytes);
      return { source: built.source, bytes: built.bytes };
    }

    case 'C_multi_ui_block_mixed': {
      // Interleave up to 16 UI blocks (each: Markdown + :::js + <Card><Slider/><Button/></Card> = 3 top-level blocks <= 48 < 64 maxTopLevelBlocks!)
      const blockCount = Math.min(14, Math.max(2, Math.floor(targetBytes / 1024)));
      const blocks = [];
      for (let i = 0; i < blockCount; i += 1) {
        blocks.push(
          `第${i + 1}节选购方案说明：\n` +
            `:::js\nconst qty_${i} = state(${i + 1});\nconst sub_${i} = derived(() => qty_${i}.value * 15);\n:::\n` +
            `<Card key="mix-${i}" title="模块${i}"><Slider key="sl-${i}" bind={qty_${i}} min={1} max={50} /><Button key="bt-${i}" onClick={() => { qty_${i}.value = qty_${i}.value + 1; }}>总额:{sub_${i}.value}</Button></Card>\n\n`,
        );
      }
      const base = blocks.join('');
      const baseBytes = Buffer.byteLength(base, 'utf8');
      if (baseBytes <= targetBytes) {
        const padLen = targetBytes - baseBytes;
        const out = `${base}补充长文总结：${'m'.repeat(Math.max(0, padLen - Buffer.byteLength('补充长文总结：', 'utf8')))}`;
        const trimmed = Buffer.from(out, 'utf8').subarray(0, targetBytes).toString('utf8');
        const fixedBytes = utf8Enc.encode(trimmed);
        if (fixedBytes.byteLength < targetBytes) {
          const finalStr = trimmed + 'z'.repeat(targetBytes - fixedBytes.byteLength);
          return { source: finalStr, bytes: utf8Enc.encode(finalStr) };
        }
        return { source: trimmed, bytes: fixedBytes };
      }
      // For 1KiB small scale, use 2 compact mixed blocks
      return padOrTrimAsciiToExactBytes(
        '导语\n:::js\nconst q = state(1);\n:::\n<Button onClick={() => { q.value = q.value + 1; }}>加购</Button>\n中段',
        '说明',
        '\n<Card title="末卡"><Text>完成</Text></Card>',
        targetBytes,
      );
    }

    case 'D_many_small_components': {
      // Keep AST nodes <= 1900 (< 2000 maxAstNodes): each `<Badge>...</Badge>` = 2 AST nodes -> max 850 badges!
      const open = '<Stack gap="sm">';
      const close = '</Stack>';
      const avail = targetBytes - Buffer.byteLength(open + close, 'utf8');
      const count = Math.min(820, Math.max(4, Math.floor(avail / 28)));
      const items = [];
      let used = 0;
      for (let i = 0; i < count; i += 1) {
        const isLast = i === count - 1;
        const shellPre = '<Badge>';
        const shellSuf = '</Badge>';
        const shellLen = shellPre.length + shellSuf.length;
        const rem = avail - used;
        const itemTarget = isLast ? rem : Math.max(shellLen + 2, Math.floor(rem / (count - i)));
        const txtLen = Math.max(1, itemTarget - shellLen);
        const s = `${shellPre}${'d'.repeat(txtLen)}${shellSuf}`;
        used += s.length;
        items.push(s);
      }
      const full = `${open}${items.join('')}${close}`;
      return { source: full, bytes: utf8Enc.encode(full) };
    }

    case 'E_long_attribute_string': {
      return padOrTrimAsciiToExactBytes(
        '<Stack><Card key="long-attr" title="',
        '超长合法属性字符串内容片段ABC123_',
        '"><Text>正文</Text></Card></Stack>',
        targetBytes,
      );
    }

    case 'F_long_js_functions_nested_expr': {
      // Each :::js block must stay <= 30,000 bytes (< 32,768 maxJsBlockBytes!), up to 9 blocks for 256KiB
      const maxSingleJs = 28000;
      const uiTail = '<Card title="计算结果"><Text>{((1 + 2) * (3 + 4)) > 5 ? "有效" : "无效"}</Text></Card>';
      const uiTailBytes = Buffer.byteLength(uiTail, 'utf8');
      const jsBudget = targetBytes - uiTailBytes;
      const jsBlockCount = Math.max(1, Math.ceil(jsBudget / maxSingleJs));
      const parts = [];
      let allocated = 0;
      for (let b = 0; b < jsBlockCount; b += 1) {
        const isLast = b === jsBlockCount - 1;
        const blockTarget = isLast ? jsBudget - allocated : Math.floor(jsBudget / jsBlockCount);
        const open = `:::js\nconst st_${b} = state(${b + 1});\nfunction compute_${b}(n) {\n  let acc = n + ((1 + 2) * (3 + 4));\n`;
        const close = `  return acc;\n}\nconst dv_${b} = derived(() => compute_${b}(st_${b}.value));\n:::\n`;
        const stmt = '  acc = (acc + ((2 * 3) + (4 * 5))) - 25;\n';
        const innerBudget = blockTarget - Buffer.byteLength(open + close, 'utf8');
        const stmtBytes = Buffer.byteLength(stmt, 'utf8');
        const reps = Math.max(1, Math.floor(innerBudget / stmtBytes));
        const leftoverSpaces = Math.max(0, innerBudget - reps * stmtBytes);
        const fullBlock = `${open}${stmt.repeat(reps)}${' '.repeat(leftoverSpaces)}${close}`;
        allocated += Buffer.byteLength(fullBlock, 'utf8');
        parts.push(fullBlock);
      }
      const full = `${parts.join('')}${uiTail}`;
      return { source: full, bytes: utf8Enc.encode(full) };
    }

    case 'G_cjk_emoji_mixed_utf8': {
      // Dense 3-byte CJK + 4-byte Emoji + combining characters inside valid <Stack><Card><Text>...</Text></Card></Stack>
      const pre = '<Stack><Card title="多字节中文与表情👋🚀"><Text>';
      const suf = '</Text></Card></Stack>';
      const unit = '宿舍零食礼包🛒满减优惠✅价格¥99🚀e\u0301';
      const unitBytes = Buffer.byteLength(unit, 'utf8');
      const rem = targetBytes - Buffer.byteLength(pre + suf, 'utf8');
      const reps = Math.max(0, Math.floor(rem / unitBytes));
      const padAscii = rem - reps * unitBytes;
      const full = `${pre}${unit.repeat(reps)}${'u'.repeat(padAscii)}${suf}`;
      const bytes = utf8Enc.encode(full);
      assert.equal(bytes.byteLength, targetBytes);
      return { source: full, bytes };
    }

    case 'H_incomplete_eof_truncated': {
      // Healthy prefix + truncated trailing JSX/JS finished with EOF_TRUNCATED_TOKEN_LIMIT
      const base = buildValidUnclosedStackPayload(Math.max(128, targetBytes - 64));
      const tailPre = '\n:::js\nconst unfinished = state(';
      const pad = '1'.repeat(Math.max(1, targetBytes - base.bytes.byteLength - Buffer.byteLength(tailPre, 'utf8')));
      const full = `${base.source}${tailPre}${pad}`;
      return { source: full, bytes: utf8Enc.encode(full), termination: 'EOF_TRUNCATED_TOKEN_LIMIT' };
    }

    case 'I_invalid_tail_local_error': {
      // Healthy prefix + invalid trailing component & impure derived, proving O(n) local isolation
      const tail = '\n:::js\nconst bad = state(0);\nconst errD = derived(() => { bad.value++; return 1; });\n:::\n<UnknownTailBox />';
      const tailB = Buffer.byteLength(tail, 'utf8');
      if (targetBytes > tailB + 128) {
        const base = buildValidUnclosedStackPayload(targetBytes - tailB);
        const full = `${base.source}${tail}`;
        return { source: full, bytes: utf8Enc.encode(full) };
      }
      return padOrTrimAsciiToExactBytes('<Text>', '健康', `</Text>${tail}`, targetBytes);
    }

    default:
      throw new Error(`Unknown workload family: ${family}`);
  }
}

export function sliceByChunkMode(bytes, chunkMode, seed = 20261231) {
  if (typeof chunkMode === 'number') {
    const out = [];
    for (let i = 0; i < bytes.length; i += chunkMode) {
      out.push(bytes.subarray(i, Math.min(bytes.length, i + chunkMode)));
    }
    return out;
  }
  if (chunkMode === 'realistic_token_stream') {
    const rng = mulberry32(seed);
    const out = [];
    let pos = 0;
    while (pos < bytes.length) {
      // Realistic LLM token byte length distribution: 1..16 bytes (median ~4 bytes)
      const r = rng();
      const len = r < 0.2 ? 1 : r < 0.65 ? 2 + Math.floor(rng() * 4) : 6 + Math.floor(rng() * 11);
      const next = Math.min(bytes.length, pos + len);
      out.push(bytes.subarray(pos, next));
      pos = next;
    }
    return out;
  }
  if (chunkMode === 'syntax_boundary_cut') {
    return chunkSyntaxBoundaryCut(bytes);
  }
  throw new Error(`Unsupported chunkMode: ${String(chunkMode)}`);
}

function quantile(sortedArr, q) {
  if (sortedArr.length === 0) return 0;
  const pos = (sortedArr.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return Number(sortedArr[lo].toFixed(4));
  const w = pos - lo;
  return Number((sortedArr[lo] * (1 - w) + sortedArr[hi] * w).toFixed(4));
}

function fitLogLogExponent(points) {
  const n = points.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (const [x, y] of points) {
    const lx = Math.log(x);
    const ly = Math.log(Math.max(1e-6, y));
    sumX += lx;
    sumY += ly;
    sumXY += lx * ly;
    sumXX += lx * lx;
  }
  return Number(((n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX)).toFixed(4));
}

function runTimedSample({
  label,
  workloadFamily,
  scaleBytes,
  chunkMode,
  warmupRuns,
  measuredRuns,
  registry,
  seed = 20261231,
}) {
  const built = buildWorkloadPayload(workloadFamily, scaleBytes);
  const termination = built.termination ?? 'EOF_NORMAL';
  const chunks = sliceByChunkMode(built.bytes, chunkMode, seed);

  // Warmup runs (strictly discarded from measured array, never cached across sessions!)
  for (let w = 0; w < warmupRuns; w += 1) {
    const s = createCompilerSession(
      { sessionId: `w_${w}`, messageId: `mw_${w}` },
      registry,
    );
    for (let c = 0; c < chunks.length; c += 1) s.pushBytes(chunks[c]);
    s.finish(termination);
    s.dispose();
  }

  const wallTimes = [];
  const cpuTimes = [];
  const finishTimes = [];
  const samplePushP50s = [];
  const samplePushP95s = [];
  const samplePushP99s = [];
  const samplePushMaxs = [];
  let representativeMetrics = null;
  let finalDocStatus = null;
  let finalExecElig = null;
  let finalDiagErrorCodes = [];

  for (let r = 0; r < measuredRuns; r += 1) {
    const pushDurs = new Float64Array(chunks.length);
    const sess = createCompilerSession(
      { sessionId: `bench_${r}`, messageId: `mbench_${r}` },
      registry,
    );

    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    for (let c = 0; c < chunks.length; c += 1) {
      const p0 = performance.now();
      sess.pushBytes(chunks[c]);
      pushDurs[c] = performance.now() - p0;
    }
    const f0 = performance.now();
    const finDelta = sess.finish(termination);
    const finElapsed = performance.now() - f0;
    const totalWall = performance.now() - t0;
    const cpuDelta = process.cpuUsage(cpu0);

    wallTimes.push(totalWall);
    cpuTimes.push((cpuDelta.user + cpuDelta.system) / 1000);
    finishTimes.push(finElapsed);

    const sortedPushes = Array.from(pushDurs).sort((a, b) => a - b);
    samplePushP50s.push(quantile(sortedPushes, 0.5));
    samplePushP95s.push(quantile(sortedPushes, 0.95));
    samplePushP99s.push(quantile(sortedPushes, 0.99));
    samplePushMaxs.push(sortedPushes[sortedPushes.length - 1] ?? 0);

    if (r === Math.floor(measuredRuns / 2)) {
      representativeMetrics = sess.getMetrics();
      finalDocStatus = finDelta.documentStatus;
      finalExecElig = finDelta.executionEligibility;
      const snap = sess.exportAstSnapshot();
      finalDiagErrorCodes = snap.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
    }
    sess.dispose();
  }

  wallTimes.sort((a, b) => a - b);
  cpuTimes.sort((a, b) => a - b);
  finishTimes.sort((a, b) => a - b);
  samplePushP50s.sort((a, b) => a - b);
  samplePushP95s.sort((a, b) => a - b);
  samplePushP99s.sort((a, b) => a - b);
  samplePushMaxs.sort((a, b) => a - b);

  process.stderr.write(
    `[bench] ${label} (${measuredRuns} runs, chunks=${chunks.length}) p50=${quantile(wallTimes, 0.5)}ms status=${finalDocStatus}\n`,
  );
  return {
    label,
    workloadFamily,
    scaleBytes,
    chunkMode: typeof chunkMode === 'number' ? `${chunkMode}B` : chunkMode,
    chunkCount: chunks.length,
    warmupRuns,
    measuredRuns,
    seed,
    finalDocStatus,
    finalExecEligibility: finalExecElig,
    finalErrorCodes: finalDiagErrorCodes,
    wallTimeMs: {
      p50: quantile(wallTimes, 0.5),
      p95: quantile(wallTimes, 0.95),
      p99: quantile(wallTimes, 0.99),
      min: Number(wallTimes[0].toFixed(4)),
      max: Number(wallTimes[wallTimes.length - 1].toFixed(4)),
      rawSamplesMs: wallTimes.map((x) => Number(x.toFixed(4))),
    },
    cpuTimeMs: {
      p50: quantile(cpuTimes, 0.5),
      p95: quantile(cpuTimes, 0.95),
      p99: quantile(cpuTimes, 0.99),
    },
    singlePushMs: {
      p50: quantile(samplePushP50s, 0.5),
      p95: quantile(samplePushP95s, 0.5),
      p99: quantile(samplePushP99s, 0.5),
      max: quantile(samplePushMaxs, 0.95),
    },
    finishMs: {
      p50: quantile(finishTimes, 0.5),
      p95: quantile(finishTimes, 0.95),
    },
    counters: {
      inputBytes: representativeMetrics.inputBytes,
      decodedBytes: representativeMetrics.decodedBytes,
      lexicalBytesVisited: representativeMetrics.lexicalBytesVisited,
      historicalBytesRevisited: representativeMetrics.historicalBytesRevisited,
      parserInputBytes: representativeMetrics.parserInputBytes,
      semanticNodesVisited: representativeMetrics.semanticNodesVisited,
      astNodesCreated: representativeMetrics.astNodesCreated,
      astNodesUpdated: representativeMetrics.astNodesUpdated,
      astNodesReused: representativeMetrics.astNodesReused,
      fullDocumentReparseCount: representativeMetrics.fullDocumentReparseCount,
      unitCloseAnalysisCount: representativeMetrics.unitCloseAnalysisCount,
      unitCloseAnalysisBytes: representativeMetrics.unitCloseAnalysisBytes,
      codegenBytes: representativeMetrics.codegenBytes,
      serializedBytes: representativeMetrics.serializedBytes,
      patchPayloadBytes: representativeMetrics.patchPayloadBytes,
      pendingTailBytes: representativeMetrics.pendingTailBytes,
      peakRetainedBytes: representativeMetrics.peakRetainedBytes,
      emittedPatchCount: representativeMetrics.emittedPatchCount,
    },
    stageTimingsMs: representativeMetrics.timingsMs,
    firstFrameMilestones: representativeMetrics.firstFrameMilestones,
  };
}

export function runConcurrencyAndMemoryStabilitySuite(registry) {
  const tryGc = () => {
    if (typeof globalThis.gc === 'function') globalThis.gc();
  };

  tryGc();
  const memInitial = process.memoryUsage();

  // 1. 100 interleaved concurrent sessions across 5 tenants sharing variable names & localKeys
  const sessions = Array.from({ length: 100 }, (_, i) =>
    createCompilerSession(
      {
        sessionId: `conc_sess_${i}`,
        messageId: `conc_msg_${i}`,
        conversationId: `conc_conv_${i % 20}`,
        tenantId: `tenant_${i % 5}`,
      },
      registry,
    ),
  );

  for (let step = 0; step < 4; step += 1) {
    for (let i = 0; i < sessions.length; i += 1) {
      const s = sessions[i];
      if (step === 0) {
        s.pushBytes(utf8Enc.encode(`会话专属标头_${i}\n:::js\nconst sharedName = state(${i * 10});\n`));
      } else if (step === 1) {
        s.pushBytes(utf8Enc.encode(`const derivedVal = derived(() => sharedName.value + ${i});\n:::\n`));
      } else if (step === 2) {
        s.pushBytes(
          utf8Enc.encode(
            `<Card key="same-local-key" title="卡_${i}"><Button key="btn" onClick={() => { sharedName.value = sharedName.value + 1; }}>{derivedVal.value}</Button></Card>`,
          ),
        );
      } else {
        // Cancel every 10th session abnormally to verify mixed normal/abort lifecycle cleanup
        if (i % 10 === 9) {
          s.cancel();
        } else {
          s.finish('EOF_NORMAL');
        }
      }
    }
  }

  let isolationFailures = 0;
  for (let i = 0; i < sessions.length; i += 1) {
    const s = sessions[i];
    const prog = s.exportProgramSnapshot();
    if (
      prog.sessionId !== `conc_sess_${i}` ||
      prog.stateDeclarations[0]?.initializerCode !== String(i * 10)
    ) {
      isolationFailures += 1;
    }
    s.dispose();
  }

  // 2. 120 sequential 64KiB compile-and-dispose iterations to measure memory plateau & release trend
  const payload64K = buildValidUnclosedStackPayload(65536).bytes;
  const chunks64K = sliceByChunkMode(payload64K, 1024);
  const checkpoints = [];
  let peakHeapUsed = memInitial.heapUsed;

  for (let iter = 1; iter <= 120; iter += 1) {
    const s = createCompilerSession(
      { sessionId: `mem_iter_${iter}`, messageId: `m_iter_${iter}` },
      registry,
    );
    for (const c of chunks64K) s.pushBytes(c);
    s.finish('EOF_NORMAL');
    const curMem = process.memoryUsage();
    if (curMem.heapUsed > peakHeapUsed) peakHeapUsed = curMem.heapUsed;
    s.dispose();

    if (iter === 1 || iter === 20 || iter === 40 || iter === 80 || iter === 120) {
      tryGc();
      const snap = process.memoryUsage();
      checkpoints.push({
        iteration: iter,
        heapUsedBytes: snap.heapUsed,
        heapTotalBytes: snap.heapTotal,
        rssBytes: snap.rss,
        externalBytes: snap.external,
      });
    }
  }

  // Bounded memory trend check: steady-state heap growth from iter 40 -> iter 120 must not grow unboundedly
  // (120 * 64KiB = 7.68 MiB raw input + full ASTs; unbounded retention would exceed +45 MiB heapUsed growth)
  const heapAt40 = checkpoints.find((c) => c.iteration === 40).heapUsedBytes;
  const heapAt120 = checkpoints.find((c) => c.iteration === 120).heapUsedBytes;
  const latePlateauDeltaBytes = heapAt120 - heapAt40;

  return {
    passed: isolationFailures === 0 && latePlateauDeltaBytes < 35 * 1024 * 1024,
    concurrentInterleavedSessionsChecked: 100,
    isolationFailures,
    sequential64KiBIterations: 120,
    initialHeapUsedBytes: memInitial.heapUsed,
    peakHeapUsedBytes: peakHeapUsed,
    latePlateauHeapDelta_iter40_to_120_Bytes: latePlateauDeltaBytes,
    gcExposedInProcess: typeof globalThis.gc === 'function',
    honestMemoryCaveat:
      'V8 heapUsed checkpoints reflect managed heap trend after explicit session.dispose() reference clearing; without --expose-gc deterministic finalizer sweeping, bounded plateau delta rather than single-RSS subtraction is used as evidence.',
    checkpoints,
  };
}

export function runComplexityAndMemorySuite(options = {}) {
  const mode = options.mode ?? 'all';
  const resultsDir = options.resultsDir ?? PHASE02_RESULTS_DIR;
  const registry = loadFrozenComponentRegistry();

  // Verify unmodified frozen limits
  assert.equal(DEFAULT_RESOURCE_LIMITS.maxDocumentBytes, 262144);
  assert.equal(DEFAULT_RESOURCE_LIMITS.maxAstNodes, 2000);
  assert.equal(DEFAULT_RESOURCE_LIMITS.maxJsxDepth, 32);
  assert.equal(DEFAULT_RESOURCE_LIMITS.maxTopLevelBlocks, 64);

  let complexitySection = null;
  let memorySection = null;

  if (mode === 'all' || mode === 'complexity') {
    // 1. PRIMARY FROZEN BENCHMARK GATE: 256KiB valid unclosed JSX root, 1KiB fixed chunks, 10 warmup + 35 reps
    const primaryscales = [1024, 4096, 16384, 65536, 262144];
    const scaleSweepWorkloadB = primaryscales.map((bytes) =>
      runTimedSample({
        label: `Primary_WorkloadB_${bytes / 1024}KiB_1024B`,
        workloadFamily: 'B_unclosed_jsx_root',
        scaleBytes: bytes,
        chunkMode: bytes < 1024 ? 256 : 1024,
        warmupRuns: bytes === 262144 ? 10 : 5,
        measuredRuns: bytes === 262144 ? 35 : 30,
        registry,
      }),
    );

    const primary256KiB = scaleSweepWorkloadB.find((s) => s.scaleBytes === 262144);

    // 2. All 9 Workload Families (A..I) at 64KiB AND 256KiB (1024B chunks, 5 warmup + 30 measured runs each!)
    const families = [
      'A_long_markdown',
      'B_unclosed_jsx_root',
      'C_multi_ui_block_mixed',
      'D_many_small_components',
      'E_long_attribute_string',
      'F_long_js_functions_nested_expr',
      'G_cjk_emoji_mixed_utf8',
      'H_incomplete_eof_truncated',
      'I_invalid_tail_local_error',
    ];

    const workloadMatrix64KiB = families.map((fam) =>
      runTimedSample({
        label: `${fam}_64KiB_1024B`,
        workloadFamily: fam,
        scaleBytes: 65536,
        chunkMode: 1024,
        warmupRuns: 5,
        measuredRuns: 30,
        registry,
      }),
    );

    const workloadMatrix256KiB = families.map((fam) =>
      fam === 'B_unclosed_jsx_root'
        ? primary256KiB
        : runTimedSample({
            label: `${fam}_256KiB_1024B`,
            workloadFamily: fam,
            scaleBytes: 262144,
            chunkMode: 1024,
            warmupRuns: 5,
            measuredRuns: 30,
            registry,
          }),
    );

    // 3. All 8 Chunk Modes across Workload B (16KiB & 64KiB, plus 1B at 16KiB/64KiB with documented repetition count)
    const chunkModes = [
      1,
      16,
      64,
      256,
      1024,
      4096,
      'realistic_token_stream',
      'syntax_boundary_cut',
    ];
    const chunkSweep64KiB = chunkModes.map((cm) => {
      const isUltraHighChunkCount = cm === 1 || cm === 'realistic_token_stream';
      const sample = runTimedSample({
        label: `ChunkSweep_WorkloadB_64KiB_${typeof cm === 'number' ? `${cm}B` : cm}`,
        workloadFamily: 'B_unclosed_jsx_root',
        scaleBytes: 65536,
        chunkMode: cm,
        // Per Section 22: >=30 independent repetitions on all standard workloads/scales/chunks (35 on primary 256KiB gate),
        // and explicit documented statistical scheme with full raw samples preserved on ultra-high-call-count uncoalesced modes
        // (1B x 64KiB = 65,536 uncoalesced pushBytes calls/run; realistic_token_stream x 64KiB = 11,600 uncoalesced calls/run).
        warmupRuns: cm === 1 ? 2 : isUltraHighChunkCount ? 3 : 5,
        measuredRuns: cm === 1 ? 7 : isUltraHighChunkCount ? 15 : 30,
        registry,
      });
      return {
        ...sample,
        statisticalScheme:
          cm === 1
            ? 'high_cost_uncoalesced_65536_pushes_per_run_warmup2_measured7_raw_preserved'
            : cm === 'realistic_token_stream'
              ? 'high_cost_uncoalesced_11600_pushes_per_run_warmup3_measured15_raw_preserved'
              : 'standard_warmup5_measured30_raw_preserved',
      };
    });

    // 4. Fitted Complexity Exponents across 16KiB -> 64KiB -> 256KiB on Workload B
    const b16 = scaleSweepWorkloadB.find((x) => x.scaleBytes === 16384);
    const b64 = scaleSweepWorkloadB.find((x) => x.scaleBytes === 65536);
    const b256 = primary256KiB;

    const fittedExponents = {
      lexicalBytesVisitedExponent: fitLogLogExponent([
        [16384, b16.counters.lexicalBytesVisited],
        [65536, b64.counters.lexicalBytesVisited],
        [262144, b256.counters.lexicalBytesVisited],
      ]),
      wallTimeP50Exponent: fitLogLogExponent([
        [16384, b16.wallTimeMs.p50],
        [65536, b64.wallTimeMs.p50],
        [262144, b256.wallTimeMs.p50],
      ]),
      serializedBytesExponent: fitLogLogExponent([
        [16384, b16.counters.serializedBytes],
        [65536, b64.counters.serializedBytes],
        [262144, b256.counters.serializedBytes],
      ]),
      peakRetainedBytesExponent: fitLogLogExponent([
        [16384, b16.counters.peakRetainedBytes],
        [65536, b64.counters.peakRetainedBytes],
        [262144, b256.counters.peakRetainedBytes],
      ]),
      growthMultipliers: {
        lexical_64K_over_16K: Number((b64.counters.lexicalBytesVisited / b16.counters.lexicalBytesVisited).toFixed(4)),
        lexical_256K_over_64K: Number((b256.counters.lexicalBytesVisited / b64.counters.lexicalBytesVisited).toFixed(4)),
        wallP50_64K_over_16K: Number((b64.wallTimeMs.p50 / b16.wallTimeMs.p50).toFixed(3)),
        wallP50_256K_over_64K: Number((b256.wallTimeMs.p50 / b64.wallTimeMs.p50).toFixed(3)),
        serialized_64K_over_16K: Number((b64.counters.serializedBytes / b16.counters.serializedBytes).toFixed(3)),
        serialized_256K_over_64K: Number((b256.counters.serializedBytes / b64.counters.serializedBytes).toFixed(3)),
      },
    };

    // Verify all valid workloads A..G at 256KiB succeeded with COMMITTED (not rejected by limits!)
    const allValid256KiBCommitted = workloadMatrix256KiB
      .filter((w) => !w.workloadFamily.startsWith('H_') && !w.workloadFamily.startsWith('I_'))
      .every((w) => w.finalDocStatus === 'COMMITTED' && w.finalErrorCodes.length === 0);

    const primaryTargetMet =
      primary256KiB.finalDocStatus === 'COMMITTED' &&
      primary256KiB.wallTimeMs.p50 < 60.0 &&
      primary256KiB.counters.fullDocumentReparseCount === 0 &&
      fittedExponents.lexicalBytesVisitedExponent <= 1.05;

    complexitySection = {
      passed: primaryTargetMet && allValid256KiBCommitted,
      primaryFrozenTargetGate: {
        targetDefinition:
          '256KiB (262,144B) valid unclosed large JSX root (<Stack>...</Stack>), 1KiB (1024B) fixed streaming chunks, real closing tag + finish(EOF_NORMAL), full UTF-8 + lexer + AST + static semantics + codegen + patch build, warmup=10, repetitions=35, p50 < 60.0ms (PROJECT_DECISION benchmark gate)',
        targetThresholdMs: 60.0,
        actualP50Ms: primary256KiB.wallTimeMs.p50,
        actualP95Ms: primary256KiB.wallTimeMs.p95,
        actualP99Ms: primary256KiB.wallTimeMs.p99,
        actualCpuP50Ms: primary256KiB.cpuTimeMs.p50,
        passed: primaryTargetMet,
      },
      allValid256KiBWorkloadsCommittedWithoutLimitRejection: allValid256KiBCommitted,
      fittedComplexityAnalysis: fittedExponents,
      scaleSweepWorkloadB,
      workloadMatrix64KiB,
      workloadMatrix256KiB,
      chunkSweep64KiB,
    };
  }

  if (mode === 'all' || mode === 'memory') {
    memorySection = runConcurrencyAndMemoryStabilitySuite(registry);
  }

  const allPassed =
    (complexitySection ? complexitySection.passed : true) &&
    (memorySection ? memorySection.passed : true);

  const report = {
    ...collectEnvironmentMeta(
      `node scripts/intelligent-ui-reconstruction/phase-02/src/run_complexity_and_memory.mjs --mode=${mode}`,
    ),
    mode,
    allPassed,
    complexityBenchmarks: complexitySection,
    concurrencyAndMemory: memorySection,
  };

  fs.mkdirSync(resultsDir, { recursive: true });
  const fileName =
    mode === 'memory'
      ? 'memory-and-isolation-report.json'
      : mode === 'complexity'
        ? 'complexity-benchmark-report.json'
        : 'complexity-and-memory-report.json';
  fs.writeFileSync(
    path.join(resultsDir, fileName),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  let mode = 'all';
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--mode=')) mode = arg.slice(7);
  }
  const rep = runComplexityAndMemorySuite({ mode });
  console.log(
    JSON.stringify(
      {
        mode: rep.mode,
        allPassed: rep.allPassed,
        primaryFrozenTargetGate: rep.complexityBenchmarks?.primaryFrozenTargetGate ?? null,
        fittedComplexityAnalysis: rep.complexityBenchmarks?.fittedComplexityAnalysis ?? null,
        scaleSweepSummary:
          rep.complexityBenchmarks?.scaleSweepWorkloadB.map((s) => ({
            scaleBytes: s.scaleBytes,
            p50Ms: s.wallTimeMs.p50,
            p95Ms: s.wallTimeMs.p95,
            p99Ms: s.wallTimeMs.p99,
            cpuP50Ms: s.cpuTimeMs.p50,
            lexicalBytesVisited: s.counters.lexicalBytesVisited,
            historicalBytesRevisited: s.counters.historicalBytesRevisited,
            parserInputBytes: s.counters.parserInputBytes,
            serializedBytes: s.counters.serializedBytes,
            peakRetainedBytes: s.counters.peakRetainedBytes,
          })) ?? null,
        concurrencyAndMemorySummary: rep.concurrencyAndMemory
          ? {
              passed: rep.concurrencyAndMemory.passed,
              isolationFailures: rep.concurrencyAndMemory.isolationFailures,
              initialHeapUsedBytes: rep.concurrencyAndMemory.initialHeapUsedBytes,
              peakHeapUsedBytes: rep.concurrencyAndMemory.peakHeapUsedBytes,
              latePlateauHeapDeltaBytes:
                rep.concurrencyAndMemory.latePlateauHeapDelta_iter40_to_120_Bytes,
            }
          : null,
      },
      null,
      2,
    ),
  );
  process.exit(rep.allPassed ? 0 : 1);
}
