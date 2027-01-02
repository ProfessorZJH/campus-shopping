/**
 * Streaming-to-Persisted Message & Block Identity Continuity Coordinator (Phase 04 Section 9).
 *
 * Solves `Guide.vue` / `GuideConversation.vue` / `GenUiBlockList.vue` `P00-05` / `D01` / `RISK-P0-01`
 * unmount-on-`done` pathology by strictly distinguishing five distinct lifecycle identifiers and
 * performing atomic alias promotion on SSE `done` without mutating Vue/native component mount keys:
 *
 *   1. `logicalMessageId`: Stable turn-level row key (`turn::<convId>::<turnSeq>`), invariant across
 *      `thinking/streaming` -> `done` -> `loadHistory` snapshot refresh.
 *   2. `ephemeralStreamId`: Temporary SSE stream / draft identifier (`stream-xxx`, `drf_xxx`).
 *   3. `persistedServerMessageId`: Backend database message ID assigned at `done` (`msg-xxx` / `null` while streaming).
 *   4. `uiComponentInstanceId`: Invariant UI block mount `:key` (`uiblk::<logicalMessageId>::<slotOrdinal>`),
 *      NEVER replaced from `blk-iui-<draftId>` to `art-<N>` on `done`.
 *   5. `runtimeSessionId`: Worker QuickJS Runtime session identifier (`sess-xxx`).
 *
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

import { encodeBijectiveSegment } from '../identity/scopedIdentity.js';
import type { ReconcilerFaultInjectionHooks } from '../testing/mutationHooks.js';

export type MessageLifecyclePhase = 'STREAMING' | 'LOCKED_AWAITING_DONE' | 'PERSISTED' | 'DISPOSED';

export interface BlockIdentityBinding {
  readonly blockOrdinal: number;
  readonly blockKind: 'markdown' | 'intelligent_ui';
  readonly uiComponentInstanceId: string;
  readonly runtimeSessionId: string | null;
  readonly ephemeralBlockId: string;
  readonly persistedBlockId: string | null;
}

export interface TurnIdentityRecord {
  readonly conversationId: string;
  readonly logicalMessageId: string;
  readonly ephemeralStreamId: string;
  readonly persistedServerMessageId: string | null;
  readonly primaryRuntimeSessionId: string;
  readonly phase: MessageLifecyclePhase;
  readonly blocks: readonly BlockIdentityBinding[];
}

export interface IncomingRawBlockDescriptor {
  readonly rawBlockId: string;
  readonly kind: 'markdown' | 'intelligent_ui';
  readonly runtimeSessionId?: string | null;
}

interface MutableBlockBinding {
  blockOrdinal: number;
  blockKind: 'markdown' | 'intelligent_ui';
  uiComponentInstanceId: string;
  runtimeSessionId: string | null;
  ephemeralBlockId: string;
  persistedBlockId: string | null;
}

interface MutableTurnRecord {
  conversationId: string;
  logicalMessageId: string;
  ephemeralStreamId: string;
  persistedServerMessageId: string | null;
  primaryRuntimeSessionId: string;
  phase: MessageLifecyclePhase;
  blocks: MutableBlockBinding[];
}

function freezeTurnRecord(rec: MutableTurnRecord): TurnIdentityRecord {
  return Object.freeze({
    conversationId: rec.conversationId,
    logicalMessageId: rec.logicalMessageId,
    ephemeralStreamId: rec.ephemeralStreamId,
    persistedServerMessageId: rec.persistedServerMessageId,
    primaryRuntimeSessionId: rec.primaryRuntimeSessionId,
    phase: rec.phase,
    blocks: Object.freeze(
      rec.blocks.map((b) =>
        Object.freeze({
          blockOrdinal: b.blockOrdinal,
          blockKind: b.blockKind,
          uiComponentInstanceId: b.uiComponentInstanceId,
          runtimeSessionId: b.runtimeSessionId,
          ephemeralBlockId: b.ephemeralBlockId,
          persistedBlockId: b.persistedBlockId,
        }),
      ),
    ),
  });
}

export class MessageIdentityCoordinator {
  private readonly turnsByLogicalId = new Map<string, MutableTurnRecord>();
  private readonly aliasToLogicalId = new Map<string, string>();
  private readonly blockAliasToLogicalId = new Map<string, string>();
  private readonly faultHooks?: ReconcilerFaultInjectionHooks;
  private turnSeq = 0;

  constructor(faultHooks?: ReconcilerFaultInjectionHooks) {
    this.faultHooks = faultHooks;
  }

  get activeTurnCount(): number {
    let cnt = 0;
    for (const r of this.turnsByLogicalId.values()) {
      if (r.phase !== 'DISPOSED') cnt += 1;
    }
    return cnt;
  }

  beginStreamingTurn(params: {
    readonly conversationId: string;
    readonly ephemeralStreamId: string;
    readonly primaryRuntimeSessionId: string;
    readonly logicalMessageId?: string;
    readonly initialBlocks?: readonly IncomingRawBlockDescriptor[];
  }): TurnIdentityRecord {
    this.turnSeq += 1;
    const logicalMessageId =
      params.logicalMessageId ??
      `turn::${encodeBijectiveSegment(params.conversationId)}::${this.turnSeq}`;

    if (this.turnsByLogicalId.has(logicalMessageId)) {
      throw new Error(`Duplicate logicalMessageId "${logicalMessageId}"`);
    }

    const rec: MutableTurnRecord = {
      conversationId: params.conversationId,
      logicalMessageId,
      ephemeralStreamId: params.ephemeralStreamId,
      persistedServerMessageId: null,
      primaryRuntimeSessionId: params.primaryRuntimeSessionId,
      phase: 'STREAMING',
      blocks: [],
    };

    this.turnsByLogicalId.set(logicalMessageId, rec);
    this.aliasToLogicalId.set(logicalMessageId, logicalMessageId);
    this.aliasToLogicalId.set(params.ephemeralStreamId, logicalMessageId);
    this.aliasToLogicalId.set(params.primaryRuntimeSessionId, logicalMessageId);

    if (params.initialBlocks && params.initialBlocks.length > 0) {
      this.upsertStreamingBlocks(logicalMessageId, params.initialBlocks);
    }

    return freezeTurnRecord(rec);
  }

  /**
   * Upserts streaming interleaved blocks (`blk-md-lead`, `blk-iui-<draftId>`, `blk-md-tail`),
   * binding each block to a stable `uiComponentInstanceId` that never changes when `done` arrives.
   */
  upsertStreamingBlocks(
    messageOrStreamId: string,
    incomingBlocks: readonly IncomingRawBlockDescriptor[],
  ): TurnIdentityRecord {
    const rec = this.mustResolveMutableTurn(messageOrStreamId);
    if (rec.phase === 'DISPOSED') {
      throw new Error(`Cannot update blocks on disposed turn "${rec.logicalMessageId}"`);
    }

    for (let i = 0; i < incomingBlocks.length; i += 1) {
      const inc = incomingBlocks[i];
      let existing = rec.blocks.find((b) => b.ephemeralBlockId === inc.rawBlockId);
      if (!existing && i < rec.blocks.length && rec.blocks[i].blockKind === inc.kind) {
        existing = rec.blocks[i];
      }
      if (existing) {
        if (inc.runtimeSessionId) {
          existing.runtimeSessionId = inc.runtimeSessionId;
          this.aliasToLogicalId.set(inc.runtimeSessionId, rec.logicalMessageId);
        }
        this.blockAliasToLogicalId.set(inc.rawBlockId, rec.logicalMessageId);
      } else {
        const ordinal = rec.blocks.length;
        const uiComponentInstanceId = `uiblk::${rec.logicalMessageId}::${inc.kind}::${ordinal}`;
        const created: MutableBlockBinding = {
          blockOrdinal: ordinal,
          blockKind: inc.kind,
          uiComponentInstanceId,
          runtimeSessionId:
            inc.runtimeSessionId ??
            (inc.kind === 'intelligent_ui' ? rec.primaryRuntimeSessionId : null),
          ephemeralBlockId: inc.rawBlockId,
          persistedBlockId: null,
        };
        rec.blocks.push(created);
        this.blockAliasToLogicalId.set(inc.rawBlockId, rec.logicalMessageId);
        this.blockAliasToLogicalId.set(uiComponentInstanceId, rec.logicalMessageId);
      }
    }

    return freezeTurnRecord(rec);
  }

  markStreamingArtifactLocked(messageOrStreamId: string): TurnIdentityRecord {
    const rec = this.mustResolveMutableTurn(messageOrStreamId);
    if (rec.phase === 'STREAMING') {
      rec.phase = 'LOCKED_AWAITING_DONE';
    }
    return freezeTurnRecord(rec);
  }

  /**
   * Atomically promotes a streaming turn (`stream-xxx` / `blk-iui-<draftId>`) to its server-persisted
   * message & block IDs (`msg-xxx` / `art-1`) upon SSE `done` WITHOUT rotating `logicalMessageId`
   * or `uiComponentInstanceId` (unless Mutant M22 `remountOnStreamDone` is injected).
   */
  promoteStreamTurnToPersisted(params: {
    readonly messageOrStreamId: string;
    readonly persistedServerMessageId: string;
    readonly persistedBlocks: readonly IncomingRawBlockDescriptor[];
  }): TurnIdentityRecord {
    const rec = this.mustResolveMutableTurn(params.messageOrStreamId);
    if (rec.phase === 'DISPOSED') {
      throw new Error(`Cannot promote disposed turn "${rec.logicalMessageId}"`);
    }

    rec.persistedServerMessageId = params.persistedServerMessageId;
    rec.phase = 'PERSISTED';
    this.aliasToLogicalId.set(params.persistedServerMessageId, rec.logicalMessageId);

    // Match each persisted block (`art-1`, `blk-md-0`, ...) onto its existing streaming slot by kind-ordinal
    const usedOrdinals = new Set<number>();
    for (let i = 0; i < params.persistedBlocks.length; i += 1) {
      const pBlk = params.persistedBlocks[i];
      const matched = rec.blocks.find(
        (b) =>
          !usedOrdinals.has(b.blockOrdinal) &&
          (b.persistedBlockId === pBlk.rawBlockId ||
            b.ephemeralBlockId === pBlk.rawBlockId ||
            b.blockKind === pBlk.kind),
      );

      if (matched) {
        usedOrdinals.add(matched.blockOrdinal);
        matched.persistedBlockId = pBlk.rawBlockId;
        if (this.faultHooks?.remountOnStreamDone) {
          // Mutant M22: mimics historical Guide.vue key-swap bug (`blk-iui-xxx` -> `art-1`)
          matched.uiComponentInstanceId = `${pBlk.rawBlockId}:remounted`;
        }
        this.blockAliasToLogicalId.set(pBlk.rawBlockId, rec.logicalMessageId);
      } else {
        const ordinal = rec.blocks.length;
        const uiComponentInstanceId = `uiblk::${rec.logicalMessageId}::${pBlk.kind}::${ordinal}`;
        rec.blocks.push({
          blockOrdinal: ordinal,
          blockKind: pBlk.kind,
          uiComponentInstanceId,
          runtimeSessionId:
            pBlk.runtimeSessionId ??
            (pBlk.kind === 'intelligent_ui' ? rec.primaryRuntimeSessionId : null),
          ephemeralBlockId: pBlk.rawBlockId,
          persistedBlockId: pBlk.rawBlockId,
        });
        usedOrdinals.add(ordinal);
        this.blockAliasToLogicalId.set(pBlk.rawBlockId, rec.logicalMessageId);
        this.blockAliasToLogicalId.set(uiComponentInstanceId, rec.logicalMessageId);
      }
    }

    return freezeTurnRecord(rec);
  }

  resolveTurn(anyId: string): TurnIdentityRecord | null {
    const logicalId =
      this.aliasToLogicalId.get(anyId) ?? this.blockAliasToLogicalId.get(anyId) ?? null;
    if (!logicalId) return null;
    const rec = this.turnsByLogicalId.get(logicalId);
    return rec ? freezeTurnRecord(rec) : null;
  }

  disposeTurn(anyId: string): boolean {
    const logicalId =
      this.aliasToLogicalId.get(anyId) ?? this.blockAliasToLogicalId.get(anyId) ?? null;
    if (!logicalId) return false;
    const rec = this.turnsByLogicalId.get(logicalId);
    if (!rec) return false;
    rec.phase = 'DISPOSED';
    this.aliasToLogicalId.delete(rec.ephemeralStreamId);
    if (rec.persistedServerMessageId) {
      this.aliasToLogicalId.delete(rec.persistedServerMessageId);
    }
    this.aliasToLogicalId.delete(rec.primaryRuntimeSessionId);
    this.aliasToLogicalId.delete(logicalId);
    for (const blk of rec.blocks) {
      this.blockAliasToLogicalId.delete(blk.ephemeralBlockId);
      this.blockAliasToLogicalId.delete(blk.uiComponentInstanceId);
      if (blk.persistedBlockId) {
        this.blockAliasToLogicalId.delete(blk.persistedBlockId);
      }
      if (blk.runtimeSessionId) {
        this.aliasToLogicalId.delete(blk.runtimeSessionId);
      }
    }
    rec.blocks = [];
    this.turnsByLogicalId.delete(logicalId);
    return true;
  }

  clearAll(): void {
    this.turnsByLogicalId.clear();
    this.aliasToLogicalId.clear();
    this.blockAliasToLogicalId.clear();
  }

  private mustResolveMutableTurn(anyId: string): MutableTurnRecord {
    const logicalId =
      this.aliasToLogicalId.get(anyId) ?? this.blockAliasToLogicalId.get(anyId) ?? null;
    const rec = logicalId ? this.turnsByLogicalId.get(logicalId) : undefined;
    if (!rec) {
      throw new Error(`Unknown streaming/persisted message or block identity "${anyId}"`);
    }
    return rec;
  }
}
