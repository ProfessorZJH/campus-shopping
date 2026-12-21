/**
 * 商品与 SKU 规范结构化属性定义、校验、序列化与中文展示映射。
 * 与 WAVE3-PLAN 2.1 受控键集保持一致，前后端共享同一份白名单枚举。
 */

export type FlavorCode = 'original' | 'sweet' | 'savory' | 'spicy' | 'sour' | 'bitter' | 'mint';
export type SugarLevelCode = 'sugar_free' | 'low_sugar' | 'regular';
export type CaffeineCode = 'none' | 'low' | 'high';
export type DietaryTagCode =
  'vegan' | 'dairy_free' | 'nut_free' | 'gluten_free' | 'low_fat' | 'halal' | 'non_fried';
export type ScenarioCode =
  'morning' | 'lunch' | 'study' | 'late_night' | 'dorm' | 'exam' | 'sport' | 'gift';
export type TraitCode =
  'filling' | 'refreshing' | 'portable' | 'value' | 'instant' | 'wireless' | 'quiet';

export interface ProductAttributesPayload {
  flavor?: FlavorCode | string;
  sugarLevel?: SugarLevelCode | string;
  caffeine?: CaffeineCode | string;
  dietaryTags?: string[];
  scenarios?: string[];
  traits?: string[];
  tags?: string[];
  brand?: string;
}

export interface ProductAttributesDraft {
  flavor: string;
  sugarLevel: string;
  caffeine: string;
  dietaryTags: string[];
  scenarios: string[];
  traits: string[];
  tags: string[];
  brand: string;
}

export interface SkuSpecAttributesPayload {
  netVolumeMl?: number;
  netWeightG?: number;
  packCount?: number;
  color?: string;
  size?: string;
  powerWatt?: number;
  rechargeable?: boolean;
  unitLabel?: string;
  [key: string]: unknown;
}

export interface SkuSpecAttributesDraft {
  netVolumeMl: string;
  netWeightG: string;
  packCount: string;
  color: string;
  size: string;
  extra?: Record<string, unknown>;
}

export interface AttributeOption<T extends string = string> {
  value: T;
  label: string;
}

export const FLAVOR_OPTIONS: readonly AttributeOption<FlavorCode>[] = [
  { value: 'original', label: '原味' },
  { value: 'sweet', label: '甜味' },
  { value: 'savory', label: '咸香' },
  { value: 'spicy', label: '香辣' },
  { value: 'sour', label: '酸甜/果酸' },
  { value: 'bitter', label: '醇苦/黑咖' },
  { value: 'mint', label: '薄荷清爽' },
];

export const SUGAR_LEVEL_OPTIONS: readonly AttributeOption<SugarLevelCode>[] = [
  { value: 'sugar_free', label: '无糖/0糖' },
  { value: 'low_sugar', label: '低糖' },
  { value: 'regular', label: '常规糖' },
];

export const CAFFEINE_OPTIONS: readonly AttributeOption<CaffeineCode>[] = [
  { value: 'none', label: '无咖啡因' },
  { value: 'low', label: '低咖啡因' },
  { value: 'high', label: '高咖啡因提神' },
];

export const DIETARY_TAG_OPTIONS: readonly AttributeOption<DietaryTagCode>[] = [
  { value: 'vegan', label: '纯素/植物基' },
  { value: 'dairy_free', label: '不含乳制品' },
  { value: 'nut_free', label: '不含坚果' },
  { value: 'gluten_free', label: '无麸质' },
  { value: 'low_fat', label: '低脂' },
  { value: 'halal', label: '清真' },
  { value: 'non_fried', label: '非油炸' },
];

export const SCENARIO_OPTIONS: readonly AttributeOption<ScenarioCode>[] = [
  { value: 'morning', label: '早课早餐' },
  { value: 'lunch', label: '午间配餐' },
  { value: 'study', label: '图书馆自习' },
  { value: 'late_night', label: '宿舍夜宵' },
  { value: 'dorm', label: '宿舍囤货' },
  { value: 'exam', label: '考试备考' },
  { value: 'sport', label: '运动补给' },
  { value: 'gift', label: '礼盒送礼' },
];

