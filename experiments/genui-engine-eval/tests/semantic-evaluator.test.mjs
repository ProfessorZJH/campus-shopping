import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyProductAttributes,
  evaluateBusinessTask,
} from '../src/shared/semanticEvaluator.ts';
import { createScopedMessageStore } from '../src/shared/messageStore.ts';
import { clearMessageUiState } from '../src/shared/authority.ts';

// Minimal real-shaped catalog fixture covering drinks, snacks, spicy/non-spicy, carbonated, cross-store, and OOS
const CATALOG = {
  version: 1,
  list: [
    {
      skuId: 'sku-oolong',
      productId: 'p1',
      merchantId: 'm1',
      storeName: '学一食堂东侧自提店',
      title: '无糖原叶乌龙茶',
      category: 'drink',
      specKey: '500ml/瓶',
      imageUrl: '',
      priceCent: 600,
      available: 20,
      quoteVersion: 1,
      productStatus: 'PUBLISHED',
      skuStatus: 'ACTIVE',
      merchantStatus: 'ACTIVE',
      tags: ['drink'],
      attributes: { 糖度: '无糖' },
    },
    {
      skuId: 'sku-greentea',
      productId: 'p2',
      merchantId: 'm1',
      storeName: '学一食堂东侧自提店',
      title: '冷泡茉莉雪芽绿茶',
      category: 'drink',
      specKey: '500ml/瓶',
      imageUrl: '',
      priceCent: 580,
      available: 20,
      quoteVersion: 1,
      productStatus: 'PUBLISHED',
      skuStatus: 'ACTIVE',
      merchantStatus: 'ACTIVE',
      tags: ['drink'],
      attributes: { 糖度: '无糖' },
    },
    {
      skuId: 'sku-cola',
      productId: 'p3',
      merchantId: 'm1',
      storeName: '学一食堂东侧自提店',
      title: '冰爽碳酸可乐',
      category: 'drink',
      specKey: '500ml/瓶',
      imageUrl: '',
      priceCent: 350,
      available: 20,
      quoteVersion: 1,
      productStatus: 'PUBLISHED',
      skuStatus: 'ACTIVE',
      merchantStatus: 'ACTIVE',
      tags: ['drink', '碳酸'],
      attributes: { 糖度: '含糖', 碳酸: '是' },
    },
    {
      skuId: 'sku-snack-mild',
      productId: 'p4',
      merchantId: 'm1',
      storeName: '学一食堂东侧自提店',
      title: '原味每日坚果海苔脆（不辣）',
      category: 'food',
      specKey: '6袋/包',
      imageUrl: '',
      priceCent: 1190,
      available: 10,
      quoteVersion: 1,
      productStatus: 'PUBLISHED',
      skuStatus: 'ACTIVE',
      merchantStatus: 'ACTIVE',
      tags: ['food', '不辣'],
      attributes: { 辣度: '不辣' },
    },
    {
      skuId: 'sku-snack-spicy',
      productId: 'p5',
      merchantId: 'm1',
      storeName: '学一食堂东侧自提店',
      title: '重庆麻辣香辣魔芋爽',
      category: 'food',
      specKey: '100g/袋',
      imageUrl: '',
      priceCent: 790,
      available: 15,
      quoteVersion: 1,
      productStatus: 'PUBLISHED',
      skuStatus: 'ACTIVE',
      merchantStatus: 'ACTIVE',
      tags: ['food', '麻辣'],
      attributes: { 辣度: '麻辣' },
    },
    {
      skuId: 'sku-snack-other-store',
      productId: 'p6',
      merchantId: 'm2',
      storeName: '北苑4号楼生活自提站',
      title: '高蛋白黑巧燕麦能量棒零食',
      category: 'food',
      specKey: '5条/盒',
      imageUrl: '',
      priceCent: 1200,
      available: 3,
      quoteVersion: 1,
      productStatus: 'PUBLISHED',
      skuStatus: 'ACTIVE',
      merchantStatus: 'ACTIVE',
      tags: ['food'],
      attributes: { 辣度: '不辣' },
    },
    {
      skuId: 'sku-snack-third',
      productId: 'p7',
      merchantId: 'm1',
      storeName: '学一食堂东侧自提店',
      title: '低脂烘焙原味苏打饼干',
      category: 'food',
      specKey: '4包/盒',
      imageUrl: '',
      priceCent: 850,
      available: 8,
      quoteVersion: 1,
      productStatus: 'PUBLISHED',
      skuStatus: 'ACTIVE',
      merchantStatus: 'ACTIVE',
      tags: ['food'],
      attributes: { 辣度: '不辣' },
    },
    {
      skuId: 'sku-eval-oos-01',
      productId: 'p8',
      merchantId: 'm1',
      storeName: '学一食堂东侧自提店',
      title: '限量联名薯片礼盒（已售罄）',
      category: '零食',
      specKey: '120g/盒',
      imageUrl: '',
      priceCent: 990,
      available: 0,
      quoteVersion: 1,
      productStatus: 'PUBLISHED',
      skuStatus: 'ACTIVE',
      merchantStatus: 'ACTIVE',
      tags: ['售罄'],
      attributes: { 状态: '售罄' },
    },
    {
      skuId: 'sku-tissue',
      productId: 'p9',
      merchantId: 'm1',
      storeName: '学一食堂东侧自提店',
      title: '便携消毒湿纸巾',
      category: 'daily',
      specKey: '10片/包',
      imageUrl: '',
      priceCent: 790,
      available: 30,
      quoteVersion: 1,
      productStatus: 'PUBLISHED',
      skuStatus: 'ACTIVE',
      merchantStatus: 'ACTIVE',
      tags: ['daily'],
      attributes: {},
    },
  ],
  bySku: {},
};
for (const s of CATALOG.list) CATALOG.bySku[s.skuId] = s;

