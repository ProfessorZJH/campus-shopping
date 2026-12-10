<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import ProductImage from './ProductImage.vue';
import {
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
  }>(),
  {
    rejecting: false,
    proposalStatus: 'PENDING',
    previewStage: false,
    budgetMaxCent: null,
    expiresAt: null,
    defaultView: 'cards',
    sameStoreUnavailable: false,
  },
);

defineEmits<{
  toggle: [skuId: string];
  detail: [item: Recommendation];
  reject: [];
  confirm: [];
  cart: [];
  'swap-item': [item: Recommendation];
  prompt: [query: string];
}>();

const viewMode = ref<'cards' | 'compare'>(
  props.defaultView === 'compare' && props.items.length >= 2 ? 'compare' : 'cards',
);

watch(
  () => [props.defaultView, props.items.length] as const,
  ([preferred, count]) => {
    if (count < 2) {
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

function resolveStoreLabel(item: Recommendation): string {
  return item.merchantName || (item.merchantId ? shopName(item.merchantId) : '校内自提点');
}

function meaningfulReason(raw?: string): string {
  const text = String(raw || '').trim();
  if (!text || text.includes('数量、库存和预算已校验')) return '';
  return text;
}

function lineSubtotalCent(item: Recommendation): number {
  return Number(item.priceCent || 0) * Number(item.quantity || 1);
}

function stockBadgeText(item: Recommendation): string {
  if (typeof item.available !== 'number' || !Number.isFinite(item.available)) return '';
  if (item.available <= 0) return '暂时缺货';
  if (item.available <= 5) return `仅余 ${item.available} 件`;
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
            {{ previewStage ? '现货候选抢先看' : '推荐搭配' }}
            <em>{{ items.length }}</em>
          </h2>
          <span class="rec-header-sub">
            <Icon name="shield" :size="12" />
            {{ previewStage ? '实时核验中' : '实时价库复验' }}
          </span>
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
            同店一次取 · {{ storeSummary.dominantStoreName }}
          </span>
        </div>
        <small class="rec-header-caption">
          <template v-if="previewStage">价格与库存已初步核验，回答生成后即可勾选加购</template>
          <template v-else-if="expiryHint">{{ expiryHint }}</template>
          <template v-else>勾选心仪单品，一键加入购物车</template>
        </small>
      </div>
      <div
        v-if="items.length >= 2"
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
          PK 对比
        </button>
      </div>
    </div>

    <!-- 实时预算进度条 -->
    <div
      v-if="budgetProgress.active"
      class="rec-budget-bar"
      :class="{ 'is-over': budgetProgress.overBudget }"
      aria-label="预算核验进度"
    >
      <div class="rec-budget-head">
        <span>
          已选 <strong>{{ fixedMoney(budgetProgress.selectedCent) }}</strong> / 预算
          {{ fixedMoney(budgetProgress.budgetCent) }}
        </span>
        <span class="rec-budget-status">
          <template v-if="budgetProgress.overBudget">
            超出预算 {{ fixedMoney(Math.abs(budgetProgress.remainingCent)) }}
          </template>
          <template v-else> 剩余 {{ fixedMoney(budgetProgress.remainingCent) }} </template>
        </span>
      </div>
      <div class="rec-budget-track" aria-hidden="true">
        <span class="rec-budget-fill" :style="{ width: budgetProgress.ratio + '%' }"></span>
      </div>
    </div>

    <!-- 跨门店自提提醒 + 一键换同店 -->
    <div v-if="storeSummary.multiStore && !previewStage" class="rec-store-banner">
      <div class="rec-store-copy">
        <Icon name="store" :size="14" />
        <span>
          当前已选商品涉及 <strong>{{ storeSummary.storeCount }} 个自提点</strong>（{{
            storeSummary.storeNames.slice(0, 2).join('、')
          }}<template v-if="storeSummary.storeNames.length > 2">等</template>）
        </span>
      </div>
      <span v-if="sameStoreUnavailable" class="rec-store-note">
        暂无单店同时售卖全部品类，需分别自提
      </span>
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

    <!-- 卡片视图 -->
    <div
      v-if="viewMode === 'cards'"
      class="rec-cards"
      :class="{
        'is-two-col': items.length === 2,
        'is-single-col': items.length === 1,
      }"
    >
      <article
        v-for="item in items"
        :key="item.skuId"
        class="rec-item"
        :class="{ 'is-checked': selectedIds.includes(item.skuId) }"
      >
        <button
          type="button"
          class="rec-check"
          :class="{ checked: selectedIds.includes(item.skuId) }"
          :aria-label="'选择' + item.title"
          :aria-pressed="selectedIds.includes(item.skuId)"
          :disabled="!canModifySelection"
          @click="$emit('toggle', item.skuId)"
        >
          <Icon name="check" :size="13" />
        </button>
        <button
          type="button"
          class="rec-photo"
          :aria-label="'切换勾选' + item.title"
          :aria-pressed="selectedIds.includes(item.skuId)"
          :disabled="!canModifySelection"
          @click="$emit('toggle', item.skuId)"
        >
          <ProductImage :src="item.imageUrl || item.product?.imageUrl" :alt="item.title" />
        </button>
        <div class="rec-card-content">
          <div class="rec-meta-row">
            <span class="rec-item-tag">{{ resolveStoreLabel(item) }}</span>
            <span
              v-if="stockBadgeText(item)"
              class="rec-stock-pill"
              :class="{ 'is-low': typeof item.available === 'number' && item.available <= 5 }"
            >
              {{ stockBadgeText(item) }}
            </span>
          </div>
          <strong>{{ item.title }}</strong>
          <small class="rec-spec-line">
            {{ item.specKey }}
            <template v-if="(item.quantity || 1) > 1">
              × {{ item.quantity }} · 小计 {{ fixedMoney(lineSubtotalCent(item)) }}
            </template>
          </small>
          <div v-if="meaningfulReason(item.reason)" class="rec-item-reason">
            {{ meaningfulReason(item.reason) }}
          </div>
          <div class="rec-price-row">
            <div class="rec-price">
              <span>{{ fixedMoney(item.priceCent) }}</span>
            </div>
            <div class="rec-card-links">
              <button
                v-if="!preview && !previewStage && proposalStatus === 'PENDING'"
                type="button"
                class="rec-swap-link"
                :disabled="thinking || confirming || rejecting"
                @click="$emit('swap-item', item)"
              >
                换一款
              </button>
              <button
                class="rec-detail-link"
                type="button"
                :disabled="!item.detailAvailable || !item.productId"
                @click="$emit('detail', item)"
              >
                {{
                  item.detailAvailable
                    ? '详情'
                    : formatUnavailableReason(item.detailUnavailableReason)
                }}
              </button>
            </div>
          </div>
        </div>
      </article>
    </div>

    <!-- PK 参数对比矩阵视图 -->
    <div v-else class="rec-pk-table-wrap">
      <table class="rec-pk-table" aria-label="推荐商品参数对比">
        <thead>
          <tr>
            <th>选</th>
            <th>商品与规格</th>
            <th>价格 / 小计</th>
            <th>自提门店</th>
            <th>实库余量</th>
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
              <div class="rec-pk-title">{{ item.title }}</div>
              <small class="rec-pk-spec">
                {{ item.specKey
                }}<template v-if="(item.quantity || 1) > 1"> × {{ item.quantity }}</template>
              </small>
            </td>
            <td>
              <strong class="rec-pk-price">{{ fixedMoney(item.priceCent) }}</strong>
              <small v-if="(item.quantity || 1) > 1" class="rec-pk-sub">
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
              <span v-else class="rec-pk-muted">实时可售</span>
            </td>
            <td>
              <span class="rec-pk-reason">
                {{ meaningfulReason(item.reason) || '校内现货实时核验' }}
              </span>
            </td>
            <td>
              <div class="rec-pk-ops">
                <button
                  class="rec-detail-link"
                  type="button"
                  :disabled="!item.detailAvailable || !item.productId"
                  @click="$emit('detail', item)"
                >
                  {{ item.detailAvailable ? '详情' : '不可售' }}
                </button>
                <button
                  v-if="!preview && !previewStage && proposalStatus === 'PENDING'"
                  type="button"
                  class="rec-swap-link"
                  :disabled="thinking || confirming || rejecting"
                  @click="$emit('swap-item', item)"
                >
                  换一款
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="feedback" class="proposal-feedback" role="alert">{{ feedback }}</div>
    <div v-if="!previewStage" class="proposal-footer">
      <div class="proposal-total">
        <span>已选 {{ selectedIds.length }} 件</span><strong>{{ fixedMoney(total) }}</strong>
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
          <Icon name="check" :size="15" />{{ confirming ? '加入中…' : '确认加购' }}
        </button>
      </div>
    </div>
  </section>
</template>
