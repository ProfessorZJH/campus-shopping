<script setup lang="ts">
import { computed } from 'vue';
import type { OmegaMessageStore } from '../store/omegaMessageStore';

const props = withDefaults(
  defineProps<{
    confirmLabel?: string;
    showSameStoreToggle?: boolean;
    followups?: string[];
    store: OmegaMessageStore;
    confirming?: boolean;
    activeOwner?: boolean;
  }>(),
  {
    confirmLabel: '确认方案并加入购物车',
    showSameStoreToggle: false,
    followups: () => [],
    confirming: false,
    activeOwner: true,
  },
);

const st = computed(() => props.store.state.value);
const bd = computed(() => props.store.breakdown.value);
const isConfirmed = computed(() => st.value.authority.proposalStatus === 'CONFIRMED');
const isExpired = computed(() => st.value.authority.proposalStatus === 'EXPIRED');
const hasSelectableProposal = computed(
  () => Boolean(st.value.authority.proposalId) && bd.value.selectedSlotCount > 0,
);

const confirmDisabled = computed(
  () =>
    !props.activeOwner ||
    st.value.streaming ||
    !st.value.authority.commitReady ||
    !hasSelectableProposal.value ||
    isConfirmed.value ||
    isExpired.value ||
    props.confirming,
);

const ctaText = computed(() => {
  if (st.value.streaming || !st.value.authority.commitReady) return '正在核验报价与库存...';
  if (props.confirming) return '正在加入购物车...';
  if (isConfirmed.value) return '已确认加入购物车';
  if (isExpired.value) return '方案已过期，请重新生成';
  return `${props.confirmLabel}（¥${(bd.value.selectedCent / 100).toFixed(2)}）`;
});

function onConfirm() {
  if (confirmDisabled.value) return;
  props.store.dispatchAction('confirm_proposal', {});
}

function onToggleSameStore() {
  props.store.dispatchAction('toggle_setting', { setting: 'sameStoreOnly' });
}

function onFollowup(q: string) {
  props.store.dispatchAction('ask_followup', { prompt: q });
}
</script>

<template>
  <footer class="omega-action-bar">
    <div v-if="st.slotOrder.length > 0" class="omega-action-main">
      <button
        type="button"
        class="omega-confirm-btn"
        :class="{ 'is-confirmed': isConfirmed }"
        :disabled="confirmDisabled"
        data-testid="omega-confirm-btn"
        @click="onConfirm"
      >
        {{ ctaText }}
      </button>

      <label v-if="showSameStoreToggle" class="omega-inline-toggle">
        <input type="checkbox" :checked="st.sameStoreOnly" @change="onToggleSameStore" />
        <span>优先同店自提</span>
      </label>

      <span class="omega-action-hint">确认后仅加入购物车，不会自动下单或付款</span>
    </div>

    <p v-if="st.lastFeedback" class="omega-action-feedback" role="status">
      {{ st.lastFeedback }}
    </p>

    <div v-if="followups && followups.length > 0" class="omega-followup-list">
      <button
        v-for="(q, idx) in followups"
        :key="`${q}-${idx}`"
        type="button"
        class="omega-followup-chip"
        @click="onFollowup(q)"
      >
        {{ q }}
      </button>
    </div>
  </footer>
</template>
