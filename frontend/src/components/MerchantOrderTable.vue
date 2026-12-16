<script setup lang="ts">
import { dateTime, orderStatusLabel, pickupStatusLabel } from '../services/page-utils.js';
import { money } from '../services/store.js';

interface OrderRow {
  orderId: string;
  createdAt?: string;
  totalCent: number;
  status: string;
  buyerRemark?: string;
  pickupSlot?: string;
  items?: { title: string }[];
  pickup?: { status: string; pickupCode?: string };
}

defineProps<{
  orders: OrderRow[];
  selectedOrder: OrderRow | null;
  orderReminder: (order: OrderRow) => string;
  canPrepare?: boolean;
  busy?: boolean;
}>();
defineEmits<{
  select: [orderId: string];
  quickPrepare: [payload: { order: OrderRow; ready: boolean }];
}>();
</script>

<template>
  <div class="ops-table-wrap">
    <table class="ops-table">
      <thead>
        <tr>
          <th>订单</th>
          <th>商品</th>
          <th>金额</th>
          <th>状态</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="order in orders"
          :key="order.orderId"
          :class="{ active: selectedOrder?.orderId === order.orderId }"
          @click="$emit('select', order.orderId)"
        >
          <td>
            <div class="ops-order-id-line">
              <span v-if="order.pickup?.pickupCode" class="pickup-queue-badge compact">
                {{ order.pickup.pickupCode }}
              </span>
              <button
                class="row-link mono-order-link"
                :title="order.orderId"
                :aria-pressed="selectedOrder?.orderId === order.orderId"
                @click.stop="$emit('select', order.orderId)"
              >
                #{{ order.orderId }}
              </button>
            </div>
            <small>{{ dateTime(order.createdAt) }}</small>
          </td>
          <td>
            <div class="ops-order-title-row">
              <span>{{ order.items?.[0]?.title || '—' }}</span>
              <span v-if="(order.items?.length || 0) > 1" class="ops-item-count-pill">
                共 {{ order.items?.length }} 款
              </span>
            </div>
            <div
              v-if="order.buyerRemark || (order.pickupSlot && order.pickupSlot !== 'IMMEDIATE')"
              class="order-ritual-badges compact"
            >
              <span v-if="order.pickupSlot && order.pickupSlot !== 'IMMEDIATE'" class="slot-chip">
                {{ order.pickupSlot }}
              </span>
              <span v-if="order.buyerRemark" class="remark-chip">
                {{ order.buyerRemark }}
              </span>
            </div>
          </td>
          <td class="tabular-nums">{{ money(order.totalCent) }}</td>
          <td>
            <span class="status-tag" :class="order.status === 'COMPLETED' ? 'published' : 'draft'">
              {{ orderStatusLabel(order.status) }}
            </span>
            <small v-if="order.pickup">{{ pickupStatusLabel(order.pickup.status) }}</small>
            <small v-if="orderReminder(order)" class="red-text">{{ orderReminder(order) }}</small>
          </td>
          <td>
            <div class="row-inline-actions">
              <button
                v-if="canPrepare && order.status === 'PAID' && order.pickup?.status === 'WAIT_PREP'"
                type="button"
                class="row-quick-btn"
                :disabled="busy"
                aria-label="快捷备货"
                @click.stop="$emit('quickPrepare', { order, ready: false })"
              >
                备货
              </button>
              <button
                v-else-if="
                  canPrepare && order.status === 'PAID' && order.pickup?.status === 'PREPARING'
                "
                type="button"
                class="row-quick-btn"
                :disabled="busy"
                aria-label="快捷出餐"
                @click.stop="$emit('quickPrepare', { order, ready: true })"
              >
                出餐
              </button>
              <Icon name="chevronRight" :size="15" />
            </div>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-if="!orders.length" class="admin-empty">暂无符合条件的订单</div>
  </div>
</template>
