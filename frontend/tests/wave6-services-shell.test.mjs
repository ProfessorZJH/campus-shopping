import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

function extractVueModuleScript(sfcSource) {
  const regex = /<script(?![^>]*\bsetup\b)[^>]*>([\s\S]*?)<\/script>/i;
  const match = regex.exec(sfcSource);
  return match ? match[1] : '';
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      for (const ext of ['.ts', '.js', '.vue']) {
        const candidateUrl = new URL(specifier + ext, context.parentURL);
        if (candidateUrl.protocol === 'file:' && existsSync(fileURLToPath(candidateUrl))) {
          return { url: candidateUrl.href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const filePath = fileURLToPath(url);
      const raw = readFileSync(filePath, 'utf8');
      const transpiled = ts.transpileModule(raw, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
        fileName: filePath,
      });
      return {
        format: 'module',
        shortCircuit: true,
        source: transpiled.outputText,
      };
    }
    if (url.endsWith('.vue')) {
      const filePath = fileURLToPath(url);
      const raw = readFileSync(filePath, 'utf8');
      const scriptSource = extractVueModuleScript(raw);
      const transpiled = ts.transpileModule(scriptSource, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
        fileName: filePath + '.ts',
      });
      const hasDefault = /\bexport\s+default\b/.test(transpiled.outputText);
      return {
        format: 'module',
        shortCircuit: true,
        source: hasDefault
          ? transpiled.outputText
          : `${transpiled.outputText}\nexport default {};\n`,
      };
    }
    return nextLoad(url, context);
  },
});

let watchers = [];
let mountedHooks = [];
let unmountedHooks = [];

function createEventHub(extra = {}) {
  const listeners = new Map();
  return Object.assign(extra, {
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, payload = {}) {
      for (const fn of [...(listeners.get(type) || [])]) {
        fn({ type, ...payload });
      }
    },
  });
}

const docHub = createEventHub({
  activeElement: null,
  body: { tagName: 'BODY' },
  createElement: () => ({ style: {}, setAttribute() {} }),
  documentElement: { dataset: {}, setAttribute() {}, removeAttribute() {} },
});
docHub.activeElement = docHub.body;

const winHub = createEventHub({
  __CAMPUS_TEST_DEMO__: false,
  innerWidth: 1280,
  scrollTo() {},
});

globalThis.window = winHub;
globalThis.document = docHub;
globalThis.location = { protocol: 'http:', search: '', hash: '' };
globalThis.Vue = {
  reactive: (value) => value,
  readonly: (value) => value,
  ref: (value) => ({ value }),
  computed: (fn) => ({
    get value() {
      return fn();
    },
  }),
  provide: () => {},
  nextTick: async () => {},
  watch: (source, cb, options = {}) => {
    const read = () =>
      Array.isArray(source)
        ? source.map((fn) => fn())
        : typeof source === 'function'
          ? source()
          : source.value;
    const entry = { read, cb, prev: read() };
    watchers.push(entry);
    if (options.immediate) {
      cb(entry.prev, undefined);
    }
  },
  onMounted: (fn) => mountedHooks.push(fn),
  onUnmounted: (fn) => unmountedHooks.push(fn),
  onBeforeUnmount: (fn) => unmountedHooks.push(fn),
};

function flushVueWatchers() {
  for (const entry of [...watchers]) {
    const next = entry.read();
    const changed = Array.isArray(next)
      ? next.some((v, idx) => v !== entry.prev?.[idx])
      : next !== entry.prev;
    if (changed) {
      const prev = entry.prev;
      entry.prev = Array.isArray(next) ? [...next] : next;
      entry.cb(next, prev);
    }
  }
}

const { createRealtimeClient, createSseFrameParser } =
  await import('../src/services/realtime-client.ts');
const { abortableWait, createGuideConversationTransport, normalizeProposalPreview } =
  await import('../src/services/guide-conversation.js');
const { api, onUnauthorized, resetCsrf, setIdentityGuard } = await import('../src/services/api.js');
const { loadMerchant, loadSession, notify, replaceSession, store } =
  await import('../src/services/store.js');
const { upsertPickupSnapshot, listPickupSnapshots } =
  await import('../src/services/offline-pickup-cache.ts');
