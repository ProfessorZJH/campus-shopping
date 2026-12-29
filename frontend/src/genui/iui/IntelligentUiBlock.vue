<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onErrorCaptured, ref, watch } from 'vue';
import type { GenUiBlock } from '../../components/genui/types';
import type { AuthoritativeSkuRecord } from '../openui/authorityGuard.ts';
import './intelligent-ui.css';

export interface ProposalDraftItem {
  skuId: string;
  quantity: number;
}

export interface AuthoritySnapshot {
  itemsBySku: Record<string, AuthoritativeSkuRecord & Record<string, any>>;
  items: Array<AuthoritativeSkuRecord & Record<string, any>>;
  planTitle?: string;
  citationsByDocId: Record<string, any>;
  defaultSkuIds: string[];
  selectableSkuIds: string[];
  proposalQuantities: Record<string, number>;
  confirmedSkuIds?: string[];
  confirmedQuantities?: Record<string, number>;
  budgetMaxCent: number | null;
  headcount: number | null;
  proposalId: string | null;
  proposalRevision: number | null;
  proposalStatus: string;
  expiresAt: string | null;
  commitReady: boolean;
  sameStoreUnavailable: boolean;
}

const OPENUI_HOST_LOAD_TIMEOUT_MS = 15_000;
const OpenUiHost = defineAsyncComponent({
  loader: () => import('../openui/OpenUiHost.vue'),
  timeout: OPENUI_HOST_LOAD_TIMEOUT_MS,
  onError(_error, _retry, fail) {
    fail();
  },
});

const props = withDefaults(
  defineProps<{
    block: GenUiBlock;
    streaming?: boolean;
    activeOwner?: boolean;
    activeProposalId?: string | null;
    displayItems?: any[];
    selectedIds?: string[];
    itemQuantities?: Record<string, number>;
    knownItems?: any[];
    knownCitations?: any[];
    total?: number;
    proposalStatus?: string;
    budgetMaxCent?: number | null;
    expiresAt?: string | null;
    confirming?: boolean;
    rejecting?: boolean;
    thinking?: boolean;
    liveStream?: boolean;
    isMobile?: boolean;
    historicalCollapsed?: boolean;
  }>(),
  {
    streaming: false,
    activeOwner: false,
    activeProposalId: null,
    displayItems: () => [],
    selectedIds: () => [],
    itemQuantities: () => ({}),
    knownItems: () => [],
    knownCitations: () => [],
    total: 0,
    proposalStatus: 'PENDING',
    budgetMaxCent: null,
    expiresAt: null,
    confirming: false,
    rejecting: false,
    thinking: false,
    liveStream: false,
    isMobile: false,
    historicalCollapsed: false,
  },
);

const emit = defineEmits<{
  toggle: [skuId: string];
  detail: [item: any];
  confirm: [payload?: { selectedSkuIds: string[]; itemQuantities: Record<string, number> }];
  reject: [];
  cart: [];
  'sync-draft': [payload: { selectedSkuIds: string[]; itemQuantities: Record<string, number> }];
  'inspect-sku': [skuId: string, label: string];
  'assistant-action': [payload: { prompt: string; variables?: Record<string, unknown> }];
}>();

const islandReady = ref(false);
const runtimeError = ref<string | null>(null);
const draftItems = ref<ProposalDraftItem[] | null>(null);
const reportedBudgetCent = ref<number | null>(null);
const overBudgetArmed = ref(false);
const expandedAfterConfirm = ref(false);
const manualHistoryExpanded = ref(false);

let isUnmounted = false;
let openUiLoadTimer: ReturnType<typeof setTimeout> | null = null;

function clearOpenUiLoadTimer() {
  if (openUiLoadTimer !== null) {
    clearTimeout(openUiLoadTimer);
    openUiLoadTimer = null;
  }
}

function markOpenUiLoadFailed(message: string) {
  clearOpenUiLoadTimer();
  islandReady.value = false;
  if (!runtimeError.value) {
    runtimeError.value = message;
  }
}

onErrorCaptured(() => {
  if (openuiCode.value && !runtimeError.value) {
    markOpenUiLoadFailed('交互组件加载失败，已自动切换为实时核验视图');
    return false;
  }
  return true;
});

