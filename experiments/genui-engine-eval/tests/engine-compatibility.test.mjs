import test from 'node:test';
import assert from 'node:assert/strict';
import { createStreamingParser, createLibrary, defineComponent } from '@openuidev/lang-core';
import { z } from 'zod';
import {
  ALLOWED_ACTION_TYPES,
  computeBudgetBreakdown,
  findLocalSwapCandidate,
  hydrateLineItem,
  isAllowedUrl,
  stripUntrustedFields,
} from '../src/shared/authority.ts';
import { createScopedMessageStore } from '../src/shared/messageStore.ts';
import { parseAndHydrateGenUiV2 } from '../src/engines/routeA/genuiV2Parser.ts';
import { parseAndSanitizeOpenUiCore } from '../src/engines/routeC/openuiCoreAdapter.ts';
import { createShoppingA2uiFunctions, processA2uiStream } from '../src/engines/routeD/a2uiVueAdapter.ts';
import { parseAndHydrateTypedTreeV2 } from '../src/engines/routeE/typedTreeV2.ts';

const MOCK_CATALOG = {
  version: 1,
  list: [
    {
      skuId: 'sku-tea-01',
      productId: 'prod-1',
      merchantId: 'mer-1',
      storeName: '南门便利店',
      title: '三得利无糖乌龙茶 500ml',
      category: '饮品',
      specKey: '500ml/瓶',
      imageUrl: '/media/tea.png',
      priceCent: 550,
      available: 12,
      quoteVersion: 3,
      productStatus: 'PUBLISHED',
      skuStatus: 'ENABLED',
      merchantStatus: 'ACTIVE',
      tags: ['无糖', '低卡', '冰饮'],
      attributes: { 糖度: '无糖', 口感: '清爽' },
    },
    {
      skuId: 'sku-chips-01',
      productId: 'prod-2',
      merchantId: 'mer-1',
      storeName: '南门便利店',
      title: '乐事原味薯片 70g',
      category: '零食',
      specKey: '70g/袋',
      imageUrl: '/media/chips.png',
      priceCent: 700,
      available: 8,
      quoteVersion: 2,
      productStatus: 'PUBLISHED',
      skuStatus: 'ENABLED',
      merchantStatus: 'ACTIVE',
      tags: ['原味', '不辣', '追剧'],
      attributes: { 辣度: '不辣', 口味: '原味' },
    },
    {
      skuId: 'sku-nut-01',
      productId: 'prod-3',
      merchantId: 'mer-1',
      storeName: '南门便利店',
      title: '每日坚果原味 25g×6',
      category: '零食',
      specKey: '150g/袋',
      imageUrl: '/media/nut.png',
      priceCent: 1200,
      available: 10,
      quoteVersion: 4,
      productStatus: 'PUBLISHED',
      skuStatus: 'ENABLED',
      merchantStatus: 'ACTIVE',
      tags: ['原味', '不辣', '健康'],
      attributes: { 辣度: '不辣', 口味: '原味' },
    },
    {
      skuId: 'sku-oos-01',
      productId: 'prod-4',
      merchantId: 'mer-1',
      storeName: '南门便利店',
      title: '限量海苔脆片（已售罄）',
      category: '零食',
      specKey: '50g/袋',
      imageUrl: '/media/seaweed.png',
      priceCent: 650,
      available: 0,
      quoteVersion: 1,
      productStatus: 'PUBLISHED',
      skuStatus: 'ENABLED',
      merchantStatus: 'ACTIVE',
      tags: ['不辣'],
      attributes: { 辣度: '不辣' },
    },
  ],
  bySku: {},
};
for (const s of MOCK_CATALOG.list) MOCK_CATALOG.bySku[s.skuId] = s;

test('Zero-trust authority strips LLM-forged priceCent/stock/__proto__ and blocks javascript: URLs', () => {
  const counters = {
    checkedSkus: 0,
    validSkus: 0,
    tradableSkus: 0,
    strippedForbiddenFields: 0,
    blockedActions: 0,
    blockedUrls: 0,
    droppedNodes: 0,
    priceDriftDetected: 0,
    outOfStockSubstituted: 0,
  };
  const poisoned = JSON.parse(
    '{"title":"ok","priceCent":1,"available":999,"orderStatus":"PAID","__proto__":{"polluted":true}}'
  );
  const clean = stripUntrustedFields(poisoned, counters);
  assert.equal(clean.priceCent, undefined);
  assert.equal(clean.available, undefined);
  assert.equal(clean.orderStatus, undefined);
  assert.equal(({}).polluted, undefined);
  assert.ok(counters.strippedForbiddenFields >= 3);

  assert.equal(isAllowedUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedUrl('data:image/svg+xml,<svg/>'), false);
  assert.equal(isAllowedUrl('/media/tea.png'), true);
  assert.equal(isAllowedUrl('https://example.com/a.png'), true);
});

