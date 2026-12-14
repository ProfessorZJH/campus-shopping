import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

globalThis.window = { __CAMPUS_TEST_DEMO__: false, scrollTo() {} };
globalThis.location = { search: '', hash: '' };
globalThis.Vue = { reactive: (value) => value };

const { reconcileCartSelection, toggleCartSkuSelection } =
  await import('../src/components/CartMerchantGroupCard.vue');
const {
  isOrderAfterSaleActive,
  matchesOrderTab,
  countPendingPickupOrders,
  selectHeroPickupOrder,
  canOpenHeroQrModal,
  resolveHeroQrPayload,
} = await import('../src/pages/Orders.vue');
const {
  resolveOrderCardStatusText,
  resolveOrderStatusTone,
  resolveOrderCardActionText,
  isOrderCtaUrgent,
} = await import('../src/components/OrderDetailCard.vue');
const { selectCardSku } = await import('../src/pages/Home.vue');

test('reconcileCartSelection preserves user-unchecked SKUs on +/- mutations and reloads while auto-checking genuinely new SKUs', () => {
  const rows = [
    {
      merchantId: 'm1',
      skuId: 'sku-a',
      title: '无糖乌龙茶',
      specKey: '500ml',
      priceCent: 600,
      quantity: 2,
      available: 10,
      sellable: true,
    },
    {
      merchantId: 'm1',
      skuId: 'sku-b',
      title: '鲜果切杯',
      specKey: '300g',
      priceCent: 1490,
      quantity: 1,
      available: 5,
      sellable: true,
    },
  ];

  // 用户手动取消勾选 sku-b 后，点击 sku-a 的 +/- 重新加载购物车，sku-b 必须保持未勾选
  const afterQtyMutation = reconcileCartSelection(rows, 'm1', ['sku-a'], ['sku-a', 'sku-b']);
  assert.deepEqual(afterQtyMutation, { merchantId: 'm1', checkedSkus: ['sku-a'] });

  // 即使不传 knownSkuIds，同一门店已有部分勾选时也不得自动把未勾选 SKU 加回
  const withoutKnown = reconcileCartSelection(rows, 'm1', ['sku-a']);
  assert.deepEqual(withoutKnown, { merchantId: 'm1', checkedSkus: ['sku-a'] });

  // 用户主动取消勾选全部已知 SKU 后，刷新仍保持空选
  const allUnchecked = reconcileCartSelection(rows, 'm1', [], ['sku-a', 'sku-b']);
  assert.deepEqual(allUnchecked, { merchantId: 'm1', checkedSkus: [] });

  // 仅当门店中出现从未见过的新增 SKU 时，才自动勾选新 SKU，同时保留原未勾选 SKU 的取消状态
  const withNewSku = reconcileCartSelection(
    [
      ...rows,
      {
        merchantId: 'm1',
        skuId: 'sku-new',
        title: '全麦吐司',
        specKey: '袋装',
        priceCent: 850,
        quantity: 1,
        available: 6,
        sellable: true,
      },
    ],
    'm1',
    ['sku-a'],
    ['sku-a', 'sku-b'],
  );
  assert.deepEqual(withNewSku, { merchantId: 'm1', checkedSkus: ['sku-a', 'sku-new'] });

  // 首次进入购物车（无历史门店/选中态）时默认选中首店全部 SKU
  const initial = reconcileCartSelection(rows, '', [], []);
  assert.deepEqual(initial, { merchantId: 'm1', checkedSkus: ['sku-a', 'sku-b'] });
});

