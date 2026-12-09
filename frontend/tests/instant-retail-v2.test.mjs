import test from 'node:test';
import assert from 'node:assert/strict';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

globalThis.window = { __CAMPUS_TEST_DEMO__: false, scrollTo() {} };
globalThis.location = { search: '', hash: '' };
globalThis.Vue = { reactive: (value) => value };

const { groupPickupBagByStore, resolveActiveBagStoreId } =
  await import('../src/components/HomePickupBag.vue');
const { CAMPUS_SCENE_CARDS, resolveSceneMinPriceCent } =
  await import('../src/components/HomeDiscoveryBanner.vue');
const { validateImageSearchFile } = await import('../src/components/HomeImageSearchModal.vue');
const { buildReorderSummary, executeOrderReorder } = await import('../src/services/reorder.ts');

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
