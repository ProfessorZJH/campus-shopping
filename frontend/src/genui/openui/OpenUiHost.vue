<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  mountOpenUiReactIsland,
  type OpenUiAssistantActionPayload,
  type OpenUiAuthoritySnapshot,
  type OpenUiIslandHandle,
  type ReactOpenUiBridge,
} from './reactIsland.ts';

const props = withDefaults(
  defineProps<{
    code: string;
    streaming?: boolean;
    authority?: OpenUiAuthoritySnapshot | null;
  }>(),
  {
    streaming: false,
    authority: null,
  },
);

const emit = defineEmits<{
  (e: 'ready'): void;
  (
    e: 'draft-change',
    payload: {
      items: Array<{ skuId: string; quantity: number }>;
      budgetCent?: number;
    },
  ): void;
  (
    e: 'assistant-action',
    payload: {
      prompt: string;
      variables?: Record<string, unknown>;
    },
  ): void;
}>();

const containerRef = ref<HTMLElement | null>(null);
const qtyBySku: Record<string, number> = {};
let latestVars: Record<string, unknown> = {};
let budgetCentVal: number | undefined;
let lastEmittedSig = '';
let hasEmittedReady = false;
let islandHandle: OpenUiIslandHandle | null = null;
let themeObserver: MutationObserver | null = null;
let pendingRafId: number | null = null;

function handleIslandReady() {
  if (hasEmittedReady) return;
  hasEmittedReady = true;
  emit('ready');
}

function readColorMode(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.getAttribute('data-color-mode') === 'dark' ? 'dark' : 'light';
}

function flushDraftChange() {
  const items = Object.entries(qtyBySku)
    .filter(([, q]) => q > 0)
    .map(([skuId, quantity]) => ({ skuId, quantity }))
    .sort((a, b) => a.skuId.localeCompare(b.skuId));
  const sig = JSON.stringify({ items, b: budgetCentVal ?? null });
  if (sig === lastEmittedSig) return;
  lastEmittedSig = sig;
  emit('draft-change', {
    items,
    ...(budgetCentVal !== undefined ? { budgetCent: budgetCentVal } : {}),
  });
}

const bridge: ReactOpenUiBridge = {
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
    if (budgetCentVal !== cent) {
      budgetCentVal = cent;
      flushDraftChange();
    }
  },
  reportVariables(vars: Record<string, unknown>) {
    latestVars = { ...vars };
  },
  triggerAssistantAction(prompt: string, extraVars?: Record<string, unknown>) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) return;
    emit('assistant-action', {
      prompt: cleanPrompt,
      variables: { ...latestVars, ...(extraVars || {}) },
    });
  },
};

function handleAssistantAction(payload: OpenUiAssistantActionPayload) {
  const cleanPrompt = String(payload?.prompt || '').trim();
  if (!cleanPrompt) return;
  const merged = { ...latestVars, ...(payload?.variables || {}) };
  latestVars = merged;
  emit('assistant-action', {
    prompt: cleanPrompt,
    variables: merged,
  });
}

function syncIslandImmediate() {
  if (!islandHandle) return;
  islandHandle.update({
    code: props.code,
    streaming: Boolean(props.streaming),
    mode: readColorMode(),
    bridge,
    authority: props.authority ?? null,
    onReady: handleIslandReady,
    onAssistantAction: handleAssistantAction,
  });
}

function scheduleSyncIsland() {
  if (!islandHandle) return;
  if (!props.streaming || typeof requestAnimationFrame !== 'function') {
    if (pendingRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingRafId);
      pendingRafId = null;
    }
    syncIslandImmediate();
    return;
  }
  if (pendingRafId !== null) return;
  pendingRafId = requestAnimationFrame(() => {
    pendingRafId = null;
    syncIslandImmediate();
  });
}

onMounted(() => {
  if (!containerRef.value) return;
  islandHandle = mountOpenUiReactIsland(containerRef.value, {
    code: props.code,
    streaming: Boolean(props.streaming),
    mode: readColorMode(),
    bridge,
    authority: props.authority ?? null,
    onReady: handleIslandReady,
    onAssistantAction: handleAssistantAction,
  });
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    themeObserver = new MutationObserver(() => syncIslandImmediate());
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-color-mode'],
    });
  }
});

watch([() => props.code, () => props.streaming, () => props.authority], () => {
  scheduleSyncIsland();
});

onBeforeUnmount(() => {
  if (pendingRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(pendingRafId);
    pendingRafId = null;
  }
  if (themeObserver) {
    themeObserver.disconnect();
    themeObserver = null;
  }
  if (islandHandle) {
    islandHandle.unmount();
    islandHandle = null;
  }
});
</script>

<template>
  <div ref="containerRef" class="iui-canvas-flow iui-openui-scope" data-testid="openui-renderer" />
</template>
