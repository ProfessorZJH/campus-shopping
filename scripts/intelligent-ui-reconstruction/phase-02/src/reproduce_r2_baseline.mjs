/**
 * Phase 02 Round 2 (R2) Independent Review Baseline Reproduction Harness.
 *
 * Executed FIRST on unmodified R2 review baseline HEAD `1452f32caf6a5e2a127629d622ebf750e1ed67dc`
 * (`--capture-baseline`) to verify and archive the exact pre-remediation discrepancies:
 *   - 12 frozen complex examples x 5 chunkings (whole, single_byte, unicode_char, 7B, 31B) = 60 JSON-serialized replays:
 *       * AST parity: 60 / 60
 *       * ProgramManifest.sourceMappings length discrepancies: 50 / 60
 *       * ProgramManifest.resources targetComponentNodeIds discrepancies: 5 / 60 (EX07)
 *   - P02-R2-01 minimal repro: `:::js const x=state(1); :::<Text>{x.value}</Text>` -> server 4 vs client 3 mappings
 *   - P02-R2-02 EX07 resource target binding loss: server `["block:ui-1/Card:2/Stack:0/CommerceIntentBar:2"]` vs client `[]`
 *   - P02-R2-03 `<Button>确认</Button>` cross-chunking component sourceMapping span drift: `[0, 23)` vs `[0, 8)`
 *   - P02-R2-04 doc vs compiler ABI drift (`__scope.defineState` vs `__rt.ensureStateSlot`)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  BlockPatchConsumer,
  createCompilerSession,
  loadFrozenComponentRegistry,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import {
  collectEnvironmentMeta,
  PHASE01_DOCS_DIR,
  PHASE02_DOCS_DIR,
  PHASE02_RESULTS_DIR,
} from './common.mjs';

const __filename = fileURLToPath(import.meta.url);
const utf8Enc = new TextEncoder();

export function buildR2FiveChunkings(sourceText) {
  const fullBytes = utf8Enc.encode(sourceText);

  const singleByte = [];
  for (let i = 0; i < fullBytes.length; i += 1) {
    singleByte.push(fullBytes.subarray(i, i + 1));
  }

  const unicodeChar = Array.from(sourceText).map((cp) => utf8Enc.encode(cp));

  const sliceN = (n) => {
    const out = [];
    for (let i = 0; i < fullBytes.length; i += n) {
      out.push(fullBytes.subarray(i, Math.min(fullBytes.length, i + n)));
    }
    return out;
  };

  return {
    whole: [fullBytes],
    single_byte: singleByte,
    unicode_char: unicodeChar,
    fixed_7B: sliceN(7),
    fixed_31B: sliceN(31),
  };
}

export function runSerializedSessionAndConsumer(sourceText, chunks, sessionId, messageId, registry) {
  const session = createCompilerSession(
    {
      sessionId,
      messageId,
      conversationId: 'conv_r2_repro',
      tenantId: 'campus_r2',
    },
    registry,
  );
  const consumer = new BlockPatchConsumer({
    expectedSessionId: sessionId,
    expectedMessageId: messageId,
  });

  const envelopes = [];
  for (const chunk of chunks) {
    const delta = session.pushBytes(chunk);
    if (delta.envelope) envelopes.push(delta.envelope);
  }
  const fin = session.finish('EOF_NORMAL');
  if (fin.envelope) envelopes.push(fin.envelope);

  // Strict JSON serialization boundary per Section 1 & Section 7
  for (const env of envelopes) {
    const received = JSON.parse(JSON.stringify(env));
    consumer.applyEnvelope(received);
  }

  const serverAst = session.exportAstSnapshot();
  const clientAst = consumer.exportCanonicalAst();
  const serverManifest = session.exportProgramSnapshot();
  const clientManifest = consumer.exportProgramManifest();
  session.dispose();

  return {
    envelopeCount: envelopes.length,
    serverAst,
    clientAst,
    serverManifest,
    clientManifest,
    astEqual: isDeepStrictEqual(serverAst, clientAst),
  };
}

export function runR2Reproduction() {
  const registry = loadFrozenComponentRegistry();
  const examplesFile = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'examples', 'complex-examples.json'), 'utf8'),
  );
  const examples = examplesFile.examples;

  let totalRuns = 0;
  let astEqualCount = 0;
  let sourceMappingLengthDiffCount = 0;
  let sourceMappingContentDiffCount = 0;
  let resourceTargetDiffCount = 0;
  let resourceFullDiffCount = 0;

  const perExampleSummary = {};

  for (const ex of examples) {
    const chunkings = buildR2FiveChunkings(ex.source);
    const modeDetails = {};
    for (const [modeName, chunks] of Object.entries(chunkings)) {
      totalRuns += 1;
      const r = runSerializedSessionAndConsumer(
        ex.source,
        chunks,
        `s_${ex.id}_${modeName}`,
        `m_${ex.id}`,
        registry,
      );
      if (r.astEqual) astEqualCount += 1;

      const sMapLen = r.serverManifest.sourceMappings.length;
      const cMapLen = r.clientManifest.sourceMappings.length;
      if (sMapLen !== cMapLen) sourceMappingLengthDiffCount += 1;
      if (!isDeepStrictEqual(r.serverManifest.sourceMappings, r.clientManifest.sourceMappings)) {
        sourceMappingContentDiffCount += 1;
      }

      const sTargets = r.serverManifest.resources.map((x) => ({
        id: x.resourceId,
        targets: x.targetComponentNodeIds,
      }));
      const cTargets = r.clientManifest.resources.map((x) => ({
        id: x.resourceId,
        targets: x.targetComponentNodeIds,
      }));
      if (!isDeepStrictEqual(sTargets, cTargets)) resourceTargetDiffCount += 1;
      if (!isDeepStrictEqual(r.serverManifest.resources, r.clientManifest.resources)) {
        resourceFullDiffCount += 1;
      }

      modeDetails[modeName] = {
        astEqual: r.astEqual,
        serverSourceMappings: sMapLen,
        clientSourceMappings: cMapLen,
        serverResourceTargets: sTargets,
        clientResourceTargets: cTargets,
      };
    }
    perExampleSummary[ex.id] = modeDetails;
  }

  // P02-R2-01 minimal counterexample
  const p02_r2_01_src = ':::js const x=state(1); :::<Text>{x.value}</Text>';
  const r201 = runSerializedSessionAndConsumer(
    p02_r2_01_src,
    [utf8Enc.encode(p02_r2_01_src)],
    's_r201',
    'm_r201',
    registry,
  );
  const clientTargetIds = new Set(r201.clientManifest.sourceMappings.map((m) => `${m.targetKind}:${m.targetId}`));
  const missingMappingsInR201 = r201.serverManifest.sourceMappings.filter(
    (m) => !clientTargetIds.has(`${m.targetKind}:${m.targetId}`),
  );

  // P02-R2-03 minimal counterexample: `<Button>确认</Button>` whole vs 2-chunk split
  const btnSrc = '<Button>确认</Button>';
  const btnWhole = runSerializedSessionAndConsumer(
    btnSrc,
    [utf8Enc.encode(btnSrc)],
    's_btn_whole',
    'm_btn',
    registry,
  );
  const btnSplit = runSerializedSessionAndConsumer(
    btnSrc,
    [utf8Enc.encode('<Button>'), utf8Enc.encode('确认</Button>')],
    's_btn_split',
    'm_btn',
    registry,
  );

  const contractDocText = fs.readFileSync(
    path.join(PHASE02_DOCS_DIR, '17-phase-03-runtime-contract.md'),
    'utf8',
  );

  return {
    ...collectEnvironmentMeta(
      'node scripts/intelligent-ui-reconstruction/phase-02/src/reproduce_r2_baseline.mjs',
    ),
    sixtyRunReplayAudit: {
      totalRuns,
      astEqualCount,
      sourceMappingLengthDiffCount,
      sourceMappingContentDiffCount,
      resourceTargetDiffCount,
      resourceFullDiffCount,
      perExampleWholeModeCounts: Object.fromEntries(
        Object.entries(perExampleSummary).map(([id, m]) => [
          id,
          `${m.whole.serverSourceMappings} / ${m.whole.clientSourceMappings}`,
        ]),
      ),
      perExampleSummary,
    },
    P02_R2_01_minimalCounterexample: {
      input: p02_r2_01_src,
      serverSourceMappingCount: r201.serverManifest.sourceMappings.length,
      clientSourceMappingCount: r201.clientManifest.sourceMappings.length,
      missingMappingsOnClient: missingMappingsInR201,
    },
    P02_R2_02_ex07ResourceTargets: {
      serverResources: perExampleSummary.EX07?.whole?.serverResourceTargets ?? [],
      clientResources: perExampleSummary.EX07?.whole?.clientResourceTargets ?? [],
    },
    P02_R2_03_buttonCrossChunkSourceSpan: {
      input: btnSrc,
      wholeAstButtonSpan: btnWhole.serverAst.children[0].sourceSpan,
      splitAstButtonSpan: btnSplit.serverAst.children[0].sourceSpan,
      wholeManifestComponentMappings: btnWhole.serverManifest.sourceMappings.filter(
        (m) => m.targetKind === 'component',
      ),
      splitManifestComponentMappings: btnSplit.serverManifest.sourceMappings.filter(
        (m) => m.targetKind === 'component',
      ),
      splitClientComponentMappings: btnSplit.clientManifest.sourceMappings.filter(
        (m) => m.targetKind === 'component',
      ),
      wholeComponentInstructions: btnWhole.serverManifest.componentInstructions.map((c) => ({
        nodeId: c.nodeId,
        sourceSpan: c.sourceSpan,
      })),
      splitComponentInstructions: btnSplit.serverManifest.componentInstructions.map((c) => ({
        nodeId: c.nodeId,
        sourceSpan: c.sourceSpan,
      })),
    },
    P02_R2_04_abiDocDrift: {
      contractDocContainsDefineState: contractDocText.includes('__scope.defineState'),
      contractDocContainsDefineResource: contractDocText.includes('__scope.defineResource'),
      contractDocContainsDynamicRequiresRuntime: contractDocText.includes('DYNAMIC_REQUIRES_RUNTIME'),
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const captureBaseline = process.argv.includes('--capture-baseline');
  const report = runR2Reproduction();
  if (captureBaseline) {
    fs.mkdirSync(PHASE02_RESULTS_DIR, { recursive: true });
    const outPath = path.join(PHASE02_RESULTS_DIR, 'r2-baseline-reproduction-1452f32c.json');
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  console.log(
    JSON.stringify(
      {
        gitHeadSha: report.gitHeadSha,
        sixtyRunSummary: {
          totalRuns: report.sixtyRunReplayAudit.totalRuns,
          astEqualCount: report.sixtyRunReplayAudit.astEqualCount,
          sourceMappingLengthDiffCount: report.sixtyRunReplayAudit.sourceMappingLengthDiffCount,
          resourceTargetDiffCount: report.sixtyRunReplayAudit.resourceTargetDiffCount,
          perExampleWholeModeCounts: report.sixtyRunReplayAudit.perExampleWholeModeCounts,
        },
        P02_R2_01: report.P02_R2_01_minimalCounterexample,
        P02_R2_02: report.P02_R2_02_ex07ResourceTargets,
        P02_R2_03: report.P02_R2_03_buttonCrossChunkSourceSpan,
        P02_R2_04: report.P02_R2_04_abiDocDrift,
      },
      null,
      2,
    ),
  );
}
