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

const EMPTY_READONLY_ARR: readonly never[] = Object.freeze([]);
const EMPTY_DIAG_JSON = '{"added":[],"retiredIds":[],"nodeBindings":[]}';
const EMPTY_PROG_JSON =
  '{"commitFragments":[],"retireFragmentIds":[],"stateDeclarations":[],"derivedDeclarations":[],"eventDescriptors":[],"componentInstructions":[],"dependencies":[],"runtimeValidations":[],"sourceMappings":[]}';
const PROG_JSON_HEAD =
  '{"commitFragments":[],"retireFragmentIds":[],"stateDeclarations":[],"derivedDeclarations":[],"eventDescriptors":[],"componentInstructions":';
const PROG_JSON_MID = ',"dependencies":[],"runtimeValidations":[],"sourceMappings":';
const STREAMING_TERM_OBJ: Readonly<{ state: StreamTermination; isFinal: boolean }> = Object.freeze({
  state: 'STREAMING',
  isFinal: false,
});
const STREAMING_TERM_JSON = '{"state":"STREAMING","isFinal":false}';

const FNV_REG = new Int32Array(3);

/**
 * Feeds a FLAT V8 SeqString directly into unboxed Int32Array(3) [h1, h2, pos] registers
 * (avoids HeapNumber boxing on 32-bit unsigned FNV-1a states outside V8's 31-bit Smi range).
 */
function feedFlatStringToFnv(reg: Int32Array, flatStr: string): void {
  let h1 = reg[0];
  let h2 = reg[1];
  const basePos = reg[2];
  const len = flatStr.length;
  for (let i = 0; i < len; i += 1) {
    const code = flatStr.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code ^ ((basePos + i) & 0xff)), 0x01000193);
  }
  reg[0] = h1;
  reg[1] = h2;
  reg[2] = basePos + len;
}

