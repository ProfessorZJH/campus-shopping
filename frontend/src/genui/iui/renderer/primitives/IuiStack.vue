<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{
  id?: string;
  gap?: number;
  padding?: number;
  variant?: string;
  align?: string;
  title?: string;
}>();

const styleObj = computed(() => ({
  gap: `${typeof props.gap === 'number' ? props.gap : props.variant === 'card' ? 16 : 12}px`,
  padding: typeof props.padding === 'number' ? `${props.padding}px` : undefined,
  alignItems: props.align || undefined,
}));

const variantClass = computed(() => {
  if (props.variant === 'card') return 'iui-stack--card';
  if (props.variant === 'subtle') return 'iui-stack--subtle';
  return '';
});
</script>

<template>
  <div
    class="iui-stack"
    :class="variantClass"
    :style="styleObj"
    :data-iui-id="id"
    data-iui-component="Stack"
  >
    <div v-if="title" class="iui-stack__title">{{ title }}</div>
    <slot />
  </div>
</template>
