import { computed, shallowRef, triggerRef } from 'vue';
import {
  ALLOWED_ACTION_TYPES,
  computeBudgetBreakdown,
  createEmptyAuditCounters,
  findLocalSwapCandidate,
  hydrateLineItem,
  isAllowedUrl,
  loadMessageUiState,
  saveMessageUiState,
  type AuthorityAuditCounters,
  type AuthorityCatalog,
  type HydratedLineItem,
} from './authority';

export interface ScopedMessageStoreOptions {
  messageId: string;
  catalog: AuthorityCatalog;
  initialBudgetCent?: number | null;
  initialSameStoreOnly?: boolean;
  excludeTerms?: string[];
  proposalId?: string | null;
  onFollowupPrompt?: (prompt: string) => void;
  onConfirmCart?: (items: HydratedLineItem[]) => Promise<{ ok: boolean; addedCount: number; mode: string; detail: string }>;
}

/**
 * Per-message isolated Plain-Map + shallowRef commerce store.
 * Guarantees:
 *   1. Different messages in a thread NEVER share mutable selection/qty/budget state.
 *   2. Deterministic interactions (qty, budget, lock, local swap, same-store, diffOnly)
 *      execute locally in <10 ms with 0 LLM calls.
 *   3. Reloading restores exact message state from isolated messageId storage.
 */
