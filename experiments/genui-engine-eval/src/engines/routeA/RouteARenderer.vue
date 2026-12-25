<script setup lang="ts">
import { computed, watch } from 'vue';
import GenUiBlockList from '@campus/components/genui/GenUiBlockList.vue';
import type { ScopedMessageStore } from '../../shared/messageStore';
import { parseAndHydrateGenUiV2 } from './genuiV2Parser';

const props = defineProps<{
  rawResponse: string;
  streaming: boolean;
  store: ScopedMessageStore;
}>();

const parsed = computed(() =>
  parseAndHydrateGenUiV2(
    props.rawResponse,
    props.store.state.value.catalog,
    props.store.state.value.budgetCent
  )
);

let lastSyncSig = '';
watch(
  () => props.rawResponse,
  () => {
    const items = parsed.value.hydratedItems;
    const sig = items.map((i) => `${i.skuId}:${i.quantity}`).join(',');
    if (items.length > 0 && sig !== lastSyncSig) {
      lastSyncSig = sig;
      const qtyMap: Record<string, number> = {};
      const reasonMap: Record<string, string> = {};
      const badgeMap: Record<string, string> = {};
      for (const item of items) {
        qtyMap[item.skuId] = item.quantity;
        reasonMap[item.skuId] = item.reason;
        badgeMap[item.skuId] = item.badge;
      }
      props.store.syncAuthoritativeItems(
        items.map((i) => i.skuId),
        { quantities: qtyMap, reasons: reasonMap, badges: badgeMap, isStreaming: props.streaming }
      );
    }
  },
  { immediate: true }
);

function onToggle(skuId: string) {
  props.store.dispatchAction('toggle_select', { skuId });
}

function onSwap(item: any) {
  // Route A baseline faithfully reflects existing GenUI v2: swap requires LLM followup
  props.store.dispatchAction('ask_followup', { prompt: `把 ${item?.title || item?.skuId} 换一款` });
}

function onPrompt(query: string) {
  props.store.dispatchAction('ask_followup', { prompt: query });
}

function onConfirm() {
  props.store.dispatchAction('confirm_cart', {});
}

defineExpose({
  getMetrics: () => ({
    route: 'A',
    blockCount: parsed.value.blocks.length,
    parseErrors: parsed.value.parseErrors,
    droppedBlocks: parsed.value.droppedBlocks,
    audit: parsed.value.audit,
    nestedSupported: false,
  }),
});
</script>

<template>
  <section class="route-shell route-a" data-route="A" data-testid="route-a-root">
    <header class="route-banner">
      <span class="pill">Route A · 现行 GenUI v2（生产组件复用）</span>
      <span class="meta">
        块数: {{ parsed.blocks.length }} · 丢弃: {{ parsed.droppedBlocks }} · 嵌套布局: 不支持
      </span>
    </header>

    <div class="route-a-live-bar" v-if="store.state.value.items.length > 0">
      <span>已选 {{ store.breakdown.value.selectedCount }} 件</span>
      <strong data-testid="live-total">
        合计 ¥{{ (store.breakdown.value.selectedCent / 100).toFixed(2) }}
      </strong>
      <span v-if="store.breakdown.value.budgetCent" data-testid="live-remaining">
        预算 ¥{{ (store.breakdown.value.budgetCent / 100).toFixed(2) }} / 剩余 ¥{{
          ((store.breakdown.value.remainingCent ?? 0) / 100).toFixed(2)
        }}
      </span>
      <div class="route-a-qty-strip">
        <button
          v-for="item in store.state.value.items"
          :key="item.skuId"
          type="button"
          class="mini-btn"
          :data-testid="`qty-inc-${item.skuId}`"
          @click="store.dispatchAction('set_qty', { skuId: item.skuId, quantity: item.quantity + 1 })"
        >
          {{ item.title.slice(0, 8) }} +1 ({{ item.quantity }})
        </button>
        <button
          type="button"
          class="primary-btn"
          data-testid="confirm-cart-btn"
          :disabled="streaming || store.state.value.confirming || store.breakdown.value.selectedCount <= 0"
          @click="onConfirm"
        >
          {{ streaming ? '生成中...' : '确认加购' }}
        </button>
      </div>
    </div>

    <GenUiBlockList
      :blocks="parsed.blocks"
      :streaming="streaming"
      :active-owner="true"
      :display-items="store.state.value.items"
      :selected-ids="store.selectedIds.value"
      :item-quantities="store.itemQuantities.value"
      :known-items="store.state.value.items"
      :total="store.breakdown.value.selectedCent"
      :budget-max-cent="store.state.value.budgetCent"
      :proposal-status="store.state.value.confirmedCartCount > 0 ? 'CONFIRMED' : 'PENDING'"
      @toggle="onToggle"
      @swap-item="onSwap"
      @prompt="onPrompt"
      @confirm="onConfirm"
    />
  </section>
</template>
