<script lang="ts">
import type { OrderDetailView, PickupTokenView } from './OrderTimelineDrawer.vue';
import type { OfflinePickupSnapshot } from '../services/offline-pickup-cache';

export interface OrderLineItemSnapshot {
  skuId?: string;
  title?: string;
  specKey?: string;
  unitPriceCent?: number;
  quantity?: number;
  imageUrl?: string | null;
}

export interface OrderCardView extends OrderDetailView {
  reviewed?: boolean;
  items?: OrderLineItemSnapshot[];
}

export interface PaymentChannelOption {
  code: string;
  name: string;
  badge: string;
}

export interface OrderActionVisibility {
  showCashier: boolean;
  showPostPayActions: boolean;
  canRequestRefund: boolean;
  canAppeal: boolean;
  canWriteReview: boolean;
  showReviewedPill: boolean;
  controlsDisabled: boolean;
}

export const PAYMENT_CHANNELS: readonly PaymentChannelOption[] = [
  { code: 'WECHAT_PAY', name: '微信支付', badge: '常用' },
  { code: 'ALIPAY', name: '支付宝', badge: '' },
  { code: 'CAMPUS_CARD', name: '校园一卡通', badge: '' },
];

export const REFUND_QUICK_REASONS: readonly string[] = [
  '临时有课无法取货',
  '拍错规格重拍',
  '商品与需求不符',
];

export const REVIEW_TAGS: readonly string[] = [
  '出餐快',
  '分量足',
  '包装好',
  '性价比高',
  '还会回购',
];

export function formatOrderCountdown(isoTime?: string | null, nowMs = Date.now()): string {
  if (!isoTime) return '';
  const target = Date.parse(isoTime);
  if (!Number.isFinite(target)) return '';
  const remainSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (remainSec <= 0) return '00:00';
  const mins = Math.floor(remainSec / 60);
  const secs = remainSec % 60;
  return String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
}

export function shortOrderId(raw?: string | null): string {
  if (!raw) return '';
  return raw.length > 12 ? raw.slice(0, 8).toUpperCase() : raw;
}

export function resolveOrderStatusTone(
  status?: string | null,
  afterSaleStatus?: string | null,
): 'ok' | 'muted' | 'warn' {
  if (
    afterSaleStatus === 'REQUESTED' ||
    afterSaleStatus === 'DISPUTED' ||
    afterSaleStatus === 'REJECTED'
  ) {
    return 'warn';
  }
  if (afterSaleStatus === 'APPROVED' || afterSaleStatus === 'REFUNDED') {
    return 'muted';
  }
  if (status === 'PAID' || status === 'COMPLETED') return 'ok';
  if (status === 'CANCELED' || status === 'REFUNDED') return 'muted';
  return 'warn';
}

export function resolveOrderCardStatusText(
  order: Pick<OrderCardView, 'status' | 'pickup' | 'afterSale'> | null | undefined,
  fallbackLabel: (status: string) => string,
): string {
  if (!order) return '—';
  const asStatus = order.afterSale?.status;
  if (asStatus === 'REQUESTED') return '退款处理中';
  if (asStatus === 'DISPUTED') return '争议裁决中';
  if (asStatus === 'APPROVED' || asStatus === 'REFUNDED') return '已退款';
  if (asStatus === 'REJECTED') return '退款已驳回（可申诉）';
  if (order.status === 'PAID' && order.pickup?.status === 'READY') return '待自提';
  if (order.status === 'PAID' && order.pickup?.status === 'PREPARING') return '备餐中';
  return fallbackLabel(order.status);
}

export function resolveOrderCardActionText(
  order: Pick<OrderCardView, 'status' | 'pickup' | 'reviewed' | 'afterSale'> | null | undefined,
): string {
  if (!order) return '查看详情';
  const asStatus = order.afterSale?.status;
  if (asStatus && ['REQUESTED', 'DISPUTED', 'APPROVED', 'REFUNDED'].includes(asStatus)) {
    return '查看详情';
  }
  if (order.status === 'PENDING_PAYMENT') return '去付款';
  if (order.status === 'PAID' && order.pickup?.status === 'READY') return '看取件码';
  if (order.status === 'PAID') return '看进度';
  if (order.status === 'COMPLETED' && !order.reviewed) return '写评价';
  return '查看详情';
}

