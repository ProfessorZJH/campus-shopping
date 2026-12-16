<script setup lang="ts">
import { computed } from 'vue';
import QrCodeSvg from './QrCodeSvg.vue';
import {
  OFFLINE_PICKUP_WARNING,
  type OfflinePickupSnapshot,
} from '../services/offline-pickup-cache';
import {
  afterSaleStatusLabel,
  dateTime,
  formatPin,
  orderEventLabel,
  orderStatusLabel,
  pathId,
  paymentChannelLabel,
  pickupSlotLabel,
} from '../services/page-utils.js';
import { go, notify, store } from '../services/store.js';

export interface OrderEventView {
  eventId?: string;
  type: string;
  occurredAt?: string;
  actorRole?: string;
  reason?: string | null;
}

export interface OrderDetailView {
  orderId: string;
  merchantId: string;
  merchantName?: string;
  status: string;
  totalCent?: number;
  deadline?: string | null;
  createdAt?: string;
  pickupStoreName?: string | null;
  pickupLocation?: string | null;
  pickupSlot?: string | null;
  buyerRemark?: string | null;
  paymentChannel?: string | null;
  pickup?: {
    status?: string;
    pickupCode?: string;
    expiresAt?: string | null;
  } | null;
  afterSale?: {
    status: string;
  } | null;
  events?: OrderEventView[];
}

export interface PickupTokenView {
  token: string;
  pickupCode?: string;
  pinCode?: string;
  qrPayload?: string;
  expiresAt?: string | null;
}

interface MerchantRecord {
  merchantId: string;
  name?: string;
  location?: string;
}

const props = withDefaults(
  defineProps<{
    mode?: 'detail' | 'offline-list';
    detail?: OrderDetailView | null;
    token?: PickupTokenView | null;
    tokenCountdown?: string;
    offlineTokenFallback?: OfflinePickupSnapshot | null;
    offlineSnapshots?: OfflinePickupSnapshot[];
    busy?: boolean;
    loading?: boolean;
    hasError?: boolean;
    preview?: boolean;
  }>(),
  {
    mode: 'detail',
    detail: null,
    token: null,
    tokenCountdown: '',
    offlineTokenFallback: null,
    offlineSnapshots: () => [],
    busy: false,
    loading: false,
    hasError: false,
    preview: false,
  },
);

const emit = defineEmits<{
  (e: 'request-token'): void;
}>();

const STEP_LABELS = ['已下单', '备货中', '待取货', '已完成'] as const;

const refundPending = computed(
  () =>
    Boolean(props.detail?.afterSale) &&
    ['REQUESTED', 'DISPUTED', 'APPROVED'].includes(props.detail?.afterSale?.status || ''),
);

const allowToken = computed(
  () =>
    props.detail?.status === 'PAID' &&
    props.detail?.pickup?.status === 'READY' &&
    !['REQUESTED', 'DISPUTED', 'APPROVED'].includes(props.detail?.afterSale?.status || ''),
);

const progressStep = computed(() => {
  const o = props.detail;
  if (!o || o.status === 'CANCELED' || o.status === 'REFUNDED' || refundPending.value) return -1;
  if (o.status === 'PENDING_PAYMENT') return 0;
  if (o.status === 'COMPLETED') return 3;
  return o.pickup?.status === 'READY' ? 2 : 1;
});

function shortId(raw?: string | null): string {
  if (!raw) return '';
  return raw.length > 12 ? raw.slice(0, 8).toUpperCase() : raw;
}

function resolveMerchantName(
  merchantId: string,
  record?: { merchantName?: string } | null,
): string {
  if (record?.merchantName) return record.merchantName;
  const merchants = (store.merchants || []) as MerchantRecord[];
  return merchants.find((m) => m.merchantId === merchantId)?.name || '校内门店';
}

function resolveCurrentMerchantLocation(merchantId: string): string {
  const merchants = (store.merchants || []) as MerchantRecord[];
  return merchants.find((m) => m.merchantId === merchantId)?.location || '未提供';
}

