<script lang="ts">
import {
  clampCanvasWidth,
  clampItemQuantity,
  DEFAULT_CANVAS_WIDTH_PX,
  MAX_CANVAS_WIDTH_PX,
  MIN_CANVAS_WIDTH_PX,
  type CanvasTabKey,
} from '../services/guide-helpers';

export type GuideCanvasTab = CanvasTabKey;
export { clampCanvasWidth, DEFAULT_CANVAS_WIDTH_PX, MAX_CANVAS_WIDTH_PX, MIN_CANVAS_WIDTH_PX };

export function resolveDefaultCanvasTab(options: {
  hasProposal: boolean;
  hasCompare: boolean;
  hasInspectItem: boolean;
  preferredTab?: GuideCanvasTab | null;
}): GuideCanvasTab {
  if (options.preferredTab === 'detail' && options.hasInspectItem) return 'detail';
  if (options.preferredTab === 'compare' && options.hasCompare) return 'compare';
  if (options.preferredTab === 'bag') return 'bag';
  if (options.preferredTab === 'proposal' && options.hasProposal) return 'proposal';
  if (options.hasProposal) return 'proposal';
  if (options.hasCompare) return 'compare';
  return 'bag';
}

export function clampCanvasQuantity(qty: unknown, available?: number | null): number {
  return clampItemQuantity(qty, available);
}

export function computeCanvasProposalTotal(
  items: Array<{
    skuId?: string;
    priceCent?: number;
    quantity?: number;
    available?: number | null;
  }>,
  selectedIds: string[],
  itemQuantities: Record<string, number>,
): number {
  const selectedSet = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  let sum = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const skuId = String(item?.skuId || '');
    if (!skuId || !selectedSet.has(skuId)) continue;
    const rawQty =
      itemQuantities && Object.prototype.hasOwnProperty.call(itemQuantities, skuId)
        ? itemQuantities[skuId]
        : item.quantity || 1;
    const qty = clampCanvasQuantity(rawQty, item.available);
    const price = Math.max(0, Math.trunc(Number(item.priceCent || 0)));
    sum += price * qty;
  }
  return sum;
}
</script>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import HomePickupBag from './HomePickupBag.vue';
import ProductImage from './ProductImage.vue';
import {
  buildCompareDimensionRows,
  resolveCompareDimensionValue,
  type CompareDimensionRow,
} from './genui/GenUiCompareMatrixBlock.vue';
import {
  computeBudgetProgress,
  filterCompareRowsDiffOnly,
  formatUnavailableReason,
  persistCanvasWidth,
  summarizeProposalStores,
  type CompareRowWithDiff,
} from '../services/guide-helpers';
import { formatOfferAttributeChips } from '../services/product-attributes';
import { shopName, store } from '../services/store.js';

export interface CanvasProductItem {
  skuId: string;
  productId?: string | null;
  merchantId?: string;
  merchantName?: string;
  categoryCode?: string;
  categoryName?: string;
  badge?: string;
  stockText?: string;
  title: string;
  specKey?: string;
  priceCent: number;
  quantity?: number;
  available?: number | null;
  imageUrl?: string;
  product?: { imageUrl?: string };
  detailAvailable?: boolean;
  detailUnavailableReason?: string | null;
  reason?: string;
  attributes?: Record<string, unknown>;
}

const SWAP_QUICK_INTENTS = [
  { label: '换更实惠', intent: '性价比更高的同品类校内现货' },
  { label: '换其他口味', intent: '其他口味或规格的校内现货' },
  { label: '换同店', intent: '同店可一起自提的校内现货' },
] as const;

const props = withDefaults(
  defineProps<{
    open: boolean;
    activeTab: GuideCanvasTab;
    items: CanvasProductItem[];
    selectedIds: string[];
    itemQuantities: Record<string, number>;
    compareItems: CanvasProductItem[];
    compareBlockProps?: Record<string, any> | null;
    inspectedItem?: CanvasProductItem | null;
    highlightedSkuId?: string;
    swappingSkuId?: string;
    widthPx?: number;
    budgetMaxCent?: number | null;
    proposalStatus?: string;
    proposalFeedback?: string;
    preview?: boolean;
    previewStage?: boolean;
    thinking?: boolean;
    confirming?: boolean;
    rejecting?: boolean;
    bagRefreshKey?: number;
    isMobile?: boolean;
  }>(),
  {
    compareBlockProps: null,
    inspectedItem: null,
    highlightedSkuId: '',
    swappingSkuId: '',
    widthPx: DEFAULT_CANVAS_WIDTH_PX,
    budgetMaxCent: null,
    proposalStatus: 'PENDING',
    proposalFeedback: '',
    preview: false,
    previewStage: false,
    thinking: false,
    confirming: false,
    rejecting: false,
    bagRefreshKey: 0,
    isMobile: false,
  },
);

