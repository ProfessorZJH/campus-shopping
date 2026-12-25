<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

interface TabOption {
  label: string;
  value: string;
}

const props = defineProps<{
  id?: string;
  label?: string;
  value?: string;
  options?: Array<string | TabOption>;
  disabled?: boolean;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload: string): void;
}>();

const normalized = computed<TabOption[]>(() =>
  Array.isArray(props.options)
    ? props.options.map((o) =>
        typeof o === 'string'
          ? { label: o, value: o }
          : {
              label: String(o?.label ?? o?.value ?? ''),
              value: String(o?.value ?? o?.label ?? ''),
            },
      )
    : [],
);

const barRef = ref<HTMLElement | null>(null);
const btnRefs = ref<HTMLElement[]>([]);
const pillLeft = ref(0);
const pillWidth = ref(0);
const pillReady = ref(false);
let ro: ResizeObserver | null = null;

const activeIdx = computed(() => {
  const idx = normalized.value.findIndex((o) => o.value === props.value);
  return idx >= 0 ? idx : 0;
});

function setBtnRef(el: unknown, idx: number) {
  if (el instanceof HTMLElement) btnRefs.value[idx] = el;
}

function measure() {
  const btn = btnRefs.value[activeIdx.value];
  if (!btn) {
    pillReady.value = false;
    return;
  }
  pillLeft.value = btn.offsetLeft;
  pillWidth.value = btn.offsetWidth;
  pillReady.value = pillWidth.value > 0;
}

watch([activeIdx, () => normalized.value.length], async () => {
  await nextTick();
  measure();
});

onMounted(() => {
  nextTick(() => {
    measure();
    if (typeof ResizeObserver !== 'undefined' && barRef.value) {
      ro = new ResizeObserver(measure);
      ro.observe(barRef.value);
    }
  });
});

onBeforeUnmount(() => {
  ro?.disconnect();
  ro = null;
});

function selectTab(val: string) {
  if (props.disabled || !props.eventId) return;
  emit('dispatch', props.eventId, val);
}
</script>

<template>
  <div class="iui-tabs-wrap" :data-iui-id="id" data-iui-component="Tabs">
    <span v-if="label" class="iui-field-label">{{ label }}</span>
    <div ref="barRef" class="iui-tabs" role="tablist">
      <span
        v-if="pillReady"
        class="iui-tabs__indicator"
        :style="{ transform: `translateX(${pillLeft}px)`, width: `${pillWidth}px` }"
        aria-hidden="true"
      ></span>
      <button
        v-for="(opt, idx) in normalized"
        :key="opt.value"
        :ref="(el) => setBtnRef(el, idx)"
        type="button"
        role="tab"
        class="iui-tabs__btn"
        :class="{ 'is-active': idx === activeIdx, 'is-no-pill': !pillReady }"
        :aria-selected="idx === activeIdx"
        :disabled="Boolean(disabled)"
        @click="selectTab(opt.value)"
      >
        {{ opt.label }}
      </button>
    </div>
  </div>
</template>
