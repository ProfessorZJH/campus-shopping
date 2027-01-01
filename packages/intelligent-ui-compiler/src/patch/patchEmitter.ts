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
import type { SerializedEnvelope } from '../types/session.js';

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
const HEX_BYTE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);

/**
 * Monomorphic V8 SeqOneByteString FNV-1a feeder for known ASCII constants & decimal counters.
 */
function feedAsciiToFnv(reg: Int32Array, asciiStr: string): void {
  let h1 = reg[0];
  let h2 = reg[1];
  const basePos = reg[2];
  const len = asciiStr.length;
  for (let i = 0; i < len; i += 1) {
    const code = asciiStr.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code ^ ((basePos + i) & 0xff)), 0x01000193);
  }
  reg[0] = h1;
  reg[1] = h2;
  reg[2] = basePos + len;
}

/**
 * Single-pass FNV-1a hash + exact UTF-8 byte counter over flat JSON.stringify outputs
 * (eliminates separate C++ Buffer.byteLength scans over the 3.4 MiB patch stream).
 */
function feedJsonToFnvAndCountUtf8(reg: Int32Array, flatStr: string): number {
  let h1 = reg[0];
  let h2 = reg[1];
  const basePos = reg[2];
  const len = flatStr.length;
  let extraUtf8 = 0;
  for (let i = 0; i < len; i += 1) {
    const code = flatStr.charCodeAt(i);
    if (code > 0x7f) {
      if (code <= 0x7ff) {
        extraUtf8 += 1;
      } else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        i + 1 < len &&
        (flatStr.charCodeAt(i + 1) & 0xfc00) === 0xdc00
      ) {
        // Surrogate pair: +0 on high surrogate +2 on low surrogate => +2 extra (4 UTF-8 bytes total)
      } else {
        extraUtf8 += 2;
      }
    }
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code ^ ((basePos + i) & 0xff)), 0x01000193);
  }
  reg[0] = h1;
  reg[1] = h2;
  reg[2] = basePos + len;
  return len + extraUtf8;
}

