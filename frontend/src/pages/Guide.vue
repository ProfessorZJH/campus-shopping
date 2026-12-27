<script>
import BrandLogo from '../components/BrandLogo.vue';
import ConsumerShell from '../components/ConsumerShell.vue';
import GuideCanvasPane, {
  computeCanvasProposalTotal,
  resolveDefaultCanvasTab,
} from '../components/GuideCanvasPane.vue';
import GuideCommandPalette from '../components/GuideCommandPalette.vue';
import GuideComposer from '../components/GuideComposer.vue';
import GuideConversation from '../components/GuideConversation.vue';
import GuideHistory from '../components/GuideHistory.vue';
import GuidePreviewStrip from '../components/GuidePreviewStrip.vue';
import MemoryChipsBar from '../components/MemoryChipsBar.vue';
import HomeImageSearchModal from '../components/HomeImageSearchModal.vue';
import { api } from '../services/api.js';
import {
  formatErrorWithTrace,
  isAccountDisabledError,
  isUnauthenticatedError,
} from '../services/api-error.js';
import { citationsOf } from '../services/ai-citations';
import { DEMO_CHAT, DEMO_PRODUCTS } from '../services/demo.js';
import { createAiStreamClient, guideStageLabel } from '../services/ai-stream-client';
import { abortableWait, normalizeMessageBlocks } from '../services/guide-conversation.js';
import {
  applyStructuredConstraints,
  buildCancelledAssistantMessage,
  buildConfirmProposalPayload,
  buildConstraintActionQuery,
  buildImageSearchFollowupPrompt,
  buildSwapProposalPrompt,
  buildUiStatePayload,
  clampCanvasWidth,
  clampItemQuantity,
  detectPreferredProposalView,
  extractActiveProposalBlockItemMetaBySku,
  extractBudgetCentFromText,
  extractProposalBlockItemMetaBySku,
  formatConversationMarkdownExport,
  formatGuideTurnError,
  isOrderInquiryAnswer,
  isProposalExpired,
  mergeProposalItemsMeta,
  persistConfirmedProposalSnapshot,
  readConfirmedProposalSnapshots,
  readSidebarThreadPrefs,
  readStoredCanvasWidth,
  reconcileProposalStatusInMessages,
  resolveConversationDisplayTitle,
  shouldShowClarifySelector,
  summarizeProposalStores,
  upsertCanonicalStageStep,
  writeSidebarThreadPrefs,
} from '../services/guide-helpers';
import { countGuestBagQty, readGuestBag } from '../services/guest-bag';
import { createBlockStreamPacer, createStreamPacer } from '../services/stream-pacer';
import { AUTH_PROMPTS, openAuthModal } from '../services/auth-prompt';
import {
  store,
  go,
  skuOf,
  shopName,
  preview,
  previewGuard,
  notify,
  replaceSession,
} from '../services/store.js';
import { designTheme } from '../services/design-theme.js';
import {
  GUIDE_QUICK_ATTRIBUTE_FILTERS,
  resolveGuideDegradedNotice,
} from '../services/product-attributes';
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from 'vue';

export function resolveComposerKeyAction(event, { disabled = false, text = '' } = {}) {
  if (!event || event.key !== 'Enter') return 'noop';
  if (event.shiftKey) return 'newline';
  if (event.isComposing || event.keyCode === 229) return 'noop';
  if (disabled || !String(text || '').trim()) return 'prevent';
  return 'submit';
}

let openUiPreloadScheduled = false;

export function preloadOpenUiHost() {
  if (openUiPreloadScheduled || typeof window === 'undefined') return false;
  openUiPreloadScheduled = true;
  const trigger = () => {
    void import('../genui/openui/OpenUiHost.vue').catch(() => {});
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(trigger, { timeout: 600 });
  } else {
    const timer = setTimeout(trigger, 150);
    if (timer && typeof timer === 'object' && typeof timer.unref === 'function') {
      timer.unref();
    }
  }
  return true;
}

/**
 * @param {unknown} prevOpenui
 * @param {Record<string, any> | null | undefined} [payload]
 * @returns {string}
 */
export function resolveNextOpenUiSource(prevOpenui, payload = {}) {
  if (typeof payload?.openui === 'string') {
    return payload.openui;
  }
  if (typeof payload?.openuiDelta === 'string') {
    return String(prevOpenui || '') + payload.openuiDelta;
  }
  return String(prevOpenui || '');
}

export function buildInterleavedLiveIuiBlocks(
  iuiBlock,
  fullText = '',
  splitLen = null,
  explicitLead = '',
) {
  if (!iuiBlock) return [];
  const raw = String(fullText || '');
  let leadText = '';
  let tailText = '';
  if (splitLen === null || splitLen === undefined) {
    leadText = raw || String(explicitLead || '');
    tailText = '';
  } else {
    const clamped = Math.max(0, Math.min(raw.length, Number(splitLen) || 0));
    leadText = raw.slice(0, clamped) || (raw.length === 0 ? String(explicitLead || '') : '');
    tailText = raw.slice(clamped);
  }
  return [
    ...(leadText.trim()
      ? [
          {
            id: 'blk-md-lead',
            index: 0,
            kind: 'markdown',
            component: null,
            status: 'streaming',
            text: leadText,
            props: null,
          },
        ]
      : []),
    {
      ...iuiBlock,
      index: 1,
    },
    ...(tailText.trim()
      ? [
          {
            id: 'blk-md-tail',
            index: 2,
            kind: 'markdown',
            component: null,
            status: 'streaming',
            text: tailText,
            props: null,
          },
        ]
      : []),
  ];
}

const prompts = [
  {
    label: '30元内夜宵',
    icon: 'flame',
    query: '预算30元以内，帮我推荐泡面和无糖乌龙茶',
  },
  {
    label: '20元内低糖提神',
    icon: 'clock',
    query: '预算20元以内推荐无糖乌龙茶或美式咖啡，顺便问自提几点关门？',
  },
  {
    label: '热门零食横评',
    icon: 'shield',
    query: '帮我横向对比几款20元以内的校内热门零食和饮品，看哪款更划算',
  },
  {
    label: '查取件进度',
    icon: 'order',
    query: '帮我看看我的订单备好货了吗？',
  },
];

const MERCHANT_ROLE_PROMPTS = [
  {
    label: '本店在售商品巡检',
    icon: 'store',
    query: '请帮我巡检当前门店公开在售商品、规格报价与库存状态',
  },
  {
    label: '核对自提与售后规则',
    icon: 'clock',
    query: '请帮我核对当前公开的自提时间、取件流程与退换售后规则说明',
  },
  {
    label: '校内同品类竞品比价',
    icon: 'shield',
    query: '帮我横向对比校内各门店同品类热销饮品与零食的定价及规格差异',
  },
  {
    label: '低糖热销饮品盘点',
    icon: 'flame',
    query: '盘点目前校内在售的无糖与低糖饮品现货、价格区间与门店分布',
  },
];

const MERCHANT_TOOLBAR_CHIPS = [
  {
    id: 'merchant-inspect',
    label: '本店在售巡检',
    icon: 'store',
    query: '请帮我巡检当前门店公开在售商品、规格报价与库存状态',
  },
  {
    id: 'merchant-policy',
    label: '公开售后规则',
    icon: 'shield',
    query: '请帮我核对当前公开的退换货与售后服务规则说明',
  },
  {
    id: 'merchant-compare',
    label: '同品类价格对比',
    icon: 'search',
    query: '帮我横向对比校内各门店同品类在售商品的价格与规格',
  },
  {
    id: 'merchant-pickup',
    label: '营业与自提说明',
    icon: 'clock',
    query: '请帮我核对门店公开的营业时间与自提点取件说明',
  },
];

const PLATFORM_ADMIN_PROMPTS = [
  {
    label: '全站公开规则巡检',
    icon: 'shield',
    query: '请帮我核查平台当前公开的自提履约、退换货与售后服务规则条款',
  },
  {
    label: '各门店在售现货盘点',
    icon: 'store',
    query: '请盘点当前校内各合作门店公开在售的商品品类、价格带与库存概况',
  },
  {
    label: '跨店同品类价格核查',
    icon: 'search',
    query: '帮我横向对比校内不同门店同品类商品的公开售价与规格透明度',
  },
  {
    label: '自提时效与服务说明',
    icon: 'clock',
    query: '核查各校内自提点公开的营业时间、备货时效与超时关单说明',
  },
];

const PLATFORM_ADMIN_TOOLBAR_CHIPS = [
  {
    id: 'admin-governance-rules',
    label: '公开服务规则核查',
    icon: 'shield',
    query: '请帮我核查平台当前公开的自提履约、退换货与售后服务规则条款',
  },
  {
    id: 'admin-store-catalog',
    label: '各门店在售巡检',
    icon: 'store',
    query: '请盘点当前校内各合作门店公开在售的商品品类、价格带与库存概况',
  },
  {
    id: 'admin-price-audit',
    label: '跨店同品比价',
    icon: 'search',
    query: '帮我横向对比校内不同门店同品类商品的公开售价与规格透明度',
  },
  {
    id: 'admin-pickup-sla',
    label: '自提与售后条款',
    icon: 'clock',
    query: '核查各校内自提点公开的营业时间、备货时效与售后条款说明',
  },
];

const STRUCTURED_BUDGET_OPTIONS = [
  { label: '20元内', cent: 2000 },
  { label: '30元内', cent: 3000 },
];

const PROPOSAL_FAILURE_MESSAGES = {
  AI0001: '智能服务暂不可用，普通购物不受影响，请稍后重试。',
  AI0002: '这份推荐已过期，请重新咨询后再选择商品。',
  AI0006: '当前导购请求较多，请稍后再试。',
  '0003': '智能服务暂不可用，普通购物不受影响，请稍后重试。',
  C0001: '其中商品已下架或暂不可售，请重新咨询后选择。',
  C0002: '商品价格或版本已变化，请重新查看推荐后确认。',
  I0001: '其中商品库存不足，请调整选择或重新咨询。',
  G0002: '这份推荐状态已更新，请重新查看方案或发起新一轮咨询。',
  G0003: '这份推荐已经确认加购过啦，可以直接去自提袋或购物车结算，或发起新提问。',
  NETWORK: '确认请求未完成，请稍后用相同选择重试。',
  TIMEOUT: '确认结果暂时未知，请稍后用相同选择重试。',
};

const ACTIVE_CONV_STORAGE_PREFIX = 'campus:ai:activeConv:';

