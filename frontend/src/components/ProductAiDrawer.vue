<script setup lang="ts">
import { computed, inject, onUnmounted, ref, watch } from 'vue';
import ProductImage from './ProductImage.vue';
import { createAiStreamClient, guideStageLabel } from '../services/ai-stream-client';
import { api, turnStatus } from '../services/api.js';
import { formatErrorWithTrace } from '../services/api-error.js';
import { formatGuideTurnError } from '../services/guide-helpers';
import { AUTH_PROMPTS, type AuthPromptOptions } from '../services/auth-prompt';
import { go, money, notify, preview, store } from '../services/store.js';
import { pathId } from '../services/page-utils.js';
import { designTheme } from '../services/design-theme.js';
import { upsertGuestBagItem, countGuestBagQty } from '../services/guest-bag';
import {
  formatProductAttributeChips,
  GUIDE_QUICK_ATTRIBUTE_FILTERS,
  resolveGuideDegradedNotice,
} from '../services/product-attributes';
import type { DetailMerchant, DetailProduct, DetailSku } from './ProductGalleryAndSpecs.vue';

interface DrawerSuggestedItem {
  productId?: string;
  skuId?: string;
  title?: string;
  specKey?: string;
  priceCent?: number;
  quantity?: number;
  available?: number;
  merchantId?: string;
  merchantName?: string;
  imageUrl?: string;
}

interface DrawerMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  items?: DrawerSuggestedItem[];
  proposalId?: string;
}

const props = defineProps<{
  open: boolean;
  product: DetailProduct | null;
  sku: DetailSku | null;
  merchant: DetailMerchant;
  categoryName: string;
  initialPrompt?: string;
}>();

const emit = defineEmits<{
  close: [];
}>();

let openConsumerLogin: ((options?: string | AuthPromptOptions) => void) | null = null;
try {
  openConsumerLogin = inject<((options?: string | AuthPromptOptions) => void) | null>(
    'openConsumerLogin',
    null,
  );
} catch {
  openConsumerLogin = null;
}

const draft = ref('');
const messages = ref<DrawerMessage[]>([]);
const streamingText = ref('');
const stageLabel = ref('');
const previewItems = ref<DrawerSuggestedItem[]>([]);
const thinking = ref(false);
const errorMsg = ref('');
const chatMode = ref('');
const modeWarning = ref('');
const selectedAttrIds = ref<string[]>([]);
const conversationId = ref('');
const addingSkuId = ref('');
const CANCEL_SETTLE_WINDOW_MS = 1500;
const CANCEL_SETTLE_TIMEOUT_MS = 800;
const CANCEL_SETTLE_POLL_MS = 100;

const streamClient = createAiStreamClient();
let abortController: AbortController | null = null;
let activeRun = 0;
let lastCancelledConversationId = '';
let lastCancelTimestampMs = 0;
let lastCancelSettlingPromise: Promise<boolean> | null = null;

const productAttributeChips = computed(() =>
  formatProductAttributeChips(props.product?.attributes),
);
const drawerAttrFilters = GUIDE_QUICK_ATTRIBUTE_FILTERS.slice(0, 6);
const degradedNotice = computed(() =>
  chatMode.value === 'LOCAL_RETRIEVAL_DEMO'
    ? resolveGuideDegradedNotice(chatMode.value, modeWarning.value)
    : '',
);

function toggleDrawerAttr(id: string) {
  if (thinking.value) return;
  selectedAttrIds.value = selectedAttrIds.value.includes(id)
    ? selectedAttrIds.value.filter((x) => x !== id)
    : [...selectedAttrIds.value, id];
}

const productPriceYuan = computed(() =>
  ((Number(props.sku?.priceCent || 0) || 0) / 100).toFixed(2),
);

const suggestedBudget = computed(() => {
  const yuan = (Number(props.sku?.priceCent || 0) || 0) / 100;
  if (yuan <= 10) return 20;
  if (yuan <= 20) return 30;
  if (yuan <= 40) return 60;
  return Math.ceil((yuan + 20) / 10) * 10;
});

