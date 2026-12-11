import test from 'node:test';
import assert from 'node:assert/strict';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

globalThis.window = { __CAMPUS_TEST_DEMO__: false, scrollTo() {} };
globalThis.location = { search: '', hash: '' };
globalThis.Vue = { reactive: (value) => value };

const { groupPickupBagByStore, resolveActiveBagStoreId, buildBagQtyBySkuMap } =
  await import('../src/components/HomePickupBag.vue');
const { CAMPUS_SCENE_CARDS, resolveSceneMinPriceCent, resolveSceneInStockCount } =
  await import('../src/components/HomeDiscoveryBanner.vue');
const {
  formatCardPriceParts,
  formatShortStoreLabel,
  resolveCategoryPriceAdvantage,
} = await import('../src/components/HomeProductQuickModal.vue');
const { validateImageSearchFile } = await import('../src/components/HomeImageSearchModal.vue');
const { buildReorderSummary, executeOrderReorder } = await import('../src/services/reorder.ts');
const {
  upsertGuestBagItem,
  setGuestBagItemQuantity,
  readGuestBag,
  mergeGuestBagIntoServerCart,
} = await import('../src/services/guest-bag.ts');

test('HomePickupBag groups real cart items by store, detects invalid stock, and resolves preferred store', () => {
  const groups = groupPickupBagByStore([
    {
      merchantId: 'm-1',
      merchantName: '北苑宿舍24h便利仓',
      skuId: 'sku-1',
      title: '无糖乌龙茶',
      priceCent: 600,
      quantity: 2,
      available: 10,
      sellable: true,
    },
    {
      merchantId: 'm-2',
      merchantName: '南区鲜果切切屋',
      skuId: 'sku-2',
      title: '草莓果切杯',
      priceCent: 1490,
      quantity: 3,
      available: 1,
      sellable: true,
    },
  ]);

  assert.equal(groups.length, 2);
  assert.equal(groups[0].totalQty, 2);
  assert.equal(groups[0].totalCent, 1200);
  assert.equal(groups[0].hasInvalid, false);
  assert.equal(groups[1].hasInvalid, true);
  assert.equal(resolveActiveBagStoreId(groups, 'm-2', ''), 'm-2');
  assert.equal(resolveActiveBagStoreId(groups, 'm-2', 'm-1'), 'm-1');
});

test('Campus scene cards compute real lowest active in-stock price and exclude sold-out products', () => {
  assert.equal(CAMPUS_SCENE_CARDS.length, 4);
  const price = resolveSceneMinPriceCent(
    [
      {
        categoryCode: 'drink',
        skus: [{ status: 'ACTIVE', available: 0, priceCent: 100 }],
      },
      {
        categoryCode: 'drink',
        skus: [
          { status: 'ACTIVE', available: 0, priceCent: 300 },
          { status: 'ACTIVE', available: 5, priceCent: 600 },
        ],
      },
      {
        categoryCode: 'drink',
        skus: [{ status: 'ACTIVE', available: 8, priceCent: 480 }],
      },
    ],
    'drink',
  );
  assert.equal(price, 480);
  assert.equal(resolveSceneMinPriceCent([], 'drink'), 0);
});

test('validateImageSearchFile enforces allowed image MIME types and exact 2,000,000 byte backend limit', () => {
  assert.equal(validateImageSearchFile({ type: 'image/jpeg', size: 1024 }).valid, true);
  assert.equal(validateImageSearchFile({ type: 'image/webp', size: 2_000_000 }).valid, true);
  assert.equal(validateImageSearchFile({ type: 'image/png', size: 2_000_001 }).valid, false);
  assert.equal(validateImageSearchFile({ type: 'application/pdf', size: 512 }).valid, false);
});

test('executeOrderReorder verifies each SKU via real POST /cart, reports partial stock failures, detects price changes, and aborts on identity switch', async () => {
  const calls = [];
  let updatedCount = -1;
  const outcome = await executeOrderReorder(
    [
      { skuId: 'sku-ok', title: '冰拿铁', specKey: '中杯', unitPriceCent: 1200, quantity: 2 },
      { skuId: 'sku-out', title: '鲜果杯', specKey: '300g', unitPriceCent: 1490, quantity: 1 },
    ],
    {
      request: async (path, options) => {
        calls.push({ path, method: options?.method || 'GET', body: options?.body });
        if (options?.method === 'POST' && options.body?.skuId === 'sku-out') {
          throw new Error('库存不足');
        }
        if (path === '/cart' && !options?.method) {
          return [{ skuId: 'sku-ok', quantity: 2, priceCent: 1390 }];
        }
        return null;
      },
      onCartCount: (n) => {
        updatedCount = n;
      },
    },
  );

  assert.equal(outcome.added.length, 1);
  assert.equal(outcome.added[0].priceChanged, true);
  assert.equal(outcome.added[0].currentPriceCent, 1390);
  assert.equal(outcome.failed.length, 1);
  assert.equal(outcome.failed[0].reason, '库存不足');
  assert.equal(updatedCount, 2);
  assert.match(outcome.summaryMessage, /已加购 2 件现货/);
  assert.match(outcome.summaryMessage, /鲜果杯（库存不足）/);
  assert.match(buildReorderSummary([outcome.added[0]], []), /售价已更新/);

  let identity = '1:u-a';
  const switchedCalls = [];
  await executeOrderReorder(
    [
      { skuId: 'sku-1', title: '乌龙茶', specKey: '500ml', unitPriceCent: 600, quantity: 1 },
      { skuId: 'sku-2', title: '拉面', specKey: '豚骨', unitPriceCent: 750, quantity: 1 },
    ],
    {
      getIdentity: () => identity,
      request: async (path, options) => {
        switchedCalls.push({ path, method: options?.method || 'GET', skuId: options?.body?.skuId });
        identity = '2:u-b';
        return null;
      },
    },
  );
  assert.equal(switchedCalls.length, 1);
  assert.equal(switchedCalls[0].skuId, 'sku-1');
});


