import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const raw = readFileSync(fileURLToPath(url), 'utf8');
      const transpiled = ts.transpileModule(raw, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
        fileName: fileURLToPath(url),
      });
      return {
        format: 'module',
        shortCircuit: true,
        source: transpiled.outputText,
      };
    }
    return nextLoad(url, context);
  },
});

const { computeBackoffDelay, createRealtimeClient, createSseFrameParser } =
  await import('../src/services/realtime-client.ts');

const encoder = new TextEncoder();

function createFakeTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    pending,
    scheduleTimer(cb, delayMs) {
      const id = nextId++;
      pending.set(id, { id, cb, delayMs });
      return id;
    },
    cancelTimer(id) {
      pending.delete(id);
    },
    flushNext() {
      const first = pending.values().next().value;
      if (!first) return null;
      pending.delete(first.id);
      first.cb();
      return first.delayMs;
    },
  };
}

function sseResponse(chunks, status = 200) {
  let idx = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (idx < chunks.length) {
        const part = chunks[idx++];
        if (part instanceof Error) {
          controller.error(part);
          return;
        }
        controller.enqueue(typeof part === 'string' ? encoder.encode(part) : part);
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

test('computeBackoffDelay follows 1s -> 2s -> 4s -> 8s -> 16s -> max 30s with bounded jitter', () => {
  const zeroJitter = [0, 1, 2, 3, 4, 5, 6].map((attempt) =>
    computeBackoffDelay(attempt, { jitterRatio: 0 }),
  );
  assert.deepEqual(zeroJitter, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);

  const halfJitter = computeBackoffDelay(2, { jitterRatio: 0.2, random: () => 0.5 });
  assert.equal(halfJitter, 4400);

  const cappedWithJitter = computeBackoffDelay(5, { jitterRatio: 0.2, random: () => 1 });
  assert.equal(cappedWithJitter, 30000);
});

test('parses multi-line SSE frames, comments, ids, and CRLF split across chunk boundaries', () => {
  const parser = createSseFrameParser();

  const firstBatch = parser.push(
    ': keep-alive\r\nid: evt-001\r\nevent: ORDER_READY\r\ndata: {"orderId":"ord-1",\r',
  );
  assert.equal(firstBatch.length, 0);

  const secondBatch = parser.push('\ndata: "pickupCode":"A-108"}\r\n\r\n');
  assert.equal(secondBatch.length, 1);
  assert.equal(secondBatch[0].id, 'evt-001');
  assert.equal(secondBatch[0].event, 'ORDER_READY');
  assert.equal(secondBatch[0].data, '{"orderId":"ord-1",\n"pickupCode":"A-108"}');
  assert.deepEqual(secondBatch[0].payload, { orderId: 'ord-1', pickupCode: 'A-108' });
  assert.equal(parser.getLastEventId(), 'evt-001');

  // NUL 字符 id 按规范忽略，保留上一个合法 Last-Event-ID；非 JSON 文本原样保留
  const thirdBatch = parser.push('id: bad\0id\ndata: line-one\ndata: line-two\n\n', true);
  assert.equal(thirdBatch.length, 1);
  assert.equal(thirdBatch[0].id, 'evt-001');
  assert.equal(thirdBatch[0].event, 'message');
  assert.equal(thirdBatch[0].payload, 'line-one\nline-two');

  // 跨分片 \r 与 \n 之间夹杂空字符串块（例如 UTF-8 多字节流解码中间态）不得误判为空行
  const splitParser = createSseFrameParser();
  assert.equal(splitParser.push('event: ORDER_PAID\rdata: part1\r').length, 0);
  assert.equal(splitParser.push('').length, 0);
  const splitFrames = splitParser.push('\ndata: part2\r\n\r\n');
  assert.equal(splitFrames.length, 1);
  assert.equal(splitFrames[0].event, 'ORDER_PAID');
  assert.equal(splitFrames[0].payload, 'part1\npart2');
});

test('forwards Last-Event-ID header on reconnect and resets backoff after successful stream', async () => {
  const timers = createFakeTimers();
  const requests = [];
  const received = [];
  const statuses = [];
  let callCount = 0;

  const client = createRealtimeClient({
    url: '/api/v1/events/stream',
    merchantId: 'm-campus-1',
    jitterRatio: 0,
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    onEvent: (frame) => received.push(frame),
    onStatusChange: (next) => statuses.push(next),
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), headers: { ...(init?.headers || {}) } });
      callCount += 1;
      if (callCount === 1) {
        return sseResponse([
          'id: ev-41\nevent: ORDER_PAID\ndata: {"orderId":"o-41"}\n\n',
          'id: ev-42\nevent: ORDER_READY\ndata: {"orderId":"o-42",\ndata: "pickupCode":"B-09"}\n\n',
        ]);
      }
      if (callCount === 2) {
        return new Response('gateway unavailable', { status: 503 });
      }
      if (callCount === 3) {
        return new Response('still restarting', { status: 502 });
      }
      return sseResponse(['id: ev-43\nevent: ORDER_COMPLETED\ndata: {"orderId":"o-43"}\n\n']);
    },
  });

  client.connect();
  await flushMicrotasks(12);

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/v1/events/stream?merchantId=m-campus-1');
  assert.equal('Last-Event-ID' in requests[0].headers, false);
  assert.equal(received.length, 2);
  assert.deepEqual(received[1].payload, { orderId: 'o-42', pickupCode: 'B-09' });
  assert.equal(client.getLastEventId(), 'ev-42');
  assert.equal(client.status.value, 'reconnecting');

  // 第一次正常读完断流：由于连接成功重置了 attempt，重连延迟为 1000ms
  assert.equal(timers.flushNext(), 1000);
  await flushMicrotasks(12);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].headers['Last-Event-ID'], 'ev-42');

  // 连续两次 5xx 失败：退避递增 2000ms -> 4000ms
  assert.equal(timers.flushNext(), 2000);
  await flushMicrotasks(12);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].headers['Last-Event-ID'], 'ev-42');

  assert.equal(timers.flushNext(), 4000);
  await flushMicrotasks(12);
  assert.equal(requests.length, 4);
  assert.equal(requests[3].headers['Last-Event-ID'], 'ev-42');
  assert.equal(client.getLastEventId(), 'ev-43');
  assert.equal(received.length, 3);

  // 第 4 次连接成功后再断开，退避再次回到 1000ms
  assert.equal(timers.flushNext(), 1000);
  client.disconnect();
  assert.equal(client.status.value, 'disconnected');
  assert.ok(statuses.includes('connecting'));
  assert.ok(statuses.includes('connected'));
  assert.ok(statuses.includes('reconnecting'));
});

