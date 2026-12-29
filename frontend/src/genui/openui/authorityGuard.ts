/**
 * Render-layer authoritative catalog guard for OpenUI React islands.
 *
 * Enforces single-truth pricing and stock display even when unverified OpenUI Lang
 * expressions bypass host functions (e.g. hardcoded currency literals, full-width
 * digits, colloquial Chinese prices, cross-SKU price collisions, split-node currency,
 * fake chart series, or fabricated table cells).
 */

export interface ActiveSkuItemSummary {
  skuId: string;
  title: string;
  qty: number;
  unitPrice: number;
}

export interface AuthoritativeSkuRecord {
  skuId: string;
  productId?: string;
  merchantId?: string;
  merchantName?: string;
  storeName?: string;
  pickupZone?: string;
  closingTime?: string;
  title?: string;
  specKey?: string;
  imageUrl?: string;
  priceCent: number;
  unitPriceCent?: number;
  unitPriceLabel?: string;
  priceLabel?: string;
  available: number;
  tradable?: boolean;
  attributes?: Record<string, unknown>;
}

export interface OpenUiAuthoritySnapshot {
  itemsBySku?: Record<string, AuthoritativeSkuRecord>;
  items?: AuthoritativeSkuRecord[];
  planTitle?: string;
  proposalId?: string | null;
  proposalStatus?: string;
  defaultSkuIds?: string[];
  proposalQuantities?: Record<string, number>;
  budgetMaxCent?: number | null;
  totalCent?: number | null;
  remainingBudgetCent?: number | null;
  headcount?: number | null;
}

export interface ReactOpenUiBridge {
  reportSkuQty: (skuId: string, qty: number, meta?: { title?: string; unitPrice?: number }) => void;
  reportBudgetYuan: (yuan: number) => void;
  inspectSku?: (skuId: string, label?: string) => void;
  triggerAssistantAction?: (prompt: string, extraVars?: Record<string, unknown>) => void;
  reportVariables?: (vars: Record<string, unknown>) => void;
  reportOverBudget?: (over: boolean) => void;
  isOverBudget?: () => boolean;
  reportBudgetDragging?: (dragging: boolean) => void;
  isBudgetDragging?: () => boolean;
  subscribeCart?: (listener: () => void) => () => void;
  getCartVersion?: () => number;
  getActiveItems?: () => ActiveSkuItemSummary[];
  hasReportedAuthoritativeRows?: () => boolean;
}

export interface OpenUiAssistantActionPayload {
  prompt: string;
  variables: Record<string, unknown>;
}

export interface AuthorityGuardRuntimeState {
  activeItems?: ActiveSkuItemSummary[];
  activeBudgetCent?: number | null;
  activePeople?: number | null;
  evaluatedQtyBySku?: Record<string, number>;
  evaluatedSumsCent?: Set<number>;
  version?: number;
}

export interface AllowedAuthorityNumbers {
  hasAuthority: boolean;
  itemsBySku: Record<string, AuthoritativeSkuRecord>;
  allowedCents: Set<number>;
  singlePriceCents: Set<number>;
  unitMetricCents: Set<number>;
  allowedStocks: Set<number>;
  budgetCents?: Set<number>;
}

const CURRENCY_PATTERN_RE =
  /(?:[-−]?(?:[¥￥]\s*|(?:US)?\$(?=\s*[\d０-９])\s*|(?<![A-Za-z])(?:RMB|CNY|USD)\s*)[-−]?[\d０-９]+(?:[,，、][\d０-９]{3})*(?:[.．][\d０-９]+)?(?:\s*[元块]钱?)?(?:\s*\/\s*(?:100ml|100g|500ml|500g|1000ml|1kg|kg|ml|g|L|件|瓶|包|支|盒|袋|罐|杯|份|个|桶|提|箱|组|听|张|本)(?![A-Za-z0-9\u4e00-\u9fa5]))?|[\d０-９]+(?:[,，、][\d０-９]{3})*(?:[.．][\d０-９]+)?\s*(?:RMB|CNY|USD)\b|(?<!第)(?<!第 )[\d０-９]+\s*(?:元|块)\s*[\d０-９]{1,2}(?:\s*(?:[毛角]|分(?!钟)))?钱?(?!\s*(?:[\d０-９.．]|寸|公分|厘米|毫米|米|公里|分钟|小时|秒|天|斤|两|克|千克|公斤|升|毫升|平|平米|倍|折|层|楼|号|路|街|栋|单元|室|人|次|个|位|名|家|店|门|款|种|步|轮|项|条|页))|(?<!第)(?<!第 )[\d０-９]+(?:[,，、][\d０-９]{3})*(?:[.．][\d０-９]+)?\s*(?:元|块(?!\s*[\d０-９]+\s*(?:寸|公分|厘米|毫米|米|公里|分钟|小时|秒|天|斤|两|克|千克|公斤|升|毫升|平|平米|倍|折|层|楼|号|路|街|栋|单元|室|人|次|个|位|名|家|店|门|款|种|步|轮|项|条|页)))钱?(?:\s*\/\s*(?:100ml|100g|500ml|500g|1000ml|1kg|kg|ml|g|L|件|瓶|包|支|盒|袋|罐|杯|份|个|桶|提|箱|组|听|张|本)(?![A-Za-z0-9\u4e00-\u9fa5]))?|[一二两兩三四五六七八九十百]+[块元](?:(?:[一二两兩三四五六七八九毛角]|分(?!钟))+|[零〇](?:[一二两兩三四五六七八九]|分(?!钟))+)?钱?)/gi;

const NON_STOCK_GE_NOUNS =
  '人|名额|座|座位|位置|月|星期|礼拜|周|小时|钟头|世纪|季度|学期|学年' +
  '|点|日|问题|理由|原因|办法|方案|选项|选择|条件|步骤|阶段|部分|方面' +
  '|维度|指标|字|字符|字节|词|句|段|页|赞|评|商品|品|推荐|组合|搭配' +
  '|套餐|口味|规格|档口|门店|店铺|窗口';

const STOCK_GE_UNIT_SRC = `[件瓶包份盒袋罐支杯桶提箱听]|个(?!\\s*(?:${NON_STOCK_GE_NOUNS}))`;

const STOCK_PATTERN_RE = new RegExp(
  `(?:(?:库存量?|存货|余量)\\s*[:：]?\\s*(?:[\\d０-９]+|[一二两兩三四五六七八九十百千]+)(?:\\s*(?:${STOCK_GE_UNIT_SRC}))?` +
    `|(?:还有|现货)\\s*(?:[\\d０-９]+|[一二两兩三四五六七八九十百千]+)\\s*(?:${STOCK_GE_UNIT_SRC})` +
    `|(?:仅剩|还剩|剩余|只剩)\\s*(?:[\\d０-９]+|[一二两兩三四五六七八九十百千]+)(?:(?:\\s*(?:${STOCK_GE_UNIT_SRC}))` +
    `|(?!\\s*(?:[\\d０-９]|[一二两兩三四五六七八九十百千]|[.．]|分钟|小时|秒|天|米|公里|人|元|块|折|%|％|次|款|种|家|店|门|位|名|步|轮|项|条|页|张\\s*(?:优惠)?券|个\\s*(?:${NON_STOCK_GE_NOUNS})))))`,
  'g',
);

