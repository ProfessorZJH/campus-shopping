<script setup lang="ts">
import { computed, type Component } from 'vue';
import { AlertCircle, AlertTriangle, CheckCircle2, Info } from 'lucide-vue-next';

const props = withDefaults(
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

const normalizedTone = computed(() => (props.tone === 'error' ? 'danger' : props.tone));

const toneIcon = computed<Component>(() => {
  if (normalizedTone.value === 'success') return CheckCircle2;
  if (normalizedTone.value === 'warning') return AlertTriangle;
  if (normalizedTone.value === 'danger') return AlertCircle;
  return Info;
});
</script>

<template>
  <div :id="id" class="iui-alert" :class="`iui-alert-${normalizedTone}`" role="note">
    <component
      :is="toneIcon"
      class="iui-alert-icon"
      :size="15"
      :stroke-width="2"
      aria-hidden="true"
    />
    <div class="iui-alert-body">
      <span v-if="title" class="iui-alert-title">{{ title }}</span>
      <span v-if="text" class="iui-alert-text">{{ text }}</span>
    </div>
  </div>
</template>
