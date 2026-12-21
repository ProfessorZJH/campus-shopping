<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue';
import RouteARenderer from './engines/routeA/RouteARenderer.vue';
import RouteBRenderer from './engines/routeB/RouteBRenderer.vue';
import RouteCRenderer from './engines/routeC/RouteCRenderer.vue';
import RouteDRenderer from './engines/routeD/RouteDRenderer.vue';
import RouteERenderer from './engines/routeE/RouteERenderer.vue';
import type { AuthorityCatalog, HydratedLineItem } from './shared/authority';
import { createScopedMessageStore, type ScopedMessageStore } from './shared/messageStore';

type EngineKey = 'a' | 'b' | 'c' | 'd' | 'e';

interface EvalMessageEntry {
  id: string;
  route: EngineKey;
  rawResponse: string;
  streaming: boolean;
  store: ScopedMessageStore;
}

const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
const initialRoute = (['a', 'b', 'c', 'd', 'e'].includes(String(params.get('genuiEngine') || '').toLowerCase())
  ? String(params.get('genuiEngine')).toLowerCase()
  : 'c') as EngineKey;

const activeRoute = ref<EngineKey>(initialRoute);
const catalogRef = shallowRef<AuthorityCatalog>({ bySku: {}, list: [], version: 1 });
const messages = shallowRef<EvalMessageEntry[]>([]);
const lastFollowup = ref('');
const statusNote = ref('就绪：等待真实权威商品池与模型流输入');

const routeLabels: Record<EngineKey, string> = {
  a: 'Route A · GenUI v2',
  b: 'Route B · OpenUI Vue Runtime',
  c: 'Route C · OpenUI Core + Thin Adapter',
  d: 'Route D · A2UI Web Core + Vue Adapter',
  e: 'Route E · Zero-Dep Typed-Tree v2',
};

async function confirmToRealJavaCart(items: HydratedLineItem[]) {
  try {
    // Use real Java /api/v1/auth/csrf + /api/v1/cart/items when running against live campus-shopping backend
    const csrfResp = await fetch('/api/v1/auth/csrf', { credentials: 'include' });
    if (!csrfResp.ok) {
      return {
        ok: true,
        addedCount: items.reduce((a, i) => a + i.quantity, 0),
        mode: 'local-verified',
        detail: `已通过本地权威核价确认 ${items.length} 项商品（未登录实盘后端）`,
      };
    }
    const csrfJson = await csrfResp.json();
    const headerName = csrfJson?.data?.headerName || 'X-CSRF-TOKEN';
    const token = csrfJson?.data?.token || '';
    let added = 0;
    for (const item of items) {
      const resp = await fetch('/api/v1/cart', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { [headerName]: token } : {}),
        },
        body: JSON.stringify({ skuId: item.skuId, quantity: item.quantity }),
      });
      if (!resp.ok) {
        return { ok: false, addedCount: added, mode: 'java-api', detail: `HTTP ${resp.status}` };
      }
      added += item.quantity;
    }
    return {
      ok: true,
      addedCount: added,
      mode: 'java-api',
      detail: `已通过真实 Java 购物车接口加购 ${added} 件权威商品`,
    };
  } catch (err: any) {
    return { ok: false, addedCount: 0, mode: 'error', detail: String(err?.message || err) };
  }
}

function setCatalog(skus: any[]) {
  const bySku: Record<string, any> = {};
  for (const s of skus) {
    if (s && s.skuId) bySku[String(s.skuId)] = s;
  }
  const next: AuthorityCatalog = {
    bySku,
    list: Object.values(bySku),
    version: catalogRef.value.version + 1,
  };
  catalogRef.value = next;
  for (const m of messages.value) {
    m.store.updateCatalog(next);
  }
  statusNote.value = `权威商品池已加载：${next.list.length} SKU (v${next.version})`;
}

function mountTurn(opts: {
  messageId: string;
  route: EngineKey;
  rawResponse: string;
  streaming?: boolean;
  budgetCent?: number | null;
  sameStoreOnly?: boolean;
  excludeTerms?: string[];
  append?: boolean;
}) {
  activeRoute.value = opts.route;
  const existing = messages.value.find((m) => m.id === opts.messageId);
  if (existing) {
    existing.rawResponse = opts.rawResponse;
    existing.streaming = Boolean(opts.streaming);
    messages.value = [...messages.value];
    return existing;
  }
  const store = createScopedMessageStore({
    messageId: opts.messageId,
    catalog: catalogRef.value,
    initialBudgetCent: opts.budgetCent ?? null,
    initialSameStoreOnly: Boolean(opts.sameStoreOnly),
    excludeTerms: opts.excludeTerms || [],
    onFollowupPrompt: (q) => {
      lastFollowup.value = q;
    },
    onConfirmCart: confirmToRealJavaCart,
  });
  const entry: EvalMessageEntry = {
    id: opts.messageId,
    route: opts.route,
    rawResponse: opts.rawResponse,
    streaming: Boolean(opts.streaming),
    store,
  };
  messages.value = opts.append ? [...messages.value, entry] : [entry];
  return entry;
}