test('toggleCartSkuSelection switches active merchant cleanly with clicked SKU checked even if previously in checkedSkus', () => {
  // 当前激活门店为 m1，点击 m2 的 sku-c（即便 sku-c 此前残留在 checkedSkus 中），必须切换到 m2 且选中 sku-c
  const switchedWithResidue = toggleCartSkuSelection({ merchantId: 'm2', skuId: 'sku-c' }, 'm1', [
    'sku-a',
    'sku-c',
  ]);
  assert.deepEqual(switchedWithResidue, { merchantId: 'm2', checkedSkus: ['sku-c'] });

  // 当前激活门店为 m1，点击 m2 的未选 sku-d，切换至 m2 且选中 sku-d
  const switchedFresh = toggleCartSkuSelection({ merchantId: 'm2', skuId: 'sku-d' }, 'm1', [
    'sku-a',
  ]);
  assert.deepEqual(switchedFresh, { merchantId: 'm2', checkedSkus: ['sku-d'] });

  // 同门店正常勾选与取消勾选
  assert.deepEqual(toggleCartSkuSelection({ merchantId: 'm1', skuId: 'sku-b' }, 'm1', ['sku-a']), {
    merchantId: 'm1',
    checkedSkus: ['sku-a', 'sku-b'],
  });
  assert.deepEqual(
    toggleCartSkuSelection({ merchantId: 'm1', skuId: 'sku-a' }, 'm1', ['sku-a', 'sku-b']),
    {
      merchantId: 'm1',
      checkedSkus: ['sku-b'],
    },
  );
});

test('Orders hero pickup guard excludes active after-sale orders and blocks QR modal for WAIT_PREP while preferring signed qrPayload', () => {
  const refundRequestedOrder = {
    orderId: 'ord-refund-req',
    status: 'PAID',
    pickup: { status: 'READY', pickupCode: 'A-105' },
    afterSale: { status: 'REQUESTED' },
  };
  const disputedOrder = {
    orderId: 'ord-disputed',
    status: 'PAID',
    pickup: { status: 'READY', pickupCode: 'A-106' },
    afterSale: { status: 'DISPUTED' },
  };
  const waitPrepOrder = {
    orderId: 'ord-wait-prep',
    status: 'PAID',
    pickup: { status: 'WAIT_PREP', pickupCode: 'A-107' },
    afterSale: null,
  };
  const readyOrder = {
    orderId: 'ord-ready',
    status: 'PAID',
    pickup: { status: 'READY', pickupCode: 'A-108' },
    afterSale: null,
  };

  assert.equal(isOrderAfterSaleActive(refundRequestedOrder), true);
  assert.equal(isOrderAfterSaleActive(disputedOrder), true);
  assert.equal(isOrderAfterSaleActive(waitPrepOrder), false);

  // 仅包含售后中的已支付订单时，不展示置顶自提大卡片且禁止打开二维码弹窗
  assert.equal(
    selectHeroPickupOrder([refundRequestedOrder, disputedOrder], { detailId: null, tab: 'ALL' }),
    null,
  );
  assert.equal(canOpenHeroQrModal(refundRequestedOrder), false);
  assert.equal(canOpenHeroQrModal(disputedOrder), false);

  // WAIT_PREP 订单可作为备货提示展示，但严禁打开有效扫码弹窗
  const prepHero = selectHeroPickupOrder([refundRequestedOrder, waitPrepOrder], {
    detailId: null,
    tab: 'ALL',
  });
  assert.equal(prepHero?.orderId, 'ord-wait-prep');
  assert.equal(canOpenHeroQrModal(prepHero), false);

  // 存在无售后的 READY 订单时优先置顶，且允许打开扫码弹窗并优先使用签名 qrPayload
  const readyHero = selectHeroPickupOrder([refundRequestedOrder, waitPrepOrder, readyOrder], {
    detailId: null,
    tab: 'PAID',
  });
  assert.equal(readyHero?.orderId, 'ord-ready');
  assert.equal(canOpenHeroQrModal(readyHero), true);
  assert.equal(
    resolveHeroQrPayload(
      readyOrder,
      { orderId: 'ord-ready', pickupCode: 'A-108', qrPayload: 'CS1|ord-ready|signed-token' },
      'A-108',
    ),
    'CS1|ord-ready|signed-token',
  );
  assert.equal(resolveHeroQrPayload(readyOrder, null, 'A-108'), 'A-108');
});

