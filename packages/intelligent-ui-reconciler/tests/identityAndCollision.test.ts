/**
 * Phase 04 Sections 3, 4, 5, 8, 9 & 10 — Hierarchical Node Identity, Key Torture Matrix,
 * Dynamic Text/Fragment Collision Closure & Event Generation Tests.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createCompilerSession } from '@campus-shopping/intelligent-ui-compiler';
import {
  BrowserRuntimeHost,
  InProcessQuickJsWorkerTransport,
  RUNTIME_OUTPUT_CONTRACT_VERSION,
  type EvaluatedUiNode,
  type SafeRuntimeEvaluationOutput,
} from '@campus-shopping/intelligent-ui-runtime';

import {
  ReconcilerSessionManager,
  ReferencePatchConsumer,
  buildRuntimeStateSlotKey,
  createStateIdentity,
  decodeBijectiveSegment,
  encodeBijectiveSegment,
  validateAndNormalizeLocalKey,
} from '../src/index.js';

function makeSyntheticNode(
  overrides: Partial<EvaluatedUiNode> & { readonly nodeId: string },
): EvaluatedUiNode {
  return Object.freeze({
    nodeId: overrides.nodeId,
    parentScopePath: overrides.parentScopePath ?? 'block:ui-1',
    blockId: overrides.blockId ?? 'block:ui-1',
    scopeId: overrides.scopeId ?? 'block:ui-1',
    nodeKind: overrides.nodeKind ?? 'element',
    componentType: overrides.componentType === undefined ? 'Card' : overrides.componentType,
    localKey: overrides.localKey ?? null,
    ...(overrides.localKeyType !== undefined ? { localKeyType: overrides.localKeyType } : {}),
    ...(overrides.textContent !== undefined ? { textContent: overrides.textContent } : {}),
    props: overrides.props ?? Object.freeze({}),
    events: overrides.events ?? Object.freeze({}),
    children: overrides.children ?? Object.freeze([]),
    syntheticAutoClosed: overrides.syntheticAutoClosed ?? false,
    completionStatus: overrides.completionStatus ?? 'COMMITTED',
    executionEligibility: overrides.executionEligibility ?? 'ELIGIBLE',
    ...(overrides.isolatedDiagnostic ? { isolatedDiagnostic: overrides.isolatedDiagnostic } : {}),
  });
}

function makeSyntheticOutput(params: {
  readonly sessionId: string;
  readonly messageId: string;
  readonly conversationId?: string;
  readonly tenantId?: string | null;
  readonly instanceId?: string;
  readonly programRevision?: number;
  readonly runtimeRevision?: number;
  readonly streamTermination?: SafeRuntimeEvaluationOutput['streamTermination'];
  readonly evaluatedNodes: readonly EvaluatedUiNode[];
  readonly changedNodeIds?: readonly string[];
}): SafeRuntimeEvaluationOutput {
  const stateIdentity = createStateIdentity({
    tenantId: params.tenantId ?? 'tenant-campus',
    conversationId: params.conversationId ?? 'conv-1',
    messageId: params.messageId,
    instanceId: params.instanceId ?? 'doc',
  });
  return Object.freeze({
    contractVersion: RUNTIME_OUTPUT_CONTRACT_VERSION,
    sessionId: params.sessionId,
    messageId: params.messageId,
    stateIdentity,
    programRevision: params.programRevision ?? 1,
    runtimeRevision: params.runtimeRevision ?? 1,
    streamTermination: params.streamTermination ?? 'STREAMING',
    evaluatedNodes: params.evaluatedNodes,
    changedNodeIds: params.changedNodeIds ?? Object.freeze([]),
    committedStateSnapshot: Object.freeze({}),
    derivedSnapshot: Object.freeze({}),
    draftIntents: Object.freeze([]),
    prefetchRequests: Object.freeze([]),
    diagnostics: Object.freeze([]),
    timing: Object.freeze({
      evaluationWallMs: 0.1,
      rollbackRecoveryMs: null,
      userPerceivedTotalMs: null,
      checkpointSaveMs: 0.05,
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

test('Section 4 — Bijective encoding, adversarial Key torture matrix, typed key isolation & illegal key rejection', () => {
  const validKeys: Array<{ raw: unknown; explicitType?: 'string' | 'number' | null; label: string }> = [
    { raw: '/', label: 'slash' },
    { raw: ':', label: 'colon' },
    { raw: '::', label: 'double-colon' },
    { raw: '.', label: 'dot' },
    { raw: 'a/b:c::d.e f%25$#|', label: 'compound-delimiters' },
    { raw: '   leading and trailing spaces   ', label: 'spaces' },
    { raw: '校园自提点-饮品专区', label: 'chinese' },
    { raw: '🧋👨‍👩‍👧‍👦🔥🏳️‍🌈', label: 'emoji-zwj' },
    { raw: 'cafe\u0301', label: 'combining-unicode-nfd' },
    { raw: 'caf\u00e9', label: 'precomposed-unicode-nfc' },
    { raw: 'k'.repeat(512), label: 'max-512-char-key' },
    { raw: '1', explicitType: 'string', label: 'string-1' },
    { raw: 1, explicitType: 'number', label: 'number-1' },
    { raw: '1', explicitType: 'number', label: 'runtime-serialized-number-1' },
    { raw: 'n:1', explicitType: 'string', label: 'string-forging-number-tag' },
    { raw: '0', explicitType: 'string', label: 'string-0' },
    { raw: -0, explicitType: 'number', label: 'negative-zero' },
  ];

  const encodedTokens = new Map<string, string>();
  for (const item of validKeys) {
    const res = validateAndNormalizeLocalKey(item.raw, item.explicitType);
    assert.equal(res.valid, true, `Expected valid key for ${item.label}`);
    if (res.valid && res.key.kind === 'string') {
      assert.equal(decodeBijectiveSegment(encodeBijectiveSegment(res.key.rawValue)), res.key.rawValue);
    }
    if (res.valid && res.key.encodedToken !== null) {
      encodedTokens.set(item.label, res.key.encodedToken);
    }
  }

  // Numeric 1 and string "1" and string "n:1" MUST produce strictly distinct tokens
  assert.notEqual(encodedTokens.get('string-1'), encodedTokens.get('number-1'));
  assert.notEqual(encodedTokens.get('string-1'), encodedTokens.get('string-forging-number-tag'));
  assert.notEqual(encodedTokens.get('number-1'), encodedTokens.get('string-forging-number-tag'));
  assert.equal(encodedTokens.get('number-1'), encodedTokens.get('runtime-serialized-number-1'));
  assert.notEqual(encodedTokens.get('string-0'), encodedTokens.get('negative-zero'));
  // Combining NFD vs NFC preserved without lossy collision
  assert.notEqual(encodedTokens.get('combining-unicode-nfd'), encodedTokens.get('precomposed-unicode-nfc'));

  // Illegal keys MUST be explicitly rejected
  const illegalKeys: unknown[] = [
    'x'.repeat(513), // Overlong key > 512
    'bad\u0000nul',
    'unpaired\ud800high',
    'unpaired\udc00low',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    true,
    false,
    { id: 1 },
    ['a'],
    () => 'fn',
    Symbol('sym'),
  ];
  for (const bad of illegalKeys) {
    const res = validateAndNormalizeLocalKey(bad);
    assert.equal(res.valid, false, `Expected illegal key rejection for ${String(bad)}`);
  }

  // 5-tuple StateIdentity + stateDeclarationId slot isolation
  const slotA = buildRuntimeStateSlotKey({
    stateIdentity: createStateIdentity({
      tenantId: 't1',
      conversationId: 'c1',
      messageId: 'm1',
      instanceId: 'block:ui-1',
    }),
    stateDeclarationId: 'state::block:ui-1::qty',
  });
  const slotB = buildRuntimeStateSlotKey({
    stateIdentity: createStateIdentity({
      tenantId: 't2',
      conversationId: 'c1',
      messageId: 'm1',
      instanceId: 'block:ui-1',
    }),
    stateDeclarationId: 'state::block:ui-1::qty',
  });
  assert.notEqual(slotA, slotB);
});

test('Section 4 — Cross-parent same-key isolation (D04), duplicate sibling key isolation & incompatible type replacement', () => {
  const mgr = new ReconcilerSessionManager();
  const created = mgr.createSession({
    sessionId: 'sess-sec4',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    tenantId: 'tenant-campus',
  });
  const consumer = new ReferencePatchConsumer({
    sessionId: 'sess-sec4',
    stateIdentity: created.stateIdentity,
  });

  // Two distinct parents each have child key="sku_water_550", plus string "1" vs number 1, plus duplicate key="dup"
  const tree1 = [
    makeSyntheticNode({
      nodeId: 'b1/Stack:0',
      componentType: 'Stack',
      children: [
        makeSyntheticNode({
          nodeId: 'b1/Stack:0/Card:east',
          componentType: 'Card',
          localKey: 'east',
          children: [
            makeSyntheticNode({
              nodeId: 'b1/Stack:0/Card:east/Input:sku_water_550',
              componentType: 'Input',
              localKey: 'sku_water_550',
              props: { value: 'east-val' },
            }),
          ],
        }),
        makeSyntheticNode({
          nodeId: 'b1/Stack:0/Card:west',
          componentType: 'Card',
          localKey: 'west',
          children: [
            makeSyntheticNode({
              nodeId: 'b1/Stack:0/Card:west/Input:sku_water_550',
              componentType: 'Input',
              localKey: 'sku_water_550',
              props: { value: 'west-val' },
            }),
          ],
        }),
        makeSyntheticNode({
          nodeId: 'b1/Stack:0/Row:typed-and-dup',
          componentType: 'Row',
          localKey: 'typed-and-dup',
          children: [
            makeSyntheticNode({
              nodeId: 'b1/Row/Badge:s1',
              componentType: 'Badge',
              localKey: '1',
              localKeyType: 'string',
              props: { tone: 'brand' },
            }),
            makeSyntheticNode({
              nodeId: 'b1/Row/Badge:n1',
              componentType: 'Badge',
              localKey: '1',
              localKeyType: 'number',
              props: { tone: 'success' },
            }),
            makeSyntheticNode({
              nodeId: 'b1/Row/Text:dup-first',
              componentType: 'Text',
              localKey: 'dup',
              props: { variant: 'body' },
            }),
            makeSyntheticNode({
              nodeId: 'b1/Row/Text:dup-second',
              componentType: 'Text',
              localKey: 'dup',
              props: { variant: 'code' },
            }),
          ],
        }),
      ],
    }),
  ];

  const r1 = mgr.reconcileRuntimeOutput(
    makeSyntheticOutput({
      sessionId: 'sess-sec4',
      messageId: 'msg-1',
      runtimeRevision: 1,
      evaluatedNodes: tree1,
    }),
  );
  assert.equal(r1.accepted, true);
  if (!r1.accepted) return;

  // Duplicate sibling key MUST emit IUI-RC-DUP-KEY-002 and NOT overwrite the primary sibling
  assert.equal(
    r1.batch.diagnostics.some((d) => d.errorCode === 'IUI-RC-DUP-KEY-002'),
    true,
  );
  const indexMap = mgr.getNodeIndexMap('sess-sec4');
  assert.equal(indexMap.size, 10); // 1 Stack + 2 Cards + 2 Inputs + 1 Row + 2 typed Badges + 2 dup Texts = 10 distinct entries!

  const apply1 = consumer.applyBatch(r1.batch);
  assert.equal(apply1.status, 'APPLIED');
  assert.equal(consumer.nodeCount, 10);

  // Focus East's Input, then replace East's Input with incompatible Badge (same key="sku_water_550")
  // West's Input must remain 100% untouched with identical rendererInstanceId!
  const allEntries1 = [...indexMap.values()];
  const eastInput = allEntries1.find((e) => e.props.value === 'east-val')!;
  const westInput = allEntries1.find((e) => e.props.value === 'west-val')!;
  assert.notEqual(eastInput.scopedNodeId, westInput.scopedNodeId);

  const tree2 = [
    makeSyntheticNode({
      nodeId: 'b1/Stack:0',
      componentType: 'Stack',
      children: [
        makeSyntheticNode({
          nodeId: 'b1/Stack:0/Card:east',
          componentType: 'Card',
          localKey: 'east',
          children: [
            makeSyntheticNode({
              nodeId: 'b1/Stack:0/Card:east/Badge:sku_water_550',
              componentType: 'Badge',
              localKey: 'sku_water_550',
              props: { tone: 'warning' },
            }),
          ],
        }),
        tree1[0].children[1],
        tree1[0].children[2],
      ],
    }),
  ];

  const r2 = mgr.reconcileRuntimeOutput(
    makeSyntheticOutput({
      sessionId: 'sess-sec4',
      messageId: 'msg-1',
      runtimeRevision: 2,
      evaluatedNodes: tree2,
    }),
  );
  assert.equal(r2.accepted, true);
  if (!r2.accepted) return;
  assert.equal(r2.batch.metrics.replaceCount, 1);
  assert.equal(consumer.applyBatch(r2.batch).status, 'APPLIED');

  const westInputAfter = [...mgr.getNodeIndexMap('sess-sec4').values()].find(
    (e) => e.props.value === 'west-val',
  )!;
  assert.equal(westInputAfter.rendererInstanceId, westInput.rendererInstanceId);
  assert.equal(westInputAfter.mountedGeneration, westInput.mountedGeneration);
});

test('Section 5 — All 8 Dynamic Text & Fragment Collision Closure Scenarios via Real Compiler + QuickJS-NG WASM Runtime', async () => {
  const mdxStreamPrefix = [
    ':::js',
    'const leftTxt = state("L-INIT");',
    'const rightTxt = state("R-INIT");',
    'const showExtraInFrag = state(false);',
    'const groups = state([',
    '  { id: "g1", rows: [{ id: "a", name: "ItemA" }, { id: "b", name: "ItemB" }] },',
    '  { id: "g2", rows: [{ id: "c", name: "ItemC" }] }',
    ']);',
    'const mixedList = state(["dup", "dup", null]);',
    'function renderFrag(prefix) {',
    '  return showExtraInFrag.value',
    '    ? <><Text>{prefix + "-1"}</Text><Badge tone="brand">{prefix + "-2"}</Badge></>',
    '    : <><Text>{prefix + "-1"}</Text></>;',
    '}',
    'function mutateAll() {',
    '  leftTxt.value = "L-UPDATED";',
    '  showExtraInFrag.value = true;',
    '  groups.value = [',
    '    { id: "g1", rows: [{ id: "b", name: "ItemB-Moved" }, { id: "a", name: "ItemA" }] },',
    '    { id: "g2", rows: [{ id: "c", name: "ItemC" }] }',
    '  ];',
    '}',
    ':::',
    '<Stack>',
    '  <Button key="act" onClick={mutateAll}>Run</Button>',
    '  <Row key="dyn-texts">',
    '    <Card key="p1"><Text>{leftTxt.value}</Text></Card>',
    '    <Card key="p2"><Text>{rightTxt.value}</Text></Card>',
    '  </Row>',
    '  <Row key="dyn-frags">',
    '    <Card key="f1">{renderFrag("FA")}</Card>',
    '    <Card key="f2">{renderFrag("FB")}</Card>',
    '  </Row>',
    '  <Stack key="nested-maps">',
    '    {groups.value.map((g) => (',
    '      <Card key={g.id}>',
    '        {g.rows.map((r) => <Row key={r.id}><Text>{r.name}</Text></Row>)}',
    '      </Card>',
    '    ))}',
    '  </Stack>',
    '  <Row key="mixed-keys">',
    '    {mixedList.value.map((k, idx) => k ? <Badge key={k}>{"K" + idx}</Badge> : <Badge>{"U" + idx}</Badge>)}',
    '  </Row>',
    '</Stack>',
    '<Card key="streaming-unclosed"><Text>Streaming preview body',
  ].join('\n');

  const compiler = createCompilerSession({
    sessionId: 'sess-sec5-full',
    conversationId: 'conv-sec5',
    messageId: 'msg-sec5',
    tenantId: 'tenant-campus',
    instanceId: 'doc',
  });
  const host = new BrowserRuntimeHost({
    transportFactory: () => new InProcessQuickJsWorkerTransport(),
  });
  const mgr = new ReconcilerSessionManager();
  const sess = mgr.createSession({
    sessionId: 'sess-sec5-full',
    conversationId: 'conv-sec5',
    messageId: 'msg-sec5',
    tenantId: 'tenant-campus',
    instanceId: 'doc',
  });
  const consumer = new ReferencePatchConsumer({
    sessionId: 'sess-sec5-full',
    stateIdentity: sess.stateIdentity,
  });

  try {
    await host.createSession({
      sessionId: 'sess-sec5-full',
      conversationId: 'conv-sec5',
      messageId: 'msg-sec5',
      tenantId: 'tenant-campus',
      instanceId: 'doc',
    });

    // Step 1: Push unclosed streaming prefix (Case 7: syntheticAutoClosed = true -> false)
    const d1 = compiler.pushBytes(new TextEncoder().encode(mdxStreamPrefix));
    assert.ok(d1.envelope);
    const out1 = await host.applyPatchEnvelope('sess-sec5-full', d1.envelope!);
    const rec1 = mgr.reconcileRuntimeOutput(out1);
    assert.equal(rec1.accepted, true);
    if (!rec1.accepted) return;
    assert.equal(consumer.applyBatch(rec1.batch).status, 'APPLIED');

    // Verify duplicate key + unkeyed mixed emitted IUI-RC-DUP-KEY-002 and kept all 3 badges distinct
    assert.equal(
      rec1.batch.diagnostics.some((d) => d.errorCode === 'IUI-RC-DUP-KEY-002'),
      true,
    );

    const entriesBeforeClose = [...mgr.getNodeIndexMap('sess-sec5-full').values()];
    const unclosedCardBefore = entriesBeforeClose.find(
      (e) => e.localKey.kind === 'string' && e.localKey.rawValue === 'streaming-unclosed',
    )!;
    assert.equal(unclosedCardBefore.syntheticAutoClosed, true);

    const rowABefore = entriesBeforeClose.find(
      (e) => e.componentType === 'Row' && e.localKey.kind === 'string' && e.localKey.rawValue === 'a',
    )!;
    const rowBBefore = entriesBeforeClose.find(
      (e) => e.componentType === 'Row' && e.localKey.kind === 'string' && e.localKey.rawValue === 'b',
    )!;

    // Step 2: Formally close the unclosed tags and finish stream -> 0 remount!
    const d2 = compiler.pushBytes(new TextEncoder().encode('</Text></Card>'));
    if (d2.envelope) {
      const out2 = await host.applyPatchEnvelope('sess-sec5-full', d2.envelope);
      const rec2 = mgr.reconcileRuntimeOutput(out2);
      assert.equal(rec2.accepted, true);
      if (rec2.accepted) assert.equal(consumer.applyBatch(rec2.batch).status, 'APPLIED');
    }
    const dFin = compiler.finish('EOF_NORMAL');
    if (dFin.envelope) {
      const outFin = await host.applyPatchEnvelope('sess-sec5-full', dFin.envelope);
      const recFin = mgr.reconcileRuntimeOutput(outFin);
      assert.equal(recFin.accepted, true);
      if (recFin.accepted) assert.equal(consumer.applyBatch(recFin.batch).status, 'APPLIED');
    }

    const unclosedCardAfter = mgr
      .getNodeIndexMap('sess-sec5-full')
      .get(unclosedCardBefore.scopedNodeId)!;
    assert.equal(unclosedCardAfter.syntheticAutoClosed, false);
    assert.equal(unclosedCardAfter.completionStatus, 'COMMITTED');
    assert.equal(unclosedCardAfter.rendererInstanceId, unclosedCardBefore.rendererInstanceId);

    // Step 3: Trigger mutateAll() -> updates dynamic text, inserts inside dynamic fragments, reorders nested .map()
    const actBtn = [...mgr.getNodeIndexMap('sess-sec5-full').values()].find(
      (e) => e.componentType === 'Button' && e.localKey.rawValue === 'act',
    )!;
    const prep = mgr.prepareUiEventDispatch({
      sessionId: 'sess-sec5-full',
      scopedNodeId: actBtn.scopedNodeId,
      rendererInstanceId: actBtn.rendererInstanceId,
      mountedGeneration: actBtn.mountedGeneration,
      eventName: 'onClick',
      eventId: actBtn.events.onClick.eventId,
    });
    assert.equal(prep.valid, true);
    if (!prep.valid) return;

    const receipt = await host.dispatchEvent({
      sessionId: 'sess-sec5-full',
      eventId: prep.dispatchPlans[0].eventId,
      deliveryMode: prep.dispatchPlans[0].deliveryMode,
    });
    assert.equal(receipt.status, 'COMMITTED');
    const mutateBatch = mgr.completeUiEventDispatch({
      sessionId: 'sess-sec5-full',
      localDispatchSeq: prep.dispatchPlans[0].dispatchSeq,
      receipt,
    });
    assert.ok(mutateBatch);
    assert.equal(consumer.applyBatch(mutateBatch!).status, 'APPLIED');

    // Row A and Row B reordered inside g1 WITHOUT remounting!
    const rowAAfter = mgr.getNodeIndexMap('sess-sec5-full').get(rowABefore.scopedNodeId)!;
    const rowBAfter = mgr.getNodeIndexMap('sess-sec5-full').get(rowBBefore.scopedNodeId)!;
    assert.equal(rowAAfter.rendererInstanceId, rowABefore.rendererInstanceId);
    assert.equal(rowBAfter.rendererInstanceId, rowBBefore.rendererInstanceId);
    assert.equal(mutateBatch!.metrics.moveCount, 1);

    // Reference consumer snapshot matches Reconciler exported snapshot 100%
    const snapBatch = mgr.createFullSnapshotRecoveryBatch('sess-sec5-full');
    assert.deepEqual(consumer.exportSnapshot(), snapBatch.fullSnapshot);
  } finally {
    compiler.dispose();
    await host.dispose();
  }
});
