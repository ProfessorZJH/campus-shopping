import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_SRC = path.resolve(__dirname, '../src');

globalThis.window = { __CAMPUS_TEST_DEMO__: false, scrollTo() {} };
globalThis.location = { search: '', hash: '' };
globalThis.Vue = {
  reactive: (value) => value,
  ref: (value) => ({ value }),
  computed: (fn) => ({
    get value() {
      return fn();
    },
  }),
  watch: () => {},
  onMounted: () => {},
  onUnmounted: () => {},
  onBeforeUnmount: () => {},
  nextTick: async () => {},
};

const {
  createEmptyProductAttributesDraft,
  createEmptySkuSpecDraft,
  formatOfferAttributeChips,
  formatProductAttributeChips,
  formatProductAttributeRows,
  formatSkuSpecSummary,
  normalizeProductAttributesDraft,
  resolveGuideDegradedNotice,
  serializeProductAttributesPayload,
  serializeSkuSpecPayload,
} = await import('../src/services/product-attributes.ts');

const { resolveDiscoveryRecommendationReason } =
  await import('../src/components/HomeDiscoveryBanner.vue');

const { buildCompareDimensionRows, resolveCompareDimensionValue } =
  await import('../src/components/genui/GenUiCompareMatrixBlock.vue');

const { applyStructuredConstraints, buildConstraintActionQuery } =
  await import('../src/services/guide-helpers.ts');

const { createEmptyMerchantContextState } = await import('../src/pages/Merchant.vue');

test('product-attributes validates whitelists, truncates tags/brand safely, and formats product & SKU specs', () => {
  const empty = createEmptyProductAttributesDraft();
  assert.deepEqual(empty, {
    flavor: '',
    sugarLevel: '',
    caffeine: '',
    dietaryTags: [],
    scenarios: [],
    traits: [],
    tags: [],
    brand: '',
  });

  const normalized = normalizeProductAttributesDraft({
    flavor: 'invalid_flavor',
    sugarLevel: 'sugar_free',
    caffeine: 'high',
    dietaryTags: ['dairy_free', 'bogus', 'dairy_free'],
    scenarios: 'study,late_night,unknown',
    traits: ['refreshing', 'portable'],
    tags: ['0糖\n乌龙', '0糖\n乌龙', 'a'.repeat(20), 't3', 't4', 't5', 't6', 't7', 't8', 't9'],
    brand: '  三得利\t茶饮  ',
  });
  assert.equal(normalized.flavor, '');
  assert.equal(normalized.sugarLevel, 'sugar_free');
  assert.equal(normalized.caffeine, 'high');
  assert.deepEqual(normalized.dietaryTags, ['dairy_free']);
  assert.deepEqual(normalized.scenarios, ['study', 'late_night']);
  assert.equal(normalized.tags.length, 8);
  assert.equal(normalized.tags[0], '0糖 乌龙');
  assert.equal(normalized.tags[1].length, 16);
  assert.equal(normalized.brand, '三得利 茶饮');

  const payload = serializeProductAttributesPayload(normalized);
  assert.equal('flavor' in payload, false);
  assert.equal(payload.sugarLevel, 'sugar_free');

  const emptySku = createEmptySkuSpecDraft();
  assert.equal(serializeSkuSpecPayload(emptySku), undefined);
  assert.deepEqual(
    serializeSkuSpecPayload({
      netVolumeMl: '500',
      netWeightG: '',
      packCount: '6',
      color: ' 象牙白 ',
      size: '500ml*6',
    }),
    { netVolumeMl: 500, packCount: 6, color: '象牙白', size: '500ml*6' },
  );
  assert.throws(() => serializeSkuSpecPayload({ netVolumeMl: '-10' }), /正整数/);
  assert.throws(() => serializeSkuSpecPayload({ packCount: '0' }), /1 ~ 1,000,000/);

  const chips = formatProductAttributeChips({
    flavor: 'original',
    sugarLevel: 'sugar_free',
    brand: '三得利',
    scenarios: ['study'],
  });
  assert.ok(chips.some((c) => c.label === '无糖/0糖'));
  assert.ok(chips.some((c) => c.label === '图书馆自习'));
  assert.equal(formatProductAttributeRows({ sugarLevel: 'sugar_free' })[0].value, '无糖/0糖');

  const skuSummary = formatSkuSpecSummary({ netVolumeMl: 500, packCount: 6, color: '象牙白' });
  assert.deepEqual(
    skuSummary.map((s) => `${s.label}:${s.value}`),
    ['净含量:500 ml', '包装件数:6 件', '颜色:象牙白'],
  );

  const offerChips = formatOfferAttributeChips({
    sugarLevel: 'sugar_free',
    scenarios: 'study,late_night',
    netVolumeMl: '500',
  });
  assert.ok(offerChips.some((c) => c.label === '无糖/0糖'));
  assert.ok(offerChips.some((c) => c.label === '净含量 500 ml'));
});

