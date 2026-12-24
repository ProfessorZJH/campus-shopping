<script setup lang="ts">
defineProps<{
  id?: string;
  label?: string;
  tone?: string;
}>();
</script>

<template>
  <span
    class="iui-badge"
    :class="`iui-badge--${tone || 'neutral'}`"
    :data-iui-id="id"
    data-iui-component="Badge"
  >
    {{ label ?? '' }}
  </span>
</template>
