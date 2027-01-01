#!/usr/bin/env node
/**
 * Phase 02 R5 Cross-Environment V8 CPU, Heap Allocation, GC & 10-Dimension Micro-Attribution Profiler.
 *
 * Captures real V8 `node:inspector` CPU Profiles (self time & total time), V8 Sampling Heap Profiles
 * (allocated bytes by function), GC telemetry (`PerformanceObserver('gc')`), CPU Time vs Wall Time
 * breakdown, and micro-attribution for all 10 R5 performance dimensions across `CORE_COMPILE` and
 * `WIRE_READY_COMPILE` without altering official benchmark behavior.
 */

import fs from 'node:fs';
import inspector from 'node:inspector/promises';
import os from 'node:os';
import path from 'node:path';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import v8 from 'node:v8';

import {
  buildPrimary256KiBStackPayload,
  collectMachineInfo,
  computeBenchmarkSourceSha256,
  computeCompilerDigestAt,
  FROZEN_CHUNK_BYTES,
  FROZEN_SCALE_BYTES,
  FROZEN_SEED,
  PHASE02_DIR,
  quantile,
  REPO_ROOT,
  resolveGitHeadAt,
  sliceFixedBytes,
} from '../benchmark_phase02_gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const COMPILER_ROOT = path.join(REPO_ROOT, 'packages', 'intelligent-ui-compiler');
const COMPILER_DIST_ENTRY = path.join(COMPILER_ROOT, 'dist', 'src', 'index.js');

function shortUrl(url) {
  if (!url) return '(native/v8)';
  const clean = url.startsWith('file://') ? fileURLToPath(url) : url;
  const norm = clean.replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/packages/intelligent-ui-compiler/');
  if (idx >= 0) return norm.slice(idx + 1);
  const sIdx = norm.lastIndexOf('/scripts/intelligent-ui-reconstruction/');
  if (sIdx >= 0) return norm.slice(sIdx + 1);
  return norm;
}

