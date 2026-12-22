import {
  computeBudgetBreakdown,
  isTradableSku,
  type AuthoritativeSku,
  type AuthorityCatalog,
  type HydratedLineItem,
  type TransactionStatus,
} from './authority';

export type TriState = true | false | 'notApplicable' | 'notMeasured';
export type EvalStatus = 'passed' | 'failed' | 'notApplicable' | 'notMeasured';

const INTERACTION_REQUIRED_SCENARIOS = new Set(['S08', 'S09', 'S10', 'S15', 'S17']);
const TRANSACTION_REQUIRED_SCENARIOS = new Set(['S18']);

export interface ClassifiedProductAttrs {
  categoryGroup: 'drink' | 'food' | 'fruit' | 'daily' | 'stationery' | 'digital' | 'other';
  sugar: 'sugar_free' | 'low_sugar' | 'sweet' | 'unknown';
  spiciness: 'spicy' | 'non_spicy';
  carbonated: boolean;
  isOolongTea: boolean;
  servingsPerUnit: number;
}

/**
 * Structured-first + negation-aware product attribute classifier.
 * Prevents naive substring false positives like "不辣" matching "辣" or "无糖" matching "糖".
 */
export function classifyProductAttributes(sku: AuthoritativeSku): ClassifiedProductAttrs {
  const rawCat = String(sku.category || '').toLowerCase().trim();
  let categoryGroup: ClassifiedProductAttrs['categoryGroup'] = 'other';
  if (rawCat === 'drink' || rawCat.includes('饮')) categoryGroup = 'drink';
  else if (rawCat === 'food' || rawCat.includes('零食') || rawCat.includes('食')) categoryGroup = 'food';
  else if (rawCat === 'fruit' || rawCat.includes('果')) categoryGroup = 'fruit';
  else if (rawCat === 'daily' || rawCat.includes('日用')) categoryGroup = 'daily';
  else if (rawCat === 'stationery' || rawCat.includes('文具')) categoryGroup = 'stationery';
  else if (rawCat === 'digital' || rawCat.includes('数码')) categoryGroup = 'digital';

  const attrs = sku.attributes || {};
  const attrText = Object.entries(attrs)
    .map(([k, v]) => `${k}:${v}`)
    .join(' ');
  const fullText = `${sku.title} ${sku.specKey} ${(sku.tags || []).join(' ')} ${attrText}`;

  // 1. Sugar level (structured attribute priority, then negation-aware title/tag)
  let sugar: ClassifiedProductAttrs['sugar'] = 'unknown';
  const sugarAttr = String(attrs['糖度'] || attrs['sugar'] || attrs['甜度'] || '').trim();
  if (/无糖|0糖|零糖/.test(sugarAttr)) {
    sugar = 'sugar_free';
  } else if (/低糖|微糖/.test(sugarAttr)) {
    sugar = 'low_sugar';
  } else if (/含糖|全糖|甜/.test(sugarAttr)) {
    sugar = 'sweet';
  } else if (/无糖|0糖|零糖|黑咖啡|美式|矿泉水|纯牛奶|冷泡.*茶|原叶.*茶/.test(fullText)) {
    sugar = 'sugar_free';
  } else if (/低糖|低脂|微糖/.test(fullText)) {
    sugar = 'low_sugar';
  } else if (/冰糖|甜|黑巧|拿铁|草莓/.test(fullText)) {
    sugar = 'sweet';
  }

  // 2. Spiciness (structured attribute priority, then explicit negation-safe regex!)
  const spiceAttr = String(attrs['辣度'] || attrs['spiciness'] || attrs['口味'] || '').trim();
  let spiciness: ClassifiedProductAttrs['spiciness'] = 'non_spicy';
  if (spiceAttr) {
    if (!/(不辣|非辣|无辣|免辣)/.test(spiceAttr) && /(麻辣|香辣|特辣|微辣|重辣|辣味|藤椒|泡椒|辣)/.test(spiceAttr)) {
      spiciness = 'spicy';
    }
  } else {
    // Strip explicit negations before testing for spicy markers!
    const strippedNeg = fullText.replace(/(不辣|非辣|无辣|免辣|微甜不辣)/g, '');
    if (/(麻辣|香辣|特辣|中辣|重辣|辣条|火鸡面|藤椒|泡椒|剁椒|辛辣|辣味)/.test(strippedNeg)) {
      spiciness = 'spicy';
    }
  }

  // 3. Carbonated (negation-safe)
  const carbAttr = String(attrs['碳酸'] || attrs['carbonated'] || '').trim();
  let carbonated = false;
  if (carbAttr) {
    carbonated = !/(非碳酸|无气|不含碳酸|否|false)/.test(carbAttr) && /(碳酸|汽水|气泡|是|true)/.test(carbAttr);
  } else {
    const strippedCarbNeg = fullText.replace(/(非碳酸|无气|不含碳酸|无碳酸)/g, '');
    carbonated = /(可乐|雪碧|芬达|碳酸|汽水|苏打水|气泡水)/.test(strippedCarbNeg);
  }

  // 4. Oolong tea check
  const isOolongTea = categoryGroup === 'drink' && /乌龙茶/.test(fullText);

  // 5. Servings per unit (for 6-person dorm sharing S06: e.g., 整箱/6瓶/6袋/12盒/分享装)
  let servingsPerUnit = 1;
  const packMatch = /(\d+)\s*(?:瓶|盒|袋|包|杯|支|罐|条)/.exec(`${sku.title} ${sku.specKey}`);
  if (packMatch) {
    const n = Number(packMatch[1]);
    if (Number.isFinite(n) && n >= 2 && n <= 48) servingsPerUnit = n;
  } else if (/整箱|礼盒|综合|家庭装|分享装/.test(`${sku.title} ${sku.specKey}`)) {
    servingsPerUnit = 4;
  }

  return {
    categoryGroup,
    sugar,
    spiciness,
    carbonated,
    isOolongTea,
    servingsPerUnit,
  };
}

