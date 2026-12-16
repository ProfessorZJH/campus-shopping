<script lang="ts">
export interface PickupOrderItem {
  skuId: string;
  title: string;
  specKey?: string;
  quantity: number;
  imageUrl?: string | null;
}

export interface PickupOrderView {
  orderId: string;
  status: string;
  totalCent: number;
  deadline?: string | null;
  pickupSlot?: string;
  buyerRemark?: string;
  paymentChannel?: string;
  pickup?: {
    status: string;
    pickupCode?: string;
    expiresAt?: string | null;
  } | null;
  items?: PickupOrderItem[];
}

export interface PickupCredentialDecision {
  valid: boolean;
  token: string;
  kind: 'PIN' | 'QR_PAYLOAD' | 'TOKEN' | 'EMPTY';
  orderIdHint: string;
  error: string;
}

export interface VerifiedOrderSummary {
  orderId: string;
  pickupCode: string;
  orderStatus: string;
  pickupStatus: string;
  totalCent: number;
  totalQuantity: number;
  itemSummary: string;
  toastMessage: string;
}

export function normalizePickupCredential(
  raw: unknown,
  emptyMessage = '请输入 6 位取件码或扫码凭证',
): PickupCredentialDecision {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed) || trimmed.length > 512) {
    return {
      valid: false,
      token: '',
      kind: 'EMPTY',
      orderIdHint: '',
      error: emptyMessage,
    };
  }
  if (/^\d{3}\s*\d{3}$/.test(trimmed)) {
    const pin = trimmed.replace(/\s+/g, '');
    return {
      valid: true,
      token: pin,
      kind: 'PIN',
      orderIdHint: '',
      error: '',
    };
  }
  if (trimmed.startsWith('CS1|')) {
    const parts = trimmed.split('|');
    const orderIdHint = parts[1]?.trim() || '';
    const secret = parts[2]?.trim() || '';
    if (parts.length !== 3 || !orderIdHint || !secret) {
      return {
        valid: false,
        token: '',
        kind: 'EMPTY',
        orderIdHint: '',
        error: '扫码凭证格式不完整，请重新扫码或输入 6 位取件码',
      };
    }
    return {
      valid: true,
      token: `CS1|${orderIdHint}|${secret}`,
      kind: 'QR_PAYLOAD',
      orderIdHint,
      error: '',
    };
  }
  return {
    valid: true,
    token: trimmed,
    kind: 'TOKEN',
    orderIdHint: '',
    error: '',
  };
}

export function normalizeVerifiedOrderSummary(raw: unknown): VerifiedOrderSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const orderId = typeof record.orderId === 'string' ? record.orderId.trim() : '';
  if (!orderId) return null;

  const pickupObj =
    record.pickup && typeof record.pickup === 'object'
      ? (record.pickup as Record<string, unknown>)
      : null;
  const pickupCode = typeof pickupObj?.pickupCode === 'string' ? pickupObj.pickupCode.trim() : '';
  const pickupStatus =
    typeof pickupObj?.status === 'string' && pickupObj.status.trim()
      ? pickupObj.status.trim()
      : 'VERIFIED';
  const orderStatus =
    typeof record.status === 'string' && record.status.trim() ? record.status.trim() : 'COMPLETED';
  const totalCent = Math.max(0, Math.trunc(Number(record.totalCent) || 0));

  const rawItems = Array.isArray(record.items) ? record.items : [];
  let totalQuantity = 0;
  const labels: string[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : '商品';
    const specKey =
      typeof item.specKey === 'string' && item.specKey.trim() ? item.specKey.trim() : '';
    const qty = Math.max(1, Math.trunc(Number(item.quantity) || 1));
    totalQuantity += qty;
    labels.push(specKey ? `${title}（${specKey}）×${qty}` : `${title} ×${qty}`);
  }

  const toastMessage = pickupCode ? `极速核销成功（取餐号 ${pickupCode}）` : '极速核销成功';
  return {
    orderId,
    pickupCode,
    orderStatus,
    pickupStatus,
    totalCent,
    totalQuantity,
    itemSummary: labels.length ? labels.join('、') : '现场自提商品',
    toastMessage,
  };
}

export function computeOrderReminder(
  order: PickupOrderView | null | undefined,
  nowMs = Date.now(),
): string {
  if (!order) return '';
  const deadline = order.deadline ? Date.parse(order.deadline) : NaN;
  if (order.status === 'PENDING_PAYMENT' && Number.isFinite(deadline)) {
    if (deadline <= nowMs) return '付款已超时';
    if (deadline - nowMs <= 15 * 60 * 1000) return '付款即将超时';
  }
  const pickupExpires = order.pickup?.expiresAt ? Date.parse(order.pickup.expiresAt) : NaN;
  if (
    order.pickup?.status === 'READY' &&
    Number.isFinite(pickupExpires) &&
    pickupExpires <= nowMs
  ) {
    return '自提凭证已过期';
  }
  return '';
}
</script>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import ProductImage from './ProductImage.vue';
import { api } from '../services/api.js';
import {
  orderStatusLabel,
  pathId,
  paymentChannelLabel,
  pickupSlotLabel,
  pickupStatusLabel,
} from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { money, notify, store } from '../services/store.js';

