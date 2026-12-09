<script setup lang="ts">
import { computed } from 'vue';
import {
  buildFollowUpChips,
  isOrderInquiryAnswer,
  parseRichBlocks,
  resolveVerificationSteps,
} from '../services/guide-helpers';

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

interface Message {
  role: string;
  content: string;
  warning?: string;
  citations?: Citation[];
  citationStatus?: string;
  time?: string;
  demo?: boolean;
  traceMeta?: TraceMeta;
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
    previewItemCount?: number;
    hasProposal?: boolean;
    multiStore?: boolean;
    budgetMaxCent?: number | null;
  }>(),
  {
    previewItemCount: 0,
    hasProposal: false,
    multiStore: false,
    budgetMaxCent: null,
  },
);

defineEmits<{
  prompt: [query: string];
  'open-orders': [];
}>();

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
    query: '预算20元以内推荐无糖饮料或咖啡，顺便问自提几点关门？',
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

const showOrderAction = computed(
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
    hasProposal: Boolean(props.hasProposal),
    multiStore: Boolean(props.multiStore),
    budgetCent: props.budgetMaxCent,
    isOrderInquiry: showOrderAction.value,
  });
});

const liveSteps = computed(() =>
  resolveVerificationSteps(
    props.streamStage || 'recall',
    props.thinking,
    (props.previewItemCount || 0) > 0,
  ),
);

const doneSteps = resolveVerificationSteps('done', false, true);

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
          <p>说清预算、口味或自提点，直接核验校内实时现货并生成可加购方案</p>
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
        <!-- 折叠式 AI 实时核验步骤摘要（默认收起，点击可查看核验链路） -->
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
              <span class="guide-step-dot" aria-hidden="true"
                ><Icon name="check" :size="10"
              /></span>
              <span>{{ step.label }}</span>
            </li>
          </ol>
        </details>

        <div v-if="message.role === 'user'" class="chat-bubble">{{ message.content }}</div>
        <div v-else class="chat-bubble chat-rich-lines">
          <p
            v-for="(block, pi) in parseRichBlocks(message.content)"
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
                <span v-else-if="seg.kind === 'price'" class="chat-price-token">{{
                  seg.text
                }}</span>
                <template v-else>{{ seg.text }}</template>
              </template>
            </span>
          </p>
        </div>

        <div v-if="friendlyWarning(message.warning)" class="message-warning">
          {{ friendlyWarning(message.warning) }}
        </div>

        <!-- 订单/取餐查询直达卡片 -->
        <div v-if="index === lastAssistantIndex && showOrderAction" class="guide-order-action-card">
          <div class="guide-order-action-copy">
            <Icon name="order" :size="16" />
            <div>
              <strong>需要核对 6 位取件码或订单状态？</strong>
              <small>直达订单中心查看实时备货进度与门店自提地址</small>
            </div>
          </div>
          <button type="button" class="guide-order-action-btn" @click="$emit('open-orders')">
            查看订单与取件码 →
          </button>
        </div>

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

        <!-- 零打字上下文追问胶囊（仅展示在最新一轮 AI 回答下方） -->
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

    <!-- 流式生成与统一 3 步核验进度条 -->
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
        <div class="typing-bubble guide-live-trace" role="status" aria-live="polite">
          <div class="typing-head">
            <i></i><i></i><i></i>
            <small v-if="reconnecting">网络波动，正在恢复…</small>
            <small v-else-if="cancelRequested">正在停止…</small>
            <small v-else>{{ stageLabel || '正在为你挑选商品…' }}</small>
            <span v-if="previewItemCount > 0" class="guide-trace-count">
              已核验 {{ previewItemCount }} 款现货
            </span>
          </div>
          <ol class="guide-trace-steps is-inline">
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
        </div>

        <div v-if="streamingText" class="chat-bubble chat-rich-lines chat-streaming-bubble">
          <p
            v-for="(block, pi) in parseRichBlocks(streamingText)"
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
                <span v-else-if="seg.kind === 'price'" class="chat-price-token">{{
                  seg.text
                }}</span>
                <template v-else>{{ seg.text }}</template>
              </template>
              <span
                v-if="pi === parseRichBlocks(streamingText).length - 1"
                class="stream-cursor"
                aria-hidden="true"
              ></span>
            </span>
          </p>
        </div>
      </div>
    </div>

    <div v-if="error" class="inline-error"><Icon name="alert" :size="17" />{{ error }}</div>
  </section>
</template>
