<script setup lang="ts">
import type { ScopedMessageStore } from '../shared/messageStore';

const props = defineProps<{
  confirmLabel?: string;
  showSameStoreToggle?: boolean;
  followups?: string[];
  store: ScopedMessageStore;
}>();
</script>

<template>
  <div class="eval-widget eval-action-bar" data-testid="action-bar">
    <div class="action-primary-row">
      <button
        type="button"
        class="primary-btn"
        data-testid="confirm-cart-btn"
        :disabled="store.breakdown.value.selectedCount <= 0"
        @click="store.dispatchAction('confirm_cart', {})"
      >
        {{ confirmLabel || '确认方案并加入购物车' }}（¥{{
          (store.breakdown.value.selectedCent / 100).toFixed(2)
        }}）
      </button>

      <label v-if="showSameStoreToggle !== false" class="same-store-toggle">
        <input
          type="checkbox"
          :checked="store.state.value.sameStoreOnly"
          data-testid="same-store-toggle"
          @change="store.dispatchAction('toggle_same_store', {})"
        />
        <span>仅限同店自提</span>
      </label>

      <span v-if="store.state.value.lastConfirmMessage" class="confirm-status" data-testid="confirm-status">
        {{ store.state.value.lastConfirmMessage }}
      </span>
    </div>

    <div v-if="followups && followups.length > 0" class="followup-row">
      <button
        v-for="(q, idx) in followups.slice(0, 4)"
        :key="idx"
        type="button"
        class="chip-btn"
        @click="store.dispatchAction('ask_followup', { prompt: q })"
      >
        {{ q }}
      </button>
    </div>
  </div>
</template>
