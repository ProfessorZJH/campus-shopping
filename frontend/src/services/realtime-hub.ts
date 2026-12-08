import { readonly, ref, type DeepReadonly, type Ref } from 'vue';
import {
  createRealtimeClient,
  type RealtimeClient,
  type RealtimeClientOptions,
  type RealtimeEventFrame,
  type RealtimeStatus,
} from './realtime-client';

export interface RealtimeSignalPayload {
  eventId?: string;
  eventType?: string;
  entityId?: string;
  merchantId?: string | null;
  occurredAt?: string;
  orderId?: string;
  reason?: string;
}

export interface RealtimeHubSubscribeOptions {
  userId?: string | (() => string | null | undefined);
  merchantId?: string | (() => string | null | undefined);
  canConnect?: () => boolean;
  onEvent?: (frame: RealtimeEventFrame) => void | Promise<void>;
  onRefresh?: (frame: RealtimeEventFrame | { event: 'visibility.resync'; payload: null }) => void;
  matchesRefresh?: (frame: RealtimeEventFrame) => boolean;
  debounceMs?: number;
  resyncJitterMaxMs?: number;
  resyncOnVisible?: boolean;
  onAuthError?: (httpStatus: number) => void;
}

export interface RealtimeHubSubscription {
  refreshContext: (options?: { resetIdentity?: boolean }) => void;
  unsubscribe: () => void;
}

export interface RealtimeHubOptions {
  createClient?: (options: RealtimeClientOptions) => RealtimeClient;
  random?: () => number;
  scheduleTimer?: (callback: () => void, delayMs: number) => unknown;
  cancelTimer?: (handle: unknown) => void;
  visibilityTarget?:
    | (Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & {
        readonly visibilityState?: string;
      })
    | null;
}

export interface RealtimeHub {
  readonly status: DeepReadonly<Ref<RealtimeStatus>>;
  subscribe: (options: RealtimeHubSubscribeOptions) => RealtimeHubSubscription;
  sync: (options?: { resetIdentity?: boolean }) => void;
  resetIdentity: () => void;
  disconnectAll: () => void;
  getSubscriberCount: () => number;
  getActiveContextKey: () => string;
  getConnectionCreates: () => number;
}

interface SubscriberEntry {
  id: symbol;
  options: RealtimeHubSubscribeOptions;
  refreshTimer: unknown;
}

function safeRef<T>(initial: T): Ref<T> {
  try {
    return ref(initial) as Ref<T>;
  } catch {
    return { value: initial } as Ref<T>;
  }
}

function safeReadonly<T>(target: Ref<T>): DeepReadonly<Ref<T>> {
  try {
    return readonly(target) as DeepReadonly<Ref<T>>;
  } catch {
    return target as DeepReadonly<Ref<T>>;
  }
}