export const TRAIT_OPTIONS: readonly AttributeOption<TraitCode>[] = [
  { value: 'filling', label: '饱腹顶饱' },
  { value: 'refreshing', label: '清爽解腻' },
  { value: 'portable', label: '便携即食' },
  { value: 'value', label: '高性价比' },
  { value: 'instant', label: '即泡即用' },
  { value: 'wireless', label: '无线便携' },
  { value: 'quiet', label: '静音低噪' },
];

export interface GuideQuickAttributeFilter {
  id: string;
  label: string;
  queryPhrase: string;
  attributeKey: keyof ProductAttributesDraft | 'caffeine';
  attributeValue: string;
}

export const GUIDE_QUICK_ATTRIBUTE_FILTERS: readonly GuideQuickAttributeFilter[] = [
  {
    id: 'sugar_free',
    label: '无糖/0糖',
    queryPhrase: '无糖或0糖',
    attributeKey: 'sugarLevel',
    attributeValue: 'sugar_free',
  },
  {
    id: 'low_sugar',
    label: '低糖',
    queryPhrase: '低糖',
    attributeKey: 'sugarLevel',
    attributeValue: 'low_sugar',
  },
  {
    id: 'caffeine_high',
    label: '提神高咖啡因',
    queryPhrase: '提神高咖啡因',
    attributeKey: 'caffeine',
    attributeValue: 'high',
  },
  {
    id: 'savory',
    label: '咸香口',
    queryPhrase: '咸香口味',
    attributeKey: 'flavor',
    attributeValue: 'savory',
  },
  {
    id: 'spicy',
    label: '香辣口',
    queryPhrase: '香辣口味',
    attributeKey: 'flavor',
    attributeValue: 'spicy',
  },
  {
    id: 'study',
    label: '自习/备考',
    queryPhrase: '适合图书馆自习或考试备考',
    attributeKey: 'scenarios',
    attributeValue: 'study',
  },
  {
    id: 'late_night',
    label: '宿舍夜宵',
    queryPhrase: '适合宿舍夜宵',
    attributeKey: 'scenarios',
    attributeValue: 'late_night',
  },
  {
    id: 'dairy_free',
    label: '不含乳制品',
    queryPhrase: '不含乳制品',
    attributeKey: 'dietaryTags',
    attributeValue: 'dairy_free',
  },
];

const FLAVOR_LABELS = new Map(FLAVOR_OPTIONS.map((o) => [o.value as string, o.label]));
const SUGAR_LABELS = new Map(SUGAR_LEVEL_OPTIONS.map((o) => [o.value as string, o.label]));
const CAFFEINE_LABELS = new Map(CAFFEINE_OPTIONS.map((o) => [o.value as string, o.label]));
const DIETARY_LABELS = new Map(DIETARY_TAG_OPTIONS.map((o) => [o.value as string, o.label]));
const SCENARIO_LABELS = new Map(SCENARIO_OPTIONS.map((o) => [o.value as string, o.label]));
const TRAIT_LABELS = new Map(TRAIT_OPTIONS.map((o) => [o.value as string, o.label]));

const ALL_VALUE_LABELS = new Map<string, string>([
  ...FLAVOR_LABELS,
  ...SUGAR_LABELS,
  ...CAFFEINE_LABELS,
  ...DIETARY_LABELS,
  ...SCENARIO_LABELS,
  ...TRAIT_LABELS,
]);

export const CANONICAL_COMPARE_ATTRIBUTE_KEYS: readonly { key: string; label: string }[] = [
  { key: 'brand', label: '品牌' },
  { key: 'flavor', label: '口味' },
  { key: 'sugarLevel', label: '含糖量' },
  { key: 'caffeine', label: '咖啡因' },
  { key: 'dietaryTags', label: '饮食标签' },
  { key: 'scenarios', label: '适用场景' },
  { key: 'traits', label: '商品特点' },
  { key: 'netVolumeMl', label: '净含量' },
  { key: 'netWeightG', label: '净重' },
  { key: 'packCount', label: '包装件数' },
  { key: 'color', label: '颜色' },
  { key: 'size', label: '尺码/型号' },
];