export function isOrderCtaUrgent(
  order: Pick<OrderCardView, 'status' | 'pickup' | 'afterSale'> | null | undefined,
): boolean {
  if (!order) return false;
  const asStatus = order.afterSale?.status;
  if (asStatus && ['REQUESTED', 'DISPUTED', 'APPROVED', 'REFUNDED'].includes(asStatus)) {
    return false;
  }
  return (
    order.status === 'PENDING_PAYMENT' ||
    (order.status === 'PAID' && order.pickup?.status === 'READY')
  );
}

/**
 * 历史订单商品图是不可变交易快照：仅读取订单行自身的 imageUrl，
 * 严禁回查当前商品目录或商户后续修改后的主图；空白时交由 ProductImage 渲染统一占位图。
 */
export function resolveOrderSnapshotImage(
  item?: Pick<OrderLineItemSnapshot, 'imageUrl'> | null,
): string {
  return typeof item?.imageUrl === 'string' ? item.imageUrl.trim() : '';
}

export function computeOrderActionVisibility(
  detail: Pick<OrderCardView, 'status' | 'afterSale' | 'reviewed'> | null | undefined,
  flags: {
    preview?: boolean;
    busy?: boolean;
    loading?: boolean;
    hasError?: boolean;
  } = {},
): OrderActionVisibility {
  const preview = Boolean(flags.preview);
  const controlsDisabled = Boolean(preview || flags.busy || flags.loading || flags.hasError);
  if (!detail || preview) {
    return {
      showCashier: false,
      showPostPayActions: false,
      canRequestRefund: false,
      canAppeal: false,
      canWriteReview: false,
      showReviewedPill: false,
      controlsDisabled,
    };
  }
  const isPaid = detail.status === 'PAID';
  const isCompleted = detail.status === 'COMPLETED';
  return {
    showCashier: detail.status === 'PENDING_PAYMENT',
    showPostPayActions: isPaid || isCompleted,
    canRequestRefund: isPaid && !detail.afterSale,
    canAppeal: isPaid && detail.afterSale?.status === 'REJECTED',
    canWriteReview: isCompleted && !detail.reviewed,
    showReviewedPill: isCompleted && Boolean(detail.reviewed),
    controlsDisabled,
  };
}

export function toggleOrderReviewTag(tags: readonly string[], tag: string): string[] {
  return tags.includes(tag) ? tags.filter((item) => item !== tag) : [...tags, tag];
}

export function stepOrderReviewRating(current: number, key: string): number | null {
  const safe = Math.min(5, Math.max(1, Math.round(Number(current) || 5)));
  if (key === 'ArrowLeft' || key === 'ArrowDown') return Math.max(1, safe - 1);
  if (key === 'ArrowRight' || key === 'ArrowUp') return Math.min(5, safe + 1);
  if (key === 'Home') return 1;
  if (key === 'End') return 5;
  return null;
}

export function validateOrderRefundReason(raw: string): {
  valid: boolean;
  reason: string;
  error: string;
} {
  const reason = String(raw || '').trim();
  if (!reason) {
    return { valid: false, reason: '', error: '请输入退款原因' };
  }
  if (reason.length > 500) {
    return { valid: false, reason: reason.slice(0, 500), error: '退款原因不能超过500字符' };
  }
  return { valid: true, reason, error: '' };
}

export function validateOrderReviewDraft(
  rawContent: string,
  rawRating: number,
  tags: readonly string[],
): {
  valid: boolean;
  payload: { rating: number; tags: string; content: string };
  error: string;
} {
  const content = String(rawContent || '').trim();
  const rating = Math.min(5, Math.max(1, Math.round(Number(rawRating) || 5)));
  const joinedTags = tags.filter(Boolean).join(',');
  if (!content) {
    return {
      valid: false,
      payload: { rating, tags: joinedTags, content: '' },
      error: '请填写评价内容',
    };
  }
  if (content.length > 500) {
    return {
      valid: false,
      payload: { rating, tags: joinedTags, content: content.slice(0, 500) },
      error: '评价内容不能超过500字符',
    };
  }
  return {
    valid: true,
    payload: { rating, tags: joinedTags, content },
    error: '',
  };
}
</script>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import OrderTimelineDrawer from './OrderTimelineDrawer.vue';
import ProductImage from './ProductImage.vue';
import { dateTime, orderStatusLabel } from '../services/page-utils.js';
import { money, notify, store } from '../services/store.js';

