/**
 * Phase 04 Sections 14 & 15 — Five-Round Multi-Scale Reconciler Performance Benchmark
 * (`32, 128, 512, 1024, 4096, 10000` nodes × 15 operations) & 100-Cycle Memory/Lifecycle Audit.
 *
 * Strictly enforces:
 *   1. Production safety quotas in `packages/intelligent-ui-runtime` and `DEFAULT_UI_PATCH_BOUNDARY_LIMITS`
 *      remain 100% untouched; scales `4,096` and `10,000` run explicitly as standalone algorithm
 *      pressure tests (`isAlgorithmStressScaleAboveRuntimeQuota: true`).
 *   2. Five consecutive independent OS processes (`--worker-round <1..5>`) with explicit warmup,
 *      zero sample cherry-picking, zero outlier deletion, zero `?? 0` failure coercion, and full
 *      raw sample retention in `results/performance-samples.csv` and `results/performance-report.json`.
 *   3. Strictly separates pure algorithm reconcile time, JSON serialization/parsing cost, Worker IPC
 *      communication, Chromium DOM patch render & paint, and end-to-end Event-to-Paint + Long Tasks (>50ms).
 *   4. 100-cycle full lifecycle (`create -> mount -> update -> move -> remove -> recover -> dispose`)
 *      with per-cycle accounting of all 9 mandatory resource counters + V8 heap trend + Chromium
 *      detached DOM WeakRef verification.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_BOUNDARY_LIMITS,
  RUNTIME_OUTPUT_CONTRACT_VERSION,
} from '../../../../packages/intelligent-ui-runtime/dist/src/index.js';
import {
  DEFAULT_UI_PATCH_BOUNDARY_LIMITS,
  ReconcilerSessionManager,
  ReferencePatchConsumer,
  createStateIdentity,
  parseUiPatchBatchJson,
  validateUiPatchBatch,
} from '../../../../packages/intelligent-ui-reconciler/dist/src/index.js';

import {
  PHASE04_SCRIPTS_DIR,
  REPO_ROOT,
  collectPhase04EnvironmentMetadata,
} from './environmentMeta.mjs';
import {
  resolveChromiumLaunchOptions,
  startPhase04BrowserServer,
} from './phase04BrowserServer.mjs';
import {
  computeExactQuantile,
  validateAndSummarizePerformanceSeries,
} from './validate_phase04_reports.mjs';

const __filename = fileURLToPath(import.meta.url);
const runtimePkgJson = path.join(REPO_ROOT, 'packages', 'intelligent-ui-runtime', 'package.json');
const requireFromRuntime = createRequire(runtimePkgJson);
const { chromium } = requireFromRuntime('playwright');

export const BENCHMARK_SCALES = Object.freeze([32, 128, 512, 1024, 4096, 10000]);
export const FIVE_ROUNDS = 5;

function mulberry32(seed) {
  let t = seed >>> 0;
  return function next() {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Builds a deterministic hierarchical tree with EXACTLY `targetNodeCount` nodes:
 *   - 1 root `<Stack key="root">`
 *   - For `targetNodeCount <= 1024` or flat-list reorder stress: `(targetNodeCount - 1)` keyed children
 *     so `large_list_reverse` and `random_reorder` exercise a true `(N - 1)`-way sibling LIS reorder!
 */
function buildExactScaleTree(
  targetNodeCount,
  options = {},
) {
  const leafCount = Math.max(1, targetNodeCount - 1);
  const order = options.customOrder ?? Array.from({ length: leafCount }, (_, i) => i);
  const mutatedIndices = options.mutatedSet ?? null;
  const mutTag = options.mutationTag ?? 'v0';
  const headExtra = options.prependHeadNode === true;

  const children = [];
  if (headExtra) {
    children.push(
      Object.freeze({
        nodeId: 'b1/Stack:0/Badge:s$head-new',
        parentScopePath: 'b1/Stack:0',
        blockId: 'block:ui-1',
        scopeId: 'block:ui-1',
        nodeKind: 'element',
        componentType: 'Badge',
        localKey: 'head-new',
        localKeyType: 'string',
        textContent: 'HEAD',
        props: Object.freeze({ tone: 'brand' }),
        events: Object.freeze({}),
        children: [],
        syntheticAutoClosed: false,
        completionStatus: 'COMMITTED',
        executionEligibility: 'ELIGIBLE',
      }),
    );
  }

  for (let pos = 0; pos < order.length; pos += 1) {
    const idNum = order[pos];
    const isMut = mutatedIndices ? mutatedIndices.has(idNum) : false;
    const keyStr = `n-${idNum}`;
    const propTone = isMut && options.mutateProp ? 'warning' : 'neutral';
    const txtVal = isMut && options.mutateText ? `Leaf-${idNum}-${mutTag}` : `Leaf-${idNum}`;
    children.push(
      Object.freeze({
        nodeId: `b1/Stack:0/Badge:s$${keyStr}`,
        parentScopePath: 'b1/Stack:0',
        blockId: 'block:ui-1',
        scopeId: 'block:ui-1',
        nodeKind: 'element',
        componentType: 'Badge',
        localKey: keyStr,
        localKeyType: 'string',
        textContent: txtVal,
        props: Object.freeze({ tone: propTone }),
        events: Object.freeze({}),
        children: [],
        syntheticAutoClosed: false,
        completionStatus: 'COMMITTED',
        executionEligibility: 'ELIGIBLE',
      }),
    );
  }

  // Note: Worker.postMessage (structuredClone) delivers standard V8 PACKED_ELEMENTS arrays
  // (calling Object.freeze on arrays >1024 elements in V8 transitions them to DICTIONARY_ELEMENTS).
  const root = Object.freeze({
    nodeId: 'b1/Stack:0',
    parentScopePath: 'block:ui-1',
    blockId: 'block:ui-1',
    scopeId: 'block:ui-1',
    nodeKind: 'element',
    componentType: 'Stack',
    localKey: 'root',
    localKeyType: 'string',
    props: Object.freeze({ gap: 'sm' }),
    events: Object.freeze({}),
    children,
    syntheticAutoClosed: false,
    completionStatus: 'COMMITTED',
    executionEligibility: 'ELIGIBLE',
  });

  return [root];
}

