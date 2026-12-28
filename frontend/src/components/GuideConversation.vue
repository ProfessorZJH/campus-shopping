<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import GenUiClarifyCard from './GenUiClarifyCard.vue';
import GenUiOrderCard, { type GenUiOrderSummary } from './GenUiOrderCard.vue';
import BuyerThoughtTrace, { type BuyerToolStep } from './BuyerThoughtTrace.vue';
import GenUiBlockList from './genui/GenUiBlockList.vue';
import GenUiMarkdownBlock from './genui/GenUiMarkdownBlock.vue';
import GenUiSkeletonBlock from './genui/GenUiSkeletonBlock.vue';
import type { GenUiBlock } from './genui/types';
import GuideRecommendations from './GuideRecommendations.vue';
import {
  buildFollowUpChips,
  detectPreferredProposalView,
  extractCopyableMarkdown,
  formatDisplayCitationTitle,
  isOrderInquiryAnswer,
  normalizeCanonicalStageKey,
  resolveVerificationSteps,
  shouldShowClarifySelector,
  shouldShowProactiveProductSkeleton,
  upsertCanonicalStageStep,
  type GenUiProposalViewMode,
  type StageStepItem,
} from '../services/guide-helpers';
import { resolveGuideDegradedNotice } from '../services/product-attributes';
import { shopName } from '../services/store.js';

interface Citation {
  documentId?: string;
  title?: string;
  snippet?: string;
}

export interface StageStepRecord {
  stage: string;
  label: string;
  detail?: string | null;
  candidateCount?: number | null;
  merchantCount?: number | null;
}

export interface TraceMeta {
  latencyMs?: number;
  mode?: string;
  retrievalMode?: string;
  answerSource?: string | null;
  fallbackReason?: string | null;
  genUiParseStatus?: string | null;
  model?: string | null;
  totalTokens?: number | null;
  itemCount?: number;
  candidateCount?: number | null;
  merchantCount?: number | null;
  stageSteps?: StageStepRecord[];
}

export interface ProposalSnapshotItem {
  skuId: string;
  productId?: string | null;
  merchantId?: string;
  merchantName?: string;
  categoryCode?: string;
  categoryName?: string;
  badge?: string;
  stockText?: string;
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
  itemCount?: number;
  totalQty?: number;
  totalCent?: number;
  defaultView?: GenUiProposalViewMode;
  budgetMaxCent?: number | null;
}

export interface MessageAttachment {
  dataUrl: string;
  filename?: string;
  recognizedName?: string;
}

export interface Message {
  id?: string;
  role: string;
  content: string;
  displayContent?: string;
  displayedContent?: string;
  streamingReveal?: boolean;
  cancelled?: boolean;
  attachment?: MessageAttachment | null;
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
  blocks?: GenUiBlock[];
  _finalBlocks?: GenUiBlock[];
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
    stageDetail?: string | null;
    stageCandidateCount?: number | null;
    stageMerchantCount?: number | null;
    stageTrail?: StageStepRecord[];
    liveThoughtText?: string;
    liveToolSteps?: BuyerToolStep[];
    streamingText?: string;
    streamingGenUiBlocks?: GenUiBlock[];
    error: string;
    preview?: boolean;
    previewItems?: ProposalSnapshotItem[];
    previewCitations?: Citation[];
    displayItems?: ProposalSnapshotItem[];
    selectedIds?: string[];
    itemQuantities?: Record<string, number>;
    highlightedSkuId?: string;
    highlightedCiteId?: string;
    total?: number;
    showProposal?: boolean;
    isPreviewStage?: boolean;
    activeProposalId?: string | null;
    proposalStatus?: string;
    proposalFeedback?: string;
    confirmingProposal?: boolean;
    rejectingProposal?: boolean;
    multiStore?: boolean;
    budgetMaxCent?: number | null;
    proposalExpiresAt?: string | null;
    liveHasPendingProposalUi?: boolean;
    isMobile?: boolean;
    roleMode?: 'consumer' | 'merchant' | 'admin';
  }>(),
  {
    preview: false,
    stageDetail: null,
    stageCandidateCount: null,
    stageMerchantCount: null,
    stageTrail: () => [],
    liveThoughtText: '',
    liveToolSteps: () => [],
    streamingGenUiBlocks: () => [],
    previewItems: () => [],
    previewCitations: () => [],
    displayItems: () => [],
    selectedIds: () => [],
    itemQuantities: () => ({}),
    highlightedSkuId: '',
    highlightedCiteId: '',
    total: 0,
    showProposal: false,
    isPreviewStage: false,
    activeProposalId: null,
    proposalStatus: 'PENDING',
    proposalFeedback: '',
    confirmingProposal: false,
    rejectingProposal: false,
    multiStore: false,
    budgetMaxCent: null,
    proposalExpiresAt: null,
    liveHasPendingProposalUi: false,
    isMobile: false,
    roleMode: 'consumer',
  },
);

const emit = defineEmits<{
  prompt: [query: string];
  'open-orders': [];
  'open-order': [orderId: string];
  toggle: [skuId: string];
  detail: [item: ProposalSnapshotItem];
  'swap-item': [item: ProposalSnapshotItem];
  'like-item': [item: ProposalSnapshotItem];
  reject: [];
  confirm: [payload?: { selectedSkuIds: string[]; itemQuantities: Record<string, number> }];
  cart: [];
  'open-canvas': [tab: 'proposal' | 'compare' | 'bag'];
  'inspect-sku': [skuId: string, label: string];
  'inspect-cite': [citeId: string, label: string];
  'scroll-bottom-change': [visible: boolean];
  regenerate: [messageIndex: number];
  'edit-resend': [question: string];
  'sync-draft': [payload: { selectedSkuIds: string[]; itemQuantities: Record<string, number> }];
  'assistant-action': [payload: { prompt: string; variables?: Record<string, unknown> }];
}>();

const threadRef = ref<HTMLElement | null>(null);
const scrollAnchorRef = ref<HTMLElement | null>(null);
const isNearBottom = ref(true);