const FULL_WIDTH_DIGITS_RE = /[\d０-９]+/;
const CHINESE_NUMERAL_RE = /[一二两兩三四五六七八九十百千]+/;
const AGGREGATE_KEYWORDS_RE = /合计|总计|总价|小计|共|人均|分摊|AA|预算|差额|还差|超支/i;
const TOGETHER_IDIOM_FOLLOW_RE = /^[买拼凑去喝吃点分自起走聊看同]/;
const PRICE_HEADER_RE = /价格|单价|总价|合计|小计|费用|金额|元|¥|￥|price|cost|amount|total/i;
const STOCK_HEADER_RE = /库存|剩余|余量|stock/i;

const CHART_UNIT_PRICE_KEYS = new Set(['price', 'priceyuan', '价格', '单价', '售价', '现价']);
const CHART_CENT_PRICE_KEYS = new Set(['pricecent', 'unitcent']);
const CHART_NORMALIZED_UNIT_KEYS = new Set([
  'unityuan',
  'unitcent',
  'unitprice',
  'unitpriceyuan',
  '折合单价',
  '折算单价',
  '折算价',
  '折合价',
  '单位价',
]);
const CHART_NORMALIZED_UNIT_KEY_RE =
  /^(?:每100(?:ml|g|毫升|克))?(?:折算|折合|单位)(?:单)?价(?:[（(]元[)）])?$|^每100(?:ml|g|毫升|克)(?:单价|价格|成本)(?:[（(]元[)）])?$/i;
const CHART_SINGLE_PRICE_KEY_RE =
  /^(?:实时|当前|单瓶|单杯|单件)?(?:售价|现价|单价|价格)(?:[（(]元[)）])?$/i;
const CHART_AGGREGATE_PRICE_KEY_RE = /^(?:金额|总价|小计|合计)(?:[（(]元[)）])?$/i;
const CHART_GENERIC_VALUE_KEYS = new Set(['value', 'val', 'y']);
const CHART_AGGREGATE_PRICE_KEYS = new Set([
  'amount',
  'cost',
  'subtotal',
  'total',
  'totalyuan',
  'linetotal',
  '金额',
  '总价',
  '小计',
]);
const CHART_NON_PRICE_ATTR_KEYS = new Set([
  'caffeinemg',
  'caffeine',
  'sugarscore',
  'caffeinescore',
  'sugarg',
  'proteing',
  'calories',
  'kcal',
  'ml',
  'volumeml',
  'weightg',
  '咖啡因',
  '糖分',
  '热量',
  '卡路里',
  '容量',
  '克重',
]);

const CHART_NUMERIC_VALUE_RE = /^[-+−]?[$€£¥￥]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

const STANDALONE_CURRENCY_PREFIX_RE = /^[-−]?(?:¥|￥|RMB|CNY)$/i;
const LEADING_NUMBER_RE = /^(\s*[-−]?[\d０-９]+(?:[,，][\d０-９]{3})*(?:[.．][\d０-９]+)?)(.*)$/s;
const TRAILING_NUMBER_RE = /^(.*?)([-−]?[\d０-９]+(?:[,，][\d０-９]{3})*(?:[.．][\d０-９]+)?\s*)$/s;
const STANDALONE_CURRENCY_SUFFIX_RE = /^(?:元|块)钱?(?:\/(?:100ml|100g|件|瓶|包|支))?$/i;

const SPLIT_NODE_CONTAINER_KEYS = new Set(['children', 'items', 'content', 'tabs', 'steps']);
const STRUCTURAL_NON_DISPLAY_KEYS = new Set([
  'id',
  'name',
  'src',
  'url',
  'href',
  'icon',
  'variant',
  'size',
  'tone',
  'color',
  'align',
  'justify',
  'direction',
  'type',
  'chartType',
  'xKey',
  'yKey',
  'seriesKey',
  'dataKey',
  'skuId',
  'productId',
  'merchantId',
  'action',
  'onAction',
  'onChange',
  'onClick',
  'rules',
  'gap',
  'padding',
  'radius',
  'wrap',
  'className',
  'style',
  'd',
  'viewBox',
  'fill',
  'stroke',
  'points',
  'transform',
  'strokeWidth',
  'width',
  'height',
  'aspectRatio',
  'mode',
  'orientation',
  'placement',
  'unit',
  'format',
  'language',
]);

const CHINESE_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  兩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const CHINESE_UNIT_MAP: Record<string, number> = {
  十: 10,
  百: 100,
  千: 1000,
};

export function toNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function isSafeImageUrl(url?: string): boolean {
  if (!url) return false;
  const s = url.trim();
  if (s.startsWith('https://') || s.startsWith('http://')) return true;
  if (
    (s.startsWith('/media/') || s.startsWith('/images/') || s.startsWith('./images/')) &&
    !s.includes('..') &&
    !s.includes('\\')
  ) {
    return true;
  }
  return false;
}

function parseChineseInt(raw: string): number | null {
  if (!raw) return null;
  let total = 0;
  let currentDigit = 0;
  let hasDigit = false;
  let lastUnit = 0;
  let sawZero = false;
  let seenAny = false;

  for (const ch of raw) {
    if (ch in CHINESE_DIGIT_MAP) {
      const d = CHINESE_DIGIT_MAP[ch];
      seenAny = true;
      if (d === 0) {
        sawZero = true;
        currentDigit = 0;
        hasDigit = false;
      } else {
        currentDigit = d;
        hasDigit = true;
      }
      continue;
    }
    if (ch in CHINESE_UNIT_MAP) {
      const unit = CHINESE_UNIT_MAP[ch];
      seenAny = true;
      if (!hasDigit && unit === 10) {
        total += 10;
      } else if (hasDigit) {
        total += currentDigit * unit;
      } else {
        return null;
      }
      currentDigit = 0;
      hasDigit = false;
      lastUnit = unit;
      sawZero = false;
      continue;
    }
    return null;
  }

  if (!seenAny) return null;
  if (hasDigit) {
    if (lastUnit >= 100 && !sawZero) {
      total += currentDigit * (lastUnit / 10);
    } else {
      total += currentDigit;
    }
  }
  return total;
}

