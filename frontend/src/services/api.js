import {
  isAccountDisabledError,
  isUnauthenticatedError,
  parseRetryAfterSeconds,
} from './api-error.js';

const PREFIX = '/api/v1';
let csrf = null;
let csrfStamp = -1;
let csrfActor = '';
let csrfPromise = null;
let csrfPromiseStamp = -1;
let csrfPromiseActor = '';
let generation = 0;
let unauthorized = () => {};
let identityResolver = null;
let identityMismatch = null;
let verifyPromise = null;
let verifyStamp = -1;
let verifyActor = '';
export function onUnauthorized(handler) {
  unauthorized = handler;
}
export function setIdentityGuard({ currentActor, onMismatch } = {}) {
  identityResolver = currentActor || null;
  identityMismatch = onMismatch || null;
}
function resolveCurrentActor() {
  return identityResolver ? String(identityResolver() || '') : '';
}
function requireIdentity(stamp, expectedActor = '') {
  if (stamp !== generation) throw fail('登录身份已变化，请重试', 'IDENTITY_CHANGED', 0);
  if (expectedActor && identityResolver && resolveCurrentActor() !== expectedActor) {
    throw fail('登录身份已变化，请重试', 'IDENTITY_CHANGED', 0);
  }
}
async function verifySessionBeforeRetry(expectedActor, stamp) {
  if (!identityResolver || !expectedActor) return;
  requireIdentity(stamp, expectedActor);
  let pending = verifyPromise;
  if (!pending || verifyStamp !== stamp || verifyActor !== expectedActor) {
    verifyStamp = stamp;
    verifyActor = expectedActor;
    pending = api('/auth/me', {
      retry: false,
      skipUnauthorized: true,
      _stamp: stamp,
      _actor: expectedActor,
    }).finally(() => {
      if (verifyPromise === pending) {
        verifyPromise = null;
        verifyStamp = -1;
        verifyActor = '';
      }
    });
    verifyPromise = pending;
  }
  let live;
  try {
    live = await pending;
  } catch (err) {
    if (isUnauthenticatedError(err) || isAccountDisabledError(err)) {
      requireIdentity(stamp, expectedActor);
      if (identityMismatch) identityMismatch(null);
      else unauthorized();
      throw fail(
        isAccountDisabledError(err)
          ? '账号已停用，请重新登录'
          : '登录状态已在其他标签页失效，请重新登录',
        'IDENTITY_CHANGED',
        err?.status || 401,
        { traceId: err?.traceId, retryAfter: err?.retryAfter, details: err?.details },
      );
    }
    throw err;
  }
  requireIdentity(stamp, expectedActor);
  const liveActor = live?.userId || live?.id || live?.username || '';
  if (liveActor !== expectedActor) {
    identityMismatch?.(live || null);
    throw fail('登录身份已在其他标签页切换，请确认后再操作', 'IDENTITY_CHANGED', 403);
  }
}
function fail(message, code, status, meta = {}) {
  const err = Object.assign(new Error(message), {
    code,
    status,
    traceId: typeof meta?.traceId === 'string' ? meta.traceId.trim() : '',
    retryAfter:
      typeof meta?.retryAfter === 'number' &&
      Number.isFinite(meta.retryAfter) &&
      meta.retryAfter >= 0
        ? Math.trunc(meta.retryAfter)
        : null,
    details:
      meta?.details && typeof meta.details === 'object' && !Array.isArray(meta.details)
        ? meta.details
        : null,
  });
  return err;
}
function extractResponseMeta(response, payload) {
  const traceId = String(payload?.traceId || response?.headers?.get?.('X-Request-ID') || '').trim();
  const headerRetry = parseRetryAfterSeconds(response?.headers);
  const detailRetry =
    typeof payload?.details?.retryAfterSeconds === 'number' &&
    Number.isFinite(payload.details.retryAfterSeconds) &&
    payload.details.retryAfterSeconds >= 0
      ? Math.trunc(payload.details.retryAfterSeconds)
      : null;
  const retryAfter = headerRetry ?? detailRetry;
  const details =
    payload?.details && typeof payload.details === 'object' && !Array.isArray(payload.details)
      ? payload.details
      : null;
  return { traceId, retryAfter, details };
}
function hasValidCsrf(stamp, actor) {
  return Boolean(csrf && csrfStamp === stamp && (csrfActor === actor || (!csrfActor && actor)));
}
async function getCsrf(stamp = generation, expectedActor = resolveCurrentActor()) {
  requireIdentity(stamp, expectedActor);
  if (hasValidCsrf(stamp, expectedActor)) return csrf;
  if (csrfPromise && csrfPromiseStamp === stamp && csrfPromiseActor === expectedActor) {
    return csrfPromise;
  }
  const pending = (async () => {
    const data = await api('/auth/csrf', {
      retry: false,
      _stamp: stamp,
      _actor: expectedActor,
    });
    requireIdentity(stamp, expectedActor);
    if (
      !data ||
      typeof data.headerName !== 'string' ||
      !data.headerName ||
      typeof data.token !== 'string' ||
      !data.token
    ) {
      throw fail('安全令牌响应格式异常', 'RESPONSE', 0);
    }
    csrf = data;
    csrfStamp = stamp;
    csrfActor = expectedActor;
    return csrf;
  })();
  csrfPromise = pending;
  csrfPromiseStamp = stamp;
  csrfPromiseActor = expectedActor;
  try {
    return await pending;
  } finally {
    if (csrfPromise === pending) {
      csrfPromise = null;
      csrfPromiseStamp = -1;
      csrfPromiseActor = '';
    }
  }
}
export function warmCsrf() {
  const actor = resolveCurrentActor();
  if (!hasValidCsrf(generation, actor)) getCsrf(generation, actor).catch(() => {});
}
/** 校验业务code，不能把HTTP 200当成执行成功。 */
export async function api(path, options = {}) {
  const isGet = (options.method || 'GET') === 'GET';
  const timeoutMs = options.timeoutMs ?? (isGet ? 15000 : 30000);
  if (!(timeoutMs > 0)) return request(path, options);
  const stamp = options._stamp ?? generation;
  const initialActor = options._actor ?? resolveCurrentActor();
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await request(path, {
      ...options,
      signal: controller.signal,
      _stamp: stamp,
      _actor: initialActor,
    });
  } catch (e) {
    if (e?.code === 'IDENTITY_CHANGED') throw e;
    requireIdentity(stamp, initialActor);
    if (timedOut && !options.signal?.aborted) throw fail('请求超时，请重试', 'TIMEOUT', 0);
    throw e;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}

