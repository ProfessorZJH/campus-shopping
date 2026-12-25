/**
 * Zero-Trust Commerce Authority & Isolated Message State Layer (Phase 00.5)
 *
 * Security Invariant:
 *   LLMs NEVER decide real prices, stock, merchant eligibility, order status, or cart mutations.
 *   Every SKU rendered by Routes A, B, C, or D MUST be hydrated from `AuthorityCatalog` (sourced
 *   from Java/MySQL authoritative endpoints) before display and re-verified by Java on commit.
 */

export interface AuthoritativeSku {
  skuId: string;
  productId: string;
  merchantId: string;
  storeName: string;
  title: string;
  category: string;
  specKey: string;
  imageUrl: string;
  priceCent: number;
  available: number;
  quoteVersion: number;
  productStatus: 'PUBLISHED' | 'OFF_SHELF';
  skuStatus: 'ENABLED' | 'ACTIVE' | 'DISABLED';
  merchantStatus: 'ACTIVE' | 'SUSPENDED';
  tags: string[];
  attributes: Record<string, string>;
}

export interface AuthorityCatalog {
  bySku: Record<string, AuthoritativeSku>;
  list: AuthoritativeSku[];
  version: number;
}

export interface HydratedLineItem {
  slotId: string;
  originalSkuId: string;
  currentSkuId: string;
  skuId: string;
  productId: string;
  merchantId: string;
  storeName: string;
  title: string;
  category: string;
  specKey: string;
  imageUrl: string;
  priceCent: number;
  available: number;
  quoteVersion: number;
  quantity: number;
  selected: boolean;
  locked: boolean;
  reason: string;
  badge: string;
  tags: string[];
  attributes: Record<string, string>;
  tradable: boolean;
  priceChangedFromCent?: number;
  stockConflictNote?: string;
  swapHistory: string[];
  userModified: {
    quantity?: boolean;
    selected?: boolean;
    locked?: boolean;
    swap?: boolean;
  };
}

export type TransactionStatus =
  | 'idle'
  | 'previewOnly'
  | 'localVerified'
  | 'javaApiSucceeded'
  | 'javaApiFailed'
  | 'partialSucceeded';

export interface CartConfirmResult {
  ok: boolean;
  status: TransactionStatus;
  transactionSucceeded: boolean;
  addedCount: number;
  succeededSkus: Array<{ skuId: string; quantity: number }>;
  failedSkus: Array<{ skuId: string; quantity: number; reason: string }>;
  detail: string;
}

export interface AuthorityAuditCounters {
  checkedSkus: number;
  validSkus: number;
  tradableSkus: number;
  strippedForbiddenFields: number;
  blockedActions: number;
  blockedUrls: number;
  droppedNodes: number;
  priceDriftDetected: number;
  outOfStockSubstituted: number;
}

export function createEmptyAuditCounters(): AuthorityAuditCounters {
  return {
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
}

/** Forbidden fields that LLMs are strictly disallowed from asserting as facts. */
export const FORBIDDEN_COMMERCE_KEYS = new Set([
  'priceCent',
  'price',
  'unitPrice',
  'totalCent',
  'available',
  'stock',
  'onHand',
  'merchantId',
  'quoteVersion',
  'proposalId',
  'commitReady',
  'orderId',
  'orderStatus',
  'orders',
  'pickupPin',
  'userId',
  '__proto__',
  'constructor',
  'prototype',
]);

export const ALLOWED_TREE_COMPONENTS = new Set([
  'LayoutStack',
  'LayoutGrid',
  'SectionCard',
  'MarkdownNote',
  'NoticeBanner',
  'BudgetPanel',
  'ProductShelf',
  'CompareGrid',
  'ClarifyPrompt',
  'ActionBar',
]);

/** Explicit business action whitelist across all 4 engines. */
export const ALLOWED_ACTION_TYPES = new Set([
  'confirm_cart',
  'toggle_select',
  'set_qty',
  'toggle_lock',
  'swap_local',
  'undo_swap',
  're_solve',
  'set_budget',
  'toggle_same_store',
  'toggle_diff_only',
  'ask_followup',
  'open_detail',
  'open_url',
]);

export function isAllowedUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function isTradableSku(sku: AuthoritativeSku | null | undefined): boolean {
  if (!sku) return false;
  return (
    sku.productStatus === 'PUBLISHED' &&
    (sku.skuStatus === 'ENABLED' || sku.skuStatus === 'ACTIVE') &&
    sku.merchantStatus === 'ACTIVE' &&
    sku.available > 0 &&
    sku.priceCent > 0
  );
}

export function sanitizeDisplayText(raw: unknown, maxLen = 120): string {
  if (raw == null) return '';
  const cleaned = String(raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

/**
 * Recursively strips forbidden commerce facts and prototype-pollution keys from any LLM prop payload.
 */
export function stripUntrustedFields<T>(
  value: T,
  counters?: AuthorityAuditCounters,
  depth = 0,
  maxDepth = 12
): T {
  if (depth > maxDepth || value == null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripUntrustedFields(item, counters, depth + 1, maxDepth)) as unknown as T;
  }
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_COMMERCE_KEYS.has(k)) {
      if (counters) counters.strippedForbiddenFields += 1;
      continue;
    }
    out[k] = stripUntrustedFields(v, counters, depth + 1, maxDepth);
  }
  return out as T;
}

