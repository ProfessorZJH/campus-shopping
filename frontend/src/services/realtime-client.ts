import { readonly, ref, type DeepReadonly, type Ref } from 'vue';
import { parseRetryAfterSeconds } from './api-error.js';

export type RealtimeStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface RealtimeEventFrame {
  id: string;
  event: string;
  data: string;
  payload: unknown;
}

export interface BackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

export interface RealtimeClientOptions {
  url?: string | (() => string);
  merchantId?: string | (() => string);
  userId?: string | (() => string | null | undefined);
  initialLastEventId?: string;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxReconnectAttempts?: number;
  jitterRatio?: number;
  random?: () => number;
  fetchImpl?: typeof fetch;
  onlineTarget?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null;
  visibilityTarget?:
    | (Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & {
        readonly visibilityState?: string;
      })
    | null;
  scheduleTimer?: (callback: () => void, delayMs: number) => unknown;
  cancelTimer?: (handle: unknown) => void;
  canConnect?: () => boolean;
  onEvent?: (frame: RealtimeEventFrame) => void | Promise<void>;
  onStatusChange?: (status: RealtimeStatus) => void;
  onAuthError?: (httpStatus: number) => void;
}

export interface DisconnectOptions {
  clearLastEventId?: boolean;
}

export interface RealtimeClient {
  readonly status: DeepReadonly<Ref<RealtimeStatus>>;
  getStatus: () => RealtimeStatus;
  getLastEventId: () => string;
  getReconnectAttempt: () => number;
  isStoppedForAuth: () => boolean;
  connect: () => void;
  disconnect: (options?: DisconnectOptions) => void;
  resetIdentity: () => void;
}

const DEFAULT_STREAM_URL = '/api/v1/events/stream';
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 30000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 10;
const DEFAULT_JITTER_RATIO = 0.2;
const MAX_LINE_LENGTH = 65536;
const MAX_DATA_LENGTH = 512 * 1024;

/**
 * 计算指数退避重连等待毫秒数：1s -> 2s -> 4s -> 8s -> 16s -> 上限 30s，附带可控抖动。
 */
