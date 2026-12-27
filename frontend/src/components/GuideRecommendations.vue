<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import ProductImage from './ProductImage.vue';
import {
  clampItemQuantity,
  computeBudgetProgress,
  formatExpiryHint,
  formatUnavailableReason,
  summarizeProposalStores,
} from '../services/guide-helpers';
import { money, shopName } from '../services/store.js';

function fixedMoney(cent?: number | null): string {
  const num = Number(cent || 0);
  if (!Number.isFinite(num)) return money(0);
  return `¥${(num / 100).toFixed(2)}`;
}

interface Recommendation {
  skuId: string;
  productId?: string | null;
  merchantId?: string;
  merchantName?: string;
  categoryCode?: string;
  categoryName?: string;
  badge?: string;
  stockText?: string;
  title: string;
  specKey: string;
  priceCent: number;
  quantity?: number;
  available?: number | null;
  imageUrl?: string;
  product?: { imageUrl?: string };
  detailAvailable?: boolean;
  detailUnavailableReason?: string | null;
  reason?: string;
}

const props = withDefaults(
  defineProps<{
    items: Recommendation[];
    selectedIds: string[];
    itemQuantities?: Record<string, number>;
    highlightedSkuId?: string;
    total: number;
    feedback: string;
    preview: boolean;
    thinking: boolean;
    confirming: boolean;
    rejecting?: boolean;
    proposalStatus?: string;
    previewStage?: boolean;
    budgetMaxCent?: number | null;
    expiresAt?: string | null;
    defaultView?: 'cards' | 'compare';
    sameStoreUnavailable?: boolean;
    hideBudgetBar?: boolean;
    hideCompareToggle?: boolean;
    allowCanvasExpand?: boolean;
    isMobile?: boolean;
  }>(),
  {
    itemQuantities: () => ({}),
    highlightedSkuId: '',
    rejecting: false,
    proposalStatus: 'PENDING',
    previewStage: false,
    budgetMaxCent: null,
    expiresAt: null,
    defaultView: 'cards',
    sameStoreUnavailable: false,
    hideBudgetBar: false,
    hideCompareToggle: false,
    allowCanvasExpand: false,
    isMobile: false,
  },
);

defineEmits<{
  toggle: [skuId: string];
  detail: [item: Recommendation];
  reject: [];
  confirm: [];
  cart: [];
  'swap-item': [item: Recommendation];
  'like-item': [item: Recommendation];
  prompt: [query: string];
  'open-canvas': [tab: 'proposal' | 'compare' | 'bag'];
}>();

const viewMode = ref<'cards' | 'compare'>(
  !props.hideCompareToggle && props.defaultView === 'compare' && props.items.length >= 2
    ? 'compare'
    : 'cards',
);

watch(
  () => [props.defaultView, props.items.length, props.hideCompareToggle] as const,
  ([preferred, count, hideToggle]) => {
    if (hideToggle || count < 2) {
      viewMode.value = 'cards';
    } else if (preferred === 'compare') {
      viewMode.value = 'compare';
    }
  },
);

const canModifySelection = computed(
  () =>
    !props.thinking &&
    !props.confirming &&
    !props.rejecting &&
    !props.previewStage &&
    (props.preview || props.proposalStatus === 'PENDING'),
);

const budgetProgress = computed(() => computeBudgetProgress(props.total, props.budgetMaxCent));

const activeStoreItems = computed(() => {
  const selected = props.items.filter((item) => props.selectedIds.includes(item.skuId));
  return selected.length ? selected : props.items;
});

const storeSummary = computed(() =>
  summarizeProposalStores(activeStoreItems.value, (id) => (id ? shopName(id) : '校内自提点')),
);

const expiryHint = computed(() =>
  props.preview || props.previewStage || props.proposalStatus === 'CONFIRMED'
    ? ''
    : formatExpiryHint(props.expiresAt),
);

function itemQty(item: Recommendation): number {
  const raw =
    props.itemQuantities && Object.prototype.hasOwnProperty.call(props.itemQuantities, item.skuId)
      ? props.itemQuantities[item.skuId]
      : item.quantity || 1;
  return clampItemQuantity(raw, item.available);
}

const selectedTotalQty = computed(() => {
  const selectedSet = new Set(props.selectedIds);
  const sum = props.items.reduce(
    (acc, item) => (selectedSet.has(item.skuId) ? acc + itemQty(item) : acc),
    0,
  );
  return sum;
});

