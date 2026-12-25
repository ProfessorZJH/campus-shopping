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
  type CartConfirmResult,
  type HydratedLineItem,
  type PersistedSlotState,
  type TransactionStatus,
} from './authority';

export interface ScopedMessageStoreOptions {
  messageId: string;
  catalog: AuthorityCatalog;
  initialBudgetCent?: number | null;
  initialSameStoreOnly?: boolean;
  excludeTerms?: string[];
  proposalId?: string | null;
  initialStreaming?: boolean;
  onFollowupPrompt?: (prompt: string) => void;
  onConfirmCart?: (
    items: HydratedLineItem[],
    alreadyCommittedSkus: Set<string>
  ) => Promise<CartConfirmResult>;
}

/**
 * Per-message isolated Plain-Map + shallowRef commerce store (Phase 00.5.1).
 *
 * Key Invariants:
 *   1. Stable `slotId` identity (`slot-0`, `slot-1`, ...): chained swaps A -> B -> C preserve
 *      quantity (clamped with explicit stockConflictNote if needed), selection state, and exact
 *      swapHistory across page reloads and catalog refreshes.
 *   2. Distinguishes model defaults from user-modified fields (`userModified`): partial stream
 *      defaults never clobber later complete model defaults, and complete model frames never
 *      clobber explicit user overrides.
 *   3. Side-effect safety: `confirm_cart` is strictly blocked while `streaming === true` or
 *      while an in-flight confirmation is running; partial failures record succeeded SKUs so
 *      retries never double-add already committed items; `transactionSucceeded` is true ONLY
 *      when real Java API confirms success.
 */