const emit = defineEmits<{
  close: [];
  'update:activeTab': [tab: GuideCanvasTab];
  'update:widthPx': [width: number];
  toggle: [skuId: string];
  'set-quantity': [skuId: string, quantity: number];
  inspect: [item: CanvasProductItem];
  'back-from-detail': [];
  'open-product-page': [item: CanvasProductItem];
  'add-to-proposal': [item: CanvasProductItem];
  'swap-item': [item: CanvasProductItem, intent?: string];
  confirm: [];
  reject: [];
  cart: [];
  'open-login': [];
  'bag-change': [qtyBySku: Record<string, number>];
}>();

const diffOnly = ref(false);
const compareScrollRef = ref<HTMLElement | null>(null);
const compareCanScrollRight = ref(false);
let compareScrollObserver: ResizeObserver | null = null;
const isResizing = ref(false);
let dragStartX = 0;
let dragStartWidth = DEFAULT_CANVAS_WIDTH_PX;
let activeMoveHandler: ((ev: PointerEvent) => void) | null = null;
let activeUpHandler: (() => void) | null = null;

function currentViewportWidth(): number | null {
  return typeof window !== 'undefined' && typeof window.innerWidth === 'number'
    ? window.innerWidth
    : null;
}

const effectiveWidthPx = computed(() => clampCanvasWidth(props.widthPx, currentViewportWidth()));

const hostStyle = computed(() =>
  !props.isMobile ? { '--ai-canvas-w': `${effectiveWidthPx.value}px` } : undefined,
);

function stopDragListeners() {
  if (typeof window !== 'undefined') {
    if (activeMoveHandler) window.removeEventListener('pointermove', activeMoveHandler);
    if (activeUpHandler) {
      window.removeEventListener('pointerup', activeUpHandler);
      window.removeEventListener('pointercancel', activeUpHandler);
    }
  }
  activeMoveHandler = null;
  activeUpHandler = null;
  isResizing.value = false;
}

function onResizePointerDown(event: PointerEvent) {
  if (props.isMobile || event.button !== 0 || typeof window === 'undefined') return;
  event.preventDefault();
  stopDragListeners();
  isResizing.value = true;
  dragStartX = event.clientX;
  dragStartWidth = effectiveWidthPx.value;

  activeMoveHandler = (moveEvent: PointerEvent) => {
    const delta = dragStartX - moveEvent.clientX;
    const clamped = clampCanvasWidth(dragStartWidth + delta, currentViewportWidth());
    emit('update:widthPx', clamped);
  };
  activeUpHandler = () => {
    const saved = persistCanvasWidth(effectiveWidthPx.value, currentViewportWidth());
    emit('update:widthPx', saved);
    stopDragListeners();
  };
  window.addEventListener('pointermove', activeMoveHandler);
  window.addEventListener('pointerup', activeUpHandler);
  window.addEventListener('pointercancel', activeUpHandler);
}

function resetCanvasWidth() {
  if (props.isMobile) return;
  const saved = persistCanvasWidth(DEFAULT_CANVAS_WIDTH_PX, currentViewportWidth());
  emit('update:widthPx', saved);
}

function onResizeKeydown(event: KeyboardEvent) {
  if (props.isMobile) return;
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    const saved = persistCanvasWidth(effectiveWidthPx.value + 24, currentViewportWidth());
    emit('update:widthPx', saved);
  } else if (event.key === 'ArrowRight') {
    event.preventDefault();
    const saved = persistCanvasWidth(effectiveWidthPx.value - 24, currentViewportWidth());
    emit('update:widthPx', saved);
  } else if (event.key === 'Home') {
    event.preventDefault();
    resetCanvasWidth();
  }
}

function updateCompareScrollCue() {
  const el = compareScrollRef.value;
  if (!el) {
    compareCanScrollRight.value = false;
    return;
  }
  compareCanScrollRight.value = el.scrollWidth - el.clientWidth - el.scrollLeft > 4;
}

function bindCompareScrollObserver() {
  if (compareScrollObserver) {
    compareScrollObserver.disconnect();
    compareScrollObserver = null;
  }
  const el = compareScrollRef.value;
  if (!el || typeof ResizeObserver === 'undefined') return;
  compareScrollObserver = new ResizeObserver(() => {
    updateCompareScrollCue();
  });
  compareScrollObserver.observe(el);
  const tableEl = el.firstElementChild;
  if (tableEl) compareScrollObserver.observe(tableEl);
}

onMounted(() => {
  nextTick(() => {
    bindCompareScrollObserver();
    updateCompareScrollCue();
  });
});

onUnmounted(() => {
  stopDragListeners();
  if (compareScrollObserver) {
    compareScrollObserver.disconnect();
    compareScrollObserver = null;
  }
});

const canModifySelection = computed(
  () =>
    !props.thinking &&
    !props.confirming &&
    !props.rejecting &&
    !props.previewStage &&
    (props.preview || props.proposalStatus === 'PENDING'),
);

