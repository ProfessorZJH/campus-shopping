/**
 * Phase 02 Section 21 Streaming Demonstrations (Demos A, B, C) &
 * Section 28 Phase 03 Runtime Handover Compiled Sample Generator (8 Real Compiled Samples).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  BlockPatchConsumer,
  createCompilerSession,
  loadFrozenComponentRegistry,
  verifyPureEs2022Syntax,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import { chunkSyntaxBoundaryCut } from '../../phase-01/src/chunkers.mjs';
import {
  collectEnvironmentMeta,
  compileIncrementalWithReplay,
  getPhase02Validators,
  PHASE01_DOCS_DIR,
  PHASE02_DOCS_DIR,
  PHASE02_RESULTS_DIR,
} from './common.mjs';

const __filename = fileURLToPath(import.meta.url);
const utf8Enc = new TextEncoder();

function sliceFixedByteChunks(bytes, chunkSize) {
  const out = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    out.push(bytes.subarray(i, Math.min(bytes.length, i + chunkSize)));
  }
  return out;
}

/**
 * Constructs a 100% valid, schema-compliant `<Stack>` with `<Card><Text>...</Text></Card>` children
 * of exact `targetBytes` UTF-8 size while staying strictly within frozen `maxAstNodes = 2000`
 * and `maxDocumentBytes = 262144`!
 */
export function buildValidUnclosedStackPayload(targetBytes) {
  const openRoot = '<Stack gap="md">';
  const closeRoot = '</Stack>';
  const overhead = Buffer.byteLength(openRoot + closeRoot, 'utf8');
  const available = targetBytes - overhead;
  assert.ok(available > 40, `targetBytes=${targetBytes} too small`);

  // Keep total AST nodes <= 1600 (each <Card title="C001"><Text>...</Text></Card> = 4 AST nodes: Card, Attr, TextEl, TextLeaf -> max 380 cards)
  const desiredCards = Math.min(350, Math.max(2, Math.floor(available / 96)));
  const cards = [];
  let usedBytes = 0;

  for (let idx = 0; idx < desiredCards; idx += 1) {
    const isLast = idx === desiredCards - 1;
    const prefix = `<Card key="c${idx}" title="项${idx}"><Text>`;
    const suffix = '</Text></Card>';
    const shellBytes = Buffer.byteLength(prefix + suffix, 'utf8');
    const remainingForAll = available - usedBytes;
    const targetCardBytes = isLast
      ? remainingForAll
      : Math.max(shellBytes + 8, Math.floor(remainingForAll / (desiredCards - idx)));
    const bodyBytes = Math.max(1, targetCardBytes - shellBytes);
    const body = 'a'.repeat(bodyBytes);
    const cardStr = `${prefix}${body}${suffix}`;
    usedBytes += Buffer.byteLength(cardStr, 'utf8');
    cards.push(cardStr);
  }

  const full = `${openRoot}${cards.join('')}${closeRoot}`;
  const raw = utf8Enc.encode(full);
  // Adjust last card's ASCII run if integer floor left a tiny byte delta so raw.byteLength === targetBytes
  if (raw.byteLength !== targetBytes) {
    const diff = targetBytes - raw.byteLength;
    const lastIdx = cards.length - 1;
    if (diff > 0) {
      cards[lastIdx] = cards[lastIdx].replace('</Text></Card>', `${'b'.repeat(diff)}</Text></Card>`);
    } else if (diff < 0) {
      cards[lastIdx] = cards[lastIdx].slice(0, cards[lastIdx].length - 14 + diff) + '</Text></Card>';
    }
  }
  const finalStr = `${openRoot}${cards.join('')}${closeRoot}`;
  const finalBytes = utf8Enc.encode(finalStr);
  assert.equal(finalBytes.byteLength, targetBytes, `Expected exact ${targetBytes}B, got ${finalBytes.byteLength}B`);
  return { source: finalStr, bytes: finalBytes, cardCount: cards.length };
}