// Build immutable authoritative catalog snapshot by merging Java hydration + LIVE price/inventory updates
const effectiveAuthority = computed<AuthoritySnapshot>(() => {
  const bp = (props.block.props || {}) as Record<string, any>;
  const rawAuth = (bp.authority || {}) as Partial<AuthoritySnapshot>;
  const itemsBySku: Record<string, AuthoritativeSkuRecord & Record<string, any>> = {};
  for (const [k, v] of Object.entries(rawAuth.itemsBySku || {})) {
    if (v && typeof v === 'object') {
      const pc = Number((v as any).priceCent || 0);
      const avail = Math.max(0, Math.trunc(Number((v as any).available ?? 0) || 0));
      const unitPriceCent =
        typeof (v as any).unitPriceCent === 'number' &&
        Number.isFinite((v as any).unitPriceCent) &&
        (v as any).unitPriceCent > 0
          ? Math.trunc((v as any).unitPriceCent)
          : typeof (v as any).attributes?.unitPriceCent === 'number' &&
              Number.isFinite((v as any).attributes.unitPriceCent) &&
              (v as any).attributes.unitPriceCent > 0
            ? Math.trunc((v as any).attributes.unitPriceCent)
            : undefined;
      const unitPriceLabel =
        typeof (v as any).unitPriceLabel === 'string' && (v as any).unitPriceLabel.trim()
          ? (v as any).unitPriceLabel.trim()
          : typeof (v as any).attributes?.unitPriceLabel === 'string' &&
              (v as any).attributes.unitPriceLabel.trim()
            ? (v as any).attributes.unitPriceLabel.trim()
            : undefined;
      itemsBySku[k] = {
        ...v,
        skuId: String((v as any).skuId || k),
        priceCent: Number.isFinite(pc) ? Math.max(0, Math.trunc(pc)) : 0,
        ...(unitPriceCent !== undefined ? { unitPriceCent } : {}),
        ...(unitPriceLabel !== undefined ? { unitPriceLabel } : {}),
        available: avail,
        priceLabel: (v as any).priceLabel || `¥${(pc / 100).toFixed(2)}`,
      };
    }
  }
  const seedAuthItems = Array.isArray(rawAuth.items)
    ? rawAuth.items
    : Array.isArray(bp.lockedDraft?.items)
      ? bp.lockedDraft.items
      : Array.isArray(bp.items)
        ? bp.items
        : [];
  if (Object.keys(itemsBySku).length === 0 && seedAuthItems.length > 0) {
    for (const it of seedAuthItems) {
      if (!it || !it.skuId) continue;
      const skuId = String(it.skuId);
      const priceCent =
        typeof it.priceCent === 'number' && Number.isFinite(it.priceCent)
          ? Math.trunc(it.priceCent)
          : 0;
      const available =
        typeof it.available === 'number' && Number.isFinite(it.available)
          ? Math.max(0, Math.trunc(it.available))
          : 0;
      const unitPriceCent =
        typeof it.unitPriceCent === 'number' &&
        Number.isFinite(it.unitPriceCent) &&
        it.unitPriceCent > 0
          ? Math.trunc(it.unitPriceCent)
          : typeof it.attributes?.unitPriceCent === 'number' &&
              Number.isFinite(it.attributes.unitPriceCent) &&
              it.attributes.unitPriceCent > 0
            ? Math.trunc(it.attributes.unitPriceCent)
            : undefined;
      const unitPriceLabel =
        typeof it.unitPriceLabel === 'string' && it.unitPriceLabel.trim()
          ? it.unitPriceLabel.trim()
          : typeof it.attributes?.unitPriceLabel === 'string' && it.attributes.unitPriceLabel.trim()
            ? it.attributes.unitPriceLabel.trim()
            : undefined;
      itemsBySku[skuId] = {
        ...it,
        skuId,
        productId: it.productId || '',
        merchantId: it.merchantId || '',
        categoryCode: it.categoryCode || '',
        merchantName: it.merchantName || it.storeName || '',
        storeName: it.storeName || it.merchantName || '',
        title: it.title || skuId,
        specKey: it.specKey || '',
        imageUrl: it.imageUrl || '',
        priceCent,
        ...(unitPriceCent !== undefined ? { unitPriceCent } : {}),
        ...(unitPriceLabel !== undefined ? { unitPriceLabel } : {}),
        priceLabel: it.priceLabel || `¥${(priceCent / 100).toFixed(2)}`,
        available,
        quoteVersion: typeof it.quoteVersion === 'number' ? Math.trunc(it.quoteVersion) : 1,
        tradable: it.tradable ?? (priceCent > 0 && available > 0),
        attributes: it.attributes || {},
      };
    }
  }
  // Overlay live truth from active displayItems / knownItems so price/inventory changes never drift
  const liveSources = [
    ...(Array.isArray(props.knownItems) ? props.knownItems : []),
    ...(Array.isArray(props.displayItems) ? props.displayItems : []),
  ];
  for (const it of liveSources) {
    if (!it || !it.skuId) continue;
    const skuId = String(it.skuId);
    const existing = itemsBySku[skuId];
    const priceCent =
      typeof it.priceCent === 'number' && Number.isFinite(it.priceCent)
        ? Math.trunc(it.priceCent)
        : Number(existing?.priceCent || 0);
    const available =
      typeof it.available === 'number' && Number.isFinite(it.available)
        ? Math.max(0, Math.trunc(it.available))
        : existing && typeof existing.available === 'number' && Number.isFinite(existing.available)
          ? Math.max(0, Math.trunc(existing.available))
          : 0;
    const quoteVersion =
      typeof it.quoteVersion === 'number' && Number.isFinite(it.quoteVersion)
        ? Math.trunc(it.quoteVersion)
        : Number(existing?.quoteVersion || 1);
    const isAlreadyConfirmed =
      String(rawAuth.proposalStatus || props.proposalStatus || '').toUpperCase() === 'CONFIRMED';
    const tradable = isAlreadyConfirmed
      ? existing?.tradable !== false
      : priceCent > 0 && available > 0;
    const liveUnitPriceCent =
      typeof it.unitPriceCent === 'number' &&
      Number.isFinite(it.unitPriceCent) &&
      it.unitPriceCent > 0
        ? Math.trunc(it.unitPriceCent)
        : typeof it.attributes?.unitPriceCent === 'number' &&
            Number.isFinite(it.attributes.unitPriceCent) &&
            it.attributes.unitPriceCent > 0
          ? Math.trunc(it.attributes.unitPriceCent)
          : undefined;
    const liveUnitPriceLabel =
      typeof it.unitPriceLabel === 'string' && it.unitPriceLabel.trim()
        ? it.unitPriceLabel.trim()
        : typeof it.attributes?.unitPriceLabel === 'string' && it.attributes.unitPriceLabel.trim()
          ? it.attributes.unitPriceLabel.trim()
          : undefined;
    if (existing) {
      const priceChanged = priceCent !== Number(existing.priceCent || 0);
      const mergedUnitPriceCent =
        liveUnitPriceCent ?? (priceChanged ? undefined : existing.unitPriceCent);
      const mergedUnitPriceLabel =
        liveUnitPriceLabel ?? (priceChanged ? undefined : existing.unitPriceLabel);
      const {
        unitPriceCent: _prevUnitPriceCent,
        unitPriceLabel: _prevUnitPriceLabel,
        ...existingBase
      } = existing;
      const mergedAttributes = {
        ...(existing.attributes || {}),
        ...(it.attributes || {}),
      };
      if (priceChanged && !liveUnitPriceCent && !liveUnitPriceLabel) {
        delete mergedAttributes.unitPriceCent;
        delete mergedAttributes.unitPriceLabel;
      }
      itemsBySku[skuId] = {
        ...existingBase,
        priceCent,
        ...(mergedUnitPriceCent !== undefined ? { unitPriceCent: mergedUnitPriceCent } : {}),
        ...(mergedUnitPriceLabel !== undefined ? { unitPriceLabel: mergedUnitPriceLabel } : {}),
        priceLabel: `¥${(priceCent / 100).toFixed(2)}`,
        available,
        quoteVersion,
        tradable,
        imageUrl: it.imageUrl || existing.imageUrl || '',
        merchantId: it.merchantId || existing.merchantId || '',
        merchantName:
          it.merchantName || it.storeName || existing.merchantName || existing.storeName || '',
        storeName:
          it.storeName || it.merchantName || existing.storeName || existing.merchantName || '',
        attributes: mergedAttributes,
      };
    } else if (Object.keys(rawAuth.itemsBySku || {}).length === 0) {
      itemsBySku[skuId] = {
        skuId,
        productId: it.productId || '',
        merchantId: it.merchantId || '',
        categoryCode: it.categoryCode || '',
        merchantName: it.merchantName || it.storeName || '',
        storeName: it.storeName || it.merchantName || '',
        title: it.title || skuId,
        specKey: it.specKey || '',
        imageUrl: it.imageUrl || '',
        priceCent,
        ...(liveUnitPriceCent !== undefined ? { unitPriceCent: liveUnitPriceCent } : {}),
        ...(liveUnitPriceLabel !== undefined ? { unitPriceLabel: liveUnitPriceLabel } : {}),
        priceLabel: `¥${(priceCent / 100).toFixed(2)}`,
        available,
        quoteVersion,
        tradable,
        attributes: it.attributes || {},
      };
    }
  }
  const items = Object.values(itemsBySku);
  const baseSelectable =
    Array.isArray(rawAuth.selectableSkuIds) && rawAuth.selectableSkuIds.length
      ? rawAuth.selectableSkuIds
      : Object.keys(itemsBySku);
  const selectableSkuIds = baseSelectable.filter((id) => itemsBySku[id]?.tradable !== false);
  const resolvedPlanTitle = String(
    rawAuth.planTitle ?? bp.planTitle ?? bp.lockedDraft?.planTitle ?? '',
  ).trim();
  const resolvedConfirmedSkuIds = Array.isArray(rawAuth.confirmedSkuIds)
    ? rawAuth.confirmedSkuIds
    : Array.isArray(bp.lockedDraft?.confirmedSkuIds)
      ? bp.lockedDraft.confirmedSkuIds
      : Array.isArray(bp.confirmedSkuIds)
        ? bp.confirmedSkuIds
        : undefined;
  const resolvedConfirmedQuantities =
    rawAuth.confirmedQuantities ||
    bp.lockedDraft?.confirmedQuantities ||
    bp.confirmedQuantities ||
    undefined;
  return {
    itemsBySku,
    items,
    ...(resolvedPlanTitle ? { planTitle: resolvedPlanTitle } : {}),
    citationsByDocId: rawAuth.citationsByDocId || {},
    defaultSkuIds: Array.isArray(rawAuth.defaultSkuIds)
      ? rawAuth.defaultSkuIds
      : Array.isArray(bp.lockedDraft?.defaultSkuIds)
        ? bp.lockedDraft.defaultSkuIds
        : [],
    selectableSkuIds,
    proposalQuantities: rawAuth.proposalQuantities || bp.lockedDraft?.proposalQuantities || {},
    ...(resolvedConfirmedSkuIds ? { confirmedSkuIds: resolvedConfirmedSkuIds } : {}),
    ...(resolvedConfirmedQuantities ? { confirmedQuantities: resolvedConfirmedQuantities } : {}),
    budgetMaxCent:
      rawAuth.budgetMaxCent ?? bp.lockedDraft?.budgetMaxCent ?? props.budgetMaxCent ?? null,
    headcount: rawAuth.headcount ?? bp.lockedDraft?.headcount ?? null,
    proposalId: rawAuth.proposalId ?? bp.lockedDraft?.proposalId ?? props.activeProposalId ?? null,
    proposalRevision: rawAuth.proposalRevision ?? null,
    proposalStatus: rawAuth.proposalStatus || props.proposalStatus || 'PENDING',
    expiresAt: rawAuth.expiresAt ?? props.expiresAt ?? null,
    commitReady: Boolean(rawAuth.commitReady ?? bp.commitReady ?? props.activeProposalId),
    sameStoreUnavailable: Boolean(rawAuth.sameStoreUnavailable),
  };
});

