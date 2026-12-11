<script>
import GuideComposer from '../components/GuideComposer.vue';
import GuideConversation from '../components/GuideConversation.vue';
import GuideHistory from '../components/GuideHistory.vue';
import GuidePreviewStrip from '../components/GuidePreviewStrip.vue';
import HomeImageSearchModal from '../components/HomeImageSearchModal.vue';
import HomePickupBag from '../components/HomePickupBag.vue';
import ConsumerShell from '../components/ConsumerShell.vue';
import { api } from '../services/api.js';
import { citationsOf } from '../services/ai-citations';
import { DEMO_CHAT, DEMO_PRODUCTS } from '../services/demo.js';
import { createAiStreamClient, guideStageLabel } from '../services/ai-stream-client';
import {
  applyStructuredConstraints,
  buildConstraintActionQuery,
  detectPreferredProposalView,
  extractBudgetCentFromText,
  isOrderInquiryAnswer,
  shouldShowClarifySelector,
  summarizeProposalStores,
} from '../services/guide-helpers';
import { createStreamPacer } from '../services/stream-pacer';
import { AUTH_PROMPTS, openAuthModal } from '../services/auth-prompt';
import { store, go, skuOf, shopName, preview, previewGuard, notify } from '../services/store.js';
import { designTheme } from '../services/design-theme.js';
import { ref, computed, inject, nextTick, onMounted, onUnmounted, watch } from 'vue';

export function resolveComposerKeyAction(event, { disabled = false, text = '' } = {}) {
  if (!event || event.key !== 'Enter') return 'noop';
  if (event.shiftKey) return 'newline';
  if (event.isComposing) return 'noop';
  if (disabled || !String(text || '').trim()) return 'prevent';
  return 'submit';
}

const prompts = [
  {
    label: '30元内夜宵',
    icon: 'sparkles',
    query: '预算30元以内，帮我推荐泡面和无糖乌龙茶',
  },
  {
    label: '课间低糖提神',
    icon: 'clock',
    query: '预算20元以内推荐无糖乌龙茶或美式咖啡，顺便问自提几点关门？',
  },
  {
    label: '宿舍常备补给',
    icon: 'cart',
    query: '推荐宿舍常备抽纸和纯牛奶，预算40元以内',
  },
  {
    label: '查取餐进度',
    icon: 'order',
    query: '帮我看看我的订单备好货了吗？',
  },
];

const STRUCTURED_BUDGET_OPTIONS = [
  { label: '20元内', cent: 2000 },
  { label: '30元内', cent: 3000 },
  { label: '50元内', cent: 5000 },
];

const PROPOSAL_FAILURE_MESSAGES = {
  AI0002: '这份推荐已过期，请重新咨询后再选择商品。',
  C0001: '其中商品已下架或暂不可售，请重新咨询后选择。',
  C0002: '商品价格或版本已变化，请重新查看推荐后确认。',
  I0001: '其中商品库存不足，请调整选择或重新咨询。',
  G0002: '这份推荐状态已变化，请重新打开会话后再试。',
  G0003: '这份推荐已经用另一组选择确认，不能更换选择重复加购。',
  NETWORK: '确认请求未完成，请稍后用相同选择重试。',
  TIMEOUT: '确认结果暂时未知，请稍后用相同选择重试。',
};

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