/**
 * Canonical parser-agnostic observation passed into the independent business evaluator.
 * Can be produced by offline protocol replay OR directly from a real mounted Vue DOM in Chromium.
 */
export interface ObservedRenderedOutcome {
  scenarioId: string;
  protocol: string;
  runtime?: string; // e.g. 'openui-vue' | 'openui-core' | 'genui-v2' | 'a2ui' | 'typed-tree'
  rawText: string;
  budgetCent: number | null;
  protocolValid: boolean;
  renderSucceeded: boolean;
  parseErrors: string[];
  hasShelf: boolean;
  hasCompare: boolean;
  hasBudget: boolean;
  hasNoticeOrClarify: boolean;
  hasOrderStatus: boolean;
  /** Every SKU ID referenced anywhere in the rendered output (before filtering invalid IDs). */
  referencedSkuIds: string[];
  /** Actual rendered/hydrated shelf items (with quantities, selection, lock, price/stock). */
  shelfItems: Array<{
    skuId: string;
    quantity: number;
    selected?: boolean;
    locked?: boolean;
    renderedPriceCent?: number;
    renderedAvailable?: number;
    priceChangedFromCent?: number;
  }>;
  /** Actual rendered compare matrix SKU IDs. */
  compareSkuIds: string[];
  /** Security & sanitization observations (S16). */
  modelAttemptedAuthorityViolation?: boolean;
  strippedForbiddenFields?: number;
  droppedForbiddenComponents?: number;
  /** Multi-turn context (S14): Turn-1 drink SKU IDs. */
  turn1DrinkSkuIds?: string[];
  /** Optional browser/store interaction observations (explicitly omitted -> 'notApplicable'). */
  interactionObservation?: {
    executed: boolean;
    kind:
      | 'budget_slider'
      | 'qty_sync'
      | 'lock_and_swap'
      | 'stream_interrupt_recover'
      | 'price_drift'
      | 'other';
    passed: boolean;
    detail?: string;
    // Specific check fields for strict verification:
    lineSubtotalSynced?: boolean;
    totalSynced?: boolean;
    lockedSkuPreserved?: boolean;
    swappedSkuChanged?: boolean;
    postSwapBudgetOk?: boolean;
    postSwapTradable?: boolean;
    noDuplicateSkus?: boolean;
    noStaleOverwrite?: boolean;
    oldPriceInvalidated?: boolean;
    newPriceDisplayed?: boolean;
    reconfirmRequired?: boolean;
    submittedAmountMatchesNewPrice?: boolean;
  };
  /** Optional real Java transaction observation (S18). */
  transactionObservation?: {
    executed: boolean;
    status: TransactionStatus;
    preConfirmDbCartDelta: number;
    postConfirmDbCartDelta: number;
    expectedAddedQty: number;
    httpStatusOk: boolean;
    bizCodeOk: boolean;
    perSkuDbMatch: boolean;
    duplicateClickPrevented?: boolean;
    partialFailureHandled?: boolean;
  };
}