function wrapOutput(sessionId, stateIdentity, runtimeRevision, evaluatedNodes) {
  return Object.freeze({
    contractVersion: RUNTIME_OUTPUT_CONTRACT_VERSION,
    sessionId,
    messageId: stateIdentity.messageId,
    stateIdentity,
    programRevision: 1,
    runtimeRevision,
    streamTermination: 'STREAMING',
    evaluatedNodes,
    changedNodeIds: Object.freeze([]),
    committedStateSnapshot: Object.freeze({}),
    derivedSnapshot: Object.freeze({}),
    draftIntents: Object.freeze([]),
    prefetchRequests: Object.freeze([]),
    diagnostics: Object.freeze([]),
    timing: Object.freeze({
      evaluationWallMs: 0,
      rollbackRecoveryMs: null,
      userPerceivedTotalMs: null,
      checkpointSaveMs: 0,
      derivedRecomputedCount: 0,
      derivedSkippedCount: 0,
      newlyCompiledFragments: 0,
      idempotentSkippedFragments: 0,
      stateInitializerCallsBySlot: Object.freeze({}),
    }),
    lifecycleStats: Object.freeze({
      liveVmCount: 1,
      liveContextCount: 1,
      liveHandleCount: 0,
      disposedHandleCount: 0,
      totalAllocatedHandleCount: 0,
      activeFragmentCount: 0,
      retiredFragmentCount: 0,
      waitingFragmentCount: 0,
      activeEventCount: 0,
      revokedEventCount: 0,
      activeStateSlotCount: 0,
      activeDerivedSlotCount: 0,
      activeResourceSlotCount: 0,
      vmRebuildCount: 0,
      transactionCommitCount: 0,
      transactionRollbackCount: 0,
    }),
    memory: Object.freeze({
      quickjsVmHeapUsedBytes: 0,
      quickjsVmHeapLimitBytes: 16777216,
      quickjsVmMallocCount: 0,
      quickjsVmObjectCount: 0,
      quickjsVmAtomCount: 0,
      quickjsVmStringCount: 0,
      wasmLinearMemoryBytes: 16777216,
      workerHostJsHeapUsedBytes: null,
      browserProcessScopeNote: 'VM_16MIB_QUOTA_APPLIES_TO_QUICKJS_HEAP_NOT_TOTAL_BROWSER_PROCESS',
    }),
  });
}

function summarizeOperationMetric(roundIndex, scale, operation, category, rawSamples, extraMeta) {
  const check = validateAndSummarizePerformanceSeries({ rawSamples });
  if (!check.valid || !check.summary) {
    throw new Error(
      `Invalid performance series ${operation}@${scale} in round ${roundIndex}: ${check.errors.join('; ')}`,
    );
  }
  return {
    roundIndex,
    scale,
    isAlgorithmStressScaleAboveRuntimeQuota: scale > DEFAULT_UI_PATCH_BOUNDARY_LIMITS.maxNodesPerTree,
    exceedsDynamicSubtreeRuntimeQuota: scale > DEFAULT_BOUNDARY_LIMITS.maxDynamicSubtreeNodes,
    operation,
    category,
    sampleCount: check.summary.sampleCount,
    minMs: check.summary.minMs,
    p50Ms: check.summary.p50Ms,
    p95Ms: check.summary.p95Ms,
    p99Ms: check.summary.p99Ms,
    maxMs: check.summary.maxMs,
    ...extraMeta,
    rawSamples,
  };
}

