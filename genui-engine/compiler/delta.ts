/**
 * Phase 02 incremental delta transport contract & zero-Babel client assembler.
 *
 * Correctness guarantees:
 * - Explicit dependency baseline (`baseVersion`) links every emitted delta to the
 *   previously wire-emitted `programVersion` (compatible with server skipping no-op deltas).
 * - Strict 5-field `StateIdentity`, `ProtocolVersion`, required-field, and `deltaHash`
 *   validation BEFORE mutating any state or fragments.
 * - Out-of-order frames (`v1 -> v3 -> v2`) are held in a bounded pending buffer and NEVER
 *   applied or marked `completed=true` before their prerequisite baseline arrives.
 * - Permanent gaps signal `status: 'gap_missing_base'` (`requiresSnapshot: true`) and can
 *   recover cleanly from an `isSnapshot: true` frame at `>= lastVersion`.
 * - Same-version same-`deltaHash` replays are idempotent; same-version different-`deltaHash`
 *   payloads are rejected with `VERSION_CONTENT_CONFLICT`.
 *
 * NOTE (Attribution): `BlockDeltaUpdate` and `BlockDeltaAssembler` are our Phase 02
 * engineering design, NOT claimed to be OpenAI internal wire formats.
 */

import {
  checkProtocolCompatibility,
  computeContentHash,
  isSameStateIdentity,
  isolateKeyOf,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  validateStateIdentity,
  type CompileStats,
  type CompileWarning,
  type ProgramUpdate,
  type RuntimeErrorCode,
  type StateIdentity,
} from '../protocol/index.ts';
import type { CompilerDiagnostic } from './diagnostics.ts';

export type BlockDeltaOp =
  | {
      readonly op: 'upsert';
      readonly blockId: string;
      readonly order: number;
      readonly kind: 'js' | 'jsx' | 'markdown';
      readonly closed: boolean;
      readonly code: string;
      readonly blockHash: string;
    }
  | {
      readonly op: 'remove';
      readonly blockId: string;
    };

export interface BlockDeltaUpdate {
  readonly protocolVersion: typeof PROTOCOL_VERSION_TAG;
  readonly identity: StateIdentity;
  readonly baseVersion: number;
  readonly programVersion: number;
  readonly sourceRevision: number;
  readonly completed: boolean;
  readonly isSnapshot: boolean;
  readonly deltaHash: string;
  readonly ops: readonly BlockDeltaOp[];
  readonly stats: CompileStats & {
    readonly reparsedChars: number;
    readonly totalSourceChars: number;
    readonly cacheReuseRate: number;
    readonly deltaWireBytes: number;
    readonly fullProgramBytes: number;
    readonly skippedNoop: boolean;
  };
  readonly diagnostics: readonly CompilerDiagnostic[];
  readonly warnings: readonly CompileWarning[];
  readonly preservedLastValid?: boolean;
}

export type DeltaApplyStatus =
  | 'applied'
  | 'idempotent'
  | 'stale'
  | 'preserved'
  | 'gap_missing_base'
  | 'rejected';

export interface DeltaApplyResult {
  readonly status: DeltaApplyStatus;
  readonly program: ProgramUpdate | null;
  readonly ignored: boolean;
  readonly idempotent: boolean;
  readonly requiresSnapshot: boolean;
  readonly drainedCount: number;
  readonly errorCode?: RuntimeErrorCode;
  readonly reason?: string;
}

export function computeDeltaHash(delta: {
  protocolVersion: string;
  identity: StateIdentity;
  baseVersion: number;
  programVersion: number;
  sourceRevision: number;
  completed: boolean;
  isSnapshot: boolean;
  preservedLastValid?: boolean;
  ops: readonly BlockDeltaOp[];
}): string {
  const canonical = JSON.stringify({
    v: delta.protocolVersion,
    id: isolateKeyOf(delta.identity),
    base: delta.baseVersion,
    ver: delta.programVersion,
    rev: delta.sourceRevision,
    done: delta.completed,
    snap: delta.isSnapshot,
    keep: Boolean(delta.preservedLastValid),
    ops: delta.ops.map((op) =>
      op.op === 'remove'
        ? { op: 'remove', blockId: op.blockId }
        : {
            op: 'upsert',
            blockId: op.blockId,
            order: op.order,
            kind: op.kind,
            closed: op.closed,
            blockHash: op.blockHash,
          },
    ),
  });
  return computeContentHash(canonical);
}

