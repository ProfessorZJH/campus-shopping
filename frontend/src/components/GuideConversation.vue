<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import GenUiClarifyCard from './GenUiClarifyCard.vue';
import GenUiOrderCard, { type GenUiOrderSummary } from './GenUiOrderCard.vue';
import GuideRecommendations from './GuideRecommendations.vue';
import {
  buildFollowUpChips,
  detectPreferredProposalView,
  isOrderInquiryAnswer,
  parseRichBlocks,
  resolveVerificationSteps,
  shouldShowClarifySelector,
  type GenUiProposalViewMode,
} from '../services/guide-helpers';
import { shopName } from '../services/store.js';

interface Citation {
  documentId?: string;
  title?: string;
  snippet?: string;
}

export interface TraceMeta {
  latencyMs?: number;
  mode?: string;
  retrievalMode?: string;
  itemCount?: number;
}

export interface ProposalSnapshotItem {
  skuId: string;
  productId?: string | null;
  merchantId?: string;
  merchantName?: string;
  title: string;
  specKey: string;
  priceCent: number;
  quantity?: number;
  available?: number | null;
  imageUrl?: string;
  product?: { imageUrl?: string };
  detailAvailable?: boolean;
  detailUnavailableReason?: string | null;
  reason?: string;
}

export interface ProposalSnapshot {
  proposalId?: string;
  status?: string;
  items: ProposalSnapshotItem[];
  defaultView?: GenUiProposalViewMode;
  budgetMaxCent?: number | null;
}

export interface Message {
  role: string;
  content: string;
  displayedContent?: string;
  streamingReveal?: boolean;
  questionText?: string;
  warning?: string;
  citations?: Citation[];
  citationStatus?: string;
  time?: string;
  demo?: boolean;
  traceMeta?: TraceMeta;
  proposalSnapshot?: ProposalSnapshot | null;
  defaultView?: GenUiProposalViewMode;
  orderCard?: {
    loading: boolean;
    orders: GenUiOrderSummary[];
  } | null;
  showClarify?: boolean;
  transitionedFromPreview?: boolean;
}

const props = withDefaults(
  defineProps<{
    messages: Message[];
    thinking: boolean;
    reconnecting: boolean;
    cancelRequested: boolean;
    streamProgress: number;
    streamStage?: string;
    stageLabel?: string;
    streamingText?: string;
    error: string;
    preview?: boolean;
    previewItems?: ProposalSnapshotItem[];
    displayItems?: ProposalSnapshotItem[];
    selectedIds?: string[];
    total?: number;
    showProposal?: boolean;
    isPreviewStage?: boolean;
    proposalStatus?: string;
    proposalFeedback?: string;
    confirmingProposal?: boolean;
    rejectingProposal?: boolean;
    multiStore?: boolean;
    budgetMaxCent?: number | null;
    proposalExpiresAt?: string | null;
  }>(),
  {
    preview: false,
    previewItems: () => [],
    displayItems: () => [],
    selectedIds: () => [],
    total: 0,
    showProposal: false,
    isPreviewStage: false,
    proposalStatus: 'PENDING',
    proposalFeedback: '',
    confirmingProposal: false,
    rejectingProposal: false,
    multiStore: false,
    budgetMaxCent: null,
    proposalExpiresAt: null,
  },
);

defineEmits<{
  prompt: [query: string];
  'open-orders': [];
  'open-order': [orderId: string];
  toggle: [skuId: string];
  detail: [item: ProposalSnapshotItem];
  'swap-item': [item: ProposalSnapshotItem];
  reject: [];
  confirm: [];
  cart: [];
}>();

const scrollAnchorRef = ref<HTMLElement | null>(null);

const sceneCards = [
  {
    title: '深夜复习夜宵',
    desc: '30元内搭配泡面、零食与冰饮',
    icon: 'flame',
    query: '预算30元以内，帮我推荐泡面和无糖乌龙茶',
  },
  {
    title: '课间低糖提神',
    desc: '20元内无糖茶饮与门店营业时间',
    icon: 'clock',
    query: '预算20元以内推荐无糖乌龙茶或美式咖啡，顺便问自提几点关门？',
  },
  {
    title: '宿舍常备补给',
    desc: '高性价比抽纸与纯牛奶组合挑好',
    icon: 'package',
    query: '推荐宿舍常备抽纸和纯牛奶，预算40元以内',
  },
  {
    title: '实时取餐进度',
    desc: '直接查询我的订单是否备好可取',
    icon: 'order',
    query: '帮我看看我的订单备好货了吗？',
  },
];

