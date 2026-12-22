<script setup lang="ts">
import { computed } from 'vue';
import type { OmegaMessageStore } from '../store/omegaMessageStore';

const props = withDefaults(
  defineProps<{
    slotId: string;
    store: OmegaMessageStore;
    compact?: boolean;
    showActions?: boolean;
    disabled?: boolean;
  }>(),
  {
    compact: false,
    showActions: true,
    disabled: false,
  },
);

const slot = computed(() => props.store.state.value.slots[props.slotId] || null);
const item = computed(() => props.store.getItemForSlot(props.slotId));

const priceText = computed(() => (item.value ? `¥${(item.value.priceCent / 100).toFixed(2)}` : ''));
const subtotalText = computed(() =>
  item.value && slot.value
    ? `¥${((item.value.priceCent * slot.value.quantity) / 100).toFixed(2)}`
    : '',
);
const stockLabel = computed(() => {
  if (!item.value) return '';
  if (!item.value.tradable || item.value.available <= 0) return '暂时缺货';
  return item.value.available >= 10 ? '现货充足' : `仅剩 ${item.value.available} 件`;
});
const isLocked = computed(() => Boolean(slot.value?.locked));
const isSelected = computed(() => Boolean(slot.value?.selected));
const isConfirmed = computed(
  () => props.store.state.value.authority.proposalStatus === 'CONFIRMED',
);
const controlsDisabled = computed(
  () => props.disabled || isConfirmed.value || !item.value?.tradable,
);

function onToggleSelect() {
  if (controlsDisabled.value) return;
  props.store.dispatchAction('toggle_select', { slotId: props.slotId });
}

function onChangeQty(delta: number) {
  if (controlsDisabled.value || !slot.value) return;
  props.store.dispatchAction('set_qty', {
    slotId: props.slotId,
    quantity: slot.value.quantity + delta,
  });
}

function onToggleLock() {
  if (controlsDisabled.value) return;
  props.store.dispatchAction('toggle_lock', { slotId: props.slotId });
}

function onReplace() {
  if (controlsDisabled.value || isLocked.value) return;
  props.store.dispatchAction('replace_slot', { slotId: props.slotId });
}

function onOpenDetail() {
  if (!item.value) return;
  props.store.dispatchAction('open_detail', { skuId: item.value.skuId });
}
</script>

<template>
  <article
    v-if="slot && item"
    class="omega-product-card"
    :class="{
      'is-compact': compact,
      'is-unchecked': !isSelected,
      'is-locked': isLocked,
      'is-oos': !item.tradable,
    }"
    :data-slot-id="slot.slotId"
    :data-sku-id="item.skuId"
  >
    <div class="omega-product-media" @click="onOpenDetail">
      <img
        v-if="item.imageUrl"
        :src="item.imageUrl"
        :alt="item.title"
        class="omega-product-img"
        loading="lazy"
      />
      <div v-else class="omega-product-placeholder" aria-hidden="true">
        <span>{{ (item.categoryName || item.title || '优').slice(0, 2) }}</span>
      </div>
      <span v-if="slot.badge" class="omega-product-badge">{{ slot.badge }}</span>
    </div>

    <div class="omega-product-body">
      <div class="omega-product-head">
        <label class="omega-select-wrap">
          <input
            type="checkbox"
            class="omega-checkbox"
            :checked="isSelected"
            :disabled="controlsDisabled"
            :aria-label="`选择 ${item.title}`"
            @change="onToggleSelect"
          />
          <span class="omega-product-title" @click.prevent="onOpenDetail">{{ item.title }}</span>
        </label>
      </div>

      <div class="omega-product-meta">
        <span v-if="item.specKey" class="omega-meta-chip">{{ item.specKey }}</span>
        <span class="omega-meta-store">{{ item.storeName }}</span>
        <span
          class="omega-meta-stock"
          :class="{ 'is-low': item.available > 0 && item.available < 10 }"
        >
          {{ stockLabel }}
        </span>
      </div>

      <p v-if="slot.reason" class="omega-product-reason">{{ slot.reason }}</p>

      <div class="omega-product-footer">
        <div class="omega-price-block">
          <strong class="omega-price">{{ priceText }}</strong>
          <span v-if="slot.quantity > 1" class="omega-subtotal">小计 {{ subtotalText }}</span>
        </div>

        <div v-if="showActions" class="omega-card-controls">
          <div class="omega-qty-stepper" role="group" :aria-label="`${item.title} 数量调整`">
            <button
              type="button"
              class="omega-step-btn"
              aria-label="减少数量"
              :disabled="controlsDisabled || slot.quantity <= 1"
              @click="onChangeQty(-1)"
            >
              -
            </button>
            <span class="omega-qty-num">{{ slot.quantity }}</span>
            <button
              type="button"
              class="omega-step-btn"
              aria-label="增加数量"
              :disabled="controlsDisabled || slot.quantity >= item.available"
              @click="onChangeQty(1)"
            >
              +
            </button>
          </div>

          <button
            type="button"
            class="omega-chip-action"
            :class="{ 'is-active': isLocked }"
            :disabled="controlsDisabled"
            :aria-pressed="isLocked"
            @click="onToggleLock"
          >
            {{ isLocked ? '已锁定' : '锁定' }}
          </button>

          <button
            type="button"
            class="omega-chip-action"
            :disabled="controlsDisabled || isLocked"
            @click="onReplace"
          >
            换一款
          </button>
        </div>
      </div>
    </div>
  </article>
</template>