export function runStreamingDemosAndHandoverSamples(options = {}) {
  const resultsDir = options.resultsDir ?? PHASE02_RESULTS_DIR;
  const handoverDir =
    options.handoverDir ?? path.join(PHASE02_DOCS_DIR, 'handover-samples');
  const registry = loadFrozenComponentRegistry();
  const validators = getPhase02Validators();

  // =========================================================================
  // DEMO A: Zero-Newline Early Advancement (Section 21 Demo A)
  // =========================================================================
  const demoASource =
    '宿舍饮水快捷选购说明：' +
    ':::js const count = state(1); const total = derived(() => count.value * 12); :::' +
    '<Button key="btn-water" onClick={() => { count.value = count.value + 1; }}>加购桶装水({total.value}元)</Button>' +
    '接下来为您继续生成零食预算建议，上方按钮已经可以立即交互：' +
    ':::js const snackBudget = state(80); :::' +
    '<Card key="card-snack" title="零食预算"><Slider key="sl-snack" bind={snackBudget} min={0} max={200} /></Card>';

  assert.equal(demoASource.includes('\n'), false, 'Demo A source must have ZERO LF characters');
  assert.equal(demoASource.includes('\r'), false, 'Demo A source must have ZERO CR characters');

  const demoABytes = utf8Enc.encode(demoASource);
  const demoAChunks = sliceFixedByteChunks(demoABytes, 14);
  const sDemoA = createCompilerSession(
    { sessionId: 'sess_demo_a', messageId: 'msg_demo_a' },
    registry,
  );
  const cDemoA = new BlockPatchConsumer({
    expectedSessionId: 'sess_demo_a',
    expectedMessageId: 'msg_demo_a',
  });

  let ui1PreviewChunk = null;
  let ui1EventCommittedChunk = null;
  let ui2StartedChunk = null;
  let incompleteJsDeliveredCount = 0;
  let sourceLeakDetected = false;
  const demoATrace = [];

  for (let i = 0; i < demoAChunks.length; i += 1) {
    const delta = sDemoA.pushBytes(demoAChunks[i]);
    if (delta.envelope) {
      assert.equal(validators.validateEnvelope(delta.envelope), true);
      cDemoA.applyEnvelope(delta.envelope);
    }

    const curAst = cDemoA.exportCanonicalAst();
    const curProg = cDemoA.exportProgramManifest();

    for (const ch of curAst.children) {
      if (ch.type === 'JavaScriptBlock' && !ch.closed && ch.executionEligibility === 'ELIGIBLE') {
        incompleteJsDeliveredCount += 1;
      }
      if (ch.type === 'Markdown' && (ch.raw.includes('state(') || ch.raw.includes('<Button') || ch.raw.includes('<Card'))) {
        sourceLeakDetected = true;
      }
    }

    if (
      ui1PreviewChunk === null &&
      curAst.children.some((c) => c.type === 'JSXElement' && c.componentName === 'Button')
    ) {
      ui1PreviewChunk = i;
    }
    if (ui1EventCommittedChunk === null && curProg.eventHandlers.length > 0) {
      ui1EventCommittedChunk = i;
    }
    if (
      ui2StartedChunk === null &&
      curAst.children.some((c) => c.type === 'JSXElement' && c.componentName === 'Card')
    ) {
      ui2StartedChunk = i;
    }

    demoATrace.push({
      chunkIndex: i,
      bytesFed: (i + 1) * 14 > demoABytes.length ? demoABytes.length : (i + 1) * 14,
      docStatus: delta.documentStatus,
      execEligibility: delta.executionEligibility,
      committedTopNodes: curAst.commitBoundary.committedNodeIds.length,
      committedFragments: curProg.fragments.length,
      committedEvents: curProg.eventHandlers.length,
    });
  }

  const finA = sDemoA.finish('EOF_NORMAL');
  if (finA.envelope) cDemoA.applyEnvelope(finA.envelope);
  const finalAstA = sDemoA.exportAstSnapshot();
  const finalConsumerAstA = cDemoA.exportCanonicalAst();
  const metricsA = sDemoA.getMetrics();
  sDemoA.dispose();

  const demoAPassed =
    ui1PreviewChunk !== null &&
    ui1EventCommittedChunk !== null &&
    ui2StartedChunk !== null &&
    ui1PreviewChunk < demoAChunks.length - 1 &&
    ui1EventCommittedChunk < ui2StartedChunk &&
    incompleteJsDeliveredCount === 0 &&
    !sourceLeakDetected &&
    isDeepStrictEqual(finalAstA, finalConsumerAstA) &&
    finalAstA.completionStatus === 'COMMITTED';

  // =========================================================================
  // DEMO B: Unclosed Large Root <Stack> across 1KiB, 4KiB, 16KiB, 64KiB, 256KiB
  // =========================================================================
  const demoBScales = [
    { label: '1KiB', bytes: 1024, chunkSize: 128 },
    { label: '4KiB', bytes: 4096, chunkSize: 512 },
    { label: '16KiB', bytes: 16384, chunkSize: 1024 },
    { label: '64KiB', bytes: 65536, chunkSize: 1024 },
    { label: '256KiB', bytes: 262144, chunkSize: 1024 },
  ];

  const demoBResults = [];
  for (const sc of demoBScales) {
    const built = buildValidUnclosedStackPayload(sc.bytes);
    const chunks = sliceFixedByteChunks(built.bytes, sc.chunkSize);
    const sess = createCompilerSession(
      { sessionId: `sess_demo_b_${sc.label}`, messageId: `msg_demo_b_${sc.label}` },
      registry,
    );
    const cons = new BlockPatchConsumer({
      expectedSessionId: `sess_demo_b_${sc.label}`,
      expectedMessageId: `msg_demo_b_${sc.label}`,
    });

    let rootNodeIdFirstChunk = null;
    let rootIdChanged = false;
    let earlyCommittedChildCountMidStream = 0;

    for (let i = 0; i < chunks.length; i += 1) {
      const d = sess.pushBytes(chunks[i]);
      if (d.envelope) cons.applyEnvelope(d.envelope);

      if (i === 0) {
        const snap0 = cons.exportCanonicalAst();
        rootNodeIdFirstChunk = snap0.children[0]?.identity?.nodeId ?? null;
      } else if (i === Math.floor(chunks.length / 2)) {
        const midSnap = cons.exportCanonicalAst();
        const rootMid = midSnap.children[0];
        if (rootMid?.identity?.nodeId !== rootNodeIdFirstChunk) rootIdChanged = true;
        // Root </Stack> has NOT arrived yet, prove children inside <Stack> are ALREADY COMMITTED!
        if (rootMid && rootMid.type === 'JSXElement') {
          assert.equal(rootMid.syntheticAutoClosed, true);
          earlyCommittedChildCountMidStream = rootMid.children.filter(
            (ch) => ch.completionStatus === 'COMMITTED',
          ).length;
        }
      }
    }

    const fin = sess.finish('EOF_NORMAL');
    if (fin.envelope) cons.applyEnvelope(fin.envelope);

    const serverAst = sess.exportAstSnapshot();
    const consumerAst = cons.exportCanonicalAst();
    const metrics = sess.getMetrics();
    const rootLifecycle = cons.getNodeLifecycleStats(rootNodeIdFirstChunk);
    sess.dispose();

    const scalePassed =
      serverAst.completionStatus === 'COMMITTED' &&
      serverAst.executionEligibility === 'ELIGIBLE' &&
      earlyCommittedChildCountMidStream > 0 &&
      !rootIdChanged &&
      rootLifecycle.creationCount === 1 &&
      rootLifecycle.deletionCount === 0 &&
      metrics.fullDocumentReparseCount === 0 &&
      metrics.lexicalBytesVisited <= Math.ceil(sc.bytes * 1.05) &&
      metrics.historicalBytesRevisited <= Math.max(32, Math.ceil(sc.bytes * 0.02)) &&
      isDeepStrictEqual(serverAst, consumerAst);

    demoBResults.push({
      scale: sc.label,
      totalBytes: sc.bytes,
      chunkSize: sc.chunkSize,
      chunkCount: chunks.length,
      cardCount: built.cardCount,
      rootNodeId: rootNodeIdFirstChunk,
      earlyCommittedChildCountMidStream,
      rootLifecycle,
      lexicalBytesVisited: metrics.lexicalBytesVisited,
      historicalBytesRevisited: metrics.historicalBytesRevisited,
      fullDocumentReparseCount: metrics.fullDocumentReparseCount,
      patchPayloadBytes: metrics.patchPayloadBytes,
      patchToInputRatio: Number((metrics.patchPayloadBytes / sc.bytes).toFixed(3)),
      totalWallMs: metrics.timingsMs.totalWallMs,
      passed: scalePassed,
    });
  }

  // =========================================================================
  // DEMO C: Complex Model Algorithms (EX03, EX04, EX05, EX06 from Frozen Phase 01)
  // =========================================================================
  const examplesDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'examples', 'complex-examples.json'), 'utf8'),
  );
  const findExample = (id) => {
    const found = examplesDoc.examples.find((e) => e.id === id);
    assert.ok(found, `Missing complex example ${id}`);
    return found;
  };

  const demoCTargets = [
    { id: 'EX03', algoTag: 'C01_three_slider_proportional_budget', requiredSymbols: ['rebalance', 'toggleLock'] },
    { id: 'EX04', algoTag: 'C03_undo_redo_shopping_editor', requiredSymbols: [] },
    { id: 'EX05', algoTag: 'H03_nonlinear_promotion_cliff', requiredSymbols: ['evalPlanA', 'evalPlanB'] },
    { id: 'EX06', algoTag: 'C04_multi_metric_product_ranking', requiredSymbols: [] },
  ];

  const demoCResults = [];
  for (const tgt of demoCTargets) {
    const ex = findExample(tgt.id);
    const chunks = chunkSyntaxBoundaryCut(utf8Enc.encode(ex.source));
    const run = compileIncrementalWithReplay(chunks, {
      registry,
      streamTermination: 'EOF_NORMAL',
      sessionId: `sess_demo_c_${tgt.id}`,
      messageId: `msg_demo_c_${tgt.id}`,
    });

    const mf = run.consumerManifest;
    const allFragCode = mf.fragments.map((f) => f.code).join('\n');
    const symbolsPreserved = tgt.requiredSymbols.every((sym) => allFragCode.includes(sym));
    const allEs2022Valid = mf.fragments.every((f) => verifyPureEs2022Syntax(f.code));

    const hasInteractiveBindings =
      mf.eventHandlers.length > 0 ||
      mf.componentInstructions.some((ci) => ci.props.some((p) => p.kind === 'state_bind'));

    const passed =
      run.schemaErrors.length === 0 &&
      run.serverAst.completionStatus === 'COMMITTED' &&
      run.serverAst.executionEligibility === 'ELIGIBLE' &&
      isDeepStrictEqual(run.serverAst, run.consumerAst) &&
      mf.stateDeclarations.length > 0 &&
      mf.derivedDeclarations.length > 0 &&
      hasInteractiveBindings &&
      mf.componentInstructions.length > 0 &&
      mf.dependencies.length > 0 &&
      symbolsPreserved &&
      allEs2022Valid;

    demoCResults.push({
      exampleId: tgt.id,
      algoTag: tgt.algoTag,
      title: ex.title,
      chunkCount: chunks.length,
      envelopeCount: run.envelopes.length,
      stateCount: mf.stateDeclarations.length,
      derivedCount: mf.derivedDeclarations.length,
      eventHandlerCount: mf.eventHandlers.length,
      fragmentCount: mf.fragments.length,
      componentInstructionCount: mf.componentInstructions.length,
      dependencyEdgeCount: mf.dependencies.length,
      allFragmentsPureEs2022Verified: allEs2022Valid,
      runtimeExecutionClaimedInPhase02: false,
      passed,
    });
  }

  // =========================================================================
  // SECTION 28: Generate 8 Real Phase 03 Runtime Handover Compiled Sample Files
  // =========================================================================
  fs.mkdirSync(handoverDir, { recursive: true });
  const handoverSpecs = [
    {
      file: '01-simple-counter.json',
      title: 'Simple Counter (State + Derived + Transactional Button Event)',
      source:
        '计数器示例：\n:::js\nconst count = state(0);\nconst doubled = derived(() => count.value * 2);\n:::\n<Card key="counter-card" title="计数器"><Text>当前：{count.value}（双倍：{doubled.value}）</Text><Button key="inc-btn" onClick={() => { count.value = count.value + 1; }}>加一</Button></Card>',
      termination: 'EOF_NORMAL',
    },
    {
      file: '02-three-slider-linkage.json',
      title: 'Three-Slider Proportional Budget Linkage (EX03 / C01)',
      source: findExample('EX03').source,
      termination: 'EOF_NORMAL',
    },
    {
      file: '03-product-budget-simulation.json',
      title: 'Authoritative Resource Snapshot + Nonlinear Promotion Simulation (EX07)',
      source: findExample('EX07').source,
      termination: 'EOF_NORMAL',
    },
    {
      file: '04-undo-redo-editor.json',
      title: 'Dynamic Shopping List Editor with Undo / Redo Stacks (EX04 / C03)',
      source: findExample('EX04').source,
      termination: 'EOF_NORMAL',
    },
    {
      file: '05-multi-ui-block.json',
      title: 'Multi-UI-Block Document Shared State & Block-Local State (EX09)',
      source: findExample('EX09').source,
      termination: 'EOF_NORMAL',
    },
    {
      file: '06-complex-ranking.json',
      title: 'Multi-Metric Weighted Product Ranking (EX06 / C04)',
      source: findExample('EX06').source,
      termination: 'EOF_NORMAL',
    },
    {
      file: '07-partial-incomplete-streaming.json',
      title: 'Partial Streaming Prefix: Block 1 Interactive Ready while Block 2 JS Incomplete (DEFERRED_INCOMPLETE)',
      source:
        '第一块已就绪：\n:::js\nconst qty = state(1);\n:::\n<Button key="ready-btn" onClick={() => { qty.value = qty.value + 1; }}>已就绪({qty.value})</Button>\n\n第二块仍在生成：\n:::js\nconst pendingPrice = state(99);\nfunction unfinishedCalc(x) {\n  return x * ',
      termination: 'STREAMING',
    },
    {
      file: '08-local-failure-recovery.json',
      title: 'Local Failure Isolation: Healthy Block 1 Preserved while Impure Block 2 Derived Isolated (IUI-E305)',
      source:
        '健康模块：\n:::js\nconst safeCount = state(2);\n:::\n<Card key="healthy-card" title="健康区"><Button key="safe-btn" onClick={() => { safeCount.value = safeCount.value + 1; }}>数量:{safeCount.value}</Button></Card>\n\n故障模块：\n:::js\nconst bad = state(0);\nconst broken = derived(() => { bad.value++; return bad.value; });\n:::\n<Card key="broken-card" title="受影响区"><Text>{broken.value}</Text></Card>',
      termination: 'EOF_NORMAL',
    },
  ];

  const handoverFilesGenerated = [];
  for (const hs of handoverSpecs) {
    const chunks = sliceFixedByteChunks(utf8Enc.encode(hs.source), 64);
    const run = compileIncrementalWithReplay(chunks, {
      registry,
      streamTermination: hs.termination,
      sessionId: `sess_handover_${hs.file.slice(0, 2)}`,
      messageId: `msg_handover_${hs.file.slice(0, 2)}`,
    });
    assert.equal(run.schemaErrors.length, 0, `Handover ${hs.file} schema errors: ${run.schemaErrors.join('; ')}`);

    const outPath = path.join(handoverDir, hs.file);
    const artifact = {
      sampleId: hs.file.replace('.json', ''),
      title: hs.title,
      streamTermination: hs.termination,
      rawSource: hs.source,
      programManifest: run.consumerManifest,
      patchEnvelopeCount: run.envelopes.length,
      sampleEnvelopes:
        run.envelopes.length <= 6
          ? run.envelopes
          : [run.envelopes[0], run.envelopes[1], run.envelopes[run.envelopes.length - 1]],
      canonicalReplayedAst: run.consumerAst,
    };
    fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2) + '\n', 'utf8');
    handoverFilesGenerated.push({
      file: hs.file,
      streamTermination: hs.termination,
      docStatus: run.consumerAst.completionStatus,
      execEligibility: run.consumerAst.executionEligibility,
      fragmentCount: run.consumerManifest.fragments.length,
      envelopeCount: run.envelopes.length,
    });
  }

  const allPassed =
    demoAPassed &&
    demoBResults.every((r) => r.passed) &&
    demoCResults.every((r) => r.passed) &&
    handoverFilesGenerated.length === 8;

  const report = {
    ...collectEnvironmentMeta(
      'node scripts/intelligent-ui-reconstruction/phase-02/src/run_streaming_demos.mjs',
    ),
    allPassed,
    demoA_zeroNewlineEarlyAdvancement: {
      passed: demoAPassed,
      totalBytes: demoABytes.length,
      chunkSize: 14,
      totalChunks: demoAChunks.length,
      ui1PreviewChunk,
      ui1EventCommittedChunk,
      ui2StartedChunk,
      incompleteJsDeliveredCount,
      sourceLeakDetected,
      firstFrameMilestones: metricsA.firstFrameMilestones,
      traceSample: demoATrace,
    },
    demoB_unclosedLargeRootStack: {
      allScalesPassed: demoBResults.every((r) => r.passed),
      scales: demoBResults,
    },
    demoC_complexAlgorithms: {
      allAlgorithmsPassed: demoCResults.every((r) => r.passed),
      algorithms: demoCResults,
    },
    phase03HandoverSamples: handoverFilesGenerated,
  };

  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(
    path.join(resultsDir, 'streaming-demos-report.json'),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );

  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const rep = runStreamingDemosAndHandoverSamples();
  console.log(
    JSON.stringify(
      {
        allPassed: rep.allPassed,
        demoA: {
          passed: rep.demoA_zeroNewlineEarlyAdvancement.passed,
          totalChunks: rep.demoA_zeroNewlineEarlyAdvancement.totalChunks,
          ui1PreviewChunk: rep.demoA_zeroNewlineEarlyAdvancement.ui1PreviewChunk,
          ui1EventCommittedChunk: rep.demoA_zeroNewlineEarlyAdvancement.ui1EventCommittedChunk,
          ui2StartedChunk: rep.demoA_zeroNewlineEarlyAdvancement.ui2StartedChunk,
        },
        demoB: rep.demoB_unclosedLargeRootStack,
        demoC: rep.demoC_complexAlgorithms,
        phase03HandoverSamples: rep.phase03HandoverSamples,
      },
      null,
      2,
    ),
  );
  process.exit(rep.allPassed ? 0 : 1);
}
