<script setup lang="ts">
import { computed } from 'vue';
import GenUiOrderCard, { type GenUiOrderSummary } from '../GenUiOrderCard.vue';
import type { GenUiBlock } from './types';

const props = defineProps<{
  block: GenUiBlock;
  fallbackOrderCard?: { loading: boolean; orders: GenUiOrderSummary[] } | null;
}>();

defineEmits<{
  'open-orders': [];
  'open-order': [orderId: string];
  prompt: [query: string];
}>();

const orders = computed<GenUiOrderSummary[]>(() => {
  const fromBlock = props.block.props?.orders;
  if (Array.isArray(fromBlock) && fromBlock.length > 0) {
    return fromBlock as GenUiOrderSummary[];
  }
  return props.fallbackOrderCard?.orders || [];
});

const loading = computed(
  () => Boolean(props.fallbackOrderCard?.loading) && orders.value.length === 0,
);
</script>

<template>
  <div class="genui-inline-block">
    <GenUiOrderCard
      :orders="orders"
      :loading="loading"
      @open-orders="$emit('open-orders')"
      @open-order="$emit('open-order', $event)"
      @prompt="$emit('prompt', $event)"
    />
  </div>
</template>