function parseColloquialChineseCurrencyToCent(rawToken: string): number | null {
  const cleaned = rawToken.trim().replace(/钱$/, '');
  const splitIdx = cleaned.search(/[块元]/);
  if (splitIdx <= 0) return null;
  const intPart = cleaned.slice(0, splitIdx);
  const fracPart = cleaned.slice(splitIdx + 1);
  const yuanInt = parseChineseInt(intPart);
  if (yuanInt === null) return null;

  let cents = yuanInt * 100;
  if (!fracPart) return cents;

  if (/[毛角分]/.test(fracPart)) {
    const jiaoMatch = /([一二两兩三四五六七八九])[毛角]/.exec(fracPart);
    if (jiaoMatch) {
      cents += (CHINESE_DIGIT_MAP[jiaoMatch[1]] || 0) * 10;
    }
    const fenExplicit = /([一二两兩三四五六七八九])分/.exec(fracPart);
    if (fenExplicit) {
      cents += CHINESE_DIGIT_MAP[fenExplicit[1]] || 0;
    } else {
      const fenImplicit = /[毛角]([一二两兩三四五六七八九])$/.exec(fracPart);
      if (fenImplicit) {
        cents += CHINESE_DIGIT_MAP[fenImplicit[1]] || 0;
      }
    }
    return cents;
  }

  if (/^[零〇][一二两兩三四五六七八九]$/.test(fracPart)) {
    cents += CHINESE_DIGIT_MAP[fracPart[1]] || 0;
    return cents;
  }

  if (fracPart.length === 1 && fracPart in CHINESE_DIGIT_MAP) {
    cents += CHINESE_DIGIT_MAP[fracPart] * 10;
    return cents;
  }

  if (
    fracPart.length === 2 &&
    fracPart[0] in CHINESE_DIGIT_MAP &&
    fracPart[1] in CHINESE_DIGIT_MAP
  ) {
    cents += CHINESE_DIGIT_MAP[fracPart[0]] * 10 + CHINESE_DIGIT_MAP[fracPart[1]];
    return cents;
  }

  return cents;
}

function parseUnitPriceLabelToCent(label: string): number {
  const trimmed = label.trim();
  if (!trimmed) return 0;

  const prefixed =
    /(?:[¥￥]|(?<![A-Za-z])(?:RMB|CNY)\s*)([\d０-９]+(?:[,，][\d０-９]{3})*(?:[.．][\d０-９]+)?)/i.exec(
      trimmed,
    );
  const suffixed = /([\d０-９]+(?:[,，][\d０-９]{3})*(?:[.．][\d０-９]+)?)\s*[元块]/.exec(trimmed);
  const beforeSlash = trimmed.split('/')[0] || trimmed;
  const fallback = /([\d０-９]+(?:[,，][\d０-９]{3})*(?:[.．][\d０-９]+)?)/.exec(beforeSlash);
  const rawDigits = prefixed?.[1] ?? suffixed?.[1] ?? fallback?.[1];
  if (!rawDigits) return 0;

  const normalized = rawDigits.normalize('NFKC').replace(/[,，\s]/g, '');
  const num = Number(normalized);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100);
}

export function getSkuUnitPriceCent(row: AuthoritativeSkuRecord): number {
  const directLabel = typeof row.unitPriceLabel === 'string' ? row.unitPriceLabel.trim() : '';
  const attrLabel =
    typeof row.attributes?.unitPriceLabel === 'string' ? row.attributes.unitPriceLabel.trim() : '';
  const hasLabel = Boolean(directLabel || attrLabel);
  const priceCent = Math.max(0, Math.trunc(toNum(row.priceCent, 0)));

  const direct = row.unitPriceCent;
  if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) {
    const trunc = Math.trunc(direct);
    if (hasLabel || priceCent <= 0 || trunc !== priceCent) {
      return trunc;
    }
  }
  const attrVal = row.attributes?.unitPriceCent;
  if (typeof attrVal === 'number' && Number.isFinite(attrVal) && attrVal > 0) {
    const trunc = Math.trunc(attrVal);
    if (hasLabel || priceCent <= 0 || trunc !== priceCent) {
      return trunc;
    }
  }
  if (directLabel) {
    const parsed = parseUnitPriceLabelToCent(directLabel);
    if (parsed > 0) return parsed;
  }
  if (attrLabel) {
    const parsed = parseUnitPriceLabelToCent(attrLabel);
    if (parsed > 0) return parsed;
  }
  return 0;
}

function normalizeSkuRecord(skuId: string, raw: AuthoritativeSkuRecord): AuthoritativeSkuRecord {
  const priceCent = Math.max(0, Math.trunc(toNum(raw.priceCent, 0)));
  const available = Math.max(0, Math.trunc(toNum(raw.available, 0)));
  const unitPriceLabel =
    typeof raw.unitPriceLabel === 'string' && raw.unitPriceLabel.trim()
      ? raw.unitPriceLabel.trim()
      : typeof raw.attributes?.unitPriceLabel === 'string' && raw.attributes.unitPriceLabel.trim()
        ? raw.attributes.unitPriceLabel.trim()
        : undefined;
  const unitPriceCent = getSkuUnitPriceCent({
    ...raw,
    skuId,
    priceCent,
    available,
    ...(unitPriceLabel ? { unitPriceLabel } : {}),
  });
  return {
    ...raw,
    skuId,
    priceCent,
    ...(unitPriceCent > 0 ? { unitPriceCent } : {}),
    ...(unitPriceLabel ? { unitPriceLabel } : {}),
    priceLabel: raw.priceLabel || `¥${(priceCent / 100).toFixed(2)}`,
    available,
    storeName: String(raw.storeName || raw.merchantName || '').trim(),
    merchantName: String(raw.merchantName || raw.storeName || '').trim(),
  };
}

export function normalizeAuthorityItemsBySku(
  authority?: OpenUiAuthoritySnapshot | null,
): Record<string, AuthoritativeSkuRecord> {
  const out: Record<string, AuthoritativeSkuRecord> = {};
  if (!authority || typeof authority !== 'object') return out;
  if (authority.itemsBySku && typeof authority.itemsBySku === 'object') {
    for (const [key, raw] of Object.entries(authority.itemsBySku)) {
      if (!raw || typeof raw !== 'object') continue;
      const skuId = String(raw.skuId || key || '').trim();
      if (!skuId) continue;
      out[skuId] = normalizeSkuRecord(skuId, raw);
    }
  }
  if (Object.keys(out).length === 0 && Array.isArray(authority.items)) {
    for (const raw of authority.items) {
      if (!raw || typeof raw !== 'object') continue;
      const skuId = String(raw.skuId || '').trim();
      if (!skuId) continue;
      out[skuId] = normalizeSkuRecord(skuId, raw);
    }
  }
  return out;
}

export function isCentAllowed(cent: number, allowedCents: Set<number>): boolean {
  const rounded = Math.round(cent);
  if (allowedCents.has(rounded)) return true;
  if (rounded <= 1) return false;
  return allowedCents.has(rounded - 1) || allowedCents.has(rounded + 1);
}

