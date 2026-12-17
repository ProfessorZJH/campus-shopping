import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

globalThis.window = { __CAMPUS_TEST_DEMO__: false, scrollTo() {} };
globalThis.location = { search: '', hash: '' };
globalThis.Vue = {
  reactive: (value) => value,
};

const { computeOrderReminder, normalizePickupCredential, normalizeVerifiedOrderSummary } =
  await import('../src/components/MerchantPickupVerifyPanel.vue');

const {
  canManageMemberRow,
  filterAssignableRoles,
  formatMemberDisplayTitle,
  resolveMemberRoleChange,
  resolveRoleDisplayName,
  validateInviteUsername,
} = await import('../src/components/MerchantTeamPanel.vue');

const {
  clampDetailQuantity,
  computeMagnifierState,
  formatMinPriceLabel,
  normalizeGalleryImages,
  reconcileDetailStateAfterStockRejection,
  resolveDefaultDetailSku,
  resolveGalleryKeyStep,
  resolveGallerySwipeStep,
  resolveMinPriceSku,
  selectSkuWithQuantityReset,
  splitDetailPrice,
  stepGalleryIndex,
} = await import('../src/components/ProductGalleryAndSpecs.vue');

const {
  buildCartMerchantGroups,
  calcCartLineSubtotalCent,
  canMutateCartQuantity,
  isCartCheckoutLocked,
  reconcileCartSelection,
  resolveOrderIdempotencyState,
  selectStoreSkus,
  toggleCartSkuSelection,
} = await import('../src/components/CartMerchantGroupCard.vue');

test('MerchantPickupVerifyPanel normalizes PIN, QR payload, opaque tokens, and verified order cards', () => {
  assert.deepEqual(normalizePickupCredential(' 682 914 '), {
    valid: true,
    token: '682914',
    kind: 'PIN',
    orderIdHint: '',
    error: '',
  });

  assert.deepEqual(normalizePickupCredential('CS1|order-99|secret-token'), {
    valid: true,
    token: 'CS1|order-99|secret-token',
    kind: 'QR_PAYLOAD',
    orderIdHint: 'order-99',
    error: '',
  });

  assert.equal(normalizePickupCredential('CS1||').valid, false);
  assert.equal(normalizePickupCredential('   ').valid, false);
  assert.equal(normalizePickupCredential('682914\ninjected').valid, false);

  assert.deepEqual(normalizePickupCredential('TEST_ONLY_NOT_A_REAL_PICKUP_TOKEN'), {
    valid: true,
    token: 'TEST_ONLY_NOT_A_REAL_PICKUP_TOKEN',
    kind: 'TOKEN',
    orderIdHint: '',
    error: '',
  });

  const summary = normalizeVerifiedOrderSummary({
    orderId: 'o-101',
    status: 'COMPLETED',
    totalCent: 2450,
    pickup: { status: 'CONSUMED', pickupCode: 'A-108' },
    items: [
      { skuId: 's1', title: '无糖乌龙茶', specKey: '冷藏', quantity: 2 },
      { skuId: 's2', title: '中性笔', quantity: 1 },
    ],
  });
  assert.ok(summary);
  assert.equal(summary.orderId, 'o-101');
  assert.equal(summary.pickupCode, 'A-108');
  assert.equal(summary.totalQuantity, 3);
  assert.equal(summary.itemSummary, '无糖乌龙茶（冷藏）×2、中性笔 ×1');
  assert.equal(summary.toastMessage, '极速核销成功（取餐号 A-108）');

  const noCodeSummary = normalizeVerifiedOrderSummary({
    orderId: 'o-102',
    totalCent: 800,
  });
  assert.equal(noCodeSummary?.toastMessage, '极速核销成功');
  assert.equal(normalizeVerifiedOrderSummary(null), null);
  assert.equal(normalizeVerifiedOrderSummary({ totalCent: 100 }), null);

  const now = Date.parse('2026-12-06T12:00:00Z');
  assert.equal(
    computeOrderReminder(
      {
        orderId: 'o1',
        status: 'PENDING_PAYMENT',
        totalCent: 100,
        deadline: '2026-12-06T11:59:00Z',
      },
      now,
    ),
    '付款已超时',
  );
  assert.equal(
    computeOrderReminder(
      {
        orderId: 'o2',
        status: 'PENDING_PAYMENT',
        totalCent: 100,
        deadline: '2026-12-06T12:10:00Z',
      },
      now,
    ),
    '付款即将超时',
  );
  assert.equal(
    computeOrderReminder(
      {
        orderId: 'o3',
        status: 'PAID',
        totalCent: 100,
        pickup: { status: 'READY', expiresAt: '2026-12-06T11:00:00Z' },
      },
      now,
    ),
    '自提凭证已过期',
  );
  assert.equal(
    computeOrderReminder(
      {
        orderId: 'o4',
        status: 'PAID',
        totalCent: 100,
        pickup: { status: 'READY', expiresAt: '2026-12-06T13:00:00Z' },
      },
      now,
    ),
    '',
  );
});