const skeletonPreviewItems = computed<Array<Record<string, any>>>(() =>
  ((effectiveAuthority.value.items || []) as Array<Record<string, any>>).slice(0, 5),
);

const openuiCode = computed(() => {
  const bp = (props.block.props || {}) as Record<string, any>;
  return typeof bp.openui === 'string' && bp.openui.trim() ? bp.openui : '';
});

const isOpenUiMode = computed(() => Boolean(openuiCode.value) && !runtimeError.value);

watch(openuiCode, (next, prev) => {
  if (next !== prev) {
    clearOpenUiLoadTimer();
    runtimeError.value = null;
  }
});

const isStreamingProgram = computed(() => {
  const bp = (props.block.props || {}) as Record<string, any>;
  return Boolean(props.streaming || bp.streaming || bp.skeleton);
});

watch(
  [isOpenUiMode, islandReady, isStreamingProgram, runtimeError],
  ([openUi, ready, streaming, err]) => {
    clearOpenUiLoadTimer();
    if (openUi && !ready && !streaming && !err) {
      openUiLoadTimer = setTimeout(() => {
        if (!isUnmounted && isOpenUiMode.value && !islandReady.value && !runtimeError.value) {
          markOpenUiLoadFailed('交互组件加载超时，已自动切换为实时核验视图');
        }
      }, OPENUI_HOST_LOAD_TIMEOUT_MS);
    }
  },
  { immediate: true },
);