const props = withDefaults(
  defineProps<{
    mode?: 'summary' | 'detail';
    order?: OrderCardView | null;
    merchantTitle?: string;
    detail?: OrderCardView | null;
    token?: PickupTokenView | null;
    tokenCountdown?: string;
    deadlineCountdown?: string;
    offlineTokenFallback?: OfflinePickupSnapshot | null;
    resetSeq?: number;
    busy?: boolean;
    loading?: boolean;
    hasError?: boolean;
    preview?: boolean;
  }>(),
  {
    mode: 'detail',
    order: null,
    merchantTitle: '校内门店',
    detail: null,
    token: null,
    tokenCountdown: '',
    deadlineCountdown: '',
    offlineTokenFallback: null,
    resetSeq: 0,
    busy: false,
    loading: false,
    hasError: false,
    preview: false,
  },
);

const emit = defineEmits<{
  open: [orderId: string];
  reorder: [order: OrderCardView];
  'request-token': [];
  pay: [channel: string];
  cancel: [];
  appeal: [];
  'submit-refund': [reason: string];
  'submit-review': [payload: { rating: number; tags: string; content: string }];
}>();

const selectedChannel = ref('WECHAT_PAY');
const refundOpen = ref(false);
const reason = ref('');
const reviewOpen = ref(false);
const reviewRating = ref(5);
const reviewTags = ref<string[]>([]);
const reviewContent = ref('');
const starButtons = ref<HTMLButtonElement[]>([]);

function clearActionDrafts() {
  refundOpen.value = false;
  reason.value = '';
  reviewOpen.value = false;
  reviewRating.value = 5;
  reviewTags.value = [];
  reviewContent.value = '';
}

watch(
  [() => props.detail?.orderId, () => store.identityVersion],
  ([nextId, nextVer], [prevId, prevVer]) => {
    if (nextId !== prevId || nextVer !== prevVer) {
      selectedChannel.value = 'WECHAT_PAY';
      clearActionDrafts();
    }
  },
);

watch(
  () => props.resetSeq,
  () => {
    clearActionDrafts();
  },
);

const visibility = computed(() =>
  computeOrderActionVisibility(props.detail, {
    preview: props.preview,
    busy: props.busy,
    loading: props.loading,
    hasError: props.hasError,
  }),
);

const hasRitualBadges = computed(() => {
  const o = props.order;
  if (!o) return false;
  return Boolean(
    o.pickup?.pickupCode || (o.pickupSlot && o.pickupSlot !== 'IMMEDIATE') || o.buyerRemark,
  );
});

function handleRefundSubmit() {
  const check = validateOrderRefundReason(reason.value);
  if (!check.valid) {
    notify(check.error);
    return;
  }
  emit('submit-refund', check.reason);
}

function handleReviewSubmit() {
  const check = validateOrderReviewDraft(reviewContent.value, reviewRating.value, reviewTags.value);
  if (!check.valid) {
    notify(check.error);
    return;
  }
  emit('submit-review', check.payload);
}

function onRatingKeydown(event: KeyboardEvent) {
  const next = stepOrderReviewRating(reviewRating.value, event.key);
  if (next !== null) {
    event.preventDefault();
    reviewRating.value = next;
    starButtons.value[next - 1]?.focus();
  }
}

function onEscapeRefund() {
  if (!props.busy) refundOpen.value = false;
}

function onEscapeReview() {
  if (!props.busy) reviewOpen.value = false;
}
</script>

