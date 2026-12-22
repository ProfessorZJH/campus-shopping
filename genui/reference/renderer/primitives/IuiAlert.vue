<script setup lang="ts">
defineProps<{
  id?: string;
  title?: string;
  text?: string;
  tone?: string;
}>();
</script>

<template>
  <div class="iui-alert" :class="`iui-alert--${tone || 'info'}`" :data-iui-id="id" data-iui-component="Alert">
    <div v-if="title" class="iui-alert__title">{{ title }}</div>
    <div v-if="text" class="iui-alert__text">{{ text }}</div>
  </div>
</template>
