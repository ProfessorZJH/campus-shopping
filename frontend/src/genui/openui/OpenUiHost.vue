<script setup lang="ts">
import { provide, reactive, ref } from 'vue';
import { Renderer, type OpenUIError } from '@openuidev/vue-lang';
import { campusOpenUiLibrary } from './library.ts';
import { OPENUI_CART_BRIDGE_KEY } from './schemas.ts';

const props = withDefaults(
  defineProps<{
    code: string;
    streaming?: boolean;
  }>(),
  {
    streaming: false,
  },
);

const emit = defineEmits<{
  (
    e: 'draft-change',
    payload: {
      items: Array<{ skuId: string; quantity: number }>;
      budgetCent?: number;
    },
  ): void;
}>();

const qtyBySku = reactive<Record<string, number>>({});
const budgetCentRef = ref<number | undefined>(undefined);
const lastEmittedSig = ref('');

function flushDraftChange() {
  const items = Object.entries(qtyBySku)
    .filter(([, q]) => q > 0)
    .map(([skuId, quantity]) => ({ skuId, quantity }))
    .sort((a, b) => a.skuId.localeCompare(b.skuId));
  const sig = JSON.stringify({ items, b: budgetCentRef.value ?? null });
  if (sig === lastEmittedSig.value) return;
  lastEmittedSig.value = sig;
  emit('draft-change', {
    items,
    ...(budgetCentRef.value !== undefined ? { budgetCent: budgetCentRef.value } : {}),
  });
}

provide(OPENUI_CART_BRIDGE_KEY, {
  reportSkuQty(skuId: string, qty: number) {
    if (!skuId) return;
    if (qtyBySku[skuId] !== qty) {
      qtyBySku[skuId] = qty;
      flushDraftChange();
    }
  },
  reportBudgetYuan(yuan: number) {
    if (!Number.isFinite(yuan) || yuan <= 0) return;
    const cent = Math.round(yuan * 100);
    if (budgetCentRef.value !== cent) {
      budgetCentRef.value = cent;
      flushDraftChange();
    }
  },
});

function handleErrors(errors: OpenUIError[]) {
  if (errors.length > 0 && !props.streaming) {
    console.warn('[OpenUI]', errors);
  }
}
</script>

<template>
  <div class="iui-canvas-flow" data-testid="openui-renderer">
    <Renderer
      :response="code"
      :library="campusOpenUiLibrary"
      :is-streaming="streaming"
      @error="handleErrors"
    />
  </div>
</template>
