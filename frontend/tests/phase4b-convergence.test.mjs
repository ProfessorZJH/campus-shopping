import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const { createRealtimeHub } = await import('../src/services/realtime-hub.ts');
const { createFavoritesSync } = await import('../src/services/favorites-store.ts');

function createFakeTimerHub() {
  let nextId = 1;
  const scheduled = new Map();
  return {
    scheduled,
    scheduleTimer(cb, delayMs) {
      const id = nextId++;
      scheduled.set(id, { cb, delayMs });
      return id;
    },
    cancelTimer(id) {
      scheduled.delete(id);
    },
    flushAll() {
      const entries = [...scheduled.entries()];
      scheduled.clear();
      for (const [, entry] of entries) {
        entry.cb();
      }
    },
  };
}

function createMockVisibilityTarget() {
  const listeners = new Set();
  return {
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (type === 'visibilitychange') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'visibilitychange') listeners.delete(fn);
    },
    setVisibility(next) {
      this.visibilityState = next;
      for (const fn of listeners) fn();
    },
  };
}

test('RealtimeHub shares a single SSE connection across BackofficeShell and MerchantOps with 350ms dedup, jittered resync, visibility resync, and user isolation', () => {
  const timers = createFakeTimerHub();
  const visibility = createMockVisibilityTarget();
  const createdClients = [];

  const hub = createRealtimeHub({
    random: () => 0.5,
    scheduleTimer: timers.scheduleTimer,
    cancelTimer: timers.cancelTimer,
    visibilityTarget: visibility,
    createClient(opts) {
      const record = {
        opts,
        connected: false,
        disconnected: 0,
        resetCalls: 0,
        emit(frame) {
          opts.onEvent?.(frame);
        },
      };
      createdClients.push(record);
      return {
        status: { value: 'disconnected' },
        getStatus: () => (record.connected ? 'connected' : 'disconnected'),
        getLastEventId: () => '',
        getReconnectAttempt: () => 0,
        isStoppedForAuth: () => false,
        connect() {
          record.connected = true;
          opts.onStatusChange?.('connected');
        },
        disconnect() {
          record.connected = false;
          record.disconnected += 1;
          opts.onStatusChange?.('disconnected');
        },
        resetIdentity() {
          record.connected = false;
          record.resetCalls += 1;
          opts.onStatusChange?.('disconnected');
        },
      };
    },
  });

  let actor = 'merchant-user-1';
  let merchant = 'm-101';
  const shellEvents = [];
  const opsRefreshes = [];

  const shellSub = hub.subscribe({
    userId: () => actor,
    merchantId: () => merchant,
    canConnect: () => Boolean(actor),
    onEvent: (frame) => shellEvents.push(frame.event),
  });
  const opsSub = hub.subscribe({
    userId: () => actor,
    merchantId: () => merchant,
    canConnect: () => Boolean(actor && merchant),
    matchesRefresh: (frame) => frame.event.startsWith('ORDER_'),
    debounceMs: 350,
    resyncJitterMaxMs: 400,
    resyncOnVisible: true,
    onRefresh: (frame) => opsRefreshes.push(frame.event),
  });

  // 1) 两个组件同时订阅相同 (userId, merchantId) 时，只建立严格 1 条底层 SSE 连接。
  assert.equal(hub.getSubscriberCount(), 2);
  assert.equal(hub.getConnectionCreates(), 1);
  assert.equal(createdClients.length, 1);
  assert.equal(hub.getActiveContextKey(), 'merchant-user-1::m-101');

  // 2) 连续 4 条 ORDER_PAID 信号通过 350ms 去重合并为 1 次列表刷新，壳层即时收到全部 4 条提示事件。
  for (let i = 0; i < 4; i += 1) {
    createdClients[0].emit({
      id: `evt-${i}`,
      event: 'ORDER_PAID',
      data: '{}',
      payload: {
        eventId: `evt-${i}`,
        eventType: 'ORDER_PAID',
        entityId: `ord-${i}`,
        merchantId: 'm-101',
        occurredAt: '2026-12-08T00:00:00Z',
      },
    });
  }
  assert.equal(shellEvents.length, 4);
  assert.equal(timers.scheduled.size, 1);
  assert.equal([...timers.scheduled.values()][0].delayMs, 350);
  timers.flushAll();
  assert.deepEqual(opsRefreshes, ['ORDER_PAID']);

  // 3) resync.required 附加抖动延迟（350 + 0.5 * 400 = 550ms），避免服务端队列溢出后重连风暴。
  createdClients[0].emit({
    id: 'evt-resync',
    event: 'resync.required',
    data: '{}',
    payload: { reason: 'QUEUE_OVERFLOW' },
  });
  assert.equal(timers.scheduled.size, 1);
  assert.equal([...timers.scheduled.values()][0].delayMs, 550);
  timers.flushAll();
  assert.deepEqual(opsRefreshes, ['ORDER_PAID', 'resync.required']);

  // 4) 标签页切回可见触发 visibility.resync 补拉。
  visibility.setVisibility('hidden');
  visibility.setVisibility('visible');
  assert.equal(timers.scheduled.size, 1);
  timers.flushAll();
  assert.deepEqual(opsRefreshes, ['ORDER_PAID', 'resync.required', 'visibility.resync']);

  // 5) 切换账号后立即重置旧身份连接并建立新上下文连接，绝不跨用户复用连接。
  actor = 'merchant-user-2';
  shellSub.refreshContext({ resetIdentity: true });
  assert.equal(createdClients[0].resetCalls, 1);
  assert.equal(hub.getConnectionCreates(), 2);
  assert.equal(hub.getActiveContextKey(), 'merchant-user-2::m-101');

  // 6) 全部取消订阅后自动释放连接。
  opsSub.unsubscribe();
  assert.equal(hub.getSubscriberCount(), 1);
  shellSub.unsubscribe();
  assert.equal(hub.getSubscriberCount(), 0);
  assert.equal(hub.getActiveContextKey(), '');
});

