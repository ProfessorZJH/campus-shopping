/**
 * Monotonic BlockPatchEnvelope v1.0 Builder & Diagnostic Delta Tracker.
 *
 * Guarantees:
 * - Strict sequence monotonicity (`1, 2, 3, ...`) and causal `baseRevision -> revision` chaining.
 * - Deterministic `envelopeHash` computed over envelope header, operations, programDelta,
 *   diagnosticsDelta, and resourcePrefetchDelta.
 * - Emits ONLY newly added/updated operations, fragments, diagnostics, and resource prefetches;
 *   never retransmits historical committed AST subtrees or historical JS fragments.
 */

import { computeDeterministicHash, type StateIdentity } from '../identity/stateIdentity.js';
import type { Diagnostic, StreamTermination } from '../types/ast.js';
import {
  PATCH_PROTOCOL_VERSION,
  type BlockPatchEnvelope,
  type DiagnosticsDelta,
  type IndexedDiagnostic,
  type NodeDiagnosticBinding,
  type PatchOperation,
  type ProgramDelta,
  type ResourcePrefetchDeltaEntry,
} from '../types/patch.js';
import type {
  ComponentInstruction,
  DerivedDeclarationDescriptor,
  EventFunctionDescriptor,
  ProgramDependency,
  ProgramFragment,
  ResourceTargetBindingDelta,
  RuntimePropValidationRequirement,
  SourceMapping,
  StateDeclarationDescriptor,
} from '../types/program.js';

export class IncrementalDiagnosticTable {
  private nextId = 1;
  private readonly activeById = new Map<number, { diag: Diagnostic; transient: boolean }>();
  private activeErrorCount = 0;
  private readonly activeCountByCode = new Map<string, number>();
  private pendingAdded: IndexedDiagnostic[] = [];
  private readonly pendingAddedIds = new Set<number>();
  private pendingRetired: number[] = [];
  private pendingNodeBindings = new Map<string, readonly number[]>();

  emit(diag: Diagnostic, transient = false): number {
    const id = this.nextId;
    this.nextId += 1;
    this.activeById.set(id, { diag, transient });
    if (diag.severity === 'error') {
      this.activeErrorCount += 1;
    }
    this.activeCountByCode.set(diag.code, (this.activeCountByCode.get(diag.code) ?? 0) + 1);
    this.pendingAdded.push({ id, diagnostic: diag });
    this.pendingAddedIds.add(id);
    return id;
  }

  get(id: number): Diagnostic | undefined {
    return this.activeById.get(id)?.diag;
  }

  isActive(id: number): boolean {
    return this.activeById.has(id);
  }

  retire(id: number): void {
    const entry = this.activeById.get(id);
    if (!entry) return;
    this.activeById.delete(id);
    if (entry.diag.severity === 'error') {
      this.activeErrorCount = Math.max(0, this.activeErrorCount - 1);
    }
    const prevCodeCount = this.activeCountByCode.get(entry.diag.code) ?? 0;
    if (prevCodeCount <= 1) {
      this.activeCountByCode.delete(entry.diag.code);
    } else {
      this.activeCountByCode.set(entry.diag.code, prevCodeCount - 1);
    }
    if (this.pendingAddedIds.has(id)) {
      this.pendingAddedIds.delete(id);
    } else {
      this.pendingRetired.push(id);
    }
  }

  retireMany(ids: readonly number[]): void {
    for (const id of ids) this.retire(id);
  }

  retireWhere(predicate: (diag: Diagnostic) => boolean): void {
    const toRetire: number[] = [];
    for (const [id, rec] of this.activeById.entries()) {
      if (predicate(rec.diag)) {
        toRetire.push(id);
      }
    }
    for (const id of toRetire) {
      this.retire(id);
    }
  }

  bindNodeDiagnostics(nodeId: string, diagIds: readonly number[]): void {
    this.pendingNodeBindings.set(nodeId, [...diagIds]);
  }

