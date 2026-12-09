<script>
import GuideComposer from '../components/GuideComposer.vue';
import GuideConversation from '../components/GuideConversation.vue';
import GuideHistory from '../components/GuideHistory.vue';
import GuidePreviewStrip from '../components/GuidePreviewStrip.vue';
import GuideRecommendations from '../components/GuideRecommendations.vue';
import HomeImageSearchModal from '../components/HomeImageSearchModal.vue';
import HomePickupBag from '../components/HomePickupBag.vue';
import ConsumerShell from '../components/ConsumerShell.vue';
import { api } from '../services/api.js';
import { citationsOf } from '../services/ai-citations';
import { DEMO_CHAT, DEMO_PRODUCTS } from '../services/demo.js';
import { createAiStreamClient, guideStageLabel } from '../services/ai-stream-client';
import { store, go, money, skuOf, preview, previewGuard, notify } from '../services/store.js';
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
    query: '预算30元以内，帮我配一套今晚熬夜复习的提神夜宵，要校内现货',
  },
  {
    label: '课间低糖提神',
    icon: 'clock',
    query: '预算20元推荐无糖饮料或咖啡，顺便问自提几点关门？',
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

const BUDGET_CHIPS = ['预算20元以内', '预算30元以内', '预算50元以内', '仅看校内实时现货'];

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
    GuideRecommendations,
    HomeImageSearchModal,
    HomePickupBag,
  },
  setup() {
    let openLogin = () => go('/account');
    try {
      openLogin = inject('openConsumerLogin', () => go('/account'));
    } catch {
      openLogin = () => go('/account');
    }
    const bagRefreshKey = ref(0);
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
    const previewItems = ref([]);
    const previewCitations = ref([]);
    const reconnecting = ref(false);
    const cancelRequested = ref(false);
    const lastFailedQuestion = ref('');
    const retryBtnRef = ref(null);
    let conversationEpoch = 0,
      historyEpoch = 0,
      activeStreamController = null;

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
            quantity: 1,
            merchantId: p.merchantId,
            detailAvailable: true,
          }))
        : (proposal.value?.items || []).map((i) => ({ ...i })),
    );
    const total = computed(() =>
      items.value
        .filter((i) => selectedIds.value.includes(i.skuId))
        .reduce((n, i) => n + Number(i.priceCent) * Number(i.quantity || 1), 0),
    );
    const showProposal = computed(() => preview || !!proposal.value?.items?.length);

    function resetStreamTransient() {
      streamProgress.value = 0;
      streamStage.value = '';
      streamingText.value = '';
      previewItems.value = [];
      previewCitations.value = [];
      reconnecting.value = false;
      cancelRequested.value = false;
    }

    function stopActiveStream() {
      const controller = activeStreamController;
      activeStreamController = null;
      try {
        controller?.abort();
      } catch {}
    }

    function onDocKeydown(event) {
      if (event.key === 'Escape' && historyOpen.value) {
        historyOpen.value = false;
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
      if (!preview) loadHistory();
      if (preview) {
        messages.value = DEMO_CHAT.map((m) => ({ ...m, time: '20:14' }));
        selectedIds.value = examples.value.map((p) => skuOf(p).skuId);
      }
      // 接收首页 AI 场景条或快捷提问传入的预算/场景草稿，登录后自动直达流式导购。
      consumeIncomingPrompt();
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

    function applyChatAnswer(answer, stamp) {
      if (stamp !== conversationEpoch || !answer) return;
      store.conversationId = answer.conversationId || store.conversationId;
      mode.value = answer.mode || '';
      messages.value.push({
        role: 'assistant',
        content: answer.answer || '暂时没有找到合适答案',
        warning: answer.warning,
        citations: citationsOf(answer),
        time: formatTime(),
      });
      proposal.value = answer.proposal || null;
      selectedIds.value = (proposal.value?.items || []).map((i) => i.skuId);
      proposalFeedback.value = '';
    }

    function applyConversationSnapshot(snapshot, id, stamp) {
      if (stamp !== conversationEpoch || !snapshot) return false;
      store.conversationId = id;
      messages.value = snapshot.messages.map((m) => ({
        role: m.role,
        content: m.content,
        citations: citationsOf(m),
        citationStatus: m.citationStatus || 'MISSING',
        time: '历史消息',
      }));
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
      const text = String(question || '').trim();
      if (!text || thinking.value || openingConversation.value || proposalBusy.value) return;
      if (text.length > 500) {
        notify('问题不能超过500字');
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
      proposalFeedback.value = '';
      messages.value.push({ role: 'user', content: text, time: formatTime() });
      if (preview) {
        messages.value.push({
          role: 'assistant',
          content: '为你挑了几款商品，看看有没有喜欢的。',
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
          },
          onReset: (resetEvent) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            streamingText.value = resetEvent?.streamedText ?? '';
            if (resetEvent?.clearPreview !== false) {
              previewItems.value = [];
              previewCitations.value = [];
            }
          },
          onCompleted: (answer) => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            completed = true;
            resetStreamTransient();
            applyChatAnswer(answer, stamp);
          },
          onCancelled: () => {
            if (!isTurnCurrent(stamp, identity, actor)) return;
            cancelled = true;
            cancelRequested.value = true;
            streamingText.value = '';
            previewItems.value = [];
            previewCitations.value = [];
          },
        });
        completed = result.completed;
        cancelled = result.cancelled;
        if (cancelled && !completed && isTurnCurrent(stamp, identity, actor)) {
          messages.value.pop();
          input.value = text;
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
          lastFailedQuestion.value = text;
          messages.value.pop();
          input.value = text;
          restoreRetryFocus = true;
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
        if (item?.productId) go('/product/' + encodeURIComponent(item.productId));
        return;
      }
      if (!item?.detailAvailable || !item?.productId) {
        notify('该商品详情暂不可用，请重新咨询');
        return;
      }
      go('/product/' + encodeURIComponent(item.productId));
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

    function appendConstraint(chip) {
      const current = String(input.value || '').trim();
      if (current.includes(chip)) return;
      input.value = current ? `${current}，${chip}` : `${chip}，帮我推荐校内现货搭配`;
    }

    function openImageMatchProduct(product) {
      imageSearchOpen.value = false;
      if (product?.productId) {
        go('/product/' + encodeURIComponent(product.productId));
      }
    }

    return {
      store,
      go,
      preview,
      openLogin,
      bagRefreshKey,
      imageSearchOpen,
      BUDGET_CHIPS,
      prompts,
      messages,
      input,
      thinking,
      items,
      selectedIds,
      total,
      showProposal,
      proposal,
      error,
      mode,
      ask,
      toggle,
      openDetail,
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
      appendConstraint,
      openImageMatchProduct,
    };
  },
};
</script>

