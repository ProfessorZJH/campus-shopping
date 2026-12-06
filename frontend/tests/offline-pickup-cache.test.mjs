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

globalThis.window = { __CAMPUS_TEST_DEMO__: false, scrollTo() {} };
globalThis.location = { search: '', hash: '' };
globalThis.Vue = {
  reactive: (value) => value,
};

const {
  OFFLINE_PICKUP_WARNING,
  PICKUP_CACHE_KEY_PREFIX,
  PICKUP_CACHE_MAX_ENTRIES,
  PICKUP_CACHE_TTL_MS,
  clearAllPickupCache,
  clearUserPickupCache,
  getPickupSnapshot,
  listPickupSnapshots,
  syncOrdersPickupCache,
  upsertPickupSnapshot,
} = await import('../src/services/offline-pickup-cache.ts');
const { loadSession, replaceSession, store } = await import('../src/services/store.js');

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(index) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(String(key), String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

test('isolates offline pickup snapshots strictly by userId and strips sensitive fields', () => {
  const storage = createMemoryStorage();
  const baseNow = 1_700_000_000_000;

  upsertPickupSnapshot(
    'user-a',
    {
      orderId: 'ord-a1',
      pickupStoreName: '图书馆便利店',
      pickupLocation: '图书馆一层东侧',
      pickupCode: 'A-108',
      status: 'READY',
      expiresAt: new Date(baseNow + 600_000).toISOString(),
      // 模拟误传敏感字段：严禁落盘
      token: 'SECRET_DYNAMIC_TOKEN',
      qrPayload: 'CS1|ord-a1|SECRET_DYNAMIC_TOKEN',
      pinCode: '839201',
      csrf: 'csrf-secret',
    },
    { storage, now: baseNow },
  );

  upsertPickupSnapshot(
    'user-b',
    {
      orderId: 'ord-b1',
      pickupStoreName: '学一食堂水果吧',
      pickupLocation: '学一食堂南门',
      pickupCode: 'B-205',
      status: 'READY',
    },
    { storage, now: baseNow },
  );

  assert.equal(getPickupSnapshot('user-a', 'ord-b1', { storage, now: baseNow }), null);
  assert.equal(getPickupSnapshot('user-b', 'ord-a1', { storage, now: baseNow }), null);

  const snapA = getPickupSnapshot('user-a', 'ord-a1', { storage, now: baseNow });
  assert.equal(snapA?.pickupCode, 'A-108');
  assert.equal(snapA?.pickupStoreName, '图书馆便利店');
  assert.equal('token' in snapA, false);
  assert.equal('pinCode' in snapA, false);
  assert.equal('qrPayload' in snapA, false);

  const rawDump = JSON.stringify(storage.dump());
  assert.equal(rawDump.includes('SECRET_DYNAMIC_TOKEN'), false);
  assert.equal(rawDump.includes('839201'), false);
  assert.equal(rawDump.includes('csrf-secret'), false);
  assert.match(OFFLINE_PICKUP_WARNING, /当前网络不可用，以下为离线缓存自提快照/);
});

test('enforces 30-minute TTL and explicit expiresAt timestamp eviction', () => {
  const storage = createMemoryStorage();
  const t0 = 1_700_000_000_000;

  upsertPickupSnapshot(
    'u1',
    {
      orderId: 'ord-ttl',
      pickupStoreName: '东区超市',
      pickupLocation: '东区宿舍楼下',
      pickupCode: 'C-01',
      status: 'READY',
    },
    { storage, now: t0 },
  );

  upsertPickupSnapshot(
    'u1',
    {
      orderId: 'ord-short-exp',
      pickupStoreName: '东区超市',
      pickupLocation: '东区宿舍楼下',
      pickupCode: 'C-02',
      status: 'READY',
      expiresAt: new Date(t0 + 5 * 60 * 1000).toISOString(),
    },
    { storage, now: t0 },
  );

  // 4 分钟后两条均有效
  assert.equal(listPickupSnapshots('u1', { storage, now: t0 + 4 * 60 * 1000 }).length, 2);

  // 6 分钟后显式 expiresAt 已过期，仅剩 ord-ttl
  const afterSixMin = listPickupSnapshots('u1', { storage, now: t0 + 6 * 60 * 1000 });
  assert.deepEqual(
    afterSixMin.map((x) => x.orderId),
    ['ord-ttl'],
  );

  // 到达 30 分钟 TTL 后全部过期并从存储清理
  assert.equal(
    getPickupSnapshot('u1', 'ord-ttl', { storage, now: t0 + PICKUP_CACHE_TTL_MS }),
    null,
  );
  assert.equal(storage.getItem(PICKUP_CACHE_KEY_PREFIX + 'u1'), null);
});

test('enforces max 20 entries LRU cap and promotes accessed snapshots', () => {
  const storage = createMemoryStorage();
  const t0 = 1_700_000_000_000;
  assert.equal(PICKUP_CACHE_MAX_ENTRIES, 20);

  for (let i = 1; i <= 20; i += 1) {
    upsertPickupSnapshot(
      'u-lru',
      {
        orderId: `ord-${i}`,
        pickupStoreName: '测试门店',
        pickupLocation: '一楼',
        pickupCode: `A-${i}`,
        status: 'READY',
      },
      { storage, now: t0 + i * 100 },
    );
  }

  // 访问最早写入的 ord-1，使其晋升为最近使用（MRU）
  const touched = getPickupSnapshot('u-lru', 'ord-1', { storage, now: t0 + 3000 });
  assert.equal(touched?.orderId, 'ord-1');

  // 写入第 21 条 ord-21：应当淘汰最久未访问的 ord-2，保留刚访问过的 ord-1
  upsertPickupSnapshot(
    'u-lru',
    {
      orderId: 'ord-21',
      pickupStoreName: '测试门店',
      pickupLocation: '一楼',
      pickupCode: 'A-21',
      status: 'READY',
    },
    { storage, now: t0 + 4000 },
  );

  const remaining = listPickupSnapshots('u-lru', { storage, now: t0 + 4000 });
  assert.equal(remaining.length, 20);
  assert.equal(remaining[0].orderId, 'ord-21');
  assert.equal(remaining[1].orderId, 'ord-1');
  assert.equal(
    remaining.some((item) => item.orderId === 'ord-2'),
    false,
  );
});

test('purges user pickup cache on store.js account switch and purges all pickup caches on logout', () => {
  const storage = createMemoryStorage({
    campus_design_theme: 'taobao',
  });
  const previousLocalStorage = globalThis.localStorage;
  globalThis.localStorage = storage;

  try {
    const now = Date.now();
    upsertPickupSnapshot(
      'u-alpha',
      { orderId: 'ord-alpha', pickupCode: 'A-01', pickupStoreName: '门店甲', status: 'READY' },
      { now },
    );
    upsertPickupSnapshot(
      'u-beta',
      { orderId: 'ord-beta', pickupCode: 'B-01', pickupStoreName: '门店乙', status: 'READY' },
      { now },
    );

    store.user = { userId: 'u-alpha', username: 'alpha' };
    // 切换账号 u-alpha -> u-beta：自动清理 u-alpha 的自提缓存，保留 u-beta 与主题设置
    replaceSession({ userId: 'u-beta', username: 'beta' });
    assert.equal(getPickupSnapshot('u-alpha', 'ord-alpha', { now }), null);
    assert.equal(getPickupSnapshot('u-beta', 'ord-beta', { now })?.pickupCode, 'B-01');
    assert.equal(storage.getItem('campus_design_theme'), 'taobao');

    // 退出登录 replaceSession(null)：清理全部自提快照缓存，不影响非缓存键
    upsertPickupSnapshot(
      'u-gamma',
      { orderId: 'ord-gamma', pickupCode: 'G-01', pickupStoreName: '门店丙', status: 'READY' },
      { now },
    );
    replaceSession(null);
    assert.equal(listPickupSnapshots('u-beta', { now }).length, 0);
    assert.equal(listPickupSnapshots('u-gamma', { now }).length, 0);
    assert.equal(storage.getItem('campus_design_theme'), 'taobao');

    // 显式调用 clearUserPickupCache / clearAllPickupCache 同样幂等安全
    clearUserPickupCache('u-none');
    clearAllPickupCache();
  } finally {
    globalThis.localStorage = previousLocalStorage;
  }
});

test('recovers gracefully from malformed storage JSON, quota errors, and order completion sync', () => {
  const key = PICKUP_CACHE_KEY_PREFIX + 'u-corrupt';
  const storage = createMemoryStorage({
    [key]: '{not-valid-json',
  });
  const now = 1_700_000_000_000;

  assert.deepEqual(listPickupSnapshots('u-corrupt', { storage, now }), []);
  assert.equal(storage.getItem(key), null);

  storage.setItem(key, JSON.stringify([{ bad: true }, null, 42]));
  assert.deepEqual(listPickupSnapshots('u-corrupt', { storage, now }), []);

  // 存储抛错（如隐私无痕模式）不得中断调用方
  const brokenStorage = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('QuotaExceededError');
    },
    removeItem() {
      throw new Error('SecurityError');
    },
  };
  assert.equal(
    upsertPickupSnapshot('u1', { orderId: 'o1', pickupCode: 'A-1' }, { storage: brokenStorage }),
    null,
  );
  assert.deepEqual(listPickupSnapshots('u1', { storage: brokenStorage }), []);

  // syncOrdersPickupCache：缓存 PAID+READY 订单，并在订单完成后自动剔除旧快照
  syncOrdersPickupCache(
    'u-sync',
    [
      {
        orderId: 'o-ready',
        status: 'PAID',
        pickupStoreName: '西区便利店',
        pickupLocation: '西区二号楼',
        pickup: { status: 'READY', pickupCode: 'W-88' },
      },
      {
        orderId: 'o-unpaid',
        status: 'PENDING_PAYMENT',
        pickup: null,
      },
    ],
    { storage, now },
  );
  assert.equal(getPickupSnapshot('u-sync', 'o-ready', { storage, now })?.pickupCode, 'W-88');
  assert.equal(getPickupSnapshot('u-sync', 'o-unpaid', { storage, now }), null);

  syncOrdersPickupCache(
    'u-sync',
    [
      {
        orderId: 'o-ready',
        status: 'COMPLETED',
        pickup: { status: 'COMPLETED', pickupCode: 'W-88' },
      },
    ],
    { storage, now: now + 1000 },
  );
  assert.equal(getPickupSnapshot('u-sync', 'o-ready', { storage, now: now + 1000 }), null);
});

