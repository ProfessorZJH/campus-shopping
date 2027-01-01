import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import {
  BlockPatchConsumer,
  PatchConsumerError,
  computeEnvelopeHash,
  createCompilerSession,
  loadFrozenComponentRegistry,
  loadFrozenRuntimeAbi,
  validateRuntimeAbiSpecSchema,
  verifyProgramFragmentAbi,
  verifyProgramManifestAbi,
  type BlockPatchEnvelope,
  type ProgramManifest,
  type StreamTermination,
  type TerminationReason,
} from '../src/index.js';

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

function splitUnicodeChars(source: string): Uint8Array[] {
  return Array.from(source).map((ch) => utf8Enc.encode(ch));
}

function splitFixedBytes(source: string, size: number): Uint8Array[] {
  const bytes = utf8Enc.encode(source);
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) {
    out.push(bytes.subarray(i, Math.min(bytes.length, i + size)));
  }
  return out.length > 0 ? out : [new Uint8Array(0)];
}

function compileAndReplayJson(
  chunks: readonly Uint8Array[],
  opts: {
    sessionId: string;
    messageId: string;
    conversationId?: string;
    termination?: StreamTermination;
  },
): {
  serverAst: ReturnType<ReturnType<typeof createCompilerSession>['exportAstSnapshot']>;
  clientAst: ReturnType<BlockPatchConsumer['exportCanonicalAst']>;
  serverManifest: ProgramManifest;
  clientManifest: ProgramManifest;
  envelopes: BlockPatchEnvelope[];
} {
  const registry = loadFrozenComponentRegistry();
  const term = opts.termination ?? 'EOF_NORMAL';
  const session = createCompilerSession(
    {
      sessionId: opts.sessionId,
      messageId: opts.messageId,
      conversationId: opts.conversationId ?? `conv_${opts.messageId}`,
    },
    registry,
  );
  const consumer = new BlockPatchConsumer({
    expectedSessionId: opts.sessionId,
    expectedMessageId: opts.messageId,
  });
  const envelopes: BlockPatchEnvelope[] = [];

  let exactJsonBytesSum = 0;
  for (const chunk of chunks) {
    const d = session.pushBytes(chunk);
    if (d.envelope) {
      const serialized = JSON.stringify(d.envelope);
      exactJsonBytesSum += Buffer.byteLength(serialized, 'utf8');
      const received = JSON.parse(serialized) as BlockPatchEnvelope;
      consumer.applyEnvelope(received);
      envelopes.push(received);
    }
  }
  if (term !== 'STREAMING') {
    const fin = session.finish(term as TerminationReason);
    if (fin.envelope) {
      const serialized = JSON.stringify(fin.envelope);
      exactJsonBytesSum += Buffer.byteLength(serialized, 'utf8');
      const received = JSON.parse(serialized) as BlockPatchEnvelope;
      consumer.applyEnvelope(received);
      envelopes.push(received);
    }
  }
  assert.equal(
    session.getMetrics().serializedBytes,
    exactJsonBytesSum,
    'Single-pass UTF-8 byte accounting must exactly match Buffer.byteLength(JSON.stringify(envelope))',
  );

  const serverAst = session.exportAstSnapshot();
  const serverManifest = session.exportProgramSnapshot();
  const clientAst = envelopes.length > 0 ? consumer.exportCanonicalAst() : serverAst;
  const clientManifest = envelopes.length > 0 ? consumer.exportProgramManifest() : serverManifest;
  session.dispose();
  return { serverAst, clientAst, serverManifest, clientManifest, envelopes };
}

function normalizeManifestForCrossChunk(manifest: ProgramManifest): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
  delete copy.sessionId;
  delete copy.revision;
  if (Array.isArray(copy.resources)) {
    copy.resources = (copy.resources as Array<Record<string, unknown>>).map((r) => {
      const rc = { ...r };
      delete rc.revision;
      return rc;
    });
  }
  return copy;
}

