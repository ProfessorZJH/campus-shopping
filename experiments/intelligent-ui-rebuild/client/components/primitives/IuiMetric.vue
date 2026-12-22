<script setup lang="ts">
defineProps<{
  id?: string;
  label?: string;
  value?: string | number;
  hint?: string;
  delta?: string;
  trend?: string;
}>();
</script>

<template>
  <div class="iui-metric" :class="trend ? `iui-metric--${trend}` : ''" :data-iui-id="id" data-iui-component="Metric">
    <div class="iui-metric__label">{{ label ?? '' }}</div>
    <div class="iui-metric__value">{{ value ?? '--' }}</div>
    <div v-if="delta || hint" class="iui-metric__meta">
      <span v-if="delta" class="iui-metric__delta">{{ delta }}</span>
      <span v-if="hint" class="iui-metric__hint">{{ hint }}</span>
    </div>
  </div>
</template>
