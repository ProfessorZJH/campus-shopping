<script setup lang="ts">
import { computed } from 'vue';
import type { SafePropValue } from '../../protocol/index.ts';

type SegOption = string | { label: string; value: string };

const props = withDefaults(
  defineProps<{
    id?: string;
    label?: string;
    value?: string | number;
    options?: SegOption[];
    disabled?: boolean;
    size?: 'sm' | 'md';
    fullWidth?: boolean;
    eventId?: string;
  }>(),
  {
    options: () => [],
    disabled: false,
    size: 'md',
    fullWidth: false,
  },
);

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

const normalizedOptions = computed(() =>
  (props.options || []).map((opt) =>
    typeof opt === 'string'
      ? { label: opt, value: opt }
      : {
          label: String(opt?.label ?? opt?.value ?? ''),
          value: String(opt?.value ?? opt?.label ?? ''),
        },
  ),
);

const activeIndex = computed(() => {
  const cur = String(props.value ?? '');
  const idx = normalizedOptions.value.findIndex((o) => o.value === cur);
  return idx >= 0 ? idx : 0;
});

const thumbStyle = computed(() => {
  const count = Math.max(1, normalizedOptions.value.length);
  return {
    width: `calc((100% - 6px) / ${count})`,
    transform: `translateX(${activeIndex.value * 100}%)`,
  };
});

function selectOption(val: string) {
  if (props.disabled || !props.eventId) return;
  if (String(props.value ?? '') === val) return;
  emit('dispatch', props.eventId, val);
}
</script>

<template>
  <div :id="id" class="iui-segmented-wrap" :class="{ 'is-full': fullWidth }">
    <span v-if="label" class="iui-control-label">{{ label }}</span>
    <div
      class="iui-segmented"
      :class="[`iui-segmented-${size}`, { 'is-full': fullWidth, 'is-disabled': disabled }]"
      role="tablist"
    >
      <span
        v-if="normalizedOptions.length > 0"
        class="iui-segmented-thumb"
        :style="thumbStyle"
        aria-hidden="true"
      />
      <button
        v-for="opt in normalizedOptions"
        :key="opt.value"
        type="button"
        role="tab"
        class="iui-segmented-btn"
        :class="{ 'is-active': opt.value === String(value ?? '') }"
        :aria-selected="opt.value === String(value ?? '')"
        :disabled="disabled"
        @click="selectOption(opt.value)"
      >
        {{ opt.label }}
      </button>
    </div>
  </div>
</template>
