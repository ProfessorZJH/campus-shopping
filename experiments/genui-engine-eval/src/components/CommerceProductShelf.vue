<script setup lang="ts">
import { computed } from 'vue';
import type { ScopedMessageStore } from '../shared/messageStore';

const props = defineProps<{
  title?: string;
  store: ScopedMessageStore;
}>();

const items = computed(() => props.store.state.value.items);
const breakdown = computed(() => props.store.breakdown.value);

function money(cent: number): string {
  return `¥${(cent / 100).toFixed(2)}`;
}
</script>

<template>
  <section class="eval-widget eval-product-shelf" data-testid="product-shelf">
    <header class="widget-head">
      <div>
        <span class="widget-badge">零信任权威水合 · Java/MySQL 实时核价</span>
        <h4>{{ title || '推荐购物清单' }}</h4>
      </div>
      <div class="widget-summary">
        <span data-testid="selected-count">已选 {{ breakdown.selectedCount }} 件</span>
        <strong data-testid="live-total">{{ money(breakdown.selectedCent) }}</strong>
        <span class="store-pill" :class="{ 'is-same': breakdown.sameStore }">
          {{ breakdown.sameStore ? '同店自提' : `跨 ${breakdown.storeCount} 店` }}
        </span>
      </div>
    </header>

    <div v-if="items.length === 0" class="empty-note" data-testid="empty-shelf">
      当前无可交易权威商品
    </div>

    <div v-else class="shelf-grid">
      <article
        v-for="item in items"
        :key="item.skuId"
        class="sku-card"
        :class="{ 'is-locked': item.locked, 'is-unchecked': !item.selected }"
        :data-sku-id="item.skuId"
        :data-testid="`sku-card-${item.skuId}`"
      >
        <div class="sku-top">
          <label class="sku-check">
            <input
              type="checkbox"
              :checked="item.selected"
              :data-testid="`select-${item.skuId}`"
              @change="store.dispatchAction('toggle_select', { skuId: item.skuId })"
            />
            <span class="sku-title">{{ item.title }}</span>
          </label>
          <span v-if="item.badge" class="sku-badge">{{ item.badge }}</span>
        </div>

        <div class="sku-meta">
          <span>{{ item.specKey }}</span>
          <span>{{ item.storeName }}</span>
          <span :data-testid="`stock-${item.skuId}`">余 {{ item.available }} 件</span>
        </div>

        <div class="sku-price-row">
          <strong class="sku-price" :data-testid="`price-${item.skuId}`">{{
            money(item.priceCent)
          }}</strong>
          <span
            v-if="item.priceChangedFromCent"
            class="price-drift-tag"
            :data-testid="`price-drift-${item.skuId}`"
          >
            价格变动 {{ money(item.priceChangedFromCent) }} → {{ money(item.priceCent) }}
          </span>
        </div>

        <p v-if="item.stockConflictNote" class="price-drift-tag" :data-testid="`stock-conflict-${item.slotId}`">
          {{ item.stockConflictNote }}
        </p>
        <p v-if="item.reason" class="sku-reason">{{ item.reason }}</p>

        <div class="sku-actions">
          <div class="qty-stepper">
            <button
              type="button"
              class="mini-btn"
              :data-testid="`qty-dec-${item.skuId}`"
              :disabled="item.quantity <= 1"
              @click="store.dispatchAction('set_qty', { skuId: item.skuId, quantity: item.quantity - 1 })"
            >
              -
            </button>
            <span class="qty-val" :data-testid="`qty-val-${item.skuId}`">{{ item.quantity }}</span>
            <button
              type="button"
              class="mini-btn"
              :data-testid="`qty-inc-${item.skuId}`"
              :disabled="item.quantity >= item.available"
              @click="store.dispatchAction('set_qty', { skuId: item.skuId, quantity: item.quantity + 1 })"
            >
              +
            </button>
          </div>

          <button
            type="button"
            class="mini-btn"
            :class="{ 'is-active': item.locked }"
            :data-testid="`lock-${item.skuId}`"
            @click="store.dispatchAction('toggle_lock', { skuId: item.skuId })"
          >
            {{ item.locked ? '已锁定' : '锁定' }}
          </button>

          <button
            type="button"
            class="mini-btn"
            :disabled="item.locked"
            :data-testid="`swap-${item.skuId}`"
            @click="store.dispatchAction('swap_local', { slotId: item.slotId, skuId: item.skuId })"
          >
            换一款(0 LLM)
          </button>

          <button
            v-if="item.swapHistory && item.swapHistory.length > 1"
            type="button"
            class="mini-btn"
            :data-testid="`undo-swap-${item.slotId}`"
            @click="store.dispatchAction('undo_swap', { slotId: item.slotId })"
          >
            撤销换款
          </button>
        </div>
      </article>
    </div>
  </section>
</template>