<template>
  <ConsumerShell active="ai">
    <div class="guide-shell guide-workbench-3col" :class="{ 'has-proposal': showProposal }">
      <!-- 左栏：新建对话 + 快捷校园场景 + 历史对话（对齐图 2 左侧边栏） -->
      <aside class="guide-left-rail" aria-label="AI 导购快捷场景与历史">
        <div class="guide-left-card">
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
            <span>快捷场景</span>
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

      <!-- 中栏：AI 智能导购对话主舞台 + 嵌入横向推荐组合卡 + 约束快捷胶囊 -->
      <section class="ai-workspace-main guide-center-stage" aria-label="AI 智能导购对话">
        <header class="guide-center-head">
          <div class="wenwen-brand">
            <span class="wenwen-avatar" aria-hidden="true">
              <Icon name="sparkles" :size="18" />
            </span>
            <div class="wenwen-brand-copy">
              <div class="wenwen-title-row">
                <h1><span>AI</span> 智能导购对话</h1>
                <span class="wenwen-live-pill">
                  <i class="wenwen-live-dot" aria-hidden="true"></i>
                  {{ thinking ? stageLabel || '实时核验现货中' : '现货实时核验' }}
                </span>
              </div>
              <p>Agentic Commerce AI · 说出预算、门店或场景，直接核验校内实时现货</p>
            </div>
          </div>
        </header>

        <GuideConversation
          :messages="messages"
          :thinking="thinking"
          :reconnecting="reconnecting"
          :cancel-requested="cancelRequested"
          :stream-progress="streamProgress"
          :stream-stage="streamStage"
          :stage-label="stageLabel"
          :streaming-text="streamingText"
          :error="error"
          @prompt="ask"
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

        <div v-if="showProposal" class="guide-inline-proposal-wrap">
          <GuideRecommendations
            :items="items"
            :selected-ids="selectedIds"
            :total="total"
            :feedback="proposalFeedback"
            :preview="preview"
            :thinking="thinking"
            :confirming="confirmingProposal"
            :rejecting="rejectingProposal"
            :proposal-status="proposal?.status"
            @toggle="toggle"
            @detail="openDetail"
            @reject="reject"
            @confirm="confirm"
            @cart="go('/cart')"
          />
        </div>

        <div class="guide-constraint-bar" aria-label="导购快捷条件">
          <button
            v-for="chip in BUDGET_CHIPS"
            :key="chip"
            type="button"
            class="guide-constraint-chip"
            :disabled="thinking || openingConversation"
            @click="appendConstraint(chip)"
          >
            {{ chip }}
          </button>
          <button
            v-if="!preview"
            type="button"
            class="guide-constraint-chip is-camera"
            :disabled="thinking"
            @click="imageSearchOpen = true"
          >
            <Icon name="camera" :size="13" />
            <span>拍照搜同款</span>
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
      </section>

      <!-- 右栏：实时自提购物车（直连 /api/v1/cart，AI 确认加购后即时同步） -->
      <aside class="guide-right-rail" aria-label="自提购物车">
        <HomePickupBag
          variant="docked"
          :refresh-key="bagRefreshKey"
          :preview="preview"
          @open-login="openLogin"
        />
      </aside>
    </div>

    <HomeImageSearchModal
      v-if="imageSearchOpen"
      @close="imageSearchOpen = false"
      @select-product="openImageMatchProduct"
    />
  </ConsumerShell>
</template>
