<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{
  id?: string;
  text?: string;
  tone?: string;
  weight?: string;
  size?: string;
}>();

const classes = computed(() => [
  'iui-text',
  props.tone ? `iui-text--${props.tone}` : '',
  props.weight ? `iui-text--w-${props.weight}` : '',
  props.size ? `iui-text--s-${props.size}` : '',
]);
</script>

<template>
  <p :class="classes" :data-iui-id="id" data-iui-component="Text">{{ text ?? '' }}</p>
</template>