const quickPrompts = computed(() => {
  const title = props.product?.title || '这款商品';
  const storeName =
    props.product?.merchantStoreName ||
    props.merchant?.storeName ||
    props.product?.merchantName ||
    props.merchant?.name ||
    '同门店';
  return [
    `预算${suggestedBudget.value}元，围绕「${title}」帮我搭一份校内现货组合`,
    `在「${storeName}」顺路自提，还有什么适合和「${title}」一起买？`,
    `帮我分析一下「${title}」（¥${productPriceYuan.value}）适合什么校园场景，有没有高性价比替代？`,
  ];
});

function abortableWait(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForCancelledTurnSettlement(
  targetConversationId: string,
  runId: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const targetId = String(targetConversationId || '').trim();
  if (!targetId || lastCancelledConversationId !== targetId) return true;
  if (Date.now() - lastCancelTimestampMs > CANCEL_SETTLE_WINDOW_MS) {
    lastCancelledConversationId = '';
    lastCancelSettlingPromise = null;
    return true;
  }
  const settlingPromise = lastCancelSettlingPromise;
  const deadline = Date.now() + CANCEL_SETTLE_TIMEOUT_MS;
  let cancelSucceeded = true;
  if (settlingPromise) {
    const remainingMs = Math.max(0, deadline - Date.now());
    if (remainingMs > 0) {
      const outcome = await Promise.race([
        settlingPromise.catch(() => false),
        abortableWait(remainingMs, signal).then(() => null),
      ]);
      if (outcome === false) cancelSucceeded = false;
    }
  }
  if (!cancelSucceeded) {
    if (lastCancelledConversationId === targetId) {
      lastCancelledConversationId = '';
      lastCancelSettlingPromise = null;
    }
    return false;
  }
  let settled = false;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (runId !== activeRun) return false;
    let statusResp: { status?: string } | null = null;
    try {
      statusResp = (await turnStatus(targetId, { signal })) as { status?: string } | null;
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      break;
    }
    if (signal?.aborted) {
      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (runId !== activeRun) return false;
    const turnState = String(statusResp?.status || '')
      .trim()
      .toUpperCase();
    if (!turnState || turnState === 'IDLE') {
      settled = true;
      break;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const waited = await abortableWait(Math.min(CANCEL_SETTLE_POLL_MS, remainingMs), signal);
    if (!waited || signal?.aborted) {
      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
  }
  if (lastCancelledConversationId === targetId) {
    lastCancelledConversationId = '';
    lastCancelSettlingPromise = null;
  }
  return settled;
}

function stopStream(clearConversation = false) {
  activeRun += 1;
  if (abortController) {
    try {
      abortController.abort();
    } catch {
      // ignore
    }
    abortController = null;
  }
  const activeCid = conversationId.value;
  if (activeCid && thinking.value) {
    lastCancelledConversationId = activeCid;
    lastCancelTimestampMs = Date.now();
    lastCancelSettlingPromise = Promise.resolve(streamClient.cancelTurn(activeCid))
      .then(() => {
        lastCancelTimestampMs = Date.now();
        return true;
      })
      .catch(() => false);
  }
  if (clearConversation === true) {
    conversationId.value = '';
    lastCancelledConversationId = '';
    lastCancelSettlingPromise = null;
  }
  thinking.value = false;
  stageLabel.value = '';
  previewItems.value = [];
}

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) {
      stopStream(thinking.value);
      return;
    }
    errorMsg.value = '';
    if (props.initialPrompt && props.initialPrompt.trim()) {
      const next = props.initialPrompt.trim();
      if (store.user && !preview) {
        askAi(next);
      } else {
        draft.value = next;
      }
    }
  },
);

watch(
  () => props.product?.productId,
  () => {
    stopStream(true);
    messages.value = [];
    streamingText.value = '';
    conversationId.value = '';
    errorMsg.value = '';
    chatMode.value = '';
    modeWarning.value = '';
    selectedAttrIds.value = [];
  },
);

onUnmounted(() => {
  stopStream();
});

