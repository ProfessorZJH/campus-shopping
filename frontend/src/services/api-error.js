/**
 * 统一前端 HTTP / SSE 错误归一化与语义判定工具（Wave 4 协议对齐）。
 */

/**
 * 解析 HTTP Retry-After 响应头或整数秒值；无有效值时返回 null。
 */
export function parseRetryAfterSeconds(headersOrValue) {
  const raw =
    typeof headersOrValue?.get === 'function' ? headersOrValue.get('Retry-After') : headersOrValue;
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  const seconds = Number(text);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.trunc(seconds) : null;
}

/**
 * 将任意异常或业务错误对象归一化为统一结构：
 * { message, code, status, traceId, retryAfter, details }
 */
export function normalizeApiError(error) {
  if (typeof error === 'string') {
    return {
      message: error.trim() || '请求失败',
      code: '',
      status: 0,
      traceId: '',
      retryAfter: null,
      details: null,
    };
  }
  const message =
    String(error?.message || error?.info || error?.errorMessage || '').trim() || '请求失败';
  const code = String(error?.code || error?.errorCode || '')
    .trim()
    .toUpperCase();
  const rawStatus = Number(error?.status);
  const status = Number.isFinite(rawStatus) && rawStatus >= 0 ? Math.trunc(rawStatus) : 0;
  const traceId = typeof error?.traceId === 'string' ? error.traceId.trim() : '';
  const details =
    error?.details && typeof error.details === 'object' && !Array.isArray(error.details)
      ? error.details
      : null;
  const rawRetry = error?.retryAfter ?? details?.retryAfterSeconds;
  const parsedRetry =
    rawRetry === null || rawRetry === undefined || rawRetry === '' ? NaN : Number(rawRetry);
  const retryAfter =
    Number.isFinite(parsedRetry) && parsedRetry >= 0 ? Math.trunc(parsedRetry) : null;
  return { message, code, status, traceId, retryAfter, details };
}

/** 是否为未认证 / 会话失效错误（401 或 A0004）。 */
export function isUnauthenticatedError(error) {
  const e = normalizeApiError(error);
  return e.status === 401 || e.code === 'A0004';
}

/** 是否为账号停用错误（A0003，应触发本地会话清理）。 */
export function isAccountDisabledError(error) {
  const e = normalizeApiError(error);
  return e.code === 'A0003';
}

/** 是否为无权限访问错误（403 或 A0006）。 */
export function isForbiddenError(error) {
  const e = normalizeApiError(error);
  return e.status === 403 || e.code === 'A0006';
}

/** 是否为资源状态 / 版本 / 幂等冲突错误（409 或对应业务码）。 */
export function isConflictError(error) {
  const e = normalizeApiError(error);
  return (
    e.status === 409 || ['G0002', 'G0003', 'C0002', 'M0001', 'M0002', 'M0006'].includes(e.code)
  );
}

/** 是否为限流 / 并发忙碌错误（429 或 A0007 / AI0006）。 */
export function isRateLimitedError(error) {
  const e = normalizeApiError(error);
  return e.status === 429 || ['A0007', 'AI0006'].includes(e.code);
}

/** 是否为服务或依赖暂不可用错误（503 或 0003 / AI0001）。 */
export function isServiceUnavailableError(error) {
  const e = normalizeApiError(error);
  return e.status === 503 || ['0003', 'AI0001'].includes(e.code);
}

/** 提取 500/503 错误的精简追踪号（前 8 位），非服务端故障返回空串。 */
export function formatTraceReference(error) {
  const e = normalizeApiError(error);
  if (!e.traceId) return '';
  if (e.status === 500 || e.status === 503 || ['0001', '0003', 'AI0001'].includes(e.code)) {
    return e.traceId.slice(0, 8);
  }
  return '';
}

/** 为用户可见错误文案附加精简追踪参考编号（仅 500/503 且存在 traceId 时）。 */
export function formatErrorWithTrace(error, fallback = '请求失败') {
  const e = normalizeApiError(error);
  const base =
    error && typeof error === 'object' && typeof error.message === 'string' && error.message.trim()
      ? error.message.trim()
      : e.message || fallback;
  const shortTrace = formatTraceReference(e);
  if (!shortTrace || base.includes(shortTrace)) return base;
  return `${base}（参考编号：${shortTrace}）`;
}