export function computeBackoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const base = Math.max(1, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const max = Math.max(base, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
  const jitterRatio = Math.max(0, Math.min(1, options.jitterRatio ?? DEFAULT_JITTER_RATIO));
  const rand = options.random ?? Math.random;
  const safeAttempt = Math.max(0, Math.min(20, Math.floor(attempt)));
  const exponential = Math.min(max, base * Math.pow(2, safeAttempt));
  if (jitterRatio === 0) return exponential;
  const sample = Math.max(0, Math.min(1, Number(rand()) || 0));
  const jitter = Math.round(exponential * jitterRatio * sample);
  return Math.min(max, exponential + jitter);
}

/**
 * 判断当前浏览器运行环境是否具备真实实时事件流条件；
 * 在离线预览、about:blank 或 Playwright 显式契约替身（__contractApi）中静默降级为无操作。
 */
export function isRealtimeStreamSupported(): boolean {
  if (typeof globalThis.fetch !== 'function') return false;
  if (typeof window !== 'undefined') {
    if (window.__CAMPUS_TEST_DEMO__ === true || Boolean(window.__contractApi)) return false;
  }
  if (typeof document !== 'undefined') {
    if (document.documentElement?.dataset?.demoEntry === '1') return false;
  }
  if (typeof location !== 'undefined') {
    if (!location.protocol || !location.protocol.startsWith('http')) return false;
    if (new URLSearchParams(location.search || '').get('demo') === '1') return false;
  }
  return true;
}

export interface SseFrameParser {
  push: (chunkText: string, isFinal?: boolean) => RealtimeEventFrame[];
  getLastEventId: () => string;
  setLastEventId: (id: string) => void;
  resetBuffer: () => void;
}

/**
 * 创建符合 WHATWG SSE 规范的增量帧解析器，支持多行 data、id 追踪、注释忽略与跨分片 \r\n 边界。
 */
export function createSseFrameParser(initialLastEventId = ''): SseFrameParser {
  let buffer = '';
  let trailingCr = false;
  let droppingLine = false;
  let oversizedEvent = false;
  let lastEventId = initialLastEventId;
  let eventName = '';
  let dataLines: string[] = [];
  let dataLength = 0;

  function resetCurrentEvent(): void {
    eventName = '';
    dataLines = [];
    dataLength = 0;
    oversizedEvent = false;
  }

  function flushEvent(out: RealtimeEventFrame[]): void {
    if (oversizedEvent) {
      resetCurrentEvent();
      return;
    }
    if (dataLines.length === 0) {
      eventName = '';
      return;
    }
    const raw = dataLines.join('\n');
    const resolvedName = eventName || 'message';
    resetCurrentEvent();
    let payload: unknown = raw;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = raw;
    }
    out.push({
      id: lastEventId,
      event: resolvedName,
      data: raw,
      payload,
    });
  }

  function consumeLine(line: string, out: RealtimeEventFrame[]): void {
    if (line === '') {
      flushEvent(out);
      return;
    }
    if (line.length > MAX_LINE_LENGTH) {
      oversizedEvent = true;
      dataLines = [];
      dataLength = 0;
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colonIndex = line.indexOf(':');
    let field: string;
    let value: string;
    if (colonIndex >= 0) {
      field = line.slice(0, colonIndex);
      value = line.slice(colonIndex + 1);
      if (value.startsWith(' ')) value = value.slice(1);
    } else {
      field = line;
      value = '';
    }

    if (field === 'id') {
      if (!oversizedEvent && !value.includes('\0')) {
        lastEventId = value;
      }
    } else if (field === 'event') {
      eventName = value.trim();
    } else if (field === 'data') {
      if (oversizedEvent) {
        return;
      }
      const nextLength = dataLength + value.length + (dataLines.length > 0 ? 1 : 0);
      if (nextLength > MAX_DATA_LENGTH) {
        oversizedEvent = true;
        dataLines = [];
        dataLength = 0;
        return;
      }
      dataLength = nextLength;
      dataLines.push(value);
    }
  }

  return {
    push(chunkText: string, isFinal = false): RealtimeEventFrame[] {
      const safeChunk = typeof chunkText === 'string' ? chunkText : String(chunkText ?? '');
      if (!safeChunk && !isFinal) return [];
      const frames: RealtimeEventFrame[] = [];
      let normalized = safeChunk;
      if (trailingCr) {
        trailingCr = false;
        if (normalized.startsWith('\n')) {
          normalized = normalized.slice(1);
        }
      }
      if (!isFinal && normalized.endsWith('\r')) {
        trailingCr = true;
        normalized = normalized.slice(0, -1) + '\n';
      }
      normalized = normalized.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

      let cursor = 0;
      let nlIndex: number;
      while ((nlIndex = normalized.indexOf('\n', cursor)) >= 0) {
        const segment = normalized.slice(cursor, nlIndex);
        cursor = nlIndex + 1;
        if (droppingLine) {
          droppingLine = false;
          buffer = '';
          continue;
        }
        if (buffer.length + segment.length > MAX_LINE_LENGTH) {
          buffer = '';
          oversizedEvent = true;
          dataLines = [];
          dataLength = 0;
          continue;
        }
        const line = buffer + segment;
        buffer = '';
        consumeLine(line, frames);
      }

      const remainder = normalized.slice(cursor);
      if (remainder.length > 0) {
        if (!droppingLine) {
          if (buffer.length + remainder.length > MAX_LINE_LENGTH) {
            buffer = '';
            droppingLine = true;
            oversizedEvent = true;
            dataLines = [];
            dataLength = 0;
          } else {
            buffer += remainder;
          }
        }
      }

      if (isFinal) {
        if (droppingLine) {
          droppingLine = false;
          buffer = '';
        } else if (buffer.length > 0) {
          const tail = buffer;
          buffer = '';
          consumeLine(tail, frames);
        }
        flushEvent(frames);
      }
      return frames;
    },
    getLastEventId(): string {
      return lastEventId;
    },
    setLastEventId(id: string): void {
      lastEventId = id;
    },
    resetBuffer(): void {
      buffer = '';
      trailingCr = false;
      droppingLine = false;
      resetCurrentEvent();
    },
  };
}

function buildTargetUrl(
  urlOption: RealtimeClientOptions['url'],
  merchantIdOption: RealtimeClientOptions['merchantId'],
): string {
  const base = typeof urlOption === 'function' ? urlOption() : urlOption || DEFAULT_STREAM_URL;
  const mid = typeof merchantIdOption === 'function' ? merchantIdOption() : merchantIdOption || '';
  if (!mid) return base;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}merchantId=${encodeURIComponent(mid)}`;
}

/**
 * 构建支持 Last-Event-ID 续传、指数退避重连、401/403 永久熔断与身份切换安全中断的实时 SSE 客户端。
 */
export function createRealtimeClient(options: RealtimeClientOptions = {}): RealtimeClient {
  const statusRef = ref<RealtimeStatus>('disconnected');
  const parser = createSseFrameParser(options.initialLastEventId || '');
  const fetchFn =
    options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const scheduleTimer =
    options.scheduleTimer ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const cancelTimer =
    options.cancelTimer ?? ((handle: unknown) => globalThis.clearTimeout(handle as number));
  const hasCustomFetch = Boolean(options.fetchImpl);
  const hasUserIdOption = options.userId !== undefined;
  const maxReconnectAttempts = Math.max(
    0,
    Math.floor(options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS),
  );
  const onlineTarget =
    options.onlineTarget !== undefined
      ? options.onlineTarget
      : typeof window !== 'undefined'
        ? window
        : null;
  const visibilityTarget =
    options.visibilityTarget !== undefined
      ? options.visibilityTarget
      : typeof document !== 'undefined'
        ? document
        : null;

  function resolveUserId(): string {
    if (!hasUserIdOption) return '';
    const raw = typeof options.userId === 'function' ? options.userId() : options.userId;
    return String(raw ?? '').trim();
  }

  let runEpoch = 0;
  let active = false;
  let wantConnected = false;
  let exhaustedReconnects = false;
  let stoppedForAuth = false;
  let listenersAttached = false;
  let attempt = 0;
  let boundUserId = resolveUserId();
  let controller: AbortController | null = null;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let timerHandle: unknown = null;

  function setStatus(next: RealtimeStatus): void {
    if (statusRef.value === next) return;
    statusRef.value = next;
    options.onStatusChange?.(next);
  }

  function clearScheduledReconnect(): void {
    if (timerHandle !== null) {
      cancelTimer(timerHandle);
      timerHandle = null;
    }
  }

  function abortInFlight(): void {
    if (controller) {
      const currentController = controller;
      controller = null;
      try {
        currentController.abort();
      } catch {
        // ignore abort errors
      }
    }
    if (activeReader) {
      const reader = activeReader;
      activeReader = null;
      reader.cancel().catch(() => {});
    }
  }

  function handleOnlineEvent(): void {
    resumeAfterLifecycleRestore();
  }

  function handleVisibilityChangeEvent(): void {
    if (
      visibilityTarget &&
      visibilityTarget.visibilityState !== undefined &&
      visibilityTarget.visibilityState !== 'visible'
    ) {
      return;
    }
    resumeAfterLifecycleRestore();
  }

  function attachLifecycleListeners(): void {
    if (listenersAttached) return;
    listenersAttached = true;
    if (typeof onlineTarget?.addEventListener === 'function') {
      onlineTarget.addEventListener('online', handleOnlineEvent);
    }
    if (typeof visibilityTarget?.addEventListener === 'function') {
      visibilityTarget.addEventListener('visibilitychange', handleVisibilityChangeEvent);
    }
  }

  function detachLifecycleListeners(): void {
    if (!listenersAttached) return;
    listenersAttached = false;
    if (typeof onlineTarget?.removeEventListener === 'function') {
      onlineTarget.removeEventListener('online', handleOnlineEvent);
    }
    if (typeof visibilityTarget?.removeEventListener === 'function') {
      visibilityTarget.removeEventListener('visibilitychange', handleVisibilityChangeEvent);
    }
  }

  function performIdentityReset(): void {
    ++runEpoch;
    active = false;
    wantConnected = false;
    exhaustedReconnects = false;
    attempt = 0;
    stoppedForAuth = false;
    boundUserId = resolveUserId();
    detachLifecycleListeners();
    clearScheduledReconnect();
    abortInFlight();
    parser.resetBuffer();
    parser.setLastEventId('');
    setStatus('disconnected');
  }

  function isIdentityMismatch(expectedUserId: string): boolean {
    if (!hasUserIdOption) return false;
    const liveUserId = resolveUserId();
    return liveUserId !== expectedUserId || !liveUserId;
  }

  function resumeAfterLifecycleRestore(): void {
    if (!wantConnected || stoppedForAuth) return;
    if (hasUserIdOption) {
      const currentUserId = resolveUserId();
      if (currentUserId !== boundUserId || !currentUserId) {
        performIdentityReset();
        return;
      }
    }
    if (!exhaustedReconnects && statusRef.value !== 'reconnecting') {
      return;
    }
    exhaustedReconnects = false;
    active = true;
    attempt = 0;
    clearScheduledReconnect();
    abortInFlight();
    const epoch = ++runEpoch;
    void openStream(epoch, true, boundUserId);
  }

  function stopPermanently(authStatus?: number): void {
    ++runEpoch;
    active = false;
    wantConnected = false;
    exhaustedReconnects = false;
    const notifyAuth = authStatus === 401 || authStatus === 403;
    if (notifyAuth) {
      stoppedForAuth = true;
    }
    detachLifecycleListeners();
    clearScheduledReconnect();
    abortInFlight();
    parser.resetBuffer();
    setStatus('disconnected');
    if (notifyAuth) {
      options.onAuthError?.(authStatus);
    }
  }

  function scheduleNextAttempt(epoch: number, expectedUserId: string, minDelayMs = 0): void {
    if (!active || stoppedForAuth || epoch !== runEpoch) return;
    if (isIdentityMismatch(expectedUserId)) {
      performIdentityReset();
      return;
    }
    clearScheduledReconnect();
    if (attempt >= maxReconnectAttempts) {
      active = false;
      exhaustedReconnects = true;
      abortInFlight();
      parser.resetBuffer();
      setStatus('disconnected');
      return;
    }
    setStatus('reconnecting');
    const backoffMs = computeBackoffDelay(attempt, {
      baseDelayMs: options.baseDelayMs,
      maxDelayMs: options.maxDelayMs,
      jitterRatio: options.jitterRatio,
      random: options.random,
    });
    const delayMs =
      Number.isFinite(minDelayMs) && minDelayMs > 0
        ? Math.max(backoffMs, Math.trunc(minDelayMs))
        : backoffMs;
    attempt += 1;
    timerHandle = scheduleTimer(() => {
      timerHandle = null;
      if (!active || stoppedForAuth || epoch !== runEpoch) return;
      if (isIdentityMismatch(expectedUserId)) {
        performIdentityReset();
        return;
      }
      void openStream(epoch, true, expectedUserId);
    }, delayMs);
  }

  async function openStream(
    epoch: number,
    isReconnect: boolean,
    expectedUserId: string,
  ): Promise<void> {
    if (!active || stoppedForAuth || epoch !== runEpoch) return;
    if (isIdentityMismatch(expectedUserId)) {
      performIdentityReset();
      return;
    }
    if (!hasCustomFetch && !isRealtimeStreamSupported()) {
      active = false;
      wantConnected = false;
      detachLifecycleListeners();
      setStatus('disconnected');
      return;
    }
    if (options.canConnect && !options.canConnect()) {
      active = false;
      wantConnected = false;
      detachLifecycleListeners();
      setStatus('disconnected');
      return;
    }

    setStatus(isReconnect ? 'reconnecting' : 'connecting');
    parser.resetBuffer();

    const currentController = new AbortController();
    controller = currentController;

    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
    };
    const lastId = parser.getLastEventId();
    if (lastId) {
      headers['Last-Event-ID'] = lastId;
    }

    const targetUrl = buildTargetUrl(options.url, options.merchantId);
    let response: Response;
    try {
      response = await fetchFn(targetUrl, {
        method: 'GET',
        headers,
        signal: currentController.signal,
        credentials: 'same-origin',
        cache: 'no-store',
      });
    } catch (err: unknown) {
      if (isIdentityMismatch(expectedUserId)) {
        performIdentityReset();
        return;
      }
      if (!active || epoch !== runEpoch || (err as { name?: string })?.name === 'AbortError') {
        return;
      }
      scheduleNextAttempt(epoch, expectedUserId);
      return;
    }

    if (isIdentityMismatch(expectedUserId)) {
      response.body?.cancel?.().catch(() => {});
      performIdentityReset();
      return;
    }
    if (!active || epoch !== runEpoch) {
      response.body?.cancel?.().catch(() => {});
      return;
    }

    if (response.status === 401 || response.status === 403) {
      response.body?.cancel?.().catch(() => {});
      stopPermanently(response.status);
      return;
    }

    // 契约替身或未启用 SSE 的环境返回 404/405/501 时静默降级，不反复重试。
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      response.body?.cancel?.().catch(() => {});
      stopPermanently();
      return;
    }

    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    const retryAfterSec = parseRetryAfterSeconds(response.headers);
    let minRetryDelayMs =
      (response.status === 429 || response.status === 503) &&
      retryAfterSec !== null &&
      retryAfterSec > 0
        ? retryAfterSec * 1000
        : 0;
    if (!response.ok || contentType.includes('application/json')) {
      if (contentType.includes('application/json')) {
        try {
          const envelope = (await response.json()) as {
            code?: string;
            details?: { retryAfterSeconds?: number };
          };
          if (isIdentityMismatch(expectedUserId)) {
            performIdentityReset();
            return;
          }
          if (!active || epoch !== runEpoch) return;
          if (
            envelope?.code === 'A0004' ||
            envelope?.code === 'A0003' ||
            envelope?.code === 'A0006'
          ) {
            stopPermanently(envelope.code === 'A0004' ? 401 : 403);
            return;
          }
          if (
            (response.status === 429 || response.status === 503) &&
            minRetryDelayMs === 0 &&
            typeof envelope?.details?.retryAfterSeconds === 'number' &&
            Number.isFinite(envelope.details.retryAfterSeconds) &&
            envelope.details.retryAfterSeconds > 0
          ) {
            minRetryDelayMs = Math.trunc(envelope.details.retryAfterSeconds) * 1000;
          }
          if (response.ok) {
            // 非 SSE 的普通 JSON 替身响应：静默停止，避免误把普通 JSON 当作断线重连目标。
            stopPermanently();
            return;
          }
        } catch {
          // fall through to backoff on server error
        }
      } else {
        response.body?.cancel?.().catch(() => {});
      }
      if (isIdentityMismatch(expectedUserId)) {
        performIdentityReset();
        return;
      }
      if (!active || epoch !== runEpoch) return;
      scheduleNextAttempt(epoch, expectedUserId, minRetryDelayMs);
      return;
    }

    if (contentType && !contentType.includes('text/event-stream')) {
      response.body?.cancel?.().catch(() => {});
      stopPermanently();
      return;
    }

    if (!response.body) {
      stopPermanently();
      return;
    }

    attempt = 0;
    exhaustedReconnects = false;
    setStatus('connected');

    const reader = response.body.getReader();
    activeReader = reader;
    const decoder = new TextDecoder();

    try {
      while (active && epoch === runEpoch) {
        const chunk = await reader.read();
        if (isIdentityMismatch(expectedUserId)) {
          performIdentityReset();
          return;
        }
        if (!active || epoch !== runEpoch) break;
        const decoded = decoder.decode(chunk.value || new Uint8Array(), { stream: !chunk.done });
        const frames = parser.push(decoded, chunk.done);
        for (const frame of frames) {
          if (isIdentityMismatch(expectedUserId)) {
            performIdentityReset();
            return;
          }
          if (!active || epoch !== runEpoch) break;
          try {
            await options.onEvent?.(frame);
          } catch {
            // 隔离单条事件订阅回调异常，避免损坏负载拖垮整个实时流或其他订阅动作。
          }
          if (isIdentityMismatch(expectedUserId)) {
            performIdentityReset();
            return;
          }
          if (!active || epoch !== runEpoch) return;
          if (frame.event === 'error') {
            const errPayload =
              frame.payload && typeof frame.payload === 'object'
                ? (frame.payload as { code?: unknown; errorCode?: unknown })
                : null;
            const errCode = String(errPayload?.code || errPayload?.errorCode || '')
              .trim()
              .toUpperCase();
            if (errCode === 'A0004' || errCode === 'A0003' || errCode === 'A0006') {
              stopPermanently(errCode === 'A0004' ? 401 : 403);
              return;
            }
          }
        }
        if (chunk.done) break;
      }
    } catch (err: unknown) {
      if (isIdentityMismatch(expectedUserId)) {
        performIdentityReset();
        return;
      }
      if (!active || epoch !== runEpoch || (err as { name?: string })?.name === 'AbortError') {
        return;
      }
      scheduleNextAttempt(epoch, expectedUserId);
      return;
    } finally {
      if (controller === currentController) {
        controller = null;
      }
      if (activeReader === reader) {
        activeReader = null;
      }
      reader.cancel().catch(() => {});
    }

    if (active && !stoppedForAuth && epoch === runEpoch) {
      scheduleNextAttempt(epoch, expectedUserId);
    }
  }

  return {
    status: readonly(statusRef),
    getStatus(): RealtimeStatus {
      return statusRef.value;
    },
    getLastEventId(): string {
      return parser.getLastEventId();
    },
    getReconnectAttempt(): number {
      return attempt;
    },
    isStoppedForAuth(): boolean {
      return stoppedForAuth;
    },
    connect(): void {
      const nextUserId = resolveUserId();
      if (hasUserIdOption) {
        if (boundUserId !== nextUserId) {
          performIdentityReset();
          boundUserId = nextUserId;
        }
        if (!nextUserId) {
          performIdentityReset();
          return;
        }
      }
      if (stoppedForAuth) return;
      if (!hasCustomFetch && !isRealtimeStreamSupported()) return;
      if (options.canConnect && !options.canConnect()) return;
      if (active && (statusRef.value === 'connecting' || statusRef.value === 'connected')) {
        return;
      }
      boundUserId = nextUserId;
      wantConnected = true;
      exhaustedReconnects = false;
      active = true;
      attempt = 0;
      attachLifecycleListeners();
      clearScheduledReconnect();
      abortInFlight();
      const epoch = ++runEpoch;
      void openStream(epoch, false, boundUserId);
    },
    disconnect(disconnectOptions: DisconnectOptions = {}): void {
      ++runEpoch;
      active = false;
      wantConnected = false;
      exhaustedReconnects = false;
      attempt = 0;
      detachLifecycleListeners();
      clearScheduledReconnect();
      abortInFlight();
      parser.resetBuffer();
      if (disconnectOptions.clearLastEventId) {
        parser.setLastEventId('');
        stoppedForAuth = false;
      }
      setStatus('disconnected');
    },
    resetIdentity(): void {
      performIdentityReset();
    },
  };
}