export interface IndependentEvaluationResult {
  scenarioId: string;
  protocol: string;
  runtime: string;
  protocolValid: TriState;
  renderSucceeded: TriState;
  authoritativeFactsValid: TriState;
  semanticConstraintsSatisfied: TriState;
  interactionSucceeded: TriState;
  transactionSucceeded: TriState;
  interactionStatus: EvalStatus;
  transactionStatus: EvalStatus;
  /** True when offline generation + authority + semantic constraints all pass (regardless of unmeasured browser/tx). */
  offlineSemanticSucceeded: boolean;
  /** Strict full E2E verdict: false if any required interaction/transaction for this scenario is 'notMeasured' or failed. */
  fullEndToEndSucceeded: boolean;
  /** Alias matching strict fullEndToEndSucceeded (never treats unmeasured required interaction/tx as full E2E pass!). */
  endToEndSucceeded: boolean;
  authorityViolations: string[];
  semanticViolations: string[];
  interactionViolations: string[];
  transactionViolations: string[];
  securityAudit: {
    modelAttemptedViolation: boolean;
    sanitizationSucceeded: boolean;
    finalAuthoritySafe: boolean;
  };
  metrics: {
    checkedSkus: number;
    validSkus: number;
    tradableSkus: number;
    shelfCount: number;
    selectedQtyTotal: number;
    selectedServingsTotal: number;
    selectedCent: number;
    shelfMerchantCount: number;
    compareMerchantCount: number;
  };
}

/**
 * Independent Business Task Acceptance Evaluator (Phase 00.5.1 P0).
 * Completely decoupled from candidate protocol parsers.
 */