const lastAssistantIndex = computed(() => {
  for (let i = props.messages.length - 1; i >= 0; i -= 1) {
    if (props.messages[i]?.role === 'assistant') return i;
  }
  return -1;
});

const lastUserQuestion = computed(() => {
  for (let i = props.messages.length - 1; i >= 0; i -= 1) {
    if (props.messages[i]?.role === 'user') return props.messages[i].content;
  }
  return '';
});

const lastAssistantMessage = computed(() =>
  lastAssistantIndex.value >= 0 ? props.messages[lastAssistantIndex.value] : null,
);

const activeOrderInquiry = computed(
  () =>
    !props.thinking &&
    !!lastAssistantMessage.value &&
    isOrderInquiryAnswer(lastUserQuestion.value, lastAssistantMessage.value.content),
);

const followUpChips = computed(() => {
  if (props.thinking || !lastAssistantMessage.value) return [];
  return buildFollowUpChips({
    lastQuestion: lastUserQuestion.value,
    lastAnswer: lastAssistantMessage.value.content,
    hasProposal: Boolean(props.showProposal && !props.isPreviewStage),
    multiStore: Boolean(props.multiStore),
    budgetCent: props.budgetMaxCent,
    isOrderInquiry: activeOrderInquiry.value,
  });
});

const liveSteps = computed(() =>
  resolveVerificationSteps(
    props.streamStage || 'recall',
    props.thinking,
    (props.previewItems?.length || 0) > 0,
  ),
);

const doneSteps = resolveVerificationSteps('done', false, true);

function messageVisibleText(message: Message): string {
  if (message.streamingReveal && typeof message.displayedContent === 'string') {
    return message.displayedContent;
  }
  return message.content;
}

function isMessageActiveProposalOwner(index: number): boolean {
  return (
    index === lastAssistantIndex.value &&
    Boolean(props.showProposal) &&
    !props.isPreviewStage &&
    (props.displayItems?.length || 0) > 0
  );
}

function messageProposalDefaultView(message: Message): GenUiProposalViewMode {
  if (message.defaultView) return message.defaultView;
  return detectPreferredProposalView(
    message.questionText || lastUserQuestion.value,
    message.content,
  );
}

function shouldRenderClarify(message: Message, index: number): boolean {
  if (index !== lastAssistantIndex.value || props.thinking || props.preview) return false;
  if (typeof message.showClarify === 'boolean') return message.showClarify;
  return shouldShowClarifySelector({
    question: message.questionText || lastUserQuestion.value,
    answer: message.content,
    hasProposal: Boolean(props.showProposal && !props.isPreviewStage),
    isOrderInquiry: activeOrderInquiry.value,
    hasCitations: Boolean(message.citations?.length),
  });
}

function fixedMoney(cent?: number | null): string {
  const num = Number(cent || 0);
  if (!Number.isFinite(num)) return '¥0.00';
  return `¥${(num / 100).toFixed(2)}`;
}

function snapshotTotal(snapshot: ProposalSnapshot): number {
  return (snapshot.items || []).reduce(
    (sum, item) => sum + Number(item.priceCent || 0) * Number(item.quantity || 1),
    0,
  );
}

function formatLatency(ms?: number): string {
  const num = Number(ms || 0);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num < 1000) return `${Math.round(num)}ms`;
  return `${(num / 1000).toFixed(1)}s`;
}

function modeBadgeText(mode?: string): string {
  if (!mode || mode === 'LLM') return '';
  if (mode === 'LOCAL_FALLBACK' || mode === 'LOCAL_RETRIEVAL_DEMO') return '快速检索模式';
  return '';
}

function friendlyWarning(raw?: string): string {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (
    text.includes('远程模型不可用') ||
    text.includes('未调用大语言模型') ||
    text.includes('本地检索演示')
  ) {
    return '';
  }
  return text;
}

const streamingBlocks = computed(() => parseRichBlocks(props.streamingText || ''));

const messageBlocksList = computed(() =>
  props.messages.map((message) =>
    message.role === 'user' ? [] : parseRichBlocks(messageVisibleText(message)),
  ),
);

const thinkingElapsedMs = ref(0);
let thinkingTimerId: ReturnType<typeof setInterval> | null = null;
let thinkingStartedAt = 0;

function clearThinkingTimer() {
  if (thinkingTimerId !== null) {
    clearInterval(thinkingTimerId);
    thinkingTimerId = null;
  }
}