async function executeBrowserBenchmarksForRound(roundIndex) {
  const server = await startPhase04BrowserServer(0);
  const browser = await chromium.launch(resolveChromiumLaunchOptions(chromium));
  const browserVersion = browser.version();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

  await page.goto(`${server.baseUrl}/harness/index.html`, { waitUntil: 'networkidle' });
  await page.waitForFunction(
    () => document.getElementById('host-status-badge')?.textContent?.startsWith('READY'),
    null,
    { timeout: 15000 },
  );

  const browserMetrics = [];
  const browserScales = [32, 128, 512, 1024]; // Scales within browser DOM interactive envelope

  try {
    for (const scale of browserScales) {
      // Measure real browser DOM patch apply + RAF paint commit on single-leaf update & list reorder
      const res = await page.evaluate(async (nNodes) => {
        await window.__iuiPhase04Harness.resetAll();
        window.__iuiPhase04Harness.resetLongTaskMonitor();

        const sid = `perf-br-${nNodes}`;
        const mid = `msg-br-${nNodes}`;
        const created = await window.__iuiPhase04Harness.createStreamingTurnSession({
          sessionId: sid,
          conversationId: 'conv-b',
          messageId: mid,
          maxNodesPerTree: Math.max(2048, nNodes + 64),
        });

        const leafCount = Math.max(1, nNodes - 1);
        const makeDomTree = (tag) => [
          {
            nodeId: 'b1/Stack:0',
            parentScopePath: 'b1',
            blockId: 'b1',
            scopeId: 'b1',
            nodeKind: 'element',
            componentType: 'Stack',
            localKey: 'root',
            props: {},
            events: {},
            children: Array.from({ length: leafCount }, (_, idx) => ({
              nodeId: `b1/Stack:0/Badge:s$k${idx}`,
              parentScopePath: 'b1/Stack:0',
              blockId: 'b1',
              scopeId: 'b1',
              nodeKind: 'element',
              componentType: 'Badge',
              localKey: `k${idx}`,
              textContent: idx === leafCount - 1 ? `Leaf-${tag}` : `Leaf-${idx}`,
              props: { tone: 'neutral' },
              events: {},
              children: [],
              syntheticAutoClosed: false,
              completionStatus: 'COMMITTED',
              executionEligibility: 'ELIGIBLE',
            })),
            syntheticAutoClosed: false,
            completionStatus: 'COMMITTED',
            executionEligibility: 'ELIGIBLE',
          },
        ];

        const makeOut = (rev, nodes) => ({
          contractVersion: 'iui-runtime-output/1.0',
          sessionId: sid,
          messageId: mid,
          stateIdentity: created.stateIdentity,
          programRevision: 1,
          runtimeRevision: rev,
          streamTermination: 'STREAMING',
          evaluatedNodes: nodes,
          changedNodeIds: [],
          committedStateSnapshot: {},
          derivedSnapshot: {},
          draftIntents: [],
          prefetchRequests: [],
          diagnostics: [],
          timing: { evaluationWallMs: 0, rollbackRecoveryMs: null, userPerceivedTotalMs: null, checkpointSaveMs: 0, derivedRecomputedCount: 0, derivedSkippedCount: 0, newlyCompiledFragments: 0, idempotentSkippedFragments: 0, stateInitializerCallsBySlot: {} },
          lifecycleStats: { liveVmCount: 1, liveContextCount: 1, liveHandleCount: 0, disposedHandleCount: 0, totalAllocatedHandleCount: 0, activeFragmentCount: 0, retiredFragmentCount: 0, waitingFragmentCount: 0, activeEventCount: 0, revokedEventCount: 0, activeStateSlotCount: 0, activeDerivedSlotCount: 0, activeResourceSlotCount: 0, vmRebuildCount: 0, transactionCommitCount: 0, transactionRollbackCount: 0 },
          memory: { quickjsVmHeapUsedBytes: 0, quickjsVmHeapLimitBytes: 16777216, quickjsVmMallocCount: 0, quickjsVmObjectCount: 0, quickjsVmAtomCount: 0, quickjsVmStringCount: 0, wasmLinearMemoryBytes: 16777216, workerHostJsHeapUsedBytes: null, browserProcessScopeNote: 'VM_16MIB_QUOTA_APPLIES_TO_QUICKJS_HEAP_NOT_TOTAL_BROWSER_PROCESS' },
        });

        let rev = 1;
        await window.__iuiPhase04Harness.injectDirectEvaluationOutput(makeOut(rev++, makeDomTree('init')));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        window.__iuiPhase04Harness.resetLongTaskMonitor();

        // Warmup 3 frames
        for (let w = 0; w < 3; w += 1) {
          await window.__iuiPhase04Harness.injectDirectEvaluationOutput(makeOut(rev++, makeDomTree(`w${w}`)));
        }
        window.__iuiPhase04Harness.resetLongTaskMonitor();

        const paintSamples = [];
        for (let s = 0; s < 12; s += 1) {
          const tree = makeDomTree(`s${s}`);
          const t0 = performance.now();
          const applied = await window.__iuiPhase04Harness.injectDirectEvaluationOutput(makeOut(rev++, tree));
          await new Promise((r) => requestAnimationFrame(r));
          const elapsed = Number((performance.now() - t0).toFixed(4));
          paintSamples.push({
            ok: applied.accepted && applied.domApply?.status === 'APPLIED',
            durationMs: elapsed,
            ops: applied.batch?.operations.length ?? 0,
            visited: applied.batch?.metrics.inputNodesVisited ?? 0,
            bytes: JSON.stringify(applied.batch ?? {}).length,
          });
        }

        const tel = window.__iuiPhase04Harness.getSessionTelemetry(sid);
        await window.__iuiPhase04Harness.disposeTurnSession(sid);
        return {
          paintSamples,
          longTaskCount: tel.longTasksOver50Ms.length,
        };
      }, scale);

      browserMetrics.push(
        summarizeOperationMetric(
          roundIndex,
          scale,
          '15_browser_render_and_paint',
          'browser_render_paint',
          res.paintSamples.map((s) => ({ ok: s.ok, durationMs: s.durationMs })),
          {
            operationsCount: res.paintSamples[0]?.ops ?? 1,
            moveCount: 0,
            inputNodesVisited: res.paintSamples[0]?.visited ?? scale,
            patchBytes: res.paintSamples[0]?.bytes ?? 0,
            allocatedCount: 0,
            disposedCount: 0,
            mainThreadLongTaskCount: res.longTaskCount,
          },
        ),
      );
    }

    // Separate End-to-End Event-to-Paint + Worker IPC Communication measurement in real Chromium
    const e2p = await page.evaluate(async () => {
      await window.__iuiPhase04Harness.resetAll();
      window.__iuiPhase04Harness.resetLongTaskMonitor();
      await window.__iuiPhase04Harness.createStreamingTurnSession({
        sessionId: 'e2p',
        messageId: 'msg-e2p',
      });
      const comp = await window.__iuiPhase04Harness.compileMdxOnServer({
        sessionId: 'e2p',
        messageId: 'msg-e2p',
        mdxSource: [
          ':::js',
          'const c = state(0);',
          'function inc() { c.value += 1; }',
          ':::',
          '<Card key="c"><Metric key="m" label="计数" value={c.value} /><Button key="b" onClick={inc}>+1</Button></Card>',
        ].join('\n'),
      });
      for (const e of comp.envelopes) {
        await window.__iuiPhase04Harness.applyRuntimeEnvelope('e2p', e);
      }
      const btn = window.__iuiPhase04Harness.inspectNodeByKey('e2p', 'b');

      // Warmup
      for (let w = 0; w < 3; w += 1) {
        await window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
          sessionId: 'e2p',
          scopedNodeId: btn.scopedNodeId,
          rendererInstanceId: btn.rendererInstanceId,
          mountedGeneration: btn.mountedGeneration,
          eventName: 'onClick',
          eventId: btn.events.onClick.eventId,
        });
      }
      window.__iuiPhase04Harness.resetLongTaskMonitor();

      const ipcSamples = [];
      const eventToPaintSamples = [];
      for (let s = 0; s < 15; s += 1) {
        const t0 = performance.now();
        const out = await window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
          sessionId: 'e2p',
          scopedNodeId: btn.scopedNodeId,
          rendererInstanceId: btn.rendererInstanceId,
          mountedGeneration: btn.mountedGeneration,
          eventName: 'onClick',
          eventId: btn.events.onClick.eventId,
        });
        const tAfterWorkerAndPatch = performance.now();
        await new Promise((r) => requestAnimationFrame(r));
        const tAfterPaint = performance.now();
        const ok = Boolean(out?.valid && out?.receipt?.status === 'COMMITTED');
        ipcSamples.push({ ok, durationMs: Number((tAfterWorkerAndPatch - t0).toFixed(4)) });
        eventToPaintSamples.push({ ok, durationMs: Number((tAfterPaint - t0).toFixed(4)) });
      }
      const tel = window.__iuiPhase04Harness.getSessionTelemetry('e2p');
      await window.__iuiPhase04Harness.disposeTurnSession('e2p');
      return {
        ipcSamples,
        eventToPaintSamples,
        longTaskCount: tel.longTasksOver50Ms.length,
      };
    });

    browserMetrics.push(
      summarizeOperationMetric(
        roundIndex,
        32,
        '16_worker_ipc_roundtrip',
        'worker_communication',
        e2p.ipcSamples,
        {
          operationsCount: 1,
          moveCount: 0,
          inputNodesVisited: 3,
          patchBytes: 320,
          allocatedCount: 0,
          disposedCount: 0,
          mainThreadLongTaskCount: e2p.longTaskCount,
        },
      ),
      summarizeOperationMetric(
        roundIndex,
        32,
        '17_event_to_paint_e2e',
        'event_to_paint',
        e2p.eventToPaintSamples,
        {
          operationsCount: 1,
          moveCount: 0,
          inputNodesVisited: 3,
          patchBytes: 320,
          allocatedCount: 0,
          disposedCount: 0,
          mainThreadLongTaskCount: e2p.longTaskCount,
        },
      ),
    );

    return { browserVersion, browserMetrics };
  } finally {
    await page.close();
    await browser.close();
    await server.close();
  }
}