// o3 风格思维链手风琴开关：流式阶段默认展开，正文一开流即平滑自动折叠，用户随时可手动切换
const liveAccordionManual = ref<boolean | null>(null);
const expandedTraces = reactive<Record<string, boolean>>({});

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
  const sourceItems =
    props.displayItems && props.displayItems.length
      ? props.displayItems
      : lastAssistantMessage.value.proposalSnapshot?.items || [];
  const itemTitles = sourceItems.map((item) => String(item?.title || '').trim()).filter(Boolean);
  return buildFollowUpChips({
    lastQuestion: lastUserQuestion.value,
    lastAnswer: lastAssistantMessage.value.content,
    hasProposal: Boolean(props.showProposal && !props.isPreviewStage),
    multiStore: Boolean(props.multiStore),
    budgetCent: props.budgetMaxCent,
    isOrderInquiry: activeOrderInquiry.value,
    itemTitles,
    variant: 'research',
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

function showCancelledPill(message: Message): boolean {
  if (!message.cancelled) return false;
  if (hasStructuredBlocks(message)) {
    const mdText = (message.blocks || [])
      .filter((b) => b && b.kind === 'markdown' && b.status !== 'dropped')
      .map((b) => String(b.text || '').trim())
      .filter(Boolean)
      .join('\n')
      .trim();
    const hasUi = (message.blocks || []).some(
      (b) => b && b.kind === 'ui' && b.status !== 'dropped',
    );
    if (!hasUi && (!mdText || /^已停止生成[。.!！]*$/.test(mdText))) {
      return false;
    }
    return true;
  }
  const visible = String(messageVisibleText(message) || '').trim();
  if (!visible || /^已停止生成[。.!！]*$/.test(visible)) {
    return false;
  }
  return true;
}

const activeProposalOwnerIndex = computed(() => {
  if (!props.showProposal || props.isPreviewStage || (props.displayItems?.length || 0) === 0) {
    return -1;
  }
  const pid = String(props.activeProposalId || '').trim();
  if (pid) {
    for (let i = props.messages.length - 1; i >= 0; i -= 1) {
      const msg = props.messages[i];
      if (!msg || msg.role !== 'assistant') continue;
      if (msg.proposalSnapshot?.proposalId === pid) return i;
      const blockMatch =
        Array.isArray(msg.blocks) &&
        msg.blocks.some(
          (b) =>
            b &&
            b.kind === 'ui' &&
            ((b.component === 'proposal_cards' && String(b.props?.proposalId || '') === pid) ||
              (b.component === 'intelligent_ui' &&
                String(b.props?.authority?.proposalId || '') === pid)),
        );
      if (blockMatch) return i;
    }
  }
  for (let i = props.messages.length - 1; i >= 0; i -= 1) {
    const msg = props.messages[i];
    if (
      !msg ||
      msg.role !== 'assistant' ||
      (!messageHasUiComponent(msg, 'proposal_cards') &&
        !messageHasUiComponent(msg, 'intelligent_ui'))
    )
      continue;
    if (pid) {
      const hasConflictingPid =
        Array.isArray(msg.blocks) &&
        msg.blocks.some((b) => {
          if (!b || b.kind !== 'ui' || b.status === 'dropped') return false;
          const bPid =
            b.component === 'proposal_cards'
              ? String(b.props?.proposalId || '').trim()
              : b.component === 'intelligent_ui'
                ? String(b.props?.authority?.proposalId || '').trim()
                : '';
          return Boolean(bPid) && bPid !== pid;
        });
      if (hasConflictingPid) continue;
    }
    return i;
  }
  return lastAssistantIndex.value;
});

function isMessageActiveProposalOwner(index: number): boolean {
  return index >= 0 && index === activeProposalOwnerIndex.value;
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
  if (messageHasUiComponent(message, 'intelligent_ui')) return false;
  const qText = String(message.questionText || lastUserQuestion.value || '');
  const aText = String(message.content || '');
  if (
    /几点|关门|营业|售后|怎么退|退款|退货|规则|自提点|核销|取货|保质期/.test(qText) ||
    /门店公开说明|营业/.test(aText)
  ) {
    return false;
  }
  if (typeof message.showClarify === 'boolean') return message.showClarify;
  return shouldShowClarifySelector({
    question: qText,
    answer: aText,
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

function dedupStageSteps(steps?: StageStepRecord[]): StageStepItem[] {
  let acc: StageStepItem[] = [];
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step) continue;
    acc = upsertCanonicalStageStep(acc, step);
  }
  return acc;
}

const normalizedLiveTrail = computed(() => dedupStageSteps(props.stageTrail));
const activeLiveStageKey = computed(() =>
  normalizeCanonicalStageKey(props.streamStage || 'recall'),
);

function itemSnapshotQty(item: ProposalSnapshotItem): number {
  const parsed = Math.trunc(Number(item?.quantity || 1));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function snapshotItemCount(snapshot: ProposalSnapshot): number {
  if (typeof snapshot.itemCount === 'number' && snapshot.itemCount > 0) {
    return Math.trunc(snapshot.itemCount);
  }
  return (snapshot.items || []).length;
}

function snapshotTotalQty(snapshot: ProposalSnapshot): number {
  if (typeof snapshot.totalQty === 'number' && snapshot.totalQty > 0) {
    return Math.trunc(snapshot.totalQty);
  }
  return (snapshot.items || []).reduce((sum, item) => sum + itemSnapshotQty(item), 0);
}

function snapshotTotal(snapshot: ProposalSnapshot): number {
  if (typeof snapshot.totalCent === 'number' && Number.isFinite(snapshot.totalCent)) {
    return Math.max(0, Math.trunc(snapshot.totalCent));
  }
  return (snapshot.items || []).reduce(
    (sum, item) => sum + Number(item.priceCent || 0) * itemSnapshotQty(item),
    0,
  );
}

function formatLatency(ms?: number): string {
  const num = Number(ms || 0);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num < 1000) return `${Math.round(num)}ms`;
  return `${(num / 1000).toFixed(1)}s`;
}

function modeBadgeText(metaOrMode?: TraceMeta | string): string {
  const mode = typeof metaOrMode === 'string' ? metaOrMode : metaOrMode?.mode;
  const source = typeof metaOrMode === 'string' ? '' : String(metaOrMode?.answerSource || '');
  const parseStatus =
    typeof metaOrMode === 'string' ? '' : String(metaOrMode?.genUiParseStatus || '');
  if (source === 'LOCAL_FALLBACK' || mode === 'LOCAL_FALLBACK') return '模型故障·本地兜底';
  if (source === 'GUARDRAIL_REWRITE') return '实时核验改写';
  if (source === 'REAL_LLM_PARSE_FALLBACK' || parseStatus === 'FALLBACK_BLOCKS') {
    return mode === 'LLM' ? '模型文本·兜底卡片' : '基础检索降级模式';
  }
  if (source === 'RULE_FAST_PATH') return '规则快路径';
  if (mode === 'LOCAL_RETRIEVAL_DEMO' || source === 'LLM_UNCONFIGURED') return '基础检索降级模式';
  if (source === 'REAL_LLM' && parseStatus === 'PARTIAL_DROPPED') return '部分UI块已跳过';
  return '';
}

function friendlyWarning(raw?: string, mode?: string, traceMeta?: TraceMeta): string {
  return resolveGuideDegradedNotice(mode, raw, traceMeta || null);
}

const liveStreamingMarkdownBlock = computed<GenUiBlock>(() => ({
  id: 'live-streaming-md',
  kind: 'markdown',
  text: props.streamingText || '',
  status: 'streaming',
}));

const hasLiveInterleavedBlocks = computed(
  () => Array.isArray(props.streamingGenUiBlocks) && props.streamingGenUiBlocks.length > 0,
);

const liveHasVisibleContent = computed(
  () => Boolean(props.streamingText) || hasLiveInterleavedBlocks.value,
);

const showProactiveSkeleton = computed(() => {
  if (!props.thinking) return false;
  if (
    props.streamStage !== 'recall' &&
    props.streamStage !== 'verifying' &&
    props.streamStage !== 'generating'
  ) {
    return false;
  }
  if (hasLiveInterleavedBlocks.value || Boolean(props.streamingText)) return false;
  if (props.isPreviewStage && (props.previewItems?.length || 0) > 0) return false;
  return shouldShowProactiveProductSkeleton(lastUserQuestion.value);
});

const liveThinkingExpanded = computed(() =>
  liveAccordionManual.value !== null ? liveAccordionManual.value : !liveHasVisibleContent.value,
);

function toggleLiveAccordion() {
  liveAccordionManual.value = !liveThinkingExpanded.value;
}

function isTraceExpanded(message: Message, index: number): boolean {
  const key = message.id || `msg-${index}`;
  return Boolean(expandedTraces[key]);
}

function toggleTraceExpanded(message: Message, index: number) {
  const key = message.id || `msg-${index}`;
  expandedTraces[key] = !expandedTraces[key];
}

function completedTracePillText(message: Message): string {
  const meta = message.traceMeta;
  if (!meta) return '';
  const parts: string[] = [];
  if (Number(meta.itemCount || 0) > 0) {
    parts.push(`已核验 ${meta.itemCount} 款校内现货`);
  } else if (typeof meta.candidateCount === 'number' && meta.candidateCount > 0) {
    parts.push(`已检索 ${meta.candidateCount} 款候选`);
  } else {
    parts.push('已完成实时核验');
  }
  if (typeof meta.merchantCount === 'number' && meta.merchantCount > 0) {
    parts.push(`${meta.merchantCount} 家门店`);
  }
  const lat = formatLatency(meta.latencyMs);
  if (lat) parts.push(lat);
  return parts.join(' · ');
}

function shouldShowCompletedTrace(message: Message): boolean {
  if (message.role === 'user' || !message.traceMeta) return false;
  if (modeBadgeText(message.traceMeta)) return true;
  return (
    Number(message.traceMeta.itemCount || 0) > 0 ||
    Number(message.traceMeta.candidateCount || 0) > 0 ||
    Boolean(message.traceMeta.stageSteps && message.traceMeta.stageSteps.length > 0)
  );
}

const liveStreamingHasProposalUi = computed(
  () =>
    props.liveHasPendingProposalUi ||
    (hasLiveInterleavedBlocks.value &&
      props.streamingGenUiBlocks.some(
        (b) =>
          b &&
          b.kind === 'ui' &&
          (b.component === 'proposal_cards' ||
            b.component === 'compare_matrix' ||
            b.component === 'intelligent_ui'),
      )),
);

function hasStructuredBlocks(message: Message): boolean {
  const hasUi = (list?: GenUiBlock[]) =>
    Array.isArray(list) && list.some((b) => b && b.kind === 'ui');
  return hasUi(message.blocks) || hasUi(message._finalBlocks);
}

function messageHasUiComponent(message: Message, component: string): boolean {
  const hasComp = (list?: GenUiBlock[]) =>
    Array.isArray(list) && list.some((b) => b && b.kind === 'ui' && b.component === component);
  return hasComp(message.blocks) || hasComp(message._finalBlocks);
}

function messageHasActiveIntelligentUi(message?: Message | null): boolean {
  if (!message || message.role !== 'assistant') return false;
  const hasComp = (list?: GenUiBlock[]) =>
    Array.isArray(list) &&
    list.some(
      (b) => b && b.kind === 'ui' && b.component === 'intelligent_ui' && b.status !== 'dropped',
    );
  return hasComp(message.blocks) || hasComp(message._finalBlocks);
}

const liveHasIntelligentUiBlock = computed(
  () =>
    Boolean(props.thinking) &&
    hasLiveInterleavedBlocks.value &&
    props.streamingGenUiBlocks.some(
      (b) => b && b.kind === 'ui' && b.component === 'intelligent_ui' && b.status !== 'dropped',
    ),
);

const latestIntelligentUiMessageIndex = computed(() => {
  if (liveHasIntelligentUiBlock.value) {
    return props.messages.length;
  }
  for (let i = props.messages.length - 1; i >= 0; i -= 1) {
    if (messageHasActiveIntelligentUi(props.messages[i])) {
      return i;
    }
  }
  return -1;
});

function isSupersededIntelligentUiMessage(index: number): boolean {
  if (index < 0 || latestIntelligentUiMessageIndex.value < 0) return false;
  return (
    index < latestIntelligentUiMessageIndex.value &&
    messageHasActiveIntelligentUi(props.messages[index])
  );
}

function knownItemsForMessage(message: Message, index: number): any[] {
  const map = new Map<string, any>();
  const add = (list?: any[]) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (item?.skuId && !map.has(String(item.skuId))) {
        map.set(String(item.skuId), item);
      }
    }
  };
  if (isMessageActiveProposalOwner(index)) add(props.displayItems);
  add(message.proposalSnapshot?.items);
  for (const list of [message.blocks, message._finalBlocks]) {
    for (const b of Array.isArray(list) ? list : []) {
      if (b?.kind === 'ui' && Array.isArray(b.props?.items)) {
        add(b.props.items);
      }
    }
  }
  return [...map.values()];
}

function knownCitationsForMessage(message: Message): Citation[] {
  const list: Citation[] = [];
  const seen = new Set<string>();
  const add = (arr?: any[]) => {
    for (const c of Array.isArray(arr) ? arr : []) {
      const id = String(c?.documentId || '');
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      list.push(c);
    }
  };
  add(message.citations);
  for (const blockList of [message.blocks, message._finalBlocks]) {
    for (const b of Array.isArray(blockList) ? blockList : []) {
      if (
        b?.kind === 'ui' &&
        b.component === 'citation_cards' &&
        Array.isArray(b.props?.citations)
      ) {
        add(b.props.citations);
      }
    }
  }
  return list;
}

function asMarkdownBlock(message: Message, index: number): GenUiBlock {
  return {
    id: `${message.id || `msg-${index}`}:md`,
    kind: 'markdown',
    text: messageVisibleText(message),
    status: message.streamingReveal ? 'streaming' : 'done',
  };
}

// ---------- W1-4 消息动作栏状态（复制反馈、点赞/点踩、用户行内编辑） ----------
const copiedMessageKey = ref('');
let copyResetTimerId: ReturnType<typeof setTimeout> | null = null;
const feedbackByMessage = reactive<Record<string, 'up' | 'down' | null>>({});
const editingUserIndex = ref<number | null>(null);
const editingUserDraft = ref('');
const userEditTextareaRef = ref<HTMLTextAreaElement | HTMLTextAreaElement[] | null>(null);

function messageActionKey(message: Message, index: number): string {
  return String(message.id || `msg-${index}`);
}

function clearCopyTimer() {
  if (copyResetTimerId !== null) {
    clearTimeout(copyResetTimerId);
    copyResetTimerId = null;
  }
}

async function writeClipboardText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 回退到离屏 textarea 复制
  }
  try {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'true');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body?.appendChild?.(ta);
      ta.select?.();
      const ok = Boolean(document.execCommand?.('copy'));
      document.body?.removeChild?.(ta);
      return ok;
    }
  } catch {
    // 忽略受限环境剪贴板异常
  }
  return false;
}