export function computeAllowedAuthorityNumbers(
  authority?: OpenUiAuthoritySnapshot | null,
  runtimeState?: AuthorityGuardRuntimeState | null,
): AllowedAuthorityNumbers {
  const itemsBySku = normalizeAuthorityItemsBySku(authority);
  const rows = Object.values(itemsBySku);
  const allowedCents = new Set<number>();
  const singlePriceCents = new Set<number>();
  const unitMetricCents = new Set<number>();
  const allowedStocks = new Set<number>();
  const budgetCents = new Set<number>();

  if (rows.length === 0) {
    return {
      hasAuthority: false,
      itemsBySku,
      allowedCents,
      singlePriceCents,
      unitMetricCents,
      allowedStocks,
      budgetCents,
    };
  }

  allowedCents.add(0);

  for (const row of rows) {
    const priceCent = Math.max(0, Math.trunc(toNum(row.priceCent, 0)));
    const available = Math.max(0, Math.trunc(toNum(row.available, 0)));
    allowedStocks.add(available);

    if (priceCent > 0) {
      allowedCents.add(priceCent);
      singlePriceCents.add(priceCent);
      const maxK = Math.max(1, Math.min(available > 0 ? available : 1, 99));
      for (let k = 1; k <= maxK; k += 1) {
        allowedCents.add(k * priceCent);
      }
    }
    const unitPriceCent = getSkuUnitPriceCent(row);
    if (unitPriceCent > 0) {
      allowedCents.add(unitPriceCent);
      singlePriceCents.add(unitPriceCent);
      unitMetricCents.add(unitPriceCent);
    }
  }

  const candidateSums = new Set<number>();
  if (
    typeof authority?.totalCent === 'number' &&
    Number.isFinite(authority.totalCent) &&
    authority.totalCent >= 0
  ) {
    candidateSums.add(Math.trunc(authority.totalCent));
  }

  const activeItems = Array.isArray(runtimeState?.activeItems) ? runtimeState.activeItems : [];
  if (activeItems.length > 0) {
    let liveSumCent = 0;
    for (const item of activeItems) {
      const authSku = itemsBySku[String(item?.skuId || '').trim()];
      if (!authSku || authSku.available <= 0 || authSku.tradable === false) continue;
      const qty = Math.max(0, Math.trunc(toNum(item.qty, 0)));
      liveSumCent += Math.max(0, Math.trunc(toNum(authSku.priceCent, 0))) * qty;
    }
    candidateSums.add(liveSumCent);
  }

  const evaluatedQtyBySku = runtimeState?.evaluatedQtyBySku;
  if (evaluatedQtyBySku && typeof evaluatedQtyBySku === 'object') {
    let evalSumCent = 0;
    let hasEvalEntry = false;
    for (const [rawSkuId, rawQty] of Object.entries(evaluatedQtyBySku)) {
      hasEvalEntry = true;
      const authSku = itemsBySku[String(rawSkuId || '').trim()];
      if (!authSku || authSku.available <= 0 || authSku.tradable === false) continue;
      const avail = Math.max(0, Math.trunc(toNum(authSku.available, 0)));
      const qty = Math.min(avail, Math.max(0, Math.trunc(toNum(rawQty, 0))));
      evalSumCent += Math.max(0, Math.trunc(toNum(authSku.priceCent, 0))) * qty;
    }
    if (hasEvalEntry) {
      candidateSums.add(evalSumCent);
    }
  }

  const evaluatedSumsCent = runtimeState?.evaluatedSumsCent;
  if (evaluatedSumsCent && evaluatedSumsCent.size > 0) {
    for (const s of evaluatedSumsCent) {
      if (typeof s === 'number' && Number.isFinite(s) && s >= 0) {
        candidateSums.add(Math.trunc(s));
      }
    }
  }

  const qtyMap =
    authority?.proposalQuantities && typeof authority.proposalQuantities === 'object'
      ? authority.proposalQuantities
      : {};
  const defaultIds =
    Array.isArray(authority?.defaultSkuIds) && authority.defaultSkuIds.length > 0
      ? authority.defaultSkuIds
      : Object.keys(itemsBySku);
  let defaultSumCent = 0;
  for (const skuId of defaultIds) {
    const authSku = itemsBySku[String(skuId || '').trim()];
    if (!authSku || authSku.available <= 0 || authSku.tradable === false) continue;
    const rawQty = qtyMap[authSku.skuId];
    const qty =
      typeof rawQty === 'number' && Number.isFinite(rawQty) && rawQty > 0 ? Math.trunc(rawQty) : 1;
    defaultSumCent += Math.max(0, Math.trunc(toNum(authSku.priceCent, 0))) * qty;
  }
  if (defaultSumCent > 0) {
    candidateSums.add(defaultSumCent);
  }

  const explicitPeopleCandidates = new Set<number>();
  if (
    typeof runtimeState?.activePeople === 'number' &&
    Number.isFinite(runtimeState.activePeople) &&
    runtimeState.activePeople > 0
  ) {
    explicitPeopleCandidates.add(Math.trunc(runtimeState.activePeople));
  }
  if (
    typeof authority?.headcount === 'number' &&
    Number.isFinite(authority.headcount) &&
    authority.headcount > 0
  ) {
    explicitPeopleCandidates.add(Math.trunc(authority.headcount));
  }

  const peopleCandidates = new Set<number>(explicitPeopleCandidates);
  for (let p = 1; p <= 20; p += 1) {
    peopleCandidates.add(p);
  }

  for (const sumVal of candidateSums) {
    allowedCents.add(sumVal);
    for (const people of peopleCandidates) {
      allowedCents.add(Math.round(sumVal / people));
    }
  }

  const budgets: number[] = [];
  if (
    typeof authority?.budgetMaxCent === 'number' &&
    Number.isFinite(authority.budgetMaxCent) &&
    authority.budgetMaxCent > 0
  ) {
    budgets.push(Math.trunc(authority.budgetMaxCent));
  }
  if (
    typeof runtimeState?.activeBudgetCent === 'number' &&
    Number.isFinite(runtimeState.activeBudgetCent) &&
    runtimeState.activeBudgetCent > 0
  ) {
    budgets.push(Math.trunc(runtimeState.activeBudgetCent));
  }
  for (const budget of budgets) {
    budgetCents.add(budget);
    allowedCents.add(budget);
    for (const people of explicitPeopleCandidates) {
      allowedCents.add(Math.round(budget / people));
    }
    for (const sumVal of candidateSums) {
      allowedCents.add(Math.abs(budget - sumVal));
    }
  }

  if (
    typeof authority?.remainingBudgetCent === 'number' &&
    Number.isFinite(authority.remainingBudgetCent) &&
    authority.remainingBudgetCent >= 0
  ) {
    allowedCents.add(Math.trunc(authority.remainingBudgetCent));
  }

  return {
    hasAuthority: true,
    itemsBySku,
    allowedCents,
    singlePriceCents,
    unitMetricCents,
    allowedStocks,
    budgetCents,
  };
}

