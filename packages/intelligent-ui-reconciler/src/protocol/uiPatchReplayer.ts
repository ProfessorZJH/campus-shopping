/**
 * Offline Deterministic UI Patch Stream Serializer & Replayer (Phase 04 Section 7).
 *
 * Proves that a recorded sequence of `UiPatchBatch` envelopes can be serialized via deterministic
 * `JSON.stringify`, transferred via `structuredClone` or disk log, parsed back via `JSON.parse`,
 * and replayed through an independent `ReferencePatchConsumer` to produce a bit-identical final
 * `SerializedLogicalUiTreeSnapshot`.
 *
 * Attribution: [PROJECT_DECISION].
 */

import type { StateIdentity } from '@campus-shopping/intelligent-ui-compiler';

import {
  ReferencePatchConsumer,
  type PatchApplyReceipt,
} from './referencePatchConsumer.js';
import {
  parseUiPatchBatchJson,
  serializeUiPatchBatchDeterministic,
  type SerializedLogicalUiTreeSnapshot,
  type UiPatchBatch,
} from './uiPatchProtocol.js';
import type { UiPatchBoundaryLimits } from './uiPatchValidator.js';

export interface ReplayTraceExecutionReport {
  readonly batchCount: number;
  readonly appliedCount: number;
  readonly ignoredDuplicateCount: number;
  readonly rejectedCount: number;
  readonly finalRevision: number;
  readonly receipts: readonly PatchApplyReceipt[];
  readonly finalSnapshot: SerializedLogicalUiTreeSnapshot;
  readonly deterministicSnapshotJson: string;
}

export class UiPatchReplayer {
  static serializeLogJsonl(batches: readonly UiPatchBatch[]): string {
    return batches.map((b) => serializeUiPatchBatchDeterministic(b)).join('\n');
  }

  static parseLogJsonl(jsonl: string): readonly unknown[] {
    const trimmed = jsonl.trim();
    if (trimmed.length === 0) return Object.freeze([]);
    const lines = trimmed.split('\n');
    return Object.freeze(lines.map((line) => parseUiPatchBatchJson(line)));
  }

  static replayJsonl(params: {
    readonly sessionId: string;
    readonly stateIdentity: StateIdentity;
    readonly jsonl: string;
    readonly limits?: UiPatchBoundaryLimits;
    readonly useStructuredCloneSimulation?: boolean;
  }): ReplayTraceExecutionReport {
    const consumer = new ReferencePatchConsumer({
      sessionId: params.sessionId,
      stateIdentity: params.stateIdentity,
      limits: params.limits,
    });
    const rawBatches = UiPatchReplayer.parseLogJsonl(params.jsonl);
    const receipts: PatchApplyReceipt[] = [];
    let appliedCount = 0;
    let ignoredDuplicateCount = 0;
    let rejectedCount = 0;

    for (const raw of rawBatches) {
      const delivered = params.useStructuredCloneSimulation ? structuredClone(raw) : raw;
      const receipt = consumer.applyBatch(delivered);
      receipts.push(receipt);
      if (receipt.status === 'APPLIED' || receipt.status === 'APPLIED_SNAPSHOT_RECOVERY') {
        appliedCount += 1;
      } else if (receipt.status === 'IGNORED_DUPLICATE_BATCH') {
        ignoredDuplicateCount += 1;
      } else {
        rejectedCount += 1;
      }
    }

    const finalSnapshot = consumer.exportSnapshot();
    return Object.freeze({
      batchCount: rawBatches.length,
      appliedCount,
      ignoredDuplicateCount,
      rejectedCount,
      finalRevision: consumer.revision,
      receipts: Object.freeze(receipts),
      finalSnapshot,
      deterministicSnapshotJson: JSON.stringify(finalSnapshot),
    });
  }
}