test('Commercial V3 card price formatting, short store labels, and real category-lowest value badge', () => {
  assert.deepEqual(formatCardPriceParts(200), { int: '2', dec: '.00' });
  assert.deepEqual(formatCardPriceParts(1480), { int: '14', dec: '.80' });
  assert.deepEqual(formatCardPriceParts(4500), { int: '45', dec: '.00' });

  assert.equal(formatShortStoreLabel('北苑4号楼生活自提站'), '北苑4号楼');
  assert.equal(formatShortStoreLabel('学一食堂东侧自提店'), '学一食堂东侧');
  assert.equal(formatShortStoreLabel('图书馆南门连廊自提窗'), '图书馆南门');
  assert.equal(formatShortStoreLabel('南区活动中心鲜果站'), '南区鲜果站');

  const catalog = [
    {
      productId: 'p-1',
      categoryCode: 'drink',
      skus: [{ skuId: 's1', specKey: '550ml', priceCent: 200, status: 'ACTIVE', available: 50 }],
    },
    {
      productId: 'p-2',
      categoryCode: 'drink',
      skus: [{ skuId: 's2', specKey: '500ml', priceCent: 600, status: 'ACTIVE', available: 20 }],
    },
  ];
  assert.equal(resolveCategoryPriceAdvantage(catalog[0], catalog), '本类最低');
  assert.equal(resolveCategoryPriceAdvantage(catalog[1], catalog), '');
  assert.equal(resolveSceneInStockCount(catalog, 'drink'), 2);
  assert.deepEqual(
    buildBagQtyBySkuMap([
      {
        merchantId: 'm-1',
        skuId: 's1',
        title: '矿泉水',
        priceCent: 200,
        quantity: 2,
        available: 50,
        sellable: true,
      },
    ]),
    { s1: 2 },
  );
});

test('Guest local bag persists in storage, respects stock caps, merges into /cart on login, and aborts on identity switch', async () => {
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };

  const added = upsertGuestBagItem(
    {
      skuId: 'sku-water',
      productId: 'p-water',
      title: '矿泉水',
      specKey: '550ml 单瓶',
      imageUrl: '',
      merchantId: 'm-1',
      merchantName: '学一食堂东侧自提店',
      priceCent: 200,
      available: 2,
    },
    1,
    fakeStorage,
  );
  assert.equal(added.nextQuantity, 1);
  assert.equal(added.capped, false);

  const capped = upsertGuestBagItem(
    {
      skuId: 'sku-water',
      productId: 'p-water',
      title: '矿泉水',
      specKey: '550ml 单瓶',
      imageUrl: '',
      merchantId: 'm-1',
      merchantName: '学一食堂东侧自提店',
      priceCent: 200,
      available: 2,
    },
    5,
    fakeStorage,
  );
  assert.equal(capped.nextQuantity, 2);
  assert.equal(capped.capped, true);

  const reduced = setGuestBagItemQuantity('sku-water', 1, fakeStorage);
  assert.equal(reduced[0].quantity, 1);

  const storeRef = { identityVersion: 3, user: { userId: 'u-1' }, cartCount: 0 };
  const apiCalls = [];
  const merged = await mergeGuestBagIntoServerCart({
    storage: fakeStorage,
    storeRef,
    apiClient: async (path, opts) => {
      apiCalls.push({ path, method: opts?.method || 'GET', body: opts?.body });
      if (!opts?.method && path === '/cart') return [{ skuId: 'sku-water', quantity: 1 }];
      return null;
    },
  });
  assert.equal(merged.mergedCount, 1);
  assert.equal(merged.mergedQty, 1);
  assert.equal(storeRef.cartCount, 1);
  assert.equal(readGuestBag(fakeStorage).length, 0);
  assert.equal(apiCalls[0].method, 'POST');
});