const props = withDefaults(
  defineProps<{
    mode?: 'quick' | 'inspector';
    merchantId: string;
    canAct: boolean;
    busy?: boolean;
    canPrepare?: boolean;
    canVerify?: boolean;
    showInlineVerify?: boolean;
    selectedOrder?: PickupOrderView | null;
  }>(),
  {
    mode: 'quick',
    busy: false,
    canPrepare: false,
    canVerify: false,
    showInlineVerify: false,
    selectedOrder: null,
  },
);

const emit = defineEmits<{
  'update:busy': [value: boolean];
  verified: [summary: VerifiedOrderSummary | null];
  prepare: [payload: { order: PickupOrderView; ready: boolean }];
}>();

const scope = requestScope();
const quickToken = ref('');
const orderToken = ref('');
const lastVerified = ref<VerifiedOrderSummary | null>(null);
let verifyEpoch = 0;

watch([() => props.merchantId, () => store.identityVersion], () => {
  ++verifyEpoch;
  quickToken.value = '';
  orderToken.value = '';
  lastVerified.value = null;
});

watch(
  () => props.selectedOrder?.orderId,
  () => {
    orderToken.value = '';
  },
);

const inspectorReminder = computed(() => computeOrderReminder(props.selectedOrder));

async function submitQuickVerify() {
  const decision = normalizePickupCredential(quickToken.value, '请输入 6 位取件码或扫码凭证');
  if (!decision.valid) {
    notify(decision.error);
    return;
  }
  if (!props.canAct || props.busy || !props.merchantId) return;
  const targetMerchantId = props.merchantId;
  const epoch = verifyEpoch;
  const current = scope.capture();
  emit('update:busy', true);
  try {
    const res = await api('/merchants/' + pathId(targetMerchantId) + '/pickups/quick-verify', {
      method: 'POST',
      body: { token: decision.token },
    });
    if (epoch !== verifyEpoch || !current() || props.merchantId !== targetMerchantId) return;
    quickToken.value = '';
    const summary = normalizeVerifiedOrderSummary(res);
    lastVerified.value = summary;
    notify(summary?.toastMessage || '极速核销成功');
    emit('verified', summary);
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (epoch === verifyEpoch && current() && props.merchantId === targetMerchantId) {
      notify(e?.message || '核销失败');
    }
  } finally {
    if (epoch === verifyEpoch && current() && props.merchantId === targetMerchantId) {
      emit('update:busy', false);
    }
  }
}

async function submitOrderVerify() {
  if (!props.selectedOrder) return;
  const decision = normalizePickupCredential(orderToken.value, '请输入买家出示的自提码');
  if (!decision.valid) {
    notify(decision.error);
    return;
  }
  if (!props.canAct || props.busy || !props.merchantId) return;
  const targetMerchantId = props.merchantId;
  const targetOrderId = props.selectedOrder.orderId;
  const epoch = verifyEpoch;
  const current = scope.capture();
  emit('update:busy', true);
  try {
    const res = await api(
      '/merchants/' + pathId(targetMerchantId) + '/orders/' + pathId(targetOrderId) + '/verify',
      {
        method: 'POST',
        body: { token: decision.token },
      },
    );
    if (epoch !== verifyEpoch || !current() || props.merchantId !== targetMerchantId) return;
    if (props.selectedOrder?.orderId === targetOrderId) {
      orderToken.value = '';
    }
    notify('操作成功');
    emit('verified', normalizeVerifiedOrderSummary(res));
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (epoch === verifyEpoch && current() && props.merchantId === targetMerchantId) {
      notify(e?.message || '核销失败');
    }
  } finally {
    if (epoch === verifyEpoch && current() && props.merchantId === targetMerchantId) {
      emit('update:busy', false);
    }
  }
}
</script>