function resolveStoreLabel(item: Recommendation): string {
  return item.merchantName || (item.merchantId ? shopName(item.merchantId) : '校内自提点');
}

function meaningfulReason(raw?: string): string {
  const text = String(raw || '').trim();
  if (!text || text.includes('数量、库存和预算已校验')) return '';
  return text;
}

function lineSubtotalCent(item: Recommendation): number {
  return Number(item.priceCent || 0) * itemQty(item);
}

function stockBadgeText(item: Recommendation): string {
  if (item.stockText && item.stockText.trim()) return item.stockText.trim();
  if (typeof item.available !== 'number' || !Number.isFinite(item.available)) return '';
  if (item.available <= 0) return '暂时缺货';
  if (item.available <= 5) return `仅剩 ${item.available} 件`;
  return `现货 ${item.available} 件`;
}
</script>

<template>
  <section
    class="recommendation-panel"
    :class="{ 'is-preview-stage': previewStage }"
    aria-label="推荐商品组合"
  >
    <div class="recommendation-header">
      <div class="rec-header-copy">
        <div class="rec-title-line">
          <h2>
            {{ previewStage ? '校内现货候选' : '实时核验方案' }}
            <em>{{ items.length }}</em>
          </h2>
          <span
            v-if="
              !previewStage &&
              items.length >= 2 &&
              !storeSummary.multiStore &&
              storeSummary.dominantStoreName
            "
            class="rec-same-store-ok"
          >
            <Icon name="check" :size="11" />
            同店自提 · {{ storeSummary.dominantStoreName }}
          </span>
          <span v-else-if="expiryHint" class="rec-header-sub">
            <Icon name="shield" :size="11" />
            {{ expiryHint }}
          </span>
          <span v-else-if="previewStage" class="rec-header-sub">
            <Icon name="shield" :size="11" />
            实时核验中
          </span>
        </div>
      </div>

      <div class="rec-header-actions">
        <div
          v-if="items.length >= 2 && !hideCompareToggle"
          class="rec-view-toggle"
          role="tablist"
          aria-label="方案视图切换"
        >
          <button
            type="button"
            role="tab"
            :aria-selected="viewMode === 'cards'"
            class="rec-view-btn"
            :class="{ 'is-active': viewMode === 'cards' }"
            @click="viewMode = 'cards'"
          >
            卡片
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="viewMode === 'compare'"
            class="rec-view-btn"
            :class="{ 'is-active': viewMode === 'compare' }"
            @click="viewMode = 'compare'"
          >
            对比
          </button>
        </div>

        <button
          v-if="!previewStage && allowCanvasExpand"
          type="button"
          class="genui-canvas-expand-btn"
          @click="$emit('open-canvas', viewMode === 'compare' ? 'compare' : 'proposal')"
        >
          {{
            isMobile
              ? viewMode === 'compare'
                ? '在面板展开对比 ↗'
                : '展开画布 ↗'
              : '在右侧画布展开 ↗'
          }}
        </button>
      </div>
    </div>

    <!-- 跨门店自提轻量提醒（紧凑单行，不拉高单回合高度） -->
    <div v-if="storeSummary.multiStore && !previewStage" class="rec-store-banner">
      <div class="rec-store-copy">
        <Icon name="store" :size="13" />
        <span>
          跨 <strong>{{ storeSummary.storeCount }} 店</strong>自提（{{
            storeSummary.storeNames.slice(0, 2).join('、')
          }}<template v-if="storeSummary.storeNames.length > 2">等</template>）
        </span>
      </div>
      <span v-if="sameStoreUnavailable" class="rec-store-note"> 暂无单店同时售卖全部品类 </span>
      <button
        v-else-if="!preview && proposalStatus === 'PENDING'"
        type="button"
        class="rec-store-action"
        :disabled="thinking || confirming || rejecting"
        @click="$emit('prompt', '请帮我把推荐方案换成同一家校内自提点的现货，方便一次取完')"
      >
        换成同店自提
      </button>
    </div>

    <!-- 横向 Scroll-Snap 卡片流（桌面 <=4 张时 auto-fit 网格铺满 / 移动 256px 右缘露出下张卡片） -->
    <div
      v-if="viewMode === 'cards'"
      class="rec-cards"
      :class="{
        'is-grid-fit': items.length > 1 && items.length <= 4,
        'is-single-item': items.length === 1,
      }"
    >
      <article
        v-for="item in items"
        :key="item.skuId"
        class="rec-item"
        :class="{
          'is-single-item': items.length === 1,
          'is-checked': selectedIds.includes(item.skuId),
          'is-highlighted': highlightedSkuId === item.skuId,
        }"
      >
        <div class="rec-card-media-wrap">
          <button
            type="button"
            class="rec-photo"
            :aria-label="'切换勾选' + item.title"
            :aria-pressed="selectedIds.includes(item.skuId)"
            :disabled="!canModifySelection"
            @click="$emit('toggle', item.skuId)"
          >
            <ProductImage
              :src="item.imageUrl || item.product?.imageUrl"
              :alt="item.title"
              :category-code="item.categoryCode"
              :title="item.title"
              editorial
            />
          </button>

          <button
            type="button"
            class="rec-check"
            :class="{ checked: selectedIds.includes(item.skuId) }"
            :aria-label="'选择' + item.title"
            :aria-pressed="selectedIds.includes(item.skuId)"
            :disabled="!canModifySelection"
            @click="$emit('toggle', item.skuId)"
          >
            <Icon name="check" :size="12" />
          </button>

          <span v-if="item.badge && items.length > 1" class="rec-tradeoff-badge">{{
            item.badge
          }}</span>
          <span v-if="itemQty(item) > 1" class="rec-qty-pill">×{{ itemQty(item) }}</span>
        </div>

        <div class="rec-card-content">
          <div class="rec-meta-row">
            <span class="rec-item-tag">{{ resolveStoreLabel(item) }}</span>
            <span
              v-if="item.badge && items.length === 1"
              class="rec-tradeoff-inline is-single-badge"
            >
              {{ item.badge }}
            </span>
            <span
              v-if="stockBadgeText(item)"
              class="rec-stock-pill"
              :class="{ 'is-low': typeof item.available === 'number' && item.available <= 5 }"
            >
              {{ stockBadgeText(item) }}
            </span>
          </div>

          <strong class="rec-item-title">{{ item.title }}</strong>

          <small class="rec-spec-line">
            {{ item.specKey }}
            <template v-if="itemQty(item) > 1">
              · 小计 {{ fixedMoney(lineSubtotalCent(item)) }}
            </template>
          </small>

          <p v-if="meaningfulReason(item.reason)" class="rec-item-reason">
            {{ meaningfulReason(item.reason) }}
          </p>

          <div class="rec-price-row">
            <div class="rec-price">
              <span>{{ fixedMoney(item.priceCent) }}</span>
            </div>
            <div class="rec-card-links">
              <button
                v-if="!preview && !previewStage && proposalStatus === 'PENDING'"
                type="button"
                class="rec-micro-op"
                title="类似款"
                :aria-label="'推荐类似 ' + item.title"
                :disabled="thinking || confirming || rejecting"
                @click="$emit('like-item', item)"
              >
                <Icon name="thumbsUp" :size="12" />
                <span>类似</span>
              </button>
              <button
                v-if="!preview && !previewStage && proposalStatus === 'PENDING'"
                type="button"
                class="rec-micro-op rec-swap-link"
                title="换掉这款"
                :aria-label="'换掉 ' + item.title"
                :disabled="thinking || confirming || rejecting"
                @click="$emit('swap-item', item)"
              >
                <Icon name="thumbsDown" :size="12" />
                <span>换掉</span>
              </button>
              <button class="rec-detail-link" type="button" @click="$emit('detail', item)">
                {{
                  item.detailAvailable === false && !item.productId
                    ? formatUnavailableReason(item.detailUnavailableReason)
                    : '详情 ›'
                }}
              </button>
            </div>
          </div>
        </div>
      </article>
    </div>

    <!-- PK 参数对比矩阵视图 -->
    <div v-else class="rec-pk-table-shell">
      <div class="rec-pk-table-wrap">
        <table class="rec-pk-table" aria-label="推荐商品参数对比">
          <thead>
            <tr>
              <th>选</th>
              <th>商品与规格</th>
              <th>价格</th>
              <th>自提门店</th>
              <th>余量</th>
              <th>推荐要点</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="item in items"
              :key="item.skuId"
              class="rec-item is-pk-row"
              :class="{ 'is-checked': selectedIds.includes(item.skuId) }"
            >
              <td>
                <button
                  type="button"
                  class="rec-check is-inline"
                  :class="{ checked: selectedIds.includes(item.skuId) }"
                  :aria-label="'选择' + item.title"
                  :aria-pressed="selectedIds.includes(item.skuId)"
                  :disabled="!canModifySelection"
                  @click="$emit('toggle', item.skuId)"
                >
                  <Icon name="check" :size="12" />
                </button>
              </td>
              <td>
                <div class="rec-pk-title">
                  {{ item.title }}
                  <span v-if="item.badge" class="rec-tradeoff-inline">{{ item.badge }}</span>
                </div>
                <small class="rec-pk-spec">
                  {{ item.specKey
                  }}<template v-if="itemQty(item) > 1"> × {{ itemQty(item) }}</template>
                </small>
              </td>
              <td>
                <strong class="rec-pk-price">{{ fixedMoney(item.priceCent) }}</strong>
                <small v-if="itemQty(item) > 1" class="rec-pk-sub">
                  小计 {{ fixedMoney(lineSubtotalCent(item)) }}
                </small>
              </td>
              <td>
                <span class="rec-item-tag">{{ resolveStoreLabel(item) }}</span>
              </td>
              <td>
                <span
                  v-if="stockBadgeText(item)"
                  class="rec-stock-pill"
                  :class="{ 'is-low': typeof item.available === 'number' && item.available <= 5 }"
                >
                  {{ stockBadgeText(item) }}
                </span>
                <span v-else class="rec-pk-muted">现货可售</span>
              </td>
              <td>
                <span class="rec-pk-reason">
                  {{ meaningfulReason(item.reason) || '校内现货实时核验' }}
                </span>
              </td>
              <td>
                <div class="rec-pk-ops">
                  <button class="rec-detail-link" type="button" @click="$emit('detail', item)">
                    详情
                  </button>
                  <button
                    v-if="!preview && !previewStage && proposalStatus === 'PENDING'"
                    type="button"
                    class="rec-swap-link"
                    :disabled="thinking || confirming || rejecting"
                    @click="$emit('swap-item', item)"
                  >
                    换掉
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="feedback" class="proposal-feedback" role="alert">{{ feedback }}</div>

    <!-- 统一 52px 紧凑动作栏：预算微进度 + 已选合计 + 超预算提示 + 放弃 + 确认加购 -->
    <div v-if="!previewStage" class="proposal-footer">
      <div class="proposal-footer-left">
        <div class="proposal-total">
          <strong :class="{ 'is-over-budget': budgetProgress.overBudget }">
            {{ fixedMoney(total) }}
          </strong>
          <span>已选 {{ selectedTotalQty }} 件</span>
          <span v-if="budgetProgress.overBudget" class="proposal-over-budget-pill">
            超预算 {{ fixedMoney(Math.abs(budgetProgress.remainingCent)) }}
          </span>
        </div>
        <div
          v-if="budgetProgress.active && !hideBudgetBar"
          class="proposal-inline-budget"
          :class="{ 'is-over': budgetProgress.overBudget }"
          aria-label="实时预算核验"
        >
          <div class="proposal-budget-track" aria-hidden="true">
            <span
              class="proposal-budget-fill"
              :style="{ width: budgetProgress.ratio + '%' }"
            ></span>
          </div>
          <small>
            <template v-if="budgetProgress.overBudget">
              预算 {{ fixedMoney(budgetProgress.budgetCent) }} · 已超
              {{ fixedMoney(Math.abs(budgetProgress.remainingCent)) }}
            </template>
            <template v-else>
              预算 {{ fixedMoney(budgetProgress.budgetCent) }} · 余
              {{ fixedMoney(budgetProgress.remainingCent) }}
            </template>
          </small>
        </div>
      </div>

      <div class="proposal-actions">
        <button
          v-if="!preview && proposalStatus === 'PENDING'"
          type="button"
          class="ghost-decline"
          :disabled="thinking || confirming || rejecting"
          @click="$emit('reject')"
        >
          {{ rejecting ? '处理中…' : '放弃' }}
        </button>
        <template v-if="proposalStatus === 'CONFIRMED'">
          <button type="button" class="ghost-confirmed" disabled>已确认</button>
          <button type="button" class="confirm-button" @click="$emit('cart')">
            去购物车结算 →
          </button>
        </template>
        <button
          v-else
          type="button"
          class="confirm-button"
          :disabled="
            preview ||
            thinking ||
            confirming ||
            rejecting ||
            !selectedIds.length ||
            (!preview && proposalStatus !== 'PENDING')
          "
          @click="$emit('confirm')"
        >
          <Icon name="check" :size="14" />{{ confirming ? '加入中…' : '确认加购' }}
        </button>
      </div>
    </div>
  </section>
</template>