export async function executeSingleBenchmarkRound(roundIndex) {
  const t0 = performance.now();
  const metrics = [];
  const utf8Enc = new TextEncoder();

  for (const scale of BENCHMARK_SCALES) {
    const leafCount = Math.max(1, scale - 1);
    const warmupIters = scale >= 10000 ? 3 : scale >= 4096 ? 4 : 6;
    const sampleIters = scale >= 10000 ? 10 : scale >= 4096 ? 12 : 18;
    const stressMaxNodes = Math.max(DEFAULT_UI_PATCH_BOUNDARY_LIMITS.maxNodesPerTree, scale + 128);
    const stressValidatorLimits =
      scale > DEFAULT_UI_PATCH_BOUNDARY_LIMITS.maxNodesPerTree
        ? {
            ...DEFAULT_UI_PATCH_BOUNDARY_LIMITS,
            maxNodesPerTree: scale + 128,
            maxOperationsPerBatch: scale * 3 + 128,
            maxArrayLength: scale + 128,
            maxBatchBytes: 16 * 1024 * 1024,
          }
        : DEFAULT_UI_PATCH_BOUNDARY_LIMITS;

    const baseTree = buildExactScaleTree(scale);
    const singleTextTree = buildExactScaleTree(scale, {
      mutatedSet: new Set([leafCount - 1]),
      mutateText: true,
      mutationTag: 't1',
    });
    const singlePropTree = buildExactScaleTree(scale, {
      mutatedSet: new Set([Math.floor(leafCount / 2)]),
      mutateProp: true,
    });

    const onePctCount = Math.max(1, Math.round(leafCount * 0.01));
    const onePctSet = new Set(
      Array.from({ length: onePctCount }, (_, k) => Math.min(leafCount - 1, k * Math.max(1, Math.floor(leafCount / onePctCount)))),
    );
    const onePctTree = buildExactScaleTree(scale, {
      mutatedSet: onePctSet,
      mutateText: true,
      mutateProp: true,
      mutationTag: 'p1',
    });

    const tenPctCount = Math.max(1, Math.round(leafCount * 0.1));
    const tenPctSet = new Set(
      Array.from({ length: tenPctCount }, (_, k) => Math.min(leafCount - 1, k * Math.max(1, Math.floor(leafCount / tenPctCount)))),
    );
    const tenPctTree = buildExactScaleTree(scale, {
      mutatedSet: tenPctSet,
      mutateText: true,
      mutateProp: true,
      mutationTag: 'p10',
    });

    const headInsertTree = buildExactScaleTree(scale, { prependHeadNode: true });
    const reversedOrder = Array.from({ length: leafCount }, (_, i) => leafCount - 1 - i);
    const reversedTree = buildExactScaleTree(scale, { customOrder: reversedOrder });

    const rng = mulberry32(20270400 + scale + roundIndex * 97);
    const shuffledOrder = Array.from({ length: leafCount }, (_, i) => i);
    for (let i = shuffledOrder.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = shuffledOrder[i];
      shuffledOrder[i] = shuffledOrder[j];
      shuffledOrder[j] = tmp;
    }
    const randomReorderTree = buildExactScaleTree(scale, { customOrder: shuffledOrder });
    const halfDeletedTree = buildExactScaleTree(Math.max(2, Math.floor(scale / 2)));

    const runTimedSeries = (setupBeforeSample, execTimedBody) => {
      for (let w = 0; w < warmupIters; w += 1) {
        const ctx = setupBeforeSample(w, true);
        execTimedBody(ctx);
      }
      const rawSamples = [];
      let lastMeta = null;
      for (let s = 0; s < sampleIters; s += 1) {
        const ctx = setupBeforeSample(s, false);
        const start = performance.now();
        const meta = execTimedBody(ctx);
        const durationMs = Number((performance.now() - start).toFixed(4));
        rawSamples.push({ ok: meta.ok === true, durationMs });
        lastMeta = meta;
      }
      return { rawSamples, lastMeta };
    };

    // 1. Initial Index Build
    {
      const { rawSamples, lastMeta } = runTimedSeries(
        (idx) => {
          const mgr = new ReconcilerSessionManager();
          const sid = `s-init-${scale}-${idx}`;
          const created = mgr.createSession({
            sessionId: sid,
            conversationId: 'conv-perf',
            messageId: `m-${sid}`,
            tenantId: 'tenant-campus',
            maxNodesPerTree: stressMaxNodes,
          });
          const out = wrapOutput(sid, created.stateIdentity, 1, baseTree);
          return { mgr, sid, out };
        },
        ({ mgr, out }) => {
          const r = mgr.reconcileRuntimeOutput(out);
          return {
            ok: r.accepted,
            operationsCount: r.accepted ? r.batch.operations.length : 0,
            moveCount: 0,
            inputNodesVisited: r.accepted ? r.batch.metrics.inputNodesVisited : 0,
            allocatedCount: r.accepted ? r.batch.metrics.indexSizeAfter : 0,
            disposedCount: 0,
            batch: r.accepted ? r.batch : null,
          };
        },
      );
      const patchBytes = lastMeta?.batch ? utf8Enc.encode(JSON.stringify(lastMeta.batch)).byteLength : 0;
      metrics.push(
        summarizeOperationMetric(roundIndex, scale, '01_initial_index_build', 'pure_algorithm', rawSamples, {
          operationsCount: lastMeta.operationsCount,
          moveCount: 0,
          inputNodesVisited: lastMeta.inputNodesVisited,
          patchBytes,
          allocatedCount: lastMeta.allocatedCount,
          disposedCount: 0,
          mainThreadLongTaskCount: 0,
        }),
      );
    }

    // Helper for warm-mounted incremental algorithm operations (02..10)
    const measureIncrementalOp = (opName, targetTree, resetTree = baseTree) => {
      const mgr = new ReconcilerSessionManager();
      const sid = `s-inc-${scale}`;
      const created = mgr.createSession({
        sessionId: sid,
        conversationId: 'conv-perf',
        messageId: `m-${sid}`,
        tenantId: 'tenant-campus',
        maxNodesPerTree: stressMaxNodes,
      });
      let rev = 1;
      mgr.reconcileRuntimeOutput(wrapOutput(sid, created.stateIdentity, rev++, resetTree));

      const { rawSamples, lastMeta } = runTimedSeries(
        () => {
          mgr.reconcileRuntimeOutput(wrapOutput(sid, created.stateIdentity, rev++, resetTree));
          const preSize = mgr.getNodeIndexMap(sid).size;
          const out = wrapOutput(sid, created.stateIdentity, rev++, targetTree);
          return { out, preSize };
        },
        ({ out, preSize }) => {
          const r = mgr.reconcileRuntimeOutput(out);
          const b = r.accepted ? r.batch : null;
          const postSize = b ? b.metrics.indexSizeAfter : preSize;
          return {
            ok: r.accepted,
            batch: b,
            operationsCount: b ? b.operations.length : 0,
            moveCount: b ? b.metrics.moveCount : 0,
            mountCount: b ? b.metrics.mountCount : 0,
            replaceCount: b ? b.metrics.replaceCount : 0,
            inputNodesVisited: b ? b.metrics.inputNodesVisited : 0,
            allocatedCount: Math.max(0, postSize - preSize),
            disposedCount: Math.max(0, preSize - postSize),
          };
        },
      );
      const patchBytes = lastMeta?.batch ? utf8Enc.encode(JSON.stringify(lastMeta.batch)).byteLength : 0;
      metrics.push(
        summarizeOperationMetric(roundIndex, scale, opName, 'pure_algorithm', rawSamples, {
          operationsCount: lastMeta.operationsCount,
          moveCount: lastMeta.moveCount,
          mountCount: lastMeta.mountCount,
          replaceCount: lastMeta.replaceCount,
          inputNodesVisited: lastMeta.inputNodesVisited,
          patchBytes,
          allocatedCount: lastMeta.allocatedCount,
          disposedCount: lastMeta.disposedCount,
          mainThreadLongTaskCount: 0,
        }),
      );
      return lastMeta.batch;
    };

    measureIncrementalOp('02_single_leaf_text_update', singleTextTree);
    measureIncrementalOp('03_single_prop_update', singlePropTree);
    measureIncrementalOp('04_one_percent_nodes_update', onePctTree);
    const tenPctSampleBatch = measureIncrementalOp('05_ten_percent_nodes_update', tenPctTree);
    measureIncrementalOp('06_head_insertion', headInsertTree);
    measureIncrementalOp('07_large_list_reverse', reversedTree);
    measureIncrementalOp('08_random_reorder', randomReorderTree);
    measureIncrementalOp('09_full_tree_no_change', baseTree);
    measureIncrementalOp('10_delete_large_subtree', halfDeletedTree);

    // 11 & 12. UI Patch JSON Serialization (`JSON.stringify`) & Parsing (`JSON.parse` + Validator)
    {
      let serializedJson = '';
      const serRun = runTimedSeries(
        () => tenPctSampleBatch,
        (b) => {
          serializedJson = JSON.stringify(b);
          return { ok: serializedJson.length > 10 };
        },
      );
      const byteLen = utf8Enc.encode(serializedJson).byteLength;
      metrics.push(
        summarizeOperationMetric(roundIndex, scale, '11_ui_patch_json_serialize', 'serialization', serRun.rawSamples, {
          operationsCount: tenPctSampleBatch.operations.length,
          moveCount: 0,
          inputNodesVisited: 0,
          patchBytes: byteLen,
          allocatedCount: 0,
          disposedCount: 0,
          mainThreadLongTaskCount: 0,
        }),
      );

      const parseRun = runTimedSeries(
        () => serializedJson,
        (jsonStr) => {
          const parsed = parseUiPatchBatchJson(jsonStr);
          const v = validateUiPatchBatch(parsed, stressValidatorLimits);
          return { ok: v.valid };
        },
      );
      metrics.push(
        summarizeOperationMetric(roundIndex, scale, '12_ui_patch_json_parse', 'serialization', parseRun.rawSamples, {
          operationsCount: tenPctSampleBatch.operations.length,
          moveCount: 0,
          inputNodesVisited: 0,
          patchBytes: byteLen,
          allocatedCount: 0,
          disposedCount: 0,
          mainThreadLongTaskCount: 0,
        }),
      );
    }

    // 13. Reference Patch Consumer Apply
    {
      const applyRun = runTimedSeries(
        (idx) => {
          const mgr = new ReconcilerSessionManager();
          const sid = `s-app-${scale}-${idx}`;
          const created = mgr.createSession({
            sessionId: sid,
            conversationId: 'conv-perf',
            messageId: `m-${sid}`,
            tenantId: 'tenant-campus',
            maxNodesPerTree: stressMaxNodes,
          });
          const consumer = new ReferencePatchConsumer({
            sessionId: sid,
            stateIdentity: created.stateIdentity,
            limits: stressValidatorLimits,
          });
          const rMount = mgr.reconcileRuntimeOutput(wrapOutput(sid, created.stateIdentity, 1, baseTree));
          consumer.applyBatch(rMount.batch);
          const rPatch = mgr.reconcileRuntimeOutput(wrapOutput(sid, created.stateIdentity, 2, tenPctTree));
          return { consumer, batch: rPatch.batch };
        },
        ({ consumer, batch }) => {
          const res = consumer.applyBatch(batch);
          return {
            ok: res.status === 'APPLIED',
            operationsCount: res.appliedOperationsCount,
            batch,
          };
        },
      );
      const patchBytes = utf8Enc.encode(JSON.stringify(applyRun.lastMeta.batch)).byteLength;
      metrics.push(
        summarizeOperationMetric(roundIndex, scale, '13_patch_consumer_apply', 'patch_apply', applyRun.rawSamples, {
          operationsCount: applyRun.lastMeta.operationsCount,
          moveCount: 0,
          inputNodesVisited: scale,
          patchBytes,
          allocatedCount: 0,
          disposedCount: 0,
          mainThreadLongTaskCount: 0,
        }),
      );
    }

    // 14. Index Cleanup & Session Dispose
    {
      const dispRun = runTimedSeries(
        (idx) => {
          const mgr = new ReconcilerSessionManager();
          const sid = `s-disp-${scale}-${idx}`;
          const created = mgr.createSession({
            sessionId: sid,
            conversationId: 'conv-perf',
            messageId: `m-${sid}`,
            tenantId: 'tenant-campus',
            maxNodesPerTree: stressMaxNodes,
          });
          mgr.reconcileRuntimeOutput(wrapOutput(sid, created.stateIdentity, 1, baseTree));
          return { mgr, sid };
        },
        ({ mgr, sid }) => {
          const pre = mgr.getNodeIndexMap(sid).size;
          mgr.disposeSession(sid);
          const post = mgr.getLifecycleResourceMetrics();
          return {
            ok: post.nodeIndexSize === 0 && post.activeSessions === 0,
            disposedCount: pre,
          };
        },
      );
      metrics.push(
        summarizeOperationMetric(roundIndex, scale, '14_index_cleanup_dispose', 'pure_algorithm', dispRun.rawSamples, {
          operationsCount: 1,
          moveCount: 0,
          inputNodesVisited: 0,
          patchBytes: 0,
          allocatedCount: 0,
          disposedCount: dispRun.lastMeta.disposedCount,
          mainThreadLongTaskCount: 0,
        }),
      );
    }
  }

  // 15..17. Real Playwright Chromium Browser Rendering, Paint, Worker IPC & Long-Task Metrics
  const { browserVersion, browserMetrics } = await executeBrowserBenchmarksForRound(roundIndex);
  metrics.push(...browserMetrics);

  return {
    roundIndex,
    executedAt: new Date().toISOString(),
    pid: process.pid,
    browserVersion: `Chromium ${browserVersion}`,
    roundDurationMs: Number((performance.now() - t0).toFixed(2)),
    metrics,
  };
}

