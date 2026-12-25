<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{
  id?: string;
  gap?: number;
  align?: string;
  justify?: string;
  wrap?: boolean;
}>();

const justifyMap: Record<string, string> = {
  start: 'flex-start',
  center: 'center',
  end: 'flex-end',
  between: 'space-between',
};

const alignMap: Record<string, string> = {
  start: 'flex-start',
  center: 'center',
  end: 'flex-end',
  stretch: 'stretch',
};

const styleObj = computed(() => ({
  gap: `${typeof props.gap === 'number' ? props.gap : 8}px`,
  alignItems: alignMap[props.align ?? 'center'] ?? 'center',
  justifyContent: justifyMap[props.justify ?? 'start'] ?? 'flex-start',
  flexWrap: (props.wrap ? 'wrap' : 'nowrap') as 'wrap' | 'nowrap',
}));
</script>

<template>
  <div class="iui-row" :style="styleObj" :data-iui-id="id" data-iui-component="Row">
    <slot />
  </div>
</template>