export const DIMENSION_ALIAS_TO_CANONICAL_KEY: Record<string, string> = {
  品牌: 'brand',
  brand: 'brand',
  口味: 'flavor',
  风味: 'flavor',
  flavor: 'flavor',
  含糖量: 'sugarLevel',
  糖度: 'sugarLevel',
  甜度: 'sugarLevel',
  sugarlevel: 'sugarLevel',
  咖啡因: 'caffeine',
  caffeine: 'caffeine',
  饮食标签: 'dietaryTags',
  忌口: 'dietaryTags',
  膳食标签: 'dietaryTags',
  dietarytags: 'dietaryTags',
  适用场景: 'scenarios',
  场景: 'scenarios',
  scenarios: 'scenarios',
  商品特点: 'traits',
  特点: 'traits',
  卖点标签: 'traits',
  traits: 'traits',
  标签: 'tags',
  tags: 'tags',
  净含量: 'netVolumeMl',
  容量: 'netVolumeMl',
  netvolumeml: 'netVolumeMl',
  净重: 'netWeightG',
  重量: 'netWeightG',
  netweightg: 'netWeightG',
  件数: 'packCount',
  包装件数: 'packCount',
  包装数量: 'packCount',
  packcount: 'packCount',
  颜色: 'color',
  color: 'color',
  尺码: 'size',
  型号: 'size',
  size: 'size',
};

function stripControlChars(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
}

function normalizeWhitelistArray(raw: unknown, allowed: Map<string, string>): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，、]/) : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const clean = stripControlChars(item);
    if (!clean || !allowed.has(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function normalizeProductTagsList(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，、\n]/) : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const clean = stripControlChars(item).slice(0, 16).trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

export function createEmptyProductAttributesDraft(): ProductAttributesDraft {
  return {
    flavor: '',
    sugarLevel: '',
    caffeine: '',
    dietaryTags: [],
    scenarios: [],
    traits: [],
    tags: [],
    brand: '',
  };
}

export function normalizeProductAttributesDraft(raw: unknown): ProductAttributesDraft {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const flavor = stripControlChars(obj.flavor);
  const sugarLevel = stripControlChars(obj.sugarLevel);
  const caffeine = stripControlChars(obj.caffeine);
  return {
    flavor: FLAVOR_LABELS.has(flavor) ? flavor : '',
    sugarLevel: SUGAR_LABELS.has(sugarLevel) ? sugarLevel : '',
    caffeine: CAFFEINE_LABELS.has(caffeine) ? caffeine : '',
    dietaryTags: normalizeWhitelistArray(obj.dietaryTags, DIETARY_LABELS),
    scenarios: normalizeWhitelistArray(obj.scenarios, SCENARIO_LABELS),
    traits: normalizeWhitelistArray(obj.traits, TRAIT_LABELS),
    tags: normalizeProductTagsList(obj.tags),
    brand: stripControlChars(obj.brand).slice(0, 32),
  };
}

export function serializeProductAttributesPayload(
  draft: Partial<ProductAttributesDraft> | null | undefined,
): ProductAttributesPayload {
  const normalized = normalizeProductAttributesDraft(draft);
  const payload: ProductAttributesPayload = {
    dietaryTags: normalized.dietaryTags,
    scenarios: normalized.scenarios,
    traits: normalized.traits,
    tags: normalized.tags,
  };
  if (normalized.flavor) payload.flavor = normalized.flavor;
  if (normalized.sugarLevel) payload.sugarLevel = normalized.sugarLevel;
  if (normalized.caffeine) payload.caffeine = normalized.caffeine;
  if (normalized.brand) payload.brand = normalized.brand;
  return payload;
}

export function hasAnyProductAttributes(raw: unknown): boolean {
  const n = normalizeProductAttributesDraft(raw);
  return Boolean(
    n.flavor ||
    n.sugarLevel ||
    n.caffeine ||
    n.brand ||
    n.dietaryTags.length ||
    n.scenarios.length ||
    n.traits.length ||
    n.tags.length,
  );
}

export function createEmptySkuSpecDraft(): SkuSpecAttributesDraft {
  return {
    netVolumeMl: '',
    netWeightG: '',
    packCount: '',
    color: '',
    size: '',
  };
}

export function normalizeSkuSpecDraft(raw: unknown): SkuSpecAttributesDraft {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const intText = (val: unknown) => {
    if (val === null || val === undefined || val === '') return '';
    const num = Number(val);
    return Number.isInteger(num) && num > 0 ? String(num) : '';
  };
  const extra: Record<string, unknown> = {};
  for (const key of ['powerWatt', 'rechargeable', 'unitLabel']) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') {
      extra[key] = obj[key];
    }
  }
  return {
    netVolumeMl: intText(obj.netVolumeMl),
    netWeightG: intText(obj.netWeightG),
    packCount: intText(obj.packCount),
    color: stripControlChars(obj.color).slice(0, 32),
    size: stripControlChars(obj.size).slice(0, 32),
    ...(Object.keys(extra).length ? { extra } : {}),
  };
}

