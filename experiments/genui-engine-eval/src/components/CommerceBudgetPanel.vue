<script setup lang="ts">
import { computed } from 'vue';
import GenUiBudgetMeterBlock from '@campus/components/genui/GenUiBudgetMeterBlock.vue';
import type { ScopedMessageStore } from '../shared/messageStore';

const props = defineProps<{
  title?: string;
  allowSlider?: boolean;
  store: ScopedMessageStore;
}>();

const budgetCent = computed(() => props.store.state.value.budgetCent ?? 0);
const budgetYuan = computed(() => Math.round(budgetCent.value / 100));
const breakdown = computed(() => props.store.breakdown.value);

const meterBlock = computed(() => ({
  id: 'eval-budget-meter',
  kind: 'ui' as const,
  component: 'budget_meter',
  status: 'hydrated',
  props: {
    title: props.title || '预算实时核验',
    budgetMaxCent: budgetCent.value || 3000,
    selectedCent: breakdown.value.selectedCent,
    items: props.store.state.value.items,
  },
}));

function onBudgetInput(event: Event) {
  const yuan = Number((event.target as HTMLInputElement).value || 0);
  props.store.dispatchAction('set_budget', { budgetCent: Math.max(500, yuan * 100) });
}
</script>

<template>
  <div class="eval-widget eval-budget-panel" data-testid="budget-panel">
    <div v-if="allowSlider !== false" class="budget-slider-row">
      <label class="budget-slider-label">
        动态预算调节（0 LLM 本地计算）：
        <strong data-testid="budget-yuan-val">¥{{ budgetYuan || 30 }}</strong>
      </label>
      <input
        type="range"
        min="5"
        max="150"
        step="5"
        :value="budgetYuan || 30"
        data-testid="budget-slider"
        @input="onBudgetInput"
      />
      <span class="budget-delta" :class="{ 'is-over': breakdown.overBudget }" data-testid="live-remaining">
        {{
          breakdown.overBudget
            ? `超预算 ¥${(Math.abs(breakdown.remainingCent ?? 0) / 100).toFixed(2)}`
            : `剩余 ¥${((breakdown.remainingCent ?? 0) / 100).toFixed(2)}`
        }}
      </span>
    </div>

    <GenUiBudgetMeterBlock
      :block="meterBlock"
      :active-owner="true"
      :display-items="store.state.value.items"
      :selected-ids="store.selectedIds.value"
      :item-quantities="store.itemQuantities.value"
      :live-total-cent="breakdown.selectedCent"
      :live-budget-max-cent="budgetCent || 3000"
    />
  </div>
</template>