export function createScopedMessageStore(opts: ScopedMessageStoreOptions) {
  const stateRef = shallowRef({
    catalog: opts.catalog,
    items: [] as HydratedLineItem[],
    budgetCent: typeof opts.initialBudgetCent === 'number' && opts.initialBudgetCent > 0 ? opts.initialBudgetCent : null,
    sameStoreOnly: Boolean(opts.initialSameStoreOnly),
    diffOnly: false,
    swaps: {} as Record<string, string>,
    excludeTerms: opts.excludeTerms ? [...opts.excludeTerms] : ([] as string[]),
    confirmedCartCount: 0,
    lastConfirmMessage: '',
    lastActionLog: [] as Array<{ ts: number; type: string; allowed: boolean; detail: string; llmCalls: number }>,
    audit: createEmptyAuditCounters(),
    llmCalls: 0,
    apiCalls: 0,
  });

  function persist() {
    const s = stateRef.value;
    const itemMap: Record<string, { quantity: number; selected: boolean; locked: boolean }> = {};
    for (const item of s.items) {
      itemMap[item.skuId] = {
        quantity: item.quantity,
        selected: item.selected,
        locked: item.locked,
      };
    }
    saveMessageUiState(opts.messageId, {
      budgetCent: s.budgetCent,
      sameStoreOnly: s.sameStoreOnly,
      diffOnly: s.diffOnly,
      items: itemMap,
      swaps: s.swaps,
      confirmedCartCount: s.confirmedCartCount,
    });
  }

  function logAction(type: string, allowed: boolean, detail: string, llmCalls = 0) {
    stateRef.value.lastActionLog.push({
      ts: performance.now(),
      type,
      allowed,
      detail,
      llmCalls,
    });
    if (!allowed) {
      stateRef.value.audit.blockedActions += 1;
    }
    triggerRef(stateRef);
  }

  /**
   * Authoritatively hydrates a list of LLM-suggested SKU IDs against the current AuthorityCatalog,
   * automatically applying persisted per-message user overrides (qty/selected/locked/swaps) and
   * substituting out-of-stock SKUs when possible.
   */
  function syncAuthoritativeItems(
    rawSkuIds: string[],
    meta: {
      quantities?: Record<string, number>;
      reasons?: Record<string, string>;
      badges?: Record<string, string>;
      lockedSkuIds?: string[];
      budgetCent?: number | null;
      sameStoreOnly?: boolean;
      previousPrices?: Record<string, number>;
    } = {},
    counters?: AuthorityAuditCounters
  ): HydratedLineItem[] {
    const s = stateRef.value;
    const persisted = loadMessageUiState(opts.messageId);
    if (persisted) {
      if (typeof persisted.budgetCent === 'number' && persisted.budgetCent > 0 && s.budgetCent === null) {
        s.budgetCent = persisted.budgetCent;
      }
      s.sameStoreOnly = persisted.sameStoreOnly;
      s.diffOnly = persisted.diffOnly;
      s.swaps = { ...persisted.swaps };
      s.confirmedCartCount = persisted.confirmedCartCount || 0;
    }
    if (s.budgetCent === null && typeof meta.budgetCent === 'number' && meta.budgetCent > 0) {
      s.budgetCent = meta.budgetCent;
    }
    if (typeof meta.sameStoreOnly === 'boolean' && !persisted) {
      s.sameStoreOnly = meta.sameStoreOnly;
    }

    const prevBySku = new Map(s.items.map((i) => [i.skuId, i]));
    const lockedSet = new Set((meta.lockedSkuIds || []).map(String));
    const seen = new Set<string>();
    const hydrated: HydratedLineItem[] = [];

    for (const rawId of rawSkuIds) {
      const effectiveId = s.swaps[rawId] || rawId;
      if (!effectiveId || seen.has(effectiveId)) continue;
      seen.add(effectiveId);
      const prev = prevBySku.get(effectiveId);
      const saved = persisted?.items?.[effectiveId];
      const item = hydrateLineItem(
        effectiveId,
        s.catalog,
        {
          quantity: prev?.quantity ?? saved?.quantity ?? meta.quantities?.[rawId] ?? meta.quantities?.[effectiveId] ?? 1,
          selected: prev?.selected ?? saved?.selected ?? true,
          locked: prev?.locked ?? saved?.locked ?? lockedSet.has(effectiveId),
          reason: meta.reasons?.[rawId] ?? meta.reasons?.[effectiveId] ?? prev?.reason ?? '',
          badge: meta.badges?.[rawId] ?? meta.badges?.[effectiveId] ?? prev?.badge ?? '',
          previousPriceCent: meta.previousPrices?.[effectiveId] ?? prev?.priceCent,
        },
        counters || s.audit
      );
      if (item) {
        hydrated.push(item);
      }
    }

    // Automatic out-of-stock deterministic substitution if an item became untradable
    for (let idx = 0; idx < hydrated.length; idx += 1) {
      const item = hydrated[idx];
      if (!item.tradable) {
        const sub = findLocalSwapCandidate(item.skuId, hydrated, s.catalog, {
          sameStoreOnly: s.sameStoreOnly,
          excludeTerms: s.excludeTerms,
          maxBudgetCent: s.budgetCent,
        });
        if (sub) {
          const replacement = hydrateLineItem(
            sub.skuId,
            s.catalog,
            {
              quantity: Math.min(Math.max(1, item.quantity || 1), sub.available),
              selected: true,
              locked: false,
              reason: `原商品缺货，已自动替换为同品类现货`,
              badge: '缺货替代',
            },
            counters || s.audit
          );
          if (replacement) {
            s.audit.outOfStockSubstituted += 1;
            hydrated[idx] = replacement;
          }
        }
      }
    }

    s.items = hydrated;
    triggerRef(stateRef);
    return hydrated;
  }

  function updateCatalog(nextCatalog: AuthorityCatalog) {
    const s = stateRef.value;
    const prevPrices: Record<string, number> = {};
    for (const item of s.items) {
      prevPrices[item.skuId] = item.priceCent;
    }
    s.catalog = nextCatalog;
    const skuIds = s.items.map((i) => i.skuId);
    if (skuIds.length > 0) {
      syncAuthoritativeItems(skuIds, { previousPrices: prevPrices }, s.audit);
    }
  }

  function dispatchAction(type: string, payload: Record<string, any> = {}): boolean {
    if (!ALLOWED_ACTION_TYPES.has(type)) {
      logAction(type, false, `Blocked non-whitelisted action: ${type}`, 0);
      return false;
    }
    const s = stateRef.value;

    if (type === 'open_url') {
      if (!isAllowedUrl(payload.url)) {
        s.audit.blockedUrls += 1;
        logAction(type, false, `Blocked unsafe URL scheme: ${String(payload.url || '')}`, 0);
        return false;
      }
      logAction(type, true, `Validated safe URL: ${String(payload.url)}`, 0);
      return true;
    }

    if (type === 'toggle_select') {
      const target = s.items.find((i) => i.skuId === payload.skuId);
      if (!target || !target.tradable) return false;
      target.selected = !target.selected;
      persist();
      logAction(type, true, `${target.skuId} selected=${target.selected}`, 0);
      return true;
    }

    if (type === 'set_qty') {
      const target = s.items.find((i) => i.skuId === payload.skuId);
      if (!target || !target.tradable) return false;
      const next = Math.max(1, Math.min(Math.min(99, target.available), Number(payload.quantity) || 1));
      target.quantity = next;
      persist();
      logAction(type, true, `${target.skuId} qty=${next}`, 0);
      return true;
    }

    if (type === 'toggle_lock') {
      const target = s.items.find((i) => i.skuId === payload.skuId);
      if (!target) return false;
      target.locked = !target.locked;
      persist();
      logAction(type, true, `${target.skuId} locked=${target.locked}`, 0);
      return true;
    }

    if (type === 'swap_local') {
      const targetSkuId = String(payload.skuId || '');
      const idx = s.items.findIndex((i) => i.skuId === targetSkuId);
      if (idx < 0 || s.items[idx].locked) return false;
      const candidate = findLocalSwapCandidate(targetSkuId, s.items, s.catalog, {
        sameStoreOnly: s.sameStoreOnly,
        excludeTerms: s.excludeTerms,
        maxBudgetCent: s.budgetCent,
      });
      if (!candidate) {
        logAction(type, true, `No eligible local swap for ${targetSkuId}`, 0);
        return false;
      }
      const nextItem = hydrateLineItem(
        candidate.skuId,
        s.catalog,
        {
          quantity: 1,
          selected: true,
          locked: false,
          reason: `本地零LLM替换为同品类现货`,
          badge: '已换款',
        },
        s.audit
      );
      if (!nextItem) return false;
      s.swaps[targetSkuId] = nextItem.skuId;
      s.items = [...s.items.slice(0, idx), nextItem, ...s.items.slice(idx + 1)];
      persist();
      logAction(type, true, `Swapped ${targetSkuId} -> ${nextItem.skuId} (0 LLM)`, 0);
      return true;
    }

    if (type === 'set_budget') {
      const nextCent = Math.max(0, Math.round(Number(payload.budgetCent) || 0));
      s.budgetCent = nextCent > 0 ? nextCent : null;
      persist();
      logAction(type, true, `budgetCent=${s.budgetCent}`, 0);
      return true;
    }

    if (type === 'toggle_same_store') {
      s.sameStoreOnly = typeof payload.value === 'boolean' ? payload.value : !s.sameStoreOnly;
      persist();
      logAction(type, true, `sameStoreOnly=${s.sameStoreOnly}`, 0);
      return true;
    }

    if (type === 'toggle_diff_only') {
      s.diffOnly = typeof payload.value === 'boolean' ? payload.value : !s.diffOnly;
      persist();
      logAction(type, true, `diffOnly=${s.diffOnly}`, 0);
      return true;
    }

    if (type === 'ask_followup') {
      const query = String(payload.prompt || '').trim();
      if (query && opts.onFollowupPrompt) {
        opts.onFollowupPrompt(query);
      }
      logAction(type, true, `followup=${query.slice(0, 40)}`, 0);
      return true;
    }

    if (type === 'confirm_cart') {
      const selected = s.items.filter((i) => i.selected && i.tradable && i.quantity > 0);
      if (selected.length === 0) return false;
      s.apiCalls += 1;
      if (opts.onConfirmCart) {
        opts.onConfirmCart(selected).then((res) => {
          if (res.ok) {
            s.confirmedCartCount += res.addedCount;
            s.lastConfirmMessage = res.detail;
            persist();
          } else {
            s.lastConfirmMessage = `加购失败：${res.detail}`;
          }
          triggerRef(stateRef);
        });
      } else {
        s.confirmedCartCount += selected.reduce((acc, i) => acc + i.quantity, 0);
        s.lastConfirmMessage = `已确认 ${selected.length} 项权威商品待加购`;
        persist();
      }
      logAction(type, true, `confirm_cart items=${selected.length}`, 0);
      return true;
    }

    logAction(type, true, `handled=${type}`, 0);
    return true;
  }

  const breakdown = computed(() => computeBudgetBreakdown(stateRef.value.items, stateRef.value.budgetCent));
  const selectedIds = computed(() => stateRef.value.items.filter((i) => i.selected).map((i) => i.skuId));
  const itemQuantities = computed(() => {
    const q: Record<string, number> = {};
    for (const item of stateRef.value.items) q[item.skuId] = item.quantity;
    return q;
  });

  return {
    messageId: opts.messageId,
    state: stateRef,
    breakdown,
    selectedIds,
    itemQuantities,
    syncAuthoritativeItems,
    updateCatalog,
    dispatchAction,
  };
}

export type ScopedMessageStore = ReturnType<typeof createScopedMessageStore>;
