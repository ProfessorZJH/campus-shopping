/**
 * Phase 04 reproducible reconciler & incremental patch benchmark.
 *
 * Fairly compares:
 * - Phase 03 baseline: full snapshot tree delivery + full validation/clone
 * - Phase 04 incremental: `diffTrees` + copy-on-write `applyPatches` + tree-less `RenderPatchEnvelope`
 *
 * Tests 100, 500, and 1000 node trees (honestly noting formal sandbox cap `maxNodes=512`).
 * Writes `var/verify/genui-rebuild-phase04/reconciler-benchmarks.json`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  applyPatches,
  buildPatchEnvelope,
  computeTreeHash,
  createStateIdentity,
  diffTrees,
  PROTOCOL_LIMITS,
  PROTOCOL_VERSION_TAG,
  treesSemanticallyEqual,
  validateRenderTree,
  type RenderInstruction,
  type VNode,
} from '../protocol/index.ts';

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(3));
}

function byteLen(obj: unknown): number {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

function buildItemTree(totalTargetNodes: number, variant: 'base' | 'update1' | 'reorder' | 'churn' | 'bulk10'): VNode {
  const count = Math.max(1, totalTargetNodes - 1);
  const items: VNode[] = [];
  for (let i = 0; i < count; i++) {
    let val = String((i % 10) + 1);
    if (variant === 'update1' && i === Math.floor(count * 0.37)) val = '99';
    if (variant === 'bulk10' && i % 10 === 0) val = String(((i % 10) + 1) * 5);
    items.push({
      id: `item-${i}`,
      component: 'Metric',
      props: { label: `Campus SKU #${i}`, value: val, hint: `Zone ${i % 5}` },
    });
  }
  if (variant === 'reorder') {
    items.reverse();
  }
  if (variant === 'churn') {
    const removeCount = Math.min(5, items.length);
    items.splice(0, removeCount);
    for (let k = 0; k < removeCount; k++) {
      items.push({
        id: `item-new-${k}`,
        component: 'Metric',
        props: { label: `New SKU #${k}`, value: '1', hint: 'Fresh' },
      });
    }
  }
  return { id: 'root', component: 'Stack', props: { gap: 6 }, children: items };
}

function measureScenario(nodeCount: number, scenario: 'update1' | 'reorder' | 'churn' | 'bulk10', iterations: number) {
  const id = createStateIdentity({ conversationId: 'bench-p04', messageId: `m-${nodeCount}-${scenario}` });
  const prev = buildItemTree(nodeCount, 'base');
  const next = buildItemTree(nodeCount, scenario);
  const sandboxAllowed = validateRenderTree(prev).ok;
  const prevHash = computeTreeHash(prev);
  const nextHash = computeTreeHash(next);

  const diffMs: number[] = [];
  const applyMs: number[] = [];
  const fullSnapshotCloneMs: number[] = [];
  let samplePatchesLen = 0;
  let sampleSnapshotBytes = 0;
  let samplePatchBytes = 0;
  let untouchedRefs = 0;
  let totalChildren = (next.children ?? []).length;

  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    const { patches, stats } = diffTrees(prev, next);
    diffMs.push(performance.now() - t0);

    const t1 = performance.now();
    const applied = applyPatches(prev, patches, { skipSizeLimits: !sandboxAllowed, validateTree: sandboxAllowed });
    applyMs.push(performance.now() - t1);
    if (!applied.ok) throw new Error(`Patch failed at ${nodeCount}/${scenario}: ${applied.reason}`);
    if (i === 0) {
      if (!treesSemanticallyEqual(applied.tree, next)) {
        throw new Error(`Equivalence failed at ${nodeCount}/${scenario}`);
      }
      samplePatchesLen = patches.length;
      if (applied.tree.children && prev.children && scenario === 'update1') {
        untouchedRefs = applied.tree.children.filter((c, idx) => c === prev.children![idx]).length;
      }
      const fakeInst: RenderInstruction = {
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity: id,
        programVersion: 1,
        renderSequence: 2,
        baseRenderSequence: 1,
        patchMode: 'patch',
        baseTreeHash: prevHash,
        treeHash: nextHash,
        tree: next,
        activeEventIds: [],
        patches,
        reconcileStats: stats,
        executionMs: 0,
        stateKeys: [],
        warnings: [],
      };
      sampleSnapshotBytes = byteLen(buildPatchEnvelope(fakeInst, { forceSnapshot: true }));
      samplePatchBytes = byteLen(buildPatchEnvelope(fakeInst, { forceSnapshot: false }));
    }

    // Fair baseline: full tree JSON clone (and validate when within sandbox limit)
    const t2 = performance.now();
    const cloned = JSON.parse(JSON.stringify(next)) as VNode;
    if (sandboxAllowed) validateRenderTree(cloned);
    fullSnapshotCloneMs.push(performance.now() - t2);
  }

  return {
    nodeCount,
    scenario,
    sandboxAllowed,
    sandboxLimitNote: sandboxAllowed
      ? `within PROTOCOL_LIMITS.maxNodes (${PROTOCOL_LIMITS.maxNodes})`
      : `exceeds PROTOCOL_LIMITS.maxNodes (${PROTOCOL_LIMITS.maxNodes}); measured pure reconciler only`,
    patchOpsCount: samplePatchesLen,
    wireBytes: {
      snapshotBytes: sampleSnapshotBytes,
      patchBytes: samplePatchBytes,
      reductionPct: Number((((sampleSnapshotBytes - samplePatchBytes) / Math.max(1, sampleSnapshotBytes)) * 100).toFixed(1)),
    },
    structuralSharing:
      scenario === 'update1'
        ? { untouchedSiblingRefs: untouchedRefs, totalSiblings: totalChildren }
        : undefined,
    diffMs: { p50: percentile(diffMs, 50), p95: percentile(diffMs, 95), p99: percentile(diffMs, 99) },
    applyPatchMs: { p50: percentile(applyMs, 50), p95: percentile(applyMs, 95), p99: percentile(applyMs, 99) },
    fullSnapshotBaselineMs: {
      p50: percentile(fullSnapshotCloneMs, 50),
      p95: percentile(fullSnapshotCloneMs, 95),
      p99: percentile(fullSnapshotCloneMs, 99),
    },
  };
}

const memStart = process.memoryUsage();
const results = [];
for (const scale of [100, 500, 1000]) {
  for (const scenario of ['update1', 'reorder', 'churn', 'bulk10'] as const) {
    results.push(measureScenario(scale, scenario, 40));
  }
}
const memEnd = process.memoryUsage();

const report = {
  timestamp: new Date().toISOString(),
  nodeVersion: process.version,
  protocolMaxNodes: PROTOCOL_LIMITS.maxNodes,
  note: 'Node headless reconciler measurements; real Chromium DOM mutation counts, Vue component mount/update/unmount counts, and interaction-to-paint latency are measured separately in genui/e2e/phase04_e2e.py.',
  memoryMb: {
    heapUsedStart: Number((memStart.heapUsed / (1024 * 1024)).toFixed(2)),
    heapUsedEnd: Number((memEnd.heapUsed / (1024 * 1024)).toFixed(2)),
    rssEnd: Number((memEnd.rss / (1024 * 1024)).toFixed(2)),
  },
  results,
};

const outDir = path.resolve(process.cwd(), '..', 'var', 'verify', 'genui-rebuild-phase04');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'reconciler-benchmarks.json');
fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
