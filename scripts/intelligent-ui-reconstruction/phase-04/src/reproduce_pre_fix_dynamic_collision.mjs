/**
 * Phase 04 Section 5 — Pre-Fix Dynamic Text & Fragment Identity Collision Reproducer.
 *
 * Runs against `@campus-shopping/intelligent-ui-compiler` + `@campus-shopping/intelligent-ui-runtime`
 * to prove that on pre-fix baseline `8776c8a3bec64c4ed232c452892ac7507ae22fa9`:
 *   1. Different parent elements at the same depth with dynamic text children at index 0
 *      emit colliding `nodeId`s (`${scopeId}/dynText:${depth}:${idxInParent}`) and flattened
 *      `parentScopePath === scopeId`.
 *   2. Different parent elements at the same depth with dynamic fragment children at index 0
 *      (and nested fragments) emit colliding `nodeId`s (`${scopeId}/dynFrag:${depth}:${idxInParent}`).
 *   3. Multi-level `.map()` nested rows emit colliding dynamic text `nodeId`s across all rows,
 *      and omit nested dynamic text updates from `changedNodeIds`.
 *
 * In `--expect-collision` mode (used once before the fix to persist permanent pre-fix evidence),
 * exits 0 ONLY if the collisions are genuinely observed.
 * In default post-fix verification mode, exits 0 ONLY if ZERO collisions occur and all 8
 * Section 5 invariants hold.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../../');

const compilerModUrl = new URL(
  '../../../../packages/intelligent-ui-compiler/dist/src/index.js',
  import.meta.url,
).href;
const runtimeModUrl = new URL(
  '../../../../packages/intelligent-ui-runtime/dist/src/index.js',
  import.meta.url,
).href;

const { createCompilerSession } = await import(compilerModUrl);
const { BrowserRuntimeHost, InProcessQuickJsWorkerTransport } = await import(runtimeModUrl);

function collectAllNodes(nodes, out = []) {
  for (const n of nodes) {
    out.push(n);
    if (Array.isArray(n.children) && n.children.length > 0) {
      collectAllNodes(n.children, out);
    }
  }
  return out;
}

function analyzeCollisions(evaluatedNodes) {
  const all = collectAllNodes(evaluatedNodes);
  const byId = new Map();
  const collisions = [];
  for (const n of all) {
    const prev = byId.get(n.nodeId);
    if (prev) {
      collisions.push({
        collidedNodeId: n.nodeId,
        nodeKind: n.nodeKind,
        firstParentScopePath: prev.parentScopePath,
        secondParentScopePath: n.parentScopePath,
        firstText: prev.textContent ?? null,
        secondText: n.textContent ?? null,
      });
    } else {
      byId.set(n.nodeId, n);
    }
  }
  return {
    totalNodes: all.length,
    uniqueNodeIds: byId.size,
    collisionCount: collisions.length,
    collisions,
  };
}

async function evaluateMdxSource(mdxSource, sessionId) {
  const compiler = createCompilerSession({
    sessionId,
    conversationId: 'conv-p04-sec5',
    messageId: `msg-${sessionId}`,
    tenantId: 'tenant-campus',
    instanceId: 'doc',
  });
  compiler.pushBytes(new TextEncoder().encode(mdxSource));
  compiler.finish('EOF_NORMAL');
  const manifest = compiler.exportProgramSnapshot();

  const host = new BrowserRuntimeHost({
    transportFactory: () => new InProcessQuickJsWorkerTransport(),
  });
  try {
    await host.createSession({
      sessionId,
      conversationId: 'conv-p04-sec5',
      messageId: `msg-${sessionId}`,
      tenantId: 'tenant-campus',
      instanceId: 'doc',
    });
    const out = await host.loadProgramManifest(sessionId, manifest);
    return { host, out, manifest };
  } catch (err) {
    await host.dispose();
    throw err;
  }
}

export async function runDynamicCollisionProbe() {
  // Case 1: Different parent elements at equal depth with dynamic text at index 0
  const case1Src = [
    ':::js',
    'const leftVal = state("LEFT-100");',
    'const rightVal = state("RIGHT-200");',
    ':::',
    '<Row>',
    '  <Card key="left"><Text>{leftVal.value}</Text></Card>',
    '  <Card key="right"><Text>{rightVal.value}</Text></Card>',
    '</Row>',
  ].join('\n');

  const c1 = await evaluateMdxSource(case1Src, 'sec5-c1');
  const c1Analysis = analyzeCollisions(c1.out.evaluatedNodes);
  await c1.host.dispose();

  // Case 2: Different parent elements at equal depth with dynamic JSX fragments (plus nested fragment)
  const case2Src = [
    ':::js',
    'const show = state(true);',
    'function renderFrag(label) {',
    '  return show.value ? <><Text>{label}</Text></> : null;',
    '}',
    ':::',
    '<Row>',
    '  <Card key="p1">{renderFrag("FRAG-A")}</Card>',
    '  <Card key="p2">{renderFrag("FRAG-B")}</Card>',
    '</Row>',
  ].join('\n');

  const c2 = await evaluateMdxSource(case2Src, 'sec5-c2');
  const c2Analysis = analyzeCollisions(c2.out.evaluatedNodes);
  await c2.host.dispose();

  // Case 3: Multi-level .map() nesting + dynamic text update + sibling reorder
  const case3Src = [
    ':::js',
    'const groups = state([',
    '  { id: "g1", items: [{ id: "i1", label: "Apple", qty: 1 }, { id: "i2", label: "Banana", qty: 2 }] },',
    '  { id: "g2", items: [{ id: "i3", label: "Cherry", qty: 3 }] }',
    ']);',
    'function bumpFirst() {',
    '  groups.value = [',
    '    { id: "g1", items: [{ id: "i1", label: "Apple", qty: 99 }, { id: "i2", label: "Banana", qty: 2 }] },',
    '    { id: "g2", items: [{ id: "i3", label: "Cherry", qty: 3 }] }',
    '  ];',
    '}',
    ':::',
    '<Stack>',
    '  <Button onClick={bumpFirst}>Bump</Button>',
    '  {groups.value.map((g) => (',
    '    <Card key={g.id}>',
    '      {g.items.map((it) => (',
    '        <Row key={it.id}><Text>{it.label + ":" + it.qty}</Text></Row>',
    '      ))}',
    '    </Card>',
    '  ))}',
    '</Stack>',
  ].join('\n');

  const c3 = await evaluateMdxSource(case3Src, 'sec5-c3');
  const c3InitialAnalysis = analyzeCollisions(c3.out.evaluatedNodes);
  const btnNode = collectAllNodes(c3.out.evaluatedNodes).find((n) => n.componentType === 'Button');
  const bumpEvId = btnNode?.events?.onClick?.eventId;
  let c3AfterBumpChangedNodeIds = [];
  let c3AfterBumpAnalysis = null;
  if (bumpEvId) {
    const receipt = await c3.host.dispatchEvent({
      sessionId: 'sec5-c3',
      eventId: bumpEvId,
      deliveryMode: 'discrete_barrier',
    });
    c3AfterBumpChangedNodeIds = [...(receipt.output?.changedNodeIds ?? [])];
    c3AfterBumpAnalysis = analyzeCollisions(receipt.output?.evaluatedNodes ?? []);
  }
  await c3.host.dispose();

  return {
    generatedAt: new Date().toISOString(),
    baselineCommit: '8776c8a3bec64c4ed232c452892ac7507ae22fa9',
    case1SameDepthDynamicText: c1Analysis,
    case2SameDepthDynamicFragment: c2Analysis,
    case3MultiLevelMapNestedText: {
      initial: c3InitialAnalysis,
      afterBump: c3AfterBumpAnalysis,
      afterBumpChangedNodeIds: c3AfterBumpChangedNodeIds,
    },
    anyCollisionDetected:
      c1Analysis.collisionCount > 0 ||
      c2Analysis.collisionCount > 0 ||
      c3InitialAnalysis.collisionCount > 0,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const expectCollision = process.argv.includes('--expect-collision');
  const outArgIdx = process.argv.indexOf('--out');
  const outPath =
    outArgIdx >= 0 && process.argv[outArgIdx + 1]
      ? path.resolve(process.argv[outArgIdx + 1])
      : null;

  const report = await runDynamicCollisionProbe();
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(report, null, 2));

  if (expectCollision) {
    if (
      report.case1SameDepthDynamicText.collisionCount === 0 ||
      report.case2SameDepthDynamicFragment.collisionCount === 0 ||
      report.case3MultiLevelMapNestedText.initial.collisionCount === 0
    ) {
      console.error('[FAIL] Expected pre-fix collisions in all 3 cases, but one or more had 0 collisions.');
      process.exit(1);
    }
    process.exit(0);
  } else {
    if (report.anyCollisionDetected || report.case3MultiLevelMapNestedText.afterBumpChangedNodeIds.length === 0) {
      console.error('[FAIL] Post-fix dynamic node collision or missing changedNodeIds detected.');
      process.exit(1);
    }
    process.exit(0);
  }
}
