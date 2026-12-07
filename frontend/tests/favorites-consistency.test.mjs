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
  watch: () => {},
  onMounted: (fn) => mountedHooks.push(fn),
  onUnmounted: (fn) => unmountedHooks.push(fn),
  onBeforeUnmount: (fn) => unmountedHooks.push(fn),
};

const { replaceSession, setFavoriteIds, store } = await import('../src/services/store.js');
const { default: Account } = await import('../src/pages/Account.js');
const { default: ProductDetail } = await import('../src/pages/ProductDetail.js');

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function jsonResponse(data, status = 200, code = '0000', info = '成功') {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    async json() {
      return { code, info, data };
    },
  };
}

function sampleProduct(productId) {
  return {
    productId,
    merchantId: 'm-1',
    merchantName: '校园咖啡吧',
    storeId: 's-1',
    title: '生椰拿铁',
    description: '现磨校园自提饮品',
    categoryCode: 'drink',
    imageUrl: '',
    status: 'PUBLISHED',
    version: 1,
    skus: [
      {
        skuId: 'sku-' + productId,
        specKey: '标准装',
        priceCent: 1500,
        status: 'ACTIVE',
        quoteVersion: 1,
        available: 20,
      },
    ],
    images: [],
  };
}

function cleanupHooks() {
  for (const fn of unmountedHooks.splice(0)) {
    fn();
  }
  mountedHooks.splice(0);
}

test('Account onFavoriteRemoved synchronously removes productId from local list and store.favoriteIds', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    cleanupHooks();
    globalThis.fetch = originalFetch;
    replaceSession(null);
  });

  replaceSession({ userId: 'u-acct', username: 'acct' });
  store.route = '/account';
  store.merchants = [{ merchantId: 'm-1', name: '校园咖啡吧' }];

  globalThis.fetch = async (url) => {
    const path = String(url);
    if (path.includes('/merchant-applications/mine/page')) {
      return jsonResponse({ items: [], total: 0, hasNext: false });
    }
    if (path.includes('/invitations')) return jsonResponse([]);
    if (path.endsWith('/workspace')) return jsonResponse(null);
    if (path.endsWith('/favorites')) {
      return jsonResponse([sampleProduct('p-1'), sampleProduct('p-2')]);
    }
    if (path.endsWith('/discovery/home')) {
      return jsonResponse({ recentProducts: [] });
    }
    if (path.endsWith('/auth/csrf')) {
      return jsonResponse({ headerName: 'X-CSRF-TOKEN', token: 'csrf-1' });
    }
    return jsonResponse(null);
  };

  const vm = Account.setup();
  for (const hook of mountedHooks.splice(0)) {
    await hook();
  }
  await flushMicrotasks();

  assert.deepEqual(
    vm.favorites.value.map((p) => p.productId),
    ['p-1', 'p-2'],
  );
  assert.deepEqual(store.favoriteIds, ['p-1', 'p-2']);

  vm.onFavoriteRemoved('p-1');
  assert.deepEqual(
    vm.favorites.value.map((p) => p.productId),
    ['p-2'],
  );
  assert.deepEqual(store.favoriteIds, ['p-2']);
});

test('ProductDetail always verifies authoritative favorite status when logged in and corrects stale/truncated cache', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    cleanupHooks();
    globalThis.fetch = originalFetch;
    replaceSession(null);
  });

  replaceSession({ userId: 'u-fav', username: 'favuser' });
  store.merchants = [{ merchantId: 'm-1', name: '校园咖啡吧' }];

  // Case A: store.favoriteIds 已缓存但被 100 条截断漏掉了 p-101，仍必须点查服务端并纠正为 true
  setFavoriteIds(['p-other']);
  store.route = '/product/p-101';
  const callsA = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    const method = init.method || 'GET';
    callsA.push(`${method} ${path}`);
    if (path.endsWith('/products/p-101')) return jsonResponse(sampleProduct('p-101'));
    if (path.endsWith('/products/p-101/reviews')) {
      return jsonResponse({ productId: 'p-101', averageRating: 0, totalCount: 0, items: [] });
    }
    if (path.endsWith('/products/p-101/recommendations')) {
      return jsonResponse({ boughtTogether: [], sameStoreHot: [] });
    }
    if (path.endsWith('/products/p-101/favorite') && method === 'GET') {
      return jsonResponse({ productId: 'p-101', favorited: true });
    }
    if (path.endsWith('/auth/csrf')) {
      return jsonResponse({ headerName: 'X-CSRF-TOKEN', token: 'csrf-2' });
    }
    return jsonResponse(null);
  };

  const vmA = ProductDetail.setup();
  for (const hook of mountedHooks.splice(0)) {
    await hook();
  }
  await flushMicrotasks();

  assert.ok(callsA.includes('GET /api/v1/products/p-101/favorite'));
  assert.equal(vmA.favorited.value, true);
  assert.ok(store.favoriteIds.includes('p-101'));
  cleanupHooks();

  // Case B: store.favoriteIds 缓存陈旧（含 p-stale），服务端返回 false 后必须同步清除
  setFavoriteIds(['p-stale', 'p-keep']);
  store.route = '/product/p-stale';
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    const method = init.method || 'GET';
    if (path.endsWith('/products/p-stale')) return jsonResponse(sampleProduct('p-stale'));
    if (path.endsWith('/products/p-stale/reviews')) {
      return jsonResponse({ productId: 'p-stale', averageRating: 0, totalCount: 0, items: [] });
    }
    if (path.endsWith('/products/p-stale/recommendations')) {
      return jsonResponse({ boughtTogether: [], sameStoreHot: [] });
    }
    if (path.endsWith('/products/p-stale/favorite') && method === 'GET') {
      return jsonResponse({ productId: 'p-stale', favorited: false });
    }
    return jsonResponse(null);
  };

  const vmB = ProductDetail.setup();
  for (const hook of mountedHooks.splice(0)) {
    await hook();
  }
  await flushMicrotasks();

  assert.equal(vmB.favorited.value, false);
  assert.deepEqual(store.favoriteIds, ['p-keep']);
});