  flushDelta(): DiagnosticsDelta {
    const nodeBindings: NodeDiagnosticBinding[] = [];
    for (const [nodeId, diagnosticIds] of this.pendingNodeBindings.entries()) {
      nodeBindings.push({
        nodeId,
        diagnosticIds: diagnosticIds.filter((id) => this.activeById.has(id)),
      });
    }
    const delta: DiagnosticsDelta = {
      added: this.pendingAdded
        .filter((item) => this.activeById.has(item.id))
        .map((item) => ({
          id: item.id,
          diagnostic: { ...item.diagnostic },
        })),
      retiredIds: [...this.pendingRetired],
      nodeBindings,
    };
    this.pendingAdded = [];
    this.pendingAddedIds.clear();
    this.pendingRetired = [];
    this.pendingNodeBindings.clear();
    return delta;
  }

  /**
   * Compacts active non-retired diagnostics into a 0-based array + ID->index map for explicit AST snapshot export.
   */
  exportCompacted(): { diagnostics: Diagnostic[]; idToIndex: Map<number, number> } {
    const diagnostics: Diagnostic[] = [];
    const idToIndex = new Map<number, number>();
    for (const [id, rec] of this.activeById.entries()) {
      idToIndex.set(id, diagnostics.length);
      diagnostics.push({ ...rec.diag });
    }
    return { diagnostics, idToIndex };
  }

  hasAnyActiveError(): boolean {
    return this.activeErrorCount > 0;
  }

  hasActiveCode(code: string): boolean {
    return (this.activeCountByCode.get(code) ?? 0) > 0;
  }

  clear(): void {
    this.activeById.clear();
    this.activeErrorCount = 0;
    this.activeCountByCode.clear();
    this.pendingAdded = [];
    this.pendingAddedIds.clear();
    this.pendingRetired = [];
    this.pendingNodeBindings.clear();
  }
}

export function computeEnvelopeHash(
  payload: Omit<BlockPatchEnvelope, 'envelopeHash' | 'metricsReference'>,
): string {
  return computeDeterministicHash(
    JSON.stringify({
      pv: payload.protocolVersion,
      lv: payload.languageVersion,
      mid: payload.messageId,
      sid: payload.sessionId,
      id: payload.stateIdentity,
      seq: payload.sequence,
      base: payload.baseRevision,
      rev: payload.revision,
      ops: payload.operations,
      prog: payload.programDelta,
      diag: payload.diagnosticsDelta,
      res: payload.resourcePrefetchDelta,
      term: payload.termination,
    }),
  );
}

export class BlockPatchStepCollector {
  operations: PatchOperation[] = [];
  commitFragments: ProgramFragment[] = [];
  retireFragmentIds: string[] = [];
  stateDeclarations: StateDeclarationDescriptor[] = [];
  derivedDeclarations: DerivedDeclarationDescriptor[] = [];
  eventDescriptors: EventFunctionDescriptor[] = [];
  componentInstructions: ComponentInstruction[] = [];
  private readonly componentInstIndexByNodeId = new Map<string, number>();
  dependencies: ProgramDependency[] = [];
  private readonly depKeys = new Set<string>();
  runtimeValidations: RuntimePropValidationRequirement[] = [];
  sourceMappings: SourceMapping[] = [];
  private readonly sourceMappingIndexByKey = new Map<string, number>();
  resourceBindings: ResourceTargetBindingDelta[] = [];
  resourcePrefetchEntries: ResourcePrefetchDeltaEntry[] = [];

  addOp(op: PatchOperation): void {
    this.operations.push(op);
  }