function parseCurrencyTokenToCent(rawToken: string): number | null {
  if (CHINESE_NUMERAL_RE.test(rawToken) && !FULL_WIDTH_DIGITS_RE.test(rawToken)) {
    return parseColloquialChineseCurrencyToCent(rawToken);
  }
  const nfkc = rawToken.normalize('NFKC').trim();
  const colloqDigits = /^([-−]?\d+)\s*[块元]\s*(\d{1,2})(?:\s*[毛角分])?钱?$/.exec(
    nfkc.replace(/−/g, '-'),
  );
  if (colloqDigits) {
    const yuan = Math.abs(Number.parseInt(colloqDigits[1], 10));
    const frac =
      colloqDigits[2].length === 1
        ? Number.parseInt(colloqDigits[2], 10) * 10
        : Number.parseInt(colloqDigits[2], 10);
    return yuan * 100 + frac;
  }
  const normalized = nfkc
    .replace(
      /\s*\/\s*(?:100ml|100g|500ml|500g|1000ml|1kg|kg|ml|g|L|件|瓶|包|支|盒|袋|罐|杯|份|个|桶|提|箱|组|听|张|本)$/i,
      '',
    )
    .replace(/RMB|CNY|USD/gi, '')
    .replace(/US\$/gi, '')
    .replace(/[¥￥$元块钱,，、\s]/g, '')
    .replace(/−/g, '-');
  const num = Number(normalized);
  if (!Number.isFinite(num)) return null;
  return Math.abs(Math.round(num * 100));
}

function parseStockTokenToCount(rawToken: string): number | null {
  const digits = FULL_WIDTH_DIGITS_RE.exec(rawToken);
  if (digits) {
    const count = Number.parseInt(digits[0].normalize('NFKC'), 10);
    return Number.isFinite(count) ? count : null;
  }
  const cn = CHINESE_NUMERAL_RE.exec(rawToken);
  if (cn) {
    return parseChineseInt(cn[0]);
  }
  return null;
}

function hasSharedCjkSubstring(text: string, title: string, minLen = 3): boolean {
  const runs = title.match(/[\u4e00-\u9fff]+/g);
  if (!runs) return false;
  for (const run of runs) {
    if (run.length < minLen) continue;
    for (let i = 0; i <= run.length - minLen; i += 1) {
      if (text.includes(run.slice(i, i + minLen))) {
        return true;
      }
    }
  }
  return false;
}

function findUniquelyMentionedSku(
  text: string,
  itemsBySku: Record<string, AuthoritativeSkuRecord>,
): AuthoritativeSkuRecord | null {
  if (AGGREGATE_KEYWORDS_RE.test(text)) return null;
  const normalizedText = text.normalize('NFKC').toLowerCase();
  const skus = Object.values(itemsBySku).filter(
    (s) => typeof s.title === 'string' && s.title.trim().length >= 2,
  );
  if (skus.length === 0) return null;

  const fullMatches = skus.filter((s) =>
    normalizedText.includes(String(s.title).trim().normalize('NFKC').toLowerCase()),
  );
  if (fullMatches.length === 1) return fullMatches[0];
  if (fullMatches.length > 1) {
    const sorted = [...fullMatches].sort(
      (a, b) => String(b.title).trim().length - String(a.title).trim().length,
    );
    const longest = String(sorted[0].title).trim().normalize('NFKC').toLowerCase();
    if (
      sorted
        .slice(1)
        .every((s) => longest.includes(String(s.title).trim().normalize('NFKC').toLowerCase()))
    ) {
      return sorted[0];
    }
    return null;
  }

  const partialMatches = skus.filter((s) => hasSharedCjkSubstring(text, String(s.title).trim(), 3));
  return partialMatches.length === 1 ? partialMatches[0] : null;
}

function buildSkuScopedAllowed(
  sku: AuthoritativeSkuRecord,
  isUnitPriceContext: boolean,
): { cents: Set<number>; stocks: Set<number> } {
  const cents = new Set<number>([0]);
  const priceCent = Math.max(0, Math.trunc(toNum(sku.priceCent, 0)));
  const available = Math.max(0, Math.trunc(toNum(sku.available, 0)));
  const unitPriceCent = getSkuUnitPriceCent(sku);

  if (priceCent > 0) {
    cents.add(priceCent);
    if (!isUnitPriceContext) {
      const maxK = Math.max(1, Math.min(available > 0 ? available : 1, 99));
      for (let k = 1; k <= maxK; k += 1) {
        cents.add(k * priceCent);
      }
    }
  }
  if (unitPriceCent > 0) {
    cents.add(unitPriceCent);
  }
  return { cents, stocks: new Set<number>([available]) };
}

export function sanitizeUnlockedDisplayText(text: string): string {
  if (typeof text !== 'string' || !text) {
    return text;
  }
  const afterCurrency = text.replace(CURRENCY_PATTERN_RE, (match, offset: number, full: string) => {
    if (match === '一块') {
      const after = full.slice(offset + match.length);
      if (TOGETHER_IDIOM_FOLLOW_RE.test(after)) return match;
    }
    return '实时锁定价';
  });
  return afterCurrency.replace(STOCK_PATTERN_RE, '实时库存');
}

export function sanitizeOpenUiDisplayText(text: string, allowed: AllowedAuthorityNumbers): string {
  if (!allowed.hasAuthority || typeof text !== 'string' || !text) {
    return text;
  }
  const mentionedSku = findUniquelyMentionedSku(text, allowed.itemsBySku);
  const skuScope = mentionedSku ? buildSkuScopedAllowed(mentionedSku, /单价/.test(text)) : null;
  const effectiveCents = skuScope ? skuScope.cents : allowed.allowedCents;
  const effectiveStocks = skuScope ? skuScope.stocks : allowed.allowedStocks;

  const afterCurrency = text.replace(CURRENCY_PATTERN_RE, (match, offset: number, full: string) => {
    if (match === '一块') {
      const after = full.slice(offset + match.length);
      if (TOGETHER_IDIOM_FOLLOW_RE.test(after)) return match;
    }
    const nfkcMatch = match.normalize('NFKC').trim();
    if (/\$|\bUSD\b/i.test(nfkcMatch)) {
      return '实时锁定价';
    }
    const before = full.slice(Math.max(0, offset - 16), offset);
    if (
      /(?:原|日常|划线|市场|门市|吊牌|专柜|官方|指导|参考|零售|建议|平时|标|定|原售)价\s*[:：]?\s*$/.test(
        before,
      )
    ) {
      return '实时锁定价';
    }
    const cent = parseCurrencyTokenToCent(match);
    if (cent === null) return match;
    if (cent === 0 && /(?:(?<!总)价|到手|折后)/.test(full)) {
      return '实时锁定价';
    }
    if (/(?<!总)价\s*[:：]?\s*$/.test(before)) {
      if (mentionedSku) {
        const singleScope = buildSkuScopedAllowed(mentionedSku, true);
        return isCentAllowed(cent, singleScope.cents) ? match : '实时锁定价';
      }
      return isCentAllowed(cent, allowed.singlePriceCents) ? match : '实时锁定价';
    }
    if (/\/\s*(?:100ml|100g)$/i.test(nfkcMatch)) {
      if (mentionedSku) {
        const uc = getSkuUnitPriceCent(mentionedSku);
        return uc > 0 && Math.abs(cent - uc) <= 1 ? match : '实时锁定价';
      }
      return isCentAllowed(cent, allowed.unitMetricCents) ? match : '实时锁定价';
    }
    if (mentionedSku && allowed.budgetCents && isCentAllowed(cent, allowed.budgetCents)) {
      const after = full.slice(offset + match.length, offset + match.length + 10);
      if (
        /(?:以内|以下|左右|预算|上限|内)$/.test(nfkcMatch) ||
        /^\s*(?:以内|以下|左右|预算|上限|内)/.test(after) ||
        /(?:预算|上限|控制在|不超过)\s*[:：]?\s*$/.test(before)
      ) {
        return match;
      }
    }
    return isCentAllowed(cent, effectiveCents) ? match : '实时锁定价';
  });
  return afterCurrency.replace(STOCK_PATTERN_RE, (match) => {
    const count = parseStockTokenToCount(match);
    if (count === null) return match;
    return effectiveStocks.has(count) ? match : '实时库存';
  });
}