const isConfirmedStatus = computed(
  () => String(effectiveAuthority.value.proposalStatus || '').toUpperCase() === 'CONFIRMED',
);

watch(isConfirmedStatus, (confirmed) => {
  if (!confirmed) {
    expandedAfterConfirm.value = false;
  }
});

watch(
  () => props.historicalCollapsed,
  (collapsed) => {
    if (collapsed) {
      manualHistoryExpanded.value = false;
    }
  },
);

const isConfirmedPassCollapsed = computed(
  () => isConfirmedStatus.value && !expandedAfterConfirm.value,
);

const isHistoryCollapsedView = computed(
  () =>
    Boolean(props.historicalCollapsed) &&
    !manualHistoryExpanded.value &&
    !isStreamingProgram.value &&
    !isConfirmedStatus.value,
);

const showHistoryFoldBar = computed(
  () =>
    Boolean(props.historicalCollapsed) &&
    manualHistoryExpanded.value &&
    !isStreamingProgram.value &&
    !isConfirmedStatus.value,
);

watch(
  [isOpenUiMode, isConfirmedPassCollapsed, isHistoryCollapsedView],
  ([openUi, confirmedCollapsed, historyCollapsed]) => {
    if (!openUi || confirmedCollapsed || historyCollapsed) {
      islandReady.value = false;
    }
  },
);