async function copyMessageContent(message: Message, index: number) {
  const cleanText =
    message.role === 'user'
      ? String(message.displayContent || message.content || '').trim()
      : extractCopyableMarkdown(message);
  if (!cleanText) return;
  await writeClipboardText(cleanText);
  const key = messageActionKey(message, index);
  copiedMessageKey.value = key;
  clearCopyTimer();
  copyResetTimerId = setTimeout(() => {
    if (copiedMessageKey.value === key) copiedMessageKey.value = '';
    copyResetTimerId = null;
  }, 1800);
}

function canOpenCanvasForMessage(message: Message, index: number): boolean {
  if (message.role === 'user') return false;
  if (messageHasUiComponent(message, 'intelligent_ui')) return false;
  return (
    messageHasUiComponent(message, 'proposal_cards') ||
    messageHasUiComponent(message, 'compare_matrix') ||
    isMessageActiveProposalOwner(index) ||
    Boolean(message.proposalSnapshot?.items?.length)
  );
}

function canvasTabForMessage(message: Message): 'proposal' | 'compare' {
  if (
    messageHasUiComponent(message, 'compare_matrix') &&
    !messageHasUiComponent(message, 'proposal_cards')
  ) {
    return 'compare';
  }
  return 'proposal';
}

function toggleMessageThumbUp(message: Message, index: number) {
  const key = messageActionKey(message, index);
  feedbackByMessage[key] = feedbackByMessage[key] === 'up' ? null : 'up';
}

