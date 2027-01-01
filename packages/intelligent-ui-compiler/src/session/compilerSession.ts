/**
 * Persistent Incremental Compiler Session (`CompilerSession`) Implementation.
 *
 * Guarantees:
 * - Zero global mutable document state; strict per-session isolation across concurrent/interleaved streams.
 * - True incremental `pushBytes(chunk: Uint8Array)` without rescanning historical text or cloning full
 *   `committedNodeIds` arrays on each push.
 * - Deterministic lifecycle semantics:
 *   - 0-byte heartbeat chunks produce zero mutations and `envelope: null`.
 *   - `finish(reason)` is idempotent for identical `reason` and throws `COMPILER_FINISH_CONFLICT` on conflicting reasons.
 *   - `pushBytes` after `finish`/`cancel` throws `COMPILER_SESSION_ALREADY_FINISHED`.
 *   - Any operation after `dispose()` throws `COMPILER_SESSION_DISPOSED`.
 * - Zero server-side execution of model-authored JavaScript (`eval`, `Function`, `vm` strictly absent).
 */

import { IncrementalProgramGenerator } from '../codegen/programGenerator.js';
import { FirstFrameTracker } from '../firstFrame/firstFrameJudge.js';
import { createStateIdentity, isValidIdentitySegment, type StateIdentity } from '../identity/stateIdentity.js';
import { PersistentIncrementalEngine } from '../lexer/persistentLexer.js';
import {
  BlockPatchStepCollector,
  IncrementalDiagnosticTable,
  PatchEnvelopeEmitter,
} from '../patch/patchEmitter.js';
import {
  loadFrozenComponentRegistry,
  type LoadedComponentRegistry,
} from '../registry/componentRegistry.js';
import { IncrementalSemanticAnalyzer } from '../semantics/incrementalAnalyzer.js';
import type {
  AttributeNode,
  CompletionStatus,
  DerivedDeclarationNode,
  DocumentNode,
  EventBindingNode,
  ExecutionEligibility,
  ExpressionNode,
  JSXChildNode,
  JSXElementNode,
  JSXFragmentNode,
  JavaScriptBlockNode,
  PendingTailKind,
  ResourceReferenceNode,
  StateDeclarationNode,
  StreamTermination,
  TopLevelNode,
} from '../types/ast.js';
import type { ProgramManifest } from '../types/program.js';
import {
  DEFAULT_RESOURCE_LIMITS,
  type CompileDelta,
  type CompilerMetrics,
  type CompilerSession,
  type CompilerSessionOptions,
  type ResourceLimits,
  type SerializedEnvelope,
  type StageTimingsMs,
  type TerminationReason,
} from '../types/session.js';
import { IncrementalUtf8Decoder } from '../utf8/incrementalDecoder.js';

export type CompilerLifecycleErrorCode =
  | 'COMPILER_INVALID_PROTOCOL'
  | 'COMPILER_INVALID_IDENTITY'
  | 'COMPILER_INVALID_LIMITS'
  | 'COMPILER_SESSION_DISPOSED'
  | 'COMPILER_SESSION_ALREADY_FINISHED'
  | 'COMPILER_FINISH_CONFLICT';

export class CompilerLifecycleError extends Error {
  readonly code: CompilerLifecycleErrorCode;

  constructor(code: CompilerLifecycleErrorCode, message: string) {
    super(message);
    this.name = 'CompilerLifecycleError';
    this.code = code;
  }
}

function remapDiagIds(
  ids: readonly number[],
  idToIndex: ReadonlyMap<number, number>,
): number[] {
  const out: number[] = [];
  for (const id of ids) {
    const idx = idToIndex.get(id);
    if (idx !== undefined) out.push(idx);
  }
  return out;
}

function remapExpressionNode(
  expr: ExpressionNode,
  idToIndex: ReadonlyMap<number, number>,
): ExpressionNode {
  return {
    ...expr,
    diagnosticRefs: remapDiagIds(expr.diagnosticRefs, idToIndex),
    ...(expr.nestedJsxElements
      ? {
          nestedJsxElements: expr.nestedJsxElements.map(
            (el) => remapJsxNode(el, idToIndex) as JSXElementNode,
          ),
        }
      : {}),
  };
}

function remapAttributeNode(
  attr: AttributeNode,
  idToIndex: ReadonlyMap<number, number>,
): AttributeNode {
  return {
    ...attr,
    diagnosticRefs: remapDiagIds(attr.diagnosticRefs, idToIndex),
    ...(attr.expression ? { expression: remapExpressionNode(attr.expression, idToIndex) } : {}),
  };
}

function remapEventNode(
  ev: EventBindingNode,
  idToIndex: ReadonlyMap<number, number>,
): EventBindingNode {
  return {
    ...ev,
    diagnosticRefs: remapDiagIds(ev.diagnosticRefs, idToIndex),
    expression: remapExpressionNode(ev.expression, idToIndex),
  };
}

function remapJsxChild(
  ch: JSXChildNode,
  idToIndex: ReadonlyMap<number, number>,
): JSXChildNode {
  if (ch.type === 'JSXElement' || ch.type === 'JSXFragment') {
    return remapJsxNode(ch, idToIndex);
  }
  if (ch.type === 'Expression') {
    return remapExpressionNode(ch, idToIndex);
  }
  return {
    ...ch,
    diagnosticRefs: remapDiagIds(ch.diagnosticRefs, idToIndex),
  };
}

function remapJsxNode(
  node: JSXElementNode | JSXFragmentNode,
  idToIndex: ReadonlyMap<number, number>,
): JSXElementNode | JSXFragmentNode {
  if (node.type === 'JSXFragment') {
    return {
      ...node,
      diagnosticRefs: remapDiagIds(node.diagnosticRefs, idToIndex),
      children: node.children.map((c) => remapJsxChild(c, idToIndex)),
    };
  }
  return {
    ...node,
    diagnosticRefs: remapDiagIds(node.diagnosticRefs, idToIndex),
    attributes: node.attributes.map((a) => remapAttributeNode(a, idToIndex)),
    events: node.events.map((e) => remapEventNode(e, idToIndex)),
    children: node.children.map((c) => remapJsxChild(c, idToIndex)),
  };
}