function readConversationIdFromHash() {
  try {
    const rawHash =
      (typeof location !== 'undefined' && location.hash ? location.hash.replace(/^#/, '') : '') ||
      String(store.route || '');
    const qIdx = rawHash.indexOf('?');
    if (qIdx < 0) return '';
    const base = rawHash.slice(0, qIdx);
    if (base && base !== '/ai') return '';
    const params = new URLSearchParams(rawHash.slice(qIdx + 1));
    return String(params.get('c') || '').trim();
  } catch {
    return '';
  }
}

function syncConversationHash(id) {
  try {
    if (
      typeof location === 'undefined' ||
      typeof window === 'undefined' ||
      typeof window.history?.replaceState !== 'function'
    ) {
      return;
    }
    const currentHash = String(location.hash || '').replace(/^#/, '');
    const base = currentHash.split('?')[0] || '/';
    if (base !== '/ai') return;
    const nextHash = id ? `#/ai?c=${encodeURIComponent(id)}` : '#/ai';
    if (location.hash !== nextHash) {
      window.history.replaceState(null, '', nextHash);
    }
  } catch {
    // 非浏览器环境或受限沙箱静默跳过 URL 同步
  }
}

function readPersistedConversationId(actor) {
  const fromHash = readConversationIdFromHash();
  if (fromHash) return fromHash;
  if (store.conversationId) return String(store.conversationId).trim();
  if (!actor) return '';
  try {
    if (typeof sessionStorage !== 'undefined') {
      return String(sessionStorage.getItem(ACTIVE_CONV_STORAGE_PREFIX + actor) || '').trim();
    }
  } catch {}
  return '';
}

function persistActiveConversationId(id, actor) {
  const cleanId = String(id || '').trim();
  if (actor) {
    try {
      if (typeof sessionStorage !== 'undefined') {
        if (cleanId) sessionStorage.setItem(ACTIVE_CONV_STORAGE_PREFIX + actor, cleanId);
        else sessionStorage.removeItem(ACTIVE_CONV_STORAGE_PREFIX + actor);
      }
    } catch {}
  }
  syncConversationHash(cleanId);
}

const formatTime = () =>
  new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

const formatHistoryTime = (value) => {
  if (!value) return '暂无时间';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '暂无时间'
    : date.toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
};

function seedQuantitiesFromItems(items) {
  const map = {};
  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.skuId) continue;
    map[item.skuId] = clampItemQuantity(item.quantity || 1, item.available);
  }
  return map;
}

export default {
  name: 'Guide',
  components: {
    BrandLogo,
    ConsumerShell,
    GuideCanvasPane,
    GuideCommandPalette,
    GuideComposer,
    GuideConversation,
    GuideHistory,
    GuidePreviewStrip,
    MemoryChipsBar,
    HomeImageSearchModal,
  },
  setup() {
    const useLegacyGuide = ref(false);
    const openLogin = (options) => openAuthModal(options);
    const bagRefreshKey = ref(0);
    const canvasOpen = ref(false);
    const activeCanvasTab = ref('proposal');
    const previousCanvasTab = ref('proposal');
    const inspectedItem = ref(null);
    const highlightedSkuId = ref('');
    const highlightedCiteId = ref('');
    const itemQuantities = ref({});
    const userMemory = ref(null);
    const liveThoughtText = ref('');
    const liveToolSteps = ref([]);

    const refreshUserMemory = async () => {
      if (!store.user) {
        userMemory.value = null;
        return;
      }
      try {
        const res = await conversationTransport.loadUserMemory?.();
        userMemory.value = res || null;
      } catch {
        // 记忆加载失败不阻塞主导购链路
      }
    };

    const onRemoveMemoryItem = async ({ field, value }) => {
      const prev = userMemory.value;
      try {
        const res = await conversationTransport.deleteUserMemoryItem?.(field, value);
        userMemory.value = res || null;
      } catch (err) {
        userMemory.value = prev;
        notify(formatErrorWithTrace(err, '删除偏好记忆失败，已恢复原状态'));
      }
    };

    const onClearMemory = async () => {
      const prev = userMemory.value;
      try {
        const res = await conversationTransport.clearUserMemory?.();
        userMemory.value = res || null;
      } catch (err) {
        userMemory.value = prev;
        notify(formatErrorWithTrace(err, '清空偏好记忆失败，已恢复原状态'));
      }
    };

    const sidebarCollapsed = ref(false);
    const mobileDrawerOpen = ref(false);
    const viewportWidth = ref(
      typeof window !== 'undefined' && typeof window.innerWidth === 'number'
        ? window.innerWidth
        : 1440,
    );
    const isMobileViewport = computed(() => viewportWidth.value <= 1023);
    const isSheetCanvasViewport = computed(() => viewportWidth.value < 1200);
    const canvasWidthPx = ref(readStoredCanvasWidth(viewportWidth.value));
    const swappingSkuId = ref('');
    const commandPaletteOpen = ref(false);
    const composerRef = ref(null);
    const historyRef = ref(null);
    const sidebarPrefs = ref(
      readSidebarThreadPrefs(store.user?.userId || store.user?.id || store.user?.username || ''),
    );
    const lastHiddenThreadId = ref('');
    let hiddenUndoTimer = null;
    let autoCollapsedSidebarForCanvas = false;

    const imageSearchOpen = ref(false);
    const attachedImage = ref(null);
    const imageRecognizing = ref(false);
    const conversationTransport = createAiStreamClient();
    const input = ref('');
    const thinking = ref(false);
    const selectedIds = ref([]);
    const messages = ref([]);
    const proposal = ref(null);
    const mode = ref('');
    const modeWarning = ref('');
    const modeDiagnostics = ref(null);
    const error = ref('');
    const historyOpen = ref(false);
    const conversations = ref([]);
    const historyPage = ref(1);
    const historyHasMore = ref(false);
    const loadingHistory = ref(false);
    const openingConversation = ref(false);
    const confirmingProposal = ref(false);
    const rejectingProposal = ref(false);
    const proposalBusy = computed(() => confirmingProposal.value || rejectingProposal.value);
    const proposalFeedback = ref('');
    const streamProgress = ref(0);
    const streamStage = ref('');
    const stageDetail = ref(null);
    const stageCandidateCount = ref(null);
    const stageMerchantCount = ref(null);
    const stageTrail = ref([]);
    const streamingText = ref('');
    const displayedStreamingText = ref('');
    const streamingGenUiBlocks = ref([]);
    const liveHasPendingProposalUi = ref(false);
    const previewItems = ref([]);
    const previewCitations = ref([]);
    const reconnecting = ref(false);
    const cancelRequested = ref(false);
    const lastFailedQuestion = ref('');
    const retryBtnRef = ref(null);
    const conversationRef = ref(null);
    const showScrollToBottom = ref(false);
    const activeBudgetCent = ref(null);
    const sameStoreOnly = ref(false);
    const selectedAttributeFilterIds = ref([]);
    const lastBudgetMaxCent = ref(null);
    const lastQuestionText = ref('');
    let conversationEpoch = 0,
      historyEpoch = 0,
      messageSeq = 0,
      activeStreamController = null,
      activeCancelGraceTimer = null,
      pendingCancelSnapshot = null,
      lastCancelledConversationId = '',
      lastCancelTimestampMs = 0,
      lastCancelSettlingPromise = null;

    function clearCancelGraceTimer() {
      if (activeCancelGraceTimer !== null) {
        clearTimeout(activeCancelGraceTimer);
        activeCancelGraceTimer = null;
      }
    }

    const nextMessageId = (prefix) => `${prefix}-${Date.now()}-${++messageSeq}`;

    function removeMessageById(msgId) {
      if (!msgId) return;
      const idx = messages.value.findIndex((m) => m && m.id === msgId);
      if (idx >= 0) messages.value.splice(idx, 1);
    }

    const livePacer = createStreamPacer({
      maxFinishMs: 1750,
      onUpdate: (text) => {
        displayedStreamingText.value = text;
      },
    });
    const liveBlockPacer = createBlockStreamPacer({
      maxFinishMs: 1850,
      sequentialUiReveal: true,
      uiRevealStaggerMs: 140,
      onUpdate: (blocks) => {
        streamingGenUiBlocks.value = blocks;
      },
    });
    let revealPacer = null;
    let revealBlockPacer = null;
    let liveIuiBlock = null;
    let liveIuiLeadSplitLen = null;
    let liveIuiExplicitLead = '';

    function pushLiveInterleavedIuiBlocks() {
      if (!liveIuiBlock) return;
      liveBlockPacer.pushBlocks(
        buildInterleavedLiveIuiBlocks(
          liveIuiBlock,
          streamingText.value,
          liveIuiLeadSplitLen,
          liveIuiExplicitLead,
        ),
      );
    }

    function stopRevealPacer() {
      if (revealPacer) {
        revealPacer.cancel();
        revealPacer = null;
      }
      if (revealBlockPacer) {
        revealBlockPacer.cancel();
        revealBlockPacer = null;
      }
      for (const m of messages.value) {
        if (m && m.streamingReveal) {
          m.displayedContent = m.content;
          if (Array.isArray(m._finalBlocks)) {
            m.blocks = m._finalBlocks;
            delete m._finalBlocks;
          }
          m.streamingReveal = false;
        }
      }
    }

    const currentActorId = () => store.user?.userId || store.user?.id || store.user?.username || '';
    const userInitial = computed(() =>
      (store.user?.displayName || store.user?.username || '同').slice(0, 1).toUpperCase(),
    );

    const isTurnCurrent = (stamp, identity, actor) =>
      stamp === conversationEpoch &&
      identity === store.identityVersion &&
      (preview || currentActorId() === actor);

    const isEmptyThread = computed(() => messages.value.length === 0 && !thinking.value);

    const isPlatformAdminRole = computed(() =>
      Boolean(store.user && store.workspace?.platformAdmin),
    );
    const isMerchantRole = computed(() =>
      Boolean(
        store.user &&
        !store.workspace?.platformAdmin &&
        Array.isArray(store.workspace?.merchants) &&
        store.workspace.merchants.length > 0,
      ),
    );
    const activePrompts = computed(() => {
      if (isPlatformAdminRole.value) return PLATFORM_ADMIN_PROMPTS;
      if (isMerchantRole.value) return MERCHANT_ROLE_PROMPTS;
      return prompts;
    });
    const activeRoleToolbarChips = computed(() => {
      if (isPlatformAdminRole.value) return PLATFORM_ADMIN_TOOLBAR_CHIPS;
      if (isMerchantRole.value) return MERCHANT_TOOLBAR_CHIPS;
      return [];
    });
    const composerPlaceholder = computed(() => {
      const compactMobile = viewportWidth.value <= 640;
      if (isPlatformAdminRole.value) {
        return compactMobile
          ? '平台巡检：查商品、核规则或售后…'
          : '以平台视角核查公开服务规则、巡检各门店在售商品或售后条款…';
      }
      if (isMerchantRole.value) {
        return compactMobile
          ? '店长巡检：查现货、核规则或比价…'
          : '以店长视角核对门店公开规则、巡检在售现货或比对同品类定价…';
      }
      return '问问校内现货、预算搭单或取件进度…';
    });

    const activeSessionTitle = computed(() => {
      if (store.conversationId) {
        const hit = conversations.value.find((c) => c.id === store.conversationId);
        const resolved = resolveConversationDisplayTitle(
          hit || { id: store.conversationId },
          sidebarPrefs.value.titles,
          '',
        );
        if (resolved) return resolved;
      }
      const firstUser = messages.value.find((m) => m.role === 'user');
      if (firstUser?.content) {
        const clean = String(firstUser.content).trim();
        return clean.length > 22 ? clean.slice(0, 22) + '…' : clean;
      }
      return '青柠 AI 导购';
    });

    const visibleConversationsForPalette = computed(() => {
      const hiddenSet = new Set(sidebarPrefs.value.hiddenIds || []);
      const pinnedOrder = sidebarPrefs.value.pinnedIds || [];
      const pinnedSet = new Set(pinnedOrder);
      const list = conversations.value
        .filter((c) => c?.id && !hiddenSet.has(c.id))
        .map((c) => ({
          ...c,
          displayTitle: resolveConversationDisplayTitle(c, sidebarPrefs.value.titles),
          pinned: pinnedSet.has(c.id),
        }));
      const byId = new Map(list.map((c) => [c.id, c]));
      const pinnedFirst = [];
      for (const pid of pinnedOrder) {
        const hit = byId.get(pid);
        if (hit) pinnedFirst.push(hit);
      }
      return [...pinnedFirst, ...list.filter((c) => !pinnedSet.has(c.id))];
    });

    const stageLabel = computed(() => guideStageLabel(streamStage.value));
    const examples = computed(() => {
      const preferred = ['preview-p1', 'preview-p9', 'preview-p3']
        .map((id) => DEMO_PRODUCTS.find((p) => p.productId === id))
        .filter(Boolean);
      return preferred.length === 3 ? preferred : DEMO_PRODUCTS.slice(0, 3);
    });
    const items = computed(() =>
      preview
        ? examples.value.map((p) => ({
            skuId: skuOf(p).skuId,
            productId: p.productId,
            product: p,
            title: p.title,
            specKey: skuOf(p).specKey,
            priceCent: skuOf(p).priceCent,
            available: skuOf(p).available,
            quantity: 1,
            merchantId: p.merchantId,
            categoryCode: p.categoryCode || '',
            detailAvailable: true,
          }))
        : (proposal.value?.items || []).map((i) => ({ ...i })),
    );

    const isPreviewStage = computed(
      () => !preview && thinking.value && !items.value.length && previewItems.value.length > 0,
    );

    const proposalBlockItemMetaBySku = computed(() =>
      extractActiveProposalBlockItemMetaBySku({
        messages: messages.value,
        activeProposalId: proposal.value?.proposalId || proposal.value?.id || null,
        streamingBlocks: streamingGenUiBlocks.value,
        thinking: thinking.value,
      }),
    );

    const displayItems = computed(() => {
      const base = isPreviewStage.value ? previewItems.value.map((i) => ({ ...i })) : items.value;
      return mergeProposalItemsMeta(base, proposalBlockItemMetaBySku.value);
    });

    const effectiveSelectedIds = computed(() =>
      isPreviewStage.value ? previewItems.value.map((i) => i.skuId) : selectedIds.value,
    );

    const total = computed(() =>
      computeCanvasProposalTotal(
        displayItems.value,
        effectiveSelectedIds.value,
        isPreviewStage.value ? {} : itemQuantities.value,
      ),
    );

    const showProposal = computed(
      () => preview || !!proposal.value?.items?.length || isPreviewStage.value,
    );

    const latestCompareBlockProps = computed(() => {
      for (let i = messages.value.length - 1; i >= 0; i -= 1) {
        const msg = messages.value[i];
        if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.blocks)) continue;
        const found = msg.blocks.find(
          (b) => b && b.kind === 'ui' && b.component === 'compare_matrix' && b.status !== 'dropped',
        );
        if (found?.props && Array.isArray(found.props.items) && found.props.items.length >= 2) {
          return found.props;
        }
      }
      return null;
    });

    const latestCompareItems = computed(() => {
      const blockProps = latestCompareBlockProps.value;
      const fromBlock = blockProps?.items;
      if (Array.isArray(fromBlock) && fromBlock.length >= 2) {
        const blockMeta = extractProposalBlockItemMetaBySku([
          { kind: 'ui', component: 'compare_matrix', status: 'hydrated', props: blockProps },
        ]);
        return mergeProposalItemsMeta(fromBlock, {
          ...proposalBlockItemMetaBySku.value,
          ...blockMeta,
        });
      }
      return displayItems.value.length >= 2 ? displayItems.value : [];
    });

    const effectiveBudgetCent = computed(() => {
      if (lastBudgetMaxCent.value && lastBudgetMaxCent.value > 0) return lastBudgetMaxCent.value;
      if (activeBudgetCent.value && activeBudgetCent.value > 0) return activeBudgetCent.value;
      return extractBudgetCentFromText(lastQuestionText.value);
    });

    const multiStore = computed(() => {
      const target = displayItems.value.filter((i) => effectiveSelectedIds.value.includes(i.skuId));
      const summary = summarizeProposalStores(target.length ? target : displayItems.value, (id) =>
        id ? shopName(id) : '校内自提点',
      );
      return summary.multiStore;
    });

    function resetStreamTransient() {
      clearCancelGraceTimer();
      pendingCancelSnapshot = null;
      liveIuiBlock = null;
      liveIuiLeadSplitLen = null;
      liveIuiExplicitLead = '';
      livePacer.cancel();
      liveBlockPacer.cancel();
      streamProgress.value = 0;
      streamStage.value = '';
      stageDetail.value = null;
      stageCandidateCount.value = null;
      stageMerchantCount.value = null;
      stageTrail.value = [];
      streamingText.value = '';
      displayedStreamingText.value = '';
      streamingGenUiBlocks.value = [];
      liveHasPendingProposalUi.value = false;
      previewItems.value = [];
      previewCitations.value = [];
      reconnecting.value = false;
      cancelRequested.value = false;
    }

    function stopActiveStream() {
      clearCancelGraceTimer();
      stopRevealPacer();
      const controller = activeStreamController;
      activeStreamController = null;
      try {
        controller?.abort();
      } catch {}
    }

    function focusComposer() {
      composerRef.value?.focus?.();
    }

    function onCanvasWidthUpdate(nextWidth) {
      canvasWidthPx.value = clampCanvasWidth(nextWidth, viewportWidth.value);
    }

    function onWindowResize() {
      if (typeof window === 'undefined' || typeof window.innerWidth !== 'number') return;
      viewportWidth.value = window.innerWidth;
      canvasWidthPx.value = clampCanvasWidth(canvasWidthPx.value, window.innerWidth);
      if (window.innerWidth > 1023 && mobileDrawerOpen.value) {
        mobileDrawerOpen.value = false;
      }
    }

    function isEditableElement(target) {
      if (!target || typeof target !== 'object') return false;
      const tag = String(target.tagName || '').toUpperCase();
      return (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        Boolean(target.isContentEditable)
      );
    }

    function openCommandPalette() {
      commandPaletteOpen.value = true;
    }

    function closeCommandPalette() {
      commandPaletteOpen.value = false;
      nextTick(() => {
        if (!isMobileViewport.value) focusComposer();
      });
    }

    function runPaletteCommand(commandId, payload = '') {
      if (commandId === 'new-chat') {
        newConversation();
      } else if (commandId === 'open-bag') {
        openCanvasPane('bag');
      } else if (commandId === 'open-compare') {
        openCanvasPane('compare');
      } else if (commandId === 'ask-query') {
        const cleanQuery = String(payload || '').trim();
        if (cleanQuery) ask(cleanQuery);
      }
    }

    function onDocKeydown(event) {
      if (!event) return;
      const keyLower = String(event.key || '').toLowerCase();
      const mod = Boolean(event.ctrlKey || event.metaKey);

      if (mod && !event.altKey && !event.shiftKey && keyLower === 'k') {
        event.preventDefault?.();
        if (commandPaletteOpen.value) closeCommandPalette();
        else openCommandPalette();
        return;
      }
      if (mod && event.shiftKey && !event.altKey && keyLower === 'o') {
        event.preventDefault?.();
        commandPaletteOpen.value = false;
        newConversation();
        return;
      }
      if (event.key === '/' && !mod && !event.altKey) {
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        if (!isEditableElement(event.target) && !isEditableElement(activeEl)) {
          if (!commandPaletteOpen.value && !imageSearchOpen.value) {
            event.preventDefault?.();
            focusComposer();
          }
          return;
        }
      }
      if (event.key === 'Escape') {
        if (commandPaletteOpen.value) {
          closeCommandPalette();
        } else if (historyRef.value?.hasOpenPopover?.()) {
          historyRef.value.closeMenus();
        } else if (canvasOpen.value) {
          if (activeCanvasTab.value === 'detail') backFromCanvasDetail();
          else closeCanvasPane();
        } else if (mobileDrawerOpen.value) {
          mobileDrawerOpen.value = false;
        } else if (historyOpen.value) {
          historyOpen.value = false;
        }
      }
    }

    async function ensureMerchantsLoaded() {
      if (preview || (Array.isArray(store.merchants) && store.merchants.length > 0)) return;
      try {
        const list = await api('/merchants/public');
        if (Array.isArray(list) && list.length > 0) {
          store.merchants = list;
        }
      } catch {
        // 单元测试或离线环境未提供门店列表时静默降级
      }
    }

    async function syncCartBadgeCount() {
      if (preview) return;
      if (!store.user) {
        store.cartCount = countGuestBagQty(readGuestBag());
        return;
      }
      try {
        const res = await api('/cart');
        if (Array.isArray(res)) {
          store.cartCount = res.reduce((sum, i) => sum + Math.max(0, Number(i?.quantity || 0)), 0);
        }
      } catch {
        // 静默忽略未登录或离线状态
      }
    }

    async function ensureWorkspaceLoaded() {
      if (preview || !store.user || store.workspace) return;
      const identity = store.identityVersion;
      const actor = currentActorId();
      try {
        const ws = await api('/workspace');
        if (
          ws &&
          typeof ws === 'object' &&
          !Array.isArray(ws) &&
          store.user &&
          store.identityVersion === identity &&
          currentActorId() === actor
        ) {
          store.workspace = ws;
        }
      } catch {
        // 静默忽略未登录或离线状态
      }
    }

    async function hydrateLiveOrderCard(targetMessage, stamp, identity, actor) {
      if (preview || !store.user) {
        targetMessage.orderCard = { loading: false, orders: [] };
        return;
      }
      try {
        const res = await api('/orders?page=1&size=3');
        if (!isTurnCurrent(stamp, identity, actor)) return;
        const rows = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
        targetMessage.orderCard = {
          loading: false,
          orders: rows.slice(0, 3),
        };
      } catch {
        if (!isTurnCurrent(stamp, identity, actor)) return;
        targetMessage.orderCard = { loading: false, orders: [] };
      }
    }

    // 同一 AI 页面内退出/切换账号时，不能保留上一身份的本地会话与回答。
    watch([() => store.identityVersion, currentActorId], ([nextVer, now], [prevVer, was] = []) => {
      if (preview || (nextVer === prevVer && now === was)) return;
      stopActiveStream();
      ++conversationEpoch;
      ++historyEpoch;
      if (was) {
        persistActiveConversationId('', was);
      } else if (!now) {
        syncConversationHash('');
      }
      store.conversationId = '';
      messages.value = [];
      conversations.value = [];
      historyPage.value = 1;
      historyHasMore.value = false;
      proposal.value = null;
      selectedIds.value = [];
      itemQuantities.value = {};
      inspectedItem.value = null;
      highlightedSkuId.value = '';
      highlightedCiteId.value = '';
      canvasOpen.value = false;
      proposalFeedback.value = '';
      mode.value = '';
      modeWarning.value = '';
      modeDiagnostics.value = null;
      error.value = '';
      lastFailedQuestion.value = '';
      lastBudgetMaxCent.value = null;
      lastQuestionText.value = '';
      activeBudgetCent.value = null;
      sameStoreOnly.value = false;
      selectedAttributeFilterIds.value = [];
      input.value = '';
      attachedImage.value = null;
      imageRecognizing.value = false;
      thinking.value = false;
      confirmingProposal.value = false;
      rejectingProposal.value = false;
      openingConversation.value = false;
      loadingHistory.value = false;
      historyOpen.value = false;
      mobileDrawerOpen.value = false;
      commandPaletteOpen.value = false;
      swappingSkuId.value = '';
      lastHiddenThreadId.value = '';
      if (hiddenUndoTimer !== null) {
        clearTimeout(hiddenUndoTimer);
        hiddenUndoTimer = null;
      }
      autoCollapsedSidebarForCanvas = false;
      sidebarPrefs.value = readSidebarThreadPrefs(now || '');
      resetStreamTransient();
      if (was) {
        designTheme.aiPromptDraft = '';
        designTheme.aiAutoSubmit = false;
      }
      if (now) {
        loadHistory();
        ensureMerchantsLoaded();
        ensureWorkspaceLoaded();
        syncCartBadgeCount();
        const hadIncomingPrompt = Boolean(String(designTheme.aiPromptDraft || '').trim());
        consumeIncomingPrompt();
        if (!hadIncomingPrompt) {
          const savedConvId = readPersistedConversationId(now);
          if (savedConvId) restorePersistedConversation(savedConvId);
        }
      }
    });

    function consumeIncomingPrompt() {
      const incomingPrompt = String(designTheme.aiPromptDraft || '').trim();
      const autoSend = Boolean(designTheme.aiAutoSubmit);
      if (!incomingPrompt) return;
      if (preview) {
        designTheme.aiPromptDraft = '';
        designTheme.aiAutoSubmit = false;
        input.value = incomingPrompt;
        return;
      }
      if (!store.user) {
        // 未登录访客先预填输入框并保留草稿，完成登录并重挂载后仍可自动继续提问。
        input.value = incomingPrompt;
        return;
      }
      designTheme.aiPromptDraft = '';
      designTheme.aiAutoSubmit = false;
      input.value = incomingPrompt;
      if (autoSend) {
        ask(incomingPrompt);
      }
    }

    async function restorePersistedConversation(id) {
      const targetId = String(id || '').trim();
      if (
        !targetId ||
        preview ||
        !store.user ||
        thinking.value ||
        openingConversation.value ||
        proposalBusy.value
      ) {
        return;
      }
      stopActiveStream();
      const stamp = ++conversationEpoch;
      const identity = store.identityVersion;
      const actor = currentActorId();
      openingConversation.value = true;
      activeStreamController = new AbortController();
      const controller = activeStreamController;
      try {
        const applied = await loadConversationSnapshot(
          targetId,
          stamp,
          identity,
          actor,
          null,
          null,
          controller.signal,
        );
        if (isTurnCurrent(stamp, identity, actor)) {
          if (!applied) {
            persistActiveConversationId('', actor);
          }
          error.value = '';
          lastFailedQuestion.value = '';
          proposalFeedback.value = '';
          resetStreamTransient();
        }
      } catch (e) {
        if (e?.name !== 'AbortError' && isTurnCurrent(stamp, identity, actor)) {
          persistActiveConversationId('', actor);
        }
      } finally {
        if (activeStreamController === controller) activeStreamController = null;
        if (isTurnCurrent(stamp, identity, actor)) openingConversation.value = false;
      }
    }

    onMounted(() => {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('keydown', onDocKeydown);
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', onWindowResize, { passive: true });
        onWindowResize();
      }
      if (!preview) {
        loadHistory();
        ensureMerchantsLoaded();
        ensureWorkspaceLoaded();
        syncCartBadgeCount();
        refreshUserMemory();
        preloadOpenUiHost();
      }
      if (preview) {
        messages.value = DEMO_CHAT.map((m, idx) => ({
          ...m,
          id: `demo-${idx}`,
          time: '20:14',
        }));
        selectedIds.value = examples.value.map((p) => skuOf(p).skuId);
        itemQuantities.value = seedQuantitiesFromItems(items.value);
        lastBudgetMaxCent.value = 2000;
      }
      const hadIncomingPrompt = Boolean(String(designTheme.aiPromptDraft || '').trim());
      consumeIncomingPrompt();
      if (!preview && store.user && !hadIncomingPrompt && !messages.value.length) {
        const savedConvId = readPersistedConversationId(currentActorId());
        if (savedConvId) {
          restorePersistedConversation(savedConvId);
        }
      }
      if (!preview && store.user && designTheme.openImageSearchAfterLogin) {
        designTheme.openImageSearchAfterLogin = false;
        imageSearchOpen.value = true;
      } else if (!isMobileViewport.value) {
        nextTick(() => focusComposer());
      }
    });

    onUnmounted(() => {
      if (hiddenUndoTimer !== null) {
        clearTimeout(hiddenUndoTimer);
        hiddenUndoTimer = null;
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onDocKeydown);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', onWindowResize);
      }
      stopActiveStream();
      ++conversationEpoch;
      ++historyEpoch;
      thinking.value = false;
      openingConversation.value = false;
      confirmingProposal.value = false;
      rejectingProposal.value = false;
      resetStreamTransient();
    });

    function applyChatAnswer(
      answer,
      stamp,
      identity,
      actor,
      alreadyDisplayedPrefix = '',
      transitionedFromPreview = false,
      capturedStageSnapshot = null,
      alreadyDisplayedBlocks = [],
      sameConversation = false,
    ) {
      if (stamp !== conversationEpoch || !answer) return;
      store.conversationId = answer.conversationId || store.conversationId;
      if (store.conversationId) {
        persistActiveConversationId(store.conversationId, actor);
      }
      mode.value = answer.mode || '';
      modeWarning.value = answer.warning || '';
      const finalAnswer = answer.answer || '暂时没有找到合适答案';
      const nextProposal = answer.proposal || null;
      const hasNextProposal = Boolean(
        nextProposal && Array.isArray(nextProposal.items) && nextProposal.items.length > 0,
      );
      const prevSwappedSku = swappingSkuId.value;
      const hasPriorProposal = Boolean(
        proposal.value && Array.isArray(proposal.value.items) && proposal.value.items.length > 0,
      );
      const preservePriorProposal =
        !hasNextProposal && hasPriorProposal && Boolean(sameConversation || prevSwappedSku);
      if (typeof answer.budgetMaxCent === 'number' && answer.budgetMaxCent > 0) {
        lastBudgetMaxCent.value = answer.budgetMaxCent;
      } else {
        const parsedBudget = extractBudgetCentFromText(lastQuestionText.value);
        if (parsedBudget || !preservePriorProposal) {
          lastBudgetMaxCent.value = parsedBudget;
        }
      }
      const citations = citationsOf(answer);
      const preferredView = detectPreferredProposalView(lastQuestionText.value, finalAnswer);
      const orderInquiry = isOrderInquiryAnswer(lastQuestionText.value, finalAnswer);
      const showClarify = shouldShowClarifySelector({
        question: lastQuestionText.value,
        answer: finalAnswer,
        hasProposal: Boolean(nextProposal?.items?.length),
        isOrderInquiry: orderInquiry,
        hasCitations: citations.length > 0,
      });

      const hasBrowserRaf =
        typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function';
      const startPrefix =
        hasBrowserRaf && alreadyDisplayedPrefix && finalAnswer.startsWith(alreadyDisplayedPrefix)
          ? alreadyDisplayedPrefix
          : '';
      const finalBlocks = normalizeMessageBlocks(answer.blocks, finalAnswer);
      const hasStructuredUi = finalBlocks.some((b) => b.kind === 'ui');

      // 结构化 GenUI 场景只要仍有未打完的正文或尚未依次浮现的 UI 卡片，均从已展示状态无闪烁顺滑逐块收口
      const displayedMdChars = Array.isArray(alreadyDisplayedBlocks)
        ? alreadyDisplayedBlocks.reduce(
            (sum, b) => sum + (b?.kind === 'markdown' ? String(b.text || '').length : 0),
            0,
          )
        : 0;
      const finalMdChars = finalBlocks.reduce(
        (sum, b) => sum + (b?.kind === 'markdown' ? String(b.text || '').length : 0),
        0,
      );
      const displayedUiCount = Array.isArray(alreadyDisplayedBlocks)
        ? alreadyDisplayedBlocks.filter(
            (b) => b && b.kind === 'ui' && b.status !== 'skeleton' && b.status !== 'dropped',
          ).length
        : 0;
      const finalUiCount = finalBlocks.filter(
        (b) => b && b.kind === 'ui' && b.status !== 'skeleton' && b.status !== 'dropped',
      ).length;
      const needsSmoothBlockReveal =
        hasStructuredUi &&
        hasBrowserRaf &&
        (displayedMdChars < finalMdChars || displayedUiCount < finalUiCount);
      const needsSmoothReveal =
        !hasStructuredUi && hasBrowserRaf && startPrefix.length < finalAnswer.length;
      const initialRevealBlocks = needsSmoothBlockReveal
        ? Array.isArray(alreadyDisplayedBlocks) && alreadyDisplayedBlocks.length > 0
          ? alreadyDisplayedBlocks.map((b) => ({ ...b }))
          : []
        : finalBlocks;

      modeDiagnostics.value = answer.diagnostics || null;
      const assistantMsg = {
        id: answer.messageId || nextMessageId('assistant'),
        role: 'assistant',
        content: finalAnswer,
        displayedContent: needsSmoothReveal || needsSmoothBlockReveal ? startPrefix : finalAnswer,
        streamingReveal: needsSmoothReveal || needsSmoothBlockReveal,
        blocks: initialRevealBlocks,
        _finalBlocks: needsSmoothBlockReveal ? finalBlocks : undefined,
        questionText: lastQuestionText.value,
        warning: answer.warning,
        citations,
        time: formatTime(),
        defaultView: preferredView,
        traceMeta: {
          latencyMs: answer.latencyMs,
          mode: answer.mode,
          retrievalMode: answer.retrievalMode,
          answerSource: answer.diagnostics?.answerSource ?? null,
          fallbackReason: answer.diagnostics?.fallbackReason ?? null,
          genUiParseStatus: answer.diagnostics?.genUiParseStatus ?? null,
          model: answer.diagnostics?.model ?? null,
          totalTokens: answer.diagnostics?.totalTokens ?? null,
          itemCount: nextProposal?.items?.length || 0,
          candidateCount: capturedStageSnapshot?.candidateCount ?? null,
          merchantCount: capturedStageSnapshot?.merchantCount ?? null,
          stageSteps: capturedStageSnapshot?.trail?.length ? capturedStageSnapshot.trail : [],
        },
        proposalSnapshot: nextProposal?.items?.length
          ? {
              proposalId: nextProposal.id,
              status: nextProposal.status,
              items: nextProposal.items.map((i) => ({ ...i })),
              defaultView: preferredView,
              budgetMaxCent: lastBudgetMaxCent.value,
            }
          : null,
        orderCard: orderInquiry ? { loading: true, orders: [] } : null,
        showClarify,
        transitionedFromPreview,
      };

      stopRevealPacer();
      if (proposal.value?.items?.length && !preservePriorProposal) {
        const prevAssistant = [...messages.value].reverse().find((m) => m.role === 'assistant');
        if (prevAssistant && !prevAssistant.proposalSnapshot) {
          prevAssistant.proposalSnapshot = {
            proposalId: proposal.value.id,
            status: proposal.value.status,
            items: proposal.value.items.map((i) => ({ ...i })),
            budgetMaxCent: lastBudgetMaxCent.value,
          };
        }
      }
      const prevSkuIds = new Set((proposal.value?.items || []).map((i) => i.skuId));
      messages.value.push(assistantMsg);
      const reactiveMsg = messages.value[messages.value.length - 1];
      if (hasNextProposal) {
        proposal.value = nextProposal;
        selectedIds.value = nextProposal.items.map((i) => i.skuId);
        itemQuantities.value = seedQuantitiesFromItems(nextProposal.items);
      } else if (!preservePriorProposal) {
        proposal.value = null;
        selectedIds.value = [];
        itemQuantities.value = {};
      }
      proposalFeedback.value = '';
      if (
        activeCanvasTab.value === 'detail' &&
        prevSwappedSku &&
        inspectedItem.value?.skuId === prevSwappedSku &&
        nextProposal?.items?.length
      ) {
        const replacement = nextProposal.items.find((i) => !prevSkuIds.has(i.skuId));
        if (replacement) {
          inspectedItem.value = { ...replacement };
          highlightedSkuId.value = String(replacement.skuId || '');
        }
      }

      if (needsSmoothBlockReveal) {
        revealBlockPacer = createBlockStreamPacer({
          maxFinishFrames: 40,
          maxFinishMs: 1850,
          sequentialUiReveal: true,
          uiRevealStaggerMs: 140,
          onUpdate: (partialBlocks) => {
            if (stamp !== conversationEpoch) return;
            reactiveMsg.blocks = partialBlocks;
          },
          onComplete: () => {
            if (stamp !== conversationEpoch) return;
            reactiveMsg.blocks = finalBlocks;
            delete reactiveMsg._finalBlocks;
            reactiveMsg.streamingReveal = false;
          },
        });
        if (Array.isArray(alreadyDisplayedBlocks) && alreadyDisplayedBlocks.length > 0) {
          revealBlockPacer.seedDisplayed(alreadyDisplayedBlocks);
        }
        revealBlockPacer.finish(finalBlocks);
      } else if (needsSmoothReveal) {
        revealPacer = createStreamPacer({
          maxFinishFrames: 42,
          maxFinishMs: 1750,
          onUpdate: (partial) => {
            if (stamp !== conversationEpoch) return;
            reactiveMsg.displayedContent = partial;
          },
          onComplete: () => {
            if (stamp !== conversationEpoch) return;
            reactiveMsg.displayedContent = finalAnswer;
            reactiveMsg.streamingReveal = false;
          },
        });
        if (startPrefix) {
          revealPacer.reset(startPrefix);
        }
        revealPacer.finish(finalAnswer);
      }

      if (orderInquiry) {
        hydrateLiveOrderCard(reactiveMsg, stamp, identity, actor);
      }
    }

    function applyConversationSnapshot(snapshot, id, stamp, options = {}) {
      if (stamp !== conversationEpoch || !snapshot) return false;
      stopRevealPacer();
      const preservePriorOnEmpty = Boolean(options?.preservePriorOnEmpty);
      store.conversationId = id;
      persistActiveConversationId(id, currentActorId());
      const mappedMessages = snapshot.messages.map((m, idx) => {
        const diag = m.diagnostics && typeof m.diagnostics === 'object' ? m.diagnostics : null;
        return {
          id: m.id || `hist-${id}-${idx}`,
          role: m.role,
          content: m.content,
          blocks: m.role === 'assistant' ? normalizeMessageBlocks(m.blocks, m.content) : [],
          warning: m.role === 'assistant' ? diag?.warning || '' : '',
          citations: citationsOf(m),
          citationStatus: m.citationStatus || 'NONE',
          time: m.createdAt ? formatHistoryTime(m.createdAt) : '历史消息',
          traceMeta:
            m.role === 'assistant' && diag
              ? {
                  mode: diag.mode || undefined,
                  answerSource: diag.answerSource ?? null,
                  fallbackReason: diag.fallbackReason ?? null,
                  genUiParseStatus: diag.genUiParseStatus ?? null,
                  model: diag.model ?? null,
                  totalTokens: diag.totalTokens ?? null,
                }
              : undefined,
        };
      });
      const lastAssistantSnap = [...snapshot.messages]
        .reverse()
        .find((m) => m.role === 'assistant');
      const lastDiag =
        lastAssistantSnap?.diagnostics && typeof lastAssistantSnap.diagnostics === 'object'
          ? lastAssistantSnap.diagnostics
          : null;
      if (lastDiag) {
        mode.value = lastDiag.mode || '';
        modeWarning.value = lastDiag.warning || '';
        modeDiagnostics.value = lastDiag;
      } else if (!preservePriorOnEmpty || snapshot.messages.length > 0) {
        mode.value = '';
        modeWarning.value = '';
        modeDiagnostics.value = null;
      }
      const lastUser = [...snapshot.messages].reverse().find((m) => m.role === 'user');
      lastQuestionText.value = lastUser?.content || '';
      const snapProposal = snapshot.proposal;
      const snapHasItems = Boolean(
        snapProposal && Array.isArray(snapProposal.items) && snapProposal.items.length > 0,
      );
      const snapStatus = String(snapProposal?.status || '')
        .trim()
        .toUpperCase();
      const isExpired = isProposalExpired(snapProposal);
      const effectiveSnapStatus = isExpired ? 'EXPIRED' : snapStatus || snapProposal?.status;
      const isPendingReopen = !isExpired && snapStatus === 'PENDING' && snapHasItems;
      const shouldPreservePrior =
        preservePriorOnEmpty && !snapHasItems && Boolean(proposal.value?.items?.length);
      const resolvedBudget =
        (typeof snapProposal?.budgetMaxCent === 'number' && snapProposal.budgetMaxCent > 0
          ? snapProposal.budgetMaxCent
          : null) || extractBudgetCentFromText(lastQuestionText.value);
      if (resolvedBudget || !shouldPreservePrior) {
        lastBudgetMaxCent.value = resolvedBudget;
      }

      const savedConfirmedMap = readConfirmedProposalSnapshots(currentActorId());
      for (const [savedPid, savedSelection] of Object.entries(savedConfirmedMap)) {
        reconcileProposalStatusInMessages(mappedMessages, savedPid, 'CONFIRMED', savedSelection);
      }

      if (isPendingReopen) {
        proposal.value = snapProposal;
        selectedIds.value = snapProposal.items.map((i) => i.skuId);
        itemQuantities.value = seedQuantitiesFromItems(snapProposal.items);
      } else if (!shouldPreservePrior) {
        proposal.value = null;
        selectedIds.value = [];
        itemQuantities.value = {};
        if (snapHasItems) {
          const snapPid = String(snapProposal.id || '').trim();
          const snapConfirmed =
            effectiveSnapStatus === 'CONFIRMED' && snapPid
              ? savedConfirmedMap[snapPid] || null
              : null;
          const reconciled = reconcileProposalStatusInMessages(
            mappedMessages,
            snapProposal.id,
            effectiveSnapStatus,
            snapConfirmed,
          );
          if (!reconciled) {
            const lastAssistant = [...mappedMessages].reverse().find((m) => m.role === 'assistant');
            const proposalBlock = Array.isArray(lastAssistant?.blocks)
              ? lastAssistant.blocks.find(
                  (b) => b && b.kind === 'ui' && b.component === 'proposal_cards',
                )
              : null;
            if (proposalBlock && !String(proposalBlock.props?.proposalId || '').trim()) {
              proposalBlock.props = { ...(proposalBlock.props || {}), proposalId: snapProposal.id };
              reconcileProposalStatusInMessages(
                [lastAssistant],
                snapProposal.id,
                effectiveSnapStatus,
                snapConfirmed,
              );
            } else if (lastAssistant && !proposalBlock) {
              lastAssistant.proposalSnapshot = {
                proposalId: snapProposal.id,
                status: effectiveSnapStatus,
                items: snapProposal.items.map((i) => ({ ...i })),
                budgetMaxCent: lastBudgetMaxCent.value,
              };
              if (snapConfirmed) {
                reconcileProposalStatusInMessages(
                  [lastAssistant],
                  snapProposal.id,
                  effectiveSnapStatus,
                  snapConfirmed,
                );
              }
            }
          }
        }
      }
      messages.value = mappedMessages;
      return true;
    }

    async function loadConversationSnapshot(
      id,
      stamp,
      identity,
      actor,
      expectedQuestion = null,
      knownLastMessage = null,
      signal,
    ) {
      const snapshot = await conversationTransport.loadSnapshot(id, {
        expectedQuestion,
        knownLastMessage,
        signal,
      });
      if (!isTurnCurrent(stamp, identity, actor) || !snapshot) return false;
      return applyConversationSnapshot(snapshot, id, stamp);
    }

    async function recoverAfterDisconnect(
      stamp,
      identity,
      actor,
      id,
      expectedQuestion,
      knownLastMessage,
      knownCount,
      signal,
      sameConversation = false,
    ) {
      if (!id || !isTurnCurrent(stamp, identity, actor) || signal?.aborted) return false;
      reconnecting.value = true;
      try {
        const recovered = await conversationTransport.recoverAfterDisconnect({
          id,
          signal,
          isCurrent: () => isTurnCurrent(stamp, identity, actor) && !signal?.aborted,
          expectedQuestion,
          knownLastMessage,
          knownCount,
          onCancelRequested: () => {
            if (isTurnCurrent(stamp, identity, actor)) cancelRequested.value = true;
          },
        });
        if (!isTurnCurrent(stamp, identity, actor) || signal?.aborted) return true;
        if (recovered && recovered !== true) {
          applyConversationSnapshot(recovered, id, stamp, {
            preservePriorOnEmpty: sameConversation,
          });
        } else if (recovered === true) notify('后台仍在生成回答，稍后可重新打开当前会话查看结果');
        return recovered;
      } finally {
        if (isTurnCurrent(stamp, identity, actor)) reconnecting.value = false;
      }
    }

    function captureVisibleStreamSnapshot() {
      const blocks = liveBlockPacer.getDisplayedBlocks();
      return {
        streamedText:
          livePacer.getDisplayed() || displayedStreamingText.value || streamingText.value,
        streamedBlocks: blocks.length ? blocks : streamingGenUiBlocks.value.slice(),
      };
    }

    const CANCEL_SETTLE_WINDOW_MS = 1500;
    const CANCEL_SETTLE_TIMEOUT_MS = 800;
    const CANCEL_SETTLE_POLL_MS = 100;

    async function waitForCancelledTurnSettlement(conversationId, stamp, identity, actor, signal) {
      const targetId = String(conversationId || '').trim();
      if (!targetId || lastCancelledConversationId !== targetId) return;
      if (Date.now() - lastCancelTimestampMs > CANCEL_SETTLE_WINDOW_MS) {
        lastCancelledConversationId = '';
        lastCancelSettlingPromise = null;
        return;
      }
      const settlingPromise = lastCancelSettlingPromise;
      const deadline = Date.now() + CANCEL_SETTLE_TIMEOUT_MS;
      if (settlingPromise) {
        const remainingMs = Math.max(0, deadline - Date.now());
        if (remainingMs > 0) {
          await Promise.race([
            settlingPromise.catch(() => null),
            abortableWait(remainingMs, signal),
          ]);
        }
      }
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        if (!isTurnCurrent(stamp, identity, actor)) return;
        let statusResp = null;
        try {
          statusResp = await api.turnStatus(targetId, { signal });
        } catch (err) {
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
        if (!isTurnCurrent(stamp, identity, actor)) return;
        const turnState = String(statusResp?.status || '')
          .trim()
          .toUpperCase();
        if (!turnState || turnState === 'IDLE') {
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
    }

    async function cancelTurn() {
      if (preview || !thinking.value || cancelRequested.value) return;
      const id = store.conversationId;
      const stamp = conversationEpoch;
      const identity = store.identityVersion;
      const actor = currentActorId();
      // 先捕获当前可见的部分文本与 GenUI 块，避免后续清理流态时丢失用户已看到的回答片段
      pendingCancelSnapshot = captureVisibleStreamSnapshot();
      cancelRequested.value = true;
      if (!id) {
        stopActiveStream();
        return;
      }
      clearCancelGraceTimer();
      activeCancelGraceTimer = setTimeout(() => {
        activeCancelGraceTimer = null;
        if (isTurnCurrent(stamp, identity, actor) && thinking.value && cancelRequested.value) {
          stopActiveStream();
        }
      }, 350);
      lastCancelledConversationId = id;
      lastCancelTimestampMs = Date.now();
      const cancelPromise = Promise.resolve(conversationTransport.cancelTurn(id));
      lastCancelSettlingPromise = cancelPromise.catch(() => null);
      try {
        await cancelPromise;
        lastCancelTimestampMs = Date.now();
      } catch (err) {
        if (!isTurnCurrent(stamp, identity, actor)) return;
        stopActiveStream();
        notify(err?.message || '已停止本次生成');
      }
    }

    function retryFailedTurn() {
      if (thinking.value || openingConversation.value || proposalBusy.value) return;
      const question = String(input.value || '').trim() || lastFailedQuestion.value;
      if (question) return ask(question);
    }

    async function ask(question = input.value, options = null) {
      const rawText = String(question || '').trim();
      if (!rawText || thinking.value || openingConversation.value || proposalBusy.value) return;
      const isOrderQuery = isOrderInquiryAnswer(rawText, '');
      const text = isOrderQuery
        ? rawText
        : applyStructuredConstraints(rawText, {
            budgetCent: activeBudgetCent.value,
            sameStoreOnly: sameStoreOnly.value,
            attributeLabels: selectedAttributeLabels.value,
          });
      if (text.length > 500) {
        notify('问题不能超过500字');
        return;
      }
      if (!preview && !store.user) {
        swappingSkuId.value = '';
        input.value = rawText;
        designTheme.aiPromptDraft = text;
        designTheme.aiAutoSubmit = true;
        openLogin({
          reason: AUTH_PROMPTS.aiChat,
          onCancel: () => {
            designTheme.aiAutoSubmit = false;
          },
        });
        return;
      }
      // 在清空本轮旧提案之前捕获当前右侧画布编辑状态（选中 SKU、件数、当前标签），双向透传给 AI
      const sameConversation = Boolean(store.conversationId || messages.value.length > 0);
      const liveUiState = buildUiStatePayload({
        selectedSkuIds: selectedIds.value,
        itemQuantities: itemQuantities.value,
        activeCanvasTab: canvasOpen.value ? activeCanvasTab.value : null,
      });

      stopActiveStream();
      const stamp = ++conversationEpoch;
      const identity = store.identityVersion;
      const actor = currentActorId();
      const hadConversationBeforeTurn = Boolean(store.conversationId);
      const knownCount = messages.value.length;
      const knownLastMessage = messages.value[messages.value.length - 1] || null;
      input.value = '';
      error.value = '';
      lastFailedQuestion.value = '';
      lastQuestionText.value = text;
      proposalFeedback.value = '';
      highlightedCiteId.value = '';

      if (!preview && proposal.value?.items?.length && !sameConversation) {
        proposal.value = null;
        selectedIds.value = [];
        itemQuantities.value = {};
      }
      const userMsgId = nextMessageId('user');
      messages.value.push({
        id: userMsgId,
        role: 'user',
        content: text,
        displayContent: options?.displayContent || '',
        attachment: options?.attachment || null,
        time: formatTime(),
      });
      if (preview) {
        lastBudgetMaxCent.value = extractBudgetCentFromText(text) || activeBudgetCent.value || 3000;
        messages.value.push({
          id: nextMessageId('demo'),
          role: 'assistant',
          content: isMobileViewport.value
            ? '为你挑了几款校内现货搭配，可以在下方横向浏览或点「展开画布 ↗」精调件数。'
            : '为你挑了几款校内现货搭配，可以在下方横向浏览或点「在右侧画布展开 ↗」精调件数。',
          questionText: text,
          time: formatTime(),
          demo: true,
        });
        notify('设计预览 · 未请求真实 AI');
        return;
      }
      thinking.value = true;
      resetStreamTransient();
      streamStage.value = 'recall';
      activeStreamController = new AbortController();
      const controller = activeStreamController;
      let streamConversationId = store.conversationId || null;
      let completed = false;
      let cancelled = false;
      let cancelledFinalized = false;
      let restoreRetryFocus = false;

      function finalizeCancelledTurn() {
        if (cancelledFinalized || completed || !isTurnCurrent(stamp, identity, actor)) return;
        cancelledFinalized = true;
        clearCancelGraceTimer();
        swappingSkuId.value = '';
        const captured = pendingCancelSnapshot || captureVisibleStreamSnapshot();
        pendingCancelSnapshot = null;
        const partialAssistant = buildCancelledAssistantMessage({
          id: nextMessageId('assistant-cancelled'),
          streamedText: captured.streamedText,
          streamedBlocks: captured.streamedBlocks,
          questionText: text,
          time: formatTime(),
        });
        // 非破坏性停止：保留 userMsgId 与用户正在输入的新草稿，仅落盘部分回答 + “已停止生成”标记
        messages.value.push(partialAssistant);
        notify('已停止本次生成');
      }

      try {
        await waitForCancelledTurnSettlement(
          store.conversationId,
          stamp,
          identity,
          actor,
          controller.signal,
        );
        if (!isTurnCurrent(stamp, identity, actor)) return;
        liveThoughtText.value = '';
        liveToolSteps.value = [];
        const result = await conversationTransport.streamTurn({
          question: text,
          conversationId: store.conversationId || null,
          uiState: liveUiState,
          signal: controller.signal,
          isCurrent: () => isTurnCurrent(stamp, identity, actor),
          onThoughtDelta: (_chunk, accumulated) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            liveThoughtText.value = accumulated;
          },
          onToolCall: (ev) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            liveToolSteps.value = [
              ...liveToolSteps.value,
              {
                callId: ev.callId,
                tool: ev.tool,
                label: ev.label || ev.tool,
                status: 'running',
              },
            ];
          },
          onToolResult: (ev) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            liveToolSteps.value = liveToolSteps.value.map((step) =>
              step.callId && ev.callId && step.callId === ev.callId
                ? {
                    ...step,
                    summary: ev.summary,
                    durationMs: ev.durationMs,
                    status: ev.status || 'ok',
                  }
                : step,
            );
          },
          onArtifactDelta: (deltaEvent) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            const payload = deltaEvent?.payload || {};
            const authItems = Array.isArray(payload.authority?.items)
              ? payload.authority.items
              : Array.isArray(payload.lockedDraft?.items)
                ? payload.lockedDraft.items
                : Array.isArray(payload.items)
                  ? payload.items
                  : [];
            if (authItems.length > 0 && previewItems.value.length === 0) {
              previewItems.value = authItems;
              liveHasPendingProposalUi.value = true;
            }
            if (
              deltaEvent?.artifactType === 'intelligent_ui' &&
              (payload.program ||
                payload.openui ||
                payload.openuiDelta ||
                payload.skeleton ||
                authItems.length > 0)
            ) {
              liveHasPendingProposalUi.value = true;
              if (typeof payload.leadMarkdown === 'string') {
                liveIuiExplicitLead = payload.leadMarkdown;
                if (streamingText.value.startsWith(payload.leadMarkdown)) {
                  liveIuiLeadSplitLen = payload.leadMarkdown.length;
                } else if (
                  (payload.program || payload.openui || payload.openuiDelta) &&
                  !payload.skeleton &&
                  liveIuiLeadSplitLen === null
                ) {
                  liveIuiLeadSplitLen = streamingText.value.length;
                }
              } else if (
                (payload.program || payload.openui || payload.openuiDelta) &&
                !payload.skeleton &&
                liveIuiLeadSplitLen === null
              ) {
                liveIuiLeadSplitLen = streamingText.value.length;
              }
              const prevProps = liveIuiBlock?.props || {};
              const nextOpenui = resolveNextOpenUiSource(prevProps.openui, payload);
              const { openuiDelta: _openuiDelta, ...persistedPayload } = payload;
              liveIuiBlock = {
                id: `blk-iui-${deltaEvent.draftId || prevProps.draftId || 'locked'}`,
                index: 1,
                kind: 'ui',
                component: 'intelligent_ui',
                status: 'hydrated',
                props: {
                  ...prevProps,
                  ...persistedPayload,
                  openui: nextOpenui,
                  skeleton:
                    payload.skeleton !== undefined
                      ? Boolean(payload.skeleton)
                      : Boolean(prevProps.skeleton && !nextOpenui),
                  authority: payload.authority || prevProps.authority,
                  draftId: deltaEvent.draftId || prevProps.draftId || 'locked',
                  streaming: true,
                },
              };
              pushLiveInterleavedIuiBlocks();
            }
          },
          onArtifactLocked: (artEvent) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            const payload = artEvent?.payload || {};
            const lockedItems = Array.isArray(payload.lockedDraft?.items)
              ? payload.lockedDraft.items
              : Array.isArray(payload.items)
                ? payload.items
                : Array.isArray(payload.authority?.items)
                  ? payload.authority.items
                  : [];
            if (lockedItems.length > 0) {
              previewItems.value = lockedItems;
              liveHasPendingProposalUi.value = true;
            }
            const lockedCitations = Array.isArray(payload.lockedDraft?.citations)
              ? payload.lockedDraft.citations
              : Array.isArray(payload.citations)
                ? payload.citations
                : [];
            if (lockedCitations.length > 0) {
              previewCitations.value = lockedCitations;
            }
            if (
              artEvent?.artifactType === 'intelligent_ui' &&
              (payload.program || payload.openui || payload.openuiDelta || liveIuiBlock)
            ) {
              if (typeof payload.leadMarkdown === 'string') {
                liveIuiExplicitLead = payload.leadMarkdown;
                if (streamingText.value.startsWith(payload.leadMarkdown)) {
                  liveIuiLeadSplitLen = payload.leadMarkdown.length;
                }
              }
              if (liveIuiLeadSplitLen === null) {
                liveIuiLeadSplitLen = streamingText.value.length;
              }
              const prevProps = liveIuiBlock?.props || {};
              const nextOpenui = resolveNextOpenUiSource(prevProps.openui, payload);
              const { openuiDelta: _openuiDelta, ...persistedPayload } = payload;
              liveIuiBlock = {
                id: `blk-iui-${artEvent.draftId || prevProps.draftId || 'locked'}`,
                index: 1,
                kind: 'ui',
                component: 'intelligent_ui',
                status: 'hydrated',
                props: {
                  ...prevProps,
                  ...persistedPayload,
                  openui: nextOpenui,
                  skeleton: false,
                  authority: payload.authority || prevProps.authority,
                  draftId: artEvent.draftId || prevProps.draftId || 'locked',
                  streaming: false,
                },
              };
              pushLiveInterleavedIuiBlocks();
            } else if (
              artEvent?.artifactType === 'recommendation' ||
              artEvent?.artifactType === 'compare'
            ) {
              // 若前置流式编译触发降级回退到原生锁定快照，立即清除残留的流式 intelligent_ui 占位块
              liveIuiBlock = null;
              liveIuiLeadSplitLen = null;
              liveIuiExplicitLead = '';
              liveBlockPacer.reset([]);
            }
          },
          onConversationId: (id) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            streamConversationId = id;
            store.conversationId = id;
            persistActiveConversationId(id, actor);
          },
          onStage: (stage, label, meta) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            streamStage.value = stage;
            const nextDetail = meta?.detail || null;
            if (nextDetail) stageDetail.value = nextDetail;
            if (typeof meta?.candidateCount === 'number') {
              stageCandidateCount.value = meta.candidateCount;
            }
            if (typeof meta?.merchantCount === 'number') {
              stageMerchantCount.value = meta.merchantCount;
            }
            stageTrail.value = upsertCanonicalStageStep(stageTrail.value, {
              stage,
              label: label || guideStageLabel(stage),
              detail: nextDetail,
              candidateCount: meta?.candidateCount ?? null,
              merchantCount: meta?.merchantCount ?? null,
            });
          },
          onProgress: (bytes) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            streamProgress.value = bytes;
          },
          onProposalPreview: (previewEvent) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            previewItems.value = previewEvent?.items || [];
            previewCitations.value = previewEvent?.citations || [];
          },
          onBlocksChange: (nextBlocks) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            if (liveIuiBlock && (!Array.isArray(nextBlocks) || nextBlocks.length === 0)) {
              return;
            }
            if (
              Array.isArray(nextBlocks) &&
              nextBlocks.some(
                (b) =>
                  b &&
                  b.kind === 'ui' &&
                  (b.component === 'proposal_cards' ||
                    b.component === 'compare_matrix' ||
                    b.component === 'intelligent_ui'),
              )
            ) {
              liveHasPendingProposalUi.value = true;
            }
            liveBlockPacer.pushBlocks(nextBlocks || []);
          },
          onDelta: (_chunk, accumulated) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            streamingText.value = accumulated;
            livePacer.pushTarget(accumulated);
            if (liveIuiBlock) {
              if (
                liveIuiExplicitLead &&
                liveIuiLeadSplitLen === null &&
                accumulated.startsWith(liveIuiExplicitLead)
              ) {
                liveIuiLeadSplitLen = liveIuiExplicitLead.length;
              }
              pushLiveInterleavedIuiBlocks();
            }
          },
          onReset: (resetEvent) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            const replacement = resetEvent?.streamedText ?? '';
            const reason = String(resetEvent?.reason || '');
            const replacementBlocks = Array.isArray(resetEvent?.replacementBlocks)
              ? resetEvent.replacementBlocks
              : [];
            if (!replacementBlocks.some((b) => b && b.component === 'intelligent_ui')) {
              liveIuiBlock = null;
              liveIuiLeadSplitLen = null;
              liveIuiExplicitLead = '';
            }
            liveHasPendingProposalUi.value = replacementBlocks.some(
              (b) =>
                b &&
                b.kind === 'ui' &&
                (b.component === 'proposal_cards' ||
                  b.component === 'compare_matrix' ||
                  b.component === 'intelligent_ui'),
            );
            const hasReplacementBlocks = replacementBlocks.length > 0;
            const isReconcileReset =
              (Boolean(replacement) || hasReplacementBlocks) && !reason.includes('ABORTED');
            streamingText.value = replacement;
            if (isReconcileReset) {
              livePacer.pushTarget(replacement);
              if (Array.isArray(resetEvent?.replacementBlocks)) {
                liveBlockPacer.reconcile(replacementBlocks);
              }
            } else {
              livePacer.reset(replacement);
              if (Array.isArray(resetEvent?.replacementBlocks)) {
                liveBlockPacer.reset(replacementBlocks);
              } else {
                liveBlockPacer.reset([]);
              }
            }
            if (resetEvent?.clearPreview !== false) {
              previewItems.value = [];
              previewCitations.value = [];
            }
          },
          onCompleted: (answer) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            completed = true;
            clearCancelGraceTimer();
            const hadPreview = previewItems.value.length > 0;
            const prefix = livePacer.getDisplayed();
            const displayedBlocks = liveBlockPacer.getDisplayedBlocks();
            const stageSnap = {
              candidateCount: stageCandidateCount.value,
              merchantCount: stageMerchantCount.value,
              trail: stageTrail.value.slice(),
            };
            applyChatAnswer(
              answer,
              stamp,
              identity,
              actor,
              prefix,
              hadPreview,
              stageSnap,
              displayedBlocks,
              sameConversation,
            );
            swappingSkuId.value = '';
            thinking.value = false;
            resetStreamTransient();
            loadHistory(true);
          },
          onCancelled: () => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            cancelled = true;
            cancelRequested.value = true;
            swappingSkuId.value = '';
            finalizeCancelledTurn();
            livePacer.cancel();
            liveBlockPacer.cancel();
            streamingText.value = '';
            displayedStreamingText.value = '';
            streamingGenUiBlocks.value = [];
            previewItems.value = [];
            previewCitations.value = [];
          },
        });
        completed = result.completed;
        cancelled = result.cancelled;
        if (cancelled && !completed && isTurnCurrent(stamp, identity, actor)) {
          finalizeCancelledTurn();
        }
      } catch (err) {
        if (err?.name === 'AbortError') {
          if (cancelRequested.value && !completed && isTurnCurrent(stamp, identity, actor)) {
            finalizeCancelledTurn();
          }
          return;
        }
        if (!isTurnCurrent(stamp, identity, actor)) return;
        const knownId = streamConversationId || err?.conversationId || null;
        if ((err?.code === 'NETWORK' || err?.code === 'RESPONSE') && knownId) {
          const recovered = await recoverAfterDisconnect(
            stamp,
            identity,
            actor,
            knownId,
            text,
            knownLastMessage,
            knownCount,
            controller.signal,
            sameConversation,
          );
          if (recovered || !isTurnCurrent(stamp, identity, actor)) return;
        }
        if (isTurnCurrent(stamp, identity, actor) && !cancelled) {
          error.value = formatGuideTurnError(err);
          lastFailedQuestion.value = rawText;
          removeMessageById(userMsgId);
          if (!hadConversationBeforeTurn && messages.value.length === 0 && store.conversationId) {
            store.conversationId = '';
            persistActiveConversationId('', actor);
          }
          input.value = rawText;
          restoreRetryFocus = true;
          if (isUnauthenticatedError(err)) {
            designTheme.aiPromptDraft = text;
            designTheme.aiAutoSubmit = true;
            openLogin({
              reason: AUTH_PROMPTS.aiChat,
              onCancel: () => {
                designTheme.aiAutoSubmit = false;
              },
            });
          }
        }
      } finally {
        clearCancelGraceTimer();
        if (activeStreamController === controller) activeStreamController = null;
        if (isTurnCurrent(stamp, identity, actor)) {
          thinking.value = false;
          swappingSkuId.value = '';
          resetStreamTransient();
          if (restoreRetryFocus) {
            await nextTick();
            if (
              typeof document !== 'undefined' &&
              (!document.activeElement || document.activeElement === document.body)
            ) {
              retryBtnRef.value?.focus?.();
            }
          }
        }
      }
    }

    async function loadHistory(reset = true) {
      if (preview || (loadingHistory.value && !reset)) return;
      const stamp = ++historyEpoch;
      const identity = store.identityVersion;
      const actor = currentActorId();
      const page = reset ? 1 : historyPage.value + 1;
      loadingHistory.value = true;
      try {
        const result = (await conversationTransport.loadHistory(page, 20)) || [];
        if (
          stamp === historyEpoch &&
          identity === store.identityVersion &&
          currentActorId() === actor
        ) {
          conversations.value = reset
            ? result
            : [...new Map([...conversations.value, ...result].map((c) => [c.id, c])).values()];
          historyPage.value = page;
          historyHasMore.value = result.length === 20;
        }
      } catch {
        if (
          stamp === historyEpoch &&
          identity === store.identityVersion &&
          currentActorId() === actor &&
          reset
        ) {
          conversations.value = [];
        }
      } finally {
        if (stamp === historyEpoch) loadingHistory.value = false;
      }
    }

    async function openConversation(c) {
      if (preview || proposalBusy.value || openingConversation.value || !c?.id) return;
      stopActiveStream();
      const stamp = ++conversationEpoch;
      const identity = store.identityVersion;
      const actor = currentActorId();
      thinking.value = false;
      resetStreamTransient();
      openingConversation.value = true;
      activeStreamController = new AbortController();
      const controller = activeStreamController;
      try {
        await loadConversationSnapshot(c.id, stamp, identity, actor, null, null, controller.signal);
        if (isTurnCurrent(stamp, identity, actor)) {
          error.value = '';
          lastFailedQuestion.value = '';
          proposalFeedback.value = '';
          swappingSkuId.value = '';
          historyOpen.value = false;
          mobileDrawerOpen.value = false;
          inspectedItem.value = null;
          highlightedSkuId.value = '';
          highlightedCiteId.value = '';
          resetStreamTransient();
        }
      } catch (e) {
        if (e?.name !== 'AbortError' && isTurnCurrent(stamp, identity, actor)) notify(e.message);
      } finally {
        if (activeStreamController === controller) activeStreamController = null;
        if (isTurnCurrent(stamp, identity, actor)) openingConversation.value = false;
      }
    }

    function updateSidebarPrefs(updater) {
      const next = updater({
        titles: { ...(sidebarPrefs.value.titles || {}) },
        pinnedIds: [...(sidebarPrefs.value.pinnedIds || [])],
        hiddenIds: [...(sidebarPrefs.value.hiddenIds || [])],
      });
      sidebarPrefs.value = writeSidebarThreadPrefs(currentActorId(), next);
    }

    async function handleRenameConversation(id, nextTitle) {
      const cleanId = String(id || '').trim();
      const trimmedTitle = String(nextTitle || '')
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
        .slice(0, 60);
      if (!cleanId || !trimmedTitle) return null;
      // 乐观更新本地侧栏偏好与会话列表（< 16ms 即时响应）
      updateSidebarPrefs((draft) => {
        draft.titles[cleanId] = trimmedTitle;
        return draft;
      });
      conversations.value = conversations.value.map((c) =>
        c && c.id === cleanId ? { ...c, title: trimmedTitle } : c,
      );
      if (preview || !store.user) return null;
      const identity = store.identityVersion;
      const actor = currentActorId();
      try {
        const updated = await api.renameConversation(cleanId, trimmedTitle);
        if (
          updated &&
          typeof updated === 'object' &&
          identity === store.identityVersion &&
          currentActorId() === actor
        ) {
          const serverTitle = String(updated.title || trimmedTitle)
            .replace(/[\r\n\t]+/g, ' ')
            .trim()
            .slice(0, 60);
          if (serverTitle) {
            conversations.value = conversations.value.map((c) =>
              c && c.id === cleanId
                ? {
                    ...c,
                    ...updated,
                    title: serverTitle,
                  }
                : c,
            );
            updateSidebarPrefs((draft) => {
              draft.titles[cleanId] = serverTitle;
              return draft;
            });
          }
        }
        return updated || null;
      } catch {
        // 旧版服务端、访客态或离线异常时保留本地乐观标题，静默降级不阻断操作
        return null;
      }
    }

    function togglePinConversation(id) {
      const cleanId = String(id || '').trim();
      if (!cleanId) return;
      updateSidebarPrefs((draft) => {
        const exists = draft.pinnedIds.includes(cleanId);
        draft.pinnedIds = exists
          ? draft.pinnedIds.filter((x) => x !== cleanId)
          : [cleanId, ...draft.pinnedIds];
        return draft;
      });
    }

    function hideConversation(id) {
      const cleanId = String(id || '').trim();
      if (!cleanId) return;
      updateSidebarPrefs((draft) => {
        if (!draft.hiddenIds.includes(cleanId)) draft.hiddenIds.push(cleanId);
        draft.pinnedIds = draft.pinnedIds.filter((x) => x !== cleanId);
        return draft;
      });
      lastHiddenThreadId.value = cleanId;
      if (hiddenUndoTimer !== null) clearTimeout(hiddenUndoTimer);
      hiddenUndoTimer = setTimeout(() => {
        lastHiddenThreadId.value = '';
        hiddenUndoTimer = null;
      }, 6000);
    }

    function undoHideConversation(id) {
      const cleanId = String(id || lastHiddenThreadId.value || '').trim();
      if (!cleanId) return;
      updateSidebarPrefs((draft) => {
        draft.hiddenIds = draft.hiddenIds.filter((x) => x !== cleanId);
        return draft;
      });
      lastHiddenThreadId.value = '';
      if (hiddenUndoTimer !== null) {
        clearTimeout(hiddenUndoTimer);
        hiddenUndoTimer = null;
      }
    }

    async function exportConversationMarkdown(conv) {
      const id = String(conv?.id || '').trim();
      if (!id) return;
      try {
        let exportMsgs = [];
        if (id === store.conversationId && messages.value.length > 0) {
          exportMsgs = messages.value;
        } else {
          const rows = await api('/ai/conversations/' + encodeURIComponent(id) + '/messages');
          exportMsgs = Array.isArray(rows)
            ? rows.map((m) => ({
                role: m.role,
                content: m.content,
                time: m.createdAt ? formatHistoryTime(m.createdAt) : '',
                blocks: m.role === 'assistant' ? normalizeMessageBlocks(m.blocks, m.content) : [],
              }))
            : [];
        }
        const title = resolveConversationDisplayTitle(
          conv || { id },
          sidebarPrefs.value.titles,
          '青柠 AI 导购对话',
        );
        const markdown = formatConversationMarkdownExport(title, exportMsgs);
        if (
          typeof document !== 'undefined' &&
          typeof Blob !== 'undefined' &&
          typeof URL !== 'undefined' &&
          typeof URL.createObjectURL === 'function'
        ) {
          const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
          const href = URL.createObjectURL(blob);
          const link = document.createElement('a');
          const safeFile = title.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 40) || 'conversation';
          link.href = href;
          link.download = `${safeFile}.md`;
          document.body?.appendChild?.(link);
          link.click?.();
          document.body?.removeChild?.(link);
          setTimeout(() => URL.revokeObjectURL(href), 1000);
        }
        notify('已导出 Markdown 对话记录');
      } catch (err) {
        notify(err?.message || '导出对话失败，请稍后重试');
      }
    }

    /** 新对话只切换前端会话代次；旧请求仍可能在服务端完成，但不得写回当前页面。 */
    function newConversation() {
      if (proposalBusy.value) return;
      stopActiveStream();
      ++conversationEpoch;
      store.conversationId = '';
      persistActiveConversationId('', currentActorId());
      messages.value = [];
      proposal.value = null;
      selectedIds.value = [];
      itemQuantities.value = {};
      inspectedItem.value = null;
      highlightedSkuId.value = '';
      highlightedCiteId.value = '';
      swappingSkuId.value = '';
      canvasOpen.value = false;
      autoCollapsedSidebarForCanvas = false;
      proposalFeedback.value = '';
      mode.value = '';
      modeWarning.value = '';
      modeDiagnostics.value = null;
      error.value = '';
      lastFailedQuestion.value = '';
      lastBudgetMaxCent.value = null;
      lastQuestionText.value = '';
      selectedAttributeFilterIds.value = [];
      input.value = '';
      attachedImage.value = null;
      imageRecognizing.value = false;
      thinking.value = false;
      openingConversation.value = false;
      historyOpen.value = false;
      mobileDrawerOpen.value = false;
      commandPaletteOpen.value = false;
      resetStreamTransient();
      nextTick(() => {
        if (!isMobileViewport.value) focusComposer();
      });
    }

    function regenerateTurn(messageIndex) {
      if (
        thinking.value ||
        openingConversation.value ||
        proposalBusy.value ||
        imageRecognizing.value
      )
        return;
      const targetMsg = messages.value[messageIndex];
      let promptText = '';
      for (let i = Math.min(messageIndex - 1, messages.value.length - 1); i >= 0; i -= 1) {
        if (messages.value[i]?.role === 'user') {
          promptText = String(messages.value[i].content || '').trim();
          break;
        }
      }
      if (!promptText) {
        promptText = String(
          targetMsg?.questionText || lastQuestionText.value || '换一版不同的校内现货推荐',
        ).trim();
      }
      if (promptText) return ask(promptText);
    }

    function editAndResend(editedText) {
      const clean = String(editedText || '').trim();
      if (!clean || thinking.value || openingConversation.value || proposalBusy.value) return;
      return ask(clean);
    }

    function onAttachImage(attachment) {
      if (!attachment?.dataUrl) return;
      attachedImage.value = attachment;
    }

    function removeAttachedImage() {
      if (imageRecognizing.value) return;
      attachedImage.value = null;
    }

    function onAttachImageError(msg) {
      if (msg) notify(msg);
    }

    async function askWithAttachedImage() {
      if (
        !attachedImage.value ||
        thinking.value ||
        openingConversation.value ||
        proposalBusy.value ||
        imageRecognizing.value
      ) {
        return;
      }
      const attachment = attachedImage.value;
      const userText = String(input.value || '').trim();
      if (!preview && !store.user) {
        openLogin({
          reason: AUTH_PROMPTS.aiImageSearch,
        });
        return;
      }
      imageRecognizing.value = true;
      error.value = '';
      const stamp = conversationEpoch;
      const identity = store.identityVersion;
      const actor = currentActorId();
      try {
        const res = preview
          ? {
              recognizedName: userText || '校内现货饮品',
              keywords: ['校内现货', '高性价比'],
            }
          : await api('/ai/image-search', {
              method: 'POST',
              body: {
                filename: attachment.filename,
                contentType: attachment.contentType,
                base64: attachment.base64,
                hint: userText,
                limit: 8,
              },
            });
        if (!isTurnCurrent(stamp, identity, actor)) return;
        const composedPrompt = buildImageSearchFollowupPrompt(res, userText);
        const recognizedName = String(res?.recognizedName || '').trim();
        attachedImage.value = null;
        imageRecognizing.value = false;
        await ask(composedPrompt, {
          displayContent: userText || (recognizedName ? `以图找款：${recognizedName}` : '以图找款'),
          attachment: {
            dataUrl: attachment.dataUrl,
            filename: attachment.filename,
            recognizedName,
          },
        });
      } catch (err) {
        if (!isTurnCurrent(stamp, identity, actor)) return;
        imageRecognizing.value = false;
        if (isUnauthenticatedError(err)) {
          openLogin({ reason: AUTH_PROMPTS.aiImageSearch });
        } else {
          notify(formatErrorWithTrace(err, '图片识别失败，请重试或换一张清晰商品图'));
        }
      }
    }

    function handleComposerSubmit(question) {
      if (typeof question === 'string' && question.trim()) {
        return ask(question);
      }
      if (attachedImage.value) {
        return askWithAttachedImage();
      }
      return ask(input.value);
    }

    function triggerRoleQuickChip(chip) {
      if (!chip || !chip.query) return;
      if (thinking.value || openingConversation.value || proposalBusy.value) {
        input.value = chip.query;
        nextTick(() => focusComposer());
        return;
      }
      return handleComposerSubmit(chip.query);
    }

    function onSyncIntelligentDraft(payload) {
      if (!payload || !Array.isArray(payload.selectedSkuIds)) return;
      const nextSelected = [...new Set(payload.selectedSkuIds.filter(Boolean))];
      selectedIds.value = nextSelected;
      if (payload.itemQuantities && typeof payload.itemQuantities === 'object') {
        const nextQty = {};
        for (const skuId of nextSelected) {
          const rawQty = payload.itemQuantities[skuId];
          const item = displayItems.value.find((i) => i.skuId === skuId);
          nextQty[skuId] = clampItemQuantity(
            rawQty ?? itemQuantities.value[skuId] ?? 1,
            item?.available,
          );
        }
        itemQuantities.value = nextQty;
      }
    }

    function formatCanvasSleepHourLabel(rawHour) {
      const n = Number(rawHour);
      if (!Number.isFinite(n) || n < 8 || n > 30) return '';
      const totalMin = Math.round(n * 60);
      const wrapped = ((totalMin % 1440) + 1440) % 1440;
      const hh = String(Math.floor(wrapped / 60)).padStart(2, '0');
      const mm = String(wrapped % 60).padStart(2, '0');
      return `${hh}:${mm}`;
    }

    function buildIntelligentUiContextSuffix(variables) {
      const vars = variables && typeof variables === 'object' ? variables : {};
      const parts = [];
      const rawBudget = Number(
        vars.$budget ??
          vars.budget ??
          vars['预算上限'] ??
          vars['总预算上限'] ??
          vars['本轮预算上限'],
      );
      if (Number.isFinite(rawBudget) && rawBudget > 0) {
        parts.push(`预算上限=¥${Number.isInteger(rawBudget) ? rawBudget : rawBudget.toFixed(2)}`);
      }
      const rawPeople = Number(
        vars.$people ?? vars.people ?? vars.$headcount ?? vars['同行人数'] ?? vars['人数'],
      );
      if (Number.isFinite(rawPeople) && rawPeople >= 1) {
        parts.push(`人数=${Math.trunc(rawPeople)}`);
      }
      const rawSleep = vars.$sleepHour ?? vars.sleepHour ?? vars['拟入睡时间'];
      if (rawSleep !== undefined && rawSleep !== null && rawSleep !== '') {
        const sleepLabel = formatCanvasSleepHourLabel(rawSleep);
        if (sleepLabel) {
          parts.push(`拟入睡=${sleepLabel}`);
        }
      }
      let extraCount = 0;
      for (const [k, v] of Object.entries(vars)) {
        if (extraCount >= 2) break;
        if (!k.startsWith('$') || /^\$q\d+$/i.test(k)) continue;
        if (k === '$budget' || k === '$people' || k === '$headcount' || k === '$sleepHour') {
          continue;
        }
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          const textVal = String(v).trim();
          if (textVal && textVal.length <= 24) {
            parts.push(`${k}=${textVal}`);
            extraCount += 1;
          }
        }
      }
      const activeIds = (effectiveSelectedIds.value || selectedIds.value || []).filter(Boolean);
      if (activeIds.length > 0) {
        const itemSummary = activeIds
          .slice(0, 4)
          .map((skuId) => {
            const found = displayItems.value.find((it) => it.skuId === skuId);
            const rawTitle = String(found?.title || skuId).trim();
            const shortTitle = rawTitle.length > 10 ? `${rawTitle.slice(0, 10)}…` : rawTitle;
            const qty = Math.max(1, Number(itemQuantities.value?.[skuId] ?? 1));
            return `${shortTitle}×${qty}`;
          })
          .join('、');
        if (itemSummary) {
          parts.push(`已选=${itemSummary}`);
        }
      }
      return parts.length > 0 ? `\n[当前画布参数: ${parts.join(', ')}]` : '';
    }

    function handleIntelligentUiAction(payload) {
      const cleanPrompt = String(payload?.prompt || '').trim();
      if (!cleanPrompt) return;
      if (thinking.value || openingConversation.value || proposalBusy.value) {
        input.value = cleanPrompt;
        nextTick(() => focusComposer());
        return;
      }
      const suffix = buildIntelligentUiContextSuffix(payload?.variables);
      const enrichedPrompt =
        suffix && cleanPrompt.length + suffix.length <= 460
          ? `${cleanPrompt}${suffix}`
          : cleanPrompt;
      if (!preview && !store.user) {
        input.value = cleanPrompt;
        designTheme.aiPromptDraft = enrichedPrompt;
        designTheme.aiAutoSubmit = true;
        openLogin({
          reason: AUTH_PROMPTS.aiChat,
          onCancel: () => {
            designTheme.aiAutoSubmit = false;
          },
        });
        return;
      }
      return ask(enrichedPrompt, { displayContent: cleanPrompt });
    }

    function toggle(id) {
      if (selectedIds.value.includes(id))
        selectedIds.value = selectedIds.value.filter((x) => x !== id);
      else selectedIds.value = [...selectedIds.value, id];
    }

    function setItemQuantity(skuId, quantity) {
      const target = displayItems.value.find((i) => i.skuId === skuId);
      const clamped = clampItemQuantity(quantity, target?.available);
      itemQuantities.value = { ...itemQuantities.value, [skuId]: clamped };
      if (!selectedIds.value.includes(skuId)) {
        selectedIds.value = [...selectedIds.value, skuId];
      }
    }

    function maybeAutoCollapseSidebarForCanvas() {
      if (viewportWidth.value >= 1200 && viewportWidth.value <= 1480 && !sidebarCollapsed.value) {
        sidebarCollapsed.value = true;
        autoCollapsedSidebarForCanvas = true;
      }
    }

    function openCanvasPane(preferredTab = null) {
      const targetTab = resolveDefaultCanvasTab({
        hasProposal: displayItems.value.length > 0,
        hasCompare: latestCompareItems.value.length >= 2,
        hasInspectItem: Boolean(inspectedItem.value),
        preferredTab,
      });
      if (targetTab !== 'detail') {
        previousCanvasTab.value = targetTab;
      }
      activeCanvasTab.value = targetTab;
      canvasOpen.value = true;
      maybeAutoCollapseSidebarForCanvas();
    }

    function toggleCanvasPane() {
      if (canvasOpen.value) {
        closeCanvasPane();
      } else {
        openCanvasPane(null);
      }
    }

    function closeCanvasPane() {
      canvasOpen.value = false;
      if (autoCollapsedSidebarForCanvas) {
        sidebarCollapsed.value = false;
        autoCollapsedSidebarForCanvas = false;
      }
    }

    function setActiveCanvasTab(tab) {
      if (tab !== 'detail') previousCanvasTab.value = tab;
      activeCanvasTab.value = tab;
    }

    /** 检视商品详情：同步更新详情状态机以兼容快捷键回退，并在极简 `/ai` 视图直接打开商品详情或平滑定位至工作台。 */
    function openDetail(item) {
      if (!item) return;
      if (activeCanvasTab.value !== 'detail') {
        previousCanvasTab.value = activeCanvasTab.value;
      }
      inspectedItem.value = item;
      highlightedSkuId.value = String(item.skuId || '');
      activeCanvasTab.value = 'detail';
      canvasOpen.value = true;
      if (useLegacyGuide.value) {
        maybeAutoCollapseSidebarForCanvas();
        return;
      }
      if (item.productId && (preview || item.detailAvailable !== false)) {
        go('/detail/' + encodeURIComponent(item.productId));
        return;
      }
      if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
        const el =
          document.querySelector('[data-testid="intelligent-ui-block"]') ||
          document.querySelector('.recommendation-panel');
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          return;
        }
      }
    }

    function openProductPage(item) {
      if (preview) {
        if (item?.productId) go('/detail/' + encodeURIComponent(item.productId));
        return;
      }
      if (!item?.detailAvailable || !item?.productId) {
        notify('该商品详情暂不可用，请重新咨询');
        return;
      }
      go('/detail/' + encodeURIComponent(item.productId));
    }

    function backFromCanvasDetail() {
      activeCanvasTab.value =
        previousCanvasTab.value === 'detail' ? 'proposal' : previousCanvasTab.value || 'proposal';
    }

    function findItemAcrossMessages(skuId) {
      const cleanId = String(skuId || '').trim();
      if (!cleanId) return null;
      const activeHit = displayItems.value.find((i) => String(i?.skuId || '') === cleanId);
      if (activeHit) return activeHit;
      const compareHit = latestCompareItems.value.find((i) => String(i?.skuId || '') === cleanId);
      if (compareHit) return compareHit;
      for (let i = messages.value.length - 1; i >= 0; i -= 1) {
        const msg = messages.value[i];
        if (!msg) continue;
        const snapHit = msg.proposalSnapshot?.items?.find(
          (it) => String(it?.skuId || '') === cleanId,
        );
        if (snapHit) return snapHit;
        for (const b of Array.isArray(msg.blocks) ? msg.blocks : []) {
          if (b?.kind === 'ui' && Array.isArray(b.props?.items)) {
            const blkHit = b.props.items.find((it) => String(it?.skuId || '') === cleanId);
            if (blkHit) return blkHit;
          }
        }
      }
      return null;
    }

    function handleInspectSku(skuId, label = '') {
      const hit = findItemAcrossMessages(skuId);
      if (hit) {
        openDetail(hit);
        return;
      }
      if (label) {
        ask(`请介绍一下「${label}」的价格、库存与校内自提点信息`);
      }
    }

    function handleInspectCite(citeId, label = '') {
      const clean = String(citeId || '').trim();
      if (clean) {
        highlightedCiteId.value = highlightedCiteId.value === clean ? '' : clean;
      } else if (label) {
        notify(`参考来源：${label}`);
      }
    }

    function addInspectedItemToProposal(item) {
      if (!item?.title) return;
      ask(`请把「${item.title}」加入本轮校内现货搭配方案中`);
    }

    function openOrderDetail(orderId) {
      if (orderId) go('/orders/' + encodeURIComponent(orderId));
      else go('/orders');
    }

    function swapProposalItem(item, intent = '') {
      if (
        !item?.title ||
        thinking.value ||
        openingConversation.value ||
        proposalBusy.value ||
        imageRecognizing.value
      ) {
        return;
      }
      const promptText = buildSwapProposalPrompt(item.title, intent);
      if (!promptText) return;
      swappingSkuId.value = String(item.skuId || '').trim();
      return ask(promptText);
    }

    function likeProposalItem(item) {
      if (!item?.title || thinking.value || proposalBusy.value) return;
      ask(`再帮我推荐几款和「${item.title}」风格或口味类似的校内现货`);
    }

    const currentProposal = (stamp, identity, actor, proposalId) =>
      isTurnCurrent(stamp, identity, actor) && proposal.value?.id === proposalId;

    const currentRequest = (stamp, identity, actor) => isTurnCurrent(stamp, identity, actor);

    async function confirm(selectionOverride = null) {
      if (previewGuard() || !proposal.value?.id || thinking.value || proposalBusy.value) return;
      const stamp = conversationEpoch,
        identity = store.identityVersion,
        actor = currentActorId(),
        proposalId = proposal.value.id,
        hasExplicitOverride = Boolean(selectionOverride && typeof selectionOverride === 'object'),
        overrideProposalId =
          hasExplicitOverride && typeof selectionOverride.proposalId === 'string'
            ? selectionOverride.proposalId.trim()
            : '';
      if (overrideProposalId && overrideProposalId !== proposalId) {
        proposalFeedback.value = '该提案已非当前最新方案，请确认最新方案或重新生成。';
        notify(proposalFeedback.value);
        return;
      }
      const overrideIds =
          hasExplicitOverride && Array.isArray(selectionOverride.selectedSkuIds)
            ? selectionOverride.selectedSkuIds
            : null,
        overrideQuantities =
          hasExplicitOverride &&
          selectionOverride.itemQuantities &&
          typeof selectionOverride.itemQuantities === 'object'
            ? selectionOverride.itemQuantities
            : null,
        chosen = hasExplicitOverride
          ? overrideIds
            ? [...overrideIds]
            : []
          : [...selectedIds.value],
        effectiveQtyMap = hasExplicitOverride
          ? overrideQuantities
            ? { ...overrideQuantities }
            : {}
          : itemQuantities.value;
      if (!chosen.length) {
        notify('至少选择一件商品');
        return;
      }
      const confirmPayload = buildConfirmProposalPayload(chosen, effectiveQtyMap);
      const chosenSet = new Set(chosen);
      const confirmedItems = (proposal.value?.items || [])
        .filter((item) => chosenSet.has(item.skuId))
        .map((item) => ({
          ...item,
          quantity: clampItemQuantity(
            Object.prototype.hasOwnProperty.call(effectiveQtyMap, item.skuId)
              ? effectiveQtyMap[item.skuId]
              : item.quantity || 1,
            item.available,
          ),
        }));
      const confirmedQuantities = {};
      for (const item of confirmedItems) {
        confirmedQuantities[item.skuId] = item.quantity;
      }
      const confirmedTotalCent = confirmedItems.reduce(
        (sum, item) => sum + Math.max(0, Math.trunc(Number(item.priceCent || 0))) * item.quantity,
        0,
      );
      const confirmedSnapshot = {
        selectedSkuIds: chosen,
        itemQuantities: confirmedQuantities,
        totalCent: confirmedTotalCent,
      };
      proposalFeedback.value = '';
      confirmingProposal.value = true;
      try {
        const updated = await api('/ai/proposals/' + encodeURIComponent(proposalId) + '/confirm', {
          method: 'POST',
          body: confirmPayload,
        });
        if (currentProposal(stamp, identity, actor, proposalId)) {
          proposal.value = updated;
          selectedIds.value = chosen;
          itemQuantities.value = confirmedQuantities;
          persistConfirmedProposalSnapshot(actor, proposalId, confirmedSnapshot);
          reconcileProposalStatusInMessages(
            messages.value,
            proposalId,
            updated?.status || 'CONFIRMED',
            confirmedSnapshot,
          );
          bagRefreshKey.value += 1;
          syncCartBadgeCount();
          notify('已加入，购物车已更新');
        }
      } catch (err) {
        if (currentProposal(stamp, identity, actor, proposalId)) {
          proposalFeedback.value =
            PROPOSAL_FAILURE_MESSAGES[err?.code] ||
            formatErrorWithTrace(err, '确认加购失败，请保留选择后重试。');
          notify(proposalFeedback.value);
        }
      } finally {
        if (currentProposal(stamp, identity, actor, proposalId)) confirmingProposal.value = false;
      }
    }

    async function reject() {
      if (previewGuard() || !proposal.value?.id || thinking.value || proposalBusy.value) return;
      const stamp = conversationEpoch,
        identity = store.identityVersion,
        actor = currentActorId(),
        proposalId = proposal.value.id;
      proposalFeedback.value = '';
      rejectingProposal.value = true;
      try {
        await api('/ai/proposals/' + encodeURIComponent(proposalId) + '/reject', {
          method: 'POST',
        });
        if (currentProposal(stamp, identity, actor, proposalId)) {
          reconcileProposalStatusInMessages(messages.value, proposalId, 'REJECTED');
          proposal.value = null;
          selectedIds.value = [];
          itemQuantities.value = {};
          notify('已收起推荐');
        }
      } catch (err) {
        if (currentProposal(stamp, identity, actor, proposalId)) {
          proposalFeedback.value = err?.message || '操作未完成，请稍后重试。';
          notify(proposalFeedback.value);
        }
      } finally {
        if (currentRequest(stamp, identity, actor)) rejectingProposal.value = false;
      }
    }

    async function logout() {
      try {
        await api('/auth/logout', { method: 'POST' });
      } catch (err) {
        if (
          !isUnauthenticatedError(err) &&
          !isAccountDisabledError(err) &&
          err?.code !== 'IDENTITY_CHANGED'
        ) {
          notify(formatErrorWithTrace(err, '退出登录失败'));
          return;
        }
      }
      replaceSession(null);
      notify('已退出登录');
      go('/');
    }

    function navigateProtected(path, reason) {
      mobileDrawerOpen.value = false;
      if (preview || store.user) {
        go(path);
        return;
      }
      openLogin({
        reason,
        onSuccess: () => {
          go(path);
        },
      });
    }

    const selectedAttributeLabels = computed(() =>
      selectedAttributeFilterIds.value
        .map((id) => GUIDE_QUICK_ATTRIBUTE_FILTERS.find((f) => f.id === id)?.queryPhrase || '')
        .filter(Boolean),
    );
    const degradedNotice = computed(() => {
      const source = modeDiagnostics.value?.answerSource || '';
      if (
        mode.value === 'LOCAL_RETRIEVAL_DEMO' ||
        mode.value === 'LOCAL_FALLBACK' ||
        source === 'GUARDRAIL_REWRITE' ||
        source === 'REAL_LLM_PARSE_FALLBACK' ||
        source === 'LOCAL_FALLBACK'
      ) {
        return resolveGuideDegradedNotice(mode.value, modeWarning.value, modeDiagnostics.value);
      }
      return '';
    });
    const hasActiveConstraints = computed(
      () =>
        (activeBudgetCent.value && activeBudgetCent.value > 0) ||
        sameStoreOnly.value ||
        selectedAttributeFilterIds.value.length > 0,
    );
    const hasConversationContext = computed(() => messages.value.some((m) => m.role === 'user'));

    function toggleBudgetConstraint(cent) {
      if (thinking.value || openingConversation.value || proposalBusy.value) return;
      activeBudgetCent.value = activeBudgetCent.value === cent ? null : cent;
    }

    function toggleSameStoreConstraint() {
      if (thinking.value || openingConversation.value || proposalBusy.value) return;
      sameStoreOnly.value = !sameStoreOnly.value;
    }

    function toggleAttributeFilter(filterId) {
      if (thinking.value || openingConversation.value || proposalBusy.value) return;
      if (selectedAttributeFilterIds.value.includes(filterId)) {
        selectedAttributeFilterIds.value = selectedAttributeFilterIds.value.filter(
          (id) => id !== filterId,
        );
      } else {
        selectedAttributeFilterIds.value = [...selectedAttributeFilterIds.value, filterId];
      }
    }

    function applyActiveConstraintsNow() {
      if (thinking.value || openingConversation.value || proposalBusy.value) return;
      const typed = String(input.value || '').trim();
      if (typed) {
        ask(typed);
        return;
      }
      if (!hasActiveConstraints.value) return;
      const trigger = activeBudgetCent.value
        ? 'budget'
        : sameStoreOnly.value
          ? 'sameStore'
          : 'attribute';
      const queryText = buildConstraintActionQuery({
        trigger,
        budgetCent: activeBudgetCent.value,
        sameStoreOnly: sameStoreOnly.value,
        attributeLabels: selectedAttributeLabels.value,
        hasContext: hasConversationContext.value,
      });
      if (queryText) ask(queryText);
    }

    function openImageSearchTrigger() {
      if (!preview && !store.user) {
        openLogin({
          reason: AUTH_PROMPTS.aiImageSearch,
          onSuccess: () => {
            designTheme.openImageSearchAfterLogin = true;
          },
        });
        return;
      }
      imageSearchOpen.value = true;
    }

    function openBagLogin() {
      openLogin({
        reason: AUTH_PROMPTS.checkoutSync,
        onSuccess: () => {
          go('/cart');
        },
      });
    }

    function onImageSearchKeyword(keyword) {
      imageSearchOpen.value = false;
      const clean = String(keyword || '').trim();
      if (!clean) return;
      const queryText = `帮我找校内现货「${clean}」并推荐高性价比搭配`;
      if (!preview && !store.user) {
        input.value = queryText;
        designTheme.aiPromptDraft = queryText;
        designTheme.aiAutoSubmit = true;
        openLogin({
          reason: AUTH_PROMPTS.aiChat,
          onCancel: () => {
            designTheme.aiAutoSubmit = false;
          },
        });
        return;
      }
      ask(queryText);
    }

    function openImageMatchProduct(product) {
      imageSearchOpen.value = false;
      if (product?.productId) {
        go('/detail/' + encodeURIComponent(product.productId));
      }
    }

    function onImageSearchCartAdded() {
      bagRefreshKey.value += 1;
      syncCartBadgeCount();
    }

    function toggleSidebar() {
      if (typeof window !== 'undefined' && typeof window.innerWidth === 'number') {
        viewportWidth.value = window.innerWidth;
      }
      if (isMobileViewport.value) {
        mobileDrawerOpen.value = !mobileDrawerOpen.value;
      } else {
        sidebarCollapsed.value = !sidebarCollapsed.value;
      }
    }

    function closeMobileSidebar() {
      mobileDrawerOpen.value = false;
    }

    function onScrollBottomChange(visible) {
      showScrollToBottom.value = Boolean(visible);
    }

    function jumpConversationToBottom() {
      conversationRef.value?.jumpToBottom?.();
    }

    return {
      store,
      go,
      preview,
      AUTH_PROMPTS,
      openLogin,
      logout,
      navigateProtected,
      userInitial,
      bagRefreshKey,
      canvasOpen,
      activeCanvasTab,
      inspectedItem,
      highlightedSkuId,
      highlightedCiteId,
      itemQuantities,
      latestCompareItems,
      latestCompareBlockProps,
      openCanvasPane,
      toggleCanvasPane,
      closeCanvasPane,
      setActiveCanvasTab,
      backFromCanvasDetail,
      openProductPage,
      handleInspectSku,
      handleInspectCite,
      addInspectedItemToProposal,
      setItemQuantity,
      sidebarCollapsed,
      mobileDrawerOpen,
      isMobileViewport,
      isSheetCanvasViewport,
      canvasWidthPx,
      swappingSkuId,
      commandPaletteOpen,
      composerRef,
      historyRef,
      sidebarPrefs,
      lastHiddenThreadId,
      visibleConversationsForPalette,
      onCanvasWidthUpdate,
      openCommandPalette,
      closeCommandPalette,
      runPaletteCommand,
      handleRenameConversation,
      renameConversation: handleRenameConversation,
      togglePinConversation,
      hideConversation,
      undoHideConversation,
      exportConversationMarkdown,
      isEmptyThread,
      activeSessionTitle,
      toggleSidebar,
      closeMobileSidebar,
      imageSearchOpen,
      attachedImage,
      imageRecognizing,
      onAttachImage,
      removeAttachedImage,
      onAttachImageError,
      handleComposerSubmit,
      regenerateTurn,
      editAndResend,
      STRUCTURED_BUDGET_OPTIONS,
      GUIDE_QUICK_ATTRIBUTE_FILTERS,
      activeBudgetCent,
      sameStoreOnly,
      selectedAttributeFilterIds,
      degradedNotice,
      effectiveBudgetCent,
      multiStore,
      prompts,
      isPlatformAdminRole,
      isMerchantRole,
      activePrompts,
      activeRoleToolbarChips,
      composerPlaceholder,
      triggerRoleQuickChip,
      messages,
      input,
      thinking,
      items,
      displayItems,
      isPreviewStage,
      selectedIds,
      effectiveSelectedIds,
      total,
      showProposal,
      proposal,
      error,
      mode,
      modeWarning,
      ask,
      toggle,
      openDetail,
      openOrderDetail,
      swapProposalItem,
      likeProposalItem,
      confirm,
      reject,
      historyOpen,
      conversations,
      formatHistoryTime,
      historyHasMore,
      loadingHistory,
      openingConversation,
      confirmingProposal,
      rejectingProposal,
      proposalBusy,
      proposalFeedback,
      streamProgress,
      streamStage,
      stageLabel,
      stageDetail,
      stageCandidateCount,
      stageMerchantCount,
      stageTrail,
      liveThoughtText,
      liveToolSteps,
      userMemory,
      refreshUserMemory,
      onRemoveMemoryItem,
      onClearMemory,
      streamingText,
      displayedStreamingText,
      streamingGenUiBlocks,
      liveHasPendingProposalUi,
      previewItems,
      previewCitations,
      reconnecting,
      cancelRequested,
      lastFailedQuestion,
      retryBtnRef,
      conversationRef,
      showScrollToBottom,
      onScrollBottomChange,
      jumpConversationToBottom,
      retryFailedTurn,
      cancelTurn,
      loadHistory,
      openConversation,
      newConversation,
      toggleBudgetConstraint,
      toggleSameStoreConstraint,
      toggleAttributeFilter,
      hasActiveConstraints,
      hasConversationContext,
      applyActiveConstraintsNow,
      openImageSearchTrigger,
      openBagLogin,
      onImageSearchKeyword,
      openImageMatchProduct,
      onImageSearchCartAdded,
      onSyncIntelligentDraft,
      handleIntelligentUiAction,
      useLegacyGuide,
    };
  },
};
</script>