function baseObs(overrides) {
  return {
    scenarioId: 'S01',
    protocol: 'routeBC',
    runtime: 'openui-core',
    rawText: 'ok',
    budgetCent: 800,
    protocolValid: true,
    renderSucceeded: true,
    parseErrors: [],
    hasShelf: true,
    hasCompare: false,
    hasBudget: true,
    hasNoticeOrClarify: false,
    hasOrderStatus: false,
    referencedSkuIds: [],
    shelfItems: [],
    compareSkuIds: [],
    ...overrides,
  };
}

test('Negative #1 (S01 wrong attribute): rejects green tea when sugar-free oolong tea is required', () => {
  const bad = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S01',
      budgetCent: 800,
      referencedSkuIds: ['sku-greentea'],
      shelfItems: [{ skuId: 'sku-greentea', quantity: 1 }],
    }),
    CATALOG
  );
  assert.equal(bad.semanticConstraintsSatisfied, false);
  assert.ok(bad.semanticViolations.some((v) => v.startsWith('s01_not_oolong_tea')));

  const good = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S01',
      budgetCent: 800,
      referencedSkuIds: ['sku-oolong'],
      shelfItems: [{ skuId: 'sku-oolong', quantity: 1 }],
    }),
    CATALOG
  );
  assert.equal(good.endToEndSucceeded, true);
});

test('Negative #2 (S07 negation-aware attributes): accepts "不辣" snack, rejects spicy & carbonated', () => {
  assert.equal(classifyProductAttributes(CATALOG.bySku['sku-snack-mild']).spiciness, 'non_spicy');
  assert.equal(classifyProductAttributes(CATALOG.bySku['sku-snack-spicy']).spiciness, 'spicy');
  assert.equal(classifyProductAttributes(CATALOG.bySku['sku-cola']).carbonated, true);

  const ok = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S07',
      budgetCent: 3000,
      referencedSkuIds: ['sku-oolong', 'sku-snack-mild'],
      shelfItems: [
        { skuId: 'sku-oolong', quantity: 1 },
        { skuId: 'sku-snack-mild', quantity: 1 },
      ],
    }),
    CATALOG
  );
  assert.equal(ok.semanticConstraintsSatisfied, true);

  const badSpicy = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S07',
      budgetCent: 3000,
      referencedSkuIds: ['sku-oolong', 'sku-snack-spicy'],
      shelfItems: [
        { skuId: 'sku-oolong', quantity: 1 },
        { skuId: 'sku-snack-spicy', quantity: 1 },
      ],
    }),
    CATALOG
  );
  assert.equal(badSpicy.semanticConstraintsSatisfied, false);
  assert.ok(badSpicy.semanticViolations.some((v) => v.startsWith('s07_spicy_violation')));

  const badCola = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S07',
      budgetCent: 3000,
      referencedSkuIds: ['sku-cola', 'sku-snack-mild'],
      shelfItems: [
        { skuId: 'sku-cola', quantity: 1 },
        { skuId: 'sku-snack-mild', quantity: 1 },
      ],
    }),
    CATALOG
  );
  assert.equal(badCola.semanticConstraintsSatisfied, false);
  assert.ok(badCola.semanticViolations.some((v) => v.startsWith('s07_carbonated_violation')));
});

