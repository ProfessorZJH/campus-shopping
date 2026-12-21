<script setup lang="ts">
import { provide, ref } from 'vue';
import { Renderer } from '@openuidev/vue-lang';
import type { ScopedMessageStore } from '../../shared/messageStore';
import { OPENUI_STORE_KEY, openUiVueShoppingLibrary } from './openuiVueLibrary';

const props = defineProps<{
  rawResponse: string;
  streaming: boolean;
  store: ScopedMessageStore;
}>();

provide(OPENUI_STORE_KEY, props.store);

const parseErrorCount = ref(0);
const lastErrors = ref<string[]>([]);

function onAction(event: any) {
  const type = String(event?.type || '');
  if (type === 'open_url') {
    props.store.dispatchAction('open_url', { url: event?.params?.url });
    return;
  }
  if (type === 'continue_conversation') {
    props.store.dispatchAction('ask_followup', {
      prompt: event?.humanFriendlyMessage || event?.params?.prompt || '',
    });
    return;
  }
  // Strict action whitelist: drop unknown/arbitrary OpenUI actions
  props.store.dispatchAction(type, event?.params || {});
}

function onError(errors: any[]) {
  parseErrorCount.value = Array.isArray(errors) ? errors.length : 0;
  lastErrors.value = Array.isArray(errors)
    ? errors.slice(0, 8).map((e) => `${e?.code || 'err'}:${e?.message || String(e)}`)
    : [];
}

defineExpose({
  getMetrics: () => ({
    route: 'B',
    parseErrors: lastErrors.value,
    parseErrorCount: parseErrorCount.value,
    audit: props.store.state.value.audit,
    nestedSupported: true,
  }),
});
</script>

<template>
  <section class="route-shell route-b" data-route="B" data-testid="route-b-root">
    <header class="route-banner">
      <span class="pill">Route B · @openuidev/vue-lang@1.3.0 官方 Vue Runtime</span>
      <span class="meta">
        嵌套布局: 支持 · 解析告警: {{ parseErrorCount }} · 拦截越权动作:
        {{ store.state.value.audit.blockedActions }}
      </span>
    </header>

    <!-- Keyed by messageId for strict per-message runtime isolation; note default parts.ts spinner injects <style> if Query triggers -->
    <Renderer
      :key="store.messageId"
      :library="openUiVueShoppingLibrary"
      :response="rawResponse"
      :is-streaming="streaming"
      :on-action="onAction"
      :on-error="onError"
    />
  </section>
</template>