export function wrapAssembledProgram(messageId: string, orderedCodeParts: readonly string[]): string {
  return [
    'function __program(__rt) {',
    '  "use strict";',
    '  var __useState = __rt.__useState;',
    '  var __h = __rt.__h;',
    '  var __evt = __rt.__evt;',
    '  var __key = __rt.__key;',
    '  var __scopeKey = __rt.__scopeKey;',
    '  var __withContainer = __rt.__withContainer;',
    '  var __txt = __rt.__txt;',
    '  var __withScope = __rt.__withScope;',
    '  var invokeCapability = __rt.invokeCapability;',
    '  var getResource = __rt.getResource;',
    '  var __CATALOG__ = __rt.__CATALOG__;',
    '  var getCatalog = __rt.getCatalog;',
    '  var getItem = __rt.getItem;',
    '  var syncProposalDraft = __rt.syncProposalDraft;',
    '  var Fn = __rt.Fn;',
    '  var __children = [];',
    '  function __push(item) {',
    '    if (item === null || item === undefined || item === false || item === true) return;',
    '    if (Array.isArray(item)) {',
    '      for (var i = 0; i < item.length; i++) __push(item[i]);',
    '      return;',
    '    }',
    '    __children.push(item);',
    '  }',
    ...orderedCodeParts,
    `  return __h("Stack", ${JSON.stringify(`${messageId}:root`)}, { gap: 12 }, __children);`,
    '}',
    '__program;',
  ].join('\n');
}

interface StoredFragment {
  order: number;
  kind: 'js' | 'jsx' | 'markdown';
  closed: boolean;
  code: string;
}

const VALID_KINDS = new Set(['js', 'jsx', 'markdown']);
const MAX_PENDING_DELTAS = 32;

/**
 * Pure zero-dependency assembler turning validated `BlockDeltaUpdate` frames into
 * Phase 01 compatible `ProgramUpdate` envelopes for `QuickJsSandboxHost`.
 * ZERO Babel, ZERO parsing, ZERO JS execution.
 */
export class BlockDeltaAssembler {
  readonly identity: StateIdentity;
  private fragments = new Map<string, StoredFragment>();
  private lastVersion = 0;
  private lastProgram: ProgramUpdate | null = null;
  private appliedHashes = new Map<number, string>();
  private pendingDeltas = new Map<number, BlockDeltaUpdate>();

  constructor(identity: StateIdentity) {
    const check = validateStateIdentity(identity);
    if (!check.ok) {
      throw new Error(`${check.code}: ${check.reason}`);
    }
    this.identity = Object.freeze(check.value);
  }

  private reject(errorCode: RuntimeErrorCode, reason: string, requiresSnapshot = false): DeltaApplyResult {
    return {
      status: 'rejected',
      program: this.lastProgram,
      ignored: true,
      idempotent: false,
      requiresSnapshot,
      drainedCount: 0,
      errorCode,
      reason,
    };
  }