async function askAi(customText?: string) {
  const q = String(customText ?? draft.value ?? '').trim();
  if (!q || thinking.value) return;
  draft.value = '';
  errorMsg.value = '';

  if (preview) {
    messages.value.push({ id: 'u-' + Date.now(), role: 'user', content: q });
    messages.value.push({
      id: 'a-' + (Date.now() + 1),
      role: 'assistant',
      content: `预览模式已载入「${props.product?.title || '当前商品'}」上下文，真实环境下将实时检索校内库存并生成可加购搭配清单。`,
    });
    return;
  }

  if (!store.user) {
    draft.value = q;
    if (typeof openConsumerLogin === 'function') {
      openConsumerLogin({
        reason: AUTH_PROMPTS.productAiDrawer,
        onSuccess: () => {
          designTheme.aiPromptDraft = q;
          designTheme.aiAutoSubmit = true;
          go('/ai');
        },
      });
    } else {
      notify('请先登录后开启 AI 实时搭配');
    }
    return;
  }

  const attrHints = selectedAttrIds.value
    .map((id) => drawerAttrFilters.find((f) => f.id === id)?.queryPhrase || '')
    .filter(Boolean);
  const fullQuestion = attrHints.length ? `${q}（属性筛选：${attrHints.join('、')}）` : q;
  const runId = ++activeRun;
  messages.value.push({ id: 'u-' + Date.now(), role: 'user', content: fullQuestion });
  thinking.value = true;
  streamingText.value = '';
  previewItems.value = [];
  stageLabel.value = '正在结合商品库存检索搭配…';
  abortController = new AbortController();

  const attrContextText = productAttributeChips.value
    .slice(0, 5)
    .map((c) => c.label)
    .join('、');
  const contextHint = props.product
    ? `[当前浏览商品：${props.product.title}，规格：${props.sku?.specKey || '标准装'}，价格：¥${productPriceYuan.value}，分类：${props.categoryName}，门店：${props.product.merchantStoreName || props.merchant?.name || '校内门店'}${attrContextText ? `，属性：${attrContextText}` : ''}] `
    : '';

  try {
    let completedRecorded = false;
    if (conversationId.value) {
      const settled = await waitForCancelledTurnSettlement(
        conversationId.value,
        runId,
        abortController.signal,
      );
      if (runId !== activeRun) return;
      if (!settled) {
        conversationId.value = '';
      }
    }
    await streamClient.streamTurn({
      question: contextHint + fullQuestion,
      conversationId: conversationId.value || null,
      signal: abortController.signal,
      isCurrent: () => runId === activeRun,
      onConversationId(cid) {
        if (runId === activeRun && cid) conversationId.value = cid;
      },
      onStage(stage, label) {
        if (runId !== activeRun) return;
        stageLabel.value = label || guideStageLabel(stage) || '正在为你挑选搭配…';
      },
      onProposalPreview(evt) {
        if (runId !== activeRun) return;
        previewItems.value = Array.isArray(evt?.items)
          ? (evt.items as unknown as DrawerSuggestedItem[])
          : [];
      },
      onDelta(_chunk, accumulated) {
        if (runId !== activeRun) return;
        streamingText.value = accumulated;
      },
      onReset(evt) {
        if (runId !== activeRun) return;
        streamingText.value = evt.replacementText || '';
        if (evt.clearPreview) previewItems.value = [];
      },
      onCompleted(payload, meta) {
        if (runId !== activeRun) return;
        completedRecorded = true;
        chatMode.value = String(payload?.mode || '');
        modeWarning.value = String(payload?.warning || '');
        const answerText = String(
          payload?.answer || meta?.streamedText || streamingText.value || '已为你整理好搭配建议',
        );
        const proposal = payload?.proposal || null;
        const rawItems =
          (Array.isArray(proposal?.items) && proposal.items.length
            ? proposal.items
            : meta?.preview?.items || previewItems.value) || [];
        messages.value.push({
          id: 'a-' + Date.now(),
          role: 'assistant',
          content: answerText,
          items: rawItems as DrawerSuggestedItem[],
          proposalId: meta?.preview?.proposalId || '',
        });
        streamingText.value = '';
        previewItems.value = [];
      },
    });
    if (runId === activeRun && !completedRecorded && streamingText.value) {
      messages.value.push({
        id: 'a-' + Date.now(),
        role: 'assistant',
        content: streamingText.value,
        items: previewItems.value.slice(),
      });
      streamingText.value = '';
      previewItems.value = [];
    }
  } catch (err: any) {
    if (runId !== activeRun) return;
    if (err?.name === 'AbortError') return;
    errorMsg.value = formatGuideTurnError(err);
  } finally {
    if (runId === activeRun) {
      thinking.value = false;
      stageLabel.value = '';
      abortController = null;
    }
  }
}

