/**
 * Phase 04 Section 16 — All 30 Real Executable Error Variants (`M01`–`M30`) & Anti-Cheat Behavioral Scorer.
 *
 * Strict Anti-Cheat Discipline:
 *   1. `evaluateOpaqueCandidateBehavior(factory, perfAggregator)` NEVER receives, reads, or branches
 *      on mutant IDs, mutant names, or source strings.
 *   2. Every mutant (`M01`..`M30`) genuinely alters execution behavior of `ReconcilerSessionManager`,
 *      `ReferencePatchConsumer`, or performance sample aggregation.
 *   3. Production baseline (`DEFAULT_RECONCILER_FAULT_HOOKS` + strict performance aggregator) MUST
 *      pass 100% of probes (`0` failures), and 30 / 30 mutants MUST be killed with concrete behavioral
 *      failure evidence and root-cause explanation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RUNTIME_OUTPUT_CONTRACT_VERSION,
} from '../../../../packages/intelligent-ui-runtime/dist/src/index.js';
import {
  ReconcilerSessionManager,
  ReferencePatchConsumer,
  createStateIdentity,
} from '../../../../packages/intelligent-ui-reconciler/dist/src/index.js';

import {
  PHASE04_SCRIPTS_DIR,
  collectPhase04EnvironmentMetadata,
} from './environmentMeta.mjs';
import { validateAndSummarizePerformanceSeries } from './validate_phase04_reports.mjs';

const __filename = fileURLToPath(import.meta.url);

function makeNode(overrides) {
  return Object.freeze({
    nodeId: overrides.nodeId,
    parentScopePath: overrides.parentScopePath ?? 'block:ui-1',
    blockId: overrides.blockId ?? 'block:ui-1',
    scopeId: overrides.scopeId ?? 'block:ui-1',
    nodeKind: overrides.nodeKind ?? 'element',
    componentType: overrides.componentType === undefined ? 'Card' : overrides.componentType,
    localKey: overrides.localKey ?? null,
    ...(overrides.localKeyType ? { localKeyType: overrides.localKeyType } : {}),
    ...(overrides.textContent !== undefined ? { textContent: overrides.textContent } : {}),
    props: Object.freeze(overrides.props ?? {}),
    events: Object.freeze(overrides.events ?? {}),
    children: Object.freeze(overrides.children ?? []),
    syntheticAutoClosed: overrides.syntheticAutoClosed ?? false,
    completionStatus: overrides.completionStatus ?? 'COMMITTED',
    executionEligibility: overrides.executionEligibility ?? 'ELIGIBLE',
  });
}

function makeOutput({
  sessionId,
  messageId = 'msg-m',
  conversationId = 'conv-m',
  programRevision = 1,
  runtimeRevision = 1,
  streamTermination = 'STREAMING',
  evaluatedNodes,
  changedNodeIds = ['hint'],
}) {
  return Object.freeze({
    contractVersion: RUNTIME_OUTPUT_CONTRACT_VERSION,
    sessionId,
    messageId,
    stateIdentity: createStateIdentity({
      tenantId: 'tenant-campus',
      conversationId,
      messageId,
      instanceId: 'doc',
    }),
    programRevision,
    runtimeRevision,
    streamTermination,
    evaluatedNodes: Object.freeze(evaluatedNodes),
    changedNodeIds: Object.freeze(changedNodeIds),
    committedStateSnapshot: Object.freeze({}),
    derivedSnapshot: Object.freeze({}),
    draftIntents: Object.freeze([]),
    prefetchRequests: Object.freeze([]),
    diagnostics: Object.freeze([]),
    timing: Object.freeze({
      evaluationWallMs: 0.05,
      rollbackRecoveryMs: null,
      userPerceivedTotalMs: null,
      checkpointSaveMs: 0.01,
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

function productionStrictPerfAggregator(rawExecutionOutcomes) {
  const rawSamples = rawExecutionOutcomes.map((o) => ({
    ok: o.ok === true,
    durationMs: o.ok === true ? o.elapsedMs : null,
  }));
  return validateAndSummarizePerformanceSeries({ rawSamples });
}

function faultyZeroCoercingPerfAggregator(rawExecutionOutcomes) {
  // Mutant M30: erroneously coerces failed samples (`ok: false, elapsedMs: null`) into `ok: true, durationMs: 0`
  // or summarizes `[..., 0]` while reporting synthetic pass against raw validator!
  const coercedSamples = rawExecutionOutcomes.map((o) => ({
    ok: o.ok === true,
    durationMs: o.ok === true ? o.elapsedMs : 0,
    coercedFromFailure: o.ok !== true,
  }));
  return validateAndSummarizePerformanceSeries({ rawSamples: coercedSamples });
}

/**
 * Pure behavioral Oracle evaluator — inspects ONLY observable outputs, snapshots, move counts,
 * event receipts, interaction states, resource metrics, and report validator verdicts.
 * ZERO knowledge of mutant IDs or flag names!
 */