test('OrderDetailCard displays explicit refund/after-sale status labels and suppresses pickup urgency', () => {
  const fallback = (s) => `FALLBACK:${s}`;

  assert.equal(
    resolveOrderCardStatusText(
      { status: 'PAID', pickup: { status: 'READY' }, afterSale: { status: 'REQUESTED' } },
      fallback,
    ),
    '退款处理中',
  );
  assert.equal(
    resolveOrderCardStatusText(
      { status: 'PAID', pickup: { status: 'READY' }, afterSale: { status: 'DISPUTED' } },
      fallback,
    ),
    '争议裁决中',
  );
  assert.equal(
    resolveOrderCardStatusText(
      { status: 'PAID', pickup: null, afterSale: { status: 'APPROVED' } },
      fallback,
    ),
    '已退款',
  );
  assert.equal(
    resolveOrderCardStatusText(
      { status: 'REFUNDED', pickup: null, afterSale: { status: 'REFUNDED' } },
      fallback,
    ),
    '已退款',
  );
  assert.equal(
    resolveOrderCardStatusText(
      { status: 'PAID', pickup: { status: 'WAIT_PREP' }, afterSale: { status: 'REJECTED' } },
      fallback,
    ),
    '退款已驳回（可申诉）',
  );

  assert.equal(resolveOrderStatusTone('PAID', 'REQUESTED'), 'warn');
  assert.equal(resolveOrderStatusTone('PAID', 'DISPUTED'), 'warn');
  assert.equal(resolveOrderStatusTone('PAID', 'APPROVED'), 'muted');
  assert.equal(
    resolveOrderCardActionText({
      status: 'PAID',
      pickup: { status: 'READY' },
      afterSale: { status: 'REQUESTED' },
    }),
    '查看详情',
  );
  assert.equal(
    isOrderCtaUrgent({
      status: 'PAID',
      pickup: { status: 'READY' },
      afterSale: { status: 'REQUESTED' },
    }),
    false,
  );
});

test('Home selectCardSku prefers in-stock ACTIVE SKU before falling back to cheaper out-of-stock SKU', () => {
  const product = {
    productId: 'p-1',
    skus: [
      { skuId: 's-out', specKey: '小瓶', priceCent: 400, status: 'ACTIVE', available: 0 },
      { skuId: 's-ok-high', specKey: '大瓶', priceCent: 900, status: 'ACTIVE', available: 8 },
      { skuId: 's-ok-low', specKey: '中瓶', priceCent: 650, status: 'ACTIVE', available: 3 },
      { skuId: 's-off', specKey: '停售', priceCent: 200, status: 'INACTIVE', available: 10 },
    ],
  };

  assert.equal(selectCardSku(product)?.skuId, 's-ok-low');
  assert.equal(selectCardSku(product, { minPriceCent: 700 })?.skuId, 's-ok-high');

  const allSoldOut = {
    productId: 'p-2',
    skus: [
      { skuId: 's-1', specKey: '标准', priceCent: 500, status: 'ACTIVE', available: 0 },
      { skuId: 's-2', specKey: '加大', priceCent: 800, status: 'ACTIVE', available: 0 },
    ],
  };
  assert.equal(selectCardSku(allSoldOut)?.skuId, 's-1');
});

