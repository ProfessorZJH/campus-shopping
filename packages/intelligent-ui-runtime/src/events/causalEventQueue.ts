/**
 * Phase 03 Dual-Source Causal Ordering & Continuous/Barrier Event Queue (`causalEventQueue.ts`).
 *
 * Coordinates two asynchronous input streams per session:
 * 1. Streaming `BlockPatchEnvelope` / `ProgramDelta` frames
 * 2. User interaction events (`continuous_coalesceable` vs `discrete_barrier`)
 *
 * Rules (Section 11):
 * - `continuous_coalesceable` events (e.g. rapid slider drag) targeting the same `eventId` at the
 *   unsealed tail of the queue coalesce in O(1) to the latest valid payload.
 * - `discrete_barrier` events (e.g. click, add, undo, redo, lock toggle) and `PROGRAM_PATCH` items
 *   immediately seal all preceding items (`sealed = true`), forming a hard causal barrier.
 * - Continuous events NEVER merge across a discrete event barrier or program patch boundary.
 * - Superseded continuous events resolve immediately with an explicit `COALESCED_SUPERSEDED` receipt;
 *   discrete events NEVER drop silently.
 */

import type { BlockPatchEnvelope, EventDeliveryMode } from '@campus-shopping/intelligent-ui-compiler';

import type { EventDispatchReceipt, JsonValue } from '../protocol/runtimeProtocol.js';

export interface QueuedUserEventTask {
  readonly kind: 'USER_EVENT';
  readonly dispatchSeq: number;
  readonly eventId: string;
  readonly deliveryMode: EventDeliveryMode;
  readonly clientEnqueueTimestampMs: number;
  payload: JsonValue | undefined;
  coalescedCount: number;
  sealed: boolean;
  readonly resolve: (receipt: EventDispatchReceipt) => void;
  readonly supersededResolvers: Array<{
    readonly dispatchSeq: number;
    readonly clientEnqueueTimestampMs: number;
    readonly resolve: (receipt: EventDispatchReceipt) => void;
  }>;
}

export interface QueuedProgramPatchTask {
  readonly kind: 'PROGRAM_PATCH';
  readonly envelope: BlockPatchEnvelope;
  readonly execute: () => Promise<void>;
}

export interface QueuedControlTask {
  readonly kind: 'CONTROL';
  readonly execute: () => Promise<void>;
}

type CausalQueueItem = QueuedUserEventTask | QueuedProgramPatchTask | QueuedControlTask;

export class SessionCausalQueue {
  private readonly items: CausalQueueItem[] = [];
  private draining = false;

  constructor(
    private readonly executeUserEvent: (
      task: QueuedUserEventTask,
    ) => Promise<EventDispatchReceipt>,
  ) {}

  get pendingLength(): number {
    return this.items.length;
  }

  private sealTailBarrier(): void {
    const tail = this.items[this.items.length - 1];
    if (tail && tail.kind === 'USER_EVENT') {
      tail.sealed = true;
    }
  }

  enqueueUserEvent(input: {
    readonly dispatchSeq: number;
    readonly eventId: string;
    readonly deliveryMode: EventDeliveryMode;
    readonly payload: JsonValue | undefined;
    readonly clientEnqueueTimestampMs: number;
  }): Promise<EventDispatchReceipt> {
    if (input.deliveryMode === 'continuous_coalesceable') {
      const tail = this.items[this.items.length - 1];
      if (
        tail &&
        tail.kind === 'USER_EVENT' &&
        !tail.sealed &&
        tail.deliveryMode === 'continuous_coalesceable' &&
        tail.eventId === input.eventId
      ) {
        return new Promise<EventDispatchReceipt>((resolveNext) => {
          // Record the prior unexecuted tail slot as superseded and replace payload with latest value
          tail.supersededResolvers.push({
            dispatchSeq: tail.dispatchSeq,
            clientEnqueueTimestampMs: tail.clientEnqueueTimestampMs,
            resolve: tail.resolve,
          });
          const upgraded: QueuedUserEventTask = {
            kind: 'USER_EVENT',
            dispatchSeq: input.dispatchSeq,
            eventId: input.eventId,
            deliveryMode: 'continuous_coalesceable',
            clientEnqueueTimestampMs: input.clientEnqueueTimestampMs,
            payload: input.payload,
            coalescedCount: tail.coalescedCount + 1,
            sealed: false,
            resolve: resolveNext,
            supersededResolvers: tail.supersededResolvers,
          };
          this.items[this.items.length - 1] = upgraded;
        });
      }
    } else {
      // Discrete barrier seals any prior continuous tail!
      this.sealTailBarrier();
    }

    return new Promise<EventDispatchReceipt>((resolve) => {
      this.items.push({
        kind: 'USER_EVENT',
        dispatchSeq: input.dispatchSeq,
        eventId: input.eventId,
        deliveryMode: input.deliveryMode,
        clientEnqueueTimestampMs: input.clientEnqueueTimestampMs,
        payload: input.payload,
        coalescedCount: 1,
        sealed: input.deliveryMode === 'discrete_barrier',
        resolve,
        supersededResolvers: [],
      });
      void this.drain();
    });
  }

  enqueueProgramPatch<R>(
    envelope: BlockPatchEnvelope,
    handler: () => R | Promise<R>,
  ): Promise<R> {
    this.sealTailBarrier();
    return new Promise<R>((resolve, reject) => {
      this.items.push({
        kind: 'PROGRAM_PATCH',
        envelope,
        execute: async () => {
          try {
            resolve(await handler());
          } catch (err) {
            reject(err);
          }
        },
      });
      void this.drain();
    });
  }

  enqueueControl<R>(handler: () => R | Promise<R>): Promise<R> {
    this.sealTailBarrier();
    return new Promise<R>((resolve, reject) => {
      this.items.push({
        kind: 'CONTROL',
        execute: async () => {
          try {
            resolve(await handler());
          } catch (err) {
            reject(err);
          }
        },
      });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.items.length > 0) {
        const next = this.items.shift()!;
        if (next.kind === 'USER_EVENT') {
          const finalReceipt = await this.executeUserEvent(next);
          for (const sup of next.supersededResolvers) {
            sup.resolve(
              Object.freeze({
                dispatchSeq: sup.dispatchSeq,
                eventId: next.eventId,
                deliveryMode: 'continuous_coalesceable',
                status: 'COALESCED_SUPERSEDED',
                coalescedCount: next.coalescedCount,
                programRevision: finalReceipt.programRevision,
                runtimeRevision: finalReceipt.runtimeRevision,
                executionElapsedMs: 0,
                rollbackRecoveryMs: null,
                userPerceivedTotalMs: Number(
                  Math.max(0, performance.now() - sup.clientEnqueueTimestampMs).toFixed(4),
                ),
                diagnostics: Object.freeze([]),
                output: finalReceipt.output,
              }),
            );
          }
          next.resolve(finalReceipt);
        } else {
          await next.execute();
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