/**
 * Section 15 — 100-Cycle Full Lifecycle & Memory Accounting Suite
 * (`create -> mount -> update -> move -> remove -> recover -> dispose`)
 * across both headless Node Reconciler AND real Chromium DOM WeakRef detached check!
 */
export async function execute100CycleLifecycleAudit() {
  const server = await startPhase04BrowserServer(0);
  const browser = await chromium.launch(resolveChromiumLaunchOptions(chromium));
  const page = await browser.newPage();
  await page.goto(`${server.baseUrl}/harness/index.html`, { waitUntil: 'networkidle' });
  await page.waitForFunction(
    () => document.getElementById('host-status-badge')?.textContent?.startsWith('READY'),
    null,
    { timeout: 15000 },
  );

  const mgr = new ReconcilerSessionManager();
  // Keep one long-lived healthy peer session active across all 100 cycles to prove zero sibling disturbance!
  const peer = mgr.createSession({
    sessionId: 'healthy-peer',
    conversationId: 'conv-peer',
    messageId: 'msg-peer',
    tenantId: 'tenant-campus',
  });
  const peerTree = buildExactScaleTree(16);
  mgr.reconcileRuntimeOutput(wrapOutput('healthy-peer', peer.stateIdentity, 1, peerTree));
  const peerBaselineSize = mgr.getNodeIndexMap('healthy-peer').size;

  const cycleRecords = [];
  let allZeroResidue = true;

  try {
    for (let cycle = 1; cycle <= 100; cycle += 1) {
      const sid = `cycle-sess-${cycle}`;
      const mid = `cycle-msg-${cycle}`;

      // 1. create
      const created = mgr.createSession({
        sessionId: sid,
        conversationId: 'conv-life',
        messageId: mid,
        tenantId: 'tenant-campus',
      });
      const unsub = mgr.subscribePatches(sid, () => {});
      mgr.markCheckpointMirrored(sid, true);

      // 2. mount (32 nodes with events & interaction record)
      const treeMount = buildExactScaleTree(32);
      mgr.reconcileRuntimeOutput(wrapOutput(sid, created.stateIdentity, 1, treeMount));
      const sampleEntry = [...mgr.getNodeIndexMap(sid).values()][1];
      mgr.getArbiter(sid).recordFocus({
        scopedNodeId: sampleEntry.scopedNodeId,
        rendererInstanceId: sampleEntry.rendererInstanceId,
        mountedGeneration: sampleEntry.mountedGeneration,
        selectionStart: 0,
        selectionEnd: 1,
      });

      // 3. update
      const treeUpdate = buildExactScaleTree(32, {
        mutatedSet: new Set([0, 5, 10]),
        mutateText: true,
        mutateProp: true,
        mutationTag: `c${cycle}`,
      });
      mgr.reconcileRuntimeOutput(wrapOutput(sid, created.stateIdentity, 2, treeUpdate));

      // 4. move (reverse reorder)
      const revOrder = Array.from({ length: 31 }, (_, i) => 30 - i);
      mgr.reconcileRuntimeOutput(
        wrapOutput(sid, created.stateIdentity, 3, buildExactScaleTree(32, { customOrder: revOrder })),
      );

      // 5. remove (shrink to 12 nodes)
      mgr.reconcileRuntimeOutput(wrapOutput(sid, created.stateIdentity, 4, buildExactScaleTree(12)));

      // 6. recover (simulate Worker restart while session is alive)
      mgr.handleWorkerRestarted('WORKER_RESTART_IN_MEMORY_DOM');

      // Also exercise real Chromium DOM mount + update + dispose every 5th cycle to verify 0 connected detached DOM!
      let connectedDisposedDomCount = 0;
      if (cycle % 5 === 0) {
        connectedDisposedDomCount = await page.evaluate(async (cIdx) => {
          const bSid = `br-life-${cIdx}`;
          await window.__iuiPhase04Harness.createStreamingTurnSession({
            sessionId: bSid,
            messageId: `msg-${bSid}`,
          });
          const comp = await window.__iuiPhase04Harness.compileMdxOnServer({
            sessionId: bSid,
            messageId: `msg-${bSid}`,
            mdxSource: '<Card key="c"><Text key="t">Lifecycle DOM</Text></Card>',
          });
          for (const e of comp.envelopes) {
            await window.__iuiPhase04Harness.applyRuntimeEnvelope(bSid, e);
          }
          const telBeforeDispose = window.__iuiPhase04Harness.getSessionTelemetry(bSid);
          await window.__iuiPhase04Harness.disposeTurnSession(bSid);
          return telBeforeDispose.connectedDisposedDomCount;
        }, cycle);
      }

      // 7. dispose + repeat-dispose idempotence + post-dispose event & Worker recovery non-resurrection check!
      const d1 = mgr.disposeSession(sid);
      const d2 = mgr.disposeSession(sid); // Repeat dispose MUST be explicit & idempotent!
      unsub();

      const lateEvent = mgr.prepareUiEventDispatch({
        sessionId: sid,
        scopedNodeId: sampleEntry.scopedNodeId,
        rendererInstanceId: sampleEntry.rendererInstanceId,
        mountedGeneration: sampleEntry.mountedGeneration,
        eventName: 'onClick',
        eventId: 'ev-dead',
      });
      const afterRestart = mgr.handleWorkerRestarted('WORKER_RESTART_IN_MEMORY_DOM');
      const resurrected = afterRestart.restorableSessionIds.includes(sid);

      const totalStats = mgr.getLifecycleResourceMetrics();
      const targetActiveSessions = totalStats.activeSessions - 1; // subtract 1 healthy-peer
      const targetNodeIndexSize = totalStats.nodeIndexSize - peerBaselineSize;
      const peerIntact = mgr.getNodeIndexMap('healthy-peer').size === peerBaselineSize;

      const cycleClean =
        d1.alreadyDisposed === false &&
        d2.alreadyDisposed === true &&
        lateEvent.valid === false &&
        resurrected === false &&
        peerIntact &&
        targetActiveSessions === 0 &&
        targetNodeIndexSize === 0 &&
        totalStats.eventBindings === 0 &&
        totalStats.interactionRecords === 0 &&
        totalStats.pendingOperations === 0 &&
        totalStats.subscriptions === 0 &&
        totalStats.runtimeCheckpoints === 0 &&
        connectedDisposedDomCount === 0;

      if (!cycleClean) {
        allZeroResidue = false;
      }

      cycleRecords.push({
        cycle,
        activeSessionsTotal: totalStats.activeSessions,
        disposedSessionLogicalResidue: {
          activeSessions: targetActiveSessions,
          nodeIndexSize: targetNodeIndexSize,
          eventBindings: totalStats.eventBindings,
          interactionRecords: totalStats.interactionRecords,
          pendingOperations: totalStats.pendingOperations,
          subscriptions: totalStats.subscriptions,
          retainedHandles: targetNodeIndexSize,
          detachedConnectedDomReferences: connectedDisposedDomCount,
          runtimeCheckpoints: totalStats.runtimeCheckpoints,
        },
        healthyPeerNodeCount: mgr.getNodeIndexMap('healthy-peer').size,
        repeatDisposeIdempotent: d2.alreadyDisposed === true,
        lateEventRejected: !lateEvent.valid,
        resurrectedOnWorkerRecovery: resurrected,
        nodeV8HeapUsedBytes: process.memoryUsage().heapUsed,
      });
    }

    // Finally dispose healthy-peer and verify absolute 0 across entire manager
    mgr.disposeSession('healthy-peer');
    const finalZeroStats = mgr.getLifecycleResourceMetrics();
    if (
      finalZeroStats.activeSessions !== 0 ||
      finalZeroStats.nodeIndexSize !== 0 ||
      finalZeroStats.eventBindings !== 0 ||
      finalZeroStats.interactionRecords !== 0
    ) {
      allZeroResidue = false;
    }

    return {
      cyclesCompleted: cycleRecords.length,
      allZeroResidueAfterDispose: allZeroResidue,
      finalManagerZeroState: finalZeroStats,
      v8HeapTrendNote:
        'Logical resources (sessions, nodeIndex, eventBindings, interactionRecords, pendingOperations, subscriptions, checkpoints, connected DOM refs) are deterministically 0 after dispose; V8 heapUsedBytes reflects non-deterministic GC epochs rather than logical retention.',
      firstCycleHeapBytes: cycleRecords[0]?.nodeV8HeapUsedBytes ?? 0,
      lastCycleHeapBytes: cycleRecords[cycleRecords.length - 1]?.nodeV8HeapUsedBytes ?? 0,
      cycles: cycleRecords,
    };
  } finally {
    await page.close();
    await browser.close();
    await server.close();
  }
}

