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
    draftId?: string | null;
  }>(),
  {
    streaming: false,
    authority: null,
    draftId: null,
  },
);

const emit = defineEmits<{
  (e: 'ready'): void;
  (
    e: 'draft-change',
    payload: {
      items?: Array<{ skuId: string; quantity: number }>;
      budgetCent?: number;
    },
  ): void;
  (e: 'inspect-sku', skuId: string, label: string): void;
  (
    e: 'assistant-action',
    payload: {
      prompt: string;
      variables?: Record<string, unknown>;
    },
  ): void;
}>();

const BUDGET_DEBOUNCE_MS = 120;

const containerRef = ref<HTMLElement | null>(null);
const qtyBySku: Record<string, number> = {};
let latestVars: Record<string, unknown> = {};
let budgetCentVal: number | undefined;
let lastEmittedSig = '';
let lastEmittedItemsSig = '';
let hasEmittedReady = false;
let islandHandle: OpenUiIslandHandle | null = null;
let themeObserver: MutationObserver | null = null;
let paintObserver: MutationObserver | null = null;
let pendingRafId: number | null = null;
let pendingQtyRafId: number | null = null;
let budgetDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingBudgetOnlyFlush = false;
let lastPlanKey = String(props.draftId ?? props.authority?.proposalId ?? '');
let lastCodeEmpty = !String(props.code || '').trim();

function resolvePlanKey(): string {
  return String(props.draftId ?? props.authority?.proposalId ?? '');
}

function containerHasPaintedNodes(el: HTMLElement | null): boolean {
  if (!el) return false;
  if ((el.textContent || '').trim().length > 0) return true;
  return Boolean(el.querySelector('svg, canvas, img, input, button, table, [role="slider"]'));
}

function disconnectPaintObserver() {
  if (paintObserver) {
    paintObserver.disconnect();
    paintObserver = null;
  }
}

function clearDraftTimers() {
  if (pendingQtyRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(pendingQtyRafId);
    pendingQtyRafId = null;
  }
  if (budgetDebounceTimer !== null) {
    clearTimeout(budgetDebounceTimer);
    budgetDebounceTimer = null;
  }
  pendingBudgetOnlyFlush = false;
}

function resetHostState() {
  clearDraftTimers();
  for (const key of Object.keys(qtyBySku)) {
    delete qtyBySku[key];
  }
  latestVars = {};
  budgetCentVal = undefined;
  lastEmittedSig = '';
  lastEmittedItemsSig = '';
  hasEmittedReady = false;
  disconnectPaintObserver();
}

function maybeEmitReady() {
  if (hasEmittedReady) return;
  if (!String(props.code || '').trim()) return;
  if (!props.streaming || containerHasPaintedNodes(containerRef.value)) {
    hasEmittedReady = true;
    disconnectPaintObserver();
    emit('ready');
  }
}