function matchChartRowToSku(
  row: Record<string, unknown>,
  itemsBySku: Record<string, AuthoritativeSkuRecord>,
): AuthoritativeSkuRecord | undefined {
  const directSkuId = typeof row.skuId === 'string' ? row.skuId.trim() : '';
  if (directSkuId && itemsBySku[directSkuId]) {
    return itemsBySku[directSkuId];
  }
  const candidateLabels = [
    row.name,
    row.title,
    row.label,
    row.product,
    row.item,
    row['名称'],
    row['商品'],
    row['品名'],
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
  if (candidateLabels.length === 0) return undefined;

  const skus = Object.values(itemsBySku);
  for (const label of candidateLabels) {
    const exactMatches = skus.filter((s) => String(s.title || '').trim() === label);
    if (exactMatches.length === 1) return exactMatches[0];
  }
  return undefined;
}

function parseChartNumeric(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const normalized = value.normalize('NFKC').trim();
    if (!CHART_NUMERIC_VALUE_RE.test(normalized)) return null;
    const cleaned = normalized.replace(/[$€£¥￥,\s]/g, '').replace(/−/g, '-');
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function isChartNonPriceAttrAllowed(
  normalizedKey: string,
  numeric: number,
  sku?: AuthoritativeSkuRecord,
): boolean {
  if (numeric < 0 || numeric > 2000) return false;
  if (!sku) return true;
  const keyToAttr: Record<string, string[]> = {
    caffeinemg: ['caffeineMg', 'caffeine_mg'],
    caffeine: ['caffeineMg', 'caffeine_mg'],
    咖啡因: ['caffeineMg', 'caffeine_mg'],
    sugarscore: ['sugarScore', 'sugar_score'],
    糖分: ['sugarScore', 'sugar_score'],
    caffeinescore: ['caffeineScore', 'caffeine_score'],
  };
  const candidates = keyToAttr[normalizedKey];
  if (!candidates) return true;
  const factSources: Array<Record<string, unknown> | undefined> = [
    sku as unknown as Record<string, unknown>,
    sku.attributes,
  ];
  for (const src of factSources) {
    if (!src || typeof src !== 'object') continue;
    for (const field of candidates) {
      const val = src[field];
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        return Math.abs(numeric - val) <= 0.011;
      }
    }
  }
  return true;
}

function isChartGenericValueAllowedForSku(numeric: number, sku: AuthoritativeSkuRecord): boolean {
  const priceYuan = Math.max(0, Math.trunc(toNum(sku.priceCent, 0))) / 100;
  if (Math.abs(numeric - priceYuan) <= 0.011) return true;

  const unitCent = getSkuUnitPriceCent(sku);
  if (unitCent > 0 && Math.abs(numeric - unitCent / 100) <= 0.011) return true;

  const available = Math.max(0, Math.trunc(toNum(sku.available, 0)));
  if (Math.abs(numeric - available) <= 1e-6) return true;

  const factSources: Array<Record<string, unknown> | undefined> = [
    sku as unknown as Record<string, unknown>,
    sku.attributes,
  ];
  for (const src of factSources) {
    if (!src || typeof src !== 'object') continue;
    for (const factKey of [
      'caffeineMg',
      'sugarScore',
      'caffeineScore',
      'caffeine_mg',
      'sugar_score',
      'caffeine_score',
    ]) {
      const factVal = src[factKey];
      if (typeof factVal === 'number' && Number.isFinite(factVal)) {
        if (Math.abs(numeric - factVal) <= 0.011) return true;
      }
    }
  }
  return false;
}

export function sanitizeChartRows(rows: unknown, allowed: AllowedAuthorityNumbers): unknown {
  if (!allowed.hasAuthority || !Array.isArray(rows)) {
    return rows;
  }
  const sanitized: unknown[] = [];

  for (const rawRow of rows) {
    if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) {
      sanitized.push(rawRow);
      continue;
    }
    const row = rawRow as Record<string, unknown>;
    const matchedSku = matchChartRowToSku(row, allowed.itemsBySku);
    const out: Record<string, unknown> = {};
    let dropRow = false;

    for (const [key, value] of Object.entries(row)) {
      const normalizedKey = key
        .trim()
        .toLowerCase()
        .replace(/[_-\s]/g, '');

      if (CHART_GENERIC_VALUE_KEYS.has(normalizedKey)) {
        const numeric = parseChartNumeric(value);
        if (numeric === null) {
          out[key] = typeof value === 'string' ? sanitizeOpenUiDisplayText(value, allowed) : value;
          continue;
        }
        if (matchedSku) {
          if (isChartGenericValueAllowedForSku(numeric, matchedSku)) {
            out[key] = value;
          } else {
            dropRow = true;
            break;
          }
        } else {
          const valCent = Math.round(numeric * 100);
          if (isCentAllowed(valCent, allowed.allowedCents)) {
            out[key] = value;
          } else {
            dropRow = true;
            break;
          }
        }
        continue;
      }

      if (
        CHART_NORMALIZED_UNIT_KEYS.has(normalizedKey) ||
        CHART_NORMALIZED_UNIT_KEY_RE.test(normalizedKey)
      ) {
        const numeric = parseChartNumeric(value);
        if (numeric === null) {
          out[key] = typeof value === 'string' ? sanitizeOpenUiDisplayText(value, allowed) : value;
          continue;
        }
        if (matchedSku) {
          const unitCent = getSkuUnitPriceCent(matchedSku);
          const valCent =
            normalizedKey === 'unitcent' ? Math.round(numeric) : Math.round(numeric * 100);
          if (unitCent > 0) {
            if (Math.abs(valCent - unitCent) <= 1) {
              out[key] = value;
              continue;
            }
            dropRow = true;
            break;
          }
          const authPriceCent = Math.max(0, Math.trunc(toNum(matchedSku.priceCent, 0)));
          if (authPriceCent > 0 && Math.abs(valCent - authPriceCent) <= 1) {
            out[key] = value;
            continue;
          }
          dropRow = true;
          break;
        }
        const valCent =
          normalizedKey === 'unitcent' ? Math.round(numeric) : Math.round(numeric * 100);
        if (isCentAllowed(valCent, allowed.singlePriceCents)) {
          out[key] = value;
        } else {
          dropRow = true;
          break;
        }
        continue;
      }

      if (
        CHART_UNIT_PRICE_KEYS.has(normalizedKey) ||
        CHART_SINGLE_PRICE_KEY_RE.test(normalizedKey) ||
        normalizedKey === 'pricecent'
      ) {
        const numeric = parseChartNumeric(value);
        if (numeric === null) {
          out[key] = typeof value === 'string' ? sanitizeOpenUiDisplayText(value, allowed) : value;
          continue;
        }
        if (matchedSku) {
          const authPriceCent = Math.max(0, Math.trunc(toNum(matchedSku.priceCent, 0)));
          const valCent =
            normalizedKey === 'pricecent' ? Math.round(numeric) : Math.round(numeric * 100);
          if (authPriceCent > 0 && Math.abs(valCent - authPriceCent) <= 1) {
            out[key] = value;
            continue;
          }
          dropRow = true;
          break;
        }
        const valCent =
          normalizedKey === 'pricecent' ? Math.round(numeric) : Math.round(numeric * 100);
        if (isCentAllowed(valCent, allowed.singlePriceCents)) {
          out[key] = value;
        } else {
          dropRow = true;
          break;
        }
        continue;
      }

      if (
        CHART_AGGREGATE_PRICE_KEYS.has(normalizedKey) ||
        CHART_AGGREGATE_PRICE_KEY_RE.test(normalizedKey)
      ) {
        const numeric = parseChartNumeric(value);
        if (numeric === null) {
          out[key] = typeof value === 'string' ? sanitizeOpenUiDisplayText(value, allowed) : value;
          continue;
        }
        const valCent = Math.round(numeric * 100);
        if (matchedSku) {
          const skuScope = buildSkuScopedAllowed(matchedSku, false);
          if (isCentAllowed(valCent, skuScope.cents)) {
            out[key] = value;
          } else {
            dropRow = true;
            break;
          }
        } else if (isCentAllowed(valCent, allowed.allowedCents)) {
          out[key] = value;
        } else {
          dropRow = true;
          break;
        }
        continue;
      }

      const unknownNumeric = parseChartNumeric(value);
      if (unknownNumeric !== null) {
        if (
          CHART_NON_PRICE_ATTR_KEYS.has(normalizedKey) &&
          isChartNonPriceAttrAllowed(normalizedKey, unknownNumeric, matchedSku)
        ) {
          out[key] = value;
          continue;
        }
        dropRow = true;
        break;
      }

      if (/价|price|cost|msrp/i.test(key)) {
        dropRow = true;
        break;
      }

      out[key] = typeof value === 'string' ? sanitizeOpenUiDisplayText(value, allowed) : value;
    }

    if (!dropRow) {
      sanitized.push(out);
    }
  }

  return sanitized;
}

