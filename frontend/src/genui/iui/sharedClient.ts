import { isolateKeyOf, type StateIdentity } from '@iui/protocol/index.ts';
import { SandboxWorkerClient } from '@iui/runtime/scheduler.ts';

export const DEFAULT_ISOLATE_DISPOSE_GRACE_MS = 1500;
export const DEFAULT_IDLE_WORKER_RECYCLE_MS = 15_000;
export const DEFAULT_PREWARM_IDLE_RECYCLE_MS = 45_000;

let sharedClient: SandboxWorkerClient | null = null;
let activeRefCount = 0;
let idleRecycleTimer: ReturnType<typeof setTimeout> | null = null;
let clientFactoryOverride: (() => SandboxWorkerClient) | null = null;
const pendingDisposeTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearIdleRecycleTimer(): void {
  if (idleRecycleTimer !== null) {
    clearTimeout(idleRecycleTimer);
    idleRecycleTimer = null;
  }
}

function clearAllPendingDisposeTimers(): void {
  for (const timer of pendingDisposeTimers.values()) {
    clearTimeout(timer);
  }
  pendingDisposeTimers.clear();
}

function createDefaultSandboxClient(): SandboxWorkerClient {
  if (clientFactoryOverride) {
    return clientFactoryOverride();
  }
  return new SandboxWorkerClient({
    maxWorkers: 2,
    maxActiveIsolatesPerWorker: 16,
    maxCumulativeIsolatesBeforeRecycle: 40,
    workerWatchdogMs: 800,
  });
}

/**
 * Shared bounded Worker pool across `GuideConversation.vue` live streaming rows
 * and settled history messages. Keying isolates by 5-field `StateIdentity` ensures
 * zero state loss when a message transitions from `streaming` to `completed`.
 */
export function getSharedSandboxClient(): SandboxWorkerClient {
  if (!sharedClient) {
    sharedClient = createDefaultSandboxClient();
  }
  return sharedClient;
}

/**
 * Prewarms the shared QuickJS WASM SandboxWorkerClient during browser idle time on `/ai`
 * so the worker isolate pool is already hot before the user submits a prompt.
 * Automatically recycles after 45s if no IntelligentUiBlock mounts.
 */
export function prewarmSharedSandboxClient(
  idleRecycleMs = DEFAULT_PREWARM_IDLE_RECYCLE_MS,
): boolean {
  if (typeof Worker === 'undefined' && !clientFactoryOverride) {
    return false;
  }
  try {
    const client = getSharedSandboxClient();
    const warmupResult = (client as unknown as { warmup?: () => unknown })?.warmup?.();
    if (warmupResult && typeof (warmupResult as Promise<unknown>).catch === 'function') {
      (warmupResult as Promise<unknown>).catch(() => {});
    }
    if (activeRefCount === 0 && sharedClient) {
      clearIdleRecycleTimer();
      const delay = Math.max(
        0,
        Number.isFinite(idleRecycleMs) ? idleRecycleMs : DEFAULT_PREWARM_IDLE_RECYCLE_MS,
      );
      idleRecycleTimer = setTimeout(() => {
        idleRecycleTimer = null;
        if (activeRefCount === 0 && sharedClient) {
          clearAllPendingDisposeTimers();
          sharedClient.terminate();
          sharedClient = null;
        }
      }, delay);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquires a ref-counted handle to the shared SandboxWorkerClient.
 * Cancels any pending idle worker recycle timer immediately.
 */
export function acquireSharedSandboxClient(): SandboxWorkerClient {
  clearIdleRecycleTimer();
  activeRefCount += 1;
  return getSharedSandboxClient();
}

/**
 * Releases one mounted IntelligentUiBlock reference.
 * When active references reach zero, schedules idle Worker pool reclamation.
 */
export function releaseSharedSandboxClient(idleRecycleMs = DEFAULT_IDLE_WORKER_RECYCLE_MS): void {
  activeRefCount = Math.max(0, activeRefCount - 1);
  if (activeRefCount > 0 || !sharedClient) {
    return;
  }
  clearIdleRecycleTimer();
  const delay = Math.max(
    0,
    Number.isFinite(idleRecycleMs) ? idleRecycleMs : DEFAULT_IDLE_WORKER_RECYCLE_MS,
  );
  idleRecycleTimer = setTimeout(() => {
    idleRecycleTimer = null;
    if (activeRefCount === 0 && sharedClient) {
      clearAllPendingDisposeTimers();
      sharedClient.terminate();
      sharedClient = null;
    }
  }, delay);
}

/**
 * Schedules a grace-window disposal for an unmounted isolate so seamless
 * `streaming -> completed` remounts with the same `isolateKey` keep state intact.
 */
export function scheduleIsolateDispose(
  identity: StateIdentity,
  graceMs = DEFAULT_ISOLATE_DISPOSE_GRACE_MS,
): void {
  const key = isolateKeyOf(identity);
  const existing = pendingDisposeTimers.get(key);
  if (existing !== undefined) {
    clearTimeout(existing);
    pendingDisposeTimers.delete(key);
  }
  const delay = Math.max(0, Number.isFinite(graceMs) ? graceMs : DEFAULT_ISOLATE_DISPOSE_GRACE_MS);
  const timer = setTimeout(() => {
    pendingDisposeTimers.delete(key);
    if (sharedClient) {
      void sharedClient.dispose(identity).catch(() => {});
    }
  }, delay);
  pendingDisposeTimers.set(key, timer);
}

/**
 * Cancels a pending grace-window isolate disposal when a matching component remounts.
 */
export function cancelScheduledIsolateDispose(identityOrKey: StateIdentity | string): boolean {
  const key = typeof identityOrKey === 'string' ? identityOrKey : isolateKeyOf(identityOrKey);
  const existing = pendingDisposeTimers.get(key);
  if (existing === undefined) return false;
  clearTimeout(existing);
  pendingDisposeTimers.delete(key);
  return true;
}

export function getSharedSandboxLifecycleStats(): {
  activeRefCount: number;
  hasClient: boolean;
  pendingDisposeCount: number;
  hasIdleRecycleTimer: boolean;
} {
  return {
    activeRefCount,
    hasClient: sharedClient !== null,
    pendingDisposeCount: pendingDisposeTimers.size,
    hasIdleRecycleTimer: idleRecycleTimer !== null,
  };
}

export function setSharedSandboxClientFactoryForTest(
  factory: (() => SandboxWorkerClient) | null,
): void {
  clientFactoryOverride = factory;
}

export function resetSharedSandboxClientForTest(): void {
  clearIdleRecycleTimer();
  clearAllPendingDisposeTimers();
  if (sharedClient) {
    sharedClient.terminate();
    sharedClient = null;
  }
  activeRefCount = 0;
  clientFactoryOverride = null;
}