const totalCent = computed(() =>
  computeCanvasProposalTotal(props.items, props.selectedIds, props.itemQuantities),
);

const selectedTotalQty = computed(() => {
  const selectedSet = new Set(props.selectedIds);
  return props.items.reduce((acc, item) => {
    if (!selectedSet.has(item.skuId)) return acc;
    return acc + quantityOf(item);
  }, 0);
});

const budgetProgress = computed(() => computeBudgetProgress(totalCent.value, props.budgetMaxCent));

const storeSummary = computed(() => {
  const picked = props.items.filter((i) => props.selectedIds.includes(i.skuId));
  return summarizeProposalStores(picked.length ? picked : props.items, (id) =>
    id ? shopName(id) : '校内自提点',
  );
});

const effectiveCompareItems = computed<CanvasProductItem[]>(() => {
  if (Array.isArray(props.compareItems) && props.compareItems.length >= 2) {
    return props.compareItems;
  }
  return props.items.length >= 2 ? props.items : [];
});

const isCompactMobileSheet = computed(() => {
  if (props.activeTab === 'bag') return false;
  if (props.activeTab === 'detail') return true;
  if (props.activeTab === 'compare') return effectiveCompareItems.value.length <= 2;
  return props.items.length <= 2;
});

const compareWinnerSkuId = computed(() => String(props.compareBlockProps?.winnerSkuId || ''));
const compareLowestSkuId = computed(() => String(props.compareBlockProps?.lowestPriceSkuId || ''));

const compareDimensionRows = computed(() =>
  buildCompareDimensionRows(
    effectiveCompareItems.value,
    props.compareBlockProps?.dimensions,
    props.compareBlockProps?.dimensionValues,
  ),
);

function compareCellText(row: CompareDimensionRow, item: CanvasProductItem): string {
  if (row.kind === 'price') return fixedMoney(item.priceCent);
  if (row.kind === 'spec') return item.specKey || '标准规格';
  if (row.kind === 'stock') return resolveStockText(item);
  if (row.kind === 'store') return resolveStore(item);
  if (row.kind === 'reason') return item.reason || '校内现货实时核验';
  return customCompareValue(item, row.key, row.label);
}

const visibleCompareRows = computed<CompareRowWithDiff<CompareDimensionRow>[]>(() => {
  const skuIds = effectiveCompareItems.value.map((i) => String(i.skuId || '')).filter(Boolean);
  const rowsWithValues = compareDimensionRows.value.map((row) => {
    const valuesBySku: Record<string, string> = {};
    for (const item of effectiveCompareItems.value) {
      if (!item?.skuId) continue;
      valuesBySku[String(item.skuId)] = compareCellText(row, item);
    }
    return { ...row, valuesBySku };
  });
  return filterCompareRowsDiffOnly(rowsWithValues, skuIds, { diffOnly: diffOnly.value });
});

watch(
  [
    () => props.open,
    () => props.activeTab,
    effectiveWidthPx,
    () => effectiveCompareItems.value.length,
    diffOnly,
    compareScrollRef,
  ],
  () => {
    nextTick(() => {
      bindCompareScrollObserver();
      updateCompareScrollCue();
    });
  },
);

const isInspectedInProposal = computed(() =>
  Boolean(
    props.inspectedItem?.skuId &&
    props.items.some((item) => item.skuId === props.inspectedItem?.skuId),
  ),
);

const isInspectedSelected = computed(() =>
  Boolean(props.inspectedItem?.skuId && props.selectedIds.includes(props.inspectedItem.skuId)),
);

const canSwapInspected = computed(
  () =>
    !props.preview &&
    !props.previewStage &&
    props.proposalStatus === 'PENDING' &&
    isInspectedInProposal.value,
);

const detailLiveBudgetLabel = computed(() => {
  if (!props.items.length || props.previewStage) return '';
  if (budgetProgress.value.active) {
    return `当前已选合计 ${fixedMoney(totalCent.value)} / 预算 ${fixedMoney(budgetProgress.value.budgetCent)}`;
  }
  return `当前已选合计 ${fixedMoney(totalCent.value)}`;
});

function fixedMoney(cent?: number | null): string {
  const num = Number(cent || 0);
  if (!Number.isFinite(num)) return '¥0.00';
  return `¥${(num / 100).toFixed(2)}`;
}

function quantityOf(item: CanvasProductItem): number {
  const raw = Object.prototype.hasOwnProperty.call(props.itemQuantities, item.skuId)
    ? props.itemQuantities[item.skuId]
    : item.quantity || 1;
  return clampCanvasQuantity(raw, item.available);
}

function maxQtyOf(item: CanvasProductItem): number {
  return typeof item.available === 'number' && Number.isFinite(item.available) && item.available > 0
    ? Math.min(99, Math.trunc(item.available))
    : 99;
}