function summarizeCpuProfile(profile, runsProfiled, topN = 25) {
  const nodesById = new Map();
  const parentById = new Map();
  for (const node of profile.nodes || []) {
    nodesById.set(node.id, node);
    for (const childId of node.children || []) {
      parentById.set(childId, node.id);
    }
  }

  const samples = profile.samples || [];
  const timeDeltas = profile.timeDeltas || [];
  const fnStats = new Map();
  let totalSampledUs = 0;
  let gcSampledUs = 0;

  const keyForNode = (node) => {
    const cf = node.callFrame || {};
    const fn = cf.functionName || '(anonymous)';
    const loc = shortUrl(cf.url);
    const line = typeof cf.lineNumber === 'number' && cf.lineNumber >= 0 ? `:${cf.lineNumber + 1}` : '';
    return `${fn} @ ${loc}${line}`;
  };

  const ensureEntry = (key, node) => {
    let entry = fnStats.get(key);
    if (!entry) {
      const cf = node.callFrame || {};
      entry = {
        key,
        functionName: cf.functionName || '(anonymous)',
        file: shortUrl(cf.url),
        line: typeof cf.lineNumber === 'number' && cf.lineNumber >= 0 ? cf.lineNumber + 1 : null,
        selfTimeUs: 0,
        totalTimeUs: 0,
        hitSamples: 0,
      };
      fnStats.set(key, entry);
    }
    return entry;
  };

  for (let i = 0; i < samples.length; i += 1) {
    const nodeId = samples[i];
    const dt = Math.max(0, timeDeltas[i] ?? 100);
    const leaf = nodesById.get(nodeId);
    if (!leaf) continue;

    totalSampledUs += dt;
    const leafKey = keyForNode(leaf);
    const leafEntry = ensureEntry(leafKey, leaf);
    leafEntry.selfTimeUs += dt;
    leafEntry.hitSamples += 1;

    if (leafEntry.functionName === '(garbage collector)') {
      gcSampledUs += dt;
    }

    const seenOnStack = new Set();
    let curId = nodeId;
    while (curId !== undefined) {
      const curNode = nodesById.get(curId);
      if (curNode) {
        const k = keyForNode(curNode);
        if (!seenOnStack.has(k)) {
          seenOnStack.add(k);
          ensureEntry(k, curNode).totalTimeUs += dt;
        }
      }
      curId = parentById.get(curId);
    }
  }

  const allEntries = [...fnStats.values()];
  const formatEntry = (e) => ({
    functionName: e.functionName,
    file: e.file,
    line: e.line,
    hitSamples: e.hitSamples,
    selfTimeMsTotal: Number((e.selfTimeUs / 1000).toFixed(3)),
    selfTimeMsPerRun: Number((e.selfTimeUs / 1000 / runsProfiled).toFixed(4)),
    selfPct: totalSampledUs > 0 ? Number(((e.selfTimeUs / totalSampledUs) * 100).toFixed(2)) : 0,
    totalTimeMsTotal: Number((e.totalTimeUs / 1000).toFixed(3)),
    totalTimeMsPerRun: Number((e.totalTimeUs / 1000 / runsProfiled).toFixed(4)),
    totalPct: totalSampledUs > 0 ? Number(((e.totalTimeUs / totalSampledUs) * 100).toFixed(2)) : 0,
  });

  const topBySelfTime = [...allEntries]
    .filter((e) => e.functionName !== '(idle)')
    .sort((a, b) => b.selfTimeUs - a.selfTimeUs)
    .slice(0, topN)
    .map(formatEntry);

  const topByTotalTime = [...allEntries]
    .filter((e) => e.functionName !== '(idle)' && e.functionName !== '(root)')
    .sort((a, b) => b.totalTimeUs - a.totalTimeUs)
    .slice(0, topN)
    .map(formatEntry);

  return {
    runsProfiled,
    totalSamplesCount: samples.length,
    totalSampledMs: Number((totalSampledUs / 1000).toFixed(3)),
    meanSampledMsPerRun: Number((totalSampledUs / 1000 / runsProfiled).toFixed(4)),
    gcCpuSampledMsTotal: Number((gcSampledUs / 1000).toFixed(3)),
    gcCpuSampledPct:
      totalSampledUs > 0 ? Number(((gcSampledUs / totalSampledUs) * 100).toFixed(2)) : 0,
    topHotspotsBySelfTime: topBySelfTime,
    topHotspotsByTotalTime: topByTotalTime,
  };
}

function summarizeHeapProfile(heapProfile, runsProfiled, topN = 20) {
  const byFn = new Map();
  let totalSampledBytes = 0;

  const walk = (node, stackSeen = new Set()) => {
    if (!node) return;
    const cf = node.callFrame || {};
    const fn = cf.functionName || '(anonymous)';
    const file = shortUrl(cf.url);
    const line = typeof cf.lineNumber === 'number' && cf.lineNumber >= 0 ? cf.lineNumber + 1 : null;
    const key = `${fn} @ ${file}${line ? `:${line}` : ''}`;
    const selfBytes = node.selfSize || 0;
    totalSampledBytes += selfBytes;

    let entry = byFn.get(key);
    if (!entry) {
      entry = { functionName: fn, file, line, selfBytes: 0, totalBytes: 0 };
      byFn.set(key, entry);
    }
    entry.selfBytes += selfBytes;

    const nextStack = new Set(stackSeen);
    nextStack.add(key);
    for (const k of nextStack) {
      const anc = byFn.get(k);
      if (anc) anc.totalBytes += selfBytes;
    }

    for (const child of node.children || []) {
      walk(child, nextStack);
    }
  };

  walk(heapProfile?.head);

  const topAllocatorsBySelfBytes = [...byFn.values()]
    .filter((e) => e.selfBytes > 0)
    .sort((a, b) => b.selfBytes - a.selfBytes)
    .slice(0, topN)
    .map((e) => ({
      functionName: e.functionName,
      file: e.file,
      line: e.line,
      sampledSelfBytesTotal: e.selfBytes,
      sampledSelfBytesPerRun: Math.round(e.selfBytes / runsProfiled),
      sampledSelfPct:
        totalSampledBytes > 0 ? Number(((e.selfBytes / totalSampledBytes) * 100).toFixed(2)) : 0,
      sampledTotalBytesPerRun: Math.round(e.totalBytes / runsProfiled),
    }));

  return {
    runsProfiled,
    totalSampledAllocatedBytes: totalSampledBytes,
    sampledAllocatedBytesPerRun: Math.round(totalSampledBytes / runsProfiled),
    sampledAllocatedMiBPerRun: Number((totalSampledBytes / runsProfiled / (1024 * 1024)).toFixed(3)),
    topAllocatorsBySelfBytes,
  };
}

