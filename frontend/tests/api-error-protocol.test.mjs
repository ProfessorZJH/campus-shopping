import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatErrorWithTrace,
  formatTraceReference,
  isAccountDisabledError,
  isConflictError,
  isForbiddenError,
  isRateLimitedError,
  isServiceUnavailableError,
  isUnauthenticatedError,
  normalizeApiError,
  parseRetryAfterSeconds,
} from '../src/services/api-error.js';
import { api, onUnauthorized, resetCsrf, stream } from '../src/services/api.js';

test('api-error normalizes error payloads and classifies Wave 4 status/code predicates', () => {
  assert.equal(parseRetryAfterSeconds('12'), 12);
  assert.equal(parseRetryAfterSeconds(new Headers({ 'Retry-After': '45' })), 45);
  assert.equal(parseRetryAfterSeconds('invalid'), null);

  const normalized = normalizeApiError({
    message: '请求过于频繁，请稍后再试',
    code: 'ai0006',
    status: 429,
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    details: { retryAfterSeconds: 3 },
  });
  assert.deepEqual(normalized, {
    message: '请求过于频繁，请稍后再试',
    code: 'AI0006',
    status: 429,
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    retryAfter: 3,
    details: { retryAfterSeconds: 3 },
  });

  assert.equal(isUnauthenticatedError({ status: 401 }), true);
  assert.equal(isUnauthenticatedError({ code: 'A0004' }), true);
  assert.equal(isUnauthenticatedError({ status: 403, code: 'A0006' }), false);

  assert.equal(isAccountDisabledError({ status: 403, code: 'A0003' }), true);
  assert.equal(isAccountDisabledError({ status: 403, code: 'A0006' }), false);

  assert.equal(isForbiddenError({ status: 403 }), true);
  assert.equal(isForbiddenError({ code: 'A0006' }), true);

  assert.equal(isConflictError({ status: 409 }), true);
  assert.equal(isConflictError({ code: 'C0002' }), true);
  assert.equal(isConflictError({ code: 'G0002' }), true);
  assert.equal(isConflictError({ status: 422, code: 'I0001' }), false);

  assert.equal(isRateLimitedError({ status: 429 }), true);
  assert.equal(isRateLimitedError({ code: 'AI0006' }), true);
  assert.equal(isRateLimitedError({ code: 'A0007' }), true);

  assert.equal(isServiceUnavailableError({ status: 503 }), true);
  assert.equal(isServiceUnavailableError({ code: '0003' }), true);
  assert.equal(isServiceUnavailableError({ code: 'AI0001' }), true);

  const err503 = {
    status: 503,
    code: '0003',
    message: '服务暂不可用，请稍后重试',
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
  };
  assert.equal(formatTraceReference(err503), '4bf92f35');
  assert.equal(formatErrorWithTrace(err503), '服务暂不可用，请稍后重试（参考编号：4bf92f35）');
  assert.equal(
    formatTraceReference({ status: 409, code: 'C0002', traceId: '4bf92f3577b34da6' }),
    '',
  );
});