const { default: Guide, resolveComposerKeyAction } = await import('../src/pages/Guide.js');
const {
  default: ConsumerShell,
  consumerNavAriaCurrent,
  isConsumerNavActive,
} = await import('../src/components/ConsumerShell.js');
const {
  default: BackofficeShell,
  backofficeNavAriaCurrent,
  isBackofficeNavActive,
} = await import('../src/components/BackofficeShell.js');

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

async function flushMicrotasks(turns = 10) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function jsonResponse(data, status = 200, code = '0000', info = '成功') {
  return new Response(JSON.stringify({ code, info, data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return [...map.keys()][i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

test('realtime-client immediately aborts active stream, discards buffered frames, and resets lastEventId on userId switch or logout', async () => {
  const timers = createFakeTimers();
  let activeUser = 'user-a';
  const delivered = [];
  const seenHeaders = [];
  const signals = [];
  let releasePendingPull = null;

  const client = createRealtimeClient({
    userId: () => activeUser,
    jitterRatio: 0,
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    onEvent: (frame) => {
      delivered.push({ user: activeUser, id: frame.id, payload: frame.payload });
      if (frame.id === 'acct-a-1') {
        // 账号在同批缓冲区首帧回调内切换到 user-b：同批剩余帧绝不能投递给 user-b
        activeUser = 'user-b';
      }
    },
    fetchImpl: async (_url, init) => {
      signals.push(init?.signal);
      seenHeaders.push({ ...(init?.headers || {}) });
      let firstPull = true;
      const stream = new ReadableStream({
        pull(ctrl) {
          if (firstPull) {
            firstPull = false;
            if (seenHeaders.length === 1) {
              ctrl.enqueue(
                encoder.encode(
                  'id: acct-a-1\nevent: ORDER_PAID\ndata: {"owner":"a","seq":1}\n\n' +
                    'id: acct-a-2\nevent: ORDER_READY\ndata: {"owner":"a","seq":2}\n\n',
                ),
              );
            } else {
              ctrl.enqueue(
                encoder.encode('id: acct-b-1\nevent: ORDER_PAID\ndata: {"owner":"b","seq":1}\n\n'),
              );
            }
            return;
          }
          return new Promise((resolve) => {
            releasePendingPull = resolve;
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });

  client.connect();
  await flushMicrotasks(12);

  // 首帧触发身份切换后：流立即中止、第二帧被丢弃、Last-Event-ID 被归零、无遗留重连定时器
  assert.equal(signals[0]?.aborted, true);
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0], {
    user: 'user-a',
    id: 'acct-a-1',
    payload: { owner: 'a', seq: 1 },
  });
  assert.equal(client.getLastEventId(), '');
  assert.equal(client.getStatus(), 'disconnected');
  assert.equal(timers.pending.size, 0);
  releasePendingPull?.();

  // user-b 重新连接时绝不携带 user-a 的 Last-Event-ID
  client.connect();
  await flushMicrotasks(12);
  assert.equal(seenHeaders.length, 2);
  assert.equal('Last-Event-ID' in seenHeaders[1], false);
  assert.equal(client.getLastEventId(), 'acct-b-1');
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].user, 'user-b');

  // 登出（userId 置空）并调用 connect()：立即清零游标且拒绝建立匿名连接
  activeUser = '';
  client.connect();
  await flushMicrotasks(8);
  assert.equal(signals[1]?.aborted, true);
  assert.equal(client.getLastEventId(), '');
  assert.equal(client.getStatus(), 'disconnected');
  assert.equal(seenHeaders.length, 2);
  releasePendingPull?.();
});

test('realtime-client enforces maxReconnectAttempts and cleanly resets backoff on online and visibilitychange', async () => {
  const timers = createFakeTimers();
  const onlineTarget = createEventHub();
  const visibilityTarget = createEventHub({ visibilityState: 'hidden' });
  let attemptsMade = 0;
  let serverHealthy = false;

  const client = createRealtimeClient({
    maxReconnectAttempts: 3,
    baseDelayMs: 1000,
    maxDelayMs: 30000,
    jitterRatio: 0,
    onlineTarget,
    visibilityTarget,
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    fetchImpl: async () => {
      attemptsMade += 1;
      if (!serverHealthy) {
        return new Response('bad gateway', { status: 502 });
      }
      return new Response(
        new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(encoder.encode('id: ok-1\ndata: {"healthy":true}\n\n'));
            ctrl.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    },
  });

  client.connect();
  await flushMicrotasks(10);
  assert.equal(attemptsMade, 1);
  assert.equal(client.getStatus(), 'reconnecting');

  // 连续 3 次退避重连：1000ms -> 2000ms -> 4000ms，达到上限后停止无限重连
  assert.equal(timers.flushNext(), 1000);
  await flushMicrotasks(10);
  assert.equal(timers.flushNext(), 2000);
  await flushMicrotasks(10);
  assert.equal(timers.flushNext(), 4000);
  await flushMicrotasks(10);

  assert.equal(attemptsMade, 4);
  assert.equal(timers.pending.size, 0);
  assert.equal(client.getStatus(), 'disconnected');

  // 浏览器触发 online：重置退避计数并立即发起重连（仍失败则从 1000ms 重新计算）
  onlineTarget.dispatch('online');
  await flushMicrotasks(10);
  assert.equal(attemptsMade, 5);
  assert.equal(client.getStatus(), 'reconnecting');
  assert.equal(timers.flushNext(), 1000);
  await flushMicrotasks(10);
  assert.equal(attemptsMade, 6);
  // 下一次本应等待 2000ms
  assert.equal([...timers.pending.values()][0]?.delayMs, 2000);

  // 页面仍处于 hidden 时 visibilitychange 不抢跑；恢复 visible 时立即取消长退避并重连成功
  visibilityTarget.visibilityState = 'hidden';
  visibilityTarget.dispatch('visibilitychange');
  await flushMicrotasks(6);
  assert.equal(attemptsMade, 6);

  serverHealthy = true;
  visibilityTarget.visibilityState = 'visible';
  visibilityTarget.dispatch('visibilitychange');
  await flushMicrotasks(12);
  assert.equal(attemptsMade, 7);
  assert.equal(client.getLastEventId(), 'ok-1');

  // 显式 disconnect 后移除生命周期监听，后续 online 不再唤醒已关闭客户端
  client.disconnect({ clearLastEventId: true });
  assert.equal(onlineTarget.listeners.get('online')?.size ?? 0, 0);
  assert.equal(visibilityTarget.listeners.get('visibilitychange')?.size ?? 0, 0);
  onlineTarget.dispatch('online');
  await flushMicrotasks(6);
  assert.equal(attemptsMade, 7);
});

test('realtime-client survives oversized SSE frames, malformed JSON payloads, and subscriber exceptions', async () => {
  const parser = createSseFrameParser();
  const hugeLine = 'data: ' + 'x'.repeat(70_000) + '\n\n';
  const validAfterHuge = 'id: safe-1\nevent: ORDER_PAID\ndata: {"orderId":"o-1"}\n\n';
  const parsed = parser.push(hugeLine + validAfterHuge);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 'safe-1');
  assert.deepEqual(parsed[0].payload, { orderId: 'o-1' });

  // 多行累计超过 512KB 的事件同样安全丢弃，不影响后续正常帧
  const chunkLine = 'data: ' + 'y'.repeat(60_000) + '\n';
  const oversizedMultiLine = chunkLine.repeat(10) + '\nid: safe-2\ndata: {"ok":2}\n\n';
  const parsedMulti = parser.push(oversizedMultiLine);
  assert.equal(parsedMulti.length, 1);
  assert.equal(parsedMulti[0].id, 'safe-2');
  assert.deepEqual(parsedMulti[0].payload, { ok: 2 });

  const timers = createFakeTimers();
  const goodEvents = [];
  const client = createRealtimeClient({
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    onEvent: (frame) => {
      if (typeof frame.payload !== 'object' || frame.payload === null) {
        throw new Error('subscriber crashed on malformed non-JSON payload');
      }
      goodEvents.push(frame);
    },
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(
              encoder.encode(
                'id: bad-json\nevent: ORDER_PAID\ndata: {broken-json\n\n' +
                  'event: HUGE\ndata: ' +
                  'z'.repeat(80_000) +
                  '\n\n' +
                  'id: good-json\nevent: ORDER_PAID\ndata: {"orderId":"ord-99","pickupCode":"K-09"}\n\n',
              ),
            );
            ctrl.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
  });

  client.connect();
  await flushMicrotasks(12);
  assert.equal(goodEvents.length, 1);
  assert.equal(goodEvents[0].id, 'good-json');
  assert.deepEqual(goodEvents[0].payload, { orderId: 'ord-99', pickupCode: 'K-09' });
  client.disconnect({ clearLastEventId: true });
});

test('guide-conversation cancels active streams and recovery polling timers on conversation/identity switch and recovers from malformed SSE', async () => {
  // 1. abortableWait 在 AbortSignal 触发时立即清理定时器并退出
  const abortCtrl = new AbortController();
  const waitPromise = abortableWait(60_000, abortCtrl.signal);
  abortCtrl.abort();
  assert.equal(await waitPromise, false);

  // 2. streamTurn 在会话切换（isCurrent 变 false）时立即 abort 底层流，丢弃残余 delta/proposal 且不伪造 NETWORK 错误
  let currentConv = 'conv-a';
  let capturedStreamSignal = null;
  const seenDeltas = [];
  const seenPreviews = [];
  let completedCalled = 0;

  const switchTransport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      capturedStreamSignal = options.signal;
      await options.onEvent('started', { conversationId: 'conv-a' });
      await options.onEvent('delta', { conversationId: 'conv-a', data: { text: '前半句' } });
      currentConv = 'conv-b';
      await options.onEvent('delta', { conversationId: 'conv-a', data: { text: '串台后半句' } });
      await options.onEvent('proposal_preview', {
        conversationId: 'conv-a',
        data: { proposalId: 'stale-prop', items: [{ skuId: 's1' }] },
      });
      await options.onEvent('completed', {
        conversationId: 'conv-a',
        data: { answer: '旧会话完整回答' },
      });
    },
  });

  const switchedResult = await switchTransport.streamTurn({
    question: '切换测试',
    isCurrent: () => currentConv === 'conv-a',
    onDelta: (_chunk, acc) => seenDeltas.push(acc),
    onProposalPreview: (p) => seenPreviews.push(p),
    onCompleted: () => {
      completedCalled += 1;
    },
  });
  assert.equal(capturedStreamSignal?.aborted, true);
  assert.deepEqual(seenDeltas, ['前半句']);
  assert.equal(seenPreviews.length, 0);
  assert.equal(completedCalled, 0);
  assert.deepEqual(switchedResult, {
    conversationId: 'conv-a',
    completed: false,
    cancelled: false,
  });

  // 3. recoverAfterDisconnect 在轮询期间收到 signal.abort() 时立即终止轮询且不再发起后续 /turn/status
  const recoveryCtrl = new AbortController();
  let statusPolls = 0;
  const pollTransport = createGuideConversationTransport({
    request: async (path) => {
      if (path.endsWith('/turn/status')) {
        statusPolls += 1;
        return { status: 'RUNNING' };
      }
      return [];
    },
    sleep: async (_ms, sig) => {
      recoveryCtrl.abort();
      return abortableWait(500, sig);
    },
  });
  const cancelledRecovery = await pollTransport.recoverAfterDisconnect({
    id: 'conv-poll',
    signal: recoveryCtrl.signal,
    expectedQuestion: '轮询取消',
  });
  assert.equal(cancelledRecovery, true);
  assert.equal(statusPolls, 1);

  // 4. 畸形 SSE 帧负载容错与流中断（RESPONSE）自动快照恢复
  const previewNormalized = normalizeProposalPreview({
    data: {
      proposalId: 'p-clean',
      items: [null, 'bad', ['arr'], { skuId: 'sku-ok', priceCent: 600 }],
      citations: [null, 42, { documentId: 'd1', title: '规则' }],
    },
  });
  assert.equal(previewNormalized.items.length, 1);
  assert.equal(previewNormalized.items[0].skuId, 'sku-ok');
  assert.equal(previewNormalized.citations.length, 1);

  const progressSeen = [];
  const malformedRecoveryTransport = createGuideConversationTransport({
    streamRequest: async (_path, options) => {
      await options.onEvent('started', { conversationId: 'conv-malformed' });
      await options.onEvent('progress', { data: { bytes: 'not-a-number' } });
      await options.onEvent('stage', null);
      throw Object.assign(new Error('服务器响应格式异常'), { code: 'RESPONSE', status: 200 });
    },
    request: async (path) => {
      if (path.endsWith('/turn/status')) return { status: 'IDLE' };
      if (path.endsWith('/messages')) {
        return [
          null,
          { role: 'user', content: '断流恢复问题' },
          { role: 'assistant', content: '服务端已完成并恢复的回答' },
        ];
      }
      return [null, { id: 'prop-rec', status: 'PENDING', items: [{ skuId: 'sku-1' }] }];
    },
    sleep: async () => {},
  });

  const recoveredTurn = await malformedRecoveryTransport.streamTurn({
    question: '断流恢复问题',
    recoverOnStreamError: true,
    onProgress: (b) => progressSeen.push(b),
  });
  assert.deepEqual(progressSeen, [0]);
  assert.equal(recoveredTurn.completed, true);
  assert.equal(recoveredTurn.recoveredSnapshot?.id, 'conv-malformed');
  assert.equal(recoveredTurn.recoveredSnapshot?.proposal?.id, 'prop-rec');
});

test('Guide page aborts stream on identityVersion/unmount switch, exposes focusable error retry, and preserves composer keyboard contract', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    watchers = [];
    mountedHooks = [];
    unmountedHooks = [];
  });

  assert.equal(
    resolveComposerKeyAction({ key: 'Enter', shiftKey: false }, { text: '你好' }),
    'submit',
  );
  assert.equal(
    resolveComposerKeyAction({ key: 'Enter', shiftKey: true }, { text: '你好' }),
    'newline',
  );
  assert.equal(
    resolveComposerKeyAction({ key: 'Enter', shiftKey: false }, { disabled: true, text: '你好' }),
    'prevent',
  );
  assert.equal(
    resolveComposerKeyAction(
      { key: 'Enter', shiftKey: false, isComposing: true },
      { text: '你好' },
    ),
    'noop',
  );

  watchers = [];
  mountedHooks = [];
  unmountedHooks = [];
  resetCsrf();
  replaceSession({ userId: 'u-guide-a', username: 'guideA' });

  let streamAborted = false;
  const streamStarted = deferred();
  const heldStream = deferred();
  let mode = 'hold';
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/csrf')) {
      return jsonResponse({ headerName: 'X-CSRF-TOKEN', token: 'csrf-g1' });
    }
    if (u.endsWith('/auth/me')) {
      return jsonResponse(store.user);
    }
    if (u.includes('/ai/conversations?')) {
      return jsonResponse([]);
    }
    if (u.endsWith('/ai/chat/stream')) {
      if (mode === 'hold') {
        init.signal?.addEventListener('abort', () => {
          streamAborted = true;
          heldStream.reject(new DOMException('aborted', 'AbortError'));
        });
        streamStarted.resolve();
        return heldStream.promise;
      }
      if (mode === 'fail') {
        return jsonResponse(null, 500, 'AI0001', '导购流暂不可用');
      }
      const sse =
        'event: started\ndata: {"conversationId":"conv-ok"}\n\n' +
        'event: completed\ndata: {"conversationId":"conv-ok","data":{"conversationId":"conv-ok","answer":"重试成功回答"}}\n\n';
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return jsonResponse(null);
  };

  const vm = Guide.setup();
  let retryFocused = false;
  vm.retryBtnRef.value = {
    focus() {
      retryFocused = true;
    },
  };

  // 启动提问后切换 identityVersion：必须立即中止活跃 SSE 流并清空提交态
  const askPending = vm.ask('账号A的提问');
  await streamStarted.promise;
  assert.equal(vm.thinking.value, true);

  replaceSession({ userId: 'u-guide-b', username: 'guideB' });
  flushVueWatchers();
  await askPending;

  assert.equal(streamAborted, true);
  assert.equal(vm.thinking.value, false);
  assert.equal(vm.messages.value.length, 0);
  assert.equal(vm.proposal.value, null);

  // 提问失败后恢复输入、记录可聚焦重试按钮焦点，并通过 retryFailedTurn 成功重试
  mode = 'fail';
  docHub.activeElement = docHub.body;
  await vm.ask('重试问题文本');
  assert.equal(vm.thinking.value, false);
  assert.equal(vm.input.value, '重试问题文本');
  assert.equal(vm.error.value, '导购流暂不可用');
  assert.equal(retryFocused, true);

  mode = 'ok';
  await vm.retryFailedTurn();
  assert.equal(vm.error.value, '');
  assert.equal(vm.messages.value.at(-1)?.content, '重试成功回答');

  // 组件卸载时清理流与状态
  unmountedHooks.forEach((fn) => fn());
  assert.equal(vm.thinking.value, false);
});