test('evicts future-tampered cachedAt, expired sync entries, and purges cache on 401 when store.user is null', async () => {
  const storage = createMemoryStorage();
  const now = 1_700_000_000_000;

  // 篡改远未来 cachedAt 不得长期驻留
  storage.setItem(
    PICKUP_CACHE_KEY_PREFIX + 'u-skew',
    JSON.stringify([
      {
        orderId: 'o-future',
        pickupStoreName: '测试店',
        pickupLocation: '一楼',
        pickupCode: 'F-01',
        status: 'READY',
        expiresAt: null,
        cachedAt: now + 60 * 60 * 1000,
      },
    ]),
  );
  assert.equal(getPickupSnapshot('u-skew', 'o-future', { storage, now }), null);
  assert.equal(storage.getItem(PICKUP_CACHE_KEY_PREFIX + 'u-skew'), null);

  // syncOrdersPickupCache 收到已过期的 READY 订单时，主动清理原有缓存
  upsertPickupSnapshot(
    'u-exp',
    { orderId: 'o-exp', pickupCode: 'E-01', pickupStoreName: '测试店', status: 'READY' },
    { storage, now },
  );
  syncOrdersPickupCache(
    'u-exp',
    [
      {
        orderId: 'o-exp',
        status: 'PAID',
        pickup: {
          status: 'READY',
          pickupCode: 'E-01',
          expiresAt: new Date(now - 1000).toISOString(),
        },
      },
    ],
    { storage, now },
  );
  assert.equal(getPickupSnapshot('u-exp', 'o-exp', { storage, now }), null);

  // store.user 为 null 时，服务端明确返回 401/A0004 也必须清空遗留自提缓存
  const previousLocalStorage = globalThis.localStorage;
  const previousFetch = globalThis.fetch;
  globalThis.localStorage = storage;
  try {
    upsertPickupSnapshot(
      'u-stale',
      { orderId: 'o-stale', pickupCode: 'S-01', pickupStoreName: '旧门店', status: 'READY' },
      { now },
    );
    store.user = null;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ code: 'A0004', info: '请先登录', data: null }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    await loadSession();
    assert.equal(listPickupSnapshots('u-stale', { now }).length, 0);
  } finally {
    globalThis.localStorage = previousLocalStorage;
    globalThis.fetch = previousFetch;
  }
});
