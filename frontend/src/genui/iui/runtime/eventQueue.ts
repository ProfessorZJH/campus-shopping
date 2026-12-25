/**
 * Per-message FIFO causal operation queue with discrete-event coalescing barriers.
 *
 * Guarantees (P0-01 fix):
 * 1. Operations for a single `StateIdentity` execute strictly in enqueue order.
 * 2. Continuous inputs (`Slider`/`Input`/`Select`/`Checkbox`) coalesce ONLY when they
 *    form an immediately adjacent, unstarted, unsealed tail run with the exact same
 *    `(coalesceKey, originVersion)`.
 * 3. Any discrete action (`Button:onClick`, `BarChart:onSelect`), any DIFFERENT control,
 *    or any `ProgramUpdate` immediately seals the active tail as a hard causal barrier.
 * 4. Later continuous inputs can NEVER mutate the payload observed by an earlier discrete
 *    event — even under slow Worker IPC, rapid user bursts, or concurrent program upgrades.
 */

export interface ContinuousTailEntry<TPayload> {
  readonly coalesceKey: string;
  readonly originVersion: number;
  payload: TPayload;
  started: boolean;
  sealed: boolean;
}

export interface CoalesceQueueStats {
  enqueued: number;
  coalesced: number;
  barriers: number;
  completed: number;
}

export class MessageCausalQueue<TPayload = unknown> {
  private chain: Promise<unknown> = Promise.resolve();
  private activeTail: ContinuousTailEntry<TPayload> | null = null;
  private stats: CoalesceQueueStats = {
    enqueued: 0,
    coalesced: 0,
    barriers: 0,
    completed: 0,
  };

  /** Seals any pending continuous input tail so subsequent inputs cannot merge across this point. */
  sealBarrier(): void {
    if (this.activeTail) {
      this.activeTail.sealed = true;
      this.activeTail = null;
    }
    this.stats.barriers += 1;
  }

  /** Enqueues a discrete event or ProgramUpdate that acts as a strict FIFO causal barrier. */
  enqueueBarrier<T>(task: () => Promise<T>): Promise<T> {
    this.sealBarrier();
    this.stats.enqueued += 1;
    const next = this.chain.then(
      async () => {
        try {
          return await task();
        } finally {
          this.stats.completed += 1;
        }
      },
      async () => {
        try {
          return await task();
        } finally {
          this.stats.completed += 1;
        }
      },
    );
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Enqueues a continuous input event. Coalesces (latest payload wins) ONLY into the
   * immediately preceding unstarted, unsealed tail entry matching both `coalesceKey`
   * and `originVersion`. Never crosses a discrete event, another control, or a version barrier.
   */
  enqueueContinuous<T>(
    coalesceKey: string,
    originVersion: number,
    payload: TPayload,
    task: (effectivePayload: TPayload) => Promise<T>,
  ): { coalesced: boolean; promise: Promise<T | void> } {
    if (
      this.activeTail &&
      !this.activeTail.started &&
      !this.activeTail.sealed &&
      this.activeTail.coalesceKey === coalesceKey &&
      this.activeTail.originVersion === originVersion
    ) {
      this.activeTail.payload = payload;
      this.stats.coalesced += 1;
      return { coalesced: true, promise: Promise.resolve() };
    }

    if (this.activeTail) {
      this.activeTail.sealed = true;
      this.activeTail = null;
    }

    const entry: ContinuousTailEntry<TPayload> = {
      coalesceKey,
      originVersion,
      payload,
      started: false,
      sealed: false,
    };
    this.activeTail = entry;
    this.stats.enqueued += 1;

    const run = async (): Promise<T> => {
      entry.started = true;
      if (this.activeTail === entry) {
        this.activeTail = null;
      }
      const effectivePayload = entry.payload;
      try {
        return await task(effectivePayload);
      } finally {
        this.stats.completed += 1;
      }
    };

    const next = this.chain.then(run, run);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return { coalesced: false, promise: next };
  }

  /** Resets queue state when host switches to a different `StateIdentity`. */
  reset(): void {
    this.sealBarrier();
    this.chain = Promise.resolve();
    this.stats = {
      enqueued: 0,
      coalesced: 0,
      barriers: 0,
      completed: 0,
    };
  }

  getStats(): CoalesceQueueStats {
    return { ...this.stats };
  }
}