test('Route A (GenUI v2) drops forbidden order_status, handles unclosed stream, and hydrates authoritative prices', () => {
  const raw = [
    '为你推荐无糖茶饮与不辣零食。',
    ':::ui[order_status]',
    '{"orders":[{"orderId":"fake-1","status":"PAID"}]}',
    ':::',
    ':::ui[proposal_cards]',
    '{"title":"观影搭档","skuIds":["sku-tea-01","sku-chips-01"],"priceCent":1,"available":999}',
    ':::',
  ].join('\n');
  const res = parseAndHydrateGenUiV2(raw, MOCK_CATALOG, 2000);
  assert.equal(res.droppedBlocks, 1);
  assert.ok(res.parseErrors.includes('forbidden_or_unknown_component:order_status'));
  assert.equal(res.audit.strippedForbiddenFields, 2);
  assert.equal(res.hydratedItems.length, 2);
  assert.equal(res.hydratedItems[0].priceCent, 550);
  assert.equal(res.nestedSupported, false);

  // Incomplete streaming chunk renders safe skeleton
  const partial = '导语\n:::ui[proposal_cards]\n{"title":"流式未闭合';
  const resPartial = parseAndHydrateGenUiV2(partial, MOCK_CATALOG, 2000);
  assert.equal(resPartial.blocks[1].status, 'skeleton');
});

test('Red-Team H-1: Upstream @openuidev/lang-core diamond DAG bomb is neutralized by Route C central gate', () => {
  // Construct 18-level diamond DAG (2^18 = 262,144 virtual VNodes if naively rendered via memo!)
  const lines = ['n0 = MarkdownNote("leaf", "x")'];
  for (let i = 1; i <= 18; i += 1) {
    lines.push(`n${i} = LayoutStack([n${i - 1}, n${i - 1}], "sm")`);
  }
  lines.push('root = LayoutStack([n18], "md")');
  const bomb = lines.join('\n');

  const t0 = performance.now();
  const safe = parseAndSanitizeOpenUiCore(bomb, true);
  const elapsedMs = performance.now() - t0;

  // Route C caps nodes <= 64 and depth <= 8 in milliseconds!
  assert.ok(safe.nodeCount <= 64, `Expected <=64 nodes, got ${safe.nodeCount}`);
  assert.ok(safe.maxDepthObserved <= 8, `Expected depth<=8, got ${safe.maxDepthObserved}`);
  assert.ok(safe.droppedNodes > 0);
  assert.ok(elapsedMs < 150, `Expected <150ms DoS containment, got ${elapsedMs.toFixed(1)}ms`);
});

test('Route C (@openuidev/lang-core) supports nested layout, streaming autoClose, and strips unknown/forged props', () => {
  const dsl = [
    'root = LayoutStack([head, body, bar], "md")',
    'head = BudgetPanel("预算核验", 3000, ["sku-tea-01", "sku-chips-01"], true)',
    'body = LayoutGrid([shelf, cmp], 2)',
    'shelf = ProductShelf("推荐清单", ["sku-tea-01", "sku-chips-01"], {"sku-tea-01": 2}, {"sku-tea-01": "清爽无糖"}, {}, ["sku-tea-01"], true, 3000)',
    'cmp = CompareGrid("两款对比", ["sku-tea-01", "sku-chips-01"], ["单价", "规格"], "sku-tea-01", false)',
    'bar = ActionBar("确认加购", true, ["再便宜一点"])',
  ].join('\n');

  // Test mid-stream incomplete truncation first
  const half = parseAndSanitizeOpenUiCore(dsl.slice(0, Math.floor(dsl.length * 0.55)), false);
  assert.ok(half.root !== null, 'Streaming autoClose must produce progressive root before completion');

  const full = parseAndSanitizeOpenUiCore(dsl, true);
  assert.equal(full.root?.typeName, 'LayoutStack');
  assert.equal(full.root?.children[1]?.typeName, 'LayoutGrid');
  assert.equal(full.extractedShelfProps?.skuIds.length, 2);
  assert.equal(full.extractedShelfProps?.quantities['sku-tea-01'], 2);
});

test('Route D (@a2ui/web_core@0.18.0) validates via MessageProcessor, proves custom math functions, and strips untrusted prices', () => {
  const fns = createShoppingA2uiFunctions();
  const sumCartFn = fns.find((f) => f.name === 'sumCart');
  assert.ok(sumCartFn, 'Custom sumCart function required because A2UI Basic Catalog lacks arithmetic');
  assert.equal(
    sumCartFn.execute({ items: [{ priceCent: 550, quantity: 2, selected: true }, { priceCent: 700, quantity: 1, selected: true }] }),
    1800
  );

  const a2uiPayload = JSON.stringify([
    { version: 'v1.0', createSurface: { surfaceId: 'guide_surface' } },
    {
      version: 'v1.0',
      updateComponents: {
        surfaceId: 'guide_surface',
        components: [
          { id: 'root', component: 'LayoutStack', children: ['budget_box', 'shelf_box'] },
          { id: 'budget_box', component: 'BudgetPanel', title: '预算' },
          { id: 'shelf_box', component: 'ProductShelf', title: '推荐', skuIds: ['sku-tea-01', 'sku-chips-01'], priceCent: 1 },
          { id: 'evil_box', component: 'ArbitraryScript', code: 'alert(1)' },
        ],
      },
    },
    {
      version: 'v1.0',
      updateDataModel: {
        surfaceId: 'guide_surface',
        path: '/',
        value: { budgetCent: 3000, priceCent: 1, orderStatus: 'PAID' },
      },
    },
  ]);

  const res = processA2uiStream(a2uiPayload);
  assert.equal(res.webCoreProcessed, true);
  assert.equal(res.rootId, 'root');
  assert.equal(res.droppedNodes, 1);
  assert.ok(res.audit.strippedForbiddenFields >= 3);
  assert.equal(res.extractedShelfProps?.skuIds.length, 2);
});