test('createFavoritesSync synchronizes favorites across sibling BroadcastChannel tabs while strictly isolating different actors', () => {
  const bus = new Set();
  const makeChannel = () => {
    const ch = {
      listeners: new Set(),
      addEventListener(type, fn) {
        if (type === 'message') this.listeners.add(fn);
      },
      removeEventListener(type, fn) {
        if (type === 'message') this.listeners.delete(fn);
      },
      postMessage(data) {
        for (const peer of bus) {
          if (peer === ch) continue;
          for (const fn of peer.listeners) fn({ data });
        }
      },
      close() {
        bus.delete(ch);
      },
    };
    bus.add(ch);
    return ch;
  };

  let tabBActor = 'buyer-1';
  const tabBEvents = [];
  const tabA = createFavoritesSync({
    getActorId: () => 'buyer-1',
    onToggle: () => {},
    onReplace: () => {},
    onClear: () => {},
    channelFactory: makeChannel,
  });
  const tabB = createFavoritesSync({
    getActorId: () => tabBActor,
    onToggle: (productId, favorited) => tabBEvents.push(['toggle', productId, favorited]),
    onReplace: (ids) => tabBEvents.push(['replace', ids]),
    onClear: () => tabBEvents.push(['clear']),
    channelFactory: makeChannel,
  });

  // 同账号跨标签页实时同步增删、全量替换与登出清空。
  tabA.broadcastToggle('buyer-1', 'p-100', true);
  tabA.broadcastReplace('buyer-1', ['p-100', 'p-200']);
  tabA.broadcastClear('buyer-1');
  assert.deepEqual(tabBEvents, [
    ['toggle', 'p-100', true],
    ['replace', ['p-100', 'p-200']],
    ['clear'],
  ]);

  // 不同账号严禁串号同步。
  tabBActor = 'buyer-2';
  tabA.broadcastToggle('buyer-1', 'p-999', true);
  assert.equal(tabBEvents.length, 3);

  tabA.close();
  tabB.close();
});
