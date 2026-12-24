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
const sel = computed(() => props.store.selection.value);
const isConfirmed = computed(() => st.value.authority.proposalStatus === 'CONFIRMED');
const isExpired = computed(() => st.value.authority.proposalStatus === 'EXPIRED');

const confirmDisabled = computed(
  () => !props.activeOwner || !sel.value.canConfirm || props.confirming,
);

const showRequoteBtn = computed(
  () =>
    props.activeOwner &&
    !st.value.streaming &&
    sel.value.requiresRequote &&
    !sel.value.hasStockConflict &&
    !sel.value.hasUnavailable &&
    sel.value.selectedSkuIds.length > 0 &&
    !isConfirmed.value,
);

const ctaText = computed(() => {
  if (st.value.streaming || !st.value.authority.commitReady) return '正在核验报价与库存...';
  if (props.confirming) return '正在加入购物车...';
  if (isConfirmed.value) return '已确认加入购物车';
  if (isExpired.value) return '方案已过期，请重新生成';
  if (sel.value.selectedSkuIds.length === 0) return '请先勾选商品后再加购';
  if (sel.value.hasUnavailable) return '所选含缺货商品，暂不可提交';
  if (sel.value.hasStockConflict) return '所选合计超库存，请调减数量';
  if (sel.value.requiresRequote) return '所选含提案外商品，需重新核价';
  if (!props.activeOwner) return '历史方案（请确认最新方案）';
  return `${props.confirmLabel}（¥${(sel.value.selectedCent / 100).toFixed(2)}）`;
});

const statusBanner = computed(() => {
  if (st.value.lastFeedback) return st.value.lastFeedback;
  if (!st.value.streaming && st.value.authority.commitReady && !isConfirmed.value && !isExpired.value) {
    if (sel.value.hasStockConflict || sel.value.hasUnavailable || sel.value.requiresRequote) {
      return sel.value.blockingMessage;
    }
  }
  return '';
});

function onConfirm() {
  if (confirmDisabled.value) return;
  props.store.dispatchAction('confirm_proposal', {});
}

function onRequote() {
  if (!showRequoteBtn.value || props.confirming) return;
  props.store.dispatchAction('requote_selection', {});
}

function onToggleSameStore() {
  props.store.dispatchAction('toggle_setting', { setting: 'sameStoreOnly' });
}

function onFollowup(q: string) {
  props.store.dispatchAction('ask_followup', { prompt: q });
}
</script>

<template>
  <footer
    class="omega-action-bar"
    :data-proposal-id="st.authority.proposalId || ''"
    :data-proposal-revision="st.authority.proposalRevision || ''"
    :data-selected-skus="sel.selectedSkuIds.join(',')"
    :data-selected-total-cent="sel.selectedCent"
    :data-selected-units="sel.selectedUnits"
    :data-can-confirm="String(!confirmDisabled)"
    :data-requires-requote="String(sel.requiresRequote)"
    :data-stock-conflict="String(sel.hasStockConflict)"
  >
    <div v-if="st.slotOrder.length > 0" class="omega-action-main">
      <button
        type="button"
        class="omega-confirm-btn"
        :class="{
          'is-confirmed': isConfirmed,
          'is-blocked': sel.requiresRequote || sel.hasStockConflict || sel.hasUnavailable,
        }"
        :disabled="confirmDisabled"
        data-testid="omega-confirm-btn"
        @click="onConfirm"
      >
        <svg
          v-if="isConfirmed"
          class="omega-ico"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M20 6 9 17l-5-5" />
        </svg>
        <svg
          v-else-if="!confirmDisabled"
          class="omega-ico"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="21" r="1" />
          <circle cx="19" cy="21" r="1" />
          <path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12" />
        </svg>
        <span>{{ ctaText }}</span>
      </button>

      <button
        v-if="showRequoteBtn"
        type="button"
        class="omega-requote-btn"
        data-testid="omega-requote-btn"
        @click="onRequote"
      >
        <svg
          class="omega-ico"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.85"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
          <path d="M21 3v5h-5" />
          <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
          <path d="M8 16H3v5" />
        </svg>
        <span>按当前选择重新核价（¥{{ (sel.selectedCent / 100).toFixed(2) }}）</span>
      </button>

      <label
        v-if="showSameStoreToggle"
        class="omega-switch"
        :class="{ 'is-on': st.sameStoreOnly }"
      >
        <input
          type="checkbox"
          class="omega-native-input"
          :checked="st.sameStoreOnly"
          aria-label="优先同店自提"
          @change="onToggleSameStore"
        />
        <span class="omega-switch-track" aria-hidden="true">
          <span class="omega-switch-thumb"></span>
        </span>
        <span class="omega-switch-label">优先同店自提</span>
      </label>

      <span class="omega-action-hint">确认后仅加入购物车，不会自动下单或付款</span>
    </div>

    <p
      v-if="statusBanner"
      class="omega-action-feedback"
      :class="{
        'is-conflict': sel.hasStockConflict || sel.hasUnavailable,
        'is-requote': sel.requiresRequote && !sel.hasStockConflict,
      }"
      role="status"
      data-testid="omega-selection-status"
    >
      <svg
        class="omega-ico-sm"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.85"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path
          v-if="sel.hasStockConflict || sel.hasUnavailable"
          d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"
        />
        <circle v-else cx="12" cy="12" r="9" />
        <path d="M12 9v4" />
        <path d="M12 17h.01" />
      </svg>
      <span>{{ statusBanner }}</span>
    </p>

    <div v-if="followups && followups.length > 0" class="omega-followup-list">
      <button
        v-for="(q, idx) in followups"
        :key="`${q}-${idx}`"
        type="button"
        class="omega-followup-chip"
        @click="onFollowup(q)"
      >
        <span>{{ q }}</span>
        <svg
          class="omega-ico-sm"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.75"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M5 12h14" />
          <path d="m12 5 7 7-7 7" />
        </svg>
      </button>
    </div>
  </footer>
</template>