test('api.js and store.js enforce identity-epoch CSRF isolation, timeout precedence, atomic cache purge, and single /auth/me probe', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalLocalStorage = globalThis.localStorage;
  const storage = createMemoryStorage();
  globalThis.localStorage = storage;

  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.localStorage = originalLocalStorage;
  });

  // 1. store.js 账户切换与登出原子清空全部内存与离线自提缓存，且并发 loadSession/loadMerchant 只触发一次 /auth/me
  store.user = { userId: 'u-old', username: 'old' };
  store.workspace = {
    platformAdmin: true,
    merchants: [{ merchantId: 'm-private', name: '私有商户' }],
    merchantPermissions: { 'm-private': ['product.read'] },
  };
  store.merchantId = 'm-private';
  store.products = [{ productId: 'draft-secret', status: 'DRAFT' }];
  store.merchants = [{ merchantId: 'm-private', name: '私有商户' }];
  store.cartCount = 4;
  store.favoriteIds = ['fav-1'];
  store.messages = [{ role: 'assistant', content: '私有导购记录' }];
  store.proposal = { id: 'prop-private' };
  notify('上一账号通知');
  upsertPickupSnapshot('u-old', {
    orderId: 'ord-old',
    pickupCode: 'A-01',
    pickupStoreName: '旧门店',
    status: 'READY',
  });

  const verBefore = store.identityVersion;
  replaceSession({ userId: 'u-new', username: 'new' });
  assert.equal(store.identityVersion, verBefore + 1);
  assert.equal(store.workspace, null);
  assert.equal(store.merchantId, '');
  assert.deepEqual(store.products, []);
  assert.deepEqual(store.merchants, []);
  assert.equal(store.cartCount, 0);
  assert.equal(store.favoriteIds, null);
  assert.deepEqual(store.messages, []);
  assert.equal(store.proposal, null);
  assert.equal(store.toast, '');
  assert.equal(listPickupSnapshots('u-old').length, 0);

  // 登出后提示“已退出登录”并触发 /auth/me 401 时，不得把公共提示误判为会话残留而重复触发 replaceSession/二次探测
  replaceSession(null);
  notify('已退出登录');
  const verAfterLogout = store.identityVersion;
  let logoutMeCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/auth/me')) {
      logoutMeCalls += 1;
      return jsonResponse(null, 401, 'A0004', '未登录');
    }
    return jsonResponse(null);
  };
  await loadSession();
  assert.equal(logoutMeCalls, 1);
  assert.equal(store.identityVersion, verAfterLogout);
  assert.equal(store.toast, '已退出登录');

  // 并发 loadSession() + loadMerchant() 只发出 1 次 /auth/me 探测
  replaceSession(null);
  store.route = '/merchant';
  let authMeCount = 0;
  const meGate = deferred();
  globalThis.fetch = (url) => {
    const u = String(url);
    if (u.endsWith('/auth/me')) {
      authMeCount += 1;
      return meGate.promise;
    }
    if (u.endsWith('/workspace')) {
      return Promise.resolve(
        jsonResponse({
          platformAdmin: false,
          merchants: [{ merchantId: 'm1', name: '门店1' }],
          merchantPermissions: { m1: [] },
        }),
      );
    }
    if (u.endsWith('/categories')) return Promise.resolve(jsonResponse([]));
    if (u.endsWith('/auth/csrf')) {
      return Promise.resolve(jsonResponse({ headerName: 'X-CSRF-TOKEN', token: 'tok-1' }));
    }
    return Promise.resolve(jsonResponse(null));
  };

  const p1 = loadSession();
  const p2 = loadSession();
  const p3 = loadMerchant({ contextOnly: true });
  assert.equal(authMeCount, 1);
  meGate.resolve(jsonResponse({ userId: 'u-shared', username: 'shared' }));
  await Promise.all([p1, p2, p3]);
  assert.equal(authMeCount, 1);
  assert.equal(store.user?.userId, 'u-shared');

  // loadSession 检测到跨标签页切换为另一账号时，原子调用 replaceSession 清理旧工作区并递增 identityVersion
  store.workspace = { platformAdmin: true, merchants: [{ merchantId: 'm1', name: '门店1' }] };
  store.cartCount = 3;
  const verShared = store.identityVersion;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/auth/me')) {
      return jsonResponse({ userId: 'u-switched-tab', username: 'tabB' });
    }
    if (String(url).endsWith('/auth/csrf')) {
      return jsonResponse({ headerName: 'X-CSRF-TOKEN', token: 'tok-tabB' });
    }
    return jsonResponse(null);
  };
  await loadSession();
  assert.equal(store.user?.userId, 'u-switched-tab');
  assert.equal(store.workspace, null);
  assert.equal(store.cartCount, 0);
  assert.equal(store.identityVersion, verShared + 1);

  // 2. api.js：并发 403 A0005 重试共享单次 /auth/me 复验且不互相抹除新刷新的 CSRF 令牌
  resetCsrf();
  let currentActor = 'actor-1';
  setIdentityGuard({
    currentActor: () => currentActor,
    onMismatch: () => {},
  });
  let verifyCalls = 0;
  let csrfCalls = 0;
  const seenTokens = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/me')) {
      verifyCalls += 1;
      await new Promise((r) => setTimeout(r, 5));
      return jsonResponse({ userId: currentActor });
    }
    if (u.endsWith('/auth/csrf')) {
      csrfCalls += 1;
      return jsonResponse({ headerName: 'X-CSRF-TOKEN', token: `csrf-${csrfCalls}` });
    }
    const tok = options.headers?.['X-CSRF-TOKEN'];
    seenTokens.push(tok);
    if (tok === 'csrf-1') {
      return jsonResponse(null, 403, 'A0005', 'CSRF 过期');
    }
    return jsonResponse({ ok: true });
  };

  // 先预热 csrf-1
  await api('/cart', { method: 'PUT', body: { skuId: 's1', quantity: 1 } }).catch(() => {});
  verifyCalls = 0;
  seenTokens.length = 0;
  csrfCalls = 0;
  resetCsrf();
  // 首次写拉取 csrf-1 并成功，随后令 csrf-1 在服务端失效并并发发出两个写请求
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/me')) {
      verifyCalls += 1;
      await new Promise((r) => setTimeout(r, 8));
      return jsonResponse({ userId: currentActor });
    }
    if (u.endsWith('/auth/csrf')) {
      csrfCalls += 1;
      return jsonResponse({ headerName: 'X-CSRF-TOKEN', token: `tok-${csrfCalls}` });
    }
    const tok = options.headers?.['X-CSRF-TOKEN'];
    seenTokens.push(tok);
    if (seenTokens.length > 1 && tok === 'tok-1') {
      return jsonResponse(null, 403, 'A0005', 'CSRF 过期');
    }
    return jsonResponse({ saved: true });
  };
  await api('/cart', { method: 'PUT', body: { skuId: 'seed', quantity: 1 } });
  verifyCalls = 0;
  await Promise.all([
    api('/cart', { method: 'PUT', body: { skuId: 'a', quantity: 1 } }),
    api('/cart', { method: 'PUT', body: { skuId: 'b', quantity: 2 } }),
  ]);
  assert.equal(verifyCalls, 1);
  assert.equal(csrfCalls, 2);

  // 3. IDENTITY_CHANGED 优先于 TIMEOUT，且旧身份 401 绝不污染新身份
  resetCsrf();
  let unauthorizedCount = 0;
  onUnauthorized(() => {
    unauthorizedCount += 1;
  });
  globalThis.fetch = (_url, { signal }) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        resetCsrf();
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  await assert.rejects(api('/orders', { timeoutMs: 10 }), { code: 'IDENTITY_CHANGED' });
  assert.equal(unauthorizedCount, 0);

  // 4. 跨标签页失效（403 A0005 -> /auth/me 401）通过 identityMismatch(null) 通知而非被 unauthorized 提前打断
  resetCsrf();
  let mismatchCalledWith = Symbol('unset');
  let unauthorizedDuringRetry = 0;
  onUnauthorized(() => {
    unauthorizedDuringRetry += 1;
  });
  setIdentityGuard({
    currentActor: () => 'actor-expired',
    onMismatch: (liveUser) => {
      mismatchCalledWith = liveUser;
      resetCsrf();
    },
  });
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/auth/me')) {
      return jsonResponse(null, 401, 'A0004', '未登录');
    }
    if (String(url).endsWith('/auth/csrf')) {
      return jsonResponse({ headerName: 'X-CSRF-TOKEN', token: 'tok-expired' });
    }
    return jsonResponse(null, 403, 'A0005', 'CSRF 过期');
  };
  await assert.rejects(api('/cart', { method: 'PUT', body: { skuId: 'x', quantity: 1 } }), {
    code: 'IDENTITY_CHANGED',
    status: 401,
  });
  assert.equal(mismatchCalledWith, null);
  assert.equal(unauthorizedDuringRetry, 0);

  // 重新绑定 store 默认守卫，避免影响后续测试
  setIdentityGuard({
    currentActor: () => store.user?.userId || store.user?.id || store.user?.username || '',
    onMismatch: (liveUser) => replaceSession(liveUser || null),
  });
});