function executeSingleWorkloadRun(createCompilerSession, registry, chunks, isWireReady, tag) {
  const sess = createCompilerSession(
    { sessionId: `prof_${tag}`, messageId: `mprof_${tag}` },
    registry,
  );
  let wireBytes = 0;
  let wireFrames = 0;
  if (isWireReady) {
    for (let c = 0; c < chunks.length; c += 1) {
      const d = sess.pushBytes(chunks[c]);
      if (d.serializedEnvelope) {
        const len = Buffer.byteLength(d.serializedEnvelope.json, 'utf8');
        if (len !== d.serializedEnvelope.utf8Bytes) {
          throw new Error(`UTF-8 mismatch: ${len} !== ${d.serializedEnvelope.utf8Bytes}`);
        }
        wireBytes += len;
        wireFrames += 1;
      }
    }
    const fin = sess.finish('EOF_NORMAL');
    if (fin.serializedEnvelope) {
      const len = Buffer.byteLength(fin.serializedEnvelope.json, 'utf8');
      if (len !== fin.serializedEnvelope.utf8Bytes) {
        throw new Error(`UTF-8 mismatch: ${len} !== ${fin.serializedEnvelope.utf8Bytes}`);
      }
      wireBytes += len;
      wireFrames += 1;
    }
  } else {
    for (let c = 0; c < chunks.length; c += 1) {
      sess.pushBytes(chunks[c]);
    }
    sess.finish('EOF_NORMAL');
  }
  const metrics = sess.getMetrics();
  sess.dispose();
  return { wireBytes, wireFrames, metrics };
}

