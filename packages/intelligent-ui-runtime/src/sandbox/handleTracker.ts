/**
 * Phase 03 Explicit QuickJS WASM Handle, Context & VM Ownership Tracker (`handleTracker.ts`).
 *
 * Guarantees:
 * - Every temporary `QuickJSHandle` is registered in a lexical `HandleScope` and deterministically
 *   disposed in `finally` (LIFO order) across ALL normal and exceptional paths (compile error,
 *   runtime throw, read-only barrier violation, prop validation failure, CPU timeout, OOM,
 *   stack overflow, resource error, fragment retirement, session disposal).
 * - Never relies on host V8 FinalizationRegistry / GC to clean up QuickJS C-heap handles.
 * - Exposes observable real-time counters (`liveVmCount`, `liveContextCount`, `liveHandleCount`,
 *   `disposedHandleCount`, `totalAllocatedHandleCount`).
 */

import type { QuickJSContext, QuickJSHandle, QuickJSRuntime } from 'quickjs-emscripten-core';

export interface HandleRegistryCounters {
  liveVmCount: number;
  liveContextCount: number;
  liveHandleCount: number;
  disposedHandleCount: number;
  totalAllocatedHandleCount: number;
}

export class QuickJsLifecycleRegistry {
  private _liveVmCount = 0;
  private _liveContextCount = 0;
  private _liveHandleCount = 0;
  private _disposedHandleCount = 0;
  private _totalAllocatedHandleCount = 0;
  private readonly trackedHandles = new WeakSet<object>();
  private readonly disposedHandles = new WeakSet<object>();

  /** Fault-injection toggle used ONLY by the anti-cheat mutation suite (#16 disable handle disposal). */
  private readonly skipHandleDisposalForMutationTest: boolean;

  constructor(options: { readonly skipHandleDisposalForMutationTest?: boolean } = {}) {
    this.skipHandleDisposalForMutationTest = Boolean(options.skipHandleDisposalForMutationTest);
  }

  recordVmCreated(): void {
    this._liveVmCount += 1;
  }

  recordVmDisposed(): void {
    if (this._liveVmCount > 0) {
      this._liveVmCount -= 1;
    }
  }

  recordContextCreated(): void {
    this._liveContextCount += 1;
  }

  recordContextDisposed(): void {
    if (this._liveContextCount > 0) {
      this._liveContextCount -= 1;
    }
  }

  registerHandle<T extends QuickJSHandle>(handle: T): T {
    const obj = handle as unknown as object;
    if (obj && typeof obj === 'object' && !this.trackedHandles.has(obj)) {
      this.trackedHandles.add(obj);
      this._liveHandleCount += 1;
      this._totalAllocatedHandleCount += 1;
    }
    return handle;
  }

  disposeHandle(handle: QuickJSHandle | null | undefined): void {
    if (!handle) return;
    if (this.skipHandleDisposalForMutationTest) {
      return;
    }
    const obj = handle as unknown as object;
    if (this.disposedHandles.has(obj)) {
      return;
    }
    this.disposedHandles.add(obj);
    try {
      if (handle.alive) {
        handle.dispose();
      }
    } finally {
      if (this.trackedHandles.has(obj) && this._liveHandleCount > 0) {
        this._liveHandleCount -= 1;
        this._disposedHandleCount += 1;
      }
    }
  }

  disposeContext(ctx: QuickJSContext | null | undefined): void {
    if (!ctx) return;
    if (this.skipHandleDisposalForMutationTest) {
      return;
    }
    try {
      if (ctx.alive) {
        ctx.dispose();
      }
    } finally {
      this.recordContextDisposed();
    }
  }

  disposeRuntime(rt: QuickJSRuntime | null | undefined): void {
    if (!rt) return;
    if (this.skipHandleDisposalForMutationTest) {
      return;
    }
    try {
      if (rt.alive) {
        rt.dispose();
      }
    } finally {
      this.recordVmDisposed();
    }
  }

  snapshot(): Readonly<HandleRegistryCounters> {
    return Object.freeze({
      liveVmCount: this._liveVmCount,
      liveContextCount: this._liveContextCount,
      liveHandleCount: this._liveHandleCount,
      disposedHandleCount: this._disposedHandleCount,
      totalAllocatedHandleCount: this._totalAllocatedHandleCount,
    });
  }
}

export class HandleScope {
  private readonly owned: QuickJSHandle[] = [];

  constructor(private readonly registry: QuickJsLifecycleRegistry) {}

  manage<T extends QuickJSHandle>(handle: T): T {
    this.registry.registerHandle(handle);
    this.owned.push(handle);
    return handle;
  }

  disposeAll(): void {
    for (let i = this.owned.length - 1; i >= 0; i -= 1) {
      this.registry.disposeHandle(this.owned[i]);
    }
    this.owned.length = 0;
  }
}

export function withHandleScope<R>(
  registry: QuickJsLifecycleRegistry,
  fn: (scope: HandleScope) => R,
): R {
  const scope = new HandleScope(registry);
  try {
    return fn(scope);
  } finally {
    scope.disposeAll();
  }
}