function triggerMessageThumbDown(message: Message, index: number) {
  const key = messageActionKey(message, index);
  feedbackByMessage[key] = 'down';
  if (!props.thinking) {
    emit('prompt', '换一版不同的校内现货推荐');
  }
}

async function startUserEdit(message: Message, index: number) {
  if (props.thinking) return;
  editingUserIndex.value = index;
  editingUserDraft.value = String(message.displayContent || message.content || '');
  await nextTick();
  const rawEl = userEditTextareaRef.value;
  const el = Array.isArray(rawEl) ? rawEl[0] : rawEl;
  el?.focus?.();
  if (el && typeof el.setSelectionRange === 'function') {
    const len = editingUserDraft.value.length;
    el.setSelectionRange(len, len);
  }
}

function cancelUserEdit() {
  editingUserIndex.value = null;
  editingUserDraft.value = '';
}

function submitUserEdit() {
  const clean = editingUserDraft.value.trim();
  if (!clean || props.thinking) return;
  editingUserIndex.value = null;
  editingUserDraft.value = '';
  emit('edit-resend', clean);
}

function onUserEditKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    cancelUserEdit();
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitUserEdit();
  }
}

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
      liveAccordionManual.value = null;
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

function isThreadSelfScrolling(): boolean {
  const el = threadRef.value;
  if (!el) return false;
  return el.scrollHeight > el.clientHeight + 4;
}

function measureDistanceFromBottom(): number {
  const el = threadRef.value;
  if (el && isThreadSelfScrolling()) {
    return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
  }
  if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    const doc = document.documentElement;
    if (doc && doc.scrollHeight > window.innerHeight + 4) {
      return Math.max(0, doc.scrollHeight - (window.scrollY + window.innerHeight));
    }
  }
  return 0;
}

function updateNearBottom() {
  isNearBottom.value = measureDistanceFromBottom() <= 420;
}

function onThreadScroll() {
  updateNearBottom();
}

function onWindowScroll() {
  if (!isThreadSelfScrolling()) {
    updateNearBottom();
  }
}

let rafScrollId: number | null = null;
let pendingScrollInstant = false;
let pendingScrollForce = false;
let pendingScrollPinBottom = false;

function cancelPendingRafScroll() {
  if (rafScrollId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafScrollId);
    rafScrollId = null;
  }
}

onMounted(() => {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('scroll', onWindowScroll, { passive: true });
  }
});

onUnmounted(() => {
  clearThinkingTimer();
  clearCopyTimer();
  cancelPendingRafScroll();
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('scroll', onWindowScroll);
  }
});

const showScrollToBottom = computed(
  () => !isNearBottom.value && (props.messages.length > 0 || props.thinking),
);

watch(
  showScrollToBottom,
  (visible) => {
    emit('scroll-bottom-change', visible);
  },
  { immediate: true },
);

const liveElapsedLabel = computed(() => `${(thinkingElapsedMs.value / 1000).toFixed(1)}s`);

const liveStatusHint = computed(() => {
  if (props.reconnecting) return '网络波动，正在恢复连接…';
  if (props.cancelRequested) return '正在停止生成…';
  if (liveHasVisibleContent.value) {
    const count = props.previewItems.length || props.stageCandidateCount || 0;
    if (count > 0) return `已核验 ${count} 款校内现货`;
    return '正在实时流式回答';
  }
  if (props.stageDetail) return props.stageDetail;
  if (props.previewItems.length > 0) {
    return `已锁定 ${props.previewItems.length} 款校内现货，正在组织推荐…`;
  }
  if (props.streamStage === 'generating') return '正在组织决策建议与方案…';
  return props.stageLabel || '正在理解需求并检索校内实时现货…';
});

const liveTelemetrySummary = computed(() => {
  const parts: string[] = [];
  if (typeof props.stageCandidateCount === 'number' && props.stageCandidateCount > 0) {
    parts.push(`${props.stageCandidateCount} 款候选`);
  } else if (props.previewItems.length > 0) {
    parts.push(`${props.previewItems.length} 款现货`);
  }
  if (typeof props.stageMerchantCount === 'number' && props.stageMerchantCount > 0) {
    parts.push(`${props.stageMerchantCount} 家营业门店`);
  }
  return parts.join(' · ');
});

function resolveSmartScrollTargetTop(threadEl: HTMLElement, pinBottom: boolean): number {
  const bottomAlignedTop = Math.max(0, threadEl.scrollHeight - threadEl.clientHeight);
  if (pinBottom || typeof threadEl.querySelectorAll !== 'function') {
    return bottomAlignedTop;
  }
  const streamingRow = threadEl.querySelector('.chat-row.is-streaming-row') as HTMLElement | null;
  let activeAssistantRow: HTMLElement | null = streamingRow;
  if (!activeAssistantRow) {
    const assistantRows = threadEl.querySelectorAll('.chat-row.is-assistant');
    if (assistantRows && assistantRows.length > 0) {
      activeAssistantRow = assistantRows[assistantRows.length - 1] as HTMLElement;
    }
  }
  if (!activeAssistantRow || typeof activeAssistantRow.querySelector !== 'function') {
    return bottomAlignedTop;
  }
  const iuiBlock = activeAssistantRow.querySelector(
    '[data-testid="intelligent-ui-block"], .guide-inline-proposal-wrap',
  ) as HTMLElement | null;
  if (!iuiBlock) {
    return bottomAlignedTop;
  }
  const threadRect = threadEl.getBoundingClientRect();
  const rowRect = activeAssistantRow.getBoundingClientRect();
  const blockRect = iuiBlock.getBoundingClientRect();
  const rowOffsetTop = threadEl.scrollTop + (rowRect.top - threadRect.top);
  const blockOffsetTop = threadEl.scrollTop + (blockRect.top - threadRect.top);
  const blockHeight = blockRect.height;
  const maxTopKeepHeaderVisible = Math.max(0, Math.round(rowOffsetTop - 16));
  const usableViewport = Math.max(240, threadEl.clientHeight - 28);
  if (blockHeight > 0 && blockHeight <= usableViewport) {
    const fitEntireCardTop = Math.max(
      0,
      Math.round(blockOffsetTop + blockHeight + 22 - threadEl.clientHeight),
    );
    return Math.min(bottomAlignedTop, Math.max(maxTopKeepHeaderVisible, fitEntireCardTop));
  }
  return Math.min(bottomAlignedTop, maxTopKeepHeaderVisible);
}