function measureUnprofiledTimingAndGc({
  scope,
  createCompilerSession,
  registry,
  chunks,
  unprofiledRuns = 35,
  warmupRuns = 10,
}) {
  const isWireReady = scope === 'WIRE_READY_COMPILE';

  // 1. Warmup
  for (let w = 0; w < warmupRuns; w += 1) {
    executeSingleWorkloadRun(createCompilerSession, registry, chunks, isWireReady, `w_${w}`);
  }
  if (typeof globalThis.gc === 'function') globalThis.gc();

  // 2. Unprofiled accurate Wall vs CPU vs GC pass (35 runs, strictly BEFORE enabling V8 inspector!)
  let gcTotalMs = 0;
  let gcEventCount = 0;
  const gcByKind = {};
  const gcObs = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      gcTotalMs += entry.duration;
      gcEventCount += 1;
      const k = String(entry.detail?.kind ?? entry.flags ?? 'gc');
      gcByKind[k] = (gcByKind[k] ?? 0) + 1;
    }
  });
  gcObs.observe({ entryTypes: ['gc'] });

  const wallSamples = [];
  const cpuUserSamples = [];
  const cpuSysSamples = [];
  const cpuTotalSamples = [];
  const heapDeltas = [];
  let peakHeapUsedBytes = 0;
  let repMetrics = null;

  for (let r = 0; r < unprofiledRuns; r += 1) {
    const heap0 = v8.getHeapStatistics().used_heap_size;
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    const res = executeSingleWorkloadRun(
      createCompilerSession,
      registry,
      chunks,
      isWireReady,
      `u_${r}`,
    );
    const wall = performance.now() - t0;
    const cpu = process.cpuUsage(cpu0);
    const heap1 = v8.getHeapStatistics().used_heap_size;
    if (heap1 > peakHeapUsedBytes) peakHeapUsedBytes = heap1;

    wallSamples.push(Number(wall.toFixed(4)));
    const uMs = cpu.user / 1000;
    const sMs = cpu.system / 1000;
    cpuUserSamples.push(Number(uMs.toFixed(4)));
    cpuSysSamples.push(Number(sMs.toFixed(4)));
    cpuTotalSamples.push(Number((uMs + sMs).toFixed(4)));
    heapDeltas.push(heap1 - heap0);
    if (r === Math.floor(unprofiledRuns / 2)) repMetrics = res.metrics;
  }

  return new Promise((resolve) => {
    setImmediate(() => {
      if (typeof gcObs.takeRecords === 'function') {
        for (const entry of gcObs.takeRecords()) {
          gcTotalMs += entry.duration;
          gcEventCount += 1;
          const k = String(entry.detail?.kind ?? entry.flags ?? 'gc');
          gcByKind[k] = (gcByKind[k] ?? 0) + 1;
        }
      }
      gcObs.disconnect();

      const sortedWall = [...wallSamples].sort((a, b) => a - b);
      const sortedCpuTotal = [...cpuTotalSamples].sort((a, b) => a - b);
      const sortedCpuUser = [...cpuUserSamples].sort((a, b) => a - b);
      const sortedCpuSys = [...cpuSysSamples].sort((a, b) => a - b);
      const wallTotalMs = wallSamples.reduce((a, b) => a + b, 0);
      const cpuTotalSumMs = cpuTotalSamples.reduce((a, b) => a + b, 0);
      const cpuUserSumMs = cpuUserSamples.reduce((a, b) => a + b, 0);
      const cpuSysSumMs = cpuSysSamples.reduce((a, b) => a + b, 0);

      resolve({
        wallTimeMs: {
          p50: quantile(sortedWall, 0.5),
          p95: quantile(sortedWall, 0.95),
          p99: quantile(sortedWall, 0.99),
          min: sortedWall[0],
          max: sortedWall[sortedWall.length - 1],
          mean: Number((wallTotalMs / unprofiledRuns).toFixed(4)),
          totalMs: Number(wallTotalMs.toFixed(3)),
        },
        cpuTimeMs: {
          totalP50Ms: quantile(sortedCpuTotal, 0.5),
          userP50Ms: quantile(sortedCpuUser, 0.5),
          systemP50Ms: quantile(sortedCpuSys, 0.5),
          meanTotalPerRunMs: Number((cpuTotalSumMs / unprofiledRuns).toFixed(4)),
          meanUserPerRunMs: Number((cpuUserSumMs / unprofiledRuns).toFixed(4)),
          meanSystemPerRunMs: Number((cpuSysSumMs / unprofiledRuns).toFixed(4)),
          totalAcross35RunsMs: Number(cpuTotalSumMs.toFixed(3)),
        },
        cpuVsWallComparison: {
          meanCpuMinusWallMs: Number(((cpuTotalSumMs - wallTotalMs) / unprofiledRuns).toFixed(4)),
          cpuToWallRatio: Number((cpuTotalSumMs / wallTotalMs).toFixed(4)),
        },
        gcAndMemory: {
          gcTotalMs: Number(gcTotalMs.toFixed(4)),
          gcMeanPerRunMs: Number((gcTotalMs / unprofiledRuns).toFixed(4)),
          gcEventCount,
          gcEventsByKind: gcByKind,
          peakHeapUsedBytes,
          peakHeapUsedMiB: Number((peakHeapUsedBytes / (1024 * 1024)).toFixed(3)),
          heapDeltaP50Bytes: Math.round(
            quantile(
              [...heapDeltas].sort((a, b) => a - b),
              0.5,
            ),
          ),
        },
        representativeStageTimingsMs: repMetrics?.timingsMs ?? null,
      });
    });
  });
}