test('stops permanently on 401 and 403 without scheduling any reconnect', async () => {
  for (const code of [401, 403]) {
    const timers = createFakeTimers();
    let fetchCalls = 0;
    const authErrors = [];

    const client = createRealtimeClient({
      scheduleTimer: timers.scheduleTimer,
      cancelTimer: timers.cancelTimer,
      onAuthError: (status) => authErrors.push(status),
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ code: 'A0004', info: '未授权' }), {
          status: code,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    client.connect();
    await flushMicrotasks(10);

    assert.equal(fetchCalls, 1);
    assert.equal(client.status.value, 'disconnected');
    assert.equal(client.isStoppedForAuth(), true);
    assert.deepEqual(authErrors, [code]);
    assert.equal(timers.pending.size, 0);
  }
});

test('aborts in-flight stream cleanly on disconnect and purges Last-Event-ID on identity reset', async () => {
  const timers = createFakeTimers();
  let capturedSignal = null;
  let streamPullResolve = null;
  const seenHeaders = [];

  const client = createRealtimeClient({
    jitterRatio: 0,
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    fetchImpl: async (_url, init) => {
      capturedSignal = init?.signal || null;
      seenHeaders.push({ ...(init?.headers || {}) });
      let sentFirst = false;
      const body = new ReadableStream({
        pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            controller.enqueue(encoder.encode('id: user-a-99\ndata: {"ok":true}\n\n'));
            return;
          }
          return new Promise((resolve) => {
            streamPullResolve = resolve;
          });
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });

  client.connect();
  await flushMicrotasks(10);
  assert.equal(client.status.value, 'connected');
  assert.equal(client.getLastEventId(), 'user-a-99');
  assert.equal(capturedSignal?.aborted, false);

  // 普通页面卸载 disconnect()：中止流并取消重连，但可保留同会话游标
  client.disconnect();
  assert.equal(capturedSignal?.aborted, true);
  assert.equal(client.status.value, 'disconnected');
  assert.equal(timers.pending.size, 0);
  assert.equal(client.getLastEventId(), 'user-a-99');
  streamPullResolve?.();

  // 账号登出或切换身份 resetIdentity()：彻底清空 Last-Event-ID，防止跨账号泄露事件游标
  client.resetIdentity();
  assert.equal(client.getLastEventId(), '');

  client.connect();
  await flushMicrotasks(10);
  assert.equal(seenHeaders.length, 2);
  assert.equal('Last-Event-ID' in seenHeaders[1], false);
  client.disconnect({ clearLastEventId: true });
  streamPullResolve?.();
});

test('falls back cleanly without retry loops when endpoint returns 404 or non-SSE JSON stub', async () => {
  const timers = createFakeTimers();
  let calls = 0;

  const missingClient = createRealtimeClient({
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({ code: 'G0001', info: '接口替身未定义' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  missingClient.connect();
  await flushMicrotasks(10);
  assert.equal(calls, 1);
  assert.equal(missingClient.status.value, 'disconnected');
  assert.equal(missingClient.isStoppedForAuth(), false);
  assert.equal(timers.pending.size, 0);

  let htmlCalls = 0;
  const htmlClient = createRealtimeClient({
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    fetchImpl: async () => {
      htmlCalls += 1;
      return new Response('<!doctype html><html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    },
  });
  htmlClient.connect();
  await flushMicrotasks(10);
  assert.equal(htmlCalls, 1);
  assert.equal(htmlClient.status.value, 'disconnected');
  assert.equal(timers.pending.size, 0);
});

test('stops permanently on business envelope A0006/A0003/A0004 until resetIdentity', async () => {
  for (const [bizCode, expectedStatus] of [
    ['A0006', 403],
    ['A0003', 403],
    ['A0004', 401],
  ]) {
    const timers = createFakeTimers();
    let calls = 0;
    const authErrors = [];
    let statusDuringCallback = '';

    const client = createRealtimeClient({
      scheduleTimer: timers.scheduleTimer,
      cancelTimer: timers.cancelTimer,
      onAuthError: (status) => {
        statusDuringCallback = client.getStatus();
        authErrors.push(status);
      },
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({ code: bizCode, info: '权限或认证失败', data: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    client.connect();
    await flushMicrotasks(10);
    assert.equal(calls, 1);
    assert.equal(client.getStatus(), 'disconnected');
    assert.equal(statusDuringCallback, 'disconnected');
    assert.equal(client.isStoppedForAuth(), true);
    assert.deepEqual(authErrors, [expectedStatus]);
    assert.equal(timers.pending.size, 0);

    // 同一身份下重复 connect() 不得绕过永久熔断
    client.connect();
    await flushMicrotasks(6);
    assert.equal(calls, 1);

    // resetIdentity() 后允许新身份重新建立连接
    client.resetIdentity();
    assert.equal(client.isStoppedForAuth(), false);
    client.connect();
    await flushMicrotasks(10);
    assert.equal(calls, 2);
  }
});

test('realtime-client honors Retry-After on pre-stream 429/503 and stops permanently on in-stream error A0004/A0003/A0006', async () => {
  const timers = createFakeTimers();
  let calls = 0;
  const client = createRealtimeClient({
    jitterRatio: 0,
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ code: 'A0007', info: '请求过于频繁' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '5' },
        });
      }
      return new Response(JSON.stringify({ code: '0003', info: '服务暂不可用' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '7' },
      });
    },
  });

  client.connect();
  await flushMicrotasks(10);
  assert.equal(client.getStatus(), 'reconnecting');
  assert.equal(timers.flushNext(), 5000);
  await flushMicrotasks(10);
  assert.equal(timers.flushNext(), 7000);
  client.disconnect();

  for (const [errCode, expectedStatus] of [
    ['A0004', 401],
    ['A0003', 403],
    ['A0006', 403],
  ]) {
    const errTimers = createFakeTimers();
    const authErrors = [];
    const seenEvents = [];
    const errClient = createRealtimeClient({
      scheduleTimer: errTimers.scheduleTimer,
      cancelTimer: errTimers.cancelTimer,
      onEvent: (frame) => seenEvents.push(frame),
      onAuthError: (status) => authErrors.push(status),
      fetchImpl: async () =>
        sseResponse([
          `event: error\ndata: ${JSON.stringify({ code: errCode, info: '鉴权终止', traceId: 't-1' })}\n\n`,
        ]),
    });

    errClient.connect();
    await flushMicrotasks(12);
    assert.equal(seenEvents.length, 1);
    assert.equal(seenEvents[0].event, 'error');
    assert.equal(errClient.getStatus(), 'disconnected');
    assert.equal(errClient.isStoppedForAuth(), true);
    assert.deepEqual(authErrors, [expectedStatus]);
    assert.equal(errTimers.pending.size, 0);
  }
});