function handleIslandReady() {
  maybeEmitReady();
  if (!hasEmittedReady && containerRef.value && typeof MutationObserver !== 'undefined') {
    disconnectPaintObserver();
    paintObserver = new MutationObserver(() => maybeEmitReady());
    paintObserver.observe(containerRef.value, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }
}

function readColorMode(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.getAttribute('data-color-mode') === 'dark' ? 'dark' : 'light';
}

function flushDraftChange(budgetOnly = false) {
  if (budgetDebounceTimer !== null) {
    clearTimeout(budgetDebounceTimer);
    budgetDebounceTimer = null;
  }
  pendingBudgetOnlyFlush = false;
  const items = Object.entries(qtyBySku)
    .filter(([, q]) => q > 0)
    .map(([skuId, quantity]) => ({ skuId, quantity }))
    .sort((a, b) => a.skuId.localeCompare(b.skuId));
  const itemsSig = JSON.stringify(items);
  const sig = `${itemsSig}|${budgetCentVal ?? ''}`;
  if (sig === lastEmittedSig) return;
  const itemsUnchanged = itemsSig === lastEmittedItemsSig;
  lastEmittedSig = sig;
  lastEmittedItemsSig = itemsSig;
  if (budgetOnly && itemsUnchanged && budgetCentVal !== undefined) {
    emit('draft-change', { budgetCent: budgetCentVal });
    return;
  }
  emit('draft-change', {
    items,
    ...(budgetCentVal !== undefined ? { budgetCent: budgetCentVal } : {}),
  });
}

function scheduleQtyDraftFlush() {
  if (budgetDebounceTimer !== null) {
    clearTimeout(budgetDebounceTimer);
    budgetDebounceTimer = null;
  }
  pendingBudgetOnlyFlush = false;
  if (typeof requestAnimationFrame !== 'function') {
    flushDraftChange(false);
    return;
  }
  if (pendingQtyRafId !== null) return;
  pendingQtyRafId = requestAnimationFrame(() => {
    pendingQtyRafId = null;
    flushDraftChange(false);
  });
}

function scheduleBudgetDraftFlush(isInitialBudget: boolean) {
  if (isInitialBudget) {
    flushDraftChange(false);
    return;
  }
  pendingBudgetOnlyFlush = true;
  if (budgetDebounceTimer !== null) {
    clearTimeout(budgetDebounceTimer);
  }
  budgetDebounceTimer = setTimeout(() => {
    budgetDebounceTimer = null;
    if (pendingBudgetOnlyFlush) {
      flushDraftChange(true);
    }
  }, BUDGET_DEBOUNCE_MS);
}

function handlePointerCommit() {
  if (pendingBudgetOnlyFlush) {
    flushDraftChange(true);
  }
}

const bridge: ReactOpenUiBridge = {
  reportSkuQty(skuId: string, qty: number) {
    if (!skuId) return;
    if (qtyBySku[skuId] !== qty) {
      qtyBySku[skuId] = qty;
      scheduleQtyDraftFlush();
    }
  },
  reportBudgetYuan(yuan: number) {
    if (!Number.isFinite(yuan) || yuan <= 0) return;
    const cent = Math.round(yuan * 100);
    if (budgetCentVal !== cent) {
      const isInitialBudget = budgetCentVal === undefined;
      budgetCentVal = cent;
      scheduleBudgetDraftFlush(isInitialBudget);
    }
  },
  inspectSku(skuId: string, label?: string) {
    const cleanSkuId = String(skuId || '').trim();
    if (!cleanSkuId) return;
    emit('inspect-sku', cleanSkuId, String(label || cleanSkuId).trim());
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
    draftId: props.draftId ?? props.authority?.proposalId ?? null,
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
    draftId: props.draftId ?? props.authority?.proposalId ?? null,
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
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pointerup', handlePointerCommit, { passive: true });
    window.addEventListener('pointercancel', handlePointerCommit, { passive: true });
  }
});

watch([() => props.code, () => props.streaming, () => props.authority, () => props.draftId], () => {
  const nextPlanKey = resolvePlanKey();
  const isCodeEmpty = !String(props.code || '').trim();
  const planSwitched = nextPlanKey !== lastPlanKey;
  const codeCleared = isCodeEmpty && !lastCodeEmpty;
  lastPlanKey = nextPlanKey;
  lastCodeEmpty = isCodeEmpty;
  if (planSwitched || codeCleared) {
    resetHostState();
    if (pendingRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingRafId);
      pendingRafId = null;
    }
    syncIslandImmediate();
  } else {
    scheduleSyncIsland();
  }
  if (!hasEmittedReady && !isCodeEmpty && !props.streaming) {
    maybeEmitReady();
  }
});

onBeforeUnmount(() => {
  if (pendingBudgetOnlyFlush) {
    flushDraftChange(true);
  }
  clearDraftTimers();
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('pointerup', handlePointerCommit);
    window.removeEventListener('pointercancel', handlePointerCommit);
  }
  if (pendingRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(pendingRafId);
    pendingRafId = null;
  }
  disconnectPaintObserver();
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
