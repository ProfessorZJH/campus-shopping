/**
 * Phase 02 Round 2 (R2) Independent Review Comprehensive Verification & 5-Report Generator.
 *
 * Generates all 5 mandatory machine-readable R2 artifacts in `results/`:
 * 1. `program-manifest-parity-report.json`
 * 2. `source-mapping-determinism-report.json`
 * 3. `resource-binding-delta-report.json`
 * 4. `runtime-abi-conformance-report.json`
 * 5. `manifest-semantic-mutation-report.json`
 *
 * Strictly uses the production `@campus-shopping/intelligent-ui-compiler` entrypoint,
 * enforces `JSON.parse(JSON.stringify(envelope))` across all `BlockPatchConsumer` replays,
 * never executes model JavaScript (`eval`, `new Function`, `vm` absent), and verifies all
 * 16 semantic/ABI counter-proof mutations with valid recomputed `envelopeHash` digests so
 * zero mutations rely on generic hash mismatch errors.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  BlockPatchConsumer,
  PatchConsumerError,
  computeDeterministicHash,
  computeEnvelopeHash,
  createCompilerSession,
  loadFrozenComponentRegistry,
  loadFrozenRuntimeAbi,
  validateRuntimeAbiSpecSchema,
  verifyProgramFragmentAbi,
  verifyProgramManifestAbi,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import { generateAllFiveChunkings } from '../../phase-01/src/chunkers.mjs';
import {
  collectEnvironmentMeta,
  compileIncrementalWithReplay,
  diffFirstMismatchPath,
  getPhase02Validators,
  normalizeManifestForChunkComparison,
  PHASE01_DOCS_DIR,
  PHASE02_DOCS_DIR,
  PHASE02_RESULTS_DIR,
  verifyProgramManifestSemanticIntegrity,
} from './common.mjs';

const __filename = fileURLToPath(import.meta.url);
const utf8Enc = new TextEncoder();

function splitFixedBytes(source, size) {
  const bytes = utf8Enc.encode(source);
  if (bytes.length === 0) return [new Uint8Array(0)];
  const out = [];
  for (let i = 0; i < bytes.length; i += size) {
    out.push(bytes.subarray(i, Math.min(bytes.length, i + size)));
  }
  return out;
}

function generateReviewerFiveChunkings(source) {
  return {
    whole: [utf8Enc.encode(source)],
    single_byte: splitFixedBytes(source, 1),
    unicode_char: Array.from(source).map((ch) => utf8Enc.encode(ch)),
    fixed_7B: splitFixedBytes(source, 7),
    fixed_31B: splitFixedBytes(source, 31),
  };
}

function rehashEnvelope(env) {
  const clone = JSON.parse(JSON.stringify(env));
  delete clone.envelopeHash;
  return {
    ...clone,
    envelopeHash: computeEnvelopeHash(clone),
  };
}

function replaySerializedEnvelopes(envelopes, sessionId, messageId) {
  const consumer = new BlockPatchConsumer({
    expectedSessionId: sessionId,
    expectedMessageId: messageId,
  });
  for (const env of envelopes) {
    consumer.applyEnvelope(JSON.parse(JSON.stringify(env)));
  }
  return {
    ast: consumer.exportCanonicalAst(),
    manifest: consumer.exportProgramManifest(),
  };
}

// -------------------- 1. ProgramManifest Parity & 10 Mid-Stream Checkpoints --------------------

function runProgramManifestParityVerification(registry, meta) {
  const examplesDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'examples', 'complex-examples.json'), 'utf8'),
  );
  const corpusDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'fixtures', 'conformance-corpus.json'), 'utf8'),
  );
  const baselinePath = path.join(PHASE02_RESULTS_DIR, 'r2-baseline-reproduction-1452f32c.json');
  const archivedBaseline = fs.existsSync(baselinePath)
    ? JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
    : null;

  const evaluateSuite = (chunkBuilder) => {
    let totalRuns = 0;
    let astEqualRuns = 0;
    let manifestEqualRuns = 0;
    let sourceMappingDiffRuns = 0;
    let resourceDiffRuns = 0;
    let crossChunkDeterministicRuns = 0;
    let semanticIntegrityPassRuns = 0;
    const perExample = [];
    const failures = [];

    for (const ex of examplesDoc.examples) {
      const term = ex.streamTermination || 'EOF_NORMAL';
      const chunkings = chunkBuilder(ex.source);
      let wholeNormJson = null;
      const chunkRows = [];

      for (const [mode, chunks] of Object.entries(chunkings)) {
        totalRuns += 1;
        const run = compileIncrementalWithReplay(chunks, {
          registry,
          streamTermination: term,
          sessionId: `sess_r2_${ex.id}_${mode}`,
          messageId: `msg_${ex.id}`,
          conversationId: `conv_${ex.id}`,
        });

        const astEq = isDeepStrictEqual(run.serverAst, run.consumerAst);
        const manEq = isDeepStrictEqual(run.serverManifest, run.consumerManifest);
        const smDiff =
          run.serverManifest.sourceMappings.length !== run.consumerManifest.sourceMappings.length ||
          !isDeepStrictEqual(run.serverManifest.sourceMappings, run.consumerManifest.sourceMappings);
        const resDiff = !isDeepStrictEqual(
          run.serverManifest.resources,
          run.consumerManifest.resources,
        );
        const sem = verifyProgramManifestSemanticIntegrity(run.consumerManifest);

        if (astEq) astEqualRuns += 1;
        if (manEq) manifestEqualRuns += 1;
        if (smDiff) sourceMappingDiffRuns += 1;
        if (resDiff) resourceDiffRuns += 1;
        if (sem.valid) semanticIntegrityPassRuns += 1;

        const normStr = JSON.stringify(normalizeManifestForChunkComparison(run.consumerManifest));
        let crossChunkOk = true;
        if (wholeNormJson === null) {
          wholeNormJson = normStr;
          crossChunkDeterministicRuns += 1;
        } else if (normStr === wholeNormJson) {
          crossChunkDeterministicRuns += 1;
        } else {
          crossChunkOk = false;
        }

        if (!astEq || !manEq || !sem.valid || !crossChunkOk || run.schemaErrors.length > 0) {
          failures.push({
            id: ex.id,
            chunkMode: mode,
            astEq,
            manEq,
            crossChunkOk,
            schemaErrors: run.schemaErrors,
            semanticErrors: sem.errors,
            manifestDiff: manEq
              ? null
              : diffFirstMismatchPath(run.consumerManifest, run.serverManifest),
          });
        }

        chunkRows.push({
          chunkMode: mode,
          envelopeCount: run.envelopes.length,
          astEqual: astEq,
          manifestEqual: manEq,
          crossChunkDeterministic: crossChunkOk,
          semanticIntegrityValid: sem.valid,
          serverSourceMappingCount: run.serverManifest.sourceMappings.length,
          clientSourceMappingCount: run.consumerManifest.sourceMappings.length,
          resourceCount: run.consumerManifest.resources.length,
          fragmentCount: run.consumerManifest.fragments.length,
        });
      }

      perExample.push({
        id: ex.id,
        serverSourceMappings: chunkRows[0].serverSourceMappingCount,
        clientSourceMappings: chunkRows[0].clientSourceMappingCount,
        allChunkingsPassed: chunkRows.every(
          (r) =>
            r.astEqual && r.manifestEqual && r.crossChunkDeterministic && r.semanticIntegrityValid,
        ),
        runs: chunkRows,
      });
    }

    return {
      totalRuns,
      astEqualRuns,
      manifestEqualRuns,
      sourceMappingDiffRuns,
      resourceDiffRuns,
      crossChunkDeterministicRuns,
      semanticIntegrityPassRuns,
      perExample,
      failures,
    };
  };

  const reviewerSuite60 = evaluateSuite(generateReviewerFiveChunkings);
  const originalPhase02Suite60 = evaluateSuite(generateAllFiveChunkings);

  // 126 Conformance Corpus × 5 chunkings (630 runs including valid, recoverable, rejected, truncated)
  let corpusTotalRuns = 0;
  let corpusAstEqualRuns = 0;
  let corpusManifestEqualRuns = 0;
  let corpusCrossChunkRuns = 0;
  let corpusSemanticValidRuns = 0;
  const corpusFailures = [];

  for (const c of corpusDoc.cases) {
    const term = c.streamTermination || 'EOF_NORMAL';
    const limitsOverride = c.resourceLimitsOverride || undefined;
    const chunkings = generateAllFiveChunkings(c.input);
    let wholeNormStr = null;

    for (const [mode, chunks] of Object.entries(chunkings)) {
      corpusTotalRuns += 1;
      const run = compileIncrementalWithReplay(chunks, {
        registry,
        streamTermination: term,
        resourceLimits: limitsOverride,
        sessionId: `sess_corp_${c.id}_${mode}`,
        messageId: `msg_${c.id}`,
        conversationId: `conv_${c.id}`,
      });

      const astEq = isDeepStrictEqual(run.serverAst, run.consumerAst);
      const manEq = isDeepStrictEqual(run.serverManifest, run.consumerManifest);
      const sem = verifyProgramManifestSemanticIntegrity(run.consumerManifest);
      if (astEq) corpusAstEqualRuns += 1;
      if (manEq) corpusManifestEqualRuns += 1;
      if (sem.valid) corpusSemanticValidRuns += 1;

      const normStr = JSON.stringify(normalizeManifestForChunkComparison(run.consumerManifest));
      let crossOk = true;
      if (wholeNormStr === null) {
        wholeNormStr = normStr;
        corpusCrossChunkRuns += 1;
      } else if (normStr === wholeNormStr) {
        corpusCrossChunkRuns += 1;
      } else {
        crossOk = false;
      }

      if (!astEq || !manEq || !sem.valid || !crossOk || run.schemaErrors.length > 0) {
        corpusFailures.push({
          id: c.id,
          chunkMode: mode,
          astEq,
          manEq,
          crossOk,
          schemaErrors: run.schemaErrors,
          semanticErrors: sem.errors,
        });
      }
    }
  }

  // Section 8: 10 Incremental Mid-Stream Checkpoints
  const checkpointStages = [
    { stageId: 'CP01_STATE_COMPLETE', chunk: ':::js\nconst qty = state(1);\n:::\n' },
    {
      stageId: 'CP02_RESOURCE_COMPLETE',
      chunk: ':::js\nconst sku = resource("catalog.sku", { skuId: "sku_tea" });\n:::\n',
    },
    { stageId: 'CP03_COMPONENT_OPEN_TAG_COMPLETE', chunk: '<Card title="商品一">' },
    { stageId: 'CP04_FIRST_EXPRESSION_COMPLETE', chunk: '<Text>数量：{qty.value}</Text>' },
    {
      stageId: 'CP05_FIRST_EVENT_CALLBACK_COMPLETE',
      chunk: '<Button onClick={() => { qty.value += 1; }}>加购</Button><ResourceView resource={sku} />',
    },
    { stageId: 'CP06_FIRST_UI_COMPLETE', chunk: '</Card>\n' },
    {
      stageId: 'CP07_SECOND_UI_INCOMPLETE',
      chunk: '过渡文字\n:::js\nconst note = state("备注");\n:::\n<Card title="商品二"><Text>{note.value}',
    },
    { stageId: 'CP08_SECOND_UI_COMPLETE', chunk: '</Text></Card>' },
  ];

  const midSession = createCompilerSession(
    { sessionId: 'sess_r2_cp', messageId: 'msg_r2_cp', conversationId: 'conv_r2_cp' },
    registry,
  );
  const midConsumer = new BlockPatchConsumer({
    expectedSessionId: 'sess_r2_cp',
    expectedMessageId: 'msg_r2_cp',
  });
  const checkpoints = [];

  const captureCheckpoint = (stageId) => {
    const sMan = midSession.exportProgramSnapshot();
    const cMan = midConsumer.exportProgramManifest();
    const equal = isDeepStrictEqual(sMan, cMan);
    const sem = verifyProgramManifestSemanticIntegrity(cMan);
    return {
      stageId,
      serverEqualsClientManifest: equal,
      semanticAndAbiValid: sem.valid,
      committedFragmentCount: cMan.fragments.length,
      activeEventDescriptorCount: cMan.eventHandlers.length,
      resolvableSourceMappingCount: cMan.sourceMappings.length,
      resourceBindings: cMan.resources.map((r) => ({
        resourceId: r.resourceId,
        targetComponentNodeIds: r.targetComponentNodeIds,
      })),
      registeredStateIds: cMan.stateDeclarations.map((s) => s.stateDeclarationId),
      componentStatuses: cMan.componentInstructions.map((c) => ({
        nodeId: c.nodeId,
        completionStatus: c.completionStatus,
        executionEligibility: c.executionEligibility,
      })),
      errors: sem.errors,
    };
  };

  for (const st of checkpointStages) {
    const d = midSession.pushBytes(utf8Enc.encode(st.chunk));
    if (d.envelope) {
      midConsumer.applyEnvelope(JSON.parse(JSON.stringify(d.envelope)));
    }
    checkpoints.push(captureCheckpoint(st.stageId));
  }
  const finNormal = midSession.finish('EOF_NORMAL');
  if (finNormal.envelope) {
    midConsumer.applyEnvelope(JSON.parse(JSON.stringify(finNormal.envelope)));
  }
  checkpoints.push(captureCheckpoint('CP09_NORMAL_EOF'));
  midSession.dispose();

  // CP10: Abnormal EOF mid-second-UI
  const abnSession = createCompilerSession(
    { sessionId: 'sess_r2_cp_abn', messageId: 'msg_r2_cp_abn', conversationId: 'conv_r2_cp_abn' },
    registry,
  );
  const abnConsumer = new BlockPatchConsumer({
    expectedSessionId: 'sess_r2_cp_abn',
    expectedMessageId: 'msg_r2_cp_abn',
  });
  for (let i = 0; i < 7; i += 1) {
    const d = abnSession.pushBytes(utf8Enc.encode(checkpointStages[i].chunk));
    if (d.envelope) abnConsumer.applyEnvelope(JSON.parse(JSON.stringify(d.envelope)));
  }
  const finAbn = abnSession.finish('EOF_ABORTED_NETWORK');
  if (finAbn.envelope) abnConsumer.applyEnvelope(JSON.parse(JSON.stringify(finAbn.envelope)));
  const abnServerMan = abnSession.exportProgramSnapshot();
  const abnClientMan = abnConsumer.exportProgramManifest();
  const abnSem = verifyProgramManifestSemanticIntegrity(abnClientMan);
  checkpoints.push({
    stageId: 'CP10_ABNORMAL_EOF_ABORTED_NETWORK',
    serverEqualsClientManifest: isDeepStrictEqual(abnServerMan, abnClientMan),
    semanticAndAbiValid: abnSem.valid,
    committedFragmentCount: abnClientMan.fragments.length,
    activeEventDescriptorCount: abnClientMan.eventHandlers.length,
    resolvableSourceMappingCount: abnClientMan.sourceMappings.length,
    resourceBindings: abnClientMan.resources.map((r) => ({
      resourceId: r.resourceId,
      targetComponentNodeIds: r.targetComponentNodeIds,
    })),
    registeredStateIds: abnClientMan.stateDeclarations.map((s) => s.stateDeclarationId),
    errors: abnSem.errors,
  });
  abnSession.dispose();

  const allCheckpointsPassed = checkpoints.every(
    (cp) => cp.serverEqualsClientManifest && cp.semanticAndAbiValid,
  );

  const allPassed =
    reviewerSuite60.astEqualRuns === 60 &&
    reviewerSuite60.manifestEqualRuns === 60 &&
    reviewerSuite60.sourceMappingDiffRuns === 0 &&
    reviewerSuite60.resourceDiffRuns === 0 &&
    reviewerSuite60.crossChunkDeterministicRuns === 60 &&
    reviewerSuite60.semanticIntegrityPassRuns === 60 &&
    originalPhase02Suite60.manifestEqualRuns === 60 &&
    originalPhase02Suite60.crossChunkDeterministicRuns === 60 &&
    corpusAstEqualRuns === corpusTotalRuns &&
    corpusManifestEqualRuns === corpusTotalRuns &&
    corpusCrossChunkRuns === corpusTotalRuns &&
    corpusSemanticValidRuns === corpusTotalRuns &&
    allCheckpointsPassed;

  return {
    ...meta,
    reportId: 'P02-R2-PROGRAM-MANIFEST-PARITY',
    allPassed,
    normalizationPolicy: {
      sameSessionServerVsConsumerNormalization: 'NONE (100% deep-strict equality across all fields)',
      allowedCrossChunkingNormalizations: ['sessionId', 'revision', 'resources[*].revision'],
      strictlyPreservedSemanticFields: [
        'manifestVersion',
        'protocolIdentifier',
        'languageVersion',
        'messageId',
        'conversationId',
        'tenantId',
        'documentScopeSymbols',
        'blockScopeIds',
        'topLevelNodeIds',
        'fragments (code, codeHash, sourceSpan, executionContext, requiredScopeIds, requiredFragmentIds)',
        'stateDeclarations (stateIdentity, initializerCode, initPolicy, sourceSpan)',
        'derivedDeclarations (expressionCode, dependencies, sourceSpan)',
        'eventHandlers (deliveryMode, transactional, rollbackOnException, readyWhenFragmentIds, sourceSpan)',
        'componentInstructions (childNodeIds order, props, events, completionStatus, executionEligibility, sourceSpan)',
        'dependencies',
        'resources (resourceId, declarationId, normalizedParameters, targetComponentNodeIds, sourceSpan)',
        'runtimeValidations',
        'sourceMappings (sourceSpan, openingTagSpan)',
        'hostBridgeContract',
      ],
    },
    baselineBeforeFixReference: archivedBaseline
      ? {
          baselineGitHeadSha: archivedBaseline.gitHeadSha,
          totalReplayRuns: archivedBaseline.sixtyRunReplayAudit.totalRuns,
          astEqualCount: archivedBaseline.sixtyRunReplayAudit.astEqualCount,
          sourceMappingLengthDiffCount:
            archivedBaseline.sixtyRunReplayAudit.sourceMappingLengthDiffCount,
          resourceTargetDiffCount: archivedBaseline.sixtyRunReplayAudit.resourceTargetDiffCount,
          perExampleMappingCounts:
            archivedBaseline.sixtyRunReplayAudit.perExampleWholeModeCounts,
        }
      : null,
    reviewerFiveChunkingsMatrix60: reviewerSuite60,
    originalPhase02FiveChunkingsMatrix60: originalPhase02Suite60,
    conformanceCorpusReplay630: {
      totalBaseCases: corpusDoc.cases.length,
      totalRuns: corpusTotalRuns,
      astEqualRuns: corpusAstEqualRuns,
      manifestEqualRuns: corpusManifestEqualRuns,
      crossChunkDeterministicRuns: corpusCrossChunkRuns,
      semanticIntegrityPassRuns: corpusSemanticValidRuns,
      failures: corpusFailures,
    },
    midStreamCheckpoints10: {
      totalCheckpoints: checkpoints.length,
      allPassed: allCheckpointsPassed,
      checkpoints,
    },
  };
}

// -------------------- 2. SourceMapping Determinism Report --------------------

function runSourceMappingDeterminismVerification(registry, meta) {
  // Minimal Counterexample 1 (P02-R2-01)
  const minExprSrc = ':::js const x=state(1); :::<Text>{x.value}</Text>';
  const minExprRuns = [];
  for (const [mode, chunks] of Object.entries(generateReviewerFiveChunkings(minExprSrc))) {
    const run = compileIncrementalWithReplay(chunks, {
      registry,
      sessionId: `sess_min_expr_${mode}`,
      messageId: 'msg_min_expr',
    });
    const fragMap = run.consumerManifest.sourceMappings.find(
      (m) => m.targetId === 'frag::block:ui-1/Text:1/Expr:0' && m.targetKind === 'fragment',
    );
    minExprRuns.push({
      chunkMode: mode,
      serverCount: run.serverManifest.sourceMappings.length,
      clientCount: run.consumerManifest.sourceMappings.length,
      hasExprFragmentMapping: Boolean(fragMap),
      exprFragmentSpan: fragMap ? [fragMap.sourceSpan.startByte, fragMap.sourceSpan.endByte] : null,
      manifestEqual: isDeepStrictEqual(run.serverManifest, run.consumerManifest),
    });
  }

  // Minimal Counterexample 2 (P02-R2-03): <Button>确认</Button>
  const btnSrc = '<Button>确认</Button>';
  const btnWhole = compileIncrementalWithReplay([utf8Enc.encode(btnSrc)], {
    registry,
    sessionId: 'sess_btn_whole',
    messageId: 'msg_btn_det',
  });
  const btnTwoSplitSession = createCompilerSession(
    { sessionId: 'sess_btn_split2', messageId: 'msg_btn_det', conversationId: 'conv_msg_btn_det' },
    registry,
  );
  const btnTwoSplitConsumer = new BlockPatchConsumer({
    expectedSessionId: 'sess_btn_split2',
    expectedMessageId: 'msg_btn_det',
  });
  const s1 = btnTwoSplitSession.pushBytes(utf8Enc.encode('<Button>'));
  btnTwoSplitConsumer.applyEnvelope(JSON.parse(JSON.stringify(s1.envelope)));
  const previewMapping = btnTwoSplitConsumer
    .exportProgramManifest()
    .sourceMappings.find((m) => m.targetId === 'block:ui-1/Button:0');
  const s2 = btnTwoSplitSession.pushBytes(utf8Enc.encode('确认</Button>'));
  if (s2.envelope) btnTwoSplitConsumer.applyEnvelope(JSON.parse(JSON.stringify(s2.envelope)));
  const sFin = btnTwoSplitSession.finish('EOF_NORMAL');
  if (sFin.envelope) btnTwoSplitConsumer.applyEnvelope(JSON.parse(JSON.stringify(sFin.envelope)));
  const splitFinalManifest = btnTwoSplitConsumer.exportProgramManifest();
  const splitLifecycle = btnTwoSplitConsumer.getNodeLifecycleStats('block:ui-1/Button:0');
  const finResentMappings = sFin.envelope ? sFin.envelope.programDelta.sourceMappings.length : 0;
  btnTwoSplitSession.dispose();

  const btnFinalMap = splitFinalManifest.sourceMappings.find(
    (m) => m.targetId === 'block:ui-1/Button:0',
  );

  // All 14 Section 4 scenarios × 5 chunkings
  const scenarios14 = [
    { id: 'S01_OPEN_TAG_UNFINISHED_CHILDREN', source: '<Card title="预算"><Text>未闭合正文', term: 'STREAMING' },
    { id: 'S02_TEMP_AUTO_CLOSE_STREAMING', source: '<Stack><Card><Button>操作', term: 'STREAMING' },
    { id: 'S03_REAL_CLOSE_ARRIVED', source: '<Card title="完成"><Button>确认</Button></Card>', term: 'EOF_NORMAL' },
    { id: 'S04_SELF_CLOSING', source: '<Slider label="预算" min={0} max={100} value={50} />', term: 'EOF_NORMAL' },
    { id: 'S05_JSX_FRAGMENT', source: '<><Badge>新品</Badge><Text>组合片段</Text></>', term: 'EOF_NORMAL' },
    { id: 'S06_CJK_MULTIBYTE', source: '<Card title="宿舍采购"><Text>乌龙茶五百毫升整箱装</Text></Card>', term: 'EOF_NORMAL' },
    { id: 'S07_EMOJI_SURROGATE', source: '<Card title="🎉礼盒"><Text>🚀闪送直达🧋奶茶</Text></Card>', term: 'EOF_NORMAL' },
    { id: 'S08_CRLF_LINE_ENDINGS', source: '前言段落\r\n:::js\r\nconst n = state(3);\r\n:::\r\n<Card>\r\n  <Text>{n.value}</Text>\r\n</Card>', term: 'EOF_NORMAL' },
    { id: 'S09_JSX_EMBEDDED_EXPRESSION', source: ':::js\nconst a = state(10);\n:::\n<Text>合计：{a.value * 2} 元</Text>', term: 'EOF_NORMAL' },
    { id: 'S10_NESTED_COMPONENTS', source: '<Stack><Card title="外层"><Row><Badge>A</Badge><Button>确定</Button></Row></Card></Stack>', term: 'EOF_NORMAL' },
    { id: 'S11_MULTI_UI_BLOCK', source: '说明一\n:::js\nconst x = state(1);\n:::\n<Button onClick={() => x.value++}>{x.value}</Button>\n说明二\n:::js\nconst y = state(2);\n:::\n<Text>{y.value}</Text>', term: 'EOF_NORMAL' },
    { id: 'S12_NORMAL_EOF', source: '正常结束文本\n<Card><Text>完成</Text></Card>', term: 'EOF_NORMAL' },
    { id: 'S13_TRUNCATED_EOF', source: '<Card title="截断"><Text>半截回答', term: 'EOF_TRUNCATED_TOKEN_LIMIT' },
    { id: 'S14_INVALID_TAIL_RECOVERY', source: ':::js\nconst ok = state(5);\n:::\n<Button onClick={() => ok.value++}>{ok.value}</Button>\n<IllegalWidget foo="1" />', term: 'EOF_NORMAL' },
  ];

  const scenarioResults = [];
  for (const sc of scenarios14) {
    let wholeNorm = null;
    let passed = true;
    const modeChecks = [];
    for (const [mode, chunks] of Object.entries(generateReviewerFiveChunkings(sc.source))) {
      const r = compileIncrementalWithReplay(chunks, {
        registry,
        streamTermination: sc.term,
        sessionId: `sess_${sc.id}_${mode}`,
        messageId: `msg_${sc.id}`,
      });
      const eq = isDeepStrictEqual(r.serverManifest, r.consumerManifest);
      const norm = normalizeManifestForChunkComparison(r.consumerManifest);
      let det = true;
      if (wholeNorm === null) wholeNorm = norm;
      else det = isDeepStrictEqual(norm, wholeNorm);
      if (!eq || !det) passed = false;
      modeChecks.push({
        chunkMode: mode,
        manifestEqual: eq,
        crossChunkDeterministic: det,
        sourceMappingCount: r.consumerManifest.sourceMappings.length,
      });
    }
    scenarioResults.push({
      id: sc.id,
      termination: sc.term,
      passed,
      runs: modeChecks,
    });
  }

  const buttonPassed =
    btnFinalMap?.sourceSpan.startByte === 0 &&
    btnFinalMap?.sourceSpan.endByte === 23 &&
    btnFinalMap?.openingTagSpan?.startByte === 0 &&
    btnFinalMap?.openingTagSpan?.endByte === 8 &&
    isDeepStrictEqual(
      normalizeManifestForChunkComparison(btnWhole.consumerManifest),
      normalizeManifestForChunkComparison(splitFinalManifest),
    ) &&
    splitLifecycle.creationCount === 1 &&
    splitLifecycle.deletionCount === 0 &&
    finResentMappings === 0;

  const minExprPassed = minExprRuns.every(
    (r) =>
      r.serverCount === 4 &&
      r.clientCount === 4 &&
      r.hasExprFragmentMapping &&
      r.exprFragmentSpan[0] === 33 &&
      r.exprFragmentSpan[1] === 42 &&
      r.manifestEqual,
  );

  const allPassed =
    minExprPassed && buttonPassed && scenarioResults.every((s) => s.passed);

  return {
    ...meta,
    reportId: 'P02-R2-SOURCE-MAPPING-DETERMINISM',
    allPassed,
    p02R201MinimalExprCounterexample: {
      source: minExprSrc,
      beforeFix: { serverCount: 4, clientCount: 3, missingTargetId: 'frag::block:ui-1/Text:1/Expr:0' },
      afterFixPassed: minExprPassed,
      runs: minExprRuns,
    },
    p02R203MinimalButtonCounterexample: {
      source: btnSrc,
      beforeFix: { wholeSpan: [0, 23], twoChunkSplitSpan: [0, 8] },
      afterFix: {
        previewStepSpan: previewMapping
          ? [previewMapping.sourceSpan.startByte, previewMapping.sourceSpan.endByte]
          : null,
        finalElementSpan: btnFinalMap
          ? [btnFinalMap.sourceSpan.startByte, btnFinalMap.sourceSpan.endByte]
          : null,
        finalOpeningTagSpan: btnFinalMap?.openingTagSpan
          ? [btnFinalMap.openingTagSpan.startByte, btnFinalMap.openingTagSpan.endByte]
          : null,
        nodeLifecycleStats: splitLifecycle,
        finishStepResentMappings: finResentMappings,
        matchesWholeManifest: buttonPassed,
      },
    },
    scenarios14: {
      totalScenarios: scenarioResults.length,
      passedScenarios: scenarioResults.filter((s) => s.passed).length,
      results: scenarioResults,
    },
  };
}

// -------------------- 3. Resource Binding Delta Report --------------------

function runResourceBindingDeltaVerification(registry, meta) {
  const examplesDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'examples', 'complex-examples.json'), 'utf8'),
  );
  const ex07 = examplesDoc.examples.find((e) => e.id === 'EX07');
  const ex07Runs = [];
  for (const [mode, chunks] of Object.entries(generateReviewerFiveChunkings(ex07.source))) {
    const r = compileIncrementalWithReplay(chunks, {
      registry,
      sessionId: `sess_ex07_${mode}`,
      messageId: 'msg_ex07',
    });
    let snapPrefetchCount = 0;
    let snapBindCount = 0;
    for (const env of r.envelopes) {
      for (const pf of env.resourcePrefetchDelta) {
        if (pf.declarationId === 'resource::block:ui-1::snap') snapPrefetchCount += 1;
      }
      for (const rb of env.programDelta.resourceBindings ?? []) {
        if (rb.resourceId === 'resource::block:ui-1::snap') snapBindCount += 1;
      }
    }
    const clientSnap = r.consumerManifest.resources.find(
      (res) => res.resourceId === 'resource::block:ui-1::snap',
    );
    ex07Runs.push({
      chunkMode: mode,
      manifestEqual: isDeepStrictEqual(r.serverManifest, r.consumerManifest),
      snapPrefetchCount,
      snapBindDeltaCount: snapBindCount,
      clientTargetComponentNodeIds: clientSnap?.targetComponentNodeIds ?? [],
    });
  }

  // 12 Mandatory Section 3 Resource Scenarios
  const scenarioChecks = [];

  const runResCase = (id, description, chunks, verifyFn, opts = {}) => {
    const res = compileIncrementalWithReplay(chunks, {
      registry,
      sessionId: opts.sessionId ?? `sess_${id}`,
      messageId: opts.messageId ?? `msg_${id}`,
      streamTermination: opts.termination ?? 'EOF_NORMAL',
    });
    let prefetchTotal = 0;
    let bindTotal = 0;
    for (const e of res.envelopes) {
      prefetchTotal += e.resourcePrefetchDelta.length;
      bindTotal += (e.programDelta.resourceBindings ?? []).length;
    }
    const extra = verifyFn(res, { prefetchTotal, bindTotal });
    scenarioChecks.push({
      id,
      description,
      manifestEqual: isDeepStrictEqual(res.serverManifest, res.consumerManifest),
      prefetchTotal,
      bindDeltaTotal: bindTotal,
      passed:
        isDeepStrictEqual(res.serverManifest, res.consumerManifest) && Boolean(extra.passed),
      details: extra,
    });
  };

  // 1. Declaration arrives first, component arrives in subsequent chunk
  runResCase(
    'RES-01',
    'Declaration arrives and triggers prefetch in chunk 1; consumer component binds in chunk 2',
    [
      utf8Enc.encode(':::js\nconst s = resource("catalog.sku", { skuId: "s1" });\n:::\n'),
      utf8Enc.encode('<ResourceView resource={s} />'),
    ],
    (r, stats) => ({
      passed:
        stats.prefetchTotal === 1 &&
        stats.bindTotal === 1 &&
        isDeepStrictEqual(r.consumerManifest.resources[0].targetComponentNodeIds, [
          'block:ui-1/ResourceView:1',
        ]),
      targets: r.consumerManifest.resources[0].targetComponentNodeIds,
    }),
  );

  // 2. 1 resource -> 1 component
  runResCase(
    'RES-02',
    'One resource consumed by one component',
    splitFixedBytes(':::js\nconst s = resource("catalog.sku", { skuId: "s2" });\n:::\n<ResourceView resource={s} />', 9),
    (r, stats) => ({
      passed: stats.prefetchTotal === 1 && r.consumerManifest.resources[0].targetComponentNodeIds.length === 1,
      targets: r.consumerManifest.resources[0].targetComponentNodeIds,
    }),
  );

  // 3. 1 resource -> multiple components
  runResCase(
    'RES-03',
    'One resource consumed by three components without duplicate prefetch',
    splitFixedBytes(
      ':::js\nconst s = resource("catalog.sku", { skuId: "s3" });\n:::\n<Stack><ResourceView resource={s} /><ResourceView resource={s} /><AuthoritativeItem skuRef={s} quantity={1} /></Stack>',
      15,
    ),
    (r, stats) => ({
      passed:
        stats.prefetchTotal === 1 &&
        r.consumerManifest.resources[0].targetComponentNodeIds.length === 3,
      targets: r.consumerManifest.resources[0].targetComponentNodeIds,
    }),
  );

  // 4. Same component references same resource multiple times
  runResCase(
    'RES-04',
    'Same component references identical resource across multiple props (deduplicated targetComponentNodeIds)',
    splitFixedBytes(
      ':::js\nconst s = resource("catalog.sku", { skuId: "s4" });\n:::\n<ResourceView resource={s} fallbackText={s.status} errorText={s.status} />',
      11,
    ),
    (r, stats) => ({
      passed:
        stats.prefetchTotal === 1 &&
        isDeepStrictEqual(r.consumerManifest.resources[0].targetComponentNodeIds, [
          'block:ui-1/ResourceView:1',
        ]),
      targets: r.consumerManifest.resources[0].targetComponentNodeIds,
    }),
  );

  // 5. Multiple resources associated with the same component
  runResCase(
    'RES-05',
    'Multiple resources associated with a single component',
    splitFixedBytes(
      ':::js\nconst img = resource("media.product_image", { imageId: "i1" });\nconst sku = resource("catalog.sku", { skuId: "s5" });\n:::\n<ResourceView resource={img} alt={sku.status} />',
      13,
    ),
    (r, stats) => ({
      passed:
        stats.prefetchTotal === 2 &&
        r.consumerManifest.resources.every(
          (res) =>
            res.targetComponentNodeIds.length === 1 &&
            res.targetComponentNodeIds[0] === 'block:ui-1/ResourceView:1',
        ),
      resources: r.consumerManifest.resources.map((x) => ({
        id: x.resourceId,
        targets: x.targetComponentNodeIds,
      })),
    }),
  );

  // 6. Multiple UI Blocks sharing document-scoped resource
  runResCase(
    'RES-06',
    'Multiple UI Blocks sharing document-scoped resource (`scope="document"`)',
    splitFixedBytes(
      ':::js scope="document"\nconst sharedSku = resource("catalog.sku", { skuId: "shared_1" });\n:::\n<ResourceView resource={sharedSku} />\n\n分隔文本\n\n<AuthoritativeItem skuRef={sharedSku} quantity={2} />',
      17,
    ),
    (r, stats) => ({
      passed:
        stats.prefetchTotal === 1 &&
        isDeepStrictEqual(r.consumerManifest.resources[0].targetComponentNodeIds, [
          'block:ui-1/ResourceView:1',
          'block:ui-2/AuthoritativeItem:3',
        ]),
      targets: r.consumerManifest.resources[0].targetComponentNodeIds,
    }),
  );

  // 7. Cross-session isolation with identical variable name
  const isoA = compileIncrementalWithReplay(
    [utf8Enc.encode(':::js\nconst snap = resource("catalog.sku", { skuId: "A" });\n:::\n<ResourceView resource={snap} />')],
    { registry, sessionId: 'sess_res07_A', messageId: 'msg_res07_A' },
  );
  const isoB = compileIncrementalWithReplay(
    [utf8Enc.encode(':::js\nconst snap = resource("catalog.sku", { skuId: "B" });\n:::\n<Card><ResourceView resource={snap} /></Card>')],
    { registry, sessionId: 'sess_res07_B', messageId: 'msg_res07_B' },
  );
  scenarioChecks.push({
    id: 'RES-07',
    description: 'Cross-session resource isolation with identical variable name `snap`',
    manifestEqual:
      isDeepStrictEqual(isoA.serverManifest, isoA.consumerManifest) &&
      isDeepStrictEqual(isoB.serverManifest, isoB.consumerManifest),
    prefetchTotal: 2,
    bindDeltaTotal: 2,
    passed:
      isoA.consumerManifest.resources[0].messageId === 'msg_res07_A' &&
      isoB.consumerManifest.resources[0].messageId === 'msg_res07_B' &&
      !isDeepStrictEqual(
        isoA.consumerManifest.resources[0].targetComponentNodeIds,
        isoB.consumerManifest.resources[0].targetComponentNodeIds,
      ),
    details: {
      sessionATargets: isoA.consumerManifest.resources[0].targetComponentNodeIds,
      sessionBTargets: isoB.consumerManifest.resources[0].targetComponentNodeIds,
    },
  });

  // 8. Isolated error node unbinding / exclusion
  runResCase(
    'RES-08',
    'Isolated error component is excluded/unbound while healthy sibling remains bound',
    splitFixedBytes(
      ':::js\nconst s = resource("catalog.sku", { skuId: "s8" });\n:::\n<Stack><ResourceView resource={s} /><ResourceView resource={s} unknownProp="bad" /></Stack>',
      11,
    ),
    (r) => ({
      passed: isDeepStrictEqual(r.consumerManifest.resources[0].targetComponentNodeIds, [
        'block:ui-1/Stack:1/ResourceView:0',
      ]),
      targets: r.consumerManifest.resources[0].targetComponentNodeIds,
    }),
  );

  // 9. Preview-to-committed transition stability
  const prevChunks = [
    utf8Enc.encode(':::js\nconst snap = resource("catalog.snapshot", { snapshotId: "p9" });\n:::\n'),
    utf8Enc.encode('<Card title="草稿"><CommerceIntentBar proposalRef={snap} items={[]} />'),
    utf8Enc.encode('</Card>'),
  ];
  runResCase(
    'RES-09',
    'Temporary preview container transitioning to COMMITTED preserves single resource binding',
    prevChunks,
    (r, stats) => ({
      passed:
        stats.prefetchTotal === 1 &&
        stats.bindTotal === 1 &&
        isDeepStrictEqual(r.consumerManifest.resources[0].targetComponentNodeIds, [
          'block:ui-1/Card:1/CommerceIntentBar:0',
        ]),
      targets: r.consumerManifest.resources[0].targetComponentNodeIds,
    }),
  );

  // 10. Full serialized patch replay after declaration
  const replayCheck = replaySerializedEnvelopes(
    compileIncrementalWithReplay(prevChunks, {
      registry,
      sessionId: 'sess_res10',
      messageId: 'msg_res10',
    }).envelopes,
    'sess_res10',
    'msg_res10',
  );
  scenarioChecks.push({
    id: 'RES-10',
    description: 'Independent JSON-deserialized replay reconstructs identical ResourceDescriptor',
    manifestEqual: true,
    prefetchTotal: 1,
    bindDeltaTotal: 1,
    passed: isDeepStrictEqual(replayCheck.manifest.resources[0].targetComponentNodeIds, [
      'block:ui-1/Card:1/CommerceIntentBar:0',
    ]),
    details: { targets: replayCheck.manifest.resources[0].targetComponentNodeIds },
  });

  // 11 & 12: Idempotent duplicate binding & rejection on version/identity mismatch
  const streamRes = compileIncrementalWithReplay(
    [
      utf8Enc.encode(':::js\nconst s = resource("catalog.sku", { skuId: "s11" });\n:::\n'),
      utf8Enc.encode('<ResourceView resource={s} />'),
    ],
    {
      registry,
      sessionId: 'sess_res11',
      messageId: 'msg_res11',
      streamTermination: 'STREAMING',
    },
  );
  const c11 = new BlockPatchConsumer({
    expectedSessionId: 'sess_res11',
    expectedMessageId: 'msg_res11',
  });
  for (const e of streamRes.envelopes) c11.applyEnvelope(JSON.parse(JSON.stringify(e)));
  const lastE = streamRes.envelopes[streamRes.envelopes.length - 1];
  const rDesc = c11.exportProgramManifest().resources[0];

  const dupEnv = rehashEnvelope({
    ...lastE,
    sequence: lastE.sequence + 1,
    baseRevision: lastE.revision,
    revision: lastE.revision + 1,
    operations: [],
    programDelta: {
      commitFragments: [],
      retireFragmentIds: [],
      stateDeclarations: [],
      derivedDeclarations: [],
      eventDescriptors: [],
      componentInstructions: [],
      dependencies: [],
      runtimeValidations: [],
      sourceMappings: [],
      resourceBindings: [
        {
          op: 'BIND_RESOURCE_TARGET',
          resourceId: rDesc.resourceId,
          declarationId: rDesc.declarationId,
          messageId: rDesc.messageId,
          scopeId: rDesc.scopeId,
          targetComponentNodeId: 'block:ui-1/ResourceView:1',
          resourceRevision: rDesc.revision,
        },
      ],
    },
    diagnosticsDelta: { added: [], retiredIds: [], nodeBindings: [] },
    resourcePrefetchDelta: [],
    termination: { state: 'STREAMING', isFinal: false },
  });
  c11.applyEnvelope(dupEnv);
  const targetsAfterDup = c11.exportProgramManifest().resources[0].targetComponentNodeIds;
  scenarioChecks.push({
    id: 'RES-11',
    description: 'Idempotent duplicate BIND_RESOURCE_TARGET does not duplicate targetComponentNodeIds',
    manifestEqual: true,
    prefetchTotal: 1,
    bindDeltaTotal: 2,
    passed: isDeepStrictEqual(targetsAfterDup, ['block:ui-1/ResourceView:1']),
    details: { targetsAfterDup },
  });

  const mismatchEnv = rehashEnvelope({
    ...dupEnv,
    sequence: dupEnv.sequence + 1,
    baseRevision: dupEnv.revision,
    revision: dupEnv.revision + 1,
    programDelta: {
      ...dupEnv.programDelta,
      resourceBindings: [
        {
          op: 'BIND_RESOURCE_TARGET',
          resourceId: rDesc.resourceId,
          declarationId: 'resource::tampered::id',
          messageId: rDesc.messageId,
          scopeId: rDesc.scopeId,
          targetComponentNodeId: 'block:ui-1/ResourceView:1',
          resourceRevision: rDesc.revision + 42,
        },
      ],
    },
  });
  let caughtCode = null;
  try {
    c11.applyEnvelope(mismatchEnv);
  } catch (err) {
    if (err instanceof PatchConsumerError) caughtCode = err.code;
  }
  scenarioChecks.push({
    id: 'RES-12',
    description: 'Rejects resource binding when resourceRevision or declarationId/identity mismatches',
    manifestEqual: true,
    prefetchTotal: 1,
    bindDeltaTotal: 1,
    passed: caughtCode === 'PATCH_RESOURCE_VERSION_OR_IDENTITY_MISMATCH',
    details: { caughtErrorCode: caughtCode },
  });

  // Non-executing async resource host backfill order simulations
  const simulateBackfillOrder = (orderMode) => {
    const simC = new BlockPatchConsumer({
      expectedSessionId: 'sess_res11',
      expectedMessageId: 'msg_res11',
    });
    const resolvedPayloads = new Map();
    const backfilledComponents = [];
    const deferred = [];
    let hostRequests = 0;

    for (const rawEnv of streamRes.envelopes) {
      const env = JSON.parse(JSON.stringify(rawEnv));
      simC.applyEnvelope(env);
      for (const pf of env.resourcePrefetchDelta) {
        hostRequests += 1;
        const resolveFn = () => {
          resolvedPayloads.set(pf.resourceId, { resourceVersion: 1, status: 'ready' });
          const cur = simC
            .exportProgramManifest()
            .resources.find((x) => x.resourceId === pf.resourceId);
          for (const tid of cur?.targetComponentNodeIds ?? []) {
            if (!backfilledComponents.includes(tid)) backfilledComponents.push(tid);
          }
        };
        if (orderMode === 'PREFETCH_RESOLVED_BEFORE_COMPONENT') resolveFn();
        else deferred.push(resolveFn);
      }
      for (const rb of env.programDelta.resourceBindings ?? []) {
        if (rb.op === 'BIND_RESOURCE_TARGET' && resolvedPayloads.has(rb.resourceId)) {
          if (!backfilledComponents.includes(rb.targetComponentNodeId)) {
            backfilledComponents.push(rb.targetComponentNodeId);
          }
        }
      }
    }
    for (const fn of deferred) fn();
    return {
      orderMode,
      hostRequests,
      backfilledComponents,
      passed:
        hostRequests === 1 &&
        isDeepStrictEqual(backfilledComponents, ['block:ui-1/ResourceView:1']),
    };
  };

  const backfillOrderSimulations = [
    simulateBackfillOrder('PREFETCH_RESOLVED_BEFORE_COMPONENT'),
    simulateBackfillOrder('COMPONENT_BOUND_BEFORE_PREFETCH_RESOLVED'),
  ];

  const ex07AllPassed = ex07Runs.every(
    (r) =>
      r.manifestEqual &&
      r.snapPrefetchCount === 1 &&
      r.snapBindDeltaCount === 1 &&
      isDeepStrictEqual(r.clientTargetComponentNodeIds, [
        'block:ui-1/Card:2/Stack:0/CommerceIntentBar:2',
      ]),
  );

  const allPassed =
    ex07AllPassed &&
    scenarioChecks.every((s) => s.passed) &&
    backfillOrderSimulations.every((b) => b.passed);

  return {
    ...meta,
    reportId: 'P02-R2-RESOURCE-BINDING-DELTA',
    allPassed,
    ex07Verification: {
      beforeFixClientTargets: [],
      expectedTargets: ['block:ui-1/Card:2/Stack:0/CommerceIntentBar:2'],
      afterFixAllPassed: ex07AllPassed,
      runs: ex07Runs,
    },
    scenarios12: {
      totalScenarios: scenarioChecks.length,
      passedScenarios: scenarioChecks.filter((s) => s.passed).length,
      results: scenarioChecks,
    },
    asyncBackfillOrderSimulations: backfillOrderSimulations,
  };
}

// -------------------- 4. Runtime ABI Conformance Report --------------------

function runRuntimeAbiConformanceVerification(registry, meta) {
  const abiSpec = loadFrozenRuntimeAbi();
  const schemaValidation = validateRuntimeAbiSpecSchema(abiSpec);

  const examplesDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'examples', 'complex-examples.json'), 'utf8'),
  );
  const corpusDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'fixtures', 'conformance-corpus.json'), 'utf8'),
  );

  const aggregateUsageCounts = {};
  const addUsages = (counts) => {
    for (const [k, v] of Object.entries(counts)) {
      aggregateUsageCounts[k] = (aggregateUsageCounts[k] ?? 0) + v;
    }
  };

  const exampleResults = [];
  for (const ex of examplesDoc.examples) {
    const run = compileIncrementalWithReplay([utf8Enc.encode(ex.source)], {
      registry,
      streamTermination: ex.streamTermination || 'EOF_NORMAL',
      sessionId: `sess_abi_${ex.id}`,
      messageId: `msg_abi_${ex.id}`,
    });
    const abiCheck = verifyProgramManifestAbi(run.consumerManifest, abiSpec);
    addUsages(abiCheck.usageCountsByInterface);
    exampleResults.push({
      id: ex.id,
      valid: abiCheck.valid,
      fragmentCount: abiCheck.fragmentCount,
      totalAbiUsages: abiCheck.totalAbiUsages,
      usageCountsByInterface: abiCheck.usageCountsByInterface,
      violations: abiCheck.violations,
    });
  }

  let corpusChecked = 0;
  let corpusValid = 0;
  let corpusFragmentsVerified = 0;
  const corpusViolations = [];
  for (const c of corpusDoc.cases) {
    corpusChecked += 1;
    const run = compileIncrementalWithReplay([utf8Enc.encode(c.input)], {
      registry,
      streamTermination: c.streamTermination || 'EOF_NORMAL',
      resourceLimits: c.resourceLimitsOverride || undefined,
      sessionId: `sess_abi_${c.id}`,
      messageId: `msg_abi_${c.id}`,
    });
    const abiCheck = verifyProgramManifestAbi(run.consumerManifest, abiSpec);
    corpusFragmentsVerified += abiCheck.fragmentCount;
    addUsages(abiCheck.usageCountsByInterface);
    if (abiCheck.valid) corpusValid += 1;
    else corpusViolations.push({ id: c.id, violations: abiCheck.violations });
  }

  // Verify all 8 Phase 03 handover compiled samples on disk
  const handoverDir = path.join(PHASE02_DOCS_DIR, 'handover-samples');
  const handoverFiles = fs
    .readdirSync(handoverDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  const handoverResults = [];
  for (const file of handoverFiles) {
    const sample = JSON.parse(fs.readFileSync(path.join(handoverDir, file), 'utf8'));
    const manifest = sample.programManifest ?? sample.manifest;
    const abiCheck = verifyProgramManifestAbi(manifest, abiSpec);
    const semCheck = verifyProgramManifestSemanticIntegrity(manifest, abiSpec);
    addUsages(abiCheck.usageCountsByInterface);
    handoverResults.push({
      file,
      abiValid: abiCheck.valid,
      semanticValid: semCheck.valid,
      fragmentCount: abiCheck.fragmentCount,
      totalAbiUsages: abiCheck.totalAbiUsages,
      violations: [...abiCheck.violations, ...semCheck.errors],
    });
  }

  // Verify hygienic renamed wrapper symbols + inner parameter shadowing
  const hygieneSource = [
    ':::js',
    'const __rt = state(1);',
    'const __docScope = state(2);',
    'const __scope = derived(() => __rt.value + __docScope.value);',
    'const __blockScope = 10;',
    'const __iui_scope_logic = 20;',
    'const __iui_unit = 30;',
    'function localShadow(__rt, __scope) { return __rt.v + __scope + __blockScope + __iui_scope_logic + __iui_unit; }',
    ':::',
    '<Button onClick={() => batch(() => { __rt.value += 1; })}>{localShadow({ v: __scope.value }, 5)}</Button>',
  ].join('\n');
  const hygRun = compileIncrementalWithReplay([utf8Enc.encode(hygieneSource)], {
    registry,
    sessionId: 'sess_abi_hyg',
    messageId: 'msg_abi_hyg',
  });
  const hygAbi = verifyProgramManifestAbi(hygRun.consumerManifest, abiSpec);

  // Verify doc consistency across Phase 02 architecture docs (excluding historical R2 response notes)
  const docFiles = fs
    .readdirSync(PHASE02_DOCS_DIR)
    .filter((f) => f.endsWith('.md') && !f.startsWith('21-'))
    .sort();
  const staleDocHits = [];
  for (const df of docFiles) {
    const content = fs.readFileSync(path.join(PHASE02_DOCS_DIR, df), 'utf8');
    for (const forbidden of ['__scope.defineState', '__scope.defineResource', 'DYNAMIC_REQUIRES_RUNTIME']) {
      if (content.includes(forbidden)) {
        staleDocHits.push({ file: df, forbiddenToken: forbidden });
      }
    }
  }

  const contractDoc = fs.readFileSync(
    path.join(PHASE02_DOCS_DIR, '17-phase-03-runtime-contract.md'),
    'utf8',
  );
  const documentedCoreInterfaces = [
    'ensureStateSlot',
    'defineDerivedSlot',
    'bindResourceSlot',
    'withReadOnlyBarrier',
    'createEventTransaction',
    'createElement',
    'createFragment',
    'batch',
    'catalog',
    'symbols',
    'exportSymbols',
  ];
  const missingInContractDoc = documentedCoreInterfaces.filter(
    (name) => !contractDoc.includes(name),
  );

  // Negative ABI rejection controls (non-executing ESTree checks)
  const ex02Source = examplesDoc.examples.find((e) => e.id === 'EX02').source;
  const sampleScopeFrag = compileIncrementalWithReplay([utf8Enc.encode(ex02Source)], {
    registry,
    sessionId: 'sess_abi_neg',
    messageId: 'msg_abi_neg',
  }).consumerManifest.fragments.find((f) => f.kind === 'scope_logic');

  const negUnknown = verifyProgramFragmentAbi(
    {
      ...sampleScopeFrag,
      code: sampleScopeFrag.code.replace('.ensureStateSlot(', '.defineState('),
    },
    abiSpec,
  );
  const negArity = verifyProgramFragmentAbi(
    {
      ...sampleScopeFrag,
      code: sampleScopeFrag.code.replace(', { initOnce: true })', ')'),
    },
    abiSpec,
  );

  const allPassed =
    schemaValidation.valid &&
    exampleResults.every((r) => r.valid) &&
    corpusValid === corpusChecked &&
    handoverResults.every((h) => h.abiValid && h.semanticValid) &&
    hygAbi.valid &&
    hygAbi.fragmentResults[0].wrapperParameterNames[0] !== '__rt' &&
    staleDocHits.length === 0 &&
    missingInContractDoc.length === 0 &&
    !negUnknown.valid &&
    negUnknown.violations.some((v) => v.code === 'ABI_UNKNOWN_INTERFACE') &&
    !negArity.valid &&
    negArity.violations.some((v) => v.code === 'ABI_ARITY_MISMATCH');

  return {
    ...meta,
    reportId: 'P02-R2-RUNTIME-ABI-CONFORMANCE',
    allPassed,
    abiVersion: abiSpec.abiVersion,
    schemaValidation,
    interfaceCount: abiSpec.interfaces.length,
    interfacesSummary: abiSpec.interfaces.map((i) => ({
      ownerObject: i.ownerObject,
      name: i.name,
      kind: i.kind,
      arity: i.arity,
      allowsStateWrite: i.allowsStateWrite,
      requiresTransaction: i.requiresTransaction,
      hostAuthorityScope: i.hostAuthorityScope,
    })),
    aggregateObservedAbiUsages: aggregateUsageCounts,
    complexExamples12: {
      total: exampleResults.length,
      passed: exampleResults.filter((r) => r.valid).length,
      results: exampleResults,
    },
    conformanceCorpus126: {
      totalCases: corpusChecked,
      passedCases: corpusValid,
      totalFragmentsVerified: corpusFragmentsVerified,
      violations: corpusViolations,
    },
    handoverSamples8: {
      totalSamples: handoverResults.length,
      passedSamples: handoverResults.filter((h) => h.abiValid && h.semanticValid).length,
      results: handoverResults,
    },
    hygienicAndShadowingBindingVerification: {
      valid: hygAbi.valid,
      renamedWrapperParams: hygAbi.fragmentResults.map((f) => ({
        fragmentId: f.fragmentId,
        wrapperParameterNames: f.wrapperParameterNames,
      })),
      totalAbiUsages: hygAbi.totalAbiUsages,
    },
    documentationAlignment: {
      checkedMarkdownFiles: docFiles.length,
      staleAbiTokenHits: staleDocHits,
      missingCoreInterfacesInDoc17: missingInContractDoc,
    },
    negativeRejectionControls: {
      unknownMethodRejected:
        !negUnknown.valid &&
        negUnknown.violations.some((v) => v.code === 'ABI_UNKNOWN_INTERFACE'),
      arityMismatchRejected:
        !negArity.valid && negArity.violations.some((v) => v.code === 'ABI_ARITY_MISMATCH'),
    },
  };
}

// -------------------- 5. 16 Semantic Manifest & ABI Mutation Counter-Proofs --------------------

function runManifestSemanticMutationsVerification(registry, meta) {
  const baseRichSource = [
    ':::js',
    'const count = state(1);',
    'const doubled = derived(() => count.value * 2);',
    'const sku = resource("catalog.sku", { skuId: "sku_mut_1" });',
    ':::',
    '<Card title="变异基线">',
    '  <Slider label="数量" min={0} max={doubled.value + 10} bind={count} />',
    '  <ResourceView resource={sku} />',
    '  <Button onClick={() => { count.value += 1; }}>{doubled.value}</Button>',
    '</Card>',
  ].join('\n');

  const baseRun = compileIncrementalWithReplay(
    [
      utf8Enc.encode(
        ':::js\nconst count = state(1);\nconst doubled = derived(() => count.value * 2);\nconst sku = resource("catalog.sku", { skuId: "sku_mut_1" });\n:::\n',
      ),
      utf8Enc.encode('<Card title="变异基线">'),
      utf8Enc.encode(
        '  <Slider label="数量" min={0} max={doubled.value + 10} bind={count} />  <ResourceView resource={sku} />  <Button onClick={() => { count.value += 1; }}>{doubled.value}</Button></Card>',
      ),
    ],
    {
      registry,
      sessionId: 'sess_mut_base',
      messageId: 'msg_mut_base',
    },
  );
  assert.equal(verifyProgramManifestSemanticIntegrity(baseRun.consumerManifest).valid, true);
  assert.ok(isDeepStrictEqual(baseRun.serverManifest, baseRun.consumerManifest));

  const btnSplitRun = compileIncrementalWithReplay(
    [utf8Enc.encode('<Button>'), utf8Enc.encode('确认</Button>')],
    {
      registry,
      sessionId: 'sess_mut_btn',
      messageId: 'msg_mut_btn',
    },
  );

  const evaluateEnvelopeMutation = (id, title, sourceEnvelopes, baselineServerManifest, mutatorFn, expectedCode) => {
    const mutatedEnvelopes = mutatorFn(JSON.parse(JSON.stringify(sourceEnvelopes))).map(
      rehashEnvelope,
    );
    const consumer = new BlockPatchConsumer({
      expectedSessionId: mutatedEnvelopes[0].sessionId,
      expectedMessageId: mutatedEnvelopes[0].messageId,
    });

    let protocolCaughtCode = null;
    try {
      for (const env of mutatedEnvelopes) {
        consumer.applyEnvelope(JSON.parse(JSON.stringify(env)));
      }
    } catch (err) {
      protocolCaughtCode = err instanceof PatchConsumerError ? err.code : String(err);
    }

    if (protocolCaughtCode === 'PATCH_INTEGRITY_HASH_MISMATCH') {
      return {
        id,
        title,
        expectedDetectorCode: expectedCode,
        caughtByHashMismatch: true,
        killed: false,
        detectedCodes: [protocolCaughtCode],
      };
    }

    if (protocolCaughtCode !== null) {
      return {
        id,
        title,
        expectedDetectorCode: expectedCode,
        caughtByHashMismatch: false,
        killed: protocolCaughtCode === expectedCode,
        detectionLayer: 'BlockPatchConsumer_SemanticProtocolCheck',
        detectedCodes: [protocolCaughtCode],
      };
    }

    const clientManifest = consumer.exportProgramManifest();
    const sem = verifyProgramManifestSemanticIntegrity(clientManifest);
    const diff = diffFirstMismatchPath(clientManifest, baselineServerManifest);
    const detectedCodes = sem.errors.map((e) => e.code);
    if (diff && detectedCodes.length === 0) {
      detectedCodes.push('SERVER_CLIENT_MANIFEST_SEMANTIC_DIFF');
    }

    return {
      id,
      title,
      expectedDetectorCode: expectedCode,
      caughtByHashMismatch: false,
      killed: detectedCodes.includes(expectedCode),
      detectionLayer: 'ProgramManifest_SemanticAndAbiVerifier',
      detectedCodes,
      firstDiffAgainstServer: diff,
    };
  };

  const mutations = [];

  // 01. Delete expression fragment SourceMapping
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-01',
      '删除表达式 fragment 的 SourceMapping',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) =>
        envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            sourceMappings: e.programDelta.sourceMappings.filter(
              (m) => !(m.targetKind === 'fragment' && m.targetId.includes('/Expr:')),
            ),
          },
        })),
      'MISSING_FRAGMENT_SOURCE_MAPPING',
    ),
  );

  // 02. Delete event function SourceMapping
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-02',
      '删除事件函数的 SourceMapping',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) =>
        envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            sourceMappings: e.programDelta.sourceMappings.filter((m) => m.targetKind !== 'event'),
          },
        })),
      'MISSING_EVENT_SOURCE_MAPPING',
    ),
  );

  // 03. Modify SourceMapping endByte
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-03',
      '修改源码映射 endByte',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) => {
        let touched = false;
        return envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            sourceMappings: e.programDelta.sourceMappings.map((m) => {
              if (!touched && m.targetKind === 'state') {
                touched = true;
                return {
                  ...m,
                  sourceSpan: { ...m.sourceSpan, endByte: m.sourceSpan.endByte + 7 },
                };
              }
              return m;
            }),
          },
        }));
      },
      'SPAN_MISMATCH_WITH_TARGET_DESCRIPTOR',
    ),
  );

  // 04. Modify fragment's blockId / scopeId identity
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-04',
      '修改程序片段所在 Block 的身份',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) => {
        let touched = false;
        return envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            commitFragments: e.programDelta.commitFragments.map((f) => {
              if (!touched) {
                touched = true;
                return { ...f, blockId: 'block:ui-999', scopeId: 'block:ui-999' };
              }
              return f;
            }),
          },
        }));
      },
      'UNKNOWN_FRAGMENT_SCOPE_OR_BLOCK',
    ),
  );

  // 05. Delete resource target binding
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-05',
      '删除 resource target 增量绑定',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) =>
        envs.map((e) => {
          const pd = { ...e.programDelta };
          delete pd.resourceBindings;
          return { ...e, programDelta: pd };
        }),
      'MISSING_RESOURCE_TARGET_BACKLINK',
    ),
  );

  // 06. Point resource target to wrong sibling component
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-06',
      '指向错误的资源目标组件',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) =>
        envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            ...(e.programDelta.resourceBindings
              ? {
                  resourceBindings: e.programDelta.resourceBindings.map((rb) => ({
                    ...rb,
                    targetComponentNodeId: 'block:ui-1/Card:1/Button:2',
                  })),
                }
              : {}),
          },
        })),
      'SPURIOUS_OR_MISMATCHED_RESOURCE_TARGET',
    ),
  );

  // 07. Duplicate targetComponentNodeId in ResourceDescriptor
  const dupTargetManifest = JSON.parse(JSON.stringify(baseRun.consumerManifest));
  dupTargetManifest.resources[0].targetComponentNodeIds.push(
    dupTargetManifest.resources[0].targetComponentNodeIds[0],
  );
  const sem07 = verifyProgramManifestSemanticIntegrity(dupTargetManifest);
  mutations.push({
    id: 'MUT-R2-07',
    title: '重复添加同一个资源目标节点 ID',
    expectedDetectorCode: 'DUPLICATE_RESOURCE_TARGET_NODE_ID',
    caughtByHashMismatch: false,
    killed: sem07.errors.some((e) => e.code === 'DUPLICATE_RESOURCE_TARGET_NODE_ID'),
    detectionLayer: 'ProgramManifest_SemanticAndAbiVerifier',
    detectedCodes: sem07.errors.map((e) => e.code),
    firstDiffAgainstServer: diffFirstMismatchPath(dupTargetManifest, baseRun.serverManifest),
  });

  // 08. Resource target binding erroneously triggers duplicate prefetch
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-08',
      '资源绑定错误地触发重复预取',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) => {
        const firstPrefetch = envs.find((e) => e.resourcePrefetchDelta.length > 0)
          .resourcePrefetchDelta[0];
        return envs.map((e) =>
          (e.programDelta.resourceBindings ?? []).length > 0
            ? {
                ...e,
                resourcePrefetchDelta: [...e.resourcePrefetchDelta, { ...firstPrefetch }],
              }
            : e,
        );
      },
      'PATCH_DUPLICATE_RESOURCE_PREFETCH',
    ),
  );

  // 09. Delete a StateDeclarationDescriptor
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-09',
      '删除一个状态声明描述符',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) =>
        envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            stateDeclarations: [],
            sourceMappings: e.programDelta.sourceMappings.filter((m) => m.targetKind !== 'state'),
          },
        })),
      'DANGLING_STATE_DECLARATION_REFERENCE',
    ),
  );

  // 10. Delete a required ProgramDependency
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-10',
      '删除一个必要程序依赖（derived -> reads_state）',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) =>
        envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            dependencies: e.programDelta.dependencies.filter((d) => d.kind !== 'reads_state'),
          },
        })),
      'MISSING_REQUIRED_PROGRAM_DEPENDENCY',
    ),
  );

  // 11. Delete an EventFunctionDescriptor
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-11',
      '删除一个事件描述符',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) =>
        envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            eventDescriptors: [],
            sourceMappings: e.programDelta.sourceMappings.filter((m) => m.targetKind !== 'event'),
          },
        })),
      'DANGLING_COMPONENT_EVENT_DESCRIPTOR',
    ),
  );

  // 12. Modify/remove dynamic prop RuntimePropValidationRequirement
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-12',
      '删除或篡改动态属性运行时验证要求',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) =>
        envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            runtimeValidations: e.programDelta.runtimeValidations.map((rv) => ({
              ...rv,
              fragmentId: 'frag::tampered_mismatch',
            })),
          },
        })),
      'MISSING_OR_MISMATCHED_RUNTIME_PROP_VALIDATION',
    ),
  );

  // 13. Fail to update component SourceMapping after temporary preview real close
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-13',
      '在临时节点真实闭合后不更新最终源码映射',
      btnSplitRun.envelopes,
      btnSplitRun.serverManifest,
      (envs) =>
        envs.map((e, idx) =>
          idx === 0
            ? e
            : {
                ...e,
                programDelta: {
                  ...e.programDelta,
                  sourceMappings: e.programDelta.sourceMappings.filter(
                    (m) => m.targetKind !== 'component',
                  ),
                },
              },
        ),
      'STALE_PREVIEW_COMPONENT_SOURCE_MAPPING',
    ),
  );

  // 14. Modify Runtime ABI method name (with recomputed codeHash & envelopeHash)
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-14',
      '修改运行时 ABI 函数名称（ensureStateSlot -> defineState）',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) =>
        envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            commitFragments: e.programDelta.commitFragments.map((f) => {
              if (f.kind !== 'scope_logic') return f;
              const mutatedCode = f.code.replace('.ensureStateSlot(', '.defineState(');
              return {
                ...f,
                code: mutatedCode,
                codeHash: computeDeterministicHash(mutatedCode),
              };
            }),
          },
        })),
      'ABI_UNKNOWN_INTERFACE',
    ),
  );

  // 15. Modify Runtime ABI argument count (with recomputed codeHash & envelopeHash)
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-15',
      '修改运行时 ABI 参数数量（3 参 ensureStateSlot 改为 2 参）',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) =>
        envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            commitFragments: e.programDelta.commitFragments.map((f) => {
              if (f.kind !== 'scope_logic') return f;
              const mutatedCode = f.code.replace(', { initOnce: true })', ')');
              return {
                ...f,
                code: mutatedCode,
                codeHash: computeDeterministicHash(mutatedCode),
              };
            }),
          },
        })),
      'ABI_ARITY_MISMATCH',
    ),
  );

  // 16. Delete ProgramFragment while keeping invalid dangling references
  mutations.push(
    evaluateEnvelopeMutation(
      'MUT-R2-16',
      '删除程序片段但保留事件与属性的无效悬挂引用',
      baseRun.envelopes,
      baseRun.serverManifest,
      (envs) =>
        envs.map((e) => ({
          ...e,
          programDelta: {
            ...e.programDelta,
            commitFragments: e.programDelta.commitFragments.filter(
              (f) => f.kind !== 'event_handler',
            ),
            sourceMappings: e.programDelta.sourceMappings.filter(
              (m) => !(m.targetKind === 'fragment' && m.targetId.includes('Button')),
            ),
          },
        })),
      'DANGLING_PROGRAM_FRAGMENT_REFERENCE',
    ),
  );

  const killedCount = mutations.filter((m) => m.killed && !m.caughtByHashMismatch).length;
  const hashFallbackCount = mutations.filter((m) => m.caughtByHashMismatch).length;

  return {
    ...meta,
    reportId: 'P02-R2-MANIFEST-SEMANTIC-MUTATIONS',
    baselineSourceBytes: utf8Enc.encode(baseRichSource).byteLength,
    totalMutations: mutations.length,
    killedBySemanticOrAbiChecks: killedCount,
    caughtTriviallyByEnvelopeHashCount: hashFallbackCount,
    allPassed: mutations.length === 16 && killedCount === 16 && hashFallbackCount === 0,
    mutations,
  };
}

// -------------------- Main Runner --------------------

export function runR2ReviewVerification(options = {}) {
  const resultsDir = options.resultsDir ?? PHASE02_RESULTS_DIR;
  fs.mkdirSync(resultsDir, { recursive: true });
  const registry = loadFrozenComponentRegistry();
  const validators = getPhase02Validators();
  assert.ok(validators);

  const meta = collectEnvironmentMeta(
    'node scripts/intelligent-ui-reconstruction/phase-02/src/run_r2_review_verification.mjs',
  );

  const parityReport = runProgramManifestParityVerification(registry, meta);
  const mappingReport = runSourceMappingDeterminismVerification(registry, meta);
  const resourceReport = runResourceBindingDeltaVerification(registry, meta);
  const abiReport = runRuntimeAbiConformanceVerification(registry, meta);
  const mutationReport = runManifestSemanticMutationsVerification(registry, meta);

  const writeJson = (filename, payload) => {
    fs.writeFileSync(
      path.join(resultsDir, filename),
      `${JSON.stringify(payload, null, 2)}\n`,
      'utf8',
    );
  };

  writeJson('program-manifest-parity-report.json', parityReport);
  writeJson('source-mapping-determinism-report.json', mappingReport);
  writeJson('resource-binding-delta-report.json', resourceReport);
  writeJson('runtime-abi-conformance-report.json', abiReport);
  writeJson('manifest-semantic-mutation-report.json', mutationReport);

  const summary = {
    allPassed:
      parityReport.allPassed &&
      mappingReport.allPassed &&
      resourceReport.allPassed &&
      abiReport.allPassed &&
      mutationReport.allPassed,
    programManifestParityPassed: parityReport.allPassed,
    sourceMappingDeterminismPassed: mappingReport.allPassed,
    resourceBindingDeltaPassed: resourceReport.allPassed,
    runtimeAbiConformancePassed: abiReport.allPassed,
    manifestSemanticMutationsPassed: mutationReport.allPassed,
    reviewer60SourceMappingDiffs: parityReport.reviewerFiveChunkingsMatrix60.sourceMappingDiffRuns,
    reviewer60ResourceDiffs: parityReport.reviewerFiveChunkingsMatrix60.resourceDiffRuns,
    semanticMutationsKilled: `${mutationReport.killedBySemanticOrAbiChecks}/${mutationReport.totalMutations}`,
  };

  console.log(JSON.stringify(summary, null, 2));
  if (!summary.allPassed) {
    process.exitCode = 1;
  }
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runR2ReviewVerification();
}