const statusLabel = computed(() => {
  const st = String(effectiveAuthority.value.proposalStatus || 'PENDING').toUpperCase();
  if (st === 'CONFIRMED') return '已加入购物车';
  if (st === 'REJECTED') return '已放弃';
  if (st === 'EXPIRED') return '已过期';
  return '';
});

const showActionBar = computed(() => {
  if (isConfirmedPassCollapsed.value || isHistoryCollapsedView.value) return false;
  if (isConfirmedStatus.value) return true;
  const auth = effectiveAuthority.value;
  if (!auth.commitReady || !auth.proposalId) return false;
  if (statusLabel.value) return true;
  return Boolean(
    props.activeOwner &&
    (draftItems.value?.length || (auth.defaultSkuIds && auth.defaultSkuIds.length)),
  );
});

const activeDraftSelection = computed(() => {
  const auth = effectiveAuthority.value;
  const selectable = new Set(auth.selectableSkuIds || Object.keys(auth.itemsBySku || {}));
  const isConfirmed = String(auth.proposalStatus || '').toUpperCase() === 'CONFIRMED';
  const confirmedSkuIds = Array.isArray((auth as any).confirmedSkuIds)
    ? ((auth as any).confirmedSkuIds as string[])
    : [];
  const confirmedSet = new Set(isConfirmed ? confirmedSkuIds : []);
  const raw =
    isConfirmed && confirmedSkuIds.length > 0
      ? confirmedSkuIds.map((skuId) => ({
          skuId,
          quantity: Number(
            (auth as any).confirmedQuantities?.[skuId] ?? auth.proposalQuantities?.[skuId] ?? 1,
          ),
        }))
      : draftItems.value !== null
        ? draftItems.value
        : props.activeOwner && props.selectedIds?.length
          ? props.selectedIds.map((skuId) => ({
              skuId,
              quantity: Number(
                props.itemQuantities?.[skuId] ?? auth.proposalQuantities?.[skuId] ?? 1,
              ),
            }))
          : (auth.defaultSkuIds || []).map((skuId) => ({
              skuId,
              quantity: Number(auth.proposalQuantities?.[skuId] ?? 1),
            }));
  return raw.filter(
    (it) =>
      (selectable.has(it.skuId) || confirmedSet.has(it.skuId)) &&
      Boolean(auth.itemsBySku?.[it.skuId]),
  );
});

const authoritativeTotalCent = computed(() => {
  const map = effectiveAuthority.value.itemsBySku || {};
  return activeDraftSelection.value.reduce((sum, it) => {
    const row = map[it.skuId];
    return sum + (row ? Number(row.priceCent || 0) * Math.max(1, it.quantity) : 0);
  }, 0);
});

const totalQty = computed(() =>
  activeDraftSelection.value.reduce((sum, it) => sum + Math.max(1, it.quantity), 0),
);

const confirmedStoreSummary = computed(() => {
  const map = effectiveAuthority.value.itemsBySku || {};
  const selectedRows = activeDraftSelection.value.map((it) => map[it.skuId]).filter(Boolean);
  const sourceRows = selectedRows.length > 0 ? selectedRows : effectiveAuthority.value.items || [];
  const stores = [
    ...new Set(
      sourceRows
        .map((row) => String(row?.storeName || row?.merchantName || '').trim())
        .filter(Boolean),
    ),
  ];
  if (stores.length === 0) return '校内自提免运费';
  if (stores.length === 1) return `${stores[0]} · 到店自提`;
  return `${stores[0]} 等 ${stores.length} 店自提`;
});

const activeBudgetCent = computed<number | null>(
  () => reportedBudgetCent.value ?? effectiveAuthority.value.budgetMaxCent ?? null,
);

const overBudgetCent = computed<number>(() => {
  const ceiling = activeBudgetCent.value;
  if (ceiling && ceiling > 0 && authoritativeTotalCent.value > ceiling) {
    return authoritativeTotalCent.value - ceiling;
  }
  return 0;
});