test('ProductDetail skips favorite endpoint when guest, drops stale responses across account switch, and guards toggle races', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    cleanupHooks();
    globalThis.fetch = originalFetch;
    replaceSession(null);
  });

  // 1. 未登录不发 /products/:id/favorite
  replaceSession(null);
  store.merchants = [{ merchantId: 'm-1', name: '校园咖啡吧' }];
  store.route = '/product/p-guest';
  const guestCalls = [];
  globalThis.fetch = async (url) => {
    const path = String(url);
    guestCalls.push(path);
    if (path.endsWith('/products/p-guest')) return jsonResponse(sampleProduct('p-guest'));
    if (path.endsWith('/products/p-guest/reviews')) {
      return jsonResponse({ productId: 'p-guest', averageRating: 0, totalCount: 0, items: [] });
    }
    if (path.endsWith('/products/p-guest/recommendations')) {
      return jsonResponse({ boughtTogether: [], sameStoreHot: [] });
    }
    return jsonResponse(null);
  };

  const guestVm = ProductDetail.setup();
  for (const hook of mountedHooks.splice(0)) {
    await hook();
  }
  await flushMicrotasks();

  assert.equal(guestVm.favorited.value, false);
  assert.equal(
    guestCalls.some((u) => u.includes('/favorite')),
    false,
    '未登录不应请求收藏点查接口',
  );
  cleanupHooks();

  // 2. 切号时丢弃在途点查响应，绝不污染新账号 store.favoriteIds
  replaceSession({ userId: 'u-old', username: 'old' });
  store.merchants = [{ merchantId: 'm-1', name: '校园咖啡吧' }];
  store.route = '/product/p-race';
  let resolveSlowFav;
  const slowFavPromise = new Promise((resolve) => {
    resolveSlowFav = resolve;
  });
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    const method = init.method || 'GET';
    if (path.endsWith('/products/p-race')) return jsonResponse(sampleProduct('p-race'));
    if (path.endsWith('/products/p-race/reviews')) {
      return jsonResponse({ productId: 'p-race', averageRating: 0, totalCount: 0, items: [] });
    }
    if (path.endsWith('/products/p-race/recommendations')) {
      return jsonResponse({ boughtTogether: [], sameStoreHot: [] });
    }
    if (path.endsWith('/products/p-race/favorite') && method === 'GET') {
      return slowFavPromise;
    }
    if (path.endsWith('/auth/csrf')) {
      return jsonResponse({ headerName: 'X-CSRF-TOKEN', token: 'csrf-race' });
    }
    return jsonResponse(null);
  };

  const raceVm = ProductDetail.setup();
  for (const hook of mountedHooks.splice(0)) {
    await hook();
  }
  await flushMicrotasks();

  // 切换账号后才收到旧账号响应
  replaceSession({ userId: 'u-new', username: 'new' });
  resolveSlowFav(jsonResponse({ productId: 'p-race', favorited: true }));
  await flushMicrotasks();

  assert.equal(raceVm.favorited.value, false);
  assert.equal(store.favoriteIds, null);
  cleanupHooks();

  // 3. 在途点查晚于用户点击 toggleFavorite 返回时，不得覆盖用户最新点击结果
  replaceSession({ userId: 'u-toggle', username: 'toggler' });
  store.merchants = [{ merchantId: 'm-1', name: '校园咖啡吧' }];
  store.route = '/product/p-toggle';
  let resolveInFlightGet;
  const inFlightGet = new Promise((resolve) => {
    resolveInFlightGet = resolve;
  });
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    const method = init.method || 'GET';
    if (path.endsWith('/products/p-toggle')) return jsonResponse(sampleProduct('p-toggle'));
    if (path.endsWith('/products/p-toggle/reviews')) {
      return jsonResponse({ productId: 'p-toggle', averageRating: 0, totalCount: 0, items: [] });
    }
    if (path.endsWith('/products/p-toggle/recommendations')) {
      return jsonResponse({ boughtTogether: [], sameStoreHot: [] });
    }
    if (path.endsWith('/products/p-toggle/favorite') && method === 'GET') {
      return inFlightGet;
    }
    if (path.endsWith('/products/p-toggle/favorite') && method === 'POST') {
      return jsonResponse({ productId: 'p-toggle', favorited: true });
    }
    if (path.endsWith('/auth/csrf')) {
      return jsonResponse({ headerName: 'X-CSRF-TOKEN', token: 'csrf-toggle' });
    }
    if (path.endsWith('/auth/me')) {
      return jsonResponse({ userId: 'u-toggle', username: 'toggler' });
    }
    return jsonResponse(null);
  };

  const toggleVm = ProductDetail.setup();
  for (const hook of mountedHooks.splice(0)) {
    await hook();
  }
  await flushMicrotasks();

  await toggleVm.toggleFavorite();
  assert.equal(toggleVm.favorited.value, true);
  assert.deepEqual(store.favoriteIds, ['p-toggle']);

  // 迟到的旧 GET 返回 false，不应覆盖用户刚收藏的 true
  resolveInFlightGet(jsonResponse({ productId: 'p-toggle', favorited: false }));
  await flushMicrotasks();

  assert.equal(toggleVm.favorited.value, true);
  assert.deepEqual(store.favoriteIds, ['p-toggle']);
});