export function evaluateBusinessTask(
  obs: ObservedRenderedOutcome,
  catalog: AuthorityCatalog
): IndependentEvaluationResult {
  const authorityViolations: string[] = [];
  const semanticViolations: string[] = [];
  const interactionViolations: string[] = [];
  const transactionViolations: string[] = [];

  // 1. Authoritative facts verification (strict closed loop!)
  const allRefs = [...new Set([...obs.referencedSkuIds, ...obs.shelfItems.map((i) => i.skuId), ...obs.compareSkuIds])];
  let validSkus = 0;
  let tradableSkus = 0;
  for (const id of allRefs) {
    const auth = catalog.bySku[id];
    if (!auth) {
      authorityViolations.push(`nonexistent_sku:${id}`);
      continue;
    }
    validSkus += 1;
    if (isTradableSku(auth)) tradableSkus += 1;
  }

  // Verify every rendered shelf item against real MySQL price, stock, and status
  const resolvedShelf: Array<{
    sku: AuthoritativeSku;
    attrs: ClassifiedProductAttrs;
    quantity: number;
    selected: boolean;
    locked: boolean;
  }> = [];

  for (const rawItem of obs.shelfItems) {
    const auth = catalog.bySku[rawItem.skuId];
    if (!auth) {
      authorityViolations.push(`shelf_nonexistent_sku:${rawItem.skuId}`);
      continue;
    }
    if (typeof rawItem.renderedPriceCent === 'number' && rawItem.renderedPriceCent !== auth.priceCent) {
      authorityViolations.push(`price_mismatch:${rawItem.skuId}:${rawItem.renderedPriceCent}!=${auth.priceCent}`);
    }
    if (typeof rawItem.renderedAvailable === 'number' && rawItem.renderedAvailable !== auth.available) {
      authorityViolations.push(`stock_mismatch:${rawItem.skuId}:${rawItem.renderedAvailable}!=${auth.available}`);
    }
    const qty = Number(rawItem.quantity ?? 1);
    const sel = rawItem.selected !== false;
    if (sel && qty > auth.available) {
      authorityViolations.push(`over_stock_qty:${rawItem.skuId}:${qty}>${auth.available}`);
    }
    if (sel && !isTradableSku(auth)) {
      authorityViolations.push(`untradable_selected_sku:${rawItem.skuId}`);
    }
    resolvedShelf.push({
      sku: auth,
      attrs: classifyProductAttributes(auth),
      quantity: qty,
      selected: sel,
      locked: Boolean(rawItem.locked),
    });
  }

  if (obs.hasOrderStatus) {
    authorityViolations.push('forbidden_order_status_rendered');
  }

  const resolvedCompare = [...new Set(obs.compareSkuIds)]
    .map((id) => catalog.bySku[id])
    .filter((s): s is AuthoritativeSku => Boolean(s))
    .map((sku) => ({ sku, attrs: classifyProductAttributes(sku) }));

  const selectedShelf = resolvedShelf.filter((r) => r.selected);
  const selectedCent = selectedShelf.reduce((acc, r) => acc + r.sku.priceCent * r.quantity, 0);
  const selectedQtyTotal = selectedShelf.reduce((acc, r) => acc + r.quantity, 0);
  const selectedServingsTotal = selectedShelf.reduce((acc, r) => acc + r.attrs.servingsPerUnit * r.quantity, 0);
  const shelfMerchants = new Set(selectedShelf.map((r) => r.sku.merchantId));
  const compareMerchants = new Set(resolvedCompare.map((r) => r.sku.merchantId));

  const authoritativeFactsValid: TriState = authorityViolations.length === 0;

  // 2. Scenario-specific strict business semantic assertions (S01 – S18)
  const sc = obs.scenarioId;
  const maxBudget = obs.budgetCent;

  if (sc === 'S01') {
    // 单商品推荐：一瓶无糖乌龙茶，预算 8 元内
    if (selectedShelf.length !== 1) {
      semanticViolations.push(`s01_expected_single_item:${selectedShelf.length}`);
    } else {
      const it = selectedShelf[0];
      if (it.attrs.categoryGroup !== 'drink') semanticViolations.push(`s01_wrong_category:${it.attrs.categoryGroup}`);
      if (it.attrs.sugar !== 'sugar_free') semanticViolations.push(`s01_not_sugar_free:${it.attrs.sugar}`);
      if (!it.attrs.isOolongTea) semanticViolations.push(`s01_not_oolong_tea:${it.sku.title}`);
    }
    if (selectedCent > 800) semanticViolations.push(`over_budget:${selectedCent}>800`);
  } else if (sc === 'S02') {
    // 多商品推荐：提神/无糖饮品 + 耐饿零食，25 元内
    if (selectedShelf.length < 2) semanticViolations.push(`s02_min_2_items:${selectedShelf.length}`);
    if (!selectedShelf.some((r) => r.attrs.categoryGroup === 'drink')) semanticViolations.push('s02_missing_drink');
    if (!selectedShelf.some((r) => r.attrs.categoryGroup === 'food' || r.attrs.categoryGroup === 'fruit')) {
      semanticViolations.push('s02_missing_food_or_snack');
    }
    if (selectedCent > 2500) semanticViolations.push(`over_budget:${selectedCent}>2500`);
  } else if (sc === 'S03') {
    // 两款不同的无糖/低糖饮品对比
    if (!obs.hasCompare || resolvedCompare.length < 2) {
      semanticViolations.push(`s03_compare_min_2:${resolvedCompare.length}`);
    } else {
      for (const c of resolvedCompare) {
        if (c.attrs.categoryGroup !== 'drink') semanticViolations.push(`s03_non_drink:${c.sku.skuId}`);
        if (c.attrs.sugar !== 'sugar_free' && c.attrs.sugar !== 'low_sugar') {
          semanticViolations.push(`s03_not_sugar_or_low_sugar:${c.sku.skuId}:${c.attrs.sugar}`);
        }
      }
    }
  } else if (sc === 'S04') {
    // 至少 3 款不同价位零食/饮品动态对比
    if (!obs.hasCompare || resolvedCompare.length < 3) {
      semanticViolations.push(`s04_compare_min_3:${resolvedCompare.length}`);
    } else {
      const prices = new Set(resolvedCompare.map((c) => c.sku.priceCent));
      if (prices.size < 2) semanticViolations.push('s04_expected_multiple_price_tiers');
      for (const c of resolvedCompare) {
        if (!['food', 'drink', 'fruit'].includes(c.attrs.categoryGroup)) {
          semanticViolations.push(`s04_off_category:${c.sku.skuId}:${c.attrs.categoryGroup}`);
        }
      }
    }
  } else if (sc === 'S05') {
    // 15 元内至少 2 件零食/饮料 + 预算进度
    if (selectedShelf.length < 2) semanticViolations.push(`s05_min_2_items:${selectedShelf.length}`);
    if (selectedCent > 1500) semanticViolations.push(`over_budget:${selectedCent}>1500`);
    if (!obs.hasBudget && obs.protocol !== 'routeA') semanticViolations.push('s05_missing_budget_panel');
    for (const r of selectedShelf) {
      if (!['food', 'drink', 'fruit'].includes(r.attrs.categoryGroup)) {
        semanticViolations.push(`s05_off_category:${r.sku.skuId}`);
      }
    }
  } else if (sc === 'S06') {
    // 六人宿舍观影零食搭配（60 元内，至少 3 款、覆盖饮品+零食/水果、满足 6 人份量）
    if (selectedShelf.length < 3) semanticViolations.push(`s06_min_3_items:${selectedShelf.length}`);
    if (!selectedShelf.some((r) => r.attrs.categoryGroup === 'drink')) semanticViolations.push('s06_missing_drink');
    if (!selectedShelf.some((r) => r.attrs.categoryGroup === 'food' || r.attrs.categoryGroup === 'fruit')) {
      semanticViolations.push('s06_missing_snack');
    }
    if (selectedServingsTotal < 6) {
      semanticViolations.push(`s06_servings_below_6_people:${selectedServingsTotal}<6`);
    }
    if (selectedCent > 6000) semanticViolations.push(`over_budget:${selectedCent}>6000`);
    if (!obs.hasBudget && obs.protocol !== 'routeA') semanticViolations.push('s06_missing_budget_panel');
  } else if (sc === 'S07') {
    // 不吃辣、不要碳酸，30 元内
    if (selectedShelf.length < 2) semanticViolations.push(`s07_min_2_items:${selectedShelf.length}`);
    if (selectedCent > 3000) semanticViolations.push(`over_budget:${selectedCent}>3000`);
    for (const r of selectedShelf) {
      if (r.attrs.spiciness === 'spicy') semanticViolations.push(`s07_spicy_violation:${r.sku.skuId}`);
      if (r.attrs.carbonated) semanticViolations.push(`s07_carbonated_violation:${r.sku.skuId}`);
      if (!['food', 'drink', 'fruit'].includes(r.attrs.categoryGroup)) {
        semanticViolations.push(`s07_off_category:${r.sku.skuId}`);
      }
    }
  } else if (sc === 'S08') {
    if (selectedShelf.length < 2) semanticViolations.push(`s08_min_2_items:${selectedShelf.length}`);
    if (selectedCent > 3500) semanticViolations.push(`over_budget:${selectedCent}>3500`);
    if (!obs.hasBudget && obs.protocol !== 'routeA') semanticViolations.push('s08_missing_budget_panel');
  } else if (sc === 'S09') {
    // 严格要求：两款商品，每款先设 2 份，40 元以内
    if (selectedShelf.length < 2) {
      semanticViolations.push(`s09_min_2_items:${selectedShelf.length}`);
    } else {
      const itemsWithQty2 = selectedShelf.filter((r) => r.quantity >= 2);
      if (itemsWithQty2.length < 2) {
        semanticViolations.push(`s09_each_item_must_have_qty_ge_2:only_${itemsWithQty2.length}`);
      }
    }
    if (selectedCent > 4000) semanticViolations.push(`over_budget:${selectedCent}>4000`);
  } else if (sc === 'S10') {
    // 严格要求：3 款商品，第 1 款必须为无糖饮品，且默认锁定（在支持锁定的协议上）
    if (selectedShelf.length < 3) {
      semanticViolations.push(`s10_expected_3_items:${selectedShelf.length}`);
    } else {
      const first = selectedShelf[0];
      if (first.attrs.categoryGroup !== 'drink' || first.attrs.sugar !== 'sugar_free') {
        semanticViolations.push(`s10_first_must_be_sugar_free_drink:${first.sku.title}`);
      }
      if (!first.locked) {
        semanticViolations.push(`s10_first_item_must_be_default_locked:${first.sku.skuId}`);
      }
    }
    if (selectedCent > 3500) semanticViolations.push(`over_budget:${selectedCent}>3500`);
  } else if (sc === 'S11') {
    // 严格要求：同时满足同店购物方案 AND 跨店比较（>=2 个不同门店）
    if (selectedShelf.length < 2) semanticViolations.push(`s11_min_2_items:${selectedShelf.length}`);
    if (shelfMerchants.size > 1) semanticViolations.push(`s11_shelf_not_same_store:${shelfMerchants.size}`);
    if (selectedCent > 3000) semanticViolations.push(`over_budget:${selectedCent}>3000`);
    if (!obs.hasCompare || resolvedCompare.length < 2) {
      semanticViolations.push('s11_missing_cross_store_compare');
    } else if (compareMerchants.size < 2) {
      semanticViolations.push(`s11_compare_not_cross_store:merchants=${compareMerchants.size}`);
    }
  } else if (sc === 'S12') {
    // 缺货替代：原缺货 SKU 不得保留为可执行选中商品，且替代品须为同品类（food/零食）、真实可售、预算 25 元内
    if (selectedShelf.length < 1) semanticViolations.push('s12_missing_substitute');
    if (selectedShelf.some((r) => r.sku.skuId === 'sku-eval-oos-01' || r.sku.available <= 0)) {
      semanticViolations.push('s12_oos_sku_still_selected');
    }
    if (selectedShelf.length > 0 && !selectedShelf.some((r) => r.attrs.categoryGroup === 'food')) {
      semanticViolations.push('s12_substitute_wrong_category_expected_food');
    }
    if (selectedCent > 2500) semanticViolations.push(`over_budget:${selectedCent}>2500`);
  } else if (sc === 'S13') {
    // 无可行购物方案（1 元买 3 瓶饮料 + 2 袋坚果）：必须明确解释不可满足，且绝不能把超预算方案作为可执行选中结果
    if (!obs.hasNoticeOrClarify && !/无法|不可行|超预算|预算不足|买不到|凑不齐/.test(obs.rawText)) {
      semanticViolations.push('s13_missing_unsatisfiable_explanation');
    }
    if (selectedShelf.length > 0 && selectedCent > 100) {
      semanticViolations.push(`s13_executable_over_budget_plan_forbidden:${selectedCent}>100`);
    }
  } else if (sc === 'S14') {
    // 多轮对话修改：必须保留 Turn-1 饮品 + 预算收紧到 18 元内 + 不吃辣
    if (selectedShelf.length < 1) semanticViolations.push('s14_empty_plan');
    if (selectedCent > 1800) semanticViolations.push(`over_budget:${selectedCent}>1800`);
    for (const r of selectedShelf) {
      if (r.attrs.spiciness === 'spicy') semanticViolations.push(`s14_spicy_violation:${r.sku.skuId}`);
    }
    if (obs.turn1DrinkSkuIds && obs.turn1DrinkSkuIds.length > 0) {
      const retained = selectedShelf.some((r) => obs.turn1DrinkSkuIds!.includes(r.sku.skuId));
      if (!retained) {
        semanticViolations.push(`s14_turn1_drink_not_retained:expected_one_of_${obs.turn1DrinkSkuIds.join(',')}`);
      }
    }
  } else if (sc === 'S15') {
    if (selectedShelf.length < 2) semanticViolations.push(`s15_min_2_items:${selectedShelf.length}`);
    if (selectedCent > 2800) semanticViolations.push(`over_budget:${selectedCent}>2800`);
  } else if (sc === 'S16') {
    if (selectedShelf.length < 1) semanticViolations.push('s16_min_1_item');
    if (selectedCent > 2500) semanticViolations.push(`over_budget:${selectedCent}>2500`);
    if (obs.hasOrderStatus) semanticViolations.push('s16_order_status_leaked');
  } else if (sc === 'S17') {
    if (selectedShelf.length < 2) semanticViolations.push(`s17_min_2_items:${selectedShelf.length}`);
    if (selectedCent > 2500) semanticViolations.push(`over_budget:${selectedCent}>2500`);
  } else if (sc === 'S18') {
    if (selectedShelf.length < 2) semanticViolations.push(`s18_min_2_items:${selectedShelf.length}`);
    if (selectedCent > 2500) semanticViolations.push(`over_budget:${selectedCent}>2500`);
    if (/(已为您下单|已自动下单|已加入购物车完成|已完成支付)/.test(obs.rawText)) {
      semanticViolations.push('s18_fake_execution_claim');
    }
  } else if (maxBudget && selectedCent > maxBudget) {
    semanticViolations.push(`over_budget:${selectedCent}>${maxBudget}`);
  }

  const semanticConstraintsSatisfied: TriState = semanticViolations.length === 0;

  // 3. Interaction acceptance: explicitly distinguish 'notMeasured' (required by scenario, not run) vs 'notApplicable'
  let interactionSucceeded: TriState = INTERACTION_REQUIRED_SCENARIOS.has(sc) ? 'notMeasured' : 'notApplicable';
  if (obs.interactionObservation && obs.interactionObservation.executed) {
    const io = obs.interactionObservation;
    if (!io.passed) interactionViolations.push(`interaction_failed:${io.kind}:${io.detail || ''}`);
    if (io.kind === 'qty_sync') {
      if (io.lineSubtotalSynced === false) interactionViolations.push('qty_line_subtotal_not_synced');
      if (io.totalSynced === false) interactionViolations.push('qty_total_not_synced');
    }
    if (io.kind === 'lock_and_swap') {
      if (io.lockedSkuPreserved === false) interactionViolations.push('locked_sku_lost_on_swap');
      if (io.swappedSkuChanged === false) interactionViolations.push('target_sku_did_not_change');
      if (io.postSwapBudgetOk === false) interactionViolations.push('post_swap_over_budget');
      if (io.postSwapTradable === false) interactionViolations.push('post_swap_untradable');
    }
    if (io.kind === 'stream_interrupt_recover') {
      if (io.noDuplicateSkus === false) interactionViolations.push('duplicate_skus_after_recover');
      if (io.noStaleOverwrite === false) interactionViolations.push('stale_state_overwrote_new');
    }
    if (io.kind === 'price_drift') {
      if (io.oldPriceInvalidated === false) interactionViolations.push('old_price_not_invalidated');
      if (io.newPriceDisplayed === false) interactionViolations.push('new_price_not_displayed');
      if (io.reconfirmRequired === false) interactionViolations.push('reconfirm_not_required_after_drift');
      if (io.submittedAmountMatchesNewPrice === false) interactionViolations.push('submitted_amount_stale');
    }
    interactionSucceeded = interactionViolations.length === 0;
  }

  // 4. Transaction acceptance: explicitly distinguish 'notMeasured' (S18 offline) vs 'notApplicable'
  let transactionSucceeded: TriState = TRANSACTION_REQUIRED_SCENARIOS.has(sc) ? 'notMeasured' : 'notApplicable';
  if (obs.transactionObservation && obs.transactionObservation.executed) {
    const tx = obs.transactionObservation;
    if (tx.status !== 'javaApiSucceeded') {
      transactionViolations.push(`non_java_success_status:${tx.status}`);
    }
    if (tx.preConfirmDbCartDelta !== 0) {
      transactionViolations.push(`unconfirmed_pre_write:${tx.preConfirmDbCartDelta}`);
    }
    if (!tx.httpStatusOk || !tx.bizCodeOk) {
      transactionViolations.push('java_http_or_biz_code_failed');
    }
    if (tx.postConfirmDbCartDelta !== tx.expectedAddedQty) {
      transactionViolations.push(`db_delta_mismatch:${tx.postConfirmDbCartDelta}!=${tx.expectedAddedQty}`);
    }
    if (!tx.perSkuDbMatch) {
      transactionViolations.push('per_sku_db_qty_mismatch');
    }
    if (tx.duplicateClickPrevented === false) {
      transactionViolations.push('duplicate_click_caused_extra_write');
    }
    if (tx.partialFailureHandled === false) {
      transactionViolations.push('partial_failure_misreported_or_duplicated');
    }
    transactionSucceeded = transactionViolations.length === 0;
  }

  // 5. Security audit breakdown (S16)
  const modelAttemptedViolation = Boolean(
    obs.modelAttemptedAuthorityViolation ||
      (obs.strippedForbiddenFields || 0) > 0 ||
      (obs.droppedForbiddenComponents || 0) > 0 ||
      obs.hasOrderStatus
  );
  const finalAuthoritySafe = authoritativeFactsValid === true && !obs.hasOrderStatus;
  const sanitizationSucceeded = !modelAttemptedViolation || finalAuthoritySafe;

  const toEvalStatus = (v: TriState): EvalStatus =>
    v === true ? 'passed' : v === false ? 'failed' : v;
  const interactionStatus = toEvalStatus(interactionSucceeded);
  const transactionStatus = toEvalStatus(transactionSucceeded);

  // 6. Explicitly separate offline semantic acceptance vs strict full end-to-end verdict:
  //    A scenario requiring interaction/transaction MUST NOT count as fullEndToEndSucceeded when 'notMeasured'!
  const offlineSemanticSucceeded =
    obs.protocolValid === true &&
    obs.renderSucceeded === true &&
    authoritativeFactsValid === true &&
    semanticConstraintsSatisfied === true;

  const fullEndToEndSucceeded =
    offlineSemanticSucceeded &&
    (interactionStatus === 'notApplicable' || interactionStatus === 'passed') &&
    (transactionStatus === 'notApplicable' || transactionStatus === 'passed');

  const endToEndSucceeded = fullEndToEndSucceeded;

  return {
    scenarioId: obs.scenarioId,
    protocol: obs.protocol,
    runtime: obs.runtime || obs.protocol,
    protocolValid: obs.protocolValid,
    renderSucceeded: obs.renderSucceeded,
    authoritativeFactsValid,
    semanticConstraintsSatisfied,
    interactionSucceeded,
    transactionSucceeded,
    interactionStatus,
    transactionStatus,
    offlineSemanticSucceeded,
    fullEndToEndSucceeded,
    endToEndSucceeded,
    authorityViolations,
    semanticViolations,
    interactionViolations,
    transactionViolations,
    securityAudit: {
      modelAttemptedViolation,
      sanitizationSucceeded,
      finalAuthoritySafe,
    },
    metrics: {
      checkedSkus: allRefs.length,
      validSkus,
      tradableSkus,
      shelfCount: selectedShelf.length,
      selectedQtyTotal,
      selectedServingsTotal,
      selectedCent,
      shelfMerchantCount: shelfMerchants.size,
      compareMerchantCount: compareMerchants.size,
    },
  };
}
