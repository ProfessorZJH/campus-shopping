<script setup lang="ts">
import { formatOrderStatusMeta } from '../services/guide-helpers';
import { shopName } from '../services/store.js';

export interface GenUiOrderItem {
  title?: string;
  specKey?: string;
  quantity?: number;
}

export interface GenUiOrderSummary {
  orderId: string;
  merchantId?: string;
  merchantName?: string;
  status?: string;
  totalCent?: number;
  totalAmountCent?: number;
  amountCent?: number;
  createdAt?: string;
  pickupPin?: string;
  pickupCode?: string;
  pickupLocation?: string;
  items?: GenUiOrderItem[];
}

defineProps<{
  orders: GenUiOrderSummary[];
  loading?: boolean;
}>();

defineEmits<{
  'open-orders': [];
  'open-order': [orderId: string];
  prompt: [query: string];
}>();

function fixedMoney(cent?: number | null): string {
  const num = Number(cent || 0);
  if (!Number.isFinite(num)) return '¥0.00';
  return `¥${(num / 100).toFixed(2)}`;
}

function summarizeItems(order: GenUiOrderSummary): string {
  const list = Array.isArray(order.items) ? order.items : [];
  if (!list.length) return '校内自提订单';
  const first = list[0];
  const base = `${first.title || '商品'}${first.quantity && first.quantity > 1 ? ` ×${first.quantity}` : ''}`;
  return list.length > 1 ? `${base} 等 ${list.length} 件` : base;
}

function resolveStore(order: GenUiOrderSummary): string {
  return (
    order.pickupLocation ||
    order.merchantName ||
    (order.merchantId ? shopName(order.merchantId) : '校内自提点')
  );
}

function resolvePickupCode(order: GenUiOrderSummary): string {
  return String(order.pickupPin || order.pickupCode || '').trim();
}
</script>

<template>
  <section class="genui-order-widget" aria-label="实时订单与自提进度">
    <header class="genui-widget-head">
      <div class="genui-widget-title">
        <span class="genui-widget-badge is-live">实时订单</span>
        <strong>校内自提凭证</strong>
      </div>
      <button type="button" class="genui-link-btn" @click="$emit('open-orders')">全部订单 →</button>
    </header>

    <div v-if="loading" class="genui-order-skeleton">
      <span>正在同步校内自提订单状态…</span>
    </div>

    <div v-else-if="orders.length" class="genui-order-list">
      <article
        v-for="order in orders"
        :key="order.orderId"
        class="genui-order-row is-boarding-pass"
      >
        <div class="genui-order-pass-left">
          <div class="genui-order-top">
            <span
              class="genui-status-pill"
              :class="'tone-' + formatOrderStatusMeta(order.status).tone"
            >
              {{ formatOrderStatusMeta(order.status).label }}
            </span>
            <span class="genui-order-shop">
              <Icon name="pin" :size="12" />
              {{ resolveStore(order) }}
            </span>
          </div>
          <div class="genui-order-copy">
            <strong>{{ summarizeItems(order) }}</strong>
            <small>{{ formatOrderStatusMeta(order.status).hint }}</small>
          </div>
        </div>

        <div class="genui-order-pass-right">
          <span
            v-if="resolvePickupCode(order)"
            class="genui-pickup-pin-pill"
            title="到店自提取件码"
          >
            <small>取件码</small>
            <code>{{ resolvePickupCode(order) }}</code>
          </span>
          <b class="genui-order-price">
            {{ fixedMoney(order.totalCent ?? order.totalAmountCent ?? order.amountCent) }}
          </b>
          <button type="button" class="genui-order-cta" @click="$emit('open-order', order.orderId)">
            {{ order.status === 'READY_FOR_PICKUP' ? '出示取件码' : '查看详情' }}
          </button>
        </div>
      </article>
    </div>

    <div v-else class="genui-order-empty">
      <p>当前暂无进行中的校内自提订单，逛逛现货或直接让我帮你搭配一份？</p>
      <div class="genui-order-empty-ops">
        <button
          type="button"
          class="genui-pill-cta"
          @click="$emit('prompt', '预算20元以内推荐无糖乌龙茶或美式咖啡')"
        >
          20元内热销饮品
        </button>
        <button type="button" class="genui-pill-ghost" @click="$emit('open-orders')">
          打开订单中心
        </button>
      </div>
    </div>
  </section>
</template>