<template>
  <ConsumerShell active="ai">
    <div
      class="guide-shell guide-chatgpt-shell"
      :class="{
        'has-proposal': showProposal,
        'is-sidebar-collapsed': sidebarCollapsed,
        'is-mobile-sidebar-open': mobileDrawerOpen,
        'is-canvas-open': useLegacyGuide && canvasOpen && !isSheetCanvasViewport,
      }"
    >
      <div
        v-if="mobileDrawerOpen"
        class="guide-sidebar-backdrop"
        aria-hidden="true"
        @click="closeMobileSidebar"
      ></div>

      <!-- 左侧 ChatGPT 风格可折叠会话栏（桌面 260px ↔ 52px 图标轨，移动滑出抽屉） -->
      <aside class="guide-sidebar" aria-label="AI 导购会话侧栏">
        <div class="guide-sidebar-top">
          <button type="button" class="guide-sidebar-brand" title="返回校园商城" @click="go('/')">
            <BrandLogo :size="24" />
            <span class="guide-sidebar-brand-name">青柠导购</span>
          </button>

          <button
            type="button"
            class="guide-rail-toggle"
            :aria-label="isMobileViewport ? '关闭侧栏' : sidebarCollapsed ? '展开侧栏' : '收起侧栏'"
            :title="isMobileViewport ? '关闭侧栏' : sidebarCollapsed ? '展开侧栏' : '收起侧栏'"
            @click="isMobileViewport ? closeMobileSidebar() : toggleSidebar()"
          >
            <Icon :name="isMobileViewport ? 'x' : 'panelLeft'" :size="17" />
          </button>
        </div>

        <div class="guide-sidebar-new-wrap">
          <button
            type="button"
            class="ai-new-chat"
            aria-label="新对话"
            title="新对话 (Ctrl+Shift+O)"
            :disabled="openingConversation || proposalBusy"
            @click="newConversation"
          >
            <Icon name="plus" :size="16" />
            <span class="guide-sidebar-label">新对话</span>
            <kbd class="ai-shortcut-kbd guide-sidebar-label">Ctrl+Shift+O</kbd>
          </button>
          <button
            v-if="sidebarCollapsed && !isMobileViewport"
            type="button"
            class="guide-rail-search-btn"
            aria-label="快捷搜索历史对话 (Ctrl+K)"
            title="快捷搜索与指令 (Ctrl+K)"
            @click="openCommandPalette"
          >
            <Icon name="search" :size="16" />
          </button>
        </div>

        <!-- 侧栏中段：按“置顶 / 今天 / 近7天 / 更早”分组的历史对话，铺满纵向空间零留白 -->
        <div class="guide-sidebar-scroll">
          <GuideHistory
            v-if="!preview"
            ref="historyRef"
            :open="historyOpen"
            :conversations="conversations"
            :active-conversation-id="store.conversationId"
            :thinking="thinking"
            :opening-conversation="openingConversation"
            :confirming-proposal="proposalBusy"
            :has-more="historyHasMore"
            :loading="loadingHistory"
            :format-time="formatHistoryTime"
            :custom-titles="sidebarPrefs.titles"
            :pinned-ids="sidebarPrefs.pinnedIds"
            :hidden-ids="sidebarPrefs.hiddenIds"
            :last-hidden-id="lastHiddenThreadId"
            @new="newConversation"
            @toggle="
              historyOpen = !historyOpen;
              historyOpen && loadHistory();
            "
            @open="openConversation"
            @more="loadHistory(false)"
            @open-palette="openCommandPalette"
            @rename="handleRenameConversation"
            @toggle-pin="togglePinConversation"
            @export-md="exportConversationMarkdown"
            @hide="hideConversation"
            @undo-hide="undoHideConversation"
          />
          <div v-else class="ai-history-empty is-preview-note">
            <span>设计预览模式 · 历史会话在真实登录后自动按日期归档</span>
          </div>
        </div>

        <!-- 侧栏底栏：商城直达 + 我的订单 + 紧凑登录/账号胶囊（移动端抽屉内同样完整渲染） -->
        <footer class="guide-sidebar-footer">
          <button
            type="button"
            class="guide-sidebar-nav-btn"
            title="返回校园商城"
            @click="
              closeMobileSidebar();
              go('/');
            "
          >
            <Icon name="arrowLeft" :size="15" />
            <span class="guide-sidebar-label">返回校园商城</span>
          </button>

          <button
            type="button"
            class="guide-sidebar-nav-btn"
            title="我的订单"
            @click="navigateProtected('/orders', AUTH_PROMPTS.navOrders)"
          >
            <Icon name="order" :size="15" />
            <span class="guide-sidebar-label">我的订单</span>
          </button>

          <div class="guide-sidebar-account">
            <span v-if="store.preview" class="demo-pill">设计预览</span>
            <button
              v-else-if="!store.user"
              type="button"
              class="header-login guide-sidebar-login"
              title="登录账号"
              @click="
                closeMobileSidebar();
                openLogin();
              "
            >
              <Icon name="user" :size="15" />
              <span class="guide-sidebar-label">登录</span>
            </button>
            <div v-else class="guide-sidebar-user-row">
              <button
                type="button"
                class="guide-sidebar-user-btn"
                title="个人中心"
                @click="
                  closeMobileSidebar();
                  go('/account');
                "
              >
                <span class="guide-user-avatar">{{ userInitial }}</span>
                <span class="guide-sidebar-user-name guide-sidebar-label">
                  {{ store.user.displayName || store.user.username || '同学' }}
                </span>
              </button>
              <button
                type="button"
                class="account-pill guide-logout-pill"
                title="退出登录"
                aria-label="退出登录"
                @click="
                  closeMobileSidebar();
                  logout();
                "
              >
                <Icon name="logout" :size="14" />
              </button>
            </div>
          </div>
        </footer>
      </aside>

      <!-- 主阅读画布：ChatGPT 纯白流式画布 + 空态居中输入框 + Breakout 3 列网格 -->
      <section
        class="ai-workspace-main guide-canvas"
        :class="{ 'is-empty-thread': isEmptyThread }"
        aria-label="AI 智能导购对话"
      >
        <header class="guide-topbar">
          <div class="guide-topbar-left">
            <button
              v-if="isMobileViewport"
              type="button"
              class="guide-sidebar-toggle"
              :aria-expanded="mobileDrawerOpen"
              aria-label="打开侧栏"
              title="打开侧栏"
              @click="toggleSidebar"
            >
              <Icon name="menu" :size="17" />
            </button>
            <div class="guide-topbar-brand">
              <h1 class="guide-topbar-title">{{ activeSessionTitle }}</h1>
              <span class="guide-topbar-live-pill" title="校内营业门店实时核验">
                <span class="guide-topbar-dot" aria-hidden="true"></span>
                <span>实时核验</span>
              </span>
            </div>
          </div>

          <div class="guide-topbar-right">
            <button
              v-if="useLegacyGuide"
              type="button"
              class="guide-canvas-toggle"
              :class="{ 'is-active': canvasOpen }"
              :aria-expanded="canvasOpen"
              aria-label="切换购物画布与自提袋"
              @click="toggleCanvasPane"
            >
              <Icon name="panelRight" :size="15" />
              <span>{{ showProposal ? '画布 / 自提袋' : '自提袋' }}</span>
              <span v-if="store.cartCount > 0" class="nav-cart-badge">{{ store.cartCount }}</span>
              <em v-else-if="displayItems.length > 0" class="guide-canvas-pill-dot">
                {{ displayItems.length }}
              </em>
            </button>
            <button
              v-else-if="store.cartCount > 0"
              type="button"
              class="guide-topbar-cart-pill"
              aria-label="查看购物车"
              @click="go('/cart')"
            >
              <span>购物车 · {{ store.cartCount }}</span>
            </button>
          </div>
        </header>

        <div class="guide-canvas-inner">
          <div v-if="degradedNotice" class="guide-degraded-banner" role="status" aria-live="polite">
            <Icon name="alert" :size="15" />
            <span>{{ degradedNotice }}</span>
          </div>
          <GuideConversation
            ref="conversationRef"
            :messages="messages"
            :thinking="thinking"
            :reconnecting="reconnecting"
            :cancel-requested="cancelRequested"
            :stream-progress="streamProgress"
            :stream-stage="streamStage"
            :stage-label="stageLabel"
            :stage-detail="stageDetail"
            :stage-candidate-count="stageCandidateCount"
            :stage-merchant-count="stageMerchantCount"
            :stage-trail="stageTrail"
            :live-thought-text="liveThoughtText"
            :live-tool-steps="liveToolSteps"
            :streaming-text="displayedStreamingText"
            :streaming-gen-ui-blocks="streamingGenUiBlocks"
            :live-has-pending-proposal-ui="liveHasPendingProposalUi"
            :error="error"
            :preview="preview"
            :preview-items="previewItems"
            :preview-citations="previewCitations"
            :display-items="displayItems"
            :selected-ids="effectiveSelectedIds"
            :item-quantities="itemQuantities"
            :highlighted-sku-id="highlightedSkuId"
            :highlighted-cite-id="highlightedCiteId"
            :total="total"
            :show-proposal="showProposal"
            :is-preview-stage="isPreviewStage"
            :active-proposal-id="proposal?.id || null"
            :proposal-status="proposal?.status"
            :proposal-feedback="proposalFeedback"
            :confirming-proposal="confirmingProposal"
            :rejecting-proposal="rejectingProposal"
            :multi-store="multiStore"
            :budget-max-cent="effectiveBudgetCent"
            :proposal-expires-at="proposal?.expiresAt"
            :is-mobile="isMobileViewport"
            :role-mode="isPlatformAdminRole ? 'admin' : isMerchantRole ? 'merchant' : 'consumer'"
            @prompt="ask"
            @open-orders="go('/orders')"
            @open-order="openOrderDetail"
            @toggle="toggle"
            @detail="openDetail"
            @swap-item="swapProposalItem"
            @like-item="likeProposalItem"
            @reject="reject"
            @confirm="confirm"
            @cart="go('/cart')"
            @open-canvas="openCanvasPane"
            @inspect-sku="handleInspectSku"
            @inspect-cite="handleInspectCite"
            @sync-draft="onSyncIntelligentDraft"
            @assistant-action="handleIntelligentUiAction"
            @scroll-bottom-change="onScrollBottomChange"
            @regenerate="regenerateTurn"
            @edit-resend="editAndResend"
          />

          <div v-if="error && !thinking" class="guide-error-actions">
            <button
              ref="retryBtnRef"
              type="button"
              class="ghost-button guide-retry-btn"
              @click="retryFailedTurn"
            >
              重试提问
            </button>
          </div>

          <GuidePreviewStrip
            v-if="useLegacyGuide"
            :thinking="thinking"
            :reconnecting="reconnecting"
            :cancel-requested="cancelRequested"
            :stage="streamStage"
            :stage-label="stageLabel"
            :progress="streamProgress"
            :items="previewItems"
            :citations="previewCitations"
            @detail="openDetail"
          />
        </div>

        <!-- 单实例持久化圆角悬浮输入框（空态自动垂直居中，发问后平滑停靠底部，永不重挂） -->
        <div class="guide-composer-dock">
          <div v-if="showScrollToBottom && !isEmptyThread" class="guide-scroll-bottom-bar">
            <button
              type="button"
              class="guide-scroll-bottom-btn"
              aria-label="回到底部"
              @click="jumpConversationToBottom"
            >
              <Icon name="chevronDown" :size="15" />
            </button>
          </div>

          <div class="guide-composer-inner">
            <MemoryChipsBar
              v-if="userMemory"
              :memory="userMemory"
              @remove="onRemoveMemoryItem"
              @clear="onClearMemory"
            />
            <GuideComposer
              ref="composerRef"
              v-model="input"
              :prompts="isEmptyThread || preview ? activePrompts : []"
              :placeholder="composerPlaceholder"
              :thinking="thinking"
              :opening-conversation="openingConversation"
              :proposal-busy="proposalBusy"
              :cancel-requested="cancelRequested"
              :can-cancel="thinking"
              :attached-image="attachedImage"
              :image-recognizing="imageRecognizing"
              @submit="handleComposerSubmit"
              @cancel="cancelTurn"
              @attach-image="onAttachImage"
              @remove-image="removeAttachedImage"
              @attach-error="onAttachImageError"
            >
              <template #toolbar-left>
                <div
                  v-if="isMerchantRole || isPlatformAdminRole"
                  class="guide-constraint-bar"
                  data-testid="guide-role-quick-chips"
                  :aria-label="isPlatformAdminRole ? '平台治理快捷词' : '店长巡检快捷词'"
                >
                  <button
                    v-for="chip in activeRoleToolbarChips"
                    :key="chip.id"
                    type="button"
                    class="guide-constraint-chip is-role-quick-chip"
                    :disabled="thinking || openingConversation || proposalBusy"
                    @click="triggerRoleQuickChip(chip)"
                  >
                    <Icon :name="chip.icon" :size="12" />
                    <span>{{ chip.label }}</span>
                  </button>
                </div>
                <div v-else-if="!preview" class="guide-constraint-bar is-minimal-actions">
                  <button
                    type="button"
                    class="guide-composer-quiet-action"
                    :disabled="thinking"
                    @click="openImageSearchTrigger"
                  >
                    <Icon name="camera" :size="13" />
                    <span>拍照搭单</span>
                  </button>
                </div>
              </template>
            </GuideComposer>
          </div>
        </div>
      </section>

      <!-- 右侧 ChatGPT Canvas 风格三标签交互购物画布（桌面可拖拽调宽分栏 / 移动自适应 Bottom Sheet） -->
      <GuideCanvasPane
        v-if="useLegacyGuide"
        :open="canvasOpen"
        :active-tab="activeCanvasTab"
        :items="displayItems"
        :selected-ids="effectiveSelectedIds"
        :item-quantities="itemQuantities"
        :compare-items="latestCompareItems"
        :compare-block-props="latestCompareBlockProps"
        :inspected-item="inspectedItem"
        :highlighted-sku-id="highlightedSkuId"
        :swapping-sku-id="swappingSkuId"
        :width-px="canvasWidthPx"
        :budget-max-cent="effectiveBudgetCent"
        :proposal-status="proposal?.status || 'PENDING'"
        :proposal-feedback="proposalFeedback"
        :preview="preview"
        :preview-stage="isPreviewStage"
        :thinking="thinking"
        :confirming="confirmingProposal"
        :rejecting="rejectingProposal"
        :bag-refresh-key="bagRefreshKey"
        :is-mobile="isSheetCanvasViewport"
        @close="closeCanvasPane"
        @update:active-tab="setActiveCanvasTab"
        @update:width-px="onCanvasWidthUpdate"
        @toggle="toggle"
        @set-quantity="setItemQuantity"
        @inspect="openDetail"
        @back-from-detail="backFromCanvasDetail"
        @open-product-page="openProductPage"
        @add-to-proposal="addInspectedItemToProposal"
        @swap-item="swapProposalItem"
        @confirm="confirm"
        @reject="reject"
        @cart="go('/cart')"
        @open-login="openBagLogin"
      />
    </div>

    <GuideCommandPalette
      v-if="useLegacyGuide"
      :open="commandPaletteOpen"
      :conversations="visibleConversationsForPalette"
      :active-conversation-id="store.conversationId"
      :has-proposal="showProposal"
      :has-compare="latestCompareItems.length >= 2"
      :format-time="formatHistoryTime"
      @close="closeCommandPalette"
      @select-conversation="openConversation"
      @run-command="runPaletteCommand"
    />

    <HomeImageSearchModal
      v-if="imageSearchOpen"
      :preview="preview"
      @close="imageSearchOpen = false"
      @apply-keyword="onImageSearchKeyword"
      @open-detail="openImageMatchProduct"
      @open-login="openImageSearchTrigger"
      @cart-added="onImageSearchCartAdded"
    />
  </ConsumerShell>
</template>
