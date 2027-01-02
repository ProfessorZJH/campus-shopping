/**
 * Platform-Neutral Versioned UI Patch Protocol (`iui-ui-patch/1.0`, Phase 04 Section 7).
 *
 * Strictly distinct from Phase 02 `BlockPatchEnvelope` (`iui-patch/1.0`):
 *   - Phase 02 Program Patch mutates the un-evaluated AST & compiled ES2022 program fragments.
 *   - Phase 04 UI Patch mutates the already-evaluated retained logical UI tree for platform-native
 *     renderers (Vue 3 Web, iOS SwiftUI/UIKit, Android Jetpack Compose, headless replay consumers).
 *
 * Guarantees:
 *   1. Deterministic `JSON.stringify` / `JSON.parse` round-trip and Worker `structuredClone`.
 *   2. ZERO DOM nodes, ZERO Vue/React instances, ZERO functions/closures, ZERO QuickJS handles,
 *      ZERO custom prototypes, ZERO circular references, ZERO arbitrary HTML/code injection.
 *   3. Full causal lineage (`sessionEpoch`, `workerGeneration`, `baseRevision -> targetRevision`,
 *      `programRevision`, `runtimeRevision`, `patchBatchId`, `batchHash`).
 *
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

import type {
  CompletionStatus,
  ExecutionEligibility,
  StateIdentity,
  StreamTermination,
} from '@campus-shopping/intelligent-ui-compiler';
import type {
  CommerceDraftIntentRecord,
  EvaluatedEventBindingRef,
  EvaluatedUiNode,
  JsonValue,
  RuntimeDiagnostic,
} from '@campus-shopping/intelligent-ui-runtime';

import type {
  CompilerNodeId,
  RendererInstanceId,
  ScopedNodeId,
} from '../identity/scopedIdentity.js';
import type { ReconcilerDiagnostic } from '../types/diagnostics.js';

export const UI_PATCH_PROTOCOL_VERSION = 'iui-ui-patch/1.0' as const;

export interface SerializedLocalKey {
  readonly kind: 'none' | 'string' | 'number';
  readonly value: string | number | null;
}

export interface SerializedInteractionProtectionHints {
  readonly shieldedProps: readonly string[];
  readonly preserveFocus: boolean;
  readonly preserveSelection: boolean;
  readonly preserveComposition: boolean;
  readonly preservePointerCapture: boolean;
}

export interface SerializedUiNodeSnapshot {
  readonly scopedNodeId: ScopedNodeId;
  readonly compilerNodeId: CompilerNodeId;
  readonly rendererInstanceId: RendererInstanceId;
  readonly mountedGeneration: number;
  readonly parentScopedNodeId: ScopedNodeId | null;
  readonly blockId: string | null;
  readonly scopeId: string;
  readonly nodeKind: EvaluatedUiNode['nodeKind'];
  readonly componentType: string | null;
  readonly localKey: SerializedLocalKey;
  readonly props: Readonly<Record<string, JsonValue>>;
  readonly textContent?: string;
  readonly events: Readonly<Record<string, EvaluatedEventBindingRef>>;
  readonly children: readonly SerializedUiNodeSnapshot[];
  readonly completionStatus: CompletionStatus;
  readonly syntheticAutoClosed: boolean;
  readonly executionEligibility: ExecutionEligibility;
  readonly isolatedDiagnostic?: RuntimeDiagnostic;
}

export type UiPatchOperation =
  | {
      readonly op: 'MOUNT_NODE';
      readonly rootIndex: number;
      readonly node: SerializedUiNodeSnapshot;
    }
  | {
      readonly op: 'INSERT_NODE';
      readonly parentScopedNodeId: ScopedNodeId;
      readonly index: number;
      readonly anchorScopedNodeId: ScopedNodeId | null;
      readonly node: SerializedUiNodeSnapshot;
    }
  | {
      readonly op: 'REMOVE_NODE';
      readonly parentScopedNodeId: ScopedNodeId | null;
      readonly scopedNodeId: ScopedNodeId;
      readonly rendererInstanceId: RendererInstanceId;
      readonly disposedRendererInstanceIds: readonly RendererInstanceId[];
      readonly revokedEventIds: readonly string[];
    }
  | {
      readonly op: 'MOVE_NODE';
      readonly parentScopedNodeId: ScopedNodeId;
      readonly scopedNodeId: ScopedNodeId;
      readonly rendererInstanceId: RendererInstanceId;
      readonly fromIndex: number;
      readonly toIndex: number;
      readonly anchorScopedNodeId: ScopedNodeId | null;
    }
  | {
      readonly op: 'REPLACE_NODE';
      readonly parentScopedNodeId: ScopedNodeId | null;
      readonly index: number;
      readonly oldScopedNodeId: ScopedNodeId;
      readonly oldRendererInstanceId: RendererInstanceId;
      readonly disposedRendererInstanceIds: readonly RendererInstanceId[];
      readonly revokedEventIds: readonly string[];
      readonly newNode: SerializedUiNodeSnapshot;
    }
  | {
      readonly op: 'UPDATE_PROPS';
      readonly scopedNodeId: ScopedNodeId;
      readonly rendererInstanceId: RendererInstanceId;
      readonly props: Readonly<Record<string, JsonValue>>;
      readonly interactionHints: SerializedInteractionProtectionHints;
    }
  | {
      readonly op: 'REMOVE_PROPS';
      readonly scopedNodeId: ScopedNodeId;
      readonly rendererInstanceId: RendererInstanceId;
      readonly propNames: readonly string[];
    }
  | {
      readonly op: 'UPDATE_TEXT';
      readonly scopedNodeId: ScopedNodeId;
      readonly rendererInstanceId: RendererInstanceId;
      readonly textContent: string;
    }
  | {
      readonly op: 'UPDATE_EVENTS';
      readonly scopedNodeId: ScopedNodeId;
      readonly rendererInstanceId: RendererInstanceId;
      readonly mountedGeneration: number;
      readonly events: Readonly<Record<string, EvaluatedEventBindingRef>>;
    }
  | {
      readonly op: 'REMOVE_EVENTS';
      readonly scopedNodeId: ScopedNodeId;
      readonly rendererInstanceId: RendererInstanceId;
      readonly eventNames: readonly string[];
      readonly revokedEventIds: readonly string[];
    }
  | {
      readonly op: 'REORDER_CHILDREN';
      readonly parentScopedNodeId: ScopedNodeId;
      readonly nextChildOrder: readonly ScopedNodeId[];
      readonly retainedCount: number;
      readonly lisLength: number;
      readonly moveCount: number;
    }
  | {
      readonly op: 'TRANSITION_COMPLETION';
      readonly scopedNodeId: ScopedNodeId;
      readonly rendererInstanceId: RendererInstanceId;
      readonly completionStatus: CompletionStatus;
      readonly syntheticAutoClosed: boolean;
      readonly executionEligibility: ExecutionEligibility;
      readonly isolatedDiagnostic?: RuntimeDiagnostic;
    }
  | {
      readonly op: 'DISPOSE_TREE';
      readonly reason: 'SESSION_DISPOSED' | 'FATAL_PROTOCOL_ABORT';
      readonly disposedNodeCount: number;
    };

export interface ReconcileStepMetrics {
  readonly inputNodesVisited: number;
  readonly subtreesSkippedByRef: number;
  readonly indexLookups: number;
  readonly indexSizeAfter: number;
  readonly activeEventBindingsAfter: number;
  readonly interactionRecordsAfter: number;
  readonly operationsCount: number;
  readonly mountCount: number;
  readonly insertCount: number;
  readonly removeCount: number;
  readonly moveCount: number;
  readonly replaceCount: number;
  readonly propUpdateCount: number;
  readonly propRemoveCount: number;
  readonly textUpdateCount: number;
  readonly eventUpdateCount: number;
  readonly eventRemoveCount: number;
  readonly reorderGroupCount: number;
  readonly completionTransitionCount: number;
  readonly isNoOp: boolean;
  readonly reconcileDurationMs: number;
}

export interface SerializedLogicalUiTreeSnapshot {
  readonly roots: readonly SerializedUiNodeSnapshot[];
  readonly totalNodeCount: number;
}

export type UiPatchDeliveryKind = 'INCREMENTAL_PATCH' | 'FULL_SNAPSHOT_RECOVERY';

export interface UiPatchBatch {
  readonly protocolVersion: typeof UI_PATCH_PROTOCOL_VERSION;
  readonly patchBatchId: string;
  readonly batchHash: string;
  readonly deliveryKind: UiPatchDeliveryKind;
  readonly sessionId: string;
  readonly messageId: string;
  readonly logicalMessageId: string;
  readonly stateIdentity: StateIdentity;
  readonly sessionEpoch: number;
  readonly workerGeneration: number;
  readonly baseRevision: number;
  readonly targetRevision: number;
  readonly programRevision: number;
  readonly runtimeRevision: number;
  readonly streamTermination: StreamTermination;
  readonly operations: readonly UiPatchOperation[];
  readonly fullSnapshot?: SerializedLogicalUiTreeSnapshot;
  readonly draftIntents: readonly CommerceDraftIntentRecord[];
  readonly diagnostics: readonly ReconcilerDiagnostic[];
  readonly metrics: ReconcileStepMetrics;
}

function canonicalizeJsonValue(val: unknown): unknown {
  if (val === null || typeof val !== 'object') {
    return val;
  }
  if (Array.isArray(val)) {
    const out = new Array(val.length);
    for (let i = 0; i < val.length; i += 1) {
      out[i] = canonicalizeJsonValue(val[i]);
    }
    return out;
  }
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  const out: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (rec[k] !== undefined) {
      out[k] = canonicalizeJsonValue(rec[k]);
    }
  }
  return out;
}

/**
 * Deterministic canonical JSON serialization ensuring bit-identical output across platforms.
 */
