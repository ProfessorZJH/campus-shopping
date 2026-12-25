<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{
  id?: string;
  text?: string;
  level?: number;
}>();

const tag = computed(() => {
  const raw = Number(props.level ?? 2);
  const lv = Number.isFinite(raw) ? Math.min(4, Math.max(1, Math.trunc(raw))) : 2;
  return `h${lv}`;
});
</script>

<template>
  <component
    :is="tag"
    class="iui-heading"
    :class="`iui-heading--${tag}`"
    :data-iui-id="id"
    data-iui-component="Heading"
  >
    {{ text ?? '' }}
  </component>
</template>
