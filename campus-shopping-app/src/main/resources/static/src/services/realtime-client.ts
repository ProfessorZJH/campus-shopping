import { readonly, ref, type DeepReadonly, type Ref } from 'vue';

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
  initialLastEventId?: string;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
  fetchImpl?: typeof fetch;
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
  isStoppedForAuth: () => boolean;
  connect: () => void;
  disconnect: (options?: DisconnectOptions) => void;
  resetIdentity: () => void;
}

const DEFAULT_STREAM_URL = '/api/v1/events/stream';
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 30000;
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
  let lastEventId = initialLastEventId;
  let eventName = '';
  let dataLines: string[] = [];
  let dataLength = 0;

  function resetCurrentEvent(): void {
    eventName = '';
    dataLines = [];
    dataLength = 0;
  }

  function flushEvent(out: RealtimeEventFrame[]): void {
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
    if (line.length > MAX_LINE_LENGTH) {
      throw new Error('SSE 单行长度超过安全上限');
    }
    if (line === '') {
      flushEvent(out);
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
      if (!value.includes('\0')) {
        lastEventId = value;
      }
    } else if (field === 'event') {
      eventName = value.trim();
    } else if (field === 'data') {
      dataLength += value.length + (dataLines.length > 0 ? 1 : 0);
      if (dataLength > MAX_DATA_LENGTH) {
        throw new Error('SSE 事件负载超过安全上限');
      }
      dataLines.push(value);
    }
  }

  return {
    push(chunkText: string, isFinal = false): RealtimeEventFrame[] {
      if (!chunkText && !isFinal) return [];
      const frames: RealtimeEventFrame[] = [];
      let normalized = chunkText;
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
      buffer += normalized.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      if (buffer.length > MAX_DATA_LENGTH + MAX_LINE_LENGTH) {
        throw new Error('SSE 缓冲区超过安全上限');
      }
      let nlIndex: number;
      while ((nlIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nlIndex);
        buffer = buffer.slice(nlIndex + 1);
        consumeLine(line, frames);
      }
      if (isFinal) {
        if (buffer.length > 0) {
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

  let runEpoch = 0;
  let active = false;
  let stoppedForAuth = false;
  let attempt = 0;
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

  function stopPermanently(authStatus?: number): void {
    ++runEpoch;
    active = false;
    const notifyAuth = authStatus === 401 || authStatus === 403;
    if (notifyAuth) {
      stoppedForAuth = true;
    }
    clearScheduledReconnect();
    abortInFlight();
    parser.resetBuffer();
    setStatus('disconnected');
    if (notifyAuth) {
      options.onAuthError?.(authStatus);
    }
  }

  function scheduleNextAttempt(epoch: number): void {
    if (!active || stoppedForAuth || epoch !== runEpoch) return;
    clearScheduledReconnect();
    setStatus('reconnecting');
    const delayMs = computeBackoffDelay(attempt, {
      baseDelayMs: options.baseDelayMs,
      maxDelayMs: options.maxDelayMs,
      jitterRatio: options.jitterRatio,
      random: options.random,
    });
    attempt += 1;
    timerHandle = scheduleTimer(() => {
      timerHandle = null;
      if (!active || stoppedForAuth || epoch !== runEpoch) return;
      void openStream(epoch, true);
    }, delayMs);
  }

  async function openStream(epoch: number, isReconnect: boolean): Promise<void> {
    if (!active || stoppedForAuth || epoch !== runEpoch) return;
    if (!hasCustomFetch && !isRealtimeStreamSupported()) {
      active = false;
      setStatus('disconnected');
      return;
    }
    if (options.canConnect && !options.canConnect()) {
      active = false;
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
      if (!active || epoch !== runEpoch || (err as { name?: string })?.name === 'AbortError') {
        return;
      }
      scheduleNextAttempt(epoch);
      return;
    }

    if (!active || epoch !== runEpoch) {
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
    if (!response.ok || contentType.includes('application/json')) {
      if (contentType.includes('application/json')) {
        try {
          const envelope = (await response.json()) as { code?: string };
          if (
            envelope?.code === 'A0004' ||
            envelope?.code === 'A0003' ||
            envelope?.code === 'A0006'
          ) {
            stopPermanently(envelope.code === 'A0004' ? 401 : 403);
            return;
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
      if (!active || epoch !== runEpoch) return;
      scheduleNextAttempt(epoch);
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
    setStatus('connected');

    const reader = response.body.getReader();
    activeReader = reader;
    const decoder = new TextDecoder();

    try {
      while (active && epoch === runEpoch) {
        const chunk = await reader.read();
        if (!active || epoch !== runEpoch) break;
        const decoded = decoder.decode(chunk.value || new Uint8Array(), { stream: !chunk.done });
        const frames = parser.push(decoded, chunk.done);
        for (const frame of frames) {
          if (!active || epoch !== runEpoch) break;
          await options.onEvent?.(frame);
        }
        if (chunk.done) break;
      }
    } catch (err: unknown) {
      if (!active || epoch !== runEpoch || (err as { name?: string })?.name === 'AbortError') {
        return;
      }
      scheduleNextAttempt(epoch);
      return;
    } finally {
      if (activeReader === reader) {
        activeReader = null;
      }
      reader.cancel().catch(() => {});
    }

    if (active && !stoppedForAuth && epoch === runEpoch) {
      scheduleNextAttempt(epoch);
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
    isStoppedForAuth(): boolean {
      return stoppedForAuth;
    },
    connect(): void {
      if (stoppedForAuth) return;
      if (!hasCustomFetch && !isRealtimeStreamSupported()) return;
      if (options.canConnect && !options.canConnect()) return;
      if (active && (statusRef.value === 'connecting' || statusRef.value === 'connected')) {
        return;
      }
      active = true;
      attempt = 0;
      clearScheduledReconnect();
      abortInFlight();
      const epoch = ++runEpoch;
      void openStream(epoch, false);
    },
    disconnect(disconnectOptions: DisconnectOptions = {}): void {
      ++runEpoch;
      active = false;
      attempt = 0;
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
      ++runEpoch;
      active = false;
      attempt = 0;
      stoppedForAuth = false;
      clearScheduledReconnect();
      abortInFlight();
      parser.resetBuffer();
      parser.setLastEventId('');
      setStatus('disconnected');
    },
  };
}
