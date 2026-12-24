<script setup lang="ts">
defineProps<{
  id?: string;
  label?: string;
}>();
</script>

<template>
  <div class="iui-divider" :data-iui-id="id" data-iui-component="Divider">
    <span v-if="label" class="iui-divider__label">{{ label }}</span>
  </div>
</template>
