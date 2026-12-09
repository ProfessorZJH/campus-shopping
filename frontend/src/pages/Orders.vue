<script>
import OrderDetailCard, {
  formatOrderCountdown,
  resolveOrderSnapshotImage,
  shortOrderId,
} from '../components/OrderDetailCard.vue';
import OrderTimelineDrawer from '../components/OrderTimelineDrawer.vue';
import ProductImage from '../components/ProductImage.vue';
import QrCodeSvg from '../components/QrCodeSvg.vue';
import UiPagination from '../components/UiPagination.vue';
import { requestScope } from '../services/request-scope.js';
import ConsumerShell from '../components/ConsumerShell.vue';
import StatusPanel from '../components/StatusPanel.vue';
import { api, query } from '../services/api.js';
import {
  getPickupSnapshot,
  listPickupSnapshots,
  syncOrdersPickupCache,
  upsertPickupSnapshot,
} from '../services/offline-pickup-cache';
import { realtimeHub } from '../services/realtime-hub';
import { store, go, money, preview, notify } from '../services/store.js';
import { executeOrderReorder } from '../services/reorder';
import { DEMO_ORDERS } from '../services/pages-demo.js';
import { pathId, safeDecodeId } from '../services/page-utils.js';
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';

const ORDER_TABS = [
  ['ALL', '全部'],
  ['PENDING_PAYMENT', '待付款'],
  ['PAID', '待取货'],
  ['COMPLETED', '已完成'],
  ['REFUNDED', '退款/售后'],
];

