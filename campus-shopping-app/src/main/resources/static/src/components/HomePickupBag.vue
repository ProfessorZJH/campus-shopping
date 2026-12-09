<script lang="ts">
export interface PickupBagItem {
  merchantId: string;
  merchantName?: string;
  skuId: string;
  title: string;
  specKey?: string;
  imageUrl?: string;
  priceCent: number;
  quantity: number;
  available: number;
  sellable: boolean;
}

export interface PickupBagStoreGroup {
  merchantId: string;
  merchantName: string;
  items: PickupBagItem[];
  totalQty: number;
  totalCent: number;
  hasInvalid: boolean;
}

export function groupPickupBagByStore(items: PickupBagItem[]): PickupBagStoreGroup[] {
  const map = new Map<string, PickupBagStoreGroup>();
  for (const raw of Array.isArray(items) ? items : []) {
    if (!raw?.skuId) continue;
    const mid = String(raw.merchantId || 'default');
    let group = map.get(mid);
    if (!group) {
      group = {
        merchantId: mid,
        merchantName: String(raw.merchantName || '校内门店'),
        items: [],
        totalQty: 0,
        totalCent: 0,
        hasInvalid: false,
      };
      map.set(mid, group);
    }
    const qty = Math.max(0, Math.trunc(Number(raw.quantity) || 0));
    const price = Math.max(0, Math.trunc(Number(raw.priceCent) || 0));
    const avail = Math.max(0, Math.trunc(Number(raw.available) || 0));
    group.items.push(raw);
    group.totalQty += qty;
    group.totalCent += price * qty;
    if (!raw.sellable || avail < qty) {
      group.hasInvalid = true;
    }
  }
  return [...map.values()];
}

export function resolveActiveBagStoreId(
  groups: PickupBagStoreGroup[],
  preferredMerchantId?: string,
  selectedMerchantId?: string,
): string {
  if (!groups.length) return '';
  if (selectedMerchantId && groups.some((g) => g.merchantId === selectedMerchantId)) {
    return selectedMerchantId;
  }
  if (preferredMerchantId && groups.some((g) => g.merchantId === preferredMerchantId)) {
    return preferredMerchantId;
  }
  return groups[0].merchantId;
}
</script>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import ProductImage from './ProductImage.vue';
import { api } from '../services/api.js';
import { pathId } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { DEMO_CART } from '../services/pages-demo.js';
import { go, money, notify, store } from '../services/store.js';

const props = withDefaults(
  defineProps<{
    activeMerchantId?: string;
    activeStoreName?: string;
    activeStoreLocation?: string;
    refreshKey?: number;
    preview?: boolean;
  }>(),
  {
    activeMerchantId: '',
    activeStoreName: '',
    activeStoreLocation: '',
    refreshKey: 0,
    preview: false,
  },
);

const emit = defineEmits<{
  'open-login': [];
}>();

const scope = requestScope();
const items = ref<PickupBagItem[]>([]);
const selectedStoreId = ref('');
const loading = ref(false);
const mutatingSku = ref('');
const error = ref('');

const groups = computed(() => groupPickupBagByStore(items.value));

const activeGroup = computed(() => {
  const targetId = resolveActiveBagStoreId(
    groups.value,
    props.activeMerchantId,
    selectedStoreId.value,
  );
  return groups.value.find((g) => g.merchantId === targetId) || null;
});

const totalBagQty = computed(() =>
  items.value.reduce((sum, item) => sum + Math.max(0, Number(item.quantity || 0)), 0),
);

const displayStoreTitle = computed(() => {
  if (activeGroup.value) return activeGroup.value.merchantName;
  if (props.activeStoreName) return props.activeStoreName;
  return '全校合作自提门店';
});

const displayStoreLocation = computed(() => {
  const mid = activeGroup.value?.merchantId || props.activeMerchantId;
  if (mid) {
    const found = store.merchants.find((m: { merchantId?: string }) => m.merchantId === mid) as
      { location?: string; storeName?: string } | undefined;
    if (found?.location) return found.location;
    if (found?.storeName) return found.storeName;
  }
  return props.activeStoreLocation || '下单支付后凭 6 位取件码到店核销';
});

async function loadBag() {
  const req = scope.begin();
  error.value = '';
  if (props.preview) {
    items.value = DEMO_CART.map((item: PickupBagItem) => ({ ...item }));
    loading.value = false;
    return;
  }
  if (!store.user) {
    items.value = [];
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    const res = (await api('/cart', { signal: req.signal })) as PickupBagItem[] | null;
    if (!req.current()) return;
    items.value = Array.isArray(res) ? res : [];
    store.cartCount = items.value.reduce((sum, i) => sum + Math.max(0, Number(i.quantity || 0)), 0);
  } catch (err: unknown) {
    if (!req.current()) return;
    const e = err as { status?: number; message?: string };
    if (e?.status === 401) {
      items.value = [];
    } else {
      error.value = e?.message || '购物袋刷新失败';
    }
  } finally {
    if (req.current()) loading.value = false;
  }
}

async function stepQty(item: PickupBagItem, delta: number) {
  if (props.preview || mutatingSku.value || loading.value) return;
  const nextQty = Number(item.quantity || 0) + delta;
  if (delta > 0 && (!item.sellable || nextQty > Number(item.available || 0))) {
    notify('已达当前可售库存上限');
    return;
  }
  const current = scope.capture();
  mutatingSku.value = item.skuId;
  try {
    if (nextQty > 0) {
      await api('/cart', {
        method: 'PUT',
        body: { skuId: item.skuId, quantity: nextQty },
      });
    } else {
      await api('/cart/' + pathId(item.skuId), { method: 'DELETE' });
    }
    if (!current()) return;
    await loadBag();
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (current()) notify(e?.message || '更新数量失败');
  } finally {
    if (current()) mutatingSku.value = '';
  }
}

