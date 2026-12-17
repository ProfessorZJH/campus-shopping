<script>
import { requestScope } from '../services/request-scope.js';
import CartMerchantGroupCard, {
  buildCartMerchantGroups,
  calcCartLineSubtotalCent,
  canMutateCartQuantity,
  isCartCheckoutLocked,
  reconcileCartSelection,
  resolveOrderIdempotencyState,
  selectStoreSkus,
  toggleCartSkuSelection,
} from '../components/CartMerchantGroupCard.vue';
import ConsumerShell from '../components/ConsumerShell.vue';
import StatusPanel from '../components/StatusPanel.vue';
import { api, idempotency } from '../services/api.js';
import { formatErrorWithTrace } from '../services/api-error.js';
import { store, go, money, preview, notify } from '../services/store.js';
import { DEMO_CART } from '../services/pages-demo.js';
import { AUTH_PROMPTS, openAuthModal } from '../services/auth-prompt';
import { pathId, pickupSlotLabel, positiveInt } from '../services/page-utils.js';
import { ref, computed, onMounted, watch } from 'vue';

const PICKUP_SLOTS = [
  { value: 'IMMEDIATE', label: '立即取餐' },
  { value: '10:00-10:20 大课间', label: '10:00 课间' },
  { value: '12:00-12:30 午休自提', label: '12:00 午休' },
  { value: '18:00-18:30 晚课前', label: '18:00 晚课' },
  { value: '21:30-22:15 夜宵时段', label: '21:30 夜宵' },
];
const BASE_REMARK_CHIPS = ['需要餐具', '无需塑料袋', '放自提架', '尽快备货'];
const DRINK_REMARK_CHIPS = ['少冰', '三分糖'];
const formatCartMoney = (cent) => '¥' + (Number(cent || 0) / 100).toFixed(2);
const CART_DRAFT_STORAGE_PREFIX = 'campus_cart_draft_v1:';