export default {
  name: 'Orders',
  components: {
    ConsumerShell,
    StatusPanel,
    UiPagination,
    OrderTimelineDrawer,
    OrderDetailCard,
    ProductImage,
    QrCodeSvg,
  },
  setup() {
    const scope = requestScope();
    const orders = ref([]),
      detail = ref(null),
      token = ref(null),
      error = ref(''),
      busy = ref(false),
      loading = ref(true),
      tab = ref('ALL'),
      page = ref(1),
      pageInfo = ref({ total: 0, hasNext: false }),
      nowMs = ref(Date.now()),
      formResetSeq = ref(0),
      offlineSnapshots = ref([]),
      offlineTokenFallback = ref(null),
      searchQuery = ref(''),
      qrModalOpen = ref(false),
      heroToken = ref(null),
      heroTokenBusy = ref(false);
    let tickTimer = null,
      loadEpoch = 0,
      mutationEpoch = 0;

    const id = computed(() => {
      const base = store.route.split('?')[0];
      return base.startsWith('/orders/') ? safeDecodeId(base.slice('/orders/'.length)) : null;
    });
    const merchantName = (mid, record) =>
      record?.merchantName || store.merchants.find((m) => m.merchantId === mid)?.name || '校内门店';
    const filtered = computed(() => {
      const q = String(searchQuery.value || '')
        .trim()
        .toLowerCase();
      return orders.value.filter((o) => {
        if (tab.value !== 'ALL' && o.status !== tab.value) return false;
        if (!q) return true;
        const storeTitle = merchantName(o.merchantId, o).toLowerCase();
        const oid = String(o.orderId || '').toLowerCase();
        const titles = (o.items || []).map((i) => String(i.title || '').toLowerCase()).join(' ');
        return storeTitle.includes(q) || oid.includes(q) || titles.includes(q);
      });
    });
    const pendingPickupCount = computed(
      () => orders.value.filter((o) => o.status === 'PAID').length,
    );
    const heroPickupOrder = computed(() => {
      if (id.value || (tab.value !== 'ALL' && tab.value !== 'PAID')) return null;
      return (
        orders.value.find((o) => o.status === 'PAID' && o.pickup?.status === 'READY') ||
        orders.value.find((o) => o.status === 'PAID') ||
        null
      );
    });
    const heroPickupCode = computed(() => {
      const target = heroPickupOrder.value;
      if (!target) return '';
      if (heroToken.value?.orderId === target.orderId && heroToken.value?.pickupCode) {
        return heroToken.value.pickupCode;
      }
      if (target.pickup?.pickupCode) return target.pickup.pickupCode;
      const actor = store.user?.userId || '';
      if (actor) {
        const cached = getPickupSnapshot(actor, target.orderId);
        if (cached?.pickupCode) return cached.pickupCode;
      }
      return '';
    });
    const deadlineCountdown = computed(() =>
      detail.value?.status === 'PENDING_PAYMENT'
        ? formatOrderCountdown(detail.value.deadline, nowMs.value)
        : '',
    );
    const tokenCountdown = computed(() =>
      token.value?.expiresAt ? formatOrderCountdown(token.value.expiresAt, nowMs.value) : '',
    );

    function clearIdentityState() {
      ++loadEpoch;
      ++mutationEpoch;
      ++formResetSeq.value;
      busy.value = false;
      orders.value = [];
      detail.value = null;
      token.value = null;
      error.value = '';
      offlineSnapshots.value = [];
      offlineTokenFallback.value = null;
      heroToken.value = null;
      qrModalOpen.value = false;
      searchQuery.value = '';
    }

    async function load() {
      const request = scope.begin(),
        stamp = ++loadEpoch,
        actor = store.user?.userId || '',
        target = id.value;
      const isValid = () =>
        request.current() && stamp === loadEpoch && (store.user?.userId || '') === actor;
      loading.value = true;
      error.value = '';
      token.value = null;
      offlineSnapshots.value = [];
      offlineTokenFallback.value = null;
      if (preview) {
        orders.value = DEMO_ORDERS.map((x) => ({ ...x }));
        pageInfo.value = { total: orders.value.length, hasNext: false };
        detail.value = target ? orders.value.find((o) => o.orderId === target) || null : null;
        loading.value = false;
        return true;
      }
      try {
        if (store.route.startsWith('/orders/') && !target) throw Error('无效订单地址');
        if (target) {
          const result = await api('/orders/' + pathId(target), { signal: request.signal });
          if (!isValid() || id.value !== target) return false;
          detail.value = result;
          if (actor && result) {
            syncOrdersPickupCache(actor, [result], {
              resolveStoreName: (o) => merchantName(o.merchantId, o),
            });
          }
        } else {
          detail.value = null;
          const result = await api(
            '/orders/page' +
              query({ page: page.value, size: 10, state: tab.value === 'ALL' ? '' : tab.value }),
            { signal: request.signal },
          );
          if (!isValid() || id.value !== null) return false;
          orders.value = result.items || [];
          pageInfo.value = result;
          if (actor && orders.value.length) {
            syncOrdersPickupCache(actor, orders.value, {
              resolveStoreName: (o) => merchantName(o.merchantId, o),
            });
          }
        }
        return true;
      } catch (e) {
        if (isValid()) {
          error.value = e.message;
          if (!preview && actor && ['NETWORK', 'TIMEOUT'].includes(e?.code)) {
            if (target) {
              const cached = getPickupSnapshot(actor, target);
              if (cached) offlineSnapshots.value = [cached];
            } else if (tab.value === 'ALL' || tab.value === 'PAID') {
              offlineSnapshots.value = listPickupSnapshots(actor).filter(
                (item) => item.status === 'READY' || item.pickupCode,
              );
            }
          }
        }
        return false;
      } finally {
        if (isValid()) loading.value = false;
      }
    }

    let realtimeSub = null;

    onMounted(() => {
      load();
      realtimeSub = realtimeHub.subscribe({
        userId: () => store.user?.userId,
        canConnect: () => !preview && Boolean(store.user?.userId),
        matchesRefresh: (frame) => {
          const isResync = frame.event === 'resync.required';
          const payloadOrderId =
            frame.payload && typeof frame.payload === 'object'
              ? frame.payload.entityId || frame.payload.orderId || ''
              : '';
          if (!isResync && id.value && payloadOrderId && payloadOrderId !== id.value) return false;
          return (
            isResync ||
            frame.event.startsWith('ORDER_') ||
            frame.event.startsWith('PICKUP_') ||
            frame.event.startsWith('AFTERSALE_') ||
            frame.event.startsWith('REFUND_')
          );
        },
        debounceMs: 350,
        resyncJitterMaxMs: 400,
        resyncOnVisible: true,
        onRefresh: () => {
          if (!busy.value && !loading.value) load();
        },
      });
      tickTimer = setInterval(() => (nowMs.value = Date.now()), 1000);
    });
    onUnmounted(() => {
      ++loadEpoch;
      ++mutationEpoch;
      clearInterval(tickTimer);
      realtimeSub?.unsubscribe();
      realtimeSub = null;
    });
    watch([page, tab], () => {
      if (!id.value) load();
    });
    watch(
      () => store.identityVersion,
      () => {
        clearIdentityState();
        realtimeSub?.refreshContext({ resetIdentity: true });
        load();
      },
    );

    async function action(endpoint, method = 'POST', body, resetDraft = false) {
      if (preview || busy.value || loading.value || !!error.value || !detail.value)
        return { ok: false };
      const current = scope.capture(),
        mutStamp = ++mutationEpoch,
        actor = store.user?.userId || '',
        orderId = detail.value.orderId;
      const stillCurrent = () =>
        current() &&
        mutStamp === mutationEpoch &&
        (store.user?.userId || '') === actor &&
        detail.value?.orderId === orderId;
      busy.value = true;
      try {
        const result = await api('/orders/' + pathId(orderId) + endpoint, { method, body });
        if (!stillCurrent()) return { ok: false };
        if (endpoint === '/pickup-token') {
          token.value = result;
          offlineTokenFallback.value = null;
          if (actor && detail.value) {
            upsertPickupSnapshot(actor, {
              orderId: detail.value.orderId,
              pickupStoreName:
                detail.value.pickupStoreName || merchantName(detail.value.merchantId, detail.value),
              pickupLocation: detail.value.pickupLocation || '',
              pickupCode: result?.pickupCode || detail.value.pickup?.pickupCode || '',
              status: detail.value.pickup?.status || 'READY',
              expiresAt: result?.expiresAt || detail.value.pickup?.expiresAt || null,
            });
          }
          return { ok: true, refreshed: true };
        }
        if (resetDraft) ++formResetSeq.value;
        notify('操作成功');
        const refreshed = await load();
        if (
          !current() ||
          mutStamp !== mutationEpoch ||
          (store.user?.userId || '') !== actor ||
          id.value !== orderId
        ) {
          return { ok: true, refreshed: false };
        }
        if (!refreshed) notify('操作成功，但页面刷新失败，请稍后手动刷新');
        return { ok: true, refreshed };
      } catch (e) {
        if (stillCurrent()) {
          if (endpoint === '/pickup-token' && actor && ['NETWORK', 'TIMEOUT'].includes(e?.code)) {
            const cached = getPickupSnapshot(actor, orderId);
            if (cached) offlineTokenFallback.value = cached;
          }
          notify(e.message);
        }
        return { ok: false };
      } finally {
        if (mutStamp === mutationEpoch) busy.value = false;
      }
    }

    const payOrder = (channel) => action('/pay' + query({ channel }));
    const submitRefund = (reason) => action('/refunds', 'POST', { reason }, true);
    const submitReview = (payload) => action('/reviews', 'POST', payload, true);

    async function reorderOrder(targetOrder) {
      if (preview || busy.value || loading.value || !targetOrder?.items?.length) return;
      const current = scope.capture();
      const mutStamp = ++mutationEpoch;
      busy.value = true;
      try {
        const outcome = await executeOrderReorder(targetOrder.items);
        if (!current() || mutStamp !== mutationEpoch) return;
        notify(outcome.summaryMessage);
        if (outcome.added.length > 0) {
          go('/cart');
        }
      } catch (e) {
        if (current() && mutStamp === mutationEpoch) {
          notify(e?.message || '复购失败，请稍后重试');
        }
      } finally {
        if (mutStamp === mutationEpoch) busy.value = false;
      }
    }

    async function openHeroQrModal() {
      const target = heroPickupOrder.value;
      if (!target) return;
      if (!heroPickupCode.value && !preview && !heroTokenBusy.value) {
        const current = scope.capture();
        const actor = store.user?.userId || '';
        heroTokenBusy.value = true;
        try {
          const res = await api('/orders/' + pathId(target.orderId) + '/pickup-token', {
            method: 'POST',
          });
          if (current() && res?.pickupCode) {
            heroToken.value = { orderId: target.orderId, ...res };
            if (actor) {
              upsertPickupSnapshot(actor, {
                orderId: target.orderId,
                pickupStoreName: target.pickupStoreName || merchantName(target.merchantId, target),
                pickupLocation: target.pickupLocation || '',
                pickupCode: res.pickupCode,
                status: target.pickup?.status || 'READY',
                expiresAt: res.expiresAt || target.pickup?.expiresAt || null,
              });
            }
          }
        } catch (e) {
          if (current()) notify(e?.message || '暂未生成取件码，请进入订单详情查看');
        } finally {
          if (current()) heroTokenBusy.value = false;
        }
      }
      if (heroPickupCode.value || preview) {
        qrModalOpen.value = true;
      } else {
        go('/orders/' + pathId(target.orderId));
      }
    }

    return {
      ORDER_TABS,
      loading,
      pathId,
      money,
      shortOrderId,
      resolveOrderSnapshotImage,
      detail,
      filtered,
      searchQuery,
      pendingPickupCount,
      heroPickupOrder,
      heroPickupCode,
      heroTokenBusy,
      qrModalOpen,
      token,
      error,
      busy,
      tab,
      page,
      pageInfo,
      deadlineCountdown,
      tokenCountdown,
      formResetSeq,
      offlineSnapshots,
      offlineTokenFallback,
      id,
      preview,
      go,
      merchantName,
      action,
      payOrder,
      submitRefund,
      submitReview,
      reorderOrder,
      openHeroQrModal,
      load,
    };
  },
};
</script>