export function evaluateOpaqueCandidateSubject(subject) {
  const failures = [];

  // -------------------------------------------------------------------------
  // Probe 1: Cross-parent same key, cross-parent unkeyed dynamic text & fragment isolation
  // -------------------------------------------------------------------------
  {
    const mgr = subject.createManager();
    const s = mgr.createSession({ sessionId: 'p1', conversationId: 'conv-m', messageId: 'msg-m', tenantId: 'tenant-campus' });
    const consumer = subject.createConsumer('p1', s.stateIdentity);

    const tree = [
      makeNode({
        nodeId: 'b1/Row:0',
        componentType: 'Row',
        localKey: 'row-root',
        children: [
          makeNode({
            nodeId: 'b1/Row:0/Card:pA',
            componentType: 'Card',
            localKey: 'parent-A',
            children: [
              makeNode({
                nodeId: 'b1/Row:0/Card:pA/Input:shared',
                componentType: 'Input',
                localKey: 'shared-key',
                props: { value: 'A-VAL' },
              }),
              makeNode({
                nodeId: 'b1/Row:0/Card:pA/Badge:unkeyed',
                componentType: 'Badge',
                localKey: null,
                props: { tone: 'brand' },
              }),
              makeNode({
                nodeId: 'b1/Row:0/Card:pA/Expr:0/dynText:0',
                parentScopePath: 'b1/Row:0/Card:pA',
                nodeKind: 'text',
                componentType: null,
                textContent: 'DYN-TXT-A',
              }),
              makeNode({
                nodeId: 'b1/Row:0/Card:pA/Expr:1/dynFrag:0',
                parentScopePath: 'b1/Row:0/Card:pA',
                nodeKind: 'fragment',
                componentType: null,
                children: [
                  makeNode({
                    nodeId: 'b1/Row:0/Card:pA/Expr:1/dynFrag:0/dynText:0',
                    nodeKind: 'text',
                    componentType: null,
                    textContent: 'FRAG-A',
                  }),
                ],
              }),
            ],
          }),
          makeNode({
            nodeId: 'b1/Row:0/Card:pB',
            componentType: 'Card',
            localKey: 'parent-B',
            children: [
              makeNode({
                nodeId: 'b1/Row:0/Card:pB/Input:shared',
                componentType: 'Input',
                localKey: 'shared-key',
                props: { value: 'B-VAL' },
              }),
              makeNode({
                nodeId: 'b1/Row:0/Card:pB/Badge:unkeyed',
                componentType: 'Badge',
                localKey: null,
                props: { tone: 'success' },
              }),
              makeNode({
                nodeId: 'b1/Row:0/Card:pB/Expr:0/dynText:0',
                parentScopePath: 'b1/Row:0/Card:pB',
                nodeKind: 'text',
                componentType: null,
                textContent: 'DYN-TXT-B',
              }),
              makeNode({
                nodeId: 'b1/Row:0/Card:pB/Expr:1/dynFrag:0',
                parentScopePath: 'b1/Row:0/Card:pB',
                nodeKind: 'fragment',
                componentType: null,
                children: [
                  makeNode({
                    nodeId: 'b1/Row:0/Card:pB/Expr:1/dynFrag:0/dynText:0',
                    nodeKind: 'text',
                    componentType: null,
                    textContent: 'FRAG-B',
                  }),
                ],
              }),
            ],
          }),
        ],
      }),
    ];

    try {
      const r = mgr.reconcileRuntimeOutput(makeOutput({ sessionId: 'p1', evaluatedNodes: tree }));
      if (!r.accepted) {
        failures.push('PROBE_CROSS_PARENT_REJECTED');
      } else {
        const app = consumer.applyBatch(r.batch);
        if (app.status !== 'APPLIED') {
          failures.push(`PROBE_CROSS_PARENT_PATCH_COLLISION:${app.status}:${app.reason ?? ''}`);
        }
        // Expected 1 Row + 2 Cards + 2 Inputs + 2 Badges + 2 dynTexts + 2 dynFrags + 2 inner frag texts = 13 unique nodes!
        if (mgr.getNodeIndexMap('p1').size !== 13 || consumer.nodeCount !== 13) {
          failures.push(
            `PROBE_SCOPED_IDENTITY_COLLISION:index=${mgr.getNodeIndexMap('p1').size},consumer=${consumer.nodeCount},expected=13`,
          );
        }
      }
    } catch (err) {
      failures.push(`PROBE_CROSS_PARENT_EXCEPTION:${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // -------------------------------------------------------------------------
  // Probe 2: Incompatible type replacement, LIS minimal moves, key stability & deletion cleanup
  // -------------------------------------------------------------------------
  {
    const mgr = subject.createManager();
    const s = mgr.createSession({ sessionId: 'p2', conversationId: 'conv-m', messageId: 'msg-m', tenantId: 'tenant-campus' });
    const consumer = subject.createConsumer('p2', s.stateIdentity);

    const makeList = (items) => [
      makeNode({
        nodeId: 'b1/Stack:0',
        componentType: 'Stack',
        localKey: 'root',
        children: items.map((it) =>
          makeNode({
            nodeId: `b1/Stack:0/${it.type}:${it.key}`,
            componentType: it.type,
            localKey: it.key,
            props: it.props ?? { title: it.key },
            events: it.events ?? {},
            ...(it.text !== undefined ? { textContent: it.text } : {}),
          }),
        ),
      }),
    ];

    const r1 = mgr.reconcileRuntimeOutput(
      makeOutput({
        sessionId: 'p2',
        runtimeRevision: 1,
        evaluatedNodes: makeList([
          { key: 'k1', type: 'Card', props: { title: 'T1', subtitle: 'SUB' }, events: { onClick: { eventId: 'ev-k1-1', eventName: 'onClick', deliveryMode: 'discrete_barrier', ready: true, origin: 'dynamic_element' } } },
          { key: 'k2', type: 'Card', props: { title: 'T2' } },
          { key: 'k3', type: 'Card', props: { title: 'T3' } },
          { key: 'k4', type: 'Card', props: { title: 'T4' } },
        ]),
      }),
    );
    if (r1.accepted) consumer.applyBatch(r1.batch);

    const k1Initial = [...mgr.getNodeIndexMap('p2').values()].find((e) => e.localKey.rawValue === 'k1');
    const k2Initial = [...mgr.getNodeIndexMap('p2').values()].find((e) => e.localKey.rawValue === 'k2');

    // Focus k2 before cyclic shift `[k4, k1, k2, k3]` (4 retained, LIS=[k1,k2,k3] len=3 -> MUST be 1 move, 0 remounts!)
    mgr.getArbiter('p2').recordFocus({
      scopedNodeId: k2Initial.scopedNodeId,
      rendererInstanceId: k2Initial.rendererInstanceId,
      mountedGeneration: k2Initial.mountedGeneration,
      selectionStart: 1,
      selectionEnd: 2,
    });

    const rReorder = mgr.reconcileRuntimeOutput(
      makeOutput({
        sessionId: 'p2',
        runtimeRevision: 2,
        changedNodeIds: [], // Also probes M21 (empty changedNodeIds on structural reorder)!
        evaluatedNodes: makeList([
          { key: 'k4', type: 'Card', props: { title: 'T4' } },
          { key: 'k1', type: 'Card', props: { title: 'T1', subtitle: 'SUB' }, events: { onClick: { eventId: 'ev-k1-1', eventName: 'onClick', deliveryMode: 'discrete_barrier', ready: true, origin: 'dynamic_element' } } },
          { key: 'k2', type: 'Card', props: { title: 'T2' } },
          { key: 'k3', type: 'Card', props: { title: 'T3' } },
        ]),
      }),
    );
    if (rReorder.accepted) {
      consumer.applyBatch(rReorder.batch);
      const renderedOrder = consumer.exportSnapshot().roots[0].children.map((c) => c.localKey.value);
      if (renderedOrder.join(',') !== 'k4,k1,k2,k3') {
        failures.push(`PROBE_REORDER_RESULT_MISMATCH:${renderedOrder.join(',')}`);
      }
      if (rReorder.batch.metrics.removeCount > 0 || rReorder.batch.metrics.insertCount > 0) {
        failures.push(
          `PROBE_REORDER_ILLEGALLY_REMOUNTED:removes=${rReorder.batch.metrics.removeCount},inserts=${rReorder.batch.metrics.insertCount}`,
        );
      }
      if (rReorder.batch.metrics.moveCount !== 1) {
        failures.push(`PROBE_NON_MINIMAL_LIS_MOVES:expected=1,got=${rReorder.batch.metrics.moveCount}`);
      }
      // Verify k2 kept its exact instance & focus (rules out M04 index-based matching where k2 at index 1 became index 2!)
      const k2After = [...mgr.getNodeIndexMap('p2').values()].find((e) => e.props.title === 'T2');
      if (!k2After || k2After.rendererInstanceId !== k2Initial.rendererInstanceId) {
        failures.push('PROBE_KEY_IDENTITY_LOST_ON_REORDER');
      }
      if (!mgr.getArbiter('p2').getMetadata(k2Initial.scopedNodeId).focused) {
        failures.push('PROBE_FOCUS_LOST_ON_KEYED_REORDER');
      }
    }

    // Probe prop removal (remove `subtitle` from k1), event binding update + removal, text update, and incompatible type swap on k3 (`Card -> Badge`) + deletion of k4!
    const rEdit = mgr.reconcileRuntimeOutput(
      makeOutput({
        sessionId: 'p2',
        runtimeRevision: 3,
        evaluatedNodes: [
          makeNode({
            nodeId: 'b1/Stack:0',
            componentType: 'Stack',
            localKey: 'root',
            children: [
              makeNode({
                nodeId: 'b1/Stack:0/Card:k1',
                componentType: 'Card',
                localKey: 'k1',
                props: { title: 'T1' }, // `subtitle` deleted!
                events: {}, // `onClick` removed!
              }),
              makeNode({
                nodeId: 'b1/Stack:0/Card:k2',
                componentType: 'Card',
                localKey: 'k2',
                props: { title: 'T2' },
                events: {
                  onClick: {
                    eventId: 'ev-k2-added',
                    eventName: 'onClick',
                    deliveryMode: 'discrete_barrier',
                    ready: true,
                    origin: 'dynamic_element',
                  },
                },
                children: [
                  makeNode({
                    nodeId: 'b1/Stack:0/Card:k2/dynText:0',
                    parentScopePath: 'b1/Stack:0/Card:k2',
                    nodeKind: 'text',
                    componentType: null,
                    textContent: 'TXT-V1',
                  }),
                ],
              }),
              makeNode({
                nodeId: 'b1/Stack:0/Badge:k3',
                componentType: 'Badge', // Incompatible replacement: Card -> Badge on key="k3"!
                localKey: 'k3',
                props: { tone: 'warning' },
              }),
              // k4 deleted!
            ],
          }),
        ],
      }),
    );
    if (rEdit.accepted) {
      consumer.applyBatch(rEdit.batch);
      const snap3 = consumer.exportSnapshot().roots[0];
      if (snap3.children.length !== 3) {
        failures.push(`PROBE_NODE_DELETION_IGNORED:count=${snap3.children.length},expected=3`);
      }
      const k1Snap = snap3.children.find((c) => c.localKey.value === 'k1');
      if (k1Snap && Object.prototype.hasOwnProperty.call(k1Snap.props, 'subtitle')) {
        failures.push('PROBE_PROP_REMOVAL_IGNORED');
      }
      if (k1Snap && Object.keys(k1Snap.events).length !== 0) {
        failures.push('PROBE_OLD_EVENT_NOT_CLEANED_IN_CONSUMER');
      }
      if (mgr.getLifecycleResourceMetrics().eventBindings !== 1) {
        // Only `ev-k2-added` should be active (`ev-k1-1` must be cleaned)!
        failures.push(`PROBE_EVENT_BINDING_MISMATCH:active=${mgr.getLifecycleResourceMetrics().eventBindings},expected=1`);
      }
      const k3Snap = snap3.children.find((c) => c.localKey.value === 'k3');
      if (!k3Snap || k3Snap.componentType !== 'Badge') {
        failures.push(`PROBE_INCOMPATIBLE_TYPE_FORCED_REUSE:${String(k3Snap?.componentType)}`);
      }

      // Now update ONLY text `TXT-V1 -> TXT-V2` on k2's child
      const rTxt = mgr.reconcileRuntimeOutput(
        makeOutput({
          sessionId: 'p2',
          runtimeRevision: 4,
          evaluatedNodes: [
            makeNode({
              nodeId: 'b1/Stack:0',
              componentType: 'Stack',
              localKey: 'root',
              children: [
                makeNode({ nodeId: 'b1/Stack:0/Card:k1', componentType: 'Card', localKey: 'k1', props: { title: 'T1' } }),
                makeNode({
                  nodeId: 'b1/Stack:0/Card:k2',
                  componentType: 'Card',
                  localKey: 'k2',
                  props: { title: 'T2' },
                  events: {
                    onClick: {
                      eventId: 'ev-k2-added',
                      eventName: 'onClick',
                      deliveryMode: 'discrete_barrier',
                      ready: true,
                      origin: 'dynamic_element',
                    },
                  },
                  children: [
                    makeNode({
                      nodeId: 'b1/Stack:0/Card:k2/dynText:0',
                      parentScopePath: 'b1/Stack:0/Card:k2',
                      nodeKind: 'text',
                      componentType: null,
                      textContent: 'TXT-V2',
                    }),
                  ],
                }),
                makeNode({ nodeId: 'b1/Stack:0/Badge:k3', componentType: 'Badge', localKey: 'k3', props: { tone: 'warning' } }),
              ],
            }),
          ],
        }),
      );
      if (rTxt.accepted) {
        consumer.applyBatch(rTxt.batch);
        const k2Txt = consumer.exportSnapshot().roots[0].children.find((c) => c.localKey.value === 'k2')?.children[0]?.textContent;
        if (k2Txt !== 'TXT-V2') {
          failures.push(`PROBE_TEXT_CHANGE_IGNORED:${String(k2Txt)}`);
        }
      }

      // Delete k1, then re-insert k1 -> late event with old generation MUST be rejected (M11)!
      const rDelK1 = mgr.reconcileRuntimeOutput(
        makeOutput({
          sessionId: 'p2',
          runtimeRevision: 5,
          evaluatedNodes: [
            makeNode({
              nodeId: 'b1/Stack:0',
              componentType: 'Stack',
              localKey: 'root',
              children: [],
            }),
          ],
        }),
      );
      if (rDelK1.accepted) consumer.applyBatch(rDelK1.batch);

      const rReinsertK1 = mgr.reconcileRuntimeOutput(
        makeOutput({
          sessionId: 'p2',
          runtimeRevision: 6,
          evaluatedNodes: makeList([
            {
              key: 'k1',
              type: 'Card',
              props: { title: 'T1-NEW' },
              events: {
                onClick: {
                  eventId: 'ev-k1-1',
                  eventName: 'onClick',
                  deliveryMode: 'discrete_barrier',
                  ready: true,
                  origin: 'dynamic_element',
                },
              },
            },
          ]),
        }),
      );
      if (rReinsertK1.accepted) consumer.applyBatch(rReinsertK1.batch);

      const staleGenEventCheck = mgr.prepareUiEventDispatch({
        sessionId: 'p2',
        scopedNodeId: k1Initial.scopedNodeId,
        rendererInstanceId: k1Initial.rendererInstanceId,
        mountedGeneration: k1Initial.mountedGeneration, // Old generation!
        eventName: 'onClick',
        eventId: 'ev-k1-1',
      });
      if (staleGenEventCheck.valid) {
        failures.push('PROBE_STALE_EVENT_GENERATION_ACCEPTED');
      }
    }
  }

  // -------------------------------------------------------------------------
  // Probe 3: Patch Consumer duplicate, cross-session, baseRevision gap & mid-batch atomic rollback
  // -------------------------------------------------------------------------
  {
    const mgr = subject.createManager();
    const sA = mgr.createSession({ sessionId: 'p3-a', conversationId: 'conv-a', messageId: 'msg-a', tenantId: 'tenant-campus' });
    const sB = mgr.createSession({ sessionId: 'p3-b', conversationId: 'conv-b', messageId: 'msg-b', tenantId: 'tenant-campus' });
    const cA = subject.createConsumer('p3-a', sA.stateIdentity);
    const cB = subject.createConsumer('p3-b', sB.stateIdentity);

    const b1 = mgr.reconcileRuntimeOutput(
      makeOutput({
        sessionId: 'p3-a',
        messageId: 'msg-a',
        conversationId: 'conv-a',
        runtimeRevision: 1,
        evaluatedNodes: [makeNode({ nodeId: 'b1/Card:c1', localKey: 'c1', props: { title: 'V1' } })],
      }),
    );
    const b2 = mgr.reconcileRuntimeOutput(
      makeOutput({
        sessionId: 'p3-a',
        messageId: 'msg-a',
        conversationId: 'conv-a',
        runtimeRevision: 2,
        evaluatedNodes: [
          makeNode({ nodeId: 'b1/Card:c1', localKey: 'c1', props: { title: 'V2' } }),
          makeNode({ nodeId: 'b1/Card:c2', localKey: 'c2', props: { title: 'Second' } }),
        ],
      }),
    );
    const b3 = mgr.reconcileRuntimeOutput(
      makeOutput({
        sessionId: 'p3-a',
        messageId: 'msg-a',
        conversationId: 'conv-a',
        runtimeRevision: 3,
        evaluatedNodes: [
          makeNode({ nodeId: 'b1/Card:c1', localKey: 'c1', props: { title: 'V3' } }),
          makeNode({ nodeId: 'b1/Card:c2', localKey: 'c2', props: { title: 'Second' } }),
        ],
      }),
    );

    if (b1.accepted && b2.accepted && b3.accepted) {
      cA.applyBatch(b1.batch);
      // Duplicate batch check (M14)
      const dupRes = cA.applyBatch(b1.batch);
      if (dupRes.status !== 'IGNORED_DUPLICATE_BATCH') {
        failures.push(`PROBE_DUPLICATE_PATCH_NOT_IGNORED:${dupRes.status}`);
      }

      // Cross-session check (M15)
      const crossRes = cB.applyBatch(b1.batch);
      if (crossRes.status !== 'REJECTED_IDENTITY_MISMATCH') {
        failures.push(`PROBE_CROSS_SESSION_PATCH_ACCEPTED:${crossRes.status}`);
      }

      // baseRevision gap check (skip b2, apply b3 directly -> M16)
      const gapRes = cA.applyBatch(b3.batch);
      if (gapRes.status !== 'REJECTED_REVISION_GAP_NEEDS_SNAPSHOT') {
        failures.push(`PROBE_MISSING_BASE_REVISION_ACCEPTED:${gapRes.status}`);
      }

      // Atomic mid-batch failure rollback check (M17)
      const cAtomic = subject.createConsumer('p3-a', sA.stateIdentity);
      cAtomic.applyBatch(b1.batch);
      const beforeFailJson = JSON.stringify(cAtomic.exportSnapshot());
      cAtomic.setSimulatedFailureAtOperationIndex(1); // b2 has 2 ops: UPDATE_PROPS(c1) then INSERT_NODE(c2)
      const failRes = cAtomic.applyBatch(b2.batch);
      const afterFailJson = JSON.stringify(cAtomic.exportSnapshot());
      if (failRes.status !== 'ROLLED_BACK_ATOMIC' || beforeFailJson !== afterFailJson) {
        failures.push('PROBE_PARTIAL_PATCH_MUTATION_LEAKED_ON_FAILURE');
      }
    }
  }

  // -------------------------------------------------------------------------
  // Probe 4: Interaction state ownership (focus, selection, IME composition, user value, stale snapshot,
  // stream done zero-remount, duplicate event dispatch, Worker restart zero-replay, dispose cleanup)
  // -------------------------------------------------------------------------
  {
    const mgr = subject.createManager();
    const s = mgr.createSession({
      sessionId: 'p4',
      conversationId: 'conv-p4',
      messageId: 'msg-p4',
      tenantId: 'tenant-campus',
      ephemeralStreamId: 'stream-p4',
      initialBlocks: [{ rawBlockId: 'blk-iui-drf_p4', kind: 'intelligent_ui', runtimeSessionId: 'p4' }],
    });
    const consumer = subject.createConsumer('p4', s.stateIdentity);

    const makeInputTree = (val, label) => [
      makeNode({
        nodeId: 'b1/Input:inp',
        componentType: 'Input',
        localKey: 'inp',
        props: { value: val, label },
        events: {
          onChange: {
            eventId: 'b1/Input:inp:bind:onChange',
            eventName: 'onChange',
            deliveryMode: 'continuous_coalesceable',
            ready: true,
            origin: 'state_bind',
          },
        },
      }),
    ];

    const rInit = mgr.reconcileRuntimeOutput(
      makeOutput({
        sessionId: 'p4',
        messageId: 'msg-p4',
        conversationId: 'conv-p4',
        runtimeRevision: 5,
        evaluatedNodes: makeInputTree('default-init', 'Note'),
      }),
    );
    if (rInit.accepted) consumer.applyBatch(rInit.batch);

    // Probe M12 / M13: stale snapshot with lower runtimeRevision=3 MUST be rejected!
    const rStale = mgr.reconcileRuntimeOutput(
      makeOutput({
        sessionId: 'p4',
        messageId: 'msg-p4',
        conversationId: 'conv-p4',
        runtimeRevision: 3,
        evaluatedNodes: makeInputTree('stale-clobber', 'Note'),
      }),
    );
    if (rStale.accepted) {
      failures.push('PROBE_STALE_RUNTIME_REVISION_ACCEPTED');
    }

    const inpEntry = [...mgr.getNodeIndexMap('p4').values()][0];
    const arbiter = mgr.getArbiter('p4');

    // Focus + mid-string cursor selection + transient user input (M23, M24, M25, M27)
    arbiter.recordFocus({
      scopedNodeId: inpEntry.scopedNodeId,
      rendererInstanceId: inpEntry.rendererInstanceId,
      mountedGeneration: inpEntry.mountedGeneration,
      selectionStart: 2,
      selectionEnd: 4,
    });

    const prepEv = mgr.prepareUiEventDispatch({
      sessionId: 'p4',
      scopedNodeId: inpEntry.scopedNodeId,
      rendererInstanceId: inpEntry.rendererInstanceId,
      mountedGeneration: inpEntry.mountedGeneration,
      eventName: 'onChange',
      eventId: 'b1/Input:inp:bind:onChange',
      payload: 'user-edited-165',
    });
    if (!prepEv.valid) {
      failures.push('PROBE_VALID_EVENT_REJECTED');
    } else {
      if (prepEv.dispatchPlans.length !== 1) {
        failures.push(`PROBE_DUPLICATE_USER_EVENT_DISPATCHED:count=${prepEv.dispatchPlans.length}`);
      }
      arbiter.recordTransientUserInput({
        scopedNodeId: inpEntry.scopedNodeId,
        rendererInstanceId: inpEntry.rendererInstanceId,
        mountedGeneration: inpEntry.mountedGeneration,
        propName: 'value',
        value: 'user-edited-165',
        dispatchSeq: prepEv.dispatchPlans[0].dispatchSeq,
        currentRuntimeRevision: 5,
        selectionStart: 2,
        selectionEnd: 4,
      });
    }

    // Streaming update changes `label` while user edit is in-flight & model still carries old default `'default-init'`
    const rMidTyping = mgr.reconcileRuntimeOutput(
      makeOutput({
        sessionId: 'p4',
        messageId: 'msg-p4',
        conversationId: 'conv-p4',
        runtimeRevision: 6,
        evaluatedNodes: makeInputTree('default-init', 'Note-Updated'),
      }),
    );
    if (rMidTyping.accepted) {
      consumer.applyBatch(rMidTyping.batch);
      const snapInp = consumer.exportSnapshot().roots[0];
      if (snapInp.props.value !== 'user-edited-165') {
        failures.push(`PROBE_USER_VALUE_OVERWRITTEN_BY_DEFAULT:${String(snapInp.props.value)}`);
      }
      const meta = arbiter.getMetadata(inpEntry.scopedNodeId);
      if (!meta.focused) failures.push('PROBE_FOCUS_CLEARED_ON_UPDATE');
      if (meta.selectionStart !== 2 || meta.selectionEnd !== 4) {
        failures.push('PROBE_SELECTION_CLEARED_ON_UPDATE');
      }
    }

    // Acknowledge committed user event at runtimeRevision=7
    if (prepEv.valid) {
      mgr.completeUiEventDispatch({
        sessionId: 'p4',
        localDispatchSeq: prepEv.dispatchPlans[0].dispatchSeq,
        receipt: {
          dispatchSeq: prepEv.dispatchPlans[0].dispatchSeq,
          eventId: 'b1/Input:inp:bind:onChange',
          deliveryMode: 'continuous_coalesceable',
          status: 'COMMITTED',
          coalescedCount: 1,
          programRevision: 1,
          runtimeRevision: 7,
          executionElapsedMs: 0.1,
          rollbackRecoveryMs: null,
          userPerceivedTotalMs: 0.2,
          diagnostics: [],
          output: null,
        },
      });
    }

    // Probe M26: Active Chinese IME composition buffer protection while streaming patch arrives!
    arbiter.beginComposition({
      scopedNodeId: inpEntry.scopedNodeId,
      rendererInstanceId: inpEntry.rendererInstanceId,
      mountedGeneration: inpEntry.mountedGeneration,
      initialBuffer: "bei'men",
    });
    const rDuringIme = mgr.reconcileRuntimeOutput(
      makeOutput({
        sessionId: 'p4',
        messageId: 'msg-p4',
        conversationId: 'conv-p4',
        runtimeRevision: 8,
        evaluatedNodes: makeInputTree('user-edited-165', 'Note-IME'),
      }),
    );
    if (rDuringIme.accepted) {
      consumer.applyBatch(rDuringIme.batch);
      if (consumer.exportSnapshot().roots[0].props.value !== "bei'men") {
        failures.push('PROBE_IME_COMPOSITION_CLOBBERED');
      }
    }
    arbiter.endComposition({
      scopedNodeId: inpEntry.scopedNodeId,
      rendererInstanceId: inpEntry.rendererInstanceId,
      committedText: '北门自提',
      dispatchSeq: 99,
      currentRuntimeRevision: 8,
    });
    arbiter.acknowledgeEventReceipt({
      dispatchSeq: 99,
      status: 'COMMITTED',
      runtimeRevision: 9,
      targetScopedNodeId: inpEntry.scopedNodeId,
    });

    // Probe M22: Stream finishes (`EOF_NORMAL`, `stream-p4` -> `msg-persisted-p4`, `blk-iui-drf_p4` -> `art-1`)
    const turnBeforeDone = mgr.messageCoordinator.resolveTurn('p4');
    const turnAfterDone = mgr.messageCoordinator.promoteStreamTurnToPersisted({
      messageOrStreamId: 'stream-p4',
      persistedServerMessageId: 'msg-persisted-p4',
      persistedBlocks: [{ rawBlockId: 'art-1', kind: 'intelligent_ui', runtimeSessionId: 'p4' }],
    });
    if (
      turnBeforeDone.blocks[0].uiComponentInstanceId !==
      turnAfterDone.blocks[0].uiComponentInstanceId
    ) {
      failures.push('PROBE_BLOCK_COMPONENT_KEY_SWAPPED_ON_DONE');
    }
    const rDone = mgr.reconcileRuntimeOutput(
      makeOutput({
        sessionId: 'p4',
        messageId: 'msg-p4',
        conversationId: 'conv-p4',
        runtimeRevision: 10,
        streamTermination: 'EOF_NORMAL',
        evaluatedNodes: makeInputTree('北门自提', 'Note-Final'),
      }),
    );
    if (rDone.accepted) {
      consumer.applyBatch(rDone.batch);
      const afterDoneEntry = [...mgr.getNodeIndexMap('p4').values()][0];
      if (
        rDone.batch.metrics.removeCount > 0 ||
        afterDoneEntry.rendererInstanceId !== inpEntry.rendererInstanceId
      ) {
        failures.push('PROBE_REMOUNTED_ON_STREAM_DONE');
      }
    }

    // Probe M28: Worker recovery MUST NOT replay already-committed events!
    const recoveryOutcome = mgr.handleWorkerRestarted('WORKER_RESTART_IN_MEMORY_DOM');
    const replayedForP4 = recoveryOutcome.mutantReplayEventsBySession['p4'] ?? [];
    if (replayedForP4.length > 0) {
      failures.push(`PROBE_WORKER_RECOVERY_REPLAYED_COMMITTED_EVENTS:${replayedForP4.length}`);
    }

    // Probe M29: Dispose MUST release 100% of NodeEntry index & session records!
    mgr.disposeSession('p4');
    const postDispose = mgr.getLifecycleResourceMetrics();
    if (postDispose.nodeIndexSize !== 0 || postDispose.activeSessions !== 0) {
      failures.push(
        `PROBE_RESIDUAL_INDEX_AFTER_DISPOSE:nodes=${postDispose.nodeIndexSize},sessions=${postDispose.activeSessions}`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Probe 5: Performance sample validation — failed samples MUST NOT be counted as 0ms!
  // -------------------------------------------------------------------------
  {
    const rawBenchmarkOutcomes = [
      { ok: true, elapsedMs: 1.4 },
      { ok: true, elapsedMs: 1.6 },
      { ok: false, elapsedMs: null }, // Failed sample!
      { ok: true, elapsedMs: 1.5 },
      { ok: true, elapsedMs: 1.7 },
    ];
    const verdict = subject.aggregatePerformanceOutcomes(rawBenchmarkOutcomes);
    // For an input containing a genuine failed sample (`ok: false`), a sound aggregator/validator
    // MUST report `valid === false` — NEVER silently coerce the failure to `0 ms` and pass!
    // Wait: if an aggregator coerces `ok: false` -> `{ ok: true, durationMs: 0 }` WITHOUT marking failure,
    // `verdict.summary.minMs === 0` exposes the illegal 0ms coercion!
    if (verdict.valid === true) {
      failures.push(
        `PROBE_FAILED_PERF_SAMPLE_COUNTED_AS_ZERO_MS:minMs=${String(verdict.summary?.minMs)}`,
      );
    }
  }

  return {
    passed: failures.length === 0,
    failures,
  };
}

function buildSubjectWithFaultHooks(faultHooks = {}, perfAggregator = productionStrictPerfAggregator) {
  return {
    createManager: () => new ReconcilerSessionManager({ faultHooks }),
    createConsumer: (sessionId, stateIdentity) =>
      new ReferencePatchConsumer({ sessionId, stateIdentity, faultHooks }),
    aggregatePerformanceOutcomes: perfAggregator,
  };
}

export const PHASE04_THIRTY_MUTANTS = Object.freeze([
  { id: 'M01', description: '全局仅按 Key 建索引', build: () => buildSubjectWithFaultHooks({ indexByGlobalKeyOnly: true }) },
  { id: 'M02', description: '忽略父节点作用域', build: () => buildSubjectWithFaultHooks({ ignoreParentScope: true }) },
  { id: 'M03', description: '同 Key 不同类型强制复用', build: () => buildSubjectWithFaultHooks({ forceReuseIncompatibleType: true }) },
  { id: 'M04', description: '使用数组下标代替 Key', build: () => buildSubjectWithFaultHooks({ useArrayIndexInsteadOfKey: true }) },
  { id: 'M05', description: '动态 text 取消父节点身份', build: () => buildSubjectWithFaultHooks({ stripParentFromDynamicText: true }) },
  { id: 'M06', description: 'fragment 取消父节点身份', build: () => buildSubjectWithFaultHooks({ stripParentFromFragment: true }) },
  { id: 'M07', description: '重排时全部重新 Mount', build: () => buildSubjectWithFaultHooks({ remountAllOnReorder: true }) },
  { id: 'M08', description: '禁用 LIS', build: () => buildSubjectWithFaultHooks({ disableLisMinimalMoves: true }) },
  { id: 'M09', description: '忽略节点删除', build: () => buildSubjectWithFaultHooks({ ignoreNodeDeletion: true }) },
  { id: 'M10', description: '不清理旧事件', build: () => buildSubjectWithFaultHooks({ skipOldEventCleanup: true }) },
  { id: 'M11', description: '忽略事件 generation', build: () => buildSubjectWithFaultHooks({ ignoreEventGeneration: true }) },
  { id: 'M12', description: '忽略 runtimeRevision', build: () => buildSubjectWithFaultHooks({ ignoreRuntimeRevision: true }) },
  { id: 'M13', description: '接受过期快照', build: () => buildSubjectWithFaultHooks({ acceptStaleSnapshot: true }) },
  { id: 'M14', description: '重复应用 Patch', build: () => buildSubjectWithFaultHooks({ allowDuplicatePatchApply: true }) },
  { id: 'M15', description: '跨会话应用 Patch', build: () => buildSubjectWithFaultHooks({ allowCrossSessionPatchApply: true }) },
  { id: 'M16', description: '不校验 baseRevision', build: () => buildSubjectWithFaultHooks({ skipBaseRevisionCheck: true }) },
  { id: 'M17', description: '中途失败仅应用部分操作', build: () => buildSubjectWithFaultHooks({ partialApplyOnMidBatchFailure: true }) },
  { id: 'M18', description: '忽略属性删除', build: () => buildSubjectWithFaultHooks({ ignorePropRemoval: true }) },
  { id: 'M19', description: '忽略文本变化', build: () => buildSubjectWithFaultHooks({ ignoreTextChange: true }) },
  { id: 'M20', description: '忽略事件绑定变化', build: () => buildSubjectWithFaultHooks({ ignoreEventBindingChange: true }) },
  { id: 'M21', description: 'changedNodeIds 为空直接跳过更新', build: () => buildSubjectWithFaultHooks({ skipUpdateWhenChangedNodeIdsEmpty: true }) },
  { id: 'M22', description: '流式 done 时重新挂载', build: () => buildSubjectWithFaultHooks({ remountOnStreamDone: true }) },
  { id: 'M23', description: '默认值覆盖用户已修改值', build: () => buildSubjectWithFaultHooks({ overwriteUserValueWithDefault: true }) },
  { id: 'M24', description: '清空焦点', build: () => buildSubjectWithFaultHooks({ clearFocusOnUpdate: true }) },
  { id: 'M25', description: '清空 selection', build: () => buildSubjectWithFaultHooks({ clearSelectionOnUpdate: true }) },
  { id: 'M26', description: '忽略中文 composition', build: () => buildSubjectWithFaultHooks({ ignoreImeComposition: true }) },
  { id: 'M27', description: '重复发送用户事件', build: () => buildSubjectWithFaultHooks({ duplicateUserEventDispatch: true }) },
  { id: 'M28', description: 'Worker 恢复重复执行已提交事件', build: () => buildSubjectWithFaultHooks({ replayCommittedEventsOnWorkerRecovery: true }) },
  { id: 'M29', description: 'Dispose 后保留旧节点索引', build: () => buildSubjectWithFaultHooks({ retainNodeIndexAfterDispose: true }) },
  {
    id: 'M30',
    description: '错误地把失败性能样本计为 0ms',
    build: () =>
      buildSubjectWithFaultHooks({}, (outcomes) => {
        // Real erroneous aggregator that coerces failed samples (`ok: false`) into `{ ok: true, durationMs: 0 }`!
        const silentlyCoerced = outcomes.map((o) => ({
          ok: true,
          durationMs: o.ok === true ? o.elapsedMs : 0,
        }));
        return validateAndSummarizePerformanceSeries({ rawSamples: silentlyCoerced });
      }),
  },
]);

export function runPhase04MutationSuite(options = {}) {
  const resultsDir = options.resultsDir ?? path.join(PHASE04_SCRIPTS_DIR, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });
  const t0 = performance.now();

  // 1. Evaluate unmodified production baseline
  const baselineStart = performance.now();
  const baselineOutcome = evaluateOpaqueCandidateSubject(buildSubjectWithFaultHooks({}));
  const baselineElapsedMs = Number((performance.now() - baselineStart).toFixed(2));

  // 2. Evaluate all 30 mutants blindly through the exact same opaque behavioral evaluator
  const mutantResults = [];
  let killedCount = 0;

  for (const mutant of PHASE04_THIRTY_MUTANTS) {
    const mStart = performance.now();
    const outcome = evaluateOpaqueCandidateSubject(mutant.build());
    const elapsedMs = Number((performance.now() - mStart).toFixed(2));
    const killed = !outcome.passed;
    if (killed) killedCount += 1;
    mutantResults.push({
      mutantId: mutant.id,
      description: mutant.description,
      status: killed ? 'KILLED' : 'SURVIVED',
      detectedByProbes: outcome.failures,
      failureReasonSummary: outcome.failures[0] ?? 'NONE_SURVIVED',
      durationMs: elapsedMs,
    });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    environment: collectPhase04EnvironmentMetadata(),
    productionBaselinePassed: baselineOutcome.passed,
    productionBaselineFailures: baselineOutcome.failures,
    productionBaselineDurationMs: baselineElapsedMs,
    totalMutants: PHASE04_THIRTY_MUTANTS.length,
    killedMutants: killedCount,
    survivedMutants: PHASE04_THIRTY_MUTANTS.length - killedCount,
    killRatePercent: Number(((killedCount / PHASE04_THIRTY_MUTANTS.length) * 100).toFixed(2)),
    allPassed:
      baselineOutcome.passed && killedCount === PHASE04_THIRTY_MUTANTS.length,
    totalDurationMs: Number((performance.now() - t0).toFixed(2)),
    mutants: mutantResults,
  };

  const outPath = path.join(resultsDir, 'mutation-report.json');
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return { report, outPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const { report, outPath } = runPhase04MutationSuite();
  console.log(
    `[phase-04 mutation anti-cheat] baseline=${report.productionBaselinePassed} | killed=${report.killedMutants}/${report.totalMutants} (${report.killRatePercent}%) in ${report.totalDurationMs}ms -> ${path.basename(outPath)}`,
  );
  if (!report.allPassed) {
    console.error('Baseline failures:', report.productionBaselineFailures);
    console.error(
      'Survived mutants:',
      report.mutants.filter((m) => m.status !== 'KILLED'),
    );
    process.exit(1);
  }
  process.exit(0);
}