function finalizeFnvHex(reg: Int32Array): string {
  return `fnv1a64:${(reg[0] >>> 0).toString(16).padStart(8, '0')}${(reg[1] >>> 0).toString(16).padStart(8, '0')}`;
}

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
    this.pendingNodeBindings.set(nodeId, diagIds.length === 0 ? EMPTY_READONLY_ARR : [...diagIds]);
  }

  flushDelta(): DiagnosticsDelta {
    if (
      this.pendingAdded.length === 0 &&
      this.pendingRetired.length === 0 &&
      this.pendingNodeBindings.size === 0
    ) {
      return {
        added: EMPTY_READONLY_ARR as unknown as IndexedDiagnostic[],
        retiredIds: EMPTY_READONLY_ARR as unknown as number[],
        nodeBindings: EMPTY_READONLY_ARR as unknown as NodeDiagnosticBinding[],
      };
    }

    const nodeBindings: NodeDiagnosticBinding[] = [];
    if (this.pendingNodeBindings.size > 0) {
      for (const [nodeId, diagnosticIds] of this.pendingNodeBindings.entries()) {
        if (diagnosticIds.length === 0) {
          nodeBindings.push({ nodeId, diagnosticIds: [] });
        } else {
          const activeIds: number[] = [];
          for (let i = 0; i < diagnosticIds.length; i += 1) {
            const id = diagnosticIds[i];
            if (this.activeById.has(id)) activeIds.push(id);
          }
          nodeBindings.push({ nodeId, diagnosticIds: activeIds });
        }
      }
      this.pendingNodeBindings.clear();
    }

    let added: IndexedDiagnostic[];
    if (this.pendingAdded.length === 0) {
      added = [];
    } else {
      added = [];
      for (let i = 0; i < this.pendingAdded.length; i += 1) {
        const item = this.pendingAdded[i];
        if (this.activeById.has(item.id)) {
          added.push(item);
        }
      }
      this.pendingAdded = [];
      this.pendingAddedIds.clear();
    }

    let retiredIds: number[];
    if (this.pendingRetired.length === 0) {
      retiredIds = [];
    } else {
      retiredIds = this.pendingRetired;
      this.pendingRetired = [];
    }

    return {
      added,
      retiredIds,
      nodeBindings,
    };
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
    if (delta.fragments.length > 0) {
      this.commitFragments.push(...delta.fragments);
    }
    if (delta.stateDeclarations.length > 0) {
      this.stateDeclarations.push(...delta.stateDeclarations);
    }
    if (delta.derivedDeclarations.length > 0) {
      this.derivedDeclarations.push(...delta.derivedDeclarations);
    }
    if (delta.eventDescriptors.length > 0) {
      this.eventDescriptors.push(...delta.eventDescriptors);
    }
    for (let i = 0; i < delta.componentInstructions.length; i += 1) {
      const inst = delta.componentInstructions[i];
      const existingIdx = this.componentInstIndexByNodeId.get(inst.nodeId);
      if (existingIdx !== undefined) {
        this.componentInstructions[existingIdx] = inst;
      } else {
        this.componentInstIndexByNodeId.set(inst.nodeId, this.componentInstructions.length);
        this.componentInstructions.push(inst);
      }
    }
    for (let i = 0; i < delta.dependencies.length; i += 1) {
      const dep = delta.dependencies[i];
      const dk = `${dep.fromId}::${dep.toId}::${dep.kind}`;
      if (!this.depKeys.has(dk)) {
        this.depKeys.add(dk);
        this.dependencies.push(dep);
      }
    }
    if (delta.runtimeValidations.length > 0) {
      this.runtimeValidations.push(...delta.runtimeValidations);
    }
    for (let i = 0; i < delta.sourceMappings.length; i += 1) {
      const sm = delta.sourceMappings[i];
      const sk = `${sm.targetKind}::${sm.targetId}`;
      const existingIdx = this.sourceMappingIndexByKey.get(sk);
      if (existingIdx !== undefined) {
        const prev = this.sourceMappings[existingIdx];
        this.sourceMappings[existingIdx] =
          sm.openingTagSpan === undefined && prev.openingTagSpan !== undefined
            ? {
                targetId: sm.targetId,
                targetKind: sm.targetKind,
                sourceSpan: sm.sourceSpan,
                openingTagSpan: prev.openingTagSpan,
              }
            : sm;
      } else {
        this.sourceMappingIndexByKey.set(sk, this.sourceMappings.length);
        this.sourceMappings.push(sm);
      }
    }
    if (delta.resourceBindings && delta.resourceBindings.length > 0) {
      this.resourceBindings.push(...delta.resourceBindings);
    }
  }

  addComponentInstruction(inst: ComponentInstruction): void {
    const existingIdx = this.componentInstIndexByNodeId.get(inst.nodeId);
    if (existingIdx !== undefined) {
      this.componentInstructions[existingIdx] = inst;
    } else {
      this.componentInstIndexByNodeId.set(inst.nodeId, this.componentInstructions.length);
      this.componentInstructions.push(inst);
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
    if (this.operations.length > 0) this.operations = [];
    if (this.commitFragments.length > 0) this.commitFragments = [];
    if (this.retireFragmentIds.length > 0) this.retireFragmentIds = [];
    if (this.stateDeclarations.length > 0) this.stateDeclarations = [];
    if (this.derivedDeclarations.length > 0) this.derivedDeclarations = [];
    if (this.eventDescriptors.length > 0) this.eventDescriptors = [];
    if (this.componentInstructions.length > 0) {
      this.componentInstructions = [];
      this.componentInstIndexByNodeId.clear();
    }
    if (this.dependencies.length > 0) {
      this.dependencies = [];
      this.depKeys.clear();
    }
    if (this.runtimeValidations.length > 0) this.runtimeValidations = [];
    if (this.sourceMappings.length > 0) {
      this.sourceMappings = [];
      this.sourceMappingIndexByKey.clear();
    }
    if (this.resourceBindings.length > 0) this.resourceBindings = [];
    if (this.resourcePrefetchEntries.length > 0) this.resourcePrefetchEntries = [];
  }
}