test('MerchantTeamPanel enforces Owner-only guards, role filtering, and server-role restoration', () => {
  const ownerRow = { userId: 'u1', displayName: '店长', role: 'OWNER', status: 'ACTIVE' };
  const activeClerk = { userId: 'u2', displayName: '店员小张', role: 'CLERK', status: 'ACTIVE' };
  const revokedClerk = { userId: 'u3', role: 'CLERK', status: 'REVOKED' };

  assert.equal(canManageMemberRow(ownerRow), false);
  assert.equal(canManageMemberRow(revokedClerk), false);
  assert.equal(canManageMemberRow(activeClerk), true);

  const assignable = filterAssignableRoles([
    { code: 'OWNER', name: '经营者' },
    { code: 'CLERK', name: '店员' },
    { code: 'R001', name: '商品运营' },
  ]);
  assert.deepEqual(
    assignable.map((r) => r.code),
    ['CLERK', 'R001'],
  );

  // 非 Owner 或不可操作时拒绝修改，但仍返回原角色用于恢复 <select>
  assert.deepEqual(
    resolveMemberRoleChange({
      canOwner: false,
      canAct: true,
      member: activeClerk,
      nextRoleCode: 'R001',
    }),
    { allowed: false, restoreRole: 'CLERK', targetRoleCode: 'R001' },
  );

  // 禁止将普通成员提权为 OWNER 或修改无变化角色
  assert.equal(
    resolveMemberRoleChange({
      canOwner: true,
      canAct: true,
      member: activeClerk,
      nextRoleCode: 'OWNER',
    }).allowed,
    false,
  );
  assert.equal(
    resolveMemberRoleChange({
      canOwner: true,
      canAct: true,
      member: activeClerk,
      nextRoleCode: 'CLERK',
    }).allowed,
    false,
  );

  // 允许提交待服务端复验的自定义角色码，同时保留 restoreRole 以便服务端拒绝时回滚界面值
  assert.deepEqual(
    resolveMemberRoleChange({
      canOwner: true,
      canAct: true,
      member: activeClerk,
      nextRoleCode: 'Rtest',
    }),
    { allowed: true, restoreRole: 'CLERK', targetRoleCode: 'Rtest' },
  );

  assert.equal(validateInviteUsername('  ').valid, false);
  assert.equal(validateInviteUsername('a'.repeat(33)).valid, false);
  assert.deepEqual(validateInviteUsername('  clerk_01  '), {
    valid: true,
    username: 'clerk_01',
    error: '',
  });
  assert.equal(formatMemberDisplayTitle(activeClerk), '店员小张 (u2)');
  assert.equal(formatMemberDisplayTitle(revokedClerk), 'u3');
  assert.equal(resolveRoleDisplayName('R001', assignable), '商品运营');
  assert.equal(resolveRoleDisplayName('UNKNOWN', assignable), 'UNKNOWN');
});

