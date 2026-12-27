/**
 * Render-layer authoritative catalog guard for OpenUI React islands.
 *
 * Enforces single-truth pricing and stock display even when unverified OpenUI Lang
 * expressions bypass host functions (e.g. hardcoded currency literals, full-width
 * digits, fake chart series, or fabricated table cells).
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
  title?: string;
  specKey?: string;
  imageUrl?: string;
  priceCent: number;
  unitPriceCent?: number;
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
  triggerAssistantAction?: (prompt: string, extraVars?: Record<string, unknown>) => void;
  reportVariables?: (vars: Record<string, unknown>) => void;
  reportOverBudget?: (over: boolean) => void;
  isOverBudget?: () => boolean;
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
  evaluatedQtyBySku?: Record<string, number>;
}

export interface AllowedAuthorityNumbers {
  hasAuthority: boolean;
  itemsBySku: Record<string, AuthoritativeSkuRecord>;
  allowedCents: Set<number>;
  allowedStocks: Set<number>;
}

const CURRENCY_PATTERN_RE =
  /(?:[-−]?[¥￥]\s*[-−]?[\d０-９]+(?:[,，][\d０-９]{3})*(?:[.．][\d０-９]+)?|[\d０-９]+(?:[,，][\d０-９]{3})*(?:[.．][\d０-９]+)?\s*(?:元|块)(?:\/(?:100ml|100g|件|瓶|包|支))?)/gi;

const STOCK_PATTERN_RE =
  /(?:库存\s*[:：]?\s*[\d０-９]+(?:\s*[件瓶包份个])?|仅剩\s*[\d０-９]+(?:\s*[件瓶包份个]|(?!\s*(?:分钟|小时|秒|天|米|公里|人|元|块|折|%|％))))/g;

const FULL_WIDTH_DIGITS_RE = /[\d０-９]+/;
const PRICE_HEADER_RE = /价格|单价|总价|合计|小计|费用|金额|元|¥|￥|price|cost|amount|total/i;
const STOCK_HEADER_RE = /库存|剩余|stock/i;

const CHART_UNIT_PRICE_KEYS = new Set(['price', 'priceyuan', 'unitprice', 'unitpriceyuan']);
const CHART_CENT_PRICE_KEYS = new Set(['pricecent', 'unitcent']);
const CHART_ALL_PRICE_KEYS = new Set([
  ...CHART_UNIT_PRICE_KEYS,
  ...CHART_CENT_PRICE_KEYS,
  'amount',
  'cost',
  'subtotal',
  'total',
  'totalyuan',
  'linetotal',
  'unityuan',
]);

const CHART_NUMERIC_VALUE_RE = /^[-+−]?[$€£¥￥]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

export function toNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function isSafeImageUrl(url?: string): boolean {
  if (!url) return false;
  const s = url.trim();
  return s.startsWith('/media/') || s.startsWith('https://') || s.startsWith('http://');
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
      const priceCent = Math.max(0, Math.trunc(toNum(raw.priceCent, 0)));
      const available = Math.max(0, Math.trunc(toNum(raw.available, 0)));
      out[skuId] = {
        ...raw,
        skuId,
        priceCent,
        priceLabel: raw.priceLabel || `¥${(priceCent / 100).toFixed(2)}`,
        available,
        storeName: String(raw.storeName || raw.merchantName || '').trim(),
        merchantName: String(raw.merchantName || raw.storeName || '').trim(),
      };
    }
  }
  if (Object.keys(out).length === 0 && Array.isArray(authority.items)) {
    for (const raw of authority.items) {
      if (!raw || typeof raw !== 'object') continue;
      const skuId = String(raw.skuId || '').trim();
      if (!skuId) continue;
      const priceCent = Math.max(0, Math.trunc(toNum(raw.priceCent, 0)));
      const available = Math.max(0, Math.trunc(toNum(raw.available, 0)));
      out[skuId] = {
        ...raw,
        skuId,
        priceCent,
        priceLabel: raw.priceLabel || `¥${(priceCent / 100).toFixed(2)}`,
        available,
        storeName: String(raw.storeName || raw.merchantName || '').trim(),
        merchantName: String(raw.merchantName || raw.storeName || '').trim(),
      };
    }
  }
  return out;
}

function getSkuUnitPriceCent(row: AuthoritativeSkuRecord): number {
  const direct = row.unitPriceCent;
  if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) {
    return Math.trunc(direct);
  }
  const attrVal = row.attributes?.unitPriceCent;
  if (typeof attrVal === 'number' && Number.isFinite(attrVal) && attrVal > 0) {
    return Math.trunc(attrVal);
  }
  return 0;
}

export function isCentAllowed(cent: number, allowedCents: Set<number>): boolean {
  const rounded = Math.round(cent);
  return (
    allowedCents.has(rounded) || allowedCents.has(rounded - 1) || allowedCents.has(rounded + 1)
  );
}

export function computeAllowedAuthorityNumbers(
  authority?: OpenUiAuthoritySnapshot | null,
  runtimeState?: AuthorityGuardRuntimeState | null,
): AllowedAuthorityNumbers {
  const itemsBySku = normalizeAuthorityItemsBySku(authority);
  const rows = Object.values(itemsBySku);
  const allowedCents = new Set<number>();
  const allowedStocks = new Set<number>();

  if (rows.length === 0) {
    return { hasAuthority: false, itemsBySku, allowedCents, allowedStocks };
  }

  allowedCents.add(0);

  for (const row of rows) {
    const priceCent = Math.max(0, Math.trunc(toNum(row.priceCent, 0)));
    const available = Math.max(0, Math.trunc(toNum(row.available, 0)));
    allowedStocks.add(available);

    if (priceCent > 0) {
      allowedCents.add(priceCent);
      const maxK = Math.max(1, Math.min(available > 0 ? available : 1, 99));
      for (let k = 1; k <= maxK; k += 1) {
        allowedCents.add(k * priceCent);
      }
    }
    const unitPriceCent = getSkuUnitPriceCent(row);
    if (unitPriceCent > 0) {
      allowedCents.add(unitPriceCent);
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

  for (const sumVal of candidateSums) {
    allowedCents.add(sumVal);
    for (let people = 1; people <= 20; people += 1) {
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
    allowedCents.add(budget);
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

  return { hasAuthority: true, itemsBySku, allowedCents, allowedStocks };
}

function parseCurrencyTokenToCent(rawToken: string): number | null {
  const normalized = rawToken
    .normalize('NFKC')
    .replace(/\/(?:100ml|100g|件|瓶|包|支)$/i, '')
    .replace(/[¥￥元块,，\s]/g, '')
    .replace(/−/g, '-');
  const num = Number(normalized);
  if (!Number.isFinite(num)) return null;
  return Math.abs(Math.round(num * 100));
}

export function sanitizeOpenUiDisplayText(text: string, allowed: AllowedAuthorityNumbers): string {
  if (!allowed.hasAuthority || typeof text !== 'string' || !text) {
    return text;
  }
  const afterCurrency = text.replace(CURRENCY_PATTERN_RE, (match) => {
    const cent = parseCurrencyTokenToCent(match);
    if (cent === null) return match;
    return isCentAllowed(cent, allowed.allowedCents) ? match : '实时锁定价';
  });
  return afterCurrency.replace(STOCK_PATTERN_RE, (match) => {
    const digits = FULL_WIDTH_DIGITS_RE.exec(match);
    if (!digits) return match;
    const count = Number.parseInt(digits[0].normalize('NFKC'), 10);
    if (!Number.isFinite(count)) return match;
    return allowed.allowedStocks.has(count) ? match : '实时库存';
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
  const candidateLabels = [row.name, row.title, row.label, row.product, row.item]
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

export function sanitizeChartRows(rows: unknown, allowed: AllowedAuthorityNumbers): unknown {
  if (!allowed.hasAuthority || !Array.isArray(rows)) {
    return rows;
  }
  return rows.map((rawRow) => {
    if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) {
      return rawRow;
    }
    const row = rawRow as Record<string, unknown>;
    const matchedSku = matchChartRowToSku(row, allowed.itemsBySku);
    const out: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(row)) {
      const normalizedKey = key.toLowerCase().replace(/[_-]/g, '');
      if (CHART_ALL_PRICE_KEYS.has(normalizedKey)) {
        const numeric = parseChartNumeric(value);
        if (numeric === null) {
          out[key] = typeof value === 'string' ? sanitizeOpenUiDisplayText(value, allowed) : value;
          continue;
        }
        const isCentKey = CHART_CENT_PRICE_KEYS.has(normalizedKey);
        const valCent = isCentKey ? Math.round(numeric) : Math.round(numeric * 100);

        if (matchedSku) {
          if (CHART_UNIT_PRICE_KEYS.has(normalizedKey)) {
            out[key] = Math.max(0, Math.trunc(toNum(matchedSku.priceCent, 0))) / 100;
            continue;
          }
          if (normalizedKey === 'pricecent') {
            out[key] = Math.max(0, Math.trunc(toNum(matchedSku.priceCent, 0)));
            continue;
          }
          if (normalizedKey === 'unityuan' || normalizedKey === 'unitcent') {
            const unitCent = getSkuUnitPriceCent(matchedSku);
            if (unitCent > 0) {
              out[key] = normalizedKey === 'unitcent' ? unitCent : unitCent / 100;
              continue;
            }
          }
        }

        if (isCentAllowed(valCent, allowed.allowedCents)) {
          out[key] = value;
        }
        // Unverified chart price fields are omitted rather than rendered.
        continue;
      }

      out[key] = typeof value === 'string' ? sanitizeOpenUiDisplayText(value, allowed) : value;
    }
    return out;
  });
}

function isElementNode(value: unknown): value is {
  type: 'element';
  typeName: string;
  props?: Record<string, unknown>;
} {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === 'element',
  );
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
    case 'Label':
    case 'Caption':
    case 'Badge':
    case 'Title':
    case 'Markdown':
    case 'Link':
      return typeof rawProps.text === 'string'
        ? { ...rawProps, text: sanitizeOpenUiDisplayText(rawProps.text, allowed) }
        : rawProps;
    case 'Button':
      return typeof rawProps.label === 'string'
        ? { ...rawProps, label: sanitizeOpenUiDisplayText(rawProps.label, allowed) }
        : rawProps;
    case 'Quote':
      return {
        ...rawProps,
        ...(typeof rawProps.text === 'string'
          ? { text: sanitizeOpenUiDisplayText(rawProps.text, allowed) }
          : {}),
        ...(typeof rawProps.cite === 'string'
          ? { cite: sanitizeOpenUiDisplayText(rawProps.cite, allowed) }
          : {}),
      };
    case 'Text': {
      if (typeof rawProps.text === 'string') {
        return { ...rawProps, text: sanitizeOpenUiDisplayText(rawProps.text, allowed) };
      }
      if (Array.isArray(rawProps.text)) {
        return {
          ...rawProps,
          text: rawProps.text.map((part) =>
            typeof part === 'string' ? sanitizeOpenUiDisplayText(part, allowed) : part,
          ),
        };
      }
      return rawProps;
    }
    case 'ListItem':
      return {
        ...rawProps,
        ...(typeof rawProps.title === 'string'
          ? { title: sanitizeOpenUiDisplayText(rawProps.title, allowed) }
          : {}),
        ...(typeof rawProps.description === 'string'
          ? { description: sanitizeOpenUiDisplayText(rawProps.description, allowed) }
          : {}),
      };
    case 'List': {
      if (!Array.isArray(rawProps.items)) return rawProps;
      return {
        ...rawProps,
        items: rawProps.items.map((item) => {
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
        data: sanitizeChartRows(rawProps.data, allowed),
      };
    default:
      return rawProps;
  }
}

export const GUARDED_DISPLAY_COMPONENTS = new Set([
  'Label',
  'Button',
  'Caption',
  'Badge',
  'Text',
  'Title',
  'Markdown',
  'Quote',
  'Link',
  'List',
  'ListItem',
  'Table',
  'Chart',
]);
