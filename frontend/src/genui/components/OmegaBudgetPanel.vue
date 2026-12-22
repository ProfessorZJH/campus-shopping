<script setup lang="ts">
import { computed } from 'vue';
import type { OmegaMessageStore } from '../store/omegaMessageStore';

const props = withDefaults(
  defineProps<{
    title?: string;
    allowAdjust?: boolean;
    store: OmegaMessageStore;
  }>(),
  {
    title: '预算与花费',
    allowAdjust: true,
  },
);

const bd = computed(() => props.store.breakdown.value);
const budgetYuan = computed(() =>
  bd.value.budgetCent ? Math.round(bd.value.budgetCent / 100) : 30,
);
const sliderMaxYuan = computed(() => Math.max(100, Math.ceil((budgetYuan.value * 1.8) / 10) * 10));

function formatYuan(cent: number): string {
  return `¥${(cent / 100).toFixed(2)}`;
}

function onBudgetInput(e: Event) {
  const val = Number((e.target as HTMLInputElement).value);
  if (Number.isFinite(val) && val >= 5) {
    props.store.dispatchAction('set_budget', { budgetCent: Math.round(val * 100) });
  }
}

function stepBudget(deltaYuan: number) {
  const next = Math.max(5, budgetYuan.value + deltaYuan);
  props.store.dispatchAction('set_budget', { budgetCent: next * 100 });
}
</script>

<template>
  <section class="omega-budget-panel" aria-label="预算进度">
    <div class="omega-budget-top">
      <div class="omega-budget-head">
        <span class="omega-budget-title">{{ title }}</span>
        <span class="omega-budget-status" :class="{ 'is-over': bd.overBudget }">
          <template v-if="bd.budgetCent === null">
            当前合计 {{ formatYuan(bd.selectedCent) }}
          </template>
          <template v-else-if="bd.overBudget">
            超出预算 {{ formatYuan(Math.abs(bd.remainingCent || 0)) }}
          </template>
          <template v-else> 剩余可用 {{ formatYuan(bd.remainingCent || 0) }} </template>
        </span>
      </div>
      <div class="omega-budget-nums">
        <strong>{{ formatYuan(bd.selectedCent) }}</strong>
        <span v-if="bd.budgetCent !== null"> / 预算 {{ formatYuan(bd.budgetCent) }}</span>
        <span class="omega-budget-store-note">
          · {{ bd.selectedUnits }} 件 ·
          {{ bd.sameStore ? '同店自提' : `跨 ${bd.merchantCount} 店` }}
        </span>
      </div>
    </div>

    <div
      v-if="bd.budgetCent !== null"
      class="omega-progress-track"
      role="progressbar"
      :aria-valuenow="bd.budgetRatio"
      aria-valuemin="0"
      aria-valuemax="100"
    >
      <div
        class="omega-progress-fill"
        :class="{ 'is-over': bd.overBudget }"
        :style="{ width: `${Math.min(100, bd.budgetRatio)}%` }"
      ></div>
    </div>

    <div v-if="allowAdjust && bd.budgetCent !== null" class="omega-budget-controls">
      <button type="button" class="omega-budget-nudge" @click="stepBudget(-5)">-¥5</button>
      <input
        type="range"
        class="omega-budget-slider"
        min="5"
        :max="sliderMaxYuan"
        step="5"
        :value="budgetYuan"
        aria-label="调整预算上限"
        @input="onBudgetInput"
      />
      <button type="button" class="omega-budget-nudge" @click="stepBudget(5)">+¥5</button>
    </div>
  </section>
</template>