export class PatchEnvelopeEmitter {
  private readonly sessionId: string;
  private readonly messageId: string;
  private readonly stateIdentity: StateIdentity;
  private readonly hashPrefixH1: number;
  private readonly hashPrefixH2: number;
  private readonly hashPrefixPos: number;
  private readonly fullEnvelopePrefix: string;
  private readonly fullPrefixUtf8Bytes: number;
  private sequence = 0;
  private revision = 0;
  private readonly emittedResourceIds = new Set<string>();
  lastBuiltEnvelopeByteLength = 0;
  lastBuiltSerializationMs = 0;

  constructor(opts: { sessionId: string; messageId: string; stateIdentity: StateIdentity }) {
    this.sessionId = opts.sessionId;
    this.messageId = opts.messageId;
    this.stateIdentity = opts.stateIdentity;

    const pvJson = JSON.stringify(PATCH_PROTOCOL_VERSION);
    const lvJson = '"1.0.0"';
    const midJson = JSON.stringify(this.messageId);
    const sidJson = JSON.stringify(this.sessionId);
    const idJson = JSON.stringify(this.stateIdentity);

    const hashPrefix = `{"pv":${pvJson},"lv":${lvJson},"mid":${midJson},"sid":${sidJson},"id":${idJson},"seq":`;
    const initReg = new Int32Array([0x811c9dc5 | 0, 0xcbf29ce4 | 0, 0]);
    feedFlatStringToFnv(initReg, Buffer.from(hashPrefix, 'utf8').toString('utf8'));
    this.hashPrefixH1 = initReg[0];
    this.hashPrefixH2 = initReg[1];
    this.hashPrefixPos = initReg[2];

    this.fullEnvelopePrefix = `{"protocolVersion":${pvJson},"languageVersion":${lvJson},"protocolIdentifier":"iui-lang/1.0","messageId":${midJson},"sessionId":${sidJson},"stateIdentity":${idJson},"sequence":`;
    this.fullPrefixUtf8Bytes = Buffer.byteLength(this.fullEnvelopePrefix, 'utf8');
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

    const commitFragments =
      collector.commitFragments.length > 0 ? collector.commitFragments : (EMPTY_READONLY_ARR as unknown as ProgramFragment[]);
    const retireFragmentIds =
      collector.retireFragmentIds.length > 0 ? collector.retireFragmentIds : (EMPTY_READONLY_ARR as unknown as string[]);
    const stateDeclarations =
      collector.stateDeclarations.length > 0 ? collector.stateDeclarations : (EMPTY_READONLY_ARR as unknown as StateDeclarationDescriptor[]);
    const derivedDeclarations =
      collector.derivedDeclarations.length > 0 ? collector.derivedDeclarations : (EMPTY_READONLY_ARR as unknown as DerivedDeclarationDescriptor[]);
    const eventDescriptors =
      collector.eventDescriptors.length > 0 ? collector.eventDescriptors : (EMPTY_READONLY_ARR as unknown as EventFunctionDescriptor[]);
    const componentInstructions =
      collector.componentInstructions.length > 0 ? collector.componentInstructions : (EMPTY_READONLY_ARR as unknown as ComponentInstruction[]);
    const dependencies =
      collector.dependencies.length > 0 ? collector.dependencies : (EMPTY_READONLY_ARR as unknown as ProgramDependency[]);
    const runtimeValidations =
      collector.runtimeValidations.length > 0 ? collector.runtimeValidations : (EMPTY_READONLY_ARR as unknown as RuntimePropValidationRequirement[]);
    const sourceMappings =
      collector.sourceMappings.length > 0 ? collector.sourceMappings : (EMPTY_READONLY_ARR as unknown as SourceMapping[]);
    const hasResourceBindings = collector.resourceBindings.length > 0;
    const resourceBindings = hasResourceBindings ? collector.resourceBindings : undefined;

    const programDelta: ProgramDelta = hasResourceBindings
      ? {
          commitFragments,
          retireFragmentIds,
          stateDeclarations,
          derivedDeclarations,
          eventDescriptors,
          componentInstructions,
          dependencies,
          runtimeValidations,
          sourceMappings,
          resourceBindings,
        }
      : {
          commitFragments,
          retireFragmentIds,
          stateDeclarations,
          derivedDeclarations,
          eventDescriptors,
          componentInstructions,
          dependencies,
          runtimeValidations,
          sourceMappings,
        };

    const operations =
      collector.operations.length > 0 ? collector.operations : (EMPTY_READONLY_ARR as unknown as PatchOperation[]);
    const resourcePrefetchDelta =
      collector.resourcePrefetchEntries.length > 0
        ? collector.resourcePrefetchEntries
        : (EMPTY_READONLY_ARR as unknown as ResourcePrefetchDeltaEntry[]);
    const isStreamingNormal = !isFinal && opts.terminationState === 'STREAMING';
    const termination = isStreamingNormal
      ? STREAMING_TERM_OBJ
      : {
          state: opts.terminationState,
          isFinal,
        };

    // Detach arrays transferred into envelope without cloning, then reset collector
    if (collector.operations.length > 0) collector.operations = [];
    if (collector.commitFragments.length > 0) collector.commitFragments = [];
    if (collector.retireFragmentIds.length > 0) collector.retireFragmentIds = [];
    if (collector.stateDeclarations.length > 0) collector.stateDeclarations = [];
    if (collector.derivedDeclarations.length > 0) collector.derivedDeclarations = [];
    if (collector.eventDescriptors.length > 0) collector.eventDescriptors = [];
    if (collector.componentInstructions.length > 0) {
      collector.componentInstructions = [];
    }
    if (collector.dependencies.length > 0) {
      collector.dependencies = [];
    }
    if (collector.runtimeValidations.length > 0) collector.runtimeValidations = [];
    if (collector.sourceMappings.length > 0) {
      collector.sourceMappings = [];
    }
    if (hasResourceBindings) collector.resourceBindings = [];
    if (collector.resourcePrefetchEntries.length > 0) collector.resourcePrefetchEntries = [];
    collector.reset();
    // Clear index maps if they were populated before detach
    (collector as unknown as { componentInstIndexByNodeId: Map<string, number> }).componentInstIndexByNodeId.clear();
    (collector as unknown as { depKeys: Set<string> }).depKeys.clear();
    (collector as unknown as { sourceMappingIndexByKey: Map<string, number> }).sourceMappingIndexByKey.clear();

    const tSer0 = performance.now();
    const opsJson = operations.length === 0 ? '[]' : JSON.stringify(operations);
    const opsUtf8Bytes = operations.length === 0 ? 2 : Buffer.byteLength(opsJson, 'utf8');

    const diagIsEmpty =
      diagnosticsDelta.added.length === 0 &&
      diagnosticsDelta.retiredIds.length === 0 &&
      diagnosticsDelta.nodeBindings.length === 0;
    const diagJson = diagIsEmpty ? EMPTY_DIAG_JSON : JSON.stringify(diagnosticsDelta);
    const diagUtf8Bytes = diagIsEmpty ? EMPTY_DIAG_JSON.length : Buffer.byteLength(diagJson, 'utf8');

    const resJson =
      resourcePrefetchDelta.length === 0 ? '[]' : JSON.stringify(resourcePrefetchDelta);
    const resUtf8Bytes =
      resourcePrefetchDelta.length === 0 ? 2 : Buffer.byteLength(resJson, 'utf8');

    const termJson = isStreamingNormal ? STREAMING_TERM_JSON : JSON.stringify(termination);
    const termUtf8Bytes = termJson.length;

    const seqStr = String(this.sequence);
    const baseStr = String(baseRevision);
    const revStr = String(this.revision);

    const fnvState = FNV_REG;
    fnvState[0] = this.hashPrefixH1;
    fnvState[1] = this.hashPrefixH2;
    fnvState[2] = this.hashPrefixPos;
    feedFlatStringToFnv(fnvState, seqStr);
    feedFlatStringToFnv(fnvState, ',"base":');
    feedFlatStringToFnv(fnvState, baseStr);
    feedFlatStringToFnv(fnvState, ',"rev":');
    feedFlatStringToFnv(fnvState, revStr);
    feedFlatStringToFnv(fnvState, ',"ops":');
    feedFlatStringToFnv(fnvState, opsJson);
    feedFlatStringToFnv(fnvState, ',"prog":');

    let progUtf8Bytes: number;
    const onlyComponentsAndMappings =
      !hasResourceBindings &&
      commitFragments.length === 0 &&
      retireFragmentIds.length === 0 &&
      stateDeclarations.length === 0 &&
      derivedDeclarations.length === 0 &&
      eventDescriptors.length === 0 &&
      dependencies.length === 0 &&
      runtimeValidations.length === 0;
    if (onlyComponentsAndMappings) {
      if (componentInstructions.length === 0 && sourceMappings.length === 0) {
        feedFlatStringToFnv(fnvState, EMPTY_PROG_JSON);
        progUtf8Bytes = EMPTY_PROG_JSON.length;
      } else {
        const ciJson =
          componentInstructions.length === 0 ? '[]' : JSON.stringify(componentInstructions);
        const smJson = sourceMappings.length === 0 ? '[]' : JSON.stringify(sourceMappings);
        feedFlatStringToFnv(fnvState, PROG_JSON_HEAD);
        feedFlatStringToFnv(fnvState, ciJson);
        feedFlatStringToFnv(fnvState, PROG_JSON_MID);
        feedFlatStringToFnv(fnvState, smJson);
        feedFlatStringToFnv(fnvState, '}');
        const ciBytes = componentInstructions.length === 0 ? 2 : Buffer.byteLength(ciJson, 'utf8');
        const smBytes = sourceMappings.length === 0 ? 2 : Buffer.byteLength(smJson, 'utf8');
        progUtf8Bytes = PROG_JSON_HEAD.length + ciBytes + PROG_JSON_MID.length + smBytes + 1;
      }
    } else {
      const fullProgJson = JSON.stringify(programDelta);
      feedFlatStringToFnv(fnvState, fullProgJson);
      progUtf8Bytes = Buffer.byteLength(fullProgJson, 'utf8');
    }

    feedFlatStringToFnv(fnvState, ',"diag":');
    feedFlatStringToFnv(fnvState, diagJson);
    feedFlatStringToFnv(fnvState, ',"res":');
    feedFlatStringToFnv(fnvState, resJson);
    feedFlatStringToFnv(fnvState, ',"term":');
    feedFlatStringToFnv(fnvState, termJson);
    feedFlatStringToFnv(fnvState, '}');

    const envelopeHash = finalizeFnvHex(fnvState);
    const roundedComputeMs = Number(opts.patchComputeMs.toFixed(4));
    const metricsRefLen =
      87 +
      seqStr.length +
      String(opts.inputBytesTotal).length +
      String(opts.deltaInputBytes).length +
      String(operations.length).length +
      String(roundedComputeMs).length;
    this.lastBuiltEnvelopeByteLength =
      this.fullPrefixUtf8Bytes +
      157 +
      seqStr.length +
      baseStr.length +
      revStr.length +
      opsUtf8Bytes +
      progUtf8Bytes +
      diagUtf8Bytes +
      resUtf8Bytes +
      termUtf8Bytes +
      envelopeHash.length +
      metricsRefLen;
    this.lastBuiltSerializationMs = performance.now() - tSer0;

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