async function profileScopeInspectorOnly({
  scope,
  unprofiledTimingAndGc35Runs,
  createCompilerSession,
  registry,
  chunks,
  cpuRuns = 60,
  heapRuns = 20,
}) {
  const isWireReady = scope === 'WIRE_READY_COMPILE';

  // Dedicated V8 Sampling CPU Profiler pass (100us interval)
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const cpuSession = new inspector.Session();
  cpuSession.connect();
  await cpuSession.post('Profiler.enable');
  await cpuSession.post('Profiler.setSamplingInterval', { interval: 100 });
  await cpuSession.post('Profiler.start');
  for (let r = 0; r < cpuRuns; r += 1) {
    executeSingleWorkloadRun(createCompilerSession, registry, chunks, isWireReady, `cpu_${r}`);
  }
  const { profile: rawCpuProfile } = await cpuSession.post('Profiler.stop');
  await cpuSession.post('Profiler.disable');
  cpuSession.disconnect();

  // Dedicated V8 Sampling Heap Allocation Profiler pass (512B interval)
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const heapSession = new inspector.Session();
  heapSession.connect();
  await heapSession.post('HeapProfiler.enable');
  await heapSession.post('HeapProfiler.startSampling', { samplingInterval: 512 });
  for (let r = 0; r < heapRuns; r += 1) {
    executeSingleWorkloadRun(createCompilerSession, registry, chunks, isWireReady, `heap_${r}`);
  }
  const { profile: rawHeapProfile } = await heapSession.post('HeapProfiler.stopSampling');
  await heapSession.post('HeapProfiler.disable');
  heapSession.disconnect();

  return {
    scope,
    unprofiledTimingAndGc35Runs,
    cpuProfile: summarizeCpuProfile(rawCpuProfile, cpuRuns),
    heapAllocationProfile: summarizeHeapProfile(rawHeapProfile, heapRuns),
  };
}

