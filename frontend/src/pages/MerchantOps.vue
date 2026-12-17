<script>
import AuditLogPanel from '../components/AuditLogPanel.vue';
import MerchantInsightsPanel from '../components/MerchantInsightsPanel.vue';
import MerchantInventoryTable from '../components/MerchantInventoryTable.vue';
import MerchantOrderTable from '../components/MerchantOrderTable.vue';
import MerchantPickupVerifyPanel, {
  computeOrderReminder,
} from '../components/MerchantPickupVerifyPanel.vue';
import MerchantTeamPanel from '../components/MerchantTeamPanel.vue';
import OperationsCharts from '../components/OperationsCharts.vue';
import StatusPanel from '../components/StatusPanel.vue';
import UiPagination from '../components/UiPagination.vue';
import { requestScope } from '../services/request-scope.js';
import { realtimeHub } from '../services/realtime-hub';
import BackofficeShell from '../components/BackofficeShell.vue';
import ProductImage from '../components/ProductImage.vue';
import { api, query, idempotency } from '../services/api.js';
import { formatErrorWithTrace } from '../services/api-error.js';
import { designTheme } from '../services/design-theme.js';
import {
  store,
  go,
  money,
  preview,
  notify,
  loadMerchant,
  hasPermission,
  isOwner,
} from '../services/store.js';
import {
  DEMO_MERCHANT_STATS,
  DEMO_MERCHANT_ORDERS,
  DEMO_MEMBERS,
  DEMO_STOCK_MOVES,
  DEMO_AFTERSALES,
} from '../services/pages-demo.js';
import {
  inventoryQuantityLabel,
  afterSaleStatusLabel,
  inventoryOperationLabel,
  orderStatusLabel,
  orderEventLabel,
  dateTime,
  pathId,
  positiveInt,
} from '../services/page-utils.js';
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from 'vue';
const names = {
  '/merchant': '经营概览',
  '/merchant/inventory': '库存管理',
  '/merchant/orders': '订单管理',
  '/merchant/pickup': '自提核销',
  '/merchant/aftersales': '售后处理',
  '/merchant/team': '店员管理',
  '/merchant/settings': '门店设置',
};
const routePermission = {
  '/merchant': 'order.read',
  '/merchant/inventory': 'stock.read',
  '/merchant/orders': 'order.read',
  '/merchant/pickup': 'pickup.verify',
  '/merchant/aftersales': 'aftersale.read',
  '/merchant/team': 'team.manage',
  '/merchant/settings': 'store.manage',
};

export function summarizeMerchantGmvMetrics(stats) {
  const completedAmountCent = Math.max(0, Number(stats?.completedAmountCent || 0));
  const statuses = Array.isArray(stats?.statuses) ? stats.statuses : [];
  const completedRow = statuses.find((s) => s?.status === 'COMPLETED');
  const paidRow = statuses.find((s) => s?.status === 'PAID');
  const completedOrders = Math.max(0, Number(completedRow?.orderCount || 0));
  const paidPendingOrders = Math.max(0, Number(paidRow?.orderCount || 0));
  const paidPendingAmountCent = Math.max(0, Number(paidRow?.amountCent || 0));
  const paidOrders = Math.max(
    Math.max(0, Number(stats?.paidOrders || 0)),
    completedOrders + paidPendingOrders,
  );
  const paidTotalAmountCent = completedAmountCent + paidPendingAmountCent;
  const hasPendingPaid = paidOrders > completedOrders || paidPendingAmountCent > 0;
  return {
    completedAmountCent,
    completedOrders,
    paidOrders,
    paidPendingOrders,
    paidPendingAmountCent,
    paidTotalAmountCent,
    hasPendingPaid,
  };
}

export function resolveMerchantPendingAfterSaleCount({
  route,
  preview,
  afterSales,
  overviewPendingAfterSaleTotal,
}) {
  if (preview) {
    return (afterSales || []).filter((s) => s?.status === 'REQUESTED').length;
  }
  if (route === '/merchant') {
    return Math.max(0, Number(overviewPendingAfterSaleTotal || 0));
  }
  return (afterSales || []).filter((s) => s?.status === 'REQUESTED').length;
}

export function resolveMerchantFulfillmentCounts({
  route,
  preview,
  hasOverviewCounts,
  orders,
  overviewPaidTotal,
  overviewReadyPickupTotal,
  overviewPendingPaymentTotal,
}) {
  if (!preview && route === '/merchant' && hasOverviewCounts) {
    const ready = Math.max(0, Number(overviewReadyPickupTotal || 0));
    const paid = Math.max(0, Number(overviewPaidTotal || 0));
    return {
      pendingPrepCount: Math.max(0, paid - ready),
      pendingPickupCount: ready,
      pendingPaymentCount: Math.max(0, Number(overviewPendingPaymentTotal || 0)),
    };
  }
  const list = Array.isArray(orders) ? orders : [];
  return {
    pendingPrepCount: list.filter((o) => o?.status === 'PAID' && o?.pickup?.status !== 'READY')
      .length,
    pendingPickupCount: list.filter((o) => o?.status === 'PAID' && o?.pickup?.status === 'READY')
      .length,
    pendingPaymentCount: list.filter((o) => o?.status === 'PENDING_PAYMENT').length,
  };
}