const draftSelectionSignature = computed(() =>
  activeDraftSelection.value.map((it) => `${it.skuId}:${it.quantity}`).join(','),
);

watch([authoritativeTotalCent, activeBudgetCent, draftSelectionSignature], () => {
  overBudgetArmed.value = false;
});

function formatYuan(cent: number): string {
  return (cent / 100).toFixed(2);
}

function syncDraftToHost(nextDraft: ProposalDraftItem[] | null | undefined) {
  if (!nextDraft) return;
  const auth = effectiveAuthority.value;
  const selectable = new Set(auth.selectableSkuIds || Object.keys(auth.itemsBySku || {}));
  const filtered = nextDraft.filter(
    (it) => selectable.has(it.skuId) && auth.itemsBySku?.[it.skuId],
  );
  draftItems.value = filtered;
  if (props.activeOwner) {
    const qtyMap: Record<string, number> = {};
    for (const it of filtered) {
      qtyMap[it.skuId] = it.quantity;
    }
    emit('sync-draft', {
      selectedSkuIds: filtered.map((it) => it.skuId),
      itemQuantities: qtyMap,
    });
  }
}

function computeDraftItemsSignature(
  items: Array<{ skuId: string; quantity: number }> | null | undefined,
): string {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items
    .filter((it) => it && it.skuId && Number(it.quantity) > 0)
    .map((it) => `${String(it.skuId).trim()}:${Math.max(0, Math.trunc(Number(it.quantity) || 0))}`)
    .sort()
    .join(',');
}

function handleOpenUiDraftChange(payload: {
  items?: Array<{ skuId: string; quantity: number }>;
  budgetCent?: number;
}) {
  if (isUnmounted || isConfirmedStatus.value) return;
  if (
    typeof payload.budgetCent === 'number' &&
    Number.isFinite(payload.budgetCent) &&
    payload.budgetCent > 0
  ) {
    reportedBudgetCent.value = payload.budgetCent;
  }
  if (Array.isArray(payload.items)) {
    const nextSig = computeDraftItemsSignature(payload.items);
    const curSig = computeDraftItemsSignature(draftItems.value ?? activeDraftSelection.value);
    if (draftItems.value !== null && nextSig === curSig) {
      return;
    }
    syncDraftToHost(payload.items);
  }
}

function handleOpenUiInspectSku(skuId: string, label: string) {
  if (isUnmounted) return;
  const cleanSkuId = String(skuId || '').trim();
  if (!cleanSkuId) return;
  emit('inspect-sku', cleanSkuId, String(label || cleanSkuId).trim());
}

function handleOpenUiAssistantAction(payload: {
  prompt: string;
  variables?: Record<string, unknown>;
}) {
  if (isUnmounted) return;
  const cleanPrompt = String(payload?.prompt || '').trim();
  if (!cleanPrompt) return;
  emit('assistant-action', {
    prompt: cleanPrompt,
    ...(payload?.variables ? { variables: { ...payload.variables } } : {}),
  });
}

function handleConfirmClick() {
  if (
    isUnmounted ||
    !effectiveAuthority.value.commitReady ||
    props.confirming ||
    activeDraftSelection.value.length === 0
  ) {
    return;
  }
  if (overBudgetCent.value > 0 && !overBudgetArmed.value) {
    overBudgetArmed.value = true;
    return;
  }
  overBudgetArmed.value = false;
  const qtyMap: Record<string, number> = {};
  const ids: string[] = [];
  for (const it of activeDraftSelection.value) {
    ids.push(it.skuId);
    qtyMap[it.skuId] = it.quantity;
  }
  emit('confirm', { selectedSkuIds: ids, itemQuantities: qtyMap });
}

onBeforeUnmount(() => {
  isUnmounted = true;
  clearOpenUiLoadTimer();
  overBudgetArmed.value = false;
});
</script>

