<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import type { OmegaMessageStore } from '../store/omegaMessageStore';
import {
  OMEGA_HIGHLIGHT_KEY,
  OMEGA_SEGMENT_COLORS,
  splitPriceParts,
  useSmoothNumber,
} from './omegaUiHelpers';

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

const highlight = inject(OMEGA_HIGHLIGHT_KEY, null);
const isDragging = ref(false);

const bd = computed(() => props.store.breakdown.value);
const budgetYuan = computed(() =>
  bd.value.budgetCent ? Math.round(bd.value.budgetCent / 100) : 30,
);
const sliderMinYuan = 5;
const sliderMaxYuan = computed(() =>
  Math.max(100, Math.ceil((budgetYuan.value * 1.8) / 10) * 10),
);
const sliderPercent = computed(() => {
  const span = Math.max(1, sliderMaxYuan.value - sliderMinYuan);
  return Math.max(0, Math.min(100, ((budgetYuan.value - sliderMinYuan) / span) * 100));
});

const ticks = computed(() => {
  const max = sliderMaxYuan.value;
  return [
    sliderMinYuan,
    Math.round(max * 0.25),
    Math.round(max * 0.5),
    Math.round(max * 0.75),
    max,
  ];
});

const { display: smoothSelectedCent, pulsing: selectedPulsing } = useSmoothNumber(
  () => bd.value.selectedCent,
  260,
);
const { display: smoothRemainingCent } = useSmoothNumber(
  () => bd.value.remainingCent ?? 0,
  260,
);
const { display: smoothPerPersonCent } = useSmoothNumber(
  () => bd.value.perPersonCent ?? 0,
  260,
);

const selectedPrice = computed(() => splitPriceParts(smoothSelectedCent.value));

/** 预算警戒分级：normal（绿）→ warn（≥85% 琥珀）→ over（超额 绯红） */
const healthTone = computed<'normal' | 'warn' | 'over'>(() => {
  if (bd.value.budgetCent === null) return 'normal';
  if (bd.value.overBudget) return 'over';
  if (bd.value.budgetRatio >= 85) return 'warn';
  return 'normal';
});

const sliderVars = computed(() => {
  if (healthTone.value === 'over') {
    return { '--slider-color': '#dc2626', '--slider-halo': 'rgba(220, 38, 38, 0.2)' };
  }
  if (healthTone.value === 'warn') {
    return { '--slider-color': '#d97706', '--slider-halo': 'rgba(217, 119, 6, 0.2)' };
  }
  return { '--slider-color': '#10a37f', '--slider-halo': 'rgba(16, 163, 127, 0.2)' };
});

interface BudgetSegment {
  slotId: string;
  skuId: string;
  title: string;
  amountCent: number;
  widthPct: number;
  sharePct: number;
  color: string;
}

/** 基于当前真实选中槽位计算“已选商品占比”多色微堆叠分段，悬停/点击高亮对应商品卡片。 */
const segments = computed<BudgetSegment[]>(() => {
  const s = props.store.state.value;
  const totalBudget = bd.value.budgetCent;
  const totalSelected = bd.value.selectedCent;
  const denom = totalBudget && totalBudget > 0 ? Math.max(totalBudget, totalSelected) : totalSelected;
  if (denom <= 0) return [];

  const result: BudgetSegment[] = [];
  let colorIdx = 0;
  for (const sid of s.slotOrder) {
    const slot = s.slots[sid];
    if (!slot || !slot.selected || !slot.selectable) continue;
    const item = s.authority.itemsBySku[slot.currentSkuId];
    if (!item || !item.tradable) continue;
    const amountCent = item.priceCent * slot.quantity;
    if (amountCent <= 0) continue;
    result.push({
      slotId: slot.slotId,
      skuId: item.skuId,
      title: item.title,
      amountCent,
      widthPct: Math.max(2, (amountCent / denom) * 100),
      sharePct: Math.round((amountCent / Math.max(1, totalSelected)) * 100),
      color: OMEGA_SEGMENT_COLORS[colorIdx % OMEGA_SEGMENT_COLORS.length],
    });
    colorIdx += 1;
  }
  return result;
});

const activeHighlightId = computed(
  () => highlight?.hoveredSlotId.value || highlight?.pinnedSlotId.value || null,
);

function formatYuan(cent: number): string {
  return splitPriceParts(cent).formatted;
}

function onBudgetInput(e: Event) {
  const val = Number((e.target as HTMLInputElement).value);
  if (Number.isFinite(val) && val >= sliderMinYuan) {
    props.store.dispatchAction('set_budget', { budgetCent: Math.round(val * 100) });
  }
}

function stepBudget(deltaYuan: number) {
  const next = Math.max(sliderMinYuan, budgetYuan.value + deltaYuan);
  props.store.dispatchAction('set_budget', { budgetCent: next * 100 });
}

function onSegEnter(slotId: string) {
  highlight?.setHovered(slotId);
}

function onSegLeave(slotId: string) {
  if (highlight?.hoveredSlotId.value === slotId) {
    highlight.setHovered(null);
  }
}