async function copyToken(): Promise<void> {
  const value = props.token?.pinCode || props.token?.token;
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    notify('取件码已复制');
  } catch {
    notify('请手动复制取件码');
  }
}

async function copyOrderId(orderId?: string): Promise<void> {
  if (!orderId) return;
  try {
    await navigator.clipboard.writeText(orderId);
    notify('订单号已复制');
  } catch {
    notify('请手动复制订单号');
  }
}
</script>

<template>
  <section
    v-if="mode === 'offline-list' && offlineSnapshots.length"
    class="offline-pickup-panel"
    aria-label="离线自提缓存快照"
  >
    <div class="offline-pickup-warning" role="alert">
      <Icon name="alert" :size="16" />
      <span>{{ OFFLINE_PICKUP_WARNING }}</span>
    </div>
    <div class="offline-pickup-list">
      <article v-for="snap in offlineSnapshots" :key="snap.orderId" class="offline-pickup-card">
        <div class="offline-pickup-top">
          <div>
            <span class="offline-pickup-eyebrow">离线自提短码</span>
            <strong class="offline-pickup-code">{{ snap.pickupCode || '待门店分配' }}</strong>
          </div>
          <span class="pickup-queue-badge">
            {{ snap.status === 'READY' ? '待自提快照' : '已支付快照' }}
          </span>
        </div>
        <div class="offline-pickup-meta">
          <p>
            <Icon name="store" :size="14" />
            {{ snap.pickupStoreName || '校内自提门店'
            }}<template v-if="snap.pickupLocation"> · {{ snap.pickupLocation }}</template>
          </p>
          <small>
            订单 #{{ shortId(snap.orderId) }} · 缓存于
            {{ dateTime(new Date(snap.cachedAt).toISOString()) }}
          </small>
        </div>
      </article>
    </div>
  </section>

  <template v-else-if="mode === 'detail' && detail">
    <section
      class="pickup-hero"
      :class="{
        complete: detail.status === 'COMPLETED',
        ready: detail.status === 'PAID' && detail.pickup?.status === 'READY' && !refundPending,
        refunding: refundPending,
      }"
    >
      <div class="pickup-status-icon">
        <Icon
          :name="
            detail.status === 'COMPLETED'
              ? 'check'
              : refundPending
                ? 'alert'
                : detail.pickup?.status === 'READY'
                  ? 'scan'
                  : 'clock'
          "
          :size="24"
        />
      </div>
      <div class="pickup-hero-copy">
        <h1>
          {{
            detail.afterSale?.status === 'DISPUTED'
              ? '争议裁决中'
              : detail.status === 'PAID' && refundPending
                ? '退款处理中'
                : detail.status === 'PAID' && detail.pickup?.status === 'READY'
                  ? '待自提'
                  : orderStatusLabel(detail.status)
          }}
        </h1>
        <p>
          {{
            detail.status === 'COMPLETED'
              ? '已取货完成，感谢惠顾'
              : detail.afterSale?.status === 'DISPUTED'
                ? '已提交平台争议裁决，取餐码已暂停使用'
                : detail.status === 'PAID' && refundPending
                  ? '正在处理退款申请，请留意下方进度'
                  : detail.status === 'PAID' && detail.pickup?.status === 'READY'
                    ? '商品已备好，请前往门店取货'
                    : detail.status === 'PAID'
                      ? '门店正在备货，备好后即可查看取件码'
                      : detail.status === 'PENDING_PAYMENT'
                        ? '请在倒计时内完成支付'
                        : '查看订单记录'
          }}
        </p>
      </div>
      <div v-if="refundPending" class="hero-queue-ticket is-paused">
        <small>自提状态</small>
        <strong>取餐码已暂停</strong>
      </div>
      <div
        v-else-if="
          detail.pickup?.pickupCode && detail.status !== 'REFUNDED' && detail.status !== 'CANCELED'
        "
        class="hero-queue-ticket"
      >
        <small>取餐号</small>
        <strong>{{ detail.pickup.pickupCode }}</strong>
      </div>
    </section>

    <div v-if="progressStep >= 0 && !refundPending" class="order-stepper" aria-label="订单进度">
      <div
        v-for="(label, idx) in STEP_LABELS"
        :key="label"
        class="order-step"
        :class="{ done: idx < progressStep, current: idx === progressStep }"
      >
        <span class="order-step-dot">{{ idx < progressStep ? '✓' : idx + 1 }}</span>
        <span>{{ label }}</span>
      </div>
    </div>

    <div class="order-detail-grid">
      <div class="order-detail-main">
        <slot name="cashier" />

        <section
          v-if="detail.status === 'PAID' && !refundPending"
          class="ops-card token-card luckin-ticket-wrap"
        >
          <div class="ticket-section-head">
            <h2>取货凭证</h2>
            <span v-if="tokenCountdown" class="boarding-timer">
              <Icon name="clock" :size="13" /> 有效期 {{ tokenCountdown }}
            </span>
          </div>
          <div v-if="token" class="pickup-code boarding-pass luckin-stub pickup-ticket">
            <div class="luckin-stub-top">
              <div>
                <span class="stub-eyebrow">取餐号 · PICKUP NO.</span>
                <strong class="boarding-queue-code">
                  {{ token.pickupCode || detail.pickup?.pickupCode || 'A-108' }}
                </strong>
              </div>
              <div v-if="token.pinCode" class="boarding-pin-block">
                <span class="boarding-pin-label">6 位取件码</span>
                <strong class="boarding-pin-value">{{ formatPin(token.pinCode) }}</strong>
              </div>
            </div>
            <div class="luckin-perforation" aria-hidden="true"></div>
            <div class="boarding-pass-body">
              <div class="boarding-qr-box">
                <QrCodeSvg :value="token.qrPayload || token.token" label="到店自提二维码" />
              </div>
              <div class="boarding-pin-col">
                <p class="boarding-pass-tip">到店向店员出示二维码或报 6 位取件码即可取货</p>
                <button
                  type="button"
                  class="outline-button small copy-token-btn"
                  @click="copyToken"
                >
                  复制取件码
                </button>
              </div>
            </div>
            <code class="sr-only sr-token-code">{{ token.token }}</code>
          </div>
          <div v-else-if="offlineTokenFallback" class="offline-pickup-inline">
            <div class="offline-pickup-warning" role="alert">
              <Icon name="alert" :size="16" />
              <span>{{ OFFLINE_PICKUP_WARNING }}</span>
            </div>
            <div class="offline-pickup-card">
              <div class="offline-pickup-top">
                <div>
                  <span class="offline-pickup-eyebrow">离线自提短码</span>
                  <strong class="offline-pickup-code">
                    {{
                      offlineTokenFallback.pickupCode || detail.pickup?.pickupCode || '待门店分配'
                    }}
                  </strong>
                </div>
                <span class="pickup-queue-badge">待自提快照</span>
              </div>
              <div class="offline-pickup-meta">
                <p>
                  <Icon name="pin" :size="14" />
                  {{ offlineTokenFallback.pickupStoreName || '自提门店'
                  }}<template v-if="offlineTokenFallback.pickupLocation">
                    · {{ offlineTokenFallback.pickupLocation }}
                  </template>
                </p>
              </div>
            </div>
          </div>
          <div v-else class="pickup-code placeholder-code">
            <Icon name="scan" :size="28" />
            <span>
              {{
                detail.pickup?.status === 'READY'
                  ? '商品已备好，点击下方按钮展示取件码'
                  : '门店备货中，备好后可查看取件码'
              }}
            </span>
          </div>
          <button
            class="teal-button"
            :disabled="preview || busy || loading || hasError || !allowToken"
            @click="emit('request-token')"
          >
            {{ token ? '刷新取件码' : '领取自提凭证' }}
          </button>
        </section>

        <section v-if="detail.status === 'PAID' && refundPending" class="ops-card token-card">
          <h2>退款处理中</h2>
          <p class="muted-short">当前订单正在处理退款，取货码已暂停使用。</p>
        </section>

        <section class="detail-card store-snap-card">
          <div class="order-card-head">
            <span class="order-store-title">
              <Icon name="store" :size="17" />{{ resolveMerchantName(detail.merchantId, detail) }}
            </span>
            <button
              type="button"
              class="text-go-shop"
              @click="go('/shops/' + pathId(detail.merchantId))"
            >
              进店 <Icon name="chevronRight" :size="14" />
            </button>
          </div>
          <div class="pickup-location">
            <Icon name="pin" :size="16" />
            <span v-if="detail.pickupStoreName || detail.pickupLocation">
              {{ detail.pickupStoreName || '自提门店' }} ·
              {{ detail.pickupLocation || '地点未记录' }}
            </span>
            <span v-else>历史自提地点未记录</span>
          </div>
          <small v-if="!detail.pickupStoreName && !detail.pickupLocation" class="muted-short">
            当前门店：{{
              resolveCurrentMerchantLocation(detail.merchantId)
            }}（仅供参考，非下单时快照）
          </small>
          <div
            v-if="(detail.pickupSlot && detail.pickupSlot !== 'IMMEDIATE') || detail.buyerRemark"
            class="order-ritual-badges detail-rituals"
          >
            <span v-if="detail.pickupSlot && detail.pickupSlot !== 'IMMEDIATE'" class="slot-chip">
              {{ detail.pickupSlot }}
            </span>
            <span v-if="detail.buyerRemark" class="remark-chip">
              备注：{{ detail.buyerRemark }}
            </span>
          </div>
        </section>

        <slot name="main" />
      </div>

      <div class="order-detail-side">
        <section class="detail-card order-metadata">
          <h2 class="card-title-inline">订单信息</h2>
          <div>
            <span>订单号</span>
            <strong class="mono-id-row">
              <em class="mono-id-trunc" :title="detail.orderId">{{ detail.orderId }}</em>
              <button type="button" class="copy-inline-btn" @click="copyOrderId(detail.orderId)">
                复制
              </button>
            </strong>
          </div>
          <div v-if="detail.pickup?.pickupCode">
            <span>取餐号</span><strong>{{ detail.pickup.pickupCode }}</strong>
          </div>
          <div v-if="detail.pickupSlot">
            <span>取货时间</span><strong>{{ pickupSlotLabel(detail.pickupSlot) }}</strong>
          </div>
          <div v-if="detail.buyerRemark">
            <span>备注</span><strong>{{ detail.buyerRemark }}</strong>
          </div>
          <div v-if="detail.paymentChannel">
            <span>支付方式</span><strong>{{ paymentChannelLabel(detail.paymentChannel) }}</strong>
          </div>
          <div>
            <span>下单时间</span><strong>{{ dateTime(detail.createdAt) }}</strong>
          </div>
          <div v-if="detail.status === 'PENDING_PAYMENT'">
            <span>付款截止</span><strong>{{ dateTime(detail.deadline) }}</strong>
          </div>
          <div v-if="detail.afterSale">
            <span>售后进度</span
            ><strong>{{ afterSaleStatusLabel(detail.afterSale.status) }}</strong>
          </div>
        </section>

        <section class="detail-card order-timeline">
          <h2 class="card-title-inline">订单进度</h2>
          <ol v-if="detail.events?.length">
            <li v-for="(e, i) in detail.events" :key="e.eventId || i">
              <span class="timeline-dot"></span>
              <div>
                <strong>{{ orderEventLabel(e.type) }}</strong>
                <small>
                  {{ dateTime(e.occurredAt) }}<template v-if="e.reason"> · {{ e.reason }}</template>
                </small>
              </div>
            </li>
          </ol>
          <p v-else class="muted-short">历史进度未记录</p>
        </section>
      </div>
    </div>
  </template>
</template>