export function serializeUiPatchBatchDeterministic(batch: UiPatchBatch): string {
  return JSON.stringify(canonicalizeJsonValue(batch));
}

export function parseUiPatchBatchJson(json: string): unknown {
  return JSON.parse(json) as unknown;
}

function isKeyListSorted(keys: readonly string[]): boolean {
  for (let i = 1; i < keys.length; i += 1) {
    if (keys[i - 1] > keys[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Top-level monomorphic 64-bit FNV-1a canonical JSON hasher.
 * Keeps `h1`, `h2`, `pos` strictly in signed 32-bit integer domain (`| 0`) and avoids
 * per-call nested closure allocations so V8 TurboFan keeps all hash state unboxed.
 */
class CanonicalFnv1a64Hasher {
  private h1: number = 0x811c9dc5 | 0;
  private h2: number = 0xcbf29ce4 | 0;
  private pos: number = 0;

  feedChar(code: number): void {
    let a = this.h1;
    let b = this.h2;
    const p = this.pos;
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code ^ (p & 0xff), 0x01000193);
    this.h1 = a;
    this.h2 = b;
    this.pos = (p + 1) | 0;
  }

  feedRaw(token: string): void {
    let a = this.h1;
    let b = this.h2;
    let p = this.pos;
    const len = token.length;
    for (let i = 0; i < len; i += 1) {
      const code = token.charCodeAt(i);
      a = Math.imul(a ^ code, 0x01000193);
      b = Math.imul(b ^ code ^ (p & 0xff), 0x01000193);
      p = (p + 1) | 0;
    }
    this.h1 = a;
    this.h2 = b;
    this.pos = p;
  }

  feedQuoted(str: string): void {
    let a = this.h1;
    let b = this.h2;
    let p = this.pos;
    a = Math.imul(a ^ 0x22, 0x01000193);
    b = Math.imul(b ^ 0x22 ^ (p & 0xff), 0x01000193);
    p = (p + 1) | 0;

    const len = str.length;
    for (let i = 0; i < len; i += 1) {
      const code = str.charCodeAt(i);
      if (code === 0x22 || code === 0x5c) {
        a = Math.imul(a ^ 0x5c, 0x01000193);
        b = Math.imul(b ^ 0x5c ^ (p & 0xff), 0x01000193);
        p = (p + 1) | 0;
      }
      a = Math.imul(a ^ code, 0x01000193);
      b = Math.imul(b ^ code ^ (p & 0xff), 0x01000193);
      p = (p + 1) | 0;
    }

    a = Math.imul(a ^ 0x22, 0x01000193);
    b = Math.imul(b ^ 0x22 ^ (p & 0xff), 0x01000193);
    p = (p + 1) | 0;

    this.h1 = a;
    this.h2 = b;
    this.pos = p;
  }

  feedNullableString(str: string | null): void {
    if (str === null) this.feedRaw('null');
    else this.feedQuoted(str);
  }

  feedNumber(n: number): void {
    this.feedRaw(Number.isFinite(n) ? String(n) : 'null');
  }

  walkGeneric(val: unknown): void {
    if (val === null || val === undefined) {
      this.feedRaw('null');
      return;
    }
    const t = typeof val;
    if (t === 'boolean') {
      this.feedRaw((val as boolean) ? 'true' : 'false');
      return;
    }
    if (t === 'number') {
      this.feedNumber(val as number);
      return;
    }
    if (t === 'string') {
      this.feedQuoted(val as string);
      return;
    }
    if (Array.isArray(val)) {
      this.feedChar(0x5b);
      for (let i = 0; i < val.length; i += 1) {
        if (i > 0) this.feedChar(0x2c);
        this.walkGeneric(val[i]);
      }
      this.feedChar(0x5d);
      return;
    }
    if (t === 'object') {
      const rec = val as Record<string, unknown>;
      const keys = Object.keys(rec);
      if (keys.length > 1 && !isKeyListSorted(keys)) {
        keys.sort();
      }
      this.feedChar(0x7b);
      let emitted = 0;
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        const v = rec[k];
        if (v !== undefined) {
          if (emitted > 0) this.feedChar(0x2c);
          this.feedQuoted(k);
          this.feedChar(0x3a);
          this.walkGeneric(v);
          emitted += 1;
        }
      }
      this.feedChar(0x7d);
    }
  }

  feedOperation(op: UiPatchOperation): void {
    if (op.op === 'MOVE_NODE') {
      this.feedRaw('{"anchorScopedNodeId":');
      this.feedNullableString(op.anchorScopedNodeId);
      this.feedRaw(',"fromIndex":');
      this.feedNumber(op.fromIndex);
      this.feedRaw(',"op":"MOVE_NODE","parentScopedNodeId":');
      this.feedQuoted(op.parentScopedNodeId);
      this.feedRaw(',"rendererInstanceId":');
      this.feedQuoted(op.rendererInstanceId);
      this.feedRaw(',"scopedNodeId":');
      this.feedQuoted(op.scopedNodeId);
      this.feedRaw(',"toIndex":');
      this.feedNumber(op.toIndex);
      this.feedChar(0x7d);
      return;
    }
    this.walkGeneric(op);
  }

  digest(): string {
    return `fnv1a64:${(this.h1 >>> 0).toString(16).padStart(8, '0')}${(this.h2 >>> 0).toString(16).padStart(8, '0')}`;
  }
}

export function computeCanonicalJsonFnv1a64(rootValue: unknown): string {
  const hasher = new CanonicalFnv1a64Hasher();
  hasher.walkGeneric(rootValue);
  return hasher.digest();
}

export function computeUiPatchBatchHash(params: {
  readonly protocolVersion: string;
  readonly deliveryKind: UiPatchDeliveryKind;
  readonly sessionId: string;
  readonly stateIdentity: StateIdentity;
  readonly baseRevision: number;
  readonly targetRevision: number;
  readonly programRevision: number;
  readonly runtimeRevision: number;
  readonly operations: readonly UiPatchOperation[];
  readonly fullSnapshot?: SerializedLogicalUiTreeSnapshot;
}): string {
  const hasher = new CanonicalFnv1a64Hasher();
  hasher.feedRaw('{"base":');
  hasher.feedNumber(params.baseRevision);
  hasher.feedRaw(',"dk":');
  hasher.feedQuoted(params.deliveryKind);
  hasher.feedRaw(',"id":');
  hasher.walkGeneric(params.stateIdentity);
  hasher.feedRaw(',"ops":[');
  const ops = params.operations;
  for (let i = 0; i < ops.length; i += 1) {
    if (i > 0) hasher.feedChar(0x2c);
    hasher.feedOperation(ops[i]);
  }
  hasher.feedRaw('],"pRev":');
  hasher.feedNumber(params.programRevision);
  hasher.feedRaw(',"rRev":');
  hasher.feedNumber(params.runtimeRevision);
  hasher.feedRaw(',"sid":');
  hasher.feedQuoted(params.sessionId);
  hasher.feedRaw(',"snap":');
  hasher.walkGeneric(params.fullSnapshot ?? null);
  hasher.feedRaw(',"target":');
  hasher.feedNumber(params.targetRevision);
  hasher.feedRaw(',"v":');
  hasher.feedQuoted(params.protocolVersion);
  hasher.feedChar(0x7d);

  return hasher.digest();
}