test('api handles 204 No Content without parsing JSON and extracts traceId/Retry-After/details', async () => {
  const originalFetch = globalThis.fetch;
  resetCsrf();
  onUnauthorized(() => {});
  try {
    let deleteCalls = 0;
    globalThis.fetch = async (url, init) => {
      if (url.endsWith('/auth/csrf')) {
        return new Response(
          JSON.stringify({ code: '0000', data: { headerName: 'X-CSRF-TOKEN', token: 'csrf-1' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (init?.method === 'DELETE') {
        deleteCalls += 1;
        return new Response(null, {
          status: 204,
          headers: { 'X-Request-ID': 'trace-delete-204' },
        });
      }
      return new Response(
        JSON.stringify({
          code: 'A0007',
          info: '请求过于频繁，请稍后再试',
          data: null,
          details: { retryAfterSeconds: 18 },
        }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'X-Request-ID': '9988776655443322',
            'Retry-After': '42',
          },
        },
      );
    };

    const deleted = await api('/cart/sku-1', { method: 'DELETE' });
    assert.equal(deleted, null);
    assert.equal(deleteCalls, 1);

    await assert.rejects(api('/orders', { method: 'POST', body: {} }), (err) => {
      assert.equal(err.status, 429);
      assert.equal(err.code, 'A0007');
      assert.equal(err.traceId, '9988776655443322');
      assert.equal(err.retryAfter, 42);
      assert.deepEqual(err.details, { retryAfterSeconds: 18 });
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('api distinguishes 403 A0003 (logout) vs 403 A0006 (preserve session) and surfaces 409/422', async () => {
  const originalFetch = globalThis.fetch;
  resetCsrf();
  let unauthorizedCount = 0;
  onUnauthorized(() => {
    unauthorizedCount += 1;
  });

  try {
    globalThis.fetch = async (url) => {
      if (url.endsWith('/auth/csrf')) {
        return new Response(
          JSON.stringify({ code: '0000', data: { headerName: 'X-CSRF-TOKEN', token: 'csrf-2' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/forbidden')) {
        return new Response(
          JSON.stringify({ code: 'A0006', info: '无权执行此操作', traceId: 'trace-a0006' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/disabled')) {
        return new Response(
          JSON.stringify({ code: 'A0003', info: '账号已停用', traceId: 'trace-a0003' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/conflict')) {
        return new Response(
          JSON.stringify({ code: 'C0002', info: '商品价格或版本已变化，请重新确认' }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ code: 'I0001', info: '可售库存不足' }),
        { status: 422, headers: { 'Content-Type': 'application/json' } },
      );
    };

    await assert.rejects(api('/forbidden'), { status: 403, code: 'A0006', traceId: 'trace-a0006' });
    assert.equal(unauthorizedCount, 0);

    await assert.rejects(api('/disabled'), { status: 403, code: 'A0003', traceId: 'trace-a0003' });
    assert.equal(unauthorizedCount, 1);

    await assert.rejects(api('/conflict', { method: 'POST', body: {} }), (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'C0002');
      assert.equal(isConflictError(err), true);
      return true;
    });

    await assert.rejects(api('/stock', { method: 'POST', body: {} }), {
      status: 422,
      code: 'I0001',
      message: '可售库存不足',
    });
  } finally {
    onUnauthorized(() => {});
    globalThis.fetch = originalFetch;
  }
});

test('stream parses pre-stream 429/AI0006 and 503/0003 error envelopes with traceId and Retry-After', async () => {
  const originalFetch = globalThis.fetch;
  resetCsrf();
  let unauthorizedCount = 0;
  onUnauthorized(() => {
    unauthorizedCount += 1;
  });

  try {
    let step = 0;
    globalThis.fetch = async (url) => {
      if (url.endsWith('/auth/csrf')) {
        return new Response(
          JSON.stringify({ code: '0000', data: { headerName: 'X-CSRF-TOKEN', token: 'csrf-s' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      step += 1;
      if (step === 1) {
        return new Response(
          JSON.stringify({
            code: 'AI0006',
            info: '当前导购请求较多，请稍后再试',
            traceId: 'trace-ai-busy',
            details: { retryAfterSeconds: 3 },
          }),
          {
            status: 429,
            headers: {
              'Content-Type': 'application/json',
              'Retry-After': '3',
            },
          },
        );
      }
      if (step === 2) {
        return new Response(
          JSON.stringify({
            code: '0003',
            info: '服务暂不可用，请稍后重试',
          }),
          {
            status: 503,
            headers: {
              'Content-Type': 'application/json',
              'X-Request-ID': 'trace-503-hdr',
            },
          },
        );
      }
      return new Response(
        JSON.stringify({
          code: 'A0006',
          info: '无权执行此操作',
          traceId: 'trace-stream-403',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      );
    };

    await assert.rejects(stream('/ai/chat/stream', { body: { question: 'hi' } }), {
      status: 429,
      code: 'AI0006',
      retryAfter: 3,
      traceId: 'trace-ai-busy',
    });
    await assert.rejects(stream('/ai/chat/stream', { body: { question: 'hi' } }), {
      status: 503,
      code: '0003',
      traceId: 'trace-503-hdr',
    });
    await assert.rejects(stream('/ai/chat/stream', { body: { question: 'hi' } }), {
      status: 403,
      code: 'A0006',
      traceId: 'trace-stream-403',
    });
    assert.equal(unauthorizedCount, 0);
  } finally {
    onUnauthorized(() => {});
    globalThis.fetch = originalFetch;
  }
});