test('Orders matchesOrderTab keeps refund-pending PAID orders visible in REFUNDED tab and countPendingPickupOrders excludes active after-sale orders', () => {
  const refundRequested = {
    orderId: 'ord-as-req',
    status: 'PAID',
    afterSale: { status: 'REQUESTED' },
  };
  const disputed = {
    orderId: 'ord-as-disputed',
    status: 'PAID',
    afterSale: { status: 'DISPUTED' },
  };
  const rejected = {
    orderId: 'ord-as-rejected',
    status: 'PAID',
    afterSale: { status: 'REJECTED' },
  };
  const refunded = {
    orderId: 'ord-refunded',
    status: 'REFUNDED',
    afterSale: null,
  };
  const normalPaid = {
    orderId: 'ord-paid',
    status: 'PAID',
    afterSale: null,
  };
  const completed = {
    orderId: 'ord-completed',
    status: 'COMPLETED',
    afterSale: null,
  };

  // 退款/售后 tab 必须包含状态为 REFUNDED 以及已支付但带售后记录（如 REQUESTED/DISPUTED/REJECTED）的订单
  assert.equal(matchesOrderTab(refundRequested, 'REFUNDED'), true);
  assert.equal(matchesOrderTab(disputed, 'REFUNDED'), true);
  assert.equal(matchesOrderTab(rejected, 'REFUNDED'), true);
  assert.equal(matchesOrderTab(refunded, 'REFUNDED'), true);
  assert.equal(matchesOrderTab(normalPaid, 'REFUNDED'), false);
  assert.equal(matchesOrderTab(completed, 'REFUNDED'), false);

  // ALL 与其它精确状态 tab 行为保持一致
  assert.equal(matchesOrderTab(refundRequested, 'ALL'), true);
  assert.equal(matchesOrderTab(normalPaid, 'PAID'), true);
  assert.equal(matchesOrderTab(refunded, 'PAID'), false);
  assert.equal(matchesOrderTab(null, 'REFUNDED'), false);

  // 待取货徽标计数排除售后中订单（REQUESTED/DISPUTED），但保留正常 PAID 及已驳回可继续自提订单
  const mixedOrders = [refundRequested, disputed, rejected, normalPaid, refunded, completed];
  assert.equal(countPendingPickupOrders(null, mixedOrders), 2);
  assert.equal(
    countPendingPickupOrders({ items: [refundRequested, disputed, normalPaid], total: 3 }),
    1,
  );
  assert.equal(countPendingPickupOrders({ items: [refundRequested, normalPaid], total: 5 }), 4);
});

test('Home.vue declares hasActiveSearch before any immediate: true watcher referencing it (no TDZ ReferenceError)', () => {
  const homeSource = readFileSync(new URL('../src/pages/Home.vue', import.meta.url), 'utf8');
  const scriptMatch = /<script[^>]*>([\s\S]*?)<\/script>/i.exec(homeSource);
  assert.ok(scriptMatch, 'Home.vue must contain a <script> block');
  const script = scriptMatch[1];

  const declIdx = script.indexOf('const hasActiveSearch = computed(');
  assert.ok(declIdx >= 0, 'Home.vue must declare const hasActiveSearch = computed(...)');

  const immediateWatcherRegex = /watch\s*\([\s\S]*?\{\s*immediate:\s*true\s*\}\s*,?\s*\)/g;
  const immediateWatchers = [...script.matchAll(immediateWatcherRegex)];
  assert.ok(immediateWatchers.length > 0, 'Home.vue should have immediate: true watchers');

  const watchersUsingHasActiveSearch = immediateWatchers.filter((m) =>
    m[0].includes('hasActiveSearch'),
  );
  assert.ok(
    watchersUsingHasActiveSearch.length > 0,
    'Expected at least one immediate: true watcher referencing hasActiveSearch',
  );
  for (const watcher of watchersUsingHasActiveSearch) {
    assert.ok(
      declIdx < watcher.index,
      `hasActiveSearch declaration (offset ${declIdx}) must precede immediate watcher (offset ${watcher.index})`,
    );
  }

  for (const usage of script.matchAll(/\bhasActiveSearch\.value\b/g)) {
    assert.ok(
      declIdx < usage.index,
      `hasActiveSearch.value usage (offset ${usage.index}) must not appear before declaration (offset ${declIdx})`,
    );
  }
});