function finalizeFnvHex(reg: Int32Array): string {
  const u0 = reg[0] >>> 0;
  const u1 = reg[1] >>> 0;
  return (
    'fnv1a64:' +
    HEX_BYTE[u0 >>> 24] +
    HEX_BYTE[(u0 >>> 16) & 0xff] +
    HEX_BYTE[(u0 >>> 8) & 0xff] +
    HEX_BYTE[u0 & 0xff] +
    HEX_BYTE[u1 >>> 24] +
    HEX_BYTE[(u1 >>> 16) & 0xff] +
    HEX_BYTE[(u1 >>> 8) & 0xff] +
    HEX_BYTE[u1 & 0xff]
  );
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
  private readonly nodesWithEmittedDiagnostics = new Set<string>();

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
    if (diagIds.length === 0) {
      if (!this.nodesWithEmittedDiagnostics.has(nodeId) && !this.pendingNodeBindings.has(nodeId)) {
        return;
      }
      this.pendingNodeBindings.set(nodeId, EMPTY_READONLY_ARR);
    } else {
      this.pendingNodeBindings.set(nodeId, [...diagIds]);
    }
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
          if (this.nodesWithEmittedDiagnostics.delete(nodeId)) {
            nodeBindings.push({ nodeId, diagnosticIds: [] });
          }
        } else {
          const activeIds: number[] = [];
          for (let i = 0; i < diagnosticIds.length; i += 1) {
            const id = diagnosticIds[i];
            if (this.activeById.has(id)) activeIds.push(id);
          }
          if (activeIds.length > 0) {
            this.nodesWithEmittedDiagnostics.add(nodeId);
            nodeBindings.push({ nodeId, diagnosticIds: activeIds });
          } else if (this.nodesWithEmittedDiagnostics.delete(nodeId)) {
            nodeBindings.push({ nodeId, diagnosticIds: [] });
          }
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
    this.nodesWithEmittedDiagnostics.clear();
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
  private readonly componentSourceMappingIndexById = new Map<string, number>();
  private readonly nonComponentSourceMappingIndexByKey = new Map<string, number>();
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
      if (sm.targetKind === 'component') {
        const existingIdx = this.componentSourceMappingIndexById.get(sm.targetId);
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
          this.componentSourceMappingIndexById.set(sm.targetId, this.sourceMappings.length);
          this.sourceMappings.push(sm);
        }
      } else {
        const sk = `${sm.targetKind}::${sm.targetId}`;
        const existingIdx = this.nonComponentSourceMappingIndexByKey.get(sk);
        if (existingIdx !== undefined) {
          this.sourceMappings[existingIdx] = sm;
        } else {
          this.nonComponentSourceMappingIndexByKey.set(sk, this.sourceMappings.length);
          this.sourceMappings.push(sm);
        }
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
      diagDelta.retiredIds.length > 0 ||
      diagDelta.nodeBindings.length > 0
    );
  }

  clearTrackingIndices(): void {
    if (this.componentInstIndexByNodeId.size > 0) this.componentInstIndexByNodeId.clear();
    if (this.depKeys.size > 0) this.depKeys.clear();
    if (this.componentSourceMappingIndexById.size > 0) {
      this.componentSourceMappingIndexById.clear();
    }
    if (this.nonComponentSourceMappingIndexByKey.size > 0) {
      this.nonComponentSourceMappingIndexByKey.clear();
    }
  }

  reset(): void {
    if (this.operations.length > 0) this.operations = [];
    if (this.commitFragments.length > 0) this.commitFragments = [];
    if (this.retireFragmentIds.length > 0) this.retireFragmentIds = [];
    if (this.stateDeclarations.length > 0) this.stateDeclarations = [];
    if (this.derivedDeclarations.length > 0) this.derivedDeclarations = [];
    if (this.eventDescriptors.length > 0) this.eventDescriptors = [];
    if (this.componentInstructions.length > 0) this.componentInstructions = [];
    if (this.dependencies.length > 0) this.dependencies = [];
    if (this.runtimeValidations.length > 0) this.runtimeValidations = [];
    if (this.sourceMappings.length > 0) this.sourceMappings = [];
    if (this.resourceBindings.length > 0) this.resourceBindings = [];
    if (this.resourcePrefetchEntries.length > 0) this.resourcePrefetchEntries = [];
    this.clearTrackingIndices();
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

    const initReg = new Int32Array([0x811c9dc5 | 0, 0xcbf29ce4 | 0, 0]);
    feedAsciiToFnv(initReg, '{"pv":');
    feedJsonToFnvAndCountUtf8(initReg, pvJson);
    feedAsciiToFnv(initReg, ',"lv":"1.0.0","mid":');
    feedJsonToFnvAndCountUtf8(initReg, midJson);
    feedAsciiToFnv(initReg, ',"sid":');
    feedJsonToFnvAndCountUtf8(initReg, sidJson);
    feedAsciiToFnv(initReg, ',"id":');
    feedJsonToFnvAndCountUtf8(initReg, idJson);
    feedAsciiToFnv(initReg, ',"seq":');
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
    return this.buildWireReadyEnvelope(opts)?.envelope ?? null;
  }

  buildWireReadyEnvelope(opts: {
    collector: BlockPatchStepCollector;
    diagnosticsDelta: DiagnosticsDelta;
    terminationState: StreamTermination;
    isFinal: boolean;
    inputBytesTotal: number;
    deltaInputBytes: number;
    patchComputeMs: number;
  }): {
    readonly envelope: BlockPatchEnvelope;
    readonly serializedEnvelope: SerializedEnvelope;
  } | null {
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

    // Detach arrays transferred into envelope without cloning, then clear populated index maps
    if (collector.operations.length > 0) collector.operations = [];
    if (collector.commitFragments.length > 0) collector.commitFragments = [];
    if (collector.retireFragmentIds.length > 0) collector.retireFragmentIds = [];
    if (collector.stateDeclarations.length > 0) collector.stateDeclarations = [];
    if (collector.derivedDeclarations.length > 0) collector.derivedDeclarations = [];
    if (collector.eventDescriptors.length > 0) collector.eventDescriptors = [];
    if (collector.componentInstructions.length > 0) collector.componentInstructions = [];
    if (collector.dependencies.length > 0) collector.dependencies = [];
    if (collector.runtimeValidations.length > 0) collector.runtimeValidations = [];
    if (collector.sourceMappings.length > 0) collector.sourceMappings = [];
    if (hasResourceBindings) collector.resourceBindings = [];
    if (collector.resourcePrefetchEntries.length > 0) collector.resourcePrefetchEntries = [];
    collector.clearTrackingIndices();

    const tSer0 = performance.now();
    const diagIsEmpty =
      diagnosticsDelta.added.length === 0 &&
      diagnosticsDelta.retiredIds.length === 0 &&
      diagnosticsDelta.nodeBindings.length === 0;
    const seqStr = String(this.sequence);
    const baseStr = String(baseRevision);
    const revStr = String(this.revision);

    const fnvState = FNV_REG;
    fnvState[0] = this.hashPrefixH1;
    fnvState[1] = this.hashPrefixH2;
    fnvState[2] = this.hashPrefixPos;
    feedAsciiToFnv(fnvState, seqStr);
    feedAsciiToFnv(fnvState, ',"base":');
    feedAsciiToFnv(fnvState, baseStr);
    feedAsciiToFnv(fnvState, ',"rev":');
    feedAsciiToFnv(fnvState, revStr);
    feedAsciiToFnv(fnvState, ',"ops":');
    let opsJson: string;
    let opsUtf8Bytes: number;
    if (operations.length === 0) {
      opsJson = '[]';
      feedAsciiToFnv(fnvState, '[]');
      opsUtf8Bytes = 2;
    } else {
      opsJson = JSON.stringify(operations);
      opsUtf8Bytes = feedJsonToFnvAndCountUtf8(fnvState, opsJson);
    }
    feedAsciiToFnv(fnvState, ',"prog":');

    let progJson: string;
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
        progJson = EMPTY_PROG_JSON;
        feedAsciiToFnv(fnvState, EMPTY_PROG_JSON);
        progUtf8Bytes = EMPTY_PROG_JSON.length;
      } else {
        feedAsciiToFnv(fnvState, PROG_JSON_HEAD);
        let ciJson: string;
        let ciBytes: number;
        if (componentInstructions.length === 0) {
          ciJson = '[]';
          feedAsciiToFnv(fnvState, '[]');
          ciBytes = 2;
        } else {
          ciJson = JSON.stringify(componentInstructions);
          ciBytes = feedJsonToFnvAndCountUtf8(fnvState, ciJson);
        }
        feedAsciiToFnv(fnvState, PROG_JSON_MID);
        let smJson: string;
        let smBytes: number;
        if (sourceMappings.length === 0) {
          smJson = '[]';
          feedAsciiToFnv(fnvState, '[]');
          smBytes = 2;
        } else {
          smJson = JSON.stringify(sourceMappings);
          smBytes = feedJsonToFnvAndCountUtf8(fnvState, smJson);
        }
        feedAsciiToFnv(fnvState, '}');
        progJson = `${PROG_JSON_HEAD}${ciJson}${PROG_JSON_MID}${smJson}}`;
        progUtf8Bytes = PROG_JSON_HEAD.length + ciBytes + PROG_JSON_MID.length + smBytes + 1;
      }
    } else {
      progJson = JSON.stringify(programDelta);
      progUtf8Bytes = feedJsonToFnvAndCountUtf8(fnvState, progJson);
    }

    feedAsciiToFnv(fnvState, ',"diag":');
    let diagJson: string;
    let diagUtf8Bytes: number;
    if (diagIsEmpty) {
      diagJson = EMPTY_DIAG_JSON;
      feedAsciiToFnv(fnvState, EMPTY_DIAG_JSON);
      diagUtf8Bytes = EMPTY_DIAG_JSON.length;
    } else {
      diagJson = JSON.stringify(diagnosticsDelta);
      diagUtf8Bytes = feedJsonToFnvAndCountUtf8(fnvState, diagJson);
    }

    feedAsciiToFnv(fnvState, ',"res":');
    let resJson: string;
    let resUtf8Bytes: number;
    if (resourcePrefetchDelta.length === 0) {
      resJson = '[]';
      feedAsciiToFnv(fnvState, '[]');
      resUtf8Bytes = 2;
    } else {
      resJson = JSON.stringify(resourcePrefetchDelta);
      resUtf8Bytes = feedJsonToFnvAndCountUtf8(fnvState, resJson);
    }

    feedAsciiToFnv(fnvState, ',"term":');
    let termJson: string;
    let termUtf8Bytes: number;
    if (isStreamingNormal) {
      termJson = STREAMING_TERM_JSON;
      feedAsciiToFnv(fnvState, STREAMING_TERM_JSON);
      termUtf8Bytes = STREAMING_TERM_JSON.length;
    } else {
      termJson = JSON.stringify(termination);
      termUtf8Bytes = feedJsonToFnvAndCountUtf8(fnvState, termJson);
    }
    feedAsciiToFnv(fnvState, '}');

    const envelopeHash = finalizeFnvHex(fnvState);
    const roundedComputeMs = Number(opts.patchComputeMs.toFixed(4));
    const inputTotalStr = String(opts.inputBytesTotal);
    const deltaBytesStr = String(opts.deltaInputBytes);
    const opCountStr = String(operations.length);
    const computeMsStr = String(roundedComputeMs);
    const metricsRefLen =
      87 +
      seqStr.length +
      inputTotalStr.length +
      deltaBytesStr.length +
      opCountStr.length +
      computeMsStr.length;
    const utf8Bytes =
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
    const wireJson = `${this.fullEnvelopePrefix}${seqStr},"baseRevision":${baseStr},"revision":${revStr},"operations":${opsJson},"programDelta":${progJson},"diagnosticsDelta":${diagJson},"resourcePrefetchDelta":${resJson},"termination":${termJson},"envelopeHash":"${envelopeHash}","metricsReference":{"sequence":${seqStr},"inputBytesTotal":${inputTotalStr},"deltaInputBytes":${deltaBytesStr},"operationCount":${opCountStr},"patchComputeMs":${computeMsStr}}}`;
    this.lastBuiltEnvelopeByteLength = utf8Bytes;
    this.lastBuiltSerializationMs = performance.now() - tSer0;

    const envelope: BlockPatchEnvelope = {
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
    const serializedEnvelope: SerializedEnvelope = {
      json: wireJson,
      utf8Bytes,
    };

    return {
      envelope,
      serializedEnvelope,
    };
  }
}