  mergeProgramDelta(delta: {
    readonly fragments: readonly ProgramFragment[];
    readonly stateDeclarations: readonly StateDeclarationDescriptor[];
    readonly derivedDeclarations: readonly DerivedDeclarationDescriptor[];
    readonly eventDescriptors: readonly EventFunctionDescriptor[];
    readonly componentInstructions: readonly ComponentInstruction[];
    readonly resourceBindings?: readonly ResourceTargetBindingDelta[];
    readonly dependencies: readonly ProgramDependency[];
    readonly runtimeValidations: readonly RuntimePropValidationRequirement[];
    readonly sourceMappings: readonly SourceMapping[];
  }): void {
    this.commitFragments.push(...delta.fragments);
    this.stateDeclarations.push(...delta.stateDeclarations);
    this.derivedDeclarations.push(...delta.derivedDeclarations);
    this.eventDescriptors.push(...delta.eventDescriptors);
    for (const inst of delta.componentInstructions) {
      const existingIdx = this.componentInstIndexByNodeId.get(inst.nodeId);
      if (existingIdx !== undefined) {
        this.componentInstructions[existingIdx] = inst;
      } else {
        this.componentInstIndexByNodeId.set(inst.nodeId, this.componentInstructions.length);
        this.componentInstructions.push(inst);
      }
    }
    for (const dep of delta.dependencies) {
      const dk = `${dep.fromId}::${dep.toId}::${dep.kind}`;
      if (!this.depKeys.has(dk)) {
        this.depKeys.add(dk);
        this.dependencies.push(dep);
      }
    }
    this.runtimeValidations.push(...delta.runtimeValidations);
    for (const sm of delta.sourceMappings) {
      const sk = `${sm.targetKind}::${sm.targetId}`;
      const existingIdx = this.sourceMappingIndexByKey.get(sk);
      if (existingIdx !== undefined) {
        this.sourceMappings[existingIdx] = sm;
      } else {
        this.sourceMappingIndexByKey.set(sk, this.sourceMappings.length);
        this.sourceMappings.push(sm);
      }
    }
    if (delta.resourceBindings && delta.resourceBindings.length > 0) {
      this.resourceBindings.push(...delta.resourceBindings);
    }
  }

  hasMeaningfulChanges(diagDelta: DiagnosticsDelta, isFinal: boolean): boolean {
    return (
      isFinal ||
      this.operations.length > 0 ||
      this.commitFragments.length > 0 ||
      this.componentInstructions.length > 0 ||
      this.sourceMappings.length > 0 ||
      this.resourceBindings.length > 0 ||
      this.resourcePrefetchEntries.length > 0 ||
      diagDelta.added.length > 0 ||
      diagDelta.retiredIds.length > 0
    );
  }

  reset(): void {
    this.operations = [];
    this.commitFragments = [];
    this.retireFragmentIds = [];
    this.stateDeclarations = [];
    this.derivedDeclarations = [];
    this.eventDescriptors = [];
    this.componentInstructions = [];
    this.componentInstIndexByNodeId.clear();
    this.dependencies = [];
    this.depKeys.clear();
    this.runtimeValidations = [];
    this.sourceMappings = [];
    this.sourceMappingIndexByKey.clear();
    this.resourceBindings = [];
    this.resourcePrefetchEntries = [];
  }
}

export class PatchEnvelopeEmitter {
  private readonly sessionId: string;
  private readonly messageId: string;
  private readonly stateIdentity: StateIdentity;
  private sequence = 0;
  private revision = 0;
  private readonly emittedResourceIds = new Set<string>();
  lastBuiltEnvelopeByteLength = 0;
  lastBuiltSerializationMs = 0;

  constructor(opts: { sessionId: string; messageId: string; stateIdentity: StateIdentity }) {
    this.sessionId = opts.sessionId;
    this.messageId = opts.messageId;
    this.stateIdentity = opts.stateIdentity;
  }

  get currentRevision(): number {
    return this.revision;
  }

  get currentSequence(): number {
    return this.sequence;
  }

  hasEmittedResource(resourceId: string): boolean {
    return this.emittedResourceIds.has(resourceId);
  }

  markResourceEmitted(resourceId: string): void {
    this.emittedResourceIds.add(resourceId);
  }

