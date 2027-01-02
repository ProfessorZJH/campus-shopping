/**
 * Phase 03 Dedicated Web Worker Post-Boot Self-Lock (`workerSelfLock.ts`).
 *
 * Separates Phase 1 (Trusted WASM Boot) from Phase 2 (Untrusted Model Program Execution).
 * Once QuickJS-NG WASM is instantiated, neutralizes and non-configurably locks forbidden
 * Worker global network, persistence, and child-worker APIs as defense-in-depth behind the
 * QuickJS WASM sandbox boundary.
 */

const FORBIDDEN_WORKER_NETWORK_GLOBALS = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'BroadcastChannel',
  'Worker',
  'SharedWorker',
  'importScripts',
] as const;

const FORBIDDEN_WORKER_STORAGE_GLOBALS = [
  'indexedDB',
  'caches',
  'CacheStorage',
  'localStorage',
  'sessionStorage',
  'cookieStore',
] as const;

export interface WorkerLockdownReport {
  readonly applied: boolean;
  readonly networkLocked: boolean;
  readonly storageLocked: boolean;
  readonly lockedProperties: readonly string[];
}

export function isDedicatedWorkerGlobal(target: object = globalThis): boolean {
  const g = target as Record<string, unknown>;
  // Browser DedicatedWorkerGlobalScope has `WorkerGlobalScope` constructor and no `window`/`document` and no Node `process.versions.node`
  const proc = g.process as { versions?: { node?: string } } | undefined;
  if (proc?.versions?.node) {
    return false;
  }
  return (
    typeof g.WorkerGlobalScope !== 'undefined' ||
    (typeof g.self === 'object' && typeof g.window === 'undefined' && typeof g.importScripts === 'function')
  );
}

function lockPropertyToUndefined(target: Record<string, unknown>, prop: string): boolean {
  try {
    const desc = Object.getOwnPropertyDescriptor(target, prop);
    if (desc && desc.configurable === false) {
      return target[prop] === undefined;
    }
    Object.defineProperty(target, prop, {
      value: undefined,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    return true;
  } catch {
    try {
      target[prop] = undefined;
      return target[prop] === undefined;
    } catch {
      return false;
    }
  }
}

/**
 * Permanently locks forbidden network and storage globals on `targetGlobal`
 * (defaults to `globalThis` when running inside a browser Dedicated Web Worker, or an explicit
 * sandbox target object in unit tests).
 */
export function lockDownWorkerGlobals(
  targetGlobal: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
  options: { readonly forceInNonWorker?: boolean } = {},
): WorkerLockdownReport {
  if (!options.forceInNonWorker && !isDedicatedWorkerGlobal(targetGlobal)) {
    return Object.freeze({
      applied: false,
      networkLocked: false,
      storageLocked: false,
      lockedProperties: Object.freeze([]),
    });
  }

  const locked: string[] = [];
  let allNetOk = true;
  for (const prop of FORBIDDEN_WORKER_NETWORK_GLOBALS) {
    const ok = lockPropertyToUndefined(targetGlobal, prop);
    if (ok) {
      locked.push(prop);
    } else if (prop in targetGlobal && targetGlobal[prop] !== undefined) {
      allNetOk = false;
    }
  }

  let allStorageOk = true;
  for (const prop of FORBIDDEN_WORKER_STORAGE_GLOBALS) {
    const ok = lockPropertyToUndefined(targetGlobal, prop);
    if (ok) {
      locked.push(prop);
    } else if (prop in targetGlobal && targetGlobal[prop] !== undefined) {
      allStorageOk = false;
    }
  }

  const nav = targetGlobal.navigator as Record<string, unknown> | undefined;
  if (nav && typeof nav === 'object' && 'sendBeacon' in nav) {
    if (lockPropertyToUndefined(nav, 'sendBeacon')) {
      locked.push('navigator.sendBeacon');
    }
  }

  return Object.freeze({
    applied: true,
    networkLocked: allNetOk,
    storageLocked: allStorageOk,
    lockedProperties: Object.freeze(locked),
  });
}