<template>
  <template v-if="mode === 'quick'">
    <form class="quick-verify-bar" @submit.prevent="submitQuickVerify">
      <div class="quick-verify-label">
        <span class="quick-verify-icon" aria-hidden="true">
          <Icon name="scan" :size="20" />
        </span>
        <div>
          <span class="quick-verify-eyebrow">极速出餐核销</span>
          <strong>自提凭证核销台</strong>
          <small>输入买家 6 位数字取件码即可出餐核销</small>
        </div>
      </div>
      <div class="quick-verify-inputs">
        <input
          v-model="quickToken"
          class="admin-input quick-pin-input"
          type="text"
          autocomplete="off"
          aria-label="快速核销取件码或二维码"
          placeholder="输入 6 位数字取件码"
        />
        <button type="submit" class="teal-button" :disabled="!canAct || !quickToken.trim()">
          核销取件
        </button>
      </div>
    </form>

    <div
      v-if="lastVerified"
      class="quick-verify-result"
      role="status"
      aria-live="polite"
      aria-label="最近核销结果"
    >
      <div class="quick-verify-result-main">
        <span class="status-tag published">已核销</span>
        <span v-if="lastVerified.pickupCode" class="pickup-queue-badge compact">
          {{ lastVerified.pickupCode }}
        </span>
        <strong>#{{ lastVerified.orderId }}</strong>
        <span class="quick-verify-result-items">{{ lastVerified.itemSummary }}</span>
      </div>
      <div class="quick-verify-result-meta">
        <b>{{ money(lastVerified.totalCent) }}</b>
        <button type="button" class="outline-button small" @click="lastVerified = null">
          收起
        </button>
      </div>
    </div>
  </template>

  <aside v-else-if="selectedOrder" class="order-inspector">
    <h2>订单详情</h2>
    <div v-if="selectedOrder.pickup?.pickupCode" class="inspector-queue-banner">
      <div class="queue-ticket-meta">
        <span>取餐号</span>
        <small>{{ pickupStatusLabel(selectedOrder.pickup?.status) }}</small>
      </div>
      <strong>{{ selectedOrder.pickup.pickupCode }}</strong>
    </div>
    <div class="inspector-row">
      <span>订单编号</span><strong>{{ selectedOrder.orderId }}</strong>
    </div>
    <div class="inspector-row">
      <span>订单状态</span><strong>{{ orderStatusLabel(selectedOrder.status) }}</strong>
    </div>
    <div class="inspector-row">
      <span>取货进度</span><strong>{{ pickupStatusLabel(selectedOrder.pickup?.status) }}</strong>
    </div>
    <div v-if="selectedOrder.pickupSlot" class="inspector-row">
      <span>取餐时段</span><strong>{{ pickupSlotLabel(selectedOrder.pickupSlot) }}</strong>
    </div>
    <div v-if="selectedOrder.buyerRemark" class="inspector-remark-box">
      <span>买家备注</span><strong>{{ selectedOrder.buyerRemark }}</strong>
    </div>
    <div v-if="selectedOrder.paymentChannel" class="inspector-row">
      <span>支付方式</span><strong>{{ paymentChannelLabel(selectedOrder.paymentChannel) }}</strong>
    </div>
    <div v-if="inspectorReminder" class="inline-error">{{ inspectorReminder }}</div>
    <div class="inspector-row">
      <span>实付金额</span
      ><b class="inspector-amount-val tabular-nums">{{ money(selectedOrder.totalCent) }}</b>
    </div>
    <div v-for="i in selectedOrder.items" :key="i.skuId" class="order-detail-line">
      <span v-if="i.imageUrl" class="order-detail-thumb">
        <ProductImage :src="i.imageUrl" :alt="i.title" />
      </span>
      <span v-else class="mini-icon"><Icon name="package" /></span>
      <div>
        <strong>{{ i.title }}</strong>
        <small>{{ i.specKey }} × {{ i.quantity }}</small>
      </div>
    </div>
    <div class="form-buttons">
      <button
        v-if="
          canPrepare &&
          selectedOrder.status === 'PAID' &&
          selectedOrder.pickup?.status === 'WAIT_PREP'
        "
        type="button"
        class="teal-button"
        :disabled="!canAct"
        @click="$emit('prepare', { order: selectedOrder, ready: false })"
      >
        开始备货
      </button>
      <button
        v-if="
          canPrepare &&
          selectedOrder.status === 'PAID' &&
          selectedOrder.pickup?.status === 'PREPARING'
        "
        type="button"
        class="teal-button"
        :disabled="!canAct"
        @click="$emit('prepare', { order: selectedOrder, ready: true })"
      >
        备货完成
      </button>
    </div>
    <form
      v-if="
        showInlineVerify &&
        canVerify &&
        selectedOrder.status === 'PAID' &&
        selectedOrder.pickup?.status === 'READY'
      "
      class="verify-form"
      @submit.prevent="submitOrderVerify"
    >
      <label class="field-label" for="merchantops-field-3">取件码核销</label>
      <input
        id="merchantops-field-3"
        v-model="orderToken"
        type="text"
        class="admin-input quick-pin-input"
        required
        autocomplete="off"
        placeholder="输入买家 6 位自提码"
      />
      <button type="submit" class="teal-button" :disabled="!canAct">核销自提</button>
    </form>
  </aside>
</template>