function onSegClick(slotId: string) {
  highlight?.togglePinned(slotId);
  if (typeof document !== 'undefined') {
    const el = document.querySelector(`[data-slot-id="${slotId}"]`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }
}
</script>

<template>
  <section
    class="omega-budget-panel"
    :class="`is-${healthTone}`"
    aria-label="预算进度"
  >
    <div class="omega-budget-top">
      <div class="omega-budget-title-col">
        <div class="omega-budget-head">
          <span class="omega-budget-title">{{ title }}</span>
          <span class="omega-budget-status" :class="`is-${healthTone}`">
            <template v-if="bd.budgetCent === null">
              当前合计 {{ formatYuan(smoothSelectedCent) }}
            </template>
            <template v-else-if="bd.overBudget">
              超出 {{ formatYuan(Math.abs(smoothRemainingCent)) }}
            </template>
            <template v-else>
              剩余 {{ formatYuan(smoothRemainingCent) }}
            </template>
          </span>
        </div>

        <div class="omega-budget-meta-row">
          <span
            v-if="bd.headcount && bd.perPersonCent !== null"
            class="omega-budget-pill omega-budget-per-person"
          >
            {{ bd.headcount }} 人 · 人均 {{ formatYuan(smoothPerPersonCent) }}
          </span>
          <span class="omega-budget-pill">
            {{ bd.selectedProductCount }} 款 · {{ bd.selectedUnits }} 件
          </span>
          <span class="omega-budget-pill">
            {{ bd.sameStore ? '同店自提' : `跨 ${bd.merchantCount} 店` }}
          </span>
        </div>
      </div>

      <div class="omega-budget-figure">
        <strong
          class="omega-price-rich is-panel"
          :class="{ 'is-over': bd.overBudget, 'omega-is-pulsing': selectedPulsing }"
        >
          <span class="omega-yen">¥</span>
          <span class="omega-price-int">{{ selectedPrice.intPart }}</span>
          <span class="omega-price-dec">.{{ selectedPrice.decPart }}</span>
        </strong>
        <span v-if="bd.budgetCent !== null" class="omega-budget-cap">
          / 预算 {{ formatYuan(bd.budgetCent) }}
        </span>
      </div>
    </div>

    <!-- 已选商品占比多色微堆叠预算条 -->
    <div v-if="bd.budgetCent !== null || segments.length > 0" class="omega-stackbar-wrap">
      <div
        class="omega-stackbar-track"
        role="progressbar"
        :aria-valuenow="bd.budgetRatio"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-label="`预算已使用 ${bd.budgetRatio}%`"
      >
        <button
          v-for="seg in segments"
          :key="seg.slotId"
          type="button"
          class="omega-stackbar-seg"
          :class="{
            'is-active': activeHighlightId === seg.slotId,
            'is-dimmed': activeHighlightId !== null && activeHighlightId !== seg.slotId,
          }"
          :style="{ width: `${seg.widthPct}%`, backgroundColor: seg.color }"
          :title="`${seg.title}：${formatYuan(seg.amountCent)}（占已选 ${seg.sharePct}%）`"
          @pointerenter="onSegEnter(seg.slotId)"
          @pointerleave="onSegLeave(seg.slotId)"
          @click="onSegClick(seg.slotId)"
        ></button>
        <div
          v-if="bd.overBudget"
          class="omega-stackbar-over"
          aria-hidden="true"
        ></div>
      </div>

      <div v-if="segments.length > 0" class="omega-stackbar-legend">
        <button
          v-for="seg in segments"
          :key="`leg-${seg.slotId}`"
          type="button"
          class="omega-legend-chip"
          :class="{ 'is-active': activeHighlightId === seg.slotId }"
          @pointerenter="onSegEnter(seg.slotId)"
          @pointerleave="onSegLeave(seg.slotId)"
          @click="onSegClick(seg.slotId)"
        >
          <span class="omega-legend-dot" :style="{ backgroundColor: seg.color }"></span>
          <span class="omega-legend-name">{{ seg.title }}</span>
          <span class="omega-legend-val">{{ formatYuan(seg.amountCent) }}</span>
        </button>
      </div>
    </div>

    <!-- 金融级渐变填充轨 + 实时悬浮金额气泡 + 分段刻度滑杆 -->
    <div v-if="allowAdjust && bd.budgetCent !== null" class="omega-budget-controls">
      <button type="button" class="omega-budget-nudge" @click="stepBudget(-5)">-¥5</button>

      <div
        class="omega-slider-stage"
        :class="{ 'is-dragging': isDragging }"
        :style="sliderVars"
      >
        <span
          class="omega-slider-bubble"
          :class="`is-${healthTone}`"
          :style="{ left: `${sliderPercent}%` }"
          aria-hidden="true"
        >
          ¥{{ budgetYuan }}
        </span>
        <div class="omega-slider-rail">
          <div
            class="omega-slider-fill"
            :class="`is-${healthTone}`"
            :style="{ width: `${sliderPercent}%` }"
          ></div>
          <input
            type="range"
            class="omega-budget-slider"
            :min="sliderMinYuan"
            :max="sliderMaxYuan"
            step="5"
            :value="budgetYuan"
            aria-label="调整预算上限"
            @input="onBudgetInput"
            @pointerdown="isDragging = true"
            @pointerup="isDragging = false"
            @pointercancel="isDragging = false"
            @blur="isDragging = false"
          />
        </div>
        <div class="omega-slider-ticks" aria-hidden="true">
          <span v-for="(tick, ti) in ticks" :key="ti" class="omega-slider-tick">
            ¥{{ tick }}
          </span>
        </div>
      </div>

      <button type="button" class="omega-budget-nudge" @click="stepBudget(5)">+¥5</button>
    </div>
  </section>
</template>
