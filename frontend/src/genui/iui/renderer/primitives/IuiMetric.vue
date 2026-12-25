<script setup lang="ts">
withDefaults(
  defineProps<{
    id?: string;
    label?: string;
    value?: string | number;
    hint?: string;
    delta?: string;
    trend?: 'up' | 'down' | 'neutral';
    tone?: 'default' | 'primary' | 'accent' | 'success' | 'warning' | 'danger' | 'error';
  }>(),
  {
    label: '',
    value: '',
    tone: 'default',
  },
);
</script>

<template>
  <div :id="id" class="iui-metric" :class="`iui-metric-tone-${tone === 'error' ? 'danger' : tone}`">
    <span v-if="label" class="iui-metric-label">{{ label }}</span>
    <div class="iui-metric-val-row">
      <span class="iui-metric-value">{{ value }}</span>
      <span v-if="delta" class="iui-metric-delta" :class="trend ? `is-${trend}` : ''">{{
        delta
      }}</span>
    </div>
    <span v-if="hint" class="iui-metric-hint">{{ hint }}</span>
  </div>
</template>