function performScrollToBottom(instant: boolean, force: boolean, pinBottom = false) {
  if (typeof window === 'undefined') return;
  if (!force && !isNearBottom.value) return;
  const threadEl = threadRef.value;
  if (threadEl && isThreadSelfScrolling()) {
    const targetTop = resolveSmartScrollTargetTop(threadEl, pinBottom);
    if (!pinBottom && targetTop < threadEl.scrollTop - 2) {
      return;
    }
    if (instant) {
      if (typeof threadEl.scrollTo === 'function') {
        try {
          threadEl.scrollTo({ top: targetTop, behavior: 'instant' as ScrollBehavior });
        } catch {
          threadEl.scrollTop = targetTop;
        }
      } else {
        threadEl.scrollTop = targetTop;
      }
      return;
    }
    if (typeof threadEl.scrollTo === 'function') {
      threadEl.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      threadEl.scrollTop = targetTop;
    }
    return;
  }
  const el = scrollAnchorRef.value;
  if (!el || typeof el.scrollIntoView !== 'function') return;
  el.scrollIntoView({
    behavior: (instant ? 'instant' : 'smooth') as ScrollBehavior,
    block: 'end',
  });
}

function scheduleScrollToBottom(instant: boolean, force = false, pinBottom = false) {
  pendingScrollInstant = instant;
  pendingScrollForce = pendingScrollForce || force;
  pendingScrollPinBottom = pendingScrollPinBottom || pinBottom;
  if (typeof requestAnimationFrame !== 'function') {
    const useForce = pendingScrollForce;
    const usePin = pendingScrollPinBottom;
    pendingScrollForce = false;
    pendingScrollPinBottom = false;
    performScrollToBottom(instant, useForce, usePin);
    return;
  }
  if (rafScrollId !== null) return;
  rafScrollId = requestAnimationFrame(() => {
    rafScrollId = null;
    const useInstant = pendingScrollInstant;
    const useForce = pendingScrollForce;
    const usePin = pendingScrollPinBottom;
    pendingScrollForce = false;
    pendingScrollPinBottom = false;
    performScrollToBottom(useInstant, useForce, usePin);
  });
}

function jumpToBottom() {
  isNearBottom.value = true;
  performScrollToBottom(false, true, true);
}

defineExpose({ jumpToBottom });

const streamingBlocksDeepSignature = computed(() => {
  const blocks = props.streamingGenUiBlocks;
  if (!Array.isArray(blocks) || !blocks.length) return '0:0:0:0';
  let mdChars = 0;
  let hydratedUiCount = 0;
  let skeletonUiCount = 0;
  for (const b of blocks) {
    if (!b || b.status === 'dropped') continue;
    if (b.kind === 'markdown') {
      mdChars += String(b.text || '').length;
    } else if (b.kind === 'ui') {
      if (b.status === 'skeleton') skeletonUiCount += 1;
      else hydratedUiCount += 1;
    }
  }
  return `${blocks.length}:${mdChars}:${hydratedUiCount}:${skeletonUiCount}`;
});

const lastAssistantBlocksDeepSignature = computed(() => {
  const msg = lastAssistantMessage.value;
  if (!msg) return '0:0';
  if (!Array.isArray(msg.blocks) || !msg.blocks.length) {
    return `0:${msg.displayedContent?.length || msg.content?.length || 0}`;
  }
  let mdChars = 0;
  let uiCount = 0;
  for (const b of msg.blocks) {
    if (!b || b.status === 'dropped') continue;
    if (b.kind === 'markdown') mdChars += String(b.text || '').length;
    else if (b.kind === 'ui') uiCount += 1;
  }
  return `${msg.blocks.length}:${mdChars}:${uiCount}`;
});

watch(
  () =>
    [
      props.messages.length,
      props.streamingText?.length || 0,
      streamingBlocksDeepSignature.value,
      lastAssistantBlocksDeepSignature.value,
      props.previewItems?.length || 0,
      showProactiveSkeleton.value ? 1 : 0,
    ] as const,
  async ([msgLen], [prevMsgLen]) => {
    const isDiscrete = msgLen !== prevMsgLen;
    const newestIsUser =
      isDiscrete && msgLen > (prevMsgLen || 0) && props.messages[msgLen - 1]?.role === 'user';
    if (newestIsUser) {
      isNearBottom.value = true;
    }
    if (!isNearBottom.value) return;
    const isLiveStream = Boolean(props.thinking || lastAssistantMessage.value?.streamingReveal);
    await nextTick();
    scheduleScrollToBottom(!isDiscrete && isLiveStream, newestIsUser, newestIsUser);
  },
);
</script>