function measureMicroSerializationBreakdown(createCompilerSession, registry, chunks, runs = 25) {
  // Collects one complete stream's 257 envelopes & serializedEnvelopes and measures isolated micro-costs:
  // (a) ConsString flattening cost on first charCodeAt / Buffer.byteLength vs pre-flattened Buffer.byteLength
  // (b) Temporary object count across all 257 emitted envelopes
  // (c) JSON.stringify field-by-field cost vs FNV-1a + UTF-8 scan cost
  const sess = createCompilerSession(
    { sessionId: 'micro_audit_0', messageId: 'mmicro_audit_0' },
    registry,
  );
  const envelopes = [];
  for (let c = 0; c < chunks.length; c += 1) {
    const d = sess.pushBytes(chunks[c]);
    if (d.envelope && d.serializedEnvelope) {
      envelopes.push({ env: d.envelope, ser: d.serializedEnvelope });
    }
  }
  const fin = sess.finish('EOF_NORMAL');
  if (fin.envelope && fin.serializedEnvelope) {
    envelopes.push({ env: fin.envelope, ser: fin.serializedEnvelope });
  }
  sess.dispose();

  // Count temporary objects & UTF-8 bytes by field across 257 envelopes
  let totalOpsCount = 0;
  let totalCompInstructions = 0;
  let totalSourceMappings = 0;
  let totalSpanObjects = 0;
  let opsJsonBytes = 0;
  let ciJsonBytes = 0;
  let smJsonBytes = 0;
  let totalWireUtf8Bytes = 0;
  let nonAsciiFrames = 0;

  for (const { env, ser } of envelopes) {
    totalOpsCount += env.operations.length;
    totalCompInstructions += env.programDelta.componentInstructions.length;
    totalSourceMappings += env.programDelta.sourceMappings.length;
    for (const op of env.operations) {
      if (op.documentSpan) totalSpanObjects += 3; // span + start + end
      if (op.node?.sourceSpan) totalSpanObjects += 3;
    }
    for (const ci of env.programDelta.componentInstructions) {
      if (ci.sourceSpan) totalSpanObjects += 3;
    }
    for (const sm of env.programDelta.sourceMappings) {
      if (sm.sourceSpan) totalSpanObjects += 3;
      if (sm.openingTagSpan) totalSpanObjects += 3;
    }
    const oStr = JSON.stringify(env.operations);
    const cStr = JSON.stringify(env.programDelta.componentInstructions);
    const sStr = JSON.stringify(env.programDelta.sourceMappings);
    opsJsonBytes += Buffer.byteLength(oStr, 'utf8');
    ciJsonBytes += Buffer.byteLength(cStr, 'utf8');
    smJsonBytes += Buffer.byteLength(sStr, 'utf8');
    totalWireUtf8Bytes += ser.utf8Bytes;
    if (ser.utf8Bytes > ser.json.length) nonAsciiFrames += 1;
  }

  // Micro-time isolated first-touch Buffer.byteLength on fresh unflattened wireJson vs already-flat wireJson
  let unflattenedFirstByteLenTotalMs = 0;
  let alreadyFlatSecondByteLenTotalMs = 0;
  for (let r = 0; r < runs; r += 1) {
    const s = createCompilerSession(
      { sessionId: `flat_probe_${r}`, messageId: `mflat_probe_${r}` },
      registry,
    );
    const freshWireStrings = [];
    for (let c = 0; c < chunks.length; c += 1) {
      const d = s.pushBytes(chunks[c]);
      if (d.serializedEnvelope) freshWireStrings.push(d.serializedEnvelope.json);
    }
    const f = s.finish('EOF_NORMAL');
    if (f.serializedEnvelope) freshWireStrings.push(f.serializedEnvelope.json);
    s.dispose();

    let acc1 = 0;
    const t1 = performance.now();
    for (let i = 0; i < freshWireStrings.length; i += 1) {
      acc1 += Buffer.byteLength(freshWireStrings[i], 'utf8');
    }
    unflattenedFirstByteLenTotalMs += performance.now() - t1;

    let acc2 = 0;
    const t2 = performance.now();
    for (let i = 0; i < freshWireStrings.length; i += 1) {
      acc2 += Buffer.byteLength(freshWireStrings[i], 'utf8');
    }
    alreadyFlatSecondByteLenTotalMs += performance.now() - t2;
    if (acc1 !== acc2) throw new Error('Inconsistent byteLength');
  }

  // Micro-time JSON.stringify of operations / componentInstructions / sourceMappings across 257 frames
  let opsStringifyTotalMs = 0;
  let ciStringifyTotalMs = 0;
  let smStringifyTotalMs = 0;
  for (let r = 0; r < runs; r += 1) {
    const tOps = performance.now();
    for (let i = 0; i < envelopes.length; i += 1) {
      JSON.stringify(envelopes[i].env.operations);
    }
    opsStringifyTotalMs += performance.now() - tOps;

    const tCi = performance.now();
    for (let i = 0; i < envelopes.length; i += 1) {
      if (envelopes[i].env.programDelta.componentInstructions.length > 0) {
        JSON.stringify(envelopes[i].env.programDelta.componentInstructions);
      }
    }
    ciStringifyTotalMs += performance.now() - tCi;

    const tSm = performance.now();
    for (let i = 0; i < envelopes.length; i += 1) {
      if (envelopes[i].env.programDelta.sourceMappings.length > 0) {
        JSON.stringify(envelopes[i].env.programDelta.sourceMappings);
      }
    }
    smStringifyTotalMs += performance.now() - tSm;
  }

  const firstTouchMeanMs = unflattenedFirstByteLenTotalMs / runs;
  const secondTouchMeanMs = alreadyFlatSecondByteLenTotalMs / runs;

  return {
    emittedFramesPerRun: envelopes.length,
    nonAsciiTwoByteFramesPerRun: nonAsciiFrames,
    totalWireUtf8BytesPerRun: totalWireUtf8Bytes,
    fieldPayloadBytesPerRun: {
      operationsJsonUtf8Bytes: opsJsonBytes,
      componentInstructionsJsonUtf8Bytes: ciJsonBytes,
      sourceMappingsJsonUtf8Bytes: smJsonBytes,
      envelopeHeadersAndTailUtf8Bytes:
        totalWireUtf8Bytes - opsJsonBytes - ciJsonBytes - smJsonBytes,
    },
    temporaryPatchObjectsPerRun: {
      envelopeAndWrapperObjects: envelopes.length * 4, // CompileDelta + Envelope + metricsRef + SerializedEnvelope
      patchOperationObjects: totalOpsCount,
      componentInstructionObjects: totalCompInstructions,
      sourceMappingObjects: totalSourceMappings,
      estimatedSpanAndPositionObjectsInPatches: totalSpanObjects,
    },
    isolatedMicroTimingsMeanPerRunMs: {
      firstByteLengthWithConsStringFlattenMs: Number(firstTouchMeanMs.toFixed(4)),
      secondByteLengthOnAlreadyFlatStringMs: Number(secondTouchMeanMs.toFixed(4)),
      derivedConsStringFlattenPenaltyMs: Number(
        Math.max(0, firstTouchMeanMs - secondTouchMeanMs).toFixed(4),
      ),
      operationsJsonStringifyMs: Number((opsStringifyTotalMs / runs).toFixed(4)),
      componentInstructionsJsonStringifyMs: Number((ciStringifyTotalMs / runs).toFixed(4)),
      sourceMappingsJsonStringifyMs: Number((smStringifyTotalMs / runs).toFixed(4)),
    },
  };
}