function remapJsBlockNode(
  node: JavaScriptBlockNode,
  idToIndex: ReadonlyMap<number, number>,
): JavaScriptBlockNode {
  return {
    ...node,
    diagnosticRefs: remapDiagIds(node.diagnosticRefs, idToIndex),
    stateDeclarations: node.stateDeclarations.map(
      (s): StateDeclarationNode => ({
        ...s,
        diagnosticRefs: remapDiagIds(s.diagnosticRefs, idToIndex),
      }),
    ),
    derivedDeclarations: node.derivedDeclarations.map(
      (d): DerivedDeclarationNode => ({
        ...d,
        diagnosticRefs: remapDiagIds(d.diagnosticRefs, idToIndex),
      }),
    ),
    resourceReferences: node.resourceReferences.map(
      (r): ResourceReferenceNode => ({
        ...r,
        diagnosticRefs: remapDiagIds(r.diagnosticRefs, idToIndex),
      }),
    ),
  };
}

function remapTopLevelNode(
  node: TopLevelNode,
  idToIndex: ReadonlyMap<number, number>,
): TopLevelNode {
  if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
    return remapJsxNode(node, idToIndex);
  }
  if (node.type === 'JavaScriptBlock') {
    return remapJsBlockNode(node, idToIndex);
  }
  return {
    ...node,
    diagnosticRefs: remapDiagIds(node.diagnosticRefs, idToIndex),
  };
}

class IncrementalCompilerSessionImpl implements CompilerSession {
  readonly sessionId: string;
  readonly messageId: string;
  readonly protocolIdentifier = 'iui-lang/1.0' as const;
  readonly specVersion = '1.0.0' as const;
  readonly componentRegistryVersion: string;
  readonly resourceLimits: ResourceLimits;

  private readonly stateIdentity: StateIdentity;
  private readonly registry: LoadedComponentRegistry;
  private readonly minCoalesceBytes: number;

  private readonly decoder: IncrementalUtf8Decoder;
  private readonly diagTable: IncrementalDiagnosticTable;
  private readonly analyzer: IncrementalSemanticAnalyzer;
  private readonly codegen: IncrementalProgramGenerator;
  private readonly collector: BlockPatchStepCollector;
  private readonly patchEmitter: PatchEnvelopeEmitter;
  private readonly engine: PersistentIncrementalEngine;
  private readonly firstFrameTracker: FirstFrameTracker;

  private readonly sessionStartPerfMs: number;
  private sessionCpuBaseline: NodeJS.CpuUsage | null = null;
  private finishedState: StreamTermination = 'STREAMING';
  private terminalReason: TerminationReason | 'CANCELLED' | null = null;
  private terminalDeltaCache: CompileDelta | null = null;
  private disposed = false;
  private documentLimitRejected = false;

  // Incremental O(1)-per-push commit & status state (NEVER scans or clones historical committed arrays)
  private trackedTopIdx = 0;
  private trackedDocSymbolIdx = 0;
  private committedByteOffset = 0;
  private committedNodeCount = 0;
  private contiguousCommittedOpen = true;
  private committedHasValidNode = false;
  private committedHasJsOrUi = false;
  private committedHasBlockedJsOrUi = false;
  private committedHasDeferredJsOrUi = false;
  private coalescedBufferedBytes = 0;

  // Measured stage timings & counters
  private readonly timings: StageTimingsMs = {
    utf8DecodeMs: 0,
    lexicalScanMs: 0,
    syntaxProcessMs: 0,
    estreeParseMs: 0,
    staticSemanticsMs: 0,
    dependencyGraphMs: 0,
    astBuildUpdateMs: 0,
    programCodegenMs: 0,
    patchBuildMs: 0,
    serializationMs: 0,
    adapterIpcMs: 0,
    finishMs: 0,
    totalWallMs: 0,
    totalCpuUserMs: 0,
    totalCpuSystemMs: 0,
  };

  private pushCount = 0;
  private emittedPatchCount = 0;
  private serializedBytes = 0;
  private patchPayloadBytes = 0;
  private wireBytes = 0;
  private peakRetainedBytes = 0;
  private snapshotExportCount = 0;
  private snapshotExportBytes = 0;