function resolveMaybeFn(value: string | (() => string | null | undefined) | undefined): string {
  const raw = typeof value === 'function' ? value() : value;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * 单连接共享实时事件中心（Phase 4B ADR-04）：
 * - 同一浏览器标签页内所有页面/壳层共享唯一 SSE 连接，避免 BackofficeShell + MerchantOps 等叠加重复长连接。
 * - 支持 Signal-Only 5 字段事件与 resync.required 抖动刷新、350ms 突发去重、切回前台补同步及 userId/merchantId 切换零串号隔离。
 */
export function createRealtimeHub(hubOptions: RealtimeHubOptions = {}): RealtimeHub {
  const clientFactory = hubOptions.createClient ?? createRealtimeClient;
  const random = hubOptions.random ?? Math.random;
  const scheduleTimer =
    hubOptions.scheduleTimer ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const cancelTimer =
    hubOptions.cancelTimer ??
    ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
  const visibilityTarget =
    hubOptions.visibilityTarget !== undefined
      ? hubOptions.visibilityTarget
      : typeof document !== 'undefined'
        ? document
        : null;

  const statusRef = safeRef<RealtimeStatus>('disconnected');
  const subscribers = new Map<symbol, SubscriberEntry>();

  let sharedClient: RealtimeClient | null = null;
  let activeContextKey = '';
  let activeUserId = '';
  let activeMerchantId = '';
  let connectionCreates = 0;
  let visibilityAttached = false;
  let wasHidden = false;

  function clearEntryTimer(entry: SubscriberEntry): void {
    if (entry.refreshTimer !== null && entry.refreshTimer !== undefined) {
      cancelTimer(entry.refreshTimer);
      entry.refreshTimer = null;
    }
  }

  function clearAllTimers(): void {
    for (const entry of subscribers.values()) {
      clearEntryTimer(entry);
    }
  }

  function scheduleSubscriberRefresh(
    entry: SubscriberEntry,
    frame: RealtimeEventFrame | { event: 'visibility.resync'; payload: null },
    extraJitter: boolean,
  ): void {
    if (!entry.options.onRefresh) return;
    clearEntryTimer(entry);
    const baseMs = Math.max(0, entry.options.debounceMs ?? 350);
    const jitterMax = extraJitter ? Math.max(0, entry.options.resyncJitterMaxMs ?? 400) : 0;
    const jitterMs =
      jitterMax > 0 ? Math.round(Math.max(0, Math.min(1, Number(random()) || 0)) * jitterMax) : 0;
    entry.refreshTimer = scheduleTimer(() => {
      entry.refreshTimer = null;
      if (!subscribers.has(entry.id)) return;
      if (entry.options.canConnect && !entry.options.canConnect()) return;
      try {
        entry.options.onRefresh?.(frame);
      } catch {
        // 隔离单个订阅者的刷新异常，不影响共享连接与其他组件。
      }
    }, baseMs + jitterMs);
  }

  function handleVisibilityChange(): void {
    const state = visibilityTarget?.visibilityState;
    if (state === 'hidden') {
      wasHidden = true;
      return;
    }
    if (state === 'visible' && wasHidden) {
      wasHidden = false;
      for (const entry of subscribers.values()) {
        if (!entry.options.resyncOnVisible || !entry.options.onRefresh) continue;
        if (entry.options.canConnect && !entry.options.canConnect()) continue;
        scheduleSubscriberRefresh(entry, { event: 'visibility.resync', payload: null }, true);
      }
    }
  }

  function attachVisibility(): void {
    if (visibilityAttached || !visibilityTarget?.addEventListener) return;
    visibilityTarget.addEventListener('visibilitychange', handleVisibilityChange);
    visibilityAttached = true;
  }

  function detachVisibility(): void {
    if (!visibilityAttached || !visibilityTarget?.removeEventListener) return;
    visibilityTarget.removeEventListener('visibilitychange', handleVisibilityChange);
    visibilityAttached = false;
    wasHidden = false;
  }

  function resolveDesiredContext(): {
    canConnect: boolean;
    userId: string;
    merchantId: string;
    key: string;
  } {
    let anyActive = false;
    let userId = '';
    let merchantId = '';
    for (const entry of subscribers.values()) {
      const ok = entry.options.canConnect ? Boolean(entry.options.canConnect()) : true;
      if (!ok) continue;
      anyActive = true;
      const u = resolveMaybeFn(entry.options.userId);
      const m = resolveMaybeFn(entry.options.merchantId);
      if (u && !userId) userId = u;
      if (m && !merchantId) merchantId = m;
    }
    if (!anyActive || !userId) {
      return { canConnect: false, userId: '', merchantId: '', key: '' };
    }
    return { canConnect: true, userId, merchantId, key: `${userId}::${merchantId}` };
  }

  function dispatchFrame(frame: RealtimeEventFrame): void {
    const isResync = frame.event === 'resync.required';
    for (const entry of [...subscribers.values()]) {
      if (entry.options.canConnect && !entry.options.canConnect()) continue;
      try {
        void entry.options.onEvent?.(frame);
      } catch {
        // 隔离单个事件回调异常
      }
      if (entry.options.onRefresh) {
        const shouldRefresh =
          isResync || (entry.options.matchesRefresh ? entry.options.matchesRefresh(frame) : false);
        if (shouldRefresh) {
          scheduleSubscriberRefresh(entry, frame, isResync);
        }
      }
    }
  }

  function dispatchAuthError(httpStatus: number): void {
    for (const entry of [...subscribers.values()]) {
      try {
        entry.options.onAuthError?.(httpStatus);
      } catch {
        // ignore
      }
    }
  }

  function teardownClient(clearIdentity: boolean): void {
    if (sharedClient) {
      if (clearIdentity) sharedClient.resetIdentity();
      else sharedClient.disconnect();
      sharedClient = null;
    }
    activeContextKey = '';
    activeUserId = '';
    activeMerchantId = '';
    statusRef.value = 'disconnected';
  }

  function sync(options: { resetIdentity?: boolean } = {}): void {
    const desired = resolveDesiredContext();
    if (!desired.canConnect) {
      clearAllTimers();
      teardownClient(Boolean(options.resetIdentity));
      if (subscribers.size === 0) detachVisibility();
      return;
    }
    attachVisibility();
    const contextChanged = desired.key !== activeContextKey;
    if (options.resetIdentity || contextChanged) {
      clearAllTimers();
      teardownClient(true);
    }
    if (!sharedClient) {
      activeContextKey = desired.key;
      activeUserId = desired.userId;
      activeMerchantId = desired.merchantId;
      connectionCreates += 1;
      sharedClient = clientFactory({
        userId: () => activeUserId,
        merchantId: () => activeMerchantId,
        canConnect: () => Boolean(activeUserId) && subscribers.size > 0,
        onEvent: dispatchFrame,
        onStatusChange: (next) => {
          statusRef.value = next;
        },
        onAuthError: dispatchAuthError,
      });
      sharedClient.connect();
    }
  }

  return {
    status: safeReadonly(statusRef),
    subscribe(options: RealtimeHubSubscribeOptions): RealtimeHubSubscription {
      const id = Symbol('realtime-subscriber');
      const entry: SubscriberEntry = { id, options, refreshTimer: null };
      subscribers.set(id, entry);
      sync();
      return {
        refreshContext(opts = {}) {
          if (!subscribers.has(id)) return;
          sync(opts);
        },
        unsubscribe() {
          const existing = subscribers.get(id);
          if (!existing) return;
          clearEntryTimer(existing);
          subscribers.delete(id);
          sync();
        },
      };
    },
    sync,
    resetIdentity() {
      clearAllTimers();
      teardownClient(true);
      sync();
    },
    disconnectAll() {
      clearAllTimers();
      subscribers.clear();
      teardownClient(true);
      detachVisibility();
    },
    getSubscriberCount() {
      return subscribers.size;
    },
    getActiveContextKey() {
      return activeContextKey;
    },
    getConnectionCreates() {
      return connectionCreates;
    },
  };
}

export const realtimeHub: RealtimeHub = createRealtimeHub();