function stepItemQuantity(item: CanvasProductItem, delta: number) {
  if (!canModifySelection.value) return;
  const current = quantityOf(item);
  const next = clampCanvasQuantity(current + delta, item.available);
  if (next !== current) {
    emit('set-quantity', item.skuId, next);
  }
}

function resolveStore(item: CanvasProductItem): string {
  return item.merchantName || (item.merchantId ? shopName(item.merchantId) : '校内自提点');
}

function resolveStockText(item: CanvasProductItem): string {
  if (item.stockText && item.stockText.trim()) return item.stockText.trim();
  if (typeof item.available !== 'number' || !Number.isFinite(item.available)) return '现货可售';
  if (item.available <= 0) return '暂时缺货';
  if (item.available <= 9) return `仅剩 ${item.available} 件`;
  return '现货充足';
}

function isSelected(skuId: string): boolean {
  return props.selectedIds.includes(skuId);
}

function switchTab(tab: GuideCanvasTab) {
  emit('update:activeTab', tab);
}

function customCompareValue(item: CanvasProductItem, key: string, label: string): string {
  return resolveCompareDimensionValue(item, key, label, props.compareBlockProps?.dimensionValues);
}

const inspectedAttributeChips = computed(() =>
  formatOfferAttributeChips(props.inspectedItem?.attributes),
);
</script>