interface OpenUiElementNode {
  type: 'element';
  typeName: string;
  props?: Record<string, unknown>;
}

function isElementNode(value: unknown): value is OpenUiElementNode {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === 'element',
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const rec = value as Record<string, unknown>;
  if ('$$typeof' in rec || '__reactive' in rec || '$binding' in rec || 'setValue' in rec) {
    return false;
  }
  if (Array.isArray(rec.steps)) return false;
  if (typeof rec.target === 'string' && ('type' in rec || 'source' in rec || 'value' in rec)) {
    return false;
  }
  return true;
}

interface ExtractedNodeText {
  text: string;
  propKey?: 'text' | 'label' | 'title';
}

function extractNodeDisplayText(node: unknown): ExtractedNodeText | null {
  if (typeof node === 'string') {
    return { text: node };
  }
  if (!isElementNode(node) || !node.props || typeof node.props !== 'object') {
    return null;
  }
  for (const key of ['text', 'label', 'title'] as const) {
    const val = node.props[key];
    if (typeof val === 'string') {
      return { text: val, propKey: key };
    }
    if (key === 'text' && Array.isArray(val) && val.every((part) => typeof part === 'string')) {
      return { text: val.join(''), propKey: key };
    }
  }
  return null;
}

function replaceNodeDisplayText(
  node: unknown,
  extracted: ExtractedNodeText,
  nextText: string,
): unknown {
  if (typeof node === 'string') {
    return nextText;
  }
  if (isElementNode(node) && extracted.propKey && node.props) {
    return {
      ...node,
      props: {
        ...node.props,
        [extracted.propKey]: nextText,
      },
    };
  }
  return node;
}

function sanitizeSplitNodeCurrencyArray(
  items: unknown[],
  allowed: AllowedAuthorityNumbers,
): unknown[] {
  if (items.length < 2) return items;
  let next: unknown[] | null = null;

  for (let i = 0; i < items.length - 1; i += 1) {
    const leftNode = next ? next[i] : items[i];
    const rightNode = next ? next[i + 1] : items[i + 1];
    const left = extractNodeDisplayText(leftNode);
    const right = extractNodeDisplayText(rightNode);
    if (!left || !right) continue;

    const leftNorm = left.text.normalize('NFKC').trim();
    if (STANDALONE_CURRENCY_PREFIX_RE.test(leftNorm)) {
      const m = LEADING_NUMBER_RE.exec(right.text);
      if (m) {
        const combined = `${leftNorm}${m[1].trim()}`;
        const sanitized = sanitizeOpenUiDisplayText(combined, allowed);
        if (sanitized !== combined) {
          if (!next) next = items.slice();
          next[i] = replaceNodeDisplayText(leftNode, left, '');
          next[i + 1] = replaceNodeDisplayText(
            rightNode,
            right,
            `实时锁定价${sanitizeOpenUiDisplayText(m[2], allowed)}`,
          );
          i += 1;
          continue;
        }
      }
    }

    const rightNorm = right.text.normalize('NFKC').trim();
    if (STANDALONE_CURRENCY_SUFFIX_RE.test(rightNorm)) {
      const m = TRAILING_NUMBER_RE.exec(left.text);
      if (m) {
        const combined = `${m[2].trim()}${rightNorm}`;
        const sanitized = sanitizeOpenUiDisplayText(combined, allowed);
        if (sanitized !== combined) {
          if (!next) next = items.slice();
          next[i] = replaceNodeDisplayText(
            leftNode,
            left,
            `${sanitizeOpenUiDisplayText(m[1], allowed)}实时锁定价`,
          );
          next[i + 1] = replaceNodeDisplayText(rightNode, right, '');
          i += 1;
        }
      }
    }
  }

  return next ?? items;
}