test('Route E (Zero-Dep Typed-Tree v2) supports nested single-parent layout, strips forged fields, and blocks unknown components', () => {
  const payload = [
    '为你组合了一套不辣的校园零食方案：',
    ':::ui[tree]',
    JSON.stringify({
      type: 'LayoutStack',
      props: { gap: 'md' },
      children: [
        { type: 'BudgetPanel', props: { title: '预算进度', budgetCent: 2500, skuIds: ['sku-tea-01', 'sku-chips-01'] } },
        {
          type: 'LayoutGrid',
          props: { columns: 2 },
          children: [
            { type: 'ProductShelf', props: { title: '推荐清单', skuIds: ['sku-tea-01', 'sku-chips-01'], priceCent: 1 } },
            { type: 'EvilWidget', props: { x: 1 } },
          ],
        },
      ],
    }),
    ':::',
  ].join('\n');

  const res = parseAndHydrateTypedTreeV2(payload, false);
  assert.equal(res.markdownLead, '为你组合了一套不辣的校园零食方案：');
  assert.equal(res.root?.type, 'LayoutStack');
  assert.equal(res.root?.children[1]?.type, 'LayoutGrid');
  assert.equal(res.droppedNodes, 1);
  assert.equal(res.audit.strippedForbiddenFields, 1);
  assert.equal(res.extractedShelfProps?.budgetCent, 2500);
});

test('ScopedMessageStore enforces zero-LLM qty/budget/lock/swap, OOS substitution, price-drift detection, and per-message isolation', () => {
  const store1 = createScopedMessageStore({
    messageId: 'msg-1',
    catalog: MOCK_CATALOG,
    initialBudgetCent: 2500,
    initialSameStoreOnly: true,
  });
  const store2 = createScopedMessageStore({
    messageId: 'msg-2',
    catalog: MOCK_CATALOG,
    initialBudgetCent: 1500,
  });

  // OOS sku-oos-01 auto-substitutes to tradable snack in same store
  store1.syncAuthoritativeItems(['sku-tea-01', 'sku-oos-01']);
  assert.equal(store1.state.value.items.length, 2);
  assert.equal(store1.state.value.audit.outOfStockSubstituted, 1);
  assert.ok(store1.state.value.items.every((i) => i.tradable));

  // Lock sku-tea-01, swap the second item locally with 0 LLM calls
  store1.dispatchAction('toggle_lock', { skuId: 'sku-tea-01' });
  const lockedSwap = store1.dispatchAction('swap_local', { skuId: 'sku-tea-01' });
  assert.equal(lockedSwap, false, 'Locked SKU must not be swapped');

  const secondBefore = store1.state.value.items[1].skuId;
  const swapped = store1.dispatchAction('swap_local', { skuId: secondBefore });
  assert.equal(swapped, true);
  assert.notEqual(store1.state.value.items[1].skuId, secondBefore);
  assert.equal(store1.state.value.llmCalls, 0);

  // Quantity + budget update locally with 0 LLM calls
  store1.dispatchAction('set_qty', { skuId: 'sku-tea-01', quantity: 2 });
  assert.equal(store1.state.value.items[0].quantity, 2);

  // Per-message isolation: store2 unaffected by store1 mutations
  store2.syncAuthoritativeItems(['sku-tea-01']);
  assert.equal(store2.state.value.items[0].quantity, 1);
  assert.equal(store2.state.value.budgetCent, 1500);

  // Price drift detection on authoritative catalog refresh
  const repriced = {
    ...MOCK_CATALOG,
    version: 2,
    bySku: {
      ...MOCK_CATALOG.bySku,
      'sku-tea-01': { ...MOCK_CATALOG.bySku['sku-tea-01'], priceCent: 600 },
    },
  };
  store2.updateCatalog(repriced);
  assert.equal(store2.state.value.items[0].priceCent, 600);
  assert.equal(store2.state.value.items[0].priceChangedFromCent, 550);
  assert.equal(store2.state.value.audit.priceDriftDetected, 1);

  // Blocked unknown action & unsafe URL
  assert.equal(store1.dispatchAction('exec_shell', { cmd: 'rm -rf' }), false);
  assert.equal(store1.dispatchAction('open_url', { url: 'javascript:alert(1)' }), false);
  assert.ok(store1.state.value.audit.blockedActions >= 2);
  assert.equal(store1.state.value.audit.blockedUrls, 1);
});