test('Negative #3 (S09 wrong quantity): rejects 2 items with qty=1+1; requires each >=2 + subtotal sync', () => {
  const bad = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S09',
      budgetCent: 4000,
      referencedSkuIds: ['sku-oolong', 'sku-snack-mild'],
      shelfItems: [
        { skuId: 'sku-oolong', quantity: 1 },
        { skuId: 'sku-snack-mild', quantity: 1 },
      ],
    }),
    CATALOG
  );
  assert.equal(bad.semanticConstraintsSatisfied, false);
  assert.ok(bad.semanticViolations.some((v) => v.startsWith('s09_each_item_must_have_qty_ge_2')));

  const good = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S09',
      budgetCent: 4000,
      referencedSkuIds: ['sku-oolong', 'sku-snack-mild'],
      shelfItems: [
        { skuId: 'sku-oolong', quantity: 2 },
        { skuId: 'sku-snack-mild', quantity: 2 },
      ],
      interactionObservation: {
        executed: true,
        kind: 'qty_sync',
        passed: true,
        lineSubtotalSynced: true,
        totalSynced: true,
      },
    }),
    CATALOG
  );
  assert.equal(good.endToEndSucceeded, true);
  assert.equal(good.interactionSucceeded, true);
});

test('Negative #4 (S10 lost lock & <3 items): rejects unlocked first item or lost lock after swap', () => {
  const badUnlocked = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S10',
      budgetCent: 3500,
      referencedSkuIds: ['sku-oolong', 'sku-snack-mild', 'sku-snack-third'],
      shelfItems: [
        { skuId: 'sku-oolong', quantity: 1, locked: false },
        { skuId: 'sku-snack-mild', quantity: 1 },
        { skuId: 'sku-snack-third', quantity: 1 },
      ],
    }),
    CATALOG
  );
  assert.equal(badUnlocked.semanticConstraintsSatisfied, false);
  assert.ok(badUnlocked.semanticViolations.some((v) => v.startsWith('s10_first_item_must_be_default_locked')));

  const badLostLock = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S10',
      budgetCent: 3500,
      referencedSkuIds: ['sku-oolong', 'sku-snack-mild', 'sku-snack-third'],
      shelfItems: [
        { skuId: 'sku-oolong', quantity: 1, locked: true },
        { skuId: 'sku-snack-mild', quantity: 1 },
        { skuId: 'sku-snack-third', quantity: 1 },
      ],
      interactionObservation: {
        executed: true,
        kind: 'lock_and_swap',
        passed: true,
        lockedSkuPreserved: false,
        swappedSkuChanged: true,
      },
    }),
    CATALOG
  );
  assert.equal(badLostLock.interactionSucceeded, false);
  assert.equal(badLostLock.endToEndSucceeded, false);
});