/** 读取独立 SSE 协议；事件数据始终是 JSON，断线由调用方决定是否恢复原会话。 */
export async function stream(
  path,
  { body, rawPayload, signal, onEvent, retry = true, _stamp, _actor } = {},
) {
  const stamp = _stamp ?? generation;
  const expectedActor = _actor ?? resolveCurrentActor();
  requireIdentity(stamp, expectedActor);
  const serializedBody =
    rawPayload !== undefined ? rawPayload : body === undefined ? undefined : JSON.stringify(body);
  if (!hasValidCsrf(stamp, expectedActor) && expectedActor) {
    await verifySessionBeforeRetry(expectedActor, stamp);
  }
  const token = hasValidCsrf(stamp, expectedActor) ? csrf : await getCsrf(stamp, expectedActor);
  requireIdentity(stamp, expectedActor);
  const headers = {
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
    [token.headerName]: token.token,
  };
  let response;
  try {
    response = await fetch(PREFIX + path, {
      method: 'POST',
      headers,
      body: serializedBody,
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch (err) {
    requireIdentity(stamp, expectedActor);
    if (err.name === 'AbortError') throw err;
    throw fail('服务连接失败，请确认 Java 后端已启动', 'NETWORK', 0);
  }
  if (!response.ok) {
    let payload = null;
    try {
      payload = await response.json();
    } catch {}
    requireIdentity(stamp, expectedActor);
    const meta = extractResponseMeta(response, payload);
    if (response.status === 403 && payload?.code === 'A0005' && retry) {
      await verifySessionBeforeRetry(expectedActor, stamp);
      requireIdentity(stamp, expectedActor);
      if (csrf === token) {
        csrf = null;
        csrfStamp = -1;
        csrfActor = '';
      }
      await getCsrf(stamp, expectedActor);
      requireIdentity(stamp, expectedActor);
      return stream(path, {
        rawPayload: serializedBody,
        signal,
        onEvent,
        retry: false,
        _stamp: stamp,
        _actor: expectedActor,
      });
    }
    const authErr = { status: response.status, code: payload?.code };
    if (isUnauthenticatedError(authErr) || isAccountDisabledError(authErr)) {
      unauthorized();
    }
    throw fail(payload?.info || '请求失败', payload?.code || 'HTTP', response.status, meta);
  }
  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    let payload = null;
    try {
      payload = await response.json();
    } catch {}
    requireIdentity(stamp, expectedActor);
    const meta = extractResponseMeta(response, payload);
    const authErr = { status: response.status, code: payload?.code };
    if (isUnauthenticatedError(authErr) || isAccountDisabledError(authErr)) {
      unauthorized();
    }
    throw fail(payload?.info || '请求失败', payload?.code || 'HTTP', response.status, meta);
  }
  if (!response.body) throw fail('服务器没有返回流式响应', 'RESPONSE', response.status);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = '';
  let data = [];
  const dispatch = async () => {
    if (!eventName && !data.length) return;
    const raw = data.join('\n');
    const name = eventName || 'message';
    eventName = '';
    data = [];
    if (!raw) return;
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw fail('服务器响应格式异常', 'RESPONSE', response.status);
    }
    requireIdentity(stamp, expectedActor);
    if (onEvent) await onEvent(name, payload);
  };
  const consume = async (line) => {
    if (line.length > 65536) throw fail('流式响应超过大小限制', 'RESPONSE', response.status);
    if (!line) return dispatch();
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) {
      const raw = line.slice(5);
      data.push(raw.startsWith(' ') ? raw.slice(1) : raw);
      if (data.join('\n').length > 1_000_000)
        throw fail('流式响应超过大小限制', 'RESPONSE', response.status);
    }
  };
  const idleTimeoutMs = 95_000;
  try {
    while (true) {
      if (signal?.aborted) break;
      let chunk;
      let idleTimer = null;
      try {
        chunk = await Promise.race([
          reader.read(),
          new Promise((_, reject) => {
            idleTimer = setTimeout(
              () => reject(fail('流式响应超时，请稍后重试', 'TIMEOUT', 0)),
              idleTimeoutMs,
            );
          }),
        ]);
      } catch (err) {
        requireIdentity(stamp, expectedActor);
        if (err?.name === 'AbortError' || err?.code === 'TIMEOUT') throw err;
        throw fail('流式连接中断，请稍后重试', 'NETWORK', 0);
      } finally {
        if (idleTimer !== null) clearTimeout(idleTimer);
      }
      buffer += decoder.decode(chunk.value || new Uint8Array(), { stream: !chunk.done });
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        if (signal?.aborted) break;
        const line = buffer.slice(0, end).replace(/\r$/, '');
        buffer = buffer.slice(end + 1);
        await consume(line);
      }
      if (chunk.done || signal?.aborted) break;
    }
    if (!signal?.aborted) {
      if (buffer) await consume(buffer.replace(/\r$/, ''));
      await dispatch();
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
async function request(
  path,
  {
    method = 'GET',
    body,
    rawPayload,
    hasBody,
    signal,
    key,
    retry = true,
    skipUnauthorized = false,
    _stamp,
    _actor,
  } = {},
) {
  const stamp = _stamp ?? generation;
  const initialActor = _actor ?? resolveCurrentActor();
  const expectedActor = method !== 'GET' ? initialActor : '';
  requireIdentity(stamp, initialActor);
  const payload =
    rawPayload !== undefined ? rawPayload : body === undefined ? undefined : JSON.stringify(body);
  const bodyPresent =
    hasBody !== undefined ? hasBody : body !== undefined || rawPayload !== undefined;
  const headers = { Accept: 'application/json' };
  let token = null;
  if (method !== 'GET') {
    if (!hasValidCsrf(stamp, initialActor) && expectedActor) {
      await verifySessionBeforeRetry(expectedActor, stamp);
    }
    token = hasValidCsrf(stamp, initialActor) ? csrf : await getCsrf(stamp, initialActor);
    requireIdentity(stamp, initialActor);
    headers[token.headerName] = token.token;
  }
  if (bodyPresent) headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  let r;
  try {
    r = await fetch(PREFIX + path, {
      method,
      headers,
      body: payload,
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch (err) {
    requireIdentity(stamp, initialActor);
    if (err.name === 'AbortError') throw err;
    throw fail('服务连接失败，请确认 Java 后端已启动', 'NETWORK', 0);
  }
  if (r.status === 204) {
    requireIdentity(stamp, initialActor);
    return null;
  }
  let j;
  try {
    j = await r.json();
  } catch (e) {
    requireIdentity(stamp, initialActor);
    if (e.name === 'AbortError') throw e;
    throw fail('服务器响应格式异常', 'RESPONSE', r.status, extractResponseMeta(r, null));
  }
  requireIdentity(stamp, initialActor);
  const meta = extractResponseMeta(r, j);
  if (method !== 'GET' && r.status === 403 && j?.code === 'A0005' && retry) {
    await verifySessionBeforeRetry(expectedActor, stamp);
    requireIdentity(stamp, initialActor);
    if (csrf === token) {
      csrf = null;
      csrfStamp = -1;
      csrfActor = '';
    }
    await getCsrf(stamp, initialActor);
    requireIdentity(stamp, initialActor);
    return request(path, {
      method,
      rawPayload: payload,
      hasBody: bodyPresent,
      signal,
      key,
      retry: false,
      skipUnauthorized,
      _stamp: stamp,
      _actor: initialActor,
    });
  }
  const authErr = { status: r.status, code: j?.code };
  if (!skipUnauthorized && (isUnauthenticatedError(authErr) || isAccountDisabledError(authErr))) {
    unauthorized();
  }
  if (!r.ok || j?.code !== '0000') {
    throw fail(j?.info || '请求失败', j?.code || 'HTTP', r.status, meta);
  }
  return j.data;
}
/** 重命名当前用户的 AI 导购会话标题（复用 CSRF 安全 PATCH 通道）。 */
export function renameConversation(conversationId, title) {
  const cleanId = String(conversationId || '').trim();
  const cleanTitle = String(title || '').trim();
  return api(`/ai/conversations/${encodeURIComponent(cleanId)}`, {
    method: 'PATCH',
    body: { title: cleanTitle },
  });
}
api.renameConversation = renameConversation;
/** 查询当前用户 AI 导购会话的当前轮次执行状态（IDLE / RUNNING / CANCEL_REQUESTED）。 */
export function turnStatus(conversationId, { signal } = {}) {
  const cleanId = String(conversationId || '').trim();
  return api(`/ai/conversations/${encodeURIComponent(cleanId)}/turn/status`, {
    method: 'GET',
    signal,
  });
}
api.turnStatus = turnStatus;

export const resetCsrf = () => {
  ++generation;
  csrf = null;
  csrfStamp = -1;
  csrfActor = '';
  csrfPromise = null;
  csrfPromiseStamp = -1;
  csrfPromiseActor = '';
  verifyPromise = null;
  verifyStamp = -1;
  verifyActor = '';
};
export const query = (params) =>
  '?' +
  new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''),
  ).toString();
export const idempotency = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function')
    crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
