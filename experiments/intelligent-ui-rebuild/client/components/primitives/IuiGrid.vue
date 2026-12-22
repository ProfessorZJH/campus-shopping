<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{
  id?: string;
  columns?: number;
  gap?: number;
}>();

const styleObj = computed(() => {
  const cols = Math.min(6, Math.max(1, Number(props.columns ?? 2)));
  return {
    gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
    gap: `${typeof props.gap === 'number' ? props.gap : 12}px`,
  };
});
</script>

<template>
  <div class="iui-grid" :style="styleObj" :data-iui-id="id" data-iui-component="Grid">
    <slot />
  </div>
</template>