<template>
  <button
    v-if="mode === 'summary' && order"
    type="button"
    class="consumer-order-card"
    @click="emit('open', order.orderId)"
  >
    <div class="order-card-head">
      <span class="order-store-title">
        <Icon name="store" :size="15" />{{ merchantTitle }}
        <Icon name="chevronRight" :size="13" />
      </span>
      <b :class="resolveOrderStatusTone(order.status, order.afterSale?.status)">
        {{ resolveOrderCardStatusText(order, orderStatusLabel) }}
      </b>
    </div>

    <div v-if="hasRitualBadges" class="order-ritual-badges">
      <span
        v-if="
          order.pickup?.pickupCode &&
          ['READY', 'CONSUMED'].includes(order.pickup?.status || '') &&
          !['REQUESTED', 'DISPUTED', 'APPROVED', 'REFUNDED'].includes(order.afterSale?.status || '')
        "
        class="pickup-queue-badge"
      >
        取件码 {{ order.pickup.pickupCode }}
      </span>
      <span
        v-else-if="
          order.pickup?.pickupCode &&
          ['REQUESTED', 'DISPUTED'].includes(order.afterSale?.status || '')
        "
        class="pickup-queue-badge is-paused"
      >
        取件码已暂停
      </span>
      <span
        v-else-if="
          order.pickup?.pickupCode &&
          !['APPROVED', 'REFUNDED'].includes(order.afterSale?.status || '')
        "
        class="slot-chip"
      >
        备货中 · 排队号 {{ order.pickup.pickupCode }}
      </span>
      <span v-if="order.pickupSlot && order.pickupSlot !== 'IMMEDIATE'" class="slot-chip">
        {{ order.pickupSlot }}
      </span>
      <span v-if="order.buyerRemark" class="remark-chip">{{ order.buyerRemark }}</span>
    </div>

    <div class="order-goods">
      <div class="order-item-placeholder">
        <ProductImage
          :src="resolveOrderSnapshotImage(order.items?.[0])"
          :alt="order.items?.[0]?.title || '商品'"
        />
      </div>
      <div>
        <strong>
          {{ order.items?.[0]?.title || '校园订单'
          }}<template v-if="(order.items?.length || 0) > 1">
            等{{ order.items?.length }}件</template
          >
        </strong>
        <small>共 {{ order.items?.length || 0 }} 种 · {{ dateTime(order.createdAt) }}</small>
      </div>
      <div class="order-price-col">
        <b>{{ money(order.totalCent) }}</b>
      </div>
    </div>

    <div class="order-card-foot">
      <span class="order-short-no">#{{ shortOrderId(order.orderId) }}</span>
      <div class="order-card-foot-actions">
        <span
          v-if="!preview && order.items?.length && order.status !== 'PENDING_PAYMENT'"
          role="button"
          tabindex="0"
          class="order-reorder-pill"
          :aria-disabled="busy"
          @click.stop="if (!busy) emit('reorder', order);"
          @keydown.enter.stop.prevent="if (!busy) emit('reorder', order);"
          @keydown.space.stop.prevent="if (!busy) emit('reorder', order);"
        >
          再来一单
        </span>
        <span class="order-cta-pill" :class="{ urgent: isOrderCtaUrgent(order) }">
          {{ resolveOrderCardActionText(order) }}
        </span>
      </div>
    </div>
  </button>

  <OrderTimelineDrawer
    v-else-if="mode === 'detail' && detail"
    mode="detail"
    :detail="detail"
    :token="token"
    :token-countdown="tokenCountdown"
    :offline-token-fallback="offlineTokenFallback"
    :busy="busy"
    :loading="loading"
    :has-error="hasError"
    :preview="preview"
    @request-token="emit('request-token')"
  >
    <template #cashier>
      <section v-if="visibility.showCashier" class="cashier-card" aria-label="选择付款方式">
        <div class="cashier-head">
          <h2>选择付款方式</h2>
          <div v-if="deadlineCountdown" class="cashier-timer">
            <Icon name="clock" :size="14" /><span>剩余 {{ deadlineCountdown }}</span>
          </div>
        </div>
        <div class="cashier-channels">
          <button
            v-for="ch in PAYMENT_CHANNELS"
            :key="ch.code"
            type="button"
            class="cashier-channel"
            :class="{ active: selectedChannel === ch.code }"
            :aria-pressed="selectedChannel === ch.code"
            :disabled="visibility.controlsDisabled"
            @click="selectedChannel = ch.code"
          >
            <span class="channel-title-group">
              <span class="channel-radio-dot" aria-hidden="true">
                <Icon name="check" :size="11" />
              </span>
              <strong>{{ ch.name }}</strong>
            </span>
            <span v-if="ch.badge" class="channel-badge">{{ ch.badge }}</span>
          </button>
        </div>
        <div class="cashier-actions">
          <button
            type="button"
            class="teal-button cashier-pay-btn"
            aria-label="模拟支付"
            :disabled="visibility.controlsDisabled"
            @click="emit('pay', selectedChannel)"
          >
            立即付款 {{ money(detail.totalCent) }}
          </button>
          <button
            type="button"
            class="outline-button"
            :disabled="visibility.controlsDisabled"
            @click="emit('cancel')"
          >
            取消订单
          </button>
        </div>
      </section>
    </template>

    <template #main>
      <section class="detail-card">
        <h2 class="card-title-inline">
          商品明细 <span>共 {{ detail.items?.length || 0 }} 种</span>
        </h2>
        <div v-for="(item, idx) in detail.items" :key="item.skuId || idx" class="order-detail-line">
          <div class="order-item-placeholder">
            <ProductImage :src="resolveOrderSnapshotImage(item)" :alt="item.title || '商品'" />
          </div>
          <div>
            <strong>{{ item.title }}</strong>
            <small>{{ item.specKey }} × {{ item.quantity }}</small>
          </div>
          <b>{{ money(Number(item.unitPriceCent || 0) * Number(item.quantity || 0)) }}</b>
        </div>
        <div class="price-row">
          <span>合计</span><b class="red-text">{{ money(detail.totalCent) }}</b>
        </div>
      </section>

      <section
        v-if="
          visibility.showPostPayActions ||
          (detail.items?.length && detail.status !== 'PENDING_PAYMENT')
        "
        class="order-actions"
      >
        <button
          v-if="detail.items?.length && detail.status !== 'PENDING_PAYMENT'"
          type="button"
          class="outline-button order-reorder-btn"
          :disabled="visibility.controlsDisabled"
          @click="emit('reorder', detail)"
        >
          <Icon name="refresh" :size="14" />再来一单
        </button>
        <button
          v-if="visibility.canRequestRefund"
          type="button"
          class="outline-button"
          :disabled="visibility.controlsDisabled"
          @click="refundOpen = !refundOpen"
        >
          申请退款
        </button>
        <button
          v-if="visibility.canAppeal"
          type="button"
          class="outline-button"
          :disabled="visibility.controlsDisabled"
          @click="emit('appeal')"
        >
          申请平台介入
        </button>
        <button
          v-if="visibility.canWriteReview"
          type="button"
          class="teal-button"
          :disabled="visibility.controlsDisabled"
          @click="reviewOpen = !reviewOpen"
        >
          <Icon name="star" :size="15" />写评价
        </button>
        <span v-if="visibility.showReviewedPill" class="reviewed-done-pill">
          <Icon name="check" :size="14" /> 已评价
        </span>
      </section>

      <form
        v-if="refundOpen && !preview"
        class="detail-card"
        @submit.prevent="handleRefundSubmit"
        @keydown.escape.stop="onEscapeRefund"
      >
        <label class="field-label" for="orders-field-1">退款原因</label>
        <div class="quick-chip-row">
          <button
            v-for="chip in REFUND_QUICK_REASONS"
            :key="chip"
            type="button"
            class="quick-chip"
            :disabled="visibility.controlsDisabled"
            @click="reason = chip"
          >
            {{ chip }}
          </button>
        </div>
        <textarea
          id="orders-field-1"
          v-model="reason"
          class="admin-input"
          maxlength="500"
          rows="3"
          required
          placeholder="请选择或填写退款原因"
        ></textarea>
        <button type="submit" class="teal-button" :disabled="visibility.controlsDisabled">
          提交退款申请
        </button>
      </form>

      <form
        v-if="reviewOpen && visibility.canWriteReview"
        class="detail-card review-card"
        @submit.prevent="handleReviewSubmit"
        @keydown.escape.stop="onEscapeReview"
      >
        <h3 class="card-title-inline">写评价</h3>
        <div
          class="review-stars"
          role="radiogroup"
          aria-label="商品评分"
          @keydown="onRatingKeydown"
        >
          <button
            v-for="n in 5"
            :key="n"
            :ref="
              (el) => {
                if (el) starButtons[n - 1] = el as HTMLButtonElement;
              }
            "
            type="button"
            class="star-btn"
            :class="{ active: n <= reviewRating }"
            :aria-label="n + '星'"
            :aria-pressed="n <= reviewRating"
            @click="reviewRating = n"
          >
            ★
          </button>
          <span>{{ reviewRating }}.0 分</span>
        </div>
        <div class="quick-chip-row">
          <button
            v-for="tag in REVIEW_TAGS"
            :key="tag"
            type="button"
            class="quick-chip"
            :class="{ active: reviewTags.includes(tag) }"
            @click="reviewTags = toggleOrderReviewTag(reviewTags, tag)"
          >
            {{ tag }}
          </button>
        </div>
        <label class="field-label" for="orders-review-content">评价内容</label>
        <textarea
          id="orders-review-content"
          v-model="reviewContent"
          class="admin-input"
          maxlength="500"
          rows="3"
          required
          placeholder="说说你的体验吧"
        ></textarea>
        <button type="submit" class="teal-button" :disabled="visibility.controlsDisabled">
          发布评价
        </button>
      </form>
    </template>
  </OrderTimelineDrawer>
</template>