export async function runCrossEnvProfiler(options = {}) {
  const label = options.label ?? `${process.platform}_${process.version}`;
  const cpuRuns = Number(options.cpuRuns ?? 60);
  const heapRuns = Number(options.heapRuns ?? 20);
  const { createCompilerSession, loadFrozenComponentRegistry } = await import(
    pathToFileURL(COMPILER_DIST_ENTRY).href
  );
  const registry = loadFrozenComponentRegistry();
  const payload = buildPrimary256KiBStackPayload(FROZEN_SCALE_BYTES, FROZEN_SEED);
  const chunks = sliceFixedBytes(payload.bytes, FROZEN_CHUNK_BYTES);

  // Run ALL unprofiled timing & micro-benchmarks BEFORE activating V8 inspector HeapProfiler!
  const wireUnprofiled = await measureUnprofiledTimingAndGc({
    scope: 'WIRE_READY_COMPILE',
    createCompilerSession,
    registry,
    chunks,
  });
  const coreUnprofiled = await measureUnprofiledTimingAndGc({
    scope: 'CORE_COMPILE',
    createCompilerSession,
    registry,
    chunks,
  });
  const microBreakdown = measureMicroSerializationBreakdown(
    createCompilerSession,
    registry,
    chunks,
    25,
  );

  const wireProfile = await profileScopeInspectorOnly({
    scope: 'WIRE_READY_COMPILE',
    unprofiledTimingAndGc35Runs: wireUnprofiled,
    createCompilerSession,
    registry,
    chunks,
    cpuRuns,
    heapRuns,
  });

  const coreProfile = await profileScopeInspectorOnly({
    scope: 'CORE_COMPILE',
    unprofiledTimingAndGc35Runs: coreUnprofiled,
    createCompilerSession,
    registry,
    chunks,
    cpuRuns,
    heapRuns,
  });

  const report = {
    generatedAt: new Date().toISOString(),
    label,
    headSha: resolveGitHeadAt(COMPILER_ROOT),
    compilerSourceSha256: computeCompilerDigestAt(COMPILER_ROOT),
    benchmarkSourceSha256: computeBenchmarkSourceSha256(
      path.join(PHASE02_DIR, 'benchmark_phase02_gate.mjs'),
    ),
    nodeVersion: process.version,
    v8Version: process.versions.v8,
    machine: {
      ...collectMachineInfo(COMPILER_ROOT).machine,
      availableParallelism:
        typeof os.availableParallelism === 'function'
          ? os.availableParallelism()
          : os.cpus().length,
    },
    inputDigest: payload.inputDigest,
    wireReadyVsCoreDeltaSummary: {
      wallP50DeltaMs: Number(
        (
          wireProfile.unprofiledTimingAndGc35Runs.wallTimeMs.p50 -
          coreProfile.unprofiledTimingAndGc35Runs.wallTimeMs.p50
        ).toFixed(4),
      ),
      wallP95DeltaMs: Number(
        (
          wireProfile.unprofiledTimingAndGc35Runs.wallTimeMs.p95 -
          coreProfile.unprofiledTimingAndGc35Runs.wallTimeMs.p95
        ).toFixed(4),
      ),
      cpuMeanDeltaMs: Number(
        (
          wireProfile.unprofiledTimingAndGc35Runs.cpuTimeMs.meanTotalPerRunMs -
          coreProfile.unprofiledTimingAndGc35Runs.cpuTimeMs.meanTotalPerRunMs
        ).toFixed(4),
      ),
      gcTotalDeltaMs: Number(
        (
          wireProfile.unprofiledTimingAndGc35Runs.gcAndMemory.gcTotalMs -
          coreProfile.unprofiledTimingAndGc35Runs.gcAndMemory.gcTotalMs
        ).toFixed(4),
      ),
      sampledHeapAllocatedMiBPerRunCore:
        coreProfile.heapAllocationProfile.sampledAllocatedMiBPerRun,
      sampledHeapAllocatedMiBPerRunWireReady:
        wireProfile.heapAllocationProfile.sampledAllocatedMiBPerRun,
      sampledHeapExtraMiBPerRunInWireReady: Number(
        (
          wireProfile.heapAllocationProfile.sampledAllocatedMiBPerRun -
          coreProfile.heapAllocationProfile.sampledAllocatedMiBPerRun
        ).toFixed(3),
      ),
    },
    microSerializationAndAllocationBreakdown: microBreakdown,
    wireReadyCompileProfile: wireProfile,
    coreCompileProfile: coreProfile,
  };

  if (options.outputPath) {
    const out = path.resolve(options.outputPath);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  let outputPath = null;
  let label = undefined;
  let cpuRuns = 60;
  let heapRuns = 20;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--output=')) outputPath = arg.slice('--output='.length);
    else if (arg.startsWith('--label=')) label = arg.slice('--label='.length);
    else if (arg.startsWith('--cpu-runs=')) cpuRuns = Number(arg.slice('--cpu-runs='.length));
    else if (arg.startsWith('--heap-runs=')) heapRuns = Number(arg.slice('--heap-runs='.length));
  }
  const rep = await runCrossEnvProfiler({ outputPath, label, cpuRuns, heapRuns });
  console.log(
    JSON.stringify(
      {
        label: rep.label,
        nodeVersion: rep.nodeVersion,
        v8Version: rep.v8Version,
        osPlatform: rep.machine.osPlatform,
        availableParallelism: rep.machine.availableParallelism,
        compilerSourceSha256: rep.compilerSourceSha256,
        coreWallP50Ms: rep.coreCompileProfile.unprofiledTimingAndGc35Runs.wallTimeMs.p50,
        wireWallP50Ms: rep.wireReadyCompileProfile.unprofiledTimingAndGc35Runs.wallTimeMs.p50,
        wireWallP95Ms: rep.wireReadyCompileProfile.unprofiledTimingAndGc35Runs.wallTimeMs.p95,
        wireReadyVsCoreDeltaSummary: rep.wireReadyVsCoreDeltaSummary,
        isolatedMicroTimingsMeanPerRunMs:
          rep.microSerializationAndAllocationBreakdown.isolatedMicroTimingsMeanPerRunMs,
        outputPath,
      },
      null,
      2,
    ),
  );
}