<template>
  <ConsumerShell active="orders">
    <div class="mobile-page-top">
      <button aria-label="返回" @click="go(id ? '/orders' : '/')"><Icon name="arrowLeft" /></button>
      <b>{{ id ? '订单详情' : '我的订单' }}</b>
      <button :disabled="busy || loading" aria-label="刷新" @click="load">
        <Icon name="refresh" />
      </button>
    </div>
    <div class="mall-orders-head desktop-only-head">
      <div class="mall-orders-title-left">
        <button v-if="id" type="button" class="back-pill-btn" @click="go('/orders')">
          <Icon name="arrowLeft" :size="15" /> 返回列表
        </button>
        <h1>{{ id ? '订单详情' : '我的订单' }}</h1>
      </div>
      <div class="orders-head-tools">
        <div v-if="!id" class="orders-search-box">
          <Icon name="search" :size="15" class="orders-search-icon" />
          <input
            v-model="searchQuery"
            type="search"
            placeholder="搜索商品、门店或订单号…"
            aria-label="搜索订单"
          />
        </div>
        <button
          type="button"
          class="outline-button small"
          :disabled="busy || loading"
          @click="load"
        >
          <Icon name="refresh" :size="14" />刷新
        </button>
      </div>
    </div>
    <StatusPanel v-if="loading" state="loading" message="正在加载订单…" />
    <template v-else-if="error">
      <StatusPanel
        state="error"
        :message="error"
        action-label="重新加载"
        :busy="loading"
        @retry="load"
      />
      <OrderTimelineDrawer mode="offline-list" :offline-snapshots="offlineSnapshots" />
    </template>
    <template v-else-if="!id">
      <div class="order-tabs tmall-order-tabs orders-pill-tabs">
        <button
          v-for="t in ORDER_TABS"
          :key="t[0]"
          :class="{ active: tab === t[0] }"
          @click="
            page = 1;
            tab = t[0];
          "
        >
          <span>{{ t[1] }}</span>
          <em v-if="t[0] === 'PAID' && pendingPickupCount > 0" class="order-tab-badge">{{
            pendingPickupCount
          }}</em>
        </button>
      </div>

      <!-- 置顶「进行中自提」核销大卡片（对齐图 3 校园自提核心仪式感，仅基于真实 PAID 订单展示） -->
      <section v-if="heroPickupOrder" class="orders-pickup-hero" aria-label="进行中自提">
        <div class="orders-pickup-hero-bar">
          <span class="orders-pickup-live-pill">
            <i class="orders-pickup-live-dot" aria-hidden="true"></i>
            进行中自提
          </span>
          <span class="orders-pickup-live-sub">
            {{
              heroPickupOrder.pickup?.status === 'READY'
                ? '备货完成 · 可凭码到店取件'
                : '已支付锁库 · 门店备货中'
            }}
          </span>
        </div>
        <div class="orders-pickup-hero-body">
          <div class="orders-pickup-code-col">
            <small>{{ heroPickupCode ? '取件码' : '自提单号' }}</small>
            <strong class="orders-pickup-code-big">{{
              heroPickupCode || '#' + shortOrderId(heroPickupOrder.orderId)
            }}</strong>
            <span>凭码到店核销取货</span>
          </div>
          <div class="orders-pickup-qr-col" v-if="heroPickupCode">
            <QrCodeSvg :value="heroPickupCode" :size="86" />
            <small>取件码：{{ heroPickupCode }}</small>
          </div>
          <div class="orders-pickup-meta-col">
            <div class="orders-pickup-store-line">
              <Icon name="pin" :size="14" />
              <strong>{{ merchantName(heroPickupOrder.merchantId, heroPickupOrder) }}</strong>
            </div>
            <div class="orders-pickup-item-row">
              <div class="orders-pickup-thumb">
                <ProductImage
                  :src="resolveOrderSnapshotImage(heroPickupOrder.items?.[0])"
                  :alt="heroPickupOrder.items?.[0]?.title || '商品'"
                />
              </div>
              <div class="orders-pickup-item-copy">
                <strong>
                  {{ heroPickupOrder.items?.[0]?.title || '校园自提订单' }}
                  <template v-if="(heroPickupOrder.items?.length || 0) > 1">
                    等{{ heroPickupOrder.items.length }}件
                  </template>
                </strong>
                <b>{{ money(heroPickupOrder.totalCent) }}</b>
              </div>
            </div>
          </div>
          <div class="orders-pickup-actions-col">
            <button
              type="button"
              class="orders-pickup-qr-btn"
              :disabled="heroTokenBusy"
              @click="openHeroQrModal"
            >
              <Icon name="sparkles" :size="14" />
              {{ heroTokenBusy ? '获取中…' : heroPickupCode ? '放大取件码' : '查看取件码' }}
            </button>
            <button
              type="button"
              class="orders-pickup-detail-btn"
              @click="go('/orders/' + pathId(heroPickupOrder.orderId))"
            >
              订单详情
            </button>
          </div>
        </div>
      </section>

      <StatusPanel
        v-if="!filtered.length"
        state="empty"
        :message="
          searchQuery.trim()
            ? '未找到匹配的订单'
            : tab === 'ALL'
              ? '暂无订单'
              : '暂无符合状态的订单'
        "
      />
      <div v-else class="orders-grid orders-horizontal-list">
        <OrderDetailCard
          v-for="o in filtered"
          :key="o.orderId"
          mode="summary"
          :order="o"
          :merchant-title="merchantName(o.merchantId, o)"
          :busy="busy"
          :preview="preview"
          @open="(oid) => go('/orders/' + pathId(oid))"
          @reorder="reorderOrder"
        />
      </div>
      <UiPagination
        v-if="!preview && pageInfo.total > 0"
        :page="page"
        :has-next="pageInfo.hasNext"
        :busy="loading"
        @previous="page--"
        @next="page++"
        >共 {{ pageInfo.total }} 单</UiPagination
      >

      <div
        v-if="qrModalOpen && heroPickupOrder"
        class="ui-overlay"
        @click.self="qrModalOpen = false"
      >
        <div class="orders-qr-modal" role="dialog" aria-modal="true" aria-label="放大取件码">
          <button
            type="button"
            class="sheet-close"
            aria-label="关闭取件码"
            @click="qrModalOpen = false"
          >
            <Icon name="x" :size="18" />
          </button>
          <h3>{{ merchantName(heroPickupOrder.merchantId, heroPickupOrder) }}</h3>
          <p class="orders-qr-modal-sub">请向店员出示下方二维码或取件码完成核销</p>
          <div class="orders-qr-modal-box">
            <QrCodeSvg :value="heroPickupCode || heroPickupOrder.orderId" :size="196" />
          </div>
          <strong class="orders-qr-modal-code">{{
            heroPickupCode || '#' + shortOrderId(heroPickupOrder.orderId)
          }}</strong>
        </div>
      </div>
    </template>
    <OrderDetailCard
      v-else-if="detail"
      mode="detail"
      :detail="detail"
      :token="token"
      :token-countdown="tokenCountdown"
      :deadline-countdown="deadlineCountdown"
      :offline-token-fallback="offlineTokenFallback"
      :reset-seq="formResetSeq"
      :busy="busy"
      :loading="loading"
      :has-error="!!error"
      :preview="preview"
      @request-token="action('/pickup-token')"
      @pay="payOrder"
      @cancel="action('/cancel')"
      @appeal="action('/appeal')"
      @submit-refund="submitRefund"
      @submit-review="submitReview"
      @reorder="reorderOrder"
    />
    <StatusPanel v-else state="empty" message="未找到订单" />
  </ConsumerShell>
</template>