<template>
  <section
    ref="threadRef"
    class="chat-thread"
    :class="{ 'is-empty': !messages.length && !thinking }"
    aria-label="AI对话"
    @scroll.passive="onThreadScroll"
  >
    <!-- ChatGPT 风格沉静居中空态欢迎语（按消费者 / 店长 / 平台角色自适应标题与副标题） -->
    <div v-if="!messages.length && !thinking" class="chat-welcome guide-empty-hero">
      <div class="guide-empty-mark" aria-hidden="true">
        <Icon name="sparkles" :size="20" />
      </div>
      <h2 v-if="roleMode === 'merchant'">门店导购与规则巡检助手</h2>
      <h2 v-else-if="roleMode === 'admin'">平台导购与服务治理巡检</h2>
      <h2 v-else>今天想在校园买点什么？</h2>
      <p v-if="roleMode === 'merchant'">以店长视角实时核验本店在售现货、公开服务规则与同品类定价</p>
      <p v-else-if="roleMode === 'admin'">
        以平台视角实时巡检各门店在售商品、公开服务规则与售后条款
      </p>
      <p v-else>实时核验校内营业门店现货与价格</p>
    </div>

    <div v-else class="chat-stream-flow">
      <div
        v-for="(message, index) in messages"
        :key="message.id || index"
        class="chat-row"
        :class="message.role === 'user' ? 'is-user' : 'is-assistant'"
      >
        <div class="chat-body">
          <!-- o3 风格折叠式实时核验摘要胶囊（纯 CSS grid-template-rows: 0fr → 1fr 平滑展开） -->
          <div
            v-if="shouldShowCompletedTrace(message)"
            class="guide-thinking-accordion"
            :class="{ 'is-open': isTraceExpanded(message, index) }"
          >
            <button
              type="button"
              class="guide-thinking-trigger"
              :aria-expanded="isTraceExpanded(message, index)"
              @click="toggleTraceExpanded(message, index)"
            >
              <span class="guide-thinking-dot is-done" aria-hidden="true">
                <Icon name="check" :size="10" :stroke="2.5" />
              </span>
              <span class="guide-thinking-label">{{ completedTracePillText(message) }}</span>
              <span v-if="modeBadgeText(message.traceMeta)" class="guide-mode-pill">
                {{ modeBadgeText(message.traceMeta) }}
              </span>
              <span class="guide-thinking-caret" aria-hidden="true">
                <Icon name="chevronDown" :size="13" />
              </span>
            </button>

            <div class="guide-thinking-panel">
              <div class="guide-thinking-inner">
                <ol class="guide-trace-steps">
                  <template v-if="message.traceMeta?.stageSteps?.length">
                    <li
                      v-for="step in dedupStageSteps(message.traceMeta.stageSteps)"
                      :key="step.stage"
                      class="guide-trace-step is-done"
                    >
                      <span class="guide-step-dot" aria-hidden="true">
                        <Icon name="check" :size="9" />
                      </span>
                      <span>{{ step.detail || step.label }}</span>
                    </li>
                  </template>
                  <template v-else>
                    <li v-for="step in doneSteps" :key="step.id" class="guide-trace-step is-done">
                      <span class="guide-step-dot" aria-hidden="true">
                        <Icon name="check" :size="9" />
                      </span>
                      <span>{{ step.label }}</span>
                    </li>
                  </template>
                </ol>
              </div>
            </div>
          </div>

          <!-- 用户消息右对齐极简气泡（支持行内编辑重发与图片附件徽章） -->
          <template v-if="message.role === 'user'">
            <div v-if="editingUserIndex === index" class="chat-user-editor">
              <textarea
                ref="userEditTextareaRef"
                v-model="editingUserDraft"
                class="chat-user-edit-input"
                rows="2"
                maxlength="500"
                aria-label="编辑消息并重发"
                @keydown="onUserEditKeydown"
              ></textarea>
              <div class="chat-user-edit-actions">
                <button type="button" class="chat-user-edit-btn is-cancel" @click="cancelUserEdit">
                  取消
                </button>
                <button
                  type="button"
                  class="chat-user-edit-btn is-submit"
                  :disabled="!editingUserDraft.trim() || thinking"
                  @click="submitUserEdit"
                >
                  发送
                </button>
              </div>
            </div>
            <div v-else class="chat-bubble">
              <div v-if="message.attachment?.dataUrl" class="chat-user-attach-badge">
                <img
                  class="chat-user-attach-thumb"
                  :src="message.attachment.dataUrl"
                  :alt="message.attachment.filename || '上传图片'"
                />
                <div class="chat-user-attach-info">
                  <span>{{
                    message.attachment.recognizedName || message.attachment.filename || '图片找同款'
                  }}</span>
                  <small v-if="message.attachment.recognizedName && message.attachment.filename">
                    {{ message.attachment.filename }}
                  </small>
                </div>
              </div>
              <span>{{ message.displayContent || message.content }}</span>
            </div>

            <div
              v-if="editingUserIndex !== index"
              class="chat-msg-actions is-user"
              aria-label="用户消息操作"
            >
              <span class="chat-action-time" :title="message.time || '刚刚'">
                {{ message.time || '刚刚' }}
              </span>
              <button
                type="button"
                class="chat-action-btn"
                :class="{ 'is-copied': copiedMessageKey === messageActionKey(message, index) }"
                aria-label="复制消息"
                :title="
                  copiedMessageKey === messageActionKey(message, index) ? '已复制' : '复制消息'
                "
                @click="copyMessageContent(message, index)"
              >
                <Icon
                  :name="copiedMessageKey === messageActionKey(message, index) ? 'check' : 'copy'"
                  :size="14"
                  :stroke="1.75"
                />
              </button>
              <button
                type="button"
                class="chat-action-btn"
                :disabled="thinking"
                aria-label="编辑并重发"
                title="编辑并重发"
                @click="startUserEdit(message, index)"
              >
                <Icon name="edit" :size="14" :stroke="1.75" />
              </button>
            </div>
          </template>

          <!-- 助手结构化 GenUI 穿插块流 -->
          <GenUiBlockList
            v-else-if="hasStructuredBlocks(message)"
            :blocks="message.blocks || []"
            :streaming="Boolean(message.streamingReveal)"
            :active-owner="isMessageActiveProposalOwner(index)"
            :active-proposal-id="activeProposalId"
            :display-items="displayItems"
            :selected-ids="selectedIds"
            :item-quantities="itemQuantities"
            :highlighted-sku-id="highlightedSkuId"
            :highlighted-cite-id="highlightedCiteId"
            :known-items="knownItemsForMessage(message, index)"
            :known-citations="knownCitationsForMessage(message)"
            :total="total"
            :feedback="proposalFeedback"
            :preview="preview"
            :thinking="thinking"
            :live-stream="false"
            :confirming="confirmingProposal"
            :rejecting="rejectingProposal"
            :proposal-status="proposalStatus"
            :budget-max-cent="budgetMaxCent"
            :expires-at="proposalExpiresAt"
            :fallback-order-card="message.orderCard || null"
            :is-mobile="isMobile"
            :historical-collapsed="isSupersededIntelligentUiMessage(index)"
            @toggle="$emit('toggle', $event)"
            @detail="$emit('detail', $event)"
            @swap-item="$emit('swap-item', $event)"
            @like-item="$emit('like-item', $event)"
            @prompt="$emit('prompt', $event)"
            @reject="$emit('reject')"
            @confirm="$emit('confirm', $event)"
            @cart="$emit('cart')"
            @open-orders="$emit('open-orders')"
            @open-order="$emit('open-order', $event)"
            @open-canvas="$emit('open-canvas', $event)"
            @inspect-sku="(id: string, lbl: string) => $emit('inspect-sku', id, lbl)"
            @inspect-cite="(id: string, lbl: string) => $emit('inspect-cite', id, lbl)"
            @sync-draft="
              (payload: { selectedSkuIds: string[]; itemQuantities: Record<string, number> }) =>
                $emit('sync-draft', payload)
            "
            @assistant-action="$emit('assistant-action', $event)"
          />

          <!-- 历史旧消息或纯文本助手回答（统一走 GenUiMarkdownBlock，共享富 Markdown 与 SKU 悬停预览） -->
          <GenUiMarkdownBlock
            v-else
            :block="asMarkdownBlock(message, index)"
            :streaming="Boolean(message.streamingReveal)"
            :known-items="knownItemsForMessage(message, index)"
            :known-citations="knownCitationsForMessage(message)"
            @inspect-sku="(id: string, lbl: string) => $emit('inspect-sku', id, lbl)"
            @inspect-cite="(id: string, lbl: string) => $emit('inspect-cite', id, lbl)"
          />

          <div
            v-if="
              !message.streamingReveal &&
              friendlyWarning(message.warning, message.traceMeta?.mode, message.traceMeta)
            "
            class="message-warning"
          >
            {{ friendlyWarning(message.warning, message.traceMeta?.mode, message.traceMeta) }}
          </div>

          <!-- 兼容兜底槽位：仅在消息不含结构化 proposal_cards / intelligent_ui 块时渲染 -->
          <div
            v-if="
              message.role !== 'user' &&
              !messageHasUiComponent(message, 'proposal_cards') &&
              !messageHasUiComponent(message, 'intelligent_ui') &&
              isMessageActiveProposalOwner(index)
            "
            class="genui-inline-block guide-inline-proposal-wrap is-breakout-wide"
            :class="{ 'is-settled': message.transitionedFromPreview }"
          >
            <GuideRecommendations
              :items="displayItems"
              :selected-ids="selectedIds"
              :item-quantities="itemQuantities"
              :highlighted-sku-id="highlightedSkuId"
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
              :is-mobile="isMobile"
              @toggle="$emit('toggle', $event)"
              @detail="$emit('detail', $event)"
              @swap-item="$emit('swap-item', $event)"
              @like-item="$emit('like-item', $event)"
              @prompt="$emit('prompt', $event)"
              @reject="$emit('reject')"
              @confirm="$emit('confirm')"
              @cart="$emit('cart')"
              @open-canvas="$emit('open-canvas', $event)"
            />
          </div>

          <!-- 历史轮次或已终结方案的紧凑只读快照 -->
          <div
            v-else-if="
              message.role !== 'user' &&
              !messageHasUiComponent(message, 'proposal_cards') &&
              !messageHasUiComponent(message, 'intelligent_ui') &&
              message.proposalSnapshot?.items?.length
            "
            class="genui-history-snapshot"
          >
            <div class="genui-history-head">
              <span
                class="genui-widget-badge"
                :class="{ 'is-live': message.proposalSnapshot.status === 'CONFIRMED' }"
                >{{
                  message.proposalSnapshot.status === 'CONFIRMED'
                    ? '已确认加购'
                    : message.proposalSnapshot.status === 'EXPIRED'
                      ? '历史方案（已过期）'
                      : message.proposalSnapshot.status === 'REJECTED'
                        ? '已收起方案'
                        : '本轮方案记录'
                }}</span
              >
              <small>
                <template
                  v-if="
                    message.proposalSnapshot.status === 'CONFIRMED' ||
                    snapshotTotalQty(message.proposalSnapshot) >
                      snapshotItemCount(message.proposalSnapshot)
                  "
                >
                  {{ snapshotItemCount(message.proposalSnapshot) }} 款
                  {{ snapshotTotalQty(message.proposalSnapshot) }} 件
                </template>
                <template v-else>{{ snapshotItemCount(message.proposalSnapshot) }} 款商品</template>
                · 合计 {{ fixedMoney(snapshotTotal(message.proposalSnapshot)) }}
              </small>
            </div>
            <div class="genui-history-pills">
              <button
                v-for="item in message.proposalSnapshot.items"
                :key="item.skuId"
                type="button"
                class="genui-history-item-pill"
                @click="$emit('detail', item)"
              >
                <span>
                  {{ item.title
                  }}<em
                    v-if="
                      message.proposalSnapshot.status === 'CONFIRMED' || itemSnapshotQty(item) > 1
                    "
                    class="genui-history-qty"
                  >
                    ×{{ itemSnapshotQty(item) }}
                  </em>
                </span>
                <small>{{
                  item.merchantName || (item.merchantId ? shopName(item.merchantId) : '校内自提点')
                }}</small>
                <b>{{ fixedMoney(Number(item.priceCent || 0) * itemSnapshotQty(item)) }}</b>
              </button>
            </div>
          </div>

          <!-- 嵌入式订单登机牌卡片（兼容无 blocks 旧消息） -->
          <div
            v-if="
              message.role !== 'user' &&
              !messageHasUiComponent(message, 'order_status') &&
              message.orderCard
            "
            class="genui-inline-block"
          >
            <GenUiOrderCard
              :orders="message.orderCard.orders"
              :loading="message.orderCard.loading"
              @open-orders="$emit('open-orders')"
              @open-order="$emit('open-order', $event)"
              @prompt="$emit('prompt', $event)"
            />
          </div>

          <!-- 嵌入式偏好澄清选择器（兼容无 blocks 旧消息） -->
          <div
            v-if="
              message.role !== 'user' &&
              !messageHasUiComponent(message, 'clarify_selector') &&
              shouldRenderClarify(message, index)
            "
            class="genui-inline-block"
          >
            <GenUiClarifyCard :disabled="thinking" @prompt="$emit('prompt', $event)" />
          </div>

          <!-- 门店规则水平换行引用胶囊（兼容无 blocks 旧消息，零 <a> 链接） -->
          <div
            v-if="
              message.citations?.length &&
              !messageHasUiComponent(message, 'citation_cards') &&
              !messageHasUiComponent(message, 'intelligent_ui')
            "
            class="citation-chips"
          >
            <details
              v-for="(citation, ci) in message.citations"
              :key="citation.documentId || ci"
              class="citation-chip"
              :class="{
                'is-highlighted':
                  Boolean(highlightedCiteId) &&
                  String(citation.documentId || '') === highlightedCiteId,
              }"
              :open="
                Boolean(highlightedCiteId) &&
                String(citation.documentId || '') === highlightedCiteId
                  ? true
                  : undefined
              "
            >
              <summary>
                <span class="citation-book-badge" aria-hidden="true">
                  <Icon name="book" :size="12" />
                </span>
                <span class="citation-title-text">{{
                  formatDisplayCitationTitle(citation.title) || '参考说明'
                }}</span>
                <span class="citation-chevron" aria-hidden="true">
                  <Icon name="chevronDown" :size="12" />
                </span>
              </summary>
              <p v-if="citation.snippet">{{ citation.snippet }}</p>
            </details>
          </div>

          <div
            v-if="
              message.role === 'assistant' &&
              message.citationStatus === 'MISSING' &&
              !hasStructuredBlocks(message) &&
              !(message.citations && message.citations.length)
            "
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

          <!-- ChatGPT 极简黑白助手消息动作条（桌面悬浮显隐，最新回合/已停止回合/移动端常驻） -->
          <div
            v-if="message.role !== 'user' && !message.streamingReveal"
            class="chat-msg-actions is-assistant"
            :class="{
              'is-latest': index === lastAssistantIndex,
              'is-cancelled': Boolean(message.cancelled),
            }"
            aria-label="助手回答操作"
          >
            <button
              type="button"
              class="chat-action-btn"
              :class="{ 'is-copied': copiedMessageKey === messageActionKey(message, index) }"
              aria-label="复制回答"
              :title="copiedMessageKey === messageActionKey(message, index) ? '已复制' : '复制回答'"
              @click="copyMessageContent(message, index)"
            >
              <Icon
                :name="copiedMessageKey === messageActionKey(message, index) ? 'check' : 'copy'"
                :size="14"
                :stroke="1.75"
              />
            </button>
            <button
              type="button"
              class="chat-action-btn"
              :disabled="thinking"
              aria-label="重新生成"
              title="重新生成"
              @click="$emit('regenerate', index)"
            >
              <Icon name="refresh" :size="14" :stroke="1.75" />
            </button>
            <button
              type="button"
              class="chat-action-btn"
              :class="{
                'is-active-up': feedbackByMessage[messageActionKey(message, index)] === 'up',
              }"
              :aria-pressed="feedbackByMessage[messageActionKey(message, index)] === 'up'"
              aria-label="回答有帮助"
              title="合胃口"
              @click="toggleMessageThumbUp(message, index)"
            >
              <Icon name="thumbUp" :size="14" :stroke="1.75" />
            </button>
            <button
              type="button"
              class="chat-action-btn"
              :class="{
                'is-active-down': feedbackByMessage[messageActionKey(message, index)] === 'down',
              }"
              :disabled="thinking"
              aria-label="换一版推荐"
              title="换一版不同的校内现货推荐"
              @click="triggerMessageThumbDown(message, index)"
            >
              <Icon name="thumbDown" :size="14" :stroke="1.75" />
            </button>
            <span v-if="showCancelledPill(message)" class="chat-cancelled-pill">已停止生成</span>
            <span class="chat-action-time" :title="message.time || '刚刚'">
              {{ message.time || '刚刚' }}<template v-if="message.demo"> · 示例</template>
            </span>
          </div>

          <!-- 零打字上下文追问胶囊 -->
          <div
            v-if="index === lastAssistantIndex && !message.cancelled && followUpChips.length"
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
        </div>
      </div>

      <!-- 实时流式 AI 回合：o3 风格可折叠思考链手风琴 + 穿插 GenUI 块 + 60fps 吐字 -->
      <div v-if="thinking" class="chat-row is-assistant is-streaming-row">
        <div class="chat-body">
          <BuyerThoughtTrace
            v-if="liveThoughtText || (liveToolSteps && liveToolSteps.length)"
            :thought-text="liveThoughtText"
            :steps="liveToolSteps"
            :streaming="thinking"
            :answer-started="liveHasVisibleContent"
            :duration-ms="thinkingElapsedMs"
          />
          <div
            v-else
            class="typing-bubble guide-thinking-accordion is-live"
            :class="{ 'is-open': liveThinkingExpanded }"
            role="status"
            aria-live="polite"
          >
            <button
              type="button"
              class="guide-thinking-trigger"
              :aria-expanded="liveThinkingExpanded"
              @click="toggleLiveAccordion"
            >
              <span class="guide-live-pulse" aria-hidden="true"></span>
              <span class="guide-thinking-label">{{ liveStatusHint }}</span>
              <span v-if="liveTelemetrySummary" class="guide-thinking-telemetry">
                {{ liveTelemetrySummary }}
              </span>
              <span class="guide-live-timer" aria-hidden="true">{{ liveElapsedLabel }}</span>
              <span class="guide-thinking-caret" aria-hidden="true">
                <Icon name="chevronDown" :size="13" />
              </span>
            </button>

            <div class="guide-thinking-panel">
              <div class="guide-thinking-inner">
                <ol class="guide-trace-steps">
                  <template v-if="normalizedLiveTrail.length">
                    <li
                      v-for="step in normalizedLiveTrail"
                      :key="step.stage"
                      class="guide-trace-step"
                      :class="step.stage === activeLiveStageKey ? 'is-active' : 'is-done'"
                    >
                      <span class="guide-step-dot" aria-hidden="true">
                        <Icon v-if="step.stage !== activeLiveStageKey" name="check" :size="9" />
                      </span>
                      <span>{{ step.detail || step.label }}</span>
                    </li>
                  </template>
                  <template v-else>
                    <li
                      v-for="step in liveSteps"
                      :key="step.id"
                      class="guide-trace-step"
                      :class="'is-' + step.state"
                    >
                      <span class="guide-step-dot" aria-hidden="true">
                        <Icon v-if="step.state === 'done'" name="check" :size="9" />
                      </span>
                      <span>{{ step.label }}</span>
                    </li>
                  </template>
                </ol>
              </div>
            </div>
          </div>

          <!-- 尚未吐出正文前展示 ChatGPT 风格呼吸圆点，提供即时在线反馈 -->
          <div v-if="!liveHasVisibleContent" class="stream-waiting-dot-row" aria-hidden="true">
            <span class="stream-cursor is-waiting"></span>
          </div>

          <!-- 实时穿插块渲染 -->
          <GenUiBlockList
            v-if="hasLiveInterleavedBlocks"
            :blocks="streamingGenUiBlocks"
            :streaming="true"
            :active-owner="false"
            :display-items="previewItems"
            :selected-ids="selectedIds"
            :item-quantities="itemQuantities"
            :highlighted-sku-id="highlightedSkuId"
            :highlighted-cite-id="highlightedCiteId"
            :known-items="previewItems"
            :known-citations="previewCitations"
            :total="total"
            :preview="preview"
            :thinking="true"
            :live-stream="true"
            :budget-max-cent="budgetMaxCent"
            :is-mobile="isMobile"
            @detail="$emit('detail', $event)"
            @swap-item="$emit('swap-item', $event)"
            @like-item="$emit('like-item', $event)"
            @prompt="$emit('prompt', $event)"
            @open-orders="$emit('open-orders')"
            @open-order="$emit('open-order', $event)"
            @open-canvas="$emit('open-canvas', $event)"
            @inspect-sku="(id: string, lbl: string) => $emit('inspect-sku', id, lbl)"
            @inspect-cite="(id: string, lbl: string) => $emit('inspect-cite', id, lbl)"
            @sync-draft="
              (payload: { selectedSkuIds: string[]; itemQuantities: Record<string, number> }) =>
                $emit('sync-draft', payload)
            "
            @assistant-action="$emit('assistant-action', $event)"
          />

          <GenUiMarkdownBlock
            v-else-if="streamingText"
            :block="liveStreamingMarkdownBlock"
            :streaming="true"
            :known-items="previewItems"
            :known-citations="previewCitations"
            @inspect-sku="(id: string, lbl: string) => $emit('inspect-sku', id, lbl)"
            @inspect-cite="(id: string, lbl: string) => $emit('inspect-cite', id, lbl)"
          />

          <!-- 商品选购核验阶段前置 shimmer 骨架，消除首字前的空白等待 -->
          <div v-if="showProactiveSkeleton" class="genui-inline-block genui-proactive-skeleton">
            <GenUiSkeletonBlock block-type="proposal_cards" />
          </div>

          <!-- 实时流式现货候选兜底卡片 -->
          <div
            v-if="isPreviewStage && previewItems.length && !liveStreamingHasProposalUi"
            class="genui-inline-block guide-inline-proposal-wrap is-breakout-wide"
          >
            <GuideRecommendations
              :items="previewItems"
              :selected-ids="selectedIds"
              :item-quantities="itemQuantities"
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

      <div ref="scrollAnchorRef" class="chat-scroll-anchor" aria-hidden="true"></div>
    </div>

    <div v-if="error" class="inline-error" role="alert">
      <Icon name="alert" :size="16" />{{ error }}
    </div>
  </section>
</template>
