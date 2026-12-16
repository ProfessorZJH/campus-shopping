<script setup lang="ts">
import { computed } from 'vue';
import { computeBudgetProgress, computeLiveBudgetBreakdown } from '../../services/guide-helpers';
import type { GenUiBlock } from './types';

const props = withDefaults(
  defineProps<{
    block: GenUiBlock;
    activeOwner?: boolean;
    displayItems?: any[];
    selectedIds?: string[];
    itemQuantities?: Record<string, number>;
    liveTotalCent?: number;
    liveBudgetMaxCent?: number | null;
  }>(),
  {
    activeOwner: false,
    displayItems: () => [],
    selectedIds: () => [],
    itemQuantities: () => ({}),
    liveTotalCent: undefined,
    liveBudgetMaxCent: null,
  },
);

const blockProps = computed(() => props.block.props || {});

const effectiveBudgetCent = computed(() => {
  const fromBlock = Number(blockProps.value.budgetMaxCent || 0);
  if (Number.isFinite(fromBlock) && fromBlock > 0) return fromBlock;
  const fromLive = Number(props.liveBudgetMaxCent || 0);
  return Number.isFinite(fromLive) && fromLive > 0 ? fromLive : 0;
});

const hasLiveCanvasItems = computed(() =>
  Boolean(props.activeOwner && Array.isArray(props.displayItems) && props.displayItems.length > 0),
);

const liveBreakdown = computed(() =>
  computeLiveBudgetBreakdown({
    items: props.displayItems,
    selectedIds: props.selectedIds,
    itemQuantities: props.itemQuantities,
    budgetMaxCent: effectiveBudgetCent.value,
  }),
);

const liveUsedCent = computed(() => {
  if (hasLiveCanvasItems.value) {
    return liveBreakdown.value.usedCent;
  }
  if (props.activeOwner && typeof props.liveTotalCent === 'number' && props.liveTotalCent >= 0) {
    return props.liveTotalCent;
  }
  const fromBlock = Number(blockProps.value.selectedCent || 0);
  return Number.isFinite(fromBlock) && fromBlock >= 0 ? fromBlock : 0;
});

const progress = computed(() =>
  computeBudgetProgress(liveUsedCent.value, effectiveBudgetCent.value),
);

const livePercent = computed(() => progress.value.ratio);

const liveBreakdownItems = computed(() => {
  if (hasLiveCanvasItems.value) {
    return liveBreakdown.value.items;
  }
  const raw = blockProps.value.items;
  return Array.isArray(raw) ? raw.filter((i) => i && typeof i === 'object') : [];
});

function money(cent?: number | null): string {
  const n = Number(cent || 0);
  return Number.isFinite(n) ? `¥${(n / 100).toFixed(2)}` : '¥0.00';
}
</script>

<template>
  <section
    v-if="progress.active"
    class="genui-budget-card"
    :class="{ 'is-over': progress.overBudget }"
    aria-label="实时预算核验进度"
  >
    <header class="genui-budget-head">
      <div class="genui-widget-title">
        <span class="genui-widget-badge is-live">实时核价 · 预算条</span>
        <strong>{{ blockProps.title || '预算实时核验' }}</strong>
      </div>
      <span class="genui-budget-numbers">
        已选 <b>{{ money(progress.selectedCent) }}</b> / 预算 {{ money(progress.budgetCent) }}
      </span>
    </header>

    <div
      class="genui-budget-track"
      role="progressbar"
      :aria-valuenow="livePercent"
      aria-valuemin="0"
      aria-valuemax="100"
    >
      <div class="genui-budget-fill" :style="{ width: livePercent + '%' }"></div>
    </div>

    <div class="genui-budget-foot">
      <span v-if="!progress.overBudget" class="genui-budget-status is-ok">
        预算内可控 · 结余 {{ money(progress.remainingCent) }}
      </span>
      <span v-else class="genui-budget-status is-over">
        超出预算 {{ money(Math.abs(progress.remainingCent)) }}，可取消勾选或换更实惠款式
      </span>
      <span class="genui-budget-ratio">{{ livePercent }}%</span>
    </div>

    <div v-if="liveBreakdownItems.length" class="genui-budget-pills">
      <span v-for="item in liveBreakdownItems" :key="item.skuId" class="genui-budget-pill">
        <em>{{ item.title }}</em>
        <small v-if="Number(item.quantity || 1) > 1">×{{ item.quantity }}</small>
        <b>{{ money(item.subtotalCent ?? item.priceCent) }}</b>
      </span>
    </div>
  </section>
</template>