function readCartDraft(actorId) {
  try {
    const raw = window.sessionStorage?.getItem(CART_DRAFT_STORAGE_PREFIX + (actorId || 'guest'));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeCartDraft(actorId, payload) {
  try {
    window.sessionStorage?.setItem(
      CART_DRAFT_STORAGE_PREFIX + (actorId || 'guest'),
      JSON.stringify(payload),
    );
  } catch {}
}

function clearCartDraft(actorId) {
  try {
    window.sessionStorage?.removeItem(CART_DRAFT_STORAGE_PREFIX + (actorId || 'guest'));
  } catch {}
}

export default {
  name: 'Cart',
  components: { CartMerchantGroupCard, ConsumerShell, StatusPanel },
  setup() {
    const scope = requestScope();
    const initialDraft = readCartDraft(store.user?.userId || 'guest');
    const items = ref([]),
      merchantId = ref(typeof initialDraft?.merchantId === 'string' ? initialDraft.merchantId : ''),
      checkedSkus = ref(
        Array.isArray(initialDraft?.checkedSkus) ? [...initialDraft.checkedSkus] : [],
      ),
      knownSkuIds = ref(
        Array.isArray(initialDraft?.knownSkuIds) ? [...initialDraft.knownSkuIds] : [],
      ),
      pickupSlot = ref(
        typeof initialDraft?.pickupSlot === 'string' && initialDraft.pickupSlot
          ? initialDraft.pickupSlot
          : 'IMMEDIATE',
      ),
      buyerRemark = ref(
        typeof initialDraft?.buyerRemark === 'string' ? initialDraft.buyerRemark : '',
      ),
      busy = ref(false),
      loading = ref(true),
      error = ref(''),
      orderKey = ref(''),
      fingerprint = ref(''),
      confirmOpen = ref(false),
      confirmLoading = ref(false),
      confirmError = ref(''),
      confirmRetryable = ref(false),
      confirmItems = ref([]),
      confirmMerchant = ref({}),
      confirmTotal = ref(0);
    let confirmVersion = 0;

    const needsLogin = computed(() => !preview && !store.user);
    const openLogin = () => openAuthModal({ reason: AUTH_PROMPTS.navCart });

    function persistDraft() {
      if (preview || !store.user) return;
      writeCartDraft(store.user?.userId || 'guest', {
        merchantId: merchantId.value,
        checkedSkus: checkedSkus.value,
        knownSkuIds: knownSkuIds.value,
        pickupSlot: pickupSlot.value,
        buyerRemark: buyerRemark.value,
      });
    }

    watch([merchantId, checkedSkus, knownSkuIds, pickupSlot, buyerRemark], persistDraft, {
      deep: true,
    });

    const groups = computed(() =>
      buildCartMerchantGroups(items.value, merchantId.value, checkedSkus.value),
    );
    const selected = computed(() =>
      items.value.filter(
        (i) => i.merchantId === merchantId.value && checkedSkus.value.includes(i.skuId),
      ),
    );
    const selectedQty = computed(() =>
      selected.value.reduce((n, i) => n + Number(i.quantity || 0), 0),
    );
    const total = computed(() =>
      selected.value.reduce((n, i) => n + calcCartLineSubtotalCent(i), 0),
    );
    const checkoutLocked = computed(() =>
      isCartCheckoutLocked({
        preview,
        busy: busy.value,
        loading: loading.value,
        selectedCount: selected.value.length,
      }),
    );
    const activeRemarkChips = computed(() => {
      const hasDrink = selected.value.some((row) =>
        /茶|咖啡|拿铁|美式|果汁|饮|奶茶|冷萃/.test(String(row?.title || '')),
      );
      return hasDrink ? [...DRINK_REMARK_CHIPS, ...BASE_REMARK_CHIPS] : BASE_REMARK_CHIPS;
    });
    const merchantName = (id) =>
      items.value.find((i) => i.merchantId === id)?.merchantName ||
      store.merchants.find((m) => m.merchantId === id)?.name ||
      '校内门店';

    function selectStore(id) {
      const next = selectStoreSkus(items.value, id, checkedSkus.value);
      merchantId.value = next.merchantId;
      checkedSkus.value = next.checkedSkus;
    }

    function toggleSku(item) {
      const next = toggleCartSkuSelection(item, merchantId.value, checkedSkus.value);
      merchantId.value = next.merchantId;
      checkedSkus.value = next.checkedSkus;
    }

    function appendRemark(chip) {
      const current = buyerRemark.value.trim();
      if (current.includes(chip)) return;
      const next = current ? current + '，' + chip : chip;
      if (next.length <= 200) buyerRemark.value = next;
    }

    async function load() {
      const request = scope.begin();
      error.value = '';
      if (preview) {
        loading.value = true;
        items.value = DEMO_CART.map((i) => ({ ...i }));
      } else if (!store.user) {
        items.value = [];
        loading.value = false;
        return;
      } else {
        loading.value = true;
        try {
          const result = await api('/cart', { signal: request.signal });
          if (!request.current()) return;
          items.value = result || [];
        } catch (e) {
          if (!request.current()) return;
          error.value = formatErrorWithTrace(e);
          items.value = [];
        }
      }
      if (!request.current()) return;
      loading.value = false;
      store.cartCount = items.value.reduce((n, i) => n + Number(i.quantity || 0), 0);
      const reconciled = reconcileCartSelection(
        items.value,
        merchantId.value,
        checkedSkus.value,
        knownSkuIds.value,
      );
      merchantId.value = reconciled.merchantId;
      checkedSkus.value = reconciled.checkedSkus;
      knownSkuIds.value = items.value.map((i) => i.skuId);
    }

    onMounted(load);

    async function quantity(i, d) {
      const check = canMutateCartQuantity(i, d, {
        busy: busy.value,
        loading: loading.value,
        preview,
      });
      if (!check.allowed) return;
      const current = scope.capture();
      busy.value = true;
      try {
        if (check.nextQuantity) {
          await api('/cart', {
            method: 'PUT',
            body: { skuId: i.skuId, quantity: check.nextQuantity },
          });
        } else {
          await api('/cart/' + pathId(i.skuId), { method: 'DELETE' });
        }
        if (!current()) return;
        orderKey.value = '';
        fingerprint.value = '';
        await load();
      } catch (e) {
        if (current()) notify(formatErrorWithTrace(e));
      } finally {
        if (current()) busy.value = false;
      }
    }

    function checkout() {
      if (checkoutLocked.value) return;
      if (selected.value.length > 20) {
        notify('每笔订单最多支持20个SKU行，请分批结算');
        return;
      }
      if (selected.value.some((i) => !i.sellable || i.available < i.quantity)) {
        notify('请先调整缺货或已下架的商品');
        return;
      }
      confirmOpen.value = true;
      loadConfirmation();
    }

    /** 确认页必须重新读取购物车与门店；旧页面数据不能作为已核实结果提交。 */
    async function loadConfirmation() {
      const stamp = ++confirmVersion,
        current = scope.capture(),
        merchant = merchantId.value,
        chosenSet = new Set(checkedSkus.value);
      confirmLoading.value = true;
      confirmError.value = '';
      confirmRetryable.value = false;
      confirmItems.value = [];
      confirmTotal.value = 0;
      try {
        const [cart, shop] = await Promise.all([
          api('/cart'),
          api('/merchants/public/' + pathId(merchant)),
        ]);
        if (stamp !== confirmVersion || !current()) return;
        const rows = (cart || []).filter(
          (i) => i.merchantId === merchant && (chosenSet.size === 0 || chosenSet.has(i.skuId)),
        );
        confirmMerchant.value = shop || {};
        confirmItems.value = rows;
        confirmTotal.value = rows.reduce((sum, i) => sum + calcCartLineSubtotalCent(i), 0);
        if (!rows.length) confirmError.value = '购物车中已没有该门店的已选商品，请返回调整';
        else if (rows.some((i) => !i.sellable || i.available < i.quantity))
          confirmError.value = '部分商品库存不足或已失效，请返回调整后重新确认';
      } catch (e) {
        if (stamp === confirmVersion && current()) confirmError.value = formatErrorWithTrace(e);
      } finally {
        if (stamp === confirmVersion && current()) confirmLoading.value = false;
      }
    }

    function closeConfirm() {
      if (busy.value) return;
      ++confirmVersion;
      confirmOpen.value = false;
      confirmLoading.value = false;
      confirmError.value = '';
      confirmRetryable.value = false;
      confirmItems.value = [];
      confirmMerchant.value = {};
      confirmTotal.value = 0;
    }

    async function confirmCheckout() {
      if (preview || busy.value || confirmLoading.value || confirmError.value) return;
      if (!confirmItems.value.length || confirmItems.value.length > 20) return;
      if (
        confirmItems.value.some(
          (i) => !i.sellable || !positiveInt(i.quantity, 99) || i.quantity > i.available,
        )
      ) {
        confirmError.value = '部分商品库存不足或已失效，请刷新确认信息';
        return;
      }
      const body = {
        merchantId: merchantId.value,
        buyerRemark: buyerRemark.value.trim(),
        pickupSlot: pickupSlot.value || 'IMMEDIATE',
        items: confirmItems.value.map((i) => ({
          skuId: i.skuId,
          quantity: Number(i.quantity),
          expectedPriceCent: Number(i.priceCent),
          expectedVersion: Number(i.quoteVersion),
        })),
      };
      const idem = resolveOrderIdempotencyState(
        orderKey.value,
        fingerprint.value,
        body,
        idempotency,
      );
      orderKey.value = idem.key;
      fingerprint.value = idem.fingerprint;
      const current = scope.capture();
      busy.value = true;
      confirmRetryable.value = false;
      try {
        const created = await api('/orders', { method: 'POST', body, key: orderKey.value });
        if (!current()) return;
        const orderedSkuSet = new Set(confirmItems.value.map((i) => i.skuId));
        items.value = items.value.filter((i) => !orderedSkuSet.has(i.skuId));
        store.cartCount = items.value.reduce((n, i) => n + Number(i.quantity || 0), 0);
        clearCartDraft(store.user?.userId || 'guest');
        orderKey.value = '';
        fingerprint.value = '';
        buyerRemark.value = '';
        pickupSlot.value = 'IMMEDIATE';
        confirmRetryable.value = false;
        confirmOpen.value = false;
        api('/cart')
          .then((latest) => {
            if (Array.isArray(latest)) {
              store.cartCount = latest.reduce((n, i) => n + Number(i.quantity || 0), 0);
            }
          })
          .catch(() => {});
        notify('订单已创建');
        go('/orders/' + pathId(created.orderId));
      } catch (e) {
        if (current()) {
          const indeterminate =
            ['NETWORK', 'TIMEOUT', 'RESPONSE'].includes(e.code) || Number(e.status) >= 500;
          confirmRetryable.value = indeterminate;
          if (indeterminate) {
            confirmError.value = '';
            notify(
              formatErrorWithTrace(
                { ...e, message: '提交结果未知，可直接重试；同一内容不会重复下单' },
                '提交结果未知，可直接重试；同一内容不会重复下单',
              ),
            );
          } else if (e?.code === 'C0002') {
            orderKey.value = '';
            fingerprint.value = '';
            confirmError.value = e?.message || '商品价格或版本已变化，请刷新确认信息后重新下单';
          } else if (
            e?.status === 422 ||
            e?.code === 'I0001' ||
            e?.code === 'C0001' ||
            e?.code === 'M0004' ||
            e?.code === 'T0003'
          ) {
            orderKey.value = '';
            fingerprint.value = '';
            confirmError.value = e?.message || '部分商品库存不足或不可售，请返回调整';
          } else {
            confirmError.value = formatErrorWithTrace(e);
          }
        }
      } finally {
        if (current()) busy.value = false;
      }
    }

    return {
      items,
      loading,
      needsLogin,
      openLogin,
      merchantId,
      checkedSkus,
      pickupSlot,
      buyerRemark,
      PICKUP_SLOTS,
      activeRemarkChips,
      formatCartMoney,
      pickupSlotLabel,
      busy,
      error,
      groups,
      selectedQty,
      total,
      checkoutLocked,
      preview,
      go,
      money,
      merchantName,
      selectStore,
      toggleSku,
      appendRemark,
      quantity,
      remove: (i) => quantity(i, -Number(i.quantity)),
      confirmOpen,
      confirmLoading,
      confirmRetryable,
      confirmError,
      confirmItems,
      confirmMerchant,
      confirmTotal,
      calcCartLineSubtotalCent,
      loadConfirmation,
      closeConfirm,
      confirmCheckout,
      checkout,
      load,
    };
  },
};
</script>

<template>
  <ConsumerShell active="cart">
    <div class="mobile-page-top">
      <button aria-label="返回" @click="go('/')"><Icon name="arrowLeft" /></button>
      <b>购物车</b>
      <button :disabled="busy || loading" aria-label="刷新" @click="load">
        <Icon name="refresh" />
      </button>
    </div>

    <div class="mall-cart-head desktop-only-head">
      <h1>
        购物车 <span>共 {{ items.length }} 款商品</span>
      </h1>
      <button type="button" class="outline-button small" :disabled="busy || loading" @click="load">
        <Icon name="refresh" :size="14" />刷新
      </button>
    </div>

    <StatusPanel v-if="loading" state="loading" message="正在加载购物车…" />
    <div v-else-if="needsLogin" class="mobile-empty cart-empty-box auth-gate-card">
      <Icon name="cart" :size="38" />
      <strong>请先登录查看购物车</strong>
      <p>登录后即可同步校内门店商品并一键提交自提订单</p>
      <button type="button" class="teal-button" @click="openLogin">立即登录</button>
    </div>
    <StatusPanel
      v-else-if="error"
      state="error"
      :message="error"
      action-label="重新加载"
      :busy="loading"
      @retry="load"
    />

    <div
      v-if="!loading && !needsLogin && !items.length && !error"
      class="mobile-empty cart-empty-box"
    >
      <Icon name="cart" :size="38" />
      <strong>购物车空空的</strong>
      <p>去校内门店挑点现货好物吧</p>
      <button class="teal-button" @click="go('/')">去挑点商品</button>
    </div>

    <div v-if="items.length" class="cart-layout">
      <div class="cart-stores-col">
        <div class="cart-table-head" aria-hidden="true">
          <span class="col-goods">商品信息</span>
          <span class="col-spec">规格</span>
          <span class="col-price">单价</span>
          <span class="col-qty">数量</span>
          <span class="col-sub">小计</span>
          <span class="col-act">操作</span>
        </div>

        <CartMerchantGroupCard
          v-for="g in groups"
          :key="g.id"
          :group="g"
          :merchant-title="merchantName(g.id)"
          :active-merchant-id="merchantId"
          :checked-skus="checkedSkus"
          :busy="busy"
          :loading="loading"
          :preview="preview"
          @select-store="selectStore"
          @toggle-sku="toggleSku"
          @change-quantity="quantity($event.item, $event.delta)"
          @remove-item="remove"
        />
        <div v-if="groups.length > 1" class="mobile-hint">不同门店分开备餐，每次结算一家门店</div>
      </div>

      <aside class="cart-summary-col">
        <div class="mobile-summary tmall-cart-summary">
          <div class="summary-studio-head">
            <h3>结算明细</h3>
            <span class="summary-verified-pill"><Icon name="shield" :size="12" />免配送费</span>
          </div>
          <div class="summary-row">
            <span>取货门店</span><strong>{{ merchantName(merchantId) }}</strong>
          </div>
          <div class="summary-row">
            <span>已选商品</span><strong>{{ selectedQty }} 件</strong>
          </div>
          <div class="summary-row"><span>打包费</span><strong>免费</strong></div>

          <div class="cart-inline-rituals">
            <div>
              <label class="checkout-ritual-label">取货时间</label>
              <div class="slot-pills">
                <button
                  v-for="slot in PICKUP_SLOTS"
                  :key="slot.value"
                  type="button"
                  class="slot-pill"
                  :class="{ active: pickupSlot === slot.value }"
                  :aria-pressed="pickupSlot === slot.value"
                  @click="pickupSlot = slot.value"
                >
                  {{ slot.label }}
                </button>
              </div>
            </div>
            <div>
              <label class="checkout-ritual-label" for="cart-remark-input">备注</label>
              <div class="quick-chip-row">
                <button
                  v-for="chip in activeRemarkChips"
                  :key="chip"
                  type="button"
                  class="quick-chip"
                  @click="appendRemark(chip)"
                >
                  + {{ chip }}
                </button>
              </div>
              <input
                id="cart-remark-input"
                v-model="buyerRemark"
                maxlength="200"
                class="admin-input checkout-remark-input"
                placeholder="选填：如需要餐具、放自提架…"
              />
            </div>
          </div>

          <div class="mobile-summary-total">
            <span>合计</span><b>{{ formatCartMoney(total) }}</b>
          </div>
          <button
            class="teal-button checkout-submit-btn"
            :disabled="checkoutLocked"
            @click="checkout"
          >
            {{ busy ? '提交中' : '提交订单' }}
          </button>
        </div>
      </aside>
    </div>

    <div v-if="confirmOpen" v-modal="closeConfirm" class="ui-overlay" @click.self="closeConfirm">
      <section
        class="product-sheet checkout-confirm"
        role="dialog"
        aria-modal="true"
        aria-label="确认订单"
      >
        <button class="sheet-close" aria-label="关闭" @click="closeConfirm">
          <Icon name="x" :size="18" />
        </button>
        <h3>确认订单</h3>
        <p class="checkout-note">请核对取货门店与商品明细（当前为模拟支付，不发生真实扣款）。</p>
        <StatusPanel v-if="confirmLoading" state="loading" message="正在确认最新库存…" />
        <template v-else-if="confirmError && !confirmItems.length">
          <StatusPanel
            state="error"
            :message="confirmError"
            action-label="重新加载"
            :busy="confirmLoading"
            @retry="loadConfirmation"
          />
          <button class="outline-button checkout-back" @click="closeConfirm">返回调整</button>
        </template>
        <template v-else>
          <section class="checkout-shop">
            <div class="checkout-shop-badge">自提门店</div>
            <div>
              <strong>{{ confirmMerchant.name || '校内门店' }}</strong>
              <span
                >{{ confirmMerchant.storeName || '门店' }} ·
                {{ confirmMerchant.location || '校内自提点' }}</span
              >
            </div>
          </section>
          <div class="checkout-ritual-summary">
            <div class="checkout-ritual-row">
              <span>取货时间</span>
              <strong>{{ pickupSlotLabel(pickupSlot) }}</strong>
            </div>
            <div class="checkout-ritual-row">
              <span>买家备注</span>
              <strong>{{ buyerRemark.trim() || '无备注' }}</strong>
            </div>
          </div>
          <div class="checkout-lines">
            <div v-for="i in confirmItems" :key="i.skuId" class="checkout-line">
              <div>
                <strong>{{ i.title }}</strong>
                <small>{{ i.specKey }} × {{ i.quantity }} · {{ money(i.priceCent) }}</small>
              </div>
              <b>{{ money(calcCartLineSubtotalCent(i)) }}</b>
            </div>
          </div>
          <div class="checkout-total">
            <span>合计</span><b>{{ money(confirmTotal) }}</b>
          </div>
          <div v-if="confirmRetryable" class="mobile-hint" role="status">
            提交结果未知，可直接重试；同一内容不会重复下单。
          </div>
          <div v-if="confirmError" class="inline-error" role="alert">
            {{ confirmError }} <button @click="loadConfirmation">刷新确认信息</button>
          </div>
          <div class="checkout-actions">
            <button class="outline-button" :disabled="busy" @click="closeConfirm">返回调整</button>
            <button
              class="teal-button checkout-confirm-submit"
              :disabled="busy || confirmLoading || !!confirmError"
              @click="confirmCheckout"
            >
              {{ busy ? '提交中…' : '确认下单（模拟支付）' }}
            </button>
          </div>
        </template>
      </section>
    </div>
  </ConsumerShell>
</template>
