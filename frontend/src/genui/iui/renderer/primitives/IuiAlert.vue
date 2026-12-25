<script setup lang="ts">
withDefaults(
  defineProps<{
    id?: string;
    title?: string;
    text?: string;
    tone?: 'info' | 'success' | 'warning' | 'danger' | 'error' | 'neutral';
  }>(),
  {
    text: '',
    tone: 'info',
  },
);
</script>

<template>
  <div
    :id="id"
    class="iui-alert"
    :class="`iui-alert-${tone === 'error' ? 'danger' : tone}`"
    role="note"
  >
    <span v-if="title" class="iui-alert-title">{{ title }}</span>
    <span v-if="text" class="iui-alert-text">{{ text }}</span>
  </div>
</template>