async function addSuggestedItem(item: DrawerSuggestedItem) {
  if (!item?.skuId || addingSkuId.value) return;
  addingSkuId.value = item.skuId;
  try {
    if (!store.user) {
      const qty = Math.max(1, Number(item.quantity || 1));
      const realAvail =
        item.available != null
          ? Number(item.available)
          : item.skuId === props.sku?.skuId
            ? Number(props.sku?.available || 0)
            : qty;
      if (realAvail <= 0) {
        notify('该规格暂时缺货');
        return;
      }
      const res = upsertGuestBagItem(
        {
          productId: item.productId || '',
          skuId: item.skuId,
          title: item.title || '推荐商品',
          specKey: item.specKey || '标准装',
          priceCent: Number(item.priceCent || 0),
          available: realAvail,
          merchantId: item.merchantId || props.product?.merchantId || '',
          merchantName: item.merchantName || props.merchant?.name || '校内门店',
          imageUrl: item.imageUrl || '',
        },
        qty,
      );
      store.cartCount = countGuestBagQty(res.items);
      notify('已加入购物车（结算时登录同步）');
      return;
    }
    await api('/cart', {
      method: 'POST',
      body: { skuId: item.skuId, quantity: Math.max(1, Number(item.quantity || 1)) },
    });
    store.cartCount = Number(store.cartCount || 0) + Math.max(1, Number(item.quantity || 1));
    notify('已加入购物车');
  } catch (err: any) {
    notify(formatErrorWithTrace(err, '加购失败，请重试'));
  } finally {
    addingSkuId.value = '';
  }
}

function openFullWorkbench() {
  const seed = draft.value.trim() || quickPrompts.value[0];
  designTheme.aiPromptDraft = seed;
  designTheme.aiAutoSubmit = Boolean(store.user && !preview);
  emit('close');
  go('/ai');
}

function openLoginModal() {
  if (typeof openConsumerLogin === 'function') {
    openConsumerLogin({ reason: AUTH_PROMPTS.productAiDrawer });
  }
}
</script>