<template>
  <div
    class="iui-root"
    :class="{ 'is-streaming': isStreamingProgram }"
    data-testid="intelligent-ui-block"
  >
    <div
      v-if="isConfirmedPassCollapsed"
      class="iui-confirmed-pass"
      data-testid="iui-confirmed-pass"
    >
      <div class="iui-confirmed-pass__left">
        <span class="iui-confirmed-pass__dot" aria-hidden="true">✓</span>
        <span class="iui-confirmed-pass__status">已加入购物车</span>
        <span class="iui-confirmed-pass__metrics">
          {{ activeDraftSelection.length }} 款 {{ totalQty }} 件 · ¥{{
            formatYuan(authoritativeTotalCent)
          }}
        </span>
        <span class="iui-confirmed-pass__store">{{ confirmedStoreSummary }}</span>
      </div>
      <div class="iui-confirmed-pass__right">
        <button
          type="button"
          class="iui-confirmed-pass__toggle"
          data-testid="iui-confirmed-expand-btn"
          @click="expandedAfterConfirm = true"
        >
          展开明细
        </button>
        <button type="button" class="iui-confirmed-pass__cta" @click="$emit('cart')">
          查看购物车 →
        </button>
      </div>
    </div>

    <div v-else-if="isHistoryCollapsedView" class="iui-history-pill" data-testid="iui-history-pill">
      <div class="iui-history-pill__left">
        <span class="iui-history-pill__badge">历史方案</span>
        <span class="iui-history-pill__title">
          {{ effectiveAuthority.planTitle || '校内核验清单' }}
        </span>
        <span class="iui-history-pill__meta">
          {{ activeDraftSelection.length || effectiveAuthority.items.length }} 款 · ¥{{
            formatYuan(authoritativeTotalCent)
          }}
        </span>
      </div>
      <button
        type="button"
        class="iui-history-pill__btn"
        data-testid="iui-history-expand-btn"
        @click="manualHistoryExpanded = true"
      >
        展开画布 ▾
      </button>
    </div>

    <template v-else>
      <div
        v-if="showHistoryFoldBar"
        class="iui-history-fold-bar"
        data-testid="iui-history-fold-bar"
      >
        <span class="iui-history-fold-bar__label">
          历史方案 · {{ effectiveAuthority.planTitle || '校内核验清单' }}
        </span>
        <button
          type="button"
          class="iui-history-fold-bar__btn"
          @click="manualHistoryExpanded = false"
        >
          收起历史画布 ▴
        </button>
      </div>

      <div
        v-if="isOpenUiMode"
        class="iui-canvas-flow"
        :class="{ 'is-loading-island': !islandReady || isStreamingProgram }"
      >
        <div v-if="isStreamingProgram" class="iui-streaming-pill" aria-live="polite">
          <span class="iui-streaming-dot" />
          <span>实时构建交互界面</span>
        </div>

        <template v-if="!islandReady">
          <div
            v-if="skeletonPreviewItems.length > 0"
            class="iui-truth-skeleton"
            data-testid="iui-locked-skeleton"
            aria-live="polite"
            aria-busy="true"
          >
            <div class="iui-truth-skeleton__head">
              <div class="iui-truth-skeleton__title-group">
                <span class="iui-truth-skeleton__title">
                  {{ effectiveAuthority.planTitle || '校内实时核验方案' }}
                </span>
                <span
                  v-if="activeBudgetCent && activeBudgetCent > 0"
                  class="iui-truth-skeleton__budget"
                >
                  预算 ¥{{ formatYuan(activeBudgetCent) }}
                </span>
              </div>
              <span class="iui-truth-skeleton__badge">
                <span class="iui-streaming-dot" />
                <span>正在构建交互控件…</span>
              </span>
            </div>

            <div class="iui-truth-skeleton__workbench" aria-hidden="true">
              <div class="iui-truth-skeleton__bar is-wide" />
              <div class="iui-truth-skeleton__bar is-mid" />
            </div>
          </div>

          <div v-else class="iui-loading-shimmer" aria-label="正在生成交互界面">
            <div class="iui-shimmer-line is-wide" />
            <div class="iui-shimmer-line is-mid" />
          </div>
        </template>

        <OpenUiHost
          :code="openuiCode"
          :streaming="isStreamingProgram"
          :authority="effectiveAuthority"
          @ready="islandReady = true"
          @draft-change="handleOpenUiDraftChange"
          @inspect-sku="handleOpenUiInspectSku"
          @assistant-action="handleOpenUiAssistantAction"
        />
      </div>

      <div
        v-else-if="!isStreamingProgram && effectiveAuthority.items?.length"
        class="iui-fallback-card"
        data-testid="iui-truth-fallback"
      >
        <div class="iui-fallback-head">
          <span class="iui-fallback-title">校内实时核验方案</span>
          <span class="iui-fallback-tag">实时报价</span>
        </div>
        <div class="iui-fallback-list">
          <div v-for="item in effectiveAuthority.items" :key="item.skuId" class="iui-fallback-row">
            <div class="iui-fallback-meta">
              <span class="iui-fallback-name">{{ item.title }}</span>
              <span class="iui-fallback-sub">
                <template v-if="item.storeName || item.merchantName">
                  {{ item.storeName || item.merchantName }} ·
                </template>
                <template v-if="item.specKey">{{ item.specKey }} · </template>
                {{ item.available > 0 ? `库存 ${item.available}` : '已售罄' }}
              </span>
            </div>
            <span class="iui-fallback-price">¥{{ formatYuan(Number(item.priceCent || 0)) }}</span>
          </div>
        </div>
      </div>

      <div
        v-else-if="!isStreamingProgram && runtimeError"
        class="iui-alert iui-alert-warning"
        role="note"
      >
        <span class="iui-alert-title">交互界面已回退</span>
        <span class="iui-alert-text">{{ runtimeError }}</span>
      </div>

      <div
        v-else-if="skeletonPreviewItems.length > 0"
        class="iui-truth-skeleton"
        data-testid="iui-locked-skeleton"
        aria-live="polite"
        aria-busy="true"
      >
        <div class="iui-truth-skeleton__head">
          <div class="iui-truth-skeleton__title-group">
            <span class="iui-truth-skeleton__title">
              {{ effectiveAuthority.planTitle || '校内实时核验方案' }}
            </span>
            <span
              v-if="activeBudgetCent && activeBudgetCent > 0"
              class="iui-truth-skeleton__budget"
            >
              预算 ¥{{ formatYuan(activeBudgetCent) }}
            </span>
          </div>
          <span class="iui-truth-skeleton__badge">
            <span class="iui-streaming-dot" />
            <span>正在构建交互控件…</span>
          </span>
        </div>

        <div class="iui-truth-skeleton__workbench" aria-hidden="true">
          <div class="iui-truth-skeleton__bar is-wide" />
          <div class="iui-truth-skeleton__bar is-mid" />
        </div>
      </div>

      <div v-else class="iui-loading-shimmer" aria-label="正在生成交互界面">
        <div class="iui-shimmer-line is-wide" />
        <div class="iui-shimmer-line is-mid" />
      </div>

      <div v-if="showActionBar" class="iui-action-bar" data-testid="iui-action-bar">
        <template v-if="statusLabel">
          <span
            class="iui-status-pill"
            :class="{
              'is-confirmed': isConfirmedStatus,
              'is-muted': !isConfirmedStatus,
            }"
          >
            {{ statusLabel }}
          </span>
          <div class="iui-action-confirmed-actions">
            <button
              v-if="isConfirmedStatus && expandedAfterConfirm"
              type="button"
              class="iui-action-fold-btn"
              data-testid="iui-confirmed-collapse-btn"
              @click="expandedAfterConfirm = false"
            >
              收起明细
            </button>
            <button
              v-if="isConfirmedStatus"
              type="button"
              class="iui-action-link"
              @click="$emit('cart')"
            >
              查看购物车
            </button>
          </div>
        </template>

        <template v-else>
          <div class="iui-action-summary">
            <div class="iui-action-price-row">
              <span class="iui-action-total" :class="{ 'is-over-budget': overBudgetCent > 0 }">
                ¥{{ formatYuan(authoritativeTotalCent) }}
              </span>
              <span class="iui-action-meta">
                已选 {{ activeDraftSelection.length }} 款 · {{ totalQty }} 件
              </span>
              <span
                v-if="overBudgetCent > 0"
                class="iui-over-budget-badge"
                data-testid="iui-over-budget-badge"
              >
                超预算 ¥{{ formatYuan(overBudgetCent) }}
              </span>
            </div>
            <span
              v-if="overBudgetCent > 0 && overBudgetArmed"
              class="iui-over-budget-note"
              data-testid="iui-over-budget-note"
            >
              当前超出预算 ¥{{ formatYuan(overBudgetCent) }}，请再次点击右侧按钮确认加购
            </span>
            <span class="iui-action-micro-note">确认后仅加入购物车，不会自动下单</span>
          </div>
          <div class="iui-action-btns">
            <button
              type="button"
              class="iui-btn iui-btn-ghost iui-btn-sm"
              :disabled="rejecting || confirming"
              @click="$emit('reject')"
            >
              放弃
            </button>
            <button
              type="button"
              class="iui-btn iui-btn-sm"
              :class="
                overBudgetCent > 0
                  ? overBudgetArmed
                    ? 'iui-btn-danger is-armed'
                    : 'iui-btn-danger'
                  : 'iui-btn-primary'
              "
              data-testid="iui-confirm-cart-btn"
              :disabled="confirming || activeDraftSelection.length === 0"
              @click="handleConfirmClick"
            >
              {{
                confirming
                  ? '加购中...'
                  : overBudgetCent > 0
                    ? overBudgetArmed
                      ? '再次点击确认超预算加购'
                      : '超预算加购'
                    : '确认加入购物车'
              }}
            </button>
          </div>
        </template>
      </div>
    </template>
  </div>
</template>