export default {
  name: 'MerchantOps',
  components: {
    BackofficeShell,
    ProductImage,
    UiPagination,
    MerchantOrderTable,
    MerchantInventoryTable,
    MerchantPickupVerifyPanel,
    MerchantTeamPanel,
    OperationsCharts,
    StatusPanel,
    AuditLogPanel,
    MerchantInsightsPanel,
  },
  setup() {
    const scope = requestScope();
    const adminTheme = computed(() => designTheme.admin || 'antd');
    const parseOpsView = (raw) => {
      const tab = new URLSearchParams(String(raw || '').split('?')[1] || '').get('tab');
      return tab === 'audit' || tab === 'insights' ? tab : 'overview';
    };
    const opsView = ref(parseOpsView(store.route));
    const route = computed(() => store.route.split('?')[0] || '/merchant');
    const title = computed(() => names[route.value] || '经营概览');
    const filter = ref('');
    const pickupState = ref(route.value === '/merchant/pickup' ? 'READY' : '');
    const q = ref('');
    const statsPeriod = ref(7);
    const stats = ref(null),
      orders = ref([]),
      afterSales = ref([]),
      members = ref([]),
      roles = ref([]),
      moves = ref([]),
      stockRows = ref([]),
      error = ref(''),
      loading = ref(false),
      busy = ref(false),
      picked = ref(null),
      decision = ref(''),
      reason = ref(''),
      historyEvents = ref([]),
      historyLoading = ref(false),
      historyError = ref(''),
      availableBelow = ref(null),
      movementQ = ref(''),
      movementPage = ref(1),
      movementPageInfo = ref({ total: 0, hasNext: false }),
      page = ref(1),
      pageInfo = ref({ total: 0, hasNext: false }),
      amount = ref(1),
      sku = ref(''),
      profile = ref({
        name: '',
        storeName: '',
        location: '',
        description: '',
        businessHours: '',
        imageUrl: '',
      }),
      replenishKey = ref(''),
      replenishFingerprint = ref(''),
      overviewPaidTotal = ref(0),
      overviewReadyPickupTotal = ref(0),
      overviewPendingPaymentTotal = ref(0),
      overviewPendingAfterSaleTotal = ref(0),
      hasOverviewCounts = ref(false);
    let historyVersion = 0;

    const merchant = computed(
      () => store.merchants.find((m) => m.merchantId === store.merchantId) || {},
    );
    const skuRows = computed(() =>
      !preview && route.value === '/merchant/inventory'
        ? stockRows.value.map((s) => ({
            product: { title: s.productTitle || s.skuId, imageUrl: s.imageUrl || '' },
            sku: { skuId: s.skuId, specKey: s.specKey || '规格' },
            stock: s,
          }))
        : store.products.flatMap((p) =>
            (p.skus || []).map((s) => ({
              product: p,
              sku: s,
              stock: store.stocks.find((x) => x.skuId === s.skuId),
            })),
          ),
    );
    const visibleOrders = computed(() =>
      !preview
        ? orders.value
        : orders.value.filter(
            (o) =>
              (!filter.value || o.status === filter.value) &&
              (!pickupState.value || o.pickup?.status === pickupState.value) &&
              (!q.value ||
                o.orderId?.toLowerCase().includes(q.value.toLowerCase()) ||
                o.items?.some((i) => i.title?.includes(q.value))),
          ),
    );
    const selectedOrder = computed(
      () => orders.value.find((o) => o.orderId === picked.value) || visibleOrders.value[0] || null,
    );
    const canOwner = computed(() => isOwner());
    const can = computed(() => (code) => hasPermission(code));
    const canAudit = computed(() => preview || canOwner.value || hasPermission('team.manage'));
    const canInsights = computed(
      () => preview || canOwner.value || hasPermission('dashboard.read'),
    );
    const noAuthorizedMerchant = computed(
      () => !preview && !loading.value && !store.merchantId && store.workspace != null,
    );
    const restricted = computed(
      () => !preview && !hasPermission(routePermission[route.value] || 'order.read'),
    );
    const canAct = computed(
      () =>
        !preview &&
        !busy.value &&
        !loading.value &&
        !error.value &&
        !!store.merchantId &&
        !restricted.value,
    );

    let loadVersion = 0;
    async function load() {
      const request = scope.begin();
      const read = (path) => api(path, { signal: request.signal });
      const stamp = ++loadVersion;
      const section = route.value;
      error.value = '';
      if (!store.merchantId) await loadMerchant();
      if (stamp !== loadVersion) return;
      const mid = store.merchantId;
      if (!mid) {
        loading.value = false;
        error.value = store.workspace != null ? '' : store.error || '尚未加入商户';
        return;
      }
      if (restricted.value) {
        loading.value = false;
        return;
      }
      if (preview) {
        loading.value = false;
        hasOverviewCounts.value = false;
        pageInfo.value = { total: DEMO_MERCHANT_ORDERS.length, hasNext: false };
        stats.value = { ...DEMO_MERCHANT_STATS };
        orders.value = DEMO_MERCHANT_ORDERS.map((o) => ({ ...o }));
        members.value = DEMO_MEMBERS;
        afterSales.value = DEMO_AFTERSALES;
        moves.value = DEMO_STOCK_MOVES;
        profile.value = {
          name: merchant.value.name || '东湖便利',
          storeName: merchant.value.storeName || '学一食堂店',
          location: merchant.value.location || '东湖校区',
        };
        return;
      }
      const base = '/merchants/' + pathId(mid);
      const actor = store.user?.userId;
      const current = () =>
        stamp === loadVersion &&
        route.value === section &&
        store.merchantId === mid &&
        store.user?.userId === actor;
      loading.value = true;
      try {
        if (section === '/merchant') {
          const [s, o, paidRes, readyRes, pendingPayRes, pendingAfterSaleRes] = await Promise.all([
            hasPermission('dashboard.read')
              ? read(base + '/statistics/operations' + query({ periodDays: statsPeriod.value }))
              : Promise.resolve(null),
            read(base + '/orders/page' + query({ page: 1, size: 5 })),
            read(base + '/orders/page' + query({ page: 1, size: 1, state: 'PAID' })).catch(
              () => null,
            ),
            read(
              base +
                '/orders/page' +
                query({ page: 1, size: 1, state: 'PAID', pickupState: 'READY' }),
            ).catch(() => null),
            read(
              base + '/orders/page' + query({ page: 1, size: 1, state: 'PENDING_PAYMENT' }),
            ).catch(() => null),
            hasPermission('aftersale.read')
              ? read(
                  base + '/aftersales/page' + query({ page: 1, size: 1, state: 'REQUESTED' }),
                ).catch(() => null)
              : Promise.resolve(null),
          ]);
          if (!current()) return;
          stats.value = s;
          orders.value = o.items || [];
          pageInfo.value = o;
          if (paidRes != null && readyRes != null) {
            overviewPaidTotal.value = Number(paidRes.total ?? 0);
            overviewReadyPickupTotal.value = Number(readyRes.total ?? 0);
            overviewPendingPaymentTotal.value = Number(pendingPayRes?.total ?? 0);
            hasOverviewCounts.value = true;
          } else {
            hasOverviewCounts.value = false;
          }
          overviewPendingAfterSaleTotal.value = Number(pendingAfterSaleRes?.total ?? 0);
        }
        if (section === '/merchant/orders' || section === '/merchant/pickup') {
          const result = await read(
            base +
              '/orders/page' +
              query({
                page: page.value,
                size: 10,
                state: filter.value,
                pickupState: pickupState.value,
                q: q.value,
              }),
          );
          if (!current()) return;
          if (result.items?.length === 0 && page.value > 1 && result.total > 0) {
            page.value = Math.max(1, Math.ceil(result.total / 10));
            return;
          }
          orders.value = result.items || [];
          pageInfo.value = result;
        }
        if (section === '/merchant/aftersales') {
          const result = await read(
            base + '/aftersales/page' + query({ page: page.value, size: 10 }),
          );
          if (!current()) return;
          afterSales.value = result.items || [];
          pageInfo.value = result;
        }
        if (section === '/merchant/inventory') {
          const [stockResult, movements] = await Promise.all([
            read(
              base +
                '/stocks/page' +
                query({
                  page: page.value,
                  size: 10,
                  q: q.value,
                  availableBelow: availableBelow.value,
                }),
            ),
            read(
              base +
                '/stock-movements/page' +
                query({ page: movementPage.value, size: 8, q: movementQ.value }),
            ),
          ]);
          if (!current()) return;
          stockRows.value = stockResult.items || [];
          if (sku.value && !stockRows.value.some((s) => s.skuId === sku.value)) sku.value = '';
          moves.value = movements.items || [];
          movementPageInfo.value = movements;
          pageInfo.value = stockResult;
        }
        if (section === '/merchant/team') {
          const [m, r] = await Promise.all([read(base + '/members'), read(base + '/rbac/roles')]);
          if (!current()) return;
          members.value = m || [];
          roles.value = r || [];
        }
        if (section === '/merchant/settings' && current()) {
          profile.value = {
            name: merchant.value.name || '',
            storeName: merchant.value.storeName || '',
            location: merchant.value.location || '',
            description: merchant.value.description || '',
            businessHours: merchant.value.businessHours || '',
            imageUrl: merchant.value.imageUrl || '',
          };
        }
      } catch (e) {
        if (current()) error.value = formatErrorWithTrace(e);
      } finally {
        if (current()) loading.value = false;
      }
    }

    let realtimeSub = null;
    const ensureRealtimeSubscription = () => {
      if (realtimeSub) return;
      realtimeSub = realtimeHub.subscribe({
        userId: () => store.user?.userId,
        merchantId: () => store.merchantId,
        canConnect: () =>
          !preview &&
          Boolean(store.user?.userId) &&
          Boolean(store.merchantId) &&
          !restricted.value &&
          ['/merchant', '/merchant/orders', '/merchant/pickup', '/merchant/aftersales'].includes(
            route.value,
          ),
        matchesRefresh: (frame) =>
          frame.event === 'resync.required' ||
          frame.event.startsWith('ORDER_') ||
          frame.event.startsWith('PICKUP_') ||
          frame.event.startsWith('AFTERSALE_') ||
          frame.event.startsWith('REFUND_'),
        debounceMs: 350,
        resyncJitterMaxMs: 400,
        resyncOnVisible: true,
        onRefresh: () => {
          if (!busy.value && !loading.value) load();
        },
      });
    };
    const resolveAllowedOpsView = (raw) => {
      const parsed = parseOpsView(raw);
      if (parsed === 'audit' && !canAudit.value) return 'overview';
      if (parsed === 'insights' && !canInsights.value) return 'overview';
      return parsed;
    };
    function selectOpsView(nextTab) {
      const normalized =
        nextTab === 'audit' && canAudit.value
          ? 'audit'
          : nextTab === 'insights' && canInsights.value
            ? 'insights'
            : 'overview';
      opsView.value = normalized;
      if (route.value !== '/merchant') return;
      const nextRoute = normalized === 'overview' ? '/merchant' : `/merchant?tab=${normalized}`;
      store.route = nextRoute;
      if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
        const baseUrl = window.location.pathname + window.location.search;
        window.history.replaceState(null, '', `${baseUrl}#${nextRoute}`);
      }
    }
    opsView.value = resolveAllowedOpsView(store.route);
    onMounted(() => {
      load();
      ensureRealtimeSubscription();
    });
    watch([() => store.route, canAudit, canInsights], ([next]) => {
      opsView.value = resolveAllowedOpsView(next);
    });
    watch(
      [() => store.identityVersion, () => store.merchantId, route, restricted],
      ([nextIdentity, nextMid], [prevIdentity, prevMid]) => {
        if (nextIdentity !== prevIdentity || (prevMid && nextMid !== prevMid)) {
          ++loadVersion;
          ++historyVersion;
          busy.value = false;
          error.value = '';
          stats.value = null;
          orders.value = [];
          afterSales.value = [];
          members.value = [];
          roles.value = [];
          moves.value = [];
          stockRows.value = [];
          picked.value = null;
          decision.value = '';
          reason.value = '';
          historyEvents.value = [];
          historyError.value = '';
          overviewPaidTotal.value = 0;
          overviewReadyPickupTotal.value = 0;
          overviewPendingPaymentTotal.value = 0;
          overviewPendingAfterSaleTotal.value = 0;
          hasOverviewCounts.value = false;
        }
        realtimeSub?.refreshContext({
          resetIdentity: nextIdentity !== prevIdentity || nextMid !== prevMid,
        });
      },
    );
    let searchDelay;
    onUnmounted(() => {
      ++loadVersion;
      clearTimeout(searchDelay);
      realtimeSub?.unsubscribe();
      realtimeSub = null;
    });
    let resettingPage = false;
    watch(
      [page, q, filter, pickupState, availableBelow, movementQ, statsPeriod],
      (next, previous) => {
        if (resettingPage) return;
        clearTimeout(searchDelay);
        ++loadVersion;
        loading.value = true;
        const changed = next.slice(1).some((v, i) => v !== previous[i + 1]);
        if (changed) {
          resettingPage = true;
          page.value = 1;
          if (next[4] !== previous[4] || next[5] !== previous[5]) movementPage.value = 1;
          resettingPage = false;
        }
        searchDelay = setTimeout(load, next[1] !== previous[1] ? 280 : 0);
      },
      { flush: 'sync' },
    );
    watch(movementPage, () => {
      if (route.value === '/merchant/inventory') load();
    });

    const midPath = () => '/merchants/' + pathId(store.merchantId);
    async function perform(url, body, method = 'POST', key) {
      if (!canAct.value) return;
      const current = scope.capture();
      busy.value = true;
      try {
        await api(url, { method, body, key });
        if (!current()) return false;
        notify('操作成功');
        await load();
        return current();
      } catch (e) {
        if (current()) notify(formatErrorWithTrace(e));
        return false;
      } finally {
        if (current()) busy.value = false;
      }
    }
    async function prepare(o, ready) {
      await perform(midPath() + '/orders/' + pathId(o.orderId) + (ready ? '/ready' : '/prepare'));
    }
    function pickSkuForReplenish(id) {
      sku.value = id;
      nextTick(() => document.getElementById('merchantops-field-2')?.focus());
    }
    async function replenish() {
      if (!hasPermission('stock.replenish')) return;
      if (!positiveInt(amount.value, 1000000)) {
        notify('补货数量须为1~1000000');
        return;
      }
      if (!sku.value) return;
      const f = store.merchantId + ':' + sku.value + ':' + Number(amount.value);
      if (replenishFingerprint.value !== f) {
        replenishFingerprint.value = f;
        replenishKey.value = idempotency();
      }
      if (
        await perform(
          midPath() + '/stocks/' + pathId(sku.value) + '/replenish',
          { quantity: Number(amount.value) },
          'POST',
          replenishKey.value,
        )
      ) {
        replenishKey.value = '';
        replenishFingerprint.value = '';
      }
    }
    async function saveProfile() {
      if (!canOwner.value || !canAct.value) return;
      const current = scope.capture();
      const v = profile.value;
      if (!v.name.trim() || !v.storeName.trim() || !v.location.trim()) {
        notify('请完善门店资料');
        return;
      }
      busy.value = true;
      try {
        const saved = await api(midPath() + '/profile', { method: 'PUT', body: { ...v } });
        if (!current()) return;
        const index = store.merchants.findIndex((m) => m.merchantId === saved.merchantId);
        if (index >= 0) store.merchants[index] = saved;
        if (store.workspace) store.workspace.merchants = store.merchants;
        profile.value = {
          name: saved.name,
          storeName: saved.storeName,
          location: saved.location,
          description: saved.description || '',
          businessHours: saved.businessHours || '',
          imageUrl: saved.imageUrl || '',
        };
        notify('门店资料已保存');
      } catch (e) {
        if (current()) notify(formatErrorWithTrace(e));
      } finally {
        if (current()) busy.value = false;
      }
    }

    /** 门店图片走 STORE 用途上传；保存资料时服务端再次核验商户归属。 */
    async function uploadStoreImage(event) {
      if (!canOwner.value || !canAct.value || busy.value) return;
      const input = event.target;
      const file = input.files?.[0];
      input.value = '';
      if (!file) return;
      if (!['image/jpeg', 'image/png'].includes(file.type) || !file.size || file.size > 2_000_000) {
        notify('请选择 2MB 以内的 JPG 或 PNG 图片');
        return;
      }
      const current = scope.capture();
      busy.value = true;
      try {
        const base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
          reader.onerror = () => reject(new Error('图片读取失败'));
          reader.readAsDataURL(file);
        });
        if (!current()) return;
        const uploaded = await api(midPath() + '/store/images', {
          method: 'POST',
          body: { filename: file.name, contentType: file.type, base64 },
        });
        if (!current()) return;
        const url = typeof uploaded?.url === 'string' ? uploaded.url.trim() : '';
        if (!url || (!url.startsWith('/') && !/^https?:\/\//i.test(url)))
          throw new Error('门店图片上传返回地址无效');
        profile.value.imageUrl = url;
        notify('门店图片已上传，保存设置后生效');
      } catch (e) {
        if (current()) notify(formatErrorWithTrace(e));
      } finally {
        if (current()) busy.value = false;
      }
    }

    /** 售后历史按 aftersale.read 授权读取，并用请求代次丢弃切换案件后的迟到响应。 */
    async function openAfterSaleDecision(orderId) {
      const version = ++historyVersion;
      const current = scope.capture();
      decision.value = orderId;
      reason.value = '';
      historyEvents.value = [];
      historyError.value = '';
      if (preview) return;
      historyLoading.value = true;
      try {
        const events = await api(midPath() + '/orders/' + pathId(orderId) + '/after-sale-history');
        if (version !== historyVersion || !current() || decision.value !== orderId) return;
        historyEvents.value = (events || []).filter(
          (e) =>
            e.type.startsWith('REFUND_') ||
            e.type.startsWith('MERCHANT_') ||
            e.type.startsWith('PLATFORM_'),
        );
      } catch (e) {
        if (version === historyVersion && current()) historyError.value = formatErrorWithTrace(e);
      } finally {
        if (version === historyVersion && current()) historyLoading.value = false;
      }
    }
    async function decisionAction(s, approved) {
      if (!s) return;
      if (!hasPermission('aftersale.review')) {
        notify('当前角色仅具备售后查看权限（aftersale.read），审批退款需要 aftersale.review 权限');
        return;
      }
      if (afterSales.value.find((row) => row.id === s.id)?.status !== 'REQUESTED') {
        notify('该售后已不处于待审核状态，请刷新列表');
        return;
      }
      const comment = reason.value.trim();
      if (!comment) {
        notify('请填写退款审核说明');
        return;
      }
      if (
        await perform(midPath() + '/orders/' + pathId(s.orderId) + '/refund-decision', {
          approved,
          reason: comment,
        })
      )
        reason.value = '';
    }

    const topOrders = computed(() => orders.value.slice(0, 5));
    const merchantName = computed(() => merchant.value.name || '校内商户');
    const gmvSummary = computed(() => summarizeMerchantGmvMetrics(stats.value));
    const fulfillmentCounts = computed(() =>
      resolveMerchantFulfillmentCounts({
        route: route.value,
        preview,
        hasOverviewCounts: hasOverviewCounts.value,
        orders: orders.value,
        overviewPaidTotal: overviewPaidTotal.value,
        overviewReadyPickupTotal: overviewReadyPickupTotal.value,
        overviewPendingPaymentTotal: overviewPendingPaymentTotal.value,
      }),
    );
    const pendingPrepCount = computed(() => fulfillmentCounts.value.pendingPrepCount);
    const pendingPickupCount = computed(() => fulfillmentCounts.value.pendingPickupCount);
    const pendingPaymentCount = computed(() => fulfillmentCounts.value.pendingPaymentCount);
    const pendingAfterSaleCount = computed(() =>
      resolveMerchantPendingAfterSaleCount({
        route: route.value,
        preview,
        afterSales: afterSales.value,
        overviewPendingAfterSaleTotal: overviewPendingAfterSaleTotal.value,
      }),
    );
    const avgOrderCent = computed(() => {
      const paidOrders = gmvSummary.value.paidOrders;
      if (paidOrders > 0) {
        return Math.round(gmvSummary.value.paidTotalAmountCent / paidOrders);
      }
      const denom = Number(stats.value?.totalOrders || 0);
      return denom > 0 ? Math.round(Number(stats.value?.completedAmountCent || 0) / denom) : 0;
    });
    const peakDayOrders = computed(() =>
      Math.max(0, ...(stats.value?.trend || []).map((t) => Number(t.orderCount || 0))),
    );
    const readyRatePct = computed(() => {
      const totalActive = pendingPrepCount.value + pendingPickupCount.value;
      return totalActive > 0 ? Math.round((pendingPickupCount.value / totalActive) * 100) : 100;
    });
    const sparkPaths = computed(() => {
      const list = (stats.value?.trend || []).slice(-7);
      if (!list.length) {
        return {
          line: 'M 4 22 L 56 18 L 112 20 L 176 12',
          area: 'M 4 22 L 56 18 L 112 20 L 176 12 L 176 28 L 4 28 Z',
        };
      }
      const max = Math.max(2, ...list.map((d) => Number(d.orderCount || 0)));
      const step = list.length > 1 ? 172 / (list.length - 1) : 172;
      const pts = list.map((d, idx) => ({
        x: (4 + idx * step).toFixed(1),
        y: (24 - (Number(d.orderCount || 0) / max) * 18).toFixed(1),
      }));
      if (pts.length === 1) {
        return {
          line: `M 4 ${pts[0].y} L 176 ${pts[0].y}`,
          area: `M 4 ${pts[0].y} L 176 ${pts[0].y} L 176 28 L 4 28 Z`,
        };
      }
      const line = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
      return { line, area: `${line} L ${pts[pts.length - 1].x} 28 L ${pts[0].x} 28 Z` };
    });

    return {
      store,
      go,
      preview,
      adminTheme,
      opsView,
      selectOpsView,
      gmvSummary,
      noAuthorizedMerchant,
      canAudit,
      canInsights,
      route,
      title,
      filter,
      pickupState,
      q,
      page,
      pageInfo,
      statsPeriod,
      stats,
      orders,
      afterSales,
      members,
      roles,
      moves,
      availableBelow,
      movementQ,
      movementPage,
      movementPageInfo,
      error,
      busy,
      loading,
      picked,
      selectedOrder,
      visibleOrders,
      decision,
      reason,
      historyEvents,
      historyLoading,
      historyError,
      orderEventLabel,
      openAfterSaleDecision,
      amount,
      sku,
      skuRows,
      profile,
      merchantName,
      merchant,
      topOrders,
      pendingPrepCount,
      pendingPickupCount,
      pendingPaymentCount,
      pendingAfterSaleCount,
      avgOrderCent,
      peakDayOrders,
      readyRatePct,
      sparkPaths,
      canOwner,
      can,
      restricted,
      canAct,
      money,
      inventoryQuantityLabel,
      afterSaleStatusLabel,
      inventoryOperationLabel,
      orderStatusLabel,
      computeOrderReminder,
      dateTime,
      load,
      prepare,
      pickSkuForReplenish,
      replenish,
      saveProfile,
      uploadStoreImage,
      decisionAction,
    };
  },
};
</script>