function coalesceAndSanitizeTextParts(
  parts: unknown[],
  allowed: AllowedAuthorityNumbers,
): unknown[] {
  const flat: unknown[] = [];
  for (const part of parts) {
    if (Array.isArray(part)) {
      flat.push(...part);
    } else {
      flat.push(part);
    }
  }
  const coalesced: unknown[] = [];
  let stringBuf = '';
  for (const item of flat) {
    if (typeof item === 'string') {
      stringBuf += item;
    } else {
      if (stringBuf) {
        coalesced.push(sanitizeOpenUiDisplayText(stringBuf, allowed));
        stringBuf = '';
      }
      coalesced.push(item);
    }
  }
  if (stringBuf) {
    coalesced.push(sanitizeOpenUiDisplayText(stringBuf, allowed));
  }
  return sanitizeSplitNodeCurrencyArray(coalesced, allowed);
}

function sanitizeDisplayValue(
  value: unknown,
  allowed: AllowedAuthorityNumbers,
  parentKey?: string,
  sanitizeNestedElements = false,
): unknown {
  if (typeof value === 'string') {
    if (parentKey && STRUCTURAL_NON_DISPLAY_KEYS.has(parentKey)) {
      return value;
    }
    return sanitizeOpenUiDisplayText(value, allowed);
  }
  if (Array.isArray(value)) {
    const afterSplit =
      parentKey && SPLIT_NODE_CONTAINER_KEYS.has(parentKey)
        ? sanitizeSplitNodeCurrencyArray(value, allowed)
        : value;
    let changed = afterSplit !== value;
    const mapped = afterSplit.map((item) => {
      const nextItem = sanitizeDisplayValue(item, allowed, undefined, sanitizeNestedElements);
      if (nextItem !== item) changed = true;
      return nextItem;
    });
    return changed ? mapped : value;
  }
  if (isElementNode(value)) {
    if (sanitizeNestedElements && value.props && typeof value.props === 'object') {
      const nextProps = sanitizeComponentProps(value.typeName, value.props, allowed);
      return nextProps === value.props ? value : { ...value, props: nextProps };
    }
    return value;
  }
  if (isPlainRecord(value)) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const nextV = STRUCTURAL_NON_DISPLAY_KEYS.has(k)
        ? v
        : sanitizeDisplayValue(v, allowed, k, sanitizeNestedElements);
      if (nextV !== v) changed = true;
      out[k] = nextV;
    }
    return changed ? out : value;
  }
  return value;
}

export function sanitizeComponentProps(
  componentName: string,
  rawProps: Record<string, unknown>,
  allowed: AllowedAuthorityNumbers,
): Record<string, unknown> {
  if (!allowed.hasAuthority || !rawProps || typeof rawProps !== 'object') {
    return rawProps;
  }

  switch (componentName) {
    case 'Table': {
      const columns = Array.isArray(rawProps.columns)
        ? rawProps.columns.map((c) =>
            typeof c === 'string' ? sanitizeOpenUiDisplayText(c, allowed) : c,
          )
        : rawProps.columns;
      const colHeaders = Array.isArray(rawProps.columns)
        ? rawProps.columns.map((c) => String(c ?? ''))
        : [];
      const rows = Array.isArray(rawProps.rows)
        ? rawProps.rows.map((rawRow) => {
            if (!Array.isArray(rawRow)) return rawRow;
            return rawRow.map((cell, colIdx) => {
              if (typeof cell === 'string') {
                return sanitizeOpenUiDisplayText(cell, allowed);
              }
              if (typeof cell === 'number' && Number.isFinite(cell)) {
                const header = colHeaders[colIdx] || '';
                if (PRICE_HEADER_RE.test(header)) {
                  const valCent = Math.round(cell * 100);
                  return isCentAllowed(valCent, allowed.allowedCents) ? cell : '实时锁定价';
                }
                if (STOCK_HEADER_RE.test(header)) {
                  return allowed.allowedStocks.has(Math.trunc(cell)) ? cell : '实时库存';
                }
              }
              return cell;
            });
          })
        : rawProps.rows;
      return { ...rawProps, columns, rows };
    }
    case 'Chart':
      return {
        ...rawProps,
        ...(typeof rawProps.title === 'string'
          ? { title: sanitizeOpenUiDisplayText(rawProps.title, allowed) }
          : {}),
        data: sanitizeChartRows(rawProps.data, allowed),
      };
    case 'Text': {
      if (typeof rawProps.text === 'string') {
        return { ...rawProps, text: sanitizeOpenUiDisplayText(rawProps.text, allowed) };
      }
      if (Array.isArray(rawProps.text)) {
        return {
          ...rawProps,
          text: coalesceAndSanitizeTextParts(rawProps.text, allowed),
        };
      }
      return rawProps;
    }
    case 'List': {
      const base = sanitizeDisplayValue(rawProps, allowed) as Record<string, unknown>;
      if (!Array.isArray(base.items)) return base;
      return {
        ...base,
        items: base.items.map((item) => {
          if (typeof item === 'string') {
            return sanitizeOpenUiDisplayText(item, allowed);
          }
          if (isElementNode(item) && item.typeName === 'ListItem' && item.props) {
            return {
              ...item,
              props: sanitizeComponentProps('ListItem', item.props, allowed),
            };
          }
          return item;
        }),
      };
    }
    case 'Popover': {
      // Popover's plainTrigger strips interactive ElementNodes into plain strings before they mount,
      // so sanitize nested element props inside trigger up front.
      const base = sanitizeDisplayValue(rawProps, allowed) as Record<string, unknown>;
      if (rawProps.trigger !== undefined) {
        return {
          ...base,
          trigger: sanitizeDisplayValue(rawProps.trigger, allowed, 'trigger', true),
        };
      }
      return base;
    }
    default:
      return sanitizeDisplayValue(rawProps, allowed) as Record<string, unknown>;
  }
}

export const GUARDED_DISPLAY_COMPONENTS = new Set([
  // Layout
  'Col',
  'Row',
  'Box',
  'Grid',
  'Card',
  'Carousel',
  'Popover',
  'Divider',
  'Spacer',
  // Text
  'Title',
  'Text',
  'Caption',
  'Label',
  'Badge',
  'Link',
  'List',
  'ListItem',
  'Markdown',
  'Quote',
  'Code',
  'Math',
  // Inputs
  'Button',
  'IconButton',
  'Pressable',
  'Input',
  'TextArea',
  'Select',
  'SegmentedControl',
  'Slider',
  'Checkbox',
  'RadioGroup',
  'DatePicker',
  'Timer',
  'Form',
  // Media and data (YouTube strictly removed)
  'Image',
  'Icon',
  'Table',
  'Chart',
  // Play
  'Flashcard',
  'Celebration',
  // Drawing (HtmlView strictly removed)
  'Svg',
  'G',
  'Circle',
  'Ellipse',
  'Rect',
  'Line',
  'Path',
  'Polyline',
  'Polygon',
  'SvgText',
]);
