<script setup lang="ts">
import { computed } from 'vue';
import GenUiCompareMatrixBlock from '@campus/components/genui/GenUiCompareMatrixBlock.vue';
import { hydrateLineItem } from '../shared/authority';
import type { ScopedMessageStore } from '../shared/messageStore';

const props = defineProps<{
  title?: string;
  skuIds: string[];
  dimensions?: string[];
  winnerSkuId?: string;
  store: ScopedMessageStore;
}>();

const compareItems = computed(() => {
  const catalog = props.store.state.value.catalog;
  const list = [];
  for (const skuId of props.skuIds || []) {
    const hydrated = hydrateLineItem(skuId, catalog, {});
    if (hydrated) list.push(hydrated);
  }
  return list.length >= 2 ? list : props.store.state.value.items;
});

const compareBlock = computed(() => {
  const items = compareItems.value;
  const lowest = [...items].sort((a, b) => a.priceCent - b.priceCent)[0]?.skuId;
  const highestStock = [...items].sort((a, b) => b.available - a.available)[0]?.skuId;
  return {
    id: 'eval-compare-matrix',
    kind: 'ui' as const,
    component: 'compare_matrix',
    status: 'hydrated',
    props: {
      title: props.title || `商品动态对比（${items.length} 款）`,
      items,
      dimensions:
        props.dimensions && props.dimensions.length > 0
          ? props.dimensions
          : ['单价', '规格', '门店', '库存'],
      winnerSkuId: items.some((i) => i.skuId === props.winnerSkuId)
        ? props.winnerSkuId
        : lowest,
      lowestPriceSkuId: lowest,
      highestStockSkuId: highestStock,
    },
  };
});
</script>

<template>
  <div class="eval-widget eval-compare-grid" data-testid="compare-grid" :data-item-count="compareItems.length">
    <GenUiCompareMatrixBlock
      v-if="compareItems.length >= 2"
      :block="compareBlock"
      :active-owner="true"
      :selected-ids="store.selectedIds.value"
      @toggle="(skuId) => store.dispatchAction('toggle_select', { skuId })"
    />
    <div v-else class="empty-note">可对比商品不足 2 款</div>
  </div>
</template>