export function serializeSkuSpecPayload(
  draft: Partial<SkuSpecAttributesDraft> | null | undefined,
): SkuSpecAttributesPayload | undefined {
  const d = draft || {};
  const out: SkuSpecAttributesPayload = {};
  const parsePositiveInt = (rawVal: unknown, fieldLabel: string): number | undefined => {
    const clean = String(rawVal ?? '').trim();
    if (!clean) return undefined;
    if (!/^\d+$/.test(clean)) {
      throw new Error(`${fieldLabel}必须为正整数`);
    }
    const parsed = Number(clean);
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 1_000_000) {
      throw new Error(`${fieldLabel}需在 1 ~ 1,000,000 之间`);
    }
    return parsed;
  };
  const netVolumeMl = parsePositiveInt(d.netVolumeMl, '净含量（ml）');
  const netWeightG = parsePositiveInt(d.netWeightG, '净重（g）');
  const packCount = parsePositiveInt(d.packCount, '包装件数');
  if (netVolumeMl !== undefined) out.netVolumeMl = netVolumeMl;
  if (netWeightG !== undefined) out.netWeightG = netWeightG;
  if (packCount !== undefined) out.packCount = packCount;

  const color = stripControlChars(d.color).slice(0, 32);
  const size = stripControlChars(d.size).slice(0, 32);
  if (color) out.color = color;
  if (size) out.size = size;

  if (d.extra && typeof d.extra === 'object') {
    for (const [k, v] of Object.entries(d.extra)) {
      if (v !== undefined && v !== null && v !== '' && !(k in out)) {
        out[k] = v;
      }
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export interface ProductAttributeChip {
  key: string;
  group: string;
  label: string;
}

export function formatProductAttributeChips(raw: unknown): ProductAttributeChip[] {
  const attrs = normalizeProductAttributesDraft(raw);
  const chips: ProductAttributeChip[] = [];
  if (attrs.brand) {
    chips.push({ key: `brand:${attrs.brand}`, group: '品牌', label: `品牌 · ${attrs.brand}` });
  }
  if (attrs.sugarLevel) {
    chips.push({
      key: `sugarLevel:${attrs.sugarLevel}`,
      group: '糖度',
      label: SUGAR_LABELS.get(attrs.sugarLevel) || attrs.sugarLevel,
    });
  }
  if (attrs.flavor) {
    chips.push({
      key: `flavor:${attrs.flavor}`,
      group: '口味',
      label: FLAVOR_LABELS.get(attrs.flavor) || attrs.flavor,
    });
  }
  if (attrs.caffeine) {
    chips.push({
      key: `caffeine:${attrs.caffeine}`,
      group: '咖啡因',
      label: CAFFEINE_LABELS.get(attrs.caffeine) || attrs.caffeine,
    });
  }
  for (const code of attrs.dietaryTags) {
    chips.push({
      key: `dietary:${code}`,
      group: '饮食',
      label: DIETARY_LABELS.get(code) || code,
    });
  }
  for (const code of attrs.scenarios) {
    chips.push({
      key: `scenario:${code}`,
      group: '场景',
      label: SCENARIO_LABELS.get(code) || code,
    });
  }
  for (const code of attrs.traits) {
    chips.push({
      key: `trait:${code}`,
      group: '特点',
      label: TRAIT_LABELS.get(code) || code,
    });
  }
  for (const tag of attrs.tags) {
    chips.push({ key: `tag:${tag}`, group: '标签', label: tag });
  }
  return chips;
}

export interface ProductAttributeDetailRow {
  key: string;
  label: string;
  value: string;
}

export function formatProductAttributeRows(raw: unknown): ProductAttributeDetailRow[] {
  const attrs = normalizeProductAttributesDraft(raw);
  const rows: ProductAttributeDetailRow[] = [];
  if (attrs.brand) rows.push({ key: 'brand', label: '品牌', value: attrs.brand });
  if (attrs.flavor) {
    rows.push({
      key: 'flavor',
      label: '口味风味',
      value: FLAVOR_LABELS.get(attrs.flavor) || attrs.flavor,
    });
  }
  if (attrs.sugarLevel) {
    rows.push({
      key: 'sugarLevel',
      label: '含糖量',
      value: SUGAR_LABELS.get(attrs.sugarLevel) || attrs.sugarLevel,
    });
  }
  if (attrs.caffeine) {
    rows.push({
      key: 'caffeine',
      label: '咖啡因',
      value: CAFFEINE_LABELS.get(attrs.caffeine) || attrs.caffeine,
    });
  }
  if (attrs.dietaryTags.length) {
    rows.push({
      key: 'dietaryTags',
      label: '饮食/忌口标签',
      value: attrs.dietaryTags.map((c) => DIETARY_LABELS.get(c) || c).join(' · '),
    });
  }
  if (attrs.scenarios.length) {
    rows.push({
      key: 'scenarios',
      label: '适用校园场景',
      value: attrs.scenarios.map((c) => SCENARIO_LABELS.get(c) || c).join(' · '),
    });
  }
  if (attrs.traits.length) {
    rows.push({
      key: 'traits',
      label: '商品特点',
      value: attrs.traits.map((c) => TRAIT_LABELS.get(c) || c).join(' · '),
    });
  }
  if (attrs.tags.length) {
    rows.push({ key: 'tags', label: '商户标签', value: attrs.tags.join(' · ') });
  }
  return rows;
}

export interface SkuSpecSummaryItem {
  key: string;
  label: string;
  value: string;
}

export function formatSkuSpecSummary(raw: unknown): SkuSpecSummaryItem[] {
  if (!raw || typeof raw !== 'object') return [];
  const obj = raw as Record<string, unknown>;
  const items: SkuSpecSummaryItem[] = [];
  const pushNum = (key: string, label: string, unit: string) => {
    const val = Number(obj[key]);
    if (Number.isFinite(val) && val > 0) {
      items.push({ key, label, value: `${val} ${unit}` });
    }
  };
  pushNum('netVolumeMl', '净含量', 'ml');
  pushNum('netWeightG', '净重', 'g');
  pushNum('packCount', '包装件数', '件');
  if (obj.color && stripControlChars(obj.color)) {
    items.push({ key: 'color', label: '颜色', value: stripControlChars(obj.color) });
  }
  if (obj.size && stripControlChars(obj.size)) {
    items.push({ key: 'size', label: '尺码/型号', value: stripControlChars(obj.size) });
  }
  pushNum('powerWatt', '功率', 'W');
  if (typeof obj.rechargeable === 'boolean') {
    items.push({
      key: 'rechargeable',
      label: '可充电',
      value: obj.rechargeable ? '支持充电' : '非充电',
    });
  }
  if (obj.unitLabel && stripControlChars(obj.unitLabel)) {
    items.push({ key: 'unitLabel', label: '单位规格', value: stripControlChars(obj.unitLabel) });
  }
  return items;
}

export function formatAttributeValueForCompare(dimKeyOrLabel: string, rawValue: unknown): string {
  if (rawValue === null || rawValue === undefined) return '';
  const canonicalKey =
    DIMENSION_ALIAS_TO_CANONICAL_KEY[String(dimKeyOrLabel || '').trim()] ||
    DIMENSION_ALIAS_TO_CANONICAL_KEY[
      String(dimKeyOrLabel || '')
        .trim()
        .toLowerCase()
    ] ||
    String(dimKeyOrLabel || '').trim();

  if (Array.isArray(rawValue)) {
    const mapped = rawValue
      .map((v) => formatAttributeValueForCompare(canonicalKey, v))
      .filter(Boolean);
    return mapped.join(' · ');
  }

  const text = String(rawValue).trim();
  if (!text) return '';

  if (canonicalKey === 'netVolumeMl' && /^\d+(?:\.\d+)?$/.test(text)) return `${text} ml`;
  if (canonicalKey === 'netWeightG' && /^\d+(?:\.\d+)?$/.test(text)) return `${text} g`;
  if (canonicalKey === 'packCount' && /^\d+$/.test(text)) return `${text} 件`;
  if (canonicalKey === 'powerWatt' && /^\d+(?:\.\d+)?$/.test(text)) return `${text} W`;
  if (canonicalKey === 'rechargeable') {
    if (text === 'true') return '支持充电';
    if (text === 'false') return '非充电';
  }

  if (text.includes(',')) {
    return text
      .split(',')
      .map((part) => {
        const clean = part.trim();
        return ALL_VALUE_LABELS.get(clean) || clean;
      })
      .filter(Boolean)
      .join(' · ');
  }

  return ALL_VALUE_LABELS.get(text) || text;
}

/**
 * 格式化导购 Offer 扁平化 attributes（含商品属性与 SKU 数值规格），用于画布详情与提示展示。
 */
export function formatOfferAttributeChips(raw: unknown): ProductAttributeChip[] {
  if (!raw || typeof raw !== 'object') return [];
  const chips = formatProductAttributeChips(raw);
  const seen = new Set(chips.map((c) => c.key));
  const obj = raw as Record<string, unknown>;
  for (const spec of formatSkuSpecSummary(obj)) {
    const k = `spec:${spec.key}`;
    if (seen.has(k)) continue;
    seen.add(k);
    chips.push({ key: k, group: spec.label, label: `${spec.label} ${spec.value}` });
  }
  return chips;
}

export const DEFAULT_LOCAL_RETRIEVAL_NOTICE =
  '当前处于基础检索降级模式（未接入大语言模型）：仅基于关键词、商品属性标签与库存/预算规则提供确定性筛选结果。';

export const DEFAULT_LOCAL_FALLBACK_NOTICE =
  '远程模型本轮调用异常，已自动降级为本地检索推荐；未执行任何购物操作。';

export function resolveGuideDegradedNotice(
  mode: unknown,
  warning?: unknown,
  diagnostics?: {
    answerSource?: string | null;
    fallbackReason?: string | null;
    genUiParseStatus?: string | null;
  } | null,
): string {
  const m = String(mode || '').trim();
  const w = String(warning || '').trim();
  const source = String(diagnostics?.answerSource || '').trim();
  if (source === 'RULE_FAST_PATH') {
    return w;
  }
  if (source === 'GUARDRAIL_REWRITE') {
    return w || '模型输出未通过实时权限或库存复验，已切换为服务端核验结果。';
  }
  if (source === 'REAL_LLM_PARSE_FALLBACK') {
    return w || '真实模型已生成导购说明，部分结构化 UI 块解析失败，已使用实时权威卡片兜底展示。';
  }
  if (m === 'LOCAL_FALLBACK' || source === 'LOCAL_FALLBACK') {
    if (!w) return DEFAULT_LOCAL_FALLBACK_NOTICE;
    return w.includes('降级') || w.includes('兜底') ? w : `本地检索兜底：${w}`;
  }
  if (m === 'LOCAL_RETRIEVAL_DEMO' || source === 'LLM_UNCONFIGURED') {
    if (!w) return DEFAULT_LOCAL_RETRIEVAL_NOTICE;
    return w.includes('降级') || w.includes('基础检索') ? w : `基础检索降级模式：${w}`;
  }
  return w;
}
