import test from 'node:test';
import assert from 'node:assert/strict';
import {
  api,
  stream,
  idempotency,
  resetCsrf,
  warmCsrf,
  onUnauthorized,
  setIdentityGuard,
} from '../src/services/api.js';
const response = (data, status = 200, code = '0000') =>
  new Response(JSON.stringify({ data, code }), { status });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { resolve, promise };
};

test('old CSRF completion cannot replace token or clear new pending request', async () => {
  resetCsrf();
  const old = deferred(),
    fresh = deferred(),
    writes = [];
  let tokens = 0;
  globalThis.fetch = (url, options) => {
    if (url.endsWith('/auth/csrf')) return (++tokens === 1 ? old : fresh).promise;
    writes.push(options.headers['X-CSRF-TOKEN']);
    return Promise.resolve(response(null));
  };
  const first = api('/cart', { method: 'PUT', body: { quantity: 1 } });
  const rejected = assert.rejects(first, { code: 'IDENTITY_CHANGED' });
  resetCsrf();
  const second = api('/cart', { method: 'PUT', body: { quantity: 2 } });
  old.resolve(response({ headerName: 'X-CSRF-TOKEN', token: 'old' }));
  await rejected;
  const third = api('/cart', { method: 'PUT', body: { quantity: 3 } });
  assert.equal(tokens, 2);
  fresh.resolve(response({ headerName: 'X-CSRF-TOKEN', token: 'new' }));
  await Promise.all([second, third]);
  assert.deepEqual(writes, ['new', 'new']);
});

test('delayed previous-account 401 does not expire the new account', async () => {
  resetCsrf();
  const old = deferred();
  let expired = 0;
  onUnauthorized(() => expired++);
  globalThis.fetch = () => old.promise;
  const pending = api('/orders');
  const rejected = assert.rejects(pending, { code: 'IDENTITY_CHANGED' });
  resetCsrf();
  old.resolve(response(null, 401, 'A0004'));
  await rejected;
  assert.equal(expired, 0);
  globalThis.fetch = async () => response(null, 401, 'A0004');
  await assert.rejects(api('/orders'), { status: 401 });
  assert.equal(expired, 1);
});

test('403 from an old identity cannot retry a write under the new identity', async () => {
  resetCsrf();
  const old = deferred();
  let writes = 0;
  globalThis.fetch = (url) =>
    url.endsWith('/auth/csrf')
      ? Promise.resolve(response({ headerName: 'X-CSRF-TOKEN', token: 'one' }))
      : (writes++, old.promise);
  const pending = api('/orders', { method: 'POST', body: { merchantId: 'one' } });
  const rejected = assert.rejects(pending, { code: 'IDENTITY_CHANGED' });
  await new Promise((r) => setTimeout(r, 0));
  resetCsrf();
  old.resolve(response(null, 403, 'A0005'));
  await rejected;
  assert.equal(writes, 1);
});
test('waiting for CSRF cannot change the captured write body', async () => {
  resetCsrf();
  const token = deferred();
  let received;
  globalThis.fetch = (url, options) =>
    url.endsWith('/auth/csrf')
      ? token.promise
      : ((received = options.body), Promise.resolve(response(null)));
  const body = { skuId: 'first', quantity: 1 };
  const pending = api('/cart', { method: 'PUT', body });
  body.skuId = 'second';
  body.quantity = 99;
  token.resolve(response({ headerName: 'X-CSRF-TOKEN', token: 'test' }));
  await pending;
  assert.deepEqual(JSON.parse(received), { skuId: 'first', quantity: 1 });
});

test('cross-tab account switch blocks initial mutation before CSRF fetch and blocks silent retry', async () => {
  resetCsrf();
  let mismatchUser = null;
  let writes = 0;
  let liveActor = 'user-b';
  setIdentityGuard({
    currentActor: () => 'user-a',
    onMismatch: (user) => {
      mismatchUser = user;
    },
  });
  try {
    globalThis.fetch = async (url) => {
      if (url.endsWith('/auth/csrf')) return response({ headerName: 'X-CSRF-TOKEN', token: 't1' });
      if (url.endsWith('/auth/me')) return response({ userId: liveActor, username: liveActor });
      writes += 1;
      return response(null, 403, 'A0005');
    };
    // Case 1: cold CSRF cache — actor switch must be rejected before the first mutation leaves the tab.
    await assert.rejects(api('/orders', { method: 'POST', body: { merchantId: 'm1' } }), {
      code: 'IDENTITY_CHANGED',
    });
    assert.equal(writes, 0);
    assert.equal(mismatchUser?.userId, 'user-b');

    // Case 2: warm CSRF cache — account switches after CSRF is cached, server rejects with A0005, retry must not execute under user-b.
    resetCsrf();
    mismatchUser = null;
    liveActor = 'user-a';
    let step = 0;
    globalThis.fetch = async (url) => {
      if (url.endsWith('/auth/csrf')) return response({ headerName: 'X-CSRF-TOKEN', token: 't1' });
      if (url.endsWith('/auth/me')) return response({ userId: liveActor, username: liveActor });
      writes += 1;
      step += 1;
      if (step === 1) {
        liveActor = 'user-b';
        return response({ ok: true });
      }
      return response(null, 403, 'A0005');
    };
    await api('/cart/items', { method: 'POST', body: { skuId: 's1', quantity: 1 } });
    await assert.rejects(api('/orders', { method: 'POST', body: { merchantId: 'm1' } }), {
      code: 'IDENTITY_CHANGED',
    });
    assert.equal(writes, 2);
    assert.equal(mismatchUser?.userId, 'user-b');
  } finally {
    setIdentityGuard();
  }
});