test('ProductGalleryAndSpecs preserves minimum price SKU, SKU-switch quantity reset, and gallery bounds', () => {
  assert.deepEqual(splitDetailPrice(1500), { int: '15', dec: '' });
  assert.deepEqual(splitDetailPrice(1250), { int: '12', dec: '.50' });

  const product = {
    productId: 'p1',
    merchantId: 'm1',
    title: '多规格测试商品',
    status: 'PUBLISHED',
    imageUrl: '/media/fallback.png',
    skus: [
      { skuId: 's-inactive', specKey: '停售款', priceCent: 100, status: 'INACTIVE', available: 10 },
      { skuId: 's-empty', specKey: '大包装', priceCent: 600, status: 'ACTIVE', available: 0 },
      { skuId: 's-ok', specKey: '标准装', priceCent: 800, status: 'ACTIVE', available: 5 },
    ],
  };

  assert.equal(resolveDefaultDetailSku(product).skuId, 's-ok');
  assert.equal(resolveMinPriceSku(product)?.skuId, 's-empty');
  assert.equal(formatMinPriceLabel(product), '¥6 起');
  assert.equal(
    formatMinPriceLabel({
      productId: 'p2',
      merchantId: 'm1',
      title: '无有效规格',
      status: 'DRAFT',
      skus: [{ skuId: 'x', specKey: '停用', priceCent: 100, status: 'INACTIVE', available: 5 }],
    }),
    '暂无有效规格',
  );

  assert.deepEqual(selectSkuWithQuantityReset('s-ok'), { chosenSkuId: 's-ok', quantity: 1 });
  assert.equal(clampDetailQuantity(6, 5), 5);
  assert.equal(clampDetailQuantity(120, 200), 99);
  assert.equal(clampDetailQuantity(0, 5), 1);

  // 422/I0001 拒购后不得粗暴将用户正在编辑的数量清回 1：
  // 1) 库存 3 已有 2 再加 2 被拒时，保留用户数量 2（用户可点击“减少”调整为 1）
  assert.deepEqual(
    reconcileDetailStateAfterStockRejection({
      product: {
        productId: 'p-qty',
        merchantId: 'm1',
        title: '库存笔',
        status: 'PUBLISHED',
        skus: [
          { skuId: 's-blue', specKey: '蓝', priceCent: 200, status: 'ACTIVE', available: 0 },
          { skuId: 's-black', specKey: '黑', priceCent: 100, status: 'ACTIVE', available: 3 },
        ],
      },
      chosenSkuId: 's-black',
      quantity: 2,
    }),
    { reloadRequired: false, chosenSkuId: 's-black', quantity: 2 },
  );
  // 2) 用户填 5 件但真实库存降至 2 件时，钳位至真实上限 2（而非硬清回 1）
  assert.deepEqual(
    reconcileDetailStateAfterStockRejection({
      product: {
        productId: 'p-qty',
        merchantId: 'm1',
        title: '库存笔',
        status: 'PUBLISHED',
        skus: [{ skuId: 's-black', specKey: '黑', priceCent: 100, status: 'ACTIVE', available: 2 }],
      },
      chosenSkuId: 's-black',
      quantity: 5,
    }),
    { reloadRequired: false, chosenSkuId: 's-black', quantity: 2 },
  );
  // 3) 商品已下架时要求全量重拉以展示不可售错误状态
  assert.equal(
    reconcileDetailStateAfterStockRejection({
      product: { productId: 'p-qty', merchantId: 'm1', title: '库存笔', status: 'UNPUBLISHED', skus: [] },
      chosenSkuId: 's-black',
      quantity: 2,
    }).reloadRequired,
    true,
  );

  assert.deepEqual(normalizeGalleryImages(product), [{ url: '/media/fallback.png' }]);
  assert.equal(stepGalleryIndex(0, 3, -1), 2);

  // 局部放大镜（Hover Loupe）边界与 1:1 比例映射验证
  const topLeft = computeMagnifierState(0, 0, 400, 400, 2.5);
  assert.equal(topLeft.lensX, 0);
  assert.equal(topLeft.lensY, 0);
  assert.equal(topLeft.lensW, 160);
  assert.equal(topLeft.txPercent, 0);
  assert.equal(topLeft.scalePercent, 250);

  const bottomRight = computeMagnifierState(999, 999, 400, 400, 2.5);
  assert.equal(bottomRight.lensX, 240);
  assert.equal(bottomRight.lensY, 240);
  assert.equal(Number(bottomRight.txPercent.toFixed(1)), -60);
  assert.equal(Number(bottomRight.tyPercent.toFixed(1)), -60);
  assert.equal(stepGalleryIndex(2, 3, 1), 0);
  assert.equal(stepGalleryIndex(0, 1, 1), 0);
  assert.equal(resolveGallerySwipeStep(200, 150, 3), 1);
  assert.equal(resolveGallerySwipeStep(150, 200, 3), -1);
  assert.equal(resolveGallerySwipeStep(150, 170, 3), 0);
  assert.equal(resolveGallerySwipeStep(200, 100, 1), 0);
  assert.equal(resolveGalleryKeyStep('ArrowRight', 0, 3), 1);
  assert.equal(resolveGalleryKeyStep('ArrowLeft', 0, 3), 2);
  assert.equal(resolveGalleryKeyStep('Home', 2, 3), 0);
  assert.equal(resolveGalleryKeyStep('End', 0, 3), 2);
  assert.equal(resolveGalleryKeyStep('ArrowRight', 0, 1), null);
  assert.equal(resolveGalleryKeyStep('Enter', 0, 3), null);
});