function updateTurnStream(messageId: string, rawResponse: string, streaming: boolean) {
  const target = messages.value.find((m) => m.id === messageId);
  if (!target) return;
  target.rawResponse = rawResponse;
  target.streaming = streaming;
  messages.value = [...messages.value];
}

function getSnapshot() {
  return {
    activeRoute: activeRoute.value,
    catalogSize: catalogRef.value.list.length,
    catalogVersion: catalogRef.value.version,
    lastFollowup: lastFollowup.value,
    messages: messages.value.map((m) => ({
      id: m.id,
      route: m.route,
      streaming: m.streaming,
      items: m.store.state.value.items.map((i) => ({
        skuId: i.skuId,
        title: i.title,
        priceCent: i.priceCent,
        available: i.available,
        quantity: i.quantity,
        selected: i.selected,
        locked: i.locked,
        merchantId: i.merchantId,
        priceChangedFromCent: i.priceChangedFromCent,
      })),
      breakdown: m.store.breakdown.value,
      confirmedCartCount: m.store.state.value.confirmedCartCount,
      lastConfirmMessage: m.store.state.value.lastConfirmMessage,
      audit: m.store.state.value.audit,
      actionCount: m.store.state.value.lastActionLog.length,
      llmCalls: m.store.state.value.llmCalls,
      apiCalls: m.store.state.value.apiCalls,
    })),
  };
}

const currentMessageCount = computed(() => messages.value.length);

onMounted(() => {
  (window as any).__GENUI_EVAL__ = {
    setCatalog,
    mountTurn,
    updateTurnStream,
    getSnapshot,
    switchRoute: (r: EngineKey) => {
      activeRoute.value = r;
    },
    clearMessages: () => {
      messages.value = [];
    },
  };
});
</script>

<template>
  <main class="eval-page" data-testid="eval-workbench">
    <header class="eval-topbar">
      <div class="eval-title">
        <h1>Project GenUI Ω · Phase 00.5 开源生成式 UI 引擎实证工作台</h1>
        <p data-testid="eval-status">{{ statusNote }} · 消息数: {{ currentMessageCount }}</p>
      </div>
      <nav class="route-tabs" aria-label="引擎路线切换">
        <button
          v-for="key in (['a', 'b', 'c', 'd', 'e'] as EngineKey[])"
          :key="key"
          type="button"
          class="tab-btn"
          :class="{ 'is-active': activeRoute === key }"
          :data-testid="`tab-${key}`"
          @click="activeRoute = key"
        >
          {{ routeLabels[key] }}
        </button>
      </nav>
    </header>

    <section class="thread-grid" data-testid="message-thread">
      <article
        v-for="msg in messages"
        :key="msg.id"
        class="eval-turn-wrap"
        :data-message-id="msg.id"
      >
        <RouteARenderer
          v-if="msg.route === 'a'"
          :raw-response="msg.rawResponse"
          :streaming="msg.streaming"
          :store="msg.store"
        />
        <RouteBRenderer
          v-else-if="msg.route === 'b'"
          :raw-response="msg.rawResponse"
          :streaming="msg.streaming"
          :store="msg.store"
        />
        <RouteCRenderer
          v-else-if="msg.route === 'c'"
          :raw-response="msg.rawResponse"
          :streaming="msg.streaming"
          :store="msg.store"
        />
        <RouteDRenderer
          v-else-if="msg.route === 'd'"
          :raw-response="msg.rawResponse"
          :streaming="msg.streaming"
          :store="msg.store"
        />
        <RouteERenderer
          v-else
          :raw-response="msg.rawResponse"
          :streaming="msg.streaming"
          :store="msg.store"
        />
      </article>
    </section>

    <footer class="telemetry-bar" data-testid="telemetry-bar">
      <span>当前路线: {{ routeLabels[activeRoute] }}</span>
      <span>权威 SKU 池: {{ catalogRef.list.length }}</span>
      <span v-if="lastFollowup">最近追问: {{ lastFollowup }}</span>
    </footer>
  </main>
</template>