  buildEnvelope(opts: {
    collector: BlockPatchStepCollector;
    diagnosticsDelta: DiagnosticsDelta;
    terminationState: StreamTermination;
    isFinal: boolean;
    inputBytesTotal: number;
    deltaInputBytes: number;
    patchComputeMs: number;
  }): BlockPatchEnvelope | null {
    const { collector, diagnosticsDelta, isFinal } = opts;
    if (!collector.hasMeaningfulChanges(diagnosticsDelta, isFinal)) {
      collector.reset();
      return null;
    }

    const baseRevision = this.revision;
    this.sequence += 1;
    this.revision += 1;

    const programDelta: ProgramDelta = {
      commitFragments: [...collector.commitFragments],
      retireFragmentIds: [...collector.retireFragmentIds],
      stateDeclarations: [...collector.stateDeclarations],
      derivedDeclarations: [...collector.derivedDeclarations],
      eventDescriptors: [...collector.eventDescriptors],
      componentInstructions: [...collector.componentInstructions],
      dependencies: [...collector.dependencies],
      runtimeValidations: [...collector.runtimeValidations],
      sourceMappings: [...collector.sourceMappings],
      ...(collector.resourceBindings.length > 0
        ? { resourceBindings: [...collector.resourceBindings] }
        : {}),
    };

    const operations = [...collector.operations];
    const resourcePrefetchDelta = [...collector.resourcePrefetchEntries];
    const termination = {
      state: opts.terminationState,
      isFinal,
    };

    const tSer0 = performance.now();
    const pvJson = JSON.stringify(PATCH_PROTOCOL_VERSION);
    const lvJson = '"1.0.0"';
    const midJson = JSON.stringify(this.messageId);
    const sidJson = JSON.stringify(this.sessionId);
    const idJson = JSON.stringify(this.stateIdentity);
    const opsJson = JSON.stringify(operations);
    const progJson = JSON.stringify(programDelta);
    const diagJson = JSON.stringify(diagnosticsDelta);
    const resJson = JSON.stringify(resourcePrefetchDelta);
    const termJson = JSON.stringify(termination);

    const hashCanonicalJson = `{"pv":${pvJson},"lv":${lvJson},"mid":${midJson},"sid":${sidJson},"id":${idJson},"seq":${this.sequence},"base":${baseRevision},"rev":${this.revision},"ops":${opsJson},"prog":${progJson},"diag":${diagJson},"res":${resJson},"term":${termJson}}`;
    const envelopeHash = computeDeterministicHash(hashCanonicalJson);
    const roundedComputeMs = Number(opts.patchComputeMs.toFixed(4));
    const metricsRefJson = `{"sequence":${this.sequence},"inputBytesTotal":${opts.inputBytesTotal},"deltaInputBytes":${opts.deltaInputBytes},"operationCount":${operations.length},"patchComputeMs":${roundedComputeMs}}`;
    const fullEnvelopeJson = `{"protocolVersion":${pvJson},"languageVersion":${lvJson},"protocolIdentifier":"iui-lang/1.0","messageId":${midJson},"sessionId":${sidJson},"stateIdentity":${idJson},"sequence":${this.sequence},"baseRevision":${baseRevision},"revision":${this.revision},"operations":${opsJson},"programDelta":${progJson},"diagnosticsDelta":${diagJson},"resourcePrefetchDelta":${resJson},"termination":${termJson},"envelopeHash":${JSON.stringify(envelopeHash)},"metricsReference":${metricsRefJson}}`;
    this.lastBuiltEnvelopeByteLength = Buffer.byteLength(fullEnvelopeJson, 'utf8');
    this.lastBuiltSerializationMs = performance.now() - tSer0;
    collector.reset();

    return {
      protocolVersion: PATCH_PROTOCOL_VERSION,
      languageVersion: '1.0.0' as const,
      protocolIdentifier: 'iui-lang/1.0' as const,
      messageId: this.messageId,
      sessionId: this.sessionId,
      stateIdentity: this.stateIdentity,
      sequence: this.sequence,
      baseRevision,
      revision: this.revision,
      operations,
      programDelta,
      diagnosticsDelta,
      resourcePrefetchDelta,
      termination,
      envelopeHash,
      metricsReference: {
        sequence: this.sequence,
        inputBytesTotal: opts.inputBytesTotal,
        deltaInputBytes: opts.deltaInputBytes,
        operationCount: operations.length,
        patchComputeMs: roundedComputeMs,
      },
    };
  }
}