test('ProductDetail degrades gracefully when favorite point-lookup returns 404', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    cleanupHooks();
    globalThis.fetch = originalFetch;
    replaceSession(null);
  });

  // Case 1: 有缓存且 404 -> 保留乐观初值
  replaceSession({ userId: 'u-404', username: 'u404' });
  store.merchants = [{ merchantId: 'm-1', name: '校园咖啡吧' }];
  setFavoriteIds(['p-404']);
  store.route = '/product/p-404';
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    const method = init.method || 'GET';
    if (path.endsWith('/products/p-404')) return jsonResponse(sampleProduct('p-404'));
    if (path.endsWith('/products/p-404/reviews')) {
      return jsonResponse({ productId: 'p-404', averageRating: 0, totalCount: 0, items: [] });
    }
    if (path.endsWith('/products/p-404/recommendations')) {
      return jsonResponse({ boughtTogether: [], sameStoreHot: [] });
    }
    if (path.endsWith('/products/p-404/favorite') && method === 'GET') {
      return jsonResponse(null, 404, 'HTTP', 'Not Found');
    }
    if (path.endsWith('/auth/csrf')) {
      return jsonResponse({ headerName: 'X-CSRF-TOKEN', token: 'csrf-404' });
    }
    return jsonResponse(null);
  };

  const vm1 = ProductDetail.setup();
  for (const hook of mountedHooks.splice(0)) {
    await hook();
  }
  await flushMicrotasks();
  assert.equal(vm1.favorited.value, true);
  cleanupHooks();

  // Case 2: 无缓存且 404 -> 回退 /favorites
  store.favoriteIds = null;
  store.route = '/product/p-404-fallback';
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url);
    const method = init.method || 'GET';
    if (path.endsWith('/products/p-404-fallback')) {
      return jsonResponse(sampleProduct('p-404-fallback'));
    }
    if (path.endsWith('/products/p-404-fallback/reviews')) {
      return jsonResponse({
        productId: 'p-404-fallback',
        averageRating: 0,
        totalCount: 0,
        items: [],
      });
    }
    if (path.endsWith('/products/p-404-fallback/recommendations')) {
      return jsonResponse({ boughtTogether: [], sameStoreHot: [] });
    }
    if (path.endsWith('/products/p-404-fallback/favorite') && method === 'GET') {
      return jsonResponse(null, 404, 'HTTP', 'Not Found');
    }
    if (path.endsWith('/favorites')) {
      return jsonResponse([sampleProduct('p-404-fallback')]);
    }
    return jsonResponse(null);
  };

  const vm2 = ProductDetail.setup();
  for (const hook of mountedHooks.splice(0)) {
    await hook();
  }
  await flushMicrotasks();
  assert.equal(vm2.favorited.value, true);
  assert.deepEqual(store.favoriteIds, ['p-404-fallback']);
});