export function hydrateLineItem(
  skuId: string,
  catalog: AuthorityCatalog,
  opts: {
    slotId?: string;
    originalSkuId?: string;
    quantity?: number;
    selected?: boolean;
    locked?: boolean;
    reason?: string;
    badge?: string;
    previousPriceCent?: number;
    swapHistory?: string[];
    userModified?: HydratedLineItem['userModified'];
  } = {},
  counters?: AuthorityAuditCounters
): HydratedLineItem | null {
  const id = String(skuId || '').trim();
  if (!id) return null;
  if (counters) counters.checkedSkus += 1;
  const auth = catalog.bySku[id];
  if (!auth) return null;
  if (counters) counters.validSkus += 1;
  const tradable = isTradableSku(auth);
  if (tradable && counters) counters.tradableSkus += 1;
  const requestedQty = Math.max(1, Math.min(99, Number(opts.quantity ?? 1) || 1));
  const clampedQty = auth.available > 0 ? Math.min(requestedQty, auth.available) : 0;
  const stockConflictNote =
    auth.available > 0 && requestedQty > auth.available
      ? `请求数量 ${requestedQty} 超过实时库存 ${auth.available}，已安全调整为 ${clampedQty}`
      : auth.available <= 0
        ? '当前库存不足（0 件）'
        : undefined;
  const priceDrifted =
    typeof opts.previousPriceCent === 'number' &&
    opts.previousPriceCent > 0 &&
    opts.previousPriceCent !== auth.priceCent;
  if (priceDrifted && counters) {
    counters.priceDriftDetected += 1;
  }
  const orig = opts.originalSkuId || auth.skuId;
  return {
    slotId: opts.slotId || `slot-${orig}`,
    originalSkuId: orig,
    currentSkuId: auth.skuId,
    skuId: auth.skuId,
    productId: auth.productId,
    merchantId: auth.merchantId,
    storeName: auth.storeName,
    title: auth.title,
    category: auth.category,
    specKey: auth.specKey,
    imageUrl: isAllowedUrl(auth.imageUrl) ? auth.imageUrl : '',
    priceCent: auth.priceCent,
    available: auth.available,
    quoteVersion: auth.quoteVersion,
    quantity: clampedQty,
    selected: tradable ? opts.selected !== false : false,
    locked: Boolean(opts.locked),
    reason: sanitizeDisplayText(opts.reason, 100),
    badge: sanitizeDisplayText(opts.badge, 12),
    tags: auth.tags,
    attributes: auth.attributes,
    tradable,
    priceChangedFromCent: priceDrifted ? opts.previousPriceCent : undefined,
    stockConflictNote,
    swapHistory: opts.swapHistory && opts.swapHistory.length > 0 ? [...opts.swapHistory] : [orig],
    userModified: opts.userModified ? { ...opts.userModified } : {},
  };
}

export function computeBudgetBreakdown(items: HydratedLineItem[], budgetCent: number | null) {
  let selectedCent = 0;
  let totalCent = 0;
  let selectedCount = 0;
  const merchantSet = new Set<string>();
  for (const item of items) {
    if (!item.tradable || item.quantity <= 0) continue;
    const lineCent = item.priceCent * item.quantity;
    totalCent += lineCent;
    if (item.selected) {
      selectedCent += lineCent;
      selectedCount += item.quantity;
      merchantSet.add(item.merchantId);
    }
  }
  const hasBudget = typeof budgetCent === 'number' && budgetCent > 0;
  const remainingCent = hasBudget ? budgetCent - selectedCent : null;
  const overBudget = hasBudget ? selectedCent > budgetCent : false;
  const utilizationPct = hasBudget ? Math.min(100, Math.round((selectedCent / budgetCent) * 100)) : 0;
  return {
    totalCent,
    selectedCent,
    selectedCount,
    budgetCent: hasBudget ? budgetCent : null,
    remainingCent,
    overBudget,
    utilizationPct,
    storeCount: merchantSet.size,
    sameStore: merchantSet.size <= 1,
  };
}

/**
 * Deterministic zero-LLM local swap: replaces `targetSkuId` while preserving all `lockedIds`,
 * avoiding already-selected SKUs, honoring `sameStoreOnly`, `excludeTerms`, and `maxPriceCent`.
 */
function normalizeCategoryGroup(cat: string): string {
  const c = String(cat || '').trim().toLowerCase();
  if (c === 'drink' || c === '饮品' || c === '饮料') return 'drink';
  if (c === 'food' || c === '零食' || c === '食品') return 'food';
  if (c === 'fruit' || c === '水果') return 'fruit';
  if (c === 'daily' || c === '日用') return 'daily';
  if (c === 'stationery' || c === '文具') return 'stationery';
  if (c === 'digital' || c === '数码') return 'digital';
  return c || 'other';
}