function proceedToCart() {
  go('/cart');
}

onMounted(loadBag);

watch(
  [
    () => store.identityVersion,
    () => (store.user as { userId?: string } | null)?.userId || '',
    () => props.refreshKey,
  ],
  () => {
    loadBag();
  },
);
</script>

<template>
  <aside class="pickup-bag-panel" aria-label="自提购物袋">
    <div class="pickup-bag-head">
      <div class="pickup-bag-title">
        <Icon name="bag" :size="17" class="pickup-bag-icon" />
        <strong>自提购物袋</strong>
        <span class="pickup-bag-count">({{ totalBagQty }}件商品)</span>
      </div>
      <button type="button" class="pickup-bag-link" @click="proceedToCart">
        完整购物车 <Icon name="chevronRight" :size="12" />
      </button>
    </div>

    <div class="pickup-bag-store-box">
      <div class="pickup-bag-store-line">
        <Icon name="pin" :size="13" />
        <strong>自提门店：{{ displayStoreTitle }}</strong>
      </div>
      <small>{{ displayStoreLocation }}</small>
    </div>

    <div
      v-if="groups.length > 1"
      class="pickup-bag-store-tabs"
      role="tablist"
      aria-label="按门店查看购物袋"
    >
      <button
        v-for="g in groups"
        :key="g.merchantId"
        type="button"
        role="tab"
        :aria-selected="activeGroup?.merchantId === g.merchantId"
        class="pickup-bag-store-pill"
        :class="{ active: activeGroup?.merchantId === g.merchantId }"
        @click="selectedStoreId = g.merchantId"
      >
        <span>{{ g.merchantName }}</span>
        <em>{{ g.totalQty }}</em>
      </button>
    </div>

    <div v-if="!preview && !store.user" class="pickup-bag-empty">
      <Icon name="bag" :size="28" class="pickup-bag-empty-icon" />
      <p>登录后同步校内实时购物袋，支持一键加购与自提核销</p>
      <button type="button" class="pickup-bag-login-btn" @click="emit('open-login')">
        登录同步购物袋
      </button>
    </div>

    <div v-else-if="loading && !items.length" class="pickup-bag-empty">
      <p>正在同步实时购物车…</p>
    </div>

    <div v-else-if="error" class="pickup-bag-empty">
      <p>{{ error }}</p>
      <button type="button" class="outline-button small" @click="loadBag">重试</button>
    </div>

    <div v-else-if="!activeGroup || !activeGroup.items.length" class="pickup-bag-empty">
      <Icon name="bag" :size="28" class="pickup-bag-empty-icon" />
      <p>购物袋还是空的，点击左侧商品「+」即可快速加入</p>
    </div>

    <template v-else>
      <div class="pickup-bag-items">
        <div
          v-for="item in activeGroup.items"
          :key="item.skuId"
          class="pickup-bag-line"
          :class="{
            'is-invalid': !item.sellable || Number(item.available) < Number(item.quantity),
          }"
        >
          <div class="pickup-bag-thumb">
            <ProductImage :src="item.imageUrl" :alt="item.title" />
          </div>
          <div class="pickup-bag-copy">
            <strong>{{ item.title }}</strong>
            <small>{{ item.specKey || '标准装' }}</small>
            <span
              v-if="!item.sellable || Number(item.available) < Number(item.quantity)"
              class="pickup-bag-warn"
            >
              {{ !item.sellable ? '已失效/下架' : '库存仅剩 ' + item.available + ' 件' }}
            </span>
            <div class="pickup-bag-price-row">
              <b class="pickup-bag-price">{{ money(item.priceCent) }}</b>
              <div class="pickup-bag-stepper">
                <button
                  type="button"
                  :aria-label="'减少 ' + item.title"
                  :disabled="preview || mutatingSku === item.skuId"
                  @click="stepQty(item, -1)"
                >
                  −
                </button>
                <span>{{ item.quantity }}</span>
                <button
                  type="button"
                  :aria-label="'增加 ' + item.title"
                  :disabled="
                    preview ||
                    mutatingSku === item.skuId ||
                    !item.sellable ||
                    Number(item.quantity) >= Number(item.available)
                  "
                  @click="stepQty(item, 1)"
                >
                  +
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="pickup-bag-summary">
        <div class="pickup-bag-row">
          <span>门店商品小计</span>
          <span>{{ money(activeGroup.totalCent) }}</span>
        </div>
        <div class="pickup-bag-row">
          <span>自提服务费</span>
          <span class="pickup-bag-free">免服务费</span>
        </div>
        <div class="pickup-bag-total">
          <span>合计</span>
          <b>{{ money(activeGroup.totalCent) }}</b>
        </div>
        <button
          type="button"
          class="pickup-bag-cta"
          :disabled="preview || activeGroup.hasInvalid"
          @click="proceedToCart"
        >
          {{
            activeGroup.hasInvalid
              ? '请先调整缺货商品'
              : '去自提下单 ' + money(activeGroup.totalCent)
          }}
        </button>
        <p class="pickup-bag-footnote">
          {{
            groups.length > 1
              ? '已按门店拆单结算，支付后凭自提码到店核销'
              : '提交订单时将由服务端实时复核价格与库存'
          }}
        </p>
      </div>
    </template>
  </aside>
</template>