<template>
  <Transition name="canvas-slide">
    <div
      v-if="open"
      class="guide-canvas-pane-host"
      :class="{
        'is-sheet': isMobile,
        'is-compact-sheet': isMobile && isCompactMobileSheet,
        'is-tall-sheet': isMobile && !isCompactMobileSheet,
        'is-resizing': isResizing,
      }"
      :style="hostStyle"
      @click.self="isMobile && emit('close')"
    >
      <div
        v-if="!isMobile"
        class="canvas-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整画布宽度"
        title="拖拽调整画布宽度，双击恢复默认宽度"
        tabindex="0"
        :aria-valuemin="MIN_CANVAS_WIDTH_PX"
        :aria-valuemax="MAX_CANVAS_WIDTH_PX"
        :aria-valuenow="effectiveWidthPx"
        @pointerdown="onResizePointerDown"
        @dblclick="resetCanvasWidth"
        @keydown="onResizeKeydown"
      ></div>

      <aside class="guide-canvas-pane" role="region" aria-label="交互式购物画布">
        <div v-if="isMobile" class="canvas-sheet-handle" aria-hidden="true">
          <span></span>
        </div>

        <header class="canvas-pane-header">
          <div class="canvas-pane-tabs" role="tablist" aria-label="购物画布视图">
            <button
              type="button"
              role="tab"
              class="canvas-tab-btn"
              :class="{ 'is-active': activeTab === 'proposal' || activeTab === 'detail' }"
              :aria-selected="activeTab === 'proposal' || activeTab === 'detail'"
              @click="switchTab('proposal')"
            >
              <span>本轮方案</span>
              <em v-if="items.length" class="canvas-tab-count">{{ items.length }}</em>
            </button>
            <button
              type="button"
              role="tab"
              class="canvas-tab-btn"
              :class="{ 'is-active': activeTab === 'compare' }"
              :aria-selected="activeTab === 'compare'"
              @click="switchTab('compare')"
            >
              <span>参数对比</span>
              <em v-if="effectiveCompareItems.length >= 2" class="canvas-tab-count">
                {{ effectiveCompareItems.length }}
              </em>
            </button>
            <button
              type="button"
              role="tab"
              class="canvas-tab-btn"
              :class="{ 'is-active': activeTab === 'bag' }"
              :aria-selected="activeTab === 'bag'"
              @click="switchTab('bag')"
            >
              <span>自提袋</span>
              <em v-if="store.cartCount > 0" class="canvas-tab-count is-bag">
                {{ store.cartCount }}
              </em>
            </button>
          </div>

          <button
            type="button"
            class="canvas-pane-close"
            aria-label="关闭购物画布"
            title="关闭购物画布"
            @click="emit('close')"
          >
            <Icon name="x" :size="16" />
          </button>
        </header>

        <!-- Tab 4: 画布内嵌商品详情检视子视图（不跳转离开对话流） -->
        <div v-if="activeTab === 'detail' && inspectedItem" class="canvas-pane-body is-detail">
          <div class="canvas-detail-nav">
            <button type="button" class="canvas-back-btn" @click="emit('back-from-detail')">
              <Icon name="arrowLeft" :size="14" />
              <span>返回方案列表</span>
            </button>
            <button
              v-if="inspectedItem.detailAvailable && inspectedItem.productId"
              type="button"
              class="canvas-ext-link"
              @click="emit('open-product-page', inspectedItem)"
            >
              <span>去商品页</span>
              <Icon name="arrowUpRight" :size="13" />
            </button>
          </div>

          <div class="canvas-detail-hero">
            <ProductImage
              :src="inspectedItem.imageUrl || inspectedItem.product?.imageUrl"
              :alt="inspectedItem.title"
              :category-code="inspectedItem.categoryCode"
              :title="inspectedItem.title"
              editorial
            />
            <span v-if="inspectedItem.badge" class="canvas-tradeoff-badge is-floating">
              {{ inspectedItem.badge }}
            </span>
          </div>

          <div
            v-if="swappingSkuId && swappingSkuId === inspectedItem.skuId"
            class="canvas-item-swap-overlay is-detail"
            role="status"
            aria-live="polite"
          >
            <span class="canvas-swap-shimmer-dot" aria-hidden="true"></span>
            <span>正在寻找同价位替代款…</span>
          </div>

          <div class="canvas-detail-meta">
            <div class="canvas-detail-pills">
              <span class="canvas-store-pill">
                <Icon name="store" :size="12" />
                {{ resolveStore(inspectedItem) }}
              </span>
              <span
                class="canvas-stock-pill"
                :class="{
                  'is-low':
                    typeof inspectedItem.available === 'number' && inspectedItem.available <= 5,
                }"
              >
                {{ resolveStockText(inspectedItem) }}
              </span>
            </div>

            <h3 class="canvas-detail-title">{{ inspectedItem.title }}</h3>
            <p class="canvas-detail-spec">{{ inspectedItem.specKey || '标准规格' }}</p>
            <div
              v-if="inspectedAttributeChips.length"
              class="canvas-detail-attr-chips"
              aria-label="商品属性标签"
            >
              <span
                v-for="chip in inspectedAttributeChips"
                :key="chip.key"
                class="canvas-detail-attr-chip"
                :title="chip.group"
              >
                {{ chip.label }}
              </span>
            </div>

            <div class="canvas-detail-price-row">
              <strong class="canvas-detail-price">{{ fixedMoney(inspectedItem.priceCent) }}</strong>
              <div class="canvas-detail-stepper-group">
                <div
                  v-if="isInspectedInProposal && canModifySelection"
                  class="canvas-qty-stepper"
                  aria-label="调整数量"
                >
                  <button
                    type="button"
                    aria-label="减少数量"
                    :disabled="quantityOf(inspectedItem) <= 1"
                    @click="stepItemQuantity(inspectedItem, -1)"
                  >
                    −
                  </button>
                  <span>{{ quantityOf(inspectedItem) }}</span>
                  <button
                    type="button"
                    aria-label="增加数量"
                    :disabled="quantityOf(inspectedItem) >= maxQtyOf(inspectedItem)"
                    @click="stepItemQuantity(inspectedItem, 1)"
                  >
                    +
                  </button>
                </div>
                <span
                  v-if="detailLiveBudgetLabel"
                  class="canvas-detail-budget-pill"
                  :class="{ 'is-over': budgetProgress.active && budgetProgress.overBudget }"
                  aria-live="polite"
                >
                  {{ detailLiveBudgetLabel }}
                </span>
              </div>
            </div>

            <div v-if="inspectedItem.reason" class="canvas-detail-reason">
              <span class="canvas-detail-reason-label">AI 搭配理由</span>
              <p>{{ inspectedItem.reason }}</p>
            </div>
          </div>

          <div class="canvas-detail-actions">
            <button
              type="button"
              class="canvas-primary-btn"
              :disabled="isInspectedInProposal ? !canModifySelection : thinking"
              @click="
                isInspectedInProposal
                  ? emit('toggle', inspectedItem.skuId)
                  : emit('add-to-proposal', inspectedItem)
              "
            >
              <Icon :name="isInspectedSelected ? 'check' : 'plus'" :size="15" />
              <span>
                {{
                  isInspectedInProposal
                    ? isInspectedSelected
                      ? '已在搭配中（点击取消）'
                      : '加入本轮搭配'
                    : '让 AI 加入搭配'
                }}
              </span>
            </button>

            <template v-if="canSwapInspected">
              <button
                type="button"
                class="canvas-secondary-btn canvas-detail-swap-btn"
                :disabled="thinking || confirming || rejecting"
                @click="emit('swap-item', inspectedItem)"
              >
                <Icon name="refresh" :size="14" />
                <span>{{
                  swappingSkuId === inspectedItem.skuId ? '正在寻找替代款…' : '换一款'
                }}</span>
              </button>
              <div class="canvas-swap-intent-pills" aria-label="快捷换款偏好">
                <button
                  v-for="opt in SWAP_QUICK_INTENTS"
                  :key="opt.label"
                  type="button"
                  class="canvas-swap-intent-pill"
                  :disabled="thinking || confirming || rejecting"
                  @click="emit('swap-item', inspectedItem, opt.intent)"
                >
                  {{ opt.label }}
                </button>
              </div>
            </template>

            <button
              v-if="inspectedItem.detailAvailable && inspectedItem.productId"
              type="button"
              class="canvas-secondary-btn"
              @click="emit('open-product-page', inspectedItem)"
            >
              去商品页查看完整评价
            </button>
            <span v-else class="canvas-detail-unavail">
              {{ formatUnavailableReason(inspectedItem.detailUnavailableReason) }}
            </span>
          </div>
        </div>

        <!-- Tab 3: 实时自提袋 -->
        <div v-else-if="activeTab === 'bag'" class="canvas-pane-body is-bag">
          <HomePickupBag
            variant="docked"
            :refresh-key="bagRefreshKey"
            :preview="preview"
            @open-login="emit('open-login')"
            @bag-change="emit('bag-change', $event)"
          />
        </div>

        <!-- Tab 1 & Tab 2: 本轮方案 & 参数对比（共享底部吸底核价与加购栏） -->
        <template v-else>
          <div v-if="activeTab === 'proposal'" class="canvas-pane-body">
            <div v-if="!items.length" class="canvas-empty-state">
              <Icon name="sparkles" :size="24" />
              <strong>暂无可调优方案</strong>
              <p>向青柠 AI 导购描述需求或预算后，可在此实时增减件数、核验同店自提并一键加购。</p>
            </div>

            <template v-else>
              <div class="canvas-workbench-meta">
                <span class="canvas-verified-chip">
                  <Icon name="shield" :size="12" />
                  {{ previewStage ? '实时核验预览中' : '实时报价与库存已复验' }}
                </span>
                <span class="canvas-store-summary">
                  {{
                    storeSummary.multiStore
                      ? `跨 ${storeSummary.storeCount} 家自提点`
                      : storeSummary.dominantStoreName || '单店一次取'
                  }}
                </span>
              </div>

              <div class="canvas-item-list">
                <article
                  v-for="item in items"
                  :key="item.skuId"
                  class="canvas-item-card"
                  :class="{
                    'is-checked': isSelected(item.skuId),
                    'is-highlighted': highlightedSkuId === item.skuId,
                    'is-swapping': Boolean(swappingSkuId && swappingSkuId === item.skuId),
                  }"
                >
                  <div
                    v-if="swappingSkuId && swappingSkuId === item.skuId"
                    class="canvas-item-swap-overlay"
                    role="status"
                    aria-live="polite"
                  >
                    <span class="canvas-swap-shimmer-dot" aria-hidden="true"></span>
                    <span>正在寻找同价位替代款…</span>
                  </div>

                  <div class="canvas-item-top">
                    <button
                      type="button"
                      class="canvas-item-check"
                      :class="{ checked: isSelected(item.skuId) }"
                      :aria-label="'勾选 ' + item.title"
                      :aria-pressed="isSelected(item.skuId)"
                      :disabled="!canModifySelection"
                      @click="emit('toggle', item.skuId)"
                    >
                      <Icon name="check" :size="12" />
                    </button>

                    <button
                      type="button"
                      class="canvas-item-thumb"
                      :aria-label="'查看 ' + item.title + ' 详情'"
                      @click="emit('inspect', item)"
                    >
                      <ProductImage
                        :src="item.imageUrl || item.product?.imageUrl"
                        :alt="item.title"
                        :category-code="item.categoryCode"
                        :title="item.title"
                        editorial
                      />
                    </button>

                    <div class="canvas-item-info">
                      <div class="canvas-item-badges">
                        <span class="canvas-store-pill">{{ resolveStore(item) }}</span>
                        <span v-if="item.badge" class="canvas-tradeoff-badge">{{
                          item.badge
                        }}</span>
                      </div>
                      <strong class="canvas-item-title">{{ item.title }}</strong>
                      <div class="canvas-item-sub">
                        <span>{{ item.specKey || '标准装' }}</span>
                        <span
                          class="canvas-stock-text"
                          :class="{
                            'is-low': typeof item.available === 'number' && item.available <= 5,
                          }"
                        >
                          {{ resolveStockText(item) }}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div class="canvas-item-bottom">
                    <div class="canvas-item-pricing">
                      <strong class="canvas-item-price">{{ fixedMoney(item.priceCent) }}</strong>
                      <small v-if="quantityOf(item) > 1" class="canvas-item-subtotal">
                        小计 {{ fixedMoney(item.priceCent * quantityOf(item)) }}
                      </small>
                    </div>

                    <div class="canvas-item-controls">
                      <div class="canvas-qty-stepper" :aria-label="item.title + ' 数量'">
                        <button
                          type="button"
                          :aria-label="'减少 ' + item.title + ' 数量'"
                          :disabled="!canModifySelection || quantityOf(item) <= 1"
                          @click="stepItemQuantity(item, -1)"
                        >
                          −
                        </button>
                        <span>{{ quantityOf(item) }}</span>
                        <button
                          type="button"
                          :aria-label="'增加 ' + item.title + ' 数量'"
                          :disabled="!canModifySelection || quantityOf(item) >= maxQtyOf(item)"
                          @click="stepItemQuantity(item, 1)"
                        >
                          +
                        </button>
                      </div>
                      <button
                        v-if="!preview && !previewStage && proposalStatus === 'PENDING'"
                        type="button"
                        class="canvas-micro-btn"
                        :disabled="thinking || confirming || rejecting"
                        @click="emit('swap-item', item)"
                      >
                        {{ swappingSkuId === item.skuId ? '替换中…' : '换一款' }}
                      </button>
                      <button type="button" class="canvas-micro-btn" @click="emit('inspect', item)">
                        详情
                      </button>
                    </div>
                  </div>
                </article>
              </div>
            </template>
          </div>

          <div v-else class="canvas-pane-body">
            <div v-if="effectiveCompareItems.length < 2" class="canvas-empty-state">
              <Icon name="shield" :size="24" />
              <strong>暂无多款可对比商品</strong>
              <p>
                当本轮方案包含 2 款及以上商品，或向导购发起「对比/PK」提问时，参数矩阵将在此呈现。
              </p>
            </div>

            <div v-else class="canvas-compare-wrap">
              <div class="canvas-compare-toolbar">
                <span class="canvas-compare-toolbar-meta">
                  {{
                    diffOnly
                      ? `已筛选 ${visibleCompareRows.length} 项差异`
                      : `${effectiveCompareItems.length} 款参数对比`
                  }}
                </span>
                <button
                  type="button"
                  class="canvas-diff-toggle"
                  :class="{ 'is-active': diffOnly }"
                  :aria-pressed="diffOnly"
                  @click="diffOnly = !diffOnly"
                >
                  <span>仅看差异项</span>
                </button>
              </div>

              <div
                class="canvas-compare-scroll-frame"
                :class="{
                  'has-scroll-right': compareCanScrollRight,
                  'has-multi-cols': effectiveCompareItems.length >= 3,
                }"
              >
                <div
                  ref="compareScrollRef"
                  class="canvas-compare-scroll"
                  :class="{ 'has-scroll-right': compareCanScrollRight }"
                  @scroll="updateCompareScrollCue"
                >
                  <table class="canvas-compare-table" aria-label="画布多款商品参数对比">
                    <thead>
                      <tr>
                        <th scope="col">对比项</th>
                        <th
                          v-for="item in effectiveCompareItems"
                          :key="item.skuId"
                          scope="col"
                          :class="{
                            'is-selected-col': isSelected(item.skuId),
                            'is-winner-col': item.skuId === compareWinnerSkuId,
                            'is-swapping-col': Boolean(
                              swappingSkuId && swappingSkuId === item.skuId,
                            ),
                          }"
                        >
                          <div class="canvas-compare-col-head">
                            <div class="canvas-compare-head-badges">
                              <span
                                v-if="item.skuId === compareWinnerSkuId"
                                class="canvas-winner-pill"
                              >
                                <Icon name="crown" :size="11" />
                                <span>综合优选</span>
                              </span>
                              <span
                                v-else-if="item.skuId === compareLowestSkuId"
                                class="canvas-best-pill"
                              >
                                最低价
                              </span>
                              <span v-if="item.badge" class="canvas-tradeoff-badge">
                                {{ item.badge }}
                              </span>
                              <button
                                v-if="
                                  canModifySelection && items.some((p) => p.skuId === item.skuId)
                                "
                                type="button"
                                class="canvas-header-select-pill"
                                :class="{ 'is-selected': isSelected(item.skuId) }"
                                :aria-pressed="isSelected(item.skuId)"
                                @click="emit('toggle', item.skuId)"
                              >
                                {{ isSelected(item.skuId) ? '✓ 已选' : '选这款' }}
                              </button>
                            </div>
                            <button
                              type="button"
                              class="canvas-compare-name"
                              @click="emit('inspect', item)"
                            >
                              {{ item.title }}
                            </button>
                            <span
                              v-if="swappingSkuId && swappingSkuId === item.skuId"
                              class="canvas-compare-swap-hint"
                            >
                              正在寻找同价位替代款…
                            </span>
                          </div>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="row in visibleCompareRows"
                        :key="row.key"
                        :class="{ 'is-diff-row': diffOnly && row.hasDiff }"
                      >
                        <th scope="row">{{ row.label }}</th>
                        <template v-if="row.kind === 'price'">
                          <td
                            v-for="item in effectiveCompareItems"
                            :key="item.skuId"
                            class="is-price"
                            :class="{ 'is-selected-col': isSelected(item.skuId) }"
                          >
                            {{ fixedMoney(item.priceCent) }}
                          </td>
                        </template>
                        <template v-else-if="row.kind === 'spec'">
                          <td
                            v-for="item in effectiveCompareItems"
                            :key="item.skuId"
                            :class="{ 'is-selected-col': isSelected(item.skuId) }"
                          >
                            {{ item.specKey || '标准规格' }}
                          </td>
                        </template>
                        <template v-else-if="row.kind === 'stock'">
                          <td
                            v-for="item in effectiveCompareItems"
                            :key="item.skuId"
                            :class="{ 'is-selected-col': isSelected(item.skuId) }"
                          >
                            {{ resolveStockText(item) }}
                          </td>
                        </template>
                        <template v-else-if="row.kind === 'store'">
                          <td
                            v-for="item in effectiveCompareItems"
                            :key="item.skuId"
                            :class="{ 'is-selected-col': isSelected(item.skuId) }"
                          >
                            {{ resolveStore(item) }}
                          </td>
                        </template>
                        <template v-else-if="row.kind === 'reason'">
                          <td
                            v-for="item in effectiveCompareItems"
                            :key="item.skuId"
                            class="is-reason"
                            :class="{ 'is-selected-col': isSelected(item.skuId) }"
                          >
                            {{ item.reason || '校内现货实时核验' }}
                          </td>
                        </template>
                        <template v-else>
                          <td
                            v-for="item in effectiveCompareItems"
                            :key="item.skuId"
                            :class="{ 'is-selected-col': isSelected(item.skuId) }"
                          >
                            {{ customCompareValue(item, row.key, row.label) }}
                          </td>
                        </template>
                      </tr>
                      <tr>
                        <th scope="row">选择</th>
                        <td
                          v-for="item in effectiveCompareItems"
                          :key="item.skuId"
                          :class="{ 'is-selected-col': isSelected(item.skuId) }"
                        >
                          <div class="canvas-compare-ops">
                            <button
                              v-if="canModifySelection && items.some((p) => p.skuId === item.skuId)"
                              type="button"
                              class="canvas-select-pill"
                              :class="{ 'is-selected': isSelected(item.skuId) }"
                              :aria-pressed="isSelected(item.skuId)"
                              @click="emit('toggle', item.skuId)"
                            >
                              {{ isSelected(item.skuId) ? '已选中' : '选中此款' }}
                            </button>
                            <button
                              v-if="
                                !preview &&
                                !previewStage &&
                                proposalStatus === 'PENDING' &&
                                items.some((p) => p.skuId === item.skuId)
                              "
                              type="button"
                              class="canvas-micro-btn"
                              :disabled="thinking || confirming || rejecting"
                              @click="emit('swap-item', item)"
                            >
                              {{ swappingSkuId === item.skuId ? '替换中…' : '换一款' }}
                            </button>
                            <button
                              type="button"
                              class="canvas-micro-btn"
                              @click="emit('inspect', item)"
                            >
                              详情
                            </button>
                          </div>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>

          <footer v-if="items.length && !previewStage" class="canvas-sticky-footer">
            <div
              v-if="budgetProgress.active"
              class="canvas-budget-strip"
              :class="{ 'is-over': budgetProgress.overBudget }"
            >
              <div class="canvas-budget-row">
                <span>
                  已选 <b>{{ fixedMoney(budgetProgress.selectedCent) }}</b> / 预算
                  {{ fixedMoney(budgetProgress.budgetCent) }}
                </span>
                <span class="canvas-budget-rem">
                  {{
                    budgetProgress.overBudget
                      ? `超支 ${fixedMoney(Math.abs(budgetProgress.remainingCent))}`
                      : `余 ${fixedMoney(budgetProgress.remainingCent)}`
                  }}
                </span>
              </div>
              <div class="canvas-budget-track" aria-hidden="true">
                <span
                  class="canvas-budget-fill"
                  :style="{ width: budgetProgress.ratio + '%' }"
                ></span>
              </div>
            </div>

            <div v-if="proposalFeedback" class="canvas-feedback-alert" role="alert">
              {{ proposalFeedback }}
            </div>

            <div class="canvas-footer-actions">
              <div class="canvas-footer-total">
                <span>已选 {{ selectedTotalQty }} 件</span>
                <strong>{{ fixedMoney(totalCent) }}</strong>
              </div>
              <div class="canvas-footer-btns">
                <button
                  v-if="!preview && proposalStatus === 'PENDING'"
                  type="button"
                  class="canvas-ghost-btn"
                  :disabled="thinking || confirming || rejecting"
                  @click="emit('reject')"
                >
                  {{ rejecting ? '处理中…' : '放弃' }}
                </button>
                <button
                  v-if="proposalStatus === 'CONFIRMED'"
                  type="button"
                  class="canvas-primary-btn"
                  @click="emit('cart')"
                >
                  去购物车结算 →
                </button>
                <button
                  v-else
                  type="button"
                  class="canvas-primary-btn"
                  :disabled="
                    preview ||
                    thinking ||
                    confirming ||
                    rejecting ||
                    !selectedIds.length ||
                    (!preview && proposalStatus !== 'PENDING')
                  "
                  @click="emit('confirm')"
                >
                  <Icon name="check" :size="15" />
                  <span>{{ confirming ? '加入中…' : '确认加购' }}</span>
                </button>
              </div>
            </div>
          </footer>
        </template>
      </aside>
    </div>
  </Transition>
</template>