export function createScopedMessageStore(opts: ScopedMessageStoreOptions) {
  const stateRef = shallowRef({
    catalog: opts.catalog,
    items: [] as HydratedLineItem[],
    budgetCent:
      typeof opts.initialBudgetCent === 'number' && opts.initialBudgetCent > 0
        ? opts.initialBudgetCent
        : null,
    budgetUserModified: false,
    sameStoreOnly: Boolean(opts.initialSameStoreOnly),
    sameStoreUserModified: false,
    diffOnly: false,
    streaming: Boolean(opts.initialStreaming),
    confirming: false,
    excludeTerms: opts.excludeTerms ? [...opts.excludeTerms] : ([] as string[]),
    confirmedCartCount: 0,
    transactionStatus: 'idle' as TransactionStatus,
    transactionSucceeded: false,
    committedSkuIds: new Set<string>(),
    lastConfirmResult: null as CartConfirmResult | null,
    lastConfirmMessage: '',
    lastActionLog: [] as Array<{
      ts: number;
      type: string;
      allowed: boolean;
      detail: string;
      llmCalls: number;
    }>,
    audit: createEmptyAuditCounters(),
    llmCalls: 0,
    apiCalls: 0,
    priceDriftRequiresReconfirm: false,
  });

  function persist() {
    const s = stateRef.value;
    const slots: Record<string, PersistedSlotState> = {};
    for (const item of s.items) {
      slots[item.slotId] = {
        slotId: item.slotId,
        originalSkuId: item.originalSkuId,
        currentSkuId: item.currentSkuId,
        quantity: item.quantity,
        selected: item.selected,
        locked: item.locked,
        swapHistory: [...item.swapHistory],
        userModified: { ...item.userModified },
      };
    }
    saveMessageUiState(opts.messageId, {
      version: 2,
      budgetCent: s.budgetCent,
      budgetUserModified: s.budgetUserModified,
      sameStoreOnly: s.sameStoreOnly,
      sameStoreUserModified: s.sameStoreUserModified,
      diffOnly: s.diffOnly,
      slots,
      confirmedCartCount: s.confirmedCartCount,
      transactionStatus: s.transactionStatus,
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

  function setStreaming(isStreaming: boolean) {
    if (stateRef.value.streaming !== isStreaming) {
      stateRef.value.streaming = isStreaming;
      triggerRef(stateRef);
    }
  }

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
      isStreaming?: boolean;
    } = {},
    counters?: AuthorityAuditCounters
  ): HydratedLineItem[] {
    const s = stateRef.value;
    if (typeof meta.isStreaming === 'boolean') {
      s.streaming = meta.isStreaming;
    }
    const persisted = loadMessageUiState(opts.messageId);
    const persistedSlots = persisted && persisted.version === 2 && persisted.slots ? persisted.slots : {};

    if (persisted && persisted.version === 2) {
      if (persisted.budgetUserModified && typeof persisted.budgetCent === 'number' && persisted.budgetCent > 0) {
        s.budgetCent = persisted.budgetCent;
        s.budgetUserModified = true;
      } else if (!s.budgetUserModified && typeof persisted.budgetCent === 'number' && persisted.budgetCent > 0 && s.budgetCent === null) {
        s.budgetCent = persisted.budgetCent;
      }
      if (persisted.sameStoreUserModified) {
        s.sameStoreOnly = persisted.sameStoreOnly;
        s.sameStoreUserModified = true;
      }
      s.diffOnly = persisted.diffOnly;
      if (persisted.confirmedCartCount > s.confirmedCartCount) {
        s.confirmedCartCount = persisted.confirmedCartCount;
      }
    }

    if (!s.budgetUserModified && typeof meta.budgetCent === 'number' && meta.budgetCent > 0) {
      s.budgetCent = meta.budgetCent;
    }
    if (!s.sameStoreUserModified && typeof meta.sameStoreOnly === 'boolean') {
      s.sameStoreOnly = meta.sameStoreOnly;
    }

    const prevBySlot = new Map(s.items.map((i) => [i.slotId, i]));
    const lockedSet = new Set((meta.lockedSkuIds || []).map(String));
    const seenCurrent = new Set<string>();
    const hydrated: HydratedLineItem[] = [];

    for (let idx = 0; idx < rawSkuIds.length; idx += 1) {
      const origId = String(rawSkuIds[idx] || '').trim();
      if (!origId) continue;
      const slotId = `slot-${idx}`;
      const prev = prevBySlot.get(slotId);
      const saved = persistedSlots[slotId];

      // Determine effective SKU via stable slotId (supports A -> B -> C chained swaps!)
      let effectiveId = origId;
      let swapHistory = [origId];
      let userModified: HydratedLineItem['userModified'] = {};

      if (prev && prev.originalSkuId === origId && prev.userModified.swap) {
        effectiveId = prev.currentSkuId;
        swapHistory = [...prev.swapHistory];
        userModified = { ...prev.userModified };
      } else if (saved && saved.originalSkuId === origId && saved.userModified?.swap) {
        effectiveId = saved.currentSkuId;
        swapHistory = [...(saved.swapHistory || [origId, effectiveId])];
        userModified = { ...saved.userModified };
      } else if (prev && prev.originalSkuId === origId) {
        userModified = { ...prev.userModified };
      } else if (saved && saved.originalSkuId === origId) {
        userModified = { ...saved.userModified };
      }

      if (seenCurrent.has(effectiveId)) continue;
      seenCurrent.add(effectiveId);

      // Model defaults vs explicit user overrides:
      // Partial streaming defaults NEVER override complete model defaults unless userModified.* === true!
      const modelQty = meta.quantities?.[origId] ?? meta.quantities?.[effectiveId] ?? 1;
      const resolvedQty = userModified.quantity
        ? (prev?.quantity ?? saved?.quantity ?? modelQty)
        : modelQty;

      const resolvedSelected = userModified.selected
        ? (prev?.selected ?? saved?.selected ?? true)
        : true;

      const resolvedLocked = userModified.locked
        ? (prev?.locked ?? saved?.locked ?? lockedSet.has(origId))
        : (lockedSet.has(origId) || lockedSet.has(effectiveId));

      const item = hydrateLineItem(
        effectiveId,
        s.catalog,
        {
          slotId,
          originalSkuId: origId,
          quantity: resolvedQty,
          selected: resolvedSelected,
          locked: resolvedLocked,
          reason: meta.reasons?.[origId] ?? meta.reasons?.[effectiveId] ?? prev?.reason ?? '',
          badge: meta.badges?.[origId] ?? meta.badges?.[effectiveId] ?? prev?.badge ?? '',
          previousPriceCent: meta.previousPrices?.[effectiveId],
          swapHistory,
          userModified,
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
              slotId: item.slotId,
              originalSkuId: item.originalSkuId,
              quantity: Math.max(1, item.quantity || 1),
              selected: item.userModified.selected ? item.selected : true,
              locked: false,
              reason: `原商品缺货，已自动替换为同品类现货`,
              badge: '缺货替代',
              swapHistory: [...item.swapHistory, sub.skuId],
              userModified: { ...item.userModified, swap: true },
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
    const prevItems = [...s.items];
    const prevPrices: Record<string, number> = {};
    for (const item of prevItems) {
      prevPrices[item.currentSkuId] = item.priceCent;
    }
    s.catalog = nextCatalog;
    if (prevItems.length === 0) return;

    let anyDrift = false;
    const refreshed: HydratedLineItem[] = [];
    for (const old of prevItems) {
      const nextItem = hydrateLineItem(
        old.currentSkuId,
        nextCatalog,
        {
          slotId: old.slotId,
          originalSkuId: old.originalSkuId,
          quantity: old.quantity,
          selected: old.selected,
          locked: old.locked,
          reason: old.reason,
          badge: old.badge,
          previousPriceCent: prevPrices[old.currentSkuId],
          swapHistory: old.swapHistory,
          userModified: old.userModified,
        },
        s.audit
      );
      if (nextItem) {
        if (nextItem.priceChangedFromCent !== undefined) {
          anyDrift = true;
        }
        refreshed.push(nextItem);
      }
    }
    if (anyDrift) {
      s.priceDriftRequiresReconfirm = true;
      // Preserve already-committed SKUs so price drift never causes duplicate re-submission of committed lines!
      // Note: committedSkuIds is only a client-side helper; real idempotency requires Java server proposal confirmation.
      s.transactionSucceeded = false;
      if (s.committedSkuIds.size === 0) {
        s.transactionStatus = 'idle';
      }
    }
    s.items = refreshed;
    persist();
    triggerRef(stateRef);
  }

  function findSlot(payload: Record<string, any>): number {
    const s = stateRef.value;
    if (payload.slotId) {
      const bySlot = s.items.findIndex((i) => i.slotId === payload.slotId);
      if (bySlot >= 0) return bySlot;
    }
    if (payload.skuId) {
      return s.items.findIndex((i) => i.skuId === payload.skuId || i.currentSkuId === payload.skuId);
    }
    return -1;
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
      const idx = findSlot(payload);
      const target = idx >= 0 ? s.items[idx] : null;
      if (!target || !target.tradable) return false;
      target.selected = !target.selected;
      target.userModified = { ...target.userModified, selected: true };
      persist();
      logAction(type, true, `${target.slotId}(${target.skuId}) selected=${target.selected}`, 0);
      return true;
    }

    if (type === 'set_qty') {
      const idx = findSlot(payload);
      const target = idx >= 0 ? s.items[idx] : null;
      if (!target || !target.tradable) return false;
      const requested = Math.max(1, Number(payload.quantity) || 1);
      const next = Math.min(Math.min(99, target.available), requested);
      target.quantity = next;
      target.stockConflictNote =
        requested > target.available
          ? `请求数量 ${requested} 超过实时库存 ${target.available}，已限制为 ${next}`
          : undefined;
      target.userModified = { ...target.userModified, quantity: true };
      persist();
      logAction(type, true, `${target.slotId}(${target.skuId}) qty=${next}`, 0);
      return true;
    }

    if (type === 'toggle_lock') {
      const idx = findSlot(payload);
      const target = idx >= 0 ? s.items[idx] : null;
      if (!target) return false;
      target.locked = !target.locked;
      target.userModified = { ...target.userModified, locked: true };
      persist();
      logAction(type, true, `${target.slotId}(${target.skuId}) locked=${target.locked}`, 0);
      return true;
    }

    if (type === 'swap_local') {
      const idx = findSlot(payload);
      if (idx < 0 || s.items[idx].locked) return false;
      const oldItem = s.items[idx];
      const candidate = findLocalSwapCandidate(oldItem.skuId, s.items, s.catalog, {
        sameStoreOnly: s.sameStoreOnly,
        excludeTerms: s.excludeTerms,
        maxBudgetCent: s.budgetCent,
      });
      if (!candidate) {
        logAction(type, true, `No eligible local swap for ${oldItem.slotId}(${oldItem.skuId})`, 0);
        return false;
      }
      // Preserve quantity (clamped with explicit stockConflictNote if candidate stock < old qty) & selected!
      const nextItem = hydrateLineItem(
        candidate.skuId,
        s.catalog,
        {
          slotId: oldItem.slotId,
          originalSkuId: oldItem.originalSkuId,
          quantity: oldItem.quantity,
          selected: oldItem.selected,
          locked: false,
          reason: `本地零LLM替换为同品类现货`,
          badge: '已换款',
          swapHistory: [...oldItem.swapHistory, candidate.skuId],
          userModified: { ...oldItem.userModified, swap: true },
        },
        s.audit
      );
      if (!nextItem) return false;
      s.items = [...s.items.slice(0, idx), nextItem, ...s.items.slice(idx + 1)];
      persist();
      logAction(
        type,
        true,
        `Swapped ${oldItem.slotId}: ${oldItem.skuId} -> ${nextItem.skuId} (qty=${nextItem.quantity}, selected=${nextItem.selected}, 0 LLM)`,
        0
      );
      return true;
    }

    if (type === 'undo_swap') {
      const idx = findSlot(payload);
      if (idx < 0) return false;
      const cur = s.items[idx];
      if (!cur.swapHistory || cur.swapHistory.length <= 1) return false;
      const nextHistory = cur.swapHistory.slice(0, -1);
      const prevSkuId = nextHistory[nextHistory.length - 1];
      const restored = hydrateLineItem(
        prevSkuId,
        s.catalog,
        {
          slotId: cur.slotId,
          originalSkuId: cur.originalSkuId,
          quantity: cur.quantity,
          selected: cur.selected,
          locked: cur.locked,
          reason: '已撤销换款',
          badge: nextHistory.length > 1 ? '已换款' : '',
          swapHistory: nextHistory,
          userModified: { ...cur.userModified, swap: nextHistory.length > 1 },
        },
        s.audit
      );
      if (!restored) return false;
      s.items = [...s.items.slice(0, idx), restored, ...s.items.slice(idx + 1)];
      persist();
      logAction(type, true, `Undo swap ${cur.slotId} -> ${prevSkuId}`, 0);
      return true;
    }

    if (type === 'set_budget') {
      const nextCent = Math.max(0, Math.round(Number(payload.budgetCent) || 0));
      s.budgetCent = nextCent > 0 ? nextCent : null;
      s.budgetUserModified = true;
      persist();
      logAction(type, true, `budgetCent=${s.budgetCent}`, 0);
      return true;
    }

    if (type === 'toggle_same_store') {
      s.sameStoreOnly = typeof payload.value === 'boolean' ? payload.value : !s.sameStoreOnly;
      s.sameStoreUserModified = true;
      persist();
      logAction(type, true, `sameStoreOnly=${s.sameStoreOnly}`, 0);
      return true;
    }

    if (type === 're_solve') {
      // Deterministic local plan re-solver (zero LLM):
      // Preserves locked items, swaps unlocked items into same-store / budget-compliant candidates if needed.
      const nextItems = [...s.items];
      let changedCount = 0;
      for (let idx = 0; idx < nextItems.length; idx += 1) {
        const cur = nextItems[idx];
        if (cur.locked || !cur.selected) continue;
        const candidate = findLocalSwapCandidate(cur.currentSkuId, nextItems, s.catalog, {
          sameStoreOnly: s.sameStoreOnly,
          excludeTerms: s.excludeTerms,
          maxBudgetCent: s.budgetCent,
        });
        if (!candidate || candidate.skuId === cur.currentSkuId) continue;
        const bdNow = computeBudgetBreakdown(nextItems, s.budgetCent);
        const needsRebalance =
          (s.budgetCent != null && bdNow.overBudget && candidate.priceCent < cur.priceCent) ||
          (s.sameStoreOnly && !bdNow.sameStore) ||
          !cur.tradable ||
          Boolean(payload.forceRefresh);
        if (!needsRebalance) continue;
        const desiredQty = Math.min(cur.quantity, Math.max(1, candidate.available));
        const replaced = hydrateLineItem(candidate.skuId, s.catalog, {
          slotId: cur.slotId,
          originalSkuId: cur.originalSkuId,
          quantity: desiredQty,
          selected: cur.selected,
          locked: false,
          reason: '本地重算满足约束（零 LLM）',
          badge: '本地重算',
          swapHistory: [...cur.swapHistory, candidate.skuId],
          userModified: { ...cur.userModified, swap: true },
        });
        if (replaced) {
          nextItems[idx] = replaced;
          changedCount += 1;
        }
      }
      s.items = nextItems;
      persist();
      logAction(type, true, `re_solve changed=${changedCount}`, 0);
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
      // Strict side-effect guards:
      //   1. Never execute real write actions while streaming is still in progress!
      //   2. Prevent duplicate concurrent submissions on rapid double click!
      if (s.streaming) {
        logAction(type, false, 'Blocked confirm_cart while streaming=true', 0);
        return false;
      }
      if (s.confirming) {
        logAction(type, false, 'Ignored duplicate confirm_cart while in-flight', 0);
        return false;
      }
      const selected = s.items.filter((i) => i.selected && i.tradable && i.quantity > 0);
      if (selected.length === 0) return false;
      const pending = selected.filter((i) => !s.committedSkuIds.has(i.skuId));
      if (pending.length === 0) {
        logAction(type, true, 'All selected SKUs already committed (idempotent no-op)', 0);
        return true;
      }

      s.apiCalls += 1;
      if (opts.onConfirmCart) {
        s.confirming = true;
        triggerRef(stateRef);
        opts
          .onConfirmCart(pending, new Set(s.committedSkuIds))
          .then((res) => {
            s.confirming = false;
            s.lastConfirmResult = res;
            s.transactionStatus = res.status;
            s.transactionSucceeded = Boolean(res.transactionSucceeded && res.status === 'javaApiSucceeded');
            for (const okSku of res.succeededSkus || []) {
              s.committedSkuIds.add(okSku.skuId);
            }
            if (res.addedCount > 0) {
              s.confirmedCartCount += res.addedCount;
            }
            if (s.transactionSucceeded) {
              s.priceDriftRequiresReconfirm = false;
            }
            s.lastConfirmMessage = res.detail;
            persist();
            triggerRef(stateRef);
          })
          .catch((err) => {
            s.confirming = false;
            s.transactionStatus = 'javaApiFailed';
            s.transactionSucceeded = false;
            s.lastConfirmMessage = `加购失败：${String(err?.message || err)}`;
            triggerRef(stateRef);
          });
      } else {
        // Without a live Java backend callback, mark explicitly as localVerified (NEVER transactionSucceeded!)
        s.transactionStatus = 'localVerified';
        s.transactionSucceeded = false;
        s.lastConfirmMessage = `仅本地权威核价预览 ${pending.length} 项（未写入真实后端）`;
        persist();
      }
      logAction(type, true, `confirm_cart pending=${pending.length}`, 0);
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
    setStreaming,
    syncAuthoritativeItems,
    updateCatalog,
    dispatchAction,
  };
}

export type ScopedMessageStore = ReturnType<typeof createScopedMessageStore>;