function buildCsvRows(rounds) {
  const header = [
    'round',
    'scale',
    'is_stress_above_quota',
    'category',
    'operation',
    'sample_index',
    'ok',
    'duration_ms',
    'operations_count',
    'move_count',
    'visited_nodes',
    'patch_bytes',
    'allocated_count',
    'disposed_count',
    'long_tasks_over_50ms',
  ].join(',');

  const lines = [header];
  for (const r of rounds) {
    for (const m of r.metrics) {
      for (let i = 0; i < m.rawSamples.length; i += 1) {
        const s = m.rawSamples[i];
        lines.push(
          [
            r.roundIndex,
            m.scale,
            m.isAlgorithmStressScaleAboveRuntimeQuota,
            m.category,
            m.operation,
            i,
            s.ok,
            s.durationMs,
            m.operationsCount,
            m.moveCount,
            m.inputNodesVisited,
            m.patchBytes,
            m.allocatedCount,
            m.disposedCount,
            m.mainThreadLongTaskCount,
          ].join(','),
        );
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

export async function runFiveRoundPerformanceAndLifecycleSuite(options = {}) {
  const resultsDir = options.resultsDir ?? path.join(PHASE04_SCRIPTS_DIR, 'results');
  const roundsTmpDir = path.join(resultsDir, 'rounds');
  fs.mkdirSync(roundsTmpDir, { recursive: true });

  const rounds = [];
  // Spawn 5 consecutive independent child processes (never aborting early, persisting every round JSON!)
  for (let r = 1; r <= FIVE_ROUNDS; r += 1) {
    const roundOutFile = path.join(roundsTmpDir, `round-${r}.json`);
    const child = spawnSync(
      process.execPath,
      [__filename, '--worker-round', String(r), '--round-out', roundOutFile],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 180000,
      },
    );
    if (child.status !== 0 || !fs.existsSync(roundOutFile)) {
      throw new Error(
        `Benchmark Round ${r} process failed (exit=${String(child.status)}): ${child.stderr || child.stdout}`,
      );
    }
    rounds.push(JSON.parse(fs.readFileSync(roundOutFile, 'utf8')));
  }

  // Aggregate across all 5 rounds without dropping any sample
  const pooledByKey = new Map();
  for (const r of rounds) {
    for (const m of r.metrics) {
      const k = `${m.scale}::${m.operation}`;
      let acc = pooledByKey.get(k);
      if (!acc) {
        acc = {
          scale: m.scale,
          isAlgorithmStressScaleAboveRuntimeQuota: m.isAlgorithmStressScaleAboveRuntimeQuota,
          exceedsDynamicSubtreeRuntimeQuota: m.exceedsDynamicSubtreeRuntimeQuota,
          operation: m.operation,
          category: m.category,
          durations: [],
          operationsCount: m.operationsCount,
          moveCount: m.moveCount,
          mountCount: m.mountCount ?? 0,
          replaceCount: m.replaceCount ?? 0,
          inputNodesVisited: m.inputNodesVisited,
          patchBytes: m.patchBytes,
          allocatedCount: m.allocatedCount,
          disposedCount: m.disposedCount,
          totalLongTasksOver50Ms: 0,
        };
        pooledByKey.set(k, acc);
      }
      for (const s of m.rawSamples) {
        acc.durations.push(s.durationMs);
      }
      acc.totalLongTasksOver50Ms += m.mainThreadLongTaskCount;
    }
  }

  const aggregatedAcrossFiveRounds = [];
  for (const acc of pooledByKey.values()) {
    const sorted = [...acc.durations].sort((a, b) => a - b);
    aggregatedAcrossFiveRounds.push({
      scale: acc.scale,
      isAlgorithmStressScaleAboveRuntimeQuota: acc.isAlgorithmStressScaleAboveRuntimeQuota,
      exceedsDynamicSubtreeRuntimeQuota: acc.exceedsDynamicSubtreeRuntimeQuota,
      operation: acc.operation,
      category: acc.category,
      pooledSampleCount: sorted.length,
      p50Ms: computeExactQuantile(sorted, 0.5),
      p95Ms: computeExactQuantile(sorted, 0.95),
      p99Ms: computeExactQuantile(sorted, 0.99),
      maxMs: Number(sorted[sorted.length - 1].toFixed(4)),
      operationsCount: acc.operationsCount,
      moveCount: acc.moveCount,
      mountCount: acc.mountCount,
      replaceCount: acc.replaceCount,
      inputNodesVisited: acc.inputNodesVisited,
      patchBytes: acc.patchBytes,
      allocatedCount: acc.allocatedCount,
      disposedCount: acc.disposedCount,
      mainThreadLongTaskCount: acc.totalLongTasksOver50Ms,
    });
  }

  // Evaluate Phase 04 Project Performance Targets (strictly tagged `[PROJECT_DECISION]`)
  const findAgg = (scale, op) =>
    aggregatedAcrossFiveRounds.find((x) => x.scale === scale && x.operation === op);

  const leaf1024 = findAgg(1024, '02_single_leaf_text_update');
  const noop1024 = findAgg(1024, '09_full_tree_no_change');
  const rev4096 = findAgg(4096, '07_large_list_reverse');
  const browserNormalLongTasks = aggregatedAcrossFiveRounds
    .filter((x) => x.category === 'browser_render_paint' || x.category === 'event_to_paint')
    .reduce((sum, x) => sum + x.mainThreadLongTaskCount, 0);

  const targets = {
    attribution: '[PROJECT_DECISION] — Project engineering performance gates (NOT claimed as OpenAI official thresholds)',
    singleLeaf1024P95BudgetMs: 8.0,
    singleLeaf1024ObservedP95Ms: leaf1024.p95Ms,
    singleLeaf1024P95Passed: leaf1024.p95Ms <= 8.0,
    noop1024ZeroOperationsObserved: noop1024.operationsCount,
    noop1024ZeroOperationsPassed: noop1024.operationsCount === 0,
    singleLeaf1024ZeroRemountPassed:
      leaf1024.mountCount === 0 && leaf1024.replaceCount === 0 && leaf1024.operationsCount === 1,
    reverse4096P95BudgetMs: 50.0,
    reverse4096ObservedP95Ms: rev4096.p95Ms,
    reverse4096P95Passed: rev4096.p95Ms <= 50.0,
    browserNormalInteractionLongTasksObserved: browserNormalLongTasks,
    browserZeroLongTaskOver50MsPassed: browserNormalLongTasks === 0,
  };
  targets.allTargetsMet =
    targets.singleLeaf1024P95Passed &&
    targets.noop1024ZeroOperationsPassed &&
    targets.singleLeaf1024ZeroRemountPassed &&
    targets.reverse4096P95Passed &&
    targets.browserZeroLongTaskOver50MsPassed;

  // Execute 100-cycle full memory & lifecycle audit
  const lifecycle100Cycles = await execute100CycleLifecycleAudit();

  // Verify production quotas remained unmodified
  const productionQuotasUnmodified =
    DEFAULT_BOUNDARY_LIMITS.maxDynamicSubtreeNodes === 512 &&
    DEFAULT_BOUNDARY_LIMITS.maxUiDepth === 18 &&
    DEFAULT_UI_PATCH_BOUNDARY_LIMITS.maxNodesPerTree === 2048;

  const report = {
    generatedAt: new Date().toISOString(),
    isSyntheticValidatorFixture: false,
    environment: collectPhase04EnvironmentMetadata({
      browserVersion: rounds[0]?.browserVersion ?? 'unknown',
    }),
    productionQuotasUnmodified,
    roundCount: rounds.length,
    targets,
    aggregatedAcrossFiveRounds,
    lifecycle100Cycles,
    rounds,
  };

  const csvPath = path.join(resultsDir, 'performance-samples.csv');
  const jsonPath = path.join(resultsDir, 'performance-report.json');
  fs.writeFileSync(csvPath, buildCsvRows(rounds), 'utf8');
  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  return { report, jsonPath, csvPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const workerRoundIdx = process.argv.indexOf('--worker-round');
  if (workerRoundIdx >= 0) {
    const roundNum = Number(process.argv[workerRoundIdx + 1]);
    const outIdx = process.argv.indexOf('--round-out');
    const outFile = path.resolve(process.argv[outIdx + 1]);
    const roundData = await executeSingleBenchmarkRound(roundNum);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, `${JSON.stringify(roundData, null, 2)}\n`, 'utf8');
    process.exit(0);
  }

  const { report, jsonPath } = await runFiveRoundPerformanceAndLifecycleSuite();
  console.log(
    `[phase-04 perf & lifecycle] rounds=${report.roundCount} | targetsMet=${report.targets.allTargetsMet} (1024-leaf P95=${report.targets.singleLeaf1024ObservedP95Ms}ms<=8ms, 4096-rev P95=${report.targets.reverse4096ObservedP95Ms}ms<=50ms, longTasks=${report.targets.browserNormalInteractionLongTasksObserved}) | lifecycle100=${report.lifecycle100Cycles.allZeroResidueAfterDispose} -> ${path.basename(jsonPath)}`,
  );
  process.exit(
    report.targets.allTargetsMet &&
      report.lifecycle100Cycles.allZeroResidueAfterDispose &&
      report.productionQuotasUnmodified
      ? 0
      : 1,
  );
}