export default {
  name: 'Guide',
  components: {
    ConsumerShell,
    GuideComposer,
    GuideConversation,
    GuideHistory,
    GuidePreviewStrip,
    HomeImageSearchModal,
    HomePickupBag,
  },
  setup() {
    const openLogin = (options) => openAuthModal(options);
    const bagRefreshKey = ref(0);
    const bagDrawerOpen = ref(false);
    const sidebarCollapsed = ref(false);
    const imageSearchOpen = ref(false);
    const conversationTransport = createAiStreamClient();
    const input = ref('');
    const thinking = ref(false);
    const selectedIds = ref([]);
    const messages = ref([]);
    const proposal = ref(null);
    const mode = ref('');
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
    const streamingText = ref('');
    const displayedStreamingText = ref('');
    const previewItems = ref([]);
    const previewCitations = ref([]);
    const reconnecting = ref(false);
    const cancelRequested = ref(false);
    const lastFailedQuestion = ref('');
    const retryBtnRef = ref(null);
    const activeBudgetCent = ref(null);
    const sameStoreOnly = ref(false);
    const lastBudgetMaxCent = ref(null);
    const lastQuestionText = ref('');
    let conversationEpoch = 0,
      historyEpoch = 0,
      activeStreamController = null;

    const livePacer = createStreamPacer({
      onUpdate: (text) => {
        displayedStreamingText.value = text;
      },
    });
    let revealPacer = null;

    function stopRevealPacer() {
      if (revealPacer) {
        revealPacer.cancel();
        revealPacer = null;
      }
      for (const m of messages.value) {
        if (m && m.streamingReveal) {
          m.displayedContent = m.content;
          m.streamingReveal = false;
        }
      }
    }

    const currentActorId = () => store.user?.userId || store.user?.id || store.user?.username || '';

    const isTurnCurrent = (stamp, identity, actor) =>
      stamp === conversationEpoch &&
      identity === store.identityVersion &&
      (preview || currentActorId() === actor);

    const stageLabel = computed(() => guideStageLabel(streamStage.value));
    const examples = computed(() => DEMO_PRODUCTS.slice(0, 3));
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
            detailAvailable: true,
          }))
        : (proposal.value?.items || []).map((i) => ({ ...i })),
    );

    const isPreviewStage = computed(
      () => !preview && thinking.value && !items.value.length && previewItems.value.length > 0,
    );

    const displayItems = computed(() =>
      isPreviewStage.value ? previewItems.value.map((i) => ({ ...i })) : items.value,
    );

    const effectiveSelectedIds = computed(() =>
      isPreviewStage.value ? previewItems.value.map((i) => i.skuId) : selectedIds.value,
    );

    const total = computed(() =>
      displayItems.value
        .filter((i) => effectiveSelectedIds.value.includes(i.skuId))
        .reduce((n, i) => n + Number(i.priceCent) * Number(i.quantity || 1), 0),
    );

    const showProposal = computed(
      () => preview || !!proposal.value?.items?.length || isPreviewStage.value,
    );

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
      livePacer.cancel();
      streamProgress.value = 0;
      streamStage.value = '';
      streamingText.value = '';
      displayedStreamingText.value = '';
      previewItems.value = [];
      previewCitations.value = [];
      reconnecting.value = false;
      cancelRequested.value = false;
    }

    function stopActiveStream() {
      stopRevealPacer();
      const controller = activeStreamController;
      activeStreamController = null;
      try {
        controller?.abort();
      } catch {}
    }

    function onDocKeydown(event) {
      if (event.key === 'Escape') {
        if (bagDrawerOpen.value) {
          bagDrawerOpen.value = false;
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
      store.conversationId = '';
      messages.value = [];
      conversations.value = [];
      historyPage.value = 1;
      historyHasMore.value = false;
      proposal.value = null;
      selectedIds.value = [];
      proposalFeedback.value = '';
      mode.value = '';
      error.value = '';
      lastFailedQuestion.value = '';
      lastBudgetMaxCent.value = null;
      lastQuestionText.value = '';
      activeBudgetCent.value = null;
      sameStoreOnly.value = false;
      input.value = '';
      thinking.value = false;
      confirmingProposal.value = false;
      rejectingProposal.value = false;
      openingConversation.value = false;
      loadingHistory.value = false;
      historyOpen.value = false;
      resetStreamTransient();
      if (was) {
        // 已登录用户退出或切换账号时，必须清理跨身份遗留草稿，避免串号泄露。
        designTheme.aiPromptDraft = '';
        designTheme.aiAutoSubmit = false;
      }
      if (now) {
        loadHistory();
        ensureMerchantsLoaded();
        consumeIncomingPrompt();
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

    onMounted(() => {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('keydown', onDocKeydown);
      }
      if (!preview) {
        loadHistory();
        ensureMerchantsLoaded();
      }
      if (preview) {
        messages.value = DEMO_CHAT.map((m) => ({ ...m, time: '20:14' }));
        selectedIds.value = examples.value.map((p) => skuOf(p).skuId);
        lastBudgetMaxCent.value = 3000;
      }
      // 接收首页 AI 场景条或快捷提问传入的预算/场景草稿，登录后自动直达流式导购。
      consumeIncomingPrompt();
      if (!preview && store.user && designTheme.openImageSearchAfterLogin) {
        designTheme.openImageSearchAfterLogin = false;
        imageSearchOpen.value = true;
      }
    });

    onUnmounted(() => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onDocKeydown);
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
    ) {
      if (stamp !== conversationEpoch || !answer) return;
      store.conversationId = answer.conversationId || store.conversationId;
      mode.value = answer.mode || '';
      if (typeof answer.budgetMaxCent === 'number' && answer.budgetMaxCent > 0) {
        lastBudgetMaxCent.value = answer.budgetMaxCent;
      } else {
        lastBudgetMaxCent.value = extractBudgetCentFromText(lastQuestionText.value);
      }
      const finalAnswer = answer.answer || '暂时没有找到合适答案';
      const nextProposal = answer.proposal || null;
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
      const needsSmoothReveal = hasBrowserRaf && startPrefix.length < finalAnswer.length;

      const assistantMsg = {
        role: 'assistant',
        content: finalAnswer,
        displayedContent: needsSmoothReveal ? startPrefix : finalAnswer,
        streamingReveal: needsSmoothReveal,
        questionText: lastQuestionText.value,
        warning: answer.warning,
        citations,
        time: formatTime(),
        defaultView: preferredView,
        traceMeta: {
          latencyMs: answer.latencyMs,
          mode: answer.mode,
          retrievalMode: answer.retrievalMode,
          itemCount: nextProposal?.items?.length || 0,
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
      messages.value.push(assistantMsg);
      const reactiveMsg = messages.value[messages.value.length - 1];
      proposal.value = nextProposal;
      selectedIds.value = (proposal.value?.items || []).map((i) => i.skuId);
      proposalFeedback.value = '';

      if (needsSmoothReveal) {
        revealPacer = createStreamPacer({
          maxFinishFrames: 42,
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

    function applyConversationSnapshot(snapshot, id, stamp) {
      if (stamp !== conversationEpoch || !snapshot) return false;
      stopRevealPacer();
      store.conversationId = id;
      messages.value = snapshot.messages.map((m) => ({
        role: m.role,
        content: m.content,
        citations: citationsOf(m),
        citationStatus: m.citationStatus || 'MISSING',
        time: m.createdAt ? formatHistoryTime(m.createdAt) : '历史消息',
      }));
      const lastUser = [...snapshot.messages].reverse().find((m) => m.role === 'user');
      lastQuestionText.value = lastUser?.content || '';
      lastBudgetMaxCent.value = extractBudgetCentFromText(lastQuestionText.value);
      proposal.value = snapshot.proposal;
      selectedIds.value = (proposal.value?.items || []).map((i) => i.skuId);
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
        if (recovered && recovered !== true) applyConversationSnapshot(recovered, id, stamp);
        else if (recovered === true) notify('后台仍在生成回答，稍后可重新打开当前会话查看结果');
        return recovered;
      } finally {
        if (isTurnCurrent(stamp, identity, actor)) reconnecting.value = false;
      }
    }

    async function cancelTurn() {
      const id = store.conversationId;
      if (preview || !thinking.value || !id || cancelRequested.value) return;
      const stamp = conversationEpoch;
      const identity = store.identityVersion;
      const actor = currentActorId();
      cancelRequested.value = true;
      try {
        await conversationTransport.cancelTurn(id);
      } catch (err) {
        if (!isTurnCurrent(stamp, identity, actor)) return;
        cancelRequested.value = false;
        notify(err?.message || '取消请求未完成，请稍后重试');
      }
    }

    function retryFailedTurn() {
      if (thinking.value || openingConversation.value || proposalBusy.value) return;
      const question = String(input.value || '').trim() || lastFailedQuestion.value;
      if (question) return ask(question);
    }

    async function ask(question = input.value) {
      const rawText = String(question || '').trim();
      if (!rawText || thinking.value || openingConversation.value || proposalBusy.value) return;
      const isOrderQuery = isOrderInquiryAnswer(rawText, '');
      const text = isOrderQuery
        ? rawText
        : applyStructuredConstraints(rawText, {
            budgetCent: activeBudgetCent.value,
            sameStoreOnly: sameStoreOnly.value,
          });
      if (text.length > 500) {
        notify('问题不能超过500字');
        return;
      }
      if (!preview && !store.user) {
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
      stopActiveStream();
      const stamp = ++conversationEpoch;
      const identity = store.identityVersion;
      const actor = currentActorId();
      const knownCount = messages.value.length;
      const knownLastMessage = messages.value[messages.value.length - 1] || null;
      input.value = '';
      error.value = '';
      lastFailedQuestion.value = '';
      lastQuestionText.value = text;
      proposalFeedback.value = '';
      // 开启新一轮提问时，将旧提案保存在上一轮消息的 proposalSnapshot 里，并清空当前活跃提案以便新回合原地生长
      if (!preview && proposal.value?.items?.length) {
        const lastAssistant = [...messages.value].reverse().find((m) => m.role === 'assistant');
        if (lastAssistant && !lastAssistant.proposalSnapshot) {
          lastAssistant.proposalSnapshot = {
            proposalId: proposal.value.id,
            status: proposal.value.status,
            items: proposal.value.items.map((i) => ({ ...i })),
            budgetMaxCent: lastBudgetMaxCent.value,
          };
        }
        proposal.value = null;
        selectedIds.value = [];
      }
      messages.value.push({ role: 'user', content: text, time: formatTime() });
      if (preview) {
        lastBudgetMaxCent.value = extractBudgetCentFromText(text) || activeBudgetCent.value || 3000;
        messages.value.push({
          role: 'assistant',
          content: '为你挑了几款校内现货搭配，可以在下方切换「卡片 / PK 对比」并调整勾选。',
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
      let restoreRetryFocus = false;
      try {
        const result = await conversationTransport.streamTurn({
          question: text,
          conversationId: store.conversationId || null,
          signal: controller.signal,
          isCurrent: () => isTurnCurrent(stamp, identity, actor),
          onConversationId: (id) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            streamConversationId = id;
            store.conversationId = id;
          },
          onStage: (stage) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            streamStage.value = stage;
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
          onDelta: (_chunk, accumulated) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            streamingText.value = accumulated;
            livePacer.pushTarget(accumulated);
          },
          onReset: (resetEvent) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            const replacement = resetEvent?.streamedText ?? '';
            streamingText.value = replacement;
            livePacer.reset(replacement);
            if (resetEvent?.clearPreview !== false) {
              previewItems.value = [];
              previewCitations.value = [];
            }
          },
          onCompleted: (answer) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            completed = true;
            const hadPreview = previewItems.value.length > 0;
            const prefix = livePacer.getDisplayed();
            applyChatAnswer(answer, stamp, identity, actor, prefix, hadPreview);
            thinking.value = false;
            resetStreamTransient();
          },
          onCancelled: () => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            cancelled = true;
            cancelRequested.value = true;
            livePacer.cancel();
            streamingText.value = '';
            displayedStreamingText.value = '';
            previewItems.value = [];
            previewCitations.value = [];
          },
        });
        completed = result.completed;
        cancelled = result.cancelled;
        if (cancelled && !completed && isTurnCurrent(stamp, identity, actor)) {
          messages.value.pop();
          input.value = rawText;
          notify('已停止本次生成');
        }
      } catch (err) {
        if (
          err?.name === 'AbortError' &&
          (cancelRequested.value || !isTurnCurrent(stamp, identity, actor))
        )
          return;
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
          );
          if (recovered || !isTurnCurrent(stamp, identity, actor)) return;
        }
        if (isTurnCurrent(stamp, identity, actor) && !cancelled) {
          error.value = err.status === 401 ? '请先登录账号再使用 AI 导购' : err.message;
          lastFailedQuestion.value = rawText;
          messages.value.pop();
          input.value = rawText;
          restoreRetryFocus = true;
          if (err.status === 401) {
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
        if (activeStreamController === controller) activeStreamController = null;
        if (isTurnCurrent(stamp, identity, actor)) {
          thinking.value = false;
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
          historyOpen.value = false;
          resetStreamTransient();
        }
      } catch (e) {
        if (e?.name !== 'AbortError' && isTurnCurrent(stamp, identity, actor)) notify(e.message);
      } finally {
        if (activeStreamController === controller) activeStreamController = null;
        if (isTurnCurrent(stamp, identity, actor)) openingConversation.value = false;
      }
    }

    /** 新对话只切换前端会话代次；旧请求仍可能在服务端完成，但不得写回当前页面。 */
    function newConversation() {
      if (proposalBusy.value) return;
      stopActiveStream();
      ++conversationEpoch;
      store.conversationId = '';
      messages.value = [];
      proposal.value = null;
      selectedIds.value = [];
      proposalFeedback.value = '';
      mode.value = '';
      error.value = '';
      lastFailedQuestion.value = '';
      lastBudgetMaxCent.value = null;
      lastQuestionText.value = '';
      input.value = '';
      thinking.value = false;
      openingConversation.value = false;
      historyOpen.value = false;
      resetStreamTransient();
    }

    function toggle(id) {
      if (selectedIds.value.includes(id))
        selectedIds.value = selectedIds.value.filter((x) => x !== id);
      else selectedIds.value = [...selectedIds.value, id];
    }

    function openDetail(item) {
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

    function openOrderDetail(orderId) {
      if (orderId) go('/orders/' + encodeURIComponent(orderId));
      else go('/orders');
    }

    function swapProposalItem(item) {
      if (!item?.title || thinking.value || proposalBusy.value) return;
      ask(
        `保留其余搭配，把「${item.title}」换成另一款性价比更高的校内现货替代品，总价不要超出当前预算`,
      );
    }

    const currentProposal = (stamp, identity, actor, proposalId) =>
      isTurnCurrent(stamp, identity, actor) && proposal.value?.id === proposalId;

    const currentRequest = (stamp, identity, actor) => isTurnCurrent(stamp, identity, actor);

    async function confirm() {
      if (previewGuard() || !proposal.value?.id || thinking.value || proposalBusy.value) return;
      const stamp = conversationEpoch,
        identity = store.identityVersion,
        actor = currentActorId(),
        proposalId = proposal.value.id,
        chosen = [...selectedIds.value];
      if (!selectedIds.value.length) {
        notify('至少选择一件商品');
        return;
      }
      proposalFeedback.value = '';
      confirmingProposal.value = true;
      try {
        const updated = await api('/ai/proposals/' + encodeURIComponent(proposalId) + '/confirm', {
          method: 'POST',
          body: { selectedSkuIds: chosen },
        });
        if (currentProposal(stamp, identity, actor, proposalId)) {
          proposal.value = updated;
          selectedIds.value = chosen;
          bagRefreshKey.value += 1;
          notify('已加入，购物车已更新');
        }
      } catch (err) {
        if (currentProposal(stamp, identity, actor, proposalId)) {
          proposalFeedback.value =
            PROPOSAL_FAILURE_MESSAGES[err?.code] ||
            err?.message ||
            '确认加购失败，请保留选择后重试。';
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
          proposal.value = null;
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

    const hasActiveConstraints = computed(
      () => (activeBudgetCent.value && activeBudgetCent.value > 0) || sameStoreOnly.value,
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

    function applyActiveConstraintsNow() {
      if (thinking.value || openingConversation.value || proposalBusy.value) return;
      const typed = String(input.value || '').trim();
      if (typed) {
        ask(typed);
        return;
      }
      if (!hasActiveConstraints.value) return;
      const trigger = activeBudgetCent.value ? 'budget' : 'sameStore';
      const queryText = buildConstraintActionQuery({
        trigger,
        budgetCent: activeBudgetCent.value,
        sameStoreOnly: sameStoreOnly.value,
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
    }

    function toggleSidebar() {
      sidebarCollapsed.value = !sidebarCollapsed.value;
    }

    function openBagDrawer() {
      bagDrawerOpen.value = true;
    }

    function closeBagDrawer() {
      bagDrawerOpen.value = false;
    }

    return {
      store,
      go,
      preview,
      openLogin,
      bagRefreshKey,
      bagDrawerOpen,
      sidebarCollapsed,
      toggleSidebar,
      openBagDrawer,
      closeBagDrawer,
      imageSearchOpen,
      STRUCTURED_BUDGET_OPTIONS,
      activeBudgetCent,
      sameStoreOnly,
      effectiveBudgetCent,
      multiStore,
      prompts,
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
      ask,
      toggle,
      openDetail,
      openOrderDetail,
      swapProposalItem,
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
      streamingText,
      displayedStreamingText,
      previewItems,
      previewCitations,
      reconnecting,
      cancelRequested,
      lastFailedQuestion,
      retryBtnRef,
      retryFailedTurn,
      cancelTurn,
      loadHistory,
      openConversation,
      newConversation,
      toggleBudgetConstraint,
      toggleSameStoreConstraint,
      hasActiveConstraints,
      hasConversationContext,
      applyActiveConstraintsNow,
      openImageSearchTrigger,
      openBagLogin,
      onImageSearchKeyword,
      openImageMatchProduct,
      onImageSearchCartAdded,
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
      }"
    >
      <!-- 左侧可折叠极简会话栏（移动端自适应为紧凑单行顶栏 + 横滑快捷芯片） -->
      <aside class="guide-sidebar" aria-label="AI 导购快捷场景与历史">
        <div class="guide-sidebar-inner">
          <GuideHistory
            v-if="!preview"
            :open="historyOpen"
            :conversations="conversations"
            :thinking="thinking"
            :opening-conversation="openingConversation"
            :confirming-proposal="proposalBusy"
            :has-more="historyHasMore"
            :loading="loadingHistory"
            :format-time="formatHistoryTime"
            @new="newConversation"
            @toggle="
              historyOpen = !historyOpen;
              historyOpen && loadHistory();
            "
            @open="openConversation"
            @more="loadHistory(false)"
          />
          <div class="guide-left-section-title">
            <Icon name="sparkles" :size="13" />
            <span>常用导购</span>
          </div>
          <div class="guide-scene-list quick-prompts">
            <button
              v-for="p in prompts"
              :key="p.label"
              type="button"
              class="guide-scene-item"
              :disabled="thinking || openingConversation || proposalBusy"
              @click="ask(p.query)"
            >
              <Icon :name="p.icon" :size="15" />
              <span>{{ p.label }}</span>
            </button>
          </div>
        </div>
      </aside>

      <!-- 主阅读画布：ChatGPT 网页版纯白居中文档流 + 原地无缝内联生成式 UI -->
      <section class="ai-workspace-main guide-canvas" aria-label="AI 智能导购对话">
        <header class="guide-topbar">
          <div class="guide-topbar-left">
            <button
              type="button"
              class="guide-sidebar-toggle"
              :aria-expanded="!sidebarCollapsed"
              :aria-label="sidebarCollapsed ? '展开侧栏' : '收起侧栏'"
              :title="sidebarCollapsed ? '展开侧栏' : '收起侧栏'"
              @click="toggleSidebar"
            >
              <Icon name="menu" :size="16" />
            </button>
            <div class="guide-topbar-brand">
              <span class="guide-topbar-dot" aria-hidden="true"></span>
              <h1>AI 智能导购</h1>
              <span class="guide-topbar-tag">实时核验</span>
            </div>
          </div>
          <button
            type="button"
            class="guide-bag-trigger"
            :aria-expanded="bagDrawerOpen"
            aria-label="打开自提袋"
            @click="openBagDrawer"
          >
            <Icon name="bag" :size="15" />
            <span>自提袋</span>
            <em v-if="store.cartCount > 0" class="guide-bag-count">{{ store.cartCount }}</em>
          </button>
        </header>

        <div class="guide-canvas-inner">
          <GuideConversation
            :messages="messages"
            :thinking="thinking"
            :reconnecting="reconnecting"
            :cancel-requested="cancelRequested"
            :stream-progress="streamProgress"
            :stream-stage="streamStage"
            :stage-label="stageLabel"
            :streaming-text="displayedStreamingText"
            :error="error"
            :preview="preview"
            :preview-items="previewItems"
            :display-items="displayItems"
            :selected-ids="effectiveSelectedIds"
            :total="total"
            :show-proposal="showProposal"
            :is-preview-stage="isPreviewStage"
            :proposal-status="proposal?.status"
            :proposal-feedback="proposalFeedback"
            :confirming-proposal="confirmingProposal"
            :rejecting-proposal="rejectingProposal"
            :multi-store="multiStore"
            :budget-max-cent="effectiveBudgetCent"
            :proposal-expires-at="proposal?.expiresAt"
            @prompt="ask"
            @open-orders="go('/orders')"
            @open-order="openOrderDetail"
            @toggle="toggle"
            @detail="openDetail"
            @swap-item="swapProposalItem"
            @reject="reject"
            @confirm="confirm"
            @cart="go('/cart')"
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

          <div class="guide-composer-dock">
            <div class="guide-constraint-bar" aria-label="发问筛选条件">
              <span class="guide-constraint-label">筛选</span>
              <button
                v-for="opt in STRUCTURED_BUDGET_OPTIONS"
                :key="opt.cent"
                type="button"
                class="guide-constraint-chip"
                :class="{ 'is-active': activeBudgetCent === opt.cent }"
                :aria-pressed="activeBudgetCent === opt.cent"
                :disabled="thinking || openingConversation"
                @click="toggleBudgetConstraint(opt.cent)"
              >
                <span>{{ opt.label }}</span>
                <span v-if="activeBudgetCent === opt.cent" class="chip-clear-x" aria-hidden="true"
                  >×</span
                >
              </button>
              <button
                type="button"
                class="guide-constraint-chip"
                :class="{ 'is-active': sameStoreOnly }"
                :aria-pressed="sameStoreOnly"
                :disabled="thinking || openingConversation"
                @click="toggleSameStoreConstraint"
              >
                <Icon name="store" :size="12" />
                <span>同店自提</span>
                <span v-if="sameStoreOnly" class="chip-clear-x" aria-hidden="true">×</span>
              </button>
              <button
                v-if="hasActiveConstraints"
                type="button"
                class="guide-constraint-apply-btn"
                :disabled="thinking || openingConversation || proposalBusy"
                @click="applyActiveConstraintsNow"
              >
                {{ hasConversationContext ? '按所选条件重算 →' : '按条件立即推荐 →' }}
              </button>
              <button
                v-if="!preview"
                type="button"
                class="guide-constraint-chip is-camera"
                :disabled="thinking"
                @click="openImageSearchTrigger"
              >
                <Icon name="camera" :size="13" />
                <span>拍照搭单</span>
              </button>
            </div>

            <GuideComposer
              v-model="input"
              :prompts="[]"
              :thinking="thinking"
              :opening-conversation="openingConversation"
              :proposal-busy="proposalBusy"
              :cancel-requested="cancelRequested"
              :can-cancel="!!store.conversationId"
              @submit="ask"
              @cancel="cancelTurn"
            />
          </div>
        </div>
      </section>

      <!-- 右侧滑出式实时自提袋抽屉（平时零占宽，AI 确认加购后角标即时同步） -->
      <div
        v-show="bagDrawerOpen"
        class="guide-bag-drawer-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="自提购物车"
        @click.self="closeBagDrawer"
      >
        <aside class="guide-bag-drawer">
          <div class="guide-bag-drawer-head">
            <strong>我的自提袋</strong>
            <button
              type="button"
              class="guide-bag-drawer-close"
              aria-label="关闭自提袋"
              @click="closeBagDrawer"
            >
              ×
            </button>
          </div>
          <div class="guide-bag-drawer-body">
            <HomePickupBag
              variant="docked"
              :refresh-key="bagRefreshKey"
              :preview="preview"
              @open-login="openBagLogin"
            />
          </div>
        </aside>
      </div>
    </div>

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
