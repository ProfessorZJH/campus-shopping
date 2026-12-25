<script setup lang="ts">
import { h, provide, ref } from 'vue';
import { Renderer } from '@openuidev/vue-lang';
import type { ScopedMessageStore } from '../../shared/messageStore';
import { OPENUI_STORE_KEY, openUiVueShoppingLibrary } from './openuiVueLibrary';

const props = defineProps<{
  rawResponse: string;
  streaming: boolean;
  store: ScopedMessageStore;
  thinCspMode?: boolean;
  queryLoadingDemo?: boolean;
}>();

provide(OPENUI_STORE_KEY, props.store);

const parseErrorCount = ref(0);
const lastErrors = ref<string[]>([]);

const noopLoader = () => h('div', { class: 'eval-csp-safe-loader', role: 'status' }, '加载中...');

async function demoPendingTool() {
  // Never resolves quickly when testing default Query Spinner CSP injection
  await new Promise((resolve) => setTimeout(resolve, 5000));
  return { ok: true };
}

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
  <section
    class="route-shell route-b"
    data-route="B"
    data-testid="route-b-root"
    :data-thin-csp-mode="thinCspMode ? 'true' : 'false'"
    :data-parse-error-count="parseErrorCount"
    :data-parse-errors="JSON.stringify(lastErrors)"
  >
    <header class="route-banner">
      <span class="pill">
        Route B · @openuidev/vue-lang@1.3.0 {{ thinCspMode ? '薄包装 CSP 安全模式' : '官方默认 Vue Runtime' }}
      </span>
      <span class="meta">
        嵌套布局: 支持 · 解析告警: {{ parseErrorCount }} · 拦截越权动作:
        {{ store.state.value.audit.blockedActions }}
      </span>
    </header>

    <!-- Thin CSP-safe mode: custom queryLoader + Renderer.Root + Renderer.Content (avoids Spinner <style> & View inline style) -->
    <Renderer.Root
      v-if="thinCspMode"
      :key="`${store.messageId}-thin`"
      :library="openUiVueShoppingLibrary"
      :response="rawResponse"
      :is-streaming="streaming"
      :query-loader="noopLoader"
      :tool-provider="queryLoadingDemo ? { pendingDemo: demoPendingTool } : undefined"
      :on-action="onAction"
      :on-error="onError"
    >
      <Renderer.Content />
    </Renderer.Root>

    <!-- Default official Route B Renderer -->
    <Renderer
      v-else
      :key="store.messageId"
      :library="openUiVueShoppingLibrary"
      :response="rawResponse"
      :is-streaming="streaming"
      :tool-provider="queryLoadingDemo ? { pendingDemo: demoPendingTool } : undefined"
      :on-action="onAction"
      :on-error="onError"
    />
  </section>
</template>