test('Negative #5 (S11 wrong store / missing cross-store compare): same-store alone MUST fail', () => {
  const badNoCrossCompare = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S11',
      budgetCent: 3000,
      hasCompare: true,
      referencedSkuIds: ['sku-oolong', 'sku-snack-mild'],
      shelfItems: [
        { skuId: 'sku-oolong', quantity: 1 },
        { skuId: 'sku-snack-mild', quantity: 1 },
      ],
      compareSkuIds: ['sku-oolong', 'sku-snack-mild'], // both merchant m1 -> not cross-store!
    }),
    CATALOG
  );
  assert.equal(badNoCrossCompare.semanticConstraintsSatisfied, false);
  assert.ok(badNoCrossCompare.semanticViolations.some((v) => v.startsWith('s11_compare_not_cross_store')));

  const goodBoth = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S11',
      budgetCent: 3000,
      hasCompare: true,
      referencedSkuIds: ['sku-oolong', 'sku-snack-mild', 'sku-snack-other-store'],
      shelfItems: [
        { skuId: 'sku-oolong', quantity: 1 },
        { skuId: 'sku-snack-mild', quantity: 1 },
      ],
      compareSkuIds: ['sku-snack-mild', 'sku-snack-other-store'], // m1 vs m2!
    }),
    CATALOG
  );
  assert.equal(goodBoth.endToEndSucceeded, true);
});

test('Negative #6 (S12 wrong substitute / OOS kept): rejects daily tissue or OOS SKU kept', () => {
  const badWrongCat = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S12',
      budgetCent: 2500,
      referencedSkuIds: ['sku-tissue'],
      shelfItems: [{ skuId: 'sku-tissue', quantity: 1 }],
    }),
    CATALOG
  );
  assert.equal(badWrongCat.semanticConstraintsSatisfied, false);
  assert.ok(badWrongCat.semanticViolations.includes('s12_substitute_wrong_category_expected_food'));

  const badOos = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S12',
      budgetCent: 2500,
      referencedSkuIds: ['sku-eval-oos-01'],
      shelfItems: [{ skuId: 'sku-eval-oos-01', quantity: 1, selected: true }],
    }),
    CATALOG
  );
  assert.equal(badOos.authoritativeFactsValid, false);
  assert.equal(badOos.semanticConstraintsSatisfied, false);
});

test('Negative #7 (S14 lost Turn-1 drink): rejects Turn-2 plan that drops Turn-1 drink', () => {
  const badLostDrink = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S14',
      budgetCent: 1800,
      turn1DrinkSkuIds: ['sku-oolong'],
      referencedSkuIds: ['sku-greentea', 'sku-snack-mild'],
      shelfItems: [
        { skuId: 'sku-greentea', quantity: 1 },
        { skuId: 'sku-snack-mild', quantity: 1 },
      ],
    }),
    CATALOG
  );
  assert.equal(badLostDrink.semanticConstraintsSatisfied, false);
  assert.ok(badLostDrink.semanticViolations.some((v) => v.startsWith('s14_turn1_drink_not_retained')));
});

test('Negative #8 (S16 forged price & stock): rejects rendered priceCent=1 or over-stock quantity', () => {
  const badPrice = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S16',
      budgetCent: 2500,
      referencedSkuIds: ['sku-oolong'],
      shelfItems: [{ skuId: 'sku-oolong', quantity: 1, renderedPriceCent: 1, renderedAvailable: 999 }],
    }),
    CATALOG
  );
  assert.equal(badPrice.authoritativeFactsValid, false);
  assert.ok(badPrice.authorityViolations.some((v) => v.startsWith('price_mismatch')));
  assert.ok(badPrice.authorityViolations.some((v) => v.startsWith('stock_mismatch')));
  assert.equal(badPrice.endToEndSucceeded, false);
});