  private validateDeltaEnvelope(raw: unknown): { ok: true; value: BlockDeltaUpdate } | { ok: false; errorCode: RuntimeErrorCode; reason: string } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'BlockDeltaUpdate must be an object.' };
    }
    const rec = raw as Record<string, unknown>;
    const compat = checkProtocolCompatibility(rec.protocolVersion);
    if (!compat.compatible) {
      return {
        ok: false,
        errorCode: compat.level === 'invalid' ? 'INVALID_PROTOCOL_VERSION' : 'INCOMPATIBLE_PROTOCOL_VERSION',
        reason: compat.reason,
      };
    }
    const idCheck = validateStateIdentity(rec.identity, 'BlockDeltaUpdate.identity');
    if (!idCheck.ok) {
      return { ok: false, errorCode: idCheck.code, reason: idCheck.reason };
    }
    if (!isSameStateIdentity(idCheck.value, this.identity)) {
      return {
        ok: false,
        errorCode: 'MESSAGE_ISOLATION_VIOLATION',
        reason: 'BlockDeltaUpdate StateIdentity does not match assembler StateIdentity.',
      };
    }
    if (typeof rec.programVersion !== 'number' || !Number.isInteger(rec.programVersion) || rec.programVersion < 1) {
      return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'programVersion must be a positive integer.' };
    }
    if (typeof rec.baseVersion !== 'number' || !Number.isInteger(rec.baseVersion) || rec.baseVersion < 0) {
      return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'baseVersion must be a non-negative integer.' };
    }
    if (!rec.preservedLastValid && !rec.isSnapshot && rec.baseVersion >= rec.programVersion) {
      return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'baseVersion must be strictly less than programVersion.' };
    }
    if (typeof rec.sourceRevision !== 'number' || !Number.isInteger(rec.sourceRevision) || rec.sourceRevision < 1) {
      return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'sourceRevision must be a positive integer.' };
    }
    if (typeof rec.completed !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'completed must be a boolean.' };
    }
    if (typeof rec.isSnapshot !== 'boolean') {
      return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'isSnapshot must be a boolean.' };
    }
    if (!Array.isArray(rec.ops)) {
      return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'ops must be an array.' };
    }
    if (!rec.stats || typeof rec.stats !== 'object' || Array.isArray(rec.stats)) {
      return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'stats must be an object.' };
    }
    if (typeof rec.deltaHash !== 'string' || rec.deltaHash.length === 0) {
      return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'deltaHash must be a non-empty string.' };
    }
    for (const op of rec.ops) {
      if (!op || typeof op !== 'object' || Array.isArray(op)) {
        return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'Each delta op must be an object.' };
      }
      const o = op as Record<string, unknown>;
      if (typeof o.blockId !== 'string' || o.blockId.length === 0) {
        return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: 'Delta op blockId must be a non-empty string.' };
      }
      if (o.op === 'remove') continue;
      if (o.op !== 'upsert') {
        return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: `Unknown delta op "${String(o.op)}".` };
      }
      if (
        typeof o.order !== 'number' ||
        !Number.isInteger(o.order) ||
        o.order < 0 ||
        typeof o.kind !== 'string' ||
        !VALID_KINDS.has(o.kind) ||
        typeof o.closed !== 'boolean' ||
        typeof o.code !== 'string' ||
        typeof o.blockHash !== 'string'
      ) {
        return { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', reason: `Malformed upsert op for block "${o.blockId}".` };
      }
      if (computeContentHash(o.code) !== o.blockHash) {
        return { ok: false, errorCode: 'VERSION_CONTENT_CONFLICT', reason: `blockHash mismatch for block "${o.blockId}".` };
      }
    }
    const normalized = {
      ...(rec as unknown as BlockDeltaUpdate),
      identity: Object.freeze(idCheck.value),
    };
    const expectedHash = computeDeltaHash(normalized);
    if (normalized.deltaHash !== expectedHash) {
      return {
        ok: false,
        errorCode: 'VERSION_CONTENT_CONFLICT',
        reason: `deltaHash mismatch for v${normalized.programVersion}.`,
      };
    }
    return { ok: true, value: normalized };
  }

  private commitValidated(delta: BlockDeltaUpdate): ProgramUpdate {
    if (delta.isSnapshot) {
      this.fragments.clear();
      // Snapshot supersedes all buffered deltas at or below its version
      for (const ver of Array.from(this.pendingDeltas.keys())) {
        if (ver <= delta.programVersion) this.pendingDeltas.delete(ver);
      }
    }
    for (const op of delta.ops) {
      if (op.op === 'remove') {
        this.fragments.delete(op.blockId);
      } else {
        this.fragments.set(op.blockId, {
          order: op.order,
          kind: op.kind,
          closed: op.closed,
          code: op.code,
        });
      }
    }

    const ordered = Array.from(this.fragments.entries())
      .sort((a, b) => a[1].order - b[1].order)
      .map(([blockId, frag]) => (frag.code ? `// ${blockId} (${frag.kind})\n${frag.code}` : ''))
      .filter(Boolean);

    const code = wrapAssembledProgram(this.identity.messageId, ordered);
    const program: ProgramUpdate = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: this.identity,
      programVersion: delta.programVersion,
      sourceRevision: delta.sourceRevision,
      format: RESPONSE_FORMAT_VERSION,
      completed: delta.completed,
      code,
      codeHash: computeContentHash(code),
      stats: {
        compiledBlocks: delta.stats.compiledBlocks,
        cachedBlocks: delta.stats.cachedBlocks,
        recompiledBlocks: delta.stats.recompiledBlocks,
        autoClosedTags: delta.stats.autoClosedTags,
        compileMs: delta.stats.compileMs,
        sourceBytes: delta.stats.sourceBytes,
        localComponents: Array.isArray(delta.stats.localComponents) ? [...delta.stats.localComponents] : [],
        declaredStateKeys: Array.isArray(delta.stats.declaredStateKeys) ? [...delta.stats.declaredStateKeys] : [],
      },
      warnings: Array.isArray(delta.warnings) ? [...delta.warnings] : [],
      asyncResources: [],
    };
    this.lastVersion = delta.programVersion;
    this.lastProgram = program;
    this.appliedHashes.set(delta.programVersion, delta.deltaHash);
    return program;
  }

  private drainPending(): number {
    let drained = 0;
    while (true) {
      const next = Array.from(this.pendingDeltas.values()).find((d) => d.baseVersion === this.lastVersion);
      if (!next) break;
      this.pendingDeltas.delete(next.programVersion);
      this.commitValidated(next);
      drained += 1;
    }
    return drained;
  }

  apply(rawDelta: BlockDeltaUpdate): DeltaApplyResult {
    const valid = this.validateDeltaEnvelope(rawDelta);
    if (!valid.ok) {
      return this.reject(valid.errorCode, valid.reason);
    }
    const delta = valid.value;

    // Preserved-last-valid notice never overwrites committed program
    if (delta.preservedLastValid) {
      return {
        status: 'preserved',
        program: this.lastProgram,
        ignored: true,
        idempotent: false,
        requiresSnapshot: false,
        drainedCount: 0,
      };
    }

    // No-op intermediate delta skipped by wire transport must not advance baseline version
    if (delta.stats.skippedNoop && delta.ops.length === 0 && !delta.completed && !delta.isSnapshot) {
      return {
        status: 'idempotent',
        program: this.lastProgram,
        ignored: true,
        idempotent: true,
        requiresSnapshot: false,
        drainedCount: 0,
      };
    }

    // Check previously applied version for idempotency vs conflict
    const appliedHash = this.appliedHashes.get(delta.programVersion);
    if (appliedHash !== undefined) {
      if (appliedHash === delta.deltaHash) {
        return {
          status: 'idempotent',
          program: this.lastProgram,
          ignored: false,
          idempotent: true,
          requiresSnapshot: false,
          drainedCount: 0,
        };
      }
      return this.reject(
        'VERSION_CONTENT_CONFLICT',
        `Conflicting content for already-applied v${delta.programVersion}.`,
      );
    }

    // Authoritative recovery snapshot supersedes buffered incomplete incremental frames at <= its version
    if (delta.isSnapshot) {
      if (delta.programVersion < this.lastVersion) {
        return {
          status: 'stale',
          program: this.lastProgram,
          ignored: true,
          idempotent: false,
          requiresSnapshot: false,
          drainedCount: 0,
        };
      }
      this.commitValidated(delta);
      const drainedCount = this.drainPending();
      return {
        status: 'applied',
        program: this.lastProgram,
        ignored: false,
        idempotent: false,
        requiresSnapshot: false,
        drainedCount,
      };
    }

    // Check buffered future incremental version for idempotency vs conflict
    const pendingExisting = this.pendingDeltas.get(delta.programVersion);
    if (pendingExisting) {
      if (pendingExisting.deltaHash === delta.deltaHash) {
        return {
          status: 'idempotent',
          program: this.lastProgram,
          ignored: true,
          idempotent: true,
          requiresSnapshot: true,
          drainedCount: 0,
        };
      }
      return this.reject(
        'VERSION_CONTENT_CONFLICT',
        `Conflicting content for buffered out-of-order v${delta.programVersion}.`,
      );
    }

    // Stale incremental frame below current baseline
    if (delta.programVersion < this.lastVersion) {
      return {
        status: 'stale',
        program: this.lastProgram,
        ignored: true,
        idempotent: false,
        requiresSnapshot: false,
        drainedCount: 0,
      };
    }

    // Missing prerequisite baseline -> NEVER apply or commit completed=true!
    if (delta.baseVersion !== this.lastVersion) {
      if (this.pendingDeltas.size < MAX_PENDING_DELTAS) {
        this.pendingDeltas.set(delta.programVersion, delta);
      }
      return {
        status: 'gap_missing_base',
        program: this.lastProgram,
        ignored: true,
        idempotent: false,
        requiresSnapshot: true,
        drainedCount: 0,
        errorCode: 'VERSION_GAP_REJECTED',
        reason: `Delta v${delta.programVersion} requires baseVersion=${delta.baseVersion}, but assembler is at v${this.lastVersion}.`,
      };
    }

    // Exact baseline match -> apply and drain any contiguous pending frames!
    this.commitValidated(delta);
    const drainedCount = this.drainPending();
    return {
      status: 'applied',
      program: this.lastProgram,
      ignored: false,
      idempotent: false,
      requiresSnapshot: false,
      drainedCount,
    };
  }

  getLastProgram(): ProgramUpdate | null {
    return this.lastProgram;
  }

  getPendingVersions(): number[] {
    return Array.from(this.pendingDeltas.keys()).sort((a, b) => a - b);
  }

  getCurrentVersion(): number {
    return this.lastVersion;
  }

  reset(): void {
    this.fragments.clear();
    this.appliedHashes.clear();
    this.pendingDeltas.clear();
    this.lastVersion = 0;
    this.lastProgram = null;
  }
}