  constructor(options: CompilerSessionOptions, registry?: LoadedComponentRegistry) {
    const proto = options.protocolIdentifier ?? 'iui-lang/1.0';
    const spec = options.specVersion ?? '1.0.0';
    if (proto !== 'iui-lang/1.0' || spec !== '1.0.0') {
      throw new CompilerLifecycleError(
        'COMPILER_INVALID_PROTOCOL',
        `Unsupported protocol/spec "${proto}" @ "${spec}"; expected "iui-lang/1.0" @ "1.0.0"`,
      );
    }

    if (!isValidIdentitySegment(options.sessionId)) {
      throw new CompilerLifecycleError(
        'COMPILER_INVALID_IDENTITY',
        `Invalid sessionId "${String(options.sessionId)}"`,
      );
    }
    if (!isValidIdentitySegment(options.messageId)) {
      throw new CompilerLifecycleError(
        'COMPILER_INVALID_IDENTITY',
        `Invalid messageId "${String(options.messageId)}"`,
      );
    }

    const loadedReg = registry ?? loadFrozenComponentRegistry();
    if (
      options.componentRegistryVersion !== undefined &&
      options.componentRegistryVersion !== loadedReg.registryVersion
    ) {
      throw new CompilerLifecycleError(
        'COMPILER_INVALID_PROTOCOL',
        `Component registry version mismatch: requested "${options.componentRegistryVersion}", loaded "${loadedReg.registryVersion}"`,
      );
    }

    const mergedLimits: ResourceLimits = Object.freeze({
      ...DEFAULT_RESOURCE_LIMITS,
      ...(options.resourceLimits ?? {}),
    });
    for (const [k, v] of Object.entries(mergedLimits)) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) {
        throw new CompilerLifecycleError(
          'COMPILER_INVALID_LIMITS',
          `Invalid resource limit ${k}=${String(v)}; must be positive integer`,
        );
      }
    }

    this.sessionId = options.sessionId;
    this.messageId = options.messageId;
    this.registry = loadedReg;
    this.componentRegistryVersion = loadedReg.registryVersion;
    this.resourceLimits = mergedLimits;
    this.minCoalesceBytes = Math.max(0, options.minCoalesceBytes ?? 0);

    const conversationId = options.conversationId ?? `conv_${options.sessionId}`;
    const tenantId = options.tenantId ?? null;
    const instanceId = options.instanceId ?? 'doc';

    this.stateIdentity = createStateIdentity({
      tenantId,
      conversationId,
      messageId: this.messageId,
      instanceId,
    });

    this.decoder = new IncrementalUtf8Decoder(this.resourceLimits.maxDocumentBytes);
    this.diagTable = new IncrementalDiagnosticTable();
    this.analyzer = new IncrementalSemanticAnalyzer(
      this.registry,
      this.resourceLimits,
      this.decoder,
      {
        emit: (diag) => this.diagTable.emit(diag, false),
        get: (id) => this.diagTable.get(id),
      },
    );
    this.codegen = new IncrementalProgramGenerator({
      sessionId: this.sessionId,
      messageId: this.messageId,
      conversationId,
      tenantId,
      registry: this.registry,
      debugCodegenCorruptHook: options.debugCodegenCorruptHook,
    });
    this.collector = new BlockPatchStepCollector();
    this.patchEmitter = new PatchEnvelopeEmitter({
      sessionId: this.sessionId,
      messageId: this.messageId,
      stateIdentity: this.stateIdentity,
    });
    this.engine = new PersistentIncrementalEngine({
      decoder: this.decoder,
      limits: this.resourceLimits,
      diagTable: this.diagTable,
      analyzer: this.analyzer,
      codegen: this.codegen,
      collector: this.collector,
    });
    this.firstFrameTracker = new FirstFrameTracker();
    this.sessionStartPerfMs = performance.now();
  }

  get isFinished(): boolean {
    return this.terminalReason !== null;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new CompilerLifecycleError(
        'COMPILER_SESSION_DISPOSED',
        `CompilerSession "${this.sessionId}" has been disposed and cannot be reused`,
      );
    }
  }

  pushBytes(chunk: Uint8Array): CompileDelta {
    this.assertNotDisposed();
    if (this.terminalReason !== null) {
      throw new CompilerLifecycleError(
        'COMPILER_SESSION_ALREADY_FINISHED',
        `Cannot pushBytes into finished CompilerSession "${this.sessionId}" (${this.terminalReason})`,
      );
    }
    if (!(chunk instanceof Uint8Array)) {
      throw new TypeError('CompilerSession.pushBytes requires a Uint8Array raw UTF-8 byte chunk');
    }

    const wallStart = performance.now();
    if (this.sessionCpuBaseline === null) {
      this.sessionCpuBaseline = process.cpuUsage();
    }
    this.pushCount += 1;

    // Zero-byte heartbeat chunk: zero AST mutation, zero envelope emission
    if (chunk.byteLength === 0) {
      const statusPair = this.computeIncrementalDocumentStatus(true);
      this.recordElapsed(wallStart, false);
      return {
        sessionId: this.sessionId,
        messageId: this.messageId,
        state: 'STREAMING',
        revision: this.patchEmitter.currentRevision,
        documentStatus: statusPair.docStatus,
        executionEligibility: statusPair.docExecElig,
        committedByteOffset: this.committedByteOffset,
        committedNodeCount: this.committedNodeCount,
        newlyCommittedNodeIds: [],
        pendingTailStartByte: this.engine.pendingTailStartByte,
        pendingTailKind: this.engine.pendingTailKind,
        envelope: null,
        serializedEnvelope: null,
      };
    }

    // 1. Incremental UTF-8 decode
    const tDec0 = performance.now();
    const decRes = this.decoder.push(chunk);
    this.timings.utf8DecodeMs += performance.now() - tDec0;

    for (const inv of decRes.newInvalidSequences) {
      this.diagTable.emit({
        code: 'IUI-E101',
        severity: 'error',
        category: 'lexical',
        sourceSpan: this.decoder.spanFromBytes(inv.startByte, inv.endByte),
        message: inv.reason,
        recoveryAction: 'isolate_block',
        affectedBlock: null,
        recoverable: true,
      });
    }

    // 2. Immediate mid-stream whole-document byte cap enforcement (`maxDocumentBytes` -> `IUI-E504`)
    if (this.decoder.isByteCapExceeded) {
      const delta = this.handleWholeDocumentByteLimitExceeded('STREAMING', false, chunk.byteLength);
      this.recordElapsed(wallStart, false);
      return delta;
    }

    // 3. Advance persistent lexical / AST / incremental semantic / codegen engine
    this.engine.advance('STREAMING');

    // 4. Process newly committed top-level nodes & first-frame milestones in O(Δ topNodes)
    const relMs = performance.now() - this.sessionStartPerfMs;
    const newlyCommittedNodeIds = this.advanceIncrementalCommitTracker(relMs);
    const newlyDeclaredDocumentSymbols = this.collectNewDocumentSymbols();
    const milestoneDelta = this.observeActiveFrontierMilestones(relMs);
    const hasMilestoneDelta = milestoneDelta !== null;

    // 5. Compute O(1) incremental document status & eligibility
    const { docStatus, docExecElig } = this.computeIncrementalDocumentStatus(true);

    // 7. Bounded optional coalescing for ultra-fine 1-byte pushes (disabled by default: minCoalesceBytes === 0)
    this.coalescedBufferedBytes += chunk.byteLength;
    const hasImmediatePriority =
      newlyCommittedNodeIds.length > 0 ||
      this.collector.commitFragments.length > 0 ||
      this.collector.resourcePrefetchEntries.length > 0 ||
      hasMilestoneDelta ||
      this.diagTable.hasAnyActiveError();

    const shouldHoldForCoalesce =
      this.minCoalesceBytes > 0 &&
      !hasImmediatePriority &&
      this.coalescedBufferedBytes < this.minCoalesceBytes;

    const provisionalMdOffset = this.engine.provisionalStreamingCommittedByteOffset;
    const effectiveCommittedByteOffset =
      this.contiguousCommittedOpen && provisionalMdOffset > this.committedByteOffset
        ? provisionalMdOffset
        : this.committedByteOffset;

    let envelope = null;
    let serializedEnvelope: SerializedEnvelope | null = null;
    if (!shouldHoldForCoalesce) {
      const tPatch0 = performance.now();
      const docSpan = this.decoder.getDocumentSpan();
      const lineStyle = this.decoder.getLineEndingStyle(true);
      const pendingTailStartByte = this.engine.pendingTailStartByte;
      const pendingTailKind = this.engine.pendingTailKind;
      if (hasMilestoneDelta) {
        this.collector.addOp({
          op: 'UPDATE_COMMIT_BOUNDARY',
          totalBytes: this.decoder.totalBytes,
          hasBom: this.decoder.hasBom,
          lineEndingStyle: lineStyle,
          documentSpan: docSpan,
          documentCompletionStatus: docStatus,
          documentExecutionEligibility: docExecElig,
          newlyDeclaredDocumentSymbols,
          committedByteOffset: effectiveCommittedByteOffset,
          newlyCommittedNodeIds,
          pendingTailStartByte,
          pendingTailKind,
          firstFrameMilestones: milestoneDelta,
        });
      } else {
        this.collector.addOp({
          op: 'UPDATE_COMMIT_BOUNDARY',
          totalBytes: this.decoder.totalBytes,
          hasBom: this.decoder.hasBom,
          lineEndingStyle: lineStyle,
          documentSpan: docSpan,
          documentCompletionStatus: docStatus,
          documentExecutionEligibility: docExecElig,
          newlyDeclaredDocumentSymbols,
          committedByteOffset: effectiveCommittedByteOffset,
          newlyCommittedNodeIds,
          pendingTailStartByte,
          pendingTailKind,
        });
      }

      const diagDelta = this.diagTable.flushDelta();
      const patchComputeMs = performance.now() - tPatch0;
      const built = this.patchEmitter.buildWireReadyEnvelope({
        collector: this.collector,
        diagnosticsDelta: diagDelta,
        terminationState: 'STREAMING',
        isFinal: false,
        inputBytesTotal: this.decoder.totalBytes,
        deltaInputBytes: this.coalescedBufferedBytes,
        patchComputeMs,
      });
      this.timings.patchBuildMs += performance.now() - tPatch0;
      this.coalescedBufferedBytes = 0;

      if (built) {
        envelope = built.envelope;
        serializedEnvelope = built.serializedEnvelope;
        this.accountEmittedEnvelope(built.envelope);
      }
    }

    this.updatePeakRetainedBytes();
    this.recordElapsed(wallStart, false);

    return {
      sessionId: this.sessionId,
      messageId: this.messageId,
      state: 'STREAMING',
      revision: this.patchEmitter.currentRevision,
      documentStatus: docStatus,
      executionEligibility: docExecElig,
      committedByteOffset: this.committedByteOffset,
      committedNodeCount: this.committedNodeCount,
      newlyCommittedNodeIds,
      pendingTailStartByte: this.engine.pendingTailStartByte,
      pendingTailKind: this.engine.pendingTailKind,
      envelope,
      serializedEnvelope,
    };
  }

  finish(reason: TerminationReason = 'EOF_NORMAL'): CompileDelta {
    this.assertNotDisposed();
    if (
      reason !== 'EOF_NORMAL' &&
      reason !== 'EOF_TRUNCATED_TOKEN_LIMIT' &&
      reason !== 'EOF_ABORTED_NETWORK'
    ) {
      throw new CompilerLifecycleError(
        'COMPILER_FINISH_CONFLICT',
        `Invalid termination reason "${String(reason)}"`,
      );
    }

    // Idempotent repeat finish with identical reason; deterministic rejection on conflicting reason
    if (this.terminalReason !== null) {
      if (this.terminalReason === reason && this.terminalDeltaCache) {
        return {
          ...this.terminalDeltaCache,
          newlyCommittedNodeIds: [],
          envelope: null,
          serializedEnvelope: null,
        };
      }
      throw new CompilerLifecycleError(
        'COMPILER_FINISH_CONFLICT',
        `CompilerSession "${this.sessionId}" already terminated with "${this.terminalReason}"; cannot finish with "${reason}"`,
      );
    }

    const wallStart = performance.now();
    if (this.sessionCpuBaseline === null) {
      this.sessionCpuBaseline = process.cpuUsage();
    }

    this.terminalReason = reason;
    this.finishedState = reason;

    // 1. Finalize UTF-8 decoder (flushes any trailing incomplete UTF-8 bytes as IUI-E101)
    const tDec0 = performance.now();
    const trailingInvalids = this.decoder.finalizeStream(reason);
    this.timings.utf8DecodeMs += performance.now() - tDec0;

    for (const inv of trailingInvalids) {
      this.diagTable.emit({
        code: 'IUI-E101',
        severity: 'error',
        category: 'lexical',
        sourceSpan: this.decoder.spanFromBytes(inv.startByte, inv.endByte),
        message: inv.reason,
        recoveryAction: 'isolate_block',
        affectedBlock: null,
        recoverable: true,
      });
    }

    if (this.decoder.isByteCapExceeded || this.documentLimitRejected) {
      const relMs = performance.now() - this.sessionStartPerfMs;
      this.firstFrameTracker.markFinished(reason, relMs);
      const delta = this.handleWholeDocumentByteLimitExceeded(reason, true, this.coalescedBufferedBytes);
      this.coalescedBufferedBytes = 0;
      this.terminalDeltaCache = {
        ...delta,
        newlyCommittedNodeIds: [],
        envelope: null,
        serializedEnvelope: null,
      };
      this.recordElapsed(wallStart, true);
      return delta;
    }

    // 2. Finalize engine at EOF (normal or truncated/aborted)
    this.engine.advance(reason);

    // 3. Recompute exact post-EOF top-level commit tracking (note: streaming-errored JSX may promote to REJECTED at EOF)
    const relMs = performance.now() - this.sessionStartPerfMs;
    const newlyCommittedNodeIds = this.reconcileFinalCommitTracker(relMs);
    const newlyDeclaredDocumentSymbols = this.collectNewDocumentSymbols();
    const finMilestone = this.firstFrameTracker.markFinished(reason, relMs);

    const { docStatus, docExecElig } = this.computeIncrementalDocumentStatus(false);

    const tPatch0 = performance.now();
    this.collector.addOp({
      op: 'UPDATE_COMMIT_BOUNDARY',
      totalBytes: this.decoder.totalBytes,
      hasBom: this.decoder.hasBom,
      lineEndingStyle: this.decoder.getLineEndingStyle(false),
      documentSpan: this.decoder.getDocumentSpan(),
      documentCompletionStatus: docStatus,
      documentExecutionEligibility: docExecElig,
      newlyDeclaredDocumentSymbols,
      committedByteOffset: this.committedByteOffset,
      newlyCommittedNodeIds,
      pendingTailStartByte: this.decoder.totalBytes,
      pendingTailKind: 'NONE',
      firstFrameMilestones: finMilestone,
    });

    if (reason === 'EOF_NORMAL') {
      this.collector.addOp({
        op: 'STREAM_COMPLETE',
        reason: 'EOF_NORMAL',
        totalBytes: this.decoder.totalBytes,
        finalDocumentStatus: docStatus,
        finalExecutionEligibility: docExecElig,
      });
    } else {
      this.collector.addOp({
        op: 'STREAM_TERMINATED_ABNORMAL',
        reason,
        totalBytes: this.decoder.totalBytes,
        finalDocumentStatus: docStatus,
        finalExecutionEligibility: docExecElig,
      });
    }

    const diagDelta = this.diagTable.flushDelta();
    const patchComputeMs = performance.now() - tPatch0;
    const built = this.patchEmitter.buildWireReadyEnvelope({
      collector: this.collector,
      diagnosticsDelta: diagDelta,
      terminationState: reason,
      isFinal: true,
      inputBytesTotal: this.decoder.totalBytes,
      deltaInputBytes: this.coalescedBufferedBytes,
      patchComputeMs,
    });
    const envelope = built?.envelope ?? null;
    const serializedEnvelope = built?.serializedEnvelope ?? null;
    this.timings.patchBuildMs += performance.now() - tPatch0;
    this.coalescedBufferedBytes = 0;

    if (envelope) {
      this.accountEmittedEnvelope(envelope);
    }

    this.updatePeakRetainedBytes();
    this.recordElapsed(wallStart, true);

    const delta: CompileDelta = {
      sessionId: this.sessionId,
      messageId: this.messageId,
      state: reason,
      revision: this.patchEmitter.currentRevision,
      documentStatus: docStatus,
      executionEligibility: docExecElig,
      committedByteOffset: this.committedByteOffset,
      committedNodeCount: this.committedNodeCount,
      newlyCommittedNodeIds,
      pendingTailStartByte: this.decoder.totalBytes,
      pendingTailKind: 'NONE',
      envelope,
      serializedEnvelope,
    };
    this.terminalDeltaCache = {
      ...delta,
      newlyCommittedNodeIds: [],
      envelope: null,
      serializedEnvelope: null,
    };
    return delta;
  }

  cancel(): CompileDelta {
    this.assertNotDisposed();
    if (this.terminalReason !== null && this.terminalDeltaCache) {
      return {
        ...this.terminalDeltaCache,
        newlyCommittedNodeIds: [],
        envelope: null,
        serializedEnvelope: null,
      };
    }
    return this.finish('EOF_ABORTED_NETWORK');
  }

  private handleWholeDocumentByteLimitExceeded(
    terminationState: StreamTermination,
    isFinal: boolean,
    deltaBytes: number,
  ): CompileDelta {
    if (!this.documentLimitRejected) {
      this.documentLimitRejected = true;
      // Immediately release active AST, lexer stacks, scope tables, and codegen buffers
      this.engine.dispose();
      this.analyzer.dispose();
      this.codegen.dispose();
      this.collector.reset();
      this.trackedTopIdx = 0;
      this.trackedDocSymbolIdx = 0;
      this.committedByteOffset = 0;
      this.committedNodeCount = 0;
      this.contiguousCommittedOpen = false;
      this.committedHasValidNode = false;
      this.committedHasJsOrUi = false;
      this.committedHasBlockedJsOrUi = false;
      this.committedHasDeferredJsOrUi = false;
    }

    // Keep only prior invalid UTF-8 diagnostics (IUI-E101) and replace whole-doc IUI-E504 span with [0, totalBytes)
    this.diagTable.retireWhere((d) => d.code !== 'IUI-E101');
    this.diagTable.emit({
      code: 'IUI-E504',
      severity: 'error',
      category: 'limits',
      sourceSpan: this.decoder.spanFromBytes(0, this.decoder.totalBytes),
      message: `Document byte size ${this.decoder.totalBytes} exceeds maxDocumentBytes (${this.resourceLimits.maxDocumentBytes})`,
      recoveryAction: 'reject_document',
      affectedBlock: null,
      recoverable: false,
    });

    const tPatch0 = performance.now();
    this.collector.addOp({
      op: 'UPDATE_COMMIT_BOUNDARY',
      totalBytes: this.decoder.totalBytes,
      hasBom: this.decoder.hasBom,
      lineEndingStyle: this.decoder.getLineEndingStyle(!isFinal),
      documentSpan: this.decoder.spanFromBytes(0, this.decoder.totalBytes),
      documentCompletionStatus: 'REJECTED',
      documentExecutionEligibility: 'BLOCKED_INVALID',
      newlyDeclaredDocumentSymbols: [],
      committedByteOffset: 0,
      newlyCommittedNodeIds: [],
      pendingTailStartByte: 0,
      pendingTailKind: 'NONE',
    });
    this.collector.addOp({
      op: 'STREAM_TERMINATED_ABNORMAL',
      reason: 'REJECTED_LIMIT',
      totalBytes: this.decoder.totalBytes,
      finalDocumentStatus: 'REJECTED',
      finalExecutionEligibility: 'BLOCKED_INVALID',
      rejectAllChildren: true,
    });

    const diagDelta = this.diagTable.flushDelta();
    const patchComputeMs = performance.now() - tPatch0;
    const built = this.patchEmitter.buildWireReadyEnvelope({
      collector: this.collector,
      diagnosticsDelta: diagDelta,
      terminationState,
      isFinal,
      inputBytesTotal: this.decoder.totalBytes,
      deltaInputBytes: deltaBytes,
      patchComputeMs,
    });
    const envelope = built?.envelope ?? null;
    const serializedEnvelope = built?.serializedEnvelope ?? null;
    this.timings.patchBuildMs += performance.now() - tPatch0;

    if (envelope) {
      this.accountEmittedEnvelope(envelope);
    }
    this.updatePeakRetainedBytes();

    return {
      sessionId: this.sessionId,
      messageId: this.messageId,
      state: terminationState,
      revision: this.patchEmitter.currentRevision,
      documentStatus: 'REJECTED',
      executionEligibility: 'BLOCKED_INVALID',
      committedByteOffset: 0,
      committedNodeCount: 0,
      newlyCommittedNodeIds: [],
      pendingTailStartByte: 0,
      pendingTailKind: 'NONE',
      envelope,
      serializedEnvelope,
    };
  }

  private advanceIncrementalCommitTracker(relMs: number): string[] {
    const newlyCommitted: string[] = [];
    const topNodes = this.engine.committedTopNodes;
    while (this.trackedTopIdx < topNodes.length) {
      const node = topNodes[this.trackedTopIdx];
      this.trackedTopIdx += 1;

      const curMilestones = this.firstFrameTracker.current;
      const shouldObserveMilestone =
        !this.firstFrameTracker.allCompilerMilestonesReached &&
        (!curMilestones.FIRST_PARSEABLE_NODE.reached ||
          !curMilestones.FIRST_PREVIEWABLE_STRUCTURE.reached ||
          !curMilestones.FIRST_VISIBLE_CONTENT_CANDIDATE.reached ||
          this.engine.hasSeenInteractiveSubtree ||
          this.analyzer.documentSymbols.size > 0 ||
          this.codegen.totalCodegenBytes > 0);
      if (shouldObserveMilestone) {
        this.firstFrameTracker.observeNode(
          node,
          this.registry,
          relMs,
          this.pushCount,
          this.decoder.totalBytes,
          this.engine.openTagClosedNodeIds,
        );
      }

      if (node.completionStatus === 'COMMITTED') {
        newlyCommitted.push(node.identity.nodeId);
        this.committedNodeCount += 1;
        if (this.contiguousCommittedOpen) {
          this.committedByteOffset = node.sourceSpan.endByte;
        }
      } else {
        this.contiguousCommittedOpen = false;
      }

      if (
        node.completionStatus === 'COMMITTED' ||
        node.completionStatus === 'PREVIEWABLE'
      ) {
        this.committedHasValidNode = true;
      }

      if (
        node.type === 'JavaScriptBlock' ||
        node.type === 'JSXElement' ||
        node.type === 'JSXFragment'
      ) {
        this.committedHasJsOrUi = true;
        if (node.executionEligibility === 'BLOCKED_INVALID') {
          this.committedHasBlockedJsOrUi = true;
        } else if (node.executionEligibility === 'DEFERRED_INCOMPLETE') {
          this.committedHasDeferredJsOrUi = true;
        }
      }
    }
    return newlyCommitted;
  }

  private reconcileFinalCommitTracker(relMs: number): string[] {
    // Observe any newly committed nodes at EOF first
    const newlyCommitted = this.advanceIncrementalCommitTracker(relMs);

    // Reconcile document-level flags once at final EOF (handles streaming RECOVERABLE -> EOF REJECTED promotions)
    this.committedByteOffset = 0;
    this.committedNodeCount = 0;
    this.contiguousCommittedOpen = true;
    this.committedHasValidNode = false;
    this.committedHasJsOrUi = false;
    this.committedHasBlockedJsOrUi = false;
    this.committedHasDeferredJsOrUi = false;

    for (const node of this.engine.committedTopNodes) {
      if (node.completionStatus === 'COMMITTED') {
        this.committedNodeCount += 1;
        if (this.contiguousCommittedOpen) {
          this.committedByteOffset = node.sourceSpan.endByte;
        }
      } else {
        this.contiguousCommittedOpen = false;
      }

      if (
        node.completionStatus === 'COMMITTED' ||
        node.completionStatus === 'PREVIEWABLE'
      ) {
        this.committedHasValidNode = true;
      }

      if (
        node.type === 'JavaScriptBlock' ||
        node.type === 'JSXElement' ||
        node.type === 'JSXFragment'
      ) {
        this.committedHasJsOrUi = true;
        if (node.executionEligibility === 'BLOCKED_INVALID') {
          this.committedHasBlockedJsOrUi = true;
        } else if (node.executionEligibility === 'DEFERRED_INCOMPLETE') {
          this.committedHasDeferredJsOrUi = true;
        }
      }
    }

    return newlyCommitted;
  }

  private observeActiveFrontierMilestones(
    relMs: number,
  ): ReturnType<FirstFrameTracker['observeNode']> | null {
    // Only evaluate First-Frame milestones when at least one milestone is still unreached!
    if (this.firstFrameTracker.allCompilerMilestonesReached) {
      return null;
    }
    const cur = this.firstFrameTracker.current;

    // Drain ONLY newly closed child subtrees + O(1) active top-of-stack frontier summary (ZERO sliceText!)
    const frontierCandidates = this.engine.drainFrontierMilestoneCandidates({
      needParseable: !cur.FIRST_PARSEABLE_NODE.reached,
      needPreviewable: !cur.FIRST_PREVIEWABLE_STRUCTURE.reached,
      needVisible: !cur.FIRST_VISIBLE_CONTENT_CANDIDATE.reached,
      needInteractive: !cur.FIRST_INTERACTIVE_PROGRAM_READY.reached,
    });
    if (frontierCandidates.length === 0) {
      return null;
    }
    let merged: Record<string, unknown> | null = null;
    for (let i = 0; i < frontierCandidates.length; i += 1) {
      const d = this.firstFrameTracker.observeNode(
        frontierCandidates[i],
        this.registry,
        relMs,
        this.pushCount,
        this.decoder.totalBytes,
        this.engine.openTagClosedNodeIds,
      );
      for (const k in d) {
        if (Object.prototype.hasOwnProperty.call(d, k)) {
          if (merged === null) merged = {};
          merged[k] = (d as Record<string, unknown>)[k];
        }
      }
    }
    return merged as ReturnType<FirstFrameTracker['observeNode']> | null;
  }

  private collectNewDocumentSymbols(): string[] {
    if (this.analyzer.documentSymbols.size <= this.trackedDocSymbolIdx) {
      return [];
    }
    const keys = Array.from(this.analyzer.documentSymbols.keys());
    const delta = keys.slice(this.trackedDocSymbolIdx);
    this.trackedDocSymbolIdx = keys.length;
    return delta;
  }

  private computeIncrementalDocumentStatus(isStreaming: boolean): {
    docStatus: CompletionStatus;
    docExecElig: ExecutionEligibility;
  } {
    if (this.documentLimitRejected) {
      return { docStatus: 'REJECTED', docExecElig: 'BLOCKED_INVALID' };
    }

    // Active frontier nodes (at most 1..2 items beyond committedTopNodes)
    let frontierCount = 0;
    let frontierHasValid = false;
    let frontierHasPendingOrPreview = false;
    let frontierHasJsOrUi = false;
    let frontierHasBlockedJsOrUi = false;
    let frontierHasDeferredJsOrUi = false;

    if (isStreaming) {
      const tail = this.engine.buildActiveFrontierSummary();
      frontierCount = tail.activeNodeCount;
      frontierHasValid = tail.hasValidCommittedOrPreview;
      frontierHasPendingOrPreview = tail.hasPendingOrPreview;
      frontierHasJsOrUi = tail.hasJsOrUi;
      frontierHasBlockedJsOrUi = tail.hasBlockedJsOrUi;
      frontierHasDeferredJsOrUi = tail.hasDeferredJsOrUi;
    }

    const totalTopCount = this.engine.committedTopNodes.length + frontierCount;
    const hasAnyErrorDiag = this.diagTable.hasAnyActiveError();
    const hasUnclosedFenceWarn = this.diagTable.hasActiveCode('IUI-W102');
    const hasAnyValid = this.committedHasValidNode || frontierHasValid;
    const hasAnyPending =
      this.engine.pendingTailKind !== 'NONE' || frontierHasPendingOrPreview;

    let docStatus: CompletionStatus = 'COMMITTED';
    if (totalTopCount === 0) {
      docStatus = isStreaming ? 'PENDING' : hasAnyErrorDiag ? 'REJECTED' : 'COMMITTED';
    } else if (hasAnyErrorDiag) {
      docStatus = hasAnyValid ? 'RECOVERABLE' : 'REJECTED';
    } else if (isStreaming) {
      if (hasAnyPending) {
        docStatus = hasAnyValid ? 'PREVIEWABLE' : 'PENDING';
      } else {
        docStatus = 'COMMITTED';
      }
    } else if (hasUnclosedFenceWarn) {
      docStatus = 'RECOVERABLE';
    } else {
      docStatus = 'COMMITTED';
    }

    let docExecElig: ExecutionEligibility = 'NOT_APPLICABLE';
    if (this.committedHasJsOrUi || frontierHasJsOrUi) {
      if (this.committedHasBlockedJsOrUi || frontierHasBlockedJsOrUi) {
        docExecElig = 'BLOCKED_INVALID';
      } else if (this.committedHasDeferredJsOrUi || frontierHasDeferredJsOrUi) {
        docExecElig = 'DEFERRED_INCOMPLETE';
      } else {
        docExecElig = 'ELIGIBLE';
      }
    }

    return { docStatus, docExecElig };
  }

  private accountEmittedEnvelope(_envelope: NonNullable<CompileDelta['envelope']>): void {
    this.emittedPatchCount += 1;
    const jsonBytes = this.patchEmitter.lastBuiltEnvelopeByteLength;
    this.timings.serializationMs += this.patchEmitter.lastBuiltSerializationMs;
    this.patchPayloadBytes += jsonBytes;
    this.serializedBytes += jsonBytes;
  }

  private updatePeakRetainedBytes(): void {
    const est =
      this.decoder.retainedMemoryBytesEstimate +
      this.engine.committedTopNodes.length * 320 +
      this.codegen.totalCodegenBytes;
    if (est > this.peakRetainedBytes) {
      this.peakRetainedBytes = est;
    }
  }

  private recordElapsed(wallStart: number, isFinishCall: boolean): void {
    const wallDelta = performance.now() - wallStart;
    this.timings.totalWallMs += wallDelta;
    if (isFinishCall) {
      this.timings.finishMs += wallDelta;
      if (this.sessionCpuBaseline !== null) {
        const cpuDelta = process.cpuUsage(this.sessionCpuBaseline);
        this.timings.totalCpuUserMs = cpuDelta.user / 1000;
        this.timings.totalCpuSystemMs = cpuDelta.system / 1000;
        this.sessionCpuBaseline = null;
      }
    }
  }

  recordWireBytes(
    wireBytesDelta: number,
    serializationBytesDelta = 0,
    adapterMsDelta = 0,
  ): void {
    this.assertNotDisposed();
    this.wireBytes += Math.max(0, wireBytesDelta);
    this.serializedBytes += Math.max(0, serializationBytesDelta);
    this.timings.adapterIpcMs += Math.max(0, adapterMsDelta);
  }

  getMetrics(): CompilerMetrics {
    this.assertNotDisposed();
    if (this.sessionCpuBaseline !== null && this.terminalReason === null) {
      const cpuNow = process.cpuUsage(this.sessionCpuBaseline);
      this.timings.totalCpuUserMs = cpuNow.user / 1000;
      this.timings.totalCpuSystemMs = cpuNow.system / 1000;
    }
    const pendingTailStart = this.engine.pendingTailStartByte;
    const pendingTailBytes =
      this.terminalReason !== null || this.documentLimitRejected
        ? 0
        : Math.max(0, this.decoder.totalBytes - pendingTailStart);

    return {
      inputBytes: this.decoder.totalBytes,
      decodedBytes: this.decoder.decodedBytes,
      lexicalBytesVisited: this.engine.lexicalBytesVisited,
      historicalBytesRevisited: this.engine.historicalBytesRevisited,
      historicalLexicalBytesRevisited: this.engine.historicalBytesRevisited,
      sliceTextCalls: this.decoder.sliceTextCalls,
      sliceTextRequestedCodeUnits: this.decoder.sliceTextRequestedCodeUnits,
      sliceTextRequestedBytes: this.decoder.sliceTextRequestedBytes,
      historicalTextBytesMaterialized: this.decoder.historicalTextBytesMaterialized,
      decoderPageJoins: this.decoder.decoderPageJoins,
      textMaterializationBytes:
        this.decoder.sliceTextRequestedBytes + this.engine.assembledTextJoinBytes,
      frontierCandidateTextBytes: this.engine.frontierCandidateTextBytes,
      milestoneNodesVisited: this.firstFrameTracker.milestoneNodesVisited,
      parserInputBytes: this.analyzer.work.parserInputBytes,
      reparsedHistoricalBytes: this.analyzer.work.reparsedHistoricalBytes,
      semanticNodesVisited: this.analyzer.work.semanticNodesVisited,
      astNodesCreated: this.engine.astNodesCreated,
      astNodesUpdated: this.engine.astNodesUpdated,
      astNodesReused: this.engine.astNodesReused,
      fullDocumentReparseCount: this.analyzer.work.fullDocumentReparseCount,
      unitCloseAnalysisCount: this.analyzer.work.unitCloseAnalysisCount,
      unitCloseAnalysisBytes: this.analyzer.work.unitCloseAnalysisBytes,
      snapshotExportCount: this.snapshotExportCount,
      snapshotExportBytes: this.snapshotExportBytes,
      codegenBytes: this.codegen.totalCodegenBytes,
      programCodegenBytes: this.codegen.totalCodegenBytes,
      serializedBytes: this.serializedBytes,
      serializedEnvelopeBytes: this.serializedBytes,
      patchPayloadBytes: this.patchPayloadBytes,
      wireBytes: this.wireBytes,
      actualLoopbackReceivedBytes: this.wireBytes,
      pendingTailBytes,
      peakRetainedBytes: this.peakRetainedBytes,
      pushCount: this.pushCount,
      emittedPatchCount: this.emittedPatchCount,
      timingsMs: {
        utf8DecodeMs: Number(this.timings.utf8DecodeMs.toFixed(4)),
        lexicalScanMs: Number(this.engine.lexicalScanMs.toFixed(4)),
        syntaxProcessMs: Number(this.engine.syntaxProcessMs.toFixed(4)),
        estreeParseMs: Number(this.analyzer.work.estreeParseMs.toFixed(4)),
        staticSemanticsMs: Number(this.analyzer.work.staticSemanticsMs.toFixed(4)),
        dependencyGraphMs: Number(this.analyzer.work.dependencyGraphMs.toFixed(4)),
        astBuildUpdateMs: Number(this.engine.astBuildUpdateMs.toFixed(4)),
        programCodegenMs: Number(this.codegen.totalCodegenMs.toFixed(4)),
        patchBuildMs: Number(this.timings.patchBuildMs.toFixed(4)),
        serializationMs: Number(this.timings.serializationMs.toFixed(4)),
        adapterIpcMs: Number(this.timings.adapterIpcMs.toFixed(4)),
        finishMs: Number(this.timings.finishMs.toFixed(4)),
        totalWallMs: Number(this.timings.totalWallMs.toFixed(4)),
        totalCpuUserMs: Number(this.timings.totalCpuUserMs.toFixed(4)),
        totalCpuSystemMs: Number(this.timings.totalCpuSystemMs.toFixed(4)),
      },
      firstFrameMilestones: this.firstFrameTracker.current,
    };
  }

  exportAstSnapshot(): DocumentNode {
    this.assertNotDisposed();
    this.decoder.inSnapshotExport = true;
    try {
      const isStreaming = this.finishedState === 'STREAMING';
      const { diagnostics, idToIndex } = this.diagTable.exportCompacted();

      let doc: DocumentNode;
      if (this.documentLimitRejected) {
        doc = {
          type: 'Document',
          specVersion: '1.0.0',
          astSchemaVersion: '1.0.0',
          sourceMeta: {
            totalBytes: this.decoder.totalBytes,
            hasBom: this.decoder.hasBom,
            lineEndingStyle: this.decoder.getLineEndingStyle(isStreaming),
            streamTermination: this.finishedState,
          },
          sourceSpan: this.decoder.spanFromBytes(0, this.decoder.totalBytes),
          completionStatus: 'REJECTED',
          executionEligibility: 'BLOCKED_INVALID',
          synthetic: false,
          scope: {
            scopeKind: 'document',
            scopeId: 'doc',
            parentScopeId: null,
            declaredSymbols: [],
          },
          identity: {
            nodeId: 'doc',
            blockId: null,
            parentScopePath: '',
            localKey: null,
            componentType: null,
            stateDeclarationId: null,
          },
          commitBoundary: {
            committedByteOffset: 0,
            committedNodeIds: [],
            pendingTailStartByte: 0,
            pendingTailKind: 'NONE',
          },
          children: [],
          diagnostics,
          diagnosticRefs: diagnostics.map((_, i) => i),
          resourcePrefetchPlan: [],
        };
      } else {
        const rawTop = this.engine.buildCurrentTopLevelSnapshot(isStreaming);
        const children = rawTop.map((n) => remapTopLevelNode(n, idToIndex));

        const committedNodeIds: string[] = [];
        let committedByteOffset = 0;
        let contiguous = true;
        for (const ch of children) {
          if (ch.completionStatus === 'COMMITTED') {
            committedNodeIds.push(ch.identity.nodeId);
            if (contiguous) committedByteOffset = ch.sourceSpan.endByte;
          } else {
            contiguous = false;
          }
        }

        const { docStatus, docExecElig } = this.computeIncrementalDocumentStatus(isStreaming);
        const pendingTailKind: PendingTailKind = isStreaming ? this.engine.pendingTailKind : 'NONE';
        const pendingTailStartByte =
          pendingTailKind === 'NONE' ? this.decoder.totalBytes : this.engine.pendingTailStartByte;

        doc = {
          type: 'Document',
          specVersion: '1.0.0',
          astSchemaVersion: '1.0.0',
          sourceMeta: {
            totalBytes: this.decoder.totalBytes,
            hasBom: this.decoder.hasBom,
            lineEndingStyle: this.decoder.getLineEndingStyle(isStreaming),
            streamTermination: this.finishedState,
          },
          sourceSpan: this.decoder.spanFromBytes(0, this.decoder.totalBytes),
          completionStatus: docStatus,
          executionEligibility: docExecElig,
          synthetic: false,
          scope: {
            scopeKind: 'document',
            scopeId: 'doc',
            parentScopeId: null,
            declaredSymbols: Array.from(this.analyzer.documentSymbols.keys()),
          },
          identity: {
            nodeId: 'doc',
            blockId: null,
            parentScopePath: '',
            localKey: null,
            componentType: null,
            stateDeclarationId: null,
          },
          commitBoundary: {
            committedByteOffset,
            committedNodeIds,
            pendingTailStartByte,
            pendingTailKind,
          },
          children,
          diagnostics,
          diagnosticRefs: diagnostics.map((_, i) => i),
          resourcePrefetchPlan: [...this.analyzer.resourcePrefetchPlan],
        };
      }

      this.snapshotExportCount += 1;
      this.snapshotExportBytes += Buffer.byteLength(JSON.stringify(doc), 'utf8');
      return doc;
    } finally {
      this.decoder.inSnapshotExport = false;
    }
  }

  exportProgramSnapshot(): ProgramManifest {
    this.assertNotDisposed();
    this.decoder.inSnapshotExport = true;
    try {
      const isStreaming = this.finishedState === 'STREAMING';
      const topNodes = this.documentLimitRejected
        ? []
        : isStreaming
          ? this.engine.buildCurrentTopLevelSnapshot(true)
          : this.engine.committedTopNodes;
      const topIds = topNodes.map((n) => n.identity.nodeId);
      const manifest = this.codegen.exportManifest(
        this.patchEmitter.currentRevision,
        topIds,
        this.analyzer,
        isStreaming ? topNodes : undefined,
      );
      this.snapshotExportCount += 1;
      this.snapshotExportBytes += Buffer.byteLength(JSON.stringify(manifest), 'utf8');
      return manifest;
    } finally {
      this.decoder.inSnapshotExport = false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.terminalDeltaCache = null;
    this.collector.reset();
    this.diagTable.clear();
    this.engine.dispose();
    this.analyzer.dispose();
    this.codegen.dispose();
    this.decoder.dispose();
  }
}

export function createCompilerSession(
  options: CompilerSessionOptions,
  registry?: LoadedComponentRegistry,
): CompilerSession {
  return new IncrementalCompilerSessionImpl(options, registry);
}