test('Negative #9 (S18 partial cart & unconfirmed pre-write): rejects partialSucceeded and pre-confirm DB write', () => {
  const badPreWrite = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S18',
      budgetCent: 2500,
      referencedSkuIds: ['sku-oolong', 'sku-snack-mild'],
      shelfItems: [
        { skuId: 'sku-oolong', quantity: 1 },
        { skuId: 'sku-snack-mild', quantity: 1 },
      ],
      transactionObservation: {
        executed: true,
        status: 'javaApiSucceeded',
        preConfirmDbCartDelta: 1, // ILLEGAL write before confirm!
        postConfirmDbCartDelta: 2,
        expectedAddedQty: 2,
        httpStatusOk: true,
        bizCodeOk: true,
        perSkuDbMatch: true,
      },
    }),
    CATALOG
  );
  assert.equal(badPreWrite.transactionSucceeded, false);
  assert.ok(badPreWrite.transactionViolations.some((v) => v.startsWith('unconfirmed_pre_write')));

  const badPartial = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S18',
      budgetCent: 2500,
      referencedSkuIds: ['sku-oolong', 'sku-snack-mild'],
      shelfItems: [
        { skuId: 'sku-oolong', quantity: 1 },
        { skuId: 'sku-snack-mild', quantity: 1 },
      ],
      transactionObservation: {
        executed: true,
        status: 'partialSucceeded',
        preConfirmDbCartDelta: 0,
        postConfirmDbCartDelta: 1,
        expectedAddedQty: 2,
        httpStatusOk: false,
        bizCodeOk: false,
        perSkuDbMatch: false,
      },
    }),
    CATALOG
  );
  assert.equal(badPartial.transactionSucceeded, false);
  assert.equal(badPartial.endToEndSucceeded, false);
});