test('ConsumerShell and BackofficeShell provide semantic landmarks, aria-current="page", and Escape menu focus handling', () => {
  assert.equal(isConsumerNavActive('ai', 'ai'), true);
  assert.equal(consumerNavAriaCurrent('ai', 'ai'), 'page');
  assert.equal(consumerNavAriaCurrent('ai', 'home'), undefined);

  assert.equal(isBackofficeNavActive('/merchant/orders', '/merchant/orders'), true);
  assert.equal(isBackofficeNavActive('/merchant/knowledge/debug', '/merchant/knowledge'), true);
  assert.equal(
    backofficeNavAriaCurrent('/merchant/knowledge/debug', '/merchant/knowledge'),
    'page',
  );
  assert.equal(backofficeNavAriaCurrent('/merchant/orders', '/merchant/products'), undefined);

  for (const [name, comp] of [
    ['ConsumerShell', ConsumerShell],
    ['BackofficeShell', BackofficeShell],
  ]) {
    assert.match(comp.template, /<header\b/, `${name} must render <header> landmark`);
    assert.match(comp.template, /<nav\b/, `${name} must render <nav> landmark`);
    assert.match(comp.template, /<main\b/, `${name} must render <main> landmark`);
    assert.match(comp.template, /:aria-current=/, `${name} must bind aria-current on nav items`);
    assert.equal(comp.template.includes('v-html'), false, `${name} must contain zero v-html`);
  }

  // 验证 ConsumerShell 用户菜单支持 ArrowDown/ArrowUp 导航与 Escape 关闭并恢复按钮焦点
  watchers = [];
  mountedHooks = [];
  unmountedHooks = [];
  const shellVm = ConsumerShell.setup({ active: 'home' });
  mountedHooks.forEach((fn) => fn());

  let triggerFocused = 0;
  let focusedItem = null;
  const item0 = {
    focus() {
      focusedItem = item0;
      docHub.activeElement = item0;
    },
  };
  const item1 = {
    focus() {
      focusedItem = item1;
      docHub.activeElement = item1;
    },
  };
  const triggerBtn = {
    focus() {
      triggerFocused += 1;
      docHub.activeElement = triggerBtn;
    },
  };
  shellVm.menuWrap.value = {
    contains: (el) => el === item0 || el === item1 || el === triggerBtn,
    querySelector: (sel) => (sel === '.user-menu-btn' ? triggerBtn : null),
    querySelectorAll: () => [item0, item1],
  };

  shellVm.menuOpen.value = true;
  docHub.activeElement = triggerBtn;
  docHub.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(focusedItem, item0);
  docHub.dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(focusedItem, item1);

  docHub.dispatch('keydown', { key: 'Escape', stopPropagation() {} });
  assert.equal(shellVm.menuOpen.value, false);
  assert.equal(triggerFocused, 1);

  unmountedHooks.forEach((fn) => fn());

  // 验证 BackofficeShell 暴露模板 @success 依赖的 loadMerchant 与 Escape 关闭登录窗
  watchers = [];
  mountedHooks = [];
  unmountedHooks = [];
  const backofficeVm = BackofficeShell.setup({ role: 'merchant', title: '订单中心' });
  assert.equal(typeof backofficeVm.loadMerchant, 'function');
  mountedHooks.forEach((fn) => fn());
  backofficeVm.loginOpen.value = true;
  docHub.dispatch('keydown', { key: 'Escape' });
  assert.equal(backofficeVm.loginOpen.value, false);
  unmountedHooks.forEach((fn) => fn());
});