<template>
  <div v-if="open" class="pdp-ai-drawer-backdrop" @click.self="emit('close')">
    <aside class="pdp-ai-drawer" role="dialog" aria-modal="true" aria-label="青柠 AI 搭配助手">
      <header class="pdp-ai-drawer-head">
        <div class="pdp-ai-drawer-title">
          <span class="pdp-ai-drawer-badge"><Icon name="sparkles" :size="15" /></span>
          <div>
            <strong>青柠 AI 搭配助手</strong>
            <small>已带入当前商品上下文</small>
          </div>
        </div>
        <div class="pdp-ai-drawer-head-actions">
          <button type="button" class="pdp-ai-full-link" @click="openFullWorkbench">
            完整工作台 <Icon name="arrowUpRight" :size="13" />
          </button>
          <button
            type="button"
            class="pdp-ai-close-btn"
            aria-label="关闭 AI 搭配助手"
            @click="emit('close')"
          >
            <Icon name="x" :size="16" />
          </button>
        </div>
      </header>

      <div v-if="product" class="pdp-ai-context-card">
        <div class="pdp-ai-context-thumb">
          <ProductImage :src="product.imageUrl" :alt="product.title" />
        </div>
        <div class="pdp-ai-context-copy">
          <strong>{{ product.title }}</strong>
          <small
            >{{ sku?.specKey || '标准装' }} ·
            {{ product.merchantStoreName || merchant.name || '校内门店' }}</small
          >
          <b>¥{{ productPriceYuan }}</b>
          <div v-if="productAttributeChips.length" class="pdp-ai-context-attrs">
            <span
              v-for="chip in productAttributeChips.slice(0, 4)"
              :key="chip.key"
              class="pdp-ai-context-attr-chip"
            >
              {{ chip.label }}
            </span>
          </div>
        </div>
      </div>

      <div v-if="degradedNotice" class="pdp-ai-degraded-banner" role="status" aria-live="polite">
        <Icon name="alert" :size="14" />
        <span>{{ degradedNotice }}</span>
      </div>

      <div class="pdp-ai-drawer-body">
        <div v-if="!messages.length && !streamingText" class="pdp-ai-welcome">
          <p class="pdp-ai-welcome-title">想围绕这款商品怎么搭？点一下直接问我：</p>
          <div class="pdp-ai-prompt-list">
            <button
              v-for="q in quickPrompts"
              :key="q"
              type="button"
              class="pdp-ai-prompt-chip"
              @click="askAi(q)"
            >
              <Icon name="sparkles" :size="13" />
              <span>{{ q }}</span>
            </button>
          </div>
          <div v-if="!store.user && !preview" class="pdp-ai-guest-tip">
            <span>登录后即可调用实时库存 AI 搭配并一键加购</span>
            <button type="button" class="pdp-ai-login-btn" @click="openLoginModal">立即登录</button>
          </div>
        </div>

        <div v-else class="pdp-ai-msg-list">
          <div v-for="m in messages" :key="m.id" :class="['pdp-ai-msg', 'is-' + m.role]">
            <div class="pdp-ai-bubble">{{ m.content }}</div>
            <div v-if="m.items?.length" class="pdp-ai-reco-list">
              <div
                v-for="(it, idx) in m.items"
                :key="(it.skuId || it.productId || 'it') + idx"
                class="pdp-ai-reco-row"
              >
                <div class="pdp-ai-reco-copy">
                  <button
                    v-if="it.productId"
                    type="button"
                    class="pdp-ai-reco-title"
                    @click="
                      emit('close');
                      go('/detail/' + pathId(it.productId));
                    "
                  >
                    {{ it.title || '推荐商品' }}
                  </button>
                  <strong v-else>{{ it.title || '推荐商品' }}</strong>
                  <small>{{ it.specKey || '标准装' }} × {{ it.quantity || 1 }}</small>
                </div>
                <div class="pdp-ai-reco-right">
                  <b v-if="it.priceCent">{{ money(it.priceCent) }}</b>
                  <button
                    v-if="it.skuId"
                    type="button"
                    class="pdp-ai-add-btn"
                    :disabled="addingSkuId === it.skuId"
                    @click="addSuggestedItem(it)"
                  >
                    {{ addingSkuId === it.skuId ? '加购中' : '+ 加购' }}
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div v-if="thinking || streamingText" class="pdp-ai-msg is-assistant">
            <div class="pdp-ai-bubble">
              <span v-if="stageLabel && !streamingText" class="pdp-ai-stage">{{ stageLabel }}</span>
              <template v-else>{{ streamingText }}</template>
            </div>
          </div>
        </div>

        <div v-if="errorMsg" class="pdp-ai-error">
          <span>{{ errorMsg }}</span>
        </div>
      </div>

      <div class="pdp-ai-attr-filter-bar" aria-label="快捷属性筛选">
        <button
          v-for="attrOpt in drawerAttrFilters"
          :key="attrOpt.id"
          type="button"
          class="pdp-ai-attr-filter-chip"
          :class="{ active: selectedAttrIds.includes(attrOpt.id) }"
          :aria-pressed="selectedAttrIds.includes(attrOpt.id)"
          :disabled="thinking"
          @click="toggleDrawerAttr(attrOpt.id)"
        >
          {{ attrOpt.label }}
        </button>
      </div>

      <form class="pdp-ai-drawer-foot" @submit.prevent="askAi()">
        <input
          v-model="draft"
          type="text"
          :disabled="thinking"
          placeholder="输入预算或搭配要求，例如：再搭一款10元内零食"
          aria-label="向 AI 搭配助手提问"
        />
        <button v-if="thinking" type="button" class="pdp-ai-stop-btn" @click="stopStream()">
          停止
        </button>
        <button v-else type="submit" class="pdp-ai-send-btn" :disabled="!draft.trim()">发送</button>
      </form>
    </aside>
  </div>
</template>
