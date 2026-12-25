<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    id?: string;
    label?: string;
    total?: number;
    completed?: number;
    currentProgress?: number; // 0..100
    unit?: string;
    tone?: string;
    labels?: string[];
  }>(),
  {
    total: 4,
    completed: 0,
    currentProgress: 0,
    unit: '轮',
    tone: 'coral',
  },
);

const count = computed(() => Math.max(1, Math.min(12, Math.round(Number(props.total ?? 4) || 4))));
const doneCount = computed(() =>
  Math.max(0, Math.min(count.value, Math.round(Number(props.completed ?? 0) || 0))),
);
const curPct = computed(() => Math.max(0, Math.min(100, Number(props.currentProgress ?? 0) || 0)));

const segments = computed(() =>
  Array.from({ length: count.value }, (_, i) => {
    let pct = 0;
    let state: 'done' | 'active' | 'pending' = 'pending';
    if (i < doneCount.value) {
      pct = 100;
      state = 'done';
    } else if (i === doneCount.value) {
      pct = curPct.value > 0 ? Math.max(14, curPct.value) : 14;
      state = 'active';
    }
    return {
      idx: i + 1,
      caption:
        Array.isArray(props.labels) && props.labels[i] ? String(props.labels[i]) : String(i + 1),
      pct,
      state,
    };
  }),
);
</script>

<template>
  <div
    class="iui-segprog"
    :class="`tone-${tone || 'coral'}`"
    :data-iui-id="id"
    data-iui-component="SegmentedProgress"
  >
    <div v-if="label" class="iui-segprog__head">
      <span class="iui-segprog__label">{{ label }}</span>
      <span class="iui-segprog__count">{{ doneCount }} / {{ count }} {{ unit }}</span>
    </div>
    <div
      class="iui-segprog__grid"
      :style="{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }"
    >
      <div
        v-for="seg in segments"
        :key="seg.idx"
        class="iui-segprog__item"
        :class="`is-${seg.state}`"
      >
        <div class="iui-segprog__track">
          <div class="iui-segprog__fill" :style="{ width: `${seg.pct}%` }"></div>
        </div>
        <span class="iui-segprog__cap">{{ seg.caption }}</span>
      </div>
    </div>
  </div>
</template>