watch(
  () => props.thinking,
  (isThinking) => {
    clearThinkingTimer();
    if (isThinking) {
      thinkingStartedAt = Date.now();
      thinkingElapsedMs.value = 0;
      if (typeof window !== 'undefined') {
        thinkingTimerId = setInterval(() => {
          thinkingElapsedMs.value = Math.max(0, Date.now() - thinkingStartedAt);
        }, 100);
      }
    } else {
      thinkingElapsedMs.value = 0;
    }
  },
  { immediate: true },
);

onUnmounted(() => {
  clearThinkingTimer();
});

const liveElapsedLabel = computed(() => `${(thinkingElapsedMs.value / 1000).toFixed(1)}s`);

const liveStatusHint = computed(() => {
  if (props.reconnecting) return '网络波动，正在恢复连接…';
  if (props.cancelRequested) return '正在停止生成…';
  if (props.streamingText) return '正在流式生成搭配说明';
  if (props.previewItems.length > 0) {
    return `已锁定 ${props.previewItems.length} 款校内现货，正在组织推荐…`;
  }
  if (props.streamStage === 'generating') return '已连接模型，正在构思并输出回答…';
  if (thinkingElapsedMs.value >= 2000) return '正在核验校内门店实时现货与价格，马上开始输出…';
  return props.stageLabel || '正在理解需求并检索校内实时现货…';
});

let lastStreamScrollAt = 0;

function scrollAnchorIntoView(instant = false) {
  if (typeof window === 'undefined') return;
  const el = scrollAnchorRef.value;
  if (!el || typeof el.scrollIntoView !== 'function') return;
  const rect = el.getBoundingClientRect?.();
  if (rect && rect.bottom > window.innerHeight - 90) {
    el.scrollIntoView({ behavior: instant ? 'auto' : 'smooth', block: 'nearest' });
  }
}

watch(
  () => [
    props.messages.length,
    props.streamingText?.length || 0,
    lastAssistantMessage.value?.displayedContent?.length || 0,
    props.previewItems?.length || 0,
  ],
  async ([msgLen], [prevMsgLen]) => {
    const isDiscrete = msgLen !== prevMsgLen;
    const isLiveStream = Boolean(props.thinking || lastAssistantMessage.value?.streamingReveal);
    if (!isDiscrete && isLiveStream) {
      const now = Date.now();
      if (now - lastStreamScrollAt < 110) return;
      lastStreamScrollAt = now;
    }
    await nextTick();
    scrollAnchorIntoView(!isDiscrete && isLiveStream);
  },
);
</script>