<template>
  <BackofficeShell
    role="merchant"
    :title="title"
    :suppress-store-error="noAuthorizedMerchant || !!error"
    ><template #actions
      ><button class="outline-button small" @click="load">
        <Icon name="refresh" :size="16" />刷新
      </button></template
    ><StatusPanel v-if="loading" state="loading" message="正在加载…" />
    <section
      v-else-if="noAuthorizedMerchant"
      class="ops-card access-denied merchant-onboarding-card"
    >
      <Icon name="store" :size="36" />
      <h2>暂未关联可用商户</h2>
      <p>
        {{
          store.error ||
          '当前账号尚未开通或加入任何校园商户工作台。如已提交入驻申请，请等待平台审核通过；或联系门店负责人添加为店员。'
        }}
      </p>
      <div class="access-denied-actions">
        <button type="button" class="teal-button" @click="go('/account')">
          查看入驻申请与账号
        </button>
        <button type="button" class="outline-button" @click="go('/')">返回校园商城</button>
      </div>
    </section>
    <StatusPanel
      v-else-if="error"
      state="error"
      :message="error"
      action-label="重新加载"
      :busy="loading"
      @retry="load"
    />
    <div v-else-if="restricted" class="ops-card access-denied">
      <Icon name="shield" :size="32" />
      <h2>无权限访问</h2>
    </div>
    <template v-else-if="route === '/merchant'">
      <div
        v-if="canAudit || canInsights"
        class="governance-subnav"
        role="tablist"
        aria-label="商户经营视图切换"
      >
        <button
          type="button"
          role="tab"
          :aria-selected="opsView === 'overview'"
          :class="{ active: opsView === 'overview' }"
          @click="selectOpsView('overview')"
        >
          <Icon name="home" :size="15" />经营概览
        </button>
        <button
          v-if="canInsights"
          type="button"
          role="tab"
          :aria-selected="opsView === 'insights'"
          :class="{ active: opsView === 'insights' }"
          @click="selectOpsView('insights')"
        >
          <Icon name="trendingUp" :size="15" />经营诊断
        </button>
        <button
          v-if="canAudit"
          type="button"
          role="tab"
          :aria-selected="opsView === 'audit'"
          :class="{ active: opsView === 'audit' }"
          @click="selectOpsView('audit')"
        >
          <Icon name="clipboard" :size="15" />操作审计
        </button>
      </div>
      <AuditLogPanel
        v-if="canAudit && opsView === 'audit'"
        mode="merchant"
        :merchant-id="store.merchantId"
        :merchant-name="merchantName"
      />
      <MerchantInsightsPanel
        v-else-if="canInsights && opsView === 'insights'"
        :merchant-id="store.merchantId"
        :merchant-name="merchantName"
      />
      <div v-else-if="adminTheme === 'arco'" class="arco-workplace-grid">
        <div class="arco-workplace-main">
          <section class="ops-card arco-welcome-card">
            <div class="arco-welcome-head">
              <div class="arco-welcome-greeting">
                <span class="arco-welcome-avatar" aria-hidden="true"
                  ><Icon name="store" :size="22"
                /></span>
                <div>
                  <h2>欢迎回来，实时同步校园经营数据</h2>
                  <p>
                    {{ merchantName }} · {{ merchant.storeName || '校内自提营业点' }} ·
                    {{ merchant.location || '校园生活区' }}
                  </p>
                </div>
              </div>
              <div class="stats-period-pills">
                <button
                  type="button"
                  :class="{ active: statsPeriod === 7 }"
                  @click="statsPeriod = 7"
                >
                  近 7 天</button
                ><button
                  type="button"
                  :class="{ active: statsPeriod === 30 }"
                  @click="statsPeriod = 30"
                >
                  近 30 天
                </button>
              </div>
            </div>
            <div class="arco-hero-metrics">
              <div class="arco-hero-metric">
                <span class="arco-metric-medallion is-blue" aria-hidden="true"
                  ><Icon name="creditCard" :size="20"
                /></span>
                <div class="arco-metric-copy">
                  <span>已核销成交额</span
                  ><strong>{{ stats ? money(stats.completedAmountCent) : '—' }}</strong>
                  <small v-if="stats && gmvSummary.hasPendingPaid" class="kpi-subnote"
                    >不含待取货 · 已支付总额 {{ money(gmvSummary.paidTotalAmountCent) }}</small
                  >
                </div>
              </div>
              <div class="arco-hero-metric">
                <span class="arco-metric-medallion is-cyan" aria-hidden="true"
                  ><Icon name="order" :size="20"
                /></span>
                <div class="arco-metric-copy">
                  <span>总订单数</span
                  ><strong>{{ stats?.totalOrders ?? orders.length }} <small>单</small></strong>
                </div>
              </div>
              <div class="arco-hero-metric">
                <span class="arco-metric-medallion is-amber" aria-hidden="true"
                  ><Icon name="scan" :size="20"
                /></span>
                <div class="arco-metric-copy">
                  <span>待核销自提</span><strong>{{ pendingPickupCount }} <small>单</small></strong>
                </div>
              </div>
              <div class="arco-hero-metric">
                <span class="arco-metric-medallion is-purple" aria-hidden="true"
                  ><Icon name="trendingUp" :size="20"
                /></span>
                <div class="arco-metric-copy">
                  <span>客单均价</span><strong>{{ stats ? money(avgOrderCent) : '—' }}</strong>
                </div>
              </div>
            </div>
          </section>
          <OperationsCharts
            v-if="stats"
            mode="arco"
            :stats="stats"
            :money="money"
            :order-status-label="orderStatusLabel"
          />
          <section class="ops-card">
            <div class="ops-card-header">
              <h2>最新履约订单</h2>
              <button type="button" @click="go('/merchant/orders')">
                查看全部 <Icon name="chevronRight" :size="15" />
              </button>
            </div>
            <div class="ops-list-line" v-for="o in topOrders" :key="o.orderId">
              <span class="mini-icon"><Icon name="order" :size="18" /></span>
              <div>
                <strong
                  ><span v-if="o.pickup?.pickupCode" class="pickup-queue-badge compact">{{
                    o.pickup.pickupCode
                  }}</span>
                  {{ o.items?.[0]?.title || '校园订单' }}</strong
                ><small
                  >#{{ o.orderId.length > 12 ? o.orderId.slice(0, 8).toUpperCase() : o.orderId }} ·
                  {{ dateTime(o.createdAt) }}</small
                >
              </div>
              <b>{{ money(o.totalCent) }}</b
              ><span
                class="status-tag"
                :class="
                  o.status === 'COMPLETED'
                    ? 'tone-ok'
                    : o.status === 'PAID'
                      ? 'tone-info'
                      : o.status === 'REFUNDED'
                        ? 'tone-danger'
                        : 'tone-warn'
                "
                >{{ orderStatusLabel(o.status) }}</span
              >
            </div>
            <div v-if="!topOrders.length" class="admin-empty">暂无订单</div>
          </section>
        </div>
        <aside class="arco-workplace-rail">
          <section class="ops-card arco-rail-card">
            <div class="ops-card-header">
              <h2>快捷操作</h2>
              <span>高频入口</span>
            </div>
            <div class="arco-shortcut-grid">
              <button
                type="button"
                class="arco-shortcut-tile"
                :disabled="!preview && !can('product.read')"
                @click="go('/merchant/products')"
              >
                <span class="arco-shortcut-ico"><Icon name="package" :size="18" /></span
                ><span>发布商品</span>
              </button>
              <button
                type="button"
                class="arco-shortcut-tile"
                :disabled="!preview && !can('pickup.verify')"
                @click="go('/merchant/pickup')"
              >
                <span class="arco-shortcut-ico"><Icon name="scan" :size="18" /></span
                ><span>自提核销</span>
              </button>
              <button
                type="button"
                class="arco-shortcut-tile"
                :disabled="!preview && !can('stock.read')"
                @click="go('/merchant/inventory')"
              >
                <span class="arco-shortcut-ico"><Icon name="box" :size="18" /></span
                ><span>库存补货</span>
              </button>
              <button
                type="button"
                class="arco-shortcut-tile"
                :disabled="!preview && !can('order.read')"
                @click="go('/merchant/orders')"
              >
                <span class="arco-shortcut-ico"><Icon name="order" :size="18" /></span
                ><span>订单履约</span>
              </button>
              <button
                type="button"
                class="arco-shortcut-tile"
                :disabled="!preview && !can('aftersale.read')"
                @click="go('/merchant/aftersales')"
              >
                <span class="arco-shortcut-ico"><Icon name="clipboard" :size="18" /></span
                ><span>售后审核</span>
              </button>
              <button
                type="button"
                class="arco-shortcut-tile"
                :disabled="!preview && !can('knowledge.read')"
                @click="go('/merchant/knowledge')"
              >
                <span class="arco-shortcut-ico"><Icon name="book" :size="18" /></span
                ><span>知识库</span>
              </button>
            </div>
          </section>
          <section class="ops-card arco-rail-card">
            <div class="ops-card-header">
              <h2>今日待办</h2>
              <span>实时工单</span>
            </div>
            <div class="arco-todo-list">
              <button type="button" class="arco-todo-row" @click="go('/merchant/pickup')">
                <span class="arco-todo-dot is-brand" aria-hidden="true"></span
                ><span class="arco-todo-title">待自提核销</span
                ><em class="arco-todo-pill is-brand">{{ pendingPickupCount }} 单</em>
              </button>
              <button type="button" class="arco-todo-row" @click="go('/merchant/orders')">
                <span class="arco-todo-dot is-warn" aria-hidden="true"></span
                ><span class="arco-todo-title">待备货出餐</span
                ><em class="arco-todo-pill is-warn">{{ pendingPrepCount }} 单</em>
              </button>
              <button type="button" class="arco-todo-row" @click="go('/merchant/aftersales')">
                <span class="arco-todo-dot is-danger" aria-hidden="true"></span
                ><span class="arco-todo-title">售后与退款单</span
                ><em class="arco-todo-pill is-danger">{{ pendingAfterSaleCount }} 单</em>
              </button>
              <button type="button" class="arco-todo-row" @click="go('/merchant/products')">
                <span class="arco-todo-dot is-ok" aria-hidden="true"></span
                ><span class="arco-todo-title">热销在售单品</span
                ><em class="arco-todo-pill is-ok">{{ stats?.products?.length || 0 }} 款</em>
              </button>
            </div>
          </section>
          <section class="ops-card arco-rail-card">
            <div class="ops-card-header">
              <h2>经营公告</h2>
              <span>规范</span>
            </div>
            <ul class="arco-notice-list">
              <li>
                <span class="arco-notice-tag is-blue">核销</span
                ><span>凭买家 6 位动态自提码当面交接</span>
              </li>
              <li>
                <span class="arco-notice-tag is-green">库存</span
                ><span>实时校验现货，售罄规格自动禁售</span>
              </li>
              <li>
                <span class="arco-notice-tag is-amber">导购</span
                ><span>更新门店知识库后同步 AI 问答引用</span>
              </li>
            </ul>
          </section>
        </aside>
      </div>
      <div v-else-if="adminTheme === 'antd'" class="antd-analysis-stack">
        <div class="antd-chartcard-grid">
          <article class="antd-chart-card">
            <div class="antd-cc-top">
              <span>已核销成交额</span><em class="antd-cc-badge">近 {{ statsPeriod }} 天</em>
            </div>
            <strong class="antd-cc-value">{{
              stats ? money(stats.completedAmountCent) : '—'
            }}</strong>
            <div class="antd-cc-visual">
              <span v-if="stats && gmvSummary.hasPendingPaid" class="antd-cc-trend"
                >不含待取货 · 已支付总额 <b>{{ money(gmvSummary.paidTotalAmountCent) }}</b>
                <span class="nowrap-unit">（{{ gmvSummary.paidOrders }} 笔）</span></span
              >
              <span v-else class="antd-cc-trend"
                >已支付 <b>{{ stats?.paidOrders || 0 }}</b> 笔 · 退款
                <b>{{ stats?.refundedOrders || 0 }}</b> 笔</span
              >
            </div>
            <div class="antd-cc-footer">
              <span>客单均价</span><b>{{ stats ? money(avgOrderCent) : '—' }}</b>
            </div>
          </article>
          <article class="antd-chart-card">
            <div class="antd-cc-top">
              <span>总订单笔数</span><em class="antd-cc-badge is-green">实时</em>
            </div>
            <strong class="antd-cc-value">{{ stats?.totalOrders ?? orders.length }}</strong>
            <div class="antd-cc-visual">
              <svg
                class="antd-spark-svg"
                viewBox="0 0 180 28"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <path :d="sparkPaths.area" fill="var(--color-brand)" fill-opacity="0.16" />
                <path
                  :d="sparkPaths.line"
                  fill="none"
                  stroke="var(--color-brand)"
                  stroke-width="1.8"
                  stroke-linecap="round"
                />
              </svg>
            </div>
            <div class="antd-cc-footer">
              <span>单日峰值订单</span><b>{{ peakDayOrders }} 单</b>
            </div>
          </article>
          <article class="antd-chart-card">
            <div class="antd-cc-top">
              <span>待履约工单</span><em class="antd-cc-badge is-amber">自提现场</em>
            </div>
            <strong class="antd-cc-value">{{ pendingPrepCount + pendingPickupCount }}</strong>
            <div class="antd-cc-visual">
              <svg
                class="progress-bar-svg"
                viewBox="0 0 100 6"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <rect x="0" y="0" width="100" height="6" rx="3" class="progress-track-bg" />
                <rect
                  x="0"
                  y="0"
                  :width="readyRatePct"
                  height="6"
                  rx="3"
                  class="progress-track-fill"
                />
              </svg>
            </div>
            <div class="antd-cc-footer">
              <span>待核销 {{ pendingPickupCount }} 单</span
              ><button type="button" class="antd-cc-link" @click="go('/merchant/pickup')">
                去核销 →
              </button>
            </div>
          </article>
          <article class="antd-chart-card">
            <div class="antd-cc-top">
              <span>售后退款率</span>
              <div class="stats-period-pills compact">
                <button
                  type="button"
                  :class="{ active: statsPeriod === 7 }"
                  @click="statsPeriod = 7"
                >
                  7天</button
                ><button
                  type="button"
                  :class="{ active: statsPeriod === 30 }"
                  @click="statsPeriod = 30"
                >
                  30天
                </button>
              </div>
            </div>
            <strong class="antd-cc-value">{{
              stats?.refundRate == null ? '0.0%' : (stats.refundRate * 100).toFixed(1) + '%'
            }}</strong>
            <div class="antd-cc-visual">
              <span class="antd-cc-trend"
                >待审售后 <b>{{ pendingAfterSaleCount }}</b> 单 · 热销在售
                <b>{{ stats?.products?.length || 0 }}</b> 款</span
              >
            </div>
            <div class="antd-cc-footer">
              <span>校园售后保障正常</span
              ><button type="button" class="antd-cc-link" @click="go('/merchant/aftersales')">
                处理售后 →
              </button>
            </div>
          </article>
        </div>
        <OperationsCharts
          v-if="stats"
          mode="antd"
          :stats="stats"
          :money="money"
          :order-status-label="orderStatusLabel"
        >
          <template #besideDonut>
            <section class="ops-card antd-qianniu-card">
              <div class="ops-card-header">
                <h2>待办工单与最新订单</h2>
                <button type="button" @click="go('/merchant/orders')">
                  全部订单 <Icon name="chevronRight" :size="15" />
                </button>
              </div>
              <div class="antd-todo-strip">
                <button type="button" @click="go('/merchant/orders')">
                  <span>待备货</span><strong>{{ pendingPrepCount }}</strong></button
                ><button type="button" @click="go('/merchant/pickup')">
                  <span>待核销</span><strong>{{ pendingPickupCount }}</strong></button
                ><button type="button" @click="go('/merchant/products')">
                  <span>商品管理</span><strong>{{ stats?.products?.length || 0 }}</strong></button
                ><button type="button" @click="go('/merchant/inventory')">
                  <span>库存补货</span><strong>进入</strong>
                </button>
              </div>
              <div class="ops-list-line" v-for="o in topOrders.slice(0, 4)" :key="o.orderId">
                <span class="mini-icon"><Icon name="order" :size="17" /></span>
                <div>
                  <strong
                    ><span v-if="o.pickup?.pickupCode" class="pickup-queue-badge compact">{{
                      o.pickup.pickupCode
                    }}</span>
                    {{ o.items?.[0]?.title || '校园订单' }}</strong
                  ><small
                    >#{{
                      o.orderId.length > 12 ? o.orderId.slice(0, 8).toUpperCase() : o.orderId
                    }}
                    · {{ dateTime(o.createdAt) }}</small
                  >
                </div>
                <b>{{ money(o.totalCent) }}</b
                ><span
                  class="status-tag"
                  :class="
                    o.status === 'COMPLETED'
                      ? 'tone-ok'
                      : o.status === 'PAID'
                        ? 'tone-info'
                        : o.status === 'REFUNDED'
                          ? 'tone-danger'
                          : 'tone-warn'
                  "
                  >{{ orderStatusLabel(o.status) }}</span
                >
              </div>
              <div v-if="!topOrders.length" class="admin-empty">暂无订单</div>
            </section>
          </template>
        </OperationsCharts>
        <section v-else class="ops-card antd-qianniu-card">
          <div class="ops-card-header">
            <h2>待办工单与最新订单</h2>
            <button type="button" @click="go('/merchant/orders')">
              全部订单 <Icon name="chevronRight" :size="15" />
            </button>
          </div>
          <div class="ops-list-line" v-for="o in topOrders" :key="o.orderId">
            <span class="mini-icon"><Icon name="order" :size="17" /></span>
            <div>
              <strong>{{ o.items?.[0]?.title || '校园订单' }}</strong
              ><small
                >#{{ o.orderId.length > 12 ? o.orderId.slice(0, 8).toUpperCase() : o.orderId }} ·
                {{ dateTime(o.createdAt) }}</small
              >
            </div>
            <b>{{ money(o.totalCent) }}</b
            ><span class="status-tag">{{ orderStatusLabel(o.status) }}</span>
          </div>
          <div v-if="!topOrders.length" class="admin-empty">暂无订单</div>
        </section>
      </div>
      <div v-else class="meituan-workbench-stack">
        <section class="meituan-command-banner">
          <div class="meituan-cmd-left">
            <div class="meituan-cmd-head">
              <span class="meituan-cmd-badge">美团商家极速版</span>
              <h2>门店极速接单与核销看板</h2>
              <small>{{ merchantName }} · {{ merchant.storeName || '校内自提档口' }}</small>
            </div>
            <div class="meituan-cmd-counters">
              <button
                type="button"
                class="meituan-counter-pill is-gold"
                @click="go('/merchant/pickup')"
              >
                <span>待核销</span><strong>{{ pendingPickupCount }}</strong
                ><small>单</small>
              </button>
              <button type="button" class="meituan-counter-pill" @click="go('/merchant/orders')">
                <span>待备货</span><strong>{{ pendingPrepCount }}</strong
                ><small>单</small>
              </button>
              <button type="button" class="meituan-counter-pill" @click="go('/merchant/orders')">
                <span>待付款</span><strong>{{ pendingPaymentCount }}</strong
                ><small>单</small>
              </button>
              <button
                type="button"
                class="meituan-counter-pill"
                @click="go('/merchant/aftersales')"
              >
                <span>售后待处理</span><strong>{{ pendingAfterSaleCount }}</strong
                ><small>单</small>
              </button>
            </div>
          </div>
          <div class="meituan-cmd-right">
            <div class="meituan-period-switch">
              <button type="button" :class="{ active: statsPeriod === 7 }" @click="statsPeriod = 7">
                近 7 天</button
              ><button
                type="button"
                :class="{ active: statsPeriod === 30 }"
                @click="statsPeriod = 30"
              >
                近 30 天
              </button>
            </div>
            <button type="button" class="meituan-gold-cta" @click="go('/merchant/pickup')">
              <Icon name="scan" :size="17" /><span>前往自提核销</span>
            </button>
          </div>
        </section>
        <div class="ops-kpis meituan-kpi-strip" v-if="stats">
          <div>
            <span>已核销成交额</span><strong>{{ money(stats.completedAmountCent) }}</strong>
            <small v-if="gmvSummary.hasPendingPaid" class="kpi-subnote"
              >已支付总额 {{ money(gmvSummary.paidTotalAmountCent) }}（不含待取货）</small
            >
          </div>
          <div>
            <span>有效订单数</span><strong>{{ stats.totalOrders || 0 }}</strong>
          </div>
          <div>
            <span>已支付单量</span><strong>{{ stats.paidOrders || 0 }}</strong>
          </div>
          <div>
            <span>已退款单量</span><strong>{{ stats.refundedOrders || 0 }}</strong>
          </div>
          <div>
            <span>售后退款率</span
            ><strong>{{
              stats.refundRate == null ? '—' : (stats.refundRate * 100).toFixed(1) + '%'
            }}</strong>
          </div>
        </div>
        <OperationsCharts
          v-if="stats"
          mode="meituan"
          :stats="stats"
          :money="money"
          :order-status-label="orderStatusLabel"
        />
        <div class="ops-grid">
          <section class="ops-card">
            <div class="ops-card-header">
              <h2>实时接单队列</h2>
              <button type="button" @click="go('/merchant/orders')">
                查看全部 <Icon name="chevronRight" :size="15" />
              </button>
            </div>
            <div class="ops-list-line" v-for="o in topOrders" :key="o.orderId">
              <span class="mini-icon"><Icon name="order" :size="18" /></span>
              <div>
                <strong
                  ><span v-if="o.pickup?.pickupCode" class="pickup-queue-badge compact">{{
                    o.pickup.pickupCode
                  }}</span>
                  {{ o.items?.[0]?.title || '校园订单' }}</strong
                ><small
                  >#{{ o.orderId.length > 12 ? o.orderId.slice(0, 8).toUpperCase() : o.orderId }} ·
                  {{ dateTime(o.createdAt) }}</small
                >
              </div>
              <b>{{ money(o.totalCent) }}</b
              ><span
                class="status-tag"
                :class="
                  o.status === 'COMPLETED'
                    ? 'tone-ok'
                    : o.status === 'PAID'
                      ? 'tone-info'
                      : o.status === 'REFUNDED'
                        ? 'tone-danger'
                        : 'tone-warn'
                "
                >{{ orderStatusLabel(o.status) }}</span
              >
            </div>
            <div v-if="!topOrders.length" class="admin-empty">暂无订单</div>
          </section>
          <section class="ops-card">
            <div class="ops-card-header"><h2>门店常用工具</h2></div>
            <div class="ops-quick">
              <button v-if="can('product.read')" type="button" @click="go('/merchant/products')">
                <Icon name="package" />商品管理
              </button>
              <button v-if="can('stock.read')" type="button" @click="go('/merchant/inventory')">
                <Icon name="box" />库存补货
              </button>
              <button v-if="can('pickup.verify')" type="button" @click="go('/merchant/pickup')">
                <Icon name="scan" />自提核销
              </button>
              <button v-if="can('knowledge.read')" type="button" @click="go('/merchant/knowledge')">
                <Icon name="book" />门店知识库
              </button>
            </div>
          </section>
        </div>
      </div>
    </template>
    <template v-else-if="route === '/merchant/inventory'"
      ><div class="ops-grid inventory-grid">
        <section class="ops-card">
          <div class="ops-card-header">
            <h2>库存清单</h2>
            <span>{{ preview ? skuRows.length : pageInfo.total }} 个规格</span>
          </div>
          <label class="ops-search"
            ><Icon name="search" :size="17" /><input v-model="q" placeholder="搜索商品 / 规格"
          /></label>
          <div class="filter-pills secondary-pills">
            <button :class="{ active: availableBelow === null }" @click="availableBelow = null">
              全部库存</button
            ><button :class="{ active: availableBelow !== null }" @click="availableBelow = 10">
              低可售 ≤ {{ availableBelow === null ? 10 : availableBelow }}</button
            ><input
              v-if="availableBelow !== null"
              class="admin-input compact-select"
              type="number"
              min="0"
              max="1000000"
              v-model.number="availableBelow"
              aria-label="低可售阈值"
            />
          </div>
          <MerchantInventoryTable
            :rows="skuRows"
            :selected-sku="sku"
            :query="q"
            :preview="preview"
            :can-replenish="can('stock.replenish')"
            @select="pickSkuForReplenish"
          />
        </section>
        <section class="ops-card ops-sideform">
          <template v-if="can('stock.replenish')"
            ><h2>库存补货</h2>
            <form @submit.prevent="replenish">
              <label class="field-label" for="merchantops-field-1">选择规格</label
              ><select id="merchantops-field-1" class="admin-input" v-model="sku" required>
                <option disabled value="">选择规格</option>
                <option v-for="row in skuRows" :key="row.sku.skuId" :value="row.sku.skuId">
                  {{ row.product.title }} · {{ row.sku.specKey }}
                </option></select
              ><label class="field-label" for="merchantops-field-2">补货数量</label
              ><input
                id="merchantops-field-2"
                type="number"
                class="admin-input"
                v-model.number="amount"
                min="1"
                max="1000000"
                required
              /><button class="teal-button" type="submit" :disabled="!canAct">确认补货</button>
            </form></template
          >
          <div class="ops-card-header compact">
            <h3>库存流水</h3>
            <span>{{ movementPageInfo.total || 0 }} 条</span>
          </div>
          <label class="ops-search"
            ><Icon name="search" :size="17" /><input
              v-model="movementQ"
              placeholder="搜索单据号 / 规格"
          /></label>
          <div class="ops-list-line" v-for="m in moves" :key="m.id">
            <span class="mini-icon"><Icon name="box" :size="16" /></span>
            <div>
              <strong>{{ inventoryOperationLabel(m.type) }}</strong
              ><small>{{ dateTime(m.createdAt) }} · 单据 {{ m.bizKey }}</small>
            </div>
            <b>{{ inventoryQuantityLabel(m) }}</b>
          </div>
          <div v-if="!moves.length" class="admin-empty">暂无匹配流水</div>
          <UiPagination
            v-if="movementPageInfo.total > 0"
            :page="movementPage"
            :has-next="movementPageInfo.hasNext"
            :busy="loading"
            @previous="movementPage--"
            @next="movementPage++"
          />
        </section></div
    ></template>
    <template v-else-if="route === '/merchant/orders' || route === '/merchant/pickup'"
      ><section class="inventory-summary orders-kpi-strip" aria-label="订单履约概况">
        <div class="summary-piece">
          <span class="summary-icon orange"><Icon name="clock" :size="19" /></span>
          <div>
            <span>待备货</span><strong>{{ pendingPrepCount }}</strong>
          </div>
        </div>
        <div class="summary-piece">
          <span class="summary-icon blue"><Icon name="qrCode" :size="19" /></span>
          <div>
            <span>待核销自提</span><strong>{{ pendingPickupCount }}</strong>
          </div>
        </div>
        <div class="summary-piece">
          <span class="summary-icon green"><Icon name="check" :size="19" /></span>
          <div>
            <span>已完成</span
            ><strong>{{ orders.filter((o) => o.status === 'COMPLETED').length }}</strong>
          </div>
        </div>
        <div class="summary-piece">
          <span class="summary-icon purple"><Icon name="order" :size="19" /></span>
          <div>
            <span>当前订单数</span><strong>{{ orders.length }}</strong>
          </div>
        </div>
      </section>
      <div class="ops-card">
        <div class="ops-card-header">
          <div>
            <h2>{{ route === '/merchant/pickup' ? '待核销订单' : '订单列表' }}</h2>
          </div>
          <div class="filter-pills">
            <button :class="{ active: pickupState === '' }" @click="pickupState = ''">全部</button
            ><button
              :class="{ active: pickupState === 'WAIT_PREP' }"
              @click="pickupState = 'WAIT_PREP'"
            >
              待备货</button
            ><button
              :class="{ active: pickupState === 'PREPARING' }"
              @click="pickupState = 'PREPARING'"
            >
              备货中</button
            ><button :class="{ active: pickupState === 'READY' }" @click="pickupState = 'READY'">
              待核销</button
            ><button
              :class="{ active: pickupState === 'COMPLETED' }"
              @click="pickupState = 'COMPLETED'"
            >
              已核销
            </button>
          </div>
        </div>
        <MerchantPickupVerifyPanel
          v-if="route === '/merchant/pickup' && can('pickup.verify')"
          mode="quick"
          :merchant-id="store.merchantId"
          :can-act="canAct"
          v-model:busy="busy"
          @verified="load"
        />
        <div class="ops-toolbar-row">
          <label class="ops-search"
            ><Icon name="search" :size="17" /><input v-model="q" placeholder="搜索订单号 / 商品"
          /></label>
          <div v-if="route === '/merchant/orders'" class="filter-pills secondary-pills">
            <button :class="{ active: filter === '' }" @click="filter = ''">全部订单</button
            ><button :class="{ active: filter === 'PAID' }" @click="filter = 'PAID'">已支付</button
            ><button :class="{ active: filter === 'COMPLETED' }" @click="filter = 'COMPLETED'">
              已完成
            </button>
          </div>
        </div>
        <div class="ops-grid orders-split">
          <MerchantOrderTable
            :orders="visibleOrders"
            :selected-order="selectedOrder"
            :order-reminder="computeOrderReminder"
            :can-prepare="can('order.prepare') && canAct"
            :busy="busy"
            @select="picked = $event"
            @quick-prepare="prepare($event.order, $event.ready)"
          /><MerchantPickupVerifyPanel
            v-if="selectedOrder"
            mode="inspector"
            :merchant-id="store.merchantId"
            :selected-order="selectedOrder"
            :can-act="canAct"
            v-model:busy="busy"
            :can-prepare="can('order.prepare')"
            :can-verify="can('pickup.verify')"
            :show-inline-verify="route !== '/merchant/pickup'"
            @prepare="prepare($event.order, $event.ready)"
            @verified="load"
          />
        </div></div
    ></template>
    <template v-else-if="route === '/merchant/aftersales'"
      ><section class="ops-card">
        <div class="ops-card-header">
          <h2>售后申请</h2>
          <span>{{ preview ? afterSales.length : pageInfo.total }} 条</span>
        </div>
        <div class="ops-list-line" v-for="s in afterSales" :key="s.id">
          <span class="mini-icon"><Icon name="shield" /></span>
          <div>
            <strong>{{ s.orderId }}</strong
            ><small>{{ s.reason }}</small>
          </div>
          <span class="status-tag">{{ afterSaleStatusLabel(s.status) }}</span
          ><button
            v-if="can('aftersale.read')"
            class="outline-button small"
            @click="openAfterSaleDecision(s.orderId)"
          >
            {{ s.status === 'REQUESTED' && can('aftersale.review') ? '审核' : '查看历程' }}
          </button>
        </div>
        <div v-if="!afterSales.length" class="admin-empty">暂无售后</div>
        <section
          class="review-inline"
          v-if="decision && can('aftersale.read') && afterSales.find((s) => s.orderId === decision)"
        >
          <h3>售后处理 · {{ decision }}</h3>
          <div class="review-history">
            <strong>处理历程</strong>
            <ol v-if="historyEvents.length">
              <li v-for="(e, i) in historyEvents" :key="e.eventId || i">
                <b>{{ orderEventLabel(e.type) }}</b
                ><small
                  >{{ dateTime(e.occurredAt)
                  }}<template v-if="e.reason"> · {{ e.reason }}</template></small
                >
              </li>
            </ol>
            <p v-else-if="historyLoading" class="muted-short">正在加载处理历程…</p>
            <p v-else class="muted-short">{{ historyError || '历史记录不完整，仅显示当前状态' }}</p>
          </div>
          <template v-if="afterSales.find((s) => s.orderId === decision)?.status === 'REQUESTED'">
            <form
              v-if="can('aftersale.review')"
              @submit.prevent="
                decisionAction(
                  afterSales.find((s) => s.orderId === decision),
                  true,
                )
              "
            >
              <div class="quick-chip-row">
                <button type="button" class="quick-chip" @click="reason = '同意退款，款项原路退回'">
                  原路退回</button
                ><button
                  type="button"
                  class="quick-chip"
                  @click="reason = '商品已备好，请到店取货'"
                >
                  已备好请取货
                </button>
              </div>
              <textarea
                class="admin-input"
                rows="3"
                v-model="reason"
                maxlength="500"
                required
                placeholder="填写或点选审核说明"
              ></textarea>
              <div class="form-buttons">
                <button
                  type="button"
                  class="outline-button"
                  :disabled="!canAct || !reason.trim()"
                  @click="
                    decisionAction(
                      afterSales.find((s) => s.orderId === decision),
                      false,
                    )
                  "
                >
                  驳回</button
                ><button type="submit" class="teal-button" :disabled="!canAct || !reason.trim()">
                  同意退款
                </button>
              </div>
            </form>
            <div v-else class="governance-inline-warn aftersale-readonly-notice" role="status">
              <Icon name="shield" :size="15" />
              <span
                >当前角色仅具备售后查看权限（aftersale.read），审批退款需要 aftersale.review
                权限</span
              >
            </div>
          </template>
        </section>
      </section></template
    >
    <template v-else-if="route === '/merchant/team'"
      ><MerchantTeamPanel
        :merchant-id="store.merchantId"
        :members="members"
        :roles="roles"
        :can-owner="canOwner"
        :can-act="canAct"
        v-model:busy="busy"
        @updated="load"
    /></template>
    <template v-else-if="route === '/merchant/settings'"
      ><section class="ops-card ops-settings">
        <h2>门店资料</h2>
        <form @submit.prevent="saveProfile">
          <label
            >经营名称<input
              class="admin-input"
              v-model="profile.name"
              required
              maxlength="100" /></label
          ><label
            >门店名称<input
              class="admin-input"
              v-model="profile.storeName"
              required
              maxlength="100" /></label
          ><label
            >自提位置<input
              class="admin-input"
              v-model="profile.location"
              required
              maxlength="200" /></label
          ><label
            >门店介绍<textarea
              class="admin-input"
              v-model="profile.description"
              maxlength="2000"
              rows="4"
              placeholder="未填写"
            ></textarea></label
          ><label
            >营业时间<input
              class="admin-input"
              v-model="profile.businessHours"
              maxlength="200"
              placeholder="如：周一至周五 08:00-20:00（北京时间）"
          /></label>
          <div class="store-image-field">
            <span>门店图片</span><ProductImage :src="profile.imageUrl" alt="门店图片" /><input
              type="file"
              accept="image/png,image/jpeg"
              @change="uploadStoreImage"
              :disabled="!canAct || !canOwner || busy"
            /><small>支持 JPG、PNG，不超过 2MB</small
            ><button
              v-if="profile.imageUrl"
              type="button"
              class="outline-button"
              :disabled="!canAct || !canOwner || busy"
              @click="profile.imageUrl = ''"
            >
              移除图片
            </button>
          </div>
          <button class="teal-button" :disabled="!canAct || !canOwner || busy" type="submit">
            保存设置
          </button>
        </form>
      </section></template
    >
    <UiPagination
      v-if="
        !preview &&
        [
          '/merchant/orders',
          '/merchant/pickup',
          '/merchant/aftersales',
          '/merchant/inventory',
        ].includes(route) &&
        pageInfo.total > 0
      "
      :page="page"
      :has-next="pageInfo.hasNext"
      :busy="loading"
      @previous="page--"
      @next="page++"
      >共 {{ pageInfo.total }} 条</UiPagination
    ></BackofficeShell
  >
</template>