test('CartMerchantGroupCard enforces refresh checkout-lock, grouping subtotals, and idempotency key reuse', () => {
  const rows = [
    {
      merchantId: 'm1',
      skuId: 'sku-a',
      title: '测试笔',
      specKey: '黑',
      priceCent: 1200,
      quoteVersion: 1,
      quantity: 2,
      available: 10,
      sellable: true,
    },
    {
      merchantId: 'm1',
      skuId: 'sku-b',
      title: '笔记本',
      specKey: 'A5',
      priceCent: 500,
      quoteVersion: 1,
      quantity: 1,
      available: 5,
      sellable: true,
    },
    {
      merchantId: 'm2',
      skuId: 'sku-c',
      title: '鲜苹果',
      specKey: '份',
      priceCent: 900,
      quoteVersion: 1,
      quantity: 1,
      available: 3,
      sellable: true,
    },
  ];

  assert.equal(calcCartLineSubtotalCent(rows[0]), 2400);
  const groups = buildCartMerchantGroups(rows, 'm1', ['sku-a']);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].total, 2400);
  assert.equal(groups[1].total, 900);

  const switched = selectStoreSkus(rows, 'm2', ['sku-a']);
  assert.equal(switched.merchantId, 'm2');
  assert.ok(switched.checkedSkus.includes('sku-c'));

  const toggled = toggleCartSkuSelection(rows[1], 'm1', ['sku-a']);
  assert.deepEqual(toggled, { merchantId: 'm1', checkedSkus: ['sku-a', 'sku-b'] });

  const reconciled = reconcileCartSelection(rows.slice(2), 'm1', ['sku-a']);
  assert.deepEqual(reconciled, { merchantId: 'm2', checkedSkus: ['sku-c'] });

  // 刷新期间锁定提交订单与加减修改
  assert.equal(isCartCheckoutLocked({ loading: true, busy: false, selectedCount: 2 }), true);
  assert.equal(isCartCheckoutLocked({ loading: false, busy: true, selectedCount: 2 }), true);
  assert.equal(isCartCheckoutLocked({ loading: false, busy: false, selectedCount: 0 }), true);
  assert.equal(isCartCheckoutLocked({ loading: false, busy: false, selectedCount: 2 }), false);
  assert.equal(canMutateCartQuantity(rows[0], 1, { loading: true }).allowed, false);
  assert.equal(canMutateCartQuantity(rows[0], 9, {}).allowed, false); // 2 + 9 > available(10)
  assert.deepEqual(canMutateCartQuantity(rows[0], 1, {}), { allowed: true, nextQuantity: 3 });

  // 未知结果同内容重试沿用同一幂等键；修改数量后生成新幂等键
  let seq = 0;
  const nextKey = () => `idem-${++seq}`;
  const first = resolveOrderIdempotencyState(
    '',
    '',
    { merchantId: 'm1', items: [{ skuId: 'sku-a', quantity: 1 }] },
    nextKey,
  );
  assert.equal(first.key, 'idem-1');

  const retriedSame = resolveOrderIdempotencyState(
    first.key,
    first.fingerprint,
    { merchantId: 'm1', items: [{ skuId: 'sku-a', quantity: 1 }] },
    nextKey,
  );
  assert.equal(retriedSame.key, 'idem-1');

  const changedQty = resolveOrderIdempotencyState(
    retriedSame.key,
    retriedSame.fingerprint,
    { merchantId: 'm1', items: [{ skuId: 'sku-a', quantity: 2 }] },
    nextKey,
  );
  assert.equal(changedQty.key, 'idem-2');
});