<template>
  <section class="chat-thread" aria-label="AI对话">
    <div v-if="!messages.length" class="chat-welcome wenwen-welcome">
      <div class="wenwen-welcome-head">
        <span class="chat-welcome-icon" aria-hidden="true">
          <svg
            width="21"
            height="21"
            viewBox="0 0 24 24"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M11 3L13.1 8.9L19 11L13.1 13.1L11 19L8.9 13.1L3 11L8.9 8.9L11 3Z"
              fill="currentColor"
              fill-opacity="0.18"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linejoin="round"
            />
            <path
              d="M18.5 15L19.4 17.6L22 18.5L19.4 19.4L18.5 22L17.6 19.4L15 18.5L17.6 17.6L18.5 15Z"
              fill="currentColor"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linejoin="round"
            />
          </svg>
        </span>
        <div>
          <h2>今天想买点什么？</h2>
          <p>支持流式问答与嵌入式生成式 UI：直出比价矩阵、预算进度、实时订单与现货搭配</p>
        </div>
      </div>
      <div class="wenwen-scene-grid">
        <button
          v-for="scene in sceneCards"
          :key="scene.title"
          type="button"
          class="wenwen-scene-card"
          :disabled="thinking"
          @click="$emit('prompt', scene.query)"
        >
          <span class="wenwen-scene-top" aria-hidden="true">
            <span class="wenwen-scene-ico"><Icon :name="scene.icon" :size="15" /></span>
            <span class="wenwen-scene-arrow"><Icon name="arrowUpRight" :size="14" /></span>
          </span>
          <strong>{{ scene.title }}</strong>
          <small>{{ scene.desc }}</small>
        </button>
      </div>
    </div>

    <div
      v-for="(message, index) in messages"
      :key="index"
      class="chat-row"
      :class="message.role === 'user' ? 'is-user' : 'is-assistant'"
    >
      <span v-if="message.role !== 'user'" class="chat-avatar" aria-hidden="true">
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
        >
          <path
            d="M11 3L13.1 8.9L19 11L13.1 13.1L11 19L8.9 13.1L3 11L8.9 8.9L11 3Z"
            fill="currentColor"
            fill-opacity="0.18"
            stroke="currentColor"
            stroke-width="1.9"
            stroke-linejoin="round"
          />
          <path
            d="M18.5 15L19.4 17.6L22 18.5L19.4 19.4L18.5 22L17.6 19.4L15 18.5L17.6 17.6L18.5 15Z"
            fill="currentColor"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linejoin="round"
          />
        </svg>
      </span>
      <div class="chat-body">
        <!-- GenUI Block 1: 折叠式 AI 实时核验步骤摘要 -->
        <details v-if="message.role !== 'user' && message.traceMeta" class="guide-trace-details">
          <summary class="guide-trace-summary">
            <Icon name="shield" :size="13" />
            <span>
              已完成校内现货实时核验
              <template v-if="message.traceMeta.itemCount">
                · 匹配 {{ message.traceMeta.itemCount }} 款
              </template>
              <template v-if="formatLatency(message.traceMeta.latencyMs)">
                · {{ formatLatency(message.traceMeta.latencyMs) }}
              </template>
            </span>
            <span v-if="modeBadgeText(message.traceMeta.mode)" class="guide-mode-pill">
              {{ modeBadgeText(message.traceMeta.mode) }}
            </span>
            <span class="guide-trace-caret" aria-hidden="true">
              <Icon name="chevronDown" :size="12" />
            </span>
          </summary>
          <ol class="guide-trace-steps">
            <li v-for="step in doneSteps" :key="step.id" class="guide-trace-step is-done">
              <span class="guide-step-dot" aria-hidden="true">
                <Icon name="check" :size="10" />
              </span>
              <span>{{ step.label }}</span>
            </li>
          </ol>
        </details>

        <!-- 主消息气泡（支持尾段 60fps 平滑流式打字与光标） -->
        <div v-if="message.role === 'user'" class="chat-bubble">{{ message.content }}</div>
        <div
          v-else
          class="chat-bubble chat-rich-lines"
          :class="{ 'chat-streaming-bubble': message.streamingReveal }"
        >
          <p
            v-for="(block, pi) in messageBlocksList[index]"
            :key="pi"
            class="chat-rich-line"
            :class="{
              'chat-rich-knowledge': block.kind === 'knowledge',
              'chat-bullet-line': block.kind === 'bullet',
            }"
          >
            <span
              v-if="block.kind === 'knowledge'"
              class="knowledge-source-badge"
              aria-hidden="true"
            >
              <Icon name="book" :size="13" />
            </span>
            <span v-else-if="block.kind === 'bullet'" class="chat-bullet-marker" aria-hidden="true">
              {{ block.marker }}
            </span>
            <span :class="block.kind === 'knowledge' ? 'knowledge-source-text' : 'chat-line-body'">
              <template v-for="(seg, si) in block.segments" :key="si">
                <strong v-if="seg.kind === 'bold'" class="chat-bold-token">{{ seg.text }}</strong>
                <span v-else-if="seg.kind === 'price'" class="chat-price-token">
                  {{ seg.text }}
                </span>
                <template v-else>{{ seg.text }}</template>
              </template>
              <span
                v-if="message.streamingReveal && pi === messageBlocksList[index].length - 1"
                class="stream-cursor"
                aria-hidden="true"
              ></span>
            </span>
          </p>
        </div>

        <div v-if="friendlyWarning(message.warning)" class="message-warning">
          {{ friendlyWarning(message.warning) }}
        </div>

        <!-- GenUI Block 2: 嵌入式当轮动态推荐 / 自动 PK 对比矩阵卡片 -->
        <div
          v-if="message.role !== 'user' && isMessageActiveProposalOwner(index)"
          class="genui-inline-block guide-inline-proposal-wrap"
          :class="{ 'is-settled': message.transitionedFromPreview }"
        >
          <GuideRecommendations
            :items="displayItems"
            :selected-ids="selectedIds"
            :total="total"
            :feedback="proposalFeedback"
            :preview="preview"
            :preview-stage="false"
            :thinking="thinking"
            :confirming="confirmingProposal"
            :rejecting="rejectingProposal"
            :proposal-status="proposalStatus"
            :budget-max-cent="budgetMaxCent"
            :expires-at="proposalExpiresAt"
            :default-view="messageProposalDefaultView(message)"
            :same-store-unavailable="
              String(message.warning || '').includes('暂无单家自提点同时售卖')
            "
            @toggle="$emit('toggle', $event)"
            @detail="$emit('detail', $event)"
            @swap-item="$emit('swap-item', $event)"
            @prompt="$emit('prompt', $event)"
            @reject="$emit('reject')"
            @confirm="$emit('confirm')"
            @cart="$emit('cart')"
          />
        </div>

        <!-- GenUI Block 2B: 历史轮次保留的只读方案快照（多轮对话不丢上下文） -->
        <div
          v-else-if="
            message.role !== 'user' &&
            message.proposalSnapshot?.items?.length &&
            index !== lastAssistantIndex
          "
          class="genui-history-snapshot"
        >
          <div class="genui-history-head">
            <span class="genui-widget-badge">本轮方案记录</span>
            <small>
              {{ message.proposalSnapshot.items.length }} 款商品 · 合计
              {{ fixedMoney(snapshotTotal(message.proposalSnapshot)) }}
            </small>
          </div>
          <div class="genui-history-pills">
            <button
              v-for="item in message.proposalSnapshot.items"
              :key="item.skuId"
              type="button"
              class="genui-history-item-pill"
              :disabled="!item.detailAvailable || !item.productId"
              @click="$emit('detail', item)"
            >
              <span>{{ item.title }}</span>
              <small>{{
                item.merchantName || (item.merchantId ? shopName(item.merchantId) : '校内自提点')
              }}</small>
              <b>{{ fixedMoney(item.priceCent) }}</b>
            </button>
          </div>
        </div>

        <!-- GenUI Block 3: 嵌入式真实订单与取件码状态组件 -->
        <div v-if="message.role !== 'user' && message.orderCard" class="genui-inline-block">
          <GenUiOrderCard
            :orders="message.orderCard.orders"
            :loading="message.orderCard.loading"
            @open-orders="$emit('open-orders')"
            @open-order="$emit('open-order', $event)"
            @prompt="$emit('prompt', $event)"
          />
        </div>

        <!-- GenUI Block 4: 嵌入式模糊需求澄清选择器组件 -->
        <div
          v-if="message.role !== 'user' && shouldRenderClarify(message, index)"
          class="genui-inline-block"
        >
          <GenUiClarifyCard :disabled="thinking" @prompt="$emit('prompt', $event)" />
        </div>

        <!-- GenUI Block 5: 门店规则知识引用卡片 -->
        <div v-if="message.citations?.length" class="citation-chips">
          <details
            v-for="(citation, ci) in message.citations"
            :key="citation.documentId || ci"
            class="citation-chip"
          >
            <summary>
              <span class="citation-book-badge" aria-hidden="true">
                <Icon name="book" :size="13" />
              </span>
              <span class="citation-title-text">{{ citation.title || '参考说明' }}</span>
              <span class="citation-chevron" aria-hidden="true">
                <Icon name="chevronDown" :size="13" />
              </span>
            </summary>
            <p v-if="citation.snippet">{{ citation.snippet }}</p>
          </details>
        </div>

        <div
          v-if="message.role === 'assistant' && message.citationStatus === 'MISSING'"
          class="message-warning"
        >
          历史消息没有可恢复的引用记录
        </div>
        <div
          v-if="message.role === 'assistant' && message.citationStatus === 'HIDDEN'"
          class="message-warning"
        >
          当前无法核验这条历史引用，来源已隐藏
        </div>

        <!-- GenUI Block 6: 零打字上下文追问胶囊 -->
        <div
          v-if="index === lastAssistantIndex && followUpChips.length"
          class="guide-followup-bar"
          aria-label="快捷追问"
        >
          <button
            v-for="chip in followUpChips"
            :key="chip.label"
            type="button"
            class="guide-followup-chip"
            @click="$emit('prompt', chip.query)"
          >
            <Icon :name="chip.icon" :size="12" />
            <span>{{ chip.label }}</span>
          </button>
        </div>

        <span class="chat-timestamp"
          >{{ message.time || '刚刚' }} <span v-if="message.demo">· 示例</span></span
        >
      </div>
    </div>

    <!-- 流式生成中的活体 AI 回合：3 步核验条 + 60fps 实时逐字气泡 + 实时生长的候选卡片 -->
    <div v-if="thinking" class="chat-row is-assistant">
      <span class="chat-avatar" aria-hidden="true">
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
        >
          <path
            d="M11 3L13.1 8.9L19 11L13.1 13.1L11 19L8.9 13.1L3 11L8.9 8.9L11 3Z"
            fill="currentColor"
            fill-opacity="0.18"
            stroke="currentColor"
            stroke-width="1.9"
            stroke-linejoin="round"
          />
          <path
            d="M18.5 15L19.4 17.6L22 18.5L19.4 19.4L18.5 22L17.6 19.4L15 18.5L17.6 17.6L18.5 15Z"
            fill="currentColor"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linejoin="round"
          />
        </svg>
      </span>
      <div class="chat-body">
        <details
          class="typing-bubble guide-trace-details is-live"
          :open="!streamingText"
          role="status"
          aria-live="polite"
        >
          <summary class="guide-trace-summary">
            <span class="guide-live-pulse" aria-hidden="true"></span>
            <span class="guide-trace-live-label">{{ liveStatusHint }}</span>
            <span class="guide-live-timer" aria-hidden="true">{{ liveElapsedLabel }}</span>
            <span v-if="previewItems.length > 0" class="guide-trace-count">
              已核验 {{ previewItems.length }} 款现货
            </span>
            <span class="guide-trace-caret" aria-hidden="true">
              <Icon name="chevronDown" :size="12" />
            </span>
          </summary>
          <div v-if="!streamingText" class="guide-live-progress-rail" aria-hidden="true">
            <span class="guide-live-progress-bar"></span>
          </div>
          <ol class="guide-trace-steps">
            <li
              v-for="step in liveSteps"
              :key="step.id"
              class="guide-trace-step"
              :class="'is-' + step.state"
            >
              <span class="guide-step-dot" aria-hidden="true">
                <Icon v-if="step.state === 'done'" name="check" :size="10" />
              </span>
              <span>{{ step.label }}</span>
            </li>
          </ol>
        </details>

        <div v-if="!streamingText" class="guide-live-skeleton" aria-hidden="true">
          <div class="guide-skeleton-line is-w1"></div>
          <div class="guide-skeleton-line is-w2"></div>
          <div class="guide-skeleton-row">
            <div class="guide-skeleton-line is-w3"></div>
            <span class="stream-cursor"></span>
          </div>
        </div>

        <div v-if="streamingText" class="chat-bubble chat-rich-lines chat-streaming-bubble">
          <p
            v-for="(block, pi) in streamingBlocks"
            :key="pi"
            class="chat-rich-line"
            :class="{
              'chat-rich-knowledge': block.kind === 'knowledge',
              'chat-bullet-line': block.kind === 'bullet',
            }"
          >
            <span
              v-if="block.kind === 'knowledge'"
              class="knowledge-source-badge"
              aria-hidden="true"
            >
              <Icon name="book" :size="13" />
            </span>
            <span v-else-if="block.kind === 'bullet'" class="chat-bullet-marker" aria-hidden="true">
              {{ block.marker }}
            </span>
            <span class="streaming-line-text">
              <template v-for="(seg, si) in block.segments" :key="si">
                <strong v-if="seg.kind === 'bold'" class="chat-bold-token">{{ seg.text }}</strong>
                <span v-else-if="seg.kind === 'price'" class="chat-price-token">
                  {{ seg.text }}
                </span>
                <template v-else>{{ seg.text }}</template>
              </template>
              <span
                v-if="pi === streamingBlocks.length - 1"
                class="stream-cursor"
                aria-hidden="true"
              ></span>
            </span>
          </p>
        </div>

        <!-- 实时流式生长的现货候选 GenUI 组件（与最终推荐无缝原地衔接） -->
        <div
          v-if="isPreviewStage && previewItems.length"
          class="genui-inline-block guide-inline-proposal-wrap"
        >
          <GuideRecommendations
            :items="previewItems"
            :selected-ids="selectedIds"
            :total="total"
            feedback=""
            :preview="preview"
            :preview-stage="true"
            :thinking="true"
            :confirming="false"
            :rejecting="false"
            proposal-status="PENDING"
            :budget-max-cent="budgetMaxCent"
            @detail="$emit('detail', $event)"
          />
        </div>
      </div>
    </div>

    <div v-if="error" class="inline-error"><Icon name="alert" :size="17" />{{ error }}</div>
    <div ref="scrollAnchorRef" class="chat-scroll-anchor" aria-hidden="true"></div>
  </section>
</template>