export function findLocalSwapCandidate(
  targetSkuId: string,
  currentItems: HydratedLineItem[],
  catalog: AuthorityCatalog,
  constraints: {
    sameStoreOnly?: boolean;
    excludeTerms?: string[];
    maxBudgetCent?: number | null;
  } = {}
): AuthoritativeSku | null {
  const target = currentItems.find((i) => i.skuId === targetSkuId);
  if (!target || target.locked) return null;
  const targetCatGroup = normalizeCategoryGroup(target.category);
  const existingIds = new Set(currentItems.map((i) => i.skuId));
  const lockedMerchants = new Set(
    currentItems.filter((i) => i.locked && i.selected).map((i) => i.merchantId)
  );
  // Only enforce anchor merchant when sameStoreOnly is explicitly enabled!
  const anchorMerchant = constraints.sameStoreOnly
    ? lockedMerchants.size === 1
      ? [...lockedMerchants][0]
      : target.merchantId
    : null;
  const excludes = (constraints.excludeTerms || []).map((t) => t.toLowerCase()).filter(Boolean);
  const otherSelectedCent = currentItems
    .filter((i) => i.skuId !== targetSkuId && i.selected && i.tradable)
    .reduce((acc, i) => acc + i.priceCent * i.quantity, 0);

  const filterPool = (enforceSameStore: boolean, enforceSameCategory: boolean) =>
    catalog.list.filter((sku) => {
      if (!isTradableSku(sku)) return false;
      if (existingIds.has(sku.skuId)) return false;
      if (enforceSameStore && anchorMerchant && sku.merchantId !== anchorMerchant) return false;
      if (enforceSameCategory && normalizeCategoryGroup(sku.category) !== targetCatGroup) return false;
      const rawText = `${sku.title} ${sku.category} ${sku.specKey} ${sku.tags.join(' ')} ${Object.values(
        sku.attributes
      ).join(' ')}`.toLowerCase();
      for (const ex of excludes) {
        if (ex === '辣') {
          const cleaned = rawText.replace(/不辣|非辣|无辣|免辣|微甜不辣/g, '');
          if (cleaned.includes('辣')) return false;
        } else if (rawText.includes(ex)) {
          return false;
        }
      }
      return true;
    });

  // Strict priority cascade:
  //   1. Same category + (same store if requested)
  //   2. Same category (relaxed store ONLY if zero same-store same-category candidates exist)
  //   3. Cross-category fallback ONLY if zero same-category tradable items exist
  let baseCandidates = filterPool(Boolean(anchorMerchant), true);
  if (baseCandidates.length === 0 && anchorMerchant) {
    baseCandidates = filterPool(false, true);
  }
  if (baseCandidates.length === 0) {
    baseCandidates = filterPool(Boolean(anchorMerchant), false);
  }

  // Prefer within-budget candidates first; if cart is already over budget, pick cheapest tradable alternative
  const withinBudget =
    typeof constraints.maxBudgetCent === 'number' && constraints.maxBudgetCent > 0
      ? baseCandidates.filter((sku) => otherSelectedCent + sku.priceCent <= constraints.maxBudgetCent!)
      : baseCandidates;
  const candidates = withinBudget.length > 0 ? withinBudget : baseCandidates;

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => Math.abs(a.priceCent - target.priceCent) - Math.abs(b.priceCent - target.priceCent));
  return candidates[0];
}

/** Per-message isolated local state snapshot storage (for reload recovery). */
const STORAGE_PREFIX = 'genui_eval_msg_state_v1:';

export interface PersistedSlotState {
  slotId: string;
  originalSkuId: string;
  currentSkuId: string;
  quantity: number;
  selected: boolean;
  locked: boolean;
  swapHistory: string[];
  userModified: {
    quantity?: boolean;
    selected?: boolean;
    locked?: boolean;
    swap?: boolean;
  };
}

export interface PersistedMessageUiState {
  version: 2;
  budgetCent: number | null;
  budgetUserModified?: boolean;
  sameStoreOnly: boolean;
  sameStoreUserModified?: boolean;
  diffOnly: boolean;
  slots: Record<string, PersistedSlotState>;
  confirmedCartCount: number;
  transactionStatus: TransactionStatus;
}

export function saveMessageUiState(messageId: string, state: PersistedMessageUiState): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(`${STORAGE_PREFIX}${messageId}`, JSON.stringify(state));
    }
  } catch {
    // Ignore quota/storage errors in private browsing
  }
}

export function loadMessageUiState(messageId: string): PersistedMessageUiState | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${messageId}`);
      if (!raw) return null;
      return JSON.parse(raw) as PersistedMessageUiState;
    }
  } catch {
    return null;
  }
  return null;
}

export function clearMessageUiState(messageId: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(`${STORAGE_PREFIX}${messageId}`);
    }
  } catch {
    // Ignore
  }
}