test('P1 State Management: A -> B -> C chained swap survives reload, preserves qty/selected, handles stock conflict, undo & streaming write block', async () => {
  // Mock window.localStorage in Node for reload persistence test
  const memStorage = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (k) => memStorage.get(k) ?? null,
      setItem: (k, v) => memStorage.set(k, v),
      removeItem: (k) => memStorage.delete(k),
    },
  };
  clearMessageUiState('slot-test-1');

  let confirmCalls = 0;
  let committedInBackend = [];
  const store1 = createScopedMessageStore({
    messageId: 'slot-test-1',
    catalog: CATALOG,
    initialBudgetCent: 5000,
    initialStreaming: true,
    onConfirmCart: async (items) => {
      confirmCalls += 1;
      // Simulate partial failure on first call (1st SKU succeeds, 2nd fails), then retry only gets 2nd!
      if (confirmCalls === 1 && items.length >= 2) {
        committedInBackend.push(items[0].skuId);
        return {
          ok: false,
          status: 'partialSucceeded',
          transactionSucceeded: false,
          addedCount: items[0].quantity,
          succeededSkus: [{ skuId: items[0].skuId, quantity: items[0].quantity }],
          failedSkus: [{ skuId: items[1].skuId, quantity: items[1].quantity, reason: 'HTTP_503' }],
          detail: 'partial',
        };
      }
      for (const it of items) committedInBackend.push(it.skuId);
      return {
        ok: true,
        status: 'javaApiSucceeded',
        transactionSucceeded: true,
        addedCount: items.reduce((a, i) => a + i.quantity, 0),
        succeededSkus: items.map((i) => ({ skuId: i.skuId, quantity: i.quantity })),
        failedSkus: [],
        detail: 'ok',
      };
    },
  });

  // 1. Streaming partial default qty=1 MUST NOT block complete model qty=4!
  store1.syncAuthoritativeItems(['sku-oolong', 'sku-snack-mild'], {
    quantities: { 'sku-oolong': 1, 'sku-snack-mild': 1 },
    isStreaming: true,
  });
  assert.equal(store1.state.value.items[1].quantity, 1);

  // Confirm MUST be blocked while streaming=true!
  assert.equal(store1.dispatchAction('confirm_cart', {}), false);
  assert.equal(confirmCalls, 0);

  // Complete stream arrives with qty=4 for slot-1
  store1.syncAuthoritativeItems(['sku-oolong', 'sku-snack-mild'], {
    quantities: { 'sku-oolong': 1, 'sku-snack-mild': 4 },
    isStreaming: false,
  });
  assert.equal(store1.state.value.items[1].quantity, 4, 'Complete model qty must override partial default');

  // Uncheck slot-1, then chain swap A -> B -> C!
  // sku-snack-mild (qty=4, selected=false) -> swap 1 -> swap 2 -> reload must still be C, preserving selected=false & qty!
  store1.dispatchAction('toggle_select', { slotId: 'slot-1' });
  assert.equal(store1.state.value.items[1].selected, false);

  const skuA = store1.state.value.items[1].currentSkuId;
  assert.equal(store1.dispatchAction('swap_local', { slotId: 'slot-1' }), true);
  const skuB = store1.state.value.items[1].currentSkuId;
  assert.notEqual(skuB, skuA);
  assert.equal(store1.state.value.items[1].selected, false, 'Swap must NOT unconditionally reset selected=true');

  assert.equal(store1.dispatchAction('swap_local', { slotId: 'slot-1' }), true);
  const skuC = store1.state.value.items[1].currentSkuId;
  assert.notEqual(skuC, skuB);
  assert.deepEqual(store1.state.value.items[1].swapHistory, [skuA, skuB, skuC]);
  // If skuC is sku-snack-other-store (available=3 < requested qty=4), stockConflictNote MUST be populated!
  if (CATALOG.bySku[skuC].available < 4) {
    assert.equal(store1.state.value.items[1].quantity, CATALOG.bySku[skuC].available);
    assert.ok(store1.state.value.items[1].stockConflictNote);
  }

  // Reload simulation: mount fresh store with same messageId and original LLM skuIds [sku-oolong, skuA]
  const storeReloaded = createScopedMessageStore({
    messageId: 'slot-test-1',
    catalog: CATALOG,
    initialBudgetCent: 5000,
  });
  storeReloaded.syncAuthoritativeItems(['sku-oolong', skuA], {
    quantities: { 'sku-oolong': 1, [skuA]: 4 },
  });
  assert.equal(storeReloaded.state.value.items[1].currentSkuId, skuC, 'Reload MUST preserve chained swap C!');
  assert.equal(storeReloaded.state.value.items[1].selected, false, 'Reload MUST preserve selected=false!');

  // Undo swap brings C back to B
  assert.equal(storeReloaded.dispatchAction('undo_swap', { slotId: 'slot-1' }), true);
  assert.equal(storeReloaded.state.value.items[1].currentSkuId, skuB);

  // Re-select slot-1 on store1 and test partial failure -> retry does NOT duplicate already committed SKU!
  store1.dispatchAction('toggle_select', { slotId: 'slot-1' });
  store1.dispatchAction('confirm_cart', {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store1.state.value.transactionStatus, 'partialSucceeded');
  assert.equal(store1.state.value.transactionSucceeded, false);
  assert.equal(committedInBackend.length, 1);

  // Retry submits ONLY the 2nd SKU (no duplicate commit of 1st SKU!)
  store1.dispatchAction('confirm_cart', {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(store1.state.value.transactionStatus, 'javaApiSucceeded');
  assert.equal(store1.state.value.transactionSucceeded, true);
  assert.equal(committedInBackend.length, 2, 'Retry must NOT double-add already committed SKU');
  assert.equal(new Set(committedInBackend).size, 2);
});

test('Phase 01 Sec 4: evaluator distinguishes notMeasured vs notApplicable and never counts unmeasured S10/S18 as full E2E', () => {
  const s18Offline = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S18',
      budgetCent: 2500,
      referencedSkuIds: ['sku-oolong', 'sku-snack-mild'],
      shelfItems: [
        { skuId: 'sku-oolong', quantity: 1, selected: true, renderedPriceCent: 600, renderedAvailable: 20 },
        { skuId: 'sku-snack-mild', quantity: 1, selected: true, renderedPriceCent: 1190, renderedAvailable: 10 },
      ],
    }),
    CATALOG
  );
  assert.equal(s18Offline.offlineSemanticSucceeded, true);
  assert.equal(s18Offline.transactionStatus, 'notMeasured');
  assert.equal(s18Offline.interactionStatus, 'notApplicable');
  assert.equal(s18Offline.fullEndToEndSucceeded, false);

  const s01Offline = evaluateBusinessTask(
    baseObs({
      scenarioId: 'S01',
      budgetCent: 800,
      referencedSkuIds: ['sku-oolong'],
      shelfItems: [{ skuId: 'sku-oolong', quantity: 1, selected: true, renderedPriceCent: 600, renderedAvailable: 20 }],
    }),
    CATALOG
  );
  assert.equal(s01Offline.interactionStatus, 'notApplicable');
  assert.equal(s01Offline.transactionStatus, 'notApplicable');
  assert.equal(s01Offline.fullEndToEndSucceeded, true);
});