describe('Phase 02 R2 Review Remediation Suite (P02-R2-01, P02-R2-02, P02-R2-03, P02-R2-04, Section 8)', () => {
  const registry = loadFrozenComponentRegistry();

  it('P02-R2-01: incrementally delivers all 6 SourceMapping targetKinds and 4 fragment kinds without duplicate resend or dangling mappings', () => {
    // 1. Minimal counterexample from external independent review
    const minSource = ':::js const x=state(1); :::<Text>{x.value}</Text>';
    for (const [mode, chunks] of [
      ['whole', [utf8Enc.encode(minSource)]],
      ['single_byte', splitFixedBytes(minSource, 1)],
      ['fixed_7B', splitFixedBytes(minSource, 7)],
    ] as const) {
      const run = compileAndReplayJson(chunks, {
        sessionId: `sess_r201_${mode}`,
        messageId: 'msg_r201_min',
      });
      assert.ok(isDeepStrictEqual(run.serverAst, run.clientAst));
      assert.ok(isDeepStrictEqual(run.serverManifest, run.clientManifest));
      assert.equal(run.clientManifest.sourceMappings.length, 4);
      const exprMap = run.clientManifest.sourceMappings.find(
        (m) => m.targetId === 'frag::block:ui-1/Text:1/Expr:0' && m.targetKind === 'fragment',
      );
      assert.ok(exprMap, `Missing render_expression fragment SourceMapping in ${mode}`);
      assert.equal(exprMap.sourceSpan.startByte, 33);
      assert.equal(exprMap.sourceSpan.endByte, 42);
    }

    // 2. Cover all 6 targetKinds (state, derived, resource, component, event, fragment) and all 4 fragment kinds
    //    plus verify zero full-table retransmission at finish() or across trailing Markdown chunks
    const richSource = [
      ':::js',
      'const x = state(2);',
      'const d = derived(() => x.value * 3);',
      'const sku = resource("catalog.sku", { skuId: "sku_1" });',
      ':::',
      '<Card title="完整映射"><Slider min={0} max={d.value} bind={x} /><ResourceView resource={sku} /><Button onClick={() => { x.value += 1; }}>{d.value}</Button></Card>',
    ].join('\n');

    const session = createCompilerSession(
      { sessionId: 'sess_r201_rich', messageId: 'msg_r201_rich' },
      registry,
    );
    const consumer = new BlockPatchConsumer({
      expectedSessionId: 'sess_r201_rich',
      expectedMessageId: 'msg_r201_rich',
    });

    const d1 = session.pushBytes(utf8Enc.encode(richSource));
    assert.ok(d1.envelope);
    consumer.applyEnvelope(JSON.parse(JSON.stringify(d1.envelope)) as BlockPatchEnvelope);

    // Trailing 20 Markdown chunks + finish('EOF_NORMAL') must emit 0 duplicate historical SourceMappings
    let trailingMappingsSent = 0;
    for (let i = 0; i < 20; i += 1) {
      const dt = session.pushBytes(utf8Enc.encode(`\n补充说明段落 ${i}`));
      if (dt.envelope) {
        trailingMappingsSent += dt.envelope.programDelta.sourceMappings.length;
        consumer.applyEnvelope(JSON.parse(JSON.stringify(dt.envelope)) as BlockPatchEnvelope);
      }
    }
    const dFin = session.finish('EOF_NORMAL');
    if (dFin.envelope) {
      trailingMappingsSent += dFin.envelope.programDelta.sourceMappings.length;
      consumer.applyEnvelope(JSON.parse(JSON.stringify(dFin.envelope)) as BlockPatchEnvelope);
    }
    assert.equal(trailingMappingsSent, 0, 'Unchanged historical SourceMappings must never be resent');

    const sMan = session.exportProgramSnapshot();
    const cMan = consumer.exportProgramManifest();
    session.dispose();
    assert.ok(isDeepStrictEqual(sMan, cMan));

    const kinds = new Set(cMan.sourceMappings.map((m) => m.targetKind));
    for (const expectedKind of ['state', 'derived', 'resource', 'component', 'event', 'fragment'] as const) {
      assert.ok(kinds.has(expectedKind), `Expected SourceMapping targetKind=${expectedKind}`);
    }
    const fragKinds = new Set(cMan.fragments.map((f) => f.kind));
    for (const fk of ['scope_logic', 'prop_expression', 'render_expression', 'event_handler'] as const) {
      assert.ok(fragKinds.has(fk), `Expected ProgramFragment kind=${fk}`);
    }

    // 3. Invalid/isolated block leaves zero dangling fragment mappings
    const invalidTail = `${richSource}\n:::js\nconst broken = eval("1");\n:::\n<UnknownWidget />`;
    const runInvalid = compileAndReplayJson(splitFixedBytes(invalidTail, 19), {
      sessionId: 'sess_r201_inv',
      messageId: 'msg_r201_inv',
    });
    assert.ok(isDeepStrictEqual(runInvalid.serverManifest, runInvalid.clientManifest));
    const liveFragIds = new Set(runInvalid.clientManifest.fragments.map((f) => f.fragmentId));
    for (const m of runInvalid.clientManifest.sourceMappings) {
      if (m.targetKind === 'fragment') {
        assert.ok(liveFragIds.has(m.targetId), `Dangling fragment SourceMapping ${m.targetId}`);
      }
    }
  });

  it('P02-R2-02: synchronizes incremental resource target bindings across all 12 scenarios + async backfill orders with single prefetch', () => {
    // Scenarios 1..6 & 9..10: declaration-first then downstream 1-to-1, 1-to-many, repeated same-component,
    // many-to-1, document-shared cross-block resource, preview-to-commit, and JSON replay
    const multiResSource = [
      ':::js scope="document"',
      'const docSnap = resource("catalog.snapshot", { snapshotId: "snap_doc_1" });',
      ':::',
      ':::js',
      'const skuA = resource("catalog.sku", { skuId: "sku_a" });',
      'const imgA = resource("media.product_image", { imageId: "img_a" });',
      ':::',
      '<Card title="区块一">',
      '  <ResourceView resource={skuA} />',
      '  <ResourceView resource={skuA} fallbackText={skuA.status} />',
      '  <ResourceView resource={imgA} alt={skuA.status} />',
      '  <CommerceIntentBar proposalRef={docSnap} items={[]} />',
      '</Card>',
      '\n分隔段落\n',
      '<Card title="区块二">',
      '  <CommerceIntentBar proposalRef={docSnap} items={[]} label="二次确认" />',
      '</Card>',
    ].join('\n');

    const session = createCompilerSession(
      { sessionId: 'sess_r202_multi', messageId: 'msg_r202_multi' },
      registry,
    );
    const consumer = new BlockPatchConsumer({
      expectedSessionId: 'sess_r202_multi',
      expectedMessageId: 'msg_r202_multi',
    });

    const prefetchCounts = new Map<string, number>();
    let bindDeltaOps = 0;

    for (const chunk of splitFixedBytes(multiResSource, 13)) {
      const d = session.pushBytes(chunk);
      if (d.envelope) {
        const env = JSON.parse(JSON.stringify(d.envelope)) as BlockPatchEnvelope;
        for (const pf of env.resourcePrefetchDelta) {
          prefetchCounts.set(pf.resourceId, (prefetchCounts.get(pf.resourceId) ?? 0) + 1);
        }
        bindDeltaOps += env.programDelta.resourceBindings?.length ?? 0;
        consumer.applyEnvelope(env);
      }
    }
    const fin = session.finish('EOF_NORMAL');
    if (fin.envelope) {
      const env = JSON.parse(JSON.stringify(fin.envelope)) as BlockPatchEnvelope;
      for (const pf of env.resourcePrefetchDelta) {
        prefetchCounts.set(pf.resourceId, (prefetchCounts.get(pf.resourceId) ?? 0) + 1);
      }
      bindDeltaOps += env.programDelta.resourceBindings?.length ?? 0;
      consumer.applyEnvelope(env);
    }

    const sMan = session.exportProgramSnapshot();
    const cMan = consumer.exportProgramManifest();
    session.dispose();

    assert.ok(isDeepStrictEqual(sMan, cMan));
    assert.ok(bindDeltaOps >= 5, 'Expected incremental BIND_RESOURCE_TARGET deltas');

    // Every resource prefetched AT MOST ONCE even when bound by multiple downstream components/blocks
    assert.equal(prefetchCounts.size, 3);
    for (const [rId, count] of prefetchCounts.entries()) {
      assert.equal(count, 1, `Resource ${rId} must emit prefetch exactly once`);
    }

    const docRes = cMan.resources.find((r) => r.name === 'docSnap');
    const skuRes = cMan.resources.find((r) => r.name === 'skuA');
    assert.ok(docRes && skuRes);
    assert.equal(
      docRes.targetComponentNodeIds.length,
      2,
      'Cross-block shared document resource must bind targets in both UI blocks',
    );
    // ResourceView #2 binds skuA twice (resource={skuA} + fallbackText={skuA.status}) -> deduplicated to 1 entry;
    // ResourceView #3 binds both imgA and skuA (multiple resources -> 1 component)!
    assert.equal(
      skuRes.targetComponentNodeIds.length,
      3,
      'Repeated same-component refs must deduplicate to 1 targetComponentNodeId entry',
    );
    assert.equal(new Set(skuRes.targetComponentNodeIds).size, 3);
    const imgRes = cMan.resources.find((r) => r.name === 'imgA');
    assert.ok(imgRes);
    assert.equal(imgRes.targetComponentNodeIds.length, 1);
    assert.ok(
      skuRes.targetComponentNodeIds.includes(imgRes.targetComponentNodeIds[0]!),
      'Single component referencing multiple resources (imgA + skuA) must be bound on both ResourceDescriptors',
    );

    // Scenario 7: Cross-session isolation with identical variable name `snap`
    const sA = compileAndReplayJson([utf8Enc.encode(':::js\nconst snap = resource("catalog.sku", { skuId: "sA" });\n:::\n<ResourceView resource={snap} />')], {
      sessionId: 'sess_iso_A',
      messageId: 'msg_iso_A',
    });
    const sB = compileAndReplayJson([utf8Enc.encode(':::js\nconst snap = resource("catalog.sku", { skuId: "sB" });\n:::\n<Card><ResourceView resource={snap} /></Card>')], {
      sessionId: 'sess_iso_B',
      messageId: 'msg_iso_B',
    });
    assert.notEqual(sA.clientManifest.resources[0]?.messageId, sB.clientManifest.resources[0]?.messageId);
    assert.deepEqual(sA.clientManifest.resources[0]?.normalizedParameters, { skuId: 'sA' });
    assert.deepEqual(sB.clientManifest.resources[0]?.normalizedParameters, { skuId: 'sB' });
    assert.notDeepEqual(
      sA.clientManifest.resources[0]?.targetComponentNodeIds,
      sB.clientManifest.resources[0]?.targetComponentNodeIds,
    );

    // Scenario 8: Isolated error node unbinds / excludes invalid component from targetComponentNodeIds
    const errResSource =
      ':::js\nconst snap = resource("catalog.sku", { skuId: "s1" });\n:::\n<Stack><ResourceView resource={snap} /><ResourceView resource={snap} illegalProp="boom" /></Stack>';
    const errRun = compileAndReplayJson(splitFixedBytes(errResSource, 11), {
      sessionId: 'sess_r202_err',
      messageId: 'msg_r202_err',
    });
    assert.ok(isDeepStrictEqual(errRun.serverManifest, errRun.clientManifest));
    assert.deepEqual(errRun.clientManifest.resources[0]?.targetComponentNodeIds, [
      'block:ui-1/Stack:1/ResourceView:0',
    ]);

    // Scenarios 11 & 12: Idempotent duplicate binding & rejection on resource version/identity mismatch
    const baseStreamRun = compileAndReplayJson(
      [
        utf8Enc.encode(':::js\nconst snap = resource("catalog.sku", { skuId: "s1" });\n:::\n'),
        utf8Enc.encode('<ResourceView resource={snap} />'),
      ],
      { sessionId: 'sess_r202_guard', messageId: 'msg_r202_guard', termination: 'STREAMING' },
    );
    const baseRun = compileAndReplayJson(
      [
        utf8Enc.encode(':::js\nconst snap = resource("catalog.sku", { skuId: "s1" });\n:::\n'),
        utf8Enc.encode('<ResourceView resource={snap} />'),
      ],
      { sessionId: 'sess_r202_guard', messageId: 'msg_r202_guard' },
    );
    const guardConsumer = new BlockPatchConsumer({
      expectedSessionId: 'sess_r202_guard',
      expectedMessageId: 'msg_r202_guard',
    });
    for (const env of baseStreamRun.envelopes) {
      guardConsumer.applyEnvelope(JSON.parse(JSON.stringify(env)) as BlockPatchEnvelope);
    }
    const lastEnv = baseStreamRun.envelopes[baseStreamRun.envelopes.length - 1]!;
    const resDesc = guardConsumer.exportProgramManifest().resources[0]!;

    // Scenario 11: Idempotent duplicate BIND_RESOURCE_TARGET does not duplicate targetComponentNodeId
    const dupBindUnsigned: Omit<BlockPatchEnvelope, 'envelopeHash'> = {
      ...lastEnv,
      sequence: lastEnv.sequence + 1,
      baseRevision: lastEnv.revision,
      revision: lastEnv.revision + 1,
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
            resourceId: resDesc.resourceId,
            declarationId: resDesc.declarationId,
            messageId: resDesc.messageId,
            scopeId: resDesc.scopeId,
            targetComponentNodeId: 'block:ui-1/ResourceView:1',
            propName: 'resource',
            resourceRevision: resDesc.revision,
          },
        ],
      },
      diagnosticsDelta: { added: [], retiredIds: [], nodeBindings: [] },
      resourcePrefetchDelta: [],
      termination: { state: 'STREAMING', isFinal: false },
    };
    const dupBindEnv: BlockPatchEnvelope = {
      ...dupBindUnsigned,
      envelopeHash: computeEnvelopeHash(dupBindUnsigned),
    };
    guardConsumer.applyEnvelope(dupBindEnv);
    assert.deepEqual(guardConsumer.exportProgramManifest().resources[0]?.targetComponentNodeIds, [
      'block:ui-1/ResourceView:1',
    ]);

    // Scenario 12: Mismatched resourceRevision or declarationId is deterministically rejected
    const badVerUnsigned: Omit<BlockPatchEnvelope, 'envelopeHash'> = {
      ...dupBindUnsigned,
      sequence: dupBindEnv.sequence + 1,
      baseRevision: dupBindEnv.revision,
      revision: dupBindEnv.revision + 1,
      programDelta: {
        ...dupBindUnsigned.programDelta,
        resourceBindings: [
          {
            op: 'BIND_RESOURCE_TARGET',
            resourceId: resDesc.resourceId,
            declarationId: resDesc.declarationId,
            messageId: resDesc.messageId,
            scopeId: resDesc.scopeId,
            targetComponentNodeId: 'block:ui-1/ResourceView:1',
            resourceRevision: resDesc.revision + 999,
          },
        ],
      },
    };
    const badVerEnv: BlockPatchEnvelope = {
      ...badVerUnsigned,
      envelopeHash: computeEnvelopeHash(badVerUnsigned),
    };
    assert.throws(
      () => guardConsumer.applyEnvelope(badVerEnv),
      (err: unknown) =>
        err instanceof PatchConsumerError &&
        err.code === 'PATCH_RESOURCE_VERSION_OR_IDENTITY_MISMATCH',
    );

    // Non-executing async resource host test double: both arrival orders
    // Order A: prefetch resolves BEFORE target component arrives
    // Order B: target component arrives BEFORE prefetch resolves
    for (const resolveEarly of [true, false]) {
      const hostPayloads = new Map<string, { version: number; data: unknown }>();
      const notifiedTargets: string[] = [];
      let hostFetchCount = 0;

      const simConsumer = new BlockPatchConsumer({
        expectedSessionId: 'sess_r202_guard',
        expectedMessageId: 'msg_r202_guard',
      });
      const deferredResolvers: Array<() => void> = [];

      for (const env of baseRun.envelopes) {
        const clone = JSON.parse(JSON.stringify(env)) as BlockPatchEnvelope;
        simConsumer.applyEnvelope(clone);
        for (const pf of clone.resourcePrefetchDelta) {
          hostFetchCount += 1;
          const deliver = () => {
            hostPayloads.set(pf.resourceId, { version: 1, data: { title: '矿泉水' } });
            const curRes = simConsumer
              .exportProgramManifest()
              .resources.find((r) => r.resourceId === pf.resourceId);
            for (const tid of curRes?.targetComponentNodeIds ?? []) {
              if (!notifiedTargets.includes(tid)) notifiedTargets.push(tid);
            }
          };
          if (resolveEarly) deliver();
          else deferredResolvers.push(deliver);
        }
        for (const rb of clone.programDelta.resourceBindings ?? []) {
          if (rb.op === 'BIND_RESOURCE_TARGET' && hostPayloads.has(rb.resourceId)) {
            if (!notifiedTargets.includes(rb.targetComponentNodeId)) {
              notifiedTargets.push(rb.targetComponentNodeId);
            }
          }
        }
      }
      for (const fn of deferredResolvers) fn();

      assert.equal(hostFetchCount, 1);
      assert.deepEqual(notifiedTargets, ['block:ui-1/ResourceView:1']);
    }
  });

  it('P02-R2-03: guarantees cross-chunking SourceMapping & ProgramManifest determinism across <Button>确认</Button> and all 14 scenarios', () => {
    // Minimal counterexample: <Button>确认</Button> (23 UTF-8 bytes, opening tag [0, 8))
    const btnSrc = '<Button>确认</Button>';
    assert.equal(utf8Enc.encode(btnSrc).byteLength, 23);

    const wholeBtn = compileAndReplayJson([utf8Enc.encode(btnSrc)], {
      sessionId: 'sess_btn_whole',
      messageId: 'msg_btn',
    });
    const twoChunkBtn = compileAndReplayJson(
      [utf8Enc.encode('<Button>'), utf8Enc.encode('确认</Button>')],
      {
        sessionId: 'sess_btn_split2',
        messageId: 'msg_btn',
      },
    );
    const singleByteBtn = compileAndReplayJson(splitFixedBytes(btnSrc, 1), {
      sessionId: 'sess_btn_1b',
      messageId: 'msg_btn',
    });

    assert.ok(isDeepStrictEqual(wholeBtn.serverManifest, wholeBtn.clientManifest));
    assert.ok(isDeepStrictEqual(twoChunkBtn.serverManifest, twoChunkBtn.clientManifest));
    assert.ok(isDeepStrictEqual(singleByteBtn.serverManifest, singleByteBtn.clientManifest));

    const btnMapWhole = wholeBtn.clientManifest.sourceMappings.find(
      (m) => m.targetId === 'block:ui-1/Button:0' && m.targetKind === 'component',
    );
    const btnMapSplit = twoChunkBtn.clientManifest.sourceMappings.find(
      (m) => m.targetId === 'block:ui-1/Button:0' && m.targetKind === 'component',
    );
    assert.ok(btnMapWhole && btnMapSplit);
    assert.equal(btnMapSplit.sourceSpan.startByte, 0);
    assert.equal(btnMapSplit.sourceSpan.endByte, 23);
    assert.equal(btnMapSplit.openingTagSpan?.startByte, 0);
    assert.equal(btnMapSplit.openingTagSpan?.endByte, 8);
    assert.ok(
      isDeepStrictEqual(
        normalizeManifestForCrossChunk(wholeBtn.clientManifest),
        normalizeManifestForCrossChunk(twoChunkBtn.clientManifest),
      ),
    );
    assert.ok(
      isDeepStrictEqual(
        normalizeManifestForCrossChunk(wholeBtn.clientManifest),
        normalizeManifestForCrossChunk(singleByteBtn.clientManifest),
      ),
    );

    // Verify 0 node delete/recreate during preview -> CONFIRM_CLOSE
    const sPreview = createCompilerSession(
      { sessionId: 'sess_btn_prev', messageId: 'msg_btn_prev' },
      registry,
    );
    const cPreview = new BlockPatchConsumer({
      expectedSessionId: 'sess_btn_prev',
      expectedMessageId: 'msg_btn_prev',
    });
    const p1 = sPreview.pushBytes(utf8Enc.encode('<Button>'));
    assert.ok(p1.envelope);
    cPreview.applyEnvelope(JSON.parse(JSON.stringify(p1.envelope)) as BlockPatchEnvelope);
    // Mid-stream preview: sourceSpan is [0, 8) and openingTagSpan is [0, 8)
    const midMap = cPreview
      .exportProgramManifest()
      .sourceMappings.find((m) => m.targetId === 'block:ui-1/Button:0');
    assert.equal(midMap?.sourceSpan.endByte, 8);
    assert.equal(midMap?.openingTagSpan?.endByte, 8);

    const p2 = sPreview.pushBytes(utf8Enc.encode('确认</Button>'));
    if (p2.envelope) {
      cPreview.applyEnvelope(JSON.parse(JSON.stringify(p2.envelope)) as BlockPatchEnvelope);
    }
    const pFin = sPreview.finish('EOF_NORMAL');
    if (pFin.envelope) {
      cPreview.applyEnvelope(JSON.parse(JSON.stringify(pFin.envelope)) as BlockPatchEnvelope);
    }
    assert.deepEqual(
      cPreview.getNodeLifecycleStats('block:ui-1/Button:0'),
      { exists: true, creationCount: 1, deletionCount: 0 },
      'CONFIRM_CLOSE must update span in place without deleting/recreating the node',
    );
    const finalMap = cPreview
      .exportProgramManifest()
      .sourceMappings.find((m) => m.targetId === 'block:ui-1/Button:0');
    assert.equal(finalMap?.sourceSpan.endByte, 23);
    assert.equal(finalMap?.openingTagSpan?.endByte, 8);
    sPreview.dispose();

    // All 14 Section 4 scenarios across whole, single_byte, unicode_char, 7B, 31B
    const scenarios: ReadonlyArray<{
      id: string;
      source: string;
      termination?: StreamTermination;
    }> = [
      { id: 'S01-open-tag-unfinished-children', source: '<Card title="预算"><Text>未闭合正文', termination: 'STREAMING' },
      { id: 'S02-temp-auto-close-streaming', source: '<Stack><Card><Button>操作', termination: 'STREAMING' },
      { id: 'S03-real-close-arrived', source: '<Card title="完成"><Button>确认</Button></Card>' },
      { id: 'S04-self-closing', source: '<Slider label="预算" min={0} max={100} value={50} />' },
      { id: 'S05-fragment', source: '<><Badge>新品</Badge><Text>组合片段</Text></>' },
      { id: 'S06-cjk', source: '<Card title="宿舍采购"><Text>乌龙茶五百毫升整箱装</Text></Card>' },
      { id: 'S07-emoji', source: '<Card title="🎉礼盒"><Text>🚀闪送直达🧋奶茶</Text></Card>' },
      { id: 'S08-crlf', source: '前言段落\r\n:::js\r\nconst n = state(3);\r\n:::\r\n<Card>\r\n  <Text>{n.value}</Text>\r\n</Card>' },
      { id: 'S09-jsx-embedded-expr', source: ':::js\nconst a = state(10);\n:::\n<Text>合计：{a.value * 2} 元</Text>' },
      { id: 'S10-nested-components', source: '<Stack><Card title="外层"><Row><Badge>A</Badge><Button>确定</Button></Row></Card></Stack>' },
      { id: 'S11-multi-ui-block', source: '说明一\n:::js\nconst x = state(1);\n:::\n<Button onClick={() => x.value++}>{x.value}</Button>\n说明二\n:::js\nconst y = state(2);\n:::\n<Text>{y.value}</Text>' },
      { id: 'S12-normal-eof', source: '正常结束文本\n<Card><Text>完成</Text></Card>', termination: 'EOF_NORMAL' },
      { id: 'S13-truncated-eof', source: '<Card title="截断"><Text>半截回答', termination: 'EOF_TRUNCATED_TOKEN_LIMIT' },
      { id: 'S14-invalid-tail-recovery', source: ':::js\nconst ok = state(5);\n:::\n<Button onClick={() => ok.value++}>{ok.value}</Button>\n<IllegalWidget foo="1" />' },
    ];

    for (const sc of scenarios) {
      const term = sc.termination ?? 'EOF_NORMAL';
      const chunkSets = [
        ['whole', [utf8Enc.encode(sc.source)]],
        ['single_byte', splitFixedBytes(sc.source, 1)],
        ['unicode_char', splitUnicodeChars(sc.source)],
        ['fixed_7B', splitFixedBytes(sc.source, 7)],
        ['fixed_31B', splitFixedBytes(sc.source, 31)],
      ] as const;

      let baselineNorm: Record<string, unknown> | null = null;
      for (const [mode, chunks] of chunkSets) {
        const res = compileAndReplayJson(chunks, {
          sessionId: `sess_${sc.id}_${mode}`,
          messageId: `msg_${sc.id}`,
          termination: term,
        });
        assert.ok(
          isDeepStrictEqual(res.serverAst, res.clientAst),
          `[${sc.id}/${mode}] serverAst != clientAst`,
        );
        assert.ok(
          isDeepStrictEqual(res.serverManifest, res.clientManifest),
          `[${sc.id}/${mode}] serverManifest != clientManifest`,
        );
        const norm = normalizeManifestForCrossChunk(res.clientManifest);
        if (baselineNorm === null) {
          baselineNorm = norm;
        } else {
          assert.ok(
            isDeepStrictEqual(norm, baselineNorm),
            `[${sc.id}/${mode}] cross-chunking ProgramManifest divergence from whole`,
          );
        }
      }
    }
  });

  it('P02-R2-04: verifies Runtime ABI via ESTree lexical bindings across hygienic symbols and rejects unknown/mismatched ABI', () => {
    const abiSpec = loadFrozenRuntimeAbi();
    const schemaCheck = validateRuntimeAbiSpecSchema(abiSpec);
    assert.equal(schemaCheck.valid, true, schemaCheck.errors.join('; '));

    // Hygienic symbol collision + inner user parameter shadowing (__rt, __scope, __docScope, __blockScope)
    const hygienicSource = [
      ':::js',
      'const __rt = state(10);',
      'const __scope = derived(() => __rt.value + 5);',
      'const __docScope = 7;',
      'const __blockScope = 3;',
      'function shadowHelper(__rt, __scope) {',
      '  return __rt.customField + __scope + __docScope + __blockScope;',
      '}',
      'function renderTag(label) {',
      '  return <Badge>{label}</Badge>;',
      '}',
      ':::',
      '<Card><Text>{shadowHelper({ customField: __scope.value }, 4)}</Text><Button onClick={() => { batch(() => { __rt.value += 1; }); }}>{renderTag("OK")}</Button></Card>',
    ].join('\n');

    const run = compileAndReplayJson(splitFixedBytes(hygienicSource, 17), {
      sessionId: 'sess_r204_hyg',
      messageId: 'msg_r204_hyg',
    });
    const abiRes = verifyProgramManifestAbi(run.clientManifest, abiSpec);
    assert.equal(abiRes.valid, true, JSON.stringify(abiRes.violations));
    assert.ok(abiRes.totalAbiUsages >= 6);
    // Confirm wrapper parameter 0 was hygienically renamed away from "__rt"
    const scopeFragRes = abiRes.fragmentResults[0]!;
    assert.notEqual(scopeFragRes.wrapperParameterNames?.[0], '__rt');

    // Negative check 1: Unknown ABI method name (e.g. stale doc `__scope.defineState` or `__rt.defineState`)
    const scopeFrag = run.clientManifest.fragments.find((f) => f.kind === 'scope_logic')!;
    const mutatedUnknownName = {
      ...scopeFrag,
      code: scopeFrag.code.replace('.ensureStateSlot(', '.defineState('),
    };
    const resUnknown = verifyProgramFragmentAbi(mutatedUnknownName, abiSpec);
    assert.equal(resUnknown.valid, false);
    assert.ok(resUnknown.violations.some((v) => v.code === 'ABI_UNKNOWN_INTERFACE'));

    // Negative check 2: Wrong ABI argument count (2 args instead of 3 on ensureStateSlot)
    const mutatedWrongArity = {
      ...scopeFrag,
      code: scopeFrag.code.replace(', { initOnce: true })', ')'),
    };
    const resArity = verifyProgramFragmentAbi(mutatedWrongArity, abiSpec);
    assert.equal(resArity.valid, false);
    assert.ok(resArity.violations.some((v) => v.code === 'ABI_ARITY_MISMATCH'));
  });

  it('Section 8: verifies server == client ProgramManifest & dependency readiness at all 10 mid-stream incremental checkpoints', () => {
    const segments = [
      // 1. State declaration complete
      ':::js\nconst qty = state(1);\n:::\n',
      // 2. Resource declaration complete
      ':::js\nconst sku = resource("catalog.sku", { skuId: "sku_tea" });\n:::\n',
      // 3. Component open tag complete (children still streaming)
      '<Card title="商品一">',
      // 4. First expression complete
      '<Text>数量：{qty.value}</Text>',
      // 5. First event callback complete
      '<Button onClick={() => { qty.value += 1; }}>加购</Button><ResourceView resource={sku} />',
      // 6. First UI complete
      '</Card>\n',
      // 7. Second UI incomplete (open tag + partial JS/children)
      '过渡文字\n:::js\nconst note = state("备注");\n:::\n<Card title="商品二"><Text>{note.value}',
      // 8. Second UI complete
      '</Text></Card>',
    ];

    const session = createCompilerSession(
      { sessionId: 'sess_sec8_mid', messageId: 'msg_sec8_mid' },
      registry,
    );
    const consumer = new BlockPatchConsumer({
      expectedSessionId: 'sess_sec8_mid',
      expectedMessageId: 'msg_sec8_mid',
    });

    const pushAndAssertCheckpoint = (label: string) => {
      const sMan = session.exportProgramSnapshot();
      const cMan = consumer.exportProgramManifest();
      assert.ok(isDeepStrictEqual(sMan, cMan), `Mid-stream Manifest mismatch at ${label}`);
      const abiCheck = verifyProgramManifestAbi(cMan);
      assert.equal(abiCheck.valid, true, `Mid-stream ABI invalid at ${label}`);
      const fragIds = new Set(cMan.fragments.map((f) => f.fragmentId));
      for (const f of cMan.fragments) {
        for (const reqId of f.requiredFragmentIds) {
          assert.ok(fragIds.has(reqId), `Missing requiredFragmentId ${reqId} at ${label}`);
        }
      }
      for (const ev of cMan.eventHandlers) {
        for (const readyId of ev.readyWhenFragmentIds) {
          assert.ok(fragIds.has(readyId), `Missing readyWhenFragmentId ${readyId} at ${label}`);
        }
      }
      return cMan;
    };

    for (let i = 0; i < segments.length; i += 1) {
      const d = session.pushBytes(utf8Enc.encode(segments[i]!));
      if (d.envelope) {
        consumer.applyEnvelope(JSON.parse(JSON.stringify(d.envelope)) as BlockPatchEnvelope);
      }
      const man = pushAndAssertCheckpoint(`checkpoint_${i + 1}`);
      if (i === 0) assert.equal(man.stateDeclarations.length, 1);
      if (i === 1) {
        assert.equal(man.resources.length, 1);
        assert.deepEqual(man.resources[0]?.targetComponentNodeIds, []);
      }
      if (i === 2) {
        const cardInst = man.componentInstructions.find((c) => c.componentType === 'Card');
        assert.equal(cardInst?.completionStatus, 'PREVIEWABLE');
      }
      if (i === 3) {
        assert.ok(man.fragments.some((f) => f.kind === 'render_expression'));
      }
      if (i === 4) {
        assert.equal(man.eventHandlers.length, 1);
        assert.deepEqual(man.resources[0]?.targetComponentNodeIds, [
          'block:ui-1/Card:2/ResourceView:2',
        ]);
      }
      if (i === 5) {
        const cardInst = man.componentInstructions.find((c) => c.nodeId === 'block:ui-1/Card:2');
        assert.equal(cardInst?.completionStatus, 'COMMITTED');
      }
      if (i === 6) {
        const secondCard = man.componentInstructions.find((c) => c.nodeId === 'block:ui-2/Card:5');
        assert.equal(secondCard?.completionStatus, 'PREVIEWABLE');
      }
      if (i === 7) {
        const secondCard = man.componentInstructions.find((c) => c.nodeId === 'block:ui-2/Card:5');
        assert.equal(secondCard?.completionStatus, 'COMMITTED');
      }
    }

    // 9. Normal EOF checkpoint
    const dFin = session.finish('EOF_NORMAL');
    if (dFin.envelope) {
      consumer.applyEnvelope(JSON.parse(JSON.stringify(dFin.envelope)) as BlockPatchEnvelope);
    }
    pushAndAssertCheckpoint('checkpoint_9_normal_eof');
    session.dispose();

    // 10. Abnormal EOF checkpoint (truncated mid-UI after healthy first UI)
    const abnSession = createCompilerSession(
      { sessionId: 'sess_sec8_abn', messageId: 'msg_sec8_abn' },
      registry,
    );
    const abnConsumer = new BlockPatchConsumer({
      expectedSessionId: 'sess_sec8_abn',
      expectedMessageId: 'msg_sec8_abn',
    });
    for (let i = 0; i < 7; i += 1) {
      const d = abnSession.pushBytes(utf8Enc.encode(segments[i]!));
      if (d.envelope) {
        abnConsumer.applyEnvelope(JSON.parse(JSON.stringify(d.envelope)) as BlockPatchEnvelope);
      }
    }
    const dAbn = abnSession.finish('EOF_ABORTED_NETWORK');
    if (dAbn.envelope) {
      abnConsumer.applyEnvelope(JSON.parse(JSON.stringify(dAbn.envelope)) as BlockPatchEnvelope);
    }
    assert.ok(isDeepStrictEqual(abnSession.exportProgramSnapshot(), abnConsumer.exportProgramManifest()));
    assert.equal(
      abnConsumer.exportCanonicalAst().sourceMeta.streamTermination,
      'EOF_ABORTED_NETWORK',
    );
    // Healthy first UI event handler & state remain committed and eligible!
    assert.equal(abnConsumer.exportProgramManifest().eventHandlers.length, 1);
    assert.equal(
      utf8Dec.decode(utf8Enc.encode(abnConsumer.exportProgramManifest().stateDeclarations[0]!.name)),
      'qty',
    );
    abnSession.dispose();
  });
});