test('HomeDiscoveryBanner resolveDiscoveryRecommendationReason reads only real server reasons and never fabricates fallbacks', () => {
  const discovery = {
    recommendationReasons: {
      'prod-1': {
        code: 'ATTRIBUTE_MATCH',
        label: '0糖匹配',
        detail: '常逛饮品且匹配「无糖」属性',
      },
      'prod-empty': {
        code: 'NONE',
        label: '   ',
        detail: '',
      },
    },
  };
  assert.deepEqual(resolveDiscoveryRecommendationReason(discovery, 'prod-1'), {
    code: 'ATTRIBUTE_MATCH',
    label: '0糖匹配',
    detail: '常逛饮品且匹配「无糖」属性',
  });
  assert.equal(resolveDiscoveryRecommendationReason(discovery, 'prod-2'), null);
  assert.equal(resolveDiscoveryRecommendationReason(discovery, 'prod-empty'), null);
  assert.equal(resolveDiscoveryRecommendationReason(null, 'prod-1'), null);
});

test('GenUiCompareMatrixBlock resolves canonical backend attributes and Chinese dimension aliases', () => {
  const items = [
    {
      skuId: 'sku-tea',
      title: '无糖乌龙茶',
      priceCent: 550,
      specKey: '500ml',
      attributes: {
        sugarLevel: 'sugar_free',
        flavor: 'original',
        caffeine: 'low',
        netVolumeMl: '500',
        scenarios: 'study,lunch',
      },
    },
    {
      skuId: 'sku-coffee',
      title: '冷萃黑咖啡',
      priceCent: 1290,
      specKey: '330ml',
      attributes: {
        sugarLevel: 'sugar_free',
        flavor: 'bitter',
        caffeine: 'high',
        netVolumeMl: '330',
        scenarios: 'morning,exam',
      },
    },
  ];

  assert.equal(resolveCompareDimensionValue(items[0], '含糖量', '含糖量'), '无糖/0糖');
  assert.equal(resolveCompareDimensionValue(items[1], '咖啡因', '咖啡因'), '高咖啡因提神');
  assert.equal(resolveCompareDimensionValue(items[0], '净含量', '净含量'), '500 ml');
  assert.equal(resolveCompareDimensionValue(items[0], 'scenarios', '适用场景'), '图书馆自习 · 午间配餐');

  const rowsWithDims = buildCompareDimensionRows(items, ['单价', '规格', '含糖量', '净含量']);
  assert.deepEqual(
    rowsWithDims.map((r) => r.label),
    ['单价', '规格', '实时库存', '自提门店', '含糖量', '净含量'],
  );

  const autoRows = buildCompareDimensionRows(items);
  assert.ok(autoRows.some((r) => r.key === 'sugarLevel'));
  assert.ok(autoRows.some((r) => r.key === 'caffeine'));
  assert.ok(autoRows.some((r) => r.key === 'netVolumeMl'));
});

test('Guide structured attribute constraints and LOCAL_RETRIEVAL_DEMO honest degraded notice work end-to-end', () => {
  const merged = applyStructuredConstraints('推荐几款校内饮品', {
    budgetCent: 2000,
    sameStoreOnly: true,
    attributeLabels: ['无糖或0糖', '适合图书馆自习或考试备考'],
  });
  assert.ok(merged.includes('预算20元以内'));
  assert.ok(merged.includes('优先同一家校内自提点现货'));
  assert.ok(merged.includes('属性偏好：无糖或0糖、适合图书馆自习或考试备考'));

  const attrQuery = buildConstraintActionQuery({
    trigger: 'attribute',
    budgetCent: 3000,
    sameStoreOnly: false,
    attributeLabels: ['无糖或0糖'],
    hasContext: false,
  });
  assert.ok(attrQuery.includes('预算30元以内'));
  assert.ok(attrQuery.includes('无糖或0糖'));

  const defaultNotice = resolveGuideDegradedNotice('LOCAL_RETRIEVAL_DEMO', '');
  assert.ok(defaultNotice.includes('基础检索降级模式'));
  const customNotice = resolveGuideDegradedNotice(
    'LOCAL_RETRIEVAL_DEMO',
    '未配置大语言模型，当前仅提供基础关键词检索与确定性预算库存核验。',
  );
  assert.equal(
    customNotice,
    '基础检索降级模式：未配置大语言模型，当前仅提供基础关键词检索与确定性预算库存核验。',
  );

  const guideConvSrc = readFileSync(path.join(FRONTEND_SRC, 'components/GuideConversation.vue'), 'utf8');
  assert.equal(
    guideConvSrc.includes('极速检索'),
    false,
    'GuideConversation must not disguise LOCAL_RETRIEVAL_DEMO as 极速检索',
  );
  assert.ok(guideConvSrc.includes('基础检索降级模式'));

  const guideSrc = readFileSync(path.join(FRONTEND_SRC, 'pages/Guide.vue'), 'utf8');
  assert.ok(guideSrc.includes('guide-degraded-banner'));
  const drawerSrc = readFileSync(path.join(FRONTEND_SRC, 'components/ProductAiDrawer.vue'), 'utf8');
  assert.ok(drawerSrc.includes('pdp-ai-degraded-banner'));
});

test('Merchant empty context initializes structured attributes and SKU specAttributes safely', () => {
  const clean = createEmptyMerchantContextState('drink');
  assert.deepEqual(clean.info.attributes, createEmptyProductAttributesDraft());
  assert.deepEqual(clean.form.attributes, createEmptyProductAttributesDraft());
  assert.deepEqual(clean.form.skus[0].specAttributes, createEmptySkuSpecDraft());
  assert.deepEqual(clean.skuForm.specAttributes, createEmptySkuSpecDraft());
});