test('idempotency falls back cleanly when crypto.randomUUID is unavailable', () => {
  const original = crypto.randomUUID;
  Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
  try {
    const key = idempotency();
    assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  } finally {
    Object.defineProperty(crypto, 'randomUUID', { value: original, configurable: true });
  }
});

test('stream distinguishes 403 A0003 vs A0006 and surfaces HTTP 200 JSON rejections', async () => {
  resetCsrf();
  let unauthorizedCalls = 0;
  onUnauthorized(() => {
    unauthorizedCalls += 1;
  });
  try {
    globalThis.fetch = async (url) => {
      if (url.endsWith('/auth/csrf')) return response({ headerName: 'X-CSRF-TOKEN', token: 't1' });
      return new Response(JSON.stringify({ code: 'A0006', info: '无权限调用' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    await assert.rejects(stream('/ai/chat/stream', { body: { question: 'hi' } }), {
      code: 'A0006',
      message: '无权限调用',
      status: 403,
    });
    assert.equal(unauthorizedCalls, 0);

    globalThis.fetch = async (url) => {
      if (url.endsWith('/auth/csrf')) return response({ headerName: 'X-CSRF-TOKEN', token: 't1' });
      return new Response(JSON.stringify({ code: 'A0003', info: '账号已停用' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    await assert.rejects(stream('/ai/chat/stream', { body: { question: 'hi' } }), {
      code: 'A0003',
      message: '账号已停用',
      status: 403,
    });
    assert.equal(unauthorizedCalls, 1);

    globalThis.fetch = async (url) => {
      if (url.endsWith('/auth/csrf')) return response({ headerName: 'X-CSRF-TOKEN', token: 't1' });
      return new Response(JSON.stringify({ code: '0002', info: '问题不能为空' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    await assert.rejects(stream('/ai/chat/stream', { body: { question: '' } }), {
      code: '0002',
      message: '问题不能为空',
    });
  } finally {
    onUnauthorized(() => {});
  }
});

test('hasValidCsrf requires strict csrfActor match so anonymous CSRF is not reused after another tab logs in', async () => {
  resetCsrf();
  let currentActor = '';
  let liveActor = 'user-a';
  let csrfFetchCount = 0;
  let meFetchCount = 0;
  const usedWriteTokens = [];
  let mismatchUser = null;

  setIdentityGuard({
    currentActor: () => currentActor,
    onMismatch: (user) => {
      mismatchUser = user;
    },
  });

  try {
    globalThis.fetch = async (url, options) => {
      if (url.endsWith('/auth/csrf')) {
        csrfFetchCount += 1;
        const token = csrfFetchCount === 1 ? 'anon-token' : `auth-token-${csrfFetchCount}`;
        return response({ headerName: 'X-CSRF-TOKEN', token });
      }
      if (url.endsWith('/auth/me')) {
        meFetchCount += 1;
        return response({ userId: liveActor, username: liveActor });
      }
      usedWriteTokens.push({ url, token: options.headers['X-CSRF-TOKEN'] });
      return response({ ok: true });
    };

    // 1. Anonymous prefetch caches anon-token with csrfActor === ''
    warmCsrf();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(csrfFetchCount, 1);

    // 2. Anonymous login still cleanly reuses anonymous CSRF token ('' === '')
    await api('/auth/login', { method: 'POST', body: { username: 'u', password: 'p' } });
    assert.equal(csrfFetchCount, 1);
    assert.equal(usedWriteTokens[0].token, 'anon-token');

    // 3. Another tab logs in (actor transitions '' -> 'user-a' without resetCsrf):
    //    must NOT reuse anon-token; must verify /auth/me and fetch a fresh CSRF token bound to user-a
    currentActor = 'user-a';
    await api('/orders', { method: 'POST', body: { merchantId: 'm1' } });
    assert.equal(meFetchCount, 1);
    assert.equal(csrfFetchCount, 2);
    assert.equal(usedWriteTokens[1].token, 'auth-token-2');

    // 4. Subsequent write under the same user-a reuses auth-token-2 cleanly
    await api('/cart', { method: 'PUT', body: { skuId: 's1', quantity: 2 } });
    assert.equal(csrfFetchCount, 2);
    assert.equal(usedWriteTokens[2].token, 'auth-token-2');

    // 5. If anon CSRF is cached and another tab actually holds user-b while this tab thinks user-a,
    //    mismatch is detected before any write leaves
    resetCsrf();
    currentActor = '';
    csrfFetchCount = 0;
    meFetchCount = 0;
    usedWriteTokens.length = 0;
    liveActor = 'user-b';
    warmCsrf();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(csrfFetchCount, 1);
    currentActor = 'user-a';
    await assert.rejects(api('/orders', { method: 'POST', body: { merchantId: 'm1' } }), {
      code: 'IDENTITY_CHANGED',
    });
    assert.equal(usedWriteTokens.length, 0);
    assert.equal(mismatchUser?.userId, 'user-b');
  } finally {
    setIdentityGuard();
  }
});
